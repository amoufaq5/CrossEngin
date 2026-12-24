# ADR-0611: The workflow engine reads under its tenant, a job run has a due time, and a claim's locks end with each company

| | |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Deciders** | CrossEngin maintainers |
| **Supersedes** | — |
| **Superseded by** | — |
| **Related** | ADR-0331, ADR-0333, ADR-0337, ADR-0355, ADR-0363, ADR-0389, ADR-0424, ADR-0440, ADR-0469, ADR-0554, ADR-0603 |

## Context

Three things were wrong, and the first two were on the register.

**The workflow engine could not see its own rows as the shipped role (register P2.10).** Since
ADR-0424 the API connects as `crossengin_app`, which row security confines. Every workflow table
carries only a tenant-isolation policy, so a read with no `app.current_tenant_id` set sees no rows,
with no error. The append path had been scoped (ADR-0389), and release and renew already carried the
tenant (ADR-0440), so the register's "release and renew take no tenant" was out of date. What was
still unscoped:

- the timer and activity claims, which read every tenant's queue at once and so claimed nothing;
- the engine's reads by instance id (the instance-id lookup, the event log's reads by instance, the
  latest sequence, the event count), so a worker that had claimed a timer could not load the
  instance it belonged to;
- the boot-time load of workflow definitions, which saw only platform-wide rows, so every
  tenant-scoped instance had no definition;
- the signal de-duplicator's lookup, which answered "never seen" for a key it had, so a retried
  webhook could be delivered twice;
- and the cancellation route, which read the instance before cancelling it, and answered "no such
  instance" for every instance.

Measured live as `crossengin_app` before the change: an unscoped `SELECT count(*)` over
`meta.workflow_timers` and `meta.workflow_events` answered 0 and 0 while the tenant held 1 timer and
10 events. The workflow replayer also had no runner: `operate-server replay` declared a `workflow`
arm and served it with nothing.

**`started_at` held a job run's due time (register P3.5).** `meta.job_runs` had no due column, so
the producers wrote the instant a run becomes claimable into `started_at`, the claim ordered and
filtered on it, and a retry pushed it into the future for backoff. Nothing recorded when a handler
actually began. ADR-0355 declared the column overloaded rather than fixing it.

**A job claim's locks grew with the number of companies.** ADR-0603 saw `out of shared memory`
(`max_locks_per_transaction` 64) from the notification drain, the per-tenant job claim and the
scheduler in the first minute after 2,000 tenants appeared, and did not measure the cause. The
per-tenant job claim visited every company in **one** transaction with a savepoint per company
(ADR-0469), and each company's claim limits take a transaction-scoped advisory try-lock per limited
job (ADR-0554). A transaction-scoped lock is released only at commit, so one poll held every
company's locks at once. Measured live with the 14 limited jobs the shipped manifest declares: the
old shape failed `out of shared memory` after 920 of 2,000 companies, holding 12,768 advisory locks
in one backend. The lock table is shared, so the drain and the scheduler failed beside it.

## Decision

**Each claim visits each company in its own transaction, under that company's context.**
`claimAcrossTenants` (new, `packages/workflow-runtime-pg/src/per-tenant-claim.ts`) is the one
mechanism for jobs, timers and activities: it lists every tenant that is not `deleted`, opens one
transaction per tenant with that tenant's context set, claims up to its share, and reports a tenant
whose visit failed through a required callback while it goes on to the others. A company's advisory
locks are now released at that company's commit, so a poll holds at most one company's worth,
whatever the tenant count. The limits stay sound: the lock is held from the try-lock through the
claim that counts against it, which is still one transaction. The timer and activity claims gained a
`tenantId` predicate and `claimDueTimersPerTenant` / `claimDueActivitiesPerTenant`; their worker
builders take the tenant list each poll and require the failure callback.

**The engine reads under the tenant of the work it is doing.** The engine's reads take only an
instance id, so the scope is ambient: `runInWorkflowTenant(tenantId, fn)` sets it for the duration
of `fn` (an `AsyncLocalStorage`), and `readInWorkflowTenant` wraps a read in that tenant's context
when one is set. The timer and activity processors run the engine inside the claimed row's tenant;
the cancellation route runs it inside the credential's tenant (a required `inTenant` on its
context); the append path, whose connection is already a transaction, opts out so it never nests one.
With no scope set the reads behave as before, so an owner connection is unaffected. The signal
de-duplicator reads under the key's own tenant, and the boot load of definitions reads once per
tenant plus once for platform-wide rows and merges by id.

**`operate-server replay` serves `workflow` per tenant.** `WorkflowReplayer.verifyTenant` lists the
tenant's instances under its context and verifies each inside a read-only repeatable-read snapshot
with the context set. It answers `complete: false` when the listing was cut at its limit, and
`describeVerifyReport` names each drift by kind, instance and field name, never a stored value. The
detector only: the repairing half stays unreachable (ADR-0337). The `pg-unreachable-stores`
declaration for `WorkflowReplayer` went `overtaken` and is deleted.

**`meta.job_runs.due_at` is the due time and `started_at` is when the handler began.** `due_at`
(`TIMESTAMPTZ NOT NULL DEFAULT now()`) is what the producers write, what the claim filters and orders
on, what `idx_job_runs_due` indexes (now `(status, due_at)`), and what a retry moves for backoff.
`started_at` is nullable with no default, and the engine stamps it, fenced by the claim, in its own
short transaction immediately before the handler runs; a stamp that matches no row means the lease
was lost, and the handler does not run. A retry stamps it again, so it is the start of the most
recent attempt. Operational retention keys on `due_at`. The `column_overloaded` kind in
`pg-binding-names.ts` had this column as its one member, so the kind and its `overload_uncommented`
check are deleted (ADR-0375: a judgement with no case left is not a judgement).

**The reconciler can fill a new column from an existing one.** `ColumnDefinition.backfillFrom`
names the column a new one is filled from. On a populated table `planSchemaReconciliation` plans one
guarded `add_column_with_backfill` step: a confinement assertion, an `ACCESS EXCLUSIVE` lock, add the
column nullable, copy, then set the default and `NOT NULL`. It refuses a source that is undeclared,
the column itself, added in the same plan, of a different type, or nullable in the live table when
the target is `NOT NULL`, reporting `column_backfill_source_invalid` with the SQL. A session row
security confines gets the step reported rather than planned, since its copy would fill only the rows
it can see. On an empty table it is an ordinary add. The emitter ignores the field, so a fresh
database is unchanged.

## Alternatives considered

- **A platform claim arm on the workflow and job tables.**
  - **Pros:** one cross-tenant query per poll.
  - **Cons:** every one of these tables has a `NOT NULL` `tenant_id`, so ADR-0332's
    `tenant_id IS NULL` arm admits no row (ADR-0389 proved it live), and an arm on a bare setting is a
    cross-tenant read and write route for any session able to call `set_config` (ADR-0409).
  - **Why not:** it cannot be made both sound and useful.

- **Keep one transaction per poll and release each company's advisory locks by hand.**
  - **Pros:** fewer transactions.
  - **Cons:** a transaction-scoped advisory lock cannot be released early; a session-scoped one can,
    but a session lock outlives an error that skips the release, and the savepoint per company already
    takes one subtransaction lock per written company.
  - **Why not:** a transaction per company releases everything at a point Postgres guarantees.

- **Pass the tenant into every engine method.**
  - **Pros:** no ambient state.
  - **Cons:** `WorkflowEngine`'s public methods take an instance id and are shared with the in-process
    runtime and its tests; a tenant parameter on each is a wide contract change for a fact every caller
    already holds at one place.
  - **Why not:** the ambient scope is set at exactly the three places the engine is entered in this
    binary (the two workers and the cancellation route), and an unset scope behaves as before.

- **Rename `started_at` to `due_at` and add a new `started_at`.**
  - **Pros:** no copy.
  - **Cons:** the reconciler cannot rename a column and add one with the old name in the same plan,
    and every pre-upgrade binary still reads and writes `started_at` as the due time.
  - **Why not:** an additive column filled from the old one keeps both readable during an upgrade.

- **A documented manual SQL step for the backfill.**
  - **Pros:** no reconciler change.
  - **Cons:** until an operator ran it, the new binary's claim would read a column that does not exist.
  - **Why not:** the copy is mechanical and provably safe when the source is `NOT NULL`, so `migrate`
    can do it.

## Consequences

- **Positive:** `--workflow-workers` fires timers and runs activities on the shipped role; the
  cancellation route works; the replayer has a runner; a job run says when it was due and when it ran;
  a job claim's lock use no longer grows with the number of companies.
- **Negative:** each worker now issues about four statements per tenant per poll (begin, context,
  claim, commit), for the timer and activity workers as for the job worker since ADR-0469. Measured,
  two pollers over 2,000 tenants took about 10 seconds each per poll. Boot reads workflow definitions
  once per tenant. The backfill step locks `meta.job_runs` for the copy.
- **Neutral:** rows written before the upgrade keep their old `started_at`, which is their due time.
- **Reversibility:** the per-tenant claims and the ambient scope can be reverted freely. `due_at` is a
  catalog column; dropping it again would need the claim to read `started_at` again.

## Implementation notes

Verified live on PostgreSQL 16 in compose order (`crossengin apply`, `app-role.sql`,
`eraser-role.sql`, `document-indexes`), with the API as `crossengin_app` running the shipped compose
`command:` plus `--workflow-defer-activities` (and `--workflow-cancel-role erp_admin` for the
cancellation arm):

- **Migration on a populated table.** The live `meta.job_runs` was put back in its pre-change shape
  (no `due_at`, `started_at NOT NULL DEFAULT now()`, the old index) with 6 rows. `apply --plan`
  answered `add_column_with_backfill job_runs.due_at [guarded]`, `drop_column_default`,
  `drop_column_not_null`, `create_index … [concurrent]`, `replace_index`; `apply --confirm` executed
  5, failed 0; every row's `due_at` equalled its old `started_at`; the re-plan was empty.
- **Workflow workers.** A tenant's definition was published and an instance started as
  `crossengin_app` (timer after 2 seconds, then a deferred `transformation` activity). The API's
  workers logged `timer: claimed 1, done 1` and `activity: claimed 1, done 1`; the instance ended
  `completed` in state `done`, with 10 events from `instance_started` to `instance_completed`. The
  control: as `crossengin_app` with no context the tables answered 0 timers and 0 events, under the
  tenant's context 1 and 10, and under another tenant's context 0.
- **Replay.** `operate-server replay --tenant A --subsystem workflow` answered 1 examined, 0 findings,
  exit 0; after the instance row's status was changed by hand it answered
  `instance_fields [wfi_…]: status`, exit 1; tenant B answered 0 examined.
- **Cancellation.** A second instance (a 3,600-second timer) was cancelled by tenant A's credential:
  200 `cancelled`, its timer cancelled. Tenant B's credential naming the same instance got
  `unknown_instance`.
- **2,000 tenants.** With 14 limited jobs per company, the old one-transaction shape failed
  `out of shared memory` after 920 companies, holding 12,768 advisory locks in one backend. The
  per-tenant claim, two pollers at once over all 2,000, visited every company with no failure and
  never held more than 14 advisory locks in one backend. Across two pollers, a concurrency-1 job never
  had more than one run in flight per company, and a 2-per-minute rate never started more than 2 per
  company in any minute. Two API replicas on the shipped command ran for three minutes against the
  2,000 tenants (the scheduler enqueued about 11,000 runs, both replicas claimed and completed runs):
  no `out of shared memory` in either log or in the server log beyond the deliberate old-shape probe.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The peak lock count per backend in the three-minute run was 280, all relation locks, held by a job handler's transaction reading `meta.operate_entity_records`, which carries one unique index per declared unique field (ADR-0423, ADR-0534). That is bounded per transaction but scales with pool size and replicas: 20 such transactions approach the default shared lock table (64 × 100 connections). Should the compose raise `max_locks_per_transaction`, or should those indexes be fewer? | maintainers | — |
| A worker poll now costs about four statements per tenant for each of the three workers, whether or not the tenant has work. A cheap per-tenant "has due work" signal would avoid visiting idle tenants, but any cross-tenant read is confined to zero rows on this role. | maintainers | — |
| Workflow definitions are read once at boot, per tenant; a definition published later is not seen until restart (unchanged by this ADR). | maintainers | — |
| An instance id cached by one tenant's lookup is reused by another tenant's lookup without asking the database; the reads that follow are scoped, so this answers "not found" later rather than disclosing anything, but the cache is not tenant-keyed. | maintainers | — |

## References

- ADR-0389 (the queue writes and why a platform arm admits no row), ADR-0440 (release and renew
  carry the tenant), ADR-0469 (per-tenant job claim), ADR-0554 (claim limits and their advisory
  try-locks), ADR-0603 (the 2,000-tenant observation), ADR-0355 (the declared overload), ADR-0363
  (the reconciler's guarded steps), ADR-0337 (why the replayer repairs nothing).
