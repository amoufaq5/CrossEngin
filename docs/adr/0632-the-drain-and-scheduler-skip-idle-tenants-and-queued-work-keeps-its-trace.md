# ADR-0632: The drain and the scheduler skip idle tenants, workers start on a late definition, and queued work keeps its trace

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | CrossEngin maintainers |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0500, ADR-0502, ADR-0567, ADR-0582, ADR-0603, ADR-0611, ADR-0623 |

## Context

ADR-0623 made idle tenants free for the job, timer and activity workers and left six open
questions. This ADR closes five of them:

1. The notification drain and the job scheduler still visited every tenant on every pass. ADR-0623
   measured the shipped compose command at about 30,500 commits a minute with 2,000 tenants.
2. The timer and activity workers refused to start at boot when no workflow definition existed, and
   a definition published later did not start them. A restart was needed.
3. The definition reloader added and replaced definitions but never removed one. A definition
   deleted from `meta.workflow_definitions` stayed in the process's map until a restart.
4. Trace context did not reach queued work. An agent proposal approved later, and a webhook
   delivery sent later by the drain, started fresh traces with no connection to the request that
   caused them.
5. The edge (Fetch/Workers) adapter ignored an incoming `traceparent` and answered no
   `traceresponse`, unlike the Node listener.

The sixth (about 302 relation locks per job transaction over `meta.operate_entity_records`) is not
in scope.

## Decision

**The drain reads the probe.** `meta.ce_tenants_with_due_work(kind, now)` gains a
`'notification'` kind. It lists a tenant when it has a queued or `rendering` dispatch, a retry whose
time has come, a `sending` dispatch with nothing left pending, or a digest whose window has closed.
Each arm is a superset of one statement the drain issues per tenant. The drain's tenant source is
`dueNotificationTenantSource`, which keeps the active-tenant list but filters it to the tenants the
probe names. If the probe call fails, the drain visits every active tenant for that pass and says
so. The kind lives in the same function as the workers' kinds, so there is still one grant and one
boot comparison of the body. The function is still generated from `due-work-probe.ts` into
`deploy/postgres/roles/work-probe.sql`, which `app-role.sql` still runs on every `up`.

**The scheduler skips a tenant until its next cron tick.** Whether a scheduled job is due is decided
by the cron expressions in the company's served manifest, evaluated by this binary. None of that is
in a table, so a database function cannot answer it. The scheduler instead keeps a per-tenant memo
after a successful visit: the earliest next tick of the jobs it runs. It does not visit the tenant
again until that tick has come, or until 10 minutes (or `--schedule-ms`, if longer) have passed
since the declarations were read, or until the tenant's served jobs change. The last of these is
an `onInvalidated` listener on the per-company job source, which is already invalidated when a pack
assignment changes, when a design is activated here, and when the manifest poller sees an
activation elsewhere. An answer that stands in for a failed read (a retryable unservable company, or
a call before the source exists) is marked not settled and is never kept. A failed enqueue drops the
memo. The memo starts empty, so the first tick after a restart visits every tenant once.

**Late definitions start the workers.** `WorkflowWorkerSupervisor.definitionsLoaded(count)` builds
and starts the timer and activity workers the first time the map is non-empty, if the supervisor is
running and they were not mounted at boot. The reload interval calls it after every pass. The
activity worker's own refusal (`activities_run_inline`, when the engine runs activities inline)
still applies and is reported then.

**The reloader removes deleted definitions.** A definition is removed only by a successful read of
its own scope (its tenant, or `null` for a platform-wide one) that does not return it. A tenant's
read returns platform rows too, so it is not evidence about them. A row that is present but
unreadable is reported and kept at its last readable version. In fingerprint mode, a scope that the
map holds and the fingerprint answer no longer lists is read once, because a scope whose every
definition was deleted has no row in that answer. In full mode, a definition whose scope is not
among the scopes read belongs to a tenant that no longer exists and is removed. The report gains
`removed`.

**Queued work carries its trace.** Two columns, both nullable `TEXT` with a W3C shape `CHECK`:

- `meta.agent_proposals.origin_traceparent` is the `traceparent` of the request (or background
  pass) that filed the proposal. Approving it adds a **span link** from the approver's request span
  to that trace. A link and not a parent, because the approval already has its own cause, a
  person's request, and making it a child of the filing would detach it from that.
- `meta.webhook_deliveries.origin_traceparent` is the `traceparent` of the write that queued the
  delivery. The drain sends the delivery **as a continuation of that trace**: the client span is a
  child of the queuing request's span, and the receiver's `traceparent` carries the queuing trace's
  id. A delivery has no cause of its own beyond the write, so the parent relation is the honest one.

Job runs do not carry a trace. The queue's insert sites are shared by three producers and the claim
path is the per-tenant claim of ADR-0611; doing it properly is not cheap, and it is left open.

`RequestTracing` gains `currentTraceparent()`, `addLink(traceparent)` (bounded at 16 links per span,
never a link to the span's own trace, duplicates ignored) and `continueTrace(traceparent, fn)`.

**The edge adapter behaves as the Node listener does.** `createFetchHandler` takes a
`RequestTracing`; `buildEdgeFetchHandler` builds one with no exporter and the
`incomingTraceparent` policy (default `restart`, same as `--incoming-traceparent`). Each request runs
in its trace, and every exit, including the 413 and the read-failure 500, answers `traceresponse`.
The adapter does not patch the isolate's global `fetch` or `console`, because a library entry must
not change its host's globals, so its outbound calls carry no `traceparent`. `EDGE_OBSERVABILITY`
reads `tracing: "propagated_not_exported"`.

## Alternatives considered

- **A database probe for the scheduler.** `meta.job_runs` records which ticks were enqueued, not which
  ones a company owes; the owed ticks come from the served manifest's cron expressions, which live in
  the binary and in stored manifests that only the binary resolves (lineage, industry packs, lapsed
  packs). A function that re-derived them would be a second implementation of job serving.
  - **Why not:** it would disagree with the binary the first time either changed.
- **A second probe function for the drain.** Separate grants and a separate boot check for a function
  with the same shape and the same owner.
  - **Why not:** no gain; one function keeps the generated file and its test as they are.
- **Restarting to start the workers.** The status quo.
  - **Why not:** a definition can be published at any time and its timers would wait for a restart.
- **Making an approved proposal's request a child of the filing trace.** Simpler to read in a viewer.
  - **Why not:** the approval's own cause is the person's request, which would be lost.
- **Removing a definition when it disappears from any read.** Simpler.
  - **Why not:** a tenant read is not evidence about a platform row, and an unreadable row is not a
    deleted one; both would stop instances that should keep running.

## Consequences

- **Positive:** with 1,000 idle tenants, the shipped compose command went from 20,084 transactions a
  minute to 5,091 (measured below). None of the remaining transactions are the drain's or the
  scheduler's. A late definition starts the workers within one reload interval. A deleted definition
  leaves the map within one reload interval. A webhook receiver and an approval can be followed back
  to the request that caused them.
- **Negative:** the scheduler's memo trusts the manifest for up to 10 minutes when nothing
  invalidates it (another replica activating a design while no manifest poller is mounted). Rows
  written before the columns existed have no origin.
- **Neutral:** the drain-only deployment now prints the probe boot line too, naming only the readers
  it mounts.
- **Reversibility:** each part is independent. Dropping the `notification` arm returns the drain to
  walking every tenant; omitting `revalidateMs` returns the scheduler to visiting every tenant each
  tick; the two columns are nullable and read by nothing else.

## Implementation notes

- `packages/workflow-runtime-pg/src/due-work-probe.ts`: the four notification predicates,
  `formatWorkProbeAvailability(availability, readers)`. `apps/operate-server/src/notification-due-work.test.ts`
  pins the retry, unsettled and digest predicates against `PostgresDeliveryStore.dueRetries`,
  `unsettledSending` and `PostgresDigestStore.dueForAssembly`, and the dispatch predicate against
  `claimQueued`'s statuses, because the workflow package cannot import the API's stores.
- `apps/operate-server/src/scheduler.ts`: `revalidateMs`, `ScheduledJobsAnswer`, `invalidate`,
  `nextScheduledFireMs`, `SCHEDULE_REVALIDATE_MS`. `node.ts` passes `scheduledJobsFor`.
- `packages/workflow-runtime-pg/src/definition-reloader.ts`: removal and `removed`.
- `apps/operate-server/src/workflow-workers.ts`: `definitionsLoaded`.
- `apps/operate-server/src/trace-context.ts`, `agent-proposals.ts` (`currentTraceparent` store option,
  `linkOrigin` wiring option), `integrations-service.ts` (`DeliveryOriginTrace`),
  `integrations-store.ts`, `edge.ts`.
- `packages/kernel/src/bootstrap/meta-schema.ts`: the two columns. Adding a nullable column with a
  CHECK is planned on a populated table.
- **Upgrade:** the new function body reaches the database when `app-role.sql` runs, which the compose
  stack does on every `up`. Until then the boot comparison finds the old body, reports the probe as
  different, and both the workers and the drain visit every tenant, which is the safe direction.

### Verified

On PostgreSQL 16 at port 47108, in compose order (`crossengin apply`, 1,156 statements; `app-role.sql`
and `eraser-role.sql`; `document-indexes`), with the API connecting as `crossengin_app`
(`NOSUPERUSER NOBYPASSRLS`) and the shipped compose `api` command, and 1,000 active tenants with no
records:

- **Before** (the previous build and its probe body loaded into the database): after the boot
  backlog of 7,000 scheduled runs drained, **20,084 transactions a minute** over 3 minutes.
- **After** (this build, `app-role.sql` re-run): **5,091 a minute**. A 60-second statement log showed
  no drain or scheduler statement per tenant (64 probe calls and 8 tenant-list reads); the 5,000
  per-tenant transactions come from three passes this ADR does not touch: the automation-notice scan
  (`meta.job_runs` per tenant, ADR-0500) with a served-manifest read (`meta.tenant_industry_packs` and
  `meta.operate_tenant_manifests`), the report schedules (`meta.saved_report_schedules`, ADR-0582), and the
  agent runs (`meta.agents`, ADR-0502), each one transaction per tenant per minute.
- A queued in-app dispatch written for one tenant made the probe, called as `crossengin_app`, return
  exactly that tenant, and the drain completed the dispatch within one pass; afterwards the probe
  returned nothing.
- With no definition at boot, the timer and activity workers were refused (`no_definitions`).
  Publishing one as `crossengin_app` led the next reload to log `1 added`, start the timer worker, and
  report the activity worker's `activities_run_inline` refusal (the compose command runs activities
  inline). Deleting the row led the next reload to log `1 removed, 0 in the map`.
- With `--integrations --integrations-allow-loopback --otlp-endpoint` to a local collector: an agent
  filed a proposal with `traceparent: 00-1111…-2222…-01`. The stored `origin_traceparent` equalled the
  filing response's `traceresponse` (a new trace, under the default `restart` policy). The filing span
  carried a link to the caller's trace. Approving the proposal as an `erp_admin` person created the
  lead; the approval span carried a link to the filing span; the queued `lead.created` delivery stored
  the approval's span; the receiver got `traceparent` with the approval's trace id, and the exported
  client span was a child of the approval span.
- The edge adapter is a library entry with no deployment here; it is covered by unit tests (a restart
  answers a new trace, `honour` keeps the caller's, a 413 answers `traceresponse`).

Tests: `@crossengin/workflow-runtime-pg` 760; `@crossengin/operate-server` 9,242 (one listener test,
`closeListener`, failed once under load with `ECONNRESET` and passed alone);
`@crossengin/kernel` 1,031; `@crossengin/kernel-pg` 973; `@crossengin/testing` 840;
`@crossengin/tenant-lifecycle-pg` 631. Typecheck clean for each changed package.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Three other per-tenant passes still visit every tenant every minute (automation notices, report schedules, agent runs): 5,091 transactions a minute at 1,000 idle tenants. The outbound-webhook drain (off by default) does the same every 5 seconds. | maintainers | — |
| Job runs do not carry their originating trace. | maintainers | — |
| The timer and activity workers keep running when every definition has been removed. With no due items this costs only their probe calls; an orphaned item whose definition is gone is claimed and released on every poll. | maintainers | — |
| The scheduler's memo is not shared between replicas, so each replica pays one full visit after a restart and on every revalidation. | maintainers | — |
| The edge adapter neither exports spans nor propagates `traceparent` on its outbound calls. | maintainers | — |
| A job handler transaction over `meta.operate_entity_records` still takes about 302 relation locks (ADR-0623). | maintainers | — |

## References

- ADR-0623 (the probe and the reloader), ADR-0603 (trace context), ADR-0611 (per-tenant claims),
  ADR-0500, ADR-0502, ADR-0567, ADR-0582.
- W3C Trace Context; OpenTelemetry span links.
