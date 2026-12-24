import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { randomBytes } from "node:crypto";

import { generateSamlServiceProviderCredential } from "@crossengin/sso";
import { createTestIdpKeys } from "@crossengin/sso/test-support";
import { describe, expect, it } from "vitest";

import {
  SAML_ADMIN_REFUSALS,
  SAML_ADMIN_REFUSAL_STATUS,
  SAML_PROVIDER_REMOVED_OPERATION,
  SAML_PROVIDER_SET_OPERATION,
  SAML_SP_KEYS_GENERATED_OPERATION,
  SAML_SP_KEY_RETIRED_OPERATION,
  buildSamlAdminRoutes,
  spKeyCommonName,
  type SamlAdminAuditEvent,
  type SamlAdminRoutesContext,
} from "./saml-admin-routes.js";
import { resolveSamlServiceProvider } from "./saml-env.js";
import type {
  SamlProviderRecord,
  SamlProviderWrite,
  SamlSpKeysWrite,
} from "./saml-provider-store.js";
import { openSpPrivateKey } from "./saml-sp-keys.js";

const TENANT = "0190f000-0000-7000-8000-000000000001";
const PERSON = "0190f000-0000-7000-8000-0000000000aa";
const NOW = new Date("2026-12-23T12:00:00Z");
const resolved = resolveSamlServiceProvider("https://app.example.test");
if (!resolved.ok) throw new Error("fixture");
const keys = createTestIdpKeys({
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2030-01-01T00:00:00Z"),
});
const expiredKeys = createTestIdpKeys({
  notBefore: new Date("2020-01-01T00:00:00Z"),
  notAfter: new Date("2021-01-01T00:00:00Z"),
});

const pem = (b64: string): string =>
  `-----BEGIN CERTIFICATE-----\n${(b64.match(/.{1,64}/g) ?? []).join("\n")}\n-----END CERTIFICATE-----\n`;

const SECRET = new Uint8Array(randomBytes(32));
// Generated once: RSA-2048 rather than production's 3072, so the suite does not wait on key generation.
const credentials = [0, 1, 2, 3].map((i) =>
  generateSamlServiceProviderCredential({
    commonName: `sp ${String(i)}`,
    now: NOW,
    modulusLength: 2048,
  }),
);

function fixture(
  opts: { audit?: (e: SamlAdminAuditEvent) => Promise<void>; keySealing?: Uint8Array | null } = {},
) {
  const rows = new Map<string, SamlProviderRecord>();
  const audited: SamlAdminAuditEvent[] = [];
  const ctx: SamlAdminRoutesContext = {
    sp: resolved.ok ? resolved.sp : (undefined as never),
    providers: {
      get: async (t) => rows.get(t) ?? null,
      put: async (w: SamlProviderWrite) => {
        const r: SamlProviderRecord = {
          ...w,
          updatedAt: NOW.toISOString(),
          spKeys: rows.get(w.tenantId)?.spKeys ?? null,
        };
        rows.set(w.tenantId, r);
        return r;
      },
      remove: async (t) => rows.delete(t),
      setSpKeys: async (t, k: SamlSpKeysWrite) => {
        const r = rows.get(t);
        if (r === undefined) return null;
        const next: SamlProviderRecord = {
          ...r,
          spKeys: {
            spSigningCertificate: k.spSigningCertificate,
            spSigningKeySealed: k.spSigningKeySealed,
            spEncryptionCertificate: k.spEncryptionCertificate,
            spEncryptionKeySealed: k.spEncryptionKeySealed,
            spPreviousEncryptionCertificate: r.spKeys?.spEncryptionCertificate ?? null,
            spPreviousEncryptionKeySealed: r.spKeys?.spEncryptionKeySealed ?? null,
            spKeysGeneratedAt: NOW.toISOString(),
          },
        };
        rows.set(t, next);
        return next;
      },
      retirePreviousEncryptionKey: async (t) => {
        const r = rows.get(t);
        if (r === undefined) return null;
        const next: SamlProviderRecord =
          r.spKeys === null
            ? r
            : {
                ...r,
                spKeys: {
                  ...r.spKeys,
                  spPreviousEncryptionCertificate: null,
                  spPreviousEncryptionKeySealed: null,
                },
              };
        rows.set(t, next);
        return next;
      },
    },
    keySealing: opts.keySealing === undefined ? SECRET : opts.keySealing,
    generateCredential: (() => {
      let n = 0;
      return () => {
        const c = credentials[n % credentials.length];
        n += 1;
        if (c === undefined) throw new Error("fixture");
        return c;
      };
    })(),
    principalRoles: (p) => ({
      primaryRole: p?.grantedScopes[0] ?? "anonymous",
      secondaryRoles: [],
    }),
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
  ({
    principalId: id,
    principalKind: kind,
    tenantId: TENANT,
    grantedScopes: [role],
  }) as unknown as ResolvedPrincipal;

async function call(
  handler: ((i: HandlerInput) => Promise<HandlerOutput> | HandlerOutput) | undefined,
  principal: ResolvedPrincipal | null,
  body: Record<string, unknown> | null = null,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (handler === undefined) throw new Error("no handler");
  const out = await handler({ principal, params: {}, parsedBody: body } as unknown as HandlerInput);
  return {
    status: out.status,
    body: out.kind === "json" ? (out.body as Record<string, unknown>) : {},
  };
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
    expect(
      (
        await call(set, person("erp_admin"), {
          ...base,
          idpEntityId: "x",
          ssoUrl: "https://idp.example.test/sso",
          certificates: [expiredKeys.certificate],
        })
      ).body["error"],
    ).toBe("certificate_unusable");
    expect(
      (
        await call(set, person("erp_admin"), {
          ...base,
          idpEntityId: "x",
          ssoUrl: "http://idp.example.test/sso",
          certificates: [keys.certificate],
        })
      ).body["error"],
    ).toBe("sso_url_not_acceptable");
    expect(
      (await call(set, person("erp_admin"), { ...base, metadataXml: "<x/>" })).body["error"],
    ).toBe("metadata_unreadable");
    expect(
      (await call(set, person("erp_admin"), { ...base, metadataXml: metadata, idpEntityId: "x" }))
        .body["error"],
    ).toBe("invalid_request");
    expect(f.audited).toEqual([]);
    expect(f.rows.size).toBe(0);
  });

  it("refuses a role without the grant, an api key naming no person, and no tenant", async () => {
    const f = fixture();
    const get = f.handler("admin.saml_provider.service_provider");
    expect((await call(get, person("ap_clerk"))).body["error"]).toBe("forbidden");
    expect((await call(get, person("erp_admin", "service_account"))).body["error"]).toBe(
      "principal_names_no_person",
    );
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

  it("generates service-provider keys sealed under the secret, rotates and retires the previous one (ADR-0581)", async () => {
    const f = fixture();
    const gen = f.handler("admin.saml_provider.sp_keys.generate");
    expect((await call(gen, person("erp_admin"))).body["error"]).toBe("provider_absent");
    await call(f.handler("admin.saml_provider.set"), person("erp_admin"), {
      metadataXml: metadata,
      allowedEmailDomains: ["example.test"],
    });
    const first = await call(gen, person("erp_admin"));
    expect(first.status).toBe(200);
    expect(f.audited.at(-1)).toMatchObject({
      operation: SAML_SP_KEYS_GENERATED_OPERATION,
      detail: { rotation: false },
    });
    const keysNow = f.rows.get(TENANT)?.spKeys;
    if (keysNow == null) throw new Error("no keys");
    // The private keys are stored sealed, open only under the secret and only for their own use.
    expect(keysNow.spSigningKeySealed).not.toContain("PRIVATE KEY");
    expect(() =>
      openSpPrivateKey(SECRET, TENANT, "signing", keysNow.spSigningKeySealed),
    ).not.toThrow();
    expect(() =>
      openSpPrivateKey(SECRET, TENANT, "encryption", keysNow.spSigningKeySealed),
    ).toThrow();
    // The description shows certificates and never a key.
    expect(JSON.stringify(first.body)).not.toContain(keysNow.spSigningKeySealed);
    expect(first.body["spKeys"]).toMatchObject({ previousEncryption: null });
    const second = await call(gen, person("erp_admin"));
    expect(f.audited.at(-1)).toMatchObject({ detail: { rotation: true } });
    expect((second.body["spKeys"] as Record<string, unknown>)["previousEncryption"]).not.toBeNull();
    const retire = f.handler("admin.saml_provider.sp_keys.retire_previous");
    expect((await call(retire, person("erp_admin"))).status).toBe(200);
    expect(f.audited.at(-1)?.operation).toBe(SAML_SP_KEY_RETIRED_OPERATION);
    expect((await call(retire, person("erp_admin"))).body["error"]).toBe("previous_key_absent");
  });

  it("names a generated certificate within X.509's 64-character common-name bound, and the real generator accepts it", () => {
    for (const use of ["signing", "encryption"] as const) {
      const cn = spKeyCommonName(use, TENANT);
      expect(cn.length).toBeLessThanOrEqual(64);
      expect(() =>
        generateSamlServiceProviderCredential({ commonName: cn, now: NOW, modulusLength: 2048 }),
      ).not.toThrow();
    }
  });

  it("refuses to generate keys with no SAML_SSO_SECRET", async () => {
    const f = fixture({ keySealing: null });
    await call(f.handler("admin.saml_provider.set"), person("erp_admin"), {
      metadataXml: metadata,
      allowedEmailDomains: ["example.test"],
    });
    const res = await call(f.handler("admin.saml_provider.sp_keys.generate"), person("erp_admin"));
    expect(res.status).toBe(503);
    expect(res.body["error"]).toBe("keys_unavailable");
  });

  it("refuses to require encryption before keys exist, and keeps the setting and logout URL across a PUT that omits them", async () => {
    const f = fixture();
    const set = f.handler("admin.saml_provider.set");
    const base = { metadataXml: metadata, allowedEmailDomains: ["example.test"] };
    expect(
      (await call(set, person("erp_admin"), { ...base, requireEncryptedAssertions: true })).body[
        "error"
      ],
    ).toBe("encryption_key_absent");
    await call(set, person("erp_admin"), base);
    await call(f.handler("admin.saml_provider.sp_keys.generate"), person("erp_admin"));
    const on = await call(set, person("erp_admin"), {
      ...base,
      requireEncryptedAssertions: true,
      sloUrl: "https://idp.example.test/slo",
    });
    expect(on.body).toMatchObject({
      requireEncryptedAssertions: true,
      sloUrl: "https://idp.example.test/slo",
    });
    const kept = await call(set, person("erp_admin"), {
      allowedEmailDomains: ["example.test"],
      idpEntityId: "https://idp.example.test/saml",
      ssoUrl: "https://idp.example.test/sso",
      certificates: [keys.certificate],
    });
    expect(kept.body).toMatchObject({
      requireEncryptedAssertions: true,
      sloUrl: "https://idp.example.test/slo",
    });
    expect(
      (await call(set, person("erp_admin"), { ...base, sloUrl: "http://idp.example.test/slo" }))
        .body["error"],
    ).toBe("slo_url_not_acceptable");
  });

  it("reads the logout URL from metadata that declares one", async () => {
    const f = fixture();
    const withSlo = metadata.replace(
      "<md:SingleSignOnService",
      '<md:SingleLogoutService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example.test/slo"/>\n    <md:SingleSignOnService',
    );
    const res = await call(f.handler("admin.saml_provider.set"), person("erp_admin"), {
      metadataXml: withSlo,
      allowedEmailDomains: ["example.test"],
    });
    expect(res.body["sloUrl"]).toBe("https://idp.example.test/slo");
  });

  it("removes a provider, audited, and 404s when there is none", async () => {
    const f = fixture();
    await call(f.handler("admin.saml_provider.set"), person("erp_admin"), {
      metadataXml: metadata,
      allowedEmailDomains: ["example.test"],
    });
    const del = f.handler("admin.saml_provider.remove");
    expect((await call(del, person("erp_admin"))).status).toBe(204);
    expect(f.audited.at(-1)?.operation).toBe(SAML_PROVIDER_REMOVED_OPERATION);
    expect((await call(del, person("erp_admin"))).body["error"]).toBe("provider_absent");
  });

  it("gives every refusal a status", () => {
    for (const r of SAML_ADMIN_REFUSALS)
      expect(SAML_ADMIN_REFUSAL_STATUS[r]).toBeGreaterThanOrEqual(400);
  });
});

function fixtureCtx(): SamlAdminRoutesContext {
  if (!resolved.ok) throw new Error("fixture");
  return {
    sp: resolved.sp,
    providers: {
      get: async () => null,
      put: async () => {
        throw new Error("x");
      },
      remove: async () => false,
      setSpKeys: async () => null,
      retirePreviousEncryptionKey: async () => null,
    },
    keySealing: null,
    principalRoles: () => ({ primaryRole: "erp_admin", secondaryRoles: [] }),
    adminRoles: new Set(["erp_admin"]),
    audit: async () => undefined,
  };
}
