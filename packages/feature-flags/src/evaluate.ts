import { FlagEvaluationSchema, type EvaluationReason, type FlagEvaluation } from "./evaluations.js";
import {
  isFlagActive,
  isFlagInEnvironment,
  parseDefaultValue,
  type FlagDefinition,
  type FlagEnvironment,
  type FlagKind,
  type FlagStatus,
} from "./flags.js";
import { findActiveKillSwitch, type KillSwitch } from "./kill-switches.js";
import {
  chooseTargetingRule,
  computeStableBucket,
  type Segment,
  type TargetingContext,
  type TargetingRule,
  type TargetingRuleCondition,
  type TargetingRuleKind,
} from "./targeting.js";

/**
 * The evaluator this package modelled every ingredient of and never composed (ADR-0336, ADR-0489).
 *
 * Pure: no clock, no store, no id. Everything it reads is handed to it, and everything it decides is
 * in the returned `FlagDecision`. It deliberately does **not** return a `FlagEvaluation`, which is the
 * record of an evaluation — an `fev_…` id, a measured latency, a request id and a digest of the
 * bucketing value are facts about a *recording*, and a pure function asked for them can only invent
 * them. `toFlagEvaluation` is the half that builds the record from a decision plus those facts, and
 * its test is what proves every decision this function can return is a representable record.
 * `meta.feature_flag_evaluations` has no writer and must not get one (~124 TB/yr measured), so today
 * nothing calls it outside tests; it exists so the refinement pairs reason ↔ field are checked
 * against what this evaluator actually produces rather than against what it was hoped to.
 *
 * Precedence, and the order is the decision:
 *
 *  1. **scope** — a flag belonging to another tenant is `flag_not_found`, never served. The store's
 *     inclusive read already confines it; this is the second belt, because a caller holding a flag
 *     row from anywhere else must not be able to serve it across tenants.
 *  2. **kill switch** — an active switch in scope answers its overridden value whatever the flag's
 *     status, because a switch is the emergency stop and must not depend on anything below it.
 *  3. **status** — `FLAG_STATUS_EVALUATION`, then expiry (`isFlagActive`).
 *  4. **environment** — `isFlagInEnvironment`.
 *  5. **targeting** — the first matching rule (`chooseTargetingRule`).
 *  6. **rollout** — a multivariate or percentage-rollout flag's own weighted bucket.
 *  7. **default**.
 *
 * Every refusal to answer is `error_returned_default` serving the flag's default value (or JSON
 * `null` when there is no flag to default from), and never an exception: a caller asking about ten
 * flags must not lose nine answers to one bad row.
 */

/** A deployment's request, as `evaluateFlag` reads it: the targeting context plus where it runs. */
export interface FlagEvaluationContext extends TargetingContext {
  readonly environment: FlagEnvironment;
}

/**
 * An input the caller could not establish, carried as a value rather than thrown.
 *
 * `fault` is a short `snake_case` code and `detail` a sentence naming no stored value (both reach a
 * response). Kept apart from an empty list on purpose: `[]` kill switches is the claim *nothing is
 * killed*, while a fault is *nobody could read the switches*, and evaluating the second as the first
 * would serve a feature somebody had switched off (ADR-0331's claim-versus-gap).
 */
export interface FlagInputFault {
  readonly fault: string;
  readonly detail: string;
}

export const isFlagInputFault = (value: unknown): value is FlagInputFault =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  typeof (value as { fault?: unknown }).fault === "string";

/** The flag a key resolved to: a definition, nothing, or a row nobody could read. */
export interface FlagLookup {
  readonly key: string;
  readonly flag: FlagDefinition | null | FlagInputFault;
}

export interface EvaluateFlagOptions {
  /**
   * The flag's resolved targeting rules. **Required**: an omitted list defaulting to `[]` would read
   * as *no rule matched* while an exclusion rule sat unconsulted.
   */
  readonly rules: readonly TargetingRule[] | FlagInputFault;
  /**
   * Every kill switch that might cover this flag; the active one in scope is chosen here
   * (`findActiveKillSwitch`). **Required** for the stronger form of the same reason: the safe-looking
   * default — no switches — is the one that serves a flag an operator killed.
   */
  readonly killSwitches: readonly KillSwitch[] | FlagInputFault;
  readonly now: Date;
  /**
   * Resolves a `segment_match` rule's segment. `null` states that this deployment has no segment
   * source, which is every deployment today (there is no segment table), so a segment rule is
   * inert as an inclusion and a refusal as an exclusion.
   */
  readonly segmentResolver: ((segmentId: string) => Segment | null) | null;
}

/** What `evaluateFlag` decided. Every field is a statement about this one evaluation. */
export interface FlagDecision {
  readonly flagKey: string;
  readonly flagId: string | null;
  readonly reason: EvaluationReason;
  /** The served value, parsed. */
  readonly value: unknown;
  readonly valueJson: string;
  readonly variantKey: string | null;
  readonly matchedRuleId: string | null;
  readonly matchedSegmentId: string | null;
  readonly killSwitchId: string | null;
  /** The value a bucket was computed from, when one was — a tenant, principal or session id. */
  readonly bucketingValue: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
}

/**
 * What each status means for an evaluation: `null` is *serve on*, a reason is *stop here and serve
 * the default with this reason*.
 *
 * Total so a fifth status is a compile error here rather than a status inheriting whichever branch an
 * `if` chain ended on. `draft` answers `default_returned` because no reason names it and a draft flag
 * has never served anything but its default; the two `default_returned` causes (a draft flag, and an
 * active flag with nothing to evaluate) both serve the default, which is the property a client acts on.
 */
export const FLAG_STATUS_EVALUATION: Readonly<Record<FlagStatus, EvaluationReason | null>> =
  Object.freeze({
    draft: "default_returned",
    active: null,
    paused: "flag_paused",
    archived: "flag_archived",
  });

/** The reason a matched rule is reported under, by its condition kind. Total over the ten kinds. */
export const RULE_MATCH_REASON: Readonly<Record<TargetingRuleKind, EvaluationReason>> =
  Object.freeze({
    all_users: "all_users_match",
    specific_tenants: "specific_tenant_match",
    specific_principals: "specific_principal_match",
    tenant_attribute_equals: "tenant_attribute_match",
    tenant_attribute_in: "tenant_attribute_match",
    principal_attribute_equals: "principal_attribute_match",
    principal_attribute_in: "principal_attribute_match",
    percentage_bucket: "percentage_bucket_match",
    segment_match: "segment_match",
    custom_predicate: "custom_predicate_match",
  });

/**
 * The JSON type a flag of each kind may serve from a rule or a variant, or `"any"`.
 *
 * A boolean flag answering `"yes"` is a client crash waiting for a release, and nothing at authoring
 * time compares a rule's `servedValueJson` with its flag's kind — so the evaluator refuses the
 * mismatch rather than serve it. A kill switch's value is deliberately **not** checked: the
 * emergency stop must not be withheld by a type check, and an operator arming one names the value.
 */
export const FLAG_KIND_SERVES: Readonly<Record<FlagKind, "boolean" | "string" | "number" | "any">> =
  Object.freeze({
    boolean: "boolean",
    string: "string",
    number: "number",
    json: "any",
    multivariate: "any",
    percentage_rollout: "any",
    kill_switch: "any",
  });

/** Whether `value` is something a flag of `kind` may serve. */
export const servesKind = (kind: FlagKind, value: unknown): boolean => {
  const wanted = FLAG_KIND_SERVES[kind];
  return wanted === "any" || typeof value === wanted;
};

/** The kinds whose `variants` the rollout tier buckets over. */
const ROLLOUT_KINDS: ReadonlySet<FlagKind> = new Set(["multivariate", "percentage_rollout"]);

const inScope = (tenantId: string | null, context: TargetingContext): boolean =>
  tenantId === null || tenantId === context.tenantId;

const bucketingValueFor = (
  condition: TargetingRuleCondition,
  context: TargetingContext,
): string | null => {
  if (condition.kind !== "percentage_bucket") return null;
  return condition.bucketingKey === "tenant_id"
    ? context.tenantId
    : condition.bucketingKey === "principal_id"
      ? context.principalId
      : context.sessionId;
};

interface Served {
  readonly reason: EvaluationReason;
  readonly valueJson: string;
  readonly variantKey?: string | null;
  readonly matchedRuleId?: string | null;
  readonly matchedSegmentId?: string | null;
  readonly killSwitchId?: string | null;
  readonly bucketingValue?: string | null;
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
}

const decide = (key: string, flagId: string | null, served: Served): FlagDecision => ({
  flagKey: key,
  flagId,
  reason: served.reason,
  value: JSON.parse(served.valueJson) as unknown,
  valueJson: served.valueJson,
  variantKey: served.variantKey ?? null,
  matchedRuleId: served.matchedRuleId ?? null,
  matchedSegmentId: served.matchedSegmentId ?? null,
  killSwitchId: served.killSwitchId ?? null,
  bucketingValue: served.bucketingValue ?? null,
  errorCode: served.errorCode ?? null,
  errorMessage: served.errorMessage ?? null,
});

const ERROR_MESSAGE_MAX = 500;

/**
 * Evaluates one flag for one context. See the module comment for the precedence and why.
 */
export function evaluateFlag(
  lookup: FlagLookup,
  context: FlagEvaluationContext,
  options: EvaluateFlagOptions,
): FlagDecision {
  const { key } = lookup;
  const candidate = lookup.flag;
  if (isFlagInputFault(candidate)) {
    return decide(key, null, {
      reason: "error_returned_default",
      valueJson: "null",
      errorCode: candidate.fault,
      errorMessage: candidate.detail.slice(0, ERROR_MESSAGE_MAX),
    });
  }
  if (candidate === null || candidate.key !== key || !inScope(candidate.tenantId, context)) {
    return decide(key, null, { reason: "flag_not_found", valueJson: "null" });
  }
  const flag = candidate;
  const defaultJson = JSON.stringify(parseDefaultValue(flag));
  const error = (fault: FlagInputFault): FlagDecision =>
    decide(key, flag.id, {
      reason: "error_returned_default",
      valueJson: defaultJson,
      errorCode: fault.fault,
      errorMessage: fault.detail.slice(0, ERROR_MESSAGE_MAX),
    });

  if (isFlagInputFault(options.killSwitches)) return error(options.killSwitches);
  const killed = findActiveKillSwitch(
    options.killSwitches.filter((s) => inScope(s.tenantId, context)),
    flag.id,
    options.now,
  );
  if (killed !== null) {
    return decide(key, flag.id, {
      reason: "kill_switch_active",
      valueJson: JSON.stringify(JSON.parse(killed.overriddenValueJson)),
      killSwitchId: killed.id,
    });
  }

  const statusReason = FLAG_STATUS_EVALUATION[flag.status];
  if (statusReason !== null)
    return decide(key, flag.id, { reason: statusReason, valueJson: defaultJson });
  if (!isFlagActive(flag, options.now)) {
    return decide(key, flag.id, { reason: "expired_returned_default", valueJson: defaultJson });
  }
  if (!isFlagInEnvironment(flag, context.environment)) {
    return decide(key, flag.id, {
      reason: "flag_disabled_for_environment",
      valueJson: defaultJson,
    });
  }

  if (isFlagInputFault(options.rules)) return error(options.rules);
  const rules = options.rules;
  const foreign = rules.find((r) => r.flagId !== flag.id || !inScope(r.tenantId, context));
  if (foreign !== undefined) {
    return error({
      fault: "targeting_rule_foreign",
      detail: `rule ${foreign.id} belongs to another flag or another tenant's scope`,
    });
  }
  const decision = chooseTargetingRule(rules, context, options.segmentResolver ?? undefined);
  if (decision.unevaluable !== null) {
    return error({
      fault: "exclusion_unevaluable",
      detail:
        `exclusion rule ${decision.unevaluable.id} has a ${decision.unevaluable.condition.kind} ` +
        "condition this deployment cannot evaluate, so it could not be shown not to apply",
    });
  }
  if (decision.matched !== null && decision.excluded) {
    return decide(key, flag.id, {
      reason: "exclusion_rule_hit",
      valueJson: defaultJson,
      matchedRuleId: decision.matched.id,
    });
  }
  if (decision.matched !== null) {
    const rule = decision.matched;
    let valueJson: string;
    let variantKey: string | null = null;
    if (rule.servedVariantKey !== null) {
      const variant = flag.variants.find((v) => v.key === rule.servedVariantKey);
      if (variant === undefined) {
        return error({
          fault: "variant_unknown",
          detail: `rule ${rule.id} serves variant ${rule.servedVariantKey}, which the flag does not declare`,
        });
      }
      valueJson = JSON.stringify(variant.value);
      variantKey = variant.key;
    } else {
      valueJson = JSON.stringify(JSON.parse(rule.servedValueJson ?? "null"));
    }
    if (!servesKind(flag.kind, JSON.parse(valueJson))) {
      return error({
        fault: "value_kind_mismatch",
        detail: `rule ${rule.id} serves a value a ${flag.kind} flag cannot carry`,
      });
    }
    return decide(key, flag.id, {
      reason: RULE_MATCH_REASON[rule.condition.kind],
      valueJson,
      variantKey,
      matchedRuleId: rule.id,
      matchedSegmentId: rule.condition.kind === "segment_match" ? rule.condition.segmentId : null,
      bucketingValue: bucketingValueFor(rule.condition, context),
    });
  }

  const rollout = ROLLOUT_KINDS.has(flag.kind) && flag.variants.length > 0;
  if (rollout) {
    // Principal first, so one person sees one variant on every device; then tenant for a credential
    // naming no person; then session. Salted with the flag's own id, so two flags over one
    // population bucket independently and a renamed key does not reshuffle anybody.
    const bucketingValue = context.principalId ?? context.tenantId ?? context.sessionId;
    if (bucketingValue !== null) {
      const bucket = computeStableBucket(bucketingValue, flag.id);
      let upper = 0;
      for (const variant of flag.variants) {
        upper += variant.weight;
        if (bucket < upper) {
          return decide(key, flag.id, {
            reason: "rollout_bucket_match",
            valueJson: JSON.stringify(variant.value),
            variantKey: variant.key,
            bucketingValue,
          });
        }
      }
    }
  }
  return decide(key, flag.id, {
    reason: rules.length > 0 || rollout ? "fallthrough_to_default" : "default_returned",
    valueJson: defaultJson,
  });
}

/** The facts about one evaluation a pure evaluator cannot know, supplied by whoever records it. */
export interface FlagEvaluationRecordFacts {
  readonly id: string;
  readonly tenantId: string | null;
  readonly environment: FlagEnvironment;
  readonly principalId: string | null;
  readonly sessionId: string | null;
  readonly evaluatedAt: string;
  readonly latencyUs: number;
  readonly requestId: string | null;
  readonly correlationId: string | null;
  /** The hex SHA-256 of `decision.bucketingValue`, computed by the caller (this package hashes nothing). */
  readonly bucketingValueSha256: string | null;
}

/** A decision plus the recording facts, as the contract's record — parsed, so it cannot disagree. */
export function toFlagEvaluation(
  decision: FlagDecision,
  facts: FlagEvaluationRecordFacts,
): FlagEvaluation {
  return FlagEvaluationSchema.parse({
    id: facts.id,
    tenantId: facts.tenantId,
    flagKey: decision.flagKey,
    flagId: decision.flagId,
    flagVersion: null,
    environment: facts.environment,
    principalId: facts.principalId,
    sessionId: facts.sessionId,
    evaluatedAt: facts.evaluatedAt,
    evaluationLatencyUs: facts.latencyUs,
    reason: decision.reason,
    matchedRuleId: decision.matchedRuleId,
    matchedSegmentId: decision.matchedSegmentId,
    servedVariantKey: decision.variantKey,
    servedValueJson: decision.valueJson,
    killSwitchId: decision.killSwitchId,
    bucketingValueSha256: facts.bucketingValueSha256,
    requestId: facts.requestId,
    correlationId: facts.correlationId,
    isSampled: true,
    errorCode: decision.errorCode,
    errorMessage: decision.errorMessage,
  });
}
