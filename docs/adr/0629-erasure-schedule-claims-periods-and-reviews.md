# ADR-0629: An erasure's schedule is listed, claimed by one replica, fenced, and reviewed where it has no end; a company may lengthen a retention period

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | Self-review (no reviewer agent was available in this session) |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0400, ADR-0401, ADR-0422, ADR-0500, ADR-0511, ADR-0595, ADR-0615, ADR-0621 |

## Context

ADR-0621 made a person's erasure schedule the deletion of every record it kept under a legal
obligation, in `meta.subject_erasure_retentions`, and an hourly sweep deletes each record through
the entity's own delete handler when its time comes. It left seven open questions. Six of them are
this increment's subject:

1. **No route listed the schedule.** The store had a `list` method and nothing called it. A person
   could see a scheduled deletion only on the request that created it.
2. **Two replicas could both act on one row.** Each replica read the same due rows. The second
   delete answered 404 and the row was marked `gone`, so nothing was deleted twice, but the outcome
   was recorded twice and the second replica's work was wasted.
3. **The retention periods were fixed.** `ERASURE_RETENTION_PERIOD_YEARS` encodes one period per
   obligation. A company that must keep tax records for ten years, not seven, had no way to say so.
4. **Pharmacovigilance records were never scheduled and nothing reminded anyone.** The obligation
   lasts as long as the medicine is authorised, so it has no period, and such a record was kept with
   no follow-up at all.
5. **The schedule table had no `DELETE` fence.** A tenant-context session could delete its own
   schedule rows. Deleting a row cancels a promised deletion, so the person's record would be kept
   for ever.
6. **Links outside a unit of work.** The store a tenant falls back to when its own schema cannot be
   applied (the plaintext guard) did not pass association calls through to the transaction, so an
   erasure there removed links outside its transaction; and the in-memory store has no `listLinks`.

The seventh, self-associations, is a product decision and is not taken here.

## Decision

**1. Two read routes and one write route, gated like the erasure routes.**
`GET /v1/meta/subject-access/erasure-schedule` lists a company's schedule rows, soonest first, with
optional `?status=` (a comma list of `scheduled`, `deleted`, `gone`, `failed`) and `?limit=`
(default 100, at most 500). Each row says what happens (`delete` or `review`), when, its state, its
attempts, its reviews so far and its last refusal. The tenant and the walk depth are not shown. A row
the server cannot read is counted, never dropped. `GET .../retention-periods` lists every obligation
with its statutory period, the company's own period if it set one, and the period an erasure would
use now. `PUT .../retention-periods/{obligation}` with `{"years": n}` sets the company's period, and
`{"years": null}` returns to the statutory one. All three require `--subject-access-role` and a
person, like the rest of the subject-access routes, and answer `subject_erasure_not_served` where
erasure is not served. The console's subject-access page shows both in English and Arabic.

**2. A sweep claims the rows it acts on.** The table gains `claimed_by` and `claim_expires_at`. A
pass reads the due rows with `FOR UPDATE SKIP LOCKED`, skipping any row whose claim has not expired,
and claims them for 15 minutes (`hostname:pid`) in the same transaction. Every finishing write
(`deleted`, `gone`, `failed`, a counted retry, a review) requires `claimed_by` to be this sweep and
clears the claim. So two replicas act on disjoint rows, and a sweep whose claim lapsed and was taken
by another cannot overwrite the other's outcome; it reports `lost_claim` instead. Rows a pass claimed
and will not act on (the company's gateway could not be built, or nothing may write to the company
now) are released straight away rather than held for the lease. A claim held by a replica that died
lapses and the next pass takes the row.

**3. A company may lengthen a period and never shorten it.** The periods live in a new table,
`meta.subject_erasure_retention_periods` (one row per company and obligation), not in tenant
settings, because the settings `PUT` is not audited and this change decides how long a person's data
is kept. The rule is in the kernel (`erasureRetentionPeriodRefusal`): a whole number of years, at
least the statutory period the obligation's name states, at most 50 (a bound against a typing slip,
not a legal figure), and refused for an obligation with no fixed period. Setting the statutory period
itself is stored as no company period. Each change is recorded in `meta.audit_log` (operation
`subject_access.retention_period_set`, the obligation and both periods, the actor) **before** it is
written; a change that cannot be recorded is not made (503 `subject_access_unrecordable`), and a
write that fails after its record files `subject_access.retention_period_not_applied`. An erasure
plan reads the company's periods once, before its transaction (ADR-0422), and uses the longer of the
statutory and the company period. The plan entry says which (`retentionPeriodSource`), so the plan's
digest changes when the period changes and an erase against an older plan is refused. A plan whose
periods cannot be read is refused (503 `subject_erasure_retention_periods_unreadable`) rather than
planned with the statutory period, which could delete earlier than the company decided. A change
applies to erasures made after it; rows already scheduled keep their date.

The periods table is deliberately not fenced against a tenant `DELETE`: removing a row returns the
obligation to the statutory period, which is still the legal minimum, and the route records it.

**4. A pharmacovigilance record is put up for review every year, never deleted by the sweep.**
`ERASURE_RETENTION_REVIEW_INTERVAL_YEARS` is the complement of the period map: one year for
`pharmacovigilance_records`, null for every obligation that has a period. An erasure schedules such a
record as an `action = 'review'` row due one review interval after the erasure. When it comes due,
the sweep raises one `automation.erasure_review` notice (ADR-0500) to the pharmacovigilance officers
and one to the company's administrators, and moves the row's date a year on (or a year from now, if
the date is long past), **in the same transaction**, so a reminder is raised and its date moved, or
neither. The notice is a count and a fingerprint of the rows and their dates; it names no entity, no
record and no person. The row is never deleted by the sweep and never completes: a person decides,
and deletes the record by hand when the obligation ends. The proof of the erasure records a
`retainUntil` for deletions only; a review row adds nothing to the proof's format. A table CHECK
keeps a review row `scheduled` or `failed`.

**5. The schedule table is fenced against a tenant `DELETE`.** It gains
`tenantUndeletableRecord("subject_erasure_retentions")` (a restrictive `FOR DELETE USING (false)`
policy, the twenty-eighth such fence) and joins `TENANT_UNDELETABLE_TABLES`, with the reason that a
tenant deleting a row cancels a deletion the erasure promised. `app-role.sql` already revokes
`DELETE` from the app role on every fenced table. No statement in the workspace deletes a schedule
row: the sweep only marks rows. The whole-tenant erasure still removes them, as the deletion role
(`BYPASSRLS`), so `eraser-role.sql` grants it `DELETE` by name on this table, in both of its lists.

**6. Links: the cheap half is closed.** The plaintext guard now forwards `listLinks`, `link` and
`unlink` from the transaction store, so an erasure on a fallback tenant removes its links inside its
own transaction. The in-memory store holds no association links at all (no link methods), and erasure
is not served on `--store memory` (it needs the request store and the audit chain), so an erasure
there misses nothing; nothing is changed for it.

## Alternatives considered

- **A periods field in tenant settings.** Simpler, but the settings `PUT` writes no audit row and
  validates nothing per obligation. A change that decides how long a person's data is kept should be
  recorded with who made it.
- **Allow shortening down to zero for a company with its own legal advice.** Refused: the statutory
  table is the floor the platform states, and a shorter period is the riskier mistake.
- **Re-date already scheduled rows when a company lengthens a period.** Not done: a scheduled row is
  a promise made at the erasure, and the change is recorded so a person can see when it took effect.
- **An advisory lock per tenant instead of a row claim.** It serialises whole passes, so one replica
  waits behind another for no reason, and it does not stop a sweep with a lapsed pass overwriting
  another's outcome. The row claim answers both.
- **Delete pharmacovigilance records after a fixed long period.** Refused: the obligation is tied to
  the medicine's authorisation, which the platform does not know, so any period would be a guess.
- **Leave the schedule table unfenced.** A tenant `DELETE` keeps data longer than promised and
  nothing would notice; the fence costs nothing because no code deletes these rows.

## Consequences

- A deployment running more than one replica now sweeps each due row once. The claim adds one
  `UPDATE` per pass per company with due rows.
- `app-role.sql` must be re-run on upgrade for the app role to lose `DELETE` on the schedule table,
  and `eraser-role.sql` for the deletion role to gain it; both run on every `up` in the compose.
- An upgrade adds four columns (one `NOT NULL DEFAULT`), two table CHECKs over columns it adds, one
  policy and one table. Existing rows are `delete` rows and satisfy both CHECKs.
- The review notice reaches the officers in the inbox (and by email where an email sender and the
  drain are configured, through the planned copies); a company with no pharmacovigilance officer
  still has its administrators told.

## What was verified

Tests and typechecks, all passing: kernel (1,035), kernel-pg (973), testing (840),
tenant-lifecycle-pg (631), operate-runtime (2,576), operate-runtime-pg (1,032), operate-web (5,733),
operate-server (9,226 of 9,227; the one failure, a design-runner timing test, passed alone, 22 of
22). New tests cover the claim SQL, the claimant-checked marks, the release, two sweeps racing one
row, a lost claim, review rows, the period rule, the period store and audit record, and the three
routes with their refusals.

Live, on PostgreSQL 16 at port 47105, in compose order (`crossengin-pg apply` 1,160 statements and an
empty re-plan, `app-role.sql`, `eraser-role.sql`, `document-indexes`), with the API as the confined
`crossengin_app` role and the shipped compose command plus `--subject-access-role erp_admin
--subject-erasure --subject-erasure-retention-sweep-ms 3000`:

- `crossengin_app` has no `DELETE` on the schedule table and the deletion role has it; the table
  carries its restrictive `DELETE` policy.
- Two replicas (ports 47115 and 47116) swept one company: 240 due `delete` rows for 240 real
  accounts were deleted 140 by one replica and 100 by the other, with **0** `gone`, **0** lost claims
  and **0** retries, and the audit log holds exactly one delete row per account (260 rows, 260
  distinct records over the two runs).
- A due `review` row for a pharmacovigilance record raised two `automation.erasure_review` notices
  (officers and administrators) and its date moved one year on; it was not deleted.
- Retention periods over HTTP: lengthening `financial_transactions_7y` to 10 years answered 200 and
  was read back through the other replica, with an anchored `subject_access.retention_period_set`
  audit row; 5 years (shorter than statutory), 60 years and a period for
  `pharmacovigilance_records` each answered 422 `subject_erasure_retention_period_refused`.
- The schedule route listed a company's rows with `?status=` and `?limit=` filters; a bad status was
  400; a person without the subject-access role got 403 `subject_access_role_required` on all three
  routes; the OpenAPI document declares the three routes and the `PUT`'s 400/403/422/503.
- As `crossengin_app` under the company's own context, `DELETE` on the schedule table was refused
  `permission denied`. As a role granted `DELETE` but confined by RLS, the same statement answered
  `DELETE 0` with 261 rows visible: the restrictive policy denies it on its own.
- The real shared-table erasure (`eraseSharedTablesWithin`), run as `crossengin_eraser` over that
  company, removed all 261 schedule rows and its one period row, and kept the 526 audit rows.

Not verified live: the console page (typechecked and tested, not rendered in a browser), the email
copy of the review notice (no email sender configured), and the upgrade path on a populated database
(left to the CI migration upgrade job).

## Open questions

- **Self-associations** are still followed on both sides; whether both links should go is a product
  decision (from ADR-0621).
- **A lengthened period does not re-date rows already scheduled.** If a company wants that, it needs
  a deliberate re-date act with its own audit row.
- **A review row never ends.** When the obligation ends, a person deletes the record by hand and the
  row stays `scheduled`; the next review then finds the record gone and still raises a notice. A
  "close review" act is the follow-up.
- **The review interval is fixed at one year** in the kernel; a company cannot change it yet.
- **The periods table is not fenced.** A tenant-context `DELETE` returns an obligation to its
  statutory period without the route's audit row. It cannot go below the legal minimum, which is why
  it is left; a fence would need the route to stop deleting rows.
- **No route closes or retries a `failed` schedule row.** A person can see it now but must fix the
  cause and wait for nothing: `failed` rows are not retried.
