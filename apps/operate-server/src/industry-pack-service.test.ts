import type { PgConnection } from "@crossengin/kernel-pg";
import { RelocationRefused } from "@crossengin/operate-runtime-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import {
  buildIndustryPackService,
  privilegeRefusal,
  type IndustryPackChangeEvent,
} from "./industry-pack-service.js";
import {
  IndustryPackStoragePrivilegeRefused,
  IndustryPackStorageUnavailable,
  columnIndustryPackStorage,
  type IndustryPackStorage,
  type Residence,
} from "./industry-pack-storage.js";
import type { IndustryPackWrite } from "./industry-pack-store.js";
import {
  buildIndustryPackCatalog,
  type IndustryPackAssignment,
  type IndustryPackCatalog,
} from "./industry-packs.js";
import {
  BUILTIN_PACK_NAMES,
  builtinPackAncestry,
  builtinPackSlug,
  loadBuiltinPack,
} from "./manifest-source.js";

const TENANT = "22222222-2222-4222-8222-222222222222";
let catalogPromise: Promise<IndustryPackCatalog> | null = null;

function coreCatalog(): Promise<IndustryPackCatalog> {
  catalogPromise ??= (async () =>
    buildIndustryPackCatalog({
      deploymentManifest: await loadBuiltinPack("erp-core"),
      aliases: BUILTIN_PACK_NAMES,
      slugOf: builtinPackSlug,
      ancestryOf: builtinPackAncestry,
      load: loadBuiltinPack,
    }))();
  return catalogPromise;
}

interface Harness {
  readonly rows: Map<string, IndustryPackAssignment>;
  readonly events: IndustryPackChangeEvent[];
  readonly relocations: { from: Residence; to: Residence }[];
  readonly changed: string[];
  readonly statements: string[];
  /** Each `prepare`, and whether a transaction was open when it ran. */
  readonly prepares: { inTransaction: boolean }[];
  /** Each `provisionWithin`, with the connection it was handed and whether a transaction was open. */
  readonly provisions: { tx: PgConnection; inTransaction: boolean }[];
  /** The connections the fake handed transaction bodies, so a step can be shown to run on one. */
  readonly transactions: PgConnection[];
  /** Transactions whose body threw, which a real connection rolls back. */
  rolledBack: number;
  inTransaction: boolean;
}

function fakeConn(h: Harness): PgConnection {
  const query: PgConnection["query"] = (async (sql: string, params: readonly unknown[] = []) => {
    assertBindArity(sql, params);
    h.statements.push(sql);
    return { rows: [], rowCount: 0 };
  }) as PgConnection["query"];
  const conn: PgConnection = {
    query,
    async transaction(fn) {
      // A connection of its own, so a step can be shown to have run on the transaction's and not on
      // the pool's (ADR-0557).
      const tx: PgConnection = { ...conn, query };
      h.transactions.push(tx);
      h.inTransaction = true;
      try {
        return await fn(tx);
      } catch (err) {
        h.rolledBack += 1;
        throw err;
      } finally {
        h.inTransaction = false;
      }
    },
    async withAdvisoryLock(_k, fn) {
      return fn();
    },
    async close() {},
  };
  return conn;
}

async function harness(
  opts: {
    current?: IndustryPackAssignment | null;
    held?: Record<string, number>;
    design?: Record<string, unknown> | null;
    tenantStatus?: string | null;
    recordFails?: boolean;
    relocateRefuses?: boolean;
    raceOnLock?: boolean;
    /** Thrown by `prepare` (ADR-0547): the schema could not be created. */
    prepareThrows?: unknown;
    /** Thrown by `heldRecords`: a read the serving role was refused. */
    heldThrows?: unknown;
    /** Thrown by `writeWithin`: the assignment row refused, after the schema was provisioned. */
    writeThrows?: unknown;
  } = {},
) {
  const h: Harness = {
    rows: new Map(),
    events: [],
    relocations: [],
    changed: [],
    statements: [],
    prepares: [],
    provisions: [],
    transactions: [],
    rolledBack: 0,
    inTransaction: false,
  };
  if (opts.current != null) h.rows.set(TENANT, opts.current);
  let revision = opts.current?.revision ?? 0;
  const write = (w: IndustryPackWrite): IndustryPackAssignment => {
    revision += 1;
    const row: IndustryPackAssignment = {
      tenantId: w.tenantId,
      pack: w.pack,
      status: w.status,
      source: w.source,
      changedBy: w.changedBy,
      reason: w.reason,
      assignedAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
      revision,
    };
    h.rows.set(w.tenantId, row);
    return row;
  };
  const storage: IndustryPackStorage = {
    kind: "column",
    async heldRecords(_t, _r, entities) {
      if (opts.heldThrows !== undefined) throw opts.heldThrows;
      return new Map(entities.map((e) => [e, opts.held?.[e] ?? 0] as const));
    },
    async prepare() {
      h.prepares.push({ inTransaction: h.inTransaction });
      if (opts.prepareThrows !== undefined) throw opts.prepareThrows;
    },
    async provisionWithin(tx) {
      h.provisions.push({ tx, inTransaction: h.inTransaction });
    },
    async relocateWithin(_tx, _t, from, to) {
      if (opts.relocateRefuses === true)
        throw new RelocationRefused("shape_differs_and_holds_rows", [
          { table: "sales_order", rows: 2 },
        ]);
      h.relocations.push({ from, to });
      return { moved: [{ table: "ledger_account", rows: 21 }], movedRows: 21 };
    },
    async sweep() {
      return null;
    },
  };
  const service = buildIndustryPackService({
    catalog: await coreCatalog(),
    store: {
      get: async (t) => h.rows.get(t) ?? null,
      getWithin: async (_tx, t) => {
        const row = h.rows.get(t) ?? null;
        return opts.raceOnLock === true && row === null
          ? write({
              tenantId: t,
              pack: "erp-retail",
              status: "active",
              source: "billing",
              changedBy: null,
              reason: "x",
            })
          : row;
      },
      writeWithin: async (_tx, w) => {
        if (opts.writeThrows !== undefined) throw opts.writeThrows;
        return write(w);
      },
    },
    conn: fakeConn(h),
    storage,
    tenantStatus: async () => (opts.tenantStatus === undefined ? "active" : opts.tenantStatus),
    activeDesign: async () => opts.design ?? null,
    record: async (event) => {
      if (opts.recordFails === true) throw new Error("emitter down");
      h.events.push(event);
    },
    onChanged: (t) => h.changed.push(t),
  });
  return { h, service };
}

const OPERATOR = {
  source: "operator" as const,
  personId: "op-1",
  reason: "sold the retail add-on",
};
const BILLING = { source: "billing" as const, personId: null, reason: "stripe line si_1" };

function row(over: Partial<IndustryPackAssignment> = {}): IndustryPackAssignment {
  return {
    tenantId: TENANT,
    pack: "erp-retail",
    status: "active",
    source: "billing",
    changedBy: null,
    reason: "x",
    assignedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    revision: 1,
    ...over,
  };
}

describe("IndustryPackService.assign", () => {
  it("records, moves the company's rows to its own residence, writes and invalidates — in that order", async () => {
    const { h, service } = await harness();
    const result = await service.assign(TENANT, "erp-retail", OPERATOR);
    expect(result).toMatchObject({
      kind: "changed",
      outcome: "assigned",
      relocated: { movedRows: 21 },
    });
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      outcome: "assigned",
      pack: "erp-retail",
      fromStatus: null,
      toStatus: "active",
    });
    expect(h.relocations[0]?.from).toEqual({ kind: "shared" });
    expect(h.relocations[0]?.to.kind).toBe("own");
    expect(h.rows.get(TENANT)).toMatchObject({
      status: "active",
      source: "operator",
      changedBy: "op-1",
    });
    expect(h.changed).toEqual([TENANT]);
    // The write's transaction carries the tenant's context before anything else.
    expect(h.statements[0]).toContain("set_config");
  });

  it("refuses an unrecordable change and writes nothing", async () => {
    const { h, service } = await harness({ recordFails: true });
    expect(await service.assign(TENANT, "erp-retail", BILLING)).toMatchObject({
      error: "audit_unavailable",
    });
    expect(h.rows.size).toBe(0);
    expect(h.changed).toEqual([]);
  });

  it("refuses when the company holds records of an entity the pack redefines", async () => {
    const { h, service } = await harness({ held: { SalesOrder: 4 } });
    expect(await service.assign(TENANT, "erp-retail", OPERATOR)).toMatchObject({
      error: "industry_pack_replaces_held_records",
      held: { SalesOrder: 4 },
    });
    expect(h.events).toEqual([]);
  });

  it("names rows that cannot move, and writes nothing", async () => {
    const { h, service } = await harness({ relocateRefuses: true });
    expect(await service.assign(TENANT, "erp-healthcare", OPERATOR)).toMatchObject({
      error: "industry_pack_records_not_relocatable",
      held: { sales_order: 2 },
    });
    expect(h.rows.size).toBe(0);
  });

  it("answers a concurrent writer with concurrent_change rather than overwriting it", async () => {
    const { service } = await harness({ raceOnLock: true });
    expect(await service.assign(TENANT, "erp-healthcare", OPERATOR)).toMatchObject({
      error: "concurrent_change",
    });
  });

  it("leaves an active assignment unchanged and reactivates a lapsed one without moving rows", async () => {
    const same = await harness({ current: row() });
    expect(await same.service.assign(TENANT, "erp-retail", BILLING)).toMatchObject({
      kind: "unchanged",
      outcome: "already_assigned",
    });
    const lapsed = await harness({ current: row({ status: "lapsed" }) });
    expect(await lapsed.service.assign(TENANT, "erp-retail", BILLING)).toMatchObject({
      outcome: "reactivated",
      relocated: null,
    });
    expect(lapsed.h.relocations).toEqual([]);
    expect(lapsed.h.rows.get(TENANT)).toMatchObject({
      status: "active",
      source: "billing",
      changedBy: null,
    });
  });
});

// ADR-0557. Measured live on `--store pg-columns`: the company's schema was created by a transaction
// of its own before the write's, so every refusal raised inside the write's — a raced revision, rows
// that could not move, a privilege withheld on the assignment row — left a `t_<hex>` schema of empty
// tables behind. It is created inside the write's transaction now, which rolls it back with the rest.
describe("a refused assignment leaves no schema behind (ADR-0557)", () => {
  it("prepares outside any transaction, then creates the schema inside the write's, before the rows move", async () => {
    const { h, service } = await harness();
    expect(await service.assign(TENANT, "erp-retail", OPERATOR)).toMatchObject({
      kind: "changed",
      outcome: "assigned",
    });
    expect(h.prepares).toEqual([{ inTransaction: false }]);
    expect(h.provisions).toHaveLength(1);
    expect(h.provisions[0]?.inTransaction).toBe(true);
    expect(h.provisions[0]?.tx).toBe(h.transactions[0]);
    expect(h.relocations).toHaveLength(1);
  });

  const pgDenied = Object.assign(new Error("permission denied for table tenant_industry_packs"), {
    code: "42501",
  });
  for (const [name, opts, error] of [
    ["rows that cannot move", { relocateRefuses: true }, "industry_pack_records_not_relocatable"],
    ["a concurrent change", { raceOnLock: true }, "concurrent_change"],
    [
      "a privilege withheld on the assignment row",
      { writeThrows: pgDenied },
      "industry_pack_storage_not_permitted",
    ],
  ] as const) {
    it(`creates the schema only inside the transaction that ${name} rolls back`, async () => {
      const { h, service } = await harness(opts);
      expect(await service.assign(TENANT, "erp-healthcare", OPERATOR)).toMatchObject({
        kind: "refused",
        error,
      });
      // Either nothing was provisioned (the race is seen before), or it was provisioned on the very
      // transaction that then rolled back — never on a connection whose commit would outlive it.
      for (const p of h.provisions) {
        expect(p.inTransaction).toBe(true);
        expect(h.transactions).toContain(p.tx);
      }
      expect(h.rolledBack).toBe(1);
      expect(h.rows.size).toBe(name === "a concurrent change" ? 1 : 0);
      expect(h.changed).toEqual([]);
    });
  }

  it("provisions after the revision is confirmed, so a raced change creates nothing at all", async () => {
    const { h, service } = await harness({ raceOnLock: true });
    await service.assign(TENANT, "erp-healthcare", OPERATOR);
    expect(h.provisions).toEqual([]);
  });

  it("refuses a pack the store cannot plan before any transaction opens", async () => {
    const { h, service } = await harness({
      prepareThrows: new IndustryPackStorageUnavailable("cannot plan"),
    });
    expect(await service.assign(TENANT, "erp-healthcare", OPERATOR)).toMatchObject({
      error: "industry_pack_storage_unavailable",
    });
    expect(h.transactions).toEqual([]);
    expect(h.provisions).toEqual([]);
  });

  it("neither prepares nor provisions a reactivation or a removal, which create nothing", async () => {
    const lapsed = await harness({ current: row({ status: "lapsed" }) });
    await lapsed.service.assign(TENANT, "erp-retail", BILLING);
    const removed = await harness({ current: row() });
    await removed.service.remove(TENANT, BILLING);
    for (const { h } of [lapsed, removed]) {
      expect(h.prepares).toEqual([]);
      expect(h.provisions).toEqual([]);
    }
  });
});

describe("IndustryPackService.assign by billing over an operator's assignment (ADR-0527)", () => {
  it("adopts the operator's pack when billing names the same one: recorded, source billing, nothing moved", async () => {
    const { h, service } = await harness({
      current: row({ source: "operator", changedBy: "op-1" }),
    });
    const result = await service.assign(TENANT, "erp-retail", BILLING);
    expect(result).toMatchObject({ kind: "changed", outcome: "adopted", relocated: null });
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      outcome: "adopted",
      fromStatus: "active",
      toStatus: "active",
    });
    expect(h.rows.get(TENANT)).toMatchObject({
      status: "active",
      source: "billing",
      changedBy: null,
    });
    expect(h.relocations).toEqual([]);
    expect(h.changed).toEqual([TENANT]);
    // Adopted once: billing naming it again changes nothing.
    expect(await service.assign(TENANT, "erp-retail", BILLING)).toMatchObject({
      kind: "unchanged",
      outcome: "already_assigned",
    });
  });

  it("does not let an operator re-asserting a billed pack take it from billing", async () => {
    const { h, service } = await harness({ current: row() });
    expect(await service.assign(TENANT, "erp-retail", OPERATOR)).toMatchObject({
      kind: "unchanged",
      outcome: "already_assigned",
    });
    expect(h.rows.get(TENANT)?.source).toBe("billing");
    expect(h.events).toEqual([]);
  });
});

describe("IndustryPackService.remove", () => {
  it("detaches when the company holds nothing the pack contributed, moving its rows back", async () => {
    const { h, service } = await harness({ current: row() });
    const result = await service.remove(TENANT, BILLING);
    expect(result).toMatchObject({ kind: "changed", outcome: "detached" });
    expect(h.rows.get(TENANT)?.status).toBe("removed");
    expect(h.relocations[0]?.from.kind).toBe("own");
    expect(h.relocations[0]?.to).toEqual({ kind: "shared" });
  });

  it("retains the pack read-only while the company holds its records, and does not move anything", async () => {
    const { h, service } = await harness({ current: row(), held: { Product: 7 } });
    const result = await service.remove(TENANT, BILLING);
    expect(result).toMatchObject({
      kind: "changed",
      outcome: "retained_read_only",
      held: { Product: 7 },
    });
    expect(h.rows.get(TENANT)?.status).toBe("lapsed");
    expect(h.relocations).toEqual([]);
    expect(await service.remove(TENANT, BILLING)).toMatchObject({
      kind: "unchanged",
      outcome: "already_retained",
    });
  });

  it("answers not_assigned when there is nothing to remove", async () => {
    const { service } = await harness();
    expect(await service.remove(TENANT, BILLING)).toMatchObject({
      kind: "unchanged",
      outcome: "not_assigned",
    });
  });
});

/** A Postgres privilege refusal as node-postgres raises it: an Error carrying the SQLSTATE. */
function pgError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

// ADR-0547. Measured live on `--store pg-columns` as the confined serving role with no per-tenant
// schema owner: `CREATE SCHEMA` raised `42501 permission denied for database` out of `prepare`, and
// the route answered an unclassified 500. Every step that can meet a withheld privilege now answers a
// named 503 whose body names the remedy and whose cause travels separately, for the log.
describe("a withheld privilege is a named refusal, never a 500 (ADR-0547)", () => {
  it("answers tenant_schema_owner_unset, naming the variable, when no role may create the company's schema", async () => {
    const denied = pgError("permission denied for database crossengin", "42501");
    const { h, service } = await harness({
      prepareThrows: new IndustryPackStoragePrivilegeRefused("tenant_schema_owner_unset", denied),
    });
    const result = await service.assign(TENANT, "erp-pharma", OPERATOR);
    expect(result).toMatchObject({ kind: "refused", error: "tenant_schema_owner_unset" });
    if (result.kind !== "refused") throw new Error("unreachable");
    expect(result.detail).toContain("TENANT_SCHEMA_OWNER=crossengin_tenant_schemas");
    expect(result.detail).toContain("nothing was changed");
    // The cause names the refused object and the SQLSTATE, and stays out of the detail.
    expect(result.cause).toBe("Error sqlstate=42501 (permission denied for database crossengin)");
    expect(result.detail).not.toContain("permission denied");
    expect(h.rows.size).toBe(0);
    expect(h.relocations).toEqual([]);
  });

  it("answers industry_pack_storage_not_permitted for a privilege withheld at any other step", async () => {
    const denied = pgError("permission denied for table sales_order", "42501");
    const held = await (
      await harness({ heldThrows: denied })
    ).service.assign(TENANT, "erp-retail", OPERATOR);
    expect(held).toMatchObject({ kind: "refused", error: "industry_pack_storage_not_permitted" });
    expect(held.kind === "refused" ? held.cause : null).toContain(
      "permission denied for table sales_order",
    );
    const prepared = await (
      await harness({
        prepareThrows: new IndustryPackStoragePrivilegeRefused("privilege_missing", denied),
      })
    ).service.assign(TENANT, "erp-pharma", OPERATOR);
    expect(prepared).toMatchObject({
      kind: "refused",
      error: "industry_pack_storage_not_permitted",
    });
    const removed = await (
      await harness({ current: row(), heldThrows: denied })
    ).service.remove(TENANT, BILLING);
    expect(removed).toMatchObject({
      kind: "refused",
      error: "industry_pack_storage_not_permitted",
    });
  });

  it("still throws a failure that is not a withheld privilege", async () => {
    const { service } = await harness({
      heldThrows: pgError("canceling statement due to statement timeout", "57014"),
    });
    await expect(service.assign(TENANT, "erp-retail", OPERATOR)).rejects.toThrow(
      /statement timeout/,
    );
    expect(privilegeRefusal(new Error("boom"))).toBeNull();
  });

  it("columnIndustryPackStorage names a withheld CREATE by whether a schema owner is configured, in either half", async () => {
    const denied = pgError("permission denied for database crossengin", "42501");
    const registry = (owner: string | null, fail: unknown) =>
      ({
        schemaOwnerRole: owner,
        schemaFor: () => "t_x",
        prepare: async () => {
          throw fail;
        },
        applyWithin: async () => {
          throw fail;
        },
      }) as unknown as Parameters<typeof columnIndustryPackStorage>[0]["registry"];
    const manifest = await loadBuiltinPack("erp-pharma");
    const own: Residence = { kind: "own", manifest };
    for (const [owner, reason] of [
      [null, "tenant_schema_owner_unset"],
      ["crossengin_tenant_schemas", "privilege_missing"],
    ] as const) {
      const storage = columnIndustryPackStorage({
        conn: {} as PgConnection,
        bootSchema: "public",
        deploymentManifest: manifest,
        registry: registry(owner, denied),
      });
      for (const step of [
        () => storage.prepare(TENANT, own),
        () => storage.provisionWithin({} as PgConnection, TENANT, own),
      ]) {
        const thrown = await step().then(
          () => null,
          (e: unknown) => e,
        );
        expect(thrown).toBeInstanceOf(IndustryPackStoragePrivilegeRefused);
        expect((thrown as IndustryPackStoragePrivilegeRefused).reason).toBe(reason);
      }
    }
    // Any other failure passes through unchanged.
    const other = columnIndustryPackStorage({
      conn: {} as PgConnection,
      bootSchema: "public",
      deploymentManifest: manifest,
      registry: registry(null, new Error("connection reset")),
    });
    await expect(other.prepare(TENANT, own)).rejects.toThrow("connection reset");
    await expect(other.provisionWithin({} as PgConnection, TENANT, own)).rejects.toThrow(
      "connection reset",
    );
  });

  it("columnIndustryPackStorage creates the schema only in provisionWithin, on the caller's transaction (ADR-0557)", async () => {
    const manifest = await loadBuiltinPack("erp-pharma");
    const own: Residence = { kind: "own", manifest };
    const calls: { step: string; tx: PgConnection | null }[] = [];
    const tx = {} as PgConnection;
    const application = (applied: boolean) => ({
      tenantId: TENANT,
      schema: "t_x",
      manifestHash: "h",
      applied,
      statements: [],
      uniqueIndexRefusals: [],
      changes: applied
        ? []
        : [
            {
              kind: "column_type_change",
              table: "sales_order",
              column: "total",
              detail: "x",
              blocking: true,
              sql: null,
            },
          ],
    });
    let applied = true;
    const storage = columnIndustryPackStorage({
      conn: {} as PgConnection,
      bootSchema: "public",
      deploymentManifest: manifest,
      registry: {
        schemaOwnerRole: "crossengin_tenant_schemas",
        schemaFor: () => "t_x",
        prepare: async () => {
          calls.push({ step: "prepare", tx: null });
          return null;
        },
        applyWithin: async (given: PgConnection) => {
          calls.push({ step: "applyWithin", tx: given });
          return application(applied);
        },
        ensureServing: async () => {
          throw new Error("an assignment must not provision through the memoising path");
        },
      } as unknown as Parameters<typeof columnIndustryPackStorage>[0]["registry"],
    });
    await storage.prepare(TENANT, own);
    await storage.provisionWithin(tx, TENANT, own);
    expect(calls).toEqual([
      { step: "prepare", tx: null },
      { step: "applyWithin", tx },
    ]);
    // A blocking change is thrown, so the caller's transaction rolls back the schema it created.
    applied = false;
    await expect(storage.provisionWithin(tx, TENANT, own)).rejects.toThrow(
      /schema t_x could not be prepared for this pack: column_type_change sales_order\.total/,
    );
    await expect(storage.provisionWithin(tx, TENANT, own)).rejects.toBeInstanceOf(
      IndustryPackStorageUnavailable,
    );
    // The shared residence needs nothing.
    calls.length = 0;
    await storage.prepare(TENANT, { kind: "shared" });
    await storage.provisionWithin(tx, TENANT, { kind: "shared" });
    expect(calls).toEqual([]);
  });
});
