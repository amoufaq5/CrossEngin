# ADR-0623: Idle tenants cost the workflow workers nothing, a published definition is seen without a restart, and background passes are traced

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-25 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | CrossEngin maintainers |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0389, ADR-0423, ADR-0469, ADR-0534, ADR-0554, ADR-0597, ADR-0603, ADR-0611 |

## Context

ADR-0603 (trace context) and ADR-0611 (the workflow engine reads under its tenant) left these open:

1. **Lock-table pressure at 2,000 tenants.** ADR-0603 saw `out of shared memory` at
   `max_locks_per_transaction` 64. ADR-0611 found the cause (one job-claim transaction holding an
   advisory lock per company and limited job) and moved the claim to one transaction per tenant. It
   left the question of whether the compose should raise `max_locks_per_transaction`, because one
   job-handler transaction reading `meta.operate_entity_records` held 280 relation locks.
2. **Every poll visits every tenant.** Since ADR-0611 each of the three workers (job, timer,
   activity) runs about four statements per tenant per poll, whether or not the tenant has work. The
   app role cannot read across tenants (row-level security answers zero rows), so a cheap "who has
   work" query was not available to it.
3. **Workflow definitions are read once at boot.** A definition published later is not seen until a
   restart.
4. **Tracing.** Background passes opened no trace of their own. There was no switch to stop sending
   `traceparent` to third-party APIs. An incoming `traceparent` was trusted as given, so a caller
   could choose the trace id and the sampled flag.
5. **The instance-id cache was not keyed by tenant.** An id cached by one tenant's lookup was reused
   by another tenant's lookup without asking the database.

## Decision

**1. No change to `max_locks_per_transaction`.** Measured on PG 16 with the server's default 64 and
100 connections, the lock table has far more room than 64 × 100 suggests. Postgres places lock
entries in spare shared memory, so the nominal figure is not the limit. 80 concurrent sessions, each
holding a transaction open over `meta.operate_entity_records` (301 indexes, about 302 relation locks
each), held 24,242 locks with no error. The compose `db` service is left as it is, and this ADR is
where the measured reason lives. The failure ADR-0603 saw was one transaction accumulating locks for
every tenant, which ADR-0611 removed; nothing now grows with the number of tenants inside one
transaction.

**2. A due-work probe, owned by the catalog owner.** `meta.ce_tenants_with_due_work(kind, now)` is a
`SECURITY DEFINER` plpgsql function. It runs as the owner, so row-level security does not confine
it, and it returns only tenant ids: those holding a job, timer or activity row that the claim for
that kind could take. Its predicates are the claim predicates copied, and a test pins them against
the claim SQL, so the probe answers a superset of what the claim will find. The rules it follows:

- `search_path` is pinned to `pg_catalog, pg_temp`, and every name in the body is schema-qualified.
- `EXECUTE` is revoked from `PUBLIC` and granted to the app role only (`app-role.sql`).
- It returns ids and nothing else. The app role can already list every tenant id (`meta.tenants` has
  no row-level security). What it learns in addition is one bit per tenant: whether work is due.
- An unknown kind raises (`22023`).
- The worker still claims each tenant in that tenant's own transaction under its own context, as
  ADR-0611 decided. The probe only decides which tenants to visit.

The function is created by `deploy/postgres/roles/work-probe.sql`, which `app-role.sql` includes on
every `up`. That file is generated from the `WORK_PROBE_FUNCTIONS_SQL` constant and a test asserts
the two are byte-identical. At boot the server asks Postgres whether the function exists, whether
the app role may execute it, and whether its body is the one this binary expects. Unless all three
hold, the workers visit every tenant as before, and a boot line says why. A probe that fails during
a poll falls back to every tenant for that poll and is logged.

Rotation between polls is by tenant id (`startAfter`) instead of by list position, because the list
of tenants with work changes from poll to poll.

**3. Definitions published after boot are reloaded.** `WorkflowDefinitionReloader` polls every
`--workflow-definition-reload-ms` (default 60,000; `0` turns it off; otherwise 1,000 to 86,400,000).
A second owner function, `meta.ce_workflow_definition_fingerprints()`, returns one SHA-256 digest per
definition scope over `definition_id:status:version`. The reloader re-reads only the scopes whose
digest changed. It follows the same rules as the probe (owner-run, pinned `search_path`, execute
granted to the app role only). What it discloses to the app role is that some tenant's definition set
changed, never a definition's content; the definitions themselves are still read under each tenant's
own context. Without that function it re-reads every scope. It adds or replaces entries in the
engine's map in place, and never removes one, because removing a definition the engine is driving
would strand its running instances. The workers that refused to start at boot because no definition
existed still need a restart; the boot line says so.

**4. Tracing.**

- **Incoming `traceparent`: restart by default.** A request carrying one starts a new trace, and the
  caller's trace is recorded as an OTLP span link. The reason: an honoured header lets any caller
  choose the trace id (and so write into or collide with traces in the collector, and steer log
  correlation) and choose the sampled flag (and so make the deployment export spans it would not
  otherwise export). `--incoming-traceparent honour` joins the caller's trace. That is right only
  behind an edge that sets or checks the header, and the boot line says so.
- **Outbound `traceparent`: `--outbound-traceparent send|omit`.** `omit` stops the header going to
  third-party APIs. The outbound span is still recorded.
- **Background passes open their own trace.** The notification drain, the job scheduler, the three
  worker polls and the definition reload each run inside an internal root span
  `background.<pass>`. A pass is recorded only when it did work (or threw), so an idle poll every
  second does not flood the collector.

**5. The instance-id cache is keyed by tenant.** The key is `(scope, instanceId)`. A resolver bound to
a tenant, or running inside that tenant's ambient scope, reads and writes only that tenant's entries.
An invalidation removes the id under every scope.

## Alternatives considered

- **Raise `max_locks_per_transaction` to 256 in the compose.**
  - **Pros:** headroom on paper.
  - **Cons:** costs shared memory on every deployment for a failure the measurement did not
    reproduce.
  - **Why not:** 80 concurrent sessions of the heaviest transaction measured held 24,242 locks at the
    default 64 with no error. A setting changed without a failure to point to is a guess.
- **A platform read arm on the queue tables for the probe.**
  - **Why not:** ADR-0389 showed a platform arm requiring `tenant_id IS NULL` admits no row on these
    tables (the column is `NOT NULL`). A broader arm would let the app role read every tenant's queue
    rows, not just learn which tenants have work.
- **A "has work" flag column on `meta.tenants`, kept by triggers.**
  - **Why not:** a write path that every enqueue, claim, fire and completion must keep correct, for a
    question a function can answer from the rows themselves.
- **Honour `traceparent` by default, and restart only for unauthenticated requests.**
  - **Why not:** an authenticated caller can choose the trace id and the sampled flag just as easily,
    and the gateway decides who the caller is after the trace has started.
- **Reload definitions by listening on `NOTIFY`.**
  - **Why not:** it needs a dedicated connection held open per process, and a missed notification
    while disconnected is lost. A fingerprint poll costs one statement and catches up after any gap.

## Consequences

- **Positive:** an idle tenant costs the three workers nothing. Measured with 2,000 tenants and the
  three workers running: about 37,000 commits a minute before, about 190 after (one probe statement
  per worker per second). A definition published after boot is running within one reload interval.
  Background work shows up as one trace per pass. A caller cannot choose a trace id.
- **Negative:** two more owner-owned functions that must match the binary; a stale body makes the
  workers fall back to visiting every tenant (said at boot). Deployments that relied on joining the
  caller's trace must now pass `--incoming-traceparent honour`.
- **Neutral:** the notification drain and the scheduler still walk every tenant. The probe covers
  the three workflow workers only.
- **Reversibility:** easy. Dropping the functions makes the workers visit every tenant again.
  `--workflow-definition-reload-ms 0` restores read-once. `--incoming-traceparent honour` restores the
  old trace behaviour.

## Implementation notes

- `packages/workflow-runtime-pg`: `due-work-probe.ts` (the function SQL, the predicates, the boot
  probe, `dueWorkTenantSource`, `readDefinitionFingerprints`), `definition-reloader.ts`,
  `per-tenant-claim.ts` (`startAfter`, `lastVisitedTenant`, `ClaimTenantSource`), the three claimers
  accept a `tenantSource`, and `id-mapping.ts` keys the instance cache by scope.
- `packages/workflow-worker`: the three workers accept an optional `aroundPoll`, which wraps each
  loop poll. A direct `runOnce()` is not wrapped.
- `apps/operate-server`: `trace-context.ts` (the two policies, `runBackgroundPass`,
  `backgroundPass`), `otlp-exporter.ts` (span links), `serve-tracing.ts` (boot lines),
  `workflow-workers.ts` (`claimTenantSource`, `aroundPoll`, `WORKER_POLL_PASS`), `scheduler.ts` and
  `delivery-scheduler.ts` (`aroundPass`), `cli.ts` (three flags), `node.ts` (wiring), and
  `tenant-jobs.ts` (the confined-claim boot line no longer says "one transaction per poll").
- `deploy/postgres/roles/work-probe.sql` is generated; regenerate it from `WORK_PROBE_FUNCTIONS_SQL`
  when the SQL changes. `work-probe-deploy.test.ts` fails otherwise.
- `readDefinitionFingerprints` is declared to the twelfth workspace rule as `page_is_indivisible`:
  the digest set is compared as a whole, and a throw is caught by the reloader, which keeps its
  digests and asks again next time.
- The probe is used only when `--schema` is unset or `meta`.

## Verification

Live on PG 16, cluster set up in compose order (`crossengin apply`: 1,145 statements; `app-role.sql`
creating both functions and granting `crossengin_app`; `document-indexes` 74 of 74), API connected
as `crossengin_app` on `--store pg`, 2,000 tenants seeded:

- **Functions:** owned by the catalog owner, `prosecdef` true, executable by `crossengin_app`. The
  boot line read "the workers visit only tenants with due work (one statement per poll); definition
  changes are detected in one statement".
- **Lock counts, shipped compose command, 150 s with a backlog of 7,530 due runs across 2,000
  tenants:** functions dropped (every tenant visited): peak 655 locks, 588 not fast-path, 286 in one
  backend; functions present: 631 / 572 / 286. No `out of shared memory` in either run. The 286 is a
  job handler's transaction over `meta.operate_entity_records`, not anything that grows with tenants.
- **Lock capacity at the default 64:** 30 and then 80 concurrent sessions as `crossengin_app`, each
  holding a transaction over `meta.operate_entity_records`, held 9,092 and 24,242 locks with no error.
- **Idle cost, workers only, 2,000 tenants, one definition loaded:** 37,331 commits a minute with the
  functions dropped. With them present, a settled 20-second sample read 62 commits (about 186 a
  minute), and `pg_stat_activity` showed only the probe statement.
- **Idle-tenant probe as `crossengin_app`:** `ce_tenants_with_due_work('job', now())` returned no
  tenant; after inserting one due run for one tenant it returned exactly that tenant; asked for an
  earlier `now` it returned none; an unknown kind raised. The same role reading `meta.job_runs`
  directly with no tenant context still read 0 rows.
- **Definition published after boot:** a definition published as `crossengin_app` while the server
  ran was in the engine's map at the next reload ("definitions reloaded (fingerprint): 1 added, 0
  replaced, 2 in the map"). Repeated with `--workflow-definition-reload-ms 5000` for a second tenant:
  added within one interval.
- **HTTP:** `/health` answered 200. With a `traceparent` and the default policy the `traceresponse`
  carried a new trace id; with `--incoming-traceparent honour` it carried the caller's trace id.

Tests: `@crossengin/workflow-runtime-pg` 752, `@crossengin/workflow-worker` 72,
`@crossengin/operate-server` 9,076, `@crossengin/testing` 840, all passing; typecheck clean for all
four.

Not verified live: outbound `omit` against a real third party (unit-tested), span export to a real
collector, the timer and activity probe kinds with real due rows, and a real `docker compose up`.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The notification drain and the job scheduler still walk every tenant each pass; idle cost with the shipped compose command was about 30,500 commits a minute with the probe against 35,100 without. A due-work signal for those two would need its own owner function. | maintainers | — |
| The timer and activity workers refuse to start at boot when no definition exists, and a definition published later does not start them without a restart. | maintainers | — |
| The reloader never removes a definition. A definition deleted from the table stays in the map until restart. | maintainers | — |
| The first idle sample after switching to the probe read 2,670 commits a minute, against a settled 186. The difference was not explained; it may be the end of the earlier backlog. | maintainers | — |
| Trace context still does not reach queued work (agent proposals approved later, webhook deliveries). | maintainers | — |
| The edge (Fetch/Workers) adapter is unchanged: it neither honours nor answers `traceparent`. | maintainers | — |
| A job handler transaction over `meta.operate_entity_records` takes about 302 relation locks because that table carries one index per declared unique field. This is bounded but large; fewer indexes would lower it. | maintainers | — |

## References

- ADR-0603 (trace context), ADR-0611 (per-tenant claims), ADR-0389 (why a platform arm admits no
  queue row), ADR-0423 and ADR-0534 (the unique indexes on `meta.operate_entity_records`).
- W3C Trace Context; OpenTelemetry span links.
- PostgreSQL documentation: `max_locks_per_transaction`, `SECURITY DEFINER` functions and
  `search_path`.
