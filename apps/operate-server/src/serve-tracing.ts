import { isLoopbackHost } from "./metrics-listener.js";
import {
  OtlpHttpSpanExporter,
  formatOtlpExporter,
  parseOtlpHeaders,
  resolveOtlpTracesUrl,
  type OtlpExporterStats,
} from "./otlp-exporter.js";
import {
  RequestTracing,
  installTraceFetchPropagation,
  installTraceLogContext,
  type IncomingTraceparentPolicy,
  type OutboundTraceparentPolicy,
} from "./trace-context.js";

/**
 * What `serve()` holds for tracing (ADR-0603): the request tracing, the exporter when one is
 * configured, and the shutdown that restores the process's `console` and `fetch` after a final flush.
 */
export interface ServeTracing {
  readonly tracing: RequestTracing;
  readonly exporterStats: (() => OtlpExporterStats) | null;
  /** The boot lines, in order, each with the level to print it at. */
  readonly lines: readonly { readonly level: "info" | "warn"; readonly text: string }[];
  shutdown(): Promise<void>;
}

export interface StartServeTracingInput {
  readonly otlpEndpoint: string | null;
  /** `--incoming-traceparent` (ADR-0623). */
  readonly incomingTraceparent: IncomingTraceparentPolicy;
  /** `--outbound-traceparent` (ADR-0623). */
  readonly outboundTraceparent: OutboundTraceparentPolicy;
  readonly serviceVersion: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/**
 * Builds the process's tracing and installs the two process-wide decorations. Must run before
 * anything captures `globalThis.fetch` — every provider client constructed inside `serve()` takes the
 * global at construction — which is why `serve()` calls it first.
 *
 * Throws `OtlpConfigError` for a malformed headers variable: a collector token that cannot be parsed
 * is a deployment fault, said at boot rather than as a stream of 401s from the collector.
 */
export function startServeTracing(input: StartServeTracingInput): ServeTracing {
  const lines: { level: "info" | "warn"; text: string }[] = [];
  const originalFetch = globalThis.fetch;
  let exporter: OtlpHttpSpanExporter | null = null;
  if (input.otlpEndpoint !== null) {
    const url = resolveOtlpTracesUrl(input.otlpEndpoint);
    const { headers, source } = parseOtlpHeaders(input.env);
    exporter = new OtlpHttpSpanExporter({
      url,
      headers,
      resource: { serviceName: "crossengin-operate-server", serviceVersion: input.serviceVersion },
      fetch: (u, init) => originalFetch(u, init),
      onError: (message) => console.warn(`[trace] span export failed: ${message}`),
    });
    exporter.start();
    lines.push({
      level: "info",
      text: `[trace] ${formatOtlpExporter(url, source, Object.keys(headers).length)}`,
    });
    if (
      url.protocol === "http:" &&
      !isLoopbackHost(url.hostname.replace(/^\[|\]$/g, "")) &&
      source !== null
    ) {
      lines.push({
        level: "warn",
        text:
          `[trace] ${source} is sent to ${url.host} over plain http; a collector token travels in the clear` +
          " — use https unless the collector is on a private network you trust",
      });
    }
  } else {
    lines.push({
      level: "info",
      text:
        "[trace] trace context on request and background log lines, traceresponse on every" +
        " response; no spans exported — set --otlp-endpoint to send them to a collector",
    });
  }
  lines.push({
    level: "info",
    text:
      (input.incomingTraceparent === "honour"
        ? "[trace] an incoming traceparent is honoured: the caller's trace id and sampled flag are" +
          " used (--incoming-traceparent honour; right only behind an edge that sets or vets it)"
        : "[trace] an incoming traceparent starts a new trace and is kept as a span link; set" +
          " --incoming-traceparent honour to join the caller's trace") +
      (input.outboundTraceparent === "send"
        ? "; outbound calls carry a traceparent"
        : "; outbound calls carry no traceparent (--outbound-traceparent omit)"),
  });
  const tracing = new RequestTracing({
    sink: exporter,
    incoming: input.incomingTraceparent,
    outbound: input.outboundTraceparent,
  });
  const fetchHook = installTraceFetchPropagation(tracing);
  const restoreConsole = installTraceLogContext(tracing);
  return {
    tracing,
    exporterStats: exporter === null ? null : () => exporter.stats(),
    lines,
    shutdown: async () => {
      try {
        await exporter?.shutdown();
      } finally {
        fetchHook.uninstall();
        restoreConsole();
      }
    },
  };
}
