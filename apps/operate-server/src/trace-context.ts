import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

import type { PipelineExecution } from "@crossengin/api-gateway";

import type { OutboundSender } from "./integrations-transport.js";
import { labelForOperation } from "./metrics.js";
import type { SpanRecord, SpanSink } from "./otlp-exporter.js";
import { SPAN_KIND } from "./otlp-exporter.js";

/**
 * W3C Trace Context for the serving process (ADR-0603).
 *
 * Every request gets a trace context: by default a fresh trace, with a valid incoming `traceparent`
 * kept as a span link; under `--incoming-traceparent honour`, the caller's trace (this process becomes
 * a child span of it). See `IncomingTraceparentPolicy` for why restarting is the default (ADR-0623). The context lives in an
 * `AsyncLocalStorage` slot for the length of the request, which is what lets three things read it
 * without any of the ~thousands of call sites being edited:
 *
 * - **log lines** — `installTraceLogContext` decorates the `console` methods once, so every line a
 *   request's async work prints ends with `trace_id=… span_id=…`. A line printed outside a request
 *   (boot, a scheduler tick) carries none, because it belongs to no trace. ADR-0597 refused doing
 *   this per call site because a half-done version gives trace ids on some lines and not others;
 *   decorating the sink is what makes it all-or-nothing.
 * - **outbound HTTP** — `installTraceFetchPropagation` wraps `globalThis.fetch`, so an AI provider,
 *   a webhook, a notification provider, Stripe or object storage call carries a `traceparent` naming
 *   a fresh client span of the current trace. Every client in this binary resolves `fetch` either at
 *   call time or when it is constructed inside `serve()`, which runs after the wrapper is installed.
 *   A caller that sets its own `traceparent` keeps it. A call made with no request in context (a
 *   background drain) gets a fresh root trace of its own, so the receiver still has an id the
 *   exported client span can be found by.
 * - **the response** — `traceresponse` (W3C Trace Context Level 2) names this process's server span,
 *   so a caller that sent no `traceparent` can still quote the trace.
 *
 * Nothing here carries tenant data. The ids are random (or the caller's), the span names are the
 * metrics surface's bounded operation labels, and the only attributes are the method and the status.
 * `tracestate` is neither read nor forwarded: this process adds no vendor entry, and forwarding a
 * caller's opaque state to third-party APIs would hand them whatever the caller put there.
 */

export const TRACEPARENT_HEADER = "traceparent";
export const TRACERESPONSE_HEADER = "traceresponse";

const HEX32_ZERO = "0".repeat(32);
const HEX16_ZERO = "0".repeat(16);

export interface ParsedTraceparent {
  readonly traceId: string;
  readonly parentSpanId: string;
  readonly sampled: boolean;
}

/**
 * Parses a `traceparent` strictly, per W3C Trace Context §3.2: lowercase hex, version `ff`
 * refused, an all-zero trace or parent id refused, version `00` with exactly four fields, and a
 * later version read by its first four fields (forward compatibility). A header sent twice arrives
 * joined with a comma and fails the pattern, which is what the spec asks (restart the trace). Any
 * failure answers `null`, so the caller starts a new trace rather than refusing the request.
 */
export function parseTraceparent(
  value: string | readonly string[] | undefined | null,
): ParsedTraceparent | null {
  if (typeof value !== "string") return null;
  if (value.length > 512) return null;
  const m = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-[^\s]*)?$/.exec(
    value.trim(),
  );
  if (m === null) return null;
  const version = m[1];
  const traceId = m[2];
  const parentSpanId = m[3];
  const flags = m[4];
  if (
    version === undefined ||
    traceId === undefined ||
    parentSpanId === undefined ||
    flags === undefined
  )
    return null;
  if (version === "ff") return null;
  if (version === "00" && m[5] !== undefined) return null;
  if (traceId === HEX32_ZERO || parentSpanId === HEX16_ZERO) return null;
  return { traceId, parentSpanId, sampled: (parseInt(flags, 16) & 1) === 1 };
}

export function formatTraceparent(traceId: string, spanId: string, sampled: boolean): string {
  return `00-${traceId}-${spanId}-${sampled ? "01" : "00"}`;
}

/** A random, non-zero 16-byte trace id, lowercase hex. */
export function newTraceId(): string {
  for (;;) {
    const id = randomBytes(16).toString("hex");
    if (id !== HEX32_ZERO) return id;
  }
}

/** A random, non-zero 8-byte span id, lowercase hex. */
export function newSpanId(): string {
  for (;;) {
    const id = randomBytes(8).toString("hex");
    if (id !== HEX16_ZERO) return id;
  }
}

/** The trace context one request runs in. `operation` is filled in by the gateway's sink. */
export interface TraceContext {
  readonly traceId: string;
  /** This process's server span for the request. */
  readonly spanId: string;
  /** The caller's span, when it sent a valid `traceparent` and the policy honours it. */
  readonly parentSpanId: string | null;
  readonly sampled: boolean;
  operation: string | null;
  /**
   * Traces this span is related to and not part of, recorded as OTLP span links when it ends: the
   * caller's trace under the `restart` policy, and the trace that queued work this request is now
   * carrying out (ADR-0632 — an agent proposal approved later). Bounded by `MAX_SPAN_LINKS`.
   */
  readonly links: { readonly traceId: string; readonly spanId: string }[];
}

/** How many links one span carries at most; a span is not a place to accumulate an unbounded list. */
export const MAX_SPAN_LINKS = 16;

/**
 * What an incoming `traceparent` is taken as (ADR-0623).
 *
 * - `restart` (the default): a new trace is started for every request, and a valid incoming
 *   `traceparent` is recorded on the exported server span as a **link** — the W3C-sanctioned way to
 *   say "related to that trace" without joining it — so a collector can still find the caller's trace
 *   while the ids and the sampling decision stay this process's.
 * - `honour`: this process becomes a child span of the caller's (ADR-0603's behaviour), inheriting its
 *   trace id and its sampled flag. Right only behind an edge that sets or vets the header itself.
 *
 * Why restart is the default. The API is reachable by anyone, and an honoured header hands the caller
 * two levers: the **trace id**, so a caller can make its own request's log lines and spans file under
 * a trace an operator is investigating (or under one id for every request, collapsing a collector's
 * index); and the **sampled flag**, so a caller can set `01` on every request and have every one
 * exported — the export volume, and its cost at a hosted collector, becomes the caller's to choose.
 * Neither costs a caller anything to try. `traceresponse` already gives a caller the id to quote back,
 * which is what honouring was mostly for.
 */
export const INCOMING_TRACEPARENT_POLICIES = ["restart", "honour"] as const;
export type IncomingTraceparentPolicy = (typeof INCOMING_TRACEPARENT_POLICIES)[number];

/**
 * Whether outbound calls carry a `traceparent` (ADR-0623). `omit` keeps recording the client span when
 * exporting, so the local trace is unchanged; only the header to the third party is withheld, for a
 * deployment that does not want vendors to see trace ids.
 */
export const OUTBOUND_TRACEPARENT_POLICIES = ["send", "omit"] as const;
export type OutboundTraceparentPolicy = (typeof OUTBOUND_TRACEPARENT_POLICIES)[number];

/**
 * The background passes that open a trace of their own (ADR-0623), a closed vocabulary because each
 * becomes a span name: a bounded label, like every other span name here, and never tenant data.
 */
export const BACKGROUND_PASSES = [
  "notification_drain",
  "job_schedule",
  "job_poll",
  "timer_poll",
  "activity_poll",
  "definition_reload",
] as const;
export type BackgroundPass = (typeof BACKGROUND_PASSES)[number];

/**
 * Queued work carried out later as a continuation of the trace that queued it (ADR-0640). Closed for
 * the same reason as `BACKGROUND_PASSES`: each becomes a span name.
 */
export const QUEUED_WORK = ["job_run"] as const;
export type QueuedWork = (typeof QUEUED_WORK)[number];

export interface RequestTracingOptions {
  /** Where finished, sampled spans go; `null` when no exporter is configured. */
  readonly sink: SpanSink | null;
  /** Epoch nanoseconds now; injectable for tests. */
  readonly nowNs?: () => bigint;
  /** What an incoming `traceparent` is taken as; default `restart`. */
  readonly incoming?: IncomingTraceparentPolicy;
  /** Whether outbound calls carry a `traceparent`; default `send`. */
  readonly outbound?: OutboundTraceparentPolicy;
}

/** Epoch nanoseconds with sub-millisecond resolution from the monotonic clock. */
export function epochNanos(): bigint {
  return BigInt(Math.round((performance.timeOrigin + performance.now()) * 1_000_000));
}

/** One request's trace, from the listener's first byte to its response. */
export interface RequestSpan {
  readonly context: TraceContext;
  /** Runs `fn` with this context current. */
  within<T>(fn: () => Promise<T>): Promise<T>;
  /** Ends the server span once; a second call is ignored. */
  end(method: string, status: number): void;
  /** The `traceresponse` header value. */
  readonly responseHeader: string;
}

const KNOWN_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
  "CONNECT",
  "TRACE",
]);

/** An HTTP method as a span attribute: the method if it is a standard one, else `_OTHER` (semconv). */
export function spanMethod(method: string | undefined): string {
  const m = (method ?? "GET").toUpperCase();
  return KNOWN_METHODS.has(m) ? m : "_OTHER";
}

/**
 * The process's tracing: the context slot, the gateway sink that names a request's operation, and
 * the spans handed to the exporter when one is configured.
 */
export class RequestTracing {
  private readonly slot = new AsyncLocalStorage<TraceContext>();
  private declared: ReadonlySet<string> = new Set();
  private readonly nowNs: () => bigint;

  constructor(private readonly opts: RequestTracingOptions) {
    this.nowNs = opts.nowNs ?? epochNanos;
  }

  /** Whether spans are exported; when not, new root traces are marked not sampled. */
  get exporting(): boolean {
    return this.opts.sink !== null;
  }

  get incomingPolicy(): IncomingTraceparentPolicy {
    return this.opts.incoming ?? "restart";
  }

  /** Whether outbound calls carry a `traceparent`. */
  get sendsOutbound(): boolean {
    return (this.opts.outbound ?? "send") === "send";
  }

  /** The operationIds a span may be named after: the same declared set the metrics surface uses. */
  declareOperations(ids: Iterable<string>): void {
    this.declared = new Set(ids);
  }

  current(): TraceContext | undefined {
    return this.slot.getStore();
  }

  /**
   * Opens the server span for one request. A valid incoming `traceparent` makes it a child and
   * inherits the caller's sampling decision (parent-based); otherwise it is a new root, sampled
   * exactly when an exporter is configured, so `traceresponse` never claims a recording nobody made.
   */
  beginRequest(traceparent: string | readonly string[] | undefined): RequestSpan {
    const incoming = parseTraceparent(traceparent);
    const parent = this.incomingPolicy === "honour" ? incoming : null;
    const link = this.incomingPolicy === "restart" ? incoming : null;
    const context: TraceContext = {
      traceId: parent?.traceId ?? newTraceId(),
      spanId: newSpanId(),
      parentSpanId: parent?.parentSpanId ?? null,
      sampled: parent !== null ? parent.sampled : this.exporting,
      operation: null,
      links: link !== null ? [{ traceId: link.traceId, spanId: link.parentSpanId }] : [],
    };
    const startNs = this.nowNs();
    let ended = false;
    return {
      context,
      responseHeader: formatTraceparent(context.traceId, context.spanId, context.sampled),
      within: (fn) => this.slot.run(context, fn),
      end: (method, status) => {
        if (ended) return;
        ended = true;
        if (!context.sampled || this.opts.sink === null) return;
        this.emit({
          traceId: context.traceId,
          spanId: context.spanId,
          parentSpanId: context.parentSpanId,
          name: labelForOperation(this.declared, context.operation),
          kind: SPAN_KIND.server,
          startNs,
          endNs: this.nowNs(),
          attributes: [
            ["http.request.method", spanMethod(method)],
            ["http.response.status_code", status],
          ],
          error: status >= 500,
          ...(context.links.length > 0 ? { links: [...context.links] } : {}),
        });
      },
    };
  }

  /**
   * Runs one background pass — a drain, a poll, a scheduler tick — inside a root trace of its own
   * (ADR-0623), so its log lines carry one trace id and every outbound call it makes is a client span
   * of that trace, where each call used to start a separate root and one pass read as several traces.
   *
   * The pass's own span (kind internal, named `background.<pass>`) is exported only when
   * `recordWhen(result)` answers true, or the pass threw: a worker polls every second and an idle poll
   * recorded as a span would be most of what a collector receives. Never changes what `fn` returns or
   * throws.
   */
  async runBackgroundPass<T>(
    pass: BackgroundPass,
    fn: () => Promise<T>,
    recordWhen?: (result: T) => boolean,
  ): Promise<T> {
    const context: TraceContext = {
      traceId: newTraceId(),
      spanId: newSpanId(),
      parentSpanId: null,
      sampled: this.exporting,
      operation: null,
      links: [],
    };
    const startNs = this.nowNs();
    const finish = (error: boolean): void => {
      if (!context.sampled || this.opts.sink === null) return;
      this.emit({
        traceId: context.traceId,
        spanId: context.spanId,
        parentSpanId: null,
        name: `background.${pass}`,
        kind: SPAN_KIND.internal,
        startNs,
        endNs: this.nowNs(),
        attributes: [],
        error,
        ...(context.links.length > 0 ? { links: [...context.links] } : {}),
      });
    };
    let result: T;
    try {
      result = await this.slot.run(context, fn);
    } catch (err) {
      finish(true);
      throw err;
    }
    let record = true;
    try {
      record = recordWhen === undefined ? true : recordWhen(result);
    } catch {
      record = true;
    }
    if (record) finish(false);
    return result;
  }

  /** `runBackgroundPass` bound to one pass, in the shape a scheduler's `aroundPass` option takes. */
  backgroundPass<T>(
    pass: BackgroundPass,
    recordWhen?: (result: T) => boolean,
  ): (run: () => Promise<T>) => Promise<T> {
    return (run) => this.runBackgroundPass(pass, run, recordWhen);
  }

  /**
   * The current span as a `traceparent`, for work queued now and carried out later (ADR-0632): stored
   * beside the queued row, it is what the later work names as its origin. `null` outside any trace.
   */
  currentTraceparent(): string | null {
    const ctx = this.slot.getStore();
    return ctx === undefined ? null : formatTraceparent(ctx.traceId, ctx.spanId, ctx.sampled);
  }

  /**
   * Records `traceparent` as a link on the current span (ADR-0632): the work this request is doing was
   * queued under that trace. A link and not a parent, because the current span already has its own
   * cause — a person's approval request — and moving it into the queuing trace would detach it from
   * that. Answers whether a link was added; an absent or unparseable value, a context-free call, a link
   * to the current trace itself and a span already at `MAX_SPAN_LINKS` add none. Never throws.
   */
  addLink(traceparent: string | null | undefined): boolean {
    const ctx = this.slot.getStore();
    const parsed = parseTraceparent(traceparent);
    if (ctx === undefined || parsed === null) return false;
    if (parsed.traceId === ctx.traceId) return false;
    if (ctx.links.length >= MAX_SPAN_LINKS) return false;
    if (ctx.links.some((l) => l.traceId === parsed.traceId && l.spanId === parsed.parentSpanId))
      return false;
    ctx.links.push({ traceId: parsed.traceId, spanId: parsed.parentSpanId });
    return true;
  }

  /**
   * Runs `fn` as a continuation of the trace `traceparent` names (ADR-0632): a webhook delivery sent
   * later by the drain runs as part of the request that queued it, so its outbound client span is a
   * child of that request's span and the receiver's `traceparent` carries the originating trace id.
   * The stored span is used as the parent and its sampled flag is kept. An absent or unparseable value
   * runs `fn` in whatever context is current. Never changes what `fn` returns or throws.
   */
  continueTrace<T>(traceparent: string | null | undefined, fn: () => Promise<T>): Promise<T> {
    const parsed = parseTraceparent(traceparent);
    if (parsed === null) return fn();
    const context: TraceContext = {
      traceId: parsed.traceId,
      spanId: parsed.parentSpanId,
      parentSpanId: null,
      sampled: parsed.sampled,
      operation: null,
      links: [],
    };
    return this.slot.run(context, fn);
  }

  /**
   * Runs one queued item — a claimed job run — as a **child span** of the trace that queued it
   * (ADR-0640), so a run enqueued by a request (an entity event, a person's invoke) or by the
   * scheduler's pass is found under that request or pass in a viewer. The span is
   * `background.<work>`, kind internal; its parent is the stored span and its sampled flag is kept.
   * The poll that claimed it is recorded as a span link, since that poll is related to the run and
   * not its cause.
   *
   * With no usable `traceparent` (a row enqueued outside a trace, or before the column existed) `fn`
   * runs in whatever context is current — the claiming poll's — exactly as before. Never changes what
   * `fn` returns or throws.
   */
  async runQueuedWork<T>(
    work: QueuedWork,
    traceparent: string | null | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const parsed = parseTraceparent(traceparent);
    if (parsed === null) return fn();
    const outer = this.slot.getStore();
    const context: TraceContext = {
      traceId: parsed.traceId,
      spanId: newSpanId(),
      parentSpanId: parsed.parentSpanId,
      sampled: parsed.sampled,
      operation: null,
      links:
        outer !== undefined && outer.traceId !== parsed.traceId
          ? [{ traceId: outer.traceId, spanId: outer.spanId }]
          : [],
    };
    const startNs = this.nowNs();
    const finish = (error: boolean): void => {
      if (!context.sampled || this.opts.sink === null) return;
      this.emit({
        traceId: context.traceId,
        spanId: context.spanId,
        parentSpanId: context.parentSpanId,
        name: `background.${work}`,
        kind: SPAN_KIND.internal,
        startNs,
        endNs: this.nowNs(),
        attributes: [],
        error,
        ...(context.links.length > 0 ? { links: [...context.links] } : {}),
      });
    };
    let result: T;
    try {
      result = await this.slot.run(context, fn);
    } catch (err) {
      finish(true);
      throw err;
    }
    finish(false);
    return result;
  }

  /** The gateway's execution sink: names the current request's operation. Never throws. */
  readonly executionSink = (execution: PipelineExecution): void => {
    try {
      const ctx = this.slot.getStore();
      if (ctx === undefined) return;
      ctx.operation =
        execution.routeOperationId ??
        (execution.routeMatchOutcome === null ? "before_route" : "unmatched");
    } catch {
      // Observation must never break serving.
    }
  };

  /**
   * The `traceparent` for one outbound call, and a function that finishes its client span. Inside a
   * request it is a child of the request's server span; outside one it is a new root trace.
   */
  beginClientCall(method: string | undefined): {
    header: string;
    end: (status: number | null) => void;
  } {
    const ctx = this.slot.getStore();
    const traceId = ctx?.traceId ?? newTraceId();
    const sampled = ctx !== undefined ? ctx.sampled : this.exporting;
    const spanId = newSpanId();
    const startNs = this.nowNs();
    let ended = false;
    return {
      header: formatTraceparent(traceId, spanId, sampled),
      end: (status) => {
        if (ended) return;
        ended = true;
        if (!sampled || this.opts.sink === null) return;
        this.emit({
          traceId,
          spanId,
          parentSpanId: ctx?.spanId ?? null,
          name: `HTTP ${spanMethod(method)}`,
          kind: SPAN_KIND.client,
          startNs,
          endNs: this.nowNs(),
          attributes: [
            ["http.request.method", spanMethod(method)],
            ...(status !== null ? ([["http.response.status_code", status]] as const) : []),
            ...(status === null ? ([["error.type", "fetch_failed"]] as const) : []),
          ],
          error: status === null || status >= 400,
        });
      },
    };
  }

  private emit(span: SpanRecord): void {
    try {
      this.opts.sink?.add(span);
    } catch {
      // A span the exporter cannot take is dropped; it never reaches the request.
    }
  }
}

const LOG_METHODS = ["log", "info", "warn", "error", "debug"] as const;
const INSTALLED = Symbol.for("crossengin.trace-log-context");

/**
 * Appends `trace_id=… span_id=…` to every console line printed inside a request's async context.
 * Returns the function that restores the originals. Installing twice is a no-op that returns a
 * no-op, so two `serve()` calls in one process (tests) do not stack decorations.
 */
export function installTraceLogContext(
  tracing: RequestTracing,
  target: Console = console,
): () => void {
  const marked = target as Console & { [INSTALLED]?: true };
  if (marked[INSTALLED] === true) return () => undefined;
  const originals = new Map<(typeof LOG_METHODS)[number], (...args: unknown[]) => void>();
  for (const name of LOG_METHODS) {
    const original = target[name] as (...args: unknown[]) => void;
    originals.set(name, original);
    target[name] = (...args: unknown[]): void => {
      const ctx = tracing.current();
      if (ctx === undefined) {
        original.apply(target, args);
        return;
      }
      original.apply(target, [...args, `trace_id=${ctx.traceId} span_id=${ctx.spanId}`]);
    };
  }
  marked[INSTALLED] = true;
  return () => {
    for (const [name, original] of originals) target[name] = original as never;
    delete marked[INSTALLED];
  };
}

type FetchFn = typeof globalThis.fetch;

function headersOf(input: Parameters<FetchFn>[0], init: Parameters<FetchFn>[1]): Headers {
  if (init?.headers !== undefined) return new Headers(init.headers);
  if (typeof Request !== "undefined" && input instanceof Request) return new Headers(input.headers);
  return new Headers();
}

/**
 * Wraps `globalThis.fetch` so outbound calls carry a `traceparent` and, when exporting, record a
 * client span. Returns `{ original, uninstall }`: the exporter must send through `original`, or its
 * own requests would be traced and exported in turn.
 */
export function installTraceFetchPropagation(
  tracing: RequestTracing,
  target: { fetch: FetchFn } = globalThis,
): { readonly original: FetchFn; readonly uninstall: () => void } {
  const original = target.fetch;
  const wrapped: FetchFn = async (input, init) => {
    const headers = headersOf(input, init);
    if (headers.has(TRACEPARENT_HEADER)) return original(input, init);
    const method =
      init?.method ??
      (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET");
    const call = tracing.beginClientCall(method);
    if (!tracing.sendsOutbound) {
      // ADR-0623: the client span is still recorded; only the header to the third party is withheld.
      try {
        const res = await original(input, init);
        call.end(res.status);
        return res;
      } catch (err) {
        call.end(null);
        throw err;
      }
    }
    headers.set(TRACEPARENT_HEADER, call.header);
    try {
      const res = await original(input, { ...init, headers });
      call.end(res.status);
      return res;
    } catch (err) {
      call.end(null);
      throw err;
    }
  };
  target.fetch = wrapped;
  return {
    original,
    uninstall: () => {
      if (target.fetch === wrapped) target.fetch = original;
    },
  };
}

/**
 * The same propagation for the outbound integrations transport (webhooks, Slack, Teams), which sends
 * through `node:http(s)` rather than `fetch` so that it owns the DNS lookup (ADR-0567) and so is not
 * reached by the `fetch` wrapper. A sender that already set a `traceparent` keeps it. The header is
 * not covered by the delivery's HMAC signature, which signs the timestamp and body.
 */
export function traceOutboundSender(tracing: RequestTracing, send: OutboundSender): OutboundSender {
  return async (req) => {
    if (Object.keys(req.headers).some((k) => k.toLowerCase() === TRACEPARENT_HEADER))
      return send(req);
    const call = tracing.beginClientCall("POST");
    const result = await send(
      tracing.sendsOutbound
        ? { ...req, headers: { ...req.headers, [TRACEPARENT_HEADER]: call.header } }
        : req,
    );
    call.end(result.kind === "answered" ? result.status : null);
    return result;
  };
}
