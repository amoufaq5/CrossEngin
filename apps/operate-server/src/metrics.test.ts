import { describe, expect, it } from "vitest";
import { InMemoryEntityStore } from "@crossengin/operate-runtime";
import type { PipelineExecution } from "@crossengin/api-gateway";

import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { buildOperateHttpServer } from "./server.js";
import { createNodeRequestListener, type NodeReqLike, type NodeResLike } from "./node.js";
import {
  LATENCY_BUCKETS_SECONDS,
  BEFORE_ROUTE_OPERATION,
  OTHER_OPERATION,
  OUTSIDE_GATEWAY_OPERATION,
  ServingMetrics,
  UNMATCHED_OPERATION,
  escapeLabelValue,
  statusClass,
} from "./metrics.js";

const TENANT = "00000000-0000-4000-8000-000000000001";

function metrics(nowMs = 10_000): { m: ServingMetrics; tick: (ms: number) => void } {
  let mono = 0;
  const m = new ServingMetrics({
    version: "1.2.3",
    startedAtMs: 4_000,
    nowMs: () => nowMs,
    monotonicMs: () => mono,
  });
  return { m, tick: (ms) => (mono += ms) };
}

function execution(over: Partial<PipelineExecution>): PipelineExecution {
  return {
    requestId: "req_aaaaaaaaaaaa",
    tenantId: TENANT,
    startedAt: "2026-06-03T12:00:00.000Z",
    completedAt: "2026-06-03T12:00:00.001Z",
    totalDurationMs: 1,
    finalStage: "emit_audit",
    finalOutcome: "pass",
    finalResponseStatus: 200,
    stages: [],
    authOutcome: "authenticated",
    routeMatchOutcome: "matched",
    idempotencyOutcome: null,
    principalId: null,
    routeOperationId: "product.list",
    resolvedApiVersion: null,
    correlationId: null,
    rateLimitDecisionId: null,
    bytesIn: 0,
    bytesOut: 0,
    ...over,
  } as PipelineExecution;
}

/** Each sample line keyed by its name and labels. */
function samples(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const i = line.lastIndexOf(" ");
    out.set(line.slice(0, i), Number(line.slice(i + 1)));
  }
  return out;
}

describe("statusClass", () => {
  it("buckets a status into its class and anything outside 100..599 into other", () => {
    expect([statusClass(200), statusClass(401), statusClass(404), statusClass(503)]).toEqual([
      "2xx",
      "4xx",
      "4xx",
      "5xx",
    ]);
    expect([statusClass(99), statusClass(600), statusClass(2.5)]).toEqual([
      "other",
      "other",
      "other",
    ]);
  });
});

describe("ServingMetrics — request labels", () => {
  it("labels a request with its operationId only when the boot registry declared it", async () => {
    const { m, tick } = metrics();
    m.declareOperations(["product.list"]);
    for (const [routeOperationId, routeMatchOutcome] of [
      ["product.list", "matched"],
      ["patron.list", "matched"],
      [null, "no_route"],
      [null, null],
    ] as const) {
      const o = m.begin();
      await o.within(async () => {
        m.executionSink(execution({ routeOperationId, routeMatchOutcome }));
        tick(3);
      });
      o.end(200);
    }
    const s = samples(m.render());
    expect(
      s.get('crossengin_http_requests_total{operation="product.list",status_class="2xx"}'),
    ).toBe(1);
    // A tenant's own design names its own entities: not declared, so `other` and never the name.
    expect(
      s.get(`crossengin_http_requests_total{operation="${OTHER_OPERATION}",status_class="2xx"}`),
    ).toBe(1);
    expect(
      s.get(
        `crossengin_http_requests_total{operation="${UNMATCHED_OPERATION}",status_class="2xx"}`,
      ),
    ).toBe(1);
    expect(
      s.get(
        `crossengin_http_requests_total{operation="${BEFORE_ROUTE_OPERATION}",status_class="2xx"}`,
      ),
    ).toBe(1);
    expect(m.render()).not.toContain("patron");
  });

  it("labels a request the gateway never saw outside_gateway", () => {
    const { m } = metrics();
    const o = m.begin();
    o.end(413);
    const s = samples(m.render());
    expect(
      s.get(
        `crossengin_http_requests_total{operation="${OUTSIDE_GATEWAY_OPERATION}",status_class="4xx"}`,
      ),
    ).toBe(1);
  });

  it("records a request once however many exits call end", () => {
    const { m } = metrics();
    const o = m.begin();
    o.end(500);
    o.end(500);
    const s = samples(m.render());
    expect(
      s.get(
        `crossengin_http_requests_total{operation="${OUTSIDE_GATEWAY_OPERATION}",status_class="5xx"}`,
      ),
    ).toBe(1);
  });

  it("does not leak one request's operation into a concurrent one", async () => {
    const { m } = metrics();
    m.declareOperations(["a.list", "b.list"]);
    const run = async (op: string, delay: number): Promise<void> => {
      const o = m.begin();
      await o.within(async () => {
        await new Promise((r) => setTimeout(r, delay));
        m.executionSink(execution({ routeOperationId: op }));
      });
      o.end(200);
    };
    await Promise.all([run("a.list", 5), run("b.list", 1), run("a.list", 0)]);
    const s = samples(m.render());
    expect(s.get('crossengin_http_requests_total{operation="a.list",status_class="2xx"}')).toBe(2);
    expect(s.get('crossengin_http_requests_total{operation="b.list",status_class="2xx"}')).toBe(1);
  });

  it("renders a cumulative latency histogram with a +Inf bucket equal to the count", async () => {
    const { m, tick } = metrics();
    m.declareOperations(["product.list"]);
    for (const ms of [2, 30, 20_000]) {
      const o = m.begin();
      await o.within(async () => {
        m.executionSink(execution({}));
        tick(ms);
      });
      o.end(200);
    }
    const s = samples(m.render());
    const b = (le: string): number | undefined =>
      s.get(`crossengin_http_request_duration_seconds_bucket{operation="product.list",le="${le}"}`);
    expect(b("0.005")).toBe(1);
    expect(b("0.05")).toBe(2);
    expect(b(String(LATENCY_BUCKETS_SECONDS[LATENCY_BUCKETS_SECONDS.length - 1]))).toBe(2);
    expect(b("+Inf")).toBe(3);
    expect(s.get('crossengin_http_request_duration_seconds_count{operation="product.list"}')).toBe(
      3,
    );
    expect(
      s.get('crossengin_http_request_duration_seconds_sum{operation="product.list"}'),
    ).toBeCloseTo(20.032);
  });

  it("refuses an operationId that is not label-safe rather than rendering it", async () => {
    const { m } = metrics();
    m.declareOperations(['evil"} 1\nx{', "ok.list"]);
    expect(m.declaredOperationCount).toBe(1);
  });
});

describe("ServingMetrics — gateway outcomes", () => {
  it("counts a deny or an error by the stage that ended it, and every auth outcome", () => {
    const { m } = metrics();
    m.executionSink(
      execution({
        finalOutcome: "deny",
        finalStage: "authenticate",
        authOutcome: "credential_not_found",
      }),
    );
    m.executionSink(
      execution({ finalOutcome: "deny", finalStage: "match_route", routeOperationId: null }),
    );
    m.executionSink(execution({}));
    const s = samples(m.render());
    expect(s.get('crossengin_gateway_denials_total{stage="authenticate",outcome="deny"}')).toBe(1);
    expect(s.get('crossengin_gateway_denials_total{stage="match_route",outcome="deny"}')).toBe(1);
    expect(
      s.get('crossengin_gateway_auth_outcomes_total{auth_outcome="credential_not_found"}'),
    ).toBe(1);
    expect(s.get('crossengin_gateway_auth_outcomes_total{auth_outcome="authenticated"}')).toBe(2);
  });

  it("never throws out of the sink, whatever it is handed", () => {
    const { m } = metrics();
    expect(() => m.executionSink(null as unknown as PipelineExecution)).not.toThrow();
  });
});

describe("ServingMetrics — gauges", () => {
  it("renders build info, start time and uptime", () => {
    const s = samples(metrics(10_000).m.render());
    expect(s.get('crossengin_build_info{version="1.2.3"}')).toBe(1);
    expect(s.get("crossengin_process_start_time_seconds")).toBe(4);
    expect(s.get("crossengin_process_uptime_seconds")).toBe(6);
  });

  it("renders the pool only when there is one, and in_use as total less idle", () => {
    const { m } = metrics();
    expect(m.render()).not.toContain("crossengin_db_pool");
    m.setPoolSource(() => ({ total: 5, idle: 2, waiting: 1, max: 10 }));
    const s = samples(m.render());
    expect(s.get('crossengin_db_pool_connections{state="in_use"}')).toBe(3);
    expect(s.get('crossengin_db_pool_connections{state="idle"}')).toBe(2);
    expect(s.get("crossengin_db_pool_connections_total")).toBe(5);
    expect(s.get("crossengin_db_pool_waiting")).toBe(1);
    expect(s.get("crossengin_db_pool_max")).toBe(10);
  });

  it("withholds the queue counts when they are unavailable, rather than rendering zeros", () => {
    const { m } = metrics();
    const s = samples(m.render());
    expect(s.get('crossengin_queue_read_mode{mode="unavailable"}')).toBe(1);
    expect(m.render()).not.toContain("crossengin_job_runs{");
    expect(m.render()).not.toContain("crossengin_notification_dispatches{");
  });

  it("renders a per-tenant snapshot with its coverage, and drops the counts after a failed read", () => {
    const { m } = metrics();
    m.setQueueSnapshot({
      mode: "per_tenant",
      complete: false,
      tenantsRead: 500,
      jobs: { pending: 3, running: 1, "dead-lettered": 2 },
      dispatches: { queued: 7, rendering: 0, rendered: 0, sending: 1 },
      readAtMs: 9_000,
      durationMs: 1_250,
    });
    let s = samples(m.render());
    expect(s.get("crossengin_queue_read_duration_seconds")).toBe(1.25);
    expect(s.get('crossengin_queue_read_mode{mode="per_tenant"}')).toBe(1);
    expect(s.get("crossengin_queue_read_complete")).toBe(0);
    expect(s.get("crossengin_queue_tenants_read")).toBe(500);
    expect(s.get('crossengin_job_runs{status="dead-lettered"}')).toBe(2);
    expect(s.get('crossengin_notification_dispatches{status="queued"}')).toBe(7);
    expect(s.get("crossengin_queue_last_read_timestamp_seconds")).toBe(9);
    m.recordQueueReadError();
    s = samples(m.render());
    expect(s.get("crossengin_queue_read_errors_total")).toBe(1);
    expect(s.get('crossengin_queue_read_mode{mode="unavailable"}')).toBe(1);
    expect(m.render()).not.toContain("crossengin_job_runs{");
    // The last success is kept, so an alert on staleness still has a figure.
    expect(s.get("crossengin_queue_last_read_timestamp_seconds")).toBe(9);
  });

  it("counts each scope's latest integrity verdict and never renders a scope", () => {
    const { m } = metrics();
    expect(m.render()).not.toContain("crossengin_integrity_proof_scopes");
    m.integrityProofWired();
    m.recordIntegrityVerdict(TENANT, "compromised");
    m.recordIntegrityVerdict(TENANT, "verified");
    m.recordIntegrityVerdict(null, "verified");
    m.recordIntegrityVerdict("00000000-0000-4000-8000-000000000002", "unproven");
    m.recordIntegrityPassSkipped();
    m.recordIntegrityError();
    const text = m.render();
    const s = samples(text);
    expect(s.get('crossengin_integrity_proof_scopes{verdict="verified"}')).toBe(2);
    expect(s.get('crossengin_integrity_proof_scopes{verdict="unproven"}')).toBe(1);
    expect(s.get('crossengin_integrity_proof_scopes{verdict="compromised"}')).toBe(0);
    expect(s.get("crossengin_integrity_proof_skipped_total")).toBe(1);
    expect(s.get("crossengin_integrity_proof_errors_total")).toBe(1);
    expect(text).not.toContain(TENANT);
  });

  it("forgets a scope the latest complete pass did not walk, so a retired verdict stops counting", () => {
    const { m } = metrics();
    m.integrityProofWired();
    const retired = "00000000-0000-4000-8000-000000000009";
    m.recordIntegrityVerdict(TENANT, "verified");
    m.recordIntegrityVerdict(retired, "compromised");
    m.recordIntegrityVerdict(null, "verified");
    expect(
      samples(m.render()).get('crossengin_integrity_proof_scopes{verdict="compromised"}'),
    ).toBe(1);
    // The next pass's scope list no longer names the retired tenant (its status left the set).
    m.retainIntegrityScopes([TENANT, null]);
    const s = samples(m.render());
    expect(s.get('crossengin_integrity_proof_scopes{verdict="compromised"}')).toBe(0);
    expect(s.get('crossengin_integrity_proof_scopes{verdict="verified"}')).toBe(2);
    // The platform scope is kept by its own key, and an empty list (a pass over nothing) forgets all.
    m.retainIntegrityScopes([]);
    expect(samples(m.render()).get('crossengin_integrity_proof_scopes{verdict="verified"}')).toBe(
      0,
    );
  });

  it("renders the span exporter's counters only when an exporter is configured", () => {
    const { m } = metrics();
    expect(m.render()).not.toContain("crossengin_trace_");
    m.setTraceExportSource(() => ({ exported: 10, dropped: 2, failedBatches: 1, queued: 3 }));
    const s = samples(m.render());
    expect(s.get("crossengin_trace_spans_exported_total")).toBe(10);
    expect(s.get("crossengin_trace_spans_dropped_total")).toBe(2);
    expect(s.get("crossengin_trace_export_failures_total")).toBe(1);
    expect(s.get("crossengin_trace_spans_queued")).toBe(3);
  });

  it("gives every family a HELP and a TYPE line", () => {
    const { m } = metrics();
    m.integrityProofWired();
    m.setPoolSource(() => ({ total: 1, idle: 1, waiting: 0, max: 10 }));
    const text = m.render();
    const types = text.split("\n").filter((l) => l.startsWith("# TYPE ")).length;
    const helps = text.split("\n").filter((l) => l.startsWith("# HELP ")).length;
    expect(types).toBe(helps);
    expect(types).toBeGreaterThan(15);
    expect(text.endsWith("\n")).toBe(true);
  });
});

describe("escapeLabelValue", () => {
  it("escapes the three characters the exposition format reserves", () => {
    expect(escapeLabelValue('a\\b"c\nd')).toBe('a\\\\b\\"c\\nd');
  });
});

describe("the listener and the gateway together", () => {
  function mockReq(url: string, headers: Record<string, string> = {}): NodeReqLike {
    return {
      method: "GET",
      url,
      headers,
      socket: { remoteAddress: "203.0.113.1" },
      async *[Symbol.asyncIterator]() {},
    };
  }
  function mockRes(): NodeResLike & { status: number } {
    return {
      status: 0,
      writeHead(status: number) {
        this.status = status;
      },
      end() {},
    };
  }

  it("names the matched route, the unmatched request and the unauthenticated one", async () => {
    const manifest = await loadBuiltinPack("erp-retail");
    const m = new ServingMetrics({ version: "0.0.0", startedAtMs: Date.now() });
    const { httpServer, gateway } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: [parseApiKeySpec(`key-manager:store_manager:${TENANT}`)],
      onExecution: m.executionSink,
    });
    m.declareOperations(gateway.routes.list().map((r) => r.operationId));
    const listener = createNodeRequestListener(httpServer, null, [], m);
    const statuses: number[] = [];
    for (const [url, headers] of [
      ["/v1/products", { "x-api-key": "key-manager" }],
      ["/v1/products", { "x-api-key": "not-a-key" }],
      ["/v1/no-such-thing", { "x-api-key": "key-manager" }],
    ] as const) {
      const res = mockRes();
      await listener(mockReq(url, headers), res);
      statuses.push(res.status);
    }
    expect(statuses).toEqual([200, 401, 404]);
    const text = m.render();
    const s = samples(text);
    const listOp = gateway.routes
      .list()
      .find(
        (r) =>
          r.method === "GET" &&
          r.operationId.endsWith(".list") &&
          r.operationId.startsWith("product"),
      )?.operationId;
    expect(
      s.get(`crossengin_http_requests_total{operation="${String(listOp)}",status_class="2xx"}`),
    ).toBe(1);
    expect(s.get('crossengin_gateway_denials_total{stage="authenticate",outcome="deny"}')).toBe(1);
    // The 401 never reached route matching; the 404 matched nothing.
    expect(
      s.get(
        `crossengin_http_requests_total{operation="${BEFORE_ROUTE_OPERATION}",status_class="4xx"}`,
      ),
    ).toBe(1);
    expect(
      s.get(
        `crossengin_http_requests_total{operation="${UNMATCHED_OPERATION}",status_class="4xx"}`,
      ),
    ).toBe(1);
    expect(text).not.toContain(TENANT);
    expect(text).not.toContain("no-such-thing");
    expect(text).not.toContain("key-manager");
  });
});
