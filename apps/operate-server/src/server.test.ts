import { readFileSync } from "node:fs";

import { generateEd25519Keypair } from "@crossengin/crypto";
import {
  InMemoryEntityStore,
  LicenseEntitlementResolver,
  signLicense,
} from "@crossengin/operate-runtime";
import { buildProfileFromTemplate } from "@crossengin/residency";
import { InMemoryTenantResidencyDirectory } from "@crossengin/residency-runtime";
import { describe, expect, it, vi } from "vitest";

import type { RawHttpRequest, RawHttpResponse } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { OperateHttpServer, buildOperateHttpServer, logGatewayInternalError } from "./server.js";
import { PreAuthLimiter } from "./pre-auth-limit.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const manifest = await loadBuiltinPack("erp-retail");

const API_KEYS = [
  parseApiKeySpec(`key-cashier:cashier:${TENANT}`),
  parseApiKeySpec(`key-manager:store_manager:${TENANT}`),
];

function makeServer(): OperateHttpServer {
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store: new InMemoryEntityStore(),
    apiKeys: API_KEYS,
    now: () => new Date("2026-06-03T12:00:00.000Z"),
  });
  return httpServer;
}

function req(method: string, url: string, key: string): RawHttpRequest {
  return {
    method,
    url,
    headers: { "x-api-key": key, host: "api.example.com" },
    remoteAddress: "203.0.113.1",
  };
}

function jsonBody(
  method: string,
  url: string,
  key: string,
  body: unknown,
): { raw: RawHttpRequest; bytes: Uint8Array } {
  return {
    raw: {
      method,
      url,
      headers: { "x-api-key": key, host: "api.example.com", "content-type": "application/json" },
      remoteAddress: "203.0.113.1",
    },
    bytes: new TextEncoder().encode(JSON.stringify(body)),
  };
}

function parse(body: Uint8Array | null): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(body ?? new Uint8Array())) as Record<string, unknown>;
}

const PRODUCT = {
  sku: "SKU-1",
  name: "Milk",
  unit_price: 2,
  unit_cost: 1.1,
  status: "active",
  category: "grocery",
};

describe("OperateHttpServer — serving a pack over raw HTTP", () => {
  it("rejects an unknown HTTP method with 405", async () => {
    const server = makeServer();
    const res = await server.dispatch(req("BREW", "/v1/products", "key-manager"), null);
    expect(res.status).toBe(405);
    expect(res.headers["content-type"]).toContain("problem+json");
  });

  it("401s a request with no/unknown API key", async () => {
    const server = makeServer();
    const res = await server.dispatch(req("GET", "/v1/products", "key-nobody"), null);
    expect(res.status).toBe(401);
  });

  it("creates a product (manager) then lists it back", async () => {
    const server = makeServer();
    const { raw, bytes } = jsonBody("POST", "/v1/products", "key-manager", PRODUCT);
    const created = await server.dispatch(raw, bytes);
    expect(created.status).toBe(201);
    expect(typeof parse(created.body)["id"]).toBe("string");

    const list = await server.dispatch(req("GET", "/v1/products", "key-manager"), null);
    expect(list.status).toBe(200);
    const rows = parse(list.body)["data"] as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(1);
    // `unit_cost` is a money field, `decimal(13, 3)` since ADR-0528: it leaves the gateway as its canonical wire string.
    expect(rows[0]).toMatchObject({ sku: "SKU-1", unit_cost: "1.100" });
  });

  it("redacts unit_cost for a cashier but not a manager (same route)", async () => {
    const server = makeServer();
    const { raw, bytes } = jsonBody("POST", "/v1/products", "key-manager", PRODUCT);
    await server.dispatch(raw, bytes);

    const cashier = await server.dispatch(req("GET", "/v1/products", "key-cashier"), null);
    const cashierRows = parse(cashier.body)["data"] as Array<Record<string, unknown>>;
    expect(cashierRows[0]).not.toHaveProperty("unit_cost");
    expect(cashierRows[0]).toMatchObject({ sku: "SKU-1" });

    const manager = await server.dispatch(req("GET", "/v1/products", "key-manager"), null);
    const managerRows = parse(manager.body)["data"] as Array<Record<string, unknown>>;
    expect(managerRows[0]).toHaveProperty("unit_cost", "1.100");
  });

  it("denies a cashier creating a product with 403", async () => {
    const server = makeServer();
    const { raw, bytes } = jsonBody("POST", "/v1/products", "key-cashier", PRODUCT);
    const res = await server.dispatch(raw, bytes);
    expect(res.status).toBe(403);
  });

  it("decodes a query string into the gateway request (does not 404 on ?cursor=)", async () => {
    const server = makeServer();
    const res = await server.dispatch(
      req("GET", "/v1/products?limit=10&cursor=abc", "key-manager"),
      null,
    );
    expect(res.status).toBe(200);
  });

  it("paginates over HTTP: ?limit drives the page + an opaque nextCursor (P1.8)", async () => {
    const server = makeServer();
    for (const p of [
      { sku: "A", name: "Apple" },
      { sku: "B", name: "Banana" },
      { sku: "C", name: "Cherry" },
    ]) {
      const { raw, bytes } = jsonBody("POST", "/v1/products", "key-manager", {
        ...p,
        unit_price: 1,
        unit_cost: 0.5,
        status: "active",
        category: "grocery",
      });
      await server.dispatch(raw, bytes);
    }

    const first = await server.dispatch(req("GET", "/v1/products?limit=2", "key-manager"), null);
    const firstBody = parse(first.body);
    expect((firstBody["data"] as unknown[]).length).toBe(2);
    const page = firstBody["page"] as { nextCursor: string | null; limit: number };
    expect(page.limit).toBe(2);
    expect(page.nextCursor).not.toBeNull();

    const second = await server.dispatch(
      req(
        "GET",
        `/v1/products?limit=2&cursor=${encodeURIComponent(page.nextCursor!)}`,
        "key-manager",
      ),
      null,
    );
    const secondBody = parse(second.body);
    expect((secondBody["data"] as unknown[]).length).toBe(1);
    expect((secondBody["page"] as { nextCursor: string | null }).nextCursor).toBeNull();
  });
});

describe("OperateHttpServer — offline license entitlement gate", () => {
  function licensedServer(status: "active" | "canceled"): OperateHttpServer {
    const { publicKeyBase64, privateKeyBase64 } = generateEd25519Keypair();
    const token = signLicense(privateKeyBase64, publicKeyBase64, {
      tenantId: TENANT,
      status,
      planId: "pro",
      issuedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    const { httpServer } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: API_KEYS,
      entitlementResolver: new LicenseEntitlementResolver(token, publicKeyBase64, {
        now: () => new Date("2026-06-03T12:00:00.000Z"),
      }),
      now: () => new Date("2026-06-03T12:00:00.000Z"),
    });
    return httpServer;
  }

  it("serves a tenant with a valid active license", async () => {
    const res = await licensedServer("active").dispatch(
      req("GET", "/v1/products", "key-manager"),
      null,
    );
    expect(res.status).toBe(200);
  });

  it("denies a tenant whose license status is canceled with 402", async () => {
    const res = await licensedServer("canceled").dispatch(
      req("GET", "/v1/products", "key-manager"),
      null,
    );
    expect(res.status).toBe(402);
    expect(parse(res.body).reason).toBe("subscription_canceled");
  });

  it("denies when the license is for a different tenant (public key still valid)", async () => {
    const { publicKeyBase64, privateKeyBase64 } = generateEd25519Keypair();
    const token = signLicense(privateKeyBase64, publicKeyBase64, {
      tenantId: "99999999-9999-4999-8999-999999999999",
      status: "active",
      issuedAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z",
    });
    const { httpServer } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: API_KEYS,
      entitlementResolver: new LicenseEntitlementResolver(token, publicKeyBase64, {
        now: () => new Date("2026-06-03T12:00:00.000Z"),
      }),
      now: () => new Date("2026-06-03T12:00:00.000Z"),
    });
    const res = await httpServer.dispatch(req("GET", "/v1/products", "key-manager"), null);
    expect(res.status).toBe(402);
    expect(parse(res.body).reason).toBe("no_subscription");
  });
});

describe("OperateHttpServer — webhook route (signature-authenticated, bypasses the gateway)", () => {
  function serverWithWebhook() {
    const calls: Array<{ body: string; sig: string | undefined }> = [];
    const { httpServer } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: API_KEYS,
      webhookRoute: {
        method: "POST",
        path: "/v1/webhooks/stripe",
        handle: async (body, headers) => {
          calls.push({
            body: new TextDecoder().decode(body ?? new Uint8Array()),
            sig: headers["stripe-signature"] as string | undefined,
          });
          const bytes = new TextEncoder().encode(JSON.stringify({ received: true }));
          return { status: 200, headers: { "content-type": "application/json" }, body: bytes };
        },
      },
      now: () => new Date("2026-06-03T12:00:00.000Z"),
    });
    return { httpServer, calls };
  }

  it("routes a POST to the webhook path directly, without an API key", async () => {
    const { httpServer, calls } = serverWithWebhook();
    const raw: RawHttpRequest = {
      method: "POST",
      url: "/v1/webhooks/stripe",
      headers: { host: "api.example.com", "stripe-signature": "t=1,v1=abc" },
      remoteAddress: "203.0.113.1",
    };
    const res = await httpServer.dispatch(
      raw,
      new TextEncoder().encode('{"type":"customer.subscription.updated"}'),
    );
    expect(res.status).toBe(200);
    expect(parse(res.body)).toEqual({ received: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sig).toBe("t=1,v1=abc");
    expect(calls[0]!.body).toContain("customer.subscription.updated");
  });

  it("does not intercept a different method on the same path (falls through to the gateway)", async () => {
    const { httpServer, calls } = serverWithWebhook();
    const res = await httpServer.dispatch(req("GET", "/v1/webhooks/stripe", "key-manager"), null);
    expect(calls).toHaveLength(0); // webhook is POST-only
    expect(res.status).not.toBe(200); // no such gateway route → 4xx
  });
});

describe("OperateHttpServer — data-residency edge routing", () => {
  const euOnly = buildProfileFromTemplate("eu-only", { establishedAt: "2026-01-01T00:00:00.000Z" });

  function regionServer(region: string): OperateHttpServer {
    const directory = new InMemoryTenantResidencyDirectory([[TENANT, euOnly]]);
    const { httpServer } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: API_KEYS,
      regionGuard: { region: region as never, directory },
      now: () => new Date("2026-06-03T12:00:00.000Z"),
    });
    return httpServer;
  }

  function reqWithTenant(url: string, key: string, tenantHint?: string): RawHttpRequest {
    const headers: Record<string, string> = { "x-api-key": key, host: "api.example.com" };
    if (tenantHint !== undefined) headers["x-tenant-id"] = tenantHint;
    return { method: "GET", url, headers, remoteAddress: "203.0.113.1" };
  }

  it("redirects (421) an eu-only tenant hitting a forbidden region, naming the home region", async () => {
    const res = await regionServer("us-east").dispatch(
      reqWithTenant("/v1/products", "key-manager", TENANT),
      null,
    );
    expect(res.status).toBe(421);
    expect(res.headers["x-crossengin-region"]).toBe("eu-central");
    expect(parse(res.body).extensions).toMatchObject({ correctRegion: "eu-central" });
    expect(parse(res.body).type).toBe("https://crossengin.io/errors/residency-misdirected");
  });

  it("serves the tenant in an allowed region (guard proceeds to the gateway)", async () => {
    const res = await regionServer("eu-central").dispatch(
      reqWithTenant("/v1/products", "key-manager", TENANT),
      null,
    );
    expect(res.status).toBe(200);
  });

  // Rewritten (M-20): this test pinned the defect as the specification. With no hint the pre-auth
  // routing has nothing to look up, and before the post-auth gate that meant an eu-only tenant's own
  // credential was served from us-east by omitting one header.
  it("refuses an eu-only tenant's credential in a forbidden region even with no tenant hint", async () => {
    const res = await regionServer("us-east").dispatch(
      reqWithTenant("/v1/products", "key-manager"),
      null,
    );
    expect(res.status).toBe(421);
    expect(res.headers["x-crossengin-region"]).toBe("eu-central");
    expect(parse(res.body).extensions).toMatchObject({
      reason: "residency_misdirected",
      correctRegion: "eu-central",
    });
  });

  // A hint naming an unprofiled tenant passes the advisory pre-auth routing; what stops it buying a
  // forbidden region is that the gateway refuses a hint disagreeing with the credential's tenant.
  it("does not serve when the hint names another, unprofiled tenant", async () => {
    const other = "00000000-0000-4000-8000-0000000000ff";
    const res = await regionServer("us-east").dispatch(
      reqWithTenant("/v1/products", "key-manager", other),
      null,
    );
    expect(res.status).toBe(401);
  });

  it("still serves the verified tenant in its allowed region with no hint", async () => {
    const res = await regionServer("eu-central").dispatch(
      reqWithTenant("/v1/products", "key-manager"),
      null,
    );
    expect(res.status).toBe(200);
  });

  it.each([
    ["without", undefined],
    ["with", TENANT],
  ])(
    "answers 503 rather than serving when the directory cannot be read, %s the tenant hint",
    async (_label, hint) => {
      const { httpServer } = buildOperateHttpServer({
        edgeTrust: "untrusted",
        manifest,
        store: new InMemoryEntityStore(),
        apiKeys: API_KEYS,
        regionGuard: {
          region: "us-east" as never,
          directory: {
            resolve: async () => {
              throw new Error("residency store unreachable");
            },
          },
        },
        now: () => new Date("2026-06-03T12:00:00.000Z"),
      });
      // The pre-auth hint check is advisory, so an unreadable directory there passes the request on to
      // the gate rather than throwing a 500: one condition, one answer, whichever header was sent.
      const res = await httpServer.dispatch(
        reqWithTenant("/v1/products", "key-manager", hint),
        null,
      );
      expect(res.status).toBe(503);
      expect(parse(res.body).extensions).toMatchObject({ reason: "residency_unresolved" });
      expect(res.headers["retry-after"]).toBe("5");
      expect(new TextDecoder().decode(res.body ?? new Uint8Array())).not.toContain("unreachable");
    },
  );

  // ADR-0457: the pre-auth hint check and the post-auth gate answered one route's 421 in two shapes
  // (two type hosts, the region in the extensions in one and at the top level in the other). One
  // builder now produces both, so the two arms are compared as bytes, not as matching fields.
  function residencyServer(
    profile: typeof euOnly,
    executions: { count: number },
  ): OperateHttpServer {
    const { httpServer } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: API_KEYS,
      regionGuard: {
        region: "us-east" as never,
        directory: new InMemoryTenantResidencyDirectory([[TENANT, profile]]),
      },
      now: () => new Date("2026-06-03T12:00:00.000Z"),
      onExecution: () => {
        executions.count += 1;
      },
    });
    return httpServer;
  }

  // Each arm must be provably the producer it is named for, or the byte comparison is vacuous: with
  // a hint equal to a valid credential's tenant, a pre-auth check mutated to `return null` would be
  // answered by the gate with the same bytes and both comparisons would stay green. So the `pre` arm
  // carries a credential the gateway refuses (it could only answer 401) and must run no pipeline at
  // all, while the `post` arm sends no hint and must run exactly one.
  async function bothArms(
    profile: typeof euOnly,
  ): Promise<{ pre: RawHttpResponse; post: RawHttpResponse }> {
    const executions = { count: 0 };
    const server = residencyServer(profile, executions);
    const pre = await server.dispatch(
      reqWithTenant("/v1/products", "not-a-registered-key", TENANT),
      null,
    );
    expect(executions.count).toBe(0);
    const post = await server.dispatch(reqWithTenant("/v1/products", "key-manager"), null);
    expect(executions.count).toBe(1);
    return { pre, post };
  }

  function withoutRequestId(
    headers: Record<string, string | string[] | undefined>,
  ): Record<string, unknown> {
    const { "x-request-id": id, ...rest } = headers;
    expect(id).toMatch(/^req_/);
    return rest;
  }

  it("answers a 421 from either producer with byte-identical bodies and the same headers", async () => {
    const { pre, post } = await bothArms(euOnly);
    expect(pre.status).toBe(421);
    expect(post.status).toBe(421);
    expect(
      Buffer.from(pre.body ?? new Uint8Array()).equals(Buffer.from(post.body ?? new Uint8Array())),
    ).toBe(true);
    expect(withoutRequestId(pre.headers)).toEqual(withoutRequestId(post.headers));
    // Both carriers of the home region, on both arms, so a client keyed on either keeps working.
    for (const res of [pre, post]) {
      expect(res.headers["x-crossengin-region"]).toBe("eu-central");
      expect(parse(res.body).extensions).toEqual({
        reason: "residency_misdirected",
        correctRegion: "eu-central",
      });
      expect(parse(res.body).type).toBe("https://crossengin.io/errors/residency-misdirected");
      expect(res.headers["content-type"]).toBe("application/problem+json");
    }
  });

  it("answers a 403 from either producer the same way, naming no region", async () => {
    const strict = {
      ...euOnly,
      allowedRegions: euOnly.allowedRegions.filter((r) => r !== euOnly.primaryRegion),
    };
    const { pre, post } = await bothArms(strict);
    expect(pre.status).toBe(403);
    expect(post.status).toBe(403);
    expect(
      Buffer.from(pre.body ?? new Uint8Array()).equals(Buffer.from(post.body ?? new Uint8Array())),
    ).toBe(true);
    expect(withoutRequestId(pre.headers)).toEqual(withoutRequestId(post.headers));
    for (const res of [pre, post]) {
      expect(res.headers["x-crossengin-region"]).toBeUndefined();
      expect(parse(res.body).type).toBe("https://crossengin.io/errors/residency-violation");
      expect(parse(res.body).extensions).toEqual({ reason: "residency_forbidden" });
    }
  });

  it("proceeds for a tenant with no residency profile (unconstrained)", async () => {
    // Empty directory → the tenant has no profile → the guard doesn't constrain it, even in a
    // region that would be forbidden for an eu-only tenant. The hint matches the key's tenant.
    const { httpServer } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: API_KEYS,
      regionGuard: {
        region: "us-east" as never,
        directory: new InMemoryTenantResidencyDirectory(),
      },
      now: () => new Date("2026-06-03T12:00:00.000Z"),
    });
    const res = await httpServer.dispatch(
      reqWithTenant("/v1/products", "key-manager", TENANT),
      null,
    );
    expect(res.status).toBe(200);
  });
});

describe("the API description declares the residency gate it is served behind (ADR-0462)", () => {
  // A tenant with no profile, so the gate serves the document request itself.
  const OTHER = "00000000-0000-4000-8000-000000000002";
  const keys = [parseApiKeySpec(`key-other:store_manager:${OTHER}`)];
  const PLATFORM_ROUTE = {
    id: "rt_platform_ping",
    operationId: "platform.ping",
    method: "GET" as const,
    pathSegments: [
      { kind: "literal" as const, value: "v1" },
      { kind: "literal" as const, value: "platform" },
      { kind: "literal" as const, value: "ping" },
    ],
    apiVersion: "v1" as const,
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };

  async function documentOf(withGate: boolean): Promise<Record<string, unknown>> {
    const { httpServer } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: keys,
      extraRoutes: [
        { route: PLATFORM_ROUTE, handler: async () => ({ kind: "json", status: 200, body: {} }) },
      ],
      ...(withGate
        ? {
            regionGuard: {
              region: "us-east" as never,
              directory: new InMemoryTenantResidencyDirectory(),
              tenantHeader: "x-hint",
            },
          }
        : {}),
    });
    const res = await httpServer.dispatch(req("GET", "/v1/meta/openapi", "key-other"), null);
    expect(res.status).toBe(200);
    return parse(res.body);
  }

  function responsesByOperation(
    doc: Record<string, unknown>,
  ): Map<string, Record<string, unknown>> {
    const out = new Map<string, Record<string, unknown>>();
    for (const item of Object.values(
      doc["paths"] as Record<string, Record<string, Record<string, unknown>>>,
    )) {
      for (const op of Object.values(item)) {
        out.set(op["operationId"] as string, op["responses"] as Record<string, unknown>);
      }
    }
    return out;
  }

  it("declares the 421 everywhere and the 503 on every operation but the exempt platform one", async () => {
    const ops = responsesByOperation(await documentOf(true));
    expect(ops.size).toBeGreaterThan(100);
    const exempt = ops.get("platform.ping");
    expect(exempt?.["421"]).toEqual({ $ref: "#/components/responses/ResidencyMisdirected" });
    expect(exempt?.["503"]).toBeUndefined();
    for (const [id, responses] of ops) {
      expect(responses["421"], id).toBeDefined();
      if (id !== "platform.ping") {
        expect(responses["503"], id).toEqual({
          $ref: "#/components/responses/UnavailableOrResidencyUnresolved",
        });
      }
    }
  });

  it("names the configured hint header, not the default", async () => {
    const doc = await documentOf(true);
    const responses = (
      doc["components"] as Record<string, Record<string, Record<string, unknown>>>
    )["responses"]!;
    expect(String(responses["ResidencyMisdirected"]!["description"])).toContain("`x-hint`");
  });

  it("declares none of it on the same server without a region gate", async () => {
    const doc = await documentOf(false);
    for (const [id, responses] of responsesByOperation(doc)) {
      expect(responses["421"], id).toBeUndefined();
      expect(responses["503"], id).toBeUndefined();
    }
    // Since ADR-0471 the 401/403/404/409/422 are shared response components on every document, so
    // the absence this asserts is of the region gate's own components and schema, not of all of them.
    const components = doc["components"] as Record<string, Record<string, unknown>>;
    expect(Object.keys(components["responses"] ?? {}).filter((n) => /Residency/.test(n))).toEqual(
      [],
    );
    expect(components["schemas"]?.["ResidencyProblem"]).toBeUndefined();
  });

  // The tenant-status gate's half (ADR-0471), through `buildOperateHttpServer` rather than the
  // emitter, because the closure on the shipped compose is this file's wiring: the gate returns the
  // set it wrapped and the thunk hands it to the document. Deleting that assignment leaves every
  // emitter test green and this one red.
  async function documentWithTenantGate(gate: boolean): Promise<Record<string, unknown>> {
    const { httpServer } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: keys,
      extraRoutes: [
        { route: PLATFORM_ROUTE, handler: async () => ({ kind: "json", status: 200, body: {} }) },
      ],
      ...(gate
        ? { tenantStatusGate: { directory: { statusFor: async () => "active" as const } } }
        : {}),
    });
    const res = await httpServer.dispatch(req("GET", "/v1/meta/openapi", "key-other"), null);
    expect(res.status).toBe(200);
    return parse(res.body);
  }

  it("declares the tenant-status gate's 403 and 503 on the operations it wraps and not on the exempt one", async () => {
    const ops = responsesByOperation(await documentWithTenantGate(true));
    expect(ops.size).toBeGreaterThan(100);
    const exempt = ops.get("platform.ping");
    expect(exempt?.["403"]).toEqual({ $ref: "#/components/responses/Forbidden" });
    expect(exempt?.["503"]).toBeUndefined();
    const create = ops.get("product.create");
    expect(create?.["403"]).toEqual({
      $ref: "#/components/responses/ForbiddenOrTenantStateRefused",
    });
    expect(create?.["503"]).toEqual({
      $ref: "#/components/responses/UnavailableOrTenantStatusUnresolved",
    });
    for (const [id, responses] of ops) {
      if (id === "platform.ping") continue;
      expect(String((responses["403"] as { $ref: string }).$ref), id).toContain(
        "OrTenantStateRefused",
      );
    }
  });

  it("declares none of the tenant-status gate's responses on the same server without it", async () => {
    const doc = await documentWithTenantGate(false);
    for (const [id, responses] of responsesByOperation(doc)) {
      expect(String((responses["403"] as { $ref: string }).$ref), id).not.toContain("TenantState");
      expect(responses["503"], id).toBeUndefined();
    }
    expect(
      (doc["components"] as Record<string, Record<string, unknown>>)["schemas"]?.[
        "TenantStateProblem"
      ],
    ).toBeUndefined();
  });
});

/**
 * The sibling of `compile.test.ts`' option-forwarding fence, one hop out.
 *
 * That one reads `compile.ts` as text and asserts every option `buildOperateGateway` accepts and
 * `GatewayRuntime` also accepts appears in the `new GatewayRuntime({…})` literal. It was written
 * because ADR-0386's fix was silently dropped at exactly such a literal, and the drop was invisible
 * three ways at once: the caller passes its options inside a conditional **spread**, which bypasses
 * TypeScript's excess-property check; the field is optional on the target; and its default there was
 * the strict one, so the drop produced a *safe* wrong answer rather than a crash.
 *
 * `buildOperateHttpServer` → `buildOperateGateway` is the hop before it, and it is covered **per
 * field and not as a class**: `node.test.ts`' *"is forwarded on again by buildOperateHttpServer,
 * which is the unfenced hop"* pins `allowUncoveredSettlement` by name and says in so many words
 * that the general rule is somebody else's open end. This is that rule. The two compose rather than
 * duplicating — a per-field pin belongs with the wiring chain it is part of, which is why it is in
 * `node.test.ts`, and the class belongs with the literal it is about, which is here.
 *
 * It is ADR-0386's shape with one difference that makes it worse: `allowUncoveredSettlement`
 * defaults to `false` in the compiler, and `false` means **the settlement-coverage guard is not
 * built** — so dropping that spread fails in the *permissive* direction, where ADR-0386's dropped
 * field failed in the strict one. Measured by deleting the three-line spread: `tsc` exits **0**,
 * and **2** of this app's 5,080 tests fail — this fence and that per-field pin, which is the pair
 * doing its job rather than one covering for the other. And the boot line is unaffected by
 * construction, because `node.ts` hands the flag to `surveySettlementCoverage` directly: the survey
 * reads the flag and the guard list is built one hop further in, so a deployment would be told
 * `2 of 3 guarded` with nothing guarded.
 *
 * The unit is the **intersection** of the two interfaces' field names rather than everything the
 * app accepts, which is what keeps it free of a maintained list: only a shared field can be dropped
 * here, and a `notForwarded` map in `compile.test.ts`'s shape would need an entry for every
 * app-only option — ADR-0288's lesson being that such a list is the thing that goes wrong.
 *
 * **Do not restate the three counts here.** The figures move with every option added on either
 * side: this sentence read "the app has 29 options and the gateway 30, 16 are shared" and was 34 /
 * 35 / 18 two increments later, so a reader checking the comment would have found it wrong about
 * all three. The floors below are one-sided for exactly that reason, and the intersection is
 * re-derived on every run — print it from the test if you want today's number.
 *
 * `compile.ts` is read by relative path as **text**, which is the idiom `deployment-defaults.test.ts`
 * in this app already uses for `deploy/`: no build output is consulted, so the fence answers on a
 * fresh checkout, and a path that stopped resolving fails by name rather than silently emptying the
 * population.
 */
/**
 * The two surveys that used to run only at boot, now run wherever a manifest is compiled.
 *
 * `serve()` surveyed the boot pack and printed `[fields]` and `[cursor]`; a tenant's own activated
 * manifest is compiled **inside this function** (ADR-0314) and was surveyed by nothing, so
 * ADR-0339's write-open/read-closed asymmetry and ADR-0357's cursor disclosure were measured for
 * the boot pack and for nothing a tenant ever authored.
 *
 * The register prescribed `applyTenantManifestSchema` and that is refuted: its only caller is
 * built solely under `--store pg-columns` and the shipped compose is `--store pg`, so the check
 * would have been dark on the deployment that ships. This function is reached on every store.
 */
describe("buildOperateHttpServer's manifest surveys", () => {
  function build(over: Partial<Parameters<typeof buildOperateHttpServer>[0]> = {}): void {
    buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: API_KEYS,
      ...over,
    });
  }

  it("reports both surveys to onSurvey, over the manifest it was handed", () => {
    const reports: { sensitive: unknown; cursorDisclosure: unknown }[] = [];
    build({
      onSurvey: (r) => {
        reports.push(r);
      },
    });
    expect(reports).toHaveLength(1);
    const r = reports[0] as {
      sensitive: { totalSensitive: number };
      cursorDisclosure: { verdict: string };
    };
    // `erp-retail` declares classified fields and a sortable classified one, so both halves have a
    // member — a survey over a manifest with neither would pass vacuously.
    expect(r.sensitive.totalSensitive).toBeGreaterThan(0);
    expect(r.cursorDisclosure.verdict).toBe("plaintext_disclosing");
  });

  it("reports the cursor as sealed when the deployment supplies a sealing mode", () => {
    // The same manifest, two answers — which is what makes the report a fact about the DEPLOYMENT
    // and the manifest together rather than about the manifest alone.
    const seen: string[] = [];
    build({
      cursorSealing: { mode: "sealed", sealer: null },
      onSurvey: (r) => {
        seen.push(r.cursorDisclosure.verdict);
      },
    });
    expect(seen).toEqual(["sealed"]);
  });

  it("surveys nothing when nobody reads it", () => {
    // ADR-0341's rule — the producer exists exactly when a consumer does. Not a micro-optimisation:
    // `serve()` surveys the boot manifest itself before this function is reached, because
    // `--classified-write-mask`'s refusal has to fire before anything mounts, so running the
    // surveys here unconditionally would survey the boot pack twice and report it once.
    //
    // The observable is a DELTA and not zero, which is what the first draft of this test asserted
    // and what measuring it refuted: `policyForEntity` has **two** consumers — the redaction
    // registry `buildOperateGateway` builds also resolves it, once per entity that carries a
    // classified field — so "never consulted" was never available. The survey's contribution is
    // one call per entity of the manifest, which is derived here rather than hardcoded.
    const count = (withSurvey: boolean): number => {
      let calls = 0;
      build({
        policyForEntity: () => {
          calls += 1;
          return undefined;
        },
        ...(withSurvey ? { onSurvey: (): undefined => undefined } : {}),
      });
      return calls;
    };
    const entities = (manifest.entities ?? []).length;
    expect(entities).toBeGreaterThan(1);
    expect(count(true) - count(false)).toBe(entities);
  });

  it("consults policyForEntity per entity when a reader is supplied", () => {
    // Per entity and not once with `""`, which is what `surveySensitiveFields` did when it took a
    // declaration. The seam's type permits per-entity variation, its own doc says a per-entity
    // declaration is "expressible later without moving it", and a deployment may supply its own
    // resolver — asked per entity, the survey is right for all three.
    const asked: string[] = [];
    build({
      policyForEntity: (entity) => {
        asked.push(entity);
        return undefined;
      },
      onSurvey: () => undefined,
    });
    // Real entity names, not the empty string the old call passed — which is the whole change.
    expect(asked).not.toContain("");
    // Every entity is asked about. Not an exact set equality, because the redaction registry asks
    // too and its population is the classified-field-bearing subset, so `asked` legitimately
    // carries repeats (measured: 66 calls over 54 entities, the 12 extra being the registry's).
    for (const e of manifest.entities ?? []) expect(asked).toContain(e.name);
  });

  it("reports and never refuses, whatever the surveys find", () => {
    // The one way these differ from the obligation check beside them. A write-open/read-closed
    // field is a capability answer and a plaintext cursor is `CURSOR_DISCLOSURE_MAY_SERVE`-true on
    // every verdict, so a tenant whose manifest has either still gets a working gateway — refusing
    // would take a tenant's whole deployment away over a declaration activation validates
    // (ADR-0348's split).
    expect(() =>
      build({
        onSurvey: () => undefined,
      }),
    ).not.toThrow();
  });
});

describe("buildOperateHttpServer's option forwarding", () => {
  const serverSrc = readFileSync(new URL("./server.ts", import.meta.url), "utf8");
  const compileSrc = readFileSync(
    new URL("../../../packages/operate-runtime/src/compile.ts", import.meta.url),
    "utf8",
  );

  /** The field names declared on an interface, by name, from the source. */
  function interfaceFields(text: string, name: string): readonly string[] {
    const start = text.indexOf(`export interface ${name} `);
    expect(start, `interface ${name} not found`).toBeGreaterThan(-1);
    const open = text.indexOf("{", start);
    let depth = 0;
    let end = open;
    for (let i = open; i < text.length; i += 1) {
      if (text[i] === "{") depth += 1;
      else if (text[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    return [...text.slice(open, end).matchAll(/^\s{2}readonly (\w+)\??:/gm)].map(
      (m) => m[1] as string,
    );
  }

  const accepted = interfaceFields(serverSrc, "BuildOperateHttpServerOptions");
  const gatewayAccepts = new Set([
    ...interfaceFields(compileSrc, "OperateGatewayOptions"),
    ...interfaceFields(compileSrc, "OperateRuntimeOptions"),
  ]);
  const shared = accepted.filter((f) => gatewayAccepts.has(f)).sort();

  it("forwards every option it shares with the gateway", () => {
    const call = serverSrc.indexOf("buildOperateGateway(options.manifest, {");
    expect(call, "the buildOperateGateway call moved").toBeGreaterThan(-1);
    const literal = serverSrc.slice(call, serverSrc.indexOf("\n  });", call));
    expect(literal.length, "the forwarding literal read as empty").toBeGreaterThan(500);

    const dropped = shared.filter((f) => !new RegExp(`\\b${f}\\b`).test(literal));
    expect(
      dropped,
      `these options reach buildOperateHttpServer, are accepted by buildOperateGateway, and are ` +
        `not forwarded to it — so they are silently discarded`,
    ).toEqual([]);
  });

  it("reads both interfaces, so the assertion above is not vacuous", () => {
    // Floors on both sides and on the intersection, because this fence's whole failure mode is a
    // reader that stopped matching: an empty `shared` makes the assertion above pass over nothing.
    expect(accepted.length, "BuildOperateHttpServerOptions read as empty").toBeGreaterThan(20);
    expect(gatewayAccepts.size, "the gateway's option interfaces read as empty").toBeGreaterThan(
      20,
    );
    expect(shared.length, "the shared option set read as empty").toBeGreaterThanOrEqual(16);
    // And the member this fence was written for is in it.
    expect(shared).toContain("allowUncoveredSettlement");
  });
});

describe("OperateHttpServer — a fault is logged under an id and never echoed", () => {
  // The pre-gateway throw is a webhook handler's: a residency lookup no longer throws there (it is
  // advisory and passes an unreadable directory on to the gate).
  function serverWith(webhookThrows: boolean, events: unknown[]): OperateHttpServer {
    const { gateway } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: API_KEYS,
    });
    return new OperateHttpServer({
      gateway,
      edgeTrust: "untrusted",
      onServerError: (event) => events.push(event),
      ...(webhookThrows
        ? {
            webhookRoute: {
              method: "POST" as const,
              path: "/v1/webhooks/stripe",
              handle: async () => {
                throw new Error(`signing secret store unreachable for ${TENANT}`);
              },
            },
          }
        : {}),
    });
  }

  it("answers a pre-gateway throw with a fixed 500 carrying the request id", async () => {
    const events: Array<{ requestId: string; reason: string | null; stage: string | null }> = [];
    const server = serverWith(true, events);
    const res = await server.dispatch(
      {
        method: "POST",
        url: "/v1/webhooks/stripe",
        headers: { "x-tenant-id": TENANT },
        remoteAddress: "203.0.113.1",
      },
      null,
    );
    expect(res.status).toBe(500);
    expect(parse(res.body).type).toBe("https://crossengin.io/errors/internal-server-error");
    const text = new TextDecoder().decode(res.body ?? new Uint8Array());
    expect(text).not.toContain("unreachable");
    expect(text).not.toContain(TENANT);
    expect(res.headers["x-request-id"]).toMatch(/^req_/);
    expect(events).toHaveLength(1);
    expect(events[0]!.requestId).toBe(res.headers["x-request-id"]);
    expect(events[0]!.stage).toBe("dispatch");
    expect(events[0]!.reason).toContain("unreachable");
  });

  it("does not report a request that did not end in a 5xx", async () => {
    const events: unknown[] = [];
    const server = serverWith(false, events);
    const res = await server.dispatch(req("GET", "/v1/products", "key-manager"), null);
    expect(res.status).toBe(200);
    expect(res.headers["x-request-id"]).toMatch(/^req_/);
    expect(events).toHaveLength(0);
  });

  it("logs a write that ended in a 500 under the id the caller was given", async () => {
    class FailingStore extends InMemoryEntityStore {
      override async create(): Promise<never> {
        throw new Error("duplicate key value violates constraint product_secret_idx");
      }
    }
    const { gateway } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new FailingStore(),
      apiKeys: API_KEYS,
    });
    const events: Array<{
      requestId: string;
      status: number;
      operationId: string | null;
      stage: string | null;
    }> = [];
    const server = new OperateHttpServer({
      gateway,
      edgeTrust: "untrusted",
      onServerError: (e) => events.push(e),
    });
    const { raw, bytes } = jsonBody("POST", "/v1/products", "key-manager", PRODUCT);
    const res = await server.dispatch(raw, bytes);
    expect(res.status).toBe(500);
    expect(new TextDecoder().decode(res.body ?? new Uint8Array())).not.toContain(
      "product_secret_idx",
    );
    expect(events).toHaveLength(1);
    expect(events[0]!.requestId).toBe(res.headers["x-request-id"]);
    expect(events[0]!.status).toBe(500);
    expect(events[0]!.operationId).toBe("product.create");
    expect(events[0]!.stage).toBe("dispatch_handler");
  });

  it("logs a 5xx from the webhook route, which never enters the gateway, exactly once", async () => {
    const { gateway } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: API_KEYS,
    });
    const events: Array<{ requestId: string; status: number; stage: string | null; path: string }> =
      [];
    const server = new OperateHttpServer({
      gateway,
      edgeTrust: "untrusted",
      webhookRoute: {
        method: "POST",
        path: "/v1/webhooks/stripe",
        handle: async () => ({
          status: 503,
          headers: { "content-type": "application/json" },
          body: null,
        }),
      },
      onServerError: (e) => events.push(e),
    });
    const raw: RawHttpRequest = {
      method: "POST",
      url: "/v1/webhooks/stripe?sig=secret",
      headers: { host: "api.example.com" },
      remoteAddress: "203.0.113.1",
    };
    const res = await server.dispatch(raw, null);
    expect(res.status).toBe(503);
    expect(events).toHaveLength(1);
    expect(events[0]!.requestId).toBe(res.headers["x-request-id"]);
    expect(events[0]!.stage).toBe("pre_gateway");
    expect(events[0]!.path).toBe("/v1/webhooks/stripe");
  });

  it("mints a distinct id for every request, random beyond the timestamp", async () => {
    const server = serverWith(false, []);
    const ids = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const res = await server.dispatch(req("GET", "/v1/products", "key-manager"), null);
      ids.add(res.headers["x-request-id"]!);
    }
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^req_[a-z0-9]+[0-9a-f]{12}$/);
  });
});

describe("OperateHttpServer — the pre-authentication bound", () => {
  function limited(limit: number): OperateHttpServer {
    return buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: API_KEYS,
      preAuthLimiter: new PreAuthLimiter({ limit, windowSeconds: 60 }, "untrusted", () => 0),
    }).httpServer;
  }

  it("serves up to the bound and answers 429 with retry-after past it, before any credential is checked", async () => {
    const server = limited(2);
    const anonymous = {
      method: "GET",
      url: "/v1/products",
      headers: {},
      remoteAddress: "203.0.113.1",
    };
    expect((await server.dispatch(anonymous, null)).status).toBe(401);
    expect((await server.dispatch(anonymous, null)).status).toBe(401);
    const third = await server.dispatch(anonymous, null);
    expect(third.status).toBe(429);
    expect(third.headers["retry-after"]).toBe("60");
    // A caller with a credential of another shape from the same address keeps its own budget.
    expect((await server.dispatch(req("GET", "/v1/products", "key-manager"), null)).status).toBe(
      200,
    );
  });

  it("is absent unless given, which is the default", async () => {
    const { httpServer } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: API_KEYS,
    });
    const anonymous = {
      method: "GET",
      url: "/v1/products",
      headers: {},
      remoteAddress: "203.0.113.1",
    };
    for (let i = 0; i < 20; i += 1) {
      expect((await httpServer.dispatch(anonymous, null)).status).toBe(401);
    }
  });
});

describe("logGatewayInternalError's tag", () => {
  it("files a failure the caller was answered with as [5xx], and a swallowed one as [post-commit]", () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      logGatewayInternalError(new Error("boom"), {
        requestId: "req_a",
        stage: "dispatch_handler",
        answered: "500",
      });
      logGatewayInternalError(new Error("disk full"), {
        requestId: "req_b",
        stage: "dispatch_handler",
        answered: "success",
      });
    } finally {
      spy.mockRestore();
    }
    expect(lines[0]?.startsWith("[5xx] req_a dispatch_handler")).toBe(true);
    // The caller got a 2xx, so this line must not read as a 5xx an operator would go looking for.
    expect(lines[1]?.startsWith("[post-commit] req_b dispatch_handler")).toBe(true);
    expect(lines[1]).not.toContain("[5xx]");
    expect(lines[1]).toContain(
      "answered 409 until the reservation lease lapses, then may run again",
    );
  });
});

describe("the principal decoration order (ADR-0479)", () => {
  // As text, because the order is a composition in one function and the behaviour it buys is
  // asserted over the real decorations in `abac-attributes.test.ts`: a revoked principal costs one
  // directory call and is never handed attributes. This pins that `server.ts` composes that order.
  const src = readFileSync(new URL("./server.ts", import.meta.url), "utf8");

  it("checks revocation inside the attribute decoration, and the standing check outermost", () => {
    const revocation = src.indexOf("withMembershipRevocationCheck(\n          scopesTrimmed,");
    const attributes = src.indexOf(
      "withAbacAttributes(revocationChecked, options.abac.attributeDirectory)",
    );
    const standing = src.indexOf(
      "withSessionStandingCheck(principalResolver, options.sessionStanding)",
    );
    expect(revocation).toBeGreaterThan(-1);
    expect(attributes).toBeGreaterThan(revocation);
    expect(standing).toBeGreaterThan(attributes);
    expect(src).not.toContain("withMembershipRevocationCheck(\n          withAttributes,");
  });
});
