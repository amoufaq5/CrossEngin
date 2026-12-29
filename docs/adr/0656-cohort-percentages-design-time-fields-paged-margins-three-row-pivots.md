# ADR-0656: Cohort percentages in the grid, report time fields in the designer, pivot margins read in pages, and three row fields

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-29 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0591, ADR-0620, ADR-0627, ADR-0636, ADR-0646 |

## Context

ADR-0646 left four open questions about the report builder's analytics kinds.

1. **The cohort grid wrote counts and no percentages.** A cohort report's JSON
   cells have always carried each period's count and its percent of the cohort
   size, but the grid that the CSV export and both delivery paths write carried
   only the counts. A reader of the file had to divide by the size column
   themselves, and a reader of a delivered body could not see the figure the
   console shows.
2. **The AI designer was never told about a report's time field.** A declared
   funnel takes `timeField` (ADR-0646), a cohort takes `cohortField`, and a KPI
   or timeseries report takes `timeField`. The design spec described none of
   them, and nothing checked that a designed report named a field that exists
   and holds a date. A design naming `amount` as a funnel's time field
   validated, was approved, and then refused at run time.
3. **A column margin past 20,000 distinct column values was not read.** Pivot
   margins are read as their own groupings (ADR-0636), each one statement with a
   ceiling of `REPORT_GROUP_CEILING` (20,000). When a column field had more
   distinct values than that, the column totals for the shown columns that
   ranked past 20,000 in the statement's order were missing and the report said
   `marginsComplete: false`. The report was honest, but the answer was
   incomplete for an ordinary wide pivot (a status by name pivot over 25,000
   accounts, say).
4. **A pivot took at most two row fields.** ADR-0646 asked whether three were
   feasible with subtotals at each level.

Measuring item 4 found a fifth defect that none of the earlier ADRs had: **a
pivot with two row fields and two column fields answered 400 on both stores.**
The margin and subtotal groupings are planned as ordinary table reports, and a
table report may group by at most `REPORT_MAX_GROUPS` (2) fields. The cell
margin of a 2 by 2 pivot groups by three fields, so the plan was refused before
anything was read. Confirmed by mutation: with the fix below turned off, both
stores answer 400 for that pivot.

## Decision

**Cohort percentages are appended to the grid as their own columns, after every
existing column.** For each retention period the grid gains a `Period N %`
column (Arabic `الفترة N ٪`) holding the period's count as a percentage of the
cohort size, computed by the same `percentOf` the JSON cells use, and blank for a
cohort of size zero. The counts stay exactly where they were.

**The designer is taught the time fields and a design naming a bad one is sent
back.** Two spec lines describe a report's shape (including a funnel's
`timeField`) and the rule that a funnel's `timeField`, a cohort's `cohortField`
and a KPI's or timeseries report's `timeField` (and a KPI sparkline's) must name
one of the report entity's own `date` or `datetime` fields, a funnel without one
counting by `created_at`. `designReportTimeFieldIssues` checks every such field
in a design against the entity's resolved fields, so a trait field such as the
auditable `created_at` counts, and refuses a field that does not exist, a field
that is not a date or datetime, and a dotted path through a reference. Each
issue names the entity's date fields as the remedy and is a corrective retry
(`cross_validation_failed`), like the money and erasure checks beside it.

**Pivot margins are read in pages up to a declared ceiling, and stop as soon as
everything shown has its total.** `EntityAggregateQuery` gains an optional
`groupOffset`; the shared SQL for both Postgres stores appends `OFFSET $n` when
it is greater than zero and refuses a negative or fractional one. The route
reads each margin grouping in pages of `PIVOT_MARGIN_PAGE_SIZE` (20,000) up to
`PIVOT_MARGIN_GROUP_CEILING` (100,000) groups, inside the same read snapshot as
the report itself where the store offers one. Before reading, `pivotMarginNeeds`
works out which totals the shown grid actually needs (each shown row, each shown
column, and each subtotal cell and total for the shown columns); the reader
stops at the first page after which none is missing. So a pivot whose shown
columns all fall in the first page costs exactly what it did before, and one
whose shown columns rank past 20,000 reads further pages until they are found.
If the ceiling is reached with totals still missing, the report says
`marginsComplete: false` as before and `marginReads` says how far it read
(`read`, `total`, `ceiling`, `pageSize`). The record path cannot be cut, because
it already holds at most 20,000 records.

**A pivot takes up to three row fields, with subtotals at every level.** A
three-row pivot gets subtotal lines after the last row of each first-field value
and after the last row of each (first, second) pair, the deeper level first.
Each level's subtotals are their own grouping (cells by that level's prefix and
the columns, totals by the prefix alone), read like every other margin, so a
three-row pivot with a column field costs six margin statements. Columns stay at
two. Four row fields are refused 400 by name. The margin plans carry a
`pivotMargin` planning flag that lets a table grouping take the pivot's whole
field count (three plus two), which is also what fixes the 2 by 2 pivot's 400.

Both stores agree because both run the same aggregate SQL for every grouping,
the record path computes the same groupings from records, and the grid,
subtotal and percentage code is shared.

## What changes for readers of the CSV and deliveries

- **Cohort CSV and stored cohort deliveries gain columns at the end.** A reader
  that addresses columns by heading or by position from the left is unaffected,
  because every existing column keeps its heading and position. A reader that
  checks the exact column count, or that treats every column after `Size` as a
  period count, sees `retentionBuckets` extra columns and must stop at the first
  `Period N %` heading. A delivery body stored before this change is re-rendered
  from its stored analysis when downloaded, so it carries the percentage columns
  too; the percentages are computed from the stored count and size, not stored.
- **Cohort JSON is unchanged.** Its cells already carried both figures.
- **Pivot CSV and deliveries gain subtotal lines only for a three-row pivot.**
  A subtotal line repeats the row values of its prefix, writes the subtotal word
  in the next row column, and leaves the deeper row columns blank. A two-row
  pivot's file is byte-identical to before. A subtotal stored before this change
  carries no `level` and is read as level 1.
- **`marginReads` gains `pageSize` and `subtotalLevels`**, and its `ceiling` is
  now 100,000. The level-1 `subtotalCells` and `subtotalTotals` fields stay for
  existing readers.

## Alternatives considered

- **Cohort percentages interleaved with each period's count.** Each period
  would read `count, percent`, which is easier on the eye. Rejected because it
  moves every period column after the first, breaking every reader that
  addresses the file by position.
- **Cohort percentages replacing the counts.** Rejected: ADR-0646's question
  asked to keep the counts, and a percentage cannot be turned back into a count
  without the size, which a reader may not keep.
- **Raising the margin ceiling instead of paging.** One statement with a
  100,000 limit would be complete in more cases with no code. Rejected because
  every pivot would then pay for 100,000 rows even when its shown columns are in
  the first few hundred, and the measured cost of the wide pivot below is
  already dominated by the extra rows.
- **Reading only the shown columns' margins with a filter on their values.**
  This is exact and cheap for a narrow grid. Rejected for now because the
  filter grammar would need an `in` list of up to the shown column count per
  column field, with two column fields producing a cross product, and an
  encrypted or computed column value cannot be filtered at all; paging is
  correct for every field the grouping can read.
- **Four row fields.** The code generalises, but each extra level adds two more
  margin statements and the console grid becomes unreadable on a phone. Left at
  three; the refusal names the limit.

## Consequences

- **Positive:** a cohort file states the retention percentages a reader wants;
  a designed report cannot name a time field that refuses at run time; a wide
  pivot's column totals are complete up to 100,000 column values; a pivot can
  break down by three fields with subtotals; a 2 by 2 pivot runs.
- **Negative:** a pivot whose shown columns rank deep in the column order
  re-aggregates the base set once per page, so its cost grows with the number of
  pages read (measured below). A three-row pivot with columns issues six margin
  statements instead of three. The design prompt is 434 characters longer.
- **Neutral:** cohort CSV gains trailing columns; `marginReads` gains fields.
- **Reversibility:** each part is independent and can be reverted without a
  data migration; nothing is stored in a new shape.

## Implementation notes

- `packages/operate-runtime/src/entity-aggregate.ts`: `groupOffset`.
- `packages/operate-runtime-pg/src/aggregate-sql.ts`: the `OFFSET` clause and
  its refusal; shared by `--store pg` and `--store pg-columns`.
- `apps/operate-server/src/report-analytics.ts`: `pivotKeyId`,
  `pivotShownColumnIds`, `pivotMarginNeeds`, `readMarginPages`, and per-level
  subtotals in `pivotOf`.
- `apps/operate-server/src/report-builder-routes.ts`: the page size and ceiling,
  the per-level subtotal plans, the paged reads.
- `apps/operate-server/src/report-builder-model.ts`: `PIVOT_MAX_ROW_FIELDS = 3`,
  `PIVOT_MAX_COLUMN_FIELDS = 2`, and the `pivotMargin` planning flag.
- `apps/operate-server/src/report-declared.ts`: a declared pivot takes the same
  limits.
- `apps/operate-server/src/report-grid-csv.ts`: cohort percentage columns and
  multi-level subtotal lines.
- `apps/operate-server/src/ai-design.ts`: the spec lines and
  `designReportTimeFieldIssues`.
- `apps/operate-web`: three row fields in the builder, subtotal rows at each
  level in the analytics view.

## What was verified

**Tests.** Each changed package's typecheck is clean and its suite passes:
`@crossengin/operate-runtime` 2,659 tests, `@crossengin/operate-runtime-pg`
1,033 (plus the new offset test), `apps/operate-server` 9,643,
`apps/operate-web` 6,045 (plus the new three-test file),
`@crossengin/testing` 840. New tests cover the offset clause and its refusals;
per-level subtotals; `pivotMarginNeeds`; `readMarginPages` stopping early,
reading to completion and stopping at the ceiling; a reference fake that honours
`groupOffset`; a three-row pivot identical on the database and record paths; a
2 by 2 pivot that answered 400 before; four row fields refused; the cohort
percentage columns in English and Arabic; three-row grid CSV; a subtotal with no
level read as level 1; declared pivots with three rows runnable and with four
rows or three columns not; and the designer refusing a missing time field, a
text field, a dotted path, and accepting a trait date field.

**Live, on PostgreSQL 16, on both stores, as the confined role.** A throwaway
cluster with two databases, one served with `--store pg` and one with
`--store pg-columns`, set up in compose order: owner, extensions,
`crossengin apply --confirm` with no failures, the app role script,
`document-indexes` (74 enforced), `column-schema` on the column-store database,
and the eraser role. The API connected as `crossengin_app` and its boot line
reported it confined. On each store:

- Twelve accounts were seeded and a three-row pivot (status, industry, region by
  tier) answered subtotals at levels 2 and 1 with the right figures (for example
  active 7 split pharma 4 and retail 3), `subtotalsComplete` and
  `marginsComplete` true. The JSON answer was byte-identical across the two
  stores.
- A saved three-row pivot exported a CSV with level-2 and level-1 subtotal
  lines; a 2 by 2 pivot answered 200 with three subtotals; four row fields
  answered 400; a cohort export carried `Period 0 %,Period 1 %` with `100,0`,
  and the Arabic export the Arabic headings; a table report still exported in
  the long form; the API description built.
- Paging: 25,000 suspended accounts named `aaa-…` and 50 active accounts named
  `zzz-…` were added (25,062 in all). A status by name pivot limited to 60 rows
  shows the 50 active names, which rank past 20,000 in the column order. It
  answered `marginsComplete: true` with 25,062 of 25,062 column groups read, in
  about 760 to 900 ms on `--store pg` and 870 to 1,130 ms on `--store
  pg-columns`. A filtered pivot whose shown columns fall in the first page read
  20,000 of 25,000 groups and stopped (465 to 537 ms and 560 to 835 ms). With
  the ceiling temporarily set back to 20,000 in the built output (and restored
  afterwards), the same wide pivot answered `marginsComplete: false` with 50
  column totals missing, in about 630 to 760 ms, which is the behaviour this
  change replaces. The wide pivot's answer was identical across the stores.

The AI designer check was not run live, because no model provider is configured
here; it is covered by unit tests only. The cluster was deleted afterwards.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Each margin page re-aggregates the whole base set, so a pivot reading five pages costs about five statements' work. A keyset page (`WHERE key > last`) over the ordered keys would make later pages cheaper; worth doing if wide pivots become common. | Reporting | 2027-03-31 |
| When the reader stops early, `marginReads.read` is less than `total`. That is correct (everything shown is complete) but a reader could take it for a cut; a field saying why it stopped would remove the doubt. | Reporting | 2027-03-31 |
| On a store without a read snapshot, pages are separate reads, so a row written between two pages can make a group appear twice or be skipped. Both shipped Postgres stores offer the snapshot. | Reporting | 2027-03-31 |
| The console's row-field picker offers a third row field even when the entity has too few groupable fields left; the server refuses correctly, the picker should not offer it. | Console | 2027-03-31 |
| A designer check for a funnel's `steps` naming states its lifecycle does not have is not part of this change. | AI | 2027-03-31 |
| The record-path cohort item left open by ADR-0646 is unchanged. | Reporting | 2027-03-31 |

## References

- ADR-0627 (pivot, funnel and cohort reports), ADR-0636 (margins as their own
  groupings), ADR-0646 (subtotals, grids and deliveries), ADR-0591 (totals in the
  database), ADR-0620 (one read snapshot per report).
