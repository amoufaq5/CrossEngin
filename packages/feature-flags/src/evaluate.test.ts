import { describe, expect, it } from "vitest";

import {
  FLAG_KIND_SERVES,
  FLAG_STATUS_EVALUATION,
  RULE_MATCH_REASON,
  evaluateFlag,
  isFlagInputFault,
  servesKind,
  toFlagEvaluation,
  type EvaluateFlagOptions,
  type FlagDecision,
  type FlagEvaluationContext,
} from "./evaluate.js";
import { EVALUATION_REASONS, FlagEvaluationSchema, type EvaluationReason } from "./evaluations.js";
import { FLAG_KINDS, FLAG_STATUSES, FlagDefinitionSchema, type FlagDefinition } from "./flags.js";
import { KillSwitchSchema, type KillSwitch } from "./kill-switches.js";
import { FLAG_EVALUATION_REASON_PRODUCERS } from "./producers.js";
import {
  TARGETING_RULE_KINDS,
  computeStableBucket,
  type Segment,
  type TargetingRule,
} from "./targeting.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER_TENANT = "33333333-3333-4333-8333-333333333333";
const PRINCIPAL = "22222222-2222-4222-8222-222222222222";
const OWNER = "44444444-4444-4444-8444-444444444444";
const NOW = new Date("2026-06-01T12:00:00.000Z");

const flagOf = (over: Partial<FlagDefinition> = {}): FlagDefinition =>
  FlagDefinitionSchema.parse({
    id: "ff_checkout01",
    tenantId: null,
    key: "checkout.new_flow",
    kind: "boolean",
    label: "New checkout",
    description: "Serves the new checkout flow",
    status: "active",
    defaultValueJson: "false",
    killedValueJson: null,
    variants: [],
    environments: ["production", "staging"],
    riskLevel: "medium",
    ownerUserId: OWNER,
    ownerTeam: "payments",
    tags: [],
    relatedDeploymentId: null,
    relatedIncidentId: null,
    targetingRuleIds: [],
    requiresFourEyesToToggle: false,
    requiresIncidentToKill: false,
    expiresAt: null,
    createdAt: "2026-05-01T00:00:00.000Z",
    createdBy: OWNER,
    updatedAt: "2026-05-01T00:00:00.000Z",
    archivedAt: null,
    archivedBy: null,
    archivedReason: null,
    ...over,
  });

const ruleOf = (over: Partial<TargetingRule> = {}): TargetingRule => ({
  id: "ftr_rule000001",
  tenantId: null,
  flagId: "ff_checkout01",
  priority: 10,
  label: "everyone",
  condition: { kind: "all_users" },
  servedVariantKey: null,
  servedValueJson: "true",
  isExclusion: false,
  createdAt: "2026-05-01T00:00:00.000Z",
  createdBy: OWNER,
  ...over,
});

const switchOf = (over: Partial<KillSwitch> = {}): KillSwitch =>
  KillSwitchSchema.parse({
    id: "fks_switch0001",
    tenantId: null,
    flagId: "ff_checkout01",
    status: "triggered_active",
    triggerKind: "automated_metric_breach",
    justification: "availability breach on the checkout surface",
    armedAt: "2026-06-01T11:00:00.000Z",
    armedByUserId: OWNER,
    triggeredAt: "2026-06-01T11:00:00.000Z",
    triggeredByUserId: OWNER,
    coTriggeredByUserId: null,
    coTriggeredAt: null,
    expiresAt: null,
    releasedAt: null,
    releasedByUserId: null,
    releasedReason: null,
    expiredAt: null,
    relatedIncidentId: null,
    overriddenValueJson: "false",
    ...over,
  });

const context: FlagEvaluationContext = {
  tenantId: TENANT,
  principalId: PRINCIPAL,
  sessionId: "sess-1",
  tenantAttributes: { tier: "enterprise" },
  principalAttributes: { primaryRole: "erp_admin" },
  geoCountry: null,
  device: null,
  environment: "production",
};

const opts = (over: Partial<EvaluateFlagOptions> = {}): EvaluateFlagOptions => ({
  rules: [],
  killSwitches: [],
  now: NOW,
  segmentResolver: null,
  ...over,
});

const run = (
  flag: FlagDefinition | null,
  over: Partial<EvaluateFlagOptions> = {},
  ctx: FlagEvaluationContext = context,
): FlagDecision => evaluateFlag({ key: "checkout.new_flow", flag }, ctx, opts(over));

describe("evaluateFlag — precedence", () => {
  it("answers flag_not_found for no flag, serving JSON null", () => {
    const d = run(null);
    expect(d.reason).toBe("flag_not_found");
    expect(d.flagId).toBeNull();
    expect(d.valueJson).toBe("null");
  });

  it("answers flag_not_found for another tenant's flag rather than serving it", () => {
    expect(run(flagOf({ tenantId: OTHER_TENANT })).reason).toBe("flag_not_found");
    expect(run(flagOf({ tenantId: TENANT })).reason).toBe("default_returned");
  });

  it("answers flag_not_found when the row's key is not the key asked about", () => {
    const d = evaluateFlag({ key: "other.key", flag: flagOf() }, context, opts());
    expect(d.reason).toBe("flag_not_found");
  });

  it("serves the default for an active flag with nothing to evaluate", () => {
    const d = run(flagOf());
    expect(d).toMatchObject({ reason: "default_returned", value: false, flagId: "ff_checkout01" });
  });

  it("kill switch beats every status, including archived", () => {
    const archived = flagOf({
      status: "archived",
      archivedAt: "2026-05-20T00:00:00.000Z",
      archivedBy: OWNER,
      archivedReason: "retired",
    });
    const d = run(archived, { killSwitches: [switchOf({ overriddenValueJson: '"killed"' })] });
    expect(d).toMatchObject({
      reason: "kill_switch_active",
      killSwitchId: "fks_switch0001",
      value: "killed",
    });
  });

  it("kill switch beats environment, targeting and rollout", () => {
    const d = run(flagOf({ environments: ["staging"] }), {
      rules: [ruleOf()],
      killSwitches: [switchOf()],
    });
    expect(d.reason).toBe("kill_switch_active");
  });

  it("ignores a released or expired switch", () => {
    const released = switchOf({
      status: "released",
      releasedAt: "2026-06-01T11:30:00.000Z",
      releasedByUserId: OWNER,
      releasedReason: "recovered",
    });
    const lapsed = switchOf({ id: "fks_switch0002", expiresAt: "2026-06-01T11:59:00.000Z" });
    expect(run(flagOf(), { killSwitches: [released, lapsed] }).reason).toBe("default_returned");
  });

  it("applies a platform switch and this tenant's switch, never another tenant's", () => {
    expect(run(flagOf(), { killSwitches: [switchOf({ tenantId: TENANT })] }).reason).toBe(
      "kill_switch_active",
    );
    expect(run(flagOf(), { killSwitches: [switchOf({ tenantId: OTHER_TENANT })] }).reason).toBe(
      "default_returned",
    );
  });

  it("refuses to answer when the kill switches could not be read, rather than reading them as none", () => {
    const d = run(flagOf(), {
      killSwitches: { fault: "kill_switch_unreadable", detail: "one row refused" },
    });
    expect(d).toMatchObject({
      reason: "error_returned_default",
      errorCode: "kill_switch_unreadable",
      value: false,
    });
  });

  it("maps each status through FLAG_STATUS_EVALUATION", () => {
    const paused = run(flagOf({ status: "paused" }), { rules: [ruleOf()] });
    expect(paused.reason).toBe("flag_paused");
    const draft = run(flagOf({ status: "draft" }), { rules: [ruleOf()] });
    expect(draft.reason).toBe("default_returned");
    const archived = run(
      flagOf({
        status: "archived",
        archivedAt: "2026-05-20T00:00:00.000Z",
        archivedBy: OWNER,
        archivedReason: "retired",
      }),
      { rules: [ruleOf()] },
    );
    expect(archived.reason).toBe("flag_archived");
  });

  it("status beats expiry, expiry beats environment", () => {
    const expired = { expiresAt: "2026-05-30T00:00:00.000Z" };
    expect(run(flagOf({ ...expired, status: "paused" })).reason).toBe("flag_paused");
    expect(run(flagOf({ ...expired, environments: ["staging"] })).reason).toBe(
      "expired_returned_default",
    );
  });

  it("environment beats targeting", () => {
    const d = run(flagOf({ environments: ["staging"] }), { rules: [ruleOf()] });
    expect(d.reason).toBe("flag_disabled_for_environment");
    expect(d.value).toBe(false);
  });

  it("targeting beats the rollout bucket", () => {
    const flag = flagOf({
      kind: "multivariate",
      defaultValueJson: '"a"',
      variants: [
        { key: "a", label: "A", value: "a", weight: 5_000 },
        { key: "b", label: "B", value: "b", weight: 5_000 },
      ],
    });
    const d = run(flag, { rules: [ruleOf({ servedValueJson: '"rule"' })] });
    expect(d).toMatchObject({
      reason: "all_users_match",
      value: "rule",
      matchedRuleId: "ftr_rule000001",
    });
  });

  it("refuses rules on a fault rather than reading them as an empty set", () => {
    const d = run(flagOf(), { rules: { fault: "targeting_unresolved", detail: "rule_missing" } });
    expect(d).toMatchObject({
      reason: "error_returned_default",
      errorCode: "targeting_unresolved",
    });
  });

  it("refuses a rule that belongs to another flag or tenant", () => {
    expect(run(flagOf(), { rules: [ruleOf({ flagId: "ff_otherflag1" })] }).errorCode).toBe(
      "targeting_rule_foreign",
    );
    expect(run(flagOf(), { rules: [ruleOf({ tenantId: OTHER_TENANT })] }).errorCode).toBe(
      "targeting_rule_foreign",
    );
  });

  it("withholds the flag on an exclusion hit and names the rule", () => {
    const d = run(flagOf(), {
      rules: [ruleOf({ isExclusion: true, priority: 1 }), ruleOf({ id: "ftr_rule000002" })],
    });
    expect(d).toMatchObject({
      reason: "exclusion_rule_hit",
      matchedRuleId: "ftr_rule000001",
      value: false,
    });
  });

  it("refuses an exclusion it cannot evaluate instead of skipping it (fail closed)", () => {
    const d = run(flagOf(), {
      rules: [
        ruleOf({
          isExclusion: true,
          priority: 1,
          condition: { kind: "custom_predicate", predicate: "x", description: "y" },
        }),
        ruleOf({ id: "ftr_rule000002" }),
      ],
    });
    expect(d.reason).toBe("error_returned_default");
    expect(d.errorCode).toBe("exclusion_unevaluable");
  });

  it("refuses a rule serving a variant the flag does not declare", () => {
    const d = run(flagOf(), {
      rules: [ruleOf({ servedValueJson: null, servedVariantKey: "ghost" })],
    });
    expect(d.errorCode).toBe("variant_unknown");
  });

  it("refuses a rule serving a value of the wrong kind", () => {
    const d = run(flagOf(), { rules: [ruleOf({ servedValueJson: '"yes"' })] });
    expect(d).toMatchObject({ reason: "error_returned_default", errorCode: "value_kind_mismatch" });
  });

  it("falls through to the default when rules exist and none matched", () => {
    const d = run(flagOf(), {
      rules: [ruleOf({ condition: { kind: "specific_tenants", tenantIds: [OTHER_TENANT] } })],
    });
    expect(d.reason).toBe("fallthrough_to_default");
  });
});

describe("evaluateFlag — rollout bucket", () => {
  const rollout = flagOf({
    kind: "percentage_rollout",
    defaultValueJson: "false",
    variants: [{ key: "on", label: "On", value: true, weight: 5_000 }],
  });

  it("is stable for one principal across calls and buckets on the flag id", () => {
    const first = run(rollout);
    for (let i = 0; i < 5; i++) expect(run(rollout)).toEqual(first);
    const bucket = computeStableBucket(PRINCIPAL, "ff_checkout01");
    expect(first.reason).toBe(bucket < 5_000 ? "rollout_bucket_match" : "fallthrough_to_default");
    expect(first.bucketingValue).toBe(bucket < 5_000 ? PRINCIPAL : null);
  });

  it("buckets by principal, then tenant, then session", () => {
    const tenantOnly = { ...context, principalId: null };
    const d = run(rollout, {}, tenantOnly);
    const bucket = computeStableBucket(TENANT, "ff_checkout01");
    expect(d.reason).toBe(bucket < 5_000 ? "rollout_bucket_match" : "fallthrough_to_default");
  });

  it("serves the variant whose weight range holds the bucket", () => {
    const all = flagOf({
      kind: "multivariate",
      defaultValueJson: '"x"',
      variants: [
        { key: "x", label: "X", value: "x", weight: 0 },
        { key: "y", label: "Y", value: "y", weight: 10_000 },
      ],
    });
    expect(run(all)).toMatchObject({ reason: "rollout_bucket_match", variantKey: "y", value: "y" });
  });

  it("falls through when nothing to bucket on", () => {
    const anon = { ...context, principalId: null, tenantId: null, sessionId: null };
    expect(run(rollout, {}, anon).reason).toBe("fallthrough_to_default");
  });
});

describe("computeStableBucket — known answers (FNV-1a 32 over `salt|value`, mod 10000)", () => {
  // Computed independently (Python) — a silent change to the hash would reshuffle every rollout.
  it.each([
    ["ff_abc12345", "11111111-1111-1111-1111-111111111111", 3227],
    ["ff_abc12345", "22222222-2222-2222-2222-222222222222", 9323],
    ["checkout-v2", "acme", 510],
    ["salt", "", 7447],
  ])("bucket(%s, %s) = %i", (salt, value, expected) => {
    expect(computeStableBucket(value, salt)).toBe(expected);
  });
});

describe("maps", () => {
  it("FLAG_STATUS_EVALUATION is total and only active serves", () => {
    expect(Object.keys(FLAG_STATUS_EVALUATION).sort()).toEqual([...FLAG_STATUSES].sort());
    expect(FLAG_STATUSES.filter((s) => FLAG_STATUS_EVALUATION[s] === null)).toEqual(["active"]);
  });

  it("RULE_MATCH_REASON is total over the rule kinds", () => {
    expect(Object.keys(RULE_MATCH_REASON).sort()).toEqual([...TARGETING_RULE_KINDS].sort());
  });

  it("FLAG_KIND_SERVES is total and checks the JSON type", () => {
    expect(Object.keys(FLAG_KIND_SERVES).sort()).toEqual([...FLAG_KINDS].sort());
    expect(servesKind("boolean", true)).toBe(true);
    expect(servesKind("boolean", "true")).toBe(false);
    expect(servesKind("number", 1)).toBe(true);
    expect(servesKind("json", { a: 1 })).toBe(true);
  });

  it("isFlagInputFault distinguishes a fault from a list", () => {
    expect(isFlagInputFault({ fault: "x", detail: "y" })).toBe(true);
    expect(isFlagInputFault([])).toBe(false);
    expect(isFlagInputFault(null)).toBe(false);
  });
});

/**
 * The producer census, tested against the evaluator rather than asserted: one scenario per reason,
 * run with no segment source (every deployment), and the reasons produced must be exactly the ones
 * `FLAG_EVALUATION_REASON_PRODUCERS` maps to `evaluate_flag`.
 */
describe("producer census", () => {
  const segment: Segment = {
    id: "fseg_everyone1",
    tenantId: null,
    key: "everyone",
    label: "Everyone",
    description: "all",
    kind: "custom_predicate",
    rules: [{ kind: "all_users" }],
    createdAt: "2026-05-01T00:00:00.000Z",
    createdBy: OWNER,
    archivedAt: null,
  };
  const rule = (condition: TargetingRule["condition"]): EvaluateFlagOptions =>
    opts({ rules: [ruleOf({ condition })] });
  const scenarios: ReadonlyArray<readonly [FlagDefinition | null, EvaluateFlagOptions]> = [
    [null, opts()],
    [flagOf(), opts()],
    [flagOf(), opts({ killSwitches: [switchOf()] })],
    [flagOf({ status: "paused" }), opts()],
    [
      flagOf({
        status: "archived",
        archivedAt: "2026-05-20T00:00:00.000Z",
        archivedBy: OWNER,
        archivedReason: "retired",
      }),
      opts(),
    ],
    [flagOf({ environments: ["staging"] }), opts()],
    [flagOf({ expiresAt: "2026-05-30T00:00:00.000Z" }), opts()],
    [flagOf(), rule({ kind: "all_users" })],
    [flagOf(), rule({ kind: "specific_tenants", tenantIds: [TENANT] })],
    [flagOf(), rule({ kind: "specific_principals", principalIds: [PRINCIPAL] })],
    [
      flagOf(),
      rule({ kind: "tenant_attribute_equals", attributePath: "tier", expectedValue: "enterprise" }),
    ],
    [
      flagOf(),
      rule({
        kind: "principal_attribute_in",
        attributePath: "primaryRole",
        allowedValues: ["erp_admin"],
      }),
    ],
    [
      flagOf(),
      rule({
        kind: "percentage_bucket",
        bucketingKey: "tenant_id",
        salt: "salt0001",
        minBucketInclusive: 0,
        maxBucketExclusive: 10_000,
      }),
    ],
    [flagOf(), rule({ kind: "segment_match", segmentId: segment.id })],
    [flagOf(), rule({ kind: "custom_predicate", predicate: "x", description: "y" })],
    [flagOf(), opts({ rules: [ruleOf({ isExclusion: true })] })],
    [flagOf(), rule({ kind: "specific_tenants", tenantIds: [OTHER_TENANT] })],
    [flagOf(), opts({ rules: { fault: "x", detail: "y" } })],
    [
      flagOf({
        kind: "multivariate",
        defaultValueJson: '"a"',
        variants: [
          { key: "a", label: "A", value: "a", weight: 0 },
          { key: "b", label: "B", value: "b", weight: 10_000 },
        ],
      }),
      opts(),
    ],
  ];

  const produced = new Set<EvaluationReason>(
    scenarios.map(
      ([flag, o]) => evaluateFlag({ key: "checkout.new_flow", flag }, context, o).reason,
    ),
  );

  it("produces exactly the reasons the map names evaluate_flag", () => {
    const mapped = EVALUATION_REASONS.filter(
      (r) => FLAG_EVALUATION_REASON_PRODUCERS[r] === "evaluate_flag",
    );
    expect([...produced].sort()).toEqual([...mapped].sort());
  });

  it("would produce segment_match given a resolver, which no deployment has", () => {
    const d = evaluateFlag(
      { key: "checkout.new_flow", flag: flagOf() },
      context,
      opts({
        rules: [ruleOf({ condition: { kind: "segment_match", segmentId: segment.id } })],
        segmentResolver: () => segment,
      }),
    );
    expect(d).toMatchObject({ reason: "segment_match", matchedSegmentId: segment.id });
  });

  it("every decision it produces is a representable FlagEvaluation record", () => {
    for (const [flag, o] of scenarios) {
      const d = evaluateFlag({ key: "checkout.new_flow", flag }, context, o);
      const record = toFlagEvaluation(d, {
        id: "fev_test000001",
        tenantId: TENANT,
        environment: "production",
        principalId: PRINCIPAL,
        sessionId: null,
        evaluatedAt: NOW.toISOString(),
        latencyUs: 12,
        requestId: null,
        correlationId: null,
        bucketingValueSha256: null,
      });
      expect(FlagEvaluationSchema.safeParse(record).success).toBe(true);
    }
  });
});

describe("FlagEvaluationSchema — the two reasons ADR-0489 added", () => {
  const base = {
    id: "fev_test000001",
    tenantId: null,
    flagKey: "checkout.new_flow",
    flagId: "ff_checkout01",
    flagVersion: null,
    environment: "production" as const,
    principalId: null,
    sessionId: null,
    evaluatedAt: NOW.toISOString(),
    evaluationLatencyUs: 0,
    matchedRuleId: null,
    matchedSegmentId: null,
    servedVariantKey: null,
    servedValueJson: "true",
    killSwitchId: null,
    bucketingValueSha256: null,
    requestId: null,
    correlationId: null,
    isSampled: true,
    errorCode: null,
    errorMessage: null,
  };
  it("rollout_bucket_match requires a variant and refuses a rule", () => {
    expect(
      FlagEvaluationSchema.safeParse({ ...base, reason: "rollout_bucket_match" }).success,
    ).toBe(false);
    expect(
      FlagEvaluationSchema.safeParse({
        ...base,
        reason: "rollout_bucket_match",
        servedVariantKey: "on",
      }).success,
    ).toBe(true);
    expect(
      FlagEvaluationSchema.safeParse({
        ...base,
        reason: "rollout_bucket_match",
        servedVariantKey: "on",
        matchedRuleId: "ftr_rule000001",
      }).success,
    ).toBe(false);
  });
  it("all_users_match requires the rule", () => {
    expect(FlagEvaluationSchema.safeParse({ ...base, reason: "all_users_match" }).success).toBe(
      false,
    );
    expect(
      FlagEvaluationSchema.safeParse({
        ...base,
        reason: "all_users_match",
        matchedRuleId: "ftr_rule000001",
      }).success,
    ).toBe(true);
  });
});
