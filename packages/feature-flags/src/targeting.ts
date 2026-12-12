import { z } from "zod";

export const TARGETING_RULE_KINDS = [
  "all_users",
  "specific_tenants",
  "specific_principals",
  "tenant_attribute_equals",
  "tenant_attribute_in",
  "principal_attribute_equals",
  "principal_attribute_in",
  "percentage_bucket",
  "segment_match",
  "custom_predicate",
] as const;
export type TargetingRuleKind = (typeof TARGETING_RULE_KINDS)[number];

export const SEGMENT_KINDS = [
  "role_based",
  "tenant_tier_based",
  "tenant_attribute_based",
  "geo_based",
  "device_based",
  "custom_predicate",
] as const;
export type SegmentKind = (typeof SEGMENT_KINDS)[number];

const AllUsersTargetingSchema = z.object({
  kind: z.literal("all_users"),
});

const SpecificTenantsTargetingSchema = z.object({
  kind: z.literal("specific_tenants"),
  tenantIds: z.array(z.string().uuid()).min(1).max(10_000),
});

const SpecificPrincipalsTargetingSchema = z.object({
  kind: z.literal("specific_principals"),
  principalIds: z.array(z.string().uuid()).min(1).max(10_000),
});

const TenantAttributeEqualsSchema = z.object({
  kind: z.literal("tenant_attribute_equals"),
  attributePath: z.string().regex(/^[a-z][a-zA-Z0-9_.]*$/).max(120),
  expectedValue: z.union([z.string(), z.number(), z.boolean()]),
});

const TenantAttributeInSchema = z.object({
  kind: z.literal("tenant_attribute_in"),
  attributePath: z.string().regex(/^[a-z][a-zA-Z0-9_.]*$/).max(120),
  allowedValues: z.array(z.union([z.string(), z.number()])).min(1).max(1000),
});

const PrincipalAttributeEqualsSchema = z.object({
  kind: z.literal("principal_attribute_equals"),
  attributePath: z.string().regex(/^[a-z][a-zA-Z0-9_.]*$/).max(120),
  expectedValue: z.union([z.string(), z.number(), z.boolean()]),
});

const PrincipalAttributeInSchema = z.object({
  kind: z.literal("principal_attribute_in"),
  attributePath: z.string().regex(/^[a-z][a-zA-Z0-9_.]*$/).max(120),
  allowedValues: z.array(z.union([z.string(), z.number()])).min(1).max(1000),
});

const PercentageBucketSchema = z.object({
  kind: z.literal("percentage_bucket"),
  bucketingKey: z.enum(["tenant_id", "principal_id", "session_id"]),
  salt: z.string().min(4).max(120),
  minBucketInclusive: z.number().int().min(0).max(10_000),
  maxBucketExclusive: z.number().int().min(0).max(10_000),
});

const SegmentMatchSchema = z.object({
  kind: z.literal("segment_match"),
  segmentId: z.string().regex(/^fseg_[a-z0-9]{8,40}$/),
});

const CustomPredicateSchema = z.object({
  kind: z.literal("custom_predicate"),
  predicate: z.string().min(1).max(2000),
  description: z.string().max(500),
});

export const TargetingRuleConditionSchema = z
  .discriminatedUnion("kind", [
    AllUsersTargetingSchema,
    SpecificTenantsTargetingSchema,
    SpecificPrincipalsTargetingSchema,
    TenantAttributeEqualsSchema,
    TenantAttributeInSchema,
    PrincipalAttributeEqualsSchema,
    PrincipalAttributeInSchema,
    PercentageBucketSchema,
    SegmentMatchSchema,
    CustomPredicateSchema,
  ])
  .superRefine((c, ctx) => {
    if (c.kind === "percentage_bucket") {
      if (c.minBucketInclusive >= c.maxBucketExclusive) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["maxBucketExclusive"],
          message: "maxBucketExclusive must be greater than minBucketInclusive",
        });
      }
    }
  });
export type TargetingRuleCondition = z.infer<typeof TargetingRuleConditionSchema>;

export const TargetingRuleSchema = z
  .object({
    id: z.string().regex(/^ftr_[a-z0-9]{8,40}$/),
    tenantId: z.string().uuid().nullable(),
    flagId: z.string().regex(/^ff_[a-z0-9]{8,32}$/),
    priority: z.number().int().min(0).max(1000),
    label: z.string().min(1).max(200),
    condition: TargetingRuleConditionSchema,
    servedVariantKey: z
      .string()
      .regex(/^[a-z][a-z0-9_]*$/)
      .max(80)
      .nullable(),
    servedValueJson: z.string().min(1).max(10_000).nullable(),
    isExclusion: z.boolean().default(false),
    description: z.string().max(500).optional(),
    createdAt: z.string().datetime({ offset: true }),
    createdBy: z.string().uuid(),
  })
  .superRefine((r, ctx) => {
    if (r.servedVariantKey === null && r.servedValueJson === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["servedVariantKey"],
        message:
          "rule must specify either servedVariantKey or servedValueJson",
      });
    }
    if (r.servedVariantKey !== null && r.servedValueJson !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["servedVariantKey"],
        message:
          "rule cannot specify both servedVariantKey and servedValueJson",
      });
    }
    if (r.servedValueJson !== null) {
      try {
        JSON.parse(r.servedValueJson);
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["servedValueJson"],
          message: "servedValueJson must be valid JSON",
        });
      }
    }
  });
export type TargetingRule = z.infer<typeof TargetingRuleSchema>;

export const SegmentSchema = z.object({
  id: z.string().regex(/^fseg_[a-z0-9]{8,40}$/),
  tenantId: z.string().uuid().nullable(),
  key: z.string().regex(/^[a-z][a-z0-9_.]*$/).max(120),
  label: z.string().min(1).max(200),
  description: z.string().min(1).max(2000),
  kind: z.enum(SEGMENT_KINDS),
  rules: z.array(TargetingRuleConditionSchema).min(1).max(100),
  createdAt: z.string().datetime({ offset: true }),
  createdBy: z.string().uuid(),
  archivedAt: z.string().datetime({ offset: true }).nullable(),
});
export type Segment = z.infer<typeof SegmentSchema>;

export interface TargetingContext {
  readonly tenantId: string | null;
  readonly principalId: string | null;
  readonly sessionId: string | null;
  readonly tenantAttributes: Readonly<Record<string, unknown>>;
  readonly principalAttributes: Readonly<Record<string, unknown>>;
  readonly geoCountry: string | null;
  readonly device: string | null;
}

const readAttribute = (
  attrs: Readonly<Record<string, unknown>>,
  path: string,
): unknown => {
  const segments = path.split(".");
  let cursor: unknown = attrs;
  for (const s of segments) {
    if (typeof cursor !== "object" || cursor === null) return undefined;
    cursor = (cursor as Record<string, unknown>)[s];
  }
  return cursor;
};

export const evaluateTargetingCondition = (
  condition: TargetingRuleCondition,
  context: TargetingContext,
  segmentResolver?: (segmentId: string) => Segment | null,
): boolean => {
  switch (condition.kind) {
    case "all_users":
      return true;
    case "specific_tenants":
      return (
        context.tenantId !== null &&
        condition.tenantIds.includes(context.tenantId)
      );
    case "specific_principals":
      return (
        context.principalId !== null &&
        condition.principalIds.includes(context.principalId)
      );
    case "tenant_attribute_equals": {
      const v = readAttribute(context.tenantAttributes, condition.attributePath);
      return v === condition.expectedValue;
    }
    case "tenant_attribute_in": {
      const v = readAttribute(context.tenantAttributes, condition.attributePath);
      if (typeof v !== "string" && typeof v !== "number") return false;
      return (condition.allowedValues as readonly (string | number)[]).includes(v);
    }
    case "principal_attribute_equals": {
      const v = readAttribute(
        context.principalAttributes,
        condition.attributePath,
      );
      return v === condition.expectedValue;
    }
    case "principal_attribute_in": {
      const v = readAttribute(
        context.principalAttributes,
        condition.attributePath,
      );
      if (typeof v !== "string" && typeof v !== "number") return false;
      return (condition.allowedValues as readonly (string | number)[]).includes(v);
    }
    case "percentage_bucket": {
      const bucketingValue =
        condition.bucketingKey === "tenant_id"
          ? context.tenantId
          : condition.bucketingKey === "principal_id"
            ? context.principalId
            : context.sessionId;
      if (bucketingValue === null) return false;
      const bucket = computeStableBucket(bucketingValue, condition.salt);
      return (
        bucket >= condition.minBucketInclusive &&
        bucket < condition.maxBucketExclusive
      );
    }
    case "segment_match": {
      if (segmentResolver === undefined) return false;
      const segment = segmentResolver(condition.segmentId);
      if (segment === null) return false;
      return segment.rules.some((r) =>
        evaluateTargetingCondition(r, context, segmentResolver),
      );
    }
    case "custom_predicate":
      return false;
  }
};

export const computeStableBucket = (
  bucketingValue: string,
  salt: string,
): number => {
  const combined = `${salt}|${bucketingValue}`;
  let hash = 2_166_136_261;
  for (let i = 0; i < combined.length; i++) {
    hash = (hash ^ combined.charCodeAt(i)) >>> 0;
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  return hash % 10_000;
};

/**
 * Evaluation order, and it is a **total** order rather than merely an ascending one.
 *
 * `priority` is `BETWEEN 0 AND 1000` and carries no uniqueness, so two rules on one flag can tie —
 * and the tiebreak used to be whatever order the caller handed them in. For a sort that only
 * *displays* rules that is harmless; for `chooseTargetingRule`, which stops at the first match, a
 * tie means **the served value depends on the order the rules arrived in**: two rules at priority 10
 * serving different variants answer differently depending on the query plan that fetched them, the
 * page they fell on, or which replica asked. `id` is the one column with a table-wide unique
 * constraint, so appending it is what makes the order total — ADR-0327's reason for keyseting
 * `scanAll` on `tombstone_id` rather than on a `deleted_at` that can tie.
 *
 * It is arbitrary *and* deterministic, and only the second half is load-bearing: an operator who
 * wants a specific order between two rules expresses it with distinct priorities, which is what the
 * column is for. `PostgresTargetingRuleStore` issues `ORDER BY priority, rule_id` so the database
 * and this function agree rather than the sort having to repair the read.
 */
export const sortRulesByPriority = (
  rules: readonly TargetingRule[],
): readonly TargetingRule[] =>
  [...rules].sort((a, b) =>
    a.priority !== b.priority ? a.priority - b.priority : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

/**
 * Whether this evaluator can answer a condition at all, as opposed to answering it `false`.
 *
 * `evaluateTargetingCondition` answers `false` for a `custom_predicate` (nothing here evaluates a
 * predicate string) and for a `segment_match` it cannot resolve, so for those two a `false` is not a
 * statement about the context. For an inclusion rule that is harmless — not matching grants nothing —
 * but for an **exclusion** rule it is a fail-open: the rule exists to withhold the flag from a cohort,
 * and reading "cannot tell" as "not in the cohort" hands the feature to exactly the principals it was
 * written to keep out (ADR-0489). A segment is evaluable only if it resolves and every one of its own
 * conditions is.
 */
export const isConditionEvaluable = (
  condition: TargetingRuleCondition,
  segmentResolver?: (segmentId: string) => Segment | null,
): boolean => {
  if (condition.kind === "custom_predicate") return false;
  if (condition.kind !== "segment_match") return true;
  if (segmentResolver === undefined) return false;
  const segment = segmentResolver(condition.segmentId);
  if (segment === null) return false;
  return segment.rules.every((r) => isConditionEvaluable(r, segmentResolver));
};

/**
 * The first rule that matched, whether matching it *withholds* the flag, and the exclusion rule this
 * evaluator could not answer, if the walk reached one before any match.
 *
 * `unevaluable` is **required** and `null` when nothing stopped the walk, so a caller cannot read a
 * decision without having been told that an exclusion went unanswered (ADR-0489).
 */
export interface TargetingDecision {
  readonly matched: TargetingRule | null;
  readonly excluded: boolean;
  readonly unevaluable: TargetingRule | null;
}

/**
 * The first rule that matches, in `sortRulesByPriority` order — the composition that was missing.
 *
 * `evaluateTargetingCondition` answers for one condition and `sortRulesByPriority` puts a list in
 * order; nothing joined them, so every would-be caller had to re-decide **first match or every
 * match**, and the two answers differ for every flag with more than one rule. Writing it down once
 * is what makes order behaviour rather than presentation, which is in turn why the store has to
 * preserve it.
 *
 * First match wins, which is `chooseTransition`'s shape and the reason ADR-0331 had to preserve
 * array order in a workflow definition's digest. `isExclusion` is reported rather than skipped: an
 * exclusion rule that matches is the answer — the flag is **withheld** — and a caller that filtered
 * exclusions out before calling would turn the one rule kind that denies into one that does nothing.
 * `evaluations.ts` has a reason for that outcome (`exclusion_rule_hit`) and it is terminal.
 *
 * An inclusion rule this evaluator cannot answer (`isConditionEvaluable`) is skipped: not matching
 * grants nothing. An **exclusion** rule it cannot answer stops the walk and is returned as
 * `unevaluable`, because skipping it would grant the flag to the cohort it withholds — the walk was
 * previously silent here and `evaluateFlag` turns this into `error_returned_default` (ADR-0489).
 */
export const chooseTargetingRule = (
  rules: readonly TargetingRule[],
  context: TargetingContext,
  segmentResolver?: (segmentId: string) => Segment | null,
): TargetingDecision => {
  for (const rule of sortRulesByPriority(rules)) {
    if (!isConditionEvaluable(rule.condition, segmentResolver)) {
      if (rule.isExclusion) return { matched: null, excluded: false, unevaluable: rule };
      continue;
    }
    if (!evaluateTargetingCondition(rule.condition, context, segmentResolver)) continue;
    return { matched: rule, excluded: rule.isExclusion, unevaluable: null };
  }
  return { matched: null, excluded: false, unevaluable: null };
};
