# ADR-0646: Pivot subtotals, margins past 5,000 groups, grid exports and deliveries, a record-path funnel at one moment, and a funnel window on any date field

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-28 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0582, ADR-0591, ADR-0620, ADR-0627, ADR-0628, ADR-0636 |

## Context

ADR-0636 left five open questions on the pivot, funnel and cohort reports:

1. A pivot with two row fields showed each full row and the grand total, and no subtotal for each
   value of the first row field.
2. A margin grouping was cut at 5,000 groups, so a pivot with more distinct column values than that
   could show a column whose margin was not read (`marginsComplete: false`), the answer did not say
   how much of each margin it had read, and nobody had measured what reading more would cost.
3. The CSV export and both scheduled deliveries (a saved report's, ADR-0582, and a declared
   report's, ADR-0628) wrote the long form of the run underneath: a pivot's cells one group per
   line, a funnel as one count, a cohort as its sizes. That is not the report a person built.
4. A funnel on the record path (a store with no aggregate pushdown, or a deployment running
   `--report-builder-in-memory`) drained the list once per step, so its steps were counted at
   different moments, while the database path counted them inside one read-only snapshot.
5. A funnel's window was always on `created_at`.

## Decision

**Subtotals are their own groupings.** When a pivot has two row fields, the run asks for two more
groupings beside the margins: the first row field crossed with every column field (one cell per
first-row value and column), and the first row field alone (its total). Both run on the same path
as the report itself — in the database inside its snapshot, or over the same drained records — so
an average or a distinct count is right and money stays per currency, exactly as the margins are.
Nothing adds shown rows together. The answer carries `subtotals` (one entry per first-row value,
each with a cell per shown column and a total; `null` with fewer than two row fields) and
`subtotalsComplete`, which is false when a subtotal that a shown row needs was not among the groups
read. The console shows a subtotal line after the last row of each first-row value.

**A margin reads up to 20,000 groups and says what it read.** The margin plans now cut at
`PIVOT_MARGIN_GROUP_CEILING`, which is `REPORT_GROUP_CEILING` (20,000), the same ceiling the
report's own grouping already used. The SQL did not change: the aggregate query was already bounded
at 20,000 groups and the margins were sliced to 5,000 afterwards in the process. Each pivot answer
carries `marginReads`: the ceiling, and for the row margins, the column margins and (with two row
fields) the subtotal cells and totals, how many groups were read against how many exist.
`marginsComplete` is unchanged in meaning: every shown cell's margin was read. Because the shown
rows and columns are always the first ones in key order and a margin reads its groups in the same
order, a shown row always has its margin; only a pivot with more distinct column values than the
ceiling can leave a shown column without one, which `marginsComplete` then says, and `marginReads`
makes any cut visible.

**Exports and deliveries are the grid.** A new pure module, `report-grid-csv.ts`, lays out an
analysis the run already computed as the viewer:

- a pivot as rows by columns, a column per measure under each column value when there is more than
  one measure, a subtotal line after each first-row value's rows, and a total line with each
  column's margin and the grand total;
- a funnel as one line per step: its name, its count, and its percentage of the previous and of the
  first step;
- a cohort as one line per cohort: its size, its count in each period, and the records before the
  cohort, past the shown periods and without the activity.

Every cell goes through the long form's own `csvCell`, so a step or label that starts like a
formula is made inert the same way. A measure withheld from the reader is left out of the file,
and money is one line per currency with a currency column, never added across currencies. Each
analysis is parsed with zod before it is laid out, so a stored delivery body this binary did not
write, a table report, or an analysis the run could not compute falls back to the long form as
before. The export routes (saved and declared) now run the analysis (`runAnalysed`) and accept
`cohortsBefore`, the saved schedule writes the grid into the delivery, and the declared schedule
writes it into the CSV body, the stored delivery body and the machine-readable delivery. Headings
are in the reader's language; Arabic headings were added for every new word.

**A record-path funnel counts at one moment, or says it cannot.** A reading that drains more than
once (a funnel or a cohort) asks for one moment. On the record path the run's own drain and the
reading's drains now run inside one `REPEATABLE READ READ ONLY` snapshot when the store offers one
(both Postgres stores do), and the funnel answers `snapshot: true`. On a store with no snapshot (the
in-memory store), a funnel is not computed and says so by name, `steps_not_one_moment`, rather than
showing counts taken at different moments; the report's own totals are still returned. A cohort on
such a store is still computed and answers `snapshot: false`, because its counts come from one drain.

**A funnel window may name any date field.** A saved funnel takes `windowField`; a declared funnel
report takes `timeField` (added to `FunnelReportSchema`). The field must exist on the entity
(`400 report_field_unknown`), be a `date` or `datetime` (`400 report_field_not_reportable`), and be
readable by the viewer (`403 report_field_not_readable`, as a filter on it would be). Naming a
field with no window is `400 report_definition_invalid`. Unset, the window stays on `created_at`.
The console offers a "Counted by" choice of the entity's date fields.

## Alternatives considered

- **Sum the shown rows for a subtotal.** Wrong for an average, a distinct count, and any money
  measure across currencies, and wrong whenever rows are cut. Refused for the reason ADR-0636 gave
  for margins.
- **Page the margin groupings past 20,000.** It would close the last case (a shown column ranking
  past 20,000 distinct column values) at the cost of further queries for every wide pivot, most of
  whose extra groups no shown cell needs. Raising the cut to the existing SQL ceiling costs no extra
  query, and `marginReads` and `marginsComplete` report the rest honestly; paging is left open.
- **Refuse every record-path funnel.** Both Postgres stores offer a snapshot, so the funnel can be
  computed correctly there; only a store without one refuses.
- **Keep the long form for deliveries and add a grid attachment.** Two files for one report, and the
  person reading the email still opens the wrong one first. The grid replaces the long form only
  when the analysis was computed; otherwise the long form is still written.

## Consequences

- A pivot answer has three new fields (`subtotals`, `subtotalsComplete`, `marginReads`), all
  additive.
- An exported or delivered pivot, funnel or cohort report is now a different file than before. A
  script that parsed the long form of such a report will see the grid. A table report's file is
  unchanged.
- A funnel on the in-memory store (`--store memory`) is no longer computed. No shipped deployment
  uses that store.
- The export routes declare `400 report_request_invalid` for a bad `cohortsBefore`.

## Implementation notes

- `apps/operate-server/src/report-analytics.ts`: `pivotOf` takes the subtotal groupings and builds
  `PivotSubtotal` entries.
- `apps/operate-server/src/report-builder-routes.ts`: `PIVOT_MARGIN_GROUP_CEILING`, the subtotal
  plans in `pivotExtra`, `marginReads`, `inOneReadSnapshot` and the `oneMoment` flag on a reading,
  `steps_not_one_moment`, the window-field checks' wiring, the grid in `csvOf`, both export routes,
  and both delivery runners.
- `apps/operate-server/src/report-grid-csv.ts` (new): the grid schemas and writers.
- `apps/operate-server/src/report-builder-model.ts`: `windowField` and its refusals.
- `apps/operate-server/src/report-declared.ts`, `packages/reporting/src/reports.ts`: a declared
  funnel's `timeField`.
- `apps/operate-server/src/report-stored-body.ts`: a stored declared delivery keeps the analysis.
- `apps/operate-web`: subtotal lines, the incomplete-subtotals note, the window-field picker, and
  English and Arabic strings.
- Three lint errors already present in files this change touched were fixed: an unused initial
  assignment in `report-declared.ts`, an untyped array read in `cohortRangeOf`, and an unneeded
  non-null assertion in `ReportAnalyticsView.tsx`.

## Verification

Unit and route tests:

- `report-pushdown.test.ts`: subtotals on both paths and their figures, including a USD average;
  no subtotals with one row field; the pivot, money pivot, funnel (with a formula-like step name)
  and cohort (English and Arabic, with `cohortsBefore`) export grids; both delivery runners and the
  declared machine-readable delivery carrying the grid; a record-path funnel refused
  `steps_not_one_moment` on a store with no snapshot while the totals are still returned; the window
  field on `issue_date` and its three refusals, and a field the viewer cannot read refused for a
  viewer and allowed for an administrator.
- `report-analytics.test.ts` (subtotal units), `report-grid-csv.test.ts` (new),
  `report-declared.test.ts` and `packages/reporting/src/reports.test.ts` (`timeField`).
- Package runs: operate-server 332 files, 9,498 tests; operate-web 46 files, 5,957 tests;
  reporting 65; kernel 1,037; testing 840. Typecheck clean for all five. Lint clean on every changed
  file.

Live, on Postgres 16 in compose order (catalog applied, app role, eraser role, `document-indexes`
on `--store pg`; `column-schema` before the eraser role on `--store pg-columns`), the API running
as the confined `crossengin_app` with the shipped compose command, real HTTP, on **both** stores:

- A pivot of 8 accounts by status and industry against country answered subtotals per status as
  their own groupings (active 4 = AE 2 / SA 2, churned 2, prospect 2), `subtotalsComplete` and
  `marginsComplete` true, and `marginReads` with ceiling 20,000.
- The saved pivot, shared with entity readers, exported by the sales manager as the grid with a
  subtotal line after each status and a total line. A money pivot exported one total line per
  currency (AED 17.370, USD 151.500).
- A funnel windowed on `expected_close_date` (one month) counted 4 then 2 inside one snapshot
  (`snapshot: true`, database path), its export wrote the step `=any` as `'=any`, a non-date window
  field was refused `report_field_not_reportable` and an unknown one `report_field_unknown`. An
  `erp_viewer` naming `Employee.date_of_birth` was refused `403 report_field_not_readable`, a sales
  manager `403 report_entity_not_listable`, and an administrator answered 200.
- A cohort report exported its grid with Arabic headings.
- Positive control: a table report still exported the long form.
- The saved pivot scheduled for the sales manager, run now, delivered; the recipient opened the
  delivery and downloaded its CSV, which was the grid with subtotal lines.
- Restarted with `--report-builder-in-memory`: the same funnel on the record path answered
  `path: memory`, `snapshot: true`, counts 4 then 2, on both stores.

Margin cost, measured with an account pivot of status against name (one column per account), five
runs each, warm:

| Store | Distinct columns | Pivot (report + margins) | Same grouping as a table report | Control: 3 columns |
|---|---|---|---|---|
| pg | 6,008 | ~213 ms, column margins 6,008 / 6,008 read | — | ~115 ms |
| pg | 25,508 | ~880 ms, column margins 20,000 / 25,508 read | ~470 ms | — |
| pg-columns | 6,008 | ~130 ms, 6,008 / 6,008 read | — | — |
| pg-columns | 25,508 | ~600–980 ms, 20,000 / 25,508 read | ~420 ms | — |

At 6,008 columns the column margin now reads all 6,008 groups where it read 5,000. In this data set
the 50 shown columns ranked among the first 5,000 either way, so `marginsComplete` would have been
true before too; a shown column ranking past 5,000 (possible once a pivot has more column values
than that, because the shown columns are those of the first rows) is now covered up to 20,000, and
the answer says how much of each margin was read. The margin SQL is the same as before (it was already bounded at 20,000 groups), so
raising the cut adds in-process rows, not queries. At 25,508 columns the margins add roughly
400 ms against the table report of the same grouping, most of it the 20,000-row column margin.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A pivot shows no subtotal for the second of three or more row fields, only for the first (a pivot takes at most two row fields today). | engineering | 2027-12-31 |
| A column margin past 20,000 distinct column values is not read; a shown column ranking there has no margin (`marginsComplete: false`, and `marginReads` says how much was read). Paging the margin would close it. | engineering | 2027-12-31 |
| The cohort grid writes counts and not percentages of the cohort size. | engineering | 2027-06-30 |
| The AI designer is not taught a declared funnel's `timeField`. | engineering | 2027-06-30 |
| A record-path cohort on a store with no snapshot is still computed (`snapshot: false`); it reads one drain, so its counts agree with each other, but not necessarily with the totals read beside them. | engineering | 2027-12-31 |

## References

- ADR-0582 (saved report schedules), ADR-0591 (totals in the database), ADR-0620 (one snapshot,
  group-key order), ADR-0627 (pivot, funnel and cohort reports), ADR-0628 (declared report
  schedules), ADR-0636 (margins, two fields a side, saved pivot, funnel and cohort reports).
