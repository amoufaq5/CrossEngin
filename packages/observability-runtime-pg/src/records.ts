import { randomBytes } from "node:crypto";
import { z } from "zod";
import { assertScopeTenantId, setPlatformWriteSql, type PgConnection } from "@crossengin/kernel-pg";
import { SeveritySchema } from "@crossengin/incident-response";
import { INCIDENT_CLOSE_OUTS } from "@crossengin/incident-response-runtime";
import type {
  BurnRateVerdict,
  EnforcementDecision,
  LatencyEnforcementDecision,
  LatencyVerdict,
} from "@crossengin/observability-runtime";

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

function encodeBase32Lower(bytes: Uint8Array, length: number): string {
  let out = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < length) {
      bits -= 5;
      out += CROCKFORD[(buffer >> bits) & 0x1f];
    }
  }
  while (out.length < length) {
    out += CROCKFORD[(buffer << (5 - bits)) & 0x1f];
    bits = 0;
  }
  return out.slice(0, length);
}

export function generateEvaluationId(): string {
  return `sloe_${encodeBase32Lower(new Uint8Array(randomBytes(20)), 24)}`;
}

export function generateEnforcementActionId(): string {
  return `sloa_${encodeBase32Lower(new Uint8Array(randomBytes(20)), 24)}`;
}

export function generateLatencyEvaluationId(): string {
  return `slle_${encodeBase32Lower(new Uint8Array(randomBytes(20)), 24)}`;
}

export const SLO_SIGNALS = ["availability", "latency"] as const;
export type SloSignal = (typeof SLO_SIGNALS)[number];

const Iso8601 = z.string().datetime({ offset: true });

export const SloEvaluationRecordSchema = z
  .object({
    evaluationId: z.string().regex(/^sloe_[a-z0-9]{8,40}$/),
    tenantId: z.string().uuid().nullable(),
    sloId: z.string().min(1),
    surface: z.string().min(1),
    breached: z.boolean(),
    worstSeverity: SeveritySchema.nullable(),
    worstThresholdId: z.string().min(1).nullable(),
    target: z.number().gt(0).lte(1),
    evaluations: z.array(z.unknown()),
    evaluatedAt: Iso8601,
  })
  .strict();
export type SloEvaluationRecord = z.infer<typeof SloEvaluationRecordSchema>;

export const SLO_ENFORCEMENT_DECISIONS = ["breach_opened", "breach_ongoing", "recovered"] as const;

export const SloEnforcementActionRecordSchema = z
  .object({
    actionId: z.string().regex(/^sloa_[a-z0-9]{8,40}$/),
    tenantId: z.string().uuid().nullable(),
    sloId: z.string().min(1),
    surface: z.string().min(1),
    signal: z.enum(SLO_SIGNALS).default("availability"),
    decision: z.enum(SLO_ENFORCEMENT_DECISIONS),
    severity: SeveritySchema.nullable(),
    incidentId: z.string().regex(/^INC-\d{4}-\d{4,8}$/),
    killSwitchId: z
      .string()
      .regex(/^fks_[a-z0-9]{8,40}$/)
      .nullable(),
    flagId: z
      .string()
      .regex(/^ff_[a-z0-9]{8,32}$/)
      .nullable(),
    paged: z.boolean(),
    pageChannelCount: z.number().int().nonnegative(),
    thresholdId: z.string().min(1).nullable(),
    // The close-out vocabulary belongs to the declarer that produces it; a second copy here would
    // drift from it. Omitted reads as null, which is the shape every non-recovery row has.
    closeOut: z.enum(INCIDENT_CLOSE_OUTS).nullable().default(null),
    occurredAt: Iso8601,
  })
  .strict()
  // Null means "this row is not a recovery", never "the recovery's outcome is unknown". Only a
  // `recovered` decision has something to close out, so either side of that is a contradiction and
  // refused — otherwise the column answers "was the recovery clean?" with a shrug.
  .superRefine((value, ctx) => {
    if (value.decision === "recovered" && value.closeOut === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["closeOut"],
        message: "a recovered action must record what became of the incident",
      });
      return;
    }
    if (value.decision !== "recovered" && value.closeOut !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["closeOut"],
        message: `closeOut belongs only to a recovered action, not ${value.decision}`,
      });
    }
  });
export type SloEnforcementActionRecord = z.infer<typeof SloEnforcementActionRecordSchema>;

export interface EvaluationRecordInput {
  readonly sloId: string;
  readonly surface: string;
  readonly tenantId: string | null;
  readonly target: number;
  readonly verdict: BurnRateVerdict;
  readonly evaluatedAt: string;
  readonly evaluationId?: string;
}

export function evaluationRecordFromVerdict(input: EvaluationRecordInput): SloEvaluationRecord {
  return SloEvaluationRecordSchema.parse({
    evaluationId: input.evaluationId ?? generateEvaluationId(),
    tenantId: input.tenantId,
    sloId: input.sloId,
    surface: input.surface,
    breached: input.verdict.breached,
    worstSeverity: input.verdict.worstSeverity,
    worstThresholdId: input.verdict.worstThresholdId,
    target: input.target,
    evaluations: [...input.verdict.evaluations],
    evaluatedAt: input.evaluatedAt,
  });
}

/**
 * What a decision's pages actually reached: the number of channels that accepted the page. It is
 * what `paged` and `pageChannelCount` are written from (ADR-0415's open end), because both are past
 * tense — they used to be written from the *plan*, before anything had attempted delivery, so a row
 * reading `paged: true` was a statement about a page nobody had yet tried to send.
 */
export interface PageDeliveryTally {
  readonly deliveredChannels: number;
}

export interface EnforcementActionInput {
  readonly decision: EnforcementDecision | LatencyEnforcementDecision;
  readonly tenantId: string | null;
  readonly occurredAt: string;
  /**
   * What this writer's delivery reached. Null — no deliverer was wired, or the decision carries no
   * page — records `paged: false`, because nothing was delivered by the time the row was written.
   */
  readonly pageDelivery: PageDeliveryTally | null;
  readonly signal?: SloSignal;
  readonly thresholdId?: string | null;
  readonly actionId?: string;
}

export function enforcementActionFromDecision(
  input: EnforcementActionInput,
): SloEnforcementActionRecord {
  const { decision } = input;
  const base = {
    actionId: input.actionId ?? generateEnforcementActionId(),
    tenantId: input.tenantId,
    sloId: decision.sloId,
    surface: decision.surface,
    signal: input.signal ?? "availability",
    decision: decision.kind,
    occurredAt: input.occurredAt,
    thresholdId: input.thresholdId ?? null,
    closeOut: null,
  };
  const delivered = input.pageDelivery?.deliveredChannels ?? 0;
  if (!Number.isInteger(delivered) || delivered < 0) {
    throw new Error(
      `a page delivery tally must be a non-negative integer, got ${String(delivered)}`,
    );
  }
  const pageFields = { paged: delivered > 0, pageChannelCount: delivered };

  if (decision.kind === "breach_opened") {
    return SloEnforcementActionRecordSchema.parse({
      ...base,
      severity: decision.severity,
      incidentId: decision.plan.incident.id,
      killSwitchId: decision.plan.killSwitch?.id ?? null,
      // A rollback that was declared and could not be recorded keeps its flag and names no switch:
      // the row says which flag the registration wanted a kill switch for, and that none exists.
      flagId:
        decision.plan.killSwitch?.flagId ?? decision.plan.killSwitchUnrecorded?.flagId ?? null,
      ...pageFields,
      thresholdId: input.thresholdId ?? decision.verdict.worstThresholdId,
    });
  }

  // An escalation is stored as an ongoing action carrying the new grade and its re-page: the
  // catalog's decision CHECK names three kinds, and an ongoing row with a severity is unambiguous —
  // `breach_ongoing` carries none otherwise. Widening the CHECK is the cleaner record and is a
  // migration this writer does not need to make the escalation legible.
  if (decision.kind === "breach_escalated") {
    return SloEnforcementActionRecordSchema.parse({
      ...base,
      decision: "breach_ongoing",
      severity: decision.severity,
      incidentId: decision.incidentId,
      killSwitchId: null,
      flagId: null,
      ...pageFields,
    });
  }

  if (decision.kind === "recovered") {
    return SloEnforcementActionRecordSchema.parse({
      ...base,
      severity: null,
      incidentId: decision.incidentId,
      killSwitchId: decision.killSwitchId,
      flagId: null,
      paged: false,
      pageChannelCount: 0,
      closeOut: decision.closeOut,
    });
  }

  return SloEnforcementActionRecordSchema.parse({
    ...base,
    severity: null,
    incidentId: decision.incidentId,
    killSwitchId: null,
    flagId: null,
    paged: false,
    pageChannelCount: 0,
  });
}

export const LATENCY_PERCENTILES = ["p50", "p95", "p99"] as const;

export const SloLatencyEvaluationRecordSchema = z
  .object({
    evaluationId: z.string().regex(/^slle_[a-z0-9]{8,40}$/),
    tenantId: z.string().uuid().nullable(),
    sloId: z.string().min(1),
    surface: z.string().min(1),
    breached: z.boolean(),
    worstSeverity: SeveritySchema.nullable(),
    worstThresholdId: z.string().min(1).nullable(),
    worstPercentile: z.enum(LATENCY_PERCENTILES).nullable(),
    sampleCount: z.number().int().nonnegative(),
    breaches: z.array(z.unknown()),
    evaluatedAt: Iso8601,
  })
  .strict();
export type SloLatencyEvaluationRecord = z.infer<typeof SloLatencyEvaluationRecordSchema>;

export interface LatencyEvaluationRecordInput {
  readonly sloId: string;
  readonly surface: string;
  readonly tenantId: string | null;
  readonly verdict: LatencyVerdict;
  readonly evaluatedAt: string;
  readonly evaluationId?: string;
}

export function latencyEvaluationRecordFromVerdict(
  input: LatencyEvaluationRecordInput,
): SloLatencyEvaluationRecord {
  return SloLatencyEvaluationRecordSchema.parse({
    evaluationId: input.evaluationId ?? generateLatencyEvaluationId(),
    tenantId: input.tenantId,
    sloId: input.sloId,
    surface: input.surface,
    breached: input.verdict.breached,
    worstSeverity: input.verdict.worstSeverity,
    worstThresholdId: input.verdict.worstThresholdId,
    worstPercentile: input.verdict.worstPercentile,
    sampleCount: input.verdict.sampleCount,
    breaches: [...input.verdict.breaches],
    evaluatedAt: input.evaluatedAt,
  });
}

/**
 * The two session settings a scoped **write** needs, and the wrapper that picks exactly one.
 *
 * Until the policy split these stores set nothing at all, which worked only because a table's owner
 * bypasses its policies. As a non-owner the single `ALL`-scope policy admitted a platform row
 * (`tenant_id IS NULL` satisfied its `WITH CHECK` unconditionally — the defect) and refused a
 * tenant row outright, because with no context `current_setting('app.current_tenant_id', true)`
 * answers NULL or `''` and the comparison is never true. So both arms are needed: the platform one
 * because the split now demands a grant, and the tenant one because nothing ever supplied a context
 * for a row the store had always been able to write as the owner.
 *
 * Reads were left unwrapped when this comment was written, on the ground that scoping them is "a
 * separate change about owner-independence". That change is `scopeFilter` + `scopedRead` below.
 */
export const SET_TENANT_CONTEXT_SQL = "SELECT set_config('app.current_tenant_id', $1, true)";

export const SET_PLATFORM_RECORD_WRITE_SQL = setPlatformWriteSql("record");

/**
 * `scopeFilter` lives in `kernel-pg` beside `setPlatformWriteSql` and `isoInstant` — eight packages
 * held a verbatim copy and `kernel-pg` is the only dependency all eight share. The rule that chooses
 * between the strict and the inclusive spelling, and the two measurements behind the branch, are
 * written down there once.
 *
 * **Which this package reads: the strict form**, for all three tables. These reads are nearly all
 * aggregates, which is the sharp case — the caller gets a plausible scalar, not a visibly long list.
 * Measured live with two tenant breach rows beside one platform row on the same `slo_id`:
 * `countBreachesSince` answered **3** as the owner and **1** as a non-owner, so a burn-rate input
 * driving an incident declaration was off by a factor of three in the direction that pages.
 */
export { scopeFilter, type ScopeFilter } from "@crossengin/kernel-pg";

function assertTenantId(tenantId: string): void {
  assertScopeTenantId(tenantId);
}

/**
 * A **read**'s scope: a tenant context, or nothing at all.
 *
 * Nothing for the platform scope, because the platform read arm is `SELECT`-scoped on
 * `tenant_id IS NULL` and demands no grant. A read does not claim the write elevation: it does not
 * need it, and a privilege claimed for no reason is one the next statement in the same transaction
 * inherits.
 */
export async function scopedRead<T>(
  conn: PgConnection,
  tenantId: string | null,
  fn: (tx: PgConnection) => Promise<T>,
): Promise<T> {
  if (tenantId !== null) assertTenantId(tenantId);
  return conn.transaction(async (tx) => {
    if (tenantId !== null) await tx.query(SET_TENANT_CONTEXT_SQL, [tenantId]);
    return fn(tx);
  });
}

// `async` rather than returning `conn.transaction(...)` directly, so a rejected tenant id arrives
// as a rejection like every other failure here. A synchronous throw out of a `Promise`-returning
// function is a trap for a caller that only writes `.catch`.
export async function scopedWrite<T>(
  conn: PgConnection,
  tenantId: string | null,
  fn: (tx: PgConnection) => Promise<T>,
): Promise<T> {
  if (tenantId !== null) assertTenantId(tenantId);
  return conn.transaction(async (tx) => {
    if (tenantId === null) await tx.query(SET_PLATFORM_RECORD_WRITE_SQL);
    else await tx.query(SET_TENANT_CONTEXT_SQL, [tenantId]);
    return fn(tx);
  });
}
