import {
  readRows,
  requireIsoInstant,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

import {
  ReportDefinitionSchema,
  SAVED_REPORT_SHARINGS,
  type ReportDefinition,
  type SavedReportSharing,
} from "./report-builder-model.js";

/**
 * Saved reports (ADR-0578), over `meta.saved_reports`. One row per report, per company: its name,
 * its owner, who it is shared with, and the definition — which is **only** a definition: a report
 * stores no figures, because every viewer runs it under their own grants and a stored answer would
 * be one person's view handed to another.
 *
 * Every statement runs under the tenant's own context so the isolation policy confines it, and names
 * `tenant_id` itself beside RLS (ADR-0333). An edit is conditional on the version the editor loaded:
 * the `UPDATE` re-asserts it in its own predicate, so two editors cannot both land and a shared link
 * (`/reports/builder/<id>`) keeps naming the same report whatever is edited.
 */

export interface SavedReport {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly description: string | null;
  readonly entity: string;
  readonly ownerId: string;
  readonly sharing: SavedReportSharing;
  readonly sharedRoles: readonly string[];
  readonly definition: ReportDefinition;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

export interface SavedReportInput {
  readonly name: string;
  readonly description: string | null;
  readonly sharing: SavedReportSharing;
  readonly sharedRoles: readonly string[];
  readonly definition: ReportDefinition;
}

export type SavedReportUpdate =
  | { readonly kind: "updated"; readonly report: SavedReport }
  | { readonly kind: "not_found" }
  | { readonly kind: "version_conflict"; readonly currentVersion: number };

/** Most saved reports one company keeps; a full catalog refuses a new one by name. */
export const SAVED_REPORT_CATALOG_LIMIT = 1_000;

export interface SavedReportStorePort {
  /** Every saved report the company holds, most recently changed first. */
  list(tenantId: string): Promise<readonly SavedReport[]>;
  get(tenantId: string, id: string): Promise<SavedReport | null>;
  count(tenantId: string): Promise<number>;
  create(tenantId: string, ownerId: string, input: SavedReportInput): Promise<SavedReport>;
  update(
    tenantId: string,
    id: string,
    expectedVersion: number,
    actor: string,
    input: SavedReportInput,
  ): Promise<SavedReportUpdate>;
  remove(tenantId: string, id: string): Promise<boolean>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether a string can name a saved report at all; anything else is answered as absent before a read. */
export function isSavedReportId(id: string): boolean {
  return UUID.test(id);
}

function str(row: Record<string, unknown>, key: string): string {
  const v = row[key];
  if (typeof v !== "string") throw new Error(`saved report row is missing ${key}`);
  return v;
}

function textArray(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === "string") {
    const inner = value.replace(/^\{|\}$/g, "").trim();
    return inner.length === 0 ? [] : inner.split(",").map((s) => s.replace(/"/g, "").trim());
  }
  throw new Error("saved report row carries an unreadable shared_roles");
}

export function rowToSavedReport(row: Record<string, unknown>): SavedReport {
  const sharing = str(row, "sharing");
  if (!(SAVED_REPORT_SHARINGS as readonly string[]).includes(sharing)) {
    throw new Error("saved report row carries an unknown sharing");
  }
  const version = typeof row["version"] === "number" ? row["version"] : Number(row["version"]);
  if (!Number.isSafeInteger(version) || version < 1)
    throw new Error("saved report row carries an unreadable version");
  const definition = ReportDefinitionSchema.parse(row["definition"]);
  return {
    id: str(row, "id"),
    tenantId: str(row, "tenant_id"),
    name: str(row, "name"),
    description: typeof row["description"] === "string" ? row["description"] : null,
    entity: str(row, "entity"),
    ownerId: str(row, "owner_id"),
    sharing: sharing as SavedReportSharing,
    sharedRoles: textArray(row["shared_roles"]),
    definition,
    version,
    createdAt: requireIsoInstant(row["created_at"], "created_at"),
    updatedAt: requireIsoInstant(row["updated_at"], "updated_at"),
    updatedBy: str(row, "updated_by"),
  };
}

const COLUMNS =
  "id, tenant_id, name, description, entity, owner_id, sharing, shared_roles, definition, version, created_at, updated_at, updated_by";
const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

export interface PostgresSavedReportStoreOptions {
  readonly schema?: string;
  /** Where a row this store cannot read is reported. Required: a silent drop is the defect. */
  readonly onUnreadable: UnreadableRowReporter;
}

export class PostgresSavedReportStore implements SavedReportStorePort {
  private readonly table: string;
  private readonly onUnreadable: UnreadableRowReporter;

  constructor(
    private readonly conn: PgConnection,
    options: PostgresSavedReportStoreOptions,
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.table = `"${schema}"."saved_reports"`;
    this.onUnreadable = options.onUnreadable;
  }

  async list(tenantId: string): Promise<readonly SavedReport[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${COLUMNS} FROM ${this.table} WHERE tenant_id = $1 ORDER BY updated_at DESC, id LIMIT $2`,
        [tenantId, SAVED_REPORT_CATALOG_LIMIT],
      );
      return readRows(res.rows, rowToSavedReport, (r) => textIdentity(r, "id"), this.onUnreadable);
    });
  }

  async get(tenantId: string, id: string): Promise<SavedReport | null> {
    if (!isSavedReportId(id)) return null;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${COLUMNS} FROM ${this.table} WHERE tenant_id = $1 AND id = $2::uuid`,
        [tenantId, id],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToSavedReport(row);
    });
  }

  async count(tenantId: string): Promise<number> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<{ readonly n: string | number }>(
        `SELECT count(*) AS n FROM ${this.table} WHERE tenant_id = $1`,
        [tenantId],
      );
      return Number(res.rows[0]?.n ?? 0);
    });
  }

  async create(tenantId: string, ownerId: string, input: SavedReportInput): Promise<SavedReport> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `INSERT INTO ${this.table} (tenant_id, name, description, entity, owner_id, sharing, shared_roles, definition, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8::jsonb, $9)
         RETURNING ${COLUMNS}`,
        [
          tenantId,
          input.name,
          input.description,
          input.definition.entity,
          ownerId,
          input.sharing,
          [...input.sharedRoles],
          JSON.stringify(input.definition),
          ownerId,
        ],
      );
      const row = res.rows[0];
      if (row === undefined) throw new Error("saving the report returned no row");
      return rowToSavedReport(row);
    });
  }

  async update(
    tenantId: string,
    id: string,
    expectedVersion: number,
    actor: string,
    input: SavedReportInput,
  ): Promise<SavedReportUpdate> {
    if (!isSavedReportId(id)) return { kind: "not_found" };
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `UPDATE ${this.table}
            SET name = $4, description = $5, entity = $6, sharing = $7, shared_roles = $8::text[],
                definition = $9::jsonb, version = version + 1, updated_at = now(), updated_by = $10
          WHERE tenant_id = $1 AND id = $2::uuid AND version = $3
          RETURNING ${COLUMNS}`,
        [
          tenantId,
          id,
          expectedVersion,
          input.name,
          input.description,
          input.definition.entity,
          input.sharing,
          [...input.sharedRoles],
          JSON.stringify(input.definition),
          actor,
        ],
      );
      const row = res.rows[0];
      if (row !== undefined) return { kind: "updated", report: rowToSavedReport(row) };
      // A zero-row update is either a stale version or no report: asked, not guessed (ADR-0334).
      const current = await tx.query<{ readonly version: number | string }>(
        `SELECT version FROM ${this.table} WHERE tenant_id = $1 AND id = $2::uuid`,
        [tenantId, id],
      );
      const found = current.rows[0];
      return found === undefined
        ? { kind: "not_found" }
        : { kind: "version_conflict", currentVersion: Number(found.version) };
    });
  }

  async remove(tenantId: string, id: string): Promise<boolean> {
    if (!isSavedReportId(id)) return false;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query(
        `DELETE FROM ${this.table} WHERE tenant_id = $1 AND id = $2::uuid`,
        [tenantId, id],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }
}

/** The same contract in memory, for tests and for a gateway built without a database. */
export class InMemorySavedReportStore implements SavedReportStorePort {
  private readonly rows = new Map<string, SavedReport>();
  private seq = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  list(tenantId: string): Promise<readonly SavedReport[]> {
    return Promise.resolve(
      [...this.rows.values()]
        .filter((r) => r.tenantId === tenantId)
        .sort((a, b) =>
          a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : a.id.localeCompare(b.id),
        )
        .slice(0, SAVED_REPORT_CATALOG_LIMIT),
    );
  }

  get(tenantId: string, id: string): Promise<SavedReport | null> {
    const r = this.rows.get(id);
    return Promise.resolve(r !== undefined && r.tenantId === tenantId ? r : null);
  }

  count(tenantId: string): Promise<number> {
    return Promise.resolve([...this.rows.values()].filter((r) => r.tenantId === tenantId).length);
  }

  create(tenantId: string, ownerId: string, input: SavedReportInput): Promise<SavedReport> {
    this.seq += 1;
    const at = this.now().toISOString();
    const id = `00000000-0000-4000-8000-${this.seq.toString(16).padStart(12, "0")}`;
    const report: SavedReport = {
      id,
      tenantId,
      ...input,
      entity: input.definition.entity,
      ownerId,
      version: 1,
      createdAt: at,
      updatedAt: at,
      updatedBy: ownerId,
    };
    this.rows.set(id, report);
    return Promise.resolve(report);
  }

  update(
    tenantId: string,
    id: string,
    expectedVersion: number,
    actor: string,
    input: SavedReportInput,
  ): Promise<SavedReportUpdate> {
    const r = this.rows.get(id);
    if (r === undefined || r.tenantId !== tenantId) return Promise.resolve({ kind: "not_found" });
    if (r.version !== expectedVersion)
      return Promise.resolve({ kind: "version_conflict", currentVersion: r.version });
    const next: SavedReport = {
      ...r,
      ...input,
      entity: input.definition.entity,
      version: r.version + 1,
      updatedAt: this.now().toISOString(),
      updatedBy: actor,
    };
    this.rows.set(id, next);
    return Promise.resolve({ kind: "updated", report: next });
  }

  remove(tenantId: string, id: string): Promise<boolean> {
    const r = this.rows.get(id);
    if (r === undefined || r.tenantId !== tenantId) return Promise.resolve(false);
    this.rows.delete(id);
    return Promise.resolve(true);
  }
}
