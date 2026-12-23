import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { createTestIdpKeys } from "@crossengin/sso/test-support";
import { describe, expect, it } from "vitest";

import {
  SAML_ADMIN_REFUSALS,
  SAML_ADMIN_REFUSAL_STATUS,
  SAML_PROVIDER_REMOVED_OPERATION,
  SAML_PROVIDER_SET_OPERATION,
  buildSamlAdminRoutes,
  type SamlAdminAuditEvent,
  type SamlAdminRoutesContext,
} from "./saml-admin-routes.js";
import { resolveSamlServiceProvider } from "./saml-env.js";
import type { SamlProviderRecord, SamlProviderWrite } from "./saml-provider-store.js";

const TENANT = "0190f000-0000-7000-8000-000000000001";
const PERSON = "0190f000-0000-7000-8000-0000000000aa";
const NOW = new Date("2026-12-23T12:00:00Z");
const resolved = resolveSamlServiceProvider("https://app.example.test");
if (!resolved.ok) throw new Error("fixture");
const keys = createTestIdpKeys({ notBefore: new Date("2026-01-01T00:00:00Z"), notAfter: new Date("2030-01-01T00:00:00Z") });
const expiredKeys = createTestIdpKeys({ notBefore: new Date("2020-01-01T00:00:00Z"), notAfter: new Date("2021-01-01T00:00:00Z") });

const pem = (b64: string): string =>
  `-----BEGIN CERTIFICATE-----\n${(b64.match(/.{1,64}/g) ?? []).join("\n")}\n-----END CERTIFICATE-----\n`;

function fixture(opts: { audit?: (e: SamlAdminAuditEvent) => Promise<void> } = {}) {
  const rows = new Map<string, SamlProviderRecord>();
  const audited: SamlAdminAuditEvent[] = [];
  const ctx: SamlAdminRoutesContext = {
    sp: resolved.ok ? resolved.sp : (undefined as never),
    providers: {
      get: async (t) => rows.get(t) ?? null,
      put: async (w: SamlProviderWrite) => {
        const r: SamlProviderRecord = { ...w, updatedAt: NOW.toISOString() };
        rows.set(w.tenantId, r);
        return r;
      },
      remove: async (t) => rows.delete(t),
    },
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous", secondaryRoles: [] }),
    adminRoles: new Set(["erp_admin"]),
    audit:
      opts.audit ??
      (async (e) => {
        audited.push(e);
      }),
    clock: () => NOW,
  };
  const routes = buildSamlAdminRoutes(ctx);
  const handler = (op: string) => routes.find((r) => r.route.operationId === op)?.handler;
  return { rows, audited, routes, handler };
}

const person = (role: string, kind = "user", id = PERSON): ResolvedPrincipal =>
  ({ principalId: id, principalKind: kind, tenantId: TENANT, grantedScopes: [role] }) as unknown as ResolvedPrincipal;

async function call(
  handler: ((i: HandlerInput) => Promise<HandlerOutput> | HandlerOutput) | undefined,
  principal: ResolvedPrincipal | null,
  body: Record<string, unknown> | null = null,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (handler === undefined) throw new Error("no handler");
  const out = await handler({ principal, params: {}, parsedBody: body } as unknown as HandlerInput);
  return { status: out.status, body: out.kind === "json" ? (out.body as Record<string, unknown>) : {} };
}

const metadata = `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="https://idp.example.test/saml">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing"><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${keys.certificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example.test/sso"/>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>`;

describe("SAML admin routes (ADR-0576)", () => {
  it("mounts nothing with no admin role", () => {
    const routes = buildSamlAdminRoutes({ ...fixtureCtx(), adminRoles: new Set() });
    expect(routes).toEqual([]);
  });

  it("stores a provider from metadata, audited before the write, and describes it", async () => {
    const f = fixture();
    const res = await call(f.handler("admin.saml_provider.set"), person("erp_admin"), {
      metadataXml: metadata,
      allowedEmailDomains: ["example.test"],
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      idpEntityId: "https://idp.example.test/saml",
      ssoUrl: "https://idp.example.test/sso",
      enabled: true,
      serviceProvider: {
        entityId: `https://app.example.test/api/auth/saml/metadata/${TENANT}`,
        acsUrl: `https://app.example.test/api/auth/saml/acs/${TENANT}`,
      },
    });
    expect(f.audited[0]?.operation).toBe(SAML_PROVIDER_SET_OPERATION);
    expect(f.rows.get(TENANT)?.updatedBy).toBe(PERSON);
    const read = await call(f.handler("admin.saml_provider.read"), person("erp_admin"));
    expect(read.status).toBe(200);
  });

  it("stores a provider from its three facts", async () => {
    const f = fixture();
    const res = await call(f.handler("admin.saml_provider.set"), person("erp_admin"), {
      idpEntityId: "https://idp.example.test/saml",
      ssoUrl: "https://idp.example.test/sso",
      certificates: [pem(keys.certificate)],
      allowedEmailDomains: ["example.test"],
      enabled: false,
    });
    expect(res.status).toBe(201);
    expect(f.rows.get(TENANT)?.certificates).toEqual([keys.certificate]);
    expect(f.rows.get(TENANT)?.enabled).toBe(false);
  });

  it("refuses an expired certificate, a plain-http SSO URL, unreadable metadata and a mixed body", async () => {
    const f = fixture();
    const set = f.handler("admin.saml_provider.set");
    const base = { allowedEmailDomains: ["example.test"] };
    expect((await call(set, person("erp_admin"), { ...base, idpEntityId: "x", ssoUrl: "https://idp.example.test/sso", certificates: [expiredKeys.certificate] })).body["error"]).toBe("certificate_unusable");
    expect((await call(set, person("erp_admin"), { ...base, idpEntityId: "x", ssoUrl: "http://idp.example.test/sso", certificates: [keys.certificate] })).body["error"]).toBe("sso_url_not_acceptable");
    expect((await call(set, person("erp_admin"), { ...base, metadataXml: "<x/>" })).body["error"]).toBe("metadata_unreadable");
    expect((await call(set, person("erp_admin"), { ...base, metadataXml: metadata, idpEntityId: "x" })).body["error"]).toBe("invalid_request");
    expect(f.audited).toEqual([]);
    expect(f.rows.size).toBe(0);
  });

  it("refuses a role without the grant, an api key naming no person, and no tenant", async () => {
    const f = fixture();
    const get = f.handler("admin.saml_provider.service_provider");
    expect((await call(get, person("ap_clerk"))).body["error"]).toBe("forbidden");
    expect((await call(get, person("erp_admin", "service_account"))).body["error"]).toBe("principal_names_no_person");
    expect((await call(get, null)).body["error"]).toBe("tenant_required");
  });

  it("refuses the change when it cannot be recorded, and writes nothing", async () => {
    const f = fixture({
      audit: async () => {
        throw new Error("down");
      },
    });
    const res = await call(f.handler("admin.saml_provider.set"), person("erp_admin"), {
      metadataXml: metadata,
      allowedEmailDomains: ["example.test"],
    });
    expect(res.status).toBe(503);
    expect(f.rows.size).toBe(0);
  });

  it("removes a provider, audited, and 404s when there is none", async () => {
    const f = fixture();
    await call(f.handler("admin.saml_provider.set"), person("erp_admin"), { metadataXml: metadata, allowedEmailDomains: ["example.test"] });
    const del = f.handler("admin.saml_provider.remove");
    expect((await call(del, person("erp_admin"))).status).toBe(204);
    expect(f.audited.at(-1)?.operation).toBe(SAML_PROVIDER_REMOVED_OPERATION);
    expect((await call(del, person("erp_admin"))).body["error"]).toBe("provider_absent");
  });

  it("gives every refusal a status", () => {
    for (const r of SAML_ADMIN_REFUSALS) expect(SAML_ADMIN_REFUSAL_STATUS[r]).toBeGreaterThanOrEqual(400);
  });
});

function fixtureCtx(): SamlAdminRoutesContext {
  if (!resolved.ok) throw new Error("fixture");
  return {
    sp: resolved.sp,
    providers: { get: async () => null, put: async () => { throw new Error("x"); }, remove: async () => false },
    principalRoles: () => ({ primaryRole: "erp_admin", secondaryRoles: [] }),
    adminRoles: new Set(["erp_admin"]),
    audit: async () => undefined,
  };
}
