# ADR-0549: Pharma distribution follow-ups — one over-issue code, a nightly batch-balance check, and cases and pallets

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0500 (automation notices), ADR-0533 (pharma distribution pack), ADR-0541 (jobs per company), ADR-0542 (stored batch balance), ADR-0543 (track and trace), ADR-0544 (pharmacovigilance deadlines) |

## Context

Four follow-ups on `pack-erp-pharma`.

**1. Two refusal codes for one over-issue.** ADR-0542 says an over-issue of a batch is
`409 pharma_lot_insufficient`, and records that in a concurrent race the core floor (`422
stock_insufficient`) "may refuse first". Measured before this change, on PG 16 as `crossengin_app`
on `--store pg`:

| Case | Answer |
|---|---|
| sequential, issue 5 of a batch of 4 | `409 pharma_lot_insufficient` |
| concurrent, 8 × 1 from a batch of 4, no other batch | 4 × 201, **4 × `422 stock_insufficient`** |
| concurrent, 8 × 1 from a batch of 4, a second batch present | 4 × 201, 4 × `409 pharma_lot_insufficient` |
| concurrent, 2 × 6 from a batch of 10, no other batch | 201, **`422 stock_insufficient`** |

So a client saw a different code for the same act depending on whether the item had other stock.
ADR-0542's own race test had added a second batch "so the refusal is the batch's", which is why its
measurement showed the pharma code. The cause is order: `compile.ts` pushed core's stock posting
effects (`stockMovementEffect`, which runs `applyStockDelta` with its `StockLevel` compare-and-set)
before `pharmaLotBalanceEffect`, so the core floor was evaluated first whenever the item's total and
the batch ran out together.

**2. Nothing compares the stored batch balance with its derivation on a schedule.** ADR-0542 added
`GET /v1/pharma/lot-balances/reconciliation` and `POST …/rebuild`, both a person's act.

**3. No cases and pallets.** A serialised pack (ADR-0543) was received, picked, shipped and returned
one by one. A distributor ships cases and pallets labelled with an SSCC (GS1 AI 00), and EPCIS
reports that as aggregation.

**4. Two ADR-0543/0544 mechanisms had not been run live end to end**: the track-and-trace drain's
retry, backoff and dead-lettering, and the pharmacovigilance deadline job's notices reaching an
officer's inbox.

## Decision

**1. One code.** `pharmaLotBalanceEffect` now runs **before** core's stock postings. It locks the
batch and refuses an over-issue under that lock, so the losing write of any race is
`409 pharma_lot_insufficient` and never reaches the core floor. `stock_insufficient` is still the
answer for a non-pharma item, and for a pharma item whose stored balance row has drifted above the
truth (the core floor is then the backstop). Measured after, same four cases: every refusal is `409
pharma_lot_insufficient`, including the two that were 422. Guard and effect refusals are declared in
the OpenAPI document generically, through `ACTION_HANDLER_REFUSALS`' `checks` arm (409 and 422 on
create and update), so no per-code declaration changes; both codes already had refusal-catalog
entries.

**2. A nightly reconciliation job that never repairs.** `erp-pharma-lot-balance-reconciliation`
(04:55 UTC) runs `reconcilePharmaLotBalances` through a read-only store over the job's tenant access
(every write method rejects), so it reads as the job actor and cannot write. It checks at most
**500 batches a run**, a window over the batches in id order that moves on each day, so every batch is
checked within `ceil(batches / 500)` days; the run's output counts `lots_total`, `lots_checked`,
`lots_not_checked_this_run`, `pairs_checked`, `pairs_agree`, `pairs_disagree` and
`pairs_unmaterialised`. On a disagreement it raises one ADR-0500 notice,
`automation.lot_balance_drift`, to each of `qualified_person` and `inventory_manager`, keyed on a
fingerprint of the disagreeing (batch, warehouse, stored, derived) set, so the same drift is raised
once. **It never calls rebuild**: which figure is right is a judgement, and a rebuild is a person's
act through the existing route. It runs per company under ADR-0541's gating. The compose grants
both roles the inbox (`--read-state-role`), a deployment test pairs the notified roles with the
grants, and the `[automation]` boot line counts them.

**3. Cases and pallets.** `LogisticUnit` (new pack entity): `sscc` (18 digits, GS1 check digit,
unique), `level` (`case` | `pallet`), `gs1_company_prefix_length`, `warehouse_id`,
`parent_unit_id` (a case on a pallet), `shipment_id` (the shipment a top-level unit is loaded on),
and server-stamped `status` (`open` | `shipped`) and `last_event_ref`. `PackSerial` gains
`logistic_unit_id`. The rules, in `operate-runtime/src/pharma-aggregation.ts`:

- **Pack**: set a pack's `logistic_unit_id` to a unit in its own warehouse, while the pack is in
  stock and the unit is neither loaded nor shipped. A pack is in at most one live unit
  (`409 pharma_pack_aggregated`); unpack (clear it) before packing elsewhere. A packed pack is not
  picked, returned or moved by a stock movement on its own.
- **Stack**: only a case goes on a pallet, in the same warehouse (`pharma_logistic_unit_nesting`,
  `pharma_logistic_unit_warehouse_mismatch`).
- **Load**: set the top unit's `shipment_id` on an open shipment from the same warehouse. Every pack
  in the unit tree must be in stock there, and the shipment's `ShipmentLot`s must have room for them
  (`pharma_logistic_unit_exceeds_allocation`, re-checked after a shipment row lock in the effect so
  two concurrent loads cannot over-pick). Loading picks every pack at once (`status picked`,
  `shipment_lot_id` set). Unloading, or cancelling the shipment, puts them back in stock.
- **Ship**: the shipment shipping marks every unit in each loaded tree `shipped`. A shipped unit's
  identity, contents, parent and shipment are fixed, and a pack that shipped in a unit cannot be
  taken out of it while it is still out with the customer; a pack that came back on a return can be
  packed again.
- **Scan**: `POST /v1/pharma/scan` reads AI 00 (refusing a bad check digit as
  `gs1_sscc_check_digit`) and answers the unit, its level, state, warehouse, shipment, and how many
  packs and cases it directly holds.

**Track and trace.** A dispatch of a shipment loaded in units carries its aggregation: EPCIS
`AggregationEvent`s (ADD, `packing`, `in_progress`), cases before their pallet, ahead of the
shipping `ObjectEvent` in the same document — EPCIS 1.2 XML for the **EDA**, EPCIS 2.0 JSON-LD for
**Tatmeen** — with SSCC URNs (`urn:epc:id:sscc:<prefix>.<extension><serial reference>`, checked
against the GS1 Tag Data Standard's own example) and deterministic event ids derived from the outbox
event, so a resend is the same document. The shipping event still lists every pack's SGTIN, so a
receiver that reads no aggregation reads the same packs. **RSD gets none**: the services its
integration guide names (as read for ADR-0543: Accept, Dispatch, Return, Deactivate, Import, Export)
take packs only, so an RSD dispatch stays a pack list with no SSCC. No new outbox event kind, so no
catalog `CHECK` changes: the aggregation rides in the dispatch payload built at queue time. **None of
this has been checked against any authority**; the EDA's published Masar B2B EPCIS material describes
packing events, and Tatmeen's format is not public.

The console's `/pharma/track-trace` page gains a *Cases and pallets* section (English and Arabic),
listing loaded units first, then open, then shipped, each linking to the unit's record, and saying
which reports carry aggregation. Arabic labels are in the pack's `i18n.ts`.

## Alternatives considered

- **Translate `stock_insufficient` to the pharma code at the HTTP layer.**
  - **Why not:** it would re-label a refusal from a lock the batch never took, and a non-pharma item
    sharing the entity would be relabelled too. Running the batch check first answers the question
    from the batch's own lock.
- **Let the reconciliation job rebuild a disagreeing balance.**
  - **Why not:** a disagreement is evidence that a write path or a hand edit moved stock without
    naming the batch; overwriting the stored figure with the derived one erases that evidence and may
    be the wrong figure. ADR-0542 made rebuild a person's act for this reason.
- **Reconcile every batch every night.**
  - **Why not:** each batch costs several reads per warehouse; an unbounded run on a large tenant
    outlasts its interval. The rotating window bounds a run and still reaches every batch.
- **Record packing as its own outbox event (an EPCIS packing `AggregationEvent` at pack time).**
  - **Why not here:** it needs a new event kind (a catalog `CHECK` change) and a decision about when
    a packing becomes reportable. Reporting the aggregation with the dispatch is what a receiver of
    the shipment needs, and is the smallest change.
- **Model a unit's contents as an array on the unit.**
  - **Why not:** the pack is the record whose state moves (in stock, picked, shipped); a reference
    from the pack lets every existing pack guard see its unit, and lets "one live unit per pack" be a
    property of one row.

## Consequences

- **Positive:** a batch over-issue answers one code however it races; stored batch balances are
  compared with their derivation every night without anyone asking, and nobody's figure is silently
  rewritten; a distributor can pack, stack, load and ship by SSCC, and EDA and Tatmeen dispatches say
  what was in which case and pallet.
- **Negative:** the reconciliation reads up to 500 batches' facts each night per company; a tenant
  with more batches waits up to `ceil(batches / 500)` days for a given batch to be checked.
- **Neutral:** `stock_insufficient` remains a possible answer for a pharma item whose stored balance
  is higher than the truth; the nightly job is what finds that state.
- **Reversibility:** moving the effect back is one line; the entity and the job are additive.

## Implementation notes

- `compile.ts`: the `pharmaLotBalanceEffect` push sits in a marked `pack-erp-pharma (ADR-0549)` block
  before the inventory-ledger effects; the aggregation guards, effect and stamps are wired only when
  `pharmaAggregationWired(manifest)`. A mutation test (moving the push back) fails the new
  single-batch race test in `pharma-lot-balance.test.ts`.
- `reconcilePharmaLotBalances` takes `lotIds` for the window. The job's store adapter answers `list`
  and `listPage` from `access.readAll` under the job read ceiling in one page.
- `withShipmentAggregation` attaches `aggregations` to Shipment dispatch events in the track-trace
  write effect; `track-trace-epcis.ts` turns them into `AggregationEvent`s and refuses
  (`EpcUnencodable`) an aggregation naming a pack the dispatch does not ship or a unit with no
  company-prefix length, as it already does for packs.
- The refusal-code rule (`packages/testing/src/strategy/refusal-codes.ts`) reads
  `PHARMA_AGGREGATION_REFUSAL_STATUS`; all twelve codes and `gs1_sscc_check_digit` are in both
  console refusal catalogs.
- A defect found by the new tests and fixed before commit: a pack in a shipped unit could be unpacked,
  because the "a shipped unit is no live unit" rule (written so a returned pack can be repacked)
  admitted clearing it; a pack still `shipped` in a shipped unit is now refused.

**Verified live** on PG 16, in compose order (migrate, app role, `document-indexes --pack erp-pharma`
— 56 enforced, including `LogisticUnit.sscc`), the API as `crossengin_app` on `--store pg`:

- the four over-issue cases above, all `409 pharma_lot_insufficient` after the change;
- the SSCC flow through HTTP: a bad SSCC refused, a pallet on a pallet refused, three packs packed
  into two cases on a pallet, a second packing refused, the pallet's SSCC scanned (`cases: 2`), a load
  onto a shipment with room for 2 of 3 refused, a case on a pallet loaded alone refused, the pallet
  loaded onto a shipment of 3 (all three packs `picked` onto its lot), unpacking from the loaded case
  refused, the shipment shipped (pallet and both cases `shipped`), and unloading or unpacking after
  shipping refused;
- the EDA fake received the dispatch with **3 `AggregationEvent`s and 5 SSCC URNs** before the
  shipping event;
- the track-and-trace drain: with the fake unavailable, a receive and a dispatch went pending with
  attempts 2–7 and backoff 120 s doubling to 3840 s (next attempts advanced by hand), and were `dead`
  at attempt 8; a qualified person re-queued the dead dispatch, which the fake (in reject mode)
  answered with `EPCIS-VAL-001` and the event showed `rejected` with that message; re-queued again in
  accept mode it went `accepted` with the authority's reference; a warehouse clerk was refused the
  outbox (403);
- `erp-pharma-pv-deadlines` (a run row queued by hand): `notices_raised: 2` for an overdue serious
  SA case; both pharmacovigilance officers read the notice in `GET /v1/meta/notifications` with its
  link to the case, and have an unread count;
- `erp-pharma-lot-balance-reconciliation` after a stored balance was edited by hand to 999: `15
  batches checked, 14 agree, 1 disagree, notices_raised: 2`; the qualified person and the inventory
  manager each read *"Batch stock disagrees with its movements: 1 batch balance"*; a second run raised
  nothing; the stored 999 was left as it was.

Not run live: `--store pg-columns` (covered by the in-memory runtime tests only), and the Tatmeen and
RSD fakes (EPCIS 2.0 aggregation is covered by unit tests).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should packing (and unpacking) be reported to the authority as its own event when it happens, rather than only with the dispatch? Needs a new outbox event kind and a catalog change. | Pharma | 2027-03-31 |
| Receiving supplier-labelled cases and pallets (an inbound SSCC with its contents) is not modelled; inbound packs are still scanned one by one. | Pharma | 2027-03-31 |
| A pack picked onto a shipment by hand (not in a unit) is not put back in stock automatically when the shipment is cancelled; only packs loaded in a unit are. Pre-existing ADR-0543 behaviour, not measured here. | Pharma | 2027-03-31 |
| `stock_insufficient` can still answer a pharma over-issue when the stored balance is above the truth; the nightly job reports that state but nothing refuses it by the pharma code. | Pharma | 2027-06-30 |
| None of the aggregation shapes has been checked against the EDA, Tatmeen or SFDA. | Pharma | before the first production connection |
| The reconciliation window is a constant (500); a tenant may want it larger or the job more frequent. | Pharma | 2027-06-30 |

## References

- GS1 General Specifications, AI (00) SSCC; GS1 Tag Data Standard, SSCC EPC URI.
- GS1 EPCIS 1.2 and 2.0, `AggregationEvent`; CBV `packing`, `in_progress`.
- EDA, *XML Commissioning, Packing, and Shipping in Masar B2B EPCIS Events* (as cited by ADR-0543).
- ADR-0500, ADR-0533, ADR-0541, ADR-0542, ADR-0543, ADR-0544.

## Addendum: the merge (2026-12-18)

The two "not run live" items are partly closed. On `--store pg-columns` (pharma companies served from
their own schemas, ADR-0547's order with no manual step), as `crossengin_app`: 8 concurrent issues of 1
from a batch of 4 with no other batch answered 4 × 201 and **4 × 409 `pharma_lot_insufficient`** with
the stored balance at 0, identical to `--store pg`; and the SSCC flow over `/v1/logistic-units` ran end
to end on both stores (bad SSCC, pallet on pallet, second packing, case loaded alone, unpacking a loaded
case and unloading a shipped pallet all refused by name; the pallet scanned; loading picked all three
packs; shipping froze all three units). `LogisticUnit` keeps the slug `logistic-units` under ADR-0546's
pluraliser, and the console's track-and-trace code already used it. The reconciliation job is in
ADR-0548's known-id set by derivation. The Tatmeen and RSD fakes are still not run.
