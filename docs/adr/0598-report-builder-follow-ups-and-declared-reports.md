# ADR-0598: Report builder follow-ups, and a manifest's own reports run

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0578, ADR-0591, ADR-0582, ADR-0345, ADR-0340, ADR-0373, ADR-0388, ADR-0532 |

## Context

ADR-0591 moved a saved report's groups and totals into the database and left six open questions.
Register item P1.12 (in `CLAUDE.md`) records a seventh, larger gap: a manifest's `reports` section is
validated and hashed and read by no request path.

1. **Detail reports read every record in memory.** A report that lists rows drained the list as the
   viewer, up to 20,000 records, then sorted and cut in JavaScript. Past the ceiling its totals were
   partial.
2. **The row-policy fallback was all or nothing per entity.** If the entity's list grant named any
   ABAC obligation, the report read records — even when the evaluator answers that obligation from the
   principal alone, in which case the list either serves every row or refuses the request whole.
3. **The two paths disagreed about a corrupt stored value.** On the document store a `total` of
   `"n/a"` made the record path answer `500 page_unreadable`, while the database path counted it in
   `unreadableValues` and answered.
4. **A time-of-day field could not be grouped.** The builder cut dates and instants by day, month or
   year; a `time` field had no bucket at all.
5. **A cut kept the first groups by key.** When a report had more groups than the 20,000 a run reads,
   the database returned the first 20,000 by key, so a report sorted by a total showed an arbitrary
   slice rather than its top groups.
6. **A workspace rule resolved callees by name across the workspace.** `pg-unreadable-rows.ts` bound a
   call to any function of that name anywhere, so naming a function in one file changed another file's
   verdict. ADR-0591 had to rename `keyOf` to `typedGroupKey` to get around it.
7. **P1.12.** `manifest.reports` was served to nobody. A pack or a company design could declare
   reports and nothing ran them.

## Decision

### 1. Detail reports from the database, rows through the list

A detail report's totals and row count come from the same aggregate statement as a report of totals.
Its rows come from **the entity's own list handler, run as the viewer**, with the report's sort passed
as the list's `?sort=&order=` and pages read with the list's own cursor until the report's limit. So
nothing about ordering or paging is re-implemented: the list appends its id tie-break, seals and opens
its own cursor, withholds the fields the viewer may not read, and answers its own refusals.

The list sorts by one field, so the database path is taken only when the report's order is one the
list serves:

- one sort key that is one of the list's sortable fields; or
- no sort key, in which case the rows come in the list's default order.

Anything else (two sort keys, a column the list does not sort by) is computed record by record and
the answer says `sort_not_expressible` with the field. The store is also asked whether a page can be
ordered by the sort field at all (`EntityAggregateQuery.orderableFields`, answered by the list's own
column adapter), so a ciphertext column — which the column store drops from `ORDER BY` silently —
declines to the record path rather than showing rows in an order nobody asked for.

**A detail report with no sort now shows its rows in the entity list's default order on both paths**,
where the record path used to order by id. This is what lets such a report use the list page. It is
applied only when the viewer may read every field of that default order; otherwise the report keeps
the id order, since ordering rows by a value withheld from the reader would disclose it.

### 2. The row-policy fallback asks the evaluator for this request

`RecordQuerySurface.listDropsRowsFor(principal, entity)` answers whether the record-free decision on
the entity's list is `deferred` — the one case where the list drops rows one at a time (ADR-0345). The
route asks it per request and reads records only then. An obligation the evaluator answers without a
record either serves every row or refuses the list, and the one-row probe the route already runs
answers that refusal first. The manifest-level check in `pushdownFor` is gone, so fail-closed behaviour
is unchanged: an obligation that does drop rows still sends the report down the record path, which
counts only the rows the list admits.

### 3. Both paths count a corrupt stored value

`keepingUnreadableStoredValues(fn)` (new, `operate-runtime/src/unreadable-stored-values.ts`) runs a
report's reads inside an `AsyncLocalStorage` scope. Inside it, the decimal and datetime wire
decorators' **read** methods (`list`, `listPage`, `get`) put a frozen marker
`{unreadableStoredValue: true, entity, field}` where an unrenderable stored value was, instead of
throwing. The record path's arithmetic already treats a present value it cannot read as unreadable, so
both paths now count the same value once and answer. Three properties keep it narrow:

- it is scoped, never ambient — only the report run's own reads see a marker, and a list page served
  to anyone else still refuses with `500 page_unreadable`;
- writes and inbound values still throw, so a marker can never be stored;
- the marker carries no stored text, only the entity and field.

A shown cell holding a marker renders as empty, on both paths. With this, the document store's date
casts in the aggregate statement are guarded the way the list's sort guards them (a real calendar
date, not just the shape), and a present date that is not one is counted as unreadable in a date
measure, matching the record path.

### 4. Group by hour or hour-and-minute

`hour` and `minute` are buckets for a `time` field, on both paths. The database groups on the time in
its canonical `HH:mm:ss` spelling (a `TIME` column's own text on the typed store, a guarded cast on the
document store) cut to two or five characters; a present value that is not a time of day is counted
unreadable and grouped under no key. A time field may also be grouped exactly. The calendar buckets
stay refused on a time field and the time buckets on a date or instant, by name. The console offers
the time buckets on a time field, and a `time` field is a `time` input in forms (it was plain text).

### 5. A cut keeps the first groups by the report's sort

The report's sort is passed to the store as `EntityAggregateQuery.order`: a group key, the record
count, or a measure figure (sum, minimum, maximum or average, over all parts or over the first currency
for transaction money, with the empty-sum rule the record path uses). The statement orders groups by
those terms, then by every key ascending, before `LIMIT`. Group keys are ordered as the record path
compares them — a numeral by value, otherwise by byte order — so the slice a cut keeps is the slice the
record path would have shown, wherever the keys are all numerals or none are.

### 6. The workspace rule resolves within the file and package first

`pg-unreadable-rows.ts` now resolves a callee in this order: the same file, the same package (when the
name is unique there), then the function the file **imports** under that name (a relative import, or a
workspace package by name). A name defined only in a package the file does not import resolves to
nothing. Before and after verdicts were compared over all 189 sites: the only change is one evidence
detail in `platform-users.ts` (two callees that were unresolved now resolve to the function the file
imports), and no verdict moved.

### 7. A manifest's reports are built-in reports (P1.12)

`report-declared.ts` translates each declaration once per gateway into the report builder's own
definition, or says why it does not run:

- `tabular` → a detail report (columns, one step through a reference) or, with `groupBy`, a grouped
  report whose sort may name a total by its declared name;
- `timeseries` → a report grouped by the time field cut by day, month, year, hour or minute, plus up to
  one more group;
- `kpi` → a report of its one total; a comparison period, sparkline and threshold are presentation this
  engine does not compute, and the entry names each one it leaves out (`omitted`).

Filters map onto the list grammar (`neq` → `ne`, `between` → `gte` and `lte`, `in` joined by commas);
the aggregations are `count`, `sum`, `avg`, `min` and `max`. **Whatever the engine cannot compute is
listed as not runnable with its reason, never hidden and never approximated**: `pivot`, `funnel`,
`cohort` and `custom` kinds; `count_distinct`, `median` and `p95`; `week` and `quarter` buckets; `nin`,
`starts_with`, `ends_with`, `is_null` and `is_not_null` filters; a path more than one step; a list
longer than 5,000 rows; columns beside a grouping that are not its groups.

A declared report runs **as the viewer** through the same plan and run as a saved report, so the
entity grant, field withholding, the row policy and the database path all apply. Its own
`permissions` grant is enforced over the viewer's effective roles (inheritance followed, an undeclared
role contributing nothing). **A grant that carries an ABAC policy key is listed as not runnable**
(`obligation_not_discharged`): no surface here discharges an obligation on a report grant, and running
it would serve the grant with its qualifier removed.

`GET /v1/report-builder/reports` answers `declared` beside `data`, each entry read-only
(`builtIn: true`, `canEdit: false`) with its definition or its reason. `GET
/v1/report-builder/declared/{reportId}/run` and `/export` run it; a report the caller may not see is
`404 report_not_found`, one listed as not runnable is `409 report_not_runnable` with the reason. The
console lists them under **Built-in reports** with the reason for any that does not run, in English
and Arabic, and runs one on its own page. `MANIFEST_SECTION_REACH.reports` is `served` now (11 served,
4 validated only, 2 unread), and the ABAC survey's note says the report builder lists such a report as
not runnable.

## Alternatives considered

- **Detail rows by a database `LIMIT` in the aggregate statement.**
  - **Pros:** one statement for rows and figures.
  - **Cons:** re-implements the list's sort expressions, NULL placement, id tie-break, keyset cursor,
    field projection and withholding a second time.
  - **Why not:** the list already does all of it as the viewer; two implementations of one order would
    drift.
- **Keep the manifest-level ABAC check and add a per-key "never drops rows" declaration.**
  - **Why not:** the evaluator already answers the question for this principal; a declaration beside
    it would be a second spelling that can disagree with the answer.
- **Refuse the record path's corrupt value on both paths instead.**
  - **Why not:** it makes the database path refuse a whole report for one row it can count, and the
    answer already names the count.
- **Run every declared report by approximating what the engine lacks** (a week as seven days, a median
  as an average).
  - **Why not:** a figure under a declaration's name computed some other way is a wrong answer.
- **Hide declared reports that do not run.**
  - **Why not:** a declaration nobody can see is the defect P1.12 records.

## Consequences

- **Positive:** a detail report's totals cover every matching record, not the first 20,000; reports on
  entities whose obligations never defer keep the database path; the two paths answer a corrupt value
  the same way; time-of-day fields group; a cut report shows its top groups; a manifest's reports run.
- **Negative:** a detail report's rows and its totals come from separate statements, so a write between
  them can make the row count and the rows disagree by that write. A database-path detail report orders
  rows as the list does (the store's collation and NULL placement) where the record path compares in
  JavaScript; the parity tests run on the in-memory store, where the two agree.
- **Neutral:** a detail report with no sort shows rows in the list's default order rather than by id,
  and a row with no value in the sort field comes last in either direction on both paths, where the
  record path used to put it first when sorting descending.
- **Reversibility:** each part is local and can be removed on its own; no stored data changes and no
  catalog table moves.

## Implementation notes

- `packages/operate-runtime/src/entity-aggregate.ts`: `time` group kind, `hour` and `minute` buckets,
  `AggregateOrderSpec`, `order` and `orderableFields` on the query.
- `packages/operate-runtime-pg/src/aggregate-sql.ts`: `guardedDateText`, `guardedTimeText`, key order,
  order terms, the `orderableFields` check against the list adapter; the two store adapters gain
  `timeText`.
- `packages/operate-runtime/src/record-query.ts`: `listDropsRowsFor`.
- `apps/operate-server/src/report-pushdown.ts`: the detail and order decisions,
  `detailFromAggregate`; `report-builder-model.ts`: time buckets, the default-order rule,
  `finishDetailReport` shared by both paths; `report-builder-routes.ts`: the list-row reader, the run
  scope, the declared routes; `report-declared.ts`: the translation and the grant check.
- `packages/kernel/src/manifest/sections.ts`: `reports: "served"`.
- A `time` field is a `time` input in the UI schema (`UiInputType`).
- `report_not_runnable` is in the console's refusal catalogs in both languages (the sixteenth
  workspace rule compares them with the request path).

### Verified

Unit and route tests: `aggregate-sql.test.ts` (time buckets, order terms, the `orderableFields`
decline, date unreadable); `report-pushdown.test.ts` (26) with the reference aggregating store, now
including time grouping and ordering: three detail shapes computed both ways and compared, the cut and
truncation, the orderable-field decline, two-key and unsortable sorts sent to the record path, the
evaluator that answers without a record keeping the database path, the deferred one falling back,
hour and minute groups both ways with one unreadable time counted, a corrupt decimal counted on both
paths for a grouped and a detail report, and a sorted cut keeping the top groups;
`report-declared.test.ts` (14) for the translation, the grant and the routes; `record-query.test.ts`
for `listDropsRowsFor`; `decimal-store.test.ts` for the scope (a marker inside, a throw outside, a
write refused inside); the workspace rule test for the import-scoped resolution.

Live, on PostgreSQL 16 in compose order — the catalog applied by the CLI, `app-role.sql`,
`eraser-role.sql`, `document-indexes`, and for the typed store `column-schema --grant-to
crossengin_app` — with the API as the confined `crossengin_app` role and `--tenant-status-gate` on,
over a manifest of ERP Core plus a `time` field on `Invoice` and four declared reports (a grouped
tabular report granted to two roles, a detail list, an hourly series, a pivot). 400 invoices in three
currencies were created through the API on each store. The same requests were sent to a server on the
database path and then to one started with `--report-builder-in-memory`:

- on **both** `--store pg` and `--store pg-columns`, nine report shapes (by currency, by hour, by
  minute, by exact time, a detail report sorted by invoice number with a column read through a
  reference, a detail report in the list's default order, a filtered detail report cut at 10, a detail
  report with two sort keys, and 400 groups sorted by a total) and the three runnable declared reports
  returned **identical bodies on both paths** apart from the `aggregation` field; the detail reports
  and the grouped reports took the database path, the two-key detail report took the record path with
  `sort_not_expressible`;
- on the document store, with one stored `total` of `"n/a"` and one `cutoff_time` of `"25:99"` written
  as the owner, both paths answered 200 and counted the same unreadable values (one for the total, one
  for the time), where before this change the record path answered `500 page_unreadable`; the entity's
  own list page over the same row still answers `500 page_unreadable`, so the scope does not reach it;
- the declared pivot answered `409 report_not_runnable` with `kind_not_runnable`; an HR manager, whom
  the grouped report's grant does not name and who may not list invoices, got
  `404 report_not_found`; the declared list exported as CSV;
- the boot line read "the manifest declares 4 report(s) … 3 runnable, 1 listed as not runnable with
  the reason".

The first live comparison found one difference the unit tests had not: a detail report sorted
descending put a row with no value **first** on the record path and **last** on the database path,
because every store orders a list page with no value last in either direction (ADR-0333). The record
path's detail sort now does the same, and a unit test holds it.

The cut at the group ceiling, the evaluator that defers to a record, and a ciphertext sort field were
not exercised live (no flag lowers the ceiling, and neither ERP Core nor any shipped pack declares a
list obligation or an encrypted field); they are covered by the route tests above.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A detail report with two sort keys still reads records, because the list sorts by one field; a multi-key list sort would serve it. | engineering | 2027-06-30 |
| A detail report's row count and rows come from two statements; one snapshot (a repeatable-read transaction around both) would make them agree under concurrent writes. | engineering | 2027-06-30 |
| Group keys in a column mixing numerals and text are ordered numerals first in SQL; the record path compares pairs, so the two orders can differ on such a column. | engineering | 2027-06-30 |
| A time of day with more than six fractional digits is not a time the document store's guarded cast reads; the record path keeps its string. | engineering | 2027-06-30 |
| Declared reports are translated from the gateway's manifest only; a declared report's own `label` is shown, but its `schedule` is not run (a saved report's schedule is, ADR-0582). | engineering | 2027-06-30 |
| A KPI's comparison period and sparkline, a pivot, a funnel and a cohort have no engine; each needs one before its declarations can run. | engineering | 2027-12-31 |
| `CLAUDE.md` still records the section census as 10 served and 5 validated only; it is 11 and 4 now. | engineering | 2027-01-31 |

## References

- ADR-0578 (report builder), ADR-0591 (totals in the database), ADR-0582 (scheduled reports),
  ADR-0345 (row filtering), ADR-0340 (ABAC obligations), ADR-0373 (unreadable rows), ADR-0388
  (section census), ADR-0532 (Arabic console).
