import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import {
  OIDC_ADMIN_REFUSALS,
  OIDC_ADMIN_REFUSAL_STATUS,
  OIDC_PROVIDER_REMOVED_OPERATION,
  OIDC_PROVIDER_SET_OPERATION,
  buildOidcAdminRoutes,
  type OidcAdminAuditEvent,
  type OidcAdminRoutesContext,
} from "./oidc-admin-routes.js";
import { OidcProviderUnavailable } from "./oidc-client.js";
import type { OidcProviderRecord, OidcProviderWrite } from "./oidc-provider-store.js";
import { openSealedClientSecret } from "./oidc-provider-secret.js";

const SECRET = new TextEncoder().encode("oidc-sso-secret-for-tests-0123456789abcdefXYZ");
const TENANT = "0190f000-0000-7000-8000-000000000001";
const OPERATOR = "0190f000-0000-7000-8000-0000000000aa";

function fixture(
  opts: { audit?: (e: OidcAdminAuditEvent) => Promise<void>; discoverFails?: boolean } = {},
) {
  const rows = new Map<string, OidcProviderRecord>();
  const audited: OidcAdminAuditEvent[] = [];
  const ctx: OidcAdminRoutesContext = {
    providers: {
      get: async (t) => rows.get(t) ?? null,
      put: async (w: OidcProviderWrite) => {
        const r: OidcProviderRecord = { ...w, updatedAt: "2026-12-12T12:00:00.000Z" };
        rows.set(w.tenantId, r);
        return r;
      },
      remove: async (t) => rows.delete(t),
    },
    issuers: {
      discover: async (issuer) => {
        if (opts.discoverFails === true)
          throw new OidcProviderUnavailable("discovery_issuer_mismatch", "x");
        return {
          issuer,
          authorizationEndpoint: "",
          tokenEndpoint: "",
          jwksUri: "",
          tokenEndpointAuthMethods: null,
        };
      },
    },
    resolveTenant: async (ref) => (ref === TENANT ? { tenantId: TENANT, status: "active" } : null),
    secret: SECRET,
    principalRoles: (p) => ({
      primaryRole: p?.grantedScopes[0] ?? "anonymous",
      secondaryRoles: [],
    }),
    adminRoles: new Set(["platform_admin"]),
    audit:
      opts.audit ??
      (async (e) => {
        audited.push(e);
      }),
  };
  const routes = buildOidcAdminRoutes(ctx);
  const handler = (op: string) => routes.find((r) => r.route.operationId === op)?.handler;
  return { rows, audited, routes, handler };
}

const principal = (role: string): ResolvedPrincipal =>
  ({ principalId: OPERATOR, grantedScopes: [role] }) as unknown as ResolvedPrincipal;

async function call(
  handler: ((i: HandlerInput) => Promise<HandlerOutput> | HandlerOutput) | undefined,
  role: string,
  body: Record<string, unknown> | null,
  tenant = TENANT,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (handler === undefined) throw new Error("no handler");
  const out = await handler({
    principal: principal(role),
    params: { id: tenant },
    parsedBody: body,
  } as unknown as HandlerInput);
  return {
    status: out.status,
    body: out.kind === "json" ? (out.body as Record<string, unknown>) : {},
  };
}

const valid = {
  issuer: "https://login.example.test",
  clientId: "erp",
  clientSecret: "client-secret-1",
  allowedEmailDomains: ["example.test"],
};

describe("buildOidcAdminRoutes", () => {
  it("mounts nothing when no role is granted", () => {
    const f = fixture();
    expect(f.routes.map((r) => `${r.route.method} ${r.route.operationId}`)).toEqual([
      "GET platform.tenants.oidc_provider.read",
      "PUT platform.tenants.oidc_provider.set",
      "DELETE platform.tenants.oidc_provider.remove",
    ]);
    const empty = buildOidcAdminRoutes({
      ...({} as OidcAdminRoutesContext),
      adminRoles: new Set(),
    });
    expect(empty).toEqual([]);
  });

  it("has a status for every refusal", () => {
    expect(Object.keys(OIDC_ADMIN_REFUSAL_STATUS).sort()).toEqual([...OIDC_ADMIN_REFUSALS].sort());
  });
});

describe("PUT /v1/platform/tenants/{id}/oidc-provider", () => {
  it("seals the secret, records before writing, and never returns or records the secret", async () => {
    const f = fixture();
    const res = await call(
      f.handler("platform.tenants.oidc_provider.set"),
      "platform_admin",
      valid,
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      issuer: valid.issuer,
      clientType: "confidential",
      scopes: ["openid", "email", "profile"],
      enabled: true,
    });
    expect(JSON.stringify(res.body)).not.toContain("client-secret-1");
    const stored = f.rows.get(TENANT);
    expect(stored?.clientSecretSealed).not.toBe("client-secret-1");
    expect(openSealedClientSecret(SECRET, TENANT, stored?.clientSecretSealed ?? "")).toBe(
      "client-secret-1",
    );
    expect(f.audited).toHaveLength(1);
    expect(f.audited[0]?.operation).toBe(OIDC_PROVIDER_SET_OPERATION);
    expect(JSON.stringify(f.audited[0])).not.toContain("client-secret-1");
  });

  it("keeps the stored secret only for the same issuer and client", async () => {
    const f = fixture();
    const put = f.handler("platform.tenants.oidc_provider.set");
    await call(put, "platform_admin", valid);
    const sealed = f.rows.get(TENANT)?.clientSecretSealed;
    const { clientSecret: _omit, ...withoutSecret } = valid;
    expect(
      (await call(put, "platform_admin", { ...withoutSecret, allowedEmailDomains: ["other.test"] }))
        .status,
    ).toBe(200);
    expect(f.rows.get(TENANT)?.clientSecretSealed).toBe(sealed);
    expect(
      (await call(put, "platform_admin", { ...withoutSecret, clientId: "another" })).body["error"],
    ).toBe("client_secret_required");
    expect(
      (await call(put, "platform_admin", { ...valid, clientSecret: null })).body["clientType"],
    ).toBe("public");
  });

  it.each([
    [{ ...valid, issuer: "http://login.example.test" }, "issuer_not_acceptable"],
    [{ ...valid, scopes: ["openid"] }, "invalid_request"],
    [{ ...valid, allowedEmailDomains: [] }, "invalid_request"],
    [{ ...valid, allowedEmailDomains: ["Example.TEST"] }, "invalid_request"],
    [{ ...valid, clientSecret: "short" }, "invalid_request"],
    [{ ...valid, extra: true }, "invalid_request"],
  ])("refuses %j as %s", async (body, refusal) => {
    const f = fixture();
    const res = await call(f.handler("platform.tenants.oidc_provider.set"), "platform_admin", body);
    expect(res.body["error"]).toBe(refusal);
    expect(f.audited).toEqual([]);
    expect(f.rows.size).toBe(0);
  });

  it("names no submitted value in a body refusal, since one field is the secret", async () => {
    const f = fixture();
    const res = await call(f.handler("platform.tenants.oidc_provider.set"), "platform_admin", {
      ...valid,
      clientSecret: 12345678,
    });
    expect(String(res.body["detail"])).toBe("body rejected at: clientSecret");
  });

  it("refuses an issuer whose discovery cannot be used before recording or writing", async () => {
    const f = fixture({ discoverFails: true });
    const res = await call(
      f.handler("platform.tenants.oidc_provider.set"),
      "platform_admin",
      valid,
    );
    expect(res).toMatchObject({ status: 422, body: { error: "discovery_failed" } });
    expect(f.audited).toEqual([]);
  });

  it("refuses an unrecordable write and leaves nothing stored", async () => {
    const f = fixture({
      audit: async () => {
        throw new Error("down");
      },
    });
    const res = await call(
      f.handler("platform.tenants.oidc_provider.set"),
      "platform_admin",
      valid,
    );
    expect(res).toMatchObject({ status: 503, body: { error: "unrecordable" } });
    expect(f.rows.size).toBe(0);
  });

  it("refuses a caller without the grant and an unknown tenant", async () => {
    const f = fixture();
    const put = f.handler("platform.tenants.oidc_provider.set");
    expect((await call(put, "erp_admin", valid)).status).toBe(403);
    expect(
      (await call(put, "platform_admin", valid, "0190f000-0000-7000-8000-00000000ffff")).status,
    ).toBe(404);
    expect((await call(put, "platform_admin", valid, "not-a-uuid")).status).toBe(400);
  });
});

describe("GET and DELETE", () => {
  it("reads the configuration without the secret and removes it with a record", async () => {
    const f = fixture();
    expect(
      (await call(f.handler("platform.tenants.oidc_provider.read"), "platform_admin", null)).status,
    ).toBe(404);
    await call(f.handler("platform.tenants.oidc_provider.set"), "platform_admin", valid);
    const got = await call(
      f.handler("platform.tenants.oidc_provider.read"),
      "platform_admin",
      null,
    );
    expect(got.status).toBe(200);
    expect(Object.keys(got.body)).not.toContain("clientSecretSealed");
    const del = await call(
      f.handler("platform.tenants.oidc_provider.remove"),
      "platform_admin",
      null,
    );
    expect(del.status).toBe(204);
    expect(f.audited.at(-1)?.operation).toBe(OIDC_PROVIDER_REMOVED_OPERATION);
    expect(f.rows.size).toBe(0);
  });
});
