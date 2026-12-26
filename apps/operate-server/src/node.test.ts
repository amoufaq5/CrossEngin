import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { resolve } from "node:path";
import { JOB_PRODUCERS, JOB_SERVICE_VERDICTS } from "@crossengin/jobs";
import { InMemoryEntityStore } from "@crossengin/operate-runtime";
// The workspace's own comment stripper, shared by all twelve strategy rules. Not a local copy: a
// `}` inside a doc comment unbalances the brace matcher below, and `stripComments` is the one
// implementation whose regex-literal hazard has already been found and fixed (ADR-0356).
import { stripComments } from "@crossengin/testing/strategy";
import { describe, expect, it, vi } from "vitest";

import { parseServeArgs } from "./cli.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { buildOperateHttpServer } from "./server.js";
import {
  auditEmitterAvailable,
  createNodeRequestListener,
  serve,
  type NodeReqLike,
  type NodeResLike,
} from "./node.js";

// Random per run, so no fixed secret-shaped literal sits in the tree (ADR-0420).
const STRONG_KEY = randomBytes(32).toString("hex");
const TENANT = "00000000-0000-4000-8000-000000000001";
const manifest = await loadBuiltinPack("erp-retail");

function httpServer() {
  return buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store: new InMemoryEntityStore(),
    apiKeys: [parseApiKeySpec(`key-manager:store_manager:${TENANT}`)],
    now: () => new Date("2026-06-03T12:00:00.000Z"),
  }).httpServer;
}

function mockReq(opts: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: Uint8Array | null;
}): NodeReqLike {
  const chunks = opts.body ? [opts.body] : [];
  return {
    method: opts.method,
    url: opts.url,
    headers: opts.headers ?? {},
    socket: { remoteAddress: "203.0.113.1" },
    async *[Symbol.asyncIterator]() {
      for (const c of chunks) yield c;
    },
  };
}

function mockRes(): NodeResLike & {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array | null;
} {
  return {
    status: 0,
    headers: {},
    body: null,
    writeHead(status: number, headers?: Record<string, string>) {
      this.status = status;
      this.headers = headers ?? {};
    },
    end(chunk?: Uint8Array) {
      this.body = chunk ?? null;
    },
  };
}

describe("createNodeRequestListener", () => {
  it("serves a GET through the Node glue", async () => {
    const listener = createNodeRequestListener(httpServer());
    const res = mockRes();
    await listener(
      mockReq({ method: "GET", url: "/v1/products", headers: { "x-api-key": "key-manager" } }),
      res,
    );
    expect(res.status).toBe(200);
    const parsed = JSON.parse(new TextDecoder().decode(res.body ?? new Uint8Array())) as {
      data: unknown[];
    };
    expect(Array.isArray(parsed.data)).toBe(true);
  });

  it("rejects a body over MAX_REQUEST_BODY_BYTES with 413 before dispatch", async () => {
    const listener = createNodeRequestListener(httpServer());
    const res = mockRes();
    const megabyte = new Uint8Array(1024 * 1024);
    const req: NodeReqLike = {
      method: "POST",
      url: "/v1/products",
      headers: { "x-api-key": "key-manager", "content-type": "application/json" },
      socket: { remoteAddress: "203.0.113.1" },
      async *[Symbol.asyncIterator]() {
        for (let i = 0; i < 11; i++) yield megabyte;
      },
    };
    await listener(req, res);
    expect(res.status).toBe(413);
    expect(res.headers["content-type"]).toBe("application/problem+json");
    const parsed = JSON.parse(new TextDecoder().decode(res.body ?? new Uint8Array())) as {
      status: number;
    };
    expect(parsed.status).toBe(413);
  });

  it("applies a per-route override, bounding the read before dispatch", async () => {
    // ADR-0331. The default is deliberately tiny here, which is the posture the feature exists to
    // enable: one platform-wide number has to be the largest legitimate body in the deployment,
    // and that figure then applies to every cheap endpoint.
    const listener = createNodeRequestListener(httpServer(), 2048, [
      { prefix: "/v1/products", bytes: 1024 * 1024 },
    ]);
    const res = mockRes();
    const body = new TextEncoder().encode(
      JSON.stringify({
        sku: "S1",
        name: "A".repeat(4000),
        unit_price: 2,
        unit_cost: 1,
        status: "active",
        category: "grocery",
      }),
    );
    await listener(
      mockReq({
        method: "POST",
        url: "/v1/products",
        headers: { "x-api-key": "key-manager", "content-type": "application/json" },
        body,
      }),
      res,
    );
    // Over the 2 KiB default, under the route's 1 MiB — so it is read, not refused.
    expect(body.byteLength).toBeGreaterThan(2048);
    expect(res.status).not.toBe(413);
  });

  it("still refuses a route the override does not cover", async () => {
    // The other half: an override must not loosen anything it did not name.
    const listener = createNodeRequestListener(httpServer(), 2048, [
      { prefix: "/v1/products", bytes: 1024 * 1024 },
    ]);
    const res = mockRes();
    const chunk = new Uint8Array(4096);
    await listener(
      mockReq({
        method: "POST",
        url: "/v1/orders",
        headers: { "x-api-key": "key-manager", "content-type": "application/json" },
        body: chunk,
      }),
      res,
    );
    expect(res.status).toBe(413);
  });

  it("cannot have its limit widened by a query string", async () => {
    // The matcher cuts the query before matching, so appending one cannot select another route's
    // allowance — nor make a non-matching path match.
    const listener = createNodeRequestListener(httpServer(), 2048, [
      { prefix: "/v1/products", bytes: 1024 * 1024 },
    ]);
    const res = mockRes();
    await listener(
      mockReq({
        method: "POST",
        url: "/v1/orders?x=/v1/products",
        headers: { "x-api-key": "key-manager", "content-type": "application/json" },
        body: new Uint8Array(4096),
      }),
      res,
    );
    expect(res.status).toBe(413);
  });

  it("collects a POST body and creates a record", async () => {
    const listener = createNodeRequestListener(httpServer());
    const res = mockRes();
    const body = new TextEncoder().encode(
      JSON.stringify({
        sku: "S1",
        name: "A",
        unit_price: 2,
        unit_cost: 1,
        status: "active",
        category: "grocery",
      }),
    );
    await listener(
      mockReq({
        method: "POST",
        url: "/v1/products",
        headers: { "x-api-key": "key-manager", "content-type": "application/json" },
        body,
      }),
      res,
    );
    expect(res.status).toBe(201);
  });

  // The listener's 500 carried `err.message` as its `detail`, and the dispatch target is reached
  // before any authentication, so whatever a fault said — a host, a table, a tenant id — went to
  // an anonymous caller. The cause is logged under an id; the caller gets the id and nothing else.
  it("answers a thrown dispatch with a fixed 500 naming a request id, never the exception", async () => {
    const secret = `connect ECONNREFUSED 10.0.0.7:5432 for tenant ${TENANT}`;
    const listener = createNodeRequestListener({
      dispatch: async () => {
        throw new Error(secret);
      },
    });
    const res = mockRes();
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let logged = "";
    try {
      await listener(mockReq({ method: "GET", url: "/v1/products?api_key=nope" }), res);
      logged = spy.mock.calls.map((c) => String(c[0])).join("\n");
    } finally {
      spy.mockRestore();
    }
    expect(res.status).toBe(500);
    const text = new TextDecoder().decode(res.body ?? new Uint8Array());
    expect(text).not.toContain("ECONNREFUSED");
    expect(text).not.toContain(TENANT);
    const id = res.headers["x-request-id"];
    expect(id).toMatch(/^req_[A-Za-z0-9_-]{8,64}$/);
    expect(JSON.parse(text)).toMatchObject({ status: 500, extensions: { requestId: id } });
    expect(logged).toContain(id!);
    expect(logged).toContain("ECONNREFUSED");
    expect(logged).not.toContain("api_key=nope");
  });

  it("does not reject when the fallback response itself cannot be written", async () => {
    const listener = createNodeRequestListener({
      dispatch: async () => {
        throw new Error("boom");
      },
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await expect(
        listener(mockReq({ method: "GET", url: "/" }), {
          writeHead: () => {
            throw new Error("ERR_HTTP_HEADERS_SENT");
          },
          end: () => undefined,
        }),
      ).resolves.toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("serve — real loopback boot", () => {
  it("boots a listening server and answers a request", async () => {
    const running = await serve(
      // A token the M-28 entropy floor admits: the boot now refuses a guessable api-key token.
      parseServeArgs([
        "--pack",
        "erp-retail",
        "--port",
        "0",
        "--api-key",
        `${STRONG_KEY}:store_manager:${TENANT}`,
      ]),
    );
    try {
      const status = await get(running.port, "/v1/products", STRONG_KEY);
      expect(status).toBe(200);
    } finally {
      await running.close();
    }
  });

  it("refuses to boot on a guessable api-key token unless --allow-weak-api-keys says so (M-28)", async () => {
    await expect(
      serve(
        parseServeArgs([
          "--pack",
          "erp-retail",
          "--port",
          "0",
          "--api-key",
          `key-manager:store_manager:${TENANT}`,
        ]),
      ),
    ).rejects.toThrow(/--allow-weak-api-keys/);
    const running = await serve(
      parseServeArgs([
        "--pack",
        "erp-retail",
        "--port",
        "0",
        "--api-key",
        `key-manager:store_manager:${TENANT}`,
        "--allow-weak-api-keys",
      ]),
    );
    try {
      expect(await get(running.port, "/v1/products", "key-manager")).toBe(200);
    } finally {
      await running.close();
    }
  });
});

describe("auditEmitterAvailable", () => {
  /**
   * The flags whose features write an audit row. Kept as a list only to assert that **none of them
   * matters any more** (ADR-0327).
   *
   * `needsAuditEmitter` used to enumerate these and answer false for anything missing, and the
   * enumeration was wrong three times. The third time got through a per-flag test exactly like the
   * one below: `--deletion-escalation-config` was in the test's list and **absent from the
   * predicate**, and the test still passed because the parser turns `--deletion-request-routes` on
   * alongside it. A hand-maintained list cannot catch a flag missing from both copies of itself.
   */
  const AUDIT_WRITING_ARGS: ReadonlyArray<readonly string[]> = [
    ["--ai-design"],
    ["--per-tenant-manifests"],
    // `--design-review` travels with its prerequisite since ADR-0368: the CLI refuses it alone,
    // because `source: "ai"` is the only producer of a reviewable proposal, so a reviewer without
    // the Architect is a console over a queue that can never be non-empty. The pair is still one
    // entry here — the list is "each audit-writing flag", and the flag is what writes the row.
    ["--design-review", "--ai-design"],
    ["--audit-read-routes"],
    ["--tenant-erasure-routes"],
    ["--tenant-deletion-routes"],
    ["--deletion-request-routes"],
    ["--deletion-runner-ms", "60000"],
    ["--deletion-escalation-config", "/tmp/deletion-escalation.json"],
    ["--integrity-proof-config", "/tmp/proof.json"],
  ];

  const base = ["--pack", "erp-retail", "--port", "0", "--store", "pg"];

  it("is true for a Postgres server with no audit-writing feature at all", () => {
    // The whole change: an emitter exists because there is a database to write to, not because
    // somebody remembered to add a flag to a list.
    expect(auditEmitterAvailable(parseServeArgs(base))).toBe(true);
  });

  it("is true for each audit-writing flag, by construction rather than by enumeration", () => {
    for (const args of AUDIT_WRITING_ARGS) {
      expect(auditEmitterAvailable(parseServeArgs([...base, ...args])), args.join(" ")).toBe(true);
    }
  });

  it("is false without a Postgres store, which is the only condition that was ever real", () => {
    const memory = ["--pack", "erp-retail", "--port", "0"];
    expect(auditEmitterAvailable(parseServeArgs(memory))).toBe(false);
    // And the CLI refuses the combination outright rather than leaving it to this predicate — a
    // stronger guarantee than the gate ever gave, and the reason the gate had nothing left to do.
    expect(() => parseServeArgs([...memory, "--audit-read-routes"])).toThrow(/require a Postgres/);
  });

  it("does not depend on any flag, so a feature added tomorrow cannot omit itself", () => {
    // Every flag combination answers the same thing: the store decides. This is the assertion the
    // old per-flag loop could not make, and the reason the list above is now evidence rather than
    // a gate.
    const all = AUDIT_WRITING_ARGS.flatMap((a) => [...a]);
    expect(auditEmitterAvailable(parseServeArgs([...base, ...all]))).toBe(
      auditEmitterAvailable(parseServeArgs(base)),
    );
  });
});

// Local helper for the loopback test -----------------------------------------

function get(port: number, path: string, apiKey: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method: "GET", headers: { "x-api-key": apiKey } },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("the two durable job producers report their failures", () => {
  /**
   * `JobScheduler` and `PostgresEntityEventSink` both route **every** failure to an `onError`
   * callback — the scheduler's own doc comment says "a per-tenant enqueue error is routed to
   * `onError` and the loop continues" — and `serve()` constructed both without one. That made the
   * only failure either has completely silent, and the failure is not hypothetical:
   * `meta.job_runs` carries one `ALL`-scope tenant-isolation policy and no platform arm while both
   * producers issue an unscoped `conn.query`, so as any non-owner role the INSERT is refused
   * `42501`. Measured on a live cluster before the fix: the scheduler wrote 0 rows and logged 0
   * lines over 8 ticks, and `POST /v1/leads` answered **201** with the record stored, no job run
   * enqueued and nothing logged — while the boot survey went on reporting that runs accumulate.
   *
   * Pinned by reading the file as text because both constructions live inside `serve()`, which
   * needs a live Postgres and a bound port to reach. That is this app's own idiom for a wiring
   * fact a unit test cannot hold (`unique-enforcement.test.ts`, `token-mint.test.ts`).
   */
  const src = readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8");

  it("passes onError to the cron scheduler", () => {
    const ctor = src.slice(src.indexOf("jobScheduler = new JobScheduler({"));
    expect(ctor.slice(0, ctor.indexOf("});")), "JobScheduler construction").toContain("onError:");
  });

  it("passes onError to the entity-event sink", () => {
    const ctor = src.slice(src.indexOf("new PostgresEntityEventSink("));
    expect(ctor.slice(0, ctor.indexOf("});")), "PostgresEntityEventSink construction").toContain(
      "onError:",
    );
  });

  it("names a remedy in both, because the measured cause has one", () => {
    // ADR-0334's rule: naming a fix that would not work is worse than naming none — and here one
    // works, so it is named. A bare "enqueue failed" would send an operator to the job handlers.
    //
    // ADR-0389 **replaced** the remedy both messages name, and the replacement is why this test's
    // own premise had to be re-read rather than left alone. They used to say *own the table or
    // bypass its policy*, which was the measured cause while the enqueue was an unscoped
    // `conn.query`. The enqueue now sets `app.current_tenant_id` from the row's own tenant, so that
    // advice became unnecessary **and** the opposite of the least-privilege direction the fix
    // supports — ADR-0334's own rule turned against the sentence it had justified. What a 42501 on
    // this path can still mean is a missing table-level GRANT, which is what they name now. The
    // assertion is unchanged because it pins the *presence* of a named cause, not its content.
    for (const prefix of ["[schedule] enqueue failed", "[entity-events] enqueue failed"]) {
      const at = src.indexOf(prefix);
      expect(at, prefix).toBeGreaterThan(-1);
      expect(src.slice(at, at + 400), prefix).toContain("42501");
    }
  });
});

describe("serve() — the pre-auth bound reaches the login route", () => {
  /**
   * The login is an interceptor in front of `OperateHttpServer.dispatch`, which is where the
   * pre-auth bound was first applied — so the one route that verifies a password, the work the
   * bound exists to cap, was outside it. Read as text for the fence above's reason: the wrapper is
   * built inside `serve()`.
   */
  const src = readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8");

  it("checks the bound before the login interceptor runs, for the login path only", () => {
    const at = src.indexOf('mountedOutOfRegistry.add("credential_login");');
    expect(at).toBeGreaterThan(-1);
    const wrapper = src.slice(at, src.indexOf("(await login(raw, body))", at));
    expect(wrapper).toContain("isAuthTokenPath(raw.url)");
    expect(wrapper).toContain("preAuthLimiter.check(raw)");
    expect(wrapper).toContain("preAuthLimitedResponse(");
  });
});

describe("serve() — the settlement coverage flag reaches both gateways and the survey", () => {
  /**
   * ADR-0386's class: `buildOperateHttpServer` forwards options **one named field at a time**, and
   * a field it does not name is dropped in silence — invisible to `tsc` because the caller passes
   * them inside a conditional spread (which bypasses the excess-property check), invisible to the
   * boot line because the line reads the flag while the request path reads the dropped option, and
   * invisible to every test because the default there is the *safe* value. Measured once in that
   * increment on `requiredJwtClaims`; the same three mechanisms hold here.
   *
   * Read as text for the reason the fence above it is: both constructions live inside `serve()`,
   * which needs a bound port to reach, and no type can ask whether a field was forwarded — a
   * forwarded field and an absent one are identical to the type system.
   */
  const src = readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8");

  it("forwards it to the boot gateway and to the per-tenant one", () => {
    // Both, and the per-tenant one is the half ADR-0340 established has to be covered: a tenant's
    // own activated manifest can declare a settleable document, and a guard built only for the boot
    // manifest would leave exactly the tenant-authored one unguarded.
    //
    // Each call's own option literal, not a count of the field across the file: the first draft
    // asserted `toHaveLength(2)` over the whole source and read **3**, because the survey call
    // passes the same field under the same name. A count would have been satisfied by three
    // forwards and no survey, or by two surveys and one gateway.
    const sites = [...src.matchAll(/buildOperateHttpServer\(\{/g)].map((m) => m.index ?? -1);
    expect(sites).toHaveLength(2);
    for (const at of sites) {
      // Bounded by a slice rather than by a brace matcher: these literals nest, so the first
      // `});` is not the end of the call — the window is generous and the field is unique enough
      // that a hit inside it is a hit in this call.
      expect(src.slice(at, at + 6000), `buildOperateHttpServer at ${at.toString()}`).toContain(
        "allowUncoveredSettlement: options.allowUncoveredSettlement",
      );
    }
  });

  it("surveys it at boot, so a deployment is told which documents are unguarded", () => {
    // The whole defect was a silence, so the flag suppressing the guard must not suppress the
    // report. `surveySettlementCoverage` is called with the flag rather than with `false`.
    const at = src.indexOf("surveySettlementCoverage(manifest, {");
    expect(at).toBeGreaterThan(-1);
    expect(src.slice(at, at + 180)).toContain(
      "allowUncoveredSettlement: options.allowUncoveredSettlement",
    );
  });

  it("is forwarded on again by server.ts, the hop that IS class-fenced", () => {
    // This comment used to say the opposite, and it was wrong when it was written — corrected here
    // because a reader following it would write a fence that already exists and skip the hop that
    // genuinely has none. Three corrections, each measured:
    //
    //   1. It named `CompileOperateServerOptions`, which has **one** occurrence in the whole
    //      workspace: that comment. The real pair is `OperateRuntimeOptions` /
    //      `OperateGatewayOptions`, and `server.ts` calls `buildOperateGateway`, not
    //      `compileOperateServer`.
    //   2. It called this hop unfenced. `server.test.ts` fences it as a class, over the
    //      **intersection** of `BuildOperateHttpServerOptions` with
    //      `OperateGatewayOptions ∪ OperateRuntimeOptions` — the union, so inherited fields are
    //      seen. `git log -S` puts that fence and this comment in the **same commit**
    //      (`8805614`), so the general rule it called another package's open end arrived with it.
    //   3. The hop with no class fence is the one this very block covers per field: `serve()` →
    //      `buildOperateHttpServer`. Nothing compares `node.ts`' two option literals against what
    //      `BuildOperateHttpServerOptions` accepts, which is why each field needs its own pin and
    //      why `adminRoles` sat dropped at both literals for four phases.
    //
    // Read from `node.test.ts` rather than from a `server.test.ts` block because the subject is
    // one wiring chain and splitting the assertions across two files is how half of one gets
    // forgotten.
    const serverSrc = readFileSync(resolve(import.meta.dirname, "./server.ts"), "utf8");
    expect(serverSrc).toContain("readonly allowUncoveredSettlement?: boolean;");
    expect(serverSrc).toContain("{ allowUncoveredSettlement: options.allowUncoveredSettlement }");
  });

  it("chooses the log level from the report rather than from the flag", () => {
    // `settlementCoverageIsSuspect` reads the same list the verdict is computed from, so the level
    // an operator sees and the verdict they read cannot disagree — and a level keyed on the flag
    // would print `info` for a document whose guard is absent for another reason, or for a return
    // whose own remittance posting is unwired (ADR-0467).
    const at = src.indexOf("const settlementLine = formatSettlementCoverageReport");
    expect(at).toBeGreaterThan(-1);
    const after = src.slice(at, at + 300);
    expect(after).toContain("settlementCoverageIsSuspect(settlementCoverage)");
    expect(after).toContain("console.warn(settlementLine)");
    expect(after).toContain("console.info(settlementLine)");
  });
});

describe("serve() — the [tax-remittance] line is said at boot and per tenant (ADR-0467)", () => {
  /**
   * Text fences, for the reason the block above reads `node.ts` as text: both calls sit inside
   * `serve()`, which needs a bound port, and whether a line is printed is not a type. The two
   * readers are the boot manifest and each tenant's own activated manifest — the second is the one
   * that matters for a tenant whose design drops a remittance field, since the posting gates on the
   * manifest that gateway serves and not on the deployment's.
   */
  const src = readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8");

  it("prints the boot line either way, at a level chosen by the shared predicate", () => {
    const at = src.indexOf("const taxRemittanceLine = formatTaxRemittanceWiring(manifest)");
    expect(at).toBeGreaterThan(-1);
    const after = src.slice(at, at + 240);
    expect(after).toContain("taxRemittanceWiringIsSuspect(manifest)");
    expect(after).toContain("console.warn(taxRemittanceLine)");
    expect(after).toContain("console.info(taxRemittanceLine)");
  });

  it("asks each tenant's onSurvey about the manifest that gateway serves", () => {
    const at = src.indexOf("onSurvey: (report): void => {");
    expect(at).toBeGreaterThan(-1);
    // `served`, not `tenantManifest`: under `--store pg-columns` the registry may serve a different
    // applied manifest than the one just activated, and the effects gate on what is served.
    // 1800 rather than 900: the callback first renders the per-tenant survey (ADR-0472); 2400 since
    // that survey is also handed the design's job report (ADR-0548).
    const body = src.slice(at, at + 2400);
    expect(body).toContain("formatTenantTaxRemittanceWiring(tenantId, served)");
    expect(body).toContain("surveyTenantManifest(served, report,");
    // Exactly one onSurvey: the boot literal must not survey (it would report the boot pack twice).
    expect([...src.matchAll(/onSurvey: \(report\): void =>/g)]).toHaveLength(1);
  });
});

describe("serve() — the tenant-settings grant reaches both gateways", () => {
  /**
   * The sibling block above explains the mechanism; this is the same pin for `adminRoles`, and it
   * is the field that proved the mechanism rather than merely being exposed to it. `adminRoles` has
   * existed on `BuildOperateHttpServerOptions` and been forwarded by `server.ts` since ADR-0103, and
   * `node.ts` passed it at **neither** literal — so `compileOperateServer`'s own
   * `?? DEFAULT_ADMIN_ROLES` default (`["erp_admin"]`) governed `/v1/admin/settings` on every
   * deployment there is, with no flag able to name it and no boot line announcing it.
   *
   * The drop was invisible three ways, which is ADR-0386's triple: `tsc` cannot see it because the
   * option is optional and the caller spreads conditionally; no boot line contradicted it because
   * there was no boot line; and no test caught it because the default is a *working* value for every
   * shipped pack — all seven declare `erp_admin`. What it was wrong about is the *credential*:
   * `deploy/.env.example` grants the bootstrap operator `platform_admin`, which no pack declares, so
   * the documented operator met a 403 on a page the sidebar links to with no role gate.
   */
  const src = readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8");

  it("forwards it to the boot gateway and to the per-tenant one", () => {
    // Both, for ADR-0340's reason: `settingsStore` is passed at the per-tenant literal too, so
    // `/v1/admin/settings` is mounted on a tenant's own gateway and a grant wired only at the boot
    // one would leave exactly the tenant-authored manifest governed by the hardcoded default.
    //
    // Bounded by the NEXT call site rather than by a fixed window, which the sibling block above
    // uses and which silently cannot reach this field: the per-tenant literal's own comments run
    // past 6000 characters, so a generous-looking slice ends before `settingsStore` — the first
    // draft of this test failed for that reason and not because the field was missing. A pair of
    // assertions keeps it exact: the forward appears exactly twice in the file, and one of the two
    // falls in each site's span.
    // And NOT a count of the field across the file, which the sibling block's own comment warns
    // about three lines up and which the first draft of this test did anyway: there are **three**
    // occurrences of `adminRoles: options.adminRoles`, because the boot line reads the same option
    // under the same name. A count would also have been satisfied by three forwards and no boot
    // line, which is the half the `says the grant at boot` test below pins.
    const sites = [...src.matchAll(/buildOperateHttpServer\(\{/g)].map((m) => m.index ?? -1);
    expect(sites).toHaveLength(2);
    const bounds = [
      [sites[0] ?? 0, sites[1] ?? src.length],
      [sites[1] ?? 0, src.length],
    ] as const;
    for (const [from, to] of bounds) {
      expect(src.slice(from, to), `buildOperateHttpServer at ${from.toString()}`).toContain(
        "adminRoles: options.adminRoles",
      );
    }
  });

  it("is declared and forwarded by server.ts without an `as never`", () => {
    const serverSrc = readFileSync(resolve(import.meta.dirname, "./server.ts"), "utf8");
    expect(serverSrc).toContain("readonly adminRoles?: readonly string[];");
    expect(serverSrc).toContain("{ adminRoles: options.adminRoles as readonly RoleName[] }");
    // The cast is needed (`RoleName` is branded) and `as never` is not the cast: it accepts any
    // type at all, so it would have validated nothing if this field's type changed — ADR-0362's
    // annotation-standing-in-for-a-check, in the forwarding literal for precisely this field.
    expect(serverSrc, "adminRoles went back to `as never`, which accepts any type").not.toContain(
      "adminRoles: options.adminRoles as never",
    );
  });

  it("says the grant at boot, which was the half with no surface at all", () => {
    // The silence was the defect: every sibling grant prints a line and this one printed nothing,
    // so an operator's first and only signal was the 403.
    const at = src.indexOf("const adminGrant = formatAdminGrant({");
    expect(at).toBeGreaterThan(-1);
    const after = src.slice(at, at + 400);
    expect(after).toContain("adminRoles: options.adminRoles");
    expect(after).toContain("manifestRoleNames");
    // Unconditional — not inside an `if` on the flag — because a deployment that declared nothing
    // is exactly the one whose grant it needs to hear.
    expect(after).toContain("console.info(adminGrant.message)");
  });
});

/**
 * The **general rule** over the hop the two blocks above pin per field, which is what those blocks
 * should have been in the first place.
 *
 * `node.test.ts` had accumulated per-field pins — `allowUncoveredSettlement` (ADR-0391), then
 * `adminRoles` and `userIdentity` — each written because the previous one's defect had just been
 * found, and each covering exactly one field of 34. The comment above says so in its own third
 * correction: *"Nothing compares `node.ts`' two option literals against what
 * `BuildOperateHttpServerOptions` accepts, which is why each field needs its own pin."* Writing a
 * third pin rather than the rule it names is ADR-0288's maintained list, and the list was already
 * wrong: the rule found **two** dropped fields on its first run, neither of which any pin covered.
 *
 * What it found, and why a pin could not have: `idempotencyStore` and `rateLimitChecker` were
 * absent from the per-tenant literal, so a tenant serving its own activated manifest fell back to
 * the per-process in-memory pair `buildOperateGateway` installs. The idempotency one is **live on
 * the shipped compose** — which passes `--idempotency-store` *and* `--ai-design`, and `--ai-design`
 * implies `--per-tenant-manifests` — so ADR-0336's defect was silently restored for exactly the
 * tenants ADR-0314 exists to serve. And `node.ts`' own comment above that literal asserted the
 * opposite, naming two deployment-singleton exceptions when there were four, with the other two
 * per-request. A comment claiming the property the code breaks, found by the rule and not by
 * reading.
 *
 * The unit is **every field `BuildOperateHttpServerOptions` declares, against each literal**, with
 * a per-site `notPassed` map carrying the reason. That is available here and is *not* available one
 * hop in: `server.test.ts` fences `buildOperateHttpServer` → `buildOperateGateway` over the
 * **intersection** of two interfaces' field names, which works only because names survive that hop
 * — `cursorSealing` becomes `cursorSealer` across it and so is in neither fence's population. Here
 * the literal's keys *are* the interface's field names, so the comparison is total.
 *
 * Three mechanics are load-bearing and each was wrong in a first draft:
 *
 *   1. **Comments are stripped first**, with the workspace's own `stripComments` — and this is
 *      insurance against a false *green*, not a fix for a false red, which is the opposite of what
 *      a first draft of this comment claimed. Measured both ways: the counts agree today (2 and 4
 *      omissions either way), so removing the strip passes, and what it changes is the **span** —
 *      the per-tenant literal reads 3,522 characters stripped and **9,628** raw, so the raw matcher
 *      runs ~6,100 characters past the literal's true end. A field named anywhere in that tail
 *      (`onInvalidManifest`'s block follows immediately) would read as passed. None is today,
 *      which is why this is not load-bearing and is kept anyway: the failure it prevents is silent.
 *   2. **The span is brace-matched, not a fixed window and not "up to the next call site."** A
 *      6,000-character window cannot reach the per-tenant literal's later fields (the sibling block
 *      above records that failure), and bounding by the next call site gives the boot site a
 *      50,000-character span that swallows every intervening statement — under which
 *      `rateLimitChecker` reads as passed because it is *mentioned* 26 lines later.
 *   3. **The match is a word boundary, not `field\s*[,:]`.** A shorthand property inside a
 *      conditional spread ends in `}` (`...(jwt !== null ? { jwt } : {})`), so a trailing-delimiter
 *      regex reported 17 of 34 fields dropped at both sites — all of them present.
 */
describe("serve()'s two buildOperateHttpServer literals", () => {
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));
  const serverSrc = readFileSync(resolve(import.meta.dirname, "./server.ts"), "utf8");

  /** The field names an interface declares at its own top level, from the source. */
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
    // Two-space indentation only, so a field of a NESTED object type is not read as a field of
    // this interface — `requestSigning.keys` is four-spaced and would otherwise be compared.
    return [...text.slice(open, end).matchAll(/^\s{2}readonly (\w+)\??:/gm)].map(
      (m) => m[1] as string,
    );
  }

  /** Each `buildOperateHttpServer({ … })` argument, brace-matched over comment-stripped source. */
  function literals(): readonly { readonly at: number; readonly body: string }[] {
    const out: { at: number; body: string }[] = [];
    for (const m of src.matchAll(/buildOperateHttpServer\(\{/g)) {
      const at = m.index ?? 0;
      const open = src.indexOf("{", at);
      let depth = 0;
      let end = open;
      for (let i = open; i < src.length; i += 1) {
        if (src[i] === "{") depth += 1;
        else if (src[i] === "}") {
          depth -= 1;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      out.push({ at, body: src.slice(open, end + 1) });
    }
    return out;
  }

  const accepted = interfaceFields(serverSrc, "BuildOperateHttpServerOptions");

  /**
   * Fields a given literal legitimately omits. Keyed by site index (0 = the boot gateway,
   * 1 = the per-tenant one), because the two sites differ and collapsing them would excuse a drop
   * at one site with a reason that holds only for the other.
   */
  const notPassed: readonly Readonly<Record<string, string>>[] = [
    Object.freeze({
      now: "a clock seam for a caller that constructs the server directly; serve() has no --now",
      idGenerator:
        "the same, and stronger: `idGenerator` has ZERO occurrences in node.ts, so there is no " +
        "producer to forward — a flag for it has never existed",
      onSurvey:
        "serve() surveys the boot manifest ITSELF, before this function is reached, because " +
        "--classified-write-mask's refusal has to fire before anything mounts and the [cursor] " +
        "line has a declared order relative to checkAbacObligations. Passing it here would " +
        "survey the same manifest twice and report it once. The per-tenant literal does pass it, " +
        "and that asymmetry is the whole reason the option exists",
      lapsedIndustryPack:
        "a lapsed industry pack is a fact about one company (ADR-0523), and the boot gateway serves " +
        "companies with no pack — a company whose pack lapsed is served by its own gateway, which passes it",
    }),
    Object.freeze({
      now: "see the boot site",
      idGenerator: "see the boot site",
      webhookRoute:
        "a deployment-wide route singleton, not per-request: the Stripe webhook is matched ahead " +
        "of the gateway on the default server, which handles it for every tenant",
    }),
  ];

  /**
   * Why `billingPortal` sat in the map above for three increments with a false reason: the rule
   * checks that an exemption is *declared*, and its reason is prose nothing reads — "stays on the
   * default server" was asserted of a **gateway** route, called with the tenant's own credential,
   * and so routed to the tenant's gateway where it was not registered. The one exemption reason
   * the per-tenant site can give that the boot site cannot is *the default server handles it for
   * every tenant*, and that is checkable: it is true only of a field `buildOperateHttpServer`
   * hands to `OperateHttpServer` (matched on the raw request, ahead of every gateway) and does not
   * forward into `buildOperateGateway` (a route only the compiled gateway can match).
   */
  function serverLiteral(text: string, opener: string): string {
    const at = text.indexOf(opener);
    expect(at, `${opener} not found in server.ts`).toBeGreaterThan(-1);
    const open = text.indexOf("{", at + opener.length - 1);
    let depth = 0;
    for (let i = open; i < text.length; i += 1) {
      if (text[i] === "{") depth += 1;
      else if (text[i] === "}") {
        depth -= 1;
        if (depth === 0) return text.slice(open, i + 1);
      }
    }
    throw new Error(`${opener} is unbalanced`);
  }

  it("passes every option it accepts, at both sites, or declares why not", () => {
    const sites = literals();
    expect(sites, "buildOperateHttpServer is not called exactly twice in node.ts").toHaveLength(
      notPassed.length,
    );

    for (const [i, site] of sites.entries()) {
      const excused = notPassed[i] ?? {};
      const dropped = accepted.filter(
        (f) => !new RegExp(`\\b${f}\\b`).test(site.body) && !(f in excused),
      );
      expect(
        dropped,
        `buildOperateHttpServer call ${(i + 1).toString()} (offset ${site.at.toString()}) does ` +
          `not pass these options; forward them or declare why in notPassed[${i.toString()}]`,
      ).toEqual([]);
    }
  });

  it("declares no exemption for a field that is not an option, so the map cannot go stale", () => {
    // The other direction (`pg-record-retention.ts`'s rule): an entry naming a field the interface
    // no longer has is a reason nobody can check, and it would silently excuse nothing while
    // reading as coverage.
    for (const [i, excused] of notPassed.entries()) {
      for (const f of Object.keys(excused)) {
        expect(
          accepted,
          `notPassed[${i.toString()}] excuses ${f}, which BuildOperateHttpServerOptions does not declare`,
        ).toContain(f);
      }
    }
  });

  it("reads real spans and a real interface, so the check above is not vacuous", () => {
    const sites = literals();
    expect(accepted.length, "BuildOperateHttpServerOptions read as empty").toBeGreaterThan(25);
    for (const [i, site] of sites.entries()) {
      // A span long enough to be the literal and short enough not to be half the file — the two
      // failure modes of the two bounding strategies this rejected.
      expect(site.body.length, `literal ${i.toString()} span`).toBeGreaterThan(900);
      expect(site.body.length, `literal ${i.toString()} span`).toBeLessThan(20_000);
      expect(site.body.trimEnd().endsWith("}"), `literal ${i.toString()} is unbalanced`).toBe(true);
    }
    // And `manifest` is passed at both, which is the one field no deployment can omit.
    for (const site of sites) expect(site.body).toMatch(/\bmanifest\b/);
  });

  it("excuses at the per-tenant site only a field the default server serves ahead of the gateway", () => {
    const stripped = stripComments(serverSrc);
    const toGateway = serverLiteral(stripped, "buildOperateGateway(options.manifest, {");
    const toServer = serverLiteral(stripped, "new OperateHttpServer({");
    const perTenantOnly = Object.keys(notPassed[1] ?? {}).filter(
      (f) => !(f in (notPassed[0] ?? {})),
    );
    expect(perTenantOnly, "the per-tenant site excuses nothing of its own").not.toEqual([]);
    for (const f of perTenantOnly) {
      expect(
        toGateway,
        `notPassed[1] excuses ${f} as served by the default server, but buildOperateHttpServer ` +
          `forwards it into the gateway, where only the gateway that received the request can match it`,
      ).not.toMatch(new RegExp(`\\boptions\\.${f}\\b`));
      expect(toServer, `${f} does not reach OperateHttpServer at all`).toMatch(
        new RegExp(`\\boptions\\.${f}\\b`),
      );
    }
  });

  it("passes the billing portal to the per-tenant gateway, where its route is matched", () => {
    const perTenant = literals()[1];
    expect(perTenant?.body).toMatch(/\bbillingPortal\b/);
    expect(Object.keys(notPassed[1] ?? {})).not.toContain("billingPortal");
  });

  it("passes the replay guard and the rate-limit window to the per-tenant gateway", () => {
    // The two the rule found. Pinned by name as well as by the rule, because the rule would be
    // satisfied by moving them back into `notPassed` with a plausible-sounding reason — and the
    // reason cannot be plausible: both are per-request, so the in-memory fallback is a divergence
    // and not a singleton staying put. The idempotency one is ADR-0336's defect restored.
    const perTenant = literals()[1];
    expect(perTenant).toBeDefined();
    expect(perTenant?.body).toMatch(/\bidempotencyStore\b/);
    expect(perTenant?.body).toMatch(/\brateLimitChecker\b/);
    expect(Object.keys(notPassed[1] ?? {})).not.toContain("idempotencyStore");
    expect(Object.keys(notPassed[1] ?? {})).not.toContain("rateLimitChecker");
  });
});

describe("serve()'s per-tenant routing reads what it verified and serves what it applied", () => {
  // Each of these is one expression a type cannot ask for: `verifyBearer: null`, `manifest:
  // tenantManifest` and `forget(tenantId)` in the poller all typecheck, and each restores one half of
  // H-27 with every unit test in tenant-gateway-cache and the registry still green.
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));
  const dispatchAt = src.indexOf("buildPerTenantDispatch({");
  const dispatchSpan = src.slice(dispatchAt, src.indexOf("})", dispatchAt));

  it("hands the per-tenant dispatch a verifier over the gateways' own JWT config", () => {
    expect(dispatchAt).toBeGreaterThan(-1);
    expect(dispatchSpan).toMatch(
      /verifyBearer:\s*jwt\s*!==\s*null\s*\?\s*bearerTenantVerifier\(jwt\)\s*:\s*null/,
    );
  });

  it("compiles a tenant's gateway against the manifest the registry is serving, and refuses a stranded one", () => {
    // Through `ensureTenantServing`, which names a refused privilege (ADR-0561) and otherwise returns
    // the registry's answer untouched — so the stranded and served arms below are the registry's own.
    const at = src.search(
      /ensureTenantServing\(\s*tenantStoreRegistry,\s*tenantId,\s*tenantManifest,?\s*\)/,
    );
    expect(at).toBeGreaterThan(-1);
    expect(src).not.toContain("tenantStoreRegistry.ensureServing(tenantId, tenantManifest)");
    const after = src.slice(at, at + 4000);
    expect(after).toMatch(
      /if \(schemaServing\.kind === "stranded"\) \{\s*throw new TenantSchemaStranded\(/,
    );
    expect(after).toMatch(/manifest:\s*served,/);
    // `served` and never `tenantManifest`, including for a company served an industry pack (ADR-0523).
    expect(after).toMatch(/:\s*tenantStoreFor\(served\)/);
    expect(after).not.toMatch(/tenantStoreFor\(tenantManifest\)/);
  });

  it("re-applies on an activation without dropping the store being served", () => {
    const at = src.indexOf("new ManifestActivationPoller(");
    expect(at).toBeGreaterThan(-1);
    const poller = src.slice(at, src.indexOf("onError:", at));
    expect(poller).toMatch(/tenantStoreRegistry\?\.forgetApplication\(tenantId\)/);
    expect(poller).not.toMatch(/\.forget\(tenantId\)/);
  });
});

describe("runVerifyChain — the anchor audit's chain argument", () => {
  /**
   * The one site that passed `auditAnchors(…, null)` unconditionally, and the one this increment
   * changed. Read as text because `runVerifyChain` opens a real Postgres connection on its first
   * line, which is this app's own idiom for a wiring fact a unit test cannot hold.
   *
   * It is a wiring fence and not a behaviour one: `chain-verify.test.ts` holds what
   * `verifyChainForAudit` *answers* on every path, and nothing there can see a caller that asks
   * for the entries and then discards them. That is precisely how this defect arrived — the
   * correspondence was available on five of six paths and the call site passed `null` anyway.
   */
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));
  const body = (() => {
    const start = src.indexOf("export async function runVerifyChain(");
    expect(start, "runVerifyChain declaration").toBeGreaterThan(-1);
    return src.slice(start, src.indexOf("\n}", start));
  })();

  it("passes the entries the fold examined, and not a bare null", () => {
    expect(body).toMatch(
      /auditAnchors\(\s*tenantId,\s*checkpoints,\s*verification\.correspondenceChain,\s*trustedKeys,?\s*\)/,
    );
    // The mutation this exists to catch is the pre-increment line, which typechecks and leaves
    // every `chain-verify` test green: `correspondenceChain` is `readonly ChainedLogEntry[] | null`,
    // so `null` is assignable and the audit answers `disagreeing: null` — *not asked* — on a
    // deployment where it was asked and clean.
    expect(body).not.toMatch(/auditAnchors\([^)]*,\s*null\s*\)/);
  });

  it("reaches the audit through verifyChainForAudit, so both modes share one fold", () => {
    expect(body).toContain("verifyChainForAudit(");
    // Neither wrapper, because each returns the report alone — so calling one here would mean a
    // second load for the entries, and a chain read twice can be read differently.
    expect(body).not.toContain("verifyChainFull(");
    expect(body).not.toContain("verifyChainFromCheckpoint(");
  });

  it("audits the anchors before reading the tail, which is the ordering argument", () => {
    // `proveScopeIntegrity`'s own: the witness is read before the tail it is compared against, so
    // an append in the window only ever *clears* the truncation check while a delete in it is a
    // truncation that really happened. Reversed, the window manufactures findings.
    expect(body.indexOf("auditAnchors(")).toBeLessThan(body.indexOf("reader.tail("));
  });

  it("reads the prior verdict before the chain and hands the memory the fold's own chain (ADR-0481)", () => {
    // The claim side first (ADR-0407): read after the chain, a verdict anchored in the window names
    // an entry the chain was read too early to hold, and the command forges a contradiction.
    const read = body.indexOf("attestedWitnessFrom(");
    expect(read, "attestedWitnessFrom call").toBeGreaterThan(-1);
    expect(read).toBeLessThan(body.indexOf("verifyChainForAudit("));
    // The census of stored verdict rows is a claim side as well, and is read before the chain too.
    const census = body.indexOf("storedVerdictCensusFrom(");
    expect(census, "storedVerdictCensusFrom call").toBeGreaterThan(-1);
    expect(census).toBeLessThan(body.indexOf("verifyChainForAudit("));
    expect(body).toMatch(/new PostgresIntegrityVerdictStore\(conn, schemaOpt\)/);
    expect(body).toMatch(
      /verifyChainWitnessMemory\(\{[\s\S]*?correspondenceChain: verification\.correspondenceChain/,
    );
    // And the census reaches the comparison (ADR-0491): read and then dropped, it would leave the
    // command answering the cut chain its open question 6 named.
    expect(body).toMatch(/verifyChainWitnessMemory\(\{[\s\S]*?census: storedVerdicts/);
    expect(body).toMatch(/return \{[^}]*witnessMemory[^}]*\}/);
  });
});

describe("both chain passes are pinned to the deployment's own key (H-18)", () => {
  // As text: the lifecycles accept the registry form too, so a site passing the registry instead of
  // the pin typechecks and every test stays green while the passes verify against any registered
  // key — which is the defect.
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));

  it("builds the pin from the signing key and the declared keys, never from the registry", () => {
    expect(src).toContain("chainTrustFromEnv(process.env, auditConfig.publicKeyBase64)");
    expect(src).toContain("chainTrust = new PinnedChainKeys(trust.keys)");
  });

  it("hands the pin to both lifecycles", () => {
    const sites = [
      ...src.matchAll(
        /build(Checkpoint|IntegrityProof)Lifecycle\(conn, \w+, \{[\s\S]*?registry: ([^,\n]+),/g,
      ),
    ];
    expect(sites.map((m) => m[1]).sort()).toEqual(["Checkpoint", "IntegrityProof"]);
    // Not `chainTrust ?? new PostgresKeyRegistry(conn)`, which is what this read before: that arm
    // was unreachable (both blocks mount only once a key resolved, which builds the pin) and was the
    // unpinned registry waiting for the next wiring edit to take it.
    for (const m of sites) expect(m[2]).toBe("requirePinnedChainKeys(chainTrust)");
  });
});

describe("the chain scheduler flags name the flag the operator passed", () => {
  // As text because no type can ask it: a message naming `--checkpoint-config` to somebody who
  // passed `--checkpoints` typechecks, and the boolean is the shipped default, so that is the
  // reading an operator gets (ADR-0334 — a remedy they cannot act on; ADR-0364's addendum class).
  const src = readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8");

  for (const [pair, flagVar, boolFlag, configFlag] of [
    ["checkpoint", "checkpointFlag", "--checkpoints", "--checkpoint-config"],
    ["integrity-proof", "proofFlag", "--integrity-proof", "--integrity-proof-config"],
  ] as const) {
    it(`[${pair}] selects its flag name from which route was used`, () => {
      // The selector itself: the ternary over the `-config` option, not a hardcoded name.
      const selector = new RegExp(
        `const ${flagVar} =[^;]*\\?\\s*"${configFlag}"\\s*:\\s*"${boolFlag}"`,
        "s",
      );
      expect(src).toMatch(selector);

      // Every warn in that block that names a flag names it through the selector. The mutation is
      // restoring either literal into the message, which is what shipped before ADR-0406 defaulted
      // the booleans on and is invisible to `tsc` and to every other test.
      const warns = [...src.matchAll(new RegExp(`\\[${pair}\\] \\$\\{${flagVar}\\}`, "g"))];
      expect(warns.length).toBeGreaterThanOrEqual(2);
      expect(src).not.toContain(`[${pair}] ${configFlag} requires a Postgres store`);
      expect(src).not.toContain(`[${pair}] ${configFlag} needs the chain signing key`);
    });
  }
});

describe("the job survey is unconditional, derived, and total over its own vocabulary", () => {
  /**
   * Three decisions, each pinned as text because all three live inside `serve()`, which needs a live
   * Postgres and a bound port to reach — this app's own idiom for a wiring fact a unit test cannot
   * hold (`unique-enforcement.test.ts`, the `buildOperateHttpServer` literal fence above).
   *
   * Stripped first, and that is **required rather than hygiene**: the comment above the warn filter
   * quotes `handler_missing` and `no_producer` by name, as the record of what the filter used to be,
   * so the no-verdict-literal assertion below would read that prose and fail on correct code
   * (ADR-0390's class, where a fence resting on formatting is one the next author satisfies by
   * changing the formatting).
   */
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));

  /** The producer set's derivation block: from its declaration to the close of the `conn` guard. */
  function derivationSpan(): string {
    const at = src.indexOf("const mountedProducers");
    expect(at, "mountedProducers declaration").toBeGreaterThan(-1);
    const end = src.indexOf("buildJobHandlerRegistry(", at);
    expect(end, "the registry call after the derivation").toBeGreaterThan(at);
    return src.slice(at, end);
  }

  it("builds the survey with no gate, because it reads no connection", () => {
    // `buildJobHandlerRegistry` takes four pure inputs and the engine below keeps its own `conn`
    // check, so the old `conn !== undefined && (scheduleMs || workflowWorkers)` ternary silenced the
    // survey on the shipped compose — which passes neither flag, and is therefore the one deployment
    // that most needs to be told its job declarations cannot run.
    const at = src.indexOf("const jobHandlers =");
    expect(at, "the jobHandlers declaration").toBeGreaterThan(-1);
    const head = src.slice(at, src.indexOf("buildJobHandlerRegistry(", at));
    expect(head, "no ternary between the declaration and the call").not.toContain("?");
    expect(head, "no conditional gate").not.toContain("conn !== undefined");
  });

  it("derives the mounted producer set from a flag per producer, and from nothing else", () => {
    // Derived and never declared, so the set cannot come to disagree with what this process mounts.
    // Each flag is the one the corresponding producer is constructed under.
    const span = derivationSpan();
    for (const [producer, flag] of [
      ["cron_scheduler", "options.scheduleMs !== null"],
      ["event_emitter", "options.emitEntityEvents"],
      ["invoke_route", "options.enableJobInvoke"],
    ] as const) {
      expect(span, producer).toContain(`"${producer}"`);
      expect(span, `${producer}'s flag`).toContain(flag);
    }
    // All three producers are built inside a `conn !== undefined` check — the scheduler, the
    // entity-event effect and the invoke route — so without a store none is constructed and the
    // conjunct is exact rather than defensive.
    expect(span, "the conn conjunct").toContain("conn !== undefined");
  });

  it("covers every JOB_PRODUCERS member, so a fourth cannot arrive unmounted and unreported", () => {
    // The both-ways half (`pg-record-retention.ts`' rule): a producer added to the contract with no
    // derivation here would silently never be in the set, so every declaration of its kind would
    // survey `producer_unmounted` on a deployment that does mount it — the reassuring direction
    // inverted, which is worse than the defect this increment closed.
    const span = derivationSpan();
    expect(JOB_PRODUCERS.length, "a non-vacuous producer vocabulary").toBeGreaterThan(0);
    const missing = JOB_PRODUCERS.filter((p) => !span.includes(`"${p}"`));
    expect(missing, "JOB_PRODUCERS members with no derivation in node.ts").toEqual([]);
  });

  it("filters the warn by disposition and names no verdict", () => {
    // `isUnservableJobVerdict` is derived from `VERDICT_DISPOSITION`, so a new verdict cannot
    // drop out of the boot line. The two-member list it replaces dropped `event_unproducible`
    // entirely: ADR-0362 created that verdict and threaded its input through two packages, and its
    // only appearance in this file was a comment — ADR-0288's maintained list, wrong a fifth time.
    const at = src.indexOf("for (const finding of deploymentJobSurvey.findings)");
    expect(at, "the findings loop").toBeGreaterThan(-1);
    const span = src.slice(at, src.indexOf("\n  }", at));
    expect(span, "the disposition predicate").toContain("isUnservableJobVerdict(finding.verdict)");
    expect(JOB_SERVICE_VERDICTS.length, "a non-vacuous verdict vocabulary").toBeGreaterThan(0);
    const named = JOB_SERVICE_VERDICTS.filter((v) => span.includes(v));
    expect(named, "verdicts named by hand in the warn filter").toEqual([]);
  });

  it("says the declared and served counts either way", () => {
    // Said even when nothing is served, because "0 of 14 served" is the sentence the gate withheld
    // and `servedJobIds.length > 0` withheld after it. A boot that is silent about both is
    // indistinguishable from a deployment whose jobs run.
    const at = src.indexOf("[jobs] ${manifestJobs.length");
    expect(at, "the unconditional [jobs] line").toBeGreaterThan(-1);
    // Unconditional: the statement before it closes the derivation's `conn` guard, so nothing
    // between the registry call and this line opens a condition.
    const head = src.slice(src.indexOf("buildJobHandlerRegistry("), at);
    expect(head, "no condition between the survey and its boot line").not.toContain("if (");
    expect(src.slice(at, at + 400), "the served count").toContain(
      "deploymentJobSurvey.served.length",
    );
    expect(src.slice(at, at + 400), "the unservable count").toContain("unservable.length");
    expect(src.slice(at, at + 400), "the mounted producer set").toContain("mountedProducers");
  });
});

describe("the job producers enqueue only what this binary handles", () => {
  /**
   * Text, for the same reason as the survey fences above: both producers are built inside `serve()`.
   * The rule is that a run nothing can claim must not be written, because `meta.job_runs` keeps it
   * `pending` for ever — P1.6 measured 148 such rows per tenant per day from the scheduler alone on
   * `erp-core`, 144 of them two polling jobs no binary can serve.
   */
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));

  it("derives each company's served set from its own manifest and --job-actor-role, before either producer is built (ADR-0541)", () => {
    const opts = src.indexOf("const erpJobCoverageOptions = {");
    const decl = src.indexOf(
      "const erpJobs = erpJobCoverage(manifest, options.jobActorRoles, erpJobCoverageOptions);",
    );
    const perCompany = src.indexOf("const jobsRunningFor = (tenantId: string)");
    const sink = src.indexOf("new PostgresEntityEventSink(");
    expect(opts, "the coverage options").toBeGreaterThan(-1);
    expect(decl, "the deployment's coverage").toBeGreaterThan(opts);
    expect(perCompany, "the per-company declaration list").toBeGreaterThan(decl);
    expect(sink, "the event sink after it").toBeGreaterThan(perCompany);
    expect(src.slice(perCompany, perCompany + 200)).toContain(
      "tenantJobs.declarationsFor(tenantId)",
    );
    // The coverage is told about --segregation-of-duties, which decides whether a job may draft a
    // record that a person could never approve — under every manifest a company can be served.
    expect(src.slice(opts, decl)).toContain("segregationOfDuties: options.segregationOfDuties");
    const source = src.indexOf("tenantJobs = buildTenantJobSource({");
    expect(source, "the per-company source").toBeGreaterThan(-1);
    expect(src.slice(source, source + 400)).toContain(
      "handledFor: (m) => new Set(erpJobCoverageOf(m).handled)",
    );
  });

  it("hands both producers each company's list and neither the whole manifest's", () => {
    expect(src).toContain("new PostgresEntityEventSink(conn, jobsRunningFor,");
    const scheduler = src.indexOf("jobScheduler = new JobScheduler({");
    expect(scheduler, "the scheduler").toBeGreaterThan(-1);
    const literal = src.slice(scheduler, src.indexOf("});", scheduler));
    expect(literal, "the scheduler's job list").toContain("jobs: scheduledJobsFor");
    // The scheduler's list is the same per-company answer, with whether it may be kept (ADR-0632).
    const scheduled = src.indexOf("const scheduledJobsFor = async (tenantId: string)");
    expect(scheduled, "the scheduler's per-company list").toBeGreaterThan(-1);
    expect(src.slice(scheduled, scheduled + 400)).toContain("tenantJobs.jobsFor(tenantId)");
    expect(literal).not.toContain("jobs: manifestJobs");
  });

  it("asks each company's admission before a handler does any work", () => {
    const at = src.indexOf(
      "const JOB_HANDLER_PROVIDERS: readonly JobHandlerProvider[] = buildErpJobProviders({",
    );
    expect(at).toBeGreaterThan(-1);
    const literal = src.slice(at, src.indexOf("});", at));
    expect(literal).toContain(
      "coverage: unionErpJobCoverage(servableManifests.map(erpJobCoverageOf))",
    );
    expect(literal).toContain("tenantJobs.admits(tenantId, jobId)");
  });

  it("governs each run by its company's own declaration, and tells every surface which jobs a design runs (ADR-0548)", () => {
    const call = src.indexOf("const jobHandlers = buildJobHandlerRegistry({");
    const registry = src.slice(call, src.indexOf("});", call));
    expect(registry).toContain("tenantJobs.declarationFor(tenantId, jobId)");
    const source = src.indexOf("tenantJobs = buildTenantJobSource({");
    expect(src.slice(source, source + 400)).toContain("    knownJobIds,\n");
    // Known ids are the binary's own plus every shipped manifest's declarations, so a built-in pack's
    // job is never reported to its company as one a design invented.
    expect(src).toContain("const knownJobIds = new Set<string>(ERP_KNOWN_JOB_IDS);");
    expect(src).toContain("for (const id of servableJobs.keys()) knownJobIds.add(id);");
    // The designer's parent carries the jobs this binary runs under it, in both spellings of the parent
    // — the deployment's own one built by `designParentPackOf`, which also carries its labels (ADR-0558).
    expect(src).toContain("    runnableJobsOf,\n  });");
    expect(src).toContain("designParentPackOf(manifest, runnableJobsOf(manifest))");
    // The per-tenant survey and the design routes read one report.
    const survey = src.indexOf("onSurvey: (report): void => {");
    expect(src.slice(survey, survey + 2400)).toContain("designJobs: designJobReportFor(");
    const routes = src.indexOf("...buildAiDesignRoutes({");
    expect(src.slice(routes, src.indexOf("summarize: manifestSummary", routes))).toContain(
      "return designJobReportFor(resolved, parent,",
    );
  });

  it("tells the survey which producers were narrowed, so it does not say runs accumulate for the declined", () => {
    const call = src.indexOf("const jobHandlers = buildJobHandlerRegistry({");
    expect(call, "the registry call").toBeGreaterThan(-1);
    const literal = src.slice(call, src.indexOf("});", call));
    // The two producers handed `jobsThisBinaryServes` and not the invoke route, which is handed every
    // declaration: naming it here would make the survey hide a run that does accumulate.
    expect(literal).toContain(
      'servedOnlyProducers: mountedProducers.filter((p) => p !== "invoke_route")',
    );
  });

  it("registers the handlers this binary builds, and names every declaration it declines", () => {
    expect(src).toContain(
      "const JOB_HANDLER_PROVIDERS: readonly JobHandlerProvider[] = buildErpJobProviders({",
    );
    expect(src).toContain("for (const absence of erpJobs.declined)");
    expect(src).toContain("for (const note of erpJobs.partial)");
  });
});

describe("the serving pool is bounded and the operator subcommands are not", () => {
  /**
   * Text, for the reason the blocks above give: `serve()` needs a live Postgres to reach. The
   * subcommands (prune-links, replay, verify-chain, rekey) are each one long operation an operator
   * started — a rekey is one transaction re-encrypting a tenant — so a request-traffic timeout
   * would cancel them partway; the serving connection is the one that must not hang for ever.
   */
  const src = readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8");
  const sites = [...src.matchAll(/createNodePgConnection\(([^;]*?)\);/g)].map((m) => m[1] ?? "");

  it("passes the merged serving settings to the one serving connection", () => {
    expect(sites.filter((s) => s.includes("{ pool: pgPool }"))).toEqual([
      "pgConfig, { pool: pgPool }",
    ]);
    expect(src).toContain("const pgPool = { ...SERVING_POOL_SETTINGS, ...options.pgPool };");
    expect(src).toContain("console.info(`[pg] ${formatPgPoolSettings(pgPool)}");
  });

  it("passes no pool settings to any other connection", () => {
    const others = sites.filter((s) => !s.includes("pool"));
    expect(others.length).toBeGreaterThanOrEqual(4);
    expect(new Set(others)).toEqual(new Set(["parsePgEnvConfig()"]));
  });
});

describe("node — usage metered in memory reaches the store on shutdown (H-30)", () => {
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));

  it("flushes the metering scheduler after the listener closes and before the pool does", () => {
    const flush = src.indexOf("listenerClosed.then(() => metering?.flushScheduler.flushOnce())");
    const close = src.indexOf(".then(() => conn?.close())");
    expect(flush).toBeGreaterThan(0);
    expect(close).toBeGreaterThan(flush);
    expect(src.indexOf("const listenerClosed = closeListener(")).toBeLessThan(flush);
  });
});

/**
 * The marketplace's tenant facts were a literal in this file — `planTier: "professional"`,
 * `region: "us-east"`, `compliancePacks: []`, `isDedicatedTenant: false`, `platformVersion: "1.0.0"` —
 * the same for every tenant, so three of the five admitted a pack the tenant's real fact refuses. The
 * facts are resolved per tenant now and the install grant is a flag; this fences both from returning.
 */
describe("serve()'s marketplace tenant facts", () => {
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));
  const start = src.indexOf("buildMarketplaceAdminRoutes({");
  const block = src.slice(start, src.indexOf("}),", start));

  it("builds the tenant context per tenant rather than as one literal", () => {
    expect(start).toBeGreaterThan(-1);
    expect(block).toMatch(/tenantContext:\s*buildMarketplaceTenantContext\(/);
    for (const fabricated of [
      /planTier:\s*"/,
      /isDedicatedTenant:\s*(true|false)/,
      /compliancePacks:\s*\[/,
      /platformVersion:\s*"/,
    ]) {
      expect(block).not.toMatch(fabricated);
    }
  });

  it("takes the install grant from --pack-admin-role rather than a fixed role name", () => {
    expect(block).toMatch(/adminRoles:\s*new Set\(options\.packAdminRoles\)/);
    expect(block).not.toMatch(/adminRoles:\s*new Set\(\[/);
  });

  it("says the install grant at boot, from the same --pack-admin-role list the routes enforce (ADR-0586)", () => {
    const mount = src.indexOf("if (options.packCatalogFile !== null && conn !== undefined) {");
    expect(mount).toBeGreaterThan(-1);
    const head = src.slice(mount, start);
    expect(head).toMatch(/formatPackAdminGrant\(\{\s*packAdminRoles:\s*options\.packAdminRoles/);
  });
});

/**
 * H-05 made both destructive routes act only under a verified deletion request, so mounting either
 * without the routes that verify one is a surface that refuses every call. Fenced as text, per
 * route block, because the warning is the only thing that says so at boot.
 */
describe("serve()'s destructive routes without the request routes", () => {
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));
  for (const flag of ["--tenant-deletion-routes", "--tenant-erasure-routes"] as const) {
    it(`warns that ${flag} has no request it can act under`, () => {
      const field =
        flag === "--tenant-deletion-routes" ? "tenantDeletionRoutes" : "tenantErasureRoutes";
      const start = src.indexOf(`if (options.${field}) {`);
      expect(start).toBeGreaterThan(-1);
      const block = src.slice(start, src.indexOf("extraRouteList.push(", start));
      expect(block).toMatch(/if \(!options\.deletionRequestRoutes\)/);
      expect(block).toContain(`${flag} acts only under a verified deletion request`);
    });
  }
});

/**
 * ADR-0453: the owner connection runs the deletion pipeline's statements and nothing else, and the
 * boot probe asks the question the pipeline will. Fenced as text, because which connection a store
 * is built over and which schema a probe reads are invisible to every type.
 */
describe("serve()'s deletion connection", () => {
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));

  it("serves the tombstone read route from a store on the serving connection", () => {
    expect(src).toMatch(
      /tombstonesFor:\s*async \(tenantId\) => tombstoneReads\.listForTenant\(tenantId\)/,
    );
    expect(src).toMatch(/const tombstoneReads = new PostgresTombstoneStore\(delConn,/);
  });

  it("probes the erasure without a schema, because neither pipeline call site passes one", () => {
    const start = src.indexOf("await probeDeletionConnection(");
    expect(start).toBeGreaterThan(-1);
    const call = src.slice(start, src.indexOf("}),", start));
    expect(call).not.toMatch(/schema:/);
    for (const site of src.split("deleteTenantAtomically(").slice(1)) {
      const input = site.slice(0, site.indexOf("relatedDeletionRequestId"));
      expect(input).not.toMatch(/\n\s*schema:/);
    }
  });

  it("restores the tenant when the runner rejects a request, through the same mover as the route", () => {
    expect(src).toMatch(/restoreTenantAfterRejection:\s*async/);
    expect(src).toMatch(/const runnerTenantState = buildTenantStateMover\(tenantStore,/);
  });
});

describe("serve()'s starter-chart provisioner and tax remittance (ADR-0467)", () => {
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));
  const start = src.indexOf("const provisionStarterChartNow");
  const call = src.indexOf("ensureStarterChart({", start);
  const end = src.indexOf("});", call);
  const body = start >= 0 && call > start && end > call ? src.slice(call, end) : "";

  it("finds the provisioner's ensureStarterChart call", () => {
    expect(body.length).toBeGreaterThan(0);
  });

  // Without the wiring the chart can never fill taxRemittancePosting; without the flag a console run
  // on an existing tenant would switch on postings it may already be journalling by hand.
  it("passes the serving manifest's wiring and asks for posting only for a new workspace", () => {
    expect(body).toMatch(/taxRemittance:\s*resolved\.taxRemittance/);
    expect(body).toMatch(/requestRemittancePosting:\s*by\.newWorkspace/);
  });

  it("takes the wiring from the tenant's own served gateway, falling back to the boot one", () => {
    const resolver = src.slice(
      src.indexOf("const resolveTenantServing"),
      src.indexOf("const resolveJobAccess"),
    );
    expect(resolver).toMatch(/taxRemittance:\s*gateway\.taxRemittance/);
    expect(resolver).toMatch(/taxRemittance:\s*resolved\.server\.taxRemittance/);
  });
});

describe("node.ts's file-taking flags (ADR-0472)", () => {
  // Five flags parsed their file inline, so a missing file named the path and no flag and a
  // malformed one named neither (ADR-0390 Q5). `readFlagJsonFile` is the one spelling; this fence
  // keeps a sixth inline parse from arriving, and names the five so the loader has callers to lose.
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));

  it("parses no flag's file inline", () => {
    expect(src).not.toMatch(/JSON\.parse\(\s*await\s+readFile\b/);
  });

  it("reads each of the five through readFlagJsonFile, naming its own flag", () => {
    for (const flag of [
      "--jwks-file",
      "--plan-catalog",
      "--deletion-capabilities",
      "--deletion-escalation-config",
      "--workflow-worker-config",
    ]) {
      expect(src).toContain(`readFlagJsonFile("${flag}", `);
    }
  });
});

describe("a tenant's own design on the document store is held to its own unique declarations (ADR-0540)", () => {
  // No type can ask which store a per-tenant gateway is compiled against — any `EntityStore` fits —
  // so the wiring is fenced as text, the way the forwarding literals are. Reverting to the boot
  // store (`jsonbStore`) or to a store built without the lock option re-opens the 201, 201.
  const src = stripComments(readFileSync(resolve(import.meta.dirname, "./node.ts"), "utf8"));

  it("builds the per-tenant document store from the served manifest, locking what no live index covers", () => {
    const at = src.indexOf("const documentStoreFor = (tenantManifest: Manifest): EntityStore =>");
    expect(at).toBeGreaterThan(0);
    const body = src.slice(at, src.indexOf("const tenantStoreFor", at));
    expect(body).toContain("manifest: tenantManifest");
    expect(body).toContain("uniqueByLock: { indexed: liveUniqueNames }");
    expect(body).toContain("attributeIndexes: liveUniqueAttribution");
  });

  it("serves every per-tenant gateway through it, on --store pg and as the column store's fallback", () => {
    expect(src).toContain("store: tenantStoreFor(served),");
    const at = src.indexOf("const tenantStoreFor = (tenantManifest: Manifest): EntityStore =>");
    const body = src.slice(at, src.indexOf("gatewayCache = new TenantGatewayCache(", at));
    expect(body.match(/documentStoreFor\(tenantManifest\)/g)).toHaveLength(2);
    expect(body).not.toContain("jsonbStore");
  });

  it("takes the live index set from the boot read-back, never from the plan", () => {
    expect(src).toMatch(
      /allIndexes\.results\s*\.filter\(\(r\) => r\.outcome === "enforced"\)\s*\.map\(\(r\) => r\.index\)/,
    );
  });
});
