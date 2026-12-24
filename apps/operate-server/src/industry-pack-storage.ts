import type { PgConnection } from "@crossengin/kernel-pg";
import type { Manifest } from "@crossengin/kernel/manifest";
import {
  countTenantColumnRecords,
  relocateTenantRecords,
  tenantHoldsColumnRecords,
  withTenantContext,
  type RelocationReport,
  type RelocationSide,
  type TenantColumnStoreRegistry,
  type TenantSchemaApplication,
} from "@crossengin/operate-runtime-pg";

/**
 * Where a company's records are kept, and the two things an industry-pack change needs from that:
 * how many it holds of a set of entities, and moving them when the change moves the company
 * (ADR-0523).
 *
 * The two stores differ in exactly one respect that matters here, measured rather than assumed:
 *
 * - `--store pg` keeps every record of every tenant in one `operate_entity_records` table keyed by
 *   `(tenant_id, entity, record_id)`, and a per-tenant gateway is served from that same store. So a
 *   company moving from the deployment's manifest to a pack keeps every record where it is and the
 *   pack's gateway reads it: nothing moves.
 * - `--store pg-columns` keeps a company on the deployment's manifest in the **shared** boot tables,
 *   and serves a company with its own manifest from its **own** schema (ADR-0314), because a pack
 *   redefines entities whose tables share a name with the deployment's and have a different shape.
 *   So the change moves the company's rows between the two, inside the transaction that records it.
 */
export type Residence =
  | { readonly kind: "shared" }
  | { readonly kind: "own"; readonly manifest: Manifest };

export interface IndustryPackStorage {
  readonly kind: "document" | "column";
  /** The company's record count in each entity, where `residence` keeps them. */
  heldRecords(
    tenantId: string,
    residence: Residence,
    entities: readonly string[],
  ): Promise<ReadonlyMap<string, number>>;
  /**
   * What making `residence` ready needs **outside** any transaction, and creates nothing: the plan
   * (a manifest the store cannot serve is refused here, before anything is written) and the
   * database-wide extensions. Called before the write's transaction opens.
   */
  prepare(tenantId: string, residence: Residence): Promise<void>;
  /**
   * Makes `residence` able to receive the company's rows, **inside** the write's transaction
   * (ADR-0557): the company's own schema is created by the transaction that records the assignment,
   * so a refusal anywhere in it — a concurrent change, rows that cannot move, a withheld privilege on
   * the assignment row — rolls the schema back with everything else. It used to be created by a
   * transaction of its own before the write, and every refusal after that left a `t_<hex>` schema of
   * empty tables behind.
   */
  provisionWithin(tx: PgConnection, tenantId: string, residence: Residence): Promise<void>;
  /** Moves the company's rows, inside `tx`; `null` where the store keeps them in one place. */
  relocateWithin(
    tx: PgConnection,
    tenantId: string,
    from: Residence,
    to: Residence,
  ): Promise<RelocationReport | null>;
  /**
   * Moves rows a stale gateway wrote to the shared tables after the company was given a pack — the
   * window between a commit on one replica and another replica noticing it. `null` when there was
   * nothing to move or the store keeps everything in one place.
   */
  sweep(tenantId: string, own: Manifest): Promise<RelocationReport | null>;
}

/** The destination could not be made ready, so nothing was written. */
export class IndustryPackStorageUnavailable extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = "IndustryPackStorageUnavailable";
  }
}

/**
 * The database refused a privilege the change needs (SQLSTATE `42501`), so nothing was written
 * (ADR-0547). `tenant_schema_owner_unset` is the measured case: on `--store pg-columns`, with no
 * per-tenant schema owner, the confined serving role cannot `CREATE SCHEMA` for the company, and the
 * remedy is a variable. Any other `42501` is `privilege_missing`, whose remedy is a grant the log names.
 */
export class IndustryPackStoragePrivilegeRefused extends Error {
  readonly reason: "tenant_schema_owner_unset" | "privilege_missing";
  readonly error: unknown;

  constructor(reason: "tenant_schema_owner_unset" | "privilege_missing", error: unknown) {
    super(error instanceof Error ? error.message : String(error));
    this.name = "IndustryPackStoragePrivilegeRefused";
    this.reason = reason;
    this.error = error;
  }
}

/** The SQLSTATE Postgres answers a refused privilege with. */
export const INSUFFICIENT_PRIVILEGE = "42501";

export function sqlstateOf(err: unknown): string | null {
  const code = (err as { readonly code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : null;
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

/** `--store pg`: one table for every tenant and entity, so nothing ever moves. */
export function documentIndustryPackStorage(
  conn: PgConnection,
  opts: { readonly schema?: string } = {},
): IndustryPackStorage {
  const schema = opts.schema ?? "meta";
  if (!SCHEMA_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
  const table = `${schema}.operate_entity_records`;
  return {
    kind: "document",
    async heldRecords(tenantId, _residence, entities) {
      const out = new Map<string, number>(entities.map((e) => [e, 0] as const));
      if (entities.length === 0) return out;
      const result = await withTenantContext(conn, tenantId, (tx) =>
        tx.query<{ entity: unknown; n: unknown }>(
          `SELECT entity, count(*) AS n FROM ${table} WHERE tenant_id = $1 AND entity = ANY($2::text[]) GROUP BY entity`,
          [tenantId, [...entities]],
        ),
      );
      for (const row of result.rows) out.set(String(row.entity), Number(row.n));
      return out;
    },
    prepare: () => Promise.resolve(),
    provisionWithin: () => Promise.resolve(),
    relocateWithin: () => Promise.resolve(null),
    sweep: () => Promise.resolve(null),
  };
}

/**
 * `--store pg-columns`: the shared boot schema for a company on the deployment's manifest, its own
 * schema otherwise. `registry` is the per-tenant column store registry the gateways are served from,
 * so the schema prepared here is the one the company's gateway will read.
 */
export function columnIndustryPackStorage(input: {
  readonly conn: PgConnection;
  readonly bootSchema: string;
  readonly deploymentManifest: Manifest;
  readonly registry: TenantColumnStoreRegistry;
}): IndustryPackStorage {
  const side = (tenantId: string, residence: Residence): RelocationSide =>
    residence.kind === "shared"
      ? { schema: input.bootSchema, manifest: input.deploymentManifest }
      : { schema: input.registry.schemaFor(tenantId), manifest: residence.manifest };
  return {
    kind: "column",
    async heldRecords(tenantId, residence, entities) {
      return withTenantContext(input.conn, tenantId, (tx) =>
        countTenantColumnRecords(tx, side(tenantId, residence), tenantId, entities),
      );
    },
    async prepare(tenantId, residence) {
      if (residence.kind === "shared") return;
      let refused;
      try {
        refused = await input.registry.prepare(tenantId, residence.manifest);
      } catch (err) {
        throw privilegeRefusedOr(err, input.registry.schemaOwnerRole);
      }
      if (refused !== null) throw unprepared(refused);
    },
    async provisionWithin(tx, tenantId, residence) {
      if (residence.kind === "shared") return;
      let application;
      try {
        application = await input.registry.applyWithin(tx, tenantId, residence.manifest);
      } catch (err) {
        // A privilege the session lacks arrives as a throw out of the DDL — `CREATE SCHEMA` refused
        // the confined role with no owner configured is the measured case — and has already aborted
        // the caller's transaction, so nothing this attempt did survives it.
        throw privilegeRefusedOr(err, input.registry.schemaOwnerRole);
      }
      // A blocking change is answered, not thrown, so it is thrown here: the caller's transaction
      // then rolls back the `CREATE SCHEMA` that preceded the refusal (ADR-0557).
      if (!application.applied) throw unprepared(application);
    },
    async relocateWithin(tx, tenantId, from, to) {
      if (from.kind === to.kind && from.kind === "shared") return null;
      return relocateTenantRecords(tx, {
        tenantId,
        from: side(tenantId, from),
        to: side(tenantId, to),
      });
    },
    async sweep(tenantId, own) {
      return withTenantContext(input.conn, tenantId, async (tx) => {
        const shared = side(tenantId, { kind: "shared" });
        if (!(await tenantHoldsColumnRecords(tx, shared, tenantId))) return null;
        return relocateTenantRecords(tx, {
          tenantId,
          from: shared,
          to: side(tenantId, { kind: "own", manifest: own }),
        });
      });
    },
  };
}

/** A withheld privilege, named by whether a schema owner is configured; any other failure unchanged. */
function privilegeRefusedOr(err: unknown, schemaOwnerRole: string | null): unknown {
  if (sqlstateOf(err) !== INSUFFICIENT_PRIVILEGE) return err;
  return new IndustryPackStoragePrivilegeRefused(
    schemaOwnerRole === null ? "tenant_schema_owner_unset" : "privilege_missing",
    err,
  );
}

/**
 * The refusal, naming each blocking change. Said here rather than left to the `[tenant-schema]` log
 * line, because neither half of an assignment's provisioning goes through the registry's `ensure`,
 * which is what writes that line (ADR-0557).
 */
function unprepared(application: TenantSchemaApplication): IndustryPackStorageUnavailable {
  const blocking = application.changes
    .filter((c) => c.blocking)
    .map((c) => `${c.kind} ${c.table}${c.column === null ? "" : `.${c.column}`}`);
  return new IndustryPackStorageUnavailable(
    `the tenant's own schema ${application.schema} could not be prepared for this pack: ` +
      (blocking.length > 0 ? blocking.join("; ") : "the application was refused"),
  );
}

/**
 * The column storage, which `node.ts` builds lazily because the per-tenant registry it reads is built
 * with the gateways. Throws when a change arrives before that registry exists: on `--store
 * pg-columns` the registry is built whenever per-tenant serving is on, which `--industry-packs`
 * implies, so reaching this is a wiring bug rather than a runtime condition.
 */
export function requireColumnStorage(storage: IndustryPackStorage | null): IndustryPackStorage {
  if (storage === null) {
    throw new IndustryPackStorageUnavailable(
      "the per-tenant column store registry is not built on this deployment",
    );
  }
  return storage;
}
