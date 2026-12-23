import { randomBytes } from "node:crypto";
import { inflateRawSync } from "node:zlib";

import { describe, expect, it } from "vitest";

// The throwaway identity provider is test support, exported on its own subpath and not from the index.
import { buildTestResponse, createTestIdpKeys, serializeTestResponse, signTestElement } from "@crossengin/sso/test-support";

import type { RawHttpRequest } from "./http.js";
import { bindingHashOf } from "./oidc-state.js";
import { resolveSamlServiceProvider } from "./saml-env.js";
import {
  SAML_ACS_PATH,
  SAML_SIGNIN_REFUSALS,
  SAML_START_PATH,
  buildSamlLoginInterceptor,
  type SamlLoginRouteContext,
  type SamlSignInRefusal,
} from "./saml-login-route.js";
import type { IssuedSamlRequest, SamlProviderRecord, SamlSubjectLinkOutcome } from "./saml-provider-store.js";

const TENANT = "0190f000-0000-7000-8000-000000000001";
const USER = "0190f000-0000-7000-8000-0000000000a1";
const IDP = "https://idp.example.test/saml";
const NOW = new Date("2026-12-23T12:00:00Z");
const resolved = resolveSamlServiceProvider("https://app.example.test");
if (!resolved.ok) throw new Error("fixture");
const SP = resolved.sp;

const keys = createTestIdpKeys({ notBefore: new Date("2026-01-01T00:00:00Z"), notAfter: new Date("2030-01-01T00:00:00Z") });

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
    ...overrides,
  };
}

function context(w: World, clock: () => Date = () => NOW): SamlLoginRouteContext {
  return {
    sp: SP,
    resolveTenant: async (ref) => (ref === TENANT || ref === "acme" ? { tenantId: TENANT, status: w.tenantStatus } : null),
    tenantBlocksAccess: (status) => status === "deleted",
    providers: {
      get: async (tenantId) => (tenantId === TENANT ? w.provider : null),
      linkedUser: async (_t, _i, nameId) => w.links.get(nameId) ?? null,
      linkSubject: async (_t, _i, nameId, userId): Promise<SamlSubjectLinkOutcome> => {
        for (const [n, u] of w.links) if (u === userId && n !== nameId) return { kind: "user_linked_elsewhere" };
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
    },
    findUserByEmail: async (email) => w.users.get(email) ?? null,
    findUserById: async (id) => [...w.users.values()].find((u) => u.userId === id) ?? null,
    roleFor: async () => w.membership,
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
    },
    clock,
    clockSkewSeconds: 60,
    maxAssertionAgeSeconds: 600,
    onRefusal: (info) => w.refusals.push(info),
  };
}

function req(method: string, url: string): RawHttpRequest {
  return { method, url, headers: {} } as unknown as RawHttpRequest;
}

const enc = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));
const dec = (b: Uint8Array | null): Record<string, unknown> => JSON.parse(new TextDecoder().decode(b ?? new Uint8Array())) as Record<string, unknown>;

async function startFlow(w: World, ctx = context(w)) {
  const binding = randomBytes(32).toString("base64url");
  const handle = buildSamlLoginInterceptor(ctx);
  const res = await handle(req("GET", `${SAML_START_PATH}?tenant=acme&binding_hash=${bindingHashOf(binding)}`), null);
  if (res === null || res.status !== 200) throw new Error(`start failed: ${String(res?.status)}`);
  const url = new URL(String(dec(res.body)["redirectUrl"]));
  const requestId = url.searchParams.get("RelayState") ?? "";
  return { binding, handle, requestId, url };
}

function signedResponse(requestId: string, overrides: Partial<Parameters<typeof buildTestResponse>[0]> = {}): string {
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
    serializeTestResponse(signTestElement(tree, (n) => n.name === "saml:Assertion", keys.privateKey)),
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
    const xml = inflateRawSync(Buffer.from(url.searchParams.get("SAMLRequest") ?? "", "base64")).toString("utf8");
    expect(xml).toContain(`ID="${requestId}"`);
    expect(xml).toContain(`AssertionConsumerServiceURL="https://app.example.test/api/auth/saml/acs/${TENANT}"`);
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
    const res = await buildSamlLoginInterceptor(context(world()))(req("GET", `${SAML_START_PATH}?tenant=acme`), null);
    expect(res?.status).toBe(400);
  });
});

describe("SAML ACS", () => {
  it("signs in an existing member, links the NameID, audits and stamps", async () => {
    const w = world();
    const { binding, handle, requestId } = await startFlow(w);
    const res = await acs(handle, { tenantId: TENANT, samlResponse: signedResponse(requestId), relayState: requestId, binding });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ token: "session-token", tenantId: TENANT, role: "erp_admin" });
    expect(w.links.get("nid-ada")).toBe(USER);
    expect(w.audited).toEqual([{ userId: USER, tenantId: TENANT, roles: ["erp_admin"], idpEntityId: IDP }]);
    expect(w.stamped).toEqual([USER]);
    expect(w.requests.get(requestId)?.consumedAt).not.toBeNull();
  });

  it("refuses a replay of the same response, with the request already consumed", async () => {
    const w = world();
    const { binding, handle, requestId } = await startFlow(w);
    const body = { tenantId: TENANT, samlResponse: signedResponse(requestId), relayState: requestId, binding };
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
    const res = await acs(handle, { tenantId: TENANT, samlResponse: signedResponse(forged), relayState: forged, binding });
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
    expect(w.refusals.at(-1)?.detail).toMatch(/^(in_response_to_mismatch|subject_confirmation_invalid)/);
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
    const xml = Buffer.from(signedResponse(requestId), "base64").toString("utf8").replace("nid-ada", "nid-boss");
    const res = await acs(handle, { tenantId: TENANT, samlResponse: Buffer.from(xml).toString("base64"), relayState: requestId, binding });
    expect(res.status).toBe(401);
    expect(w.refusals.at(-1)?.detail).toMatch(/^digest_mismatch/);
    expect(w.requests.get(requestId)?.consumedAt).toBeNull();
  });

  it("refuses an expired request", async () => {
    const w = world();
    const { binding, handle, requestId } = await startFlow(w);
    const later = buildSamlLoginInterceptor(context(w, () => new Date(NOW.getTime() + 601_000)));
    const res = await acs(later, { tenantId: TENANT, samlResponse: signedResponse(requestId), relayState: requestId, binding });
    expect(res.status).toBe(401);
    expect(w.refusals.at(-1)?.refusal).toBe("request_expired");
    void handle;
  });

  it("refuses a provider reconfigured mid-flight", async () => {
    const w = world();
    const { binding, handle, requestId } = await startFlow(w);
    if (w.provider === null) throw new Error("fixture");
    w.provider = { ...w.provider, ssoUrl: "https://other.example.test/sso" };
    const res = await acs(handle, { tenantId: TENANT, samlResponse: signedResponse(requestId), relayState: requestId, binding });
    expect(w.refusals.at(-1)?.refusal).toBe("provider_changed");
    expect(res.status).toBe(401);
  });

  it("provisions nobody, checks the domain and the membership, and refuses an address that moved accounts", async () => {
    const cases: { w: World; overrides: Partial<Parameters<typeof buildTestResponse>[0]>; refusal: SamlSignInRefusal }[] = [
      { w: world(), overrides: { email: "nobody@example.test" }, refusal: "user_unknown" },
      { w: world(), overrides: { email: "ada@elsewhere.test" }, refusal: "email_domain_not_allowed" },
      { w: world(), overrides: { email: null }, refusal: "email_absent" },
      { w: world({ membership: null }), overrides: {}, refusal: "no_active_membership" },
      {
        w: world({ users: new Map([["ada@example.test", { userId: USER, status: "suspended", sessionEpoch: 1 }]]) }),
        overrides: {},
        refusal: "user_not_active",
      },
      { w: world({ links: new Map([["nid-old", USER]]) }), overrides: { nameId: "nid-new" }, refusal: "subject_conflict" },
    ];
    for (const c of cases) {
      const { binding, handle, requestId } = await startFlow(c.w);
      const res = await acs(handle, { tenantId: TENANT, samlResponse: signedResponse(requestId, c.overrides), relayState: requestId, binding });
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
      },
    };
    const { binding, handle, requestId } = await startFlow(w, failing);
    const res = await acs(handle, { tenantId: TENANT, samlResponse: signedResponse(requestId), relayState: requestId, binding });
    expect(res.status).toBe(503);
    expect(res.body["token"]).toBeUndefined();
  });

  it("refuses a malformed body with 400", async () => {
    const handle = buildSamlLoginInterceptor(context(world()));
    for (const body of [{}, { tenantId: TENANT, samlResponse: "!!", relayState: "_x", binding: "b" }, { extra: 1 }]) {
      expect((await acs(handle, body)).status).toBe(400);
    }
  });

  it("names its refusals once each", () => {
    expect(new Set(SAML_SIGNIN_REFUSALS).size).toBe(SAML_SIGNIN_REFUSALS.length);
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
    const missing = await handle(req("GET", "/v1/auth/saml/metadata/0190f000-0000-7000-8000-0000000000ff"), null);
    expect(missing?.status).toBe(404);
  });

  it("leaves every other path to the next handler", async () => {
    expect(await buildSamlLoginInterceptor(context(world()))(req("GET", "/v1/accounts"), null)).toBeNull();
  });
});
