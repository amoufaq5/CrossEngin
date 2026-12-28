import type { Manifest } from "@crossengin/kernel/manifest";
import {
  InMemoryEntityStore,
  type EntityStore,
  type OperateServer,
} from "@crossengin/operate-runtime";

import type { EdgeTrust } from "@crossengin/api-gateway-runtime";
import type { RawHttpRequest, RawHttpResponse } from "./http.js";
import {
  readLimitedBody,
  resolveMaxRequestBodyBytes,
  routeBodyLimitFor,
  type RouteBodyLimit,
  RequestBodyTooLargeError,
} from "./request-body-limit.js";
import type { ApiKeySpec, JwtVerifyConfig } from "./principals.js";
import {
  OperateHttpServer,
  buildOperateHttpServer,
  internalErrorResponse,
  logServerError,
} from "./server.js";
import { finalizeOuterResponse, pathOfUrl, payloadTooLargeResponse } from "./outer-response.js";
import { OtlpHttpSpanExporter, resolveOtlpTracesUrl } from "./otlp-exporter.js";
import {
  RequestTracing,
  TRACEPARENT_HEADER,
  TRACERESPONSE_HEADER,
  installTraceFetchPropagation,
  type IncomingTraceparentPolicy,
  type OutboundTraceparentPolicy,
  type RequestSpan,
} from "./trace-context.js";

/**
 * Maps a Fetch API `Request` (Cloudflare Workers / edge runtimes / `undici`)
 * into the framework-neutral `RawHttpRequest` + body bytes that
 * `OperateHttpServer.dispatch` consumes. A GET/HEAD never reads a body; any
 * other method's body is read once as bytes, **under the same size cap the Node listener enforces**.
 * The client IP is taken from the edge's `cf-connecting-ip` (or `x-forwarded-for`) header.
 *
 * This read used to be `await request.arrayBuffer()` with no limit at all, so the 10 MiB control had
 * only ever existed on the Node path — a wider gap than the one ADR-0267 recorded, and one an edge
 * runtime feels harder, since it is the surface actually exposed to the internet. Streaming through
 * `readLimitedBody` refuses on the chunk that crosses the line instead of buffering the whole body
 * first, which is the only ordering that makes a cap a defence rather than a report.
 */
export async function fetchToRaw(
  request: Request,
  maxRequestBodyBytes?: number | null,
  /**
   * Per-route overrides (ADR-0331), the same set the Node path takes.
   *
   * Both paths or neither: ADR-0312 exists because the cap had only ever been on the Node path,
   * and a per-route allowance that applied to one and not the other would reopen exactly that —
   * on the surface actually exposed to the internet.
   */
  routeBodyLimits: readonly RouteBodyLimit[] = [],
): Promise<{ raw: RawHttpRequest; body: Uint8Array | null }> {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key] = value;
  });
  // `request.url` is absolute here, unlike Node's relative-form `req.url`, so the path is taken
  // from a parse rather than matched directly — a prefix like `/v1/a` would otherwise never match
  // `https://host/v1/a`. A URL this runtime cannot parse falls back to the platform cap, which is
  // the tighter of the two answers.
  const limit = routeBodyLimitFor(
    pathOfRequestUrl(request.url),
    routeBodyLimits.map((o) => ({ prefix: o.prefix, bytes: resolveMaxRequestBodyBytes(o.bytes) })),
    resolveMaxRequestBodyBytes(maxRequestBodyBytes ?? null),
  );
  let body: Uint8Array | null = null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    // `request.body` is a ReadableStream, which is async-iterable in Node but not dependably so in
    // every edge runtime — so the reader is driven by hand rather than trusting `for await`.
    body = request.body === null ? null : await readLimitedBody(streamChunks(request.body), limit);
  }
  const raw: RawHttpRequest = {
    method: request.method,
    url: request.url,
    headers,
    remoteAddress:
      request.headers.get("cf-connecting-ip") ?? request.headers.get("x-forwarded-for"),
  };
  return { raw, body };
}

async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value !== undefined) yield value;
    }
  } finally {
    // Released even when the limiter throws mid-stream, so a refused request does not leave the
    // body locked behind it.
    reader.releaseLock();
  }
}

/** Maps a `RawHttpResponse` back into a Fetch API `Response`. */
export function rawToFetchResponse(response: RawHttpResponse): Response {
  return new Response(response.body, { status: response.status, headers: response.headers });
}

/**
 * The part of an edge runtime's execution context this adapter uses: `waitUntil`, which keeps the
 * isolate alive for a promise after the response has been returned (Cloudflare's `ExecutionContext`,
 * and the same method on Vercel's and Deno's). Optional, because a plain `fetch(request)` caller has
 * none.
 */
export interface EdgeExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export type FetchHandler = (request: Request, ctx?: EdgeExecutionContext) => Promise<Response>;

/**
 * Wraps an `OperateHttpServer` as a Fetch-style handler — the edge counterpart
 * of the Node `createNodeRequestListener`, over the same `dispatch` core. This
 * is the function a Cloudflare Worker's `fetch` export calls.
 *
 * With `tracing`, each request runs inside its trace exactly as the Node listener's does (ADR-0632):
 * an incoming `traceparent` is taken under the tracing's policy (a link by default, the parent under
 * `honour`), the dispatch runs with that context current, and every exit — the 413 and the read
 * failure included — answers `traceresponse`.
 */
export function createFetchHandler(
  server: OperateHttpServer,
  maxRequestBodyBytes?: number | null,
  routeBodyLimits: readonly RouteBodyLimit[] = [],
  tracing: RequestTracing | null = null,
  /**
   * Sends the spans this request recorded (ADR-0650). Called once the response is built — never
   * before, so the export is not on the request's path — and handed to `ctx.waitUntil` when the runtime
   * gave one, so the isolate is kept alive for it; without one it is started and not awaited, and a
   * frozen isolate loses it.
   */
  flushSpans: (() => Promise<void>) | null = null,
): FetchHandler {
  // Resolved once, so a misconfigured cap fails here rather than on the first large request. Each
  // override is range-checked the same way, for the same reason.
  const limit = resolveMaxRequestBodyBytes(maxRequestBodyBytes ?? null);
  const overrides = routeBodyLimits.map((o) => ({
    prefix: o.prefix,
    bytes: resolveMaxRequestBodyBytes(o.bytes),
  }));
  return async (request: Request, ctx?: EdgeExecutionContext): Promise<Response> => {
    const span =
      tracing?.beginRequest(request.headers.get(TRACEPARENT_HEADER) ?? undefined) ?? null;
    if (span === null) return handle(request, null);
    const response = await span.within(() => handle(request, span));
    if (flushSpans !== null) {
      const sent = flushSpans().catch(() => undefined);
      if (ctx !== undefined) ctx.waitUntil(sent);
    }
    return response;
  };
  async function handle(request: Request, span: RequestSpan | null): Promise<Response> {
    // Every exit goes through one finalizer (ADR-0473): the 413 and the read-failure 500 below are
    // answered before the gateway, so they never passed its security-header stage.
    const finalize = (response: RawHttpResponse): Response => {
      const outer = finalizeOuterResponse(response, {
        method: request.method,
        path: pathOfUrl(request.url),
        onUnreportedServerError: logServerError,
      });
      if (span === null) return rawToFetchResponse(outer);
      span.end(request.method, outer.status);
      return rawToFetchResponse({
        ...outer,
        headers: { ...outer.headers, [TRACERESPONSE_HEADER]: span.responseHeader },
      });
    };
    let raw: RawHttpRequest;
    let body: Uint8Array | null;
    try {
      ({ raw, body } = await fetchToRaw(request, limit, overrides));
    } catch (err) {
      if (err instanceof RequestBodyTooLargeError) {
        return finalize(payloadTooLargeResponse(err.message, err.limitBytes));
      }
      // Rethrown before, so a body that failed mid-read reached the runtime as an uncaught error —
      // whatever page the host renders for that. The same answer the Node listener gives: a fixed
      // 500 and an id, with the cause in the log under that id. `dispatch` itself never throws.
      const requestId = `req_${Date.now().toString(36)}${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      logServerError({
        requestId,
        status: 500,
        method: request.method,
        path: pathOfUrl(request.url).slice(0, 512),
        operationId: null,
        stage: "read_body",
        reason: err instanceof Error ? err.message.slice(0, 480) : "non_error_thrown",
        cause: err,
      });
      return finalize(internalErrorResponse(requestId));
    }
    return finalize(await server.dispatch(raw, body));
  }
}

export interface BuildEdgeFetchHandlerOptions {
  readonly manifest: Manifest;
  /** Defaults to an `InMemoryEntityStore` (edge runtimes can't open a node-postgres socket). */
  readonly store?: EntityStore;
  readonly apiKeys: readonly ApiKeySpec[];
  /** Optional production identity: verify Bearer JWTs against a JWKS. */
  readonly jwt?: JwtVerifyConfig;
  readonly now?: () => Date;
  /** Max bytes accepted in one request body before 413. Absent means the platform default. */
  readonly maxRequestBodyBytes?: number | null;
  /** Per-route overrides, longest path prefix winning (ADR-0331). */
  readonly maxRequestBodyRoutes?: readonly RouteBodyLimit[];
  /**
   * Whether to believe a request's forwarded facts. **Required, with no default.**
   *
   * Required although every edge runtime this handler targets *is* behind a TLS terminator, which is
   * the tempting reason to default it `"trusted"` — and the reason not to is that the two facts are
   * different: being behind a terminator makes the forwarded values *available*, and trusting them
   * requires that nothing else can reach this handler and that the terminator **overwrites** rather
   * than appends. A Worker bound to a route only Cloudflare fronts satisfies that; one invoked
   * directly, or fronted by something that forwards a client's own header, does not. The library
   * cannot tell which, and `defaultScheme: "https"` below is exactly the shape of assumption this
   * increment exists to stop making silently — that line asserts the connection was TLS because the
   * deployment is *usually* behind TLS, which is a guess the gateway then records as fact.
   */
  readonly edgeTrust: EdgeTrust;
  /**
   * What an incoming `traceparent` is taken as, as `--incoming-traceparent` is for the Node listener
   * (ADR-0623, ADR-0632). Default `restart`: a fresh trace with the caller's kept as a link.
   */
  readonly incomingTraceparent?: IncomingTraceparentPolicy;
  /**
   * Whether `tracedFetch` puts a `traceparent` on outbound calls, as `--outbound-traceparent` is for
   * the Node listener (ADR-0623). Default `send`; `omit` still records the client span.
   */
  readonly outboundTraceparent?: OutboundTraceparentPolicy;
  /**
   * Where spans are exported (ADR-0650), as `--otlp-endpoint` and `OTEL_EXPORTER_OTLP_HEADERS` are for
   * the Node listener — an OTLP/HTTP JSON collector. Passed as values rather than read from the
   * environment, because an edge runtime hands its configuration to the entry as bindings. Absent, no
   * span is exported and new traces are not sampled, as before.
   */
  readonly otlp?: {
    readonly endpoint: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly serviceVersion?: string;
  };
  /**
   * The runtime's `fetch`, used to export spans and wrapped by `tracedFetch`. Defaults to the global
   * one, read when the handler is built. Never patched: a library entry must not change the host's
   * globals.
   */
  readonly fetch?: typeof globalThis.fetch;
}

export interface EdgeFetchHandler {
  readonly fetch: FetchHandler;
  readonly gateway: OperateServer;
  /**
   * A `fetch` that carries the current request's trace (ADR-0650): inside a request it sends a
   * `traceparent` naming a child of the request's span (unless `outboundTraceparent` is `omit`) and,
   * when spans are exported, records a client span. The Node listener gets this by wrapping the global
   * `fetch`; a library entry hands it to its caller instead, to pass to whatever it injects that calls
   * out (a JWKS provider, a webhook sender).
   */
  readonly tracedFetch: typeof globalThis.fetch;
  /** What this adapter collects for operators (ADR-0603, ADR-0650). Said so callers need not guess. */
  readonly observability: EdgeObservability;
}

/**
 * The edge adapter feeds no metrics registry (ADR-0603), and exports spans only when given a collector
 * (ADR-0650). Both are decisions.
 *
 * - **Metrics:** a Prometheus registry is an in-memory counter set read by a scraper. An edge
 *   isolate has no listener of its own to scrape, lives for as long as the platform keeps it warm,
 *   and runs as many copies as the platform chooses, so its counters would reset invisibly and never
 *   sum to anything. The platform's own request analytics are the honest source there.
 * - **Tracing:** an isolate cannot hold the exporter's batching timer across requests, so with
 *   `otlp` the spans a request recorded are sent when it ends, through the runtime's `waitUntil` so
 *   the collector round trip is after the response rather than on its path. Without `otlp` nothing is
 *   exported. Either way, what the Node listener does on the wire it does here too (ADR-0632): an
 *   incoming `traceparent` is honoured or kept as a link under the same policy, and every response
 *   answers `traceresponse`. It does not patch the isolate's global `fetch` or `console` as `serve()`
 *   does — a library entry must not change the host's globals — so outbound propagation is
 *   `tracedFetch`, which the caller passes to whatever it injects.
 *
 * The Node listener (`serve()`) is the deployment that ships; the edge adapter is a library entry.
 */
export const EDGE_OBSERVABILITY = {
  metrics: "not_collected",
  tracing: "propagated_not_exported",
  reason:
    "an edge isolate has no long-running process to scrape; traceparent is honoured and traceresponse answered, and tracedFetch propagates it; spans are not exported (pass otlp to export them); use the platform's request analytics for metrics",
} as const;

/** The same, when a collector is configured (ADR-0650). */
export const EDGE_OBSERVABILITY_EXPORTING = {
  metrics: "not_collected",
  tracing: "exported_per_request",
  reason:
    "an edge isolate has no long-running process to scrape or to batch spans in; each request's spans are sent to the collector when it ends, through waitUntil where the runtime offers it; use the platform's request analytics for metrics",
} as const;

export type EdgeObservability = typeof EDGE_OBSERVABILITY | typeof EDGE_OBSERVABILITY_EXPORTING;

/**
 * Composes a resolved manifest + store + API keys into a ready Fetch handler.
 * The default scheme is `https` (edge requests are TLS-terminated upstream); a
 * Postgres store can be injected when an HTTP-driver `PgConnection` is wired,
 * but the default is in-memory for socket-less runtimes.
 */
export function buildEdgeFetchHandler(options: BuildEdgeFetchHandlerOptions): EdgeFetchHandler {
  const { httpServer, gateway }: { httpServer: OperateHttpServer; gateway: OperateServer } =
    buildOperateHttpServer({
      manifest: options.manifest,
      store: options.store ?? new InMemoryEntityStore(),
      apiKeys: options.apiKeys,
      defaultScheme: "https",
      edgeTrust: options.edgeTrust,
      ...(options.jwt !== undefined ? { jwt: options.jwt } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
  const hostFetch: typeof globalThis.fetch =
    options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const exporter =
    options.otlp === undefined
      ? null
      : new OtlpHttpSpanExporter({
          url: resolveOtlpTracesUrl(options.otlp.endpoint),
          headers: options.otlp.headers ?? {},
          resource: {
            serviceName: "crossengin-operate-server-edge",
            serviceVersion: options.otlp.serviceVersion ?? "0.0.0",
          },
          // The host's own fetch, never the traced one, or each export would be traced and exported.
          fetch: (u, init) => hostFetch(u, init),
          onError: (message) => console.warn(`[edge] span export failed: ${message}`),
        });
  const observability: EdgeObservability =
    exporter === null ? EDGE_OBSERVABILITY : EDGE_OBSERVABILITY_EXPORTING;
  const tracing = new RequestTracing({
    sink: exporter,
    incoming: options.incomingTraceparent ?? "restart",
    outbound: options.outboundTraceparent ?? "send",
  });
  // Installed on a private holder, so the host's global `fetch` is untouched.
  const holder: { fetch: typeof globalThis.fetch } = { fetch: hostFetch };
  installTraceFetchPropagation(tracing, holder);
  const tracedFetch = holder.fetch;
  console.info(
    `[edge] metrics ${observability.metrics}, spans ${observability.tracing}: ${observability.reason}`,
  );
  return {
    fetch: createFetchHandler(
      httpServer,
      options.maxRequestBodyBytes ?? null,
      options.maxRequestBodyRoutes ?? [],
      tracing,
      exporter === null ? null : () => exporter.flush(),
    ),
    gateway,
    tracedFetch,
    observability,
  };
}

/** The Cloudflare Workers / module-worker entry shape: `{ fetch(request, env, ctx) }`. */
export interface ModuleWorker {
  fetch(request: Request, env?: unknown, ctx?: EdgeExecutionContext): Promise<Response>;
}

/**
 * Adapts a `FetchHandler` to the module-worker default-export shape. The execution context is passed
 * through (ADR-0650), so a span export can be kept alive past the response with `waitUntil`.
 */
export function asModuleWorker(handler: FetchHandler): ModuleWorker {
  return {
    fetch(request: Request, _env?: unknown, ctx?: EdgeExecutionContext): Promise<Response> {
      return handler(request, ctx);
    },
  };
}

/**
 * The path of an absolute Fetch URL, for prefix matching.
 *
 * Falls back to the raw string on a URL this runtime cannot parse, which then matches no `/`-rooted
 * prefix and so resolves to the platform cap — the tighter answer, which is the direction a limit
 * must fail in.
 */
function pathOfRequestUrl(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}
