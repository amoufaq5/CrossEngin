# ADR-0562: Pharma packs follow a cancelled document, and a tenant's events reach an authority in order

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-19 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0533 (pharma distribution), ADR-0542 (stored batch balance), ADR-0543 (track and trace), ADR-0549 (cases and pallets), ADR-0555 (received units, packing reported on closing), ADR-0495 (refusal catalog) |

## Context

Three open questions from ADR-0549 and ADR-0555, each about the pharma pack (`pack-erp-pharma`) or its
track-and-trace outbox.

**A cancelled shipment kept the packs picked onto it by hand** (ADR-0549's third open question).
Cancelling a shipment put back the packs loaded on it in a case or pallet: the logistic-unit effect
unloads them. A pack picked by hand (its `shipment_lot_id` set directly, not through a unit) stayed
`picked`, naming a shipment lot of a cancelled shipment. The pack guard then refused every later
pick (`pharma_serial_document_locked`, because the shipment it names is no longer open), so the pack
could never be sold. The batch's stored balance was already right: ADR-0542's effect releases the
allocation on cancel. Measured by reading the effects and confirmed by test: with the new rule turned
off, the new test fails because the packs are still `picked`.

**A cancelled goods receipt left its packs in stock** (ADR-0555's last open question). Cancelling a
posted receipt takes the stock back (core's inventory effect, and ADR-0542's batch balance), but the
packs it received stayed `in_stock` in the warehouse, and the cases and pallets it received stayed
closed and loadable. So the packs claimed stock the batch no longer had. Nothing refused the
cancellation when a pack had since been picked, shipped or moved. Whether the batch-balance floor
caught it depended on the case. With the new refusal turned off, the new test cancels a receipt whose
pack is picked and gets a different answer than the one the rule gives.

**A retried event could reach the authority after a later one** (ADR-0555's second open question).
The drain claimed every due event of a tenant and sorted them within one claim. An event that failed
went back to `pending` with a backoff of a minute or more. Meanwhile, later events of the same tenant
and authority were due at once and were sent first. So the authority could read a shipping before the
receipt that brought the packs in. A second, smaller gap was the queueing time: `created_at` defaulted
to `now()`, the start of the write's transaction. So a dispatch whose transaction began before the
receipt it depends on committed could sort ahead of that receipt.

## Decision

**1. A cancelled shipment puts back every pack picked onto it.** When a shipment goes from `pending`,
`picked` or `packed` to `cancelled`, every pack still `picked` on one of its shipment lots goes back to
`in_stock` with no shipment lot, and its `last_event_ref` names the shipment. This covers packs picked
by hand and packs in a unit, in the cancelling write's transaction. The unit's own effect still clears
the unit. Both effects skip a pack that is already back, so their order does not matter. Nothing is
reported: picking is not reported either.

**2. Cancelling a posted goods receipt takes its packs back out of stock, and is refused while anything
it received has moved.**

- *Refusal, before anything is written*: `409 pharma_receipt_not_reversible`, naming the first thing
  that moved. That is a pack the receipt received that is no longer `in_stock` (picked, shipped,
  returned, decommissioned) or is in another warehouse (transferred). With logistic units, it is also a
  unit received on the receipt that is loaded or shipped, sits on a pallet that did not arrive on the
  receipt, or now holds a case or pack that did not. Finally, it is a pack of the receipt packed into a
  unit made here. Nothing is skipped silently. The person undoes the move first, then cancels.
- *Packs*: each pack the receipt put in stock goes back to `expected`, the status before receipt, with
  no warehouse. Its `last_event_ref` names the receipt. It stays on record, scanned into the cancelled
  receipt's lot.
- *Received cases and pallets*: they stay exactly as they arrived (closed, holding the packs) and are
  frozen. Reopening, unpacking, repacking or stacking them is refused with `409
  pharma_logistic_unit_receipt_cancelled`. Reopening would report an unpacking to the authority for
  goods that never arrived. A frozen unit cannot be loaded either, because its packs are not in stock.
- *Receiving the same packs again*: one serial is one pack for good (the serial is unique per
  product), so a new pack row cannot be scanned for the same serial. A pack that is `expected` on a
  cancelled receipt may therefore name a lot of a new **draft** receipt of the same batch
  (`receipt_lot_id`). This is the only change of that field allowed, and the receipt lot's quantity
  must have room. If the pack sits in a frozen unit, the same write must take it out
  (`logistic_unit_id` cleared, or set to a unit arriving on the new receipt). Posting the new receipt
  puts it in stock as usual.

**3. A tenant's events reach each authority strictly in order.** Order is the drain's own key: when
queued, then the kind rank (`TRACK_TRACE_SUBMISSION_RANK`), then the event id.

- *Claim*: an event is claimable only while every earlier `pending` event of the same tenant and
  authority is claimable too (due, and not held by another drainer), and it is claimed together with
  them. So the claim takes, per authority, the run from the oldest pending event. One event waiting on
  its backoff holds back every later event of that authority, and of that authority only. Other
  authorities and other tenants are not held. The claim returns rows in submission order. The rank in
  SQL is built from the TypeScript map (`submissionRankSql`), so the two cannot disagree.
- *Within a pass*: once an event goes back to waiting (retried, or its claim lost to another drainer),
  the later events of that authority claimed with it are given back unattempted (`releaseClaims`, no
  attempt counted). They are reported as `held` in the drain line.
- *`dead`, `rejected` and `accepted` hold back nothing.* A `dead` event (8 attempts, about two hours of
  backoff) waits for a person to queue it again. Stopping a tenant's whole reporting to an authority
  over one failure would make every later event late too. A requeued event waits its turn among what is
  still pending. So strict order holds while automatic retries remain. A person's requeue can send an
  old event after newer ones, and the authority may refuse newer events that depend on it. Both are
  seen on the outbox page.
- *Serialisation*: a claim and an outcome being recorded take one per-tenant transaction lock
  (`pg_advisory_xact_lock`). Without it, a claim reading a row another drainer is recording could take
  a later event while the earlier one goes back to waiting.
- *Queueing time*: `created_at` is written as `date_trunc('milliseconds', clock_timestamp())` at
  insert, the moment the row is written and at the drain's precision. A dispatch therefore sorts after
  the receipt whose commit it read.

**4. The nightly batch-balance window stays 500.** Making it configurable needs a CLI flag
(`cli.ts`), which this increment does not touch.

## Alternatives considered

- **Delete a cancelled receipt's packs.** Simpler, and the serials could be scanned again as new rows.
  - **Why not:** an effect's write is not audited, and the pack is the record that its serial was
    received and (often) reported to the authority. A deletion would erase that while the outbox still
    holds the report.
- **Reopen a cancelled receipt's units.** Reopening reports an unpacking (`disaggregate`) to the EDA or
  Tatmeen for goods that, by the cancellation, never arrived. Freezing says what happened without
  reporting anything.
- **Let `dead` hold back later events too.** That is strict order with no exception, but one event
  the authority will never accept would stop all of a tenant's reporting to that authority until a
  person acts. A dead event already needs a person, and holding the rest would make every later event
  late as well.
- **Claim one event per authority per pass.** Simpler SQL, but throughput drops to one event per
  authority per drain interval. The run-from-the-head claim keeps the batch.
- **Order by a new sequence column.** Exact commit-causal order, but it needs a catalog change. The
  insert-time clock at millisecond precision, with the kind rank as tie-break, covers the cases that
  matter (see the open question on ties).

## Consequences

- A cancelled shipment's hand-picked packs can be picked again; a cancelled receipt's packs leave stock
  and the units it received are frozen records.
- Two new refusal codes, in the refusal catalog in English and Arabic: `pharma_receipt_not_reversible`
  and `pharma_logistic_unit_receipt_cancelled`.
- A track-and-trace authority sees a tenant's events in queued order while retries remain. A stalled
  authority holds back that tenant's later events for it by up to about two hours (the backoff before
  `dead`), and the drain line says how many were held.
- `DrainReport` gains `held`. `TrackTraceStorePort` gains `releaseClaims`.
- The packs' delete refusal for a non-draft receipt now names the receipt's status (posted or
  cancelled) instead of always saying "posted".

## Implementation notes

- `packages/operate-runtime/src/pharma-serialisation.ts`: `receiptCancelled`, the shipment-cancel and
  receipt-cancel arms of the pack effect, `receiptPacksRefusal` in the document guard,
  `reReceiptRefusal`, `receiptNotReversible` (shared with the unit rules).
- `packages/operate-runtime/src/pharma-aggregation.ts`: `receiptCancelledFor` in `lockedReason`,
  `receiptUnitsRefusal`, and the re-receipt exemption and its "take it out of the unit" refusal in the
  pack guard.
- `apps/operate-server/src/track-trace-store.ts`: the claim, `releaseClaims`, `submissionRankSql`,
  `CLAIM_LOCK_SQL`, and the insert-time `created_at`. `track-trace-service.ts`: holding an authority
  within a pass. `track-trace-wiring.ts`: the drain line counts submitted and held.
- Shared files touched: `apps/operate-web/lib/refusal-catalog.ts` and `refusal-catalog-ar.ts`, one
  entry each for the two codes (the sixteenth workspace rule requires them).
- Tests: four new tests in the serialisation suite (shipment cancel, receipt cancel, receipt-cancel
  refusals, re-receipt), two in the aggregation suite, three in the drain suite, three in the store
  suite. Mutation-checked: removing the shipment-cancel arm, the receipt refusal, the unit freeze, the
  cancelled-receipt condition of the re-receipt rule, and the drain's holding each fail a test.

### Verified live

On a throwaway PostgreSQL 16 cluster, in compose order (`crossengin apply`, app role, `column-schema`
for pg-columns, eraser role, `document-indexes` for pg). The API ran as the confined
`crossengin_app` role with `--industry-packs --track-trace`, with `erp-pharma` assigned to a company,
a starter chart, and an EDA connection pointed at the local fake authority. Each store got its own
database. Results were **identical on `--store pg` and `--store pg-columns`**:

- Two packs picked by hand onto a packed shipment, then the shipment cancelled (200): both back to
  `in_stock` with no shipment lot. The batch balance read `3.000` on hand, `0.000` allocated. SN1 was
  picked onto a new shipment (200).
- The fake authority set to unavailable; a receipt of SN4 posted. Its `receive` was tried and went
  back to pending, attempt 1. The authority answered again, and a shipment of SN3 shipped. Two drain
  passes later the `dispatch` was still `pending` with **0 attempts**: held. After the backoff the fake
  logged `receive GRN-2026-00002` then `dispatch SHP-2026-00003`, both accepted.
- Cancelling the first receipt while SN3 was shipped: `409 pharma_receipt_not_reversible`, naming SN3
  and `shipped`. The receipt stayed `posted`. Cancelling the second receipt (200): SN4 `expected`, no
  warehouse, and no event queued. SN4 was scanned onto a new draft receipt (200) and posted: SN4
  `in_stock`, batch B2 at `1.000`, and a new `receive` sent.
- A supplier case with SN5 received on a draft receipt, posted (the case closed), then the receipt
  cancelled (200): SN5 `expected`, still in the case. Reopening the case got `409
  pharma_logistic_unit_receipt_cancelled`. Scanning SN5 onto a new receipt without leaving the case got
  the same 409. Leaving the case in the same write: 200. Posting put SN5 `in_stock`.

Not exercised live: two drainers claiming one tenant at once (the lock is tested only as SQL shape).
The pre-fix behaviour was shown by turning each rule off in the unit tests, not on the cluster.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A cancelled receipt whose `receive` was already sent leaves the authority believing the packs arrived. No reversing event is queued, because none of the three formats (RSD services, Tatmeen and EDA EPCIS) has a documented "receipt cancelled". A re-receipt of the same packs sends a second `receive`, which an authority may refuse as a duplicate. What does each authority expect? | Pharma | before the first production connection |
| A released batch cannot be received again (ADR-0533 requires receiving into quarantine). So a receipt cancelled after the batch was released cannot be redone on the same batch. Should cancelling the only receipt of a batch return it to quarantine? | Pharma | 2027-03-31 |
| A direct receipt movement naming a serial that is `expected` on a cancelled receipt is still refused as "already registered". Only scanning onto a goods receipt receives such a pack again. | Pharma | 2027-06-30 |
| Two events of different writes queued in the same millisecond of the same kind rank are ordered by their random id. Within one millisecond, a causally later event can therefore precede an earlier one of the same rank. An insert-time sequence column would close this, at the cost of a catalog change. | Pharma | 2027-06-30 |
| A `dead` event does not hold back later events, so a person's requeue sends it out of order. Should the outbox page warn when requeuing an event older than ones already accepted? | Pharma | 2027-06-30 |
| The nightly batch-balance reconciliation window is still the constant 500 (needs a CLI flag). | Pharma | 2027-06-30 |

## References

- ADR-0549 open questions (hand-picked packs on a cancelled shipment; the reconciliation window).
- ADR-0555 open questions (a cancelled goods receipt's packs and units; strict per-authority order).
- GS1 EPCIS 1.2 and 2.0; CBV business steps `receiving`, `shipping`, `packing`, `unpacking`.
