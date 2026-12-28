import { randomUUID } from "node:crypto";

import type { AuditLogEntry } from "@crossengin/auth";
import { isErasureRetentionObligation } from "@crossengin/kernel/manifest";
import {
  isoInstant,
  readRowsWithUnreadable,
  textIdentity,
  type PgConnection,
} from "@crossengin/kernel-pg";
import type {
  SubjectErasureRedatePreview,
  SubjectErasureRedateResult,
  SubjectErasureRetentionPeriod,
  SubjectErasureRetentionPeriodEvent,
  SubjectErasureRetentionPeriodSource,
  SubjectErasureReviewIntervalEvent,
  SubjectErasureScheduleEvent,
  SubjectErasureScheduleSource,
} from "@crossengin/operate-runtime";
import { withTenantContext } from "@crossengin/operate-runtime-pg";
import type { ErasureRetentionObligation } from "@crossengin/types/meta-schema";

import { auditActor, auditEntry } from "./audit-log-store.js";
import {
  scheduleEntryOf,
  type PostgresSubjectErasureRetentionStore,
} from "./subject-erasure-retention-store.js";

/*
 * A company's own retention periods, and the schedule as the subject-access role reads it (ADR-0629).
 *
 * `meta.subject_erasure_retention_periods` holds one row per obligation a company has lengthened. An
 * obligation with no row keeps the statutory period the kernel's table encodes; the routes refuse a
 * period shorter than that, so a row only ever lengthens. Each change is recorded in `meta.audit_log`
 * before it is written, with the obligation and both periods — never a person, because a period names
 * no one.
 *
 * Since ADR-0638 a row may carry a review interval instead (months, for an obligation with no fixed
 * period), and returning to the statutory period or the default interval **clears the column** rather
 * than deleting the row: the table is fenced against a tenant `DELETE`, and no statement here deletes.
 * A row carrying neither setting reads as no row.
 */

/** The `meta.audit_log` operation a period change files under. */
export function retentionPeriodOperation(act: SubjectErasureRetentionPeriodEvent["act"]): string {
  return act === "retention_period_set"
    ? "subject_access.retention_period_set"
    : "subject_access.retention_period_not_applied";
}

/** The `meta.audit_log` operation a review-interval change files under (ADR-0638). */
export function reviewIntervalOperation(act: SubjectErasureReviewIntervalEvent["act"]): string {
  return act === "review_interval_set"
    ? "subject_access.review_interval_set"
    : "subject_access.review_interval_not_applied";
}

/** The `meta.audit_log` operation a schedule act files under (ADR-0638). */
export function scheduleActOperation(act: SubjectErasureScheduleEvent["act"]): string {
  switch (act) {
    case "retried":
      return "subject_access.erasure_schedule_retried";
    case "closed":
      return "subject_access.erasure_schedule_closed";
    case "act_not_applied":
      return "subject_access.erasure_schedule_act_not_applied";
  }
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;

interface PeriodRow {
  readonly obligation: string;
  readonly period_years: number | null;
  readonly review_every_months: number | null;
  readonly set_by: string;
  readonly set_at: unknown;
}

function wholeOrNull(value: number | null, name: string): number | null {
  if (value === null) return null;
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name}: not a positive whole number`);
  return value;
}

function rowToPeriod(row: PeriodRow): SubjectErasureRetentionPeriod {
  if (!isErasureRetentionObligation(row.obligation))
    throw new Error("obligation: not a retention obligation");
  const years = wholeOrNull(row.period_years, "period_years");
  const reviewEveryMonths = wholeOrNull(row.review_every_months, "review_every_months");
  if (years !== null && reviewEveryMonths !== null)
    throw new Error("period_years: a row carries a period or a review interval, not both");
  const setAt = isoInstant(row.set_at);
  if (setAt === null) throw new Error("set_at: not an instant");
  return {
    obligation: row.obligation,
    years,
    reviewEveryMonths,
    setBy: row.set_by,
    setAt,
  };
}

export class PostgresSubjectErasureRetentionPeriodStore {
  private readonly table: string;
  private readonly retentions: string;

  constructor(
    private readonly conn: PgConnection,
    opts: { readonly schema?: string } = {},
  ) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema)) throw new Error(`invalid schema identifier: ${schema}`);
    this.table = `${schema}.subject_erasure_retention_periods`;
    this.retentions = `${schema}.subject_erasure_retentions`;
  }

  /**
   * The company's own periods. A row the reader refuses **throws**: an erasure planned with a period
   * missing would schedule a deletion earlier than the company decided, so the plan is refused instead.
   */
  async read(tenantId: string): Promise<readonly SubjectErasureRetentionPeriod[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<PeriodRow>(
        `SELECT obligation, period_years, review_every_months, set_by, set_at FROM ${this.table}
          WHERE tenant_id = $1::uuid
            AND (period_years IS NOT NULL OR review_every_months IS NOT NULL)
          ORDER BY obligation ASC`,
        [tenantId],
      );
      const page = readRowsWithUnreadable(res.rows, rowToPeriod, (row) =>
        textIdentity(row, "obligation"),
      );
      if (page.unreadable.length > 0) {
        throw new Error(
          `${page.unreadable.length.toString()} retention period row(s) could not be read`,
        );
      }
      return page.records;
    });
  }

  /**
   * Sets the company's period for an obligation, or clears it (`null`) to return to the statutory one.
   * With `redate` (ADR-0638), in the same transaction, every `delete` row still waiting or failed
   * under the obligation whose date was counted with a shorter period moves **later** by exactly the
   * difference — a row scheduled before its period was recorded counts as the statutory one — so a
   * date never moves earlier and so never before its statutory date. A row a sweep holds under an
   * unexpired claim is left, and counted, because the sweep may be deleting its record this moment.
   */
  async set(
    tenantId: string,
    obligation: ErasureRetentionObligation,
    periodYears: number | null,
    setBy: string,
    setAt: string,
    redate: { readonly statutoryYears: number } | null = null,
  ): Promise<SubjectErasureRedateResult> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      if (periodYears === null) {
        await tx.query(
          `UPDATE ${this.table}
              SET period_years = NULL, set_by = $3, set_at = $4::timestamptz, updated_at = now()
            WHERE tenant_id = $1::uuid AND obligation = $2`,
          [tenantId, obligation, setBy, setAt],
        );
      } else {
        await tx.query(
          `INSERT INTO ${this.table} (tenant_id, obligation, period_years, set_by, set_at)
           VALUES ($1::uuid, $2, $3, $4, $5::timestamptz)
           ON CONFLICT (tenant_id, obligation) DO UPDATE
              SET period_years = EXCLUDED.period_years,
                  set_by = EXCLUDED.set_by,
                  set_at = EXCLUDED.set_at,
                  updated_at = now()`,
          [tenantId, obligation, periodYears, setBy, setAt],
        );
      }
      if (redate === null) return { redated: 0, skippedClaimed: 0 };
      return this.redateWithin(
        tx,
        tenantId,
        obligation,
        periodYears ?? redate.statutoryYears,
        redate.statutoryYears,
      );
    });
  }

  /**
   * Moves the obligation's scheduled deletions later by the lengthening, in the caller's
   * transaction, never earlier and never a row the sweep holds (ADR-0638).
   */
  private async redateWithin(
    tx: PgConnection,
    tenantId: string,
    obligation: ErasureRetentionObligation,
    periodYears: number,
    statutoryYears: number,
  ): Promise<SubjectErasureRedateResult> {
    const skipped = await tx.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ${this.retentions}
        WHERE tenant_id = $1::uuid AND obligation = $2 AND action = 'delete'
          AND status IN ('scheduled', 'failed')
          AND COALESCE(period_years, $4::integer) < $3::integer
          AND claim_expires_at IS NOT NULL AND claim_expires_at > now()`,
      [tenantId, obligation, periodYears, statutoryYears],
    );
    const moved = await tx.query(
      `UPDATE ${this.retentions}
          SET retain_until = retain_until
                + (($3::integer - COALESCE(period_years, $4::integer)) * interval '1 year'),
              period_years = $3::integer,
              updated_at = now()
        WHERE tenant_id = $1::uuid AND obligation = $2 AND action = 'delete'
          AND status IN ('scheduled', 'failed')
          AND COALESCE(period_years, $4::integer) < $3::integer
          AND (claim_expires_at IS NULL OR claim_expires_at <= now())`,
      [tenantId, obligation, periodYears, statutoryYears],
    );
    return {
      redated: moved.rowCount ?? 0,
      skippedClaimed: Number(skipped.rows[0]?.n ?? "0"),
    };
  }

  /**
   * What `redateWithin` would move to `periodYears`, counted and not moved (ADR-0648): the same rows
   * by the same predicate, one read in the tenant's context. Grouped by how many years each row would
   * move, so the console can say "3 move 2 years later, 1 moves 4", and counting the rows that carry
   * no recorded period, which a re-date treats as scheduled under the statutory one.
   */
  async previewRedate(
    tenantId: string,
    obligation: ErasureRetentionObligation,
    periodYears: number,
    statutoryYears: number,
  ): Promise<SubjectErasureRedatePreview> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<{
        shift: number;
        held: boolean;
        unrecorded: boolean;
        n: string;
      }>(
        `SELECT ($3::integer - COALESCE(period_years, $4::integer)) AS shift,
                (claim_expires_at IS NOT NULL AND claim_expires_at > now()) AS held,
                (period_years IS NULL) AS unrecorded,
                count(*)::text AS n
           FROM ${this.retentions}
          WHERE tenant_id = $1::uuid AND obligation = $2 AND action = 'delete'
            AND status IN ('scheduled', 'failed')
            AND COALESCE(period_years, $4::integer) < $3::integer
          GROUP BY 1, 2, 3`,
        [tenantId, obligation, periodYears, statutoryYears],
      );
      return previewOf(res.rows);
    });
  }

  /** Sets the company's review interval for an obligation, or clears it (`null`) to return to the default (ADR-0638). */
  async setReviewInterval(
    tenantId: string,
    obligation: ErasureRetentionObligation,
    reviewEveryMonths: number | null,
    setBy: string,
    setAt: string,
  ): Promise<void> {
    await withTenantContext(this.conn, tenantId, async (tx) => {
      if (reviewEveryMonths === null) {
        await tx.query(
          `UPDATE ${this.table}
              SET review_every_months = NULL, set_by = $3, set_at = $4::timestamptz,
                  updated_at = now()
            WHERE tenant_id = $1::uuid AND obligation = $2`,
          [tenantId, obligation, setBy, setAt],
        );
        return;
      }
      await tx.query(
        `INSERT INTO ${this.table} (tenant_id, obligation, review_every_months, set_by, set_at)
         VALUES ($1::uuid, $2, $3, $4, $5::timestamptz)
         ON CONFLICT (tenant_id, obligation) DO UPDATE
            SET review_every_months = EXCLUDED.review_every_months,
                set_by = EXCLUDED.set_by,
                set_at = EXCLUDED.set_at,
                updated_at = now()`,
        [tenantId, obligation, reviewEveryMonths, setBy, setAt],
      );
    });
  }

  /**
   * The company's review intervals, in months, by obligation, for the sweep (ADR-0638). Throws when a
   * row cannot be read, so a review is not dated with an interval the company did not choose.
   */
  async reviewIntervals(tenantId: string): Promise<ReadonlyMap<string, number>> {
    const rows = await this.read(tenantId);
    const out = new Map<string, number>();
    for (const r of rows) if (r.reviewEveryMonths !== null) out.set(r.obligation, r.reviewEveryMonths);
    return out;
  }
}

/** The grouped counts as the dry run reports them; pure, so the shape is tested without a database. */
export function previewOf(
  rows: readonly {
    readonly shift: number;
    readonly held: boolean;
    readonly unrecorded: boolean;
    readonly n: string;
  }[],
): SubjectErasureRedatePreview {
  let wouldMove = 0;
  let skippedClaimed = 0;
  let withoutRecordedPeriod = 0;
  const byShift = new Map<number, number>();
  for (const r of rows) {
    const n = Number(r.n);
    if (!Number.isInteger(n) || n < 0) throw new Error("count: not a whole number");
    if (r.held) {
      skippedClaimed += n;
      continue;
    }
    wouldMove += n;
    if (r.unrecorded) withoutRecordedPeriod += n;
    byShift.set(r.shift, (byShift.get(r.shift) ?? 0) + n);
  }
  return {
    wouldMove,
    skippedClaimed,
    withoutRecordedPeriod,
    byShift: [...byShift.entries()]
      .sort(([a], [b]) => a - b)
      .map(([years, n]) => ({ years, rows: n })),
  };
}

/** The runtime's period source: the table, with each change recorded in the audit trail first. */
export function buildRetentionPeriodSource(deps: {
  readonly store: Pick<
    PostgresSubjectErasureRetentionPeriodStore,
    "read" | "set" | "setReviewInterval" | "previewRedate"
  >;
  readonly emit: (entry: AuditLogEntry) => Promise<void>;
}): SubjectErasureRetentionPeriodSource {
  return {
    read: (tenantId) => deps.store.read(tenantId),
    set: (tenantId, obligation, years, setBy, at, redate) =>
      deps.store.set(tenantId, obligation, years, setBy, at, redate),
    setReviewInterval: (tenantId, obligation, months, setBy, at) =>
      deps.store.setReviewInterval(tenantId, obligation, months, setBy, at),
    previewRedate: (tenantId, obligation, years, statutoryYears) =>
      deps.store.previewRedate(tenantId, obligation, years, statutoryYears),
    recordReviewInterval: async (event) => {
      await deps.emit(
        auditEntry({
          id: randomUUID(),
          tenantId: event.tenantId,
          occurredAt: event.at,
          actor: auditActor({ userId: event.actorUserId }),
          operation: reviewIntervalOperation(event.act),
          entity: "SubjectErasureRetentionPeriod",
          entityId: event.obligation,
          after: {
            obligation: event.obligation,
            defaultMonths: event.defaultMonths,
            previousMonths: event.previousMonths,
            months: event.months,
          },
        }),
      );
    },
    record: async (event) => {
      await deps.emit(
        auditEntry({
          id: randomUUID(),
          tenantId: event.tenantId,
          occurredAt: event.at,
          actor: auditActor({ userId: event.actorUserId }),
          operation: retentionPeriodOperation(event.act),
          entity: "SubjectErasureRetentionPeriod",
          entityId: event.obligation,
          after: {
            obligation: event.obligation,
            statutoryYears: event.statutoryYears,
            previousYears: event.previousYears,
            years: event.years,
            redateScheduled: event.redateScheduled,
          },
        }),
      );
    },
  };
}

/**
 * The schedule as the subject-access role reads and acts on it: every row's state, never the tenant or
 * the depth; and the retry and close acts (ADR-0638), each recorded in `meta.audit_log` before it is
 * written with the row, the record it names and the act — never the reason a close gives.
 */
export function buildScheduleSource(deps: {
  readonly store: Pick<PostgresSubjectErasureRetentionStore, "list" | "read" | "retry" | "close">;
  readonly emit: (entry: AuditLogEntry) => Promise<void>;
}): SubjectErasureScheduleSource {
  const { store } = deps;
  return {
    list: async (tenantId, opts) => {
      const page = await store.list(tenantId, opts.limit, opts.statuses);
      return { records: page.records.map(scheduleEntryOf), unreadable: page.unreadable.length };
    },
    read: async (tenantId, id) => {
      const row = await store.read(tenantId, id);
      return row === null ? null : scheduleEntryOf(row);
    },
    retry: async (tenantId, id) => {
      const row = await store.retry(tenantId, id);
      return row === null ? { kind: "changed" } : { kind: "written", entry: scheduleEntryOf(row) };
    },
    close: async (tenantId, id, from, by, at, reason) => {
      const out = await store.close(tenantId, id, from, by, at, reason);
      return out.kind === "written" ? { kind: "written", entry: scheduleEntryOf(out.row) } : out;
    },
    record: async (event) => {
      await deps.emit(
        auditEntry({
          id: randomUUID(),
          tenantId: event.tenantId,
          occurredAt: event.at,
          actor: auditActor({ userId: event.actorUserId }),
          operation: scheduleActOperation(event.act),
          entity: "SubjectErasureRetention",
          entityId: event.scheduleId,
          after: {
            scheduleId: event.scheduleId,
            requestId: event.requestId,
            entity: event.entity,
            recordId: event.recordId,
            action: event.action,
            fromStatus: event.fromStatus,
            toStatus: event.toStatus,
          },
        }),
      );
    },
  };
}
