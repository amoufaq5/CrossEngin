import {
  readRowsWithUnreadable,
  requireIsoInstant,
  textIdentity,
  isoInstant,
  type PgConnection,
  type UnreadableRow,
} from "@crossengin/kernel-pg";
import type { SubjectErasureScheduledDeletion } from "@crossengin/operate-runtime";
import { setTenantContextWithin, withTenantContext } from "@crossengin/operate-runtime-pg";

/**
 * `meta.subject_erasure_retentions` (ADR-0621): the records a person's erasure kept under an
 * obligation with a fixed period, and when each may be deleted.
 *
 * Every statement runs under the row's own tenant context and names the tenant in its predicate,
 * beside RLS (ADR-0331): the table's isolation policy is its only arm, so as the confined serving role
 * a bare statement would see no row and write none (ADR-0335). The schedule is written inside the
 * erasure's own transaction (`scheduleWithin`), so a record is scheduled exactly when it was kept.
 *
 * Statuses: `scheduled` — waiting for `retain_until`; `deleted` — the sweep deleted the record;
 * `gone` — the record was already gone when its time came; `failed` — the delete was refused (a
 * document lock, a `restrict` reference, a missing grant) and a person has to look. A transient
 * failure stays `scheduled` with `attempts` and `last_error`, and is tried again next pass.
 */
export const SUBJECT_ERASURE_RETENTION_STATUSES = ["scheduled", "deleted", "gone", "failed"] as const;
export type SubjectErasureRetentionStatus = (typeof SUBJECT_ERASURE_RETENTION_STATUSES)[number];

export interface SubjectErasureRetention {
  readonly id: string;
  readonly tenantId: string;
  readonly requestId: string;
  readonly entity: string;
  readonly recordId: string;
  readonly obligation: string;
  readonly retainUntil: string;
  readonly depth: number;
  readonly status: SubjectErasureRetentionStatus;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly completedAt: string | null;
}

interface SubjectErasureRetentionRow {
  readonly id: string;
  readonly tenant_id: string;
  readonly request_id: string;
  readonly entity: string;
  readonly record_id: string;
  readonly obligation: string;
  readonly retain_until: unknown;
  readonly depth: number;
  readonly status: string;
  readonly attempts: number;
  readonly last_error: string | null;
  readonly completed_at: unknown;
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const COLUMNS = `id::text AS id, tenant_id::text AS tenant_id, request_id, entity, record_id, obligation,
  retain_until, depth, status, attempts, last_error, completed_at`;
/** The longest `last_error` the column admits; a longer refusal detail is cut, never refused. */
export const RETENTION_LAST_ERROR_MAX = 300;

function isStatus(s: string): s is SubjectErasureRetentionStatus {
  return (SUBJECT_ERASURE_RETENTION_STATUSES as readonly string[]).includes(s);
}

function rowToRetention(row: SubjectErasureRetentionRow): SubjectErasureRetention {
  if (!isStatus(row.status)) throw new Error(`status: not a retention status`);
  if (!Number.isInteger(row.depth) || row.depth < 0) throw new Error("depth: not a whole number");
  return {
    id: row.id,
    tenantId: row.tenant_id,
    requestId: row.request_id,
    entity: row.entity,
    recordId: row.record_id,
    obligation: row.obligation,
    retainUntil: requireIsoInstant(row.retain_until, "retain_until"),
    depth: row.depth,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    completedAt: isoInstant(row.completed_at),
  };
}

function lastErrorOf(text: string): string {
  const t = text.trim();
  return (t.length === 0 ? "unstated" : t).slice(0, RETENTION_LAST_ERROR_MAX);
}

/** A page of schedule rows, with the rows the reader refused counted rather than dropped (ADR-0373). */
export interface SubjectErasureRetentionPage {
  readonly records: readonly SubjectErasureRetention[];
  readonly unreadable: readonly UnreadableRow[];
}

export class PostgresSubjectErasureRetentionStore {
  private readonly table: string;

  constructor(
    private readonly conn: PgConnection,
    options: { readonly schema?: string } = {},
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.table = `"${schema}"."subject_erasure_retentions"`;
  }

  /**
   * Schedules the deletions one erasure decided, inside the erasure's own transaction. A record kept
   * by an earlier erasure too keeps the **later** of the two dates, and is scheduled again whatever
   * its row said: two obligations over one record end when the longer one does.
   */
  async scheduleWithin(
    tx: PgConnection,
    tenantId: string,
    requestId: string,
    rows: readonly SubjectErasureScheduledDeletion[],
  ): Promise<void> {
    if (rows.length === 0) return;
    await setTenantContextWithin(tx, tenantId);
    for (const row of rows) {
      await tx.query(
        `INSERT INTO ${this.table}
           (tenant_id, request_id, entity, record_id, obligation, retain_until, depth)
         VALUES ($1::uuid, $2, $3, $4, $5, $6::timestamptz, $7)
         ON CONFLICT (tenant_id, entity, record_id) DO UPDATE
            SET request_id = EXCLUDED.request_id,
                obligation = EXCLUDED.obligation,
                retain_until = GREATEST(subject_erasure_retentions.retain_until, EXCLUDED.retain_until),
                depth = EXCLUDED.depth,
                status = 'scheduled',
                attempts = 0,
                last_error = NULL,
                completed_at = NULL,
                updated_at = now()`,
        [tenantId, requestId, row.entity, row.recordId, row.obligation, row.retainUntil, row.depth],
      );
    }
  }

  /** The schedule rows whose time has come, deepest first, then oldest first. */
  async due(tenantId: string, now: string, limit: number): Promise<SubjectErasureRetentionPage> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<SubjectErasureRetentionRow>(
        `SELECT ${COLUMNS} FROM ${this.table}
          WHERE tenant_id = $1::uuid AND status = 'scheduled' AND retain_until <= $2::timestamptz
          ORDER BY depth DESC, retain_until ASC, id ASC
          LIMIT $3`,
        [tenantId, now, limit],
      );
      return readRowsWithUnreadable(res.rows, rowToRetention, (row) => textIdentity(row, "id"));
    });
  }

  /** Every schedule row of one tenant, soonest first: what the subject-access role is shown. */
  async list(tenantId: string, limit: number): Promise<SubjectErasureRetentionPage> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<SubjectErasureRetentionRow>(
        `SELECT ${COLUMNS} FROM ${this.table}
          WHERE tenant_id = $1::uuid
          ORDER BY retain_until ASC, id ASC
          LIMIT $2`,
        [tenantId, limit],
      );
      return readRowsWithUnreadable(res.rows, rowToRetention, (row) => textIdentity(row, "id"));
    });
  }

  /** The record was deleted. Only from `scheduled`, so two sweeps cannot both record it. */
  async markDeleted(tenantId: string, id: string, at: string): Promise<boolean> {
    return this.finish(tenantId, id, "deleted", at);
  }

  /** The record was already gone when its time came. */
  async markGone(tenantId: string, id: string, at: string): Promise<boolean> {
    return this.finish(tenantId, id, "gone", at);
  }

  private async finish(
    tenantId: string,
    id: string,
    to: "deleted" | "gone",
    at: string,
  ): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res =
        to === "deleted"
          ? await tx.query(
              `UPDATE ${this.table}
                  SET status = 'deleted', completed_at = $3::timestamptz, last_error = NULL,
                      attempts = attempts + 1, updated_at = now()
                WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'scheduled'`,
              [tenantId, id, at],
            )
          : await tx.query(
              `UPDATE ${this.table}
                  SET status = 'gone', completed_at = $3::timestamptz, last_error = NULL,
                      attempts = attempts + 1, updated_at = now()
                WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'scheduled'`,
              [tenantId, id, at],
            );
      return (res.rowCount ?? 0) > 0;
    });
  }

  /** The delete was refused in a way the next pass would meet again: a person has to look. */
  async markFailed(tenantId: string, id: string, error: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query(
        `UPDATE ${this.table}
            SET status = 'failed', last_error = $3, attempts = attempts + 1, updated_at = now()
          WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'scheduled'`,
        [tenantId, id, lastErrorOf(error)],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  /** A transient failure: the row stays scheduled and is tried again next pass. */
  async noteAttempt(tenantId: string, id: string, error: string): Promise<void> {
    await withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `UPDATE ${this.table}
            SET last_error = $3, attempts = attempts + 1, updated_at = now()
          WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'scheduled'`,
        [tenantId, id, lastErrorOf(error)],
      );
    });
  }
}
