# ADR-0640: The other per-tenant passes skip idle tenants, a job run keeps the trace that queued it, and the timer and activity workers stop with their last definition

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0500, ADR-0502, ADR-0567, ADR-0582, ADR-0603, ADR-0620, ADR-0623, ADR-0632 |

## Context

ADR-0623 and ADR-0632 made idle tenants free for the job, timer and activity workers, the
notification drain and the job scheduler. Their measurement left 5,091 transactions a minute at 1,000
idle tenants on the shipped compose command, and named where they came from: three passes that still
read every active tenant every minute. ADR-0632's open questions listed four items for this area:

1. **Three passes and a drain still visit every tenant.** The automation-notice sweep (ADR-0500) reads
   each tenant's failed job runs every minute. The report scheduler (ADR-0582, ADR-0620) reads each
   tenant's saved schedules and asks the declared-schedule runner about each tenant every minute. The
   agent scheduler (ADR-0502) reads each tenant's agents every minute. The outbound-webhook drain
   (ADR-0567, off by default) visits every tenant every 5 seconds.
2. **A job run did not carry the trace that queued it.** A run enqueued by a request (an entity event, a
   person's invoke) or by the scheduler's pass executed later in the job worker's poll span, so in a
   trace viewer the run was not found under the request that caused it.
3. **The timer and activity workers kept running after every definition was removed**, and an item due
   for an instance whose definition the engine did not hold was claimed and released on every poll.
4. **The job scheduler's memo is per process**, so each replica pays a full visit after a restart and on
   every revalidation.

## Decision

**Four more probe kinds.** `meta.ce_tenants_with_due_work(kind, now)` answers `job_failure`,
`report_schedule`, `agent_run` and `webhook_delivery` as well as the four it already answered. Each is
the pass's own read, restated as a predicate and pinned to it by a test that reads both:

- `job_failure`: a run ended `failed` or `dead-lettered` in the last 24 hours with no notice row keyed
  `automation.job_failed:<run id>` — the sweep's look-back and idempotency key.
- `report_schedule`: an enabled saved schedule whose `next_run_at` has come —
  `PostgresReportScheduleStore.due`.
- `agent_run`: an active agent with instructions and a cadence and no run started within that cadence —
  the agent scheduler's own test, over `max(started_at)`.
- `webhook_delivery`: a delivery `pending` or `retrying` whose retry time has come, or `delivering`
  with an expired claim — `claimDue`'s two arms, compared against the later of the caller's clock and
  the database's (the claim compares against `now()`).

Each pass asks once per tick and reads only the tenants listed. **A probe that fails, or is not
installed, falls back to every tenant** for that tick and says so in the log, which is the previous
behaviour; the probe never decides that work exists, only which tenants may have it. The boot line
names every pass that reads the probe.

**The declared report schedules get a memo instead of a probe**, because whether a declared report is
owed is decided by cron expressions in the company's served manifest, which are in no table. After a
visit the scheduler records the earliest instant the tenant's declared schedules may owe something —
the next cron tick, the hour after a slot was found held by another replica, or the next tick when a
live slot was seen with no run — and does not ask again until then or until
`SCHEDULE_REVALIDATE_MS` (10 minutes, the job scheduler's window) has passed. It is forgotten when the
tenant's served manifest changes (the same `tenantJobs.onInvalidated` the job scheduler uses), on any
error, and whenever the tenant's report runner is unavailable. Every case it cannot see answers "the
next tick", so it only removes visits that would have found nothing; a declared slot is still run up to
a day after its tick (`DECLARED_SCHEDULE_LOOKBACK_MS`), so a memo can delay a slot by at most the
revalidation window and never lose one. Only the scheduling visit changed; the declared runner and its
delivery code (`report-declared-schedule.ts`) are untouched.

**A job run stores and continues the trace that queued it.** `meta.job_runs.origin_traceparent` (TEXT,
nullable, CHECK on the W3C `traceparent` shape) is written by every producer — the entity-event sink,
the invoke route, the scheduler and the resync route's run-now — from the request's or pass's current
trace, and read back by the job claim. The job worker runs each claimed run inside
`RequestTracing.runQueuedWork("job_run", …)`: a `background.job_run` span whose parent is the stored
span, keeping its sampled flag, with a link to the poll that claimed it. A row with no usable value (a
run enqueued outside any trace, or before the column existed) runs in the poll's context, as before. A
value that is not a well-formed `traceparent` is stored as NULL rather than refused, since the trace is
a diagnostic and must never stop a run being queued.

**The timer and activity workers stop with the last definition and start again on publish.** When a
reload pass leaves the engine's definition map empty, `definitionsRemoved()` stops and unmounts both
workers and restores their `no_definitions` refusals; the next pass that finds a definition mounts fresh
ones (ADR-0632's `definitionsLoaded`). Separately, **every timer and activity claim is limited to items
whose instance's definition the engine holds**: the claim's due CTE carries
`EXISTS (… workflow_instances JOIN workflow_definitions … definition_id = ANY(held ids))`.

**The orphaned item.** A due item whose definition has been deleted cannot exist in the database:
`workflow_instances.definition_id` references `workflow_definitions(id)` `ON DELETE RESTRICT`, so a
definition with a live instance cannot be deleted. What can happen is narrower: the row exists and this
process does not hold it — it was published after the last reload, or the reload could not read it (the
reloader already names such a row). For those the decision is to **leave the item unclaimed**, so it
stays due and is claimed by the first poll after the definition loads. Dead-lettering or cancelling it
was rejected: both would destroy schedulable work because of a condition in the reader, which the next
reload may clear.

**The scheduler's memo is not shared between replicas.** The memo is a cache of cron evaluation done in
this binary over the served manifest; sharing it needs a table every replica reads and writes on every
tick, or a lease deciding which replica visits which tenant. Without sharing, each replica revalidates
every tenant once per window (10 minutes) and once after a restart. Measured at 1,000 tenants, one
revalidation of both memos costs about 5,000 transactions (the job scheduler re-inserting each tenant's
current scheduled runs with `ON CONFLICT DO NOTHING`, and two served-manifest resolutions per tenant),
about 450 a minute averaged over the window, per replica. That is real but bounded, and a shared memo
would trade it for a write on every tick by every replica plus a coordination protocol to get wrong, so
it stays per process and the cost is recorded as an open question (spreading revalidation over the
window, and skipping the re-insert, would each lower it without sharing anything).

## Alternatives considered

- **A probe kind for declared report schedules.** Not possible: the schedules are cron expressions in
  the served manifest, not rows. The memo is the job scheduler's answer to the same problem (ADR-0632).
- **Dead-letter an item whose definition is not held.** Rejected above: it destroys work over a reader
  condition. Leaving it due is free, because the claim never takes it.
- **Refuse a malformed `traceparent` at enqueue.** Rejected: a queued run must not fail for a
  diagnostic. Storing NULL loses only the link.
- **Share the scheduler memo through a table.** Rejected above on cost; the measured remainder is small.
- **Reuse `runBackgroundPass` for job runs.** Rejected: a background pass starts a new trace and links
  to its cause, while a queued run is a continuation of its cause and belongs under it as a child.

## Consequences

- **Positive:** at 1,000 idle tenants the shipped compose command's database load between
  revalidations falls from 5,091 to 94 transactions a minute. With `--integrations` it falls from
  17,095 to 573 averaged over 11 minutes that include one revalidation of both memos. A job run appears
  under the request or scheduler pass that queued it. With no definitions the timer and activity
  workers cost nothing.
- **Negative:** four more predicates restated from the passes' SQL; a test pins each against its pass,
  but a change to a pass's query must change the probe too. A deployment that has not re-run
  `app-role.sql` keeps the old probe body, which the boot check rejects, so it falls back to visiting
  every tenant for every probe kind until it does.
- **Neutral:** `meta.job_runs` gains one nullable column; the upgrade plan adds it with its CHECK on a
  populated table in one statement.
- **Reversibility:** each pass keeps its previous behaviour when its probe option is not passed; the
  column is nullable and read only for tracing.

## Implementation notes

- Probe: `packages/workflow-runtime-pg/src/due-work-probe.ts` (`DUE_WORK_KINDS`, `DUE_WORK_PREDICATES`,
  `JOB_FAILURE_LOOKBACK_HOURS`, `JOB_FAILURE_NOTICE_KEY_PREFIX`), generated into
  `deploy/postgres/roles/work-probe.sql`, which `app-role.sql` runs as the owner. **Re-run
  `app-role.sql` (the compose `app-role` service does on every `up`) after upgrading.**
- Readers: `dueTenantSource` and `dueTenantSet` in `apps/operate-server/src/notification-due-work.ts`;
  `AutomationNoticeScheduler.dueFailureTenants`; `ReportScheduleScheduler.dueSavedTenants`,
  `declaredRevalidateMs`, `invalidate`, `nextDeclaredVisitMs`; `AgentRunScheduler`'s tenant source;
  `IntegrationsDrainScheduler.dueTenants`. The hourly sweeps are unchanged.
- Trace: `meta.job_runs.origin_traceparent`; `originTraceparent` on the four enqueue functions and on
  `ClaimedJob`; `RequestTracing.runQueuedWork`; `WorkflowWorkerSupervisorInput.aroundJob`.
- Workers: `heldDefinitionIds` on the timer and activity claimers;
  `WorkflowWorkerSupervisor.definitionsRemoved`, called by the reloader when a pass leaves no definition.

### Verified

On PostgreSQL 16 (port 55457), in compose order (`crossengin apply`; `app-role.sql` and
`eraser-role.sql` with the compose environment; `document-indexes --pack erp-core`), with the API
connecting as `crossengin_app` (`NOSUPERUSER NOBYPASSRLS`, owning none of the 161 tables it may write)
and the shipped compose `api` command, and 1,000 active tenants with no records. Transactions are
`xact_commit + xact_rollback` from `pg_stat_database`, counted after the boot burst (the scheduler's
backlog of 6,000 runs and the boot-time unusual-entries scan of all 1,000 tenants) had finished.

- **Before** (the previous build, `fc160d25`, with its own catalog and probe body): **5,091
  transactions a minute** over 3 minutes, matching ADR-0632's figure; with `--integrations` and a
  `WEBHOOK_SECRET`, **17,095 a minute** (the drain visits 1,000 tenants every 5 seconds).
- **Upgrade:** this build's `crossengin apply` planned and executed one statement on the populated
  `meta.job_runs` (the new column with its CHECK), and the re-plan was empty; `app-role.sql` re-run
  installed the new probe body, and the boot line named every reader (six with `--integrations`).
- **After**, between revalidations: **94 a minute** over 3 minutes. A statement sample showed no
  per-tenant statement at all: 201 probe calls, 24 tenant-list reads and 23 tenant-context settings
  over 3 minutes.
- **After** with `--integrations`, over 11 minutes (04:01–04:12) spanning one revalidation: **573 a
  minute**. Of the statements in that window, 6,000 were the job scheduler's revalidation re-inserting
  each tenant's current scheduled runs (`ON CONFLICT DO NOTHING`), 2,000 each were served-manifest
  reads (`meta.operate_tenant_manifests` and `meta.tenant_industry_packs`), and 868 were probe calls;
  no statement read `meta.job_runs` for failures, `meta.saved_report_schedules`, `meta.agents` or
  `meta.webhook_deliveries` per tenant.
- **Each probe kind, positive and negative.** With one failed job run, one due saved schedule, one
  scheduled agent and one pending webhook delivery written by the owner for one tenant, the probe
  called as `crossengin_app` returned exactly that tenant for each kind (the `webhook_delivery` kind
  was asked before its row was written too, and returned nothing). Within one tick each pass acted
  on it alone: the automation sweep logged `job run … failed → 1 notice(s) queued` and the
  `job_failure` probe then returned nothing; the webhook drain dropped the delivery (`the endpoint
  was removed`) and the `webhook_delivery` probe returned nothing; the agent scheduler
  visited the tenant (`not started: agent_runs_unavailable`, there being no AI provider); the report
  scheduler advanced the schedule (`last_run_at` set, `next_run_at` the next 08:00) and the
  `report_schedule` probe returned nothing.
- **Trace continuation**, with `--otlp-endpoint` to a local collector: at 04:23 the scheduler enqueued
  1,000 `erp-core-activity-due-reminder` runs, all carrying one `origin_traceparent`, which named a
  `background.job_schedule` span. The collector received 1,000 `background.job_run` spans in that
  trace, each with that span as its parent and a link to the `background.job_poll` span that claimed
  it. A request with `x-api-key` for a provisioned tenant answered 200 (`GET /v1/accounts`) as the
  positive control.
- **Workers and definitions:** with no definition at boot the timer and activity workers were refused
  (`no_definitions`). Publishing one as `crossengin_app` started the timer worker on the next reload;
  deleting the row led the next reload to log `0 in the map` and `timer worker(s) stopped: every
  definition has been removed`; publishing again started it again. The held-definition claim filter
  was verified by unit tests only, because a published definition is held within one reload.

Tests: `@crossengin/workflow-runtime-pg` 768, `@crossengin/kernel` 1,035,
`@crossengin/kernel-pg` 973, `@crossengin/workflow-worker` 72, `@crossengin/testing` 840,
`@crossengin/tenant-lifecycle-pg` 631, `@crossengin/operate-server` 9,377 (one timing test in
`auth-token-route.test.ts` failed once under the full run's load and passes alone). Typecheck clean
for each changed package.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Three hourly sweeps still visit every tenant: the report-run retention sweep, the webhook-delivery retention sweep and the subject-access deadline sweep, about 17 transactions a minute each at 1,000 tenants, averaged. | maintainers | — |
| The track-and-trace drain (ADR-0543, off by default) still visits every tenant on its interval. | maintainers | — |
| Every 10 minutes the two memos revalidate together: about 5,000 transactions per 1,000 tenants per replica (each tenant's scheduled runs re-inserted with `ON CONFLICT DO NOTHING`, and its served manifest resolved twice), averaging about 450 a minute. Spreading revalidation over the window, or skipping the re-insert when nothing is due, would lower it. | maintainers | — |
| A tenant with a scheduled agent that cannot start (no AI provider) stays listed by the `agent_run` probe and is visited every minute, as before; the probe cannot see why a run did not start. | maintainers | — |
| The edge adapter neither exports spans nor propagates `traceparent` on its outbound calls (ADR-0632). | maintainers | — |

## References

- ADR-0623, ADR-0632 (the probe and the scheduler memo), ADR-0603 (tracing), ADR-0500, ADR-0502,
  ADR-0567, ADR-0582, ADR-0620.
- W3C Trace Context.
