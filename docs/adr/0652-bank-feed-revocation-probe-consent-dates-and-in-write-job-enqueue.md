# ADR-0652: Bank-feed revocation probe, honest consent dates, and job enqueue inside the write

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-28 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0422, ADR-0616, ADR-0623, ADR-0631, ADR-0632, ADR-0640, ADR-0641 |

## Context

ADR-0641 left four open questions. This record closes the first three. The fourth (`tenant.created`,
the three `deployment.*` events and `ai_architect.session_aborted` have no producer) is an owner
decision about a platform-scope subscriber, and it is left alone here.

1. **A due revocation retry waited for the replica that armed it.** When a disconnect's revocation at
   the provider fails, ADR-0631 records it as pending with a next attempt time, and ADR-0641 armed an
   in-process timer for it. Only the replica that ran the disconnect had that timer. Any other
   replica, and the same replica after a restart, left the retry to the hourly bank-feed job, so a
   bank kept an access grant the company had withdrawn for up to an hour longer than it needed to.

2. **An old Yapily connection read as needing reconsent.** Yapily states two dates: when the consent
   expires and when it must be reconfirmed. Before ADR-0631 the store kept one, and for Yapily that
   one was the reconfirm-by date, stored in `consent_expires_at`. The console computed
   `needsReconsent` from that column, so once the reconfirm-by date passed it told the company the
   consent had ended when it had not. Nothing on the row said whether its expiry had ever been stated
   under the two-date model, so the read could not tell a real expiry from a misfiled one. It stayed
   wrong until the next sync restated the dates, and there was no way to ask sooner.

3. **The entity-event sink enqueued on the pool from inside a write.** `PostgresEntityEventSink.emit`
   runs as a write effect, inside the write's transaction, and called `enqueueJobsForEvent` on the
   pool. That takes a second pooled connection while the write holds the first: ADR-0422's deadlock
   shape. With every pooled connection held by a write, each write waits for a connection none of them
   will release until the connect timeout. It also committed the run whether or not the write
   committed, so a worker could claim a run for a record that rolled back, or before the record it
   names was visible. The sink's tenant-job lookup read the company's served manifest and industry
   pack on the pool too, from the same place, with the same problem.

## Decision

### A due-work probe kind for pending revocations

`meta.ce_tenants_with_due_work` gains a kind, `bank_feed_revocation`: the tenants holding a bank-feed
connection whose revocation is pending and whose next attempt is due
(`revocation_status = 'pending' AND revocation_next_at IS NOT NULL AND revocation_next_at <= GREATEST(p_now, now())`).
The predicate is a superset of the store's claim (`claimRevocation`), and a test reads both and pins
that. The function is still generated from `due-work-probe.ts` and copied byte for byte into
`deploy/postgres/roles/work-probe.sql`.

`BankFeedRevocationSweep` asks the probe every 60 seconds and runs the retry for each tenant it names.
It runs one pass at a time. When the probe cannot be read it reports and **skips the pass** rather than
falling back to every tenant: the hourly job is the backstop, and visiting every tenant every minute on
a database that refused the probe is the cost ADR-0623 removed. It starts only when the boot finds the
probe available (`[workflow]` probe readers line, and `[bank-feeds] revocation sweep: every 60s …`);
otherwise a warning says the retry waits for the timers and the hourly job. The per-process timers stay,
as the task asked: they fire at the exact attempt time on the replica that armed them, and the sweep is
for every other replica. The claim is a conditional update, so a timer and a sweep that race make one
attempt.

### Consent dates that say whether they were stated

`meta.bank_feed_connections` gains `consent_stated_at` (nullable `TIMESTAMPTZ`): when the provider last
stated both consent dates for this row. It is set whenever both dates come from the provider: on
connecting (when the provider reports a reconfirm-by date), on a sync that reads the consent, on the
check below, and on the restatement ADR-0641 added. A row with no value predates that.

The read changes in one place. A connection is shown with `consentExpiryUnconfirmed: true` when it is
active, has a stored expiry, has never had its dates stated, and its provider can be asked for them
(`readConsentState`; today only Yapily). For such a row `needsReconsent` no longer follows from the
stored date alone. The console says the date is unconfirmed (and that it has passed, when it has)
instead of saying the consent ended, hides "Access until", and offers **Check with the bank**. A
provider with one date, or one the deployment no longer configures, is answered from its stored date as
before.

`POST /v1/bank-feeds/connections/{connectionId}/refresh-consent` asks the provider now. A live consent's
two dates are stored and stamped. A consent the provider reports ended, cannot find, or states expired
is ended exactly as a sync ends it (status, reason, notice). A read that fails for any other reason is
refused with the provider error's own code and changes nothing. A provider that cannot be asked is
`409 bank_feed_consent_not_readable`. The route has the other bank-feed routes' guard (the bank-feed
admin role, and the company's own connection).

### Job runs enqueued in the write's own transaction

`enqueueJobsForEventWithin(tx, options)` in `workflow-runtime-pg` plans the runs and inserts them on a
transaction the caller already holds. It opens no transaction and sets no tenant context. It asks the
held transaction which tenant it is scoped to and refuses (`EnqueueTenantMismatch`) unless it is the
event's own, because setting it would re-scope the rest of the caller's write. With nothing to enqueue
it issues no statement.

The sink now takes a **required** `currentTransaction` reader (`AmbientTransactions.current`, as the
audit recorder uses). Inside a transaction it enqueues there, behind a savepoint: a failed enqueue rolls
back to the savepoint and goes to `onError`, so the write goes on as before (the best-effort contract
is unchanged) and a run exists if and only if the write committed. Outside every transaction it
enqueues on the pool as before. Required rather than optional, because an omitted reader is this
defect again.

The sink's job lookup reads the served manifest and industry pack through
`AmbientTransactions.joiningForReads(conn)`: inside a write it joins the write's transaction, wraps
each read in a savepoint, and **always rolls the savepoint back**, so any tenant context or platform
grant the read sets is undone and the write is left exactly as it was. Steps on one transaction run one
at a time, because two concurrent reads would interleave their savepoints on one connection; a call
made from inside a step runs within that step. Outside a transaction it is the pool connection. It is
for reads only, which its name and comment say.

## Alternatives considered

- **Move the revocation retry onto the job queue with its own due time.**
  - **Pros:** one scheduling mechanism.
  - **Cons:** the retry is a provider call with its own backoff and state on the connection row; a job
    run per attempt duplicates that state and adds a second retry counter.
  - **Why not:** the probe answers "which tenants have one due" in one indexed read, which is all the
    sweep needs.

- **Fall back to every tenant when the probe is unreadable.**
  - **Why not:** the hourly job already covers that case, and per-minute visits to every tenant are the
    cost ADR-0623 measured and removed.

- **Rewrite old Yapily rows by a migration** (move `consent_expires_at` to `consent_reconfirm_by`).
  - **Why not:** nothing on the row says which date it holds, and only Yapily stored the reconfirm-by
    date there. A migration would guess. Asking the provider is the only answer that is not a guess,
    so the read says "unconfirmed" until the provider is asked.

- **Treat a null `consent_reconfirm_by` as "never stated".**
  - **Why not:** a two-date provider can legitimately state no reconfirm-by date, so null does not mean
    the dates were never stated. A separate column records that they were.

- **Have the sink set the event's tenant context on the held transaction.**
  - **Why not:** `set_config(…, true)` would stay for the rest of the caller's write and re-scope it.
    The write effect always runs under the event's own tenant, so a mismatch is a bug to refuse.

- **Use `joining` for the job lookup.**
  - **Why not:** its savepoint is released, which keeps any `set_config` the read issued for the rest
    of the write. A read loses nothing by being rolled back.

## Consequences

- **Positive:** a due revocation retry is picked up by any replica within a minute. An old Yapily
  connection is no longer reported as ended, and a person can ask the bank. Entity-event job runs no
  longer take a second connection inside a write and no longer outlive a write that rolled back.
- **Negative:** one more probe read per minute per replica when bank feeds are on (one indexed read).
  A sink constructor without `currentTransaction` no longer compiles; the one caller is updated.
- **Neutral:** the per-process timers and the hourly job still run.
- **Reversibility:** the probe kind and the column are additive. The sink change can be reverted in
  one line, which is how the live comparison below was made.

## Implementation notes

- `packages/workflow-runtime-pg/src/due-work-probe.ts` (`bank_feed_revocation`), regenerated into
  `deploy/postgres/roles/work-probe.sql`. **An existing deployment gets the new kind only when the
  owner re-runs `app-role.sql`** (the compose `app-role` one-shot does this on every `up`).
- `packages/workflow-runtime-pg/src/job-enqueue.ts`: `enqueueJobsForEventWithin`, `EnqueueTenantMismatch`.
- `apps/operate-server/src/entity-events.ts`, `ambient-transaction.ts` (`joiningForReads`),
  `bank-feed-revocation-timers.ts` (`BankFeedRevocationSweep`), `bank-feed-store.ts`,
  `bank-feed-service.ts` (`refreshConsent`), `bank-feed-yapily.ts`, `bank-feed-routes.ts`, `node.ts`.
- `packages/kernel/src/bootstrap/meta-schema.ts`: `consent_stated_at`. A nullable column with no
  default, so `crossengin apply` adds it on a populated table with no manual step. No table or policy
  count changes.
- `apps/operate-web`: the bank feeds page, `lib/bank-feeds.ts`, English and Arabic messages, and the
  refusal catalog entry for `bank_feed_consent_not_readable` (the refusal-codes rule requires it).

## Verification

Unit tests, all passing:

- `workflow-runtime-pg` 779 (new: the held-transaction enqueue inserts without opening a transaction or
  setting context; refuses another, empty or missing scope; asks nothing when no job matches).
- `operate-server` 9,502 in the full run. On the first run three failed: one was a `node.test.ts`
  text pin this change broke and fixed, two were timing tests that passed when rerun alone. Of the new
  tests: `entity-events.test.ts` runs the sink against a
  one-connection pool fake — the old wiring never finishes within 150 ms, the new one issues every
  statement on the write's transaction in order (record insert, savepoint, scope check, job insert,
  release, audit insert); a failed enqueue rolls back to its savepoint and the write continues; a
  mismatched tenant inserts nothing. `ambient-transaction.test.ts` covers `joiningForReads` (plain
  outside a transaction, rollback per step, concurrent steps serialized, nested call joins, a failing
  step does not block the next). `bank-feed-revocation-sweep.test.ts` pins the probe predicate against
  the store's claim and covers the sweep. `bank-feed-service.test.ts` has eight new tests for the
  unconfirmed view and the check.
- `kernel` 1,037, `kernel-pg` 973, `testing` 840 (all workspace rules, including column coverage and
  refusal codes), `tenant-lifecycle-pg` 631, `operate-web` 5,956. Typecheck clean for kernel,
  workflow-runtime-pg, operate-server and operate-web.

Live, on PostgreSQL 16 in compose order (`crossengin apply` 1,175 statements, `app-role.sql`,
`eraser-role.sql`, `document-indexes` 74 of 74), with the API running as `crossengin_app`
(`superuser=f bypassrls=f`) on the shipped compose command plus `--bank-feeds`, and a local stand-in
for Yapily:

- **Consent dates.** A Yapily connection inserted as an old row (active, one stored date, never stated)
  listed with `needsReconsent: false, consentExpiryUnconfirmed: true`. `POST …/refresh-consent` made
  exactly one consent read at the stand-in; the view then showed the expiry and reconfirm-by date as
  stated, `needsReconfirm: true`, and the row's `consent_stated_at` was set. No session: 401; the
  bootstrap api-key: 401; an unknown connection: 404 `bank_feed_connection_unknown`.
- **Revocation sweep.** A pending revocation inserted after boot, so no timer was armed and the hourly
  job had already run: the probe, called as `crossengin_app`, named the tenant while a direct read of
  the table as the same role with no tenant context returned no row. Within about 40 seconds the sweep
  retried it: the stand-in received one `DELETE /consents/…`, the revocation cleared with
  "the provider confirmed the revocation on attempt 2", and the probe then named no tenant.
- **Job enqueue inside the write, raced.** The API ran with `--pg-pool-max 2 --pg-connect-timeout-ms 5000`.
  Eight work orders were completed concurrently (each completion raises `workorder.completed`, which
  enqueues `erp-core-work-order-completion`). With the change: 8 × 200 in 0.21 s and 8 job runs; a
  second race of 32: 32 × 200 in 0.74 s, 32 job runs, no enqueue error and no connect timeout. With the
  sink's reader and the lookup temporarily reverted to the old wiring in the built output (and the build
  restored afterwards): 4 × 500 `write_failed … timeout exceeded when trying to connect` and 4 × 200,
  every request but one taking about 5.2 s, and only 2 job runs for the 4 completions that succeeded.
  The runs themselves failed in the worker with `no_completed_quantity`, which is the job's own business
  rule for a completion with no quantity and is not part of this change.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The sweep interval is fixed at 60 s with no flag. Is that the right default, and does anyone need to change it? | Maintainers | 2027-03-31 |
| A connection stored after ADR-0631 but before this change has a null `consent_stated_at` until its next sync or check. For Yapily it reads as unconfirmed meanwhile, which is honest but noisier than necessary. | Maintainers | 2027-03-31 |
| A job run enqueued inside a write is inserted under the write's tenant context; the sink refuses a mismatch rather than adopting it. No caller produces a mismatch today; if one ever does, the event's jobs are reported and not run. | Maintainers | 2027-03-31 |
| The five unproduced webhook events from ADR-0641 (`tenant.created`, three `deployment.*`, `ai_architect.session_aborted`) are an owner decision and are not touched here. | Owner | 2027-03-31 |
| The bank-feed routes, including the new check, write no audit row; that is the existing pattern for these routes and was not changed. | Maintainers | 2027-03-31 |

## References

- ADR-0422 (the pool deadlock inside a write), ADR-0616 (bank feeds), ADR-0623, ADR-0632, ADR-0640
  (the due-work probe), ADR-0631 (revocation retries and two consent dates), ADR-0641 (the open
  questions closed here).
