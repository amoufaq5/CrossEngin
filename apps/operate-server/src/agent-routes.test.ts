import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { manifestRouteSpecs } from "@crossengin/operate-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import { agentOperationIndex } from "./agent-autonomy.js";
import type { AgentPolicy, AgentRecord, AgentStatus } from "./agent-identity.js";
import { parseAgentToken } from "./agent-identity.js";
import { buildAgentRoutes, checkAgentPolicy, type AgentAuditEvent } from "./agent-routes.js";

const TENANT = "0190a000-0000-7000-8000-000000000001";
const PERSON = "0190a000-0000-7000-8000-0000000000b1";
const AGENT = "0190a000-0000-7000-8000-0000000000a1";
const manifest = buildErpCorePack();
const operations = agentOperationIndex(manifestRouteSpecs(manifest));

function principal(
  roles: readonly string[],
  over: Partial<ResolvedPrincipal> = {},
): ResolvedPrincipal {
  return {
    principalId: PERSON,
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: roles,
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

function harness(opts: { readonly auditFails?: boolean } = {}) {
  const agents = new Map<string, AgentRecord>();
  const audit: AgentAuditEvent[] = [];
  const forgotten: string[] = [];
  const policies = new Map<string, AgentPolicy>();
  const routes = buildAgentRoutes({
    store: {
      async list() {
        return [...agents.values()];
      },
      async get(_t, id) {
        return agents.get(id) ?? null;
      },
      async create(write) {
        const rec: AgentRecord = {
          id: write.id,
          tenantId: write.tenantId,
          name: write.name,
          description: write.description,
          primaryRole: write.primaryRole,
          secondaryRoles: write.secondaryRoles,
          automaticWrites: write.automaticWrites,
          status: "active",
          tokenIssuedAt: "2026-12-01T00:00:00.000Z",
          createdBy: write.createdBy,
          createdAt: "2026-12-01T00:00:00.000Z",
          updatedAt: "2026-12-01T00:00:00.000Z",
          updatedBy: null,
          task: {
            instructions: null,
            runEveryMinutes: null,
            maxStepsPerRun: 12,
            monthlyBudgetUsd: 5,
          },
        };
        agents.set(rec.id, rec);
        return rec;
      },
      async setStatus(_t, id, status: AgentStatus, from) {
        const rec = agents.get(id);
        if (rec === undefined || !from.includes(rec.status)) return null;
        const next = { ...rec, status };
        agents.set(id, next);
        return next;
      },
      async rotateToken(_t, id) {
        const rec = agents.get(id);
        return rec === undefined || rec.status === "revoked" ? null : rec;
      },
      async updatePolicy(_t, id, policy) {
        const rec = agents.get(id);
        if (rec === undefined || rec.status === "revoked") return null;
        const next = { ...rec, ...policy };
        agents.set(id, next);
        return next;
      },
    },
    directory: {
      forget: (_t, id) => forgotten.push(id),
      policy: async (_t, id) => policies.get(id) ?? null,
    },
    adminRoles: new Set(["erp_admin"]),
    principalRoles: (p) => {
      const [primary, ...rest] = p?.grantedScopes ?? ["anonymous"];
      return { primaryRole: primary ?? "anonymous", secondaryRoles: rest };
    },
    manifest,
    operations,
    audit: async (event) => {
      if (opts.auditFails === true) throw new Error("down");
      audit.push(event);
    },
    newId: () => AGENT,
  });
  const byId = new Map(routes.map((r) => [r.route.operationId, r.handler]));
  const call = (
    op: string,
    p: ResolvedPrincipal | null,
    body?: unknown,
    params: Record<string, string> = {},
  ) =>
    byId.get(op)!({ principal: p, parsedBody: body, params } as unknown as HandlerInput) as Promise<
      HandlerOutput & { readonly status: number; readonly body: Record<string, unknown> }
    >;
  return { agents, audit, forgotten, policies, call };
}

const admin = principal(["erp_admin", "ap_clerk"]);

describe("creating an agent", () => {
  it("records, stores and returns the token once", async () => {
    const h = harness();
    const res = await h.call("admin.agents.create", admin, {
      name: "bill-reader",
      primaryRole: "ap_clerk",
      automaticWrites: ["Bill.create"],
    });
    expect(res.status).toBe(201);
    expect(parseAgentToken(res.body["token"] as string)).toEqual({
      tenantId: TENANT,
      agentId: AGENT,
    });
    expect(h.audit.map((a) => a.operation)).toEqual(["admin.agent_created"]);
    expect(h.agents.get(AGENT)?.createdBy).toBe(PERSON);
    expect((res as { headers?: Record<string, string> }).headers?.["cache-control"]).toBe(
      "no-store",
    );
  });

  it("refuses a role the creator does not hold", async () => {
    const h = harness();
    const res = await h.call("admin.agents.create", principal(["erp_admin"]), {
      name: "x",
      primaryRole: "controller",
    });
    expect(res).toMatchObject({ status: 422, body: { error: "agent_role_escalation" } });
    expect(h.agents.size).toBe(0);
  });

  it("refuses a role the manifest does not declare", async () => {
    const res = await harness().call("admin.agents.create", principal(["erp_admin", "ghost"]), {
      name: "x",
      primaryRole: "ghost",
    });
    expect(res).toMatchObject({ status: 422, body: { error: "role_not_declared" } });
  });

  it("refuses a malformed grant and one the roles could never use", async () => {
    const h = harness();
    expect(
      await h.call("admin.agents.create", admin, {
        name: "x",
        primaryRole: "ap_clerk",
        automaticWrites: ["Bill.delete"],
      }),
    ).toMatchObject({ status: 422, body: { error: "automatic_write_invalid" } });
    expect(
      await h.call("admin.agents.create", admin, {
        name: "x",
        primaryRole: "ap_clerk",
        automaticWrites: ["Employee.create"],
      }),
    ).toMatchObject({ status: 422, body: { error: "automatic_write_not_permitted" } });
  });

  it("does nothing when the change cannot be recorded", async () => {
    const h = harness({ auditFails: true });
    const res = await h.call("admin.agents.create", admin, { name: "x", primaryRole: "ap_clerk" });
    expect(res).toMatchObject({ status: 503, body: { error: "audit_unavailable" } });
    expect(h.agents.size).toBe(0);
  });

  it("is refused to a credential naming nobody, to an agent, and to a role without the grant", async () => {
    const h = harness();
    const body = { name: "x", primaryRole: "ap_clerk" };
    expect(
      await h.call(
        "admin.agents.create",
        principal(["erp_admin"], { principalKind: "service_account" }),
        body,
      ),
    ).toMatchObject({ status: 403, body: { error: "principal_names_no_person" } });
    expect(
      await h.call(
        "admin.agents.create",
        principal(["erp_admin"], { principalKind: "agent", principalId: AGENT }),
        body,
      ),
    ).toMatchObject({ status: 403, body: { error: "principal_names_no_person" } });
    expect(await h.call("admin.agents.create", principal(["ap_clerk"]), body)).toMatchObject({
      status: 403,
      body: { error: "forbidden" },
    });
  });
});

describe("managing an agent", () => {
  async function created() {
    const h = harness();
    await h.call("admin.agents.create", admin, { name: "bill-reader", primaryRole: "ap_clerk" });
    return h;
  }

  it("suspends, reactivates and revokes, forgetting the cached policy each time", async () => {
    const h = await created();
    const params = { agentId: AGENT };
    expect(
      (await h.call("admin.agents.status", admin, { status: "suspended" }, params)).status,
    ).toBe(200);
    expect((await h.call("admin.agents.status", admin, { status: "active" }, params)).status).toBe(
      200,
    );
    expect((await h.call("admin.agents.status", admin, { status: "revoked" }, params)).status).toBe(
      200,
    );
    expect(await h.call("admin.agents.status", admin, { status: "active" }, params)).toMatchObject({
      status: 409,
      body: { error: "agent_status_conflict" },
    });
    // Four: the creation tells the directory too (ADR-0650), so the run scheduler drops a tenant
    // back-off for a new agent; then one per accepted status change.
    expect(h.forgotten).toEqual([AGENT, AGENT, AGENT, AGENT]);
    expect(await h.call("admin.agents.rotate_token", admin, undefined, params)).toMatchObject({
      status: 409,
      body: { error: "agent_revoked" },
    });
  });

  it("changes the policy under the same checks as creation", async () => {
    const h = await created();
    const params = { agentId: AGENT };
    const ok = await h.call(
      "admin.agents.policy",
      admin,
      { primaryRole: "ap_clerk", automaticWrites: ["Bill.update", "Bill.create", "Bill.create"] },
      params,
    );
    expect(ok.status).toBe(200);
    expect(h.agents.get(AGENT)?.automaticWrites).toEqual(["Bill.create", "Bill.update"]);
    expect(
      await h.call(
        "admin.agents.policy",
        principal(["erp_admin"]),
        { primaryRole: "ap_clerk" },
        params,
      ),
    ).toMatchObject({ status: 422, body: { error: "agent_role_escalation" } });
  });

  it("shows the autonomy table on read", async () => {
    const h = await created();
    const res = await h.call("admin.agents.read", admin, undefined, { agentId: AGENT });
    expect(res.status).toBe(200);
    expect((res.body["autonomy"] as unknown[]).length).toBe(operations.size);
  });
});

describe("GET /v1/agent/self", () => {
  it("answers an agent with its own policy, and refuses everybody else", async () => {
    const h = harness();
    h.policies.set(AGENT, {
      agentId: AGENT,
      tenantId: TENANT,
      name: "bill-reader",
      roles: ["ap_clerk"],
      automaticWrites: new Set(["Bill.create"]),
    });
    const me = await h.call(
      "agent.self.read",
      principal(["ap_clerk"], { principalKind: "agent", principalId: AGENT }),
    );
    expect(me).toMatchObject({
      status: 200,
      body: { agentId: AGENT, automaticWrites: ["Bill.create"] },
    });
    expect(await h.call("agent.self.read", admin)).toMatchObject({
      status: 403,
      body: { error: "not_an_agent" },
    });
  });
});

describe("checkAgentPolicy", () => {
  it("de-duplicates roles and sorts grants", () => {
    const out = checkAgentPolicy({ manifest, operations }, ["ap_clerk"], {
      primaryRole: "ap_clerk",
      secondaryRoles: ["ap_clerk"],
      automaticWrites: ["Bill.update", "Bill.create"],
    });
    expect(out).toEqual({
      ok: true,
      policy: {
        primaryRole: "ap_clerk",
        secondaryRoles: [],
        automaticWrites: ["Bill.create", "Bill.update"],
      },
    });
  });
});
