# ADR-0597: The API exposes Prometheus metrics on a separate listener

| | |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Deciders** | CrossEngin maintainers |
| **Supersedes** | — |
| **Superseded by** | — |
| **Related** | ADR-0333, ADR-0362, ADR-0376, ADR-0406, ADR-0424, ADR-0439, ADR-0473 |

## Context

The serving process had no metrics. ADR-0439 left "no metrics or tracing" as an open question. An
operator who wanted to know the request rate, the error rate, how full the database pool was, or
whether the job queue was backing up had to read log lines. Nothing could be alerted on.

The process already holds most of the facts. The gateway produces a `PipelineExecution` per request
with the matched operationId, the stage that ended the request and the authentication outcome. The
node-postgres pool keeps its own counters. The integrity proof reports a verdict per scope. The
queue tables are in the database.

Four constraints shaped the work:

- **No tenant data may leave in a metric.** Metrics are scraped without a user's credential and
  usually shipped to another system. No label may carry a tenant id, a user id, an email, a record
  id, a request id, or a path (paths carry record ids).
- **Bounded cardinality.** A label taken from request data is unbounded by construction.
- **No runtime dependency.** The Prometheus text format is a few lines per series.
- **The request path must not slow down measurably.**

## Decision

`--metrics-port <n>` starts a second HTTP listener that serves `GET /metrics` (and `HEAD`) in the
Prometheus text exposition format, version 0.0.4. It binds `127.0.0.1` unless `--metrics-host
<address>` names another address, which must be an IP literal or `localhost`. It never shares the
API port, which the CLI refuses. A non-loopback bind is printed at boot as a warning naming the
exposure. Without the flag nothing is started, and the request listener holds `null` for its
observer.

The shipped `docker-compose.yml` does **not** pass the flag. `deploy/README.md` gives the lines to add
and how to publish the port on `127.0.0.1` only, and `deployment-defaults.test.ts` holds both: the
compose mounts no metrics listener, and any port mapping to 9464 binds loopback.

### What is reported

| Family | Labels |
|---|---|
| `crossengin_http_requests_total` | `operation`, `status_class` |
| `crossengin_http_request_duration_seconds` (histogram, 11 fixed buckets) | `operation` |
| `crossengin_gateway_denials_total` | `stage`, `outcome` (the stage that ended a `deny` or `error`) |
| `crossengin_gateway_auth_outcomes_total` | `auth_outcome` |
| `crossengin_db_pool_connections{state}`, `_total`, `crossengin_db_pool_waiting`, `crossengin_db_pool_max` | `state` is `idle` or `in_use` |
| `crossengin_job_runs` | `status`: `pending`, `running`, `dead-lettered` |
| `crossengin_notification_dispatches` (the drain backlog) | `status`: `queued`, `rendering`, `rendered`, `sending` |
| `crossengin_queue_read_mode`, `_complete`, `_errors_total`, `_last_read_timestamp_seconds`, `crossengin_queue_tenants_read` | how the two queue gauges were read |
| `crossengin_integrity_proof_scopes` | `verdict` (counts only) |
| `crossengin_integrity_proof_last_verdict_timestamp_seconds`, `_errors_total`, `_skipped_total` | — |
| `crossengin_build_info`, `crossengin_process_start_time_seconds`, `crossengin_process_uptime_seconds` | `version` |

### The rule for labels

Every label value comes from a set fixed before the first request:

- **`operation`** is the matched route's operationId **only if the deployment's own route registry
  declared it at boot** (`ServingMetrics.declareOperations`, read from `gateway.routes.list()`
  after every route is registered). Anything else is `other`. That one rule bounds the cardinality
  and keeps tenant data out at once. A tenant serving its own activated design has operationIds
  named after entities the tenant authored, which are tenant data and are unbounded across tenants,
  so they read `other`. Four sentinels complete the set:
  - `unmatched`: the gateway tried to match a route and none fitted (404, 405).
  - `before_route`: the gateway answered before route matching. Authentication is stage 5 and
    `match_route` is stage 7, so every 401 lands here. It is kept apart from `unmatched`, because
    "no route fits" and "we never looked" send an operator to different places. The live run found
    this: the first version labelled a 401 `unmatched`.
  - `outside_gateway`: the request was answered before the gateway. That covers the health probes,
    the login, the webhooks, a pre-auth 429, the residency refusal, and a 413 or listener 500.
  - `other`.
- **`status_class`** is `1xx`…`5xx`, or `other` for a status outside 100..599. It is never the status
  itself.
- **`stage`, `outcome`, `auth_outcome`** are the gateway's own closed enums.
- **The queue `status`** values are the catalog CHECK's values, listed in `metrics.ts`.
- **`verdict`** is `INTEGRITY_VERDICTS`.

An operationId is used as a label only if it matches `^[A-Za-z0-9_.:-]{1,120}$`. Label values are
escaped as the format requires anyway.

The ceiling on series is (declared operations + 4) × (6 status classes + 14 histogram lines), plus
about 60 fixed series. With `erp-core`'s 552 declared operations that is about 11,000 at most. A
series exists only once a request has produced it, so a live process carries a small fraction of
that.

### How the operation reaches the listener

The listener sees every request, including those the gateway never sees. Only the gateway knows
which route matched. `createNodeRequestListener` takes an optional `RequestObserver`. The observer
opens an observation per request and runs the dispatch inside an `AsyncLocalStorage` slot. The
gateway's execution sink, which is registered through the existing `onExecution` hook so per-tenant
gateways feed it too, writes the operation into the slot. The observation is closed inside the
listener's `finalize`, which every exit passes through (200, 413, listener 500). `end` is
idempotent. Recording a request is a map lookup, an increment and a bucket walk, with no await.
Measured with the built module, the observation, the slot and the sink together add about 3–5 µs
per request.

### The queue gauges and row security

`meta.job_runs` and `meta.notification_dispatches` each carry one isolation policy and no platform
read arm. A plain `count(*)` is correct as the owner or a `BYPASSRLS` role, and is **0 on the shipped
confined role** (ADR-0424) whatever the queue holds. That is ADR-0333's silent zero, in a gauge an
operator would alert on. So the reader asks Postgres (`row_security_active`, ADR-0362):

- **Not confined:** one platform-wide aggregate. Mode `aggregate`.
- **Confined:** it enumerates `meta.tenants`, which carries no row security, counts each tenant under
  that tenant's own context with a `tenant_id` predicate beside the policy, and sums the results.
  Mode `per_tenant`. The read stops at 500 tenants (in id order). Past that,
  `crossengin_queue_read_complete` is 0 and the sums are a lower bound.
- **No Postgres store, or a failed read:** mode `unavailable`, and the two gauges are **withheld**,
  not shown as zero. To Prometheus an absent series means unknown, and a zero would be a claim.
  `crossengin_queue_read_errors_total` rises, and the last-success timestamp is kept so a staleness
  alert still has a figure.

The read runs every 60 seconds on a timer, never on a scrape, so a scraper cannot multiply the
database work. A read still in flight turns the next tick into a no-op. An unreadable confinement
verdict is refused rather than taken as "not confined", because that branch is the one whose answer
is 0.

### The pool

`@crossengin/kernel-pg` gains `nodePgPoolStats(conn)`. It is backed by a module-level `WeakMap` that
`createNodePgConnection` fills, and it reads node-postgres's own `totalCount`, `idleCount` and
`waitingCount` synchronously. It is not a method on `PgConnection`, because that interface has over
a hundred fakes and only the real binding can answer. It returns `null`, not zeros, for a
connection built elsewhere and for a negotiated-TLS connection whose pool does not exist yet.

### The version

`--version` printed a `"0.0.0"` literal in the bin. That literal moved to `src/version.ts` as
`OPERATE_SERVER_VERSION`. `version.test.ts` holds it equal to `package.json`, and the bin carries no
literal of its own, so `--version` and `crossengin_build_info` cannot disagree.

## Alternatives considered

- **A `/metrics` route on the API port behind a token from the environment.**
  - **Pros:** one port, and it reaches a scraper anywhere.
  - **Cons:** the endpoint is internet-reachable through Caddy and guarded only by a credential that
    must be minted, carried in every scrape config and rotated, and whose leak exposes it. Each
    scrape would run the 17-stage pipeline and count itself in the figures it reports.
  - **Why not:** a loopback listener has no credential because it has no remote caller, and it never
    touches the gateway. The cost is one more port, and that the scraper must run where it can reach
    the address.
- **Turning the listener on in the shipped compose.**
  - **Why not:** nothing in the stack scrapes it. A published port with no consumer is a surface for
    nobody (ADR-0376's withdrawn default). Inside a container the listener must bind `0.0.0.0` for
    Docker's mapping to reach it, which also exposes it to every container on the compose network.
    The README shows how to do it when a Prometheus exists.
- **Labelling by raw path, or by the route template.**
  - **Why not:** a raw path carries record ids and is unbounded. A route template is bounded for the
    boot registry, but a tenant's own design produces templates named after its entities. The
    declared-operationId set gives the same boundedness and also keeps tenant names out.
- **Counting the queues on each scrape.**
  - **Why not:** on the confined role that is one transaction per tenant per scrape, so every
    scraper and every scrape multiplies the database work.
- **A single unscoped `count(*)` for the queues.**
  - **Why not:** it answers 0 on the shipped role. Measured live: `select count(*) from
    meta.job_runs` as `crossengin_app` answered 0 while the table held 3 pending and 1 dead-lettered
    run for the tenant.
- **The `prom-client` package.**
  - **Why not:** it would be this app's only runtime dependency added for a format that takes a
    hundred lines to render, and a client library makes label sets easy to widen by accident.
- **W3C trace propagation in this change.**
  - **Why not:** propagating `traceparent` into log lines touches every logging site. Doing it
    halfway would give an operator trace ids on some lines and not others. It is left as an open
    question.

## Consequences

- **Positive:** request rate, error rate and latency per declared operation, 401s and gateway
  denials by stage, pool pressure, the job queue and drain backlog (honest on the confined role),
  integrity verdict counts and process age can now be scraped and alerted on. Nothing in the output
  names a tenant.
- **Negative:** on the confined role the queue gauges cost one small transaction per tenant per
  minute, up to 500 tenants. Routes outside the boot registry (industry packs, a tenant's own design)
  are all `other`. The figures are per process and reset on restart.
- **Neutral:** `--version` now reads `OPERATE_SERVER_VERSION`.
- **Reversibility:** remove the flag. Nothing is stored.

## Implementation notes

- `apps/operate-server/src/metrics.ts`: the `ServingMetrics` registry, the label rules and the
  renderer.
- `metrics-listener.ts`: the second listener (5 s header timeout, 10 s request timeout, 64
  connections) and its pure request handler.
- `metrics-queue-reader.ts`: the queue reader and its scheduler.
- `node.ts`:
  - `createNodeRequestListener` gained the optional observer.
  - `serve()` builds the registry after `resolveStore`, adds its sink to the execution sinks, feeds
    it from the integrity proof's `onPass`/`onError`/`onPassSkipped`, declares the operations once
    the gateway is built, and starts the listener before the API listener.
- `cli.ts`: `--metrics-port` and `--metrics-host`.
- The Fetch/Workers edge adapter is not instrumented. A request served through it is not counted.

## Verification

- Unit tests:
  - `metrics.test.ts` (17): labels, sentinels, concurrency across `AsyncLocalStorage` slots,
    histogram, gauges, withholding, escaping, and an integration through `buildOperateHttpServer`
    and the real listener (200 / 401 / 404).
  - `metrics-listener.test.ts` (8) and `metrics-queue-reader.test.ts` (6). The queue reader's fake
    asserts bind arity and models a confined session seeing nothing outside a tenant context.
  - CLI (3), `kernel-pg` `nodePgPoolStats` (3), `version.test.ts` (2), and the deployment fence (3).
- Live check, on PG 16 in compose order. The catalog was applied (1,127 statements), then
  `app-role.sql`, `eraser-role.sql` and `document-indexes` were run. The API ran as `crossengin_app`
  (boot line: confined on all 144 policied tables) with the shipped compose command, on a free port,
  plus `--metrics-port`:
  - Boot printed `[metrics] serving /metrics on 127.0.0.1:56927 … 552 declared operationId label(s)`.
  - Requests made: a 200 on `/health`, a tenant created (201), tenants listed (200), a wrong api-key
    (401), an unknown path (404), and an uncredentialed `/v1/invoices` (401).
  - The first scrape showed `platform.tenants.list 2xx 1`, `platform.tenants.create 2xx 1`,
    `before_route 4xx 1`, `unmatched 4xx 1`, `invoice.list 4xx 1` and `outside_gateway 2xx 1`. It
    also showed denials at `authenticate`, `match_route` and `dispatch_handler`, the pool at 1 idle
    of max 10, and `crossengin_queue_read_mode{mode="per_tenant"} 1` with one tenant read.
  - After three more tenant lists and one more bad key, `platform.tenants.list` read 4 and
    `before_route` read 2.
  - With 3 pending and 1 dead-lettered job run inserted for the tenant by the owner, and an unscoped
    count as `crossengin_app` answering 0, the next read showed `crossengin_job_runs{status="pending"}
    3` and `{status="dead-lettered"} 1`.
  - Exposure: `GET /metrics` on the API port answered 404. `POST /metrics` answered 405, and `HEAD`
    answered 200 with `text/plain; version=0.0.4`. The API port answered 200 on the host's
    non-loopback address (192.0.2.2), and the metrics port refused the connection there (curl exit
    7). As a control, the same boot with `--metrics-host 0.0.0.0` printed the non-loopback warning
    and answered 200 on that address, so the refusal comes from the bind and not from the network.
  - The scrape was grepped for the tenant id, the slug, the api-key, the placeholder tenant uuid, the
    unknown path, `@`, `req_` and any uuid shape. Every count was zero. The only `operation` values
    were the four sentinels and two declared operationIds.
- Not verified live: an integrity-proof verdict in the scrape. The proof runs hourly and the fresh
  chain had nothing to verify in the run's window, so the gauges read zero. Verdict counting is
  covered by unit tests.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Routes from industry packs a company is sold are not in the boot registry and read `other`. They are built-in, not tenant data, so their operationIds could be declared too. That needs each sellable pack's routes derived at boot. | maintainers | — |
| W3C `traceparent` propagation into log lines, and optional OTLP spans, emitting nothing unless configured. | maintainers | — |
| The queue reader stops at 500 tenants. A deployment past that sees `complete 0`. A ceiling flag, or a `SECURITY DEFINER` count function owned by the catalog owner, would answer in one statement, but it would be a new privileged object. | maintainers | — |
| Should the edge (Fetch/Workers) adapter feed the same registry? It has no long-running process to scrape. | maintainers | — |
| Should the integrity tracker forget scopes whose tenant was erased? Today a retired scope's last verdict keeps counting until restart. | maintainers | — |

## References

- Prometheus text exposition format 0.0.4.
- ADR-0333 (the silent zero), ADR-0362 (ask Postgres for confinement), ADR-0376 (no default without
  a consumer), ADR-0424 (the confined serving role), ADR-0439 (no metrics, recorded as open),
  ADR-0473 (one finalizer per response).
