# ADR-0603: Requests carry a W3C trace, pack routes are labelled, and the queue gauges walk every tenant

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | CrossEngin maintainers |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0301, ADR-0333, ADR-0362, ADR-0406, ADR-0523, ADR-0597 |

## Context

ADR-0597 gave the serving process Prometheus metrics and left five open questions:

1. **Industry pack routes read `other`.** The `operation` label is a route's operationId only if the
   boot route registry declared it. A company sold an industry pack is served from a per-tenant
   gateway whose routes the boot registry never saw, so every pack route was counted as `other`.
   Those routes come from built-in manifests, so their operationIds are neither tenant data nor
   unbounded.
2. **No trace propagation.** Nothing read or sent a W3C `traceparent`. The gateway recorded an
   incoming one on `IncomingRequest` and nothing read that field. A log line could not be tied to a
   request except through the request id, which appears only on a few lines, and an outbound call to
   a vendor carried nothing the vendor could quote back. ADR-0597 refused to add trace ids per log
   site, because a half-done version would put them on some lines and not others.
3. **The job-queue reader stopped at 500 tenants.** On the confined role it counts each tenant under
   that tenant's own context and stopped at 500. Past that, `crossengin_queue_read_complete` was 0 for
   ever and the gauges were a lower bound.
4. **The integrity tracker never forgot a scope.** It keeps the latest verdict per scope until
   restart, so a scope the proof stopped walking kept counting, `compromised` included, which is an
   alert that cannot clear.
5. **The edge (Fetch/Workers) adapter** did not feed the registry, and nothing said whether that was
   intended.

## Decision

### 1. Pack routes are declared label values

`@crossengin/operate-runtime` exports `manifestDerivedOperationIds(manifest)`: every entity route spec
and the three association route families, which is everything `compileOperateServer` registers from
the manifest alone. It also exports `MANIFEST_REPORT_OPERATION_IDS`, the two report routes a manifest
switches on by what it models (aging, WHT reconciliation), as fixed names. At boot `serve()` declares
the boot registry's operationIds plus, when `--industry-packs` is on, those of every pack the
deployment can sell (the ADR-0523 catalog) and the two report ids. On `erp-core` that took the
declared set from 552 to 767.

A test in `compile.test.ts` is the fence: every operationId the compiled registry holds for a real
pack must be one this function derives, one of the report ids, or one the same options register for
a manifest with no entities. Its first run found the two report routes, which is why they are listed.

A company's own activated design still reads `other`, because its entity names are tenant data. One
that reuses a pack entity's name gets that pack's label, which is a built-in name either way.

### 2. Every request runs in a W3C trace

`trace-context.ts` holds the trace for one request in an `AsyncLocalStorage` slot:

- **Accepting.** `parseTraceparent` follows Trace Context §3.2 strictly: lowercase hex, version `ff`
  refused, all-zero ids refused, version `00` with exactly four fields, a later version read by its
  first four fields, and 512 characters at most. A header sent twice arrives comma-joined and fails.
  A failed parse starts a new trace; the request is never refused for it. A valid one makes this
  process a child span and inherits the caller's sampled flag.
- **Log lines.** `installTraceLogContext` wraps `console.log/info/warn/error/debug` once, at the top
  of `serve()`. A line printed while a request is being served gets ` trace_id=… span_id=…` appended,
  and a line printed outside a request gets nothing, because it belongs to no trace. This answers
  ADR-0597's objection: the decoration is at the sink, so every line inside a request carries the ids
  and no call site was edited.
- **The response.** Every response from the Node listener carries
  `traceresponse: 00-<trace>-<span>-<flags>` (Trace Context Level 2), naming this process's span. It
  is set in the listener's `finalize`, which every exit passes through (200, 413, listener 500).
- **Outbound calls.** `installTraceFetchPropagation` wraps `globalThis.fetch`. Every provider client
  in this binary either resolves `fetch` at call time or captures the global when it is constructed
  inside `serve()`, which runs after the wrapper is installed, so AI providers, Stripe, SES, Twilio,
  FCM, Web Push, object storage, OIDC discovery and the e-invoicing clients all send a `traceparent`.
  Inside a request it names a fresh client span of the request's trace; outside one (a background
  drain) it starts a new root trace. A caller that sets its own `traceparent` keeps it.
- **Webhooks, Slack and Teams** go through the integrations transport, which uses `node:http(s)` so it
  owns the DNS lookup (ADR-0567) and so is not reached by the `fetch` wrapper. `traceOutboundSender`
  decorates that sender the same way, through a new `wrapSend` option on `buildIntegrations`. The
  delivery's HMAC signs the timestamp and the body, so the added header does not affect it.
- **`tracestate`** is neither read nor forwarded. This process adds no vendor entry, and forwarding a
  caller's opaque state to third-party APIs would hand them whatever the caller put there.

### 2a. Optional OTLP span export

`--otlp-endpoint <url>` turns on an exporter in `otlp-exporter.ts`. It is hand-written, with no new
dependency, and uses the OTLP/JSON mapping of `ExportTraceServiceRequest` (hex ids, nanosecond times
as decimal strings), posted to `<url>/v1/traces`. That is what `OTEL_EXPORTER_OTLP_ENDPOINT` means to
every OpenTelemetry SDK, and a URL already ending in `/v1/traces` is used as is.

- **Credentials.** Headers come from `OTEL_EXPORTER_OTLP_TRACES_HEADERS` or
  `OTEL_EXPORTER_OTLP_HEADERS` (key=value, comma-separated, percent-decoded), never argv. A URL
  carrying userinfo is refused at parse, naming the variable. A malformed headers entry refuses the
  boot naming its position and never its value. Plain http to a non-loopback collector with headers
  set is warned about at boot.
- **Never blocks a request.** A finished span goes on an in-memory queue (2,048 at most). A full
  queue drops the span and counts it. Batches of up to 512 go out every 5 seconds or when a batch
  fills, one request in flight at a time, each with a 10-second timeout. A failed batch is dropped
  and counted, not retried, because a retry queue is the unbounded heap this design avoids. A
  failure is logged at most once a minute. On SIGTERM the queue is flushed once the listener has
  closed, within two seconds.
- **The exporter sends through the unwrapped fetch**, so its own requests are never traced.
- **No tenant data in a span.** A server span is named with the same bounded label as the metrics
  (`labelForOperation`, now shared). A client span is named `HTTP <METHOD>`. The only attributes are
  the method (folded to `_OTHER` if non-standard) and the status code, plus `error.type:
  fetch_failed` on a thrown call. There is no path (paths carry record ids) and no host (a client
  span's host can be a tenant's own webhook endpoint, which is tenant configuration). The resource is
  `service.name=crossengin-operate-server` and `service.version`.
- **Sampling** is parent-based. With an exporter, roots are sampled; without one, roots carry the
  `00` flag, so `traceresponse` never claims a recording nobody made. An incoming flag is passed on
  either way.
- With `--metrics-port`, `crossengin_trace_spans_exported_total`, `_dropped_total`,
  `crossengin_trace_export_failures_total` and `crossengin_trace_spans_queued` are rendered.

Propagation and the log suffix are on without a flag: the ids are random (or the caller's), cost one
`randomBytes` per request, and carry nothing.

### 3. The queue reader walks every tenant

The per-tenant read now walks `meta.tenants` in keyset pages of 500 (`WHERE id > $cursor ORDER BY id`),
so a tenant created mid-walk cannot repeat or shift a page. It counts each page in one transaction,
calling `setTenantContextWithin` before each tenant's count. That is two round trips per tenant
(`set_config`, then the count) instead of four (`BEGIN`, `set_config`, count, `COMMIT`). No new
privileged object is involved: the confined role reads `meta.tenants`, which has no row security, and
each tenant's rows through that tenant's own policy. A `SECURITY DEFINER` count function would answer
in one statement, but it would be a new object that bypasses row security, and that was not needed.

The cost is reported, not hidden: `crossengin_queue_read_duration_seconds` is new. A walk that
outlasts the 60-second interval makes the next tick a no-op (the existing in-flight guard), so a very
large deployment reads less often rather than stacking reads. `maxTenants` stays as an option for a
caller that wants a ceiling; the serving process passes none.

### 4. The integrity tracker forgets a scope the latest pass did not walk

`IntegrityProofScheduler` gains an optional `onPassComplete(scopes)`, called with the scope list once
a pass has walked it. It is not called when the scope source itself failed, because then nothing is
known about which scopes exist, and pruning on that would forget every scope at once. `serve()` wires
it to `ServingMetrics.retainIntegrityScopes`, which drops any scope not in the list.

This answers ADR-0597's question with a rule: **a scope leaves the gauge exactly when the proof
stops walking it**, for example when a configured `tenantStatuses` no longer covers the tenant's
status, or a static scope is removed. Under the default, which covers every status (ADR-0406), an
erased tenant's chain is retained (it is a `PLATFORM_RECORD_TABLES` member) and still proved every
pass, so its scope is live and correctly kept. Dropping erased tenants' scopes by status would hide a
tamper on exactly the retained trail ADR-0406 widened the proof to cover. A scope that errored in a
pass is still in the list, so its last verdict stands.

### 5. The edge adapter collects nothing, and says so

`buildEdgeFetchHandler` returns `observability: EDGE_OBSERVABILITY` (`metrics: not_collected`,
`tracing: not_exported`) and prints one `[edge]` line when built. An edge isolate has no listener of
its own to scrape and runs as many short-lived copies as the platform chooses, so its counters would
reset invisibly and never sum to anything. It cannot hold the exporter's batching timer either, and
exporting per request would put a collector round trip on the request path. The platform's own
request analytics are the honest source there. The gateway still records an incoming `traceparent`
on the request.

## Alternatives considered

- **Thread a traced `fetch` into every client's constructor.**
  - **Pros:** no global patch.
  - **Cons:** about twenty construction sites across the app and three provider packages, and every
    new client would need remembering. That is ADR-0288's maintained list.
  - **Why not:** the wrapper is installed once at the top of `serve()` and removed on shutdown. The
    cost is one global patch in the serving process.
- **Add trace ids per log call site.**
  - **Why not:** ADR-0597's reason. It would be half-done for as long as it was being done.
- **Reply with `traceparent` on the response.**
  - **Why not:** `traceparent` names the caller's parent for a request. The response header Trace
    Context Level 2 defines for this is `traceresponse`.
- **Forward `tracestate`.**
  - **Why not:** see the decision. It would pass caller-controlled state to vendors.
- **Retry a failed export batch.**
  - **Why not:** a retry queue is unbounded memory, or a second bound to tune. Spans are
    best-effort, and the drop counter says how many were lost.
- **A `--metrics-tenant-ceiling` flag.**
  - **Why not:** the walk can be complete without a new privileged object. A ceiling is only
    needed if the walk is too slow, and the duration gauge now measures that.
- **Forget a scope when its tenant's status becomes `deleted`.**
  - **Why not:** an erased tenant's chain is retained and proved. Forgetting it by status would hide
    a finding on the retained trail. Pass membership is the rule that matches what the proof does.

## Consequences

- **Positive:** request log lines can be grouped by trace, a caller can quote `traceresponse`, vendors
  receive a `traceparent`, an OpenTelemetry collector can receive request and outbound spans, pack
  routes have their own metric labels, the queue gauges are complete on any tenant count, and a
  retired scope stops counting.
- **Negative:**
  - Every log line printed inside a request is about 70 characters longer.
  - `globalThis.fetch` and `console` are patched in the serving process. If boot throws after the
    patch, the process exits anyway.
  - The queue read costs two round trips per tenant per minute. Measured below at about 4–5 ms per
    tenant on a loaded test box.
  - Third-party APIs see a trace id, which is the caller's own if the caller sent one.
- **Neutral:** the shipped compose passes no `--otlp-endpoint`. Nothing in the stack collects spans.
- **Reversibility:** remove `--otlp-endpoint` to stop exporting. The trace context itself has no flag.

## Implementation notes

- `apps/operate-server/src/trace-context.ts`: parse and format, `RequestTracing`, the console and
  fetch decorations, and `traceOutboundSender` (wired through `integrations-wiring.ts`' `wrapSend`).
- `otlp-exporter.ts`: the encoding, the endpoint and headers parsing, and the bounded exporter.
- `serve-tracing.ts`: the wiring `serve()` calls first.
- `node.ts`:
  - `createNodeRequestListener` takes an optional `RequestTracing` (sixth parameter).
  - The tracing's execution sink is added to the gateway sinks.
  - The declared operationIds include the sellable packs'.
  - The integrity proof's `onPassComplete` is wired to the metrics tracker.
  - Shutdown flushes the exporter after the listener closes.
- `cli.ts`: `--otlp-endpoint`.
- `metrics.ts`: `labelForOperation` (shared), `retainIntegrityScopes`, the trace counters, and the
  queue duration gauge.
- `metrics-queue-reader.ts`: the paginated walk.
- `integrity-proof.ts`: `onPassComplete`.
- `edge.ts`: `EDGE_OBSERVABILITY`.
- `packages/operate-runtime/src/compile.ts`: `manifestDerivedOperationIds` and the report id
  constants.

## Verification

- **Unit tests:**
  - `trace-context.test.ts` (16): parsing and refusals, child and root spans, sampling, concurrent
    contexts, the console decoration, fetch propagation (child, root, caller's own header, failed
    call, exporter fault) and the integrations sender. It ends with the real listener and gateway: `traceresponse` continues the
    caller's trace, the span is named `product.list`, and no tenant, key or path appears in the
    spans.
  - `otlp-exporter.test.ts` (12): the exact OTLP/JSON shape, URL and header parsing and their
    refusals (never echoing a credential), batching, a full queue, a failed batch, joining a flush in
    flight, and shutdown, including a hung collector cut off at the shutdown deadline.
  - `metrics.test.ts`: `retainIntegrityScopes` and the trace counters.
  - `metrics-queue-reader.test.ts`: keyset pages, one transaction per page, an exactly full last page,
    and a ceiling met at a page boundary.
  - `integrity-proof.test.ts`: `onPassComplete` is called with the walked list and not when the
    scope source failed.
  - `cli.test.ts`: the `--otlp-endpoint` refusals.
  - `compile.test.ts`: the derived-operation fence, in both directions.
- **Live, on PG 16 in compose order.**
  - **Setup.** The catalog was applied (1,133 statements), then `app-role.sql`, `eraser-role.sql` and
    `document-indexes` were run (71 of 71). The API ran as `crossengin_app` with the shipped compose
    command, plus `--metrics-port` and `--otlp-endpoint` pointed at a local stand-in collector, with
    `OTEL_EXPORTER_OTLP_HEADERS` carrying a bearer token and `LOCAL_LLM_BASE_URL` pointed at the same
    stand-in.
  - **Request traces.**
    - `/health`, a tenant create and a list, each sent with a `traceparent`, answered `traceresponse`
      with the caller's trace id and a new span id.
    - A malformed `traceparent` started a fresh trace.
    - A wrong api-key (401) still carried `traceresponse`.
    - A refused login printed `[auth] login refused user_unknown: … trace_id=0af76519… span_id=…`,
      carrying the trace the request sent.
    - The stand-in received the spans (`outside_gateway`, `platform.tenants.create`, `before_route`,
      `platform.tenants.list`) with `authorization: Bearer <token>` and parents matching the callers'
      spans.
  - **Outbound call.** A signed-in person's `POST /v1/ai/record-query` made the model call to the
    stand-in. That call carried `traceparent: 00-1111…-<client span>-01`, the request's trace. The
    exported batch held that client span (`HTTP POST`, parent the server span) and the server span
    `ai.record_query` (parent the caller's span). The exporter's own POST carried no `traceparent`.
  - **Pack labels.** After assigning `erp-pharma` to the company, `GET /v1/pharma-products` and
    `/v1/pharma-lots` were scraped as `operation="pharmaProduct.list"` and `"pharmaLot.list"`, with
    no `other` series. Boot declared 767 labels.
  - **Collector down.** With the endpoint pointed at a closed port, 20 requests all answered 200 in
    about 13 ms. The scrape showed 20 dropped and 1 failed batch, and one `[trace] span export
    failed: TypeError` line.
  - **Shutdown.** Spans from requests made just before SIGTERM reached the stand-in.
  - **Queue walk.** 1,999 tenants were added (2,000 in all), with 3 pending and 2 dead-lettered job
    runs for the tenant last in id order. As `crossengin_app` an unscoped count answered 0. The
    built reader, run as `crossengin_app`, answered `complete: true`, `tenantsRead: 2000`, and found
    the last tenant's 2 dead-lettered runs in 8–11 s. With a 500 ceiling it answered
    `complete: false` and missed them. Its session held a constant 19 locks while walking.
- **Seen during the live run, and not caused by this change:** with 2,000 tenants on the shipped
  compose, the first minute after the tenants appeared logged `out of shared memory`
  (`max_locks_per_transaction` 64, the default) from the notification drain, the per-tenant job claim
  and the scheduler's enqueue. The metrics queue read failed with it while the lock table was full.
  A second boot over the same data logged none in 90 seconds, and the reader alone held 19 locks. See
  open questions.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| At 2,000 tenants the shipped compose exhausted the shared lock table (`out of shared memory`, `max_locks_per_transaction` 64) in the minute after the tenants appeared, from the notification drain, the per-tenant job claim and the scheduler's enqueue. Which of these holds per-tenant locks until commit (the ADR-0554 advisory try-lock per company and job is the likely one) was not measured. | maintainers | — |
| Background passes (the drain, the job worker, the schedulers) open no trace of their own. Each outbound call they make gets a fresh root trace, so one pass is several traces. A root span per pass would need a hook in each scheduler. | maintainers | — |
| Sending `traceparent` to third-party APIs cannot be turned off. A deployment that does not want vendors to see trace ids has no switch. | maintainers | — |
| The trace context does not reach the internal dispatcher's queued work (agent proposals approved later, webhook deliveries queued in a write). Carrying it would need a trace id column on those rows. | maintainers | — |
| The edge adapter neither honours nor answers `traceparent`. | maintainers | — |
| An incoming `traceparent` is trusted as given. A caller can choose a trace id and collide with another trace in the collector. Restarting the trace at the edge, or only for unauthenticated requests, is a policy question. | maintainers | — |

## References

- W3C Trace Context (Level 1) and Trace Context Level 2 (`traceresponse`).
- OpenTelemetry Protocol, OTLP/HTTP JSON encoding; the `OTEL_EXPORTER_OTLP_*` variables.
- ADR-0597 (the metrics this extends), ADR-0406 (every tenant status is a chain scope), ADR-0523 (the
  sellable pack catalog), ADR-0301 (no credential on argv).
