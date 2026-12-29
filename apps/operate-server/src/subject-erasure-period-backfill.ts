import {
  ERASURE_RETENTION_MAX_YEARS,
  ERASURE_RETENTION_PERIOD_YEARS,
  erasureRetentionEndsAfter,
  isErasureRetentionObligation,
} from "@crossengin/kernel/manifest";
import {
  createNodePgConnection,
  isoInstant,
  parsePgEnvConfig,
  type PgConnection,
} from "@crossengin/kernel-pg";
import { randomUUID } from "node:crypto";

import type { AuditLogEntry } from "@crossengin/auth";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

import { auditChainStore } from "./audit-chain.js";
import { formatAuditChain, loadAuditChainFile, resolveAuditChain } from "./audit-chain-env.js";
import { PostgresAuditEmitter, auditActor, auditEntry } from "./audit-log-store.js";
import { CliUsageError } from "./cli.js";
import { subjectAccessRequestOperation } from "./subject-access-recorder.js";
import { retentionPeriodOperation } from "./subject-erasure-retention-periods.js";

/**
 * `operate-server backfill-erasure-periods` — record the period each waiting deletion was scheduled
 * under, for the rows written before the column existed (ADR-0648, closing ADR-0638's first open
 * question).
 *
 * ADR-0638 gave every schedule row `period_years`, so a lengthened period moves a date by exactly the
 * difference. A row scheduled before then carries NULL, and a re-date reads NULL as the statutory
 * period — which moves a row scheduled after an earlier lengthening too far (later, never earlier).
 * The audit trail can answer for most of them, and this command asks it.
 *
 * ## What decides a row, and why it is never a guess
 *
 * An erasure stores each deletion's date as `erasureRetentionEndsAfter(years, executedAt)` — the
 * erasure's own instant plus the period plus the margin, in UTC calendar years — and records the act
 * as `subject_access.request_erased` with that same instant as `occurred_at` (ADR-0615). So for a row
 * the command looks for an erasure of the row's own request, and a whole number of years `N` from the
 * obligation's statutory period up to `ERASURE_RETENTION_MAX_YEARS`, for which that function returns
 * the row's `retain_until` **to the millisecond**. That is the period the erasure counted with,
 * stated by the date it wrote.
 *
 * Then a second, independent witness must agree: the company's period changes, which the routes
 * record before writing (ADR-0629). The period in force at the erasure is the last
 * `subject_access.retention_period_set` at or before it — one that a
 * `subject_access.retention_period_not_applied` at the same instant cancels is skipped, because that
 * change was never written — and, where a later change exists, its `previousYears` must say the same.
 * With no change on either side the period was the statutory one.
 *
 * A row is recorded only when both agree. Every other outcome leaves `period_years` NULL and names
 * why: no erasure of the row's request in the trail, a date no erasure and period produce, two periods
 * that both produce it, or a period history that disagrees with the date or with itself. A NULL row
 * keeps today's behaviour — a re-date treats it as statutory — so leaving one is never worse than
 * before.
 *
 * "The row's request" is `retain_until_request_id` when the row carries one (ADR-0657): the request
 * whose erasure set the date the row holds. `request_id` follows the latest erasure to reach the record
 * while `retain_until` keeps the later date (ADR-0638's `GREATEST`), so a row a later erasure
 * re-scheduled names the later request beside the earlier request's date, and asking the later
 * request's erasure produced `date_matches_no_erasure`. A row scheduled before the column carries
 * none and is asked about `request_id`, as before; nothing back-fills the column, because no record
 * says which request set an older date.
 *
 * ## What it touches
 *
 * Only `delete` rows still `scheduled` or `failed` (the rows a re-date moves) whose `period_years` is
 * NULL. The `UPDATE` re-asserts `period_years IS NULL` and the `retain_until` it read, so a re-date or
 * a re-scheduling that landed since is not overwritten (counted as `changed`). Each tenant is read and
 * written in its own transaction under its own tenant context, so it runs as the serving role
 * (`crossengin_app`) as readily as the owner. `--plan` reads and writes nothing.
 *
 * **One audit row per tenant whose rows it filled** (ADR-0657), `subject_access.erasure_period_backfill`,
 * written in that tenant's transaction after its `UPDATE`s, so the periods and the record of filling
 * them commit together or not at all. It names the run and counts only — rows examined, filled, left
 * undetermined and changed underneath, and how many were filled per number of years — never a schedule
 * row's id, a record or a request, because a record id can name a person. A tenant whose rows it filled
 * none of gets no row: nothing was written there to account for. The row is anchored in the audit chain
 * when the chain is configured (`AUDIT_CHAIN_SIGNING_KEY` or `--audit-chain-config`), as every other
 * maintenance write is, and the report says whether it was.
 */

export const ERASURE_PERIOD_UNDETERMINED_REASONS = [
  /** The obligation has no fixed period, or is not one this binary knows. */
  "obligation_without_period",
  /** The trail holds no erasure of the row's request. */
  "no_erasure_record",
  /** No erasure of the request and no period produce the row's date. */
  "date_matches_no_erasure",
  /** More than one period produces the row's date. */
  "ambiguous",
  /** A period change in the trail could not be read. */
  "history_unreadable",
  /** The period changes say something other than the date, or the two sides of the erasure differ. */
  "history_disagrees",
] as const;
export type ErasurePeriodUndeterminedReason = (typeof ERASURE_PERIOD_UNDETERMINED_REASONS)[number];

/** One period change from the audit trail, for one obligation. */
export interface PeriodChange {
  readonly at: string;
  readonly applied: boolean;
  /** The company's period after the change; null is the statutory one. `undefined`: unreadable. */
  readonly years: number | null | undefined;
  /** The company's period before it; null is the statutory one. `undefined`: unreadable or absent. */
  readonly previousYears: number | null | undefined;
}

export type ErasurePeriodDecision =
  | { readonly kind: "determined"; readonly years: number; readonly erasedAt: string }
  | { readonly kind: "undetermined"; readonly reason: ErasurePeriodUndeterminedReason };

/**
 * The decision for one row, pure: the row's date and obligation, the instants of every erasure of its
 * request, and the obligation's period changes in the order they happened.
 */
export function decideErasurePeriod(input: {
  readonly obligation: string;
  readonly retainUntil: string;
  readonly erasedAt: readonly string[];
  readonly changes: readonly PeriodChange[];
}): ErasurePeriodDecision {
  if (!isErasureRetentionObligation(input.obligation))
    return undetermined("obligation_without_period");
  const statutory = ERASURE_RETENTION_PERIOD_YEARS[input.obligation];
  if (statutory === null) return undetermined("obligation_without_period");
  if (input.erasedAt.length === 0) return undetermined("no_erasure_record");
  const target = Date.parse(input.retainUntil);
  const matches: { years: number; erasedAt: string }[] = [];
  for (const at of input.erasedAt) {
    for (let years = statutory; years <= ERASURE_RETENTION_MAX_YEARS; years += 1) {
      if (Date.parse(erasureRetentionEndsAfter(years, at)) === target)
        matches.push({ years, erasedAt: at });
    }
  }
  if (matches.length === 0) return undetermined("date_matches_no_erasure");
  const distinct = new Set(matches.map((m) => m.years));
  if (distinct.size > 1) return undetermined("ambiguous");
  const match = matches[0] as { years: number; erasedAt: string };
  const inForce = periodInForce(input.changes, match.erasedAt);
  if (inForce === "unreadable") return undetermined("history_unreadable");
  if (inForce === "inconsistent") return undetermined("history_disagrees");
  if ((inForce ?? statutory) !== match.years) return undetermined("history_disagrees");
  return { kind: "determined", years: match.years, erasedAt: match.erasedAt };
}

/**
 * The company's period (null = statutory) the audit trail says was in force at `at`: the last applied
 * change at or before it, checked against the `previousYears` of the first applied change after it.
 */
export function periodInForce(
  changes: readonly PeriodChange[],
  at: string,
): number | null | "unreadable" | "inconsistent" {
  const when = Date.parse(at);
  const applied = changes.filter((c) => c.applied);
  const before = applied.filter((c) => Date.parse(c.at) <= when);
  const after = applied.filter((c) => Date.parse(c.at) > when);
  const last = before.at(-1);
  const next = after[0];
  if (last !== undefined && last.years === undefined) return "unreadable";
  if (next !== undefined && next.previousYears === undefined) return "unreadable";
  const fromBefore = last === undefined ? undefined : last.years;
  const fromAfter = next === undefined ? undefined : next.previousYears;
  if (fromBefore !== undefined && fromAfter !== undefined && fromBefore !== fromAfter) {
    return "inconsistent";
  }
  return fromBefore !== undefined ? fromBefore : fromAfter !== undefined ? fromAfter : null;
}

function undetermined(reason: ErasurePeriodUndeterminedReason): ErasurePeriodDecision {
  return { kind: "undetermined", reason };
}

/** A change's `after`, as the period route wrote it (ADR-0629); a field of another shape reads unreadable. */
function yearsField(after: unknown, key: "years" | "previousYears"): number | null | undefined {
  if (typeof after !== "object" || after === null) return undefined;
  const value = (after as Record<string, unknown>)[key];
  if (value === null) return null;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/**
 * The obligation's changes in the order they happened, each marked applied unless a not-applied
 * record at the same instant names the same obligation — the route records the change before writing
 * it and, when the write fails, records `act_not_applied` with the same event (ADR-0629).
 */
export function periodChangesOf(
  rows: readonly { readonly operation: string; readonly at: string; readonly after: unknown }[],
): readonly PeriodChange[] {
  const setOp = retentionPeriodOperation("retention_period_set");
  const notAppliedOp = retentionPeriodOperation("act_not_applied");
  const cancelled = new Set(rows.filter((r) => r.operation === notAppliedOp).map((r) => r.at));
  return rows
    .filter((r) => r.operation === setOp)
    .map((r) => ({
      at: r.at,
      applied: !cancelled.has(r.at),
      years: yearsField(r.after, "years"),
      previousYears: yearsField(r.after, "previousYears"),
    }))
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

// ── The command ─────────────────────────────────────────────────────────────────────────────────

export interface ErasurePeriodBackfillOptions {
  readonly tenant: string | null;
  readonly allTenants: boolean;
  readonly plan: boolean;
  readonly schema: string | null;
  readonly format: "human" | "json";
  readonly help: boolean;
  /** `--audit-chain-config <file>`, the file route to the chain's keypair beside the environment's. */
  readonly auditChainConfig: string | null;
}

/** The `meta.audit_log` operation one tenant's back-fill files under (ADR-0657). */
export const ERASURE_PERIOD_BACKFILL_OPERATION = "subject_access.erasure_period_backfill";

export interface ErasurePeriodTenantReport {
  readonly tenantId: string;
  /** Waiting or failed `delete` rows with no recorded period. */
  readonly examined: number;
  /** Rows the trail decides, recorded (or, under `--plan`, that would be). */
  readonly determined: readonly {
    readonly scheduleId: string;
    readonly years: number;
    readonly erasedAt: string;
  }[];
  readonly undetermined: readonly {
    readonly scheduleId: string;
    readonly reason: ErasurePeriodUndeterminedReason;
  }[];
  /** Rows a re-date or re-scheduling changed between the read and the write; left as they are. */
  readonly changed: readonly string[];
  /**
   * The audit row's id when this tenant's fills were recorded (ADR-0657); null under `--plan` and when
   * nothing was filled.
   */
  readonly auditRecordId: string | null;
  /**
   * The audit row could not be written, so this tenant's fills rolled back with it and `determined` is
   * empty: what the trail decided was not recorded (ADR-0657). The run goes on to the next tenant.
   */
  readonly auditUnrecorded: boolean;
}

export interface ErasurePeriodBackfillReport {
  readonly mode: "plan" | "apply";
  readonly refusal: "read_confined" | "audit_chain_refused" | null;
  /** The chain resolution's own sentence, for `audit_chain_refused`. */
  readonly refusalDetail?: string;
  /** Whether the audit rows written are anchored in the chain; meaningless under `--plan`. */
  readonly anchored: boolean;
  readonly tenants: readonly ErasurePeriodTenantReport[];
  readonly examined: number;
  readonly recorded: number;
  readonly undetermined: number;
  readonly changed: number;
  /** Tenants whose audit row could not be written, so whose fills rolled back (ADR-0657). */
  readonly auditUnrecorded: number;
  /** True when every examined row was decided and recorded and nothing changed underneath. */
  readonly ok: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export function parseErasurePeriodBackfillArgs(
  argv: readonly string[],
): ErasurePeriodBackfillOptions {
  let tenant: string | null = null;
  let allTenants = false;
  let plan = false;
  let schemaArg: string | null = null;
  let format: "human" | "json" = "human";
  let help = false;
  let auditChainConfig: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const inline = arg.includes("=");
    const value = (flag: string): string => {
      const v = inline ? arg.slice(arg.indexOf("=") + 1) : argv[i + 1];
      if (v === undefined || v.length === 0) throw new CliUsageError(`${flag} requires a value`);
      if (!inline) i += 1;
      return v;
    };
    if (arg === "--help" || arg === "-h") help = true;
    else if (arg === "--plan") plan = true;
    else if (arg === "--all-tenants") allTenants = true;
    else if (arg === "--tenant" || arg.startsWith("--tenant=")) {
      const raw = value("--tenant").toLowerCase();
      if (!UUID_RE.test(raw)) throw new CliUsageError(`--tenant must be a uuid, got ${raw}`);
      tenant = raw;
    } else if (arg === "--schema" || arg.startsWith("--schema=")) {
      const raw = value("--schema");
      if (!SCHEMA_RE.test(raw)) throw new CliUsageError(`invalid --schema: ${raw}`);
      schemaArg = raw;
    } else if (arg === "--format" || arg.startsWith("--format=")) {
      const raw = value("--format");
      if (raw !== "human" && raw !== "json") {
        throw new CliUsageError(`invalid --format: ${raw} (human|json)`);
      }
      format = raw;
    } else if (arg === "--audit-chain-config" || arg.startsWith("--audit-chain-config=")) {
      auditChainConfig = value("--audit-chain-config");
    } else {
      throw new CliUsageError(`unknown option for backfill-erasure-periods: ${arg}`);
    }
  }
  if (!help && (tenant === null) === !allTenants) {
    throw new CliUsageError(
      "backfill-erasure-periods requires exactly one of --tenant <uuid> or --all-tenants",
    );
  }
  return { tenant, allTenants, plan, schema: schemaArg, format, help, auditChainConfig };
}

export type ErasurePeriodBackfillConnect = (
  env: Readonly<Record<string, string | undefined>>,
) => PgConnection;

const defaultConnect: ErasurePeriodBackfillConnect = (env) =>
  createNodePgConnection(parsePgEnvConfig(env));

/** Writes one audit entry inside the caller's transaction, which already carries the tenant's context. */
export interface ErasurePeriodBackfillAudit {
  readonly anchored: boolean;
  emitWithin(tx: PgConnection, entry: AuditLogEntry): Promise<void>;
}

/** Builds the audit writer over the run's connection, or refuses with the chain's own sentence. */
export type ErasurePeriodBackfillAuditFactory = (
  conn: PgConnection,
  schema: string,
) => ErasurePeriodBackfillAudit;

/**
 * The deployment's audit emitter, anchored when the chain is configured. A chain configuration that is
 * present and wrong refuses the run before any row is touched, as it refuses the server's boot.
 */
async function defaultAuditFactory(
  options: ErasurePeriodBackfillOptions,
  env: Readonly<Record<string, string | undefined>>,
): Promise<ErasurePeriodBackfillAuditFactory | { readonly refused: string }> {
  const resolution = resolveAuditChain({
    env,
    file:
      options.auditChainConfig !== null ? await loadAuditChainFile(options.auditChainConfig) : null,
  });
  if (resolution.kind === "refused") return { refused: formatAuditChain(resolution) };
  return (conn, schema) => {
    const emitter = new PostgresAuditEmitter(conn, {
      schema,
      ...(resolution.kind === "resolved"
        ? { chain: auditChainStore(conn, resolution.material.config) }
        : {}),
    });
    return {
      anchored: emitter.anchors(),
      emitWithin: (tx, entry) => emitter.emitWithin(tx, entry),
    };
  };
}

export async function runErasurePeriodBackfill(
  options: ErasurePeriodBackfillOptions,
  env: Readonly<Record<string, string | undefined>> = process.env,
  connect: ErasurePeriodBackfillConnect = defaultConnect,
  auditFactory?: ErasurePeriodBackfillAuditFactory,
  clock: () => Date = () => new Date(),
): Promise<ErasurePeriodBackfillReport> {
  const schema = options.schema ?? "meta";
  if (!SCHEMA_RE.test(schema)) throw new CliUsageError(`invalid --schema: ${schema}`);
  const mode = options.plan ? "plan" : "apply";
  let factory: ErasurePeriodBackfillAuditFactory;
  if (auditFactory !== undefined) {
    factory = auditFactory;
  } else {
    const built = await defaultAuditFactory(options, env);
    if ("refused" in built) {
      return { ...summarise(mode, "audit_chain_refused", [], false), refusalDetail: built.refused };
    }
    factory = built;
  }
  const conn = connect(env);
  try {
    const audit = factory(conn, schema);
    const runId = randomUUID();
    let tenantIds: readonly string[];
    if (options.tenant !== null) {
      tenantIds = [options.tenant];
    } else {
      // A confined read of the tenant list would skip tenants with no error, and a report saying
      // nothing was left to do would then be false. Postgres's own verdict, asked first (ADR-0362).
      const probe = await conn.query<{ confined: boolean }>(
        `SELECT row_security_active('${schema}.tenants'::regclass) AS confined`,
      );
      if (probe.rows[0]?.confined !== false) {
        return summarise(mode, "read_confined", [], audit.anchored);
      }
      const res = await conn.query<{ id: string }>(
        `SELECT id::text AS id FROM ${schema}.tenants ORDER BY id`,
      );
      tenantIds = res.rows.map((r) => r.id);
    }
    const reports: ErasurePeriodTenantReport[] = [];
    for (const tenantId of tenantIds) {
      try {
        reports.push(
          await backfillTenant(conn, schema, tenantId, options.plan, { audit, runId, clock }),
        );
      } catch (err) {
        if (!(err instanceof BackfillAuditUnrecorded)) throw err;
        reports.push(err.report);
      }
    }
    return summarise(mode, null, reports, audit.anchored);
  } finally {
    await conn.close();
  }
}

interface ScheduleRow {
  readonly id: string;
  readonly request_id: string;
  readonly retain_until_request_id: string | null;
  readonly obligation: string;
  readonly retain_until: unknown;
}

async function backfillTenant(
  conn: PgConnection,
  schema: string,
  tenantId: string,
  plan: boolean,
  run: {
    readonly audit: ErasurePeriodBackfillAudit;
    readonly runId: string;
    readonly clock: () => Date;
  },
): Promise<ErasurePeriodTenantReport> {
  return withTenantContext(conn, tenantId, async (tx) => {
    const rows = await tx.query<ScheduleRow>(
      `SELECT id::text AS id, request_id, retain_until_request_id, obligation, retain_until
         FROM ${schema}.subject_erasure_retentions
        WHERE tenant_id = $1::uuid AND action = 'delete'
          AND status IN ('scheduled', 'failed') AND period_years IS NULL
        ORDER BY id`,
      [tenantId],
    );
    if (rows.rows.length === 0) {
      return {
        tenantId,
        examined: 0,
        determined: [],
        undetermined: [],
        changed: [],
        auditRecordId: null,
        auditUnrecorded: false,
      };
    }
    const requestIds = [
      ...new Set(rows.rows.map((r) => r.retain_until_request_id ?? r.request_id)),
    ];
    const erasures = await tx.query<{ request_id: string; occurred_at: unknown }>(
      `SELECT entity_id AS request_id, occurred_at
         FROM ${schema}.audit_log
        WHERE tenant_id = $1::uuid AND operation = $2 AND entity = 'SubjectAccessRequest'
          AND entity_id = ANY($3::text[])`,
      [tenantId, subjectAccessRequestOperation("erased"), requestIds],
    );
    const erasedAtByRequest = erasureTimesByRequest(erasures.rows);
    const changes = await tx.query<{
      obligation: string;
      operation: string;
      occurred_at: unknown;
      after: unknown;
    }>(
      `SELECT entity_id AS obligation, operation, occurred_at, after
         FROM ${schema}.audit_log
        WHERE tenant_id = $1::uuid AND entity = 'SubjectErasureRetentionPeriod'
          AND operation IN ($2, $3)
        ORDER BY occurred_at, id`,
      [
        tenantId,
        retentionPeriodOperation("retention_period_set"),
        retentionPeriodOperation("act_not_applied"),
      ],
    );
    const changesByObligation = periodChangesByObligation(changes.rows);
    const determined: ErasurePeriodTenantReport["determined"][number][] = [];
    const undeterminedRows: ErasurePeriodTenantReport["undetermined"][number][] = [];
    const changed: string[] = [];
    for (const row of rows.rows) {
      const retainUntil = isoInstant(row.retain_until);
      if (retainUntil === null) {
        undeterminedRows.push({ scheduleId: row.id, reason: "date_matches_no_erasure" });
        continue;
      }
      // The request whose erasure set the date (ADR-0657), or `request_id` on a row scheduled before
      // that column, which is all such a row can say.
      const requestId = row.retain_until_request_id ?? row.request_id;
      const decision = decideErasurePeriod({
        obligation: row.obligation,
        retainUntil,
        erasedAt: erasedAtByRequest.get(requestId) ?? [],
        changes: periodChangesOf(changesByObligation.get(row.obligation) ?? []),
      });
      if (decision.kind === "undetermined") {
        undeterminedRows.push({ scheduleId: row.id, reason: decision.reason });
        continue;
      }
      if (!plan) {
        const periodYears = decision.years;
        const written = await tx.query(
          `UPDATE ${schema}.subject_erasure_retentions
              SET period_years = $3::integer, updated_at = now()
            WHERE tenant_id = $1::uuid AND id = $2::uuid AND action = 'delete'
              AND period_years IS NULL AND retain_until = $4::timestamptz`,
          [tenantId, row.id, periodYears, retainUntil],
        );
        if ((written.rowCount ?? 0) !== 1) {
          changed.push(row.id);
          continue;
        }
      }
      determined.push({ scheduleId: row.id, years: decision.years, erasedAt: decision.erasedAt });
    }
    let auditRecordId: string | null = null;
    if (!plan && determined.length > 0) {
      // In this transaction, after the fills: a row that cannot be written throws, and the fills roll
      // back with it, so no period is recorded that the trail does not account for (ADR-0657).
      auditRecordId = randomUUID();
      try {
        await run.audit.emitWithin(
          tx,
          erasurePeriodBackfillEntry({
            id: auditRecordId,
            tenantId,
            at: run.clock().toISOString(),
            runId: run.runId,
            examined: rows.rows.length,
            determined,
            undetermined: undeterminedRows.length,
            changed: changed.length,
          }),
        );
      } catch {
        // Thrown out of the transaction, so its fills roll back; the report says nothing was filled.
        throw new BackfillAuditUnrecorded({
          tenantId,
          examined: rows.rows.length,
          determined: [],
          undetermined: undeterminedRows,
          changed,
          auditRecordId: null,
          auditUnrecorded: true,
        });
      }
    }
    return {
      tenantId,
      examined: rows.rows.length,
      determined,
      undetermined: undeterminedRows,
      changed,
      auditRecordId,
      auditUnrecorded: false,
    };
  });
}

/** One tenant's audit row could not be written; carries the report of a tenant that filled nothing. */
class BackfillAuditUnrecorded extends Error {
  constructor(readonly report: ErasurePeriodTenantReport) {
    super(`the audit row for tenant ${report.tenantId}'s back-fill could not be written`);
    this.name = "BackfillAuditUnrecorded";
  }
}

/**
 * The audit entry for one tenant's fills (ADR-0657): the run and the counts, and the fills per number of
 * years. No schedule row, record or request is named — a record id can name a person — and the actor is
 * the system, because an operator's shell names no principal this platform knows.
 */
export function erasurePeriodBackfillEntry(input: {
  readonly id: string;
  readonly tenantId: string;
  readonly at: string;
  readonly runId: string;
  readonly examined: number;
  readonly determined: readonly { readonly years: number }[];
  readonly undetermined: number;
  readonly changed: number;
}): AuditLogEntry {
  const byYears = new Map<number, number>();
  for (const d of input.determined) byYears.set(d.years, (byYears.get(d.years) ?? 0) + 1);
  return auditEntry({
    id: input.id,
    tenantId: input.tenantId,
    occurredAt: input.at,
    actor: auditActor({ kind: "system", userId: null }),
    operation: ERASURE_PERIOD_BACKFILL_OPERATION,
    entity: "SubjectErasureRetention",
    entityId: input.runId,
    after: {
      runId: input.runId,
      examined: input.examined,
      filled: input.determined.length,
      undetermined: input.undetermined,
      changed: input.changed,
      filledByYears: [...byYears.entries()]
        .sort(([a], [b]) => a - b)
        .map(([years, rows]) => ({ years, rows })),
    },
    reason: "maintenance:backfill_erasure_periods",
  });
}

/**
 * Every recorded erasure instant, per request. The whole set or none: a request erased twice is an
 * ambiguity the decision must see, so a set missing a row could match a date to the wrong erasure.
 */
function erasureTimesByRequest(
  rows: readonly { request_id: string; occurred_at: unknown }[],
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const e of rows) {
    const at = isoInstant(e.occurred_at);
    if (at === null) continue;
    out.set(e.request_id, [...(out.get(e.request_id) ?? []), at]);
  }
  return out;
}

/**
 * Every recorded period change, per obligation, in the order they were made. The whole history or
 * none: a missing change would make a period read as in force when it was not.
 */
function periodChangesByObligation(
  rows: readonly { obligation: string; operation: string; occurred_at: unknown; after: unknown }[],
): Map<string, { operation: string; at: string; after: unknown }[]> {
  const out = new Map<string, { operation: string; at: string; after: unknown }[]>();
  for (const c of rows) {
    const at = isoInstant(c.occurred_at);
    if (at === null) continue;
    const list = out.get(c.obligation) ?? [];
    list.push({ operation: c.operation, at, after: c.after });
    out.set(c.obligation, list);
  }
  return out;
}

function summarise(
  mode: "plan" | "apply",
  refusal: "read_confined" | "audit_chain_refused" | null,
  tenants: readonly ErasurePeriodTenantReport[],
  anchored: boolean,
): ErasurePeriodBackfillReport {
  const sum = (f: (t: ErasurePeriodTenantReport) => number): number =>
    tenants.reduce((n, t) => n + f(t), 0);
  const undetermined = sum((t) => t.undetermined.length);
  const changed = sum((t) => t.changed.length);
  const auditUnrecorded = tenants.filter((t) => t.auditUnrecorded).length;
  return {
    mode,
    refusal,
    anchored,
    tenants,
    examined: sum((t) => t.examined),
    recorded: sum((t) => t.determined.length),
    undetermined,
    changed,
    auditUnrecorded,
    ok: refusal === null && undetermined === 0 && changed === 0 && auditUnrecorded === 0,
  };
}

export function formatErasurePeriodBackfill(report: ErasurePeriodBackfillReport): string {
  const lines: string[] = [];
  if (report.refusal === "read_confined") {
    lines.push(
      "[backfill-erasure-periods] refused: row-level security would confine this session's read of " +
        "the tenant list, so a tenant it cannot see would be skipped silently; run with --tenant, " +
        "or as a role RLS does not confine",
    );
    return lines.join("\n");
  }
  if (report.refusal === "audit_chain_refused") {
    lines.push(
      `[backfill-erasure-periods] refused before reading anything: ${report.refusalDetail ?? "the audit chain configuration is refused"}`,
    );
    return lines.join("\n");
  }
  const verb = report.mode === "plan" ? "would record" : "recorded";
  lines.push(
    `[backfill-erasure-periods] ${report.mode}: ${report.examined.toString()} row(s) without a period, ` +
      `${verb} ${report.recorded.toString()}, undetermined ${report.undetermined.toString()}, ` +
      `changed underneath ${report.changed.toString()}` +
      (report.mode === "apply" && report.recorded > 0
        ? report.anchored
          ? "; one audit row per tenant filled, anchored in the chain"
          : "; one audit row per tenant filled, UNANCHORED (no AUDIT_CHAIN_SIGNING_KEY or --audit-chain-config)"
        : ""),
  );
  for (const t of report.tenants) {
    if (t.examined === 0) continue;
    lines.push(`  tenant ${t.tenantId}: ${t.examined.toString()} examined`);
    for (const d of t.determined) {
      lines.push(`    ${d.scheduleId}: ${d.years.toString()} year(s) (erased ${d.erasedAt})`);
    }
    for (const u of t.undetermined) lines.push(`    ${u.scheduleId}: left NULL — ${u.reason}`);
    for (const c of t.changed) lines.push(`    ${c}: changed since it was read — left as it is`);
    if (t.auditUnrecorded)
      lines.push(
        "    the audit row could not be written, so nothing was recorded for this tenant; fix the" +
          " audit table and run again",
      );
  }
  return lines.join("\n");
}

export const erasurePeriodBackfillHelpText = `operate-server backfill-erasure-periods — record the period older scheduled deletions were counted with

Usage:
  operate-server backfill-erasure-periods --tenant <uuid> [--plan] [options]
  operate-server backfill-erasure-periods --all-tenants [--plan] [options]

A deletion an erasure scheduled before ADR-0638 carries no period, and a re-date treats it as
scheduled under the statutory one. For each such row still waiting or failed, this finds the erasure
of the row's request in meta.audit_log and the period whose date that erasure would have written,
and records it only when the company's period changes in the trail say the same period was in force.
A row the trail cannot decide is left as it is and named with the reason.

A row is asked about the request whose erasure set its date (retain_until_request_id, ADR-0657),
or about request_id on a row scheduled before that column. Each tenant whose rows it fills gets one
audit row (subject_access.erasure_period_backfill) naming the run and the counts, in the same
transaction as the fills, anchored in the audit chain when AUDIT_CHAIN_SIGNING_KEY or
--audit-chain-config configures it.

Runs as the serving role (crossengin_app) or the owner, one tenant per transaction under that
tenant's context. With --all-tenants a session RLS would confine on meta.tenants is refused.

Options:
  --plan                       Read and report; write nothing
  --schema <name>              Meta-schema name (default meta)
  --format human|json          Output format (default human)
  --audit-chain-config <file>  The chain's keypair from a file, beside AUDIT_CHAIN_SIGNING_KEY

Exit: 0 when every examined row was recorded (or would be, under --plan); 1 when a row was left
undetermined, changed underneath, the tenant list could not be read, or the audit chain
configuration was refused; 2 on a usage error.
`;

export interface ErasurePeriodBackfillCommandDeps {
  readonly run: (options: ErasurePeriodBackfillOptions) => Promise<ErasurePeriodBackfillReport>;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** argv to exit code, with the runner injected so the mapping is tested without a database. */
export async function erasurePeriodBackfillCommand(
  argv: readonly string[],
  deps: ErasurePeriodBackfillCommandDeps,
): Promise<number> {
  let options: ErasurePeriodBackfillOptions;
  try {
    options = parseErasurePeriodBackfillArgs(argv);
  } catch (err) {
    if (err instanceof CliUsageError) {
      deps.stderr(`error: ${err.message}\n\n${erasurePeriodBackfillHelpText}`);
      return 2;
    }
    throw err;
  }
  if (options.help) {
    deps.stdout(erasurePeriodBackfillHelpText);
    return 0;
  }
  const report = await deps.run(options);
  deps.stdout(
    options.format === "json"
      ? `${JSON.stringify(report, null, 2)}\n`
      : `${formatErasurePeriodBackfill(report)}\n`,
  );
  return report.ok ? 0 : 1;
}
