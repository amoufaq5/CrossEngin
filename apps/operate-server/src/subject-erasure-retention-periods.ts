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
  SubjectErasureRetentionPeriod,
  SubjectErasureRetentionPeriodEvent,
  SubjectErasureRetentionPeriodSource,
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
 */

/** The `meta.audit_log` operation a period change files under. */
export function retentionPeriodOperation(act: SubjectErasureRetentionPeriodEvent["act"]): string {
  return act === "retention_period_set"
    ? "subject_access.retention_period_set"
    : "subject_access.retention_period_not_applied";
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;

interface PeriodRow {
  readonly obligation: string;
  readonly period_years: number;
  readonly set_by: string;
  readonly set_at: unknown;
}

function rowToPeriod(row: PeriodRow): SubjectErasureRetentionPeriod {
  if (!isErasureRetentionObligation(row.obligation))
    throw new Error("obligation: not a retention obligation");
  if (!Number.isInteger(row.period_years) || row.period_years < 1)
    throw new Error("period_years: not a whole number of years");
  const setAt = isoInstant(row.set_at);
  if (setAt === null) throw new Error("set_at: not an instant");
  return {
    obligation: row.obligation,
    years: row.period_years,
    setBy: row.set_by,
    setAt,
  };
}

export class PostgresSubjectErasureRetentionPeriodStore {
  private readonly table: string;

  constructor(
    private readonly conn: PgConnection,
    opts: { readonly schema?: string } = {},
  ) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema)) throw new Error(`invalid schema identifier: ${schema}`);
    this.table = `${schema}.subject_erasure_retention_periods`;
  }

  /**
   * The company's own periods. A row the reader refuses **throws**: an erasure planned with a period
   * missing would schedule a deletion earlier than the company decided, so the plan is refused instead.
   */
  async read(tenantId: string): Promise<readonly SubjectErasureRetentionPeriod[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<PeriodRow>(
        `SELECT obligation, period_years, set_by, set_at FROM ${this.table}
          WHERE tenant_id = $1::uuid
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

  /** Sets the company's period for an obligation, or removes it (`null`) to return to the statutory one. */
  async set(
    tenantId: string,
    obligation: ErasureRetentionObligation,
    periodYears: number | null,
    setBy: string,
    setAt: string,
  ): Promise<void> {
    await withTenantContext(this.conn, tenantId, async (tx) => {
      if (periodYears === null) {
        await tx.query(`DELETE FROM ${this.table} WHERE tenant_id = $1::uuid AND obligation = $2`, [
          tenantId,
          obligation,
        ]);
        return;
      }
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
    });
  }
}

/** The runtime's period source: the table, with each change recorded in the audit trail first. */
export function buildRetentionPeriodSource(deps: {
  readonly store: Pick<PostgresSubjectErasureRetentionPeriodStore, "read" | "set">;
  readonly emit: (entry: AuditLogEntry) => Promise<void>;
}): SubjectErasureRetentionPeriodSource {
  return {
    read: (tenantId) => deps.store.read(tenantId),
    set: (tenantId, obligation, years, setBy, at) =>
      deps.store.set(tenantId, obligation, years, setBy, at),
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
          },
        }),
      );
    },
  };
}

/** The schedule as the subject-access role reads it: every row's state, never the tenant or the depth. */
export function buildScheduleSource(
  store: Pick<PostgresSubjectErasureRetentionStore, "list">,
): SubjectErasureScheduleSource {
  return {
    list: async (tenantId, opts) => {
      const page = await store.list(tenantId, opts.limit, opts.statuses);
      return { records: page.records.map(scheduleEntryOf), unreadable: page.unreadable.length };
    },
  };
}
