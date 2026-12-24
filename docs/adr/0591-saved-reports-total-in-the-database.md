# ADR-0591: Saved reports total in the database

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0578, ADR-0582, ADR-0345, ADR-0359, ADR-0528, ADR-0367, ADR-0332, ADR-0334, ADR-0373 |

## Context

The report builder (ADR-0578) computes a grouped or totals report by reading the entity's list as the
viewer, page by page, and folding the rows in the server. Scheduled reports (ADR-0582) run the same
code. The read stops at 20,000 records (`REPORT_READ_CEILING`), so a report over more rows than that
is partial, and says so; under it, every report costs one HTTP-handler page per 500 records plus the
JSON for every row.

What was missing is the database doing the arithmetic. Postgres can group and sum a tenant's rows in
one statement, on both stores: the document store (`--store pg`, JSONB in
`meta.operate_entity_records`) and the typed store (`--store pg-columns`, one table per entity).

Several properties of the record path have to survive the move, because each one is a decision an
earlier ADR made:

- the report runs as the viewer, under their tenant's context, with their entity grant and their field
  redaction; a field they may not read is withheld and named;
- a record policy on the list grant drops rows per record (ADR-0345), which a `GROUP BY` cannot do;
- a filter means what the list's filter means, and one the store cannot serve is refused, never
  dropped (ADR-0359);
- money is summed per currency, at the currency's minor unit, never across currencies and never as a
  float (ADR-0528, ADR-0332);
- a column held as ciphertext (`encryptAtRest`) cannot be grouped, compared or summed in SQL;
- a group label read through a reference still works.

Writing it also showed a defect in the record path: in grouped mode a value that could not be read
was counted twice, once for its group's totals and once for the report's totals, so
`unreadableValues` was double what it should have been.

## Decision

Grouped and totals reports are computed by the database when they can be, and by the record path
otherwise, and every answer says which path it took and why.

1. **A seam, not a store method.** `EntityAggregator.aggregateRecords(tenantId, entity, query)` in
   `operate-runtime/src/entity-aggregate.ts`. `PostgresEntityStore`, `ColumnMappedEntityStore` and
   `TenantColumnStoreRouter` implement it; the in-memory store does not. It is a separate interface
   because the store decorators (list value types, decimal and datetime wire types, the unit of work)
   are built with `Object.create` and a new `EntityStore` method would have to be forwarded by every
   one of them. `entityAggregatorFor(store, manifest)` finds the aggregating store and supplies the
   manifest's list value types, exactly as the list path does.
2. **One statement, built from the list's own SQL.** `buildAggregateSql`
   (`operate-runtime-pg/src/aggregate-sql.ts`) asks `buildListSql` for the `WHERE` clause, so a filter
   is the list's filter, and reads each field through the store's own adapter. The statement is one
   `SELECT` over one snapshot:
   - a `MATERIALIZED` CTE evaluates every per-row expression once (group keys, the currency, and each
     measure with whether it was present);
   - a second CTE groups by the keys and the currency, so every figure is per currency;
   - the outer query folds the currency parts of each group into one JSON array, counts the groups
     with `count(*) OVER ()`, orders by the keys and stops at the group ceiling.
   Each value is rounded to its field's scale with `round(v, scale)`, which rounds half away from zero
   like the record path's `quantizeDecimal`, and every figure comes back as `numeric` text. The route
   folds those strings into the same accumulators the record path uses and finishes the report with the
   same functions (`finishGroupedReport`, `finishTotalsReport`), so the two paths cannot disagree about
   formatting, averages or the functional-currency total.
3. **The list handler answers first.** Before the store is asked, the route dispatches the entity's
   list handler as the viewer for one row with the report's filters. The grant, every gate on the list
   route (tenant status, entitlement), the list's filter refusals and the store's own refusals answer
   exactly as they do on the record path's first page; a refusal there is the report's answer. The
   plan has already withheld and refused by the viewer's redaction set, so a withheld field is never
   asked of the store.
4. **The record path when the database cannot give the same answer**, with the reason in the response
   (`aggregation: {path: "memory", reason, field}`):
   - `detail_report`: a detail report lists rows, so there is nothing to total;
   - `row_policy`: the list grant carries any ABAC obligation, because which ones drop rows is the
     evaluator's answer per request (ADR-0345);
   - `encrypted_at_rest`: a group, measure or filter names a ciphertext column (the typed store);
   - `filter_not_expressible`: the store would refuse a filter on the list, or a filter key is one of
     the list's own parameters (`q`, `limit`, `sort`, …), which the list does not read as a filter;
   - `group_not_expressible`: a group on a time-of-day field;
   - `not_a_column`, `unsafe_field_name`, `store_does_not_aggregate`, `pushdown_disabled`.
   `--report-builder-in-memory` turns the database path off.
5. **Groups are bounded and a cut is said.** At most 20,000 groups (`REPORT_GROUP_CEILING`) come back.
   When there are more, a second statement with no groups computes the totals over every record, the
   response carries `aggregation.groupsComplete: false` and `truncated: true`, and `rowsTotal` is the
   real number of groups. The console says how many groups exist and how many are shown.
6. **The record path's double count is fixed.** In grouped mode the totals are now the merge of the
   groups' accumulators, so an unreadable value is counted once.

The response's `scan.recordsRead` is the number of records the database totalled, and `scan.complete`
is true on that path.

## Alternatives considered

- **Add `aggregate` to `EntityStore`.**
  - **Pros:** one interface.
  - **Cons:** five decorators would each have to forward it, and forgetting one would make that
    store silently lose the database path or, worse, bypass a decorator's value typing.
  - **Why not:** a separate seam found by `entityAggregatorFor` cannot be forgotten by a decorator.
- **Compute in the database, apply ABAC by filtering afterwards.**
  - **Pros:** keeps the database path for entities with a record policy.
  - **Cons:** a total over rows the viewer would not be shown cannot be corrected after the fact.
  - **Why not:** the record path is right and the cost is speed, not correctness.
- **Return rows and group them in the server.** This is the existing record path; it is kept as the
  fallback and for detail reports.
- **Sum in `double precision` or as JS numbers.** Rejected: ADR-0332 made money exact decimal text end
  to end.
- **Separate statements per figure.** Not measured; rejected because each would read a different
  snapshot and the figures of one group could disagree.
- **An inlined CTE.** Postgres inlines a CTE referenced once, and then evaluates each column expression
  again in every aggregate that reads it. On 6,000 JSONB invoices this measured 300–360 ms against
  95–150 ms materialized, on the same loaded machine; on the document store, where a numeric or instant
  read is a guarded cast of several regular expressions, that difference is the whole gain.

## Consequences

- **Positive:** a grouped or totals report covers every matching record, not the first 20,000, and is
  faster on both stores (measured below). Scheduled reports gain the same. The record path's
  unreadable count is right.
- **Negative:** two code paths compute one answer. A test runs both over one fixture and compares the
  whole response; the live check does the same through HTTP. A corrupt stored value on the document
  store is now counted in `unreadableValues` on the database path, where the record path refuses the
  page with `500 page_unreadable` because the store's decimal decorator cannot read the row. The
  database answer is the more useful of the two, and it differs.
- **Neutral:** the probe and the aggregate are two statements, so two snapshots; a write committed
  between them can be in the totals and not in the probe. When groups are cut, the totals statement is
  a third snapshot.
- **Reversibility:** `--report-builder-in-memory` restores the old behaviour per deployment with no
  data change; removing the seam is a code change only.

## Implementation notes

- `operate-runtime/src/entity-aggregate.ts`: the query, result and decline types and
  `entityAggregatorFor`.
- `operate-runtime-pg/src/aggregate-sql.ts`: `buildAggregateSql`, `readAggregateRows`,
  `runAggregateSql`. `entity-ops.ts` gains `documentAggregateFields` and `aggregateOp`;
  `column-store.ts` gains `aggregateFields` (a `NUMERIC`/integer column is summed as itself, a
  `TIMESTAMPTZ` read as itself, a `DATE` rendered with `to_char`, and only a text column treats `''`
  as absent) and `aggregateRecords`; `tenant-store-registry.ts` routes per tenant, keeping the
  plaintext-fallback refusal.
- `apps/operate-server/src/report-pushdown.ts`: `pushdownFor` (plan to aggregate query, or the reason
  not to) and `reportFromAggregate` (aggregate result to the model's accumulators).
  `report-builder-routes.ts` runs the probe, the aggregate and the fallback; `server.ts` supplies the
  aggregator to the route facts; `cli.ts` and `node.ts` add `--report-builder-in-memory` and say the
  path in the `[report-builder]` boot line.
- Instants are bucketed and rendered in UTC (`to_char(... AT TIME ZONE 'UTC', ...)`), matching the
  record path's `toISOString()`. Date minimum and maximum use `COLLATE "C"`.
- On the document store a value that does not parse as its type is counted as unreadable through the
  same guarded casts the list's sort uses (ADR-0334).
- The workspace rule over multi-row reads resolves a callee by its name across the workspace, so a new
  module-level `keyOf` in `report-pushdown.ts` made another file's site unresolvable; it is named
  `typedGroupKey`.

### Verified

Unit tests: `aggregate-sql.test.ts` (11), `entity-aggregate.test.ts` (3), four new
`column-store.test.ts` cases (encrypted group, measure and filter declined by name; a missing column
declined; a typed sum with no text round trip), and `report-pushdown.test.ts` (14) with a reference
aggregating store: six report shapes computed both ways and compared field by field, tenant isolation,
a viewer with no list grant refused before the store is asked, a withheld field never asked, the
record-policy fallback through the real gateway with an ABAC evaluator, the reserved-parameter
fallback, and the group ceiling.

Live, on PostgreSQL 16 in compose order (catalog applied, `app-role.sql`, `eraser-role.sql`,
`document-indexes`, and for the typed store `column-schema --grant-to crossengin_app`), with the API as
the confined `crossengin_app` role, two servers side by side, one with `--report-builder-in-memory`,
over two tenants holding 6,000 and 6,007 invoices across three currencies (EUR, USD, KWD):

- five report shapes (by customer and currency through a reference label, by issue month with a date
  minimum and an instant maximum, by created year and state with an `in` filter, totals with a numeric
  filter, and 6,000 groups by invoice number limited to 10 shown) returned identical bodies on both
  paths, on both stores; both stores returned the same totals as each other;
- median timings, database against record path, on a machine at load average 11 on 4 cores:
  document store 194/380, 205/364, 103/153, 132/231 and 352/478 ms; typed store 148/636, 67/438,
  49/258, 53/395 and 318/648 ms;
- tenant A read 6,000 invoices and tenant B 6,007 with different totals; a viewer with no list grant
  on invoices was refused `403 report_entity_not_listable`; an unknown filter field was refused 400;
- a stored `total` of `"n/a"` on the document store: the database path answered with
  `unreadableValues: 1`, the record path with `500 page_unreadable` (above).

The group ceiling and the record-policy fallback were not exercised live (no flag lowers the ceiling,
and no shipped pack declares a list obligation).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Detail reports still read records; a database `LIMIT` with the list's sort would serve them, at the cost of re-implementing the list's cursor rules. | engineering | 2027-03-31 |
| The ABAC fallback is all or nothing per entity; an evaluator that could say "this obligation never drops rows" would let most entities keep the database path. | engineering | 2027-03-31 |
| Should the record path also count a corrupt stored value as unreadable rather than refusing the page, so the two paths agree? | engineering | 2027-03-31 |
| A group on a time-of-day field is not expressible yet. | engineering | 2027-06-30 |
| When groups are cut, the shown groups are the first by key, not the first by the report's sort, because the sort may name a figure; sorting in SQL would need the figure expressions in `ORDER BY`. | engineering | 2027-03-31 |
| The workspace rule resolves callees by name across the workspace, so naming a function elsewhere can change an unrelated file's verdict. | engineering | 2027-03-31 |

## References

- ADR-0578 (report builder), ADR-0582 (scheduled reports), ADR-0345 (row filtering), ADR-0359 (list
  surfaces refused, not dropped), ADR-0528 (money at the minor unit), ADR-0332 (decimal wire type),
  ADR-0334 (guarded casts), ADR-0367 (bounded reads), ADR-0373 (unreadable rows).
