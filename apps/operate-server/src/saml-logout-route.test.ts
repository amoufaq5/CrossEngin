import { randomBytes, X509Certificate } from "node:crypto";

import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerInput } from "@crossengin/api-gateway-runtime";
import {
  generateSamlServiceProviderCredential,
  readRedirectQuery,
  verifyRedirectSignature,
} from "@crossengin/sso";
import { describe, expect, it } from "vitest";

import { resolveSamlServiceProvider } from "./saml-env.js";
import {
  SAML_LOGOUT_OPERATION,
  buildSamlLogoutRoutes,
  type SamlLogoutRouteContext,
} from "./saml-logout-route.js";
import type { SamlProviderRecord, SamlSubjectSession } from "./saml-provider-store.js";
import { sealSpPrivateKey } from "./saml-sp-keys.js";

const TENANT = "0190f000-0000-7000-8000-000000000001";
const USER = "0190f000-0000-7000-8000-0000000000a1";
const IDP = "https://idp.example.test/saml";
const IDP_SLO = "https://idp.example.test/slo";
const NOW = new Date("2026-12-23T12:00:00Z");
const resolved = resolveSamlServiceProvider("https://app.example.test");
if (!resolved.ok) throw new Error("fixture");
const SP = resolved.sp;
const SECRET = new Uint8Array(randomBytes(32));
const signing = generateSamlServiceProviderCredential({
  commonName: "sp signing",
  now: NOW,
  modulusLength: 2048,
});
const encryption = generateSamlServiceProviderCredential({
  commonName: "sp enc",
  now: NOW,
  modulusLength: 2048,
});

const provider = (over: Partial<SamlProviderRecord> = {}): SamlProviderRecord => ({
  tenantId: TENANT,
  idpEntityId: IDP,
  ssoUrl: "https://idp.example.test/sso",
  certificates: [],
  allowedEmailDomains: ["example.test"],
  enabled: true,
  updatedAt: null,
  updatedBy: null,
  requireEncryptedAssertions: false,
  sloUrl: IDP_SLO,
  spKeys: {
    spSigningCertificate: signing.certificate,
    spSigningKeySealed: sealSpPrivateKey(SECRET, TENANT, "signing", signing.privateKeyPem),
    spEncryptionCertificate: encryption.certificate,
    spEncryptionKeySealed: sealSpPrivateKey(SECRET, TENANT, "encryption", encryption.privateKeyPem),
    spPreviousEncryptionCertificate: null,
    spPreviousEncryptionKeySealed: null,
    spKeysGeneratedAt: null,
  },
  ...over,
});

function fixture(
  opts: {
    provider?: SamlProviderRecord | null;
    subject?: SamlSubjectSession | null;
    keySealing?: Uint8Array | null;
  } = {},
) {
  const ended: string[] = [];
  const loggedOut: unknown[] = [];
  const ctx: SamlLogoutRouteContext = {
    sp: SP,
    providers: {
      get: async () => (opts.provider === undefined ? provider() : opts.provider),
      subjectSession: async () =>
        opts.subject === undefined
          ? { nameId: "nid-ada", nameIdFormat: null, sessionIndex: "s-1" }
          : opts.subject,
    },
    keySealing: opts.keySealing === undefined ? SECRET : opts.keySealing,
    endSessions: async (userId) => {
      ended.push(userId);
      return true;
    },
    audit: {
      succeeded: async () => undefined,
      loggedOut: async (input) => {
        loggedOut.push(input);
      },
    },
    clock: () => NOW,
  };
  const [entry] = buildSamlLogoutRoutes(ctx);
  if (entry === undefined) throw new Error("no route");
  const call = async (principal: ResolvedPrincipal | null) => {
    const out = await entry.handler({
      principal,
      params: {},
      parsedBody: null,
    } as unknown as HandlerInput);
    return {
      status: out.status,
      body: out.kind === "json" ? (out.body as Record<string, unknown>) : {},
    };
  };
  return { entry, call, ended, loggedOut };
}

const person = (kind = "user"): ResolvedPrincipal =>
  ({
    principalId: USER,
    principalKind: kind,
    tenantId: TENANT,
    grantedScopes: ["erp_admin"],
  }) as unknown as ResolvedPrincipal;

describe("POST /v1/account/saml-logout (ADR-0581)", () => {
  it("mounts one route under its operation id", () => {
    expect(fixture().entry.route.operationId).toBe(SAML_LOGOUT_OPERATION);
    expect(fixture().entry.route.method).toBe("POST");
  });

  it("ends the person's sessions and answers a LogoutRequest signed with the tenant's key", async () => {
    const f = fixture();
    const res = await f.call(person());
    expect(res.status).toBe(200);
    expect(res.body["sessionsEnded"]).toBe(true);
    expect(f.ended).toEqual([USER]);
    expect(f.loggedOut).toEqual([
      { userId: USER, tenantId: TENANT, idpEntityId: IDP, initiatedBy: "service_provider" },
    ]);
    const url = String(res.body["redirectUrl"]);
    expect(url.startsWith(`${IDP_SLO}?`)).toBe(true);
    const read = readRedirectQuery(url.slice(url.indexOf("?") + 1));
    if (!read.ok) throw new Error(read.detail);
    expect(read.message.parameter).toBe("SAMLRequest");
    expect(read.message.xml).toContain(">nid-ada<");
    expect(read.message.xml).toContain(">s-1<");
    expect(read.message.xml).toContain(`Destination="${IDP_SLO}"`);
    expect(
      verifyRedirectSignature(read.message, [
        new X509Certificate(Buffer.from(signing.certificate, "base64")),
      ]).ok,
    ).toBe(true);
  });

  it("ends nothing and says why when logout cannot reach the identity provider", async () => {
    const cases: [Parameters<typeof fixture>[0], string][] = [
      [{ provider: null }, "provider_absent"],
      [{ provider: provider({ sloUrl: null }) }, "logout_not_configured"],
      [{ provider: provider({ spKeys: null }) }, "logout_not_configured"],
      [{ keySealing: null }, "keys_unavailable"],
      [{ subject: null }, "not_linked"],
      [{ keySealing: new Uint8Array(randomBytes(32)) }, "key_unopenable"],
    ];
    for (const [opts, reason] of cases) {
      const f = fixture(opts);
      const res = await f.call(person());
      expect([reason, res.status, res.body["redirectUrl"], res.body["reason"]]).toEqual([
        reason,
        200,
        null,
        reason,
      ]);
      expect(f.ended).toEqual([]);
    }
  });

  it("refuses a credential naming no person and no session", async () => {
    expect((await fixture().call(person("service_account"))).body["error"]).toBe(
      "principal_names_no_person",
    );
    expect((await fixture().call(null)).body["error"]).toBe("authentication_required");
  });
});
