# ADR-0648: Older scheduled deletions get their period from the audit trail, a CHECK over new and existing columns is planned, and a re-date can be previewed

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-28 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | Self-review (no reviewer agent was available in this session) |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0363, ADR-0609, ADR-0615, ADR-0621, ADR-0629, ADR-0638 |

## Context

ADR-0638 left four open questions. Three can be built; the fourth is a product decision.

1. **Older rows carry no period.** ADR-0638 added `period_years` to `meta.subject_erasure_retentions`
   so that lengthening a company's retention period moves an already scheduled deletion by exactly the
   difference. Rows scheduled before that change hold NULL, and a re-date reads NULL as the statutory
   period. A row scheduled after an earlier company lengthening (ADR-0629) is therefore moved too far:
   later, never earlier, but by the wrong amount.
2. **Two table CHECKs were manual SQL on a populated database.**
   `subject_erasure_retentions_closed_triple` and `subject_erasure_retention_periods_one_setting`
   each name a column the same `apply` adds and a column the table already had. ADR-0609 taught the
   reconciler to plan a CHECK whose columns are *all* added by the same plan. A CHECK that also names
   an existing column was still reported as `constraint_widening_unproven`, so every populated
   deployment had to paste two SQL blocks by hand.
3. **A re-date could not be previewed.** The console offered "move the deletions already scheduled",
   and nothing said how many rows would move, or by how much, before the person confirmed.
4. **Closing a review ends it for good.** Whether a closed review should be reopenable is the owner's
   decision and is not taken here.

## Decision

**1. `operate-server backfill-erasure-periods`** (`--tenant <uuid>` or `--all-tenants`, `--plan`,
`--schema`, `--format human|json`) records `period_years` on `delete` rows that are still `scheduled`
or `failed` and have none. A row is recorded only when two independent witnesses agree:

- **The date.** An erasure writes each deletion's date as
  `erasureRetentionEndsAfter(years, executedAt)` and records the act as
  `subject_access.request_erased` at that same instant (ADR-0615). The command looks for an erasure of
  the row's own request and a whole number of years, from the statutory period up to the maximum, that
  reproduces the row's `retain_until` to the millisecond.
- **The history.** The company's period changes are recorded before they are written (ADR-0629). The
  period in force at the erasure is the last applied `retention_period_set` at or before it (a change
  cancelled by `retention_period_not_applied` at the same instant is skipped), and the next applied
  change's `previousYears` must agree.

Every other outcome leaves the row NULL and names why: `no_erasure_record`, `date_matches_no_erasure`,
`ambiguous`, `history_unreadable`, `history_disagrees`, `obligation_without_period`. A NULL row keeps
today's behaviour, so leaving one is never worse than before. The `UPDATE` re-asserts
`period_years IS NULL` and the `retain_until` it read, so a row changed since is counted as `changed`
and not overwritten. Each tenant is read and written in its own transaction under its own tenant
context, so the command runs as the confined serving role; `--all-tenants` first asks Postgres whether
the session would be confined on `meta.tenants` and refuses (`read_confined`) rather than report a short
tenant list. It exits 1 when any row is left undetermined or changed, so a scripted run notices.
It writes no audit row: the value is derived from the audit trail and decides no date by itself.

It is an operator subcommand, not a boot step. A boot step would run on every replica at every start
and turn an audit-trail read over every tenant into start-up cost, for a fix that is needed once.

**2. The reconciler plans a CHECK over added and existing columns when Postgres proves it.** A new
gate, `live_with_added_defaults_implies_declared`, joins `CONSTRAINT_PLAN_GATES`. It applies to a
declared CHECK that names at least one column the same plan adds with no backfill and at least one
column the table already has, and to no column the plan adds by backfill. The probe
(`proveDeclarationWithAddedDefaults`) copies the live table into a temporary table with `LIKE`, copies
its **validated** CHECK constraints onto the copy, and asks the planner, with
`constraint_exclusion = on`, whether

```sql
SELECT 1 FROM (SELECT c.*, <default>::type AS <added column>, … FROM copy c) s WHERE NOT (<declared>)
```

is refuted. That is ADR-0363's prover, asked about the rows as they will be once the added columns
hold their defaults (NULL where there is none). Nothing is read from the table's rows, the probe runs in
a rolled-back transaction with a lock timeout, and any failure answers `unknown_unreadable`, which is
reported rather than planned. The step itself is emitted by the same guarded violation count the other
gates use, so a row written between the plan and the apply is refused by name, not silently admitted.

ADR-0609's gate is tightened by the same change: a column the plan adds **by backfill** from an existing
column no longer counts as new, because its values are not its default.

**3. A dry run on the period route.** `PUT /v1/meta/subject-access/retention-periods/{obligation}`
accepts `"dryRun": true`. It is validated and refused exactly as the real request (same role, same
tenant, same 4xx answers), records nothing, writes nothing, and answers `proposed` (the change as it
would be made) and, when `redateScheduled` is set, `preview`: `wouldMove`, `byShift` (rows per number
of years they would move), `withoutRecordedPeriod` and `skippedClaimed`. The preview is one grouped
read with the same predicate the re-date writes with. The console's Subject access page now asks it
when the re-date box is ticked, shows the count and the shifts, and saves only on "Confirm and save".
A dry run rides the existing route rather than a new one, so it cannot drift from the real request's
validation.

## Alternatives considered

- **Back-fill from the date alone.** Simpler, and wrong where two periods produce the same date from
  two erasures of one request, or where a later erasure re-scheduled the row (ADR-0638 keeps the later
  date with `GREATEST` while the row still names the earlier request). Requiring the history to agree
  costs some rows staying NULL; a guessed period would move a deletion by the wrong amount.
- **A boot-time back-fill.** Rejected above: run once, not on every start of every replica.
- **Recording an audit row per back-filled row.** The value is a reading of the audit trail; writing it
  back would duplicate the evidence. The command's JSON report is the operator's record. Open below.
- **Prove the mixed CHECK by counting rows.** `proveWideningSafe` counts violations, which is weaker
  than a proof (ADR-0363) and cannot count rows a confined session cannot see. The planner's prover
  reads no row.
- **A separate preview route.** It would need its own validation, which is how a preview starts to
  disagree with the act it previews.

## Consequences

- **Positive:** a populated deployment upgrading across ADR-0638 converges with no manual SQL; older
  scheduled deletions can be re-dated by the right amount; a person sees what a re-date moves before it
  happens.
- **Negative:** rows the trail cannot answer for stay NULL and keep the old behaviour. The reconciler
  now runs one extra rolled-back probe per mixed CHECK on a table gaining columns.
- **Neutral:** ADR-0609's gate no longer counts a backfilled added column as new. No existing catalog
  entry was relying on that.
- **Reversibility:** easy. The gate can be removed from the list (the step is then reported again); the
  back-filled values are ordinary column values a re-date reads; the dry run writes nothing.

## Implementation notes

- `packages/kernel/src/bootstrap/emit.ts`: the gate and its refusal sentence (a total map, so a gate
  without a sentence does not compile).
- `packages/kernel-pg/src/expression-render.ts`: `proveDeclarationWithAddedDefaults`;
  `packages/kernel-pg/src/reconcile.ts`: `ReconciliationProbe.addedDefaultsImplications`, the gate in
  `decideCheckPlan`, the probe call in `probeForReconciliation`.
- `packages/operate-runtime/src/subject-access-requests.ts` and `subject-erasure.ts`: `dryRun` and
  `SubjectErasureRetentionPeriodSource.previewRedate`; `apps/operate-server/src/subject-erasure-retention-periods.ts`:
  the store's grouped preview read.
- `apps/operate-server/src/subject-erasure-period-backfill.ts`: the command, dispatched from
  `bin/operate-server.ts`.
- `apps/operate-web/app/admin/subject-access/page.tsx` and both message catalogs: the preview.
- `packages/testing/src/strategy/pg-unreadable-rows.ts`: two `page_is_indivisible` declarations (the
  back-fill's schedule page and the probe's live-constraint page).
- `deploy/README.md`: the ADR-0638 upgrade paragraph no longer asks for the two SQL blocks, except on a
  deployment that already ran ADR-0638's `apply` without them; it names the back-fill command.

### What was verified, and how

- Tests: kernel 1037, kernel-pg 986 (13 new), operate-runtime 2629 (4 new), operate-server 9505
  (24 new), operate-web 5960, testing 840; typecheck clean in each. Removing the new gate from
  `decideCheckPlan` fails the planning test; restoring it passes.
- **The migration on a populated database**, PostgreSQL 16, catalog applied in compose order, then
  both tables returned to their pre-ADR-0638 shape and given rows (three schedule rows, one periods row).
  `crossengin apply --plan` listed 11 steps with both CHECKs as `add_table_constraint … [guarded]` and
  nothing unreconciled; `apply --confirm` executed 11 and failed 0; the re-plan answered nothing to do;
  both constraints were present and validated and every row was kept.
- **The prover by hand**: both CHECKs refuted (`Result / One-Time Filter: false`); a variant whose
  status list did not cover the live values was not refuted (a sequential scan), so the probe answers
  `not_implied` there.
- **The API live as `crossengin_app`** on port 47048 (the compose's request-path flags for the pack,
  store, platform and credential login, plus `--subject-access-role erp_admin --subject-erasure`; the
  AI and background-job flags were left off): a real period change to 12 years by one person, then a
  dry run to 14 with re-dating answered `wouldMove 4`, `byShift [{years 4, rows 4}]` and changed no
  schedule row, no periods row and no audit row. A dry run that does not lengthen answered the same 422
  as the real request, and a bootstrap api-key answered 403.
- **The back-fill live as `crossengin_app`** over seeded erase records and period history: `--plan`
  reported 3 to record (10, 12 and 7 years) and 4 left NULL (`history_disagrees` for a row whose date
  matched a period the history did not have in force, `no_erasure_record` for three), exit 1; the real
  run recorded exactly those 3; a second run recorded 0. A dry run then answered
  `byShift [{years 2, rows 1}, {years 4, rows 3}]`, and the real re-date moved the rows by exactly
  those amounts. The erase audit rows were seeded directly (with the instants and shapes ADR-0615
  writes), not produced by real erasures; the period change history included one real change.
- **Not verified**: the console page in a browser (typecheck, the message-catalog fences and the
  literal scan passed); the full compose command; Docker.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should a closed review be reopenable, or should closing schedule the next review instead? Left to the owner, as ADR-0638 asked. | Owner | 2027-03-31 |
| A deployment that already ran ADR-0638's `apply` without the printed blocks still owes them, because those columns are no longer new to the plan. Should the reconciler also prove a CHECK over existing columns from the live constraints alone (without counting rows)? | Maintainers | 2027-06-30 |
| A row that a later erasure of a different request re-scheduled keeps the earlier request's id and the later date, so the back-fill cannot attribute it and leaves it NULL. Should the re-scheduling record which request set the date? | Maintainers | 2027-06-30 |
| The back-fill writes no audit row. Should it record one per tenant run, naming the rows it filled? | Maintainers | 2027-06-30 |
| The probe treats a live CHECK the same plan replaces as a premise. The guarded step still refuses a violating row at apply time, but such a plan can stop on a named refusal instead of converging. | Maintainers | 2027-06-30 |

## References

- ADR-0363 (the planner's prover), ADR-0609 (a CHECK over columns the plan adds), ADR-0615 (one
  person's erasure), ADR-0621 and ADR-0629 (scheduled deletion of retained records, periods), ADR-0638
  (retry, close, review intervals, re-dating).
