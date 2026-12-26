# ADR-0636: Pivot margins, two fields a side, one snapshot for a funnel, an earlier cohort range, and saved reports of every kind

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0578, ADR-0591, ADR-0598, ADR-0620, ADR-0627 |

## Context

ADR-0627 made declared pivot, funnel and cohort reports run, and left these open:

- A pivot showed no row or column totals, only the grand total.
- A pivot took one row field and one column field, because the builder's group limit was two.
- A funnel's steps and the report's own total were read in separate transactions, so a write
  between them could show a total that disagreed with the first step.
- A cohort showed the latest 60 cohorts, and nothing asked for an earlier range.
- A funnel and a cohort were computed in the database only, so the in-memory store and
  `--report-builder-in-memory` showed none.
- A saved report had no kind, so the report builder could save only tables.

## Decision

1. **A pivot carries its margins.** The answer has a total per row, a total per column and a grand
   total. Each margin is its own grouping (the row fields alone, the column fields alone, no
   fields), read beside the cells, and never added up from the cells: an average or a count of
   distinct values is that grouping's own figure, and money is totalled per currency, never across
   currencies. On the database path the margins are read inside the run's own read-only snapshot,
   so cells and margins describe one moment; on the record path they are computed from the records
   the run drained. A margin the run could not read leaves that row or column without one, and the
   answer says `marginsComplete: false` rather than showing a partial sum.
2. **Up to two row fields and two column fields.** `PIVOT_MAX_FIELDS_PER_SIDE = 2`. A pivot's
   `groupBy` lists its row fields first and then its column fields, and `pivot.rows` says how many
   are rows. The group limit is raised to four for a pivot only (`REPORT_MAX_GROUPS_ANY_KIND`); a
   table keeps two. Keys compare field by field with the builder's own group-key order. The
   20,000-group ceiling still applies to the cells, and the answer still says how many cells were
   shown of how many.
3. **A funnel reads its steps and its total in one snapshot.** On the database path each step's
   count is an aggregate statement read inside the run's own `REPEATABLE READ READ ONLY` snapshot,
   so a funnel run opens one snapshot where it opened two.
4. **A cohort can be asked for an earlier range.** The run routes take `cohortsBefore=<key>`, a
   period of the report's own cohort bucket (`2026-11` for a month, `2026-11-03` for a day,
   `2026` for a year). The answer shows the latest 60 cohorts before that key, says which range it
   shows (`range.before`) and the key to ask for to go back further (`earlier`), or null when there
   is nothing earlier. A repeated parameter, a parameter on a report that is not a cohort, or a key
   of the wrong shape is 400 `report_request_invalid`. On a bounded range the count of records with
   no cohort date is not shown, because it is not a property of the range.
5. **A saved report carries a kind.** The definition gains an optional `kind` (`table`, `pivot`,
   `funnel`, `cohort`) and the parameters of that kind (`pivot: {rows}`,
   `funnel: {steps, window}`, `cohort: {activityField, retentionFilters, retentionBuckets}`).
   Absent means a table, so a saved report stored before this reads back unchanged, with no
   migration. A declared report is translated into the same shape, so one function
   (`analysisOfDefinition`) lays out a saved report, a declared report and a preview. A saved
   report of any kind is run as its viewer, through the entity's own list handler, exactly as a
   table is, and may be shared and scheduled. A definition whose parameters do not match its kind
   (a table with funnel steps, a funnel with groups, a pivot with sort keys, a cohort on a field
   that is not a date) is refused `report_definition_invalid`.
6. **A funnel and a cohort are computed on the record path too.** When a report cannot take the
   database path, each funnel step is counted by draining the entity's own list with that step's
   conditions and every step before it, as the viewer, so the filter grammar is the list handler's
   and is not written a second time. The window is applied to the records' `created_at`. A cohort
   cuts its cohorts from the run's records with the builder's own date bucket, and reads its
   retention conditions as another list drain. A count the record path cannot finish is not
   guessed: past the read ceiling the answer is `read_ceiling`, and a condition the viewer's list
   cannot apply is `filter_not_served`. The answer names the path it took.
7. **The console** renders row, column and grand totals and multi-field pivots, says when figures
   were read record by record, pages a cohort back and forward, and the report builder lets a
   person pick the kind and edit its parameters (row and column fields for a pivot; named steps,
   each with its own conditions, and a window for a funnel; the cohort date, period, later date,
   number of periods and retention conditions for a cohort). Every new string is in the English
   and Arabic catalogs.

## Alternatives considered

- **Add up the cells to make the margins.**
  - **Pros:** no extra statements.
  - **Cons:** wrong for an average, a minimum, a maximum and a count of distinct values, and wrong
    whenever a cell is withheld or the cells were cut at the ceiling.
  - **Why not:** a total has to be the grouping's own figure.
- **A separate kind of saved report record, with its own table.**
  - **Pros:** each kind's parameters in their own columns.
  - **Cons:** a migration, a second store, and two read paths for one report.
  - **Why not:** the parameters ride on the definition, which is already a JSONB document, and an
    optional field keeps every stored report readable.
- **Refuse a funnel and a cohort on the record path, as before.**
  - **Pros:** no new code path.
  - **Cons:** a deployment on the in-memory store, or one running `--report-builder-in-memory`,
    can save a funnel it can never see.
  - **Why not:** draining the viewer's own list per step reuses the list handler's filters, so the
    record path computes the same counts without reimplementing the grammar, and it refuses by name
    when it cannot finish.
- **Page cohorts by offset.**
  - **Cons:** an offset moves when a new cohort appears.
  - **Why not:** a key of the cohort's own bucket names a fixed place.

## Consequences

- **Positive:** a pivot can be read and checked against its own totals; a funnel's figures agree
  with each other; a cohort's history is reachable; people can build all four kinds themselves.
- **Negative:** a pivot run makes two more aggregate statements (row and column margins); a funnel
  on the record path drains the list once per step, so its cost grows with the number of steps.
- **Neutral:** the 400 sentence shared by the report routes now reads "The request is not what this
  route takes.", since a run route's query can be refused too.
- **Reversibility:** the new fields are optional; removing them leaves stored reports readable as
  tables.

## Implementation notes

- `apps/operate-server/src/report-builder-model.ts`: `REPORT_KINDS`, the kind parameters, the
  limits, `reportKindOf`, `tableDefinitionOf`, and the kind-shape checks in `planReport`.
- `apps/operate-server/src/report-analytics.ts`: `pivotOf` lays out cells and margins with tuple
  keys.
- `apps/operate-server/src/report-declared.ts`: a declared report is translated to the kind shape;
  `analysisOfDefinition` lays out any definition.
- `apps/operate-server/src/report-builder-routes.ts`: `RunExtra` reads a margin, the funnel steps
  or the cohort grid inside the run's own snapshot (database path) or over its drained records
  (record path); `cohortRangeOf` reads `cohortsBefore`.
- `apps/operate-web`: `lib/report-builder.ts` (kind helpers, answer types),
  `components/ReportAnalyticsView.tsx`, `app/reports/builder/[id]/page.tsx`,
  `app/reports/builder/declared/[id]/page.tsx`, and both `reportBuilder` catalogs.

## Verification

- `pnpm --filter @crossengin/operate-server test`: 9,362 tests. Two failed on the first run: the
  route-refusal agreement test (the 400 sentence differed from the schedule routes'; both now use
  one sentence) and `http-listener` closeListener (a connection reset while a live server and a
  database ran on the same machine; it passed when run again). The report test files, the refusal
  agreement test and the listener test pass. `pnpm --filter @crossengin/operate-server typecheck`
  is clean.
- `pnpm --filter @crossengin/operate-web test`: 5,860 tests in 45 files pass, including catalog
  parity and the literal scan; `typecheck` is clean.
- New tests: margins computed as each grouping's own figure (an average's margin is not the mean
  of the cells), two fields a side, a withheld measure withheld in the margins too, database and
  record paths giving the same pivot, funnel and cohort, a funnel opening one snapshot, a cohort's
  earlier range on both paths (including paging back through 62 daily cohorts), the kind-shape
  refusals, and saved pivot, funnel and cohort reports run as a second person.
- Live, on PostgreSQL 16 in compose order (`crossengin apply`, `app-role.sql`, `column-schema` on
  `pg-columns`, `eraser-role.sql`, `document-indexes` on `pg`), the API connecting as
  `crossengin_app`, on `--store pg` and on `--store pg-columns`: a tenant, an `erp_admin` and a
  `sales_manager` with passwords and sessions, and eight accounts. A grouped table report as the
  control (database path). A pivot of accounts by status and industry (rows) and country
  (columns): database path, one snapshot, row totals 3/1/1/1/2, column totals AE 4, EG 1, SA 3,
  grand total 8, margins complete. A funnel saved by the administrator (not churned → pharma → in
  the UAE, created in the last 30 days) and shared with the entity's readers, read back with its
  kind and run by the sales manager: database path, one snapshot, 7 → 4 → 3. A table definition
  carrying funnel steps refused `report_definition_invalid`. A saved report with no kind read back
  with no kind and ran as a table. The same flow on `pg-columns` with `--report-builder-in-memory`
  gave the same pivot and funnel on the record path. The cluster was deleted afterwards.
- Not verified: the console pages in a browser (the builder and the analytics view were checked by
  the typechecker, the literal scan and the catalog parity tests only).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A pivot shows no subtotal per first row field when there are two; only each full row and the grand total. | engineering | 2027-06-30 |
| A margin past 5,000 groups is not read, so a very wide pivot shows `marginsComplete: false` for the rest. | engineering | 2027-06-30 |
| A funnel on the record path drains the list once per step, up to the read ceiling each time; the steps are not read at one moment there. | engineering | 2027-12-31 |
| Export (CSV) and a scheduled delivery are still the long form of the underlying run, not the pivot, funnel or cohort grid (ADR-0627's open question). | engineering | 2027-06-30 |
| A funnel's window is still an entry window on `created_at` (ADR-0627's open question). | engineering | 2027-12-31 |

## References

- ADR-0578 (report builder), ADR-0591 (totals in the database), ADR-0598 (declared reports),
  ADR-0620 (one snapshot, group-key order), ADR-0627 (pivot, funnel and cohort reports).
