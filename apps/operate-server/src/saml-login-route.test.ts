import { randomBytes, X509Certificate } from "node:crypto";
import { inflateRawSync } from "node:zlib";

import { describe, expect, it } from "vitest";

// The throwaway identity provider is test support, exported on its own subpath and not from the index.
import {
  buildTestResponse,
  createTestIdpKeys,
  encryptTestAssertion,
  serializeTestResponse,
  signTestElement,
} from "@crossengin/sso/test-support";
import {
  SAML_STATUS_SUCCESS_URI,
  buildSamlLogoutRequestXml,
  buildSamlLogoutResponseXml,
  buildSignedRedirectUrl,
  generateSamlServiceProviderCredential,
  readRedirectQuery,
  readSamlLogoutResponse,
  verifyRedirectSignature,
} from "@crossengin/sso";

import type { RawHttpRequest } from "./http.js";
import { bindingHashOf } from "./oidc-state.js";
import { resolveSamlServiceProvider } from "./saml-env.js";
import { SamlSpKeyUnopenable, openSpPrivateKey, sealSpPrivateKey } from "./saml-sp-keys.js";
import {
  SAML_ACS_PATH,
  SAML_LOGOUT_ROUTE_REFUSALS,
  SAML_SIGNIN_REFUSALS,
  SAML_START_PATH,
  buildSamlLoginInterceptor,
  type SamlLoginRouteContext,
  type SamlSignInRefusal,
} from "./saml-login-route.js";
import type {
  IssuedSamlRequest,
  SamlProviderRecord,
  SamlSpKeys,
  SamlSubjectLinkOutcome,
} from "./saml-provider-store.js";

const TENANT = "0190f000-0000-7000-8000-000000000001";
const USER = "0190f000-0000-7000-8000-0000000000a1";
const IDP = "https://idp.example.test/saml";
const NOW = new Date("2026-12-23T12:00:00Z");
const resolved = resolveSamlServiceProvider("https://app.example.test");
if (!resolved.ok) throw new Error("fixture");
const SP = resolved.sp;

const keys = createTestIdpKeys({
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2030-01-01T00:00:00Z"),
});
const intruder = createTestIdpKeys({
  notBefore: new Date("2026-01-01T00:00:00Z"),
  notAfter: new Date("2030-01-01T00:00:00Z"),
});

// ADR-0581: the service provider's own credentials, sealed as the admin route seals them.
const SECRET = new Uint8Array(randomBytes(32));
const spSigning = generateSamlServiceProviderCredential({
  commonName: "sp signing",
  now: NOW,
  modulusLength: 2048,
});
const spEncryption = generateSamlServiceProviderCredential({
  commonName: "sp encryption",
  now: NOW,
  modulusLength: 2048,
});
const SP_KEYS: SamlSpKeys = {
  spSigningCertificate: spSigning.certificate,
  spSigningKeySealed: sealSpPrivateKey(SECRET, TENANT, "signing", spSigning.privateKeyPem),
  spEncryptionCertificate: spEncryption.certificate,
  spEncryptionKeySealed: sealSpPrivateKey(SECRET, TENANT, "encryption", spEncryption.privateKeyPem),
  spPreviousEncryptionCertificate: null,
  spPreviousEncryptionKeySealed: null,
  spKeysGeneratedAt: NOW.toISOString(),
};
const IDP_SLO = "https://idp.example.test/slo";

interface World {
  provider: SamlProviderRecord | null;
  requests: Map<string, IssuedSamlRequest & { tenantId: string }>;
  links: Map<string, string>;
  users: Map<string, { userId: string; status: string; sessionEpoch: number }>;
  membership: { primaryRole: string; secondaryRoles: string[] } | null;
  tenantStatus: string;
  refusals: { refusal: SamlSignInRefusal; detail: string }[];
  audited: unknown[];
  stamped: string[];
  minted: number;
  sessions: { nameId: string; nameIdFormat: string | null; sessionIndex: string | null }[];
  ended: string[];
  loggedOut: unknown[];
  logoutRefusals: { refusal: string; detail: string }[];
  keySealing: Uint8Array | null;
}

function world(overrides: Partial<World> = {}): World {
  return {
    provider: {
      tenantId: TENANT,
      idpEntityId: IDP,
      ssoUrl: "https://idp.example.test/sso?x=1",
      certificates: [keys.certificate],
      allowedEmailDomains: ["example.test"],
      enabled: true,
      updatedAt: null,
      updatedBy: null,
      requireEncryptedAssertions: false,
      sloUrl: null,
      spKeys: null,
    },
    requests: new Map(),
    links: new Map(),
    users: new Map([["ada@example.test", { userId: USER, status: "active", sessionEpoch: 2 }]]),
    membership: { primaryRole: "erp_admin", secondaryRoles: [] },
    tenantStatus: "active",
    refusals: [],
    audited: [],
    stamped: [],
    minted: 0,
    sessions: [],
    ended: [],
    loggedOut: [],
    logoutRefusals: [],
    keySealing: SECRET,
    ...overrides,
  };
}

function context(w: World, clock: () => Date = () => NOW): SamlLoginRouteContext {
  return {
    sp: SP,
    resolveTenant: async (ref) =>
      ref === TENANT || ref === "acme" ? { tenantId: TENANT, status: w.tenantStatus } : null,
    tenantBlocksAccess: (status) => status === "deleted",
    providers: {
      get: async (tenantId) => (tenantId === TENANT ? w.provider : null),
      linkedUser: async (_t, _i, nameId) => w.links.get(nameId) ?? null,
      linkSubject: async (_t, _i, nameId, userId): Promise<SamlSubjectLinkOutcome> => {
        for (const [n, u] of w.links)
          if (u === userId && n !== nameId) return { kind: "user_linked_elsewhere" };
        w.links.set(nameId, userId);
        return { kind: "linked", userId };
      },
      recordRequest: async (input) => {
        w.requests.set(input.requestId, {
          tenantId: input.tenantId,
          bindingHash: input.bindingHash,
          providerFingerprint: input.providerFingerprint,
          expiresAt: input.expiresAt.toISOString(),
          consumedAt: null,
        });
      },
      issuedRequest: async (tenantId, requestId) => {
        const r = w.requests.get(requestId);
        return r === undefined || r.tenantId !== tenantId ? null : r;
      },
      consumeRequest: async (tenantId, requestId) => {
        const r = w.requests.get(requestId);
        if (r === undefined || r.tenantId !== tenantId || r.consumedAt !== null) return false;
        w.requests.set(requestId, { ...r, consumedAt: clock().toISOString() });
        return true;
      },
      recordSubjectSession: async (input) => {
        w.sessions.push({
          nameId: input.nameId,
          nameIdFormat: input.nameIdFormat,
          sessionIndex: input.sessionIndex,
        });
      },
    },
    keySealing: w.keySealing,
    endSessions: async (userId) => {
      w.ended.push(userId);
      return true;
    },
    findUserByEmail: async (email) => w.users.get(email) ?? null,
    findUserById: async (id) => [...w.users.values()].find((u) => u.userId === id) ?? null,
    roleFor: async () => w.membership,
    platformAuthorityRoles: new Set(["platform_admin", "deletion_verifier"]),
    mint: () => {
      w.minted += 1;
      return { token: "session-token", expiresAt: "2026-12-23T13:00:00.000Z" };
    },
    onSuccess: async (userId) => {
      w.stamped.push(userId);
    },
    audit: {
      succeeded: async (input) => {
        w.audited.push(input);
      },
      loggedOut: async (input) => {
        w.loggedOut.push(input);
      },
    },
    clock,
    clockSkewSeconds: 60,
    maxAssertionAgeSeconds: 600,
    onRefusal: (info) => w.refusals.push(info),
    onLogoutRefusal: (info) => w.logoutRefusals.push(info),
  };
}

/** A world whose provider has service-provider keys and a logout URL. */
function keyedWorld(
  overrides: Partial<World> = {},
  provider: Partial<SamlProviderRecord> = {},
): World {
  const w = world(overrides);
  if (w.provider === null) throw new Error("fixture");
  w.provider = { ...w.provider, spKeys: SP_KEYS, sloUrl: IDP_SLO, ...provider };
  return w;
}

function req(method: string, url: string): RawHttpRequest {
  return { method, url, headers: {} } as unknown as RawHttpRequest;
}

const enc = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));
const dec = (b: Uint8Array | null): Record<string, unknown> =>
  JSON.parse(new TextDecoder().decode(b ?? new Uint8Array())) as Record<string, unknown>;

async function startFlow(w: World, ctx = context(w)) {
  const binding = randomBytes(32).toString("base64url");
  const handle = buildSamlLoginInterceptor(ctx);
  const res = await handle(
    req("GET", `${SAML_START_PATH}?tenant=acme&binding_hash=${bindingHashOf(binding)}`),
    null,
  );
  if (res === null || res.status !== 200) throw new Error(`start failed: ${String(res?.status)}`);
  const url = new URL(String(dec(res.body)["redirectUrl"]));
  const requestId = url.searchParams.get("RelayState") ?? "";
  return { binding, handle, requestId, url };
}

function signedResponse(
  requestId: string,
  overrides: Partial<Parameters<typeof buildTestResponse>[0]> = {},
): string {
  const tree = buildTestResponse({
    idpEntityId: IDP,
    spEntityId: SP.entityIdFor(TENANT),
    acsUrl: SP.acsUrlFor(TENANT),
    requestId,
    nameId: "nid-ada",
    email: "Ada@Example.test",
    now: NOW,
    ...overrides,
  });
  return Buffer.from(
    serializeTestResponse(
      signTestElement(tree, (n) => n.name === "saml:Assertion", keys.privateKey),
    ),
    "utf8",
  ).toString("base64");
}

async function acs(
  handle: ReturnType<typeof buildSamlLoginInterceptor>,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await handle(req("POST", SAML_ACS_PATH), enc(body));
  if (res === null) throw new Error("not handled");
  return { status: res.status, body: dec(res.body) };
}

describe("SAML start", () => {
  it("records a request and redirects to the IdP with the AuthnRequest deflated in", async () => {
    const w = world();
    const { requestId, url } = await startFlow(w);
    expect(url.origin + url.pathname).toBe("https://idp.example.test/sso");
    expect(url.searchParams.get("x")).toBe("1");
    expect(requestId).toMatch(/^_[0-9a-f]{40}$/);
    expect(w.requests.has(requestId)).toBe(true);
    const xml = inflateRawSync(
      Buffer.from(url.searchParams.get("SAMLRequest") ?? "", "base64"),
    ).toString("utf8");
    expect(xml).toContain(`ID="${requestId}"`);
    expect(xml).toContain(
      `AssertionConsumerServiceURL="https://app.example.test/api/auth/saml/acs/${TENANT}"`,
    );
  });

  it("answers one 404 for an unknown workspace, a deleted one and one with no enabled provider", async () => {
    const bindingHash = bindingHashOf(randomBytes(32).toString("base64url"));
    const bodies = new Set<string>();
    const cases: [World, string][] = [
      [world(), "nope"],
      [world({ tenantStatus: "deleted" }), "acme"],
      [world({ provider: null }), "acme"],
    ];
    for (const [w, ref] of cases) {
      const res = await buildSamlLoginInterceptor(context(w))(
        req("GET", `${SAML_START_PATH}?tenant=${ref}&binding_hash=${bindingHash}`),
        null,
      );
      expect(res?.status).toBe(404);
      bodies.add(new TextDecoder().decode(res?.body ?? new Uint8Array()));
    }
    expect(bodies.size).toBe(1);
  });

  it("refuses a malformed start", async () => {
    const res = await buildSamlLoginInterceptor(context(world()))(
      req("GET", `${SAML_START_PATH}?tenant=acme`),
      null,
    );
    expect(res?.status).toBe(400);
  });
});

describe("SAML ACS", () => {
  it("signs in an existing member, links the NameID, audits and stamps", async () => {
    const w = world();
    const { binding, handle, requestId } = await startFlow(w);
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: signedResponse(requestId),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ token: "session-token", tenantId: TENANT, role: "erp_admin" });
    expect(w.links.get("nid-ada")).toBe(USER);
    expect(w.audited).toEqual([
      { userId: USER, tenantId: TENANT, roles: ["erp_admin"], idpEntityId: IDP },
    ]);
    expect(w.stamped).toEqual([USER]);
    expect(w.requests.get(requestId)?.consumedAt).not.toBeNull();
  });

  it("refuses a replay of the same response, with the request already consumed", async () => {
    const w = world();
    const { binding, handle, requestId } = await startFlow(w);
    const body = {
      tenantId: TENANT,
      samlResponse: signedResponse(requestId),
      relayState: requestId,
      binding,
    };
    expect((await acs(handle, body)).status).toBe(200);
    const again = await acs(handle, body);
    expect(again.status).toBe(401);
    expect(w.refusals.at(-1)?.refusal).toBe("request_used");
    expect(w.minted).toBe(1);
  });

  it("refuses a response answering a request this server never issued", async () => {
    const w = world();
    const { binding, handle } = await startFlow(w);
    const forged = `_${"f".repeat(40)}`;
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: signedResponse(forged),
      relayState: forged,
      binding,
    });
    expect(res.status).toBe(401);
    expect(w.refusals.at(-1)?.refusal).toBe("request_unknown");
  });

  it("refuses a response whose InResponseTo names a different request than the relay state", async () => {
    const w = world();
    const first = await startFlow(w);
    const second = await startFlow(w, context(w));
    const res = await acs(first.handle, {
      tenantId: TENANT,
      samlResponse: signedResponse(second.requestId),
      relayState: first.requestId,
      binding: first.binding,
    });
    expect(res.status).toBe(401);
    expect(w.refusals.at(-1)).toMatchObject({ refusal: "response_refused" });
    expect(w.refusals.at(-1)?.detail).toMatch(
      /^(in_response_to_mismatch|subject_confirmation_invalid)/,
    );
    // A refused response does not spend the request.
    expect(w.requests.get(first.requestId)?.consumedAt).toBeNull();
  });

  it("refuses another browser's binding (login CSRF)", async () => {
    const w = world();
    const { handle, requestId } = await startFlow(w);
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: signedResponse(requestId),
      relayState: requestId,
      binding: randomBytes(32).toString("base64url"),
    });
    expect(res.status).toBe(401);
    expect(w.refusals.at(-1)?.refusal).toBe("binding_mismatch");
  });

  it("refuses a tampered response without consuming the request", async () => {
    const w = world();
    const { binding, handle, requestId } = await startFlow(w);
    const xml = Buffer.from(signedResponse(requestId), "base64")
      .toString("utf8")
      .replace("nid-ada", "nid-boss");
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: Buffer.from(xml).toString("base64"),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(401);
    expect(w.refusals.at(-1)?.detail).toMatch(/^digest_mismatch/);
    expect(w.requests.get(requestId)?.consumedAt).toBeNull();
  });

  it("refuses an expired request", async () => {
    const w = world();
    const { binding, handle, requestId } = await startFlow(w);
    const later = buildSamlLoginInterceptor(context(w, () => new Date(NOW.getTime() + 601_000)));
    const res = await acs(later, {
      tenantId: TENANT,
      samlResponse: signedResponse(requestId),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(401);
    expect(w.refusals.at(-1)?.refusal).toBe("request_expired");
    void handle;
  });

  it("refuses a provider reconfigured mid-flight", async () => {
    const w = world();
    const { binding, handle, requestId } = await startFlow(w);
    if (w.provider === null) throw new Error("fixture");
    w.provider = { ...w.provider, ssoUrl: "https://other.example.test/sso" };
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: signedResponse(requestId),
      relayState: requestId,
      binding,
    });
    expect(w.refusals.at(-1)?.refusal).toBe("provider_changed");
    expect(res.status).toBe(401);
  });

  it("provisions nobody, checks the domain and the membership, and refuses an address that moved accounts", async () => {
    const cases: {
      w: World;
      overrides: Partial<Parameters<typeof buildTestResponse>[0]>;
      refusal: SamlSignInRefusal;
    }[] = [
      { w: world(), overrides: { email: "nobody@example.test" }, refusal: "user_unknown" },
      {
        w: world(),
        overrides: { email: "ada@elsewhere.test" },
        refusal: "email_domain_not_allowed",
      },
      { w: world(), overrides: { email: null }, refusal: "email_absent" },
      { w: world({ membership: null }), overrides: {}, refusal: "no_active_membership" },
      {
        w: world({
          users: new Map([
            ["ada@example.test", { userId: USER, status: "suspended", sessionEpoch: 1 }],
          ]),
        }),
        overrides: {},
        refusal: "user_not_active",
      },
      {
        w: world({ links: new Map([["nid-old", USER]]) }),
        overrides: { nameId: "nid-new" },
        refusal: "subject_conflict",
      },
    ];
    for (const c of cases) {
      const { binding, handle, requestId } = await startFlow(c.w);
      const res = await acs(handle, {
        tenantId: TENANT,
        samlResponse: signedResponse(requestId, c.overrides),
        relayState: requestId,
        binding,
      });
      expect([c.refusal, res.status]).toEqual([c.refusal, 401]);
      expect(c.w.refusals.at(-1)?.refusal).toBe(c.refusal);
      expect(c.w.audited).toEqual([]);
    }
  });

  it("answers 503 and not a session when the sign-in cannot be recorded", async () => {
    const w = world();
    const ctx = context(w);
    const failing: SamlLoginRouteContext = {
      ...ctx,
      audit: {
        succeeded: async () => {
          throw new Error("audit down");
        },
        loggedOut: async () => undefined,
      },
    };
    const { binding, handle, requestId } = await startFlow(w, failing);
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: signedResponse(requestId),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(503);
    expect(res.body["token"]).toBeUndefined();
  });

  it("refuses a malformed body with 400", async () => {
    const handle = buildSamlLoginInterceptor(context(world()));
    for (const body of [
      {},
      { tenantId: TENANT, samlResponse: "!!", relayState: "_x", binding: "b" },
      { extra: 1 },
    ]) {
      expect((await acs(handle, body)).status).toBe(400);
    }
  });

  it("names its refusals once each", () => {
    expect(new Set(SAML_SIGNIN_REFUSALS).size).toBe(SAML_SIGNIN_REFUSALS.length);
    expect(new Set(SAML_LOGOUT_ROUTE_REFUSALS).size).toBe(SAML_LOGOUT_ROUTE_REFUSALS.length);
  });

  it("records the NameID format and session index a sign-in asserted, for a later logout", async () => {
    const w = world();
    const { binding, handle, requestId } = await startFlow(w);
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: signedResponse(requestId),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(200);
    expect(w.sessions).toHaveLength(1);
    expect(w.sessions[0]?.nameId).toBe("nid-ada");
  });
});

/** The IdP's usual shape: sign the assertion, then encrypt it to the SP's encryption certificate. */
function encryptedResponse(
  requestId: string,
  certificate = SP_KEYS.spEncryptionCertificate,
): string {
  const tree = buildTestResponse({
    idpEntityId: IDP,
    spEntityId: SP.entityIdFor(TENANT),
    acsUrl: SP.acsUrlFor(TENANT),
    requestId,
    nameId: "nid-ada",
    email: "Ada@Example.test",
    now: NOW,
  });
  const signed = signTestElement(tree, (n) => n.name === "saml:Assertion", keys.privateKey);
  return Buffer.from(
    serializeTestResponse(encryptTestAssertion(signed, certificate)),
    "utf8",
  ).toString("base64");
}

describe("SAML ACS — encrypted assertions (ADR-0581)", () => {
  it("decrypts an assertion encrypted to the tenant's key and signs the person in", async () => {
    const w = keyedWorld();
    const { binding, handle, requestId } = await startFlow(w);
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: encryptedResponse(requestId),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ token: "session-token", tenantId: TENANT });
  });

  it("decrypts with the previous key after a rotation", async () => {
    const fresh = generateSamlServiceProviderCredential({
      commonName: "sp encryption 2",
      now: NOW,
      modulusLength: 2048,
    });
    const w = keyedWorld(
      {},
      {
        spKeys: {
          ...SP_KEYS,
          spEncryptionCertificate: fresh.certificate,
          spEncryptionKeySealed: sealSpPrivateKey(
            SECRET,
            TENANT,
            "encryption",
            fresh.privateKeyPem,
          ),
          spPreviousEncryptionCertificate: SP_KEYS.spEncryptionCertificate,
          spPreviousEncryptionKeySealed: SP_KEYS.spEncryptionKeySealed,
        },
      },
    );
    const { binding, handle, requestId } = await startFlow(w);
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: encryptedResponse(requestId),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(200);
  });

  it("refuses an unencrypted assertion when the workspace requires encryption", async () => {
    const w = keyedWorld({}, { requireEncryptedAssertions: true });
    const { binding, handle, requestId } = await startFlow(w);
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: signedResponse(requestId),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(401);
    expect(w.refusals.at(-1)?.detail).toMatch(/^assertion_not_encrypted/);
    expect(w.requests.get(requestId)?.consumedAt).toBeNull();
  });

  it("refuses an encrypted assertion when the deployment holds no SAML_SSO_SECRET", async () => {
    const w = keyedWorld({ keySealing: null });
    const { binding, handle, requestId } = await startFlow(w);
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: encryptedResponse(requestId),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(401);
    expect(w.refusals.at(-1)?.detail).toMatch(/^assertion_encrypted/);
  });

  it("refuses an assertion encrypted to someone else's key", async () => {
    const other = generateSamlServiceProviderCredential({
      commonName: "elsewhere",
      now: NOW,
      modulusLength: 2048,
    });
    const w = keyedWorld();
    const { binding, handle, requestId } = await startFlow(w);
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: encryptedResponse(requestId, other.certificate),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(401);
    expect(w.refusals.at(-1)?.detail).toMatch(/^decryption_failed/);
  });

  it("does not open a key sealed under a different secret, and reports it", async () => {
    const errors: unknown[] = [];
    const w = keyedWorld({ keySealing: new Uint8Array(randomBytes(32)) });
    const ctx = { ...context(w), onError: (err: unknown) => errors.push(err) };
    const { binding, handle, requestId } = await startFlow(w, ctx);
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: encryptedResponse(requestId),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(401);
    expect(errors.some((e) => e instanceof Error && e.name === "SamlSpKeyUnopenable")).toBe(true);
  });
});

const sloQueryOf = (url: string): string => url.slice(url.indexOf("?") + 1);

function idpLogoutRequest(
  overrides: { key?: typeof keys.privateKey; nameId?: string; destination?: string } = {},
): string {
  const xml = buildSamlLogoutRequestXml({
    requestId: `_${"d".repeat(40)}`,
    issueInstant: NOW,
    issuer: IDP,
    destination: overrides.destination ?? SP.sloUrlFor(TENANT),
    nameId: overrides.nameId ?? "nid-ada",
    nameIdFormat: null,
    sessionIndex: "sess-1",
  });
  return sloQueryOf(
    buildSignedRedirectUrl({
      endpoint: IDP_SLO,
      parameter: "SAMLRequest",
      xml,
      relayState: "relay-1",
      signingKey: overrides.key ?? keys.privateKey,
    }),
  );
}

describe("SAML single logout (ADR-0581)", () => {
  const slo = (query: string) => `/v1/auth/saml/slo/${TENANT}?${query}`;

  it("ends the person's sessions on an IdP LogoutRequest and answers a signed LogoutResponse", async () => {
    const w = keyedWorld({ links: new Map([["nid-ada", USER]]) });
    const res = await buildSamlLoginInterceptor(context(w))(
      req("GET", slo(idpLogoutRequest())),
      null,
    );
    expect(res?.status).toBe(200);
    const body = dec(res?.body ?? null);
    expect(body).toMatchObject({ kind: "logout_request", sessionsEnded: true });
    expect(w.ended).toEqual([USER]);
    expect(w.loggedOut).toEqual([
      { userId: USER, tenantId: TENANT, idpEntityId: IDP, initiatedBy: "identity_provider" },
    ]);
    const redirectUrl = String(body["redirectUrl"]);
    expect(redirectUrl.startsWith(`${IDP_SLO}?`)).toBe(true);
    const read = readRedirectQuery(sloQueryOf(redirectUrl));
    if (!read.ok) throw new Error(read.detail);
    expect(read.message.relayState).toBe("relay-1");
    const spCert = new X509Certificate(Buffer.from(SP_KEYS.spSigningCertificate, "base64"));
    expect(verifyRedirectSignature(read.message, [spCert]).ok).toBe(true);
    const response = readSamlLogoutResponse(read.message.xml, {
      idpEntityId: SP.entityIdFor(TENANT),
      destination: IDP_SLO,
      now: NOW,
      clockSkewSeconds: 60,
      maxMessageAgeSeconds: 600,
      inResponseToPattern: /^_d{40}$/,
    });
    expect(response).toMatchObject({ ok: true, success: true });
  });

  it("answers Success and ends nothing for a NameID linked to nobody here", async () => {
    const w = keyedWorld();
    const res = await buildSamlLoginInterceptor(context(w))(
      req("GET", slo(idpLogoutRequest({ nameId: "nid-stranger" }))),
      null,
    );
    expect(res?.status).toBe(200);
    expect(dec(res?.body ?? null)).toMatchObject({ kind: "logout_request", sessionsEnded: false });
    expect(w.ended).toEqual([]);
  });

  it("refuses a LogoutRequest signed by another key, unsigned, or for another destination, ending nothing", async () => {
    const unsigned = buildSamlLogoutRequestXml({
      requestId: `_${"e".repeat(40)}`,
      issueInstant: NOW,
      issuer: IDP,
      destination: SP.sloUrlFor(TENANT),
      nameId: "nid-ada",
      nameIdFormat: null,
      sessionIndex: null,
    });
    const { deflateRawSync } = await import("node:zlib");
    const unsignedQuery = `SAMLRequest=${encodeURIComponent(deflateRawSync(Buffer.from(unsigned)).toString("base64"))}`;
    for (const query of [
      idpLogoutRequest({ key: intruder.privateKey }),
      unsignedQuery,
      idpLogoutRequest({ destination: SP.sloUrlFor("0190f000-0000-7000-8000-0000000000ff") }),
    ]) {
      const w = keyedWorld({ links: new Map([["nid-ada", USER]]) });
      const res = await buildSamlLoginInterceptor(context(w))(req("GET", slo(query)), null);
      expect(res?.status).toBe(401);
      expect(w.ended).toEqual([]);
      expect(w.logoutRefusals.at(-1)?.refusal).toBe("message_refused");
    }
  });

  it("reports an IdP's LogoutResponse to a logout this server started", async () => {
    const w = keyedWorld();
    const xml = buildSamlLogoutResponseXml({
      responseId: `_${"f".repeat(40)}`,
      issueInstant: NOW,
      issuer: IDP,
      destination: SP.sloUrlFor(TENANT),
      inResponseTo: `_${"a".repeat(40)}`,
      statusCode: SAML_STATUS_SUCCESS_URI,
    });
    const query = sloQueryOf(
      buildSignedRedirectUrl({
        endpoint: IDP_SLO,
        parameter: "SAMLResponse",
        xml,
        relayState: null,
        signingKey: keys.privateKey,
      }),
    );
    const res = await buildSamlLoginInterceptor(context(w))(req("GET", slo(query)), null);
    expect(res?.status).toBe(200);
    expect(dec(res?.body ?? null)).toMatchObject({ kind: "logout_response", completed: true });
  });

  it("answers one 404 when the workspace has no keys, no logout URL or the deployment no secret", async () => {
    for (const w of [world(), keyedWorld({}, { sloUrl: null }), keyedWorld({ keySealing: null })]) {
      const res = await buildSamlLoginInterceptor(context(w))(
        req("GET", slo(idpLogoutRequest())),
        null,
      );
      expect(res?.status).toBe(404);
    }
  });

  it("refuses anything but GET", async () => {
    const res = await buildSamlLoginInterceptor(context(keyedWorld()))(
      req("POST", `/v1/auth/saml/slo/${TENANT}`),
      null,
    );
    expect(res?.status).toBe(405);
  });
});

describe("SAML security review (ADR-0589)", () => {
  it("FIXED: refuses a sign-in whose session would carry a platform authority, linking nobody and minting nothing", async () => {
    // Whoever holds --saml-admin-role (a tenant's own erp_admin by default) points the tenant at an
    // identity provider they control and names any domain as allowed, so the provider can assert any
    // member's address. Before the fix a member whose membership in this tenant carried a platform
    // role — the operator's, in the operator's own tenant — was signed in with it: tenant
    // administration became tenant provisioning and deletion.
    const memberships = [
      { primaryRole: "erp_admin", secondaryRoles: ["platform_admin"] },
      { primaryRole: "platform_admin", secondaryRoles: ["erp_admin"] },
      { primaryRole: "erp_viewer", secondaryRoles: ["deletion_verifier"] },
    ];
    for (const membership of memberships) {
      const w = world({ membership });
      const { binding, handle, requestId } = await startFlow(w);
      const res = await acs(handle, {
        tenantId: TENANT,
        samlResponse: signedResponse(requestId),
        relayState: requestId,
        binding,
      });
      expect(res.status).toBe(401);
      expect(res.body["token"]).toBeUndefined();
      expect(w.refusals.at(-1)?.refusal).toBe("platform_authority_not_federated");
      expect(w.links.size).toBe(0);
      expect(w.minted).toBe(0);
      expect(w.audited).toEqual([]);
      expect(w.sessions).toEqual([]);
    }
    // The control: the same flow for a member with tenant roles only signs in.
    const ordinary = world({
      membership: { primaryRole: "erp_admin", secondaryRoles: ["hr_manager"] },
    });
    const flow = await startFlow(ordinary);
    const ok = await acs(flow.handle, {
      tenantId: TENANT,
      samlResponse: signedResponse(flow.requestId),
      relayState: flow.requestId,
      binding: flow.binding,
    });
    expect(ok.status).toBe(200);
  });

  it("refuses an already-linked NameID too, once the member holds a platform authority", async () => {
    const w = world({
      links: new Map([["nid-ada", USER]]),
      membership: { primaryRole: "erp_admin", secondaryRoles: ["platform_admin"] },
    });
    const { binding, handle, requestId } = await startFlow(w);
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: signedResponse(requestId),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(401);
    expect(w.refusals.at(-1)?.refusal).toBe("platform_authority_not_federated");
  });

  it("answers every ACS refusal with one body that quotes nothing from the posted document", async () => {
    const w = world();
    const { binding, handle, requestId } = await startFlow(w);
    const res = await acs(handle, {
      tenantId: TENANT,
      samlResponse: signedResponse(requestId, { idpEntityId: "https://evil.example/<script>" }),
      relayState: requestId,
      binding,
    });
    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).not.toContain("evil");
    expect(w.refusals.at(-1)?.refusal).toBe("response_refused");
  });

  it("echoes a LogoutRequest's RelayState only into a redirect to the configured logout URL (no open redirect)", async () => {
    const w = keyedWorld({ links: new Map([["nid-ada", USER]]) });
    const xml = buildSamlLogoutRequestXml({
      requestId: `_${"d".repeat(40)}`,
      issueInstant: NOW,
      issuer: IDP,
      destination: SP.sloUrlFor(TENANT),
      nameId: "nid-ada",
      nameIdFormat: null,
      sessionIndex: null,
    });
    const query = sloQueryOf(
      buildSignedRedirectUrl({
        endpoint: IDP_SLO,
        parameter: "SAMLRequest",
        xml,
        relayState: "https://evil.example/x",
        signingKey: keys.privateKey,
      }),
    );
    const res = await buildSamlLoginInterceptor(context(w))(
      req("GET", `/v1/auth/saml/slo/${TENANT}?${query}`),
      null,
    );
    expect(res?.status).toBe(200);
    const url = new URL(String(dec(res?.body ?? null)["redirectUrl"]));
    expect(url.origin + url.pathname).toBe(IDP_SLO);
    expect(url.searchParams.get("RelayState")).toBe("https://evil.example/x");
  });

  it("refuses a LogoutRequest carried with its signature moved to a different SigAlg or a re-ordered, re-encoded query", async () => {
    const w = keyedWorld({ links: new Map([["nid-ada", USER]]) });
    const query = idpLogoutRequest();
    const downgraded = query.replace(
      /SigAlg=[^&]+/,
      `SigAlg=${encodeURIComponent("http://www.w3.org/2000/09/xmldsig#rsa-sha1")}`,
    );
    const withoutRelay = query.replace(/&RelayState=[^&]+/, "");
    for (const q of [downgraded, withoutRelay]) {
      const res = await buildSamlLoginInterceptor(context(w))(
        req("GET", `/v1/auth/saml/slo/${TENANT}?${q}`),
        null,
      );
      expect(res?.status).toBe(401);
    }
    expect(w.ended).toEqual([]);
  });
});

describe("SAML security review (ADR-0589): logout bounds and sealed keys", () => {
  it("refuses a captured LogoutRequest replayed after its ten-minute window, ending nothing", async () => {
    const w = keyedWorld({ links: new Map([["nid-ada", USER]]) });
    const query = idpLogoutRequest();
    const later = () => new Date(NOW.getTime() + 11 * 60_000);
    const res = await buildSamlLoginInterceptor(context(w, later))(
      req("GET", `/v1/auth/saml/slo/${TENANT}?${query}`),
      null,
    );
    expect(res?.status).toBe(401);
    expect(w.ended).toEqual([]);
    expect(w.logoutRefusals.at(-1)?.detail).toMatch(/^(message_too_old|expired):/);
  });

  it("does not open a tenant's sealed key as another tenant's, nor under the other use", () => {
    const other = "0190f000-0000-7000-8000-0000000000ff";
    expect(() => openSpPrivateKey(SECRET, other, "signing", SP_KEYS.spSigningKeySealed)).toThrow(
      SamlSpKeyUnopenable,
    );
    expect(() =>
      openSpPrivateKey(SECRET, TENANT, "encryption", SP_KEYS.spSigningKeySealed),
    ).toThrow(SamlSpKeyUnopenable);
    let message = "";
    try {
      openSpPrivateKey(
        new Uint8Array(randomBytes(32)),
        TENANT,
        "signing",
        SP_KEYS.spSigningKeySealed,
      );
    } catch (err) {
      message = (err as Error).message;
    }
    // The refusal names the remedy and never the sealed value or the key.
    expect(message).toContain("SAML_SSO_SECRET");
    expect(message).not.toContain(SP_KEYS.spSigningKeySealed.slice(0, 16));
    expect(message).not.toContain("PRIVATE KEY");
  });
});

describe("SAML metadata", () => {
  it("serves SP metadata for an existing tenant and one 404 otherwise", async () => {
    const handle = buildSamlLoginInterceptor(context(world({ provider: null })));
    const ok = await handle(req("GET", `/v1/auth/saml/metadata/${TENANT}`), null);
    expect(ok?.status).toBe(200);
    const xml = new TextDecoder().decode(ok?.body ?? new Uint8Array());
    expect(xml).toContain(`entityID="https://app.example.test/api/auth/saml/metadata/${TENANT}"`);
    expect(xml).toContain(`Location="https://app.example.test/api/auth/saml/acs/${TENANT}"`);
    const missing = await handle(
      req("GET", "/v1/auth/saml/metadata/0190f000-0000-7000-8000-0000000000ff"),
      null,
    );
    expect(missing?.status).toBe(404);
  });

  it("publishes the signing and encryption certificates and the logout service when the workspace has keys", async () => {
    const handle = buildSamlLoginInterceptor(context(keyedWorld()));
    const ok = await handle(req("GET", `/v1/auth/saml/metadata/${TENANT}`), null);
    const xml = new TextDecoder().decode(ok?.body ?? new Uint8Array());
    expect(xml).toContain('use="signing"');
    expect(xml).toContain('use="encryption"');
    expect(xml).toContain(`Location="https://app.example.test/api/auth/saml/slo/${TENANT}"`);
    expect(xml).toContain(SP_KEYS.spEncryptionCertificate);
    // Without the secret, nothing can sign a logout answer, so no logout service is offered.
    const unsealed = await buildSamlLoginInterceptor(context(keyedWorld({ keySealing: null })))(
      req("GET", `/v1/auth/saml/metadata/${TENANT}`),
      null,
    );
    expect(new TextDecoder().decode(unsealed?.body ?? new Uint8Array())).not.toContain(
      "SingleLogoutService",
    );
  });

  it("leaves every other path to the next handler", async () => {
    expect(
      await buildSamlLoginInterceptor(context(world()))(req("GET", "/v1/accounts"), null),
    ).toBeNull();
  });
});
