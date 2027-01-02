# ADR-0662: Pivot margins paged by keyset, a reason for every margin stop, funnel states checked in the designer

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2027-01-02 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0591, ADR-0598, ADR-0620, ADR-0636, ADR-0646, ADR-0656 |

## Context

ADR-0656 made pivot margins readable past one 20,000-group page: a margin grouping is read in pages
of `PIVOT_MARGIN_PAGE_SIZE` up to `PIVOT_MARGIN_GROUP_CEILING` (100,000), stopping once every margin
the shown cells need has been read. It left six open questions. This ADR closes four of them.

1. **Each page re-did the whole grouping.** A later page was asked for with `groupOffset`, and the
   shared SQL for both Postgres stores appended `OFFSET $n`. Postgres cannot skip a group without
   building it, so every page scanned the rows, grouped all of them, built every group's JSON, sorted
   every group, and then threw away the pages already read. A pivot reading five pages did about five
   statements' full work.
2. **`read < total` could be taken for a cut.** When a margin grouping stopped early because it had
   everything the shown cells needed, `marginReads` said `read: 20000, total: 80000` and nothing
   more, which reads the same as a grouping the ceiling cut.
3. **Pages outside a snapshot could repeat or skip a group.** With an offset, a group written before
   the offset between two pages shifts every later group by one, so a group is read twice; a group
   deleted there makes one skipped. Both shipped stores read margins inside a snapshot, so this was
   latent.
4. **The console offered a pivot row count the entity cannot fill.** The row-count picker always
   offered 1 to 3, even on an entity with two groupable fields, where a pivot of two row fields has
   no field left for a column and the server refuses it.
5. **A funnel step naming a state its lifecycle does not have was not caught at design time.** Such
   a step is a valid filter, so the run does not refuse it: it counts no records at that step and
   every step after, for ever.

The sixth, the record-path cohort item carried from ADR-0646, is unchanged.

## Decision

**A margin page after the first is asked for by keyset, not by offset.** `EntityAggregateQuery`
loses `groupOffset` and gains `groupAfter`: the keys of the last group of the previous page, exactly
as the store returned them, one per group. The store groups only the rows whose group comes
strictly after the cursor in the statement's own order, so a later page does less work than the
first instead of the same work and a larger discard.

The rules that keep the answer identical:

- **The comparison is the `ORDER BY`, expression for expression.** Each key is ordered by two
  expressions — its value when it reads as a numeral, then its bytes (`COLLATE "C"`) — and one
  function, `keyOrderExprs`, now produces them for both the `ORDER BY` and the keyset predicate, so
  the two cannot order a key two ways. The cursor is bound as a parameter and read through the same
  `CASE`, never written into the statement.
- **Nulls are placed as the `ORDER BY` places them**: last ascending, first descending, which is
  Postgres's default. A row-value comparison (`(a, b) > (x, y)`) answers NULL when either side holds
  one, and a group with no key is an ordinary group here, so the predicate is written out term by term
  with `IS NOT DISTINCT FROM` for equality.
- **The filter is on rows, before grouping.** A group is defined by its keys, so a row filter on the
  keys keeps or drops whole groups, and every figure of a group it keeps — its parts per currency, its
  measures, its unreadable-bucket counts — is what the unpaged statement gives.
- **Only an order made of group keys can be paged this way**, because only then is a group's place
  fixed by its keys alone. An order by a count or a figure is refused, as is a cursor of the wrong
  length or a query with no groups. Margins are always ordered by key, so nothing that runs is
  refused.
- **With a cursor, `groupCount` counts the groups after it.** The groups before the cursor are not
  built any more, so they cannot be counted without undoing the saving. `readMarginPages` adds back
  what it has read: inside one snapshot every page then agrees on the total, which the live run checks
  page by page.

**Every margin grouping says why it stopped.** `marginReads.rows`, `.columns` and every subtotal
entry gain `stopped`:

- `all_groups_read`: there were no more groups, so `read` equals `total`;
- `every_needed_margin_read`: every margin a shown cell needs was found, and the rest were left;
- `ceiling`: reading stopped at the ceiling before the groups ran out. On the database path that
  happens only with a needed margin still unread; `marginsComplete` still says whether a shown row or
  column lacks its margin.

When a page says there is nothing past it, what was read is every group, and `total` becomes that
count, whatever an earlier page's count said.

**The console offers a row-field count only when a column can still follow it**:
`pivotRowCountChoices(groupable)` offers `n` only when the entity has `n + 1` groupable fields, and
always offers 1.

**The designer sends back a funnel step that names a state its lifecycle lacks.**
`designFunnelStepIssues` checks every funnel step whose filter compares the entity's lifecycle
`stateField` with `eq`, `neq`, `in` or `nin`, and names the lifecycle's states in the correction. It
reads only a lifecycle the design itself declares: one inherited through `meta.extends` is the
parent's, and a step over it is left to the run rather than refused on a guess. The design spec gains
one line teaching the rule.

## Alternatives considered

- **Keep the offset and raise the page size.** One statement with a larger `LIMIT` still groups and
  sorts every group, so a wide margin costs one very large statement instead of five large ones.
  Why not: it does not remove the repeated work, it moves it.
- **A row-value comparison, `WHERE (k1, k2) > ($1, $2)`.** Shorter and index-friendly. Why not: the
  keys are computed expressions with no index to use, a NULL key makes the comparison NULL so the
  null-key group would never be read, and the order is two expressions per key, not one value.
- **Put the keyset filter in the `src` CTE, before materializing.** That would also avoid writing
  the skipped rows into the materialized CTE. Why not now: the key is an expression there, not a
  column, so the filter would repeat each key's expression (for the document store, the guarded
  casts) once per comparison. Filtering the materialized rows is cheap and measured below; moving it
  is an open question.
- **Keep counting every group on a keyset page.** A `count(DISTINCT …)` over every row, or a window
  over every group, would keep `groupCount` meaning what it meant. Why not: it groups every row again,
  which is most of the cost the keyset exists to save. The one caller already knows what it has read.

## Consequences

- **Positive:** a wide margin costs much less. Measured below: page 5 of a 100,000-group margin went
  from about 1.4 s to about 0.3 s of server time, and five pages from about 5.2–6.7 s to about
  3.1–4.0 s on both stores.
- **Positive:** pages can neither repeat a group nor skip one that existed throughout, inside a
  snapshot or outside one.
- **Positive:** a margin that stopped early says why, so `read < total` is no longer ambiguous.
- **Negative:** a keyset page still scans and materializes every row of the base set; only the
  grouping, the JSON building and the sort of the groups before the cursor are saved. On the measured
  data the floor is about 60–170 ms per page.
- **Negative:** outside a snapshot, a group written before the cursor after the first page is not
  read at all (an offset would have read another group twice instead). Both shipped stores read
  margins inside a snapshot.
- **Neutral:** `marginReads` entries gain a `stopped` field; every existing field is unchanged.
  `groupCount`'s meaning changes only when `groupAfter` is set, and `groupOffset`'s one caller moved.
- **Reversibility:** small. The keyset is one predicate in the shared SQL and one argument in one
  caller.

## Implementation notes

- `packages/operate-runtime/src/entity-aggregate.ts`: `groupAfter` replaces `groupOffset`;
  `groupCount`'s documentation says what it counts with a cursor.
- `packages/operate-runtime-pg/src/aggregate-sql.ts`: `keyOrderExprs` (shared by `keyOrder` and the
  keyset), `keysetAfter`, and the refusals. The keyset filter sits on `parts`' `FROM src`, and the
  statement with no cursor is byte-identical to before.
- `apps/operate-server/src/report-analytics.ts`: `MarginPage<C>` carries the store's cursor
  (`after`), `readMarginPages<C>` passes it on and returns `stopped`; `MarginStop`.
- `apps/operate-server/src/report-builder-routes.ts`: the margin fetch passes `groupAfter` from the
  previous page's last store group (the store's own keys, not the report's rendering of them), and
  `marginReads` reports `stopped`.
- `apps/operate-server/src/ai-design.ts`: `designFunnelStepIssues`, run with the other
  post-validation design checks, and one spec line.
- `apps/operate-web`: `pivotRowCountChoices` in `lib/report-builder.ts`, used by the builder page.

## Verification

Unit tests: the SQL builder (the keyset sits on the rows before grouping, the cursor bound once per
key, a null key bound as null, a descending key's null placement, and four refusals);
`readMarginPages` (pages follow the last group of the one before, a later page's count is added back,
each of the three stop reasons, and a group added before the cursor between pages is neither
repeated nor skips another); the reference store pages by keyset the same way; `marginReads` carries
`stopped`; the funnel-step check accepts the lifecycle's own states and other fields, names `eq` and
`in` misses, leaves an entity with no lifecycle alone, and drives a designer retry; the console's
row-count choices.

Live, on PostgreSQL 16 in compose order (catalog applied, `app-role.sql`, `eraser-role.sql`,
`document-indexes`, and for the column store `column-schema` before the eraser role), as the
confined `crossengin_app` role:

- **Identical results.** Through the real store classes inside one read snapshot, every page read by
  offset (the old statement, reproduced by appending `OFFSET $n` exactly as the old builder did) and
  by keyset was compared group by group. They were identical on both stores for: 100,000 unique keys
  in five pages; 24,336 groups of a key mixing numerals (`3`, `3.0`, `-5`), text (`x12`, `X12`) and
  missing values, in pages of 997 (25 pages); three keys including a missing state and a date bucket
  that reads no date, in pages of 997 (27 pages on the document store, 30 on the column store); and
  the same three keys with two descending key terms, in pages of 1,500. On every run, each keyset
  page's count plus the groups read before it equalled the total.
- **Statement cost**, a 100,000-group margin in pages of 20,000, medians, client-side including the
  round trip, on a machine shared with other work (so single figures vary by a few hundred ms):

  | Store | Run | Offset, ms per page 1–5 | Sum | Keyset, ms per page 1–5 | Sum |
  |---|---|---|---|---|---|
  | `pg` | 3 rounds | 968, 990, 970, 965, 1259 | 5,152 | 948, 767, 611, 456, 318 | 3,100 |
  | `pg` | 5 rounds | 1092, 1116, 1239, 1074, 1122 | 5,643 | 1407, 770, 706, 700, 443 | 4,026 |
  | `pg-columns` | 3 rounds | 1535, 1552, 1138, 1120, 1371 | 6,716 | 1624, 993, 626, 464, 305 | 4,012 |
  | `pg-columns` | 5 rounds | 1140, 1304, 1045, 1220, 1134 | 5,843 | 1249, 858, 715, 490, 327 | 3,639 |

  Page 1 is the same statement either way. Server-side, by `EXPLAIN ANALYZE` on the document store
  (median of five): page 1 987 ms, page 5 by offset 1,385 ms, page 5 by keyset 313 ms. An empty page
  past the last group costs 60–170 ms, which is the scan and materialization floor.
- **End to end over HTTP**, the API started with the compose `command:` as `crossengin_app`, a
  `POST /v1/report-builder/preview` pivot of 100,000 invoices by `state` × `invoice_number`, whose
  shown columns (`INV-080001` …) rank in the fifth margin page: the previous build answered in 9.6,
  9.2 and 8.0 s, this one in 5.9, 6.2 and 7.3 s. The two JSON answers were identical apart from
  `runAt` and the new `stopped` fields (`marginsComplete: true`, columns `read: 100000, total: 100000,
  stopped: all_groups_read`). The same request on `--store pg-columns` answered the same shape. A
  pivot filtered to `state = sent`, whose shown columns fall in the first page, answered
  `read: 20000, total: 80000, stopped: every_needed_margin_read` on both stores. A pivot of four row
  fields was still refused 400.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A keyset page still scans and materializes every row before filtering. Moving the filter into `src` would skip materializing the earlier rows, at the cost of repeating each key's expression per comparison; worth measuring on the document store, where those expressions are guarded casts. | Reporting | 2027-03-31 |
| The keyset evaluates each row's numeral reading of a key once per comparison term. Computing it once per row (a column in `src`) would be cheaper on wide keys; not measured as significant here. | Reporting | 2027-03-31 |
| Outside a snapshot, a group written before the cursor between two pages is not read. Both shipped stores read margins in a snapshot; a store without one would need to say so. | Reporting | 2027-03-31 |
| The funnel-step check reads only a lifecycle the design declares. Checking a step over an inherited lifecycle needs the parent resolved first, as the design diff does. | AI | 2027-03-31 |
| When a saved pivot's row count exceeds what the picker now offers, the select shows the first choice while the definition keeps its value until changed; the server refuses it when run. | Console | 2027-03-31 |
| The record-path cohort item left open by ADR-0646 is unchanged. | Reporting | 2027-03-31 |

## References

- ADR-0656 (margins read in pages), ADR-0636 (margins as their own groupings), ADR-0646 (subtotals,
  grids and deliveries), ADR-0620 (one read snapshot per report), ADR-0598 (the group order),
  ADR-0591 (totals in the database).
