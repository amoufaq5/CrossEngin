import { describe, expect, it } from "vitest";
import {
  FlagDefinitionSchema,
  type FlagDefinition,
  type FlagEvaluationContext,
  type TargetingRule,
} from "@crossengin/feature-flags";
import type { PgQueryResult } from "@crossengin/kernel-pg";

import {
  FEATURE_FLAG_COLUMN_NAMES,
  PostgresFeatureFlagStore,
  flagRowValues,
} from "./flag-store.js";
import { PostgresKillSwitchStore } from "./kill-switch-store.js";
import { evaluateStoredFlag, type StoredFlagSource } from "./stored-evaluation.js";
import {
  PostgresTargetingRuleStore,
  TARGETING_RULE_COLUMN_NAMES,
  targetingRuleRowValues,
} from "./targeting-rule-store.js";
import {
  type Captured,
  EMPTY,
  FLAG_ID,
  T0,
  T1,
  TENANT,
  killSwitch,
  killSwitchRow,
  mockConnection,
} from "./test-fakes.js";

const OWNER = "55555555-5555-4555-8555-555555555555";
const NOW = new Date("2026-10-01T00:00:00.000Z");

const flag = (over: Record<string, unknown> = {}): FlagDefinition =>
  FlagDefinitionSchema.parse({
    id: FLAG_ID,
    tenantId: null,
    key: "checkout.new_pricing",
    kind: "boolean",
    label: "New checkout pricing",
    description: "Serves the rebuilt pricing engine.",
    status: "active",
    defaultValueJson: "false",
    killedValueJson: null,
    variants: [],
    environments: ["production"],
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
    createdAt: T0,
    createdBy: OWNER,
    updatedAt: T1,
    archivedAt: null,
    archivedBy: null,
    archivedReason: null,
    ...over,
  });

const rowOf = (names: readonly string[], values: readonly unknown[]): Record<string, unknown> => {
  const row: Record<string, unknown> = {};
  names.forEach((c, i) => (row[c] = values[i]));
  return row;
};

const rule: TargetingRule = {
  id: "ftr_rule000001",
  tenantId: null,
  flagId: FLAG_ID,
  priority: 1,
  label: "acme",
  condition: { kind: "specific_tenants", tenantIds: [TENANT] },
  servedVariantKey: null,
  servedValueJson: "true",
  isExclusion: false,
  createdAt: T0,
  createdBy: OWNER,
};

const context: FlagEvaluationContext = {
  tenantId: TENANT,
  principalId: null,
  sessionId: null,
  tenantAttributes: {},
  principalAttributes: {},
  geoCountry: null,
  device: null,
  environment: "production",
};

interface Answers {
  readonly flags?: PgQueryResult;
  readonly switches?: PgQueryResult;
  readonly rules?: PgQueryResult;
}

const sourceFor = (answers: Answers, capture?: Captured[]): StoredFlagSource => {
  const conn = mockConnection(capture, (sql) => {
    if (sql.includes("set_config")) return EMPTY;
    if (sql.includes("feature_flag_kill_switches")) return answers.switches ?? EMPTY;
    if (sql.includes("feature_flag_targeting_rules")) return answers.rules ?? EMPTY;
    if (sql.includes("feature_flags")) return answers.flags ?? EMPTY;
    throw new Error(`unexpected statement: ${sql.slice(0, 80)}`);
  });
  return {
    flags: new PostgresFeatureFlagStore(conn),
    rules: new PostgresTargetingRuleStore(conn),
    killSwitches: new PostgresKillSwitchStore(conn),
  };
};

const one = (row: Record<string, unknown>): PgQueryResult => ({ rows: [row], rowCount: 1 });

describe("evaluateStoredFlag", () => {
  it("answers flag_not_found and reads nothing else when no row answers the key", async () => {
    const capture: Captured[] = [];
    const d = await evaluateStoredFlag(
      sourceFor({}, capture),
      "checkout.new_pricing",
      context,
      NOW,
    );
    expect(d.reason).toBe("flag_not_found");
    expect(capture.some((c) => c.sql.includes("kill_switches"))).toBe(false);
  });

  it("reads in the caller's tenant scope, inclusively", async () => {
    const capture: Captured[] = [];
    await evaluateStoredFlag(
      sourceFor({ flags: one(rowOf(FEATURE_FLAG_COLUMN_NAMES, flagRowValues(flag()))) }, capture),
      "checkout.new_pricing",
      context,
      NOW,
    );
    const reads = capture.filter((c) => c.sql.includes("SELECT") && !c.sql.includes("set_config"));
    expect(reads).toHaveLength(3);
    for (const r of reads) expect(r.sql).toMatch(/tenant_id = \$\d+ OR tenant_id IS NULL/);
  });

  it("serves a matched rule from the rule store", async () => {
    const d = await evaluateStoredFlag(
      sourceFor({
        flags: one(
          rowOf(FEATURE_FLAG_COLUMN_NAMES, flagRowValues(flag({ targetingRuleIds: [rule.id] }))),
        ),
        rules: one({
          ...rowOf(TARGETING_RULE_COLUMN_NAMES, targetingRuleRowValues(rule)),
          created_at: new Date(T0),
          condition: rule.condition,
        }),
      }),
      "checkout.new_pricing",
      context,
      NOW,
    );
    expect(d).toMatchObject({
      reason: "specific_tenant_match",
      value: true,
      matchedRuleId: rule.id,
    });
  });

  it("applies an active kill switch the SLO loop recorded", async () => {
    const d = await evaluateStoredFlag(
      sourceFor({
        flags: one(rowOf(FEATURE_FLAG_COLUMN_NAMES, flagRowValues(flag()))),
        switches: one(killSwitchRow(killSwitch())),
      }),
      "checkout.new_pricing",
      context,
      NOW,
    );
    expect(d).toMatchObject({ reason: "kill_switch_active", killSwitchId: "fks_slo00001" });
  });

  it("turns an unreadable switch into that flag's error rather than reading it as none", async () => {
    const bad = { ...killSwitchRow(killSwitch()), status: "ghost" };
    const d = await evaluateStoredFlag(
      sourceFor({
        flags: one(rowOf(FEATURE_FLAG_COLUMN_NAMES, flagRowValues(flag()))),
        switches: one(bad),
      }),
      "checkout.new_pricing",
      context,
      NOW,
    );
    expect(d).toMatchObject({
      reason: "error_returned_default",
      errorCode: "kill_switch_unreadable",
    });
  });

  it("turns an unreadable flag row into an error naming no value", async () => {
    const bad = { ...rowOf(FEATURE_FLAG_COLUMN_NAMES, flagRowValues(flag())), kind: "ghost" };
    const d = await evaluateStoredFlag(
      sourceFor({ flags: one(bad) }),
      "checkout.new_pricing",
      context,
      NOW,
    );
    expect(d).toMatchObject({
      reason: "error_returned_default",
      errorCode: "flag_unreadable",
      value: null,
    });
    expect(d.errorMessage).not.toContain("ghost");
  });

  it("turns a missing declared rule into targeting_unresolved", async () => {
    const d = await evaluateStoredFlag(
      sourceFor({
        flags: one(
          rowOf(FEATURE_FLAG_COLUMN_NAMES, flagRowValues(flag({ targetingRuleIds: [rule.id] }))),
        ),
      }),
      "checkout.new_pricing",
      context,
      NOW,
    );
    expect(d).toMatchObject({
      reason: "error_returned_default",
      errorCode: "targeting_unresolved",
    });
    expect(d.errorMessage).toContain("rule_missing");
  });

  it("propagates a failure to reach the database instead of answering", async () => {
    const conn = mockConnection(undefined, () => {
      throw new Error("connection refused");
    });
    const source: StoredFlagSource = {
      flags: new PostgresFeatureFlagStore(conn),
      rules: new PostgresTargetingRuleStore(conn),
      killSwitches: new PostgresKillSwitchStore(conn),
    };
    await expect(evaluateStoredFlag(source, "checkout.new_pricing", context, NOW)).rejects.toThrow(
      /connection refused/,
    );
  });
});
