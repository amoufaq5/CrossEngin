# ADR-0620: Report engines — several sort keys, one snapshot, one group-key order, KPI periods and declared schedules

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-25 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0578, ADR-0582, ADR-0591, ADR-0598, ADR-0612, ADR-0511, ADR-0500, ADR-0333 |

## Context

ADR-0598 left five open questions on the report builder:

1. A detail report sorted by two or more keys read every record and sorted them in the server,
   because an entity's list endpoint sorted by one field.
2. A detail report's row count and totals came from one statement and its rows from another, so a
   write between the two could show a count that disagrees with the rows.
3. Group keys in a column mixing numerals and text were ordered one way by the database (numerals
   first by value, then text in byte order) and another way by the record path (a pairwise compare:
   numbers if both read as numbers, text otherwise). The second is not even a total order on such a
   column (`9 < 10`, `10 < B`, `B < 9`), so the two paths could show the same groups in different
   orders.
4. A report a manifest declares could carry a `schedule`, and nothing ran it. A saved report's
   schedule runs as its owner (ADR-0582); a declared report has no owner.
5. A KPI report's `comparison`, `sparkline` and `threshold` were accepted by the contract and
   reported as not computed.

ADR-0612 had already added a read-only snapshot option to `PgConnection.transaction`
(`BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`), which question 2 needs.

## Decision

**1. Several sort keys on the list endpoint.** `?sort=a,b&order=asc,desc` sorts an entity list by up
to three keys (`MAX_LIST_SORT_KEYS`, the report builder's own `REPORT_MAX_SORTS`). `order` names one
direction for every key or one per key. The sort is honoured only whole: every key sortable, none
repeated, and a matching `order`; otherwise the list keeps its default order, exactly as it does for
an unsortable one-key `?sort`. One key reads as it always did (`order=desc` is descending, anything
else ascending). Both stores already serve a multi-key order (a view's default sort can have several
keys), so neither store changed. The OpenAPI document describes `sort` and `order` as patterns rather
than an enum. A detail report whose keys are all sortable now takes the database path with its rows
from the list in that order; one with an unsortable key still reads records and names the key
(`sort_not_expressible`).

**2. One snapshot for a database run.** A store that can open a read snapshot implements
`ReadSnapshotStore.withReadSnapshot(tenantId, fn)`; both Postgres stores do, through
`withTenantContext(..., SNAPSHOT_READ_ONLY)`, and the per-tenant router forwards to the store serving
the tenant (refusing a plaintext fallback for an encrypted entity as its other paths do).
`withEntityUnitOfWork` exposes `readSnapshot`, which joins every entity operation for that tenant to
the snapshot's transaction the way a unit of work joins one transaction (ADR-0511), so the list
handler's page and the aggregate statement read the same moment. The compiled server exposes it as
`readSnapshot`, reading tenant settings before the snapshot opens as `atomically` does (ADR-0422).
The report routes run every database statement of a run — the totals, the rows, and for a cut
grouped report the separate totals — inside it, and say so: `aggregation.snapshot` is true when the
run read one snapshot (or was one statement), false when it could not. The in-memory store has no
snapshot.

**The live check found that the option never reached Postgres.** The serving connection is wrapped
twice before a store sees it — `AmbientTransactions.wrap` (the audit recorder's ambient transaction, ADR-0422 and ADR-0428) and, on the
column store, `fenceColumnKeyGeneration` — and both rebuilt `transaction(fn)` with one argument, so
`SNAPSHOT_READ_ONLY` was dropped and every snapshot ran as an ordinary read-committed transaction:
the statements shared one transaction, the answer said `snapshot: true`, and Postgres logged a plain
`BEGIN`. Both wrappers now forward the options, and `connection-wrappers.test.ts` holds them to it.
ADR-0612 added the option and had no caller through the serving connection, which is why nobody saw
it.

**3. One group-key order.** Both paths follow the database's rule: every numeral before every other
key, numerals by exact value (a tie broken by byte order), everything else by UTF-8 byte order (which
is `COLLATE "C"`), no value last; descending is the exact reverse. A numeral is what the SQL reads as
one: text starting with an optional `-` and a digit, at most 1,000 characters, matching
`SQL_NUMERIC_TEXT_PATTERN`. `compareGroupKeys` in `report-builder-model.ts` implements it with exact
decimal arithmetic, and a test holds its pattern and length bound equal to the SQL's constants. The
database side did not change.

**4. A declared schedule runs, and each recipient is the owner of their own run.** A declared report
has no owner, and running it as anyone — the job actor, an administrator — would hand its rows to
recipients under somebody else's grants. So:

- only an `email` delivery names people, and only an address belonging to an **active person of the
  company** is a recipient; an address that is nobody here is counted and skipped;
- each recipient's report runs **as them**, with their roles at that moment, through the same grant,
  list and plan checks as the run route; a person the report does not admit gets nothing;
- what they get is an in-app notice (template `automation.declared_report_ready`, English and Arabic,
  copied to email where email is configured) naming the report, the slot and how many rows they may
  see, with a link that runs it again as them; rows are never put in a notice or stored;
- `r2` and `webhook` deliveries would send rows to something that holds no grant, so they are listed
  as not served (`channelsNotServed`) and nothing is sent there.

A schedule does not run, and the declared report says why (`scheduleNotRun`), when it is disabled,
its cron can never fire, its time zone does not resolve, it names no email recipient, it names more
than 25 addresses (`too_many_recipients`), or the report id holds characters a notice cannot carry.
A slot is the latest cron occurrence at or before now in the declared time zone, no older than a day,
so a slot missed while nothing ran is run once and not once per missed slot. The notice's idempotency
key is the recipient, the report and the slot, so a second replica or a restart records one notice.
Declared schedules run on the saved-report scheduler's tick, so only under `--report-schedules` with
a Postgres store, and a boot line names them. No catalog table was added: the ledger is the record.

**5. A KPI engine, in the database.** A declared KPI's comparison and sparkline bound one time field,
and a KPI declares one only on its sparkline (`sparkline.timeField`); a comparison without one, or a
time field read through a reference, is omitted with its reason in `omittedReasons`. Each comparison
window and each sparkline bucket is the report's own aggregate statement with the time field bounded,
run as the viewer inside one read snapshot:

- comparison: the current calendar period (UTC; weeks start on Monday) from its start to now, against
  the previous period over the same elapsed span, cut at the previous period's end; on a calendar date
  the unit is a whole day, today included. Changes are exact decimal differences, with a percentage of
  the previous figure (none over zero), one per currency for transaction money and never across
  currencies;
- sparkline: the last `points` buckets of `day`, `month` or `year`, oldest first, an empty bucket shown
  empty; `week` is omitted with its reason;
- threshold: `ok`, `warning` or `critical` by the declared direction, or no standing for an empty value
  or money in more than one currency.

A part that cannot be computed says why (`pushdown_disabled`, `measure_withheld`, `time_field_withheld`,
`row_policy`, `store_does_not_aggregate`, a decline reason) rather than showing a figure computed some
other way. Pivot, funnel and cohort reports are still not runnable.

## Alternatives considered

- **Sort the record path's way in SQL.** Make the database compare pairs as the record path did.
  - **Pros:** no record-path change.
  - **Cons:** the pairwise compare is not transitive on a mixed column, so it is not an order SQL can
    express, and it would move every stored report's group order on the database path.
  - **Why not:** the SQL rule is a total order and already shipped; the record path follows it.

- **Run a declared schedule as the job actor, to the declared addresses.**
  - **Pros:** one run per slot, deliverable to any address, closer to what the contract describes.
  - **Cons:** the rows would leave under the job actor's grants to people who may hold none, including
    addresses outside the company; that is a disclosure ADR-0582 was written to prevent.
  - **Why not:** refused; each recipient is the owner of their own run.

- **Store a delivery snapshot for declared reports, like saved reports (ADR-0582).**
  - **Pros:** the recipient would open what ran, not what is true now.
  - **Cons:** saved-report deliveries reference a saved report row; a declared report has none, so it
    needs a new table, retention and an erasure entry.
  - **Why not:** deferred; the notice carries a count and the link runs the report again as them.

- **A KPI comparison from a separate `timeField` on the comparison.** The contract has none, so it
  would need a contract change across the reporting package; the sparkline's field is the one time
  field a KPI declares.

## Consequences

- **Positive:** two- and three-key detail reports take the database path; a database run's figures
  describe one moment and say so; a mixed group-key column orders identically on both paths; declared
  schedules run without widening anybody's access; a declared KPI shows its comparison, sparkline and
  threshold.
- **Negative:** each declared schedule runs the report once per recipient per slot (at most 25), and
  once per replica, since only the notice is deduplicated. A KPI with a comparison and a sparkline costs
  three aggregate statements beyond its total.
- **Neutral:** `?sort` and `?order` accept comma lists; a client sending a comma in `sort` before got
  the default order and still does unless every part is a sortable field. `aggregation` on the database
  path gained `snapshot`.
- **Reversibility:** each part is local and can be reverted alone; nothing was migrated.

## Implementation notes

- `packages/operate-runtime/src/list-query.ts` (`requestedSort`, `MAX_LIST_SORT_KEYS`),
  `openapi-list-params.ts`.
- `packages/operate-runtime/src/read-snapshot.ts` (`ReadSnapshotStore`, `ReadSnapshotUnavailable`,
  `ReadSnapshotRunner`), `unit-of-work.ts` (`readSnapshot`), `compile.ts` (`readSnapshot`).
- `packages/operate-runtime-pg/src/tenant-context.ts` (transaction options), `entity-store.ts` and
  `column-store.ts` (`withReadSnapshot`; the column store's bound transaction store now aggregates
  too), `tenant-store-registry.ts`.
- `apps/operate-server/src/report-builder-model.ts` (`compareGroupKeys`), `report-pushdown.ts`
  (`listSortParams`, `totalsOfGroup`, `snapshot`), `report-builder-routes.ts` (`inOneSnapshot`,
  `kpiOf`, `declaredSchedules`, `runDeclaredForDelivery`), `report-kpi.ts`, `report-declared.ts`
  (`DeclaredKpi`, `declaredScheduleOf`), `report-declared-schedule.ts`, `report-schedule-runner.ts`
  (the tick runs declared schedules after saved ones), `automation-notices.ts` and
  `builtin-notice-content.ts` (`automation.declared_report_ready`), `node.ts` (wiring and boot line).

## Verification

Tests, per package, all passing: `operate-runtime` 92 files / 2,540 tests, `operate-runtime-pg` 34 /
1,031, `testing` 24 / 840, `operate-web` 44 / 5,611, and `operate-server` 308 / 9,099 before the
wrapper fix (309 / 9,102 after it); typecheck clean in all five. New tests: several sort keys on the
list (`list-query.test.ts`) and in the OpenAPI document; the unit of work's snapshot; the Postgres
store's snapshot transaction; `compareGroupKeys` (its pattern and length bound equal to the SQL's,
a total order over a mixed column, and a grouped report in that order); a two-key detail report
agreeing with the record path; a mixed numeral/text group column in the same order on both paths
(ascending and descending); one snapshot for a detail report's statements; the KPI arithmetic
(`report-kpi.test.ts`); a declared KPI's comparison and sparkline computed through the database path
and refused, with its reason, on the record path; the declared KPI and schedule translations; the
declared schedule run (who is notified, who is refused, a slot run once, a stale slot, suppression,
a second replica); and the two connection wrappers.

Live, on PostgreSQL 16 in compose order (catalog applied as the owner, `app-role.sql`,
`document-indexes`, and for the column store `column-schema` then `eraser-role.sql`), with the API
running as `crossengin_app` with the shipped compose command (minus the AI and ECB flags, which need
a model and the network) plus `--manifest` (ERP Core with three declared reports) and
`--report-schedule-tick-ms 5000`; a tenant, a person and a membership created through the platform
routes; seven invoices created through the API with invoice numbers `L-1`, `9`, `10`, `B`, `abc`,
`1e1` and `-2`; the same requests on both `--store pg` and `--store pg-columns`:

- a two-key detail report (currency ascending, total descending) answered `path: database,
  snapshot: true` with the rows in that order, and the same through the declared two-key list; the
  list endpoint answered `?sort=currency,total&order=asc,desc` in that order;
- with `log_statement = all`, the aggregate and the list page ran inside one
  `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY` — after the wrapper fix; before it, a
  plain `BEGIN` (the defect above, found here);
- grouped by invoice number descending, the database path and the record path
  (`--report-builder-in-memory`) both answered `abc, L-1, B, 1e1, 10, 9, -2`, on both stores;
- the declared KPI (sum of total, prev_month, monthly sparkline of three) answered December
  EUR 10.250 / USD 104.000 against November USD 107.000, a USD change of -3.000 (-2.8%), EUR with no
  previous figure, sparkline points 2026-10, 2026-11 and 2026-12, `snapshot: true`, and the threshold
  `threshold_needs_one_figure` because the total is in two currencies;
- the declared schedule (`* * * * *`, two addresses, one of them nobody here, and a webhook) ran every
  minute: before the person's membership existed it reported `0 notified, 2 address(es) that are no
  active person here`, after it `1 notified, 1 address that is no active person here`, and
  `meta.notification_dispatches` held one `automation.declared_report_ready` row per slot with the
  person's id in the idempotency key.

Not verified live: a cut grouped report's separate totals inside the snapshot, the per-tenant
router's snapshot (no per-tenant manifests or packs were assigned), a refused recipient on a real
server (unit-tested), and the email copy of the notice (no mail sender configured).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Pivot, funnel and cohort reports have no engine and stay not runnable. | engineering | 2027-12-31 |
| A KPI comparison can only bound the sparkline's time field; a comparison with no sparkline needs a `timeField` in the reporting contract. | engineering | 2027-06-30 |
| A declared schedule runs once per replica per slot (only the notice is deduplicated); a slot claim would make it once. | engineering | 2027-06-30 |
| A declared schedule stores no delivery; the recipient's link runs the report as it is when opened, not as it was at the slot. | engineering | 2027-06-30 |
| `r2` and `webhook` deliveries on a declared schedule are not served. | engineering | 2027-12-31 |
| A recipient is matched against the first 1,000 active people of the company; a larger company's later people are counted as nobody. | engineering | 2027-06-30 |
| A notice counts the report's rows, so a KPI or a totals report reads "1 row" however many records it sums (and 0 when none matched, which is what `suppressIfEmpty` reads); the figure itself is not put in the notice. | engineering | 2027-06-30 |
| Labels read through a reference (hops) are read after the snapshot closes, so a label can be newer than the rows. | engineering | 2027-06-30 |
| A time of day with more than six fractional digits is still not a time the document store's guarded cast reads (carried from ADR-0598). | engineering | 2027-06-30 |
| `CLAUDE.md`'s section census is not updated here (not this slice's file). | engineering | 2027-01-31 |

## References

- ADR-0578 (report builder), ADR-0582 (scheduled reports), ADR-0591 (totals in the database),
  ADR-0598 (follow-ups and declared reports), ADR-0612 (read-only snapshot), ADR-0511 (unit of work),
  ADR-0500 (automation notices), ADR-0333 (no value last in a list order).
