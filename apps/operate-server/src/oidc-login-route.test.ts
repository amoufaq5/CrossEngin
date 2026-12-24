import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

import type { Jwks } from "@crossengin/sso";
import { describe, expect, it } from "vitest";

import type { RawHttpRequest } from "./http.js";
import { OidcProviderUnavailable, OidcTokenRefused, type OidcDiscovery } from "./oidc-client.js";
import {
  OIDC_CALLBACK_PATH,
  OIDC_SIGNIN_REFUSALS,
  OIDC_START_PATH,
  buildOidcLoginInterceptor,
  type OidcLoginRouteContext,
  type OidcSignInRefusal,
} from "./oidc-login-route.js";
import type { OidcProviderRecord, SubjectLinkOutcome } from "./oidc-provider-store.js";
import { sealClientSecret } from "./oidc-provider-secret.js";
import { bindingHashOf } from "./oidc-state.js";

const SECRET = new TextEncoder().encode("oidc-sso-secret-for-tests-0123456789abcdefXYZ");
const TENANT = "0190f000-0000-7000-8000-000000000001";
const OTHER_TENANT = "0190f000-0000-7000-8000-000000000002";
const USER = "0190f000-0000-7000-8000-0000000000a1";
const ISSUER = "https://idp.example.test";
const CLIENT = "erp-client";
const REDIRECT = "https://app.example.test/api/auth/oidc/callback";
const NOW = new Date("2026-12-12T12:00:00Z");

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const JWKS: Jwks = {
  keys: [
    { ...(rsa.publicKey.export({ format: "jwk" }) as object), kid: "k1", use: "sig", alg: "RS256" },
  ],
};
const DISCOVERY: OidcDiscovery = {
  issuer: ISSUER,
  authorizationEndpoint: `${ISSUER}/authorize`,
  tokenEndpoint: `${ISSUER}/token`,
  jwksUri: `${ISSUER}/jwks`,
  tokenEndpointAuthMethods: null,
};

const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");
function idToken(claims: Record<string, unknown>): string {
  const h = b64({ alg: "RS256", kid: "k1" });
  const p = b64(claims);
  return `${h}.${p}.${sign("sha256", Buffer.from(`${h}.${p}`), rsa.privateKey).toString("base64url")}`;
}

interface World {
  provider: OidcProviderRecord | null;
  links: Map<string, string>;
  users: Map<string, { userId: string; status: string; sessionEpoch: number; email: string }>;
  memberships: Map<string, { primaryRole: string; secondaryRoles: string[] }>;
  tenantStatus: string;
  claims: (nonce: string) => Record<string, unknown>;
  exchange: (input: {
    code: string;
    codeVerifier: string;
    clientSecret: string | null;
    redirectUri: string;
  }) => void;
  refusals: { refusal: OidcSignInRefusal; detail: string }[];
  audited: unknown[];
  stamped: string[];
  exchanges: number;
}

function world(overrides: Partial<World> = {}): World {
  return {
    provider: {
      tenantId: TENANT,
      issuer: ISSUER,
      clientId: CLIENT,
      clientSecretSealed: sealClientSecret(SECRET, TENANT, "s3cret-value"),
      allowedEmailDomains: ["example.test"],
      scopes: ["openid", "email", "profile"],
      enabled: true,
      updatedAt: null,
      updatedBy: null,
    },
    links: new Map(),
    users: new Map([
      [
        "ada@example.test",
        { userId: USER, status: "active", sessionEpoch: 3, email: "ada@example.test" },
      ],
    ]),
    memberships: new Map([
      [`${TENANT}:${USER}`, { primaryRole: "erp_admin", secondaryRoles: ["hr_manager"] }],
    ]),
    tenantStatus: "active",
    claims: (nonce) => ({
      iss: ISSUER,
      aud: CLIENT,
      sub: "idp-subject-1",
      exp: Math.floor(NOW.getTime() / 1000) + 300,
      iat: Math.floor(NOW.getTime() / 1000) - 5,
      nonce,
      email: "ada@example.test",
      email_verified: true,
    }),
    exchange: () => undefined,
    refusals: [],
    audited: [],
    stamped: [],
    exchanges: 0,
    ...overrides,
  };
}

/** Pulls the nonce the start route sealed back out of the authorization URL it answered. */
let lastNonce = "";

function context(w: World): OidcLoginRouteContext {
  return {
    secret: SECRET,
    redirectUri: REDIRECT,
    resolveTenant: async (ref) =>
      ref === TENANT || ref === "acme" ? { tenantId: TENANT, status: w.tenantStatus } : null,
    tenantBlocksAccess: (status) => status !== "active",
    providers: {
      get: async (tenantId) => (tenantId === TENANT ? w.provider : null),
      linkedUser: async (_t, _i, sub) => w.links.get(sub) ?? null,
      linkSubject: async (_t, _i, sub, userId): Promise<SubjectLinkOutcome> => {
        for (const [s, u] of w.links)
          if (u === userId && s !== sub) return { kind: "user_linked_elsewhere" };
        w.links.set(sub, userId);
        return { kind: "linked", userId };
      },
    },
    issuers: {
      discover: async (issuer) => {
        if (issuer !== ISSUER) throw new OidcProviderUnavailable("discovery_unreachable", "no");
        return DISCOVERY;
      },
      jwks: async () => JWKS,
      exchangeCode: async (_d, input) => {
        w.exchanges += 1;
        w.exchange(input);
        if (input.code === "replayed") throw new OidcTokenRefused("invalid_grant");
        return { idToken: idToken(w.claims(lastNonce)), accessToken: null };
      },
    },
    findUserByEmail: async (email) => w.users.get(email) ?? null,
    findUserById: async (id) => [...w.users.values()].find((u) => u.userId === id) ?? null,
    roleFor: async (tenantId, userId) => w.memberships.get(`${tenantId}:${userId}`) ?? null,
    platformAuthorityRoles: new Set(["platform_admin"]),
    mint: (o) => ({
      token: `minted:${o.userId}:${o.tenantId}:${o.sessionEpoch.toString()}`,
      expiresAt: "2026-12-12T13:00:00.000Z",
    }),
    onSuccess: async (userId) => {
      w.stamped.push(userId);
    },
    audit: {
      succeeded: async (input) => {
        w.audited.push(input);
      },
    },
    clock: () => NOW,
    clockSkewSeconds: 60,
    maxIssuedAgeSeconds: 600,
    maxConcurrentExchanges: 4,
    onRefusal: (info) => w.refusals.push(info),
  };
}

const req = (method: string, url: string): RawHttpRequest =>
  ({ method, url, headers: {} }) as unknown as RawHttpRequest;
const bodyOf = (o: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(o));
const read = (r: { body: Uint8Array | null } | null): Record<string, unknown> =>
  JSON.parse(new TextDecoder().decode(r?.body ?? new Uint8Array())) as Record<string, unknown>;

async function startFlow(w: World, binding: string) {
  const handle = buildOidcLoginInterceptor(context(w));
  const res = await handle(
    req("GET", `${OIDC_START_PATH}?tenant=acme&binding_hash=${bindingHashOf(binding)}`),
    null,
  );
  const url = new URL(String(read(res)["authorizationUrl"]));
  lastNonce = url.searchParams.get("nonce") ?? "";
  return { handle, res, url, state: url.searchParams.get("state") ?? "" };
}

async function callback(
  w: World,
  overrides: { binding?: string; state?: string; code?: string } = {},
) {
  const binding = "browser-binding-" + randomBytes(12).toString("base64url");
  const { handle, state } = await startFlow(w, binding);
  const res = await handle(
    req("POST", OIDC_CALLBACK_PATH),
    bodyOf({
      code: overrides.code ?? "code-1",
      state: overrides.state ?? state,
      binding: overrides.binding ?? binding,
    }),
  );
  return { res, state };
}

describe("GET /v1/auth/oidc/start", () => {
  it("answers an authorization URL carrying PKCE S256, a nonce and a sealed state", async () => {
    const { res, url } = await startFlow(world(), "browser-binding-abcdefghij");
    expect(res?.status).toBe(200);
    expect(res?.headers["cache-control"]).toBe("no-store");
    expect(`${url.origin}${url.pathname}`).toBe(DISCOVERY.authorizationEndpoint);
    expect(url.searchParams.get("client_id")).toBe(CLIENT);
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe("openid email profile");
    expect(url.searchParams.get("state")).toMatch(new RegExp(`^st1\\.${TENANT}\\.`));
    // The verifier itself never leaves: only its S256 challenge does.
    expect(url.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("answers one 404 for an unknown tenant, a blocked one and one with no enabled provider", async () => {
    const bodies = new Set<string>();
    for (const w of [world(), world({ tenantStatus: "suspended" }), world({ provider: null })]) {
      const handle = buildOidcLoginInterceptor(context(w));
      for (const t of ["acme", "nobody"]) {
        const res = await handle(
          req("GET", `${OIDC_START_PATH}?tenant=${t}&binding_hash=${"a".repeat(43)}`),
          null,
        );
        if (res?.status === 404) bodies.add(new TextDecoder().decode(res.body));
      }
    }
    expect(bodies.size).toBe(1);
  });

  it("refuses a missing or malformed binding hash with 400 and other methods with 405", async () => {
    const handle = buildOidcLoginInterceptor(context(world()));
    expect((await handle(req("GET", `${OIDC_START_PATH}?tenant=acme`), null))?.status).toBe(400);
    expect(
      (await handle(req("GET", `${OIDC_START_PATH}?tenant=acme&binding_hash=short`), null))?.status,
    ).toBe(400);
    expect((await handle(req("POST", OIDC_START_PATH), null))?.status).toBe(405);
    expect(await handle(req("GET", "/v1/auth/token"), null)).toBeNull();
  });

  it("answers 503 when the provider's discovery cannot be used", async () => {
    const w = world();
    w.provider = { ...(w.provider as OidcProviderRecord), issuer: "https://down.example.test" };
    const handle = buildOidcLoginInterceptor(context(w));
    const res = await handle(
      req("GET", `${OIDC_START_PATH}?tenant=acme&binding_hash=${"a".repeat(43)}`),
      null,
    );
    expect(res?.status).toBe(503);
  });
});

describe("POST /v1/auth/oidc/callback — success", () => {
  it("exchanges the code with the sealed verifier and secret and mints the login's token", async () => {
    const w = world();
    let seen: { codeVerifier: string; clientSecret: string | null; redirectUri: string } | null =
      null;
    w.exchange = (input) => {
      seen = input;
    };
    const { res } = await callback(w);
    expect(res?.status).toBe(200);
    expect(read(res)).toEqual({
      token: `minted:${USER}:${TENANT}:3`,
      expiresAt: "2026-12-12T13:00:00.000Z",
      tenantId: TENANT,
      role: "erp_admin",
      secondaryRoles: ["hr_manager"],
    });
    expect(seen).not.toBeNull();
    expect(seen!.clientSecret).toBe("s3cret-value");
    expect(seen!.redirectUri).toBe(REDIRECT);
    expect(seen!.codeVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(w.links.get("idp-subject-1")).toBe(USER);
    expect(w.stamped).toEqual([USER]);
    expect(w.audited).toEqual([
      { userId: USER, tenantId: TENANT, roles: ["erp_admin", "hr_manager"], issuer: ISSUER },
    ]);
  });

  it("resolves a returning subject through its link, even after the user's address changed", async () => {
    const w = world();
    w.links.set("idp-subject-1", USER);
    w.users = new Map([
      [
        "renamed@example.test",
        { userId: USER, status: "active", sessionEpoch: 1, email: "renamed@example.test" },
      ],
    ]);
    const { res } = await callback(w);
    expect(res?.status).toBe(200);
  });

  it("sends no client secret for a public client", async () => {
    const w = world();
    w.provider = { ...(w.provider as OidcProviderRecord), clientSecretSealed: null };
    let secret: string | null | undefined;
    w.exchange = (input) => {
      secret = input.clientSecret;
    };
    expect((await callback(w)).res?.status).toBe(200);
    expect(secret).toBeNull();
  });
});

describe("POST /v1/auth/oidc/callback — refusals", () => {
  const refusalOf = async (
    w: World,
    overrides: Parameters<typeof callback>[1] = {},
  ): Promise<string> => {
    const { res } = await callback(w, overrides);
    if (res?.status !== 401) return `status ${String(res?.status)}`;
    expect(read(res)["type"]).toBe("https://crossengin.io/errors/sso-refused");
    return w.refusals.at(-1)?.refusal ?? "none";
  };

  it("refuses a tampered or foreign-tenant state before any exchange", async () => {
    const w = world();
    const { state } = await callback(world());
    const tampered = `${state.slice(0, -2)}${state.endsWith("A") ? "B" : "A"}A`;
    expect(await refusalOf(w, { state: tampered })).toBe("state_invalid");
    expect(await refusalOf(w, { state: state.replace(TENANT, OTHER_TENANT) })).toBe(
      "state_invalid",
    );
    expect(w.exchanges).toBe(0);
  });

  it("refuses a callback from a browser that did not start the flow (login CSRF)", async () => {
    const w = world();
    expect(await refusalOf(w, { binding: "a-different-browser-binding" })).toBe("binding_mismatch");
    expect(w.exchanges).toBe(0);
  });

  it("refuses an expired state", async () => {
    const w = world();
    const binding = "browser-binding-expiry-0001";
    const { state } = await startFlow(w, binding);
    const late = buildOidcLoginInterceptor({
      ...context(w),
      clock: () => new Date(NOW.getTime() + 601_000),
    });
    await late(req("POST", OIDC_CALLBACK_PATH), bodyOf({ code: "c", state, binding }));
    expect(w.refusals.at(-1)?.refusal).toBe("state_invalid");
    expect(w.refusals.at(-1)?.detail).toContain("expired");
  });

  it("refuses when the provider was reconfigured mid-flow", async () => {
    const w = world();
    const binding = "browser-binding-reconfig-1";
    const { handle, state } = await startFlow(w, binding);
    w.provider = { ...(w.provider as OidcProviderRecord), clientId: "another-client" };
    await handle(req("POST", OIDC_CALLBACK_PATH), bodyOf({ code: "c", state, binding }));
    expect(w.refusals.at(-1)?.refusal).toBe("provider_changed");
  });

  it.each([
    ["a replayed code", (w: World) => w, { code: "replayed" }, "code_refused"],
    [
      "a wrong nonce",
      (w: World) => ({ ...w, claims: (n: string) => ({ ...world().claims(n), nonce: "other" }) }),
      {},
      "id_token_refused",
    ],
    [
      "a wrong audience",
      (w: World) => ({ ...w, claims: (n: string) => ({ ...world().claims(n), aud: "x" }) }),
      {},
      "id_token_refused",
    ],
    [
      "an expired token",
      (w: World) => ({
        ...w,
        claims: (n: string) => ({
          ...world().claims(n),
          exp: Math.floor(NOW.getTime() / 1000) - 3600,
        }),
      }),
      {},
      "id_token_refused",
    ],
    [
      "an unverified email",
      (w: World) => ({
        ...w,
        claims: (n: string) => ({ ...world().claims(n), email_verified: false }),
      }),
      {},
      "email_unverified",
    ],
    [
      "a domain outside the allow-list",
      (w: World) => ({
        ...w,
        claims: (n: string) => ({ ...world().claims(n), email: "ada@elsewhere.test" }),
      }),
      {},
      "email_domain_not_allowed",
    ],
    ["an address nobody holds", (w: World) => ({ ...w, users: new Map() }), {}, "user_unknown"],
    [
      "a suspended user",
      (w: World) => ({
        ...w,
        users: new Map([
          [
            "ada@example.test",
            { userId: USER, status: "suspended", sessionEpoch: 0, email: "ada@example.test" },
          ],
        ]),
      }),
      {},
      "user_not_active",
    ],
    [
      "a user with no membership",
      (w: World) => ({ ...w, memberships: new Map() }),
      {},
      "no_active_membership",
    ],
    [
      "a role the scope cannot carry",
      (w: World) => ({
        ...w,
        memberships: new Map([
          [`${TENANT}:${USER}`, { primaryRole: "hr manager", secondaryRoles: [] }],
        ]),
      }),
      {},
      "membership_role_unusable",
    ],
    [
      "a membership carrying platform authority as its primary role",
      (w: World) => ({
        ...w,
        memberships: new Map([
          [`${TENANT}:${USER}`, { primaryRole: "platform_admin", secondaryRoles: [] }],
        ]),
      }),
      {},
      "platform_authority_not_federated",
    ],
    [
      "a membership carrying platform authority as a secondary role",
      (w: World) => ({
        ...w,
        memberships: new Map([
          [`${TENANT}:${USER}`, { primaryRole: "erp_admin", secondaryRoles: ["platform_admin"] }],
        ]),
      }),
      {},
      "platform_authority_not_federated",
    ],
  ] as const)("refuses %s", async (_label, shape, overrides, refusal) => {
    const w = shape(world()) as World;
    w.refusals = [];
    expect(await refusalOf(w, overrides)).toBe(refusal);
    expect(w.stamped).toEqual([]);
    expect(w.audited).toEqual([]);
  });

  it("refuses a second subject presenting an address whose user is already linked", async () => {
    const w = world();
    w.links.set("original-subject", USER);
    expect(await refusalOf(w)).toBe("subject_conflict");
    expect(w.links.get("idp-subject-1")).toBeUndefined();
  });

  it("refuses platform authority even through a subject linked before, and links nothing new (ADR-0590)", async () => {
    // A company's identity provider can assert a subject linked earlier as easily as an address, so
    // the rule holds for a returning subject too, and a refused first sign-in links nothing.
    const linked = world({
      memberships: new Map([
        [`${TENANT}:${USER}`, { primaryRole: "erp_admin", secondaryRoles: ["platform_admin"] }],
      ]),
    });
    linked.links.set("idp-subject-1", USER);
    expect(await refusalOf(linked)).toBe("platform_authority_not_federated");
    const fresh = world({
      memberships: new Map([
        [`${TENANT}:${USER}`, { primaryRole: "platform_admin", secondaryRoles: [] }],
      ]),
    });
    expect(await refusalOf(fresh)).toBe("platform_authority_not_federated");
    expect(fresh.links.size).toBe(0);
    expect(fresh.stamped).toEqual([]);
  });

  it("links a subject only after every check admitted the person", async () => {
    const w = world({ memberships: new Map() });
    await refusalOf(w);
    expect(w.links.size).toBe(0);
  });

  it("refuses a body it cannot read with a 400 and answers the same 401 body for every refusal", async () => {
    const handle = buildOidcLoginInterceptor(context(world()));
    expect((await handle(req("POST", OIDC_CALLBACK_PATH), bodyOf({ code: "c" })))?.status).toBe(
      400,
    );
    expect(
      (
        await handle(
          req("POST", OIDC_CALLBACK_PATH),
          bodyOf({ code: "c", state: "s", binding: "b".repeat(30), extra: 1 }),
        )
      )?.status,
    ).toBe(400);
    expect((await handle(req("GET", OIDC_CALLBACK_PATH), null))?.status).toBe(405);
  });

  it("answers 503, not a refusal, when the provider is unreachable or the sign-in cannot be recorded", async () => {
    const w = world();
    const ctx = context(w);
    const handle = buildOidcLoginInterceptor({
      ...ctx,
      issuers: {
        ...ctx.issuers,
        exchangeCode: async () => {
          throw new OidcProviderUnavailable("token_endpoint_unreachable", "x");
        },
      },
    });
    const binding = "browser-binding-unreach-1";
    const { state } = await startFlow(w, binding);
    expect(
      (await handle(req("POST", OIDC_CALLBACK_PATH), bodyOf({ code: "c", state, binding })))
        ?.status,
    ).toBe(503);

    const unrecorded = buildOidcLoginInterceptor({
      ...ctx,
      audit: {
        succeeded: async () => {
          throw new Error("down");
        },
      },
    });
    const { state: s2 } = await startFlow(w, binding);
    const res = await unrecorded(
      req("POST", OIDC_CALLBACK_PATH),
      bodyOf({ code: "c", state: s2, binding }),
    );
    expect(res?.status).toBe(503);
    expect(read(res)["token"]).toBeUndefined();
  });

  it("every declared refusal is one a test above produces", () => {
    // Kept honest by the list rather than a count: a refusal added to the enum and to no test
    // above shows up here as the difference.
    const covered: readonly OidcSignInRefusal[] = [
      "malformed_request",
      "state_invalid",
      "binding_mismatch",
      "provider_changed",
      "code_refused",
      "id_token_refused",
      "email_unverified",
      "email_domain_not_allowed",
      "user_unknown",
      "user_not_active",
      "subject_conflict",
      "no_active_membership",
      "membership_role_unusable",
      "platform_authority_not_federated",
      "tenant_unknown",
      "tenant_blocks_access",
      "provider_absent",
    ];
    expect([...covered].sort()).toEqual([...OIDC_SIGNIN_REFUSALS].sort());
  });

  it("refuses a state whose tenant was since deleted, blocked, or lost its provider", async () => {
    for (const [mutate, refusal] of [
      [
        (_w: World, c: OidcLoginRouteContext): OidcLoginRouteContext => ({
          ...c,
          resolveTenant: async () => null,
        }),
        "tenant_unknown",
      ],
      [
        (w: World, c: OidcLoginRouteContext): OidcLoginRouteContext => {
          w.tenantStatus = "suspended";
          return c;
        },
        "tenant_blocks_access",
      ],
      [
        (w: World, c: OidcLoginRouteContext): OidcLoginRouteContext => {
          w.provider = null;
          return c;
        },
        "provider_absent",
      ],
    ] as const) {
      const w = world();
      const binding = "browser-binding-lifecycle";
      const { state } = await startFlow(w, binding);
      const handle = buildOidcLoginInterceptor(mutate(w, context(w)));
      await handle(req("POST", OIDC_CALLBACK_PATH), bodyOf({ code: "c", state, binding }));
      expect(w.refusals.at(-1)?.refusal).toBe(refusal);
    }
  });

  it("checks the binding against a digest, so the binding value itself never needs to be stored", () => {
    expect(bindingHashOf("x")).toBe(createHash("sha256").update("x").digest("base64url"));
  });
});
