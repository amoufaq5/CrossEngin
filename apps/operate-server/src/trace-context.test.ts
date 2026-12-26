import type { PipelineExecution } from "@crossengin/api-gateway";
import { InMemoryEntityStore } from "@crossengin/operate-runtime";
import { describe, expect, it, vi } from "vitest";

import { loadBuiltinPack } from "./manifest-source.js";
import { createNodeRequestListener } from "./node.js";
import { parseApiKeySpec } from "./principals.js";
import { buildOperateHttpServer } from "./server.js";

import type { SpanRecord } from "./otlp-exporter.js";
import {
  MAX_SPAN_LINKS,
  RequestTracing,
  formatTraceparent,
  installTraceFetchPropagation,
  installTraceLogContext,
  newSpanId,
  newTraceId,
  parseTraceparent,
  spanMethod,
  traceOutboundSender,
} from "./trace-context.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT = "00f067aa0ba902b7";

function sink(): { spans: SpanRecord[]; add: (s: SpanRecord) => void } {
  const spans: SpanRecord[] = [];
  return { spans, add: (s) => spans.push(s) };
}

function execution(partial: Partial<PipelineExecution>): PipelineExecution {
  return {
    routeOperationId: null,
    routeMatchOutcome: null,
    authOutcome: "anonymous",
    finalOutcome: "pass",
    finalStage: "emit_audit",
    ...partial,
  } as unknown as PipelineExecution;
}

describe("parseTraceparent", () => {
  it("reads the W3C example and the sampled flag", () => {
    expect(parseTraceparent(`00-${TRACE}-${PARENT}-01`)).toEqual({
      traceId: TRACE,
      parentSpanId: PARENT,
      sampled: true,
    });
    expect(parseTraceparent(`00-${TRACE}-${PARENT}-00`)?.sampled).toBe(false);
  });

  it("refuses every malformed shape so the caller restarts the trace", () => {
    const bad = [
      undefined,
      null,
      "",
      `00-${TRACE.toUpperCase()}-${PARENT}-01`,
      `ff-${TRACE}-${PARENT}-01`,
      `00-${"0".repeat(32)}-${PARENT}-01`,
      `00-${TRACE}-${"0".repeat(16)}-01`,
      `00-${TRACE}-${PARENT}-01-extra`,
      `00-${TRACE}-${PARENT}`,
      `00-${TRACE}-${PARENT}-01, 00-${TRACE}-${PARENT}-01`,
      ["a", "b"],
      `00-${TRACE}-${PARENT}-01`.padEnd(600, "x"),
    ];
    for (const v of bad) expect(parseTraceparent(v as string | undefined), String(v)).toBeNull();
  });

  it("reads a later version by its first four fields (forward compatibility)", () => {
    expect(parseTraceparent(`01-${TRACE}-${PARENT}-01-whatever`)?.traceId).toBe(TRACE);
  });

  it("formats what it parses", () => {
    expect(formatTraceparent(TRACE, PARENT, true)).toBe(`00-${TRACE}-${PARENT}-01`);
    const id = newTraceId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(newSpanId()).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("RequestTracing — requests", () => {
  it("continues an incoming trace as a child span and inherits its sampling decision", async () => {
    const s = sink();
    const tracing = new RequestTracing({ incoming: "honour", sink: s, nowNs: () => 1_000n });
    tracing.declareOperations(["invoice.list"]);
    const span = tracing.beginRequest(`00-${TRACE}-${PARENT}-01`);
    expect(span.context.traceId).toBe(TRACE);
    expect(span.context.parentSpanId).toBe(PARENT);
    expect(span.responseHeader).toBe(`00-${TRACE}-${span.context.spanId}-01`);
    await span.within(async () => {
      tracing.executionSink(
        execution({ routeOperationId: "invoice.list", routeMatchOutcome: "matched" } as never),
      );
      expect(tracing.current()?.traceId).toBe(TRACE);
    });
    span.end("GET", 200);
    span.end("GET", 500);
    expect(s.spans).toHaveLength(1);
    expect(s.spans[0]).toMatchObject({
      traceId: TRACE,
      parentSpanId: PARENT,
      name: "invoice.list",
      kind: 2,
      attributes: [
        ["http.request.method", "GET"],
        ["http.response.status_code", 200],
      ],
      error: false,
    });
  });

  it("names a span after the bounded label only: an undeclared operation is `other`", async () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s });
    tracing.declareOperations(["invoice.list"]);
    const span = tracing.beginRequest(undefined);
    await span.within(async () => {
      tracing.executionSink(
        execution({ routeOperationId: "acmeWidget.list", routeMatchOutcome: "matched" } as never),
      );
    });
    span.end("BREW", 503);
    expect(s.spans[0]?.name).toBe("other");
    expect(s.spans[0]?.attributes[0]).toEqual(["http.request.method", "_OTHER"]);
    expect(s.spans[0]?.error).toBe(true);
    // A request the gateway never saw reads `outside_gateway`, one refused before matching `before_route`.
    const outside = tracing.beginRequest(undefined);
    outside.end("GET", 200);
    expect(s.spans[1]?.name).toBe("outside_gateway");
  });

  it("exports nothing for an unsampled trace, and roots are unsampled when no exporter is configured", () => {
    const s = sink();
    const exporting = new RequestTracing({ incoming: "honour", sink: s });
    const notSampled = exporting.beginRequest(`00-${TRACE}-${PARENT}-00`);
    notSampled.end("GET", 200);
    expect(s.spans).toHaveLength(0);
    expect(exporting.beginRequest(undefined).context.sampled).toBe(true);
    const quiet = new RequestTracing({ incoming: "honour", sink: null });
    const root = quiet.beginRequest(undefined);
    expect(root.context.sampled).toBe(false);
    expect(root.responseHeader.endsWith("-00")).toBe(true);
    // An incoming sampled flag is still passed on, so a caller's decision survives this hop.
    expect(quiet.beginRequest(`00-${TRACE}-${PARENT}-01`).context.sampled).toBe(true);
  });

  it("keeps concurrent requests' contexts apart", async () => {
    const tracing = new RequestTracing({ sink: null });
    const a = tracing.beginRequest(undefined);
    const b = tracing.beginRequest(undefined);
    const seen: string[] = [];
    await Promise.all([
      a.within(async () => {
        await new Promise((r) => setTimeout(r, 5));
        seen.push(`a:${tracing.current()?.traceId === a.context.traceId}`);
      }),
      b.within(async () => {
        seen.push(`b:${tracing.current()?.traceId === b.context.traceId}`);
      }),
    ]);
    expect(seen.sort()).toEqual(["a:true", "b:true"]);
    expect(tracing.current()).toBeUndefined();
  });
});

describe("installTraceLogContext", () => {
  it("appends the ids inside a request and nothing outside one, and restores the console", async () => {
    const lines: unknown[][] = [];
    const target = {
      log: (...a: unknown[]) => lines.push(a),
      info: (...a: unknown[]) => lines.push(a),
      warn: (...a: unknown[]) => lines.push(a),
      error: (...a: unknown[]) => lines.push(a),
      debug: (...a: unknown[]) => lines.push(a),
    } as unknown as Console;
    const tracing = new RequestTracing({ incoming: "honour", sink: null });
    const restore = installTraceLogContext(tracing, target);
    expect(installTraceLogContext(tracing, target)()).toBeUndefined(); // a second install is a no-op
    target.info("[boot] outside");
    const span = tracing.beginRequest(`00-${TRACE}-${PARENT}-01`);
    await span.within(async () => {
      target.error("[x] inside", 42);
    });
    expect(lines[0]).toEqual(["[boot] outside"]);
    expect(lines[1]).toEqual([
      "[x] inside",
      42,
      `trace_id=${TRACE} span_id=${span.context.spanId}`,
    ]);
    restore();
    await span.within(async () => {
      target.warn("after restore");
    });
    expect(lines[2]).toEqual(["after restore"]);
  });
});

describe("installTraceFetchPropagation", () => {
  function target(): { fetch: typeof fetch; calls: { url: string; headers: Headers }[] } {
    const calls: { url: string; headers: Headers }[] = [];
    return {
      calls,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), headers: new Headers(init?.headers) });
        return new Response("ok", { status: 201 });
      }) as typeof fetch,
    };
  }

  it("sends a child traceparent inside a request and records a client span with no host", async () => {
    const s = sink();
    const tracing = new RequestTracing({ incoming: "honour", sink: s });
    const t = target();
    const hook = installTraceFetchPropagation(tracing, t);
    const span = tracing.beginRequest(`00-${TRACE}-${PARENT}-01`);
    await span.within(async () => {
      await t.fetch("https://tenant-webhook.example/hook", {
        method: "POST",
        headers: { "x-a": "1" },
      });
    });
    const sent = t.calls[0]!.headers;
    expect(sent.get("x-a")).toBe("1");
    const parsed = parseTraceparent(sent.get("traceparent"));
    expect(parsed?.traceId).toBe(TRACE);
    expect(parsed?.parentSpanId).not.toBe(span.context.spanId); // the client span's own id
    expect(s.spans).toHaveLength(1);
    expect(s.spans[0]).toMatchObject({
      kind: 3,
      name: "HTTP POST",
      parentSpanId: span.context.spanId,
      traceId: TRACE,
    });
    expect(
      JSON.stringify(s.spans[0], (_, v: unknown) => (typeof v === "bigint" ? v.toString() : v)),
    ).not.toContain("tenant-webhook");
    hook.uninstall();
    expect(t.fetch).toBe(hook.original);
  });

  it("starts a fresh trace outside a request, and keeps a caller's own traceparent", async () => {
    const tracing = new RequestTracing({ sink: null });
    const t = target();
    installTraceFetchPropagation(tracing, t);
    await t.fetch("https://vendor.example/a");
    const header = t.calls[0]!.headers.get("traceparent");
    expect(parseTraceparent(header)).not.toBeNull();
    expect(header!.endsWith("-00")).toBe(true); // not exporting, so not claimed sampled
    await t.fetch("https://vendor.example/b", {
      headers: { traceparent: `00-${TRACE}-${PARENT}-01` },
    });
    expect(t.calls[1]!.headers.get("traceparent")).toBe(`00-${TRACE}-${PARENT}-01`);
  });

  it("records a failed call and rethrows it", async () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s });
    const failing = {
      fetch: (async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch,
    };
    installTraceFetchPropagation(tracing, failing);
    await expect(failing.fetch("https://x.example")).rejects.toThrow(/fetch failed/);
    expect(s.spans[0]?.error).toBe(true);
    expect(s.spans[0]?.attributes).toContainEqual(["error.type", "fetch_failed"]);
  });

  it("never lets an exporter fault reach the call", async () => {
    const tracing = new RequestTracing({
      sink: {
        add: vi.fn(() => {
          throw new Error("full");
        }),
      },
    });
    const t = target();
    installTraceFetchPropagation(tracing, t);
    await expect(t.fetch("https://x.example")).resolves.toBeInstanceOf(Response);
  });
});

describe("spanMethod", () => {
  it("keeps standard methods and folds the rest", () => {
    expect(spanMethod("post")).toBe("POST");
    expect(spanMethod(undefined)).toBe("GET");
    expect(spanMethod("PROPFIND")).toBe("_OTHER");
  });
});

describe("the listener with tracing", () => {
  it("answers traceresponse, names the span after the matched route, and continues the caller's trace", async () => {
    const tenant = "00000000-0000-4000-8000-000000000001";
    const s = sink();
    const tracing = new RequestTracing({ incoming: "honour", sink: s });
    const manifest = await loadBuiltinPack("erp-retail");
    const { httpServer, gateway } = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store: new InMemoryEntityStore(),
      apiKeys: [parseApiKeySpec(`key-manager:store_manager:${tenant}`)],
      onExecution: tracing.executionSink,
    });
    tracing.declareOperations(gateway.routes.list().map((r) => r.operationId));
    const listener = createNodeRequestListener(httpServer, null, [], null, tracing);
    const heads: Record<string, string>[] = [];
    for (const headers of [
      { "x-api-key": "key-manager", traceparent: `00-${TRACE}-${PARENT}-01` },
      { "x-api-key": "key-manager" },
    ]) {
      await listener(
        {
          method: "GET",
          url: "/v1/products",
          headers,
          socket: { remoteAddress: "203.0.113.1" },
          async *[Symbol.asyncIterator]() {},
        },
        {
          writeHead(_status: number, h?: Record<string, string>) {
            heads.push(h ?? {});
          },
          end() {},
        },
      );
    }
    const continued = parseTraceparent(heads[0]!["traceresponse"]);
    expect(continued?.traceId).toBe(TRACE);
    expect(s.spans[0]).toMatchObject({
      traceId: TRACE,
      parentSpanId: PARENT,
      name: "product.list",
      kind: 2,
    });
    expect(s.spans[0]!.attributes).toContainEqual(["http.response.status_code", 200]);
    // No traceparent: a fresh trace, still answered and still exported.
    expect(parseTraceparent(heads[1]!["traceresponse"])?.traceId).not.toBe(TRACE);
    expect(s.spans[1]?.parentSpanId).toBeNull();
    const all = JSON.stringify(s.spans, (_, v: unknown) =>
      typeof v === "bigint" ? v.toString() : v,
    );
    expect(all).not.toContain(tenant);
    expect(all).not.toContain("key-manager");
    expect(all).not.toContain("/v1/products");
  });
});

describe("traceOutboundSender", () => {
  it("adds a traceparent to an integrations delivery and records its status, keeping a sender's own", async () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s });
    const seen: Record<string, string>[] = [];
    const send = traceOutboundSender(tracing, async (req) => {
      seen.push({ ...req.headers });
      return { kind: "answered", status: 202, bodySha256: "0".repeat(64) };
    });
    await send({
      url: new URL("https://hooks.example/x"),
      headers: { "x-crossengin-signature": "t=1,v1=a" },
      body: "{}",
    });
    expect(parseTraceparent(seen[0]!["traceparent"])).not.toBeNull();
    expect(seen[0]!["x-crossengin-signature"]).toBe("t=1,v1=a");
    expect(s.spans[0]).toMatchObject({ kind: 3, name: "HTTP POST", error: false });
    await send({
      url: new URL("https://hooks.example/x"),
      headers: { traceparent: `00-${TRACE}-${PARENT}-01` },
      body: "{}",
    });
    expect(seen[1]!["traceparent"]).toBe(`00-${TRACE}-${PARENT}-01`);
    const refused = traceOutboundSender(tracing, async () => ({
      kind: "refused_address",
      detail: "private",
    }));
    await refused({ url: new URL("https://hooks.example/x"), headers: {}, body: "{}" });
    expect(s.spans.at(-1)?.error).toBe(true);
  });
});

describe("ADR-0623: an incoming traceparent restarts the trace by default", () => {
  it("starts a new trace, keeps the caller's as a link, and samples by its own decision", async () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s });
    expect(tracing.incomingPolicy).toBe("restart");
    // The caller asks for its trace and for sampling it (`-01`); neither is taken.
    const span = tracing.beginRequest(`00-${TRACE}-${PARENT}-01`);
    expect(span.context.traceId).not.toBe(TRACE);
    expect(span.context.parentSpanId).toBeNull();
    expect(span.responseHeader.startsWith(`00-${span.context.traceId}-`)).toBe(true);
    span.end("GET", 200);
    expect(s.spans[0]).toMatchObject({
      traceId: span.context.traceId,
      parentSpanId: null,
      links: [{ traceId: TRACE, spanId: PARENT }],
    });
  });

  it("does not let a caller turn sampling on when no exporter is configured", () => {
    const tracing = new RequestTracing({ sink: null });
    const span = tracing.beginRequest(`00-${TRACE}-${PARENT}-01`);
    expect(span.context.sampled).toBe(false);
    expect(span.responseHeader.endsWith("-00")).toBe(true);
  });

  it("records no link for an invalid header", () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s });
    tracing.beginRequest("not-a-traceparent").end("GET", 200);
    expect(s.spans[0]?.links).toBeUndefined();
  });
});

describe("ADR-0623: --outbound-traceparent omit", () => {
  it("withholds the header from fetch and from the integrations sender, and keeps the client span", async () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s, outbound: "omit" });
    const calls: Headers[] = [];
    const t = {
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        calls.push(new Headers(init?.headers));
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    };
    installTraceFetchPropagation(tracing, t);
    await t.fetch("https://vendor.example/a", { headers: { "x-a": "1" } });
    expect(calls[0]!.get("traceparent")).toBeNull();
    expect(calls[0]!.get("x-a")).toBe("1");
    const seen: Record<string, string>[] = [];
    const send = traceOutboundSender(tracing, async (req) => {
      seen.push({ ...req.headers });
      return { kind: "answered", status: 200, bodySha256: "0".repeat(64) };
    });
    await send({ url: new URL("https://hooks.example/x"), headers: {}, body: "{}" });
    expect(seen[0]!["traceparent"]).toBeUndefined();
    expect(s.spans.map((x) => x.name)).toEqual(["HTTP GET", "HTTP POST"]);
  });
});

describe("ADR-0623: background passes open their own trace", () => {
  it("puts a pass's log lines and outbound calls under one trace, and records the pass span when asked", async () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s });
    const calls: Headers[] = [];
    const t = {
      fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
        calls.push(new Headers(init?.headers));
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    };
    installTraceFetchPropagation(tracing, t);
    const lines: unknown[][] = [];
    const fake = { log: (...a: unknown[]) => lines.push(a) } as unknown as Console;
    const restore = installTraceLogContext(tracing, fake);
    const out = await tracing.runBackgroundPass(
      "notification_drain",
      async () => {
        fake.log("sending");
        await t.fetch("https://a.example");
        await t.fetch("https://b.example");
        return 2;
      },
      (n) => n > 0,
    );
    restore();
    expect(out).toBe(2);
    const a = parseTraceparent(calls[0]!.get("traceparent"));
    const b = parseTraceparent(calls[1]!.get("traceparent"));
    expect(a?.traceId).toBe(b?.traceId);
    const pass = s.spans.find((x) => x.name === "background.notification_drain");
    expect(pass).toMatchObject({ kind: 1, parentSpanId: null, traceId: a?.traceId });
    expect(s.spans.filter((x) => x.kind === 3).every((x) => x.parentSpanId === pass?.spanId)).toBe(
      true,
    );
    expect(String(lines[0]?.at(-1))).toContain(`trace_id=${a?.traceId}`);
  });

  it("does not record an idle pass, records a failed one, and rethrows", async () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s });
    await tracing.runBackgroundPass(
      "job_poll",
      async () => ({ claimed: 0 }),
      (r) => r.claimed > 0,
    );
    expect(s.spans).toHaveLength(0);
    await expect(
      tracing.runBackgroundPass("job_poll", async () => {
        throw new Error("db blip");
      }),
    ).rejects.toThrow("db blip");
    expect(s.spans).toMatchObject([{ name: "background.job_poll", error: true }]);
  });

  it("exports nothing without an exporter, whatever the pass returns", async () => {
    const tracing = new RequestTracing({ sink: null });
    const bound = tracing.backgroundPass<number>("timer_poll");
    expect(await bound(async () => 7)).toBe(7);
  });
});

describe("ADR-0632: queued work carries its origin", () => {
  const ORIGIN_TRACE = "0af7651916cd43dd8448eb211c80319c";
  const ORIGIN_SPAN = "b7ad6b7169203331";
  const ORIGIN = `00-${ORIGIN_TRACE}-${ORIGIN_SPAN}-01`;

  it("names the current span as a traceparent, and nothing outside a trace", async () => {
    const tracing = new RequestTracing({ sink: null });
    expect(tracing.currentTraceparent()).toBeNull();
    const span = tracing.beginRequest(undefined);
    const inside = await span.within(async () => tracing.currentTraceparent());
    expect(inside).toBe(span.responseHeader);
  });

  it("links the current span to the origin, once, and never to its own trace or past the cap", async () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s });
    const span = tracing.beginRequest(undefined);
    await span.within(async () => {
      expect(tracing.addLink(ORIGIN)).toBe(true);
      expect(tracing.addLink(ORIGIN)).toBe(false);
      expect(tracing.addLink("garbage")).toBe(false);
      expect(tracing.addLink(null)).toBe(false);
      expect(tracing.addLink(span.responseHeader)).toBe(false);
      for (let i = 0; i < 40; i += 1) tracing.addLink(`00-${newTraceId()}-${newSpanId()}-00`);
    });
    span.end("POST", 200);
    const links = s.spans[0]?.links ?? [];
    expect(links[0]).toEqual({ traceId: ORIGIN_TRACE, spanId: ORIGIN_SPAN });
    expect(links).toHaveLength(MAX_SPAN_LINKS);
    expect(tracing.addLink(ORIGIN)).toBe(false);
  });

  it("keeps the restart link beside a link added later", async () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s });
    const span = tracing.beginRequest(`00-${TRACE}-${PARENT}-01`);
    await span.within(async () => tracing.addLink(ORIGIN));
    span.end("POST", 200);
    expect(s.spans[0]?.links).toEqual([
      { traceId: TRACE, spanId: PARENT },
      { traceId: ORIGIN_TRACE, spanId: ORIGIN_SPAN },
    ]);
  });

  it("continues the origin trace, so an outbound call is its child, and runs as-is on a bad value", async () => {
    const tracing = new RequestTracing({ sink: null });
    const inOrigin = await tracing.continueTrace(ORIGIN, async () => tracing.currentTraceparent());
    expect(inOrigin).toBe(ORIGIN);
    const span = tracing.beginRequest(undefined);
    const kept = await span.within(() =>
      tracing.continueTrace("not-a-traceparent", async () => tracing.currentTraceparent()),
    );
    expect(kept).toBe(span.responseHeader);
    await expect(
      tracing.continueTrace(ORIGIN, async () => {
        throw new Error("send failed");
      }),
    ).rejects.toThrow("send failed");
  });
});

describe("queued work continues the trace that queued it (ADR-0640)", () => {
  const ORIGIN = "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";

  it("runs a job as a child span of its origin, linked to the poll that claimed it", async () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s });
    const inside = await tracing.runBackgroundPass("job_poll", () =>
      tracing.runQueuedWork("job_run", ORIGIN, async () => tracing.currentTraceparent()),
    );
    const run = s.spans.find((x) => x.name === "background.job_run");
    const poll = s.spans.find((x) => x.name === "background.job_poll");
    expect(run).toMatchObject({
      traceId: "0af7651916cd43dd8448eb211c80319c",
      parentSpanId: "b7ad6b7169203331",
      kind: 1,
      error: false,
    });
    expect(run?.links).toEqual([{ traceId: poll?.traceId, spanId: poll?.spanId }]);
    // Work done inside the run (an outbound call) is under the run's own span.
    expect(parseTraceparent(inside)?.traceId).toBe("0af7651916cd43dd8448eb211c80319c");
    expect(parseTraceparent(inside)?.parentSpanId).toBe(run?.spanId);
  });

  it("runs in the current context, recording nothing extra, with no usable origin", async () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s });
    for (const origin of [null, undefined, "garbage"]) {
      await tracing.runQueuedWork("job_run", origin, async () => undefined);
    }
    expect(s.spans.filter((x) => x.name === "background.job_run")).toEqual([]);
  });

  it("marks the span an error and rethrows when the run throws", async () => {
    const s = sink();
    const tracing = new RequestTracing({ sink: s });
    await expect(
      tracing.runQueuedWork("job_run", ORIGIN, async () => {
        throw new Error("handler failed");
      }),
    ).rejects.toThrow("handler failed");
    expect(s.spans.find((x) => x.name === "background.job_run")?.error).toBe(true);
  });
});
