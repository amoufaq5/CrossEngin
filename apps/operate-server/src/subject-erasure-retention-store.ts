import {
  readRowsWithUnreadable,
  requireIsoInstant,
  textIdentity,
  isoInstant,
  type PgConnection,
  type UnreadableRow,
} from "@crossengin/kernel-pg";
import type {
  SubjectErasureScheduleEntry,
  SubjectErasureScheduledDeletion,
  SubjectErasureScheduleStatus,
} from "@crossengin/operate-runtime";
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
 *
 * Actions (ADR-0629): `delete` deletes the record when `retain_until` passes; `review` — an obligation
 * with no fixed period — puts the record in front of a person then, and moves `retain_until` on by the
 * obligation's review interval. A review row is never deleted and never completes.
 *
 * Claims (ADR-0629): a sweep **claims** the due rows it is about to act on (`claimed_by`,
 * `claim_expires_at`) in one transaction that skips rows another replica holds, so two replicas never
 * act on one row; every finishing write requires the claim it was made under and clears it, so a sweep
 * whose claim lapsed and was taken by another cannot overwrite that sweep's outcome. A claim that lapses
 * (a replica that died mid-pass) is taken by the next sweep.
 *
 * No statement here deletes a row: the table is fenced against a tenant `DELETE` (ADR-0629), and only
 * the whole-tenant erasure, as the deletion role, removes rows.
 */
export const SUBJECT_ERASURE_RETENTION_STATUSES = ["scheduled", "deleted", "gone", "failed"] as const;
export type SubjectErasureRetentionStatus = (typeof SUBJECT_ERASURE_RETENTION_STATUSES)[number];
export const SUBJECT_ERASURE_RETENTION_ACTIONS = ["delete", "review"] as const;
export type SubjectErasureRetentionAction = (typeof SUBJECT_ERASURE_RETENTION_ACTIONS)[number];
/** How long a sweep's claim on a row lasts: far beyond one pass, short enough that a dead replica's rows return. */
export const SUBJECT_ERASURE_RETENTION_CLAIM_MS = 15 * 60 * 1000;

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
  readonly action: SubjectErasureRetentionAction;
  readonly attempts: number;
  readonly remindersSent: number;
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
  readonly action: string;
  readonly attempts: number;
  readonly reminders_sent: number;
  readonly last_error: string | null;
  readonly completed_at: unknown;
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const COLUMNS = `id::text AS id, tenant_id::text AS tenant_id, request_id, entity, record_id, obligation,
  retain_until, depth, status, action, attempts, reminders_sent, last_error, completed_at`;
const CLAIMANT_MAX = 200;
/** The longest `last_error` the column admits; a longer refusal detail is cut, never refused. */
export const RETENTION_LAST_ERROR_MAX = 300;

function isStatus(s: string): s is SubjectErasureRetentionStatus {
  return (SUBJECT_ERASURE_RETENTION_STATUSES as readonly string[]).includes(s);
}

function isAction(s: string): s is SubjectErasureRetentionAction {
  return (SUBJECT_ERASURE_RETENTION_ACTIONS as readonly string[]).includes(s);
}

function rowToRetention(row: SubjectErasureRetentionRow): SubjectErasureRetention {
  if (!isStatus(row.status)) throw new Error(`status: not a retention status`);
  if (!isAction(row.action)) throw new Error(`action: not a retention action`);
  if (!Number.isInteger(row.depth) || row.depth < 0) throw new Error("depth: not a whole number");
  if (!Number.isInteger(row.reminders_sent) || row.reminders_sent < 0)
    throw new Error("reminders_sent: not a whole number");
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
    action: row.action,
    attempts: row.attempts,
    remindersSent: row.reminders_sent,
    lastError: row.last_error,
    completedAt: isoInstant(row.completed_at),
  };
}

/** What the schedule route shows of a row: everything but the tenant and the walk depth. */
export function scheduleEntryOf(r: SubjectErasureRetention): SubjectErasureScheduleEntry {
  return {
    id: r.id,
    requestId: r.requestId,
    entity: r.entity,
    recordId: r.recordId,
    obligation: r.obligation,
    action: r.action,
    retainUntil: r.retainUntil,
    status: r.status,
    attempts: r.attempts,
    remindersSent: r.remindersSent,
    lastError: r.lastError,
    completedAt: r.completedAt,
  };
}

function checkClaimant(claimant: string): void {
  if (claimant.length === 0 || claimant.length > CLAIMANT_MAX)
    throw new Error(`a claimant is 1 to ${CLAIMANT_MAX.toString()} characters`);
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
           (tenant_id, request_id, entity, record_id, obligation, retain_until, depth, action)
         VALUES ($1::uuid, $2, $3, $4, $5, $6::timestamptz, $7, $8)
         ON CONFLICT (tenant_id, entity, record_id) DO UPDATE
            SET request_id = EXCLUDED.request_id,
                obligation = EXCLUDED.obligation,
                retain_until = GREATEST(subject_erasure_retentions.retain_until, EXCLUDED.retain_until),
                depth = EXCLUDED.depth,
                action = EXCLUDED.action,
                status = 'scheduled',
                attempts = 0,
                reminders_sent = 0,
                last_error = NULL,
                completed_at = NULL,
                claimed_by = NULL,
                claim_expires_at = NULL,
                updated_at = now()`,
        [
          tenantId,
          requestId,
          row.entity,
          row.recordId,
          row.obligation,
          row.retainUntil,
          row.depth,
          row.action,
        ],
      );
    }
  }

  /**
   * Claims the schedule rows whose time has come, deepest first, then oldest first, for `claimant` until
   * `claimMs` from now on the database's clock. One transaction: the read locks the rows it returns and
   * skips rows another transaction holds, and an unexpired claim is skipped too, so two replicas claim
   * disjoint rows. A row the reader refuses is counted and not claimed.
   */
  async claimDue(
    tenantId: string,
    now: string,
    limit: number,
    claimant: string,
    claimMs: number = SUBJECT_ERASURE_RETENTION_CLAIM_MS,
  ): Promise<SubjectErasureRetentionPage> {
    checkClaimant(claimant);
    if (!Number.isInteger(claimMs) || claimMs < 1) throw new Error("claimMs must be a positive integer");
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<SubjectErasureRetentionRow>(
        `SELECT ${COLUMNS} FROM ${this.table}
          WHERE tenant_id = $1::uuid AND status = 'scheduled' AND retain_until <= $2::timestamptz
            AND (claim_expires_at IS NULL OR claim_expires_at <= now())
          ORDER BY depth DESC, retain_until ASC, id ASC
          LIMIT $3
          FOR UPDATE SKIP LOCKED`,
        [tenantId, now, limit],
      );
      const page = readRowsWithUnreadable(res.rows, rowToRetention, (row) => textIdentity(row, "id"));
      if (page.records.length > 0) {
        await tx.query(
          `UPDATE ${this.table}
              SET claimed_by = $3,
                  claim_expires_at = now() + ($4::integer * interval '1 millisecond'),
                  updated_at = now()
            WHERE tenant_id = $1::uuid AND id = ANY($2::uuid[])`,
          [tenantId, page.records.map((r) => r.id), claimant, claimMs],
        );
      }
      return page;
    });
  }

  /**
   * The schedule rows of one tenant, soonest first, optionally of some statuses: what the subject-access
   * role is shown (ADR-0629).
   */
  async list(
    tenantId: string,
    limit: number,
    statuses: readonly SubjectErasureScheduleStatus[] | null = null,
  ): Promise<SubjectErasureRetentionPage> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<SubjectErasureRetentionRow>(
        `SELECT ${COLUMNS} FROM ${this.table}
          WHERE tenant_id = $1::uuid AND ($3::text[] IS NULL OR status = ANY($3::text[]))
          ORDER BY retain_until ASC, id ASC
          LIMIT $2`,
        [tenantId, limit, statuses === null ? null : [...statuses]],
      );
      return readRowsWithUnreadable(res.rows, rowToRetention, (row) => textIdentity(row, "id"));
    });
  }

  /** The record was deleted. Only from `scheduled`, and only under the claim the delete was made under. */
  async markDeleted(tenantId: string, id: string, claimant: string, at: string): Promise<boolean> {
    return this.finish(tenantId, id, claimant, "deleted", at);
  }

  /** The record was already gone when its time came. */
  async markGone(tenantId: string, id: string, claimant: string, at: string): Promise<boolean> {
    return this.finish(tenantId, id, claimant, "gone", at);
  }

  private async finish(
    tenantId: string,
    id: string,
    claimant: string,
    to: "deleted" | "gone",
    at: string,
  ): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res =
        to === "deleted"
          ? await tx.query(
              `UPDATE ${this.table}
                  SET status = 'deleted', completed_at = $4::timestamptz, last_error = NULL,
                      attempts = attempts + 1, claimed_by = NULL, claim_expires_at = NULL,
                      updated_at = now()
                WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'scheduled'
                  AND action = 'delete' AND claimed_by = $3`,
              [tenantId, id, claimant, at],
            )
          : await tx.query(
              `UPDATE ${this.table}
                  SET status = 'gone', completed_at = $4::timestamptz, last_error = NULL,
                      attempts = attempts + 1, claimed_by = NULL, claim_expires_at = NULL,
                      updated_at = now()
                WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'scheduled'
                  AND action = 'delete' AND claimed_by = $3`,
              [tenantId, id, claimant, at],
            );
      return (res.rowCount ?? 0) > 0;
    });
  }

  /** Gives up this sweep's claim on rows it will not act on this pass, counting no attempt. */
  async release(tenantId: string, ids: readonly string[], claimant: string): Promise<void> {
    if (ids.length === 0) return;
    await withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `UPDATE ${this.table}
            SET claimed_by = NULL, claim_expires_at = NULL, updated_at = now()
          WHERE tenant_id = $1::uuid AND id = ANY($2::uuid[]) AND claimed_by = $3`,
        [tenantId, [...ids], claimant],
      );
    });
  }

  /** The delete was refused in a way the next pass would meet again: a person has to look. */
  async markFailed(tenantId: string, id: string, claimant: string, error: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query(
        `UPDATE ${this.table}
            SET status = 'failed', last_error = $4, attempts = attempts + 1,
                claimed_by = NULL, claim_expires_at = NULL, updated_at = now()
          WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'scheduled' AND claimed_by = $3`,
        [tenantId, id, claimant, lastErrorOf(error)],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  /** A transient failure: the row stays scheduled, its claim is released, and it is tried again next pass. */
  async noteAttempt(tenantId: string, id: string, claimant: string, error: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query(
        `UPDATE ${this.table}
            SET last_error = $4, attempts = attempts + 1,
                claimed_by = NULL, claim_expires_at = NULL, updated_at = now()
          WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'scheduled' AND claimed_by = $3`,
        [tenantId, id, claimant, lastErrorOf(error)],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  /**
   * Records that the due reviews were put in front of a person (ADR-0629): `announce` writes the notice
   * inside the same transaction, and each row's next review date is written with it, so a reminder is
   * either raised and its date moved, or neither. Answers the ids whose date moved; a row whose claim
   * was lost is left for the sweep that holds it.
   */
  async reviewWithin(
    tenantId: string,
    claimant: string,
    reviews: readonly { readonly id: string; readonly nextAt: string }[],
    announce: (tx: PgConnection) => Promise<void>,
  ): Promise<readonly string[]> {
    if (reviews.length === 0) return [];
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await announce(tx);
      const moved: string[] = [];
      for (const r of reviews) {
        const res = await tx.query(
          `UPDATE ${this.table}
              SET retain_until = $4::timestamptz, reminders_sent = reminders_sent + 1,
                  last_error = NULL, claimed_by = NULL, claim_expires_at = NULL, updated_at = now()
            WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'scheduled'
              AND action = 'review' AND claimed_by = $3`,
          [tenantId, r.id, claimant, r.nextAt],
        );
        if ((res.rowCount ?? 0) > 0) moved.push(r.id);
      }
      return moved;
    });
  }
}
