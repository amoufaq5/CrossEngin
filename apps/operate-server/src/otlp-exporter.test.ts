import { describe, expect, it } from "vitest";

import {
  OtlpConfigError,
  OtlpHttpSpanExporter,
  encodeOtlpTraces,
  parseOtlpHeaders,
  resolveOtlpTracesUrl,
  type ExportFetch,
  type SpanRecord,
} from "./otlp-exporter.js";

const RESOURCE = { serviceName: "crossengin-operate-server", serviceVersion: "1.2.3" };

function span(i = 0, over: Partial<SpanRecord> = {}): SpanRecord {
  return {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: (i + 1).toString(16).padStart(16, "0"),
    parentSpanId: null,
    name: "invoice.list",
    kind: 2,
    startNs: 1_700_000_000_000_000_000n,
    endNs: 1_700_000_000_005_000_000n,
    attributes: [
      ["http.request.method", "GET"],
      ["http.response.status_code", 200],
    ],
    error: false,
    ...over,
  };
}

describe("encodeOtlpTraces", () => {
  it("writes the OTLP/JSON mapping: hex ids, nanosecond strings, typed attributes", () => {
    const body = JSON.parse(
      encodeOtlpTraces([span(0, { parentSpanId: "00f067aa0ba902b7", error: true })], RESOURCE),
    ) as {
      resourceSpans: {
        resource: { attributes: unknown[] };
        scopeSpans: { scope: { name: string }; spans: Record<string, unknown>[] }[];
      }[];
    };
    const rs = body.resourceSpans[0]!;
    expect(rs.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "crossengin-operate-server" } },
      { key: "service.version", value: { stringValue: "1.2.3" } },
    ]);
    const s = rs.scopeSpans[0]!.spans[0]!;
    expect(s).toEqual({
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "0000000000000001",
      parentSpanId: "00f067aa0ba902b7",
      name: "invoice.list",
      kind: 2,
      startTimeUnixNano: "1700000000000000000",
      endTimeUnixNano: "1700000000005000000",
      attributes: [
        { key: "http.request.method", value: { stringValue: "GET" } },
        { key: "http.response.status_code", value: { intValue: "200" } },
      ],
      status: { code: 2 },
    });
  });

  it("omits a root span's parent and never lets an end precede its start", () => {
    const s = JSON.parse(encodeOtlpTraces([span(0, { endNs: 1n })], RESOURCE)).resourceSpans[0]
      .scopeSpans[0].spans[0];
    expect("parentSpanId" in s).toBe(false);
    expect(s.endTimeUnixNano).toBe(s.startTimeUnixNano);
    expect(s.status).toEqual({});
  });
});

describe("resolveOtlpTracesUrl", () => {
  it("appends /v1/traces to a base URL, as OTEL_EXPORTER_OTLP_ENDPOINT means", () => {
    expect(resolveOtlpTracesUrl("http://collector:4318").toString()).toBe(
      "http://collector:4318/v1/traces",
    );
    expect(resolveOtlpTracesUrl("https://otel.example/prefix/").toString()).toBe(
      "https://otel.example/prefix/v1/traces",
    );
    expect(resolveOtlpTracesUrl("https://otel.example/v1/traces").toString()).toBe(
      "https://otel.example/v1/traces",
    );
  });

  it("refuses a non-http scheme and credentials on argv", () => {
    expect(() => resolveOtlpTracesUrl("ftp://x")).toThrow(OtlpConfigError);
    expect(() => resolveOtlpTracesUrl("not a url")).toThrow(/not a URL/);
    let message = "";
    try {
      resolveOtlpTracesUrl("https://user:s3cret@otel.example");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/OTEL_EXPORTER_OTLP_HEADERS/);
    expect(message).not.toContain("s3cret");
  });
});

describe("parseOtlpHeaders", () => {
  it("reads key=value pairs, percent-decoded, the traces variable winning", () => {
    expect(parseOtlpHeaders({}).source).toBeNull();
    expect(
      parseOtlpHeaders({ OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer%20abc, x-team = ops" }),
    ).toEqual({
      headers: { authorization: "Bearer abc", "x-team": "ops" },
      source: "OTEL_EXPORTER_OTLP_HEADERS",
    });
    expect(
      parseOtlpHeaders({
        OTEL_EXPORTER_OTLP_HEADERS: "a=1",
        OTEL_EXPORTER_OTLP_TRACES_HEADERS: "b=2",
      }).headers,
    ).toEqual({ b: "2" });
  });

  it("refuses a malformed entry by position and never echoes a value", () => {
    for (const bad of [
      "novalue",
      "=x",
      "bad name=1",
      "content-type=text/plain",
      "a=%zz",
      "a=1%0d%0aX: y",
    ]) {
      let message = "";
      try {
        parseOtlpHeaders({ OTEL_EXPORTER_OTLP_HEADERS: `ok=1,${bad}` });
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message, bad).toMatch(/OTEL_EXPORTER_OTLP_HEADERS entry 2/);
      expect(message).not.toContain("text/plain");
    }
  });
});

describe("OtlpHttpSpanExporter", () => {
  function recorder(status = 200): {
    fetch: ExportFetch;
    bodies: string[];
    headers: Record<string, string>[];
  } {
    const bodies: string[] = [];
    const headers: Record<string, string>[] = [];
    return {
      bodies,
      headers,
      fetch: async (_url, init) => {
        bodies.push(String(init.body));
        headers.push(init.headers as Record<string, string>);
        return { ok: status >= 200 && status < 300, status };
      },
    };
  }
  const url = new URL("http://127.0.0.1:4318/v1/traces");

  it("batches, sends with the configured headers, and counts what it delivered", async () => {
    const r = recorder();
    const ex = new OtlpHttpSpanExporter({
      url,
      headers: { authorization: "Bearer t" },
      resource: RESOURCE,
      fetch: r.fetch,
      batchSize: 2,
    });
    ex.add(span(0));
    expect(r.bodies).toHaveLength(0); // below the batch size: no send on the request path
    ex.add(span(1)); // reaches the batch size: a flush starts
    await ex.flush();
    ex.add(span(2));
    await ex.flush();
    expect(r.bodies).toHaveLength(2);
    expect(r.headers[0]).toEqual({ authorization: "Bearer t", "content-type": "application/json" });
    expect(ex.stats()).toEqual({ exported: 3, dropped: 0, failedBatches: 0, queued: 0 });
  });

  it("drops past its queue rather than growing, and counts it", () => {
    const ex = new OtlpHttpSpanExporter({
      url,
      headers: {},
      resource: RESOURCE,
      fetch: recorder().fetch,
      maxQueue: 3,
      batchSize: 100,
    });
    for (let i = 0; i < 10; i += 1) ex.add(span(i));
    expect(ex.stats()).toMatchObject({ queued: 3, dropped: 7 });
  });

  it("drops a failed batch (no retry queue), reports it at most once a minute", async () => {
    let now = 0;
    const errors: string[] = [];
    const ex = new OtlpHttpSpanExporter({
      url,
      headers: {},
      resource: RESOURCE,
      fetch: recorder(503).fetch,
      nowMs: () => now,
      onError: (m) => errors.push(m),
    });
    ex.add(span(0));
    await ex.flush();
    ex.add(span(1));
    await ex.flush();
    expect(ex.stats()).toMatchObject({ exported: 0, dropped: 2, failedBatches: 2, queued: 0 });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/HTTP 503/);
    now = 61_000;
    ex.add(span(2));
    await ex.flush();
    expect(errors).toHaveLength(2);
  });

  it("joins a flush in flight rather than sending twice, and flushes what is left on shutdown", async () => {
    let release: () => void = () => undefined;
    const bodies: string[] = [];
    const slow: ExportFetch = async (_u, init) => {
      bodies.push(String(init.body));
      await new Promise<void>((r) => (release = r));
      return { ok: true, status: 200 };
    };
    const ex = new OtlpHttpSpanExporter({ url, headers: {}, resource: RESOURCE, fetch: slow });
    ex.add(span(0));
    const a = ex.flush();
    const b = ex.flush();
    expect(a).toBe(b);
    release();
    await a;
    expect(bodies).toHaveLength(1);
    ex.add(span(1));
    const done = ex.shutdown(1_000);
    await new Promise((r) => setTimeout(r, 0));
    release();
    await done;
    expect(ex.stats()).toMatchObject({ exported: 2, queued: 0 });
  });

  it("cuts a send's timeout to the shutdown deadline, so a hung collector cannot hold the process", async () => {
    const hung: ExportFetch = (_u, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(new DOMException("aborted", "TimeoutError")),
        );
      });
    const ex = new OtlpHttpSpanExporter({
      url,
      headers: {},
      resource: RESOURCE,
      fetch: hung,
      timeoutMs: 60_000,
    });
    ex.add(span(0));
    const started = Date.now();
    await ex.shutdown(50);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(ex.stats()).toMatchObject({ exported: 0, dropped: 1, queued: 0 });
  });

  it("counts a thrown fetch as a failed batch, naming the error class and not its message", async () => {
    const errors: string[] = [];
    const ex = new OtlpHttpSpanExporter({
      url,
      headers: {},
      resource: RESOURCE,
      fetch: async () => Promise.reject(new TypeError("connect ECONNREFUSED 10.0.0.5:4318")),
      onError: (m) => errors.push(m),
    });
    ex.add(span(0));
    await ex.flush();
    expect(ex.stats().failedBatches).toBe(1);
    expect(errors[0]).toMatch(/^TypeError/);
  });
});
