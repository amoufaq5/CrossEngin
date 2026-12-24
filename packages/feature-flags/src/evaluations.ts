import { z } from "zod";
import { FLAG_ENVIRONMENTS } from "./flags.js";

export const EVALUATION_REASONS = [
  "default_returned",
  "kill_switch_active",
  "flag_not_found",
  "flag_archived",
  "flag_paused",
  "flag_disabled_for_environment",
  "specific_principal_match",
  "specific_tenant_match",
  "tenant_attribute_match",
  "principal_attribute_match",
  "percentage_bucket_match",
  "segment_match",
  "custom_predicate_match",
  "exclusion_rule_hit",
  "fallthrough_to_default",
  "error_returned_default",
  "expired_returned_default",
  /**
   * An `all_users` rule matched. There was no member for it: `all_users` is a targeting kind and no
   * reason named it, so the only answers an evaluator had were to misname it or to refuse it
   * (ADR-0489). Appended rather than placed, so every stored reason keeps its meaning.
   */
  "all_users_match",
  /**
   * A multivariate or percentage-rollout flag served a variant by the flag's own weighted bucket —
   * no rule matched. Distinct from `percentage_bucket_match`, which is a *rule's* bucket and so
   * names the rule; this one names the variant and no rule (ADR-0489).
   */
  "rollout_bucket_match",
] as const;
export type EvaluationReason = (typeof EVALUATION_REASONS)[number];

export const TERMINAL_REASONS: ReadonlySet<EvaluationReason> = new Set([
  "default_returned",
  "kill_switch_active",
  "flag_not_found",
  "flag_archived",
  "flag_paused",
  "flag_disabled_for_environment",
  "exclusion_rule_hit",
  "fallthrough_to_default",
  "error_returned_default",
  "expired_returned_default",
]);

export const FlagEvaluationSchema = z
  .object({
    id: z.string().regex(/^fev_[a-z0-9]{8,40}$/),
    tenantId: z.string().uuid().nullable(),
    flagKey: z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)*$/),
    flagId: z
      .string()
      .regex(/^ff_[a-z0-9]{8,32}$/)
      .nullable(),
    flagVersion: z
      .string()
      .regex(/^[0-9]+\.[0-9]+\.[0-9]+$/)
      .nullable(),
    // `FLAG_ENVIRONMENTS`, not an inline copy of it (ADR-0613): the record of an evaluation and the
    // flag it evaluated must not disagree about which environments exist.
    environment: z.enum(FLAG_ENVIRONMENTS),
    principalId: z.string().uuid().nullable(),
    sessionId: z.string().max(120).nullable(),
    evaluatedAt: z.string().datetime({ offset: true }),
    evaluationLatencyUs: z.number().int().min(0).max(10_000_000),
    reason: z.enum(EVALUATION_REASONS),
    matchedRuleId: z
      .string()
      .regex(/^ftr_[a-z0-9]{8,40}$/)
      .nullable(),
    matchedSegmentId: z
      .string()
      .regex(/^fseg_[a-z0-9]{8,40}$/)
      .nullable(),
    servedVariantKey: z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/)
      .max(80)
      .nullable(),
    servedValueJson: z.string().min(1).max(10_000),
    killSwitchId: z
      .string()
      .regex(/^fks_[a-z0-9]{8,40}$/)
      .nullable(),
    bucketingValueSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    requestId: z
      .string()
      .regex(/^req_[A-Za-z0-9_-]{8,64}$/)
      .nullable(),
    correlationId: z.string().max(200).nullable(),
    isSampled: z.boolean().default(true),
    errorCode: z.string().max(80).nullable(),
    errorMessage: z.string().max(500).nullable(),
  })
  .superRefine((e, ctx) => {
    try {
      JSON.parse(e.servedValueJson);
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["servedValueJson"],
        message: "servedValueJson must be valid JSON",
      });
    }
    if (e.reason === "kill_switch_active" && e.killSwitchId === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["killSwitchId"],
        message: "kill_switch_active reason requires killSwitchId",
      });
    }
    if (e.reason === "segment_match" && e.matchedSegmentId === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["matchedSegmentId"],
        message: "segment_match reason requires matchedSegmentId",
      });
    }
    const ruleMatchReasons: ReadonlySet<EvaluationReason> = new Set([
      "all_users_match",
      "specific_principal_match",
      "specific_tenant_match",
      "tenant_attribute_match",
      "principal_attribute_match",
      "percentage_bucket_match",
      "custom_predicate_match",
      "exclusion_rule_hit",
    ]);
    if (ruleMatchReasons.has(e.reason) && e.matchedRuleId === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["matchedRuleId"],
        message: `${e.reason} reason requires matchedRuleId`,
      });
    }
    if (e.reason === "rollout_bucket_match") {
      if (e.servedVariantKey === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["servedVariantKey"],
          message: "rollout_bucket_match reason requires servedVariantKey",
        });
      }
      if (e.matchedRuleId !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["matchedRuleId"],
          message: "rollout_bucket_match is the flag's own bucket and names no rule",
        });
      }
    }
    if (
      e.reason === "error_returned_default" &&
      (e.errorCode === null || e.errorMessage === null)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["errorCode"],
        message: "error_returned_default reason requires errorCode + errorMessage",
      });
    }
    if (e.reason === "flag_not_found" && e.flagId !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["flagId"],
        message: "flag_not_found reason cannot have flagId",
      });
    }
  });
export type FlagEvaluation = z.infer<typeof FlagEvaluationSchema>;

export interface EvaluationAggregate {
  readonly totalEvaluations: number;
  readonly reasonCounts: Readonly<Partial<Record<EvaluationReason, number>>>;
  readonly variantCounts: Readonly<Record<string, number>>;
  readonly errorCount: number;
  readonly errorRate: number;
  readonly p50LatencyUs: number;
  readonly p99LatencyUs: number;
  readonly killSwitchHitCount: number;
}

const percentile = (sorted: readonly number[], p: number): number => {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
};

export const aggregateEvaluations = (
  evaluations: readonly FlagEvaluation[],
): EvaluationAggregate => {
  const reasonCounts: Partial<Record<EvaluationReason, number>> = {};
  const variantCounts: Record<string, number> = {};
  let errorCount = 0;
  let killSwitchHitCount = 0;
  const latencies: number[] = [];
  for (const e of evaluations) {
    reasonCounts[e.reason] = (reasonCounts[e.reason] ?? 0) + 1;
    if (e.servedVariantKey !== null) {
      variantCounts[e.servedVariantKey] = (variantCounts[e.servedVariantKey] ?? 0) + 1;
    }
    if (e.reason === "error_returned_default") errorCount++;
    if (e.reason === "kill_switch_active") killSwitchHitCount++;
    latencies.push(e.evaluationLatencyUs);
  }
  latencies.sort((a, b) => a - b);
  return {
    totalEvaluations: evaluations.length,
    reasonCounts,
    variantCounts,
    errorCount,
    errorRate: evaluations.length === 0 ? 0 : errorCount / evaluations.length,
    p50LatencyUs: percentile(latencies, 50),
    p99LatencyUs: percentile(latencies, 99),
    killSwitchHitCount,
  };
};

export const isTerminalReason = (reason: EvaluationReason): boolean => TERMINAL_REASONS.has(reason);

export const isFallbackEvaluation = (evaluation: FlagEvaluation): boolean =>
  evaluation.reason === "default_returned" ||
  evaluation.reason === "fallthrough_to_default" ||
  evaluation.reason === "error_returned_default" ||
  evaluation.reason === "flag_not_found";
