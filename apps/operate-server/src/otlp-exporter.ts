/**
 * OTLP/HTTP span export, JSON encoding, hand-written (ADR-0603).
 *
 * Emits nothing unless `--otlp-endpoint` is set. The encoding is the OTLP/JSON mapping of
 * `ExportTraceServiceRequest` (trace and span ids as lowercase hex, 64-bit integers as decimal
 * strings), which every OpenTelemetry collector accepts on `POST /v1/traces` with
 * `content-type: application/json`. A client library would be this app's only runtime package for a
 * few dozen lines of JSON, and would make attributes easy to widen by accident.
 *
 * Three properties are the design:
 *
 * - **Never blocks a request.** A span is pushed onto an in-memory queue and the request moves on.
 *   The queue is bounded (`maxQueue`); past it a span is **dropped and counted**, never awaited.
 * - **One request in flight.** Batches go out one at a time, each bounded by a timeout, so a slow
 *   collector costs one socket and a growing drop count rather than a pile of sockets and a growing
 *   heap. A failed batch is dropped (counted), not retried: a retry queue is the unbounded heap this
 *   exists to avoid.
 * - **No tenant data.** A span carries ids, a bounded name (the metrics surface's operation labels,
 *   or `HTTP <METHOD>`), a kind, two timestamps, the method, the status code and an error flag. No
 *   path, no host, no tenant, no user, no record value: a client span's host could be a tenant's own
 *   webhook endpoint, which is tenant configuration.
 */

export const SPAN_KIND = { internal: 1, server: 2, client: 3 } as const;
export type SpanKind = (typeof SPAN_KIND)[keyof typeof SPAN_KIND];

export type SpanAttribute = readonly [key: string, value: string | number];

export interface SpanRecord {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly kind: SpanKind;
  readonly startNs: bigint;
  readonly endNs: bigint;
  readonly attributes: readonly SpanAttribute[];
  readonly error: boolean;
  /**
   * Spans this one is related to without being their child — an incoming `traceparent` the request
   * did not join (ADR-0623). Ids only; no attributes.
   */
  readonly links?: readonly { readonly traceId: string; readonly spanId: string }[];
}

export interface SpanSink {
  add(span: SpanRecord): void;
}

export interface OtlpResource {
  readonly serviceName: string;
  readonly serviceVersion: string;
}

export const OTLP_TRACES_PATH = "/v1/traces";
export const OTLP_HEADERS_ENV = "OTEL_EXPORTER_OTLP_HEADERS";
export const OTLP_TRACES_HEADERS_ENV = "OTEL_EXPORTER_OTLP_TRACES_HEADERS";

function attribute([key, value]: SpanAttribute): { key: string; value: Record<string, string> } {
  return typeof value === "number"
    ? { key, value: { intValue: String(Math.trunc(value)) } }
    : { key, value: { stringValue: value } };
}

/** The OTLP/JSON body for a batch of spans from one resource. */
export function encodeOtlpTraces(spans: readonly SpanRecord[], resource: OtlpResource): string {
  return JSON.stringify({
    resourceSpans: [
      {
        resource: {
          attributes: [
            attribute(["service.name", resource.serviceName]),
            attribute(["service.version", resource.serviceVersion]),
          ],
        },
        scopeSpans: [
          {
            scope: { name: "crossengin.operate-server", version: resource.serviceVersion },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId !== null ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: s.kind,
              startTimeUnixNano: s.startNs.toString(),
              endTimeUnixNano: (s.endNs < s.startNs ? s.startNs : s.endNs).toString(),
              attributes: s.attributes.map(attribute),
              ...(s.links !== undefined && s.links.length > 0
                ? { links: s.links.map((l) => ({ traceId: l.traceId, spanId: l.spanId })) }
                : {}),
              // STATUS_CODE_ERROR is 2; an ordinary span leaves the status unset (0), per semconv for
              // a server span whose status is below 500.
              status: s.error ? { code: 2 } : {},
            })),
          },
        ],
      },
    ],
  });
}

/** Why a configured endpoint was refused. Each names the flag; none echoes a credential. */
export class OtlpConfigError extends Error {
  override readonly name = "OtlpConfigError";
}

/**
 * The traces URL for `--otlp-endpoint`: the base URL with `/v1/traces` appended, which is what
 * `OTEL_EXPORTER_OTLP_ENDPOINT` means to every OpenTelemetry SDK. A URL already ending in
 * `/v1/traces` is taken as is. Refused: a scheme other than http/https, and any userinfo — a
 * credential belongs in `OTEL_EXPORTER_OTLP_HEADERS`, because argv is readable by `ps` (ADR-0301).
 */
export function resolveOtlpTracesUrl(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new OtlpConfigError("--otlp-endpoint is not a URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new OtlpConfigError("--otlp-endpoint must be an http or https URL");
  }
  if (url.username !== "" || url.password !== "") {
    throw new OtlpConfigError(
      `--otlp-endpoint must not carry credentials (argv is readable by ps); put them in ${OTLP_HEADERS_ENV}`,
    );
  }
  url.hash = "";
  if (!url.pathname.endsWith(OTLP_TRACES_PATH)) {
    url.pathname = `${url.pathname.replace(/\/+$/, "")}${OTLP_TRACES_PATH}`;
  }
  return url;
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Headers the exporter sets itself, or that would change how the request is framed. */
const RESERVED_HEADERS = new Set([
  "content-type",
  "content-length",
  "host",
  "transfer-encoding",
  "connection",
]);

/**
 * Parses the OpenTelemetry headers variable: `key=value` pairs separated by commas, each part
 * trimmed and percent-decoded. `OTEL_EXPORTER_OTLP_TRACES_HEADERS` wins over the general one, as the
 * OpenTelemetry specification orders them. A malformed entry refuses the boot naming the variable
 * and the entry's position, never its value.
 */
export function parseOtlpHeaders(env: Readonly<Record<string, string | undefined>>): {
  readonly headers: Readonly<Record<string, string>>;
  readonly source: string | null;
} {
  const source =
    (env[OTLP_TRACES_HEADERS_ENV] ?? "").trim() !== ""
      ? OTLP_TRACES_HEADERS_ENV
      : (env[OTLP_HEADERS_ENV] ?? "").trim() !== ""
        ? OTLP_HEADERS_ENV
        : null;
  if (source === null) return { headers: {}, source: null };
  const headers: Record<string, string> = {};
  const parts = (env[source] ?? "").split(",");
  parts.forEach((part, i) => {
    if (part.trim() === "") return;
    const eq = part.indexOf("=");
    if (eq <= 0) throw new OtlpConfigError(`${source} entry ${String(i + 1)} is not key=value`);
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(part.slice(0, eq).trim());
      value = decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      throw new OtlpConfigError(`${source} entry ${String(i + 1)} is not valid percent-encoding`);
    }
    if (!HEADER_NAME.test(key))
      throw new OtlpConfigError(`${source} entry ${String(i + 1)} has an invalid header name`);
    if (RESERVED_HEADERS.has(key.toLowerCase())) {
      throw new OtlpConfigError(
        `${source} entry ${String(i + 1)} names a header the exporter sets itself`,
      );
    }
    if (/[\r\n\0]/.test(value))
      throw new OtlpConfigError(
        `${source} entry ${String(i + 1)} has a control character in its value`,
      );
    headers[key.toLowerCase()] = value;
  });
  return { headers, source };
}

export interface OtlpExporterStats {
  readonly exported: number;
  readonly dropped: number;
  readonly failedBatches: number;
  readonly queued: number;
}

export type ExportFetch = (
  url: string,
  init: RequestInit,
) => Promise<{ readonly ok: boolean; readonly status: number }>;

export interface OtlpHttpSpanExporterOptions {
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly resource: OtlpResource;
  /** The **unwrapped** fetch, so the exporter's own requests are never traced. */
  readonly fetch: ExportFetch;
  readonly maxQueue?: number;
  readonly batchSize?: number;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly nowMs?: () => number;
  /** Told about a failed batch, at most once a minute after the first (the counter has every one). */
  readonly onError?: (message: string) => void;
}

export const DEFAULT_OTLP_MAX_QUEUE = 2048;
export const DEFAULT_OTLP_BATCH_SIZE = 512;
export const DEFAULT_OTLP_INTERVAL_MS = 5_000;
export const DEFAULT_OTLP_TIMEOUT_MS = 10_000;
const ERROR_REPORT_EVERY_MS = 60_000;

export class OtlpHttpSpanExporter implements SpanSink {
  private queue: SpanRecord[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<void> | null = null;
  private exported = 0;
  private dropped = 0;
  private failedBatches = 0;
  private lastErrorReportMs: number | null = null;
  /** Set during shutdown, so a hung collector cannot hold the process past its own deadline. */
  private deadlineMs: number | null = null;
  private readonly maxQueue: number;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly nowMs: () => number;

  constructor(private readonly opts: OtlpHttpSpanExporterOptions) {
    this.maxQueue = opts.maxQueue ?? DEFAULT_OTLP_MAX_QUEUE;
    this.batchSize = opts.batchSize ?? DEFAULT_OTLP_BATCH_SIZE;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_OTLP_TIMEOUT_MS;
    this.nowMs = opts.nowMs ?? Date.now;
  }

  add(span: SpanRecord): void {
    if (this.queue.length >= this.maxQueue) {
      this.dropped += 1;
      return;
    }
    this.queue.push(span);
    if (this.queue.length >= this.batchSize && this.inFlight === null) void this.flush();
  }

  stats(): OtlpExporterStats {
    return {
      exported: this.exported,
      dropped: this.dropped,
      failedBatches: this.failedBatches,
      queued: this.queue.length,
    };
  }

  start(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(
      () => void this.flush(),
      this.opts.intervalMs ?? DEFAULT_OTLP_INTERVAL_MS,
    );
    this.timer.unref?.();
  }

  /** Sends what is queued, one batch at a time. A flush already running is joined, not doubled. */
  flush(): Promise<void> {
    if (this.inFlight !== null) return this.inFlight;
    if (this.queue.length === 0) return Promise.resolve();
    this.inFlight = this.drain().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /**
   * Stops the timer and sends what is left, giving up at the deadline (the rest is dropped, counted).
   * Each send's timeout is cut to the time left, so a hung collector costs at most the deadline.
   */
  async shutdown(deadlineMs = 2_000): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    const until = this.nowMs() + deadlineMs;
    this.deadlineMs = until;
    while (this.queue.length > 0 && this.nowMs() < until) {
      const failedBefore = this.failedBatches;
      await this.flush();
      if (this.failedBatches > failedBefore) break;
    }
    if (this.inFlight !== null) await this.inFlight;
    this.dropped += this.queue.length;
    this.queue = [];
  }

  private async drain(): Promise<void> {
    do {
      const batch = this.queue.splice(0, this.batchSize);
      if (batch.length === 0) return;
      const ok = await this.send(batch);
      if (!ok) return;
    } while (this.queue.length >= this.batchSize);
  }

  private async send(batch: readonly SpanRecord[]): Promise<boolean> {
    try {
      const res = await this.opts.fetch(this.opts.url.toString(), {
        method: "POST",
        headers: { ...this.opts.headers, "content-type": "application/json" },
        body: encodeOtlpTraces(batch, this.opts.resource),
        signal: AbortSignal.timeout(
          this.deadlineMs === null
            ? this.timeoutMs
            : Math.max(1, Math.min(this.timeoutMs, this.deadlineMs - this.nowMs())),
        ),
      });
      if (res.ok) {
        this.exported += batch.length;
        return true;
      }
      this.fail(batch.length, `collector answered HTTP ${String(res.status)}`);
      return false;
    } catch (err) {
      this.fail(batch.length, err instanceof Error ? err.name : "fetch_failed");
      return false;
    }
  }

  private fail(n: number, message: string): void {
    this.failedBatches += 1;
    this.dropped += n;
    const now = this.nowMs();
    if (this.lastErrorReportMs === null || now - this.lastErrorReportMs >= ERROR_REPORT_EVERY_MS) {
      this.lastErrorReportMs = now;
      this.opts.onError?.(
        `${message}; ${String(n)} span(s) dropped (${String(this.dropped)} in all)`,
      );
    }
  }
}

/** The boot line for the exporter. Names the host, never a header value. */
export function formatOtlpExporter(
  url: URL,
  headerSource: string | null,
  headerCount: number,
): string {
  const headers =
    headerSource === null ? "no headers" : `${String(headerCount)} header(s) from ${headerSource}`;
  return `exporting sampled spans to ${url.origin}${url.pathname} (OTLP/HTTP JSON, ${headers}); queue ${String(DEFAULT_OTLP_MAX_QUEUE)}, dropped spans are counted, never awaited`;
}
