import { describe, expect, it } from "vitest";

import { asModuleWorker, buildEdgeFetchHandler, fetchToRaw } from "./edge.js";
import { RequestBodyTooLargeError } from "./request-body-limit.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const manifest = await loadBuiltinPack("erp-retail");

function handler() {
  return buildEdgeFetchHandler({
    edgeTrust: "untrusted",
    manifest,
    apiKeys: [
      parseApiKeySpec(`key-cashier:cashier:${TENANT}`),
      parseApiKeySpec(`key-manager:store_manager:${TENANT}`),
    ],
    now: () => new Date("2026-06-03T12:00:00.000Z"),
  }).fetch;
}

const PRODUCT = {
  sku: "SKU-1",
  name: "Milk",
  unit_price: 2,
  unit_cost: 1.1,
  status: "active",
  category: "grocery",
};

function getReq(path: string, key: string): Request {
  return new Request(`https://api.example.com${path}`, {
    method: "GET",
    headers: { "x-api-key": key },
  });
}

function postReq(path: string, key: string, body: unknown): Request {
  return new Request(`https://api.example.com${path}`, {
    method: "POST",
    headers: { "x-api-key": key, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("fetchToRaw", () => {
  it("maps method, url, headers, and the client IP from cf-connecting-ip", async () => {
    const request = new Request("https://api.example.com/v1/products?limit=5", {
      method: "GET",
      headers: { "x-api-key": "k", "cf-connecting-ip": "203.0.113.9" },
    });
    const { raw, body } = await fetchToRaw(request);
    expect(raw.method).toBe("GET");
    expect(raw.url).toContain("/v1/products?limit=5");
    expect(raw.headers["x-api-key"]).toBe("k");
    expect(raw.remoteAddress).toBe("203.0.113.9");
    expect(body).toBeNull();
  });

  it("reads a POST body into bytes", async () => {
    const { body } = await fetchToRaw(postReq("/v1/products", "k", { a: 1 }));
    expect(body).not.toBeNull();
    expect(JSON.parse(new TextDecoder().decode(body!))).toEqual({ a: 1 });
  });

  it("applies a per-route override, parsing the path out of an absolute URL", async () => {
    // ADR-0331, and the step the Node path does not need: `request.url` here is absolute, so a
    // prefix like `/v1/products` would never match it directly.
    const body = new Uint8Array(4096).fill(0x61);
    const request = new Request("https://api.example.com/v1/products", {
      method: "POST",
      headers: { "x-api-key": "k", "content-type": "application/json" },
      body,
    });
    const out = await fetchToRaw(request, 2048, [{ prefix: "/v1/products", bytes: 1024 * 1024 }]);
    expect(out.body?.byteLength).toBe(4096);
  });

  it("does not let an override loosen a route it did not name", async () => {
    const request = new Request("https://api.example.com/v1/orders", {
      method: "POST",
      headers: { "x-api-key": "k", "content-type": "application/json" },
      body: new Uint8Array(4096),
    });
    await expect(
      fetchToRaw(request, 2048, [{ prefix: "/v1/products", bytes: 1024 * 1024 }]),
    ).rejects.toThrow(/too large|exceeds|limit/i);
  });

  it("cannot have its limit widened by a query string", async () => {
    // The path comes from a URL parse, so a query cannot smuggle another route's prefix in.
    const request = new Request("https://api.example.com/v1/orders?x=/v1/products", {
      method: "POST",
      headers: { "x-api-key": "k", "content-type": "application/json" },
      body: new Uint8Array(4096),
    });
    await expect(
      fetchToRaw(request, 2048, [{ prefix: "/v1/products", bytes: 1024 * 1024 }]),
    ).rejects.toThrow(/too large|exceeds|limit/i);
  });

  it("refuses a body over the cap instead of buffering it", async () => {
    // This path called `request.arrayBuffer()` with no limit, so the 10 MiB control existed only on
    // the Node listener — and the edge is the surface actually exposed to the internet.
    const body = new Uint8Array(4096).fill(0x61);
    const request = new Request("https://api.example.com/v1/products", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    await expect(fetchToRaw(request, 1024)).rejects.toThrow(RequestBodyTooLargeError);
  });

  it("answers an oversized request with a 413 problem document, not a 500", async () => {
    const h = buildEdgeFetchHandler({
      edgeTrust: "untrusted",
      manifest,
      apiKeys: [parseApiKeySpec(`k:store_manager:${TENANT}`)],
      maxRequestBodyBytes: 1024,
    });
    const res = await h.fetch(
      new Request("https://api.example.com/v1/products", {
        method: "POST",
        headers: { "x-api-key": "k", "content-type": "application/json" },
        body: new Uint8Array(4096).fill(0x61),
      }),
    );
    expect(res.status).toBe(413);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    const problem = (await res.json()) as { type: string; status: number };
    // The registry's base, not the `/problems/` spelling both transports used before ADR-0473.
    expect(problem.type).toBe("https://crossengin.io/errors/payload-too-large");
    expect(problem.status).toBe(413);
    // Answered before the gateway, so it never passed the security-header stage until the
    // outer finalizer: the headers and an id are on it now.
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);
  });

  it("answers a body that fails mid-read with a fixed 500 naming an id, never the cause", async () => {
    const h = buildEdgeFetchHandler({
      edgeTrust: "untrusted",
      manifest,
      apiKeys: [parseApiKeySpec(`k:store_manager:${TENANT}`)],
    });
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("socket reset at db-internal-host:5432"));
      },
    });
    const logged: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]): void => {
      logged.push(args);
    };
    let res: Response;
    try {
      res = await h.fetch(
        new Request("https://api.example.com/v1/products", {
          method: "POST",
          headers: { "x-api-key": "k", "content-type": "application/json" },
          body: failing,
          duplex: "half",
        } as RequestInit),
      );
    } finally {
      console.error = original;
    }
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).not.toContain("db-internal-host");
    const requestId = res.headers.get("x-request-id");
    expect(requestId).toMatch(/^req_/);
    expect(text).toContain(requestId);
    expect(
      logged.some(
        (line) =>
          String(line[0]).includes(requestId ?? "?") &&
          String(line[0]).includes("db-internal-host"),
      ),
    ).toBe(true);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    // Reported once, by the read path, under the id it minted — the finalizer saw the id and did
    // not report it a second time.
    expect(logged.filter((line) => String(line[0]).startsWith("[5xx] {")).length).toBe(1);
  });
});

describe("createFetchHandler — serving over the Fetch API", () => {
  it("creates then lists a product (manager)", async () => {
    const fetch = handler();
    const created = await fetch(postReq("/v1/products", "key-manager", PRODUCT));
    expect(created.status).toBe(201);

    const list = await fetch(getReq("/v1/products", "key-manager"));
    expect(list.status).toBe(200);
    const parsed = (await list.json()) as { data: Array<Record<string, unknown>> };
    // `unit_cost` is a money field, `decimal(13, 3)` since ADR-0528: it leaves the gateway as its canonical wire string.
    expect(parsed.data[0]).toMatchObject({ sku: "SKU-1", unit_cost: "1.100" });
  });

  it("redacts unit_cost for a cashier (classification at the edge)", async () => {
    const fetch = handler();
    await fetch(postReq("/v1/products", "key-manager", PRODUCT));
    const list = await fetch(getReq("/v1/products", "key-cashier"));
    const parsed = (await list.json()) as { data: Array<Record<string, unknown>> };
    expect(parsed.data[0]).not.toHaveProperty("unit_cost");
    expect(parsed.data[0]).toMatchObject({ sku: "SKU-1" });
  });

  it("keeps the gateway's own headers on a response it answered", async () => {
    const fetch = handler();
    const res = await fetch(getReq("/v1/products", "key-manager"));
    expect(res.status).toBe(200);
    expect(res.headers.get("strict-transport-security")).toContain("max-age=");
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);
  });

  it("puts the headers and an id on an answer the serving core gave before the gateway", async () => {
    // A 405 for an unknown method is answered by `dispatchUnguarded`, ahead of the gateway, so it
    // never passed the security-header stage — the outer finalizer is the only thing adding them.
    const fetch = handler();
    const res = await fetch(
      new Request("https://api.example.com/v1/products", { method: "PROPFIND" }),
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-request-id")).toMatch(/^req_/);
    // On the registry's base, as the login's 405 already was (the review's finding).
    expect(((await res.json()) as { type: string }).type).toBe(
      "https://crossengin.io/errors/method-not-allowed",
    );
  });

  it("401s an unknown API key (fail-closed)", async () => {
    const res = await handler()(getReq("/v1/products", "key-nobody"));
    expect(res.status).toBe(401);
  });

  it("paginates with ?limit and an opaque cursor", async () => {
    const fetch = handler();
    for (const p of [
      { sku: "A", name: "Apple" },
      { sku: "B", name: "Banana" },
      { sku: "C", name: "Cherry" },
    ]) {
      await fetch(
        postReq("/v1/products", "key-manager", {
          ...p,
          unit_price: 1,
          unit_cost: 0.5,
          status: "active",
          category: "grocery",
        }),
      );
    }
    const first = await fetch(getReq("/v1/products?limit=2", "key-manager"));
    const body = (await first.json()) as { data: unknown[]; page: { nextCursor: string | null } };
    expect(body.data).toHaveLength(2);
    expect(body.page.nextCursor).not.toBeNull();
  });
});

describe("asModuleWorker", () => {
  it("exposes a { fetch } default-export shape", async () => {
    const worker = asModuleWorker(handler());
    const res = await worker.fetch(getReq("/v1/products", "key-manager"));
    expect(res.status).toBe(200);
  });
});

describe("ADR-0632: the edge adapter answers traceparent as the Node listener does", () => {
  const CALLER_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
  const CALLER = `00-${CALLER_TRACE}-00f067aa0ba902b7-01`;
  const RESPONSE = /^00-([0-9a-f]{32})-[0-9a-f]{16}-0[01]$/;

  it("restarts the trace by default and answers traceresponse naming the new one", async () => {
    const res = await handler()(
      new Request("https://api.example.com/v1/products", {
        headers: { "x-api-key": "key-manager", traceparent: CALLER },
      }),
    );
    expect(res.status).toBe(200);
    const answered = res.headers.get("traceresponse") ?? "";
    expect(answered).toMatch(RESPONSE);
    expect(RESPONSE.exec(answered)?.[1]).not.toBe(CALLER_TRACE);
  });

  it("continues the caller's trace under honour", async () => {
    const h = buildEdgeFetchHandler({
      edgeTrust: "untrusted",
      manifest,
      apiKeys: [parseApiKeySpec(`k:store_manager:${TENANT}`)],
      incomingTraceparent: "honour",
    });
    const res = await h.fetch(
      new Request("https://api.example.com/v1/products", {
        headers: { "x-api-key": "k", traceparent: CALLER },
      }),
    );
    expect(RESPONSE.exec(res.headers.get("traceresponse") ?? "")?.[1]).toBe(CALLER_TRACE);
    expect(h.observability.tracing).toBe("propagated_not_exported");
  });

  it("answers traceresponse on a refusal made before the gateway", async () => {
    const h = buildEdgeFetchHandler({
      edgeTrust: "untrusted",
      manifest,
      apiKeys: [parseApiKeySpec(`k:store_manager:${TENANT}`)],
      maxRequestBodyBytes: 1024,
    });
    const res = await h.fetch(
      new Request("https://api.example.com/v1/products", {
        method: "POST",
        headers: { "x-api-key": "k", "content-type": "application/json" },
        body: new Uint8Array(4096).fill(0x61),
      }),
    );
    expect(res.status).toBe(413);
    expect(res.headers.get("traceresponse")).toMatch(RESPONSE);
  });
});

describe("ADR-0650: the edge adapter exports spans when given a collector and propagates through tracedFetch", () => {
  const RESPONSE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$/;

  function tokenWithKid(kid: string): string {
    const enc = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
    return `${enc({ alg: "EdDSA", typ: "JWT", kid })}.${enc({ sub: "x" })}.${Buffer.from("sig").toString("base64url")}`;
  }

  it("sends the request's spans after the response through waitUntil, with the outbound call as a child", async () => {
    const calls: { url: string; headers: Headers; body: string }[] = [];
    const hostFetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : "",
      });
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    let traced: typeof fetch | null = null;
    const h = buildEdgeFetchHandler({
      edgeTrust: "untrusted",
      manifest,
      apiKeys: [parseApiKeySpec(`k:store_manager:${TENANT}`)],
      jwt: {
        jwksProvider: {
          getPublicKeyForKid: async () => {
            // An outbound call made while serving the request, as an injected JWKS provider would.
            await traced!("https://idp.example/jwks");
            return null;
          },
        },
        issuer: "https://idp.example",
        audience: "crossengin",
        requiredClaims: new Set(["exp", "iss", "aud"]),
      },
      otlp: { endpoint: "https://collector.example", headers: { authorization: "Bearer t" } },
      fetch: hostFetch,
    });
    traced = h.tracedFetch;
    expect(h.observability.tracing).toBe("exported_per_request");
    const pending: Promise<unknown>[] = [];
    const res = await h.fetch(
      new Request("https://api.example.com/v1/products", {
        headers: { authorization: `Bearer ${tokenWithKid("k1")}` },
      }),
      { waitUntil: (p) => pending.push(p) },
    );
    expect(res.status).toBe(401);
    const answered = RESPONSE.exec(res.headers.get("traceresponse") ?? "");
    expect(answered).not.toBeNull();
    const traceId = answered![1]!;
    // The outbound call carried a child of the request's span.
    const outbound = calls.find((c) => c.url === "https://idp.example/jwks");
    expect(RESPONSE.exec(outbound?.headers.get("traceparent") ?? "")?.[1]).toBe(traceId);
    // The export was handed to waitUntil rather than awaited on the request's path.
    expect(pending).toHaveLength(1);
    await Promise.all(pending);
    const exported = calls.find((c) => c.url === "https://collector.example/v1/traces");
    expect(exported?.headers.get("authorization")).toBe("Bearer t");
    expect(exported?.body).toContain(traceId);
    expect(exported?.body).toContain("HTTP GET");
    // The export went through the host's own fetch untraced: it carries no traceparent.
    expect(exported?.headers.get("traceparent")).toBeNull();
  });

  it("does not touch the host's global fetch, and omit withholds the outbound header", async () => {
    const before = globalThis.fetch;
    const seen: Headers[] = [];
    const h = buildEdgeFetchHandler({
      edgeTrust: "untrusted",
      manifest,
      apiKeys: [parseApiKeySpec(`k:store_manager:${TENANT}`)],
      outboundTraceparent: "omit",
      fetch: (async (_i: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen.push(new Headers(init?.headers));
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    expect(globalThis.fetch).toBe(before);
    await h.tracedFetch("https://example.test/x");
    expect(seen[0]?.get("traceparent")).toBeNull();
    expect(h.observability.tracing).toBe("propagated_not_exported");
  });

  it("asModuleWorker passes the execution context through", async () => {
    const pending: Promise<unknown>[] = [];
    const worker = asModuleWorker(
      buildEdgeFetchHandler({
        edgeTrust: "untrusted",
        manifest,
        apiKeys: [parseApiKeySpec(`k:store_manager:${TENANT}`)],
        otlp: { endpoint: "https://collector.example" },
        fetch: (async () => new Response("{}", { status: 200 })) as typeof fetch,
      }).fetch,
    );
    const res = await worker.fetch(getReq("/v1/products", "k"), {}, {
      waitUntil: (p) => pending.push(p),
    });
    expect(res.status).toBe(200);
    expect(pending).toHaveLength(1);
  });
});

