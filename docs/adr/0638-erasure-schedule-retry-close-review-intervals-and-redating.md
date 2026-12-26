# ADR-0638: A schedule row can be retried or closed by a person, a company sets its review interval, and a lengthened period can move what is already scheduled

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | Self-review (no reviewer agent was available in this session) |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0400, ADR-0401, ADR-0615, ADR-0621, ADR-0629 |

## Context

ADR-0629 listed an erasure's schedule, had one replica claim each row, fenced the schedule table
against a tenant `DELETE`, raised a review instead of a deletion for a record kept with no fixed end,
and let a company lengthen a retention period. It left five things open, each of them a gap a person
running a real deployment would hit:

1. **A failed row could not be dealt with.** The sweep marks a deletion `failed` when the entity's own
   delete refuses it (a guard, a reference), and the row then stayed `failed` for ever. The console
   listed it and offered nothing; the only way out was SQL against a fenced table.
2. **The review interval was a constant.** A pharmacovigilance record is put up for review every year,
   and no company could choose another interval.
3. **The periods table was not fenced.** The schedule table carried ADR-0400's restrictive `DELETE`
   policy and the company's periods table did not, so a tenant-context session could delete the
   company's own longer period and silently shorten every later erasure back to the statutory one.
4. **A lengthened period applied only to later erasures.** Records already scheduled under the old
   period kept their dates, which is the right default and was the only behaviour.
5. **A review never ended.** A review row is raised again every interval, and nothing let a person say
   the review was done.

## Decision

**Retry and close are two acts on a schedule row, each recorded before it is written.**
`POST /v1/meta/subject-access/erasure-schedule/{id}/retry` puts a `failed` row back to `scheduled`
and clears any claim. It keeps the row's date (already past, so the next pass takes it), its attempt
count and its last refusal, so what happened before stays visible. Only a `failed` row can be retried.
`POST …/{id}/close` with `{reason}` (1 to 500 characters, trimmed) moves a row to a new status,
`closed`, and stores who closed it, when and why in three new columns. A `delete` row can be closed
only once it has `failed`: closing a waiting one would cancel a deletion the erasure promised. A
`review` row can be closed while it waits or after it failed, because closing it is how a person says
the review is done. Closing never deletes the record; where that is the outcome, a person deletes it
through the entity's own route. A row the sweep holds under an unexpired claim is not closed under it
(`409 subject_erasure_schedule_row_busy`), and a row that moved between the read and the write answers
`409 subject_erasure_schedule_row_changed`; both leave a second audit record saying the act was not
applied. The reason is stored on the row and never in `meta.audit_log`, which outlives an erasure.

**A company may set the review interval, in months, for an obligation with no fixed end.**
`PUT …/retention-periods/{obligation}/review-interval` with `{months}` (or `null` for the default of a
year), audited first. The bounds are 1 to 36 months. No statute the code knows sets a floor for a
pharmacovigilance review, so the floor is a month and the default stays a year; the kernel's
`erasureReviewIntervalRefusal` is the one rule and refuses an obligation with a fixed period. The sweep
reads the company's interval when it raises a review and schedules the next one from it; a review
already raised keeps its date. An unreadable interval is a retried attempt, not a review raised on the
default.

**The periods table carries the same restrictive `DELETE` fence as the schedule table.**
`tenantUndeletableRecord("subject_erasure_retention_periods")`, declared in
`TENANT_UNDELETABLE_TABLES` with its reason. Clearing a setting is now an `UPDATE` to `NULL`, never a
`DELETE`, so the store no longer needs the privilege at all. The eraser keeps `DELETE` on the table
through `eraser-role.sql`, so an Article 17 erasure still empties it.

**Re-dating is opt-in on the change.** `PUT …/retention-periods/{obligation}` accepts
`redateScheduled: true`. In the same transaction as the period change, every `scheduled` or `failed`
deletion under that obligation whose recorded period is shorter than the new one moves later by the
difference in years, and records the new period. A row the sweep holds keeps its date and is counted
(`redate.skippedClaimed`). A re-date that would not lengthen the effective period is refused before
anything is recorded (`422 subject_erasure_redate_not_lengthening`), so a deletion is never moved
earlier, and never before its statutory date. Each schedule row now records the period it was scheduled
under (`period_years`), because the difference cannot be computed from the date alone.

**A review row ends when a person closes it.** That is the `close` act above; nothing ends a review
automatically.

## Alternatives considered

- **Retry resets the attempt count and the last refusal.**
  - **Pros:** a retried row looks fresh.
  - **Cons:** the history of why it failed disappears from the console and the row.
  - **Why not:** nothing reads the count as a threshold (a row is marked `failed` on a refusal that will
    not change on its own, not after N attempts), so keeping it costs nothing and tells a person what
    happened.
- **Closing a waiting deletion.**
  - **Why not:** it cancels a deletion the erasure's proof says will happen. A person who wants a record
    kept longer lengthens the period; one who wants it gone early deletes it.
- **Deleting a closed row instead of keeping it `closed`.**
  - **Why not:** the table is fenced against a tenant `DELETE` for ADR-0629's reason, and the closed row
    is the record of what a person decided.
- **Re-dating by default.**
  - **Why not:** it changes what a deployment does on upgrade without anyone asking, and a later deletion
    date is a decision about keeping personal data longer.
- **Treating a row with no recorded period as scheduled under the company's previous period.**
  - **Pros:** closer for rows scheduled after an earlier lengthening.
  - **Cons:** wrong in the other direction for rows scheduled before it: they would end before the new
    period.
  - **Why not:** statutory is the choice that never moves a row too early; the cost is stated below.

## Consequences

- **Positive:** a failed deletion and a done review have a way out through the console, recorded and
  attributed; a company's longer period cannot be undone by a tenant `DELETE`; a company can set its
  review cadence and choose to apply a longer period to what is already scheduled.
- **Negative:** rows scheduled before this change have no recorded period, so a re-date treats them as
  scheduled under the statutory period and moves a row scheduled after an earlier lengthening too far
  (later, never earlier). Two table CHECKs over the new columns are standing manual SQL on a populated
  database (below).
- **Neutral:** the schedule gains a sixth status, `closed`, which the console lists with its reason.
- **Reversibility:** the routes and columns can be removed; a closed row would have to be reopened by
  hand. The fence can be dropped with one statement.

## Implementation notes

- Kernel: `erasure.ts` gains the interval bounds, `erasureReviewIntervalRefusal` and
  `erasureReviewDueAfterMonths`. The catalog widens `subject_erasure_retentions.status` and its
  `review_open` CHECK with `closed`, adds `period_years`, `closed_by`, `closed_at`, `close_reason` and the
  `closed_triple` CHECK; the periods table makes `period_years` nullable, adds `review_every_months` and
  the `one_setting` CHECK (a row carries a period or a review interval, not both), and gains the fence.
  Pins moved: restrictive policies 28 → 29, narrowed policies 113 → 114, instant-range checks 69 → 70,
  fenced tables 28 → 29, declared-undeletable tables 8 → 9.
- Runtime (`operate-runtime`): the three routes, their refusals and OpenAPI descriptions; the plan uses
  the company's review interval; scheduled deletions carry `periodYears`.
- Server (`operate-server`): the store's `read`, `retry` and `close` (the close locks and reads the row
  first so a claimed row answers `claimed`), the periods store's `setReviewInterval`, `reviewIntervals`
  and `redateWithin`, and the sweep reading the interval.
- Console: retry and close (with a reason) on the schedule panel, the review interval and the re-date
  checkbox on the periods panel; six refusal codes in both refusal catalogs; every string in English
  and Arabic.
- Workspace rules: a binding name now agrees with its column (`redateWithin(…, periodYears, …)`,
  `setReviewInterval(…, reviewEveryMonths, …)`), a SQL comment moved out of a `DO UPDATE` list the
  column-coverage scan reads, and a record-read declaration the rewrite made stale was deleted.
- **Upgrading**: `crossengin apply` adds the columns, widens the CHECKs, relaxes `NOT NULL` and adds the
  policy (9 steps on a populated copy). The two new table CHECKs are reported as
  `constraint_widening_unproven` with the SQL on a table holding rows; run the printed blocks once.
  `eraser-role` must run again (the compose does on every `up`). `deploy/README.md` has a section.

### What was verified, and how

Live on PostgreSQL 16, cluster on port 55455, in compose order: `crossengin apply` (1,173 statements),
`app-role.sql`, `eraser-role.sql`, `document-indexes` (74 of 74). The API ran as `crossengin_app`
(no superuser, no `BYPASSRLS`) with the shipped compose command plus `--subject-access-role erp_admin
--subject-erasure --subject-erasure-retention-sweep-ms 5000`, on port 47055. A tenant and two people
were created through the platform routes and signed in with passwords; schedule rows were inserted by
the owner, because writing them through an erasure needs a whole erasure and the rows are what the
routes act on. 29 of 29 checks passed:

- positive control: the periods list read as `erp_admin`;
- retry: a waiting row refused 409, a failed row back to `scheduled` keeping attempts 3 and its last
  refusal, then picked up by the sweep within 8 s (the record is absent, so `gone`), an unknown id 404;
- close: an empty reason 400, a waiting deletion 409, a failed row `closed` with the closer's id and the
  reason, a closed row not retryable (409), a waiting review closed;
- audit: one `erasure_schedule_retried` and two `erasure_schedule_closed` rows, and the reason in none;
- re-date: a non-lengthening re-date 422; 7 → 9 years with `redateScheduled` moved two rows by two
  years (one with a recorded period, one without) and recorded 9; 9 → 10 without it moved nothing;
- review interval: 6 months set and shown, 48 refused 422, a fixed-period obligation refused 422, the
  change audited;
- the fence: as `crossengin_app` a tenant-context `DELETE` on the periods table is refused (the app role
  has no `DELETE` grant on fenced tables); a separate probe role granted `SELECT, DELETE` but no
  `BYPASSRLS` got `DELETE 0` with both rows still visible, which is the restrictive policy itself; the
  eraser deleted both rows in a rolled-back transaction;
- the closed rows listed with their reasons.

An upgrade was also simulated on the same cluster: the two tables were put back in their ADR-0629 shape
with rows in them, `apply --plan` planned the nine steps and reported the two table CHECKs, `apply`
executed the nine, the printed blocks were run, and the re-plan was empty.

Tests: kernel 1,037, kernel-pg 973, testing 840, tenant-lifecycle-pg 631, operate-runtime 2,611,
operate-server 9,366, operate-web 5,847, all passing; typecheck clean for each.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Rows scheduled before this change carry no period; should an upgrade back-fill `period_years` from the period in force when each row's erasure ran (the audit trail names the erasure and its time), so a re-date moves them by the right amount? | Maintainers | 2027-03-31 |
| The two table CHECKs are manual SQL on a populated database. Should the reconciler plan a CHECK over columns it adds in the same run when every existing row is provably NULL in them? | Maintainers | 2027-03-31 |
| Closing a review ends it for good. Should a closed review be reopenable, or should closing schedule the next review instead of ending the cycle? | Maintainers | 2027-03-31 |
| The console offers re-dating but does not preview how many rows would move. A dry-run count on the period route would let a person see it first. | Maintainers | 2027-06-30 |

## References

- ADR-0400 and ADR-0401 (restrictive `DELETE` fences), ADR-0615 (one person's erasure), ADR-0621
  (scheduled deletion of retained records), ADR-0629 (claims, periods and reviews).
- GDPR Articles 5(1)(e) and 17(3)(b).
