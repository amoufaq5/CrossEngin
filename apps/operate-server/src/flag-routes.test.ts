import { describe, expect, it } from "vitest";
import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { FlagDefinition, KillSwitch, TargetingRule } from "@crossengin/feature-flags";
import { FeatureFlagConflictError, KillSwitchNotFoundError } from "@crossengin/feature-flags-pg";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";

import {
  EVALUATION_SUBJECT_KEYS,
  OPERATOR_TRIGGER_KINDS,
  buildFlagRoutes,
  formatFlagSurface,
  type FlagAuditEvent,
  type FlagRouteSource,
  type FlagRoutesContext,
} from "./flag-routes.js";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "33333333-3333-4333-8333-333333333333";
const ALICE = "22222222-2222-4222-8222-222222222222";
const BOB = "44444444-4444-4444-8444-444444444444";

/**
 * An in-memory model of the three stores' public behaviour: inclusive reads, the `updatedAt` guard,
 * the status-guarded switch writes and the key uniqueness. The SQL is the stores' own tests' subject
 * and the live verification's; this model is what lets the routes' decisions be asserted.
 */
function modelSource(): FlagRouteSource & {
  readonly flagRows: Map<string, FlagDefinition>;
  readonly ruleRows: Map<string, TargetingRule>;
  readonly switchRows: Map<string, KillSwitch>;
} {
  const flagRows = new Map<string, FlagDefinition>();
  const ruleRows = new Map<string, TargetingRule>();
  const switchRows = new Map<string, KillSwitch>();
  const visible = (rowTenant: string | null, scope: string | null): boolean =>
    rowTenant === null || rowTenant === scope;
  const guarded = async (flag: FlagDefinition, expected: string): Promise<void> => {
    const stored = flagRows.get(flag.id);
    if (
      stored === undefined ||
      stored.updatedAt !== expected ||
      stored.tenantId !== flag.tenantId
    ) {
      throw new FeatureFlagConflictError(
        flag.id,
        expected,
        "guard_refused",
        flag.tenantId,
        null,
        "stale",
      );
    }
    flagRows.set(flag.id, flag);
  };
  return {
    flagRows,
    ruleRows,
    switchRows,
    flags: {
      loadByKey: async (key, scope = null) =>
        [...flagRows.values()].find((f) => f.key === key && visible(f.tenantId, scope)) ?? null,
      load: async (id, scope = null) => {
        const f = flagRows.get(id);
        return f !== undefined && visible(f.tenantId, scope) ? f : null;
      },
      insert: async (flag) => {
        if ([...flagRows.values()].some((f) => f.key === flag.key)) {
          throw Object.assign(new Error("duplicate key"), { code: "23505" });
        }
        flagRows.set(flag.id, flag);
      },
      update: guarded,
      transition: guarded,
      listForEnvironment: async (env, _limit, scope = null) => ({
        records: [...flagRows.values()].filter(
          (f) => f.environments.includes(env) && visible(f.tenantId, scope),
        ),
        unreadable: [],
      }),
    },
    rules: {
      insert: async (rule) => {
        ruleRows.set(rule.id, rule);
      },
      loadFor: async (flag) => ({
        flagId: flag.id,
        rules: flag.targetingRuleIds.flatMap((id) => {
          const r = ruleRows.get(id);
          return r === undefined ? [] : [r];
        }),
        unreferenced: [],
      }),
      surveyFor: async (flag) => ({
        flagId: flag.id,
        rules: flag.targetingRuleIds.flatMap((id) => {
          const r = ruleRows.get(id);
          return r === undefined ? [] : [r];
        }),
        findings: [],
      }),
    },
    killSwitches: {
      listActiveForFlag: async (flagId, _limit, scope = null) => ({
        records: [...switchRows.values()].filter(
          (k) =>
            k.flagId === flagId && k.status === "triggered_active" && visible(k.tenantId, scope),
        ),
        unreadable: [],
      }),
      load: async (id, scope = null) => {
        const k = switchRows.get(id);
        return k !== undefined && visible(k.tenantId, scope) ? k : null;
      },
      record: async (k) => {
        switchRows.set(k.id, k);
      },
      trigger: async (k) => {
        const stored = switchRows.get(k.id);
        if (stored?.status !== "armed") {
          throw new KillSwitchNotFoundError(
            k.id,
            "guard_refused",
            k.tenantId,
            null,
            "not armed",
            "triggered",
          );
        }
        switchRows.set(k.id, k);
      },
      releaseActive: async (id, scope, input) => {
        const k = switchRows.get(id);
        if (k === undefined || k.tenantId !== scope || k.status !== "triggered_active")
          return false;
        switchRows.set(id, {
          ...k,
          status: "released",
          releasedAt: input.at,
          releasedByUserId: input.actorUserId,
          releasedReason: input.reason,
        });
        return true;
      },
    },
  };
}

const principal = (
  userId: string,
  role: string,
  tenantId: string | null = TENANT_A,
): ResolvedPrincipal =>
  ({
    principalId: userId,
    principalKind: "user",
    tenantId,
    grantedScopes: [role],
  }) as unknown as ResolvedPrincipal;

const serviceAccount = (role: string): ResolvedPrincipal =>
  ({
    principalId: "00000000-0000-4000-8000-000000000000",
    principalKind: "service_account",
    tenantId: TENANT_A,
    grantedScopes: [role],
  }) as unknown as ResolvedPrincipal;

let idCounter = 0;
function harness(over: Partial<FlagRoutesContext> = {}) {
  const source = modelSource();
  const events: FlagAuditEvent[] = [];
  let tick = Date.parse("2026-10-01T00:00:00.000Z");
  const ctx: FlagRoutesContext = {
    source,
    principalRoles: (p) => ({
      primaryRole: (p?.grantedScopes[0] as string | undefined) ?? "anonymous",
    }),
    environment: "production",
    evaluateRoles: new Set(["erp_admin", "erp_viewer"]),
    adminRoles: new Set(["platform_admin"]),
    audit: async (e) => {
      events.push(e);
    },
    clock: () => new Date((tick += 1_000)),
    newId: (prefix) => `${prefix}_${(idCounter++).toString(16).padStart(12, "0")}`,
    ...over,
  };
  const routes = buildFlagRoutes(ctx);
  const call = async (
    operationId: string,
    p: ResolvedPrincipal | null,
    body: Record<string, unknown> | null = null,
    params: Record<string, string> = {},
    query: Record<string, string> = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const r = routes.find((x: ExtraGatewayRoute) => x.route.operationId === operationId);
    if (r === undefined) throw new Error(`no route ${operationId}`);
    const out = (await r.handler({
      principal: p,
      parsedBody: body,
      params,
      request: { query } as unknown as HandlerInput["request"],
      route: r.route,
    } as HandlerInput)) as Extract<HandlerOutput, { kind: "json" }>;
    return { status: out.status, body: out.body as Record<string, unknown> };
  };
  return { source, events, routes, call, ctx };
}

const admin = principal(ALICE, "platform_admin");
const admin2 = principal(BOB, "platform_admin");
const viewer = principal(ALICE, "erp_viewer");

const createBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  tenantId: null,
  key: "checkout.new_flow",
  kind: "boolean",
  label: "New checkout",
  description: "the new flow",
  defaultValueJson: "false",
  environments: ["production"],
  riskLevel: "medium",
  ownerTeam: "payments",
  ...over,
});

async function activeFlag(h: ReturnType<typeof harness>, over: Record<string, unknown> = {}) {
  const created = await h.call("platform.flags.create", admin, createBody(over));
  const flag = created.body["flag"] as FlagDefinition;
  const activated = await h.call(
    "platform.flags.status",
    admin,
    { status: "active", reason: "launch", expectedUpdatedAt: flag.updatedAt },
    { flagId: flag.id },
    flag.tenantId === null ? {} : { tenantId: flag.tenantId },
  );
  return activated.body["flag"] as FlagDefinition;
}

describe("buildFlagRoutes", () => {
  it("mounts evaluation alone without an admin grant", () => {
    const { routes } = harness({ adminRoles: new Set(), audit: null });
    expect(routes.map((r) => r.route.operationId)).toEqual(["meta.flags.evaluate"]);
  });

  it("refuses an admin grant with nothing to record it", () => {
    expect(() => harness({ audit: null })).toThrow(/no audit is wired/);
  });

  it("never lets an operator arm a switch as the SLO loop", () => {
    expect(OPERATOR_TRIGGER_KINDS).not.toContain("automated_metric_breach");
  });
});

describe("evaluate", () => {
  it("refuses anonymous, ungranted and tenantless callers", async () => {
    const h = harness();
    expect((await h.call("meta.flags.evaluate", null, { keys: ["a"] })).status).toBe(401);
    expect(
      (await h.call("meta.flags.evaluate", principal(ALICE, "nobody"), { keys: ["a"] })).status,
    ).toBe(403);
    expect(
      (await h.call("meta.flags.evaluate", principal(ALICE, "erp_viewer", null), { keys: ["a"] }))
        .status,
    ).toBe(403);
  });

  it.each(EVALUATION_SUBJECT_KEYS)(
    "refuses a body naming %s rather than ignoring it",
    async (key) => {
      const h = harness();
      const r = await h.call("meta.flags.evaluate", viewer, { keys: ["a"], [key]: TENANT_B });
      expect(r).toMatchObject({ status: 400, body: { error: "context_from_credential" } });
    },
  );

  it("refuses an empty, oversized or malformed key list", async () => {
    const h = harness();
    expect((await h.call("meta.flags.evaluate", viewer, { keys: [] })).status).toBe(400);
    expect((await h.call("meta.flags.evaluate", viewer, { keys: ["Bad-Key"] })).status).toBe(400);
    const many = Array.from({ length: 101 }, (_, i) => `k${String(i)}`);
    expect((await h.call("meta.flags.evaluate", viewer, { keys: many })).status).toBe(400);
  });

  it("answers flag_not_found for an unknown key and the default for an active flag", async () => {
    const h = harness();
    await activeFlag(h);
    const r = await h.call("meta.flags.evaluate", viewer, {
      keys: ["checkout.new_flow", "ghost.flag"],
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      environment: "production",
      flags: {
        "checkout.new_flow": { value: false, reason: "default_returned" },
        "ghost.flag": { value: null, reason: "flag_not_found" },
      },
    });
  });

  it("does not serve another tenant's flag", async () => {
    const h = harness();
    await activeFlag(h, { tenantId: TENANT_B, key: "b.only" });
    const r = await h.call("meta.flags.evaluate", viewer, { keys: ["b.only"] });
    expect((r.body["flags"] as Record<string, { reason: string }>)["b.only"]?.reason).toBe(
      "flag_not_found",
    );
  });

  it("answers 503 for the whole request when the store cannot be reached", async () => {
    const h = harness();
    h.source.flags.loadByKey = async () => {
      throw new Error("connection refused");
    };
    const r = await h.call("meta.flags.evaluate", viewer, { keys: ["checkout.new_flow"] });
    expect(r).toMatchObject({ status: 503, body: { error: "flags_unavailable" } });
  });
});

describe("authoring", () => {
  it("refuses a credential that names no person", async () => {
    const h = harness();
    const r = await h.call("platform.flags.create", serviceAccount("platform_admin"), createBody());
    expect(r).toMatchObject({ status: 403, body: { error: "principal_names_no_person" } });
  });

  it("creates a draft attributed to the credential, recorded before the write", async () => {
    const h = harness();
    let recordedBeforeWrite = false;
    h.source.flags.insert = async (flag) => {
      recordedBeforeWrite = h.events.length === 1;
      h.source.flagRows.set(flag.id, flag);
    };
    const r = await h.call("platform.flags.create", admin, createBody());
    expect(r.status).toBe(201);
    const flag = r.body["flag"] as FlagDefinition;
    expect(flag).toMatchObject({ status: "draft", createdBy: ALICE, ownerUserId: ALICE });
    expect(recordedBeforeWrite).toBe(true);
    expect(h.events[0]).toMatchObject({
      operation: "platform.feature_flag_created",
      tenantId: null,
      principalId: ALICE,
    });
  });

  it("refuses the write when the audit record cannot be made", async () => {
    const h = harness({
      audit: async () => {
        throw new Error("emitter down");
      },
    });
    const r = await h.call("platform.flags.create", admin, createBody());
    expect(r).toMatchObject({ status: 503, body: { error: "audit_unavailable" } });
    expect(h.source.flagRows.size).toBe(0);
  });

  it("refuses a default value the kind cannot serve", async () => {
    const h = harness();
    const r = await h.call(
      "platform.flags.create",
      admin,
      createBody({ defaultValueJson: '"no"' }),
    );
    expect(r.status).toBe(422);
  });

  it("answers 409 for a key already taken", async () => {
    const h = harness();
    await h.call("platform.flags.create", admin, createBody());
    expect((await h.call("platform.flags.create", admin, createBody())).status).toBe(409);
  });

  it("refuses a status change that is not a legal transition", async () => {
    const h = harness();
    const flag = await activeFlag(h);
    const r = await h.call(
      "platform.flags.status",
      admin,
      { status: "active", reason: "again", expectedUpdatedAt: flag.updatedAt },
      { flagId: flag.id },
    );
    expect(r).toMatchObject({ status: 409, body: { error: "transition_not_allowed" } });
  });

  it("answers a stale expectedUpdatedAt with 409 rather than overwriting", async () => {
    const h = harness();
    const flag = await activeFlag(h);
    const r = await h.call(
      "platform.flags.status",
      admin,
      { status: "paused", reason: "x", expectedUpdatedAt: "2020-01-01T00:00:00.000Z" },
      { flagId: flag.id },
    );
    expect(r).toMatchObject({ status: 409, body: { error: "flag_conflict" } });
  });

  it("lets a four-eyes flag be activated once and refuses every later toggle", async () => {
    const h = harness();
    const flag = await activeFlag(h, { requiresFourEyesToToggle: true });
    expect(flag.status).toBe("active");
    const r = await h.call(
      "platform.flags.status",
      admin,
      { status: "paused", reason: "x", expectedUpdatedAt: flag.updatedAt },
      { flagId: flag.id },
    );
    expect(r).toMatchObject({ status: 409, body: { error: "four_eyes_required" } });
  });

  it("refuses turning the four-eyes declaration off", async () => {
    const h = harness();
    const flag = await activeFlag(h, { requiresFourEyesToToggle: true });
    const r = await h.call(
      "platform.flags.update",
      admin,
      { expectedUpdatedAt: flag.updatedAt, requiresFourEyesToToggle: false },
      { flagId: flag.id },
    );
    expect(r).toMatchObject({ status: 409, body: { error: "four_eyes_ratchet" } });
  });

  it("refuses a condition this deployment cannot evaluate", async () => {
    const h = harness();
    const flag = await activeFlag(h);
    const r = await h.call(
      "platform.flags.rules.add",
      admin,
      {
        expectedUpdatedAt: flag.updatedAt,
        priority: 1,
        label: "x",
        condition: { kind: "custom_predicate", predicate: "x", description: "y" },
        servedValueJson: "true",
        isExclusion: true,
      },
      { flagId: flag.id },
    );
    expect(r).toMatchObject({ status: 422, body: { error: "condition_unevaluable" } });
  });

  it("adds a rule that then wins the evaluation, and detaching it restores the default", async () => {
    const h = harness();
    const flag = await activeFlag(h);
    const added = await h.call(
      "platform.flags.rules.add",
      admin,
      {
        expectedUpdatedAt: flag.updatedAt,
        priority: 1,
        label: "tenant A",
        condition: { kind: "specific_tenants", tenantIds: [TENANT_A] },
        servedValueJson: "true",
      },
      { flagId: flag.id },
    );
    expect(added.status).toBe(201);
    const ev = await h.call("meta.flags.evaluate", viewer, { keys: ["checkout.new_flow"] });
    expect((ev.body["flags"] as Record<string, unknown>)["checkout.new_flow"]).toMatchObject({
      value: true,
      reason: "specific_tenant_match",
    });
    const rule = added.body["rule"] as TargetingRule;
    const after = added.body["flag"] as FlagDefinition;
    const detached = await h.call(
      "platform.flags.rules.detach",
      admin,
      { expectedUpdatedAt: after.updatedAt, reason: "rollback" },
      { flagId: flag.id, ruleId: rule.id },
    );
    expect(detached.status).toBe(200);
    const again = await h.call("meta.flags.evaluate", viewer, { keys: ["checkout.new_flow"] });
    expect((again.body["flags"] as Record<string, unknown>)["checkout.new_flow"]).toMatchObject({
      reason: "default_returned",
    });
  });

  it("refuses a rule serving a value of the wrong kind", async () => {
    const h = harness();
    const flag = await activeFlag(h);
    const r = await h.call(
      "platform.flags.rules.add",
      admin,
      {
        expectedUpdatedAt: flag.updatedAt,
        priority: 1,
        label: "x",
        condition: { kind: "all_users" },
        servedValueJson: '"yes"',
      },
      { flagId: flag.id },
    );
    expect(r.status).toBe(422);
  });
});

describe("kill switches", () => {
  const armBody = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
    triggerKind: "vendor_outage",
    justification: "the upstream pricing vendor is returning errors",
    overriddenValueJson: "false",
    ...over,
  });

  it("triggers a single-person kind at once, withholds the flag, and releases it", async () => {
    const h = harness();
    const flag = await activeFlag(h, { defaultValueJson: "true" });
    const armed = await h.call("platform.flags.kill_switches.arm", admin, armBody(), {
      flagId: flag.id,
    });
    expect(armed.status).toBe(201);
    const k = armed.body["killSwitch"] as KillSwitch;
    expect(k.status).toBe("triggered_active");
    const ev = await h.call("meta.flags.evaluate", viewer, { keys: ["checkout.new_flow"] });
    expect((ev.body["flags"] as Record<string, unknown>)["checkout.new_flow"]).toMatchObject({
      value: false,
      reason: "kill_switch_active",
      killSwitchId: k.id,
    });
    const released = await h.call(
      "platform.kill_switches.release",
      admin2,
      { reason: "vendor recovered" },
      { killSwitchId: k.id },
    );
    expect(released.status).toBe(200);
    const back = await h.call("meta.flags.evaluate", viewer, { keys: ["checkout.new_flow"] });
    expect((back.body["flags"] as Record<string, unknown>)["checkout.new_flow"]).toMatchObject({
      value: true,
      reason: "default_returned",
    });
    expect(h.events.map((e) => e.operation)).toContain("platform.kill_switch_released");
  });

  it("arms a four-eyes kind and needs a second person to trigger it", async () => {
    const h = harness();
    const flag = await activeFlag(h);
    const armed = await h.call(
      "platform.flags.kill_switches.arm",
      admin,
      armBody({ triggerKind: "manual_admin" }),
      { flagId: flag.id },
    );
    const k = armed.body["killSwitch"] as KillSwitch;
    expect(k.status).toBe("armed");
    const ev = await h.call("meta.flags.evaluate", viewer, { keys: ["checkout.new_flow"] });
    expect((ev.body["flags"] as Record<string, unknown>)["checkout.new_flow"]).toMatchObject({
      reason: "default_returned",
    });
    const self = await h.call("platform.kill_switches.trigger", admin, null, {
      killSwitchId: k.id,
    });
    expect(self).toMatchObject({ status: 403, body: { error: "four_eyes_same_principal" } });
    const other = await h.call("platform.kill_switches.trigger", admin2, null, {
      killSwitchId: k.id,
    });
    expect(other.status).toBe(200);
    expect(other.body["killSwitch"]).toMatchObject({
      status: "triggered_active",
      triggeredByUserId: ALICE,
      coTriggeredByUserId: BOB,
    });
  });

  it("needs a second person for any switch on a four-eyes flag", async () => {
    const h = harness();
    const flag = await activeFlag(h, { requiresFourEyesToToggle: true });
    const armed = await h.call("platform.flags.kill_switches.arm", admin, armBody(), {
      flagId: flag.id,
    });
    expect((armed.body["killSwitch"] as KillSwitch).status).toBe("armed");
  });

  it("refuses a switch with no incident on a flag that requires one", async () => {
    const h = harness();
    const flag = await activeFlag(h, { requiresIncidentToKill: true });
    const r = await h.call("platform.flags.kill_switches.arm", admin, armBody(), {
      flagId: flag.id,
    });
    expect(r.status).toBe(422);
  });

  it("refuses releasing a switch that is not active", async () => {
    const h = harness();
    const flag = await activeFlag(h);
    const armed = await h.call(
      "platform.flags.kill_switches.arm",
      admin,
      armBody({ triggerKind: "manual_admin" }),
      { flagId: flag.id },
    );
    const k = armed.body["killSwitch"] as KillSwitch;
    const r = await h.call(
      "platform.kill_switches.release",
      admin2,
      { reason: "x" },
      { killSwitchId: k.id },
    );
    expect(r).toMatchObject({ status: 409, body: { error: "kill_switch_not_active" } });
  });

  it("scopes a platform flag's switch to one tenant when asked", async () => {
    const h = harness();
    const flag = await activeFlag(h);
    await h.call("platform.flags.kill_switches.arm", admin, armBody({ scopeTenantId: TENANT_B }), {
      flagId: flag.id,
    });
    const a = await h.call("meta.flags.evaluate", viewer, { keys: ["checkout.new_flow"] });
    expect(
      (a.body["flags"] as Record<string, { reason: string }>)["checkout.new_flow"]?.reason,
    ).toBe("default_returned");
    const b = await h.call("meta.flags.evaluate", principal(ALICE, "erp_viewer", TENANT_B), {
      keys: ["checkout.new_flow"],
    });
    expect(
      (b.body["flags"] as Record<string, { reason: string }>)["checkout.new_flow"]?.reason,
    ).toBe("kill_switch_active");
  });
});

describe("formatFlagSurface", () => {
  it("names the environment, both grants and what an active switch does", () => {
    const line = formatFlagSurface({
      environment: "staging",
      evaluateRoles: ["erp_viewer", "erp_admin"],
      adminRoles: ["platform_admin"],
    });
    expect(line).toContain("[flags] environment staging");
    expect(line).toContain("for erp_admin, erp_viewer");
    expect(line).toContain("kill_switch_active");
    expect(line).toContain("has no writer by design");
  });

  it("says out loud that an ungranted evaluation route refuses everything", () => {
    const line = formatFlagSurface({
      environment: "production",
      evaluateRoles: [],
      adminRoles: [],
    });
    expect(line).toContain("every evaluation is refused");
    expect(line).toContain("authoring is not mounted");
  });
});
