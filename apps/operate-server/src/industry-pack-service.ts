import type { PgConnection } from "@crossengin/kernel-pg";
import {
  RelocationIncomplete,
  RelocationRefused,
  setTenantContextWithin,
  type RelocationReport,
} from "@crossengin/operate-runtime-pg";

import { describeFaultError } from "@crossengin/operate-runtime";

import type { PostgresIndustryPackStore } from "./industry-pack-store.js";
import {
  INSUFFICIENT_PRIVILEGE,
  IndustryPackStoragePrivilegeRefused,
  IndustryPackStorageUnavailable,
  sqlstateOf,
  type IndustryPackStorage,
  type Residence,
} from "./industry-pack-storage.js";
import { SHIPPED_TENANT_SCHEMA_OWNER, TENANT_SCHEMA_OWNER_VAR } from "./tenant-schema-owner.js";
import {
  INDUSTRY_PACK_STATUS_SERVES_PACK,
  contributedEntities,
  decideAssignment,
  decideRemoval,
  designParents,
  type IndustryPackAssignment,
  type IndustryPackCatalog,
  type IndustryPackRefusal,
  type IndustryPackSource,
  type IndustryPackStatus,
} from "./industry-packs.js";

/**
 * Assigning and removing a company's industry pack (ADR-0523). **This is the seam billing calls**:
 * `assign(tenantId, pack, {source: "billing", …})` when the company buys the add-on and
 * `remove(tenantId, {source: "billing", …})` when the add-on line goes. The operator routes call the
 * same two methods with `source: "operator"`, so the two cannot come to disagree about what a change
 * does.
 */

/** Who is asking, recorded on the row and in the audit trail. */
export interface IndustryPackActor {
  readonly source: IndustryPackSource;
  /** The person, for an operator change; `null` for billing, which names nobody. */
  readonly personId: string | null;
  readonly reason: string;
}

/** What the audit trail is told, before anything is written. */
export interface IndustryPackChangeEvent {
  readonly tenantId: string;
  readonly at: string;
  readonly actor: IndustryPackActor;
  readonly outcome: IndustryPackChangeOutcome;
  readonly pack: string;
  readonly fromStatus: IndustryPackStatus | null;
  readonly toStatus: IndustryPackStatus;
  readonly held: Readonly<Record<string, number>>;
}

/**
 * `adopted` is billing taking over a pack an operator assigned, when the company's subscription line
 * names that same pack (ADR-0527): nothing the company is served changes, only who owns the
 * assignment — so the line's later disappearance removes it.
 */
export type IndustryPackChangeOutcome =
  | "assigned"
  | "reactivated"
  | "adopted"
  | "detached"
  | "retained_read_only";

export type IndustryPackChangeResult =
  | {
      readonly kind: "changed";
      readonly outcome: IndustryPackChangeOutcome;
      readonly assignment: IndustryPackAssignment;
      /** Rows moved between schemas (`--store pg-columns`), or `null` where nothing moves. */
      readonly relocated: RelocationReport | null;
      /** Records the company holds of the pack's entities, which is why a removal retained it. */
      readonly held: Readonly<Record<string, number>>;
    }
  | {
      readonly kind: "unchanged";
      readonly outcome: "already_assigned" | "not_assigned" | "already_retained";
      readonly assignment: IndustryPackAssignment | null;
    }
  | IndustryPackRefusal;

export interface IndustryPackServiceDeps {
  readonly catalog: IndustryPackCatalog;
  readonly store: Pick<PostgresIndustryPackStore, "get" | "getWithin" | "writeWithin">;
  /** The connection the write transaction is opened on. */
  readonly conn: PgConnection;
  readonly storage: IndustryPackStorage;
  /** The tenant's lifecycle status, or `null` when there is no such tenant. */
  readonly tenantStatus: (tenantId: string) => Promise<string | null>;
  /** The tenant's active design, unresolved, or `null`. */
  readonly activeDesign: (tenantId: string) => Promise<Record<string, unknown> | null>;
  /**
   * Records the change before it is written. **Required**: a pack change decides which entities,
   * roles and records a company is served, and an unrecordable one is refused (ADR-0313's rule).
   */
  readonly record: (event: IndustryPackChangeEvent) => Promise<void>;
  /** Called after a change commits, to drop this process's cached gateway for the tenant. */
  readonly onChanged: (tenantId: string) => void;
  readonly clock?: () => Date;
}

export interface IndustryPackService {
  readonly catalog: IndustryPackCatalog;
  current(tenantId: string): Promise<IndustryPackAssignment | null>;
  assign(
    tenantId: string,
    pack: string,
    actor: IndustryPackActor,
  ): Promise<IndustryPackChangeResult>;
  remove(tenantId: string, actor: IndustryPackActor): Promise<IndustryPackChangeResult>;
}

function refusal(error: IndustryPackRefusal["error"], detail: string): IndustryPackRefusal {
  return { kind: "refused", error, detail };
}

/** Where the company keeps its records today, given what it is served. */
function residenceOf(
  catalog: IndustryPackCatalog,
  current: IndustryPackAssignment | null,
): Residence {
  if (current !== null && INDUSTRY_PACK_STATUS_SERVES_PACK[current.status]) {
    const pack = catalog.packs.get(current.pack);
    if (pack !== undefined) return { kind: "own", manifest: pack.manifest };
  }
  // A company with a design and no pack lives in its own schema under that design, and its pack
  // change is refused before any count is read (`active_design_extends_other_parent`) — `assign`
  // never asks this for it. Every other company without a pack keeps its records in the shared tables.
  return { kind: "shared" };
}

/**
 * A refusal for a privilege the database withheld, or `null` for any other failure (ADR-0547). Every
 * step of a change can meet one — the counts read before deciding, the schema created inside the
 * write (ADR-0557), the relocation and the assignment row beside it — and each answered an unclassified 500
 * before, so it is classified once, around the whole change, rather than at each step. The cause is
 * redacted by shape (`describeFaultError`, ADR-0474) and travels on the refusal for the route to log
 * under its request id; the body names the remedy and no table.
 */
export function privilegeRefusal(err: unknown): IndustryPackRefusal | null {
  if (
    err instanceof IndustryPackStoragePrivilegeRefused &&
    err.reason === "tenant_schema_owner_unset"
  ) {
    return {
      kind: "refused",
      error: "tenant_schema_owner_unset",
      detail:
        "a company is served from its own schema once it has a pack, and this deployment has no role that may " +
        `create one: set ${TENANT_SCHEMA_OWNER_VAR}=${SHIPPED_TENANT_SCHEMA_OWNER} in deploy/.env (OPERATE_STORE=pg-columns ` +
        "defaults it) and re-run docker compose up; nothing was changed",
      cause: privilegeCause(err.error),
    };
  }
  if (
    err instanceof IndustryPackStoragePrivilegeRefused ||
    sqlstateOf(err) === INSUFFICIENT_PRIVILEGE
  ) {
    return {
      kind: "refused",
      error: "industry_pack_storage_not_permitted",
      detail:
        "the database refused a privilege this change needs, so nothing was changed; the server log names the table " +
        "under this request's id, and re-running docker compose up re-applies the shipped grants",
      cause: privilegeCause(err instanceof IndustryPackStoragePrivilegeRefused ? err.error : err),
    };
  }
  return null;
}

/**
 * The redacted cause, plus the message of a `42501`: a privilege refusal's message is `permission
 * denied for <kind> <name>`, which names an object and never a value, and is the half an operator
 * needs (`describeFaultError` prints no message for an SQLSTATE error, because the data-exception
 * class carries values there).
 */
function privilegeCause(err: unknown): string {
  const message =
    sqlstateOf(err) === INSUFFICIENT_PRIVILEGE && err instanceof Error ? err.message : "";
  return message.length > 0
    ? `${describeFaultError(err)} (${message.slice(0, 200)})`
    : describeFaultError(err);
}

class ChangeRaced extends Error {
  constructor() {
    super("the assignment changed while this request ran");
    this.name = "ChangeRaced";
  }
}

export function buildIndustryPackService(deps: IndustryPackServiceDeps): IndustryPackService {
  const now = (): string => (deps.clock ?? ((): Date => new Date()))().toISOString();

  async function commit(input: {
    readonly tenantId: string;
    readonly expected: IndustryPackAssignment | null;
    readonly pack: string;
    readonly status: IndustryPackStatus;
    readonly actor: IndustryPackActor;
    readonly from: Residence | null;
    readonly to: Residence | null;
    /** The residence to create inside this transaction, before the rows move into it, or `null`. */
    readonly provision: Residence | null;
  }): Promise<{ assignment: IndustryPackAssignment; relocated: RelocationReport | null }> {
    return deps.conn.transaction(async (tx) => {
      await setTenantContextWithin(tx, input.tenantId);
      // Re-read under a row lock and compare revisions: two writers (a console and billing) cannot
      // both act on the state they each read.
      const locked = await deps.store.getWithin(tx, input.tenantId, true);
      if ((locked?.revision ?? null) !== (input.expected?.revision ?? null))
        throw new ChangeRaced();
      // The company's own schema is created here, by the transaction that records the assignment,
      // and not before it in one of its own (ADR-0557): every refusal from here to the commit — a
      // row that cannot move, a privilege withheld on the assignment row, a raced revision below —
      // then rolls the schema back with the rest, so a refused assignment leaves the database as it
      // found it. Created before the relocation reads its target's shape, which it must exist for.
      if (input.provision !== null)
        await deps.storage.provisionWithin(tx, input.tenantId, input.provision);
      const relocated =
        input.from !== null && input.to !== null
          ? await deps.storage.relocateWithin(tx, input.tenantId, input.from, input.to)
          : null;
      const written = await deps.store.writeWithin(
        tx,
        {
          tenantId: input.tenantId,
          pack: input.pack,
          status: input.status,
          source: input.actor.source,
          changedBy: input.actor.personId,
          reason: input.actor.reason,
        },
        input.expected?.revision ?? null,
      );
      if (written === null) throw new ChangeRaced();
      return { assignment: written, relocated };
    });
  }

  /** Runs the write, turning the failures a caller can act on into refusals. */
  async function guarded(
    run: () => Promise<{ assignment: IndustryPackAssignment; relocated: RelocationReport | null }>,
  ): Promise<
    { assignment: IndustryPackAssignment; relocated: RelocationReport | null } | IndustryPackRefusal
  > {
    try {
      return await run();
    } catch (err) {
      if (err instanceof ChangeRaced) {
        return refusal(
          "concurrent_change",
          "the tenant's pack changed while this request ran; nothing was changed",
        );
      }
      if (err instanceof RelocationRefused) {
        return {
          kind: "refused",
          error: "industry_pack_records_not_relocatable",
          detail: `the tenant's records could not move with it, so nothing was changed: ${err.message}`,
          held: Object.fromEntries(err.tables.map((t) => [t.table, t.rows])),
        };
      }
      if (err instanceof IndustryPackStorageUnavailable || err instanceof RelocationIncomplete) {
        console.error(`[industry-pack] change not made: ${err.message}`);
        return refusal(
          "industry_pack_storage_unavailable",
          "the tenant's records could not be prepared for the change, so nothing was changed; the server log names the cause",
        );
      }
      throw err;
    }
  }

  async function record(event: IndustryPackChangeEvent): Promise<IndustryPackRefusal | null> {
    try {
      await deps.record(event);
      return null;
    } catch (err) {
      console.error("[industry-pack] change not recorded, so not made:", err);
      return refusal(
        "audit_unavailable",
        "an industry-pack change cannot be made while it cannot be recorded",
      );
    }
  }

  /** Answers a withheld privilege as a named refusal instead of letting it escape as a 500. */
  async function classified(
    run: () => Promise<IndustryPackChangeResult>,
  ): Promise<IndustryPackChangeResult> {
    try {
      return await run();
    } catch (err) {
      const refused = privilegeRefusal(err);
      if (refused !== null) return refused;
      throw err;
    }
  }

  const service: IndustryPackService = {
    catalog: deps.catalog,

    current(tenantId) {
      return deps.store.get(tenantId);
    },

    async assign(tenantId, packAlias, actor) {
      const [current, tenantStatus, design] = await Promise.all([
        deps.store.get(tenantId),
        deps.tenantStatus(tenantId),
        deps.activeDesign(tenantId),
      ]);
      const pack = deps.catalog.packs.get(packAlias);
      const servesNow = current !== null && INDUSTRY_PACK_STATUS_SERVES_PACK[current.status];
      const heldInOverridden =
        pack !== undefined && !servesNow && design === null && tenantStatus !== null
          ? await deps.storage.heldRecords(
              tenantId,
              residenceOf(deps.catalog, current),
              pack.overriddenEntities,
            )
          : new Map<string, number>();
      const decision = decideAssignment({
        catalog: deps.catalog,
        requested: packAlias,
        current,
        tenantStatus,
        designExtends: designParents(design),
        heldInOverridden,
      });
      if (decision.kind === "refused") return decision;
      // Billing naming the pack an operator assigned adopts it (ADR-0527): the paid line now governs
      // it. An operator re-asserting a billed pack changes nothing — the line still governs.
      const adopt =
        decision.kind === "unchanged" &&
        actor.source === "billing" &&
        current !== null &&
        current.source !== "billing";
      if (decision.kind === "unchanged" && !adopt)
        return { kind: "unchanged", outcome: "already_assigned", assignment: current };
      const outcome: IndustryPackChangeOutcome =
        decision.kind === "assign"
          ? "assigned"
          : decision.kind === "reactivate"
            ? "reactivated"
            : "adopted";
      const refusedToRecord = await record({
        tenantId,
        at: now(),
        actor,
        outcome,
        pack: decision.pack.alias,
        fromStatus: current?.status ?? null,
        toStatus: "active",
        held: {},
      });
      if (refusedToRecord !== null) return refusedToRecord;
      const own: Residence = { kind: "own", manifest: decision.pack.manifest };
      const result = await guarded(async () => {
        // Outside the transaction, and creating nothing: the plan and the database-wide extensions.
        if (decision.kind === "assign") await deps.storage.prepare(tenantId, own);
        return commit({
          tenantId,
          expected: current,
          pack: decision.pack.alias,
          status: "active",
          actor,
          from: decision.kind === "assign" ? { kind: "shared" } : null,
          to: decision.kind === "assign" ? own : null,
          provision: decision.kind === "assign" ? own : null,
        });
      });
      if ("kind" in result) return result;
      deps.onChanged(tenantId);
      return {
        kind: "changed",
        outcome,
        assignment: result.assignment,
        relocated: result.relocated,
        held: {},
      };
    },

    async remove(tenantId, actor) {
      const [current, design] = await Promise.all([
        deps.store.get(tenantId),
        deps.activeDesign(tenantId),
      ]);
      const pack = current === null ? undefined : deps.catalog.packs.get(current.pack);
      const servesNow = current !== null && INDUSTRY_PACK_STATUS_SERVES_PACK[current.status];
      const heldInContributed =
        pack !== undefined && servesNow
          ? await deps.storage.heldRecords(tenantId, { kind: "own", manifest: pack.manifest }, [
              ...contributedEntities(pack),
            ])
          : new Map<string, number>();
      const decision = decideRemoval({
        catalog: deps.catalog,
        current,
        designExtends: designParents(design),
        heldInContributed,
      });
      if (decision.kind === "refused") return decision;
      if (decision.kind === "not_assigned")
        return { kind: "unchanged", outcome: "not_assigned", assignment: current };
      if (decision.kind === "retain_read_only" && current?.status === "lapsed") {
        return { kind: "unchanged", outcome: "already_retained", assignment: current };
      }
      const detach = decision.kind === "detach";
      const toStatus: IndustryPackStatus = detach ? "removed" : "lapsed";
      const held = decision.kind === "retain_read_only" ? decision.held : {};
      const outcome: IndustryPackChangeOutcome = detach ? "detached" : "retained_read_only";
      const refusedToRecord = await record({
        tenantId,
        at: now(),
        actor,
        outcome,
        pack: decision.pack.alias,
        fromStatus: current?.status ?? null,
        toStatus,
        held,
      });
      if (refusedToRecord !== null) return refusedToRecord;
      const result = await guarded(() =>
        commit({
          tenantId,
          expected: current,
          pack: decision.pack.alias,
          status: toStatus,
          actor,
          from: detach ? { kind: "own", manifest: decision.pack.manifest } : null,
          to: detach ? { kind: "shared" } : null,
          provision: null,
        }),
      );
      if ("kind" in result) return result;
      deps.onChanged(tenantId);
      return {
        kind: "changed",
        outcome,
        assignment: result.assignment,
        relocated: result.relocated,
        held,
      };
    },
  };
  return {
    ...service,
    assign: (tenantId, packAlias, actor) =>
      classified(() => service.assign(tenantId, packAlias, actor)),
    remove: (tenantId, actor) => classified(() => service.remove(tenantId, actor)),
  };
}
