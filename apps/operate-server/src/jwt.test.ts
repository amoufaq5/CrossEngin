import { generateEd25519Keypair, signEd25519 } from "@crossengin/crypto";
import { InMemoryEntityStore } from "@crossengin/operate-runtime";
import { REQUIRED_JWT_CLAIMS } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import {
  buildJwksProvider,
  parseJwksKeySpec,
  principalFromJwtClaims,
  subjectToUuid,
  type JwtVerifyConfig,
} from "./principals.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const ISS = "https://idp.example.com/";
const AUD = "https://api.example.com/";
const KID = "key-1";
const NOW = new Date("2026-06-03T12:00:00.000Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);

const manifest = await loadBuiltinPack("erp-retail");
const keypair = generateEd25519Keypair();

function b64url(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function buildJwt(
  claims: Record<string, unknown>,
  opts: { kid?: string; privateKeyBase64?: string; publicKeyBase64?: string } = {},
): string {
  const header = b64url(
    new TextEncoder().encode(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: opts.kid ?? KID })),
  );
  const payload = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const signingInput = `${header}.${payload}`;
  const sig = signEd25519(
    opts.privateKeyBase64 ?? keypair.privateKeyBase64,
    opts.publicKeyBase64 ?? keypair.publicKeyBase64,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${sig.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
}

function validClaims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  // `tenant_id` since H-03: a token naming no tenant had the caller's own `x-tenant-id` choose it.
  return {
    iss: ISS,
    aud: AUD,
    sub: "user-123",
    tenant_id: TENANT,
    scope: "store_manager",
    exp: NOW_S + 3600,
    nbf: NOW_S - 60,
    ...overrides,
  };
}

function makeServer(): OperateHttpServer {
  const jwt: JwtVerifyConfig = {
    jwksProvider: buildJwksProvider([{ kid: KID, publicKeyBase64: keypair.publicKeyBase64 }]),
    issuer: ISS,
    audience: AUD,
    requiredClaims: new Set(REQUIRED_JWT_CLAIMS),
  };
  return buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store: new InMemoryEntityStore(),
    apiKeys: [],
    jwt,
    now: () => NOW,
  }).httpServer;
}

function jwtReq(
  method: string,
  url: string,
  jwt: string,
  extraHeaders: Record<string, string> = {},
): RawHttpRequest {
  return {
    method,
    url,
    headers: {
      authorization: `Bearer ${jwt}`,
      host: "api.example.com",
      "x-tenant-id": TENANT,
      ...extraHeaders,
    },
    remoteAddress: "203.0.113.1",
  };
}

describe("subjectToUuid", () => {
  it("passes a UUID subject through (lowercased)", () => {
    expect(subjectToUuid("00000000-0000-4000-8000-0000000000AA")).toBe(
      "00000000-0000-4000-8000-0000000000aa",
    );
  });
  it("hashes a non-UUID subject into a stable v5-shaped UUID", () => {
    const a = subjectToUuid("user-123");
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(subjectToUuid("user-123")).toBe(a); // stable
    expect(subjectToUuid("user-456")).not.toBe(a);
  });
});

describe("principalFromJwtClaims", () => {
  it("maps sub→principalId, scopes→grantedScopes, tenantHint→tenant", () => {
    const p = principalFromJwtClaims(
      {
        authScheme: "bearer_jwt",
        principalRef: "user-123",
        scopes: ["store_manager"],
        tenantId: TENANT,
      },
      () => NOW,
    );
    expect(p.authScheme).toBe("bearer_jwt");
    expect(p.tenantId).toBe(TENANT);
    expect(p.grantedScopes).toEqual(["store_manager"]);
    expect(p.principalId).toMatch(/^[0-9a-f-]{36}$/);
  });
  it("nulls a non-UUID tenant hint", () => {
    const p = principalFromJwtClaims(
      { authScheme: "bearer_jwt", principalRef: "u", scopes: [], tenantId: "not-a-uuid" },
      () => NOW,
    );
    expect(p.tenantId).toBeNull();
  });
});

describe("parseJwksKeySpec", () => {
  it("splits kid:base64 on the first colon", () => {
    const pub = generateEd25519Keypair().publicKeyBase64;
    expect(parseJwksKeySpec(`key-1:${pub}`)).toEqual({ kid: "key-1", publicKeyBase64: pub });
  });
  it("rejects a malformed spec", () => {
    expect(() => parseJwksKeySpec("nokey")).toThrow(/invalid --jwks-key/);
  });
  it("rejects a value that is not a 32-byte Ed25519 public key", () => {
    // This fixture used to read `key-1:AAAxyz==`, which the parser accepted. The validator for it
    // (`isEd25519PublicKeyBase64`) had existed since this module did and had ZERO callers, so a
    // typo'd or truncated key booted cleanly and turned every Bearer request into an
    // `invalid_signature` 401 whose body says only "jwt verification failed" -- a deployment-wide
    // auth outage whose cause is a boot-time measurement nobody took.
    expect(() => parseJwksKeySpec("key-1:AAAxyz==")).toThrow(/not 32 bytes of standard base64/);
    expect(() => parseJwksKeySpec("key-1:not!base64!")).toThrow(/invalid --jwks-key/);
    // The key is public, so naming its expected length discloses nothing.
    expect(() => parseJwksKeySpec(`key-1:${Buffer.alloc(31).toString("base64")}`)).toThrow(
      /32 bytes/,
    );
  });
});

describe("operate-server — Bearer JWT auth (EdDSA via JWKS)", () => {
  it("authenticates a valid JWT and serves the list (scope → role)", async () => {
    const server = makeServer();
    const res = await server.dispatch(jwtReq("GET", "/v1/products", buildJwt(validClaims())), null);
    expect(res.status).toBe(200);
  });

  it("authorizes a write by the JWT's scope (store_manager creates a product)", async () => {
    const server = makeServer();
    const body = new TextEncoder().encode(
      JSON.stringify({
        sku: "S1",
        name: "Milk",
        unit_price: 2,
        unit_cost: 1,
        status: "active",
        category: "grocery",
      }),
    );
    const raw = jwtReq("POST", "/v1/products", buildJwt(validClaims()), {
      "content-type": "application/json",
    });
    const res = await server.dispatch(raw, body);
    expect(res.status).toBe(201);
  });

  it("401s a JWT signed by an unknown key (bad signature)", async () => {
    const server = makeServer();
    const other = generateEd25519Keypair();
    const forged = buildJwt(validClaims(), {
      privateKeyBase64: other.privateKeyBase64,
      publicKeyBase64: other.publicKeyBase64,
    });
    const res = await server.dispatch(jwtReq("GET", "/v1/products", forged), null);
    expect(res.status).toBe(401);
  });

  it("401s a JWT with the wrong issuer", async () => {
    const server = makeServer();
    const res = await server.dispatch(
      jwtReq("GET", "/v1/products", buildJwt(validClaims({ iss: "https://evil/" }))),
      null,
    );
    expect(res.status).toBe(401);
  });

  it("401s an expired JWT", async () => {
    const server = makeServer();
    // beyond the gateway's 30s clock-skew tolerance
    const res = await server.dispatch(
      jwtReq("GET", "/v1/products", buildJwt(validClaims({ exp: NOW_S - 120 }))),
      null,
    );
    expect(res.status).toBe(401);
  });

  it("401s a request with no credential", async () => {
    const server = makeServer();
    const res = await server.dispatch(
      {
        method: "GET",
        url: "/v1/products",
        headers: { host: "api.example.com" },
        remoteAddress: "203.0.113.1",
      },
      null,
    );
    expect(res.status).toBe(401);
  });
});

describe("operate-server — a token naming no tenant (H-03)", () => {
  it("401s rather than letting the caller's x-tenant-id header choose the tenant", async () => {
    const server = makeServer();
    const claims = validClaims();
    delete claims["tenant_id"];
    const res = await server.dispatch(jwtReq("GET", "/v1/products", buildJwt(claims)), null);
    expect(res.status).toBe(401);
  });

  it("401s a token naming no subject, which would share one principal id with every such token", async () => {
    const server = makeServer();
    const claims = validClaims();
    delete claims["sub"];
    const res = await server.dispatch(jwtReq("GET", "/v1/products", buildJwt(claims)), null);
    expect(res.status).toBe(401);
  });
});

describe("operate-server — JWT tenant_id ↔ x-tenant-id cross-check (P1.18)", () => {
  it("authenticates when the JWT tenant_id claim matches the x-tenant-id header", async () => {
    const server = makeServer();
    const jwt = buildJwt(validClaims({ tenant_id: TENANT }));
    const res = await server.dispatch(jwtReq("GET", "/v1/products", jwt), null);
    expect(res.status).toBe(200);
  });

  it("401s when the JWT tenant_id claim contradicts the x-tenant-id header", async () => {
    const server = makeServer();
    const jwt = buildJwt(validClaims({ tenant_id: "22222222-2222-4222-8222-222222222222" }));
    // jwtReq sets x-tenant-id: TENANT, which disagrees with the claim
    const res = await server.dispatch(jwtReq("GET", "/v1/products", jwt), null);
    expect(res.status).toBe(401);
  });

  it("uses the JWT tenant_id claim when no x-tenant-id header is sent", async () => {
    const server = makeServer();
    const jwt = buildJwt(validClaims({ tenant_id: TENANT }));
    const res = await server.dispatch(
      {
        method: "GET",
        url: "/v1/products",
        headers: { authorization: `Bearer ${jwt}`, host: "api.example.com" },
        remoteAddress: "203.0.113.1",
      },
      null,
    );
    expect(res.status).toBe(200);
  });
});

describe("operate-server — the two bearer decorations are wired by buildOperateHttpServer", () => {
  // Each decoration has unit tests of its own; these pin that `buildOperateHttpServer` actually
  // installs them, which nothing else did — removing either wrapper left every test green.
  function decorated(extra: {
    readonly foreignTokenScopes?: Parameters<
      typeof buildOperateHttpServer
    >[0]["foreignTokenScopes"];
    readonly sessionStanding?: Parameters<typeof buildOperateHttpServer>[0]["sessionStanding"];
  }): OperateHttpServer {
    return buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: [],
      jwt: {
        jwksProvider: buildJwksProvider([{ kid: KID, publicKeyBase64: keypair.publicKeyBase64 }]),
        issuer: ISS,
        audience: AUD,
        requiredClaims: new Set(REQUIRED_JWT_CLAIMS),
      },
      now: () => NOW,
      ...extra,
    }).httpServer;
  }

  it("drops a platform role a foreign key asserted, so the role grants nothing", async () => {
    const dropped: string[] = [];
    const server = decorated({
      foreignTokenScopes: {
        trustedKid: "login-v1",
        platformRoles: new Set(["store_manager"]),
        onDropped: (_kid, roles) => dropped.push(...roles),
      },
    });
    const res = await server.dispatch(jwtReq("GET", "/v1/products", buildJwt(validClaims())), null);
    expect(res.status).toBe(403);
    expect(dropped).toEqual(["store_manager"]);
  });

  it("refuses a session whose person's meta.users.status is not active", async () => {
    const refused: string[] = [];
    const server = decorated({
      sessionStanding: {
        directory: { standingOf: async () => ({ status: "suspended", sessionEpoch: 0 }) },
        loginKid: null,
        onRefused: (_u, r) => refused.push(r),
      },
    });
    const res = await server.dispatch(jwtReq("GET", "/v1/products", buildJwt(validClaims())), null);
    expect(res.status).toBe(401);
    expect(refused).toEqual(["user_not_active"]);
  });
});
