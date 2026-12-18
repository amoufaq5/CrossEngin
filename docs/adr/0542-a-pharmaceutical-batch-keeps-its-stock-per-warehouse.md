# ADR-0542: A pharmaceutical batch keeps its stock per warehouse

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0421 (server-owned stamps), ADR-0422 (conditional writes and row locks), ADR-0431 (inventory), ADR-0522 (stock movement trace; per-lot balances declined), ADR-0523 (industry packs per company), ADR-0533 (the pharmaceutical distribution pack), ADR-0534 (sellable packs' unique fields), ADR-0541 (pack jobs per company) |

## Context

ADR-0522 declined per-lot balances, by measurement: core's goods receipt, its cancellation, the
shipment and a stock-level edit all move stock with no lot, so a stored per-lot balance would be
partial. ADR-0533 worked around that for pharmaceutical items by recording the batch **beside** the
document (`ReceiptLot`, `ShipmentLot`) and refusing the posting until those cover it, and it
**derived** a batch's balance on every read from three sources: the lot-naming stock movements, the
receipt lots of posted receipts, and the shipment lots of shipped shipments (allocated: those of open
shipments).

That was correct and had two costs. Every FEFO decision re-derived every earlier batch of the item,
reading every movement, receipt lot and shipment lot of each. And the decision had nothing to lock: a
derivation reads rows another transaction is still writing, so two concurrent takes of a batch's last
units could each read the same free quantity and both pass. ADR-0533's guards took no lock (no
`getLocked` appears in the pack's guards at the commit this starts from); the race was not measured on
that tree, and is a property of the code by construction. The item-level `StockLevel` check (core,
ADR-0431) does not stop it when the item has stock in another batch.

So the question is whether, for a pharmaceutical item, the reasons ADR-0522 gave still hold.

## Decision

**For an item with a `PharmaProduct`, a stored per-batch balance is sound, because every path that
moves its stock now carries a batch**, and the one that did not is refused:

| Path | Carries a batch because |
|---|---|
| a stock movement | ADR-0533: a pharma item's movement must name its batch (`pharma_lot_required`) |
| a goods receipt posted / cancelled | ADR-0533: posting is refused until `ReceiptLot`s cover every pharma line |
| a shipment shipped / cancelled | ADR-0533: shipping is refused until `ShipmentLot`s cover every pharma line |
| a `StockLevel` set by hand | **refused for a pharma item** (`pharmaStockLevelGuard`, 422 `pharma_lot_required`) |

The last row is the decision's one new refusal: `stockLevelEditEffect` writes a **lotless**
adjustment, the only batchless path left for these items. A plain item's level edit is unaffected.

1. **`PharmaLotBalance`** (`pack-erp-pharma/src/lot-balances.ts`): one row per (batch, warehouse),
   unique on `pharma_lot_id` scoped by `warehouse_id`, carrying the product, item, lot number and
   expiry (so a dashboard reads one row and not five tables), `quantity_on_hand` and
   `quantity_allocated` (decimal 16,3). Readable by the pack's readers; written by nothing but the
   effect. It is a pack entity, so it exists only for a company holding the pack (ADR-0523).
2. **One effect keeps it** (`operate-runtime/src/pharma-lot-balance.ts`), in the transaction of the
   write that moves it, for five events: a lot-naming movement; a receipt entering `posted`; a posted
   receipt `cancelled`; a shipment leaving an open state for `shipped` (on-hand and allocated both
   down) or `cancelled` (allocated down); a pick added, changed or removed on an open shipment.
3. **The lock is the batch row.** Each change takes `PharmaLot` `FOR NO KEY UPDATE`, in batch-id
   order, then reads the balance row in a fresh statement, so under READ COMMITTED the second of two
   concurrent writers reads what the first committed. The **floor is checked under that lock, before
   anything is written**, and is the authority: taking stock refuses 409 `pharma_lot_insufficient`
   (with `lotNumber`, `available`, `requested`) when it would take free stock (on-hand − allocated)
   below zero, and a disposal or return refuses taking on-hand below zero. The guards' earlier check
   stays, as the friendly one that names FEFO and shelf life before anything is written.
4. **A missing row is not zero.** A batch moved before this existed has no row; its first change
   creates the row from the derived balance computed **after** the write (so it already includes
   it), and every later change adds to it. The derivation stays, as the reconciliation.
5. **Readers prefer the stored row.** `lotBalance` (FEFO, free-stock and shelf-life checks) reads the
   stored row when the manifest wires it, excluding the current pick's own allocation, and falls back
   to the derivation for a (batch, warehouse) with no row. While batches are picked on a shipment its
   warehouse may not change (`pharma_allocation_locked`), because the allocation is counted against
   that warehouse.
6. **Reconciliation is a route.** `GET /v1/pharma/lot-balances/reconciliation` (read on
   `PharmaLotBalance`) compares every stored row with the derivation and reports `agree`,
   `disagree` (both figures) and `unmaterialised`; `POST /v1/pharma/lot-balances/rebuild` `{lotId}`
   (update on `PharmaLot`) rewrites one batch's rows from the derivation under the batch lock and
   returns what it changed. A company not holding the pack is served no such route (404).
7. **The console reads it.** `/pharma`'s expiry dashboard gains units on hand per bucket, and each
   recall names the units of its batches still in this company's warehouses (from `RecallLot`, which
   is every recalled batch, and not from `RecallImpact`, which is only what was shipped). When the
   balances cannot be read the page says so and shows the rest.

`RecallImpact` itself is unchanged: it answers *which customers received a recalled batch*, which is
shipment history a balance cannot answer.

Found in passing and fixed: `lockedDocumentGuard`'s "only the state changed" test ignored
`updated_at` and `created_at` and not `updated_by`, ADR-0421's server-owned actor stamp — so
**cancelling a posted goods receipt was refused `goods_receipt_locked` whenever the canceller was not
the last person to have written it**. `IMMUTABILITY_IGNORED_FIELDS` now holds `updated_by`; a client
cannot set it (ADR-0421 refuses it as server-owned), so ignoring it admits no edit. Found by this
ADR's receipt test, not verified live.

## Alternatives considered

- **Keep deriving and lock the batch row in the guards.** Closes the race and keeps the cost: every
  FEFO decision still reads every movement of every earlier batch, and the dashboard and recall pages
  still cannot read a figure without re-deriving it in the browser.
- **Per-lot `StockLevel`.** Rejected for ADR-0522's reason, which still holds for a non-pharma item:
  a lotless path would make it partial. The stored balance is scoped to the items for which no
  lotless path remains.
- **A database CHECK `quantity_on_hand >= 0`.** Not expressible on the document store, and would turn
  the refusal into a 500 rather than a named 409 carrying the figures; the floor under the lock is the
  same guarantee with a sentence.
- **Backfill every batch's row at upgrade.** Rejected for the lazy creation in Decision 4: a backfill
  is a migration no operator owns and would race live writes, while the first change of a batch
  creates its row exactly. `unmaterialised` in the reconciliation names the batches not yet touched.

## Verification

Live on PostgreSQL 16 in `deploy/docker-compose.yml`'s order (extensions, `crossengin apply`,
`app-role`, `document-indexes`; for `--store pg-columns` the owner's `column-schema --grant-to`), API as
`crossengin_app`, `--pack erp-core --industry-packs`, a company holding `erp-pharma` with the starter
chart, distinct principals for the clerk, the qualified person and regulatory affairs. Twelve checks,
**all passing on both `--store pg` and `--store pg-columns`**:

- a receipt of 10 creates the batch's row (`10.000 / 0.000`); a quarantined batch's issue is refused
  `pharma_lot_not_released`;
- **race 1**: two concurrent issues of 6 from 10 answered `[201, 409]`, the 409
  `pharma_lot_insufficient`, and on-hand read **4**;
- **race 2**: eight concurrent issues of 1 from 4 answered **four 201 and four 409**
  `pharma_lot_insufficient`, and on-hand read **0** — never negative;
- a pick of 5 from the next batch was admitted by FEFO (the first batch has no free stock) and the
  row read `30.000 / 5.000`; an issue of 26 (past free 25) was refused; picking, packing and shipping
  left `25.000 / 0.000`;
- a hand `StockLevel` edit of the pharma item answered 422 `pharma_lot_required`;
- the reconciliation route answered `agree: 2, disagree: [], unmaterialised: []`.

On `--store pg` additionally: the stored row was edited directly (on-hand 25 → 99); the
reconciliation named it with both figures; the rebuild route refused the clerk (403, update on the
batch) and rewrote it for the administrator; the next reconciliation agreed; a core-only company got
404 for the route. With the pack lapsed (ADR-0523, `pg-columns`) an issue of a released batch still
moved its row and the reconciliation still agreed, so the balance stays true while the pack is
read-only.

`document-indexes` built `PharmaLotBalance.pharma_lot_id`'s unique index on the shared store (ADR-0534),
which is what refuses a duplicate row should two first changes of one (batch, warehouse) ever race
past the batch lock.

Unit tests: `pharma-lot-balance.test.ts` (10: wiring; movements; the floor; picks, ship and the
warehouse lock; cancellation; lazy creation from a pre-upgrade movement; drift through the routes;
the level-edit refusal; a goods receipt posted and cancelled by a different person; the in-memory
race, whose final figure is not asserted because the in-memory store's rollback restores a whole-store
snapshot), `pharma-distribution.test.ts` (20) and `pharma-scan-handler.test.ts` (3) on stored
balances, `lib/pharma.test.ts` in the console (3 new), and the event-name rule's counts (pharma 310,
union 374). `packages/operate-runtime`: 78 files, 2,269 tests; `packages/testing`: 837;
`apps/operate-web`: 3,236 and one `next build`.

## Open questions

1. **The race was not measured on the pre-change tree.** The claim that ADR-0533's derivation could
   let two takes of the last units through rests on its code taking no lock, not on a run.
2. **A stored row and a derivation can disagree only through a path this ADR did not list** — a
   direct database edit, or a future path moving pharma stock with no batch. The reconciliation finds
   it; nothing runs it on a schedule. The lot-expiry alert job could count disagreements into its
   output.
3. **The expiry dashboard's units are summed in the browser over at most 2,000 balance rows**, said
   with the page's existing partial-figures banner; a large distributor wants a grouped server
   figure.
4. **`pharma_allocation_locked`'s catalog sentence speaks of a shipped or posted document**, and the
   new use (a warehouse change on an open shipment with picks) reads less precisely through it.

## For CLAUDE.md

**A pharmaceutical batch keeps its stock per warehouse (ADR-0542).** `PharmaLotBalance` (one row per
batch and warehouse: on hand, allocated, plus lot number and expiry) is kept by
`pharmaLotBalanceEffect` in the transaction of every write that moves pharma stock — a lot-naming
movement, a receipt posted or cancelled, a shipment shipped or cancelled, a pick added, changed or
removed — under `PharmaLot` `FOR NO KEY UPDATE`, with the floor checked under the lock before any
write (409 `pharma_lot_insufficient`). Sound only because every path that moves a pharma item's stock
now names its batch: a hand `StockLevel` edit of such an item is refused 422 `pharma_lot_required`.
A batch with no row is created from the derived balance on its first change; FEFO and the free-stock
checks read the stored row; `GET /v1/pharma/lot-balances/reconciliation` and
`POST …/rebuild` compare it with ADR-0533's derivation. `/pharma` shows units on hand per expiry
bucket and units of a recall still held. Live on both stores as `crossengin_app`: eight concurrent
issues of 1 from 4 gave four 201 and four 409 and left 0. Also fixed: cancelling a posted goods
receipt by someone other than its last writer was refused, because the immutability check did not
ignore `updated_by`.
