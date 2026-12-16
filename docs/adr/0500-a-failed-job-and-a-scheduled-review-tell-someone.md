# ADR-0500: A failed job and a scheduled review tell someone

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0274, ADR-0309, ADR-0385, ADR-0430, ADR-0440, ADR-0476, ADR-0499 |

## Context

The owner turned on the background jobs (five of `erp-core`'s fourteen run unattended) and asked for
two things to make that safe to leave alone: the unusual-entries review running on a schedule, and a
notice when a job fails.

Both gaps were measured on the running compose stack before designing:

- **A failed job told nobody.** A fulfilled sales order on a tenant with no default payment terms
  failed `payment_terms_unconfigured`; one with no delivered quantity failed `nothing_fulfilled`. In
  each case the order stayed `fulfilled`, nothing was invoiced, and the only record was a row in
  `meta.job_runs`, which no page shows. `deploy/ORACLE.md` said exactly that. The served handlers
  report about twenty distinct refusal codes, and most name a setting or a record a person can fix.
- **The review ran only when somebody opened it.** ADR-0499's rules answer `GET
  /v1/meta/unusual-entries`, and nothing called them otherwise.

## Decision

Both become ordinary in-app notices, on the existing ledger (`meta.notification_dispatches`) and the
existing drain, so they are delivered, counted unread and marked read exactly like a design decision.

1. **A notice carries its own copy in its correlation id.** The ledger stores a hash of a notice's
   variables and no text, by design (ADR-0274). The design and digest notices recover their text by
   joining another record at read time; these have no record to join. So `automation-notices.ts`
   writes a correlation id in a grammar it also parses — `<jobId>:<code>:<runId>` for a failure,
   `<count>:<fingerprint>` for a scan — and the inbox route turns it into `{title, detail, href}`
   (`automationNoticeContent`). Nothing in it identifies a record's contents: a job id, a refusal
   code, a run id, a count and a hash. An id this build cannot parse is shown by its template name
   rather than guessed at.
2. **One notice per failed run, to the tenant's administrators.** `tenant_admins`, the audience
   `--notification-admin-role` governs, because the remedy is almost always a setting. Each refusal
   code a served job reports has a sentence saying what to fix and **whether the work is retried**
   (`JOB_FAILURE_REMEDIES`), because a reader who fixes the setting will otherwise wait for a retry
   that never comes; an unlisted code gets a generic sentence naming the run. A code the grammar
   cannot carry is shown as `unstated`, never as a raw string.
3. **Exactly once, with no cursor.** The idempotency key is `automation.job_failed:<runId>` and the
   dispatch id is derived from it, so the ledger's `UNIQUE (tenant_id, idempotency_key)` makes a
   second sweep a no-op. The source reads `meta.job_runs` under the tenant's own context (it works on
   the confined serving role) and excludes runs whose notice row exists, so a restart, a second
   replica or a backlog larger than one batch all converge. A failure older than a day when first
   seen is not announced.
4. **The scan reads as the job role and tells the reviewers.** `--unusual-entries-scan-hours <n>`
   (1..168) runs the same rules through `buildUnusualEntriesScan`, a `system` principal holding
   `--job-actor-role`, because there is no person to read as. Each holder of an
   `--unusual-entries-role` gets one notice addressed to them (`specific_user`), keyed on the person
   and a fingerprint of which records the findings name, so the same findings tomorrow raise nothing
   and a new finding raises a new notice. The notice carries a count and a link to the Review page,
   never a figure from a record, and says the page shows "the ones your access lets you review",
   because the count is the job role's and a reviewer with narrower grants sees their own share.
5. **A notified role that cannot open its inbox is said at boot.** Found live: the compose notified
   the controller while the inbox was granted to `erp_admin` and `platform_admin`, and the
   controller's inbox answered 403. The compose now grants the controller read state, a deployment
   test pairs the two lists, and the `[automation]` line names any reviewer role, or any
   administrator role the manifest declares, that is notified and not granted the inbox.

The failure notice needs no flag: it follows from a job worker that runs something, a Postgres store
and the notification ledger. The scan needs `--unusual-entries-role` and a Postgres store, refused at
parse otherwise. Without `--notification-drain-ms` both are recorded and never delivered, and the boot
line says so at warning level. The compose passes `--unusual-entries-scan-hours 24`.

Three fences in the tree moved with this, each for its stated reason:

- **The channel survey counts two new producers** (`job_failure`, `unusual_entries_scan`), and is
  printed after the job block rather than before it, because whether the failure producer is mounted
  depends on the job registry, built later; counting it before that is ADR-0413's reassuring answer.
- **The notification-producer census** (ADR-0416) now expects a third `new PostgresNotificationStore`
  in `node.ts` and `automation-notices.ts` as an originating builder writing `in_app`.
- **The twelfth rule** caught the first version of the failed-run reader silently skipping a row it
  could not read. It goes through `kernel-pg`'s `readRows` with a required reporter now: an
  unreadable failure is logged rather than left unannounced in silence.

Lint on `compile.ts` was already one `no-unnecessary-type-assertion` over its recorded suppressions
at the parent commit (checked by linting that commit's file in place); the redundant cast is removed.

## Alternatives considered

- **Store the message text.** It would make the ledger hold tenant content it was designed not to
  hold, and every other notice in the system recovers its text at read time.
- **One notice per scan to `role_in_tenant`.** The audience takes a single role, so two roles would
  mean two dispatches and a person holding both would get two notices for one set of findings. Per
  person, de-duplicated by user id, is one notice per person.
- **Notify the job role's holders of a failure.** The job role is what the work ran *as*; changing
  a tenant's settings is an administrator's act.
- **Remember the last scan in the database.** A restart rescans at once, and the fingerprint makes
  that harmless, so the in-memory clock costs one extra scan per restart and no table.
- **Page someone.** A failed invoice job is a ticket, not an outage; this repo pages only through
  the incident escalators.

## Verified live

On the compose stack (PostgreSQL 16, API as the confined `crossengin_app` role), tenant `acme` with
three people: `ops` (platform_admin + erp_admin), `ctl` (controller) and `rep` (sales_rep).

- First tick after boot: the two failures already in `meta.job_runs` (`payment_terms_unconfigured`,
  `nothing_fulfilled`) each queued one notice; the scan found 1 finding (the duplicate bills) and
  queued 2 notices. The drain delivered all four.
- `GET /v1/meta/notifications`: `ops` saw three notices with readable titles and remedies, links to
  `/admin/settings` and `/review` (none for `nothing_fulfilled`, whose remedy is not on a page); `ctl`
  saw one (after the compose change; before it, 403); `rep` saw none and was notified of nothing.
- The Notifications page rendered each title, its remedy sentence and an Open link.
- A restart with the same data: the scan found the same finding and queued nothing; no failure was
  announced again.
- A sales order fulfilled with nothing delivered while the server ran failed `nothing_fulfilled`, and
  the next tick announced it.
- A third bill duplicating the pair, then a restart: the scan found one finding with a new
  fingerprint (`ecddf84d…` → `ccde6e3e…`) and queued two new notices.
- The first `[automation]` boot line warned that `tenant_admin` was notified and not granted the
  inbox. The CLI defaults the administrators' set to `erp_admin, tenant_admin, platform_admin`
  whatever the pack declares, so the check now covers only the administrator roles the manifest
  declares; the next boot printed no warning.
- The scan notice first read "1 unusual entry to review" while the one finding covered three bills.
  It counts findings now ("Unusual entries: 1 finding to review").

## Open questions

1. **Only the boot manifest names jobs.** A tenant serving its own activated manifest gets its
   failures announced with the job's id where its manifest might name it differently.
2. **No email.** Both notices are `in_app`; a deployment with SES configured still sends no email,
   because nothing produces a non-`in_app` dispatch (register P1.14).
3. **The scan's clock is per process.** Two replicas each scan on their own schedule; the fingerprint
   keeps the notices to one per set, but the reads are doubled.
4. **A dead-lettered run is announced once,** at the dead-letter, not at each failed attempt before
   it; a run that is retried and then succeeds is never announced, which is the intent.
5. **The remedy table is hand-written** against the served handlers' codes. A new code reaches a reader
   as the generic sentence until someone writes its line, which is safe and not helpful.
