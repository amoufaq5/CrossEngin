import { AsyncLocalStorage } from "node:async_hooks";

import type { PipelineExecution } from "@crossengin/api-gateway";
import type { PgPoolStats } from "@crossengin/kernel-pg";

import type { OtlpExporterStats } from "./otlp-exporter.js";

import type { IntegrityVerdict } from "./integrity-proof.js";
import { INTEGRITY_VERDICTS } from "./integrity-proof.js";

/**
 * Prometheus metrics for the serving process (ADR-0597).
 *
 * There were none: no counter, no latency figure, no pool occupancy, nothing an operator could
 * alert on short of reading logs. This module keeps the figures in plain in-memory counters and
 * renders the Prometheus text exposition format (version 0.0.4) on demand, with no dependency — the
 * format is a few lines of text per series and a client library would be the only runtime package
 * this app pulled in for it.
 *
 * ## What a series may carry, which is the whole design
 *
 * The output is served without a credential on a loopback listener, and a scrape config forwards it
 * to wherever the operator keeps metrics. So **no label value may name a tenant, a user, a record or
 * a request**: not a tenant id, not an email, not a path (paths carry record ids), not a request id.
 * Every label here is drawn from a set fixed before the first request:
 *
 * - `operation` — a route's operationId, **only if it was declared at boot** (`declareOperations`):
 *   the deployment's own route registry, plus the manifest-derived routes of every industry pack it
 *   can sell (ADR-0603; built-in, so neither tenant data nor unbounded). Anything else becomes
 *   `other`. That is the cardinality bound and the tenant-data bound at once: a tenant serving its
 *   own activated design has operationIds named after the entities *it* authored, which are tenant
 *   data and unbounded across tenants, so they read `other`. Four sentinels
 *   complete it: `unmatched` (the gateway matched and no route fitted), `before_route` (the gateway
 *   refused before route matching — every 401), `outside_gateway` (the request
 *   was answered before the gateway — health probes, the login, webhooks, a pre-auth 429, a 413), and
 *   `other`.
 * - `status_class` — `1xx`…`5xx`, never the status itself.
 * - `stage`, `outcome`, `auth_outcome` — the gateway's own closed enums.
 * - `status` on the queue gauges — the catalog CHECK's own values, listed here.
 * - `verdict` — `INTEGRITY_VERDICTS`.
 *
 * The integrity tracker holds scope ids **in memory** to keep one verdict per scope; it renders only
 * the count per verdict.
 *
 * ## The hot path
 *
 * Recording a request is a `Map` lookup, an increment and a bucket walk — no await, no allocation per
 * request beyond the one slot object the observation carries. The operationId reaches the listener
 * through an `AsyncLocalStorage` slot the gateway's execution sink fills in, because the listener
 * sees every request and the gateway is the only thing that knows which route matched; `als.run` adds
 * no await, and a Postgres-backed process already runs one per transaction (`AmbientTransactions`).
 * Measured with the built module: about 3–5 µs per request for the observation, the slot and the
 * sink together, against request latencies of milliseconds. With no `--metrics-port` the listener
 * holds `null` and pays one optional-chain check.
 */

export const METRICS_PATH = "/metrics";
export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

/** The request-latency histogram's upper bounds, in seconds. Fixed: a bucket is a series. */
export const LATENCY_BUCKETS_SECONDS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

/** The gateway matched the request against the routes and none fitted (a 404, a 405). */
export const UNMATCHED_OPERATION = "unmatched";
/**
 * The gateway answered before it reached route matching — authentication runs at stage 5 and
 * `match_route` at stage 7, so a 401 never learns which route was asked for. Kept apart from
 * `unmatched` because "no route fits" and "we never looked" send an operator to different places.
 */
export const BEFORE_ROUTE_OPERATION = "before_route";
/** The request was answered before it reached the gateway. */
export const OUTSIDE_GATEWAY_OPERATION = "outside_gateway";
/** An operationId not declared at boot — a tenant's own design. */
export const OTHER_OPERATION = "other";

export const STATUS_CLASSES = ["1xx", "2xx", "3xx", "4xx", "5xx", "other"] as const;
export type StatusClass = (typeof STATUS_CLASSES)[number];

export function statusClass(status: number): StatusClass {
  if (!Number.isInteger(status) || status < 100 || status > 599) return "other";
  return `${String(Math.floor(status / 100))}xx` as StatusClass;
}

/**
 * The job-run statuses the queue gauge reports: the ones a backlog is made of. `completed`,
 * `failed` and `cancelled` are terminal and grow without bound, so counting them would be a gauge of
 * history rather than of work waiting.
 */
export const QUEUE_JOB_STATUSES = ["pending", "running", "dead-lettered"] as const;
/** The notification dispatch statuses still in the drain's hands (the CHECK's non-terminal four). */
export const QUEUE_DISPATCH_STATUSES = ["queued", "rendering", "rendered", "sending"] as const;

/**
 * How a queue snapshot was read, which decides what its numbers mean.
 *
 * - `aggregate` — one platform-wide `count(*)`, because the session is not confined by row security.
 * - `per_tenant` — the session **is** confined (the shipped `crossengin_app` role), so an unscoped
 *   count would answer 0 for a queue holding work; each tenant was counted under its own context and
 *   the figures summed.
 * - `unavailable` — no Postgres store, or the read failed; no count is rendered, because an absent
 *   series is "unknown" to Prometheus and a zero would be a claim.
 */
export const QUEUE_READ_MODES = ["aggregate", "per_tenant", "unavailable"] as const;
export type QueueReadMode = (typeof QUEUE_READ_MODES)[number];

export interface QueueSnapshot {
  readonly mode: QueueReadMode;
  /**
   * `false` when a per-tenant read stopped at a caller-supplied tenant ceiling, so the sums are a
   * lower bound. The serving process passes none (ADR-0603), so this is `true` for every read that
   * finished.
   */
  readonly complete: boolean;
  readonly tenantsRead: number;
  readonly jobs: Readonly<Record<(typeof QUEUE_JOB_STATUSES)[number], number>> | null;
  readonly dispatches: Readonly<Record<(typeof QUEUE_DISPATCH_STATUSES)[number], number>> | null;
  /** Epoch milliseconds of the read this snapshot came from. */
  readonly readAtMs: number;
  /** How long the read took, so its cost on a large deployment is a figure rather than a guess. */
  readonly durationMs?: number;
}

/** One request, from the listener's first byte to its last. */
export interface RequestObservation {
  /** Runs `fn` with this observation's slot in context, so the gateway can name the operation. */
  within<T>(fn: () => Promise<T>): Promise<T>;
  /** Records the request once. A second call is ignored, so every exit can call it safely. */
  end(status: number): void;
}

export interface RequestObserver {
  begin(): RequestObservation;
}

interface Slot {
  operation: string | null;
}

interface Histogram {
  readonly buckets: number[];
  sum: number;
  count: number;
}

export interface ServingMetricsOptions {
  readonly version: string;
  /** Epoch milliseconds the process started serving; `crossengin_process_start_time_seconds`. */
  readonly startedAtMs: number;
  /** Epoch milliseconds now; injectable for tests. */
  readonly nowMs?: () => number;
  /** Monotonic milliseconds for durations; injectable for tests. */
  readonly monotonicMs?: () => number;
}

/**
 * Every figure the metrics listener renders, and the two seams that feed the request half: the
 * listener's `RequestObserver` and the gateway's execution sink.
 */
export class ServingMetrics implements RequestObserver {
  private readonly slots = new AsyncLocalStorage<Slot>();
  private readonly nowMs: () => number;
  private readonly monotonicMs: () => number;
  private declared: ReadonlySet<string> = new Set();
  private readonly requests = new Map<string, number>();
  private readonly latency = new Map<string, Histogram>();
  private readonly denials = new Map<string, number>();
  private readonly authOutcomes = new Map<string, number>();
  private poolSource: (() => PgPoolStats | null) | null = null;
  private queue: QueueSnapshot = {
    mode: "unavailable",
    complete: false,
    tenantsRead: 0,
    jobs: null,
    dispatches: null,
    readAtMs: 0,
  };
  private queueReadErrors = 0;
  private queueLastSuccessMs: number | null = null;
  private readonly integrityByScope = new Map<string, IntegrityVerdict>();
  private integrityLastPassMs: number | null = null;
  private integrityErrors = 0;
  private integritySkipped = 0;
  private integrityWired = false;
  private traceSource: (() => OtlpExporterStats) | null = null;

  constructor(private readonly opts: ServingMetricsOptions) {
    this.nowMs = opts.nowMs ?? Date.now;
    this.monotonicMs = opts.monotonicMs ?? (() => performance.now());
  }

  /**
   * The operationIds a request may be labelled with: the deployment's own route registry, read once
   * the gateway is built. Called again, it replaces the set.
   */
  declareOperations(ids: Iterable<string>): void {
    const next = new Set<string>();
    for (const id of ids) if (LABEL_SAFE.test(id)) next.add(id);
    this.declared = next;
  }

  get declaredOperationCount(): number {
    return this.declared.size;
  }

  begin(): RequestObservation {
    const slot: Slot = { operation: null };
    const startedAt = this.monotonicMs();
    let ended = false;
    return {
      within: (fn) => this.slots.run(slot, fn),
      end: (status) => {
        if (ended) return;
        ended = true;
        this.recordRequest(
          this.operationLabel(slot.operation),
          status,
          this.monotonicMs() - startedAt,
        );
      },
    };
  }

  /**
   * The gateway's per-request execution sink: names the operation for the listener's observation and
   * counts the gateway's own outcomes. Synchronous and never throws (the server swallows a throw, but
   * a metrics fault must not even reach that catch).
   */
  readonly executionSink = (execution: PipelineExecution): void => {
    try {
      const slot = this.slots.getStore();
      if (slot !== undefined) {
        slot.operation =
          execution.routeOperationId ??
          (execution.routeMatchOutcome === null ? BEFORE_ROUTE_OPERATION : UNMATCHED_OPERATION);
      }
      increment(this.authOutcomes, execution.authOutcome);
      if (execution.finalOutcome === "deny" || execution.finalOutcome === "error") {
        increment(this.denials, `${execution.finalStage}\u0000${execution.finalOutcome}`);
      }
    } catch {
      // Observation must never break serving.
    }
  };

  setPoolSource(source: () => PgPoolStats | null): void {
    this.poolSource = source;
  }

  setQueueSnapshot(snapshot: QueueSnapshot): void {
    this.queue = snapshot;
    if (snapshot.mode !== "unavailable") this.queueLastSuccessMs = snapshot.readAtMs;
  }

  recordQueueReadError(): void {
    this.queueReadErrors += 1;
    this.queue = {
      ...this.queue,
      mode: "unavailable",
      jobs: null,
      dispatches: null,
      complete: false,
    };
  }

  /** Marks the integrity proof as running in this process, so its gauges render. */
  integrityProofWired(): void {
    this.integrityWired = true;
  }

  recordIntegrityVerdict(scope: string | null, verdict: IntegrityVerdict): void {
    this.integrityByScope.set(scope ?? "\u0000platform", verdict);
    this.integrityLastPassMs = this.nowMs();
  }

  /**
   * Forgets every scope the latest complete pass did not walk (ADR-0603). A scope leaves the proof's
   * set when its tenant does — a status the configured `tenantStatuses` no longer covers, a static
   * scope removed — and its last verdict would otherwise keep counting until restart, which for a
   * `compromised` scope is an alert that cannot clear. Under the default (every status, ADR-0406) an
   * erased tenant's chain is retained and still proved, so its scope is live and correctly kept.
   */
  retainIntegrityScopes(scopes: readonly (string | null)[]): void {
    const keep = new Set(scopes.map((s) => s ?? "\u0000platform"));
    for (const key of [...this.integrityByScope.keys()]) {
      if (!keep.has(key)) this.integrityByScope.delete(key);
    }
  }

  /** The span exporter's counters, rendered when `--otlp-endpoint` is configured. */
  setTraceExportSource(source: () => OtlpExporterStats): void {
    this.traceSource = source;
  }

  recordIntegrityError(): void {
    this.integrityErrors += 1;
  }

  recordIntegrityPassSkipped(): void {
    this.integritySkipped += 1;
  }

  private operationLabel(operation: string | null): string {
    return labelForOperation(this.declared, operation);
  }

  private recordRequest(operation: string, status: number, durationMs: number): void {
    increment(this.requests, `${operation}\u0000${statusClass(status)}`);
    let h = this.latency.get(operation);
    if (h === undefined) {
      h = { buckets: new Array<number>(LATENCY_BUCKETS_SECONDS.length).fill(0), sum: 0, count: 0 };
      this.latency.set(operation, h);
    }
    const seconds = Math.max(0, durationMs) / 1000;
    for (let i = 0; i < LATENCY_BUCKETS_SECONDS.length; i += 1) {
      if (seconds <= LATENCY_BUCKETS_SECONDS[i]!) {
        h.buckets[i]! += 1;
        break;
      }
    }
    h.sum += seconds;
    h.count += 1;
  }

  /** The Prometheus text exposition, sorted so two scrapes of one state are byte-identical. */
  render(): string {
    const out: string[] = [];
    const family = (name: string, type: string, help: string): void => {
      out.push(`# HELP ${name} ${help}`, `# TYPE ${name} ${type}`);
    };

    family("crossengin_build_info", "gauge", "The operate-server version this process runs.");
    out.push(sample("crossengin_build_info", { version: this.opts.version }, 1));
    family(
      "crossengin_process_start_time_seconds",
      "gauge",
      "When this process started, in Unix seconds.",
    );
    out.push(sample("crossengin_process_start_time_seconds", {}, this.opts.startedAtMs / 1000));
    family("crossengin_process_uptime_seconds", "gauge", "Seconds since this process started.");
    out.push(
      sample(
        "crossengin_process_uptime_seconds",
        {},
        Math.max(0, this.nowMs() - this.opts.startedAtMs) / 1000,
      ),
    );

    family(
      "crossengin_http_requests_total",
      "counter",
      "HTTP requests answered, by matched operationId (declared routes only) and status class.",
    );
    for (const [key, n] of sortedEntries(this.requests)) {
      const [operation, cls] = key.split("\u0000") as [string, string];
      out.push(sample("crossengin_http_requests_total", { operation, status_class: cls }, n));
    }

    family(
      "crossengin_http_request_duration_seconds",
      "histogram",
      "Time from the listener receiving a request to its response being ready, by operationId.",
    );
    for (const [operation, h] of [...this.latency.entries()].sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      let cumulative = 0;
      for (let i = 0; i < LATENCY_BUCKETS_SECONDS.length; i += 1) {
        cumulative += h.buckets[i]!;
        out.push(
          sample(
            "crossengin_http_request_duration_seconds_bucket",
            { operation, le: String(LATENCY_BUCKETS_SECONDS[i]) },
            cumulative,
          ),
        );
      }
      out.push(
        sample(
          "crossengin_http_request_duration_seconds_bucket",
          { operation, le: "+Inf" },
          h.count,
        ),
      );
      out.push(sample("crossengin_http_request_duration_seconds_sum", { operation }, h.sum));
      out.push(sample("crossengin_http_request_duration_seconds_count", { operation }, h.count));
    }

    family(
      "crossengin_gateway_denials_total",
      "counter",
      "Requests the gateway pipeline ended with a deny or an error, by the stage that ended it.",
    );
    for (const [key, n] of sortedEntries(this.denials)) {
      const [stage, outcome] = key.split("\u0000") as [string, string];
      out.push(sample("crossengin_gateway_denials_total", { stage, outcome }, n));
    }
    family(
      "crossengin_gateway_auth_outcomes_total",
      "counter",
      "Requests through the gateway, by the authentication stage's outcome.",
    );
    for (const [outcome, n] of sortedEntries(this.authOutcomes)) {
      out.push(sample("crossengin_gateway_auth_outcomes_total", { auth_outcome: outcome }, n));
    }

    const pool = this.poolSource?.() ?? null;
    if (pool !== null) {
      family("crossengin_db_pool_connections", "gauge", "Serving pool connections open, by state.");
      out.push(sample("crossengin_db_pool_connections", { state: "idle" }, pool.idle));
      out.push(
        sample(
          "crossengin_db_pool_connections",
          { state: "in_use" },
          Math.max(0, pool.total - pool.idle),
        ),
      );
      family("crossengin_db_pool_connections_total", "gauge", "Serving pool connections open.");
      out.push(sample("crossengin_db_pool_connections_total", {}, pool.total));
      family(
        "crossengin_db_pool_waiting",
        "gauge",
        "Requests queued for a free serving pool connection.",
      );
      out.push(sample("crossengin_db_pool_waiting", {}, pool.waiting));
      family(
        "crossengin_db_pool_max",
        "gauge",
        "The serving pool's configured ceiling (--pg-pool-max).",
      );
      out.push(sample("crossengin_db_pool_max", {}, pool.max));
    }

    family(
      "crossengin_queue_read_mode",
      "gauge",
      "How the job and notification queue gauges were last read (aggregate, per_tenant, unavailable).",
    );
    for (const mode of QUEUE_READ_MODES) {
      out.push(sample("crossengin_queue_read_mode", { mode }, this.queue.mode === mode ? 1 : 0));
    }
    family(
      "crossengin_queue_read_complete",
      "gauge",
      "1 when the last queue read covered every tenant; 0 when it was cut at its ceiling, failed or never ran.",
    );
    out.push(sample("crossengin_queue_read_complete", {}, this.queue.complete ? 1 : 0));
    family("crossengin_queue_read_errors_total", "counter", "Queue gauge reads that failed.");
    out.push(sample("crossengin_queue_read_errors_total", {}, this.queueReadErrors));
    if (this.queueLastSuccessMs !== null) {
      family(
        "crossengin_queue_last_read_timestamp_seconds",
        "gauge",
        "When the queue gauges were last read successfully, in Unix seconds.",
      );
      out.push(
        sample("crossengin_queue_last_read_timestamp_seconds", {}, this.queueLastSuccessMs / 1000),
      );
    }
    if (this.queue.mode !== "unavailable" && this.queue.durationMs !== undefined) {
      family(
        "crossengin_queue_read_duration_seconds",
        "gauge",
        "How long the last successful queue read took (per_tenant reads grow with the tenant count).",
      );
      out.push(sample("crossengin_queue_read_duration_seconds", {}, this.queue.durationMs / 1000));
    }
    if (this.queue.mode === "per_tenant") {
      family(
        "crossengin_queue_tenants_read",
        "gauge",
        "Tenants the last per-tenant queue read counted.",
      );
      out.push(sample("crossengin_queue_tenants_read", {}, this.queue.tenantsRead));
    }
    if (this.queue.jobs !== null) {
      family("crossengin_job_runs", "gauge", "Job runs waiting, running or dead-lettered.");
      for (const status of QUEUE_JOB_STATUSES) {
        out.push(sample("crossengin_job_runs", { status }, this.queue.jobs[status]));
      }
    }
    if (this.queue.dispatches !== null) {
      family(
        "crossengin_notification_dispatches",
        "gauge",
        "Notification dispatches still in the drain's hands, by status (the drain backlog).",
      );
      for (const status of QUEUE_DISPATCH_STATUSES) {
        out.push(
          sample("crossengin_notification_dispatches", { status }, this.queue.dispatches[status]),
        );
      }
    }

    if (this.integrityWired) {
      family(
        "crossengin_integrity_proof_scopes",
        "gauge",
        "Chain scopes by the integrity proof's latest verdict for each (counts only).",
      );
      const counts = new Map<IntegrityVerdict, number>(INTEGRITY_VERDICTS.map((v) => [v, 0]));
      for (const verdict of this.integrityByScope.values())
        counts.set(verdict, (counts.get(verdict) ?? 0) + 1);
      for (const verdict of INTEGRITY_VERDICTS) {
        out.push(
          sample("crossengin_integrity_proof_scopes", { verdict }, counts.get(verdict) ?? 0),
        );
      }
      if (this.integrityLastPassMs !== null) {
        family(
          "crossengin_integrity_proof_last_verdict_timestamp_seconds",
          "gauge",
          "When the integrity proof last recorded a verdict, in Unix seconds.",
        );
        out.push(
          sample(
            "crossengin_integrity_proof_last_verdict_timestamp_seconds",
            {},
            this.integrityLastPassMs / 1000,
          ),
        );
      }
      family(
        "crossengin_integrity_proof_errors_total",
        "counter",
        "Integrity proof scope passes that errored.",
      );
      out.push(sample("crossengin_integrity_proof_errors_total", {}, this.integrityErrors));
      family(
        "crossengin_integrity_proof_skipped_total",
        "counter",
        "Integrity proof ticks skipped because a pass was still in flight.",
      );
      out.push(sample("crossengin_integrity_proof_skipped_total", {}, this.integritySkipped));
    }
    const trace = this.traceSource?.() ?? null;
    if (trace !== null) {
      family(
        "crossengin_trace_spans_exported_total",
        "counter",
        "Spans the OTLP exporter delivered.",
      );
      out.push(sample("crossengin_trace_spans_exported_total", {}, trace.exported));
      family(
        "crossengin_trace_spans_dropped_total",
        "counter",
        "Spans dropped: the queue was full, a batch failed, or shutdown came first.",
      );
      out.push(sample("crossengin_trace_spans_dropped_total", {}, trace.dropped));
      family(
        "crossengin_trace_export_failures_total",
        "counter",
        "OTLP export batches that failed.",
      );
      out.push(sample("crossengin_trace_export_failures_total", {}, trace.failedBatches));
      family("crossengin_trace_spans_queued", "gauge", "Spans waiting for the next export batch.");
      out.push(sample("crossengin_trace_spans_queued", {}, trace.queued));
    }
    return `${out.join("\n")}\n`;
  }
}

/**
 * The bounded label for a request's operation, shared by the metrics surface and the span names
 * (ADR-0603): a declared operationId, one of the sentinels, or `other`.
 */
export function labelForOperation(declared: ReadonlySet<string>, operation: string | null): string {
  if (operation === null) return OUTSIDE_GATEWAY_OPERATION;
  if (operation === UNMATCHED_OPERATION || operation === BEFORE_ROUTE_OPERATION) return operation;
  return declared.has(operation) && LABEL_SAFE.test(operation) ? operation : OTHER_OPERATION;
}

/** The characters an operationId must be made of to be used as a label (it always is today). */
const LABEL_SAFE = /^[A-Za-z0-9_.:-]{1,120}$/;

function increment(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function sortedEntries(map: Map<string, number>): [string, number][] {
  return [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** One sample line. Label values are escaped as the exposition format requires. */
export function sample(
  name: string,
  labels: Readonly<Record<string, string>>,
  value: number,
): string {
  const keys = Object.keys(labels);
  const rendered =
    keys.length === 0
      ? ""
      : `{${keys.map((k) => `${k}="${escapeLabelValue(labels[k] ?? "")}"`).join(",")}}`;
  return `${name}${rendered} ${formatValue(value)}`;
}

export function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function formatValue(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  return String(value);
}
