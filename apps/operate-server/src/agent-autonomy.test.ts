import type { ResolvedPrincipal } from "@crossengin/api-gateway";

import { HandlerRegistry, type Handler, type HandlerInput } from "@crossengin/api-gateway-runtime";
import { manifestRouteSpecs } from "@crossengin/operate-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import {
  ACTION_AUTONOMY,
  AGENT_READABLE_OPERATIONS,
  AGENT_REFUSAL_CODES,
  agentAutonomyTable,
  agentOperationIndex,
  applyAgentAutonomyGate,
  decideAgentAutonomy,
  formatAgentSurface,
  GRANTABLE_ACTIONS,
  type AgentPolicySource,
} from "./agent-autonomy.js";
import type { AgentPolicy } from "./agent-identity.js";

const TENANT = "0190a000-0000-7000-8000-000000000001";
const AGENT = "0190a000-0000-7000-8000-0000000000a1";
const index = agentOperationIndex(manifestRouteSpecs(buildErpCorePack()));

function agent(kind: ResolvedPrincipal["principalKind"] = "agent"): ResolvedPrincipal {
  return {
    principalId: AGENT,
    tenantId: TENANT,
    principalKind: kind,
    authScheme: "api_key_header",
    grantedScopes: ["ap_clerk"],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-01T00:00:00.000Z",
  };
}

function policies(writes: readonly string[] | null): AgentPolicySource {
  return {
    async policy(): Promise<AgentPolicy | null> {
      return writes === null
        ? null
        : {
            agentId: AGENT,
            tenantId: TENANT,
            name: "a",
            roles: ["ap_clerk"],
            automaticWrites: new Set(writes),
          };
    },
  };
}

function gated(operationId: string, src: AgentPolicySource | null): Handler {
  const registry = new HandlerRegistry();
  registry.register(operationId, async () => ({ kind: "json", status: 200, body: { ok: true } }));
  applyAgentAutonomyGate(registry, { index, policies: src });
  return registry.resolve(operationId)!;
}

const call = (h: Handler, principal: ResolvedPrincipal | null) =>
  h({ principal } as unknown as HandlerInput);

describe("the autonomy rule", () => {
  it("makes reads automatic, creates and updates grantable, deletes and transitions need a person", () => {
    expect(ACTION_AUTONOMY).toEqual({
      list: "automatic",
      read: "automatic",
      create: "grantable",
      update: "grantable",
      delete: "approval",
      transition: "approval",
    });
    expect(GRANTABLE_ACTIONS).toEqual(["create", "update"]);
  });

  it("indexes every erp-core entity operation", () => {
    expect(index.get("bill.create")).toEqual({
      entity: "Bill",
      action: "create",
      transition: null,
    });
    expect([...index.values()].some((o) => o.action === "transition")).toBe(true);
  });

  it("answers a create by the grant, and a transition always with approval", () => {
    expect(decideAgentAutonomy(index, "bill.create", new Set()).level).toBe("approval");
    expect(decideAgentAutonomy(index, "bill.create", new Set(["Bill.create"])).level).toBe(
      "automatic",
    );
    const transition = [...index].find(
      ([, o]) => o.entity === "Bill" && o.action === "transition",
    )![0];
    expect(
      decideAgentAutonomy(index, transition, new Set(["Bill.create", "Bill.update"])).level,
    ).toBe("approval");
    expect(decideAgentAutonomy(index, "bill.delete", new Set(["Bill.create"])).level).toBe(
      "approval",
    );
    expect(decideAgentAutonomy(index, "bill.list", new Set()).level).toBe("automatic");
  });

  it("is person-only for every route that is not an entity route, except the agent's own reads", () => {
    expect(decideAgentAutonomy(index, "platform.tenants.create", new Set()).level).toBe(
      "person_only",
    );
    expect(decideAgentAutonomy(index, "admin.settings.put", new Set()).level).toBe("person_only");
    expect(decideAgentAutonomy(index, "a.route.added.next.year", new Set()).level).toBe(
      "person_only",
    );
    for (const op of AGENT_READABLE_OPERATIONS) {
      expect(decideAgentAutonomy(index, op, new Set()).level).toBe("automatic");
    }
  });

  it("tables every operation once, in order", () => {
    const rows = agentAutonomyTable(index, new Set(["Bill.create"]));
    expect(rows).toHaveLength(index.size);
    expect(rows.find((r) => r.operationId === "bill.create")?.level).toBe("automatic");
    expect(rows.map((r) => r.operationId)).toEqual(
      [...rows.map((r) => r.operationId)].sort((a, b) => a.localeCompare(b)),
    );
  });
});

describe("applyAgentAutonomyGate", () => {
  it("passes a person and every other non-agent principal straight through", async () => {
    for (const kind of ["user", "service_account", "system"] as const) {
      expect((await call(gated("bill.delete", policies([])), agent(kind))).status).toBe(200);
    }
    expect((await call(gated("bill.delete", policies([])), null)).status).toBe(200);
  });

  it("lets an agent do what is automatic and refuses the rest by name", async () => {
    expect((await call(gated("bill.list", policies([])), agent())).status).toBe(200);
    expect((await call(gated("bill.create", policies(["Bill.create"])), agent())).status).toBe(200);
    const approval = await call(gated("bill.create", policies([])), agent());
    expect(approval).toMatchObject({
      status: 403,
      body: { error: AGENT_REFUSAL_CODES.approval, operationId: "bill.create" },
    });
    const personOnly = await call(gated("platform.tenants.create", policies([])), agent());
    expect(personOnly).toMatchObject({
      status: 403,
      body: { error: AGENT_REFUSAL_CODES.personOnly },
    });
  });

  it("refuses an agent it cannot find a policy for, and refuses every agent with no source", async () => {
    expect(await call(gated("bill.list", policies(null)), agent())).toMatchObject({
      status: 403,
      body: { error: AGENT_REFUSAL_CODES.inactive },
    });
    expect(await call(gated("bill.list", null), agent())).toMatchObject({
      status: 403,
      body: { error: AGENT_REFUSAL_CODES.inactive },
    });
  });

  it("wraps every registered operation", () => {
    const registry = new HandlerRegistry();
    for (const op of ["a", "b", "c"])
      registry.register(op, async () => ({ kind: "json", status: 200, body: {} }));
    expect(applyAgentAutonomyGate(registry, { index, policies: null })).toBe(3);
  });

  it("says what it does at boot", () => {
    const line = formatAgentSurface({ adminRoles: ["erp_admin"], index });
    expect(line).toContain("managed by erp_admin");
    expect(line).toContain("person-only");
    expect(formatAgentSurface({ adminRoles: [], index })).toContain("no person can create one");
  });
});
