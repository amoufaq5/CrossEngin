import { requireIsoInstant, type PgConnection } from "@crossengin/kernel-pg";
import { setTenantContextWithin, withTenantContext } from "@crossengin/operate-runtime-pg";

import {
  INDUSTRY_PACK_SOURCES,
  INDUSTRY_PACK_STATUSES,
  type IndustryPackAssignment,
  type IndustryPackSource,
  type IndustryPackStatus,
} from "./industry-packs.js";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

/**
 * The poller's grant, shared with `operate_tenant_manifests` (ADR-0409): both tables answer the same
 * question for it — has what this tenant is served changed — so one read elevation covers both.
 */
const SET_MANIFEST_ACTIVATION_SQL =
  "SELECT set_config('app.platform_manifest_activation', 'on', true)";

const COLUMNS =
  "tenant_id, pack, status, source, changed_by, reason, assigned_at, updated_at, revision";

interface IndustryPackRow {
  readonly tenant_id: unknown;
  readonly pack: unknown;
  readonly status: unknown;
  readonly source: unknown;
  readonly changed_by: unknown;
  readonly reason: unknown;
  readonly assigned_at: unknown;
  readonly updated_at: unknown;
  readonly revision: unknown;
}

/** A stored row this binary cannot read: a status or source the contract does not name. */
export class IndustryPackRowUnreadable extends Error {
  constructor(
    readonly tenantId: string,
    readonly field: string,
  ) {
    super(`meta.tenant_industry_packs row for ${tenantId} is unreadable at ${field}`);
    this.name = "IndustryPackRowUnreadable";
  }
}

function rowToAssignment(row: IndustryPackRow): IndustryPackAssignment {
  const tenantId = String(row.tenant_id);
  const status = String(row.status);
  const source = String(row.source);
  if (!(INDUSTRY_PACK_STATUSES as readonly string[]).includes(status)) {
    throw new IndustryPackRowUnreadable(tenantId, "status");
  }
  if (!(INDUSTRY_PACK_SOURCES as readonly string[]).includes(source)) {
    throw new IndustryPackRowUnreadable(tenantId, "source");
  }
  const revision = Number(row.revision);
  if (!Number.isInteger(revision) || revision < 1)
    throw new IndustryPackRowUnreadable(tenantId, "revision");
  return {
    tenantId,
    pack: String(row.pack),
    status: status as IndustryPackStatus,
    source: source as IndustryPackSource,
    changedBy: typeof row.changed_by === "string" ? row.changed_by : null,
    reason: typeof row.reason === "string" ? row.reason : null,
    assignedAt: requireIsoInstant(row.assigned_at, "assigned_at"),
    updatedAt: requireIsoInstant(row.updated_at, "updated_at"),
    revision,
  };
}

/** What one write sets. The revision and timestamps are the store's, never the caller's. */
export interface IndustryPackWrite {
  readonly tenantId: string;
  readonly pack: string;
  readonly status: IndustryPackStatus;
  readonly source: IndustryPackSource;
  readonly changedBy: string | null;
  readonly reason: string | null;
}

/**
 * `meta.tenant_industry_packs`: one row per company that has ever been given a pack (ADR-0523).
 *
 * Every statement runs under the row's own tenant context, because the table's isolation policy is
 * its only write arm — the confined serving role could otherwise neither read nor write a row
 * (ADR-0335's class). The one cross-tenant read, `watermarks`, claims the activation poller's grant.
 */
export class PostgresIndustryPackStore {
  private readonly conn: PgConnection;
  private readonly schema: string;

  constructor(conn: PgConnection, opts: { readonly schema?: string } = {}) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.conn = conn;
    this.schema = schema;
  }

  private get table(): string {
    return `${this.schema}.tenant_industry_packs`;
  }

  async get(tenantId: string): Promise<IndustryPackAssignment | null> {
    return withTenantContext(this.conn, tenantId, (tx) => this.getWithin(tx, tenantId));
  }

  /** The row inside a transaction that already carries `tenantId`'s context, locked for the write. */
  async getWithin(
    tx: PgConnection,
    tenantId: string,
    lock = false,
  ): Promise<IndustryPackAssignment | null> {
    const result = await tx.query<IndustryPackRow>(
      `SELECT ${COLUMNS} FROM ${this.table} WHERE tenant_id = $1${lock ? " FOR UPDATE" : ""}`,
      [tenantId],
    );
    const row = result.rows[0];
    return row === undefined ? null : rowToAssignment(row);
  }

  /**
   * Writes the assignment inside `tx`, guarded on the revision the caller read: `null` means *there
   * was no row*. Answers the row written, or `null` when another writer got there first — the row is
   * the lock (ADR-0321), so two consoles, or a console and billing, cannot both win.
   */
  async writeWithin(
    tx: PgConnection,
    write: IndustryPackWrite,
    expectedRevision: number | null,
  ): Promise<IndustryPackAssignment | null> {
    await setTenantContextWithin(tx, write.tenantId);
    const result =
      expectedRevision === null
        ? await tx.query<IndustryPackRow>(
            `INSERT INTO ${this.table} (tenant_id, pack, status, source, changed_by, reason)` +
              ` VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (tenant_id) DO NOTHING RETURNING ${COLUMNS}`,
            [write.tenantId, write.pack, write.status, write.source, write.changedBy, write.reason],
          )
        : await tx.query<IndustryPackRow>(
            `UPDATE ${this.table} SET pack = $2, status = $3, source = $4, changed_by = $5, reason = $6,` +
              ` updated_at = now(), revision = revision + 1,` +
              ` assigned_at = CASE WHEN pack = $2 THEN assigned_at ELSE now() END` +
              ` WHERE tenant_id = $1 AND revision = $7 RETURNING ${COLUMNS}`,
            [
              write.tenantId,
              write.pack,
              write.status,
              write.source,
              write.changedBy,
              write.reason,
              expectedRevision,
            ],
          );
    const row = result.rows[0];
    return row === undefined ? null : rowToAssignment(row);
  }

  /**
   * One string per company that has a row, changing whenever the row does: the second half of the
   * activation poller's watermark, so a pack assigned or removed on one replica invalidates the
   * others' cached gateways the way an activated design does.
   */
  async watermarks(): Promise<ReadonlyMap<string, string>> {
    const result = await this.conn.transaction(async (tx) => {
      await tx.query(SET_MANIFEST_ACTIVATION_SQL);
      return tx.query<{ tenant_id: unknown; pack: unknown; status: unknown; revision: unknown }>(
        `SELECT tenant_id, pack, status, revision FROM ${this.table}`,
      );
    });
    const out = new Map<string, string>();
    for (const row of result.rows) {
      if (typeof row.tenant_id !== "string") continue;
      out.set(row.tenant_id, `${String(row.pack)}:${String(row.status)}:${String(row.revision)}`);
    }
    return out;
  }
}
