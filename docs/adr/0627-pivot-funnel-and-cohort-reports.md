# ADR-0627: Pivot, funnel and cohort reports, and a KPI comparison's own time field

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0578, ADR-0591, ADR-0598, ADR-0620 |

## Context

The reporting contract (`packages/reporting`) declares seven report kinds. Since ADR-0598 a report a
manifest declares runs through the report builder's engine, as the viewer; ADR-0620 gave KPIs their
comparison, sparkline and threshold. Two of ADR-0620's open questions are this ADR's subject:

1. Pivot, funnel and cohort reports had no engine. They were listed as `kind_not_runnable`, so a pack
   or a design could declare one and nobody could run it.
2. A KPI comparison could only bound the sparkline's time field, because the contract gave a KPI no
   time field of its own. A KPI with a comparison and no sparkline had its comparison omitted.

The report builder's saved definition (`ReportDefinitionSchema`, ADR-0578) carries no kind: it is a
detail, grouped or totals report. So "where the contract allows" means declared reports. A saved
grouped report with two groups already holds a pivot's figures.

## Decision

**A KPI may name its own `timeField`.** `KpiReportSchema` gains an optional `timeField`. Nothing that
parsed before parses differently. A comparison bounds `timeField` when it is declared, and the
sparkline's field otherwise, as before. A sparkline still buckets its own field. Each part checks the
field it uses: it must be a date or an instant of the entity, and one the viewer may read.

**Three engines, each run as the viewer.** Each reuses the report builder's planning, so the entity
grant, the report's own grant, field withholding, the list's filter refusals and row policy work as
they do for any other report.

- **Pivot.** One row field by one column field. Either may be read through one reference, as a group
  may. More than two fields in all is `shape_not_runnable`, because a report groups by at most two
  things. So is an instant with no bucket (the contract gives a pivot none) and a field pivoted by
  itself. Measures are the builder's (count, sum, average, minimum, maximum).
  - The pivot runs as the builder's grouped report, by the row field and then the column field, and
    is laid out as a table: rows and columns in the builder's group-key order (ADR-0620), one cell per
    (row, column) group that holds a record, and an empty intersection left empty.
  - It runs on both paths, the database and the record-by-record one, and the two answers are equal.
  - Money is per currency in every cell. A measure the viewer may not read is withheld in every cell
    and named in the answer's `withheld`. A row or column field they may not read refuses the run
    (403 `report_field_not_readable`), because grouping by a value discloses it.
  - At most 50 columns (`PIVOT_MAX_COLUMNS`). The answer gives `cellsShown`, `cellsTotal`,
    `columnsCut` and `truncated`, so a cut by the column ceiling or the group ceiling is said.
- **Funnel.** At most ten steps. Each step's filter is translated into the list grammar like any
  declared filter; an operator the list does not serve is `filter_not_runnable`.
  - Step `n` counts the records that meet the report's own filters, the window, and the conditions of
    steps `1 .. n` together. So counts never rise from one step to the next. Each step's share of the
    step before and of the first is given at one decimal place.
  - Before anything is counted, each step's condition is planned as a filter of the viewer's report.
    A step on a field the viewer may not read is refused 403; one the list does not filter by is
    refused 400 `report_filter_not_served`.
  - **The window bounds `created_at`.** Without event history, the only honest reading of `timeWindow`
    is when a record entered the funnel, which is when it was created. `P30D` counts the records
    created in the last thirty days. Days and weeks count back whole days, and months and years count
    back calendar months, clamped to the month's end.
  - An entity with no `created_at` instant has `timeWindow` listed in `omitted` with the reason, and
    every record is counted. A window of zero length is `shape_not_runnable`. If the viewer may not
    read `created_at`, the funnel is not computed (`time_field_withheld`).
  - The report's own total, in the body, is every record its filters match. Only the steps are
    windowed.
- **Cohort.** Records are grouped by the period (day, month or year) of `cohortField`. Week and
  quarter are `bucket_not_runnable`. For each cohort, the answer counts how many of its records have
  their activity date — the field the `retentionEvent` filter names — in the same period, the next,
  and so on up to `retentionBuckets`.
  - Both fields must be dates or instants of the entity's own. Through a reference is
    `field_path_not_runnable`, and anything else is `shape_not_runnable`.
  - `is_not_null` on the activity field adds nothing, since the field holding a date is what "the
    event happened" means. `is_null` is `filter_not_runnable`, since a record with no activity has no
    period to count it in. Any other operator is applied as a filter.
  - A record counts once, in the period its activity fell in. So a row's cells, the records whose
    activity came before the cohort, those past the last period, and those with no activity add up to
    its size. A record whose activity period cannot be read is counted in `unreadableKeys` instead.
  - The latest 60 cohorts (`COHORT_MAX_ROWS`) are shown, oldest first. Records with no cohort date are
    counted apart. `truncated` says when cohorts or activity periods were cut.
  - The activity reading is planned as the viewer's own grouped report, so a cohort or activity date
    they may not read refuses the run.

**A funnel's steps and a cohort's periods are computed in the database only, in one read snapshot.**
This follows the KPI's periods (ADR-0620): a funnel is one aggregate statement per step, and a cohort
is two (the sizes, and the cohort-by-activity pairs bounded to the cohorts shown). All of them run in
one `REPEATABLE READ READ ONLY` transaction where the store offers one, and the answer says so
(`snapshot`).

Where the database cannot compute them, the answer says why rather than computing them another way.
The reasons are: pushdown disabled, a figure not expressible in SQL, a store that does not aggregate,
a list that drops rows one at a time, or the store declining (for example a column encrypted at rest).
The report's own total or cohort sizes are still shown, because they run on either path.

**The run route answers `pivot`, `funnel` or `cohort` beside the body**, as it answers `kpi`. Export
(CSV) is the long form of the underlying run. `custom` is the one kind left as `kind_not_runnable`.

**The console** lays the three out on the declared report's page (`ReportAnalyticsView`, English and
Arabic strings in both catalogs). It arranges what the server answered and computes no figure. A part
the server did not compute is shown with its reason. `timeWindow` joins the omitted parts the console
names.

## Alternatives considered

- **Pivot with margins (row and column totals).**
  - **Pros:** what a spreadsheet user expects.
  - **Cons:** an average cannot be combined from cells, and a cut table's margins would be wrong. So
    honest margins need two more grouped runs, and on the record path that means draining the records
    three times.
  - **Why not:** deferred. The grand total is the report's own `totals`.
- **A funnel or cohort computed record by record when the database cannot.**
  - **Pros:** works on the in-memory store and with `--report-builder-in-memory`.
  - **Cons:** it needs the list's filter grammar re-implemented in memory, which ADR-0620 already
    refused for the KPI's periods, and the 20,000-record read ceiling would cut a funnel silently.
  - **Why not:** refused. These parts say why they are not computed, as the KPI's periods do.
- **Read `timeWindow` as a conversion window between steps.**
  - **Pros:** the usual meaning in event analytics.
  - **Cons:** a record has one current state and no history of when it reached each step, so the
    window between steps cannot be measured.
  - **Why not:** refused. The entry-window reading is stated in the answer (`window.field`).
- **Pivot by more than one row or column field.**
  - **Cons:** it needs the builder's two-group limit raised, which every other path (the cut, the
    sort, the hop reads) would then have to carry.
  - **Why not:** deferred. Two or more row fields are listed as not runnable with the reason.
- **Add a `kind` to the builder's saved definition.**
  - **Cons:** it changes a stored contract that every saved report and schedule reads.
  - **Why not:** deferred. A saved two-group report already holds a pivot's figures.

## Consequences

- **Positive:** every declared pivot (one row field by one column field), funnel and cohort a pack or
  a design declares now runs as the viewer. A KPI comparison no longer needs a sparkline.
- **Negative:** a funnel costs one aggregate statement per step, and a cohort two, beyond the
  report's own run. The steps and the report's total are read in separate transactions.
- **Neutral:** declared pivot, funnel and cohort reports that were listed as not runnable are now
  runnable, so the boot line's count of runnable declared reports moves. No pack declares one today.
- **Reversibility:** local to the report modules. Nothing was migrated and the contract change is
  additive.

## Implementation notes

- `packages/reporting/src/reports.ts`: `KpiReportSchema.timeField`.
- `apps/operate-server/src/report-analytics.ts` (new, pure): `pivotOf`, `funnelSteps`,
  `parseFunnelWindow`, `funnelWindowStart`, `cohortOf`, `periodOffset`, `bucketBound`.
- `apps/operate-server/src/report-declared.ts`: `DeclaredPivot`, `DeclaredFunnel`, `DeclaredCohort`.
  `translate` takes the manifest so it can check field kinds. The KPI's two parts each carry their
  own field.
- `apps/operate-server/src/report-builder-routes.ts`: `databaseReadiness` and `timeFieldUse` (shared
  with `kpiOf`), plus `pivotTableOf`, `funnelOf` and `cohortOf`; `runDeclared` answers them.
- `apps/operate-web`: `components/ReportAnalyticsView.tsx`, `lib/report-builder.ts` (the answer
  types), and strings in `lib/i18n/messages/{en,ar}/reportBuilder.ts`. `ReportResultView` now exports
  its cell components.
- The kernel's `Manifest` type inlines the reporting schema in its built declarations, so the kernel
  must be rebuilt before a consumer typechecks against the new field.

## Verification

Tests, all passing:

| Package | Files / tests | Typecheck |
|---|---|---|
| `reporting` | 5 / 64 | clean |
| `kernel` | 27 / 1,031 | clean |
| `operate-server` | 321 / 9,241 | clean |
| `operate-web` | 44 / 5,715 | clean |

New tests:

- the analytics arithmetic (`report-analytics.test.ts`);
- the translation of each kind and of each refusal (`report-declared.test.ts`);
- the routes, against the reference aggregating store (`report-pushdown.test.ts`):
  - a pivot equal on the database and record paths, with money per currency;
  - a withheld pivot measure, withheld in every cell and named;
  - a funnel's steps in one snapshot, with its window, and not computed on the record path;
  - a funnel step on a field the viewer may not read (403), and on a field the list does not filter
    by (400);
  - a cohort's placement, and not computed on the record path;
  - a cohort by a withheld date (403);
  - a KPI comparison over its own time field with no sparkline.

Live, on PostgreSQL 16 in compose order:

1. The owner role.
2. The catalog applied with `crossengin apply --confirm`.
3. `app-role.sql`, then `document-indexes` on `pg`, or `column-schema` on `pg-columns`.
4. `eraser-role.sql`.

The API ran as `crossengin_app` with the shipped compose command (minus the AI and ECB flags, which
need a model and the network), plus `--manifest`, which loads ERP Core with four declared reports: a
pivot (state by currency, count and sum of total), a funnel (issued, then paid, `P3M`), a cohort
(issue date by month, `paid_at` not null, three periods) and a KPI (count, `timeField: issue_date`,
`prev_month`, no sparkline). A tenant was created through the platform route, and an account and
seven invoices through the API with a service key. The owner then set three invoices to `paid` with
a `paid_at`, two to `sent`, and one's `created_at` back to June 2025, because a client may not write
those fields.

The same requests ran on both stores:

- The pivot answered `path: database, snapshot: true`: draft EUR 1 / 10.250; paid USD 3 / 90.000;
  sent KWD 1 / 7.125 and USD 2 / 150.500.
- The funnel answered issued 5, then paid 3 (60%). The 2025 invoice is outside the window.
  `log_statement = all` showed both steps' aggregate statements, each with the cumulative filters and
  the `created_at` bound, inside one `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`.
- The cohort answered 2025-06 size 1 with no activity; 2026-10 size 2, [1, 0, 1]; 2026-11 size 2,
  [1, 0, 0] with one without activity; 2026-12 size 2 with none.
- The KPI comparison over `issue_date` answered December 2 against November 2.
- On `pg-columns` all four answers were identical to `pg`, the funnel window's instants excepted.
- The viewer role ran the pivot and the funnel (200), an unknown report answered 404
  `report_not_found`, and a request with no key answered 401.

Not verified live:

- The record-path refusals (`pushdown_disabled`) and the withheld-field refusals. Both are covered by
  unit tests; erp-core's Invoice has no classified field to withhold.
- The console's rendering. It passed typecheck and the console's test suite, including its literal
  scan, but was not opened in a browser.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A pivot shows no row or column margins; only the grand total. | engineering | 2027-06-30 |
| A pivot is one row field by one column field; more needs the builder's two-group limit raised. | engineering | 2027-12-31 |
| A funnel's window is read as an entry window on `created_at`; a conversion window between steps needs event history no entity keeps. | engineering | 2027-12-31 |
| A funnel's steps and the report's own total are read in separate transactions, so a write between them can show a total that disagrees with the first step's records. | engineering | 2027-06-30 |
| A cohort counts each record once, in the period of its one activity date; recurring activity (several events per record) is not expressible without a second entity. | engineering | 2027-12-31 |
| A cohort shows the latest 60 cohorts; no parameter asks for an earlier range. | engineering | 2027-06-30 |
| A funnel and a cohort are computed in the database only, so the in-memory store and `--report-builder-in-memory` show none. | engineering | 2027-12-31 |
| The saved report builder has no pivot, funnel or cohort; its definition carries no kind. | engineering | 2027-12-31 |
| Export (CSV) is the long form of the underlying run, not the pivot table, funnel or cohort grid. | engineering | 2027-06-30 |
| A scheduled declared report's notice counts the base run's rows, so a funnel reads "1 row" (ADR-0620's open question, not changed here). | engineering | 2027-06-30 |
| The console shows a cohort key (`2026-10`) as written, in Western digits on an Arabic page. | engineering | 2027-06-30 |

## References

- ADR-0578 (report builder), ADR-0591 (totals in the database), ADR-0598 (declared reports),
  ADR-0620 (KPI periods, one snapshot, group-key order).
