# ADR-0650: The hourly sweeps and the track-and-trace drain skip idle tenants, memo revalidation is spread, a scheduled agent with no model is not visited, and the edge adapter exports spans

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-28 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0502, ADR-0543, ADR-0567, ADR-0582, ADR-0595, ADR-0603, ADR-0623, ADR-0632, ADR-0640 |

## Context

ADR-0640 left five open questions about passes that still cost something for tenants with nothing to
do. Measured on the previous build (`0e495be9`) at 1,000 idle tenants, they were these:

1. **Three hourly sweeps visited every tenant.** The report scheduler's retention sweep issued four
   `DELETE`s per tenant per hour (saved deliveries, saved runs, declared deliveries, declared slots):
   4,000 statements an hour at 1,000 tenants, all answering zero rows. The webhook drain's delivery-log
   sweep and the subject-access deadline sweep did the same with their own statements.
2. **The track-and-trace drain (ADR-0543) visited every tenant on its interval**, claiming nothing for
   almost all of them.
3. **The two memos revalidated together.** The job scheduler's next-fire memo (ADR-0632) and the
   declared-report memo (ADR-0640) were both written by the first tick after boot and so both expired
   on one tick, ten minutes later and every ten minutes after. That minute measured **5,487
   transactions** against about 494 either side of it: each tenant's scheduled runs re-inserted with
   `ON CONFLICT DO NOTHING` (6,000 `INSERT` rows), and its served manifest resolved twice per memo.
4. **A scheduled agent that could not start was visited every minute.** With no AI model configured,
   every tenant holding an active agent with a schedule was listed by the `agent_run` probe, and the
   scheduler read its agents and their last runs every minute to be refused `agent_runs_unavailable`
   each time. With 100 such tenants that was about 400 transactions a minute for ever.
5. **The edge adapter exported no spans and put no `traceparent` on its outbound calls**, where the
   Node listener does both (ADR-0603, ADR-0632).

## Decision

**Five new due-work probe kinds, each used by its pass with the existing fall-back.**
`meta.ce_tenants_with_due_work(kind, at)` gains:

- `report_retention` — an expired saved delivery, an expired declared delivery, or an expired declared
  slot that is not running and has no delivery (the three predicates the declared and saved sweeps
  delete by), at `at` = now.
- `report_run_retention` — a finished saved run older than `at` with no delivery; the caller passes
  now − the run retention + one minute.
- `webhook_retention` — a finished delivery (`delivered`, `failed`, `dropped`) older than `at`; the
  caller passes now − the **shortest** retention any event is kept for + one minute, so the probe
  lists every tenant any of the sweep's deletes could reach.
- `subject_access_deadline` — a request not yet answered, or answered after its deadline (the two
  sets the sweep reads).
- `track_trace` — a pending event whose next attempt is due and whose claim, if any, has lapsed.

Each predicate is pinned against the store statement it stands for by a test, so a change to one
without the other fails. As with every kind since ADR-0623, the probe is a superset and never a subset:
the one-minute widening absorbs the probe's clock running ahead of the service's, and a tenant it lists
that turns out to hold nothing costs one visit.

The report scheduler and the subject-access sweep ask the probe **only on a tick where some tenant's
hour has come**, so the 59 ticks of an hour that sweep nobody ask nothing; a tenant the probe does not
list is marked swept for its hour without the `DELETE`s. The webhook sweep and the track-and-trace
drain ask on each pass. A probe that throws or is not installed is reported and answers "every
tenant", which is what each pass did before.

**Revalidation is spread over the window, and a revalidation that changes nothing re-inserts
nothing.** A tenant's **first** memo in this process expires at a point in the window derived from its
id (`revalidationPhase`, FNV-1a to `[0, 1)`); every later memo expires a whole window after the read.
The average rate is unchanged; the spike is gone. Both memos use the one helper
(`nextRevalidationMs`), so they agree about a tenant's phase. The job scheduler's memo now records what
its enqueue ran over (`scheduledJobsKey`: the scheduled, non-deprecated declarations, id-sorted), and a
revalidation that finds the same declarations before their next tick makes no `INSERT` — every run it
would write already exists.

**A scheduled agent that cannot start is not visited.** The agent scheduler checks for a model before
listing tenants; with none it visits nobody and says so once, and again when a model returns. Two
per-agent refusals back the agent off — `agent_inactive` for 10 minutes and `agent_run_daily_limit` for
an hour (`AGENT_RUN_REFUSAL_BACKOFF_MS`, a total map over the refusals, the others `null`) — and a
tenant whose only work is backed off is not visited until the earliest back-off ends. Any change this
process makes to an agent (create, task, status, grants, token) calls `AgentDirectory.forget`, which now
notifies listeners, and the scheduler drops that agent's and tenant's back-off.

**The edge adapter exports spans and propagates `traceparent`.** `buildEdgeFetchHandler` takes
`otlp: {endpoint, headers?, serviceVersion?}` (values, because an edge runtime hands its configuration
over as bindings rather than an environment), `outboundTraceparent` and `fetch`. With `otlp`, each
request's spans are sent when its response has been built, through the runtime's `waitUntil` when it
gives one, so the collector round trip is after the response rather than on its path. `tracedFetch` is
returned for the caller to pass to whatever it injects that calls out: the propagation is installed on a
private holder, never on the host's global `fetch`. `asModuleWorker` passes the execution context
through. `observability` names which of the two modes the handler is in.

## Alternatives considered

- **Exclude a tenant whose agents cannot start from the `agent_run` probe itself.**
  - **Pros:** no state in the process.
  - **Cons:** the probe body cannot know whether this deployment has a model, and a column recording
    "no model" on `meta.agents` would be a fact about the deployment written onto a tenant's row.
  - **Why not:** the scheduler already knows, before it lists anyone. The per-agent back-offs are the
    cases the probe cannot see (the directory's status, the day's run count).
- **Revalidate every tenant at a random offset rather than a derived one.**
  - **Why not:** a derived phase is the same in every replica and every restart, so a test can name it
    and an operator can reason about it; randomness buys nothing here.
- **Read the activation watermark instead of each tenant's served manifest on revalidation.**
  - **Pros:** one statement for all tenants.
  - **Cons:** the memos would then need a second source of invalidation for a pack assignment and for
    an industry-pack lapse, which the served-manifest resolve already covers.
  - **Why not now:** recorded as an open question with its measured cost.
- **Batch edge span exports across requests.** An isolate cannot hold the exporter's timer, and holding
  spans in memory between requests loses them when the isolate is evicted; per request with `waitUntil`
  is the only form that delivers.

## Consequences

- **Positive:** an idle tenant costs the four sweeps and the drain nothing; the ten-minute spike is
  gone; a deployment with scheduled agents and no model stops reading them every minute.
- **Negative:** the agent back-off is per process — a change made through another replica reaches this
  one when the back-off lapses (at most an hour). A late-answered access request keeps its tenant listed
  by the deadline probe for ever, so that tenant is swept hourly, as every tenant was before.
- **Neutral:** the revalidation reads are the same in number, spread instead of bunched.
- **Reversibility:** the probe kinds are additive and each pass falls back to visiting every tenant
  when its kind is absent; reverting the code leaves the new probe body harmless.

## Implementation notes

- Probe body: `packages/workflow-runtime-pg/src/due-work-probe.ts`; `deploy/postgres/roles/work-probe.sql`
  is regenerated from it byte for byte (`work-probe-deploy.test.ts`). An upgraded deployment gets the new
  body when `app-role.sql` runs, as with ADR-0632 and ADR-0640; until then the boot check finds the old
  body and every pass falls back.
- Wiring: `node.ts` sets `dueRetentionTenants` (the union of the two report kinds),
  `IntegrationsDrainScheduler.dueSweepTenants`, `TrackTraceDrainScheduler.dueTenants`, the
  subject-access plan's `dueTenants`, the agent scheduler's `onUnavailable`, and
  `AgentDirectory.onForget` → `AgentRunScheduler.invalidate`. The boot line names every pass that uses
  the probe.
- `IntegrationsService.sweepAll` and `TrackTraceService.drainAll` take an optional `only` set.

### Verified

On PostgreSQL 16 (port 55450), in compose order (`crossengin apply`, 1,175 statements; `app-role.sql`
with the compose environment — `crossengin_app` `NOSUPERUSER NOBYPASSRLS`, owning none of the 190 tables
— which installed the new probe body; `eraser-role.sql`; `document-indexes`, 74 of 74), with the API
connecting as `crossengin_app` and the shipped compose `api` command, 1,000 active tenants with no
records, and 100 of them each holding one active agent with a 15-minute schedule (no AI model
configured). Transactions are `xact_commit + xact_rollback` from `pg_stat_database` per minute;
statements from `pg_stat_statements`. A `GET /v1/accounts` with an API key for a provisioned tenant
answered 200 on both builds.

- **Before** (`0e495be9`), 14 minutes after the boot burst: **492–504 transactions a minute** between
  revalidations and **5,487** in the revalidation minute, **851 a minute** averaged over the window.
  Statements: 6,000 job-run re-inserts and 2,000 each of the two served-manifest reads in the
  revalidation minute; 1,500 agent-run reads and 4,500 agent reads (the 100 agent tenants, every
  minute). In a separate 3-minute boot window, the report retention sweep issued **1,000 of each of its
  four `DELETE`s**.
- **After** (this change), 15 minutes from boot: no minute above 540 after the boot burst, **no
  agent statement at all** (the boot line said `[agents] scheduler: this deployment has no AI model
  configured, so no scheduled run is attempted`), and **no report retention `DELETE`**. Over a later
  quiet 8 minutes (04:02–04:09, after an hourly job fire at 04:00 that both builds make): **100–330 a
  minute, 240 averaged**; the remaining per-tenant statements were the spread revalidation's
  served-manifest reads (2,595 of each in 9 minutes) and no job-run re-insert.
- **Each new probe kind, positive and negative**, called as `crossengin_app`: with an expired saved
  delivery, a delivered saved run 400 days old, a webhook delivery delivered 90 days ago, an unanswered
  access request and a due pending track-and-trace event written by the owner for five different
  tenants, each kind returned exactly its tenant; `report_run_retention` at 500 days and
  `webhook_retention` at 120 days returned nothing.
- **The passes acting on them**, with `--subject-access-role erp_admin --integrations --track-trace`
  added: at boot the report retention sweep issued its four `DELETE`s for exactly the two seeded tenants
  (2 calls each, both rows removed), the subject-access sweep read one tenant, and the track-and-trace
  drain claimed the one due event (one attempt recorded, the tenant having no connection). The webhook
  sweep runs hourly from its interval, not at boot, so its use of the probe was verified by unit tests
  only.

Tests: `@crossengin/workflow-runtime-pg` 776, `@crossengin/testing` 840, `@crossengin/operate-server`
9,501. Typecheck clean for both changed packages.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Each revalidation still resolves the tenant's served manifest (two reads per memo), about 250–290 transactions a minute at 1,000 tenants, now spread. The activation watermark could replace the per-tenant read if pack assignments and lapses were folded into it. | maintainers | — |
| The gateway's idempotency-record reaper issues one `DELETE` per tenant per hour (1,000 at 1,000 tenants in the boot window), outside ADR-0640's list; it would want a probe kind of its own. | maintainers | — |
| The agent back-off and the memos are per process: a change through another replica is seen when the back-off or the memo lapses. | maintainers | — |
| A late-answered access request keeps its tenant listed by `subject_access_deadline` for ever, because the sweep reports late answers too; a tenant with one is swept hourly as before. | maintainers | — |
| An edge isolate without `waitUntil` starts the export and does not await it, so a frozen isolate loses the spans. | maintainers | — |

## References

- ADR-0623, ADR-0632, ADR-0640 (the due-work probe and its kinds).
- ADR-0543 (track and trace), ADR-0567 (webhooks), ADR-0582 (report schedules), ADR-0595 (subject access
  requests), ADR-0502 (agent runs), ADR-0603 (tracing).
