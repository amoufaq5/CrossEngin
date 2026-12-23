import {
  isoInstant,
  readRows,
  requireIsoInstant,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

import {
  REPORT_DELIVERY_STATUSES,
  REPORT_RUN_ABANDONED_AFTER_MS,
  REPORT_RUN_STATUSES,
  REPORT_RUN_TRIGGERS,
  REPORT_SCHEDULE_FREQUENCIES,
  ReportScheduleRuleSchema,
  type ReportDeliveryStatus,
  type ReportRunStatus,
  type ReportRunTrigger,
  type ReportScheduleRule,
} from "./report-schedule-model.js";

/**
 * Saved-report schedules, their runs and what each run left for each person (ADR-0582), over
 * `meta.saved_report_schedules`, `meta.saved_report_runs` and `meta.saved_report_deliveries`.
 *
 * Every statement runs under the row's own tenant context, so the isolation policy confines it on the
 * confined serving role, and names `tenant_id` itself beside RLS (ADR-0333). Three writes decide
 * something on their own and each says so: a schedule edit is conditional on the version the editor
 * loaded; a due run is claimed by advancing `next_run_at` in an `UPDATE` that re-asserts the value it
 * read, so of two replicas reading one due schedule exactly one wins the slot; and a run is begun by an
 * `INSERT` the partial unique index `saved_report_runs_one_running` refuses while another run of the
 * same report is running.
 */

export interface ReportSchedule {
  readonly id: string;
  readonly tenantId: string;
  readonly reportId: string;
  readonly rule: ReportScheduleRule;
  readonly recipients: readonly string[];
  readonly enabled: boolean;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly version: number;
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReportScheduleWrite {
  readonly rule: ReportScheduleRule;
  readonly recipients: readonly string[];
  readonly enabled: boolean;
  readonly nextRunAt: string | null;
}

export type ReportScheduleSave =
  | { readonly kind: "saved"; readonly schedule: ReportSchedule }
  | { readonly kind: "version_conflict"; readonly currentVersion: number | null };

export interface ReportRun {
  readonly id: string;
  readonly tenantId: string;
  readonly reportId: string;
  readonly trigger: ReportRunTrigger;
  readonly scheduledFor: string;
  readonly ownerId: string;
  readonly requestedBy: string | null;
  readonly status: ReportRunStatus;
  readonly refusalCode: string | null;
  readonly refusalDetail: string | null;
  readonly recipientsDelivered: number;
  readonly recipientsSkipped: number;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface ReportRunBegin {
  readonly id: string;
  readonly reportId: string;
  readonly trigger: ReportRunTrigger;
  readonly scheduledFor: string;
  readonly ownerId: string;
  readonly requestedBy: string | null;
}

export type ReportRunStart =
  | { readonly kind: "started"; readonly runId: string }
  | { readonly kind: "already_running" };

export interface ReportRunFinish {
  /** Never `running`; the type is the column's whole domain so the binding reads as that domain. */
  readonly status: ReportRunStatus;
  readonly refusalCode: string | null;
  readonly refusalDetail: string | null;
  readonly recipientsDelivered: number;
  readonly recipientsSkipped: number;
}

export interface ReportDeliveryWrite {
  readonly id: string;
  readonly runId: string;
  readonly reportId: string;
  readonly recipientId: string;
  readonly status: ReportDeliveryStatus;
  readonly skipReason: string | null;
  readonly csvBody: string | null;
  readonly rowsTotal: number | null;
  readonly truncated: boolean;
  readonly columnsShown: readonly string[];
  readonly columnsWithheld: readonly string[];
  readonly locale: string;
  readonly expiresAt: string;
}

/** A delivery without its body: what a run history lists. */
export interface ReportDeliverySummary {
  readonly id: string;
  readonly runId: string;
  readonly reportId: string;
  readonly recipientId: string;
  readonly status: ReportDeliveryStatus;
  readonly skipReason: string | null;
  readonly rowsTotal: number | null;
  readonly truncated: boolean;
  readonly columnsShown: readonly string[];
  readonly columnsWithheld: readonly string[];
  readonly locale: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface ReportDelivery extends ReportDeliverySummary {
  readonly csvBody: string | null;
}

export interface ReportScheduleStorePort {
  get(tenantId: string, reportId: string): Promise<ReportSchedule | null>;
  /** Creates (no `expectedVersion`) or replaces the report's schedule, conditional on the version read. */
  put(
    tenantId: string,
    reportId: string,
    actor: string,
    write: ReportScheduleWrite,
    expectedVersion: number | null,
  ): Promise<ReportScheduleSave>;
  remove(tenantId: string, reportId: string): Promise<boolean>;
  /** Enabled schedules due at or before `now`, earliest first. */
  due(tenantId: string, now: string, limit: number): Promise<readonly ReportSchedule[]>;
  /** Moves a due slot on: true only for the one caller whose read of `next_run_at` is still current. */
  claim(
    tenantId: string,
    scheduleId: string,
    seenNextRunAt: string,
    nextRunAt: string | null,
    now: string,
  ): Promise<boolean>;
  beginRun(tenantId: string, run: ReportRunBegin): Promise<ReportRunStart>;
  finishRun(tenantId: string, runId: string, finish: ReportRunFinish): Promise<void>;
  recordDelivery(tenantId: string, delivery: ReportDeliveryWrite): Promise<void>;
  runs(tenantId: string, reportId: string, limit: number): Promise<readonly ReportRun[]>;
  deliveriesOf(
    tenantId: string,
    reportId: string,
    recipientId: string,
    limit: number,
  ): Promise<readonly ReportDeliverySummary[]>;
  delivery(tenantId: string, deliveryId: string): Promise<ReportDelivery | null>;
  /** Removes deliveries past `expires_at`, and runs older than that with no delivery left. */
  sweep(tenantId: string, now: string, retentionDays: number): Promise<number>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

export function isReportScheduleId(id: string): boolean {
  return UUID.test(id);
}

function isUniqueViolation(err: unknown, constraint: string): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { readonly code?: unknown; readonly constraint?: unknown };
  return e.code === "23505" && e.constraint === constraint;
}

function str(value: unknown, column: string): string {
  if (typeof value !== "string" || value.length === 0)
    throw new Error(`a report schedule row carries no ${column}`);
  return value;
}

function nullableStr(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function int(value: unknown, column: string): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(n))
    throw new Error(`a report schedule row carries an unreadable ${column}`);
  return n;
}

function nullableInt(value: unknown, column: string): number | null {
  return value === null || value === undefined ? null : int(value, column);
}

function textArray(value: unknown, column: string): readonly string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === "string") {
    const inner = value.replace(/^\{|\}$/g, "").trim();
    return inner.length === 0 ? [] : inner.split(",").map((s) => s.replace(/"/g, "").trim());
  }
  throw new Error(`a report schedule row carries an unreadable ${column}`);
}

function oneOf<T extends string>(value: unknown, members: readonly T[], column: string): T {
  if (typeof value !== "string" || !(members as readonly string[]).includes(value)) {
    throw new Error(`a report schedule row carries an unknown ${column}`);
  }
  return value as T;
}

interface ScheduleRow {
  readonly id: unknown;
  readonly tenant_id: unknown;
  readonly report_id: unknown;
  readonly frequency: unknown;
  readonly weekday: unknown;
  readonly day_of_month: unknown;
  readonly local_time: unknown;
  readonly time_zone: unknown;
  readonly recipients: unknown;
  readonly enabled: unknown;
  readonly next_run_at: unknown;
  readonly last_run_at: unknown;
  readonly version: unknown;
  readonly created_by: unknown;
  readonly updated_by: unknown;
  readonly created_at: unknown;
  readonly updated_at: unknown;
}

export function rowToSchedule(row: ScheduleRow): ReportSchedule {
  const rule = ReportScheduleRuleSchema.parse({
    frequency: oneOf(row.frequency, REPORT_SCHEDULE_FREQUENCIES, "frequency"),
    weekday: nullableInt(row.weekday, "weekday"),
    dayOfMonth: nullableInt(row.day_of_month, "day_of_month"),
    localTime: str(row.local_time, "local_time"),
    timeZone: str(row.time_zone, "time_zone"),
  });
  if (typeof row.enabled !== "boolean")
    throw new Error("a report schedule row carries an unreadable enabled");
  return {
    id: str(row.id, "id"),
    tenantId: str(row.tenant_id, "tenant_id"),
    reportId: str(row.report_id, "report_id"),
    rule,
    recipients: textArray(row.recipients, "recipients"),
    enabled: row.enabled,
    nextRunAt: isoInstant(row.next_run_at),
    lastRunAt: isoInstant(row.last_run_at),
    version: int(row.version, "version"),
    createdBy: str(row.created_by, "created_by"),
    updatedBy: str(row.updated_by, "updated_by"),
    createdAt: requireIsoInstant(row.created_at, "created_at"),
    updatedAt: requireIsoInstant(row.updated_at, "updated_at"),
  };
}

interface RunRow {
  readonly id: unknown;
  readonly tenant_id: unknown;
  readonly report_id: unknown;
  readonly trigger: unknown;
  readonly scheduled_for: unknown;
  readonly owner_id: unknown;
  readonly requested_by: unknown;
  readonly status: unknown;
  readonly refusal_code: unknown;
  readonly refusal_detail: unknown;
  readonly recipients_delivered: unknown;
  readonly recipients_skipped: unknown;
  readonly started_at: unknown;
  readonly finished_at: unknown;
}

export function rowToRun(row: RunRow): ReportRun {
  return {
    id: str(row.id, "id"),
    tenantId: str(row.tenant_id, "tenant_id"),
    reportId: str(row.report_id, "report_id"),
    trigger: oneOf(row.trigger, REPORT_RUN_TRIGGERS, "trigger"),
    scheduledFor: requireIsoInstant(row.scheduled_for, "scheduled_for"),
    ownerId: str(row.owner_id, "owner_id"),
    requestedBy: nullableStr(row.requested_by),
    status: oneOf(row.status, REPORT_RUN_STATUSES, "status"),
    refusalCode: nullableStr(row.refusal_code),
    refusalDetail: nullableStr(row.refusal_detail),
    recipientsDelivered: int(row.recipients_delivered, "recipients_delivered"),
    recipientsSkipped: int(row.recipients_skipped, "recipients_skipped"),
    startedAt: requireIsoInstant(row.started_at, "started_at"),
    finishedAt: isoInstant(row.finished_at),
  };
}

interface DeliveryRow {
  readonly id: unknown;
  readonly run_id: unknown;
  readonly report_id: unknown;
  readonly recipient_id: unknown;
  readonly status: unknown;
  readonly skip_reason: unknown;
  readonly rows_total: unknown;
  readonly truncated: unknown;
  readonly columns_shown: unknown;
  readonly columns_withheld: unknown;
  readonly locale: unknown;
  readonly created_at: unknown;
  readonly expires_at: unknown;
  readonly csv_body?: unknown;
}

export function rowToDeliverySummary(row: DeliveryRow): ReportDeliverySummary {
  if (typeof row.truncated !== "boolean")
    throw new Error("a report delivery row carries an unreadable truncated");
  return {
    id: str(row.id, "id"),
    runId: str(row.run_id, "run_id"),
    reportId: str(row.report_id, "report_id"),
    recipientId: str(row.recipient_id, "recipient_id"),
    status: oneOf(row.status, REPORT_DELIVERY_STATUSES, "status"),
    skipReason: nullableStr(row.skip_reason),
    rowsTotal: nullableInt(row.rows_total, "rows_total"),
    truncated: row.truncated,
    columnsShown: textArray(row.columns_shown, "columns_shown"),
    columnsWithheld: textArray(row.columns_withheld, "columns_withheld"),
    locale: str(row.locale, "locale"),
    createdAt: requireIsoInstant(row.created_at, "created_at"),
    expiresAt: requireIsoInstant(row.expires_at, "expires_at"),
  };
}

export function rowToDelivery(row: DeliveryRow): ReportDelivery {
  return { ...rowToDeliverySummary(row), csvBody: nullableStr(row.csv_body) };
}

const SCHEDULE_COLUMNS =
  "id, tenant_id, report_id, frequency, weekday, day_of_month, local_time, time_zone, recipients, enabled," +
  " next_run_at, last_run_at, version, created_by, updated_by, created_at, updated_at";
const RUN_COLUMNS =
  "id, tenant_id, report_id, trigger, scheduled_for, owner_id, requested_by, status, refusal_code, refusal_detail," +
  " recipients_delivered, recipients_skipped, started_at, finished_at";
const DELIVERY_SUMMARY_COLUMNS =
  "id, run_id, report_id, recipient_id, status, skip_reason, rows_total, truncated, columns_shown, columns_withheld," +
  " locale, created_at, expires_at";

export interface PostgresReportScheduleStoreOptions {
  readonly schema?: string;
  /** Where a row this store cannot read is reported. Required: a silent drop is the defect. */
  readonly onUnreadable: UnreadableRowReporter;
}

export class PostgresReportScheduleStore implements ReportScheduleStorePort {
  private readonly schedules: string;
  private readonly runsTable: string;
  private readonly deliveries: string;
  private readonly onUnreadable: UnreadableRowReporter;

  constructor(
    private readonly conn: PgConnection,
    options: PostgresReportScheduleStoreOptions,
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.schedules = `${schema}.saved_report_schedules`;
    this.runsTable = `${schema}.saved_report_runs`;
    this.deliveries = `${schema}.saved_report_deliveries`;
    this.onUnreadable = options.onUnreadable;
  }

  async get(tenantId: string, reportId: string): Promise<ReportSchedule | null> {
    if (!isReportScheduleId(reportId)) return null;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<ScheduleRow>(
        `SELECT ${SCHEDULE_COLUMNS} FROM ${this.schedules} WHERE tenant_id = $1::uuid AND report_id = $2::uuid`,
        [tenantId, reportId],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToSchedule(row);
    });
  }

  async put(
    tenantId: string,
    reportId: string,
    actor: string,
    write: ReportScheduleWrite,
    expectedVersion: number | null,
  ): Promise<ReportScheduleSave> {
    const rule = write.rule;
    const frequency = rule.frequency;
    const weekday = rule.weekday ?? null;
    const dayOfMonth = rule.dayOfMonth ?? null;
    const localTime = rule.localTime;
    const timeZone = rule.timeZone;
    const recipients = [...write.recipients];
    const enabled = write.enabled;
    const nextRunAt = write.nextRunAt;
    const createdBy = actor;
    const updatedBy = actor;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      if (expectedVersion === null) {
        const inserted = await tx.query<ScheduleRow>(
          `INSERT INTO ${this.schedules} (tenant_id, report_id, frequency, weekday, day_of_month, local_time, time_zone, recipients, enabled, next_run_at, created_by, updated_by) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8::text[], $9, $10::timestamptz, $11, $12) ON CONFLICT (report_id) DO NOTHING RETURNING ${SCHEDULE_COLUMNS}`,
          [
            tenantId,
            reportId,
            frequency,
            weekday,
            dayOfMonth,
            localTime,
            timeZone,
            recipients,
            enabled,
            nextRunAt,
            createdBy,
            updatedBy,
          ],
        );
        const row = inserted.rows[0];
        if (row !== undefined) return { kind: "saved", schedule: rowToSchedule(row) };
      } else {
        const updated = await tx.query<ScheduleRow>(
          `UPDATE ${this.schedules} SET frequency = $4, weekday = $5, day_of_month = $6, local_time = $7, time_zone = $8, recipients = $9::text[], enabled = $10, next_run_at = $11::timestamptz, version = version + 1, updated_by = $12, updated_at = now() WHERE tenant_id = $1::uuid AND report_id = $2::uuid AND version = $3 RETURNING ${SCHEDULE_COLUMNS}`,
          [
            tenantId,
            reportId,
            expectedVersion,
            frequency,
            weekday,
            dayOfMonth,
            localTime,
            timeZone,
            recipients,
            enabled,
            nextRunAt,
            updatedBy,
          ],
        );
        const row = updated.rows[0];
        if (row !== undefined) return { kind: "saved", schedule: rowToSchedule(row) };
      }
      // Nothing written: a schedule already exists, or not at the version read. Asked, not guessed.
      const current = await tx.query<{ readonly version: unknown }>(
        `SELECT version FROM ${this.schedules} WHERE tenant_id = $1::uuid AND report_id = $2::uuid`,
        [tenantId, reportId],
      );
      const found = current.rows[0];
      return {
        kind: "version_conflict",
        currentVersion: found === undefined ? null : int(found.version, "version"),
      };
    });
  }

  async remove(tenantId: string, reportId: string): Promise<boolean> {
    if (!isReportScheduleId(reportId)) return false;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query(
        `DELETE FROM ${this.schedules} WHERE tenant_id = $1::uuid AND report_id = $2::uuid`,
        [tenantId, reportId],
      );
      return (res.rowCount ?? 0) > 0;
    });
  }

  async due(tenantId: string, now: string, limit: number): Promise<readonly ReportSchedule[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<ScheduleRow>(
        `SELECT ${SCHEDULE_COLUMNS} FROM ${this.schedules} WHERE tenant_id = $1::uuid AND enabled AND next_run_at <= $2::timestamptz ORDER BY next_run_at, id LIMIT $3`,
        [tenantId, now, limit],
      );
      return readRows(res.rows, rowToSchedule, (r) => textIdentity(r, "id"), this.onUnreadable);
    });
  }

  async claim(
    tenantId: string,
    scheduleId: string,
    seenNextRunAt: string,
    nextRunAt: string | null,
    now: string,
  ): Promise<boolean> {
    const lastRunAt = now;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query(
        `UPDATE ${this.schedules} SET next_run_at = $4::timestamptz, enabled = ($4::timestamptz IS NOT NULL), last_run_at = $5::timestamptz WHERE tenant_id = $1::uuid AND id = $2::uuid AND enabled AND next_run_at = $3::timestamptz`,
        [tenantId, scheduleId, seenNextRunAt, nextRunAt, lastRunAt],
      );
      return (res.rowCount ?? 0) === 1;
    });
  }

  /**
   * Fails a run its process abandoned and inserts the new `running` row, in one transaction. The
   * partial unique index refuses a second concurrent run; this does not read-then-insert to decide it.
   */
  async beginRun(tenantId: string, run: ReportRunBegin): Promise<ReportRunStart> {
    const id = run.id;
    const reportId = run.reportId;
    const trigger = run.trigger;
    const scheduledFor = run.scheduledFor;
    const ownerId = run.ownerId;
    const requestedBy = run.requestedBy;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `UPDATE ${this.runsTable} SET status = 'failed', refusal_code = 'report_run_failed', refusal_detail = 'the run was abandoned by the process that started it', finished_at = now() WHERE tenant_id = $1::uuid AND report_id = $2::uuid AND status = 'running' AND started_at < now() - make_interval(secs => $3::int)`,
        [tenantId, reportId, Math.round(REPORT_RUN_ABANDONED_AFTER_MS / 1000)],
      );
      try {
        await tx.query("SAVEPOINT report_run_insert");
        await tx.query(
          `INSERT INTO ${this.runsTable} (id, tenant_id, report_id, trigger, scheduled_for, owner_id, requested_by, status) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::timestamptz, $6, $7, 'running')`,
          [id, tenantId, reportId, trigger, scheduledFor, ownerId, requestedBy],
        );
        await tx.query("RELEASE SAVEPOINT report_run_insert");
        return { kind: "started", runId: id };
      } catch (err) {
        if (isUniqueViolation(err, "saved_report_runs_one_running")) {
          await tx.query("ROLLBACK TO SAVEPOINT report_run_insert");
          return { kind: "already_running" };
        }
        throw err;
      }
    });
  }

  async finishRun(tenantId: string, runId: string, finish: ReportRunFinish): Promise<void> {
    if (finish.status === "running") throw new Error("a run is finished with a terminal status");
    await withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `UPDATE ${this.runsTable} SET status = $3, refusal_code = $4, refusal_detail = $5, recipients_delivered = $6, recipients_skipped = $7, finished_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid AND status = 'running'`,
        [
          tenantId,
          runId,
          finish.status,
          finish.refusalCode,
          finish.refusalDetail,
          finish.recipientsDelivered,
          finish.recipientsSkipped,
        ],
      );
    });
  }

  async recordDelivery(tenantId: string, delivery: ReportDeliveryWrite): Promise<void> {
    await withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO ${this.deliveries} (id, tenant_id, run_id, report_id, recipient_id, status, skip_reason, csv_body, rows_total, truncated, columns_shown, columns_withheld, locale, expires_at) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, $10, $11::text[], $12::text[], $13, $14::timestamptz)`,
        [
          delivery.id,
          tenantId,
          delivery.runId,
          delivery.reportId,
          delivery.recipientId,
          delivery.status,
          delivery.skipReason,
          delivery.csvBody,
          delivery.rowsTotal,
          delivery.truncated,
          [...delivery.columnsShown],
          [...delivery.columnsWithheld],
          delivery.locale,
          delivery.expiresAt,
        ],
      );
    });
  }

  async runs(tenantId: string, reportId: string, limit: number): Promise<readonly ReportRun[]> {
    if (!isReportScheduleId(reportId)) return [];
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<RunRow>(
        `SELECT ${RUN_COLUMNS} FROM ${this.runsTable} WHERE tenant_id = $1::uuid AND report_id = $2::uuid ORDER BY started_at DESC, id DESC LIMIT $3`,
        [tenantId, reportId, limit],
      );
      return readRows(res.rows, rowToRun, (r) => textIdentity(r, "id"), this.onUnreadable);
    });
  }

  async deliveriesOf(
    tenantId: string,
    reportId: string,
    recipientId: string,
    limit: number,
  ): Promise<readonly ReportDeliverySummary[]> {
    if (!isReportScheduleId(reportId)) return [];
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<DeliveryRow>(
        `SELECT ${DELIVERY_SUMMARY_COLUMNS} FROM ${this.deliveries} WHERE tenant_id = $1::uuid AND report_id = $2::uuid AND recipient_id = $3 ORDER BY created_at DESC, id DESC LIMIT $4`,
        [tenantId, reportId, recipientId, limit],
      );
      return readRows(
        res.rows,
        rowToDeliverySummary,
        (r) => textIdentity(r, "id"),
        this.onUnreadable,
      );
    });
  }

  async delivery(tenantId: string, deliveryId: string): Promise<ReportDelivery | null> {
    if (!isReportScheduleId(deliveryId)) return null;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<DeliveryRow>(
        `SELECT ${DELIVERY_SUMMARY_COLUMNS}, csv_body FROM ${this.deliveries} WHERE tenant_id = $1::uuid AND id = $2::uuid`,
        [tenantId, deliveryId],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToDelivery(row);
    });
  }

  async sweep(tenantId: string, now: string, retentionDays: number): Promise<number> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const deliveries = await tx.query(
        `DELETE FROM ${this.deliveries} WHERE tenant_id = $1::uuid AND expires_at < $2::timestamptz`,
        [tenantId, now],
      );
      const runs = await tx.query(
        `DELETE FROM ${this.runsTable} r WHERE r.tenant_id = $1::uuid AND r.status <> 'running' AND r.started_at < $2::timestamptz - make_interval(days => $3::int) AND NOT EXISTS (SELECT 1 FROM ${this.deliveries} d WHERE d.tenant_id = r.tenant_id AND d.run_id = r.id)`,
        [tenantId, now, retentionDays],
      );
      return (deliveries.rowCount ?? 0) + (runs.rowCount ?? 0);
    });
  }
}

/** The same contract in memory, for tests. */
export class InMemoryReportScheduleStore implements ReportScheduleStorePort {
  readonly schedules = new Map<string, ReportSchedule>();
  readonly runRows = new Map<string, ReportRun>();
  readonly deliveryRows = new Map<string, ReportDelivery>();
  private seq = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  get(tenantId: string, reportId: string): Promise<ReportSchedule | null> {
    const s = [...this.schedules.values()].find(
      (x) => x.tenantId === tenantId && x.reportId === reportId,
    );
    return Promise.resolve(s ?? null);
  }

  put(
    tenantId: string,
    reportId: string,
    actor: string,
    write: ReportScheduleWrite,
    expectedVersion: number | null,
  ): Promise<ReportScheduleSave> {
    const existing = [...this.schedules.values()].find((x) => x.reportId === reportId);
    const at = this.now().toISOString();
    if (expectedVersion === null) {
      if (existing !== undefined)
        return Promise.resolve({ kind: "version_conflict", currentVersion: existing.version });
      this.seq += 1;
      const schedule: ReportSchedule = {
        id: `00000000-0000-4000-9000-${this.seq.toString(16).padStart(12, "0")}`,
        tenantId,
        reportId,
        rule: write.rule,
        recipients: [...write.recipients],
        enabled: write.enabled,
        nextRunAt: write.nextRunAt,
        lastRunAt: null,
        version: 1,
        createdBy: actor,
        updatedBy: actor,
        createdAt: at,
        updatedAt: at,
      };
      this.schedules.set(schedule.id, schedule);
      return Promise.resolve({ kind: "saved", schedule });
    }
    if (
      existing === undefined ||
      existing.tenantId !== tenantId ||
      existing.version !== expectedVersion
    ) {
      return Promise.resolve({
        kind: "version_conflict",
        currentVersion: existing?.version ?? null,
      });
    }
    const next: ReportSchedule = {
      ...existing,
      rule: write.rule,
      recipients: [...write.recipients],
      enabled: write.enabled,
      nextRunAt: write.nextRunAt,
      version: existing.version + 1,
      updatedBy: actor,
      updatedAt: at,
    };
    this.schedules.set(next.id, next);
    return Promise.resolve({ kind: "saved", schedule: next });
  }

  remove(tenantId: string, reportId: string): Promise<boolean> {
    for (const [id, s] of this.schedules) {
      if (s.tenantId === tenantId && s.reportId === reportId) {
        this.schedules.delete(id);
        return Promise.resolve(true);
      }
    }
    return Promise.resolve(false);
  }

  due(tenantId: string, now: string, limit: number): Promise<readonly ReportSchedule[]> {
    return Promise.resolve(
      [...this.schedules.values()]
        .filter(
          (s) => s.tenantId === tenantId && s.enabled && s.nextRunAt !== null && s.nextRunAt <= now,
        )
        .sort((a, b) => ((a.nextRunAt ?? "") < (b.nextRunAt ?? "") ? -1 : 1))
        .slice(0, limit),
    );
  }

  claim(
    tenantId: string,
    scheduleId: string,
    seenNextRunAt: string,
    nextRunAt: string | null,
    now: string,
  ): Promise<boolean> {
    const s = this.schedules.get(scheduleId);
    if (s === undefined || s.tenantId !== tenantId || !s.enabled || s.nextRunAt !== seenNextRunAt)
      return Promise.resolve(false);
    this.schedules.set(scheduleId, {
      ...s,
      nextRunAt,
      enabled: nextRunAt !== null,
      lastRunAt: now,
    });
    return Promise.resolve(true);
  }

  beginRun(tenantId: string, run: ReportRunBegin): Promise<ReportRunStart> {
    if (
      [...this.runRows.values()].some((r) => r.reportId === run.reportId && r.status === "running")
    ) {
      return Promise.resolve({ kind: "already_running" });
    }
    this.runRows.set(run.id, {
      id: run.id,
      tenantId,
      reportId: run.reportId,
      trigger: run.trigger,
      scheduledFor: run.scheduledFor,
      ownerId: run.ownerId,
      requestedBy: run.requestedBy,
      status: "running",
      refusalCode: null,
      refusalDetail: null,
      recipientsDelivered: 0,
      recipientsSkipped: 0,
      startedAt: this.now().toISOString(),
      finishedAt: null,
    });
    return Promise.resolve({ kind: "started", runId: run.id });
  }

  finishRun(tenantId: string, runId: string, finish: ReportRunFinish): Promise<void> {
    const r = this.runRows.get(runId);
    if (r !== undefined && r.tenantId === tenantId && r.status === "running") {
      this.runRows.set(runId, { ...r, ...finish, finishedAt: this.now().toISOString() });
    }
    return Promise.resolve();
  }

  recordDelivery(tenantId: string, d: ReportDeliveryWrite): Promise<void> {
    if (
      [...this.deliveryRows.values()].some(
        (x) => x.runId === d.runId && x.recipientId === d.recipientId,
      )
    ) {
      return Promise.reject(Object.assign(new Error("duplicate delivery"), { code: "23505" }));
    }
    this.deliveryRows.set(d.id, {
      id: d.id,
      runId: d.runId,
      reportId: d.reportId,
      recipientId: d.recipientId,
      status: d.status,
      skipReason: d.skipReason,
      rowsTotal: d.rowsTotal,
      truncated: d.truncated,
      columnsShown: [...d.columnsShown],
      columnsWithheld: [...d.columnsWithheld],
      locale: d.locale,
      createdAt: this.now().toISOString(),
      expiresAt: d.expiresAt,
      csvBody: d.csvBody,
    });
    void tenantId;
    return Promise.resolve();
  }

  runs(tenantId: string, reportId: string, limit: number): Promise<readonly ReportRun[]> {
    return Promise.resolve(
      [...this.runRows.values()]
        .filter((r) => r.tenantId === tenantId && r.reportId === reportId)
        .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
        .slice(0, limit),
    );
  }

  deliveriesOf(
    tenantId: string,
    reportId: string,
    recipientId: string,
    limit: number,
  ): Promise<readonly ReportDeliverySummary[]> {
    void tenantId;
    return Promise.resolve(
      [...this.deliveryRows.values()]
        .filter((d) => d.reportId === reportId && d.recipientId === recipientId)
        .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
        .slice(0, limit),
    );
  }

  delivery(tenantId: string, deliveryId: string): Promise<ReportDelivery | null> {
    void tenantId;
    return Promise.resolve(this.deliveryRows.get(deliveryId) ?? null);
  }

  sweep(tenantId: string, now: string, retentionDays: number): Promise<number> {
    let removed = 0;
    for (const [id, d] of this.deliveryRows) {
      if (d.expiresAt < now) {
        this.deliveryRows.delete(id);
        removed += 1;
      }
    }
    const cutoff = new Date(Date.parse(now) - retentionDays * 86_400_000).toISOString();
    for (const [id, r] of this.runRows) {
      if (
        r.tenantId === tenantId &&
        r.status !== "running" &&
        r.startedAt < cutoff &&
        ![...this.deliveryRows.values()].some((d) => d.runId === id)
      ) {
        this.runRows.delete(id);
        removed += 1;
      }
    }
    return Promise.resolve(removed);
  }
}
