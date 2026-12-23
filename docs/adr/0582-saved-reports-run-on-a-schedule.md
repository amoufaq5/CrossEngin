# ADR-0582: Saved reports run on a schedule

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0313, ADR-0331, ADR-0334, ADR-0381, ADR-0400, ADR-0422, ADR-0469, ADR-0500, ADR-0532, ADR-0568, ADR-0578 |

## Context

ADR-0578 lets a person build, save and share a report, and run it on demand. People asked for
the obvious next thing: "send me this every Monday at 08:00", and "send it to the two people on my
team who already look at it". A report run is a read of the company's records under somebody's
grants, so a schedule is a read that happens when nobody is looking. Three questions decide whether
that is safe.

1. **Whose access does a run use?** A run that nobody started must still be somebody's, or it reads
   under no grants at all. And that person's access can change between saving the schedule and the
   run firing: a role removed, a membership revoked, a user suspended.
2. **What does each recipient see?** ADR-0578's rule is that sharing never widens what a reader
   sees: a person shown a report sees the columns *their* grants allow. Sending everybody the
   owner's result would break that the first time the owner can read a column a recipient cannot.
3. **Can a stored result outlive the access it was computed under?** A delivery is a copy of data at
   a moment. If a recipient later loses the right to read a column, an old copy still holding that
   column must not keep handing it to them.

The platform already has the pieces: a cron evaluator with time zones and DST (`@crossengin/jobs`,
`cron.ts`), the automation-notice pattern (ADR-0500) with its email copies (ADR-0568), an audit
emitter, and the report builder's own run path, which reads through the gateway as the viewer.

## Decision

**A saved report can carry one schedule, its owner's.** Daily, weekly (a weekday) or monthly (a day
of the month, 1 to 28 so no month is skipped), at a local time in an IANA time zone, computed with
the existing cron evaluator. Up to 25 recipients, each of whom must be able to see the report under
its sharing **when the schedule is saved**; anybody else is refused
`report_schedule_recipient_ineligible`. Only the owner may read, change, remove or run the schedule.

**A run is the owner's, with the owner's roles as they are when it runs.** The runner reads the
owner's user and membership afresh on every run (never cached) and runs the report as them first.
If the owner is suspended or retired (`report_owner_not_active`), holds no active membership
(`report_owner_not_member`), may no longer list the report's entity (`report_entity_not_listable`),
or the company's gateway cannot be served (`report_gateway_unavailable`), the run is recorded
**refused**, the owner gets one notice saying why, and **nothing is sent to anybody else**. The
owner's run is the gate: a schedule cannot keep reading after its author lost the access that made
it legitimate.

**Each recipient gets their own result, computed under their own current roles.** Once the owner's
run passes, the report is run again for each recipient as that recipient, with their membership
roles read at run time. A recipient whose user or membership is no longer active, who can no longer
see the report under its sharing, or whose plan is refused is **skipped** (recorded, not notified).
So the owner's view is never sent to anyone but the owner: a recipient who cannot read `tax_id` gets
a result without that column, and the delivery records which columns were withheld. The owner
receives their own result as a delivery too.

**Opening a stored result re-checks access.** A delivery is opened only by its recipient (anybody
else is answered "not found"), only while the report still exists and the recipient may still see
it, and only if every column the delivery holds is one the recipient may read **now**. If any column
was narrowed since the run, the delivery is refused `report_delivery_access_narrowed` (403) and the
person is told to run the report themselves. Narrowing never widens: a delivery is never re-shaped,
only shown whole or refused.

**Deliveries are bounded and expire.** Each delivery stores the CSV the person would have exported
(at most 4 MiB; larger results are recorded `too_large` with no body, and the notice says so), and is
deleted after `--report-run-retention-days` (default 30, 1 to 365). Runs with no remaining
deliveries are deleted with them.

**Each recipient is told once per run.** One in-app notice (`automation.report_delivered`) linking
to the stored result, with an email copy where email is configured through the ADR-0568 content
table; the owner's refusal notice (`automation.report_run_refused`) also has a push copy. The
correlation id carries only ids and a state, never report content (ADR-0500).

**The scheduler is per tenant, one run per report at a time, safe across replicas.** `--report-schedules`
(on in the shipped compose, needs `--report-builder`) starts an in-process scheduler that every tick
(60 s; `--report-schedule-tick-ms` for tests) reads each tenant's due schedules under that tenant's
context, **claims** each due slot with a conditional `UPDATE` that re-asserts the `next_run_at` it
saw (so two replicas cannot both claim it), and records the run. A partial unique index allows one
`running` run per report, so a manual Run now racing a scheduled run gets `report_run_already_running`;
a run left `running` for over an hour is marked failed on the next attempt. Without the flag a
schedule runs only when its owner presses Run now, and the API says so (`schedulerRunning: false`).

**Every run is audited.** `report.run_started` before anything is read and `report.run_finished`
after, under entity `SavedReport`, as a system actor whose reason names the schedule; a run whose
start cannot be recorded does not run. Saving or removing a schedule is audited before it is written
(503 `report_audit_unavailable` if it cannot be).

**Console.** The report builder page gains a schedule panel: the owner edits frequency, weekday or
day of month, time, time zone (defaulting to the browser's), recipients (from the eligible list) and
whether it runs, presses Save, Remove or Run now, and sees the run history. Everybody sees the
results sent to them and opens one in place (`?delivery=<id>` from the notice). English and Arabic.

## Alternatives considered

- **Send everybody the owner's result.**
  - **Pros:** one run, one CSV.
  - **Cons:** the first recipient with narrower grants than the owner sees columns they cannot read.
  - **Why not:** it breaks ADR-0578's rule that sharing never widens what a reader sees.

- **Run only as each recipient, with no owner gate.**
  - **Pros:** each person sees exactly their own view.
  - **Cons:** a schedule keeps running after its owner was suspended or lost the role that made the
    report legitimate; nobody is accountable for the reads.
  - **Why not:** a scheduled read must belong to somebody whose access still stands.

- **Store one result and filter it per recipient at open time.**
  - **Pros:** one run.
  - **Cons:** the stored copy holds columns some recipients may never read, and row-level policies
    cannot be re-applied to a flattened CSV.
  - **Why not:** storing more than a person may see, and trusting a later filter, is the wrong
    direction.

- **A job declaration per schedule on the job queue (ADR-0469).**
  - **Pros:** reuses the worker and its claim.
  - **Cons:** job declarations come from manifests, not from rows a person writes; a per-report job
    would need a second declaration source.
  - **Why not:** a small dedicated scheduler with its own claim is simpler and keeps the queue's
    declarations honest.

## Consequences

- **Positive:** reports reach people without anybody remembering to run them, and no recipient ever
  sees more than they could see themselves, at run time or at open time.
- **Negative:** a schedule with 25 recipients runs the report 26 times. Row-level narrowing after a
  run is not re-checked at open time (only columns are), so a recipient who lost a row-level grant can
  still open a result computed before; it expires with the retention window.
- **Neutral:** three new catalog tables (174 in all); an erasure examines three more tables.
- **Reversibility:** remove `--report-schedules` and schedules run only by hand; drop the three tables
  to remove the feature entirely. No other table references them.

## Implementation notes

- Tables: `meta.saved_report_schedules` (one per report, `enabled` exactly when `next_run_at` is set),
  `meta.saved_report_runs` (`status` `running`/`delivered`/`refused`/`failed`, refusal code and
  detail, counts), `meta.saved_report_deliveries` (CSV body under a 4 MiB CHECK, shown and withheld
  column keys, one per run and recipient). All tenant-scoped with RLS, all cascade from the report.
- Modules: `report-schedule-model.ts` (rule schema, next-run computation), `report-schedule-store.ts`
  (Postgres and in-memory stores; every statement under tenant context with a `tenant_id` predicate),
  `report-schedule-runner.ts` (`runSavedReport`, `ReportScheduleScheduler`, `ReportPeopleDirectory`),
  `report-schedule-routes.ts` (eight routes under `/v1/report-builder`).
- `report-builder-routes.ts` exposes a `ReportBuilderRunner` (`runForDelivery`, `shownNow`,
  `canView`) through `OperateHttpServer.reportBuilderRunner`, so a scheduled run for a company that
  serves its own manifest or an industry pack runs through that company's own gateway.
- A run is built as an in-process principal (`principalKind: "user"`, scopes from the membership's
  primary and secondary roles), the same shape a signed-in session resolves to.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Re-check row-level policies when a stored result is opened, not only columns. | Engineering | 2027-03-31 |
| A per-report cap on how often Run now may be pressed. | Engineering | 2027-03-31 |
| Attach the CSV to the email copy for recipients who prefer it, within a size limit. | Product | 2027-03-31 |
| Days 29 to 31 and "last day of the month". | Product | 2027-03-31 |

## References

- ADR-0578 (the report builder), ADR-0500 (automation notices), ADR-0568 (email copies),
  ADR-0469 (the job worker's claim), ADR-0381 (membership read on every request), ADR-0532 (Arabic).
- `packages/jobs/src/cron.ts` (cron with time zones and DST).
