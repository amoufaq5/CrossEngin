import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import { assignableScimRoles, buildScimAdminRoutes, type ScimAdminAuditEvent, type ScimAdminRoutesContext } from "./scim-admin-routes.js";
import { parseScimToken, scimTokenDigest, type ScimConnection } from "./scim-store.js";

const TENANT = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PERSON = "11111111-1111-4111-8111-111111111111";

function principal(roles: readonly string[], kind: "user" | "service_account" = "user"): ResolvedPrincipal {
  return {
    principalId: PERSON,
    principalKind: kind,
    tenantId: TENANT,
    grantedScopes: [...roles],
  } as unknown as ResolvedPrincipal;
}

function harness(over: Partial<ScimAdminRoutesContext> = {}) {
  let connection: ScimConnection | null = null;
  const audits: ScimAdminAuditEvent[] = [];
  const ctx: ScimAdminRoutesContext = {
    store: {
      connection: async () => connection,
      saveSettings: async (input) => {
        connection = {
          id: "c1",
          tenantId: input.tenantId,
          tokenSha256: connection?.tokenSha256 ?? null,
          tokenIssuedAt: connection?.tokenIssuedAt ?? null,
          tokenRevokedAt: connection?.tokenRevokedAt ?? null,
          defaultRole: input.defaultRole,
          lastUsedAt: null,
          createdBy: input.createdBy,
          updatedBy: input.updatedBy,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        };
        return connection;
      },
      issueToken: async (input) => {
        if (connection === null) return null;
        connection = { ...connection, tokenSha256: input.tokenSha256, tokenIssuedAt: "2026-01-02T00:00:00.000Z" };
        return connection;
      },
      revokeToken: async () => {
        if (connection?.tokenSha256 == null) return null;
        connection = { ...connection, tokenSha256: null, tokenRevokedAt: "2026-01-03T00:00:00.000Z" };
        return connection;
      },
      linkedCount: async () => 0,
    },
    adminRoles: new Set(["erp_admin"]),
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous", secondaryRoles: p?.grantedScopes.slice(1) ?? [] }),
    rolesFor: async () => new Set(["erp_admin", "employee", "controller", "platform_admin"]),
    platformAuthorityRoles: new Set(["platform_admin"]),
    audit: async (e) => {
      audits.push(e);
    },
    ...over,
  };
  const routes = buildScimAdminRoutes(ctx);
  const byOp = new Map<string, Handler>(routes.map((r) => [r.route.operationId, r.handler]));
  const call = async (op: string, p: ResolvedPrincipal | null, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const out = (await byOp.get(op)!({ principal: p, parsedBody: body, params: {} } as never)) as HandlerOutput & {
      status: number;
      body: Record<string, unknown>;
    };
    return { status: out.status, body: out.body };
  };
  return { call, audits, connection: () => connection };
}

describe("Settings → SCIM", () => {
  it("chooses a role, issues a token shown once, and revokes it", async () => {
    const h = harness();
    const admin = principal(["erp_admin", "employee"]);
    const initial = await h.call("admin.scim.read", admin);
    expect(initial.body["configured"]).toBe(false);
    expect(initial.body["assignableRoles"]).toEqual(["employee", "erp_admin"]);
    expect(initial.body["endpointPath"]).toBe("/scim/v2");

    expect((await h.call("admin.scim.issue_token", admin)).body["error"]).toBe("scim_not_configured");
    const saved = await h.call("admin.scim.save", admin, { defaultRole: "employee" });
    expect(saved.status).toBe(200);
    const issued = await h.call("admin.scim.issue_token", admin);
    expect(issued.status).toBe(200);
    const token = issued.body["token"] as string;
    expect(parseScimToken(token)).toEqual({ tenantId: TENANT });
    expect(h.connection()?.tokenSha256).toBe(scimTokenDigest(token));
    expect((await h.call("admin.scim.read", admin)).body["token"]).toBeUndefined();

    expect((await h.call("admin.scim.revoke_token", admin)).body["tokenActive"]).toBe(false);
    expect((await h.call("admin.scim.revoke_token", admin)).body["error"]).toBe("scim_token_absent");
    expect(h.audits.map((a) => a.operation)).toEqual([
      "admin.scim_settings_changed",
      "admin.scim_token_issued",
      "admin.scim_token_revoked",
    ]);
  });

  it("refuses a role the company does not declare, a platform role, and one the admin does not hold", async () => {
    const h = harness();
    const admin = principal(["erp_admin", "platform_admin"]);
    expect((await h.call("admin.scim.save", admin, { defaultRole: "ghost" })).body["error"]).toBe("scim_role_not_declared");
    expect((await h.call("admin.scim.save", admin, { defaultRole: "platform_admin" })).body["error"]).toBe("scim_role_platform");
    expect((await h.call("admin.scim.save", admin, { defaultRole: "controller" })).body["error"]).toBe("scim_role_escalation");
    expect(h.audits).toEqual([]);
  });

  it("is a person's act, by a person holding an admin role", async () => {
    const h = harness();
    expect((await h.call("admin.scim.read", principal(["erp_admin"], "service_account"))).status).toBe(403);
    expect((await h.call("admin.scim.read", principal(["employee"]))).status).toBe(403);
    expect((await h.call("admin.scim.read", null)).status).toBe(401);
  });

  it("makes no change it cannot record", async () => {
    const h = harness({
      audit: async () => {
        throw new Error("down");
      },
    });
    const res = await h.call("admin.scim.save", principal(["erp_admin", "employee"]), { defaultRole: "employee" });
    expect(res.status).toBe(503);
    expect(h.connection()).toBe(null);
  });
});

describe("assignableScimRoles", () => {
  it("is null when the company's roles cannot be read", async () => {
    expect(await assignableScimRoles({ rolesFor: async () => null, platformAuthorityRoles: new Set() }, TENANT, ["x"])).toBe(null);
  });
});
