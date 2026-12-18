# ADR-0555: A supplier's pallet is received whole, and packing is reported when a unit closes

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0421 (effect stamps), ADR-0495 (refusal catalog), ADR-0533 (pharma distribution), ADR-0542 (stored batch balance), ADR-0543 (track and trace), ADR-0549 (cases and pallets), ADR-0551 (Arabic labels), ADR-0363 (planned widenings) |

## Context

ADR-0549 gave `pack-erp-pharma` SSCC-labelled cases and pallets (`LogisticUnit`) for **outbound**
packing and left two things open, both recorded in its open questions.

**1. Inbound units were not recorded.** A supplier's goods arrive as SSCC-labelled pallets of cases of
serialised packs. The receiving clerk scans the pallet label, the case labels and the packs, but the
only thing a receipt could record was the packs, one by one. The hierarchy the supplier built was lost
at the dock, so a received pallet could not be shipped onward as it arrived, and the receipt's report
said nothing about it. ADR-0549's guard also refused putting a pack that was not yet in stock into any
unit (`pharma_pack_not_packable`), so there was no way to say "this pack arrived in that case".

**2. Packing was reported only with the dispatch.** A shipment's dispatch carried one EPCIS
`AggregationEvent` (ADD, `packing`) per case and pallet loaded on it. So a unit packed and then
broken down before shipping was never reported, a pallet repacked between loads was reported as its
last state only, and the authority learned that a pallet existed only once it left. ADR-0549 deferred
reporting packing "when it happens" because it needs a new outbox event kind and a catalog `CHECK`
change.

What the queue already sent on receipt: a posted goods receipt queues one `receive` event (ADR-0543)
— an EPCIS `ObjectEvent` (`OBSERVE`, `receiving`, `active`) listing every pack's SGTIN for the EDA and
Tatmeen, an `AcceptService` list of packs for RSD — and nothing about units.

## Decision

### A unit is closed, and only a closed unit is loaded

`LogisticUnit` gains a client-written boolean **`closed`** (default `false`). Closing a unit says its
contents are final; it is the act that is reported:

- **Closing** refuses a unit that holds no packs (`pharma_logistic_unit_empty`), a pallet with a case
  on it still open (`pharma_logistic_unit_open`, new), a unit holding a pack that is not in stock
  (`pharma_logistic_unit_contents_unavailable`), and a unit still arriving on a receipt (below).
- **A closed unit's contents are fixed**: packing into it, unpacking from it, stacking a case on a
  closed pallet, taking one off it, reopening a case under a closed pallet, and deleting it are all
  `409 pharma_logistic_unit_closed` (new), each naming what to reopen. Reopening is refused while the
  unit is loaded or shipped, as any change is (ADR-0549's `lockedReason`).
- **Loading requires every unit in the tree closed** (`pharma_logistic_unit_open`). This changes
  ADR-0549's flow — pack, stack, load — to pack, close each case, close the pallet, load — and it is
  what guarantees a loaded unit's packing was reported before it left.

### A received unit names its receipt, and posting the receipt closes it

`LogisticUnit` gains **`origin`** (`packed_here` | `received`, default `packed_here`) and
**`goods_receipt_id`**. A received unit is recorded on a **draft** goods receipt:

- `origin: received` requires `goods_receipt_id`, and a unit packed here may not name one
  (`422 pharma_logistic_unit_origin_invalid`, new); the receipt must be a draft
  (`409 pharma_logistic_unit_receipt_locked`, new); the unit is in the warehouse the receipt receives
  into (`pharma_logistic_unit_warehouse_mismatch`). Origin and receipt are fixed once labelled
  (`pharma_logistic_unit_identity_fixed`).
- While the receipt is a draft, a **pack is scanned straight into its case**: `PackSerial.create`
  with `logistic_unit_id` naming a unit arriving on the same receipt as the pack's receipt lot. Until
  the receipt posts, such a unit holds only that receipt's packs and cases, and goes only on a pallet of
  that receipt (`409 pharma_logistic_unit_receipt_mismatch`, new); a pack being received does not go
  into a unit packed here, and an in-stock pack does not go into an arriving unit.
- It is **not closed by hand** while arriving (`409 pharma_logistic_unit_inbound_pending`, new).
- **Posting the receipt** refuses while a received label holds no packs (`pharma_logistic_unit_empty`,
  "scan its packs or delete its label") and otherwise closes every received unit on it (an effect,
  `last_event_ref = GoodsReceipt:<id>`). The packs become `in_stock` through ADR-0543's existing flow;
  nothing about the pack lifecycle, the four-eyes release, quarantine or the per-batch balance
  (ADR-0542) changes, because the unit records only where a pack is, never its stock.

**Kept intact or unpacked: both.** A posted received unit is a closed unit like any other: it can be
**loaded as it came** (a distributor that cross-docks a supplier's pallet ships it unopened, which is
common for whole-pallet pharmacy orders), or **reopened and unpacked**. Making unpacking mandatory
would force a person to break and rebuild a pallet that is already right; making it impossible would
strand every partial order. Reopening a received unit reports its unpacking (DELETE) — the
distributor did break the supplier's unit, and the authority should know.

### What is reported, and when

Two new supply-chain event kinds, **`aggregate`** and **`disaggregate`**
(`SUPPLY_CHAIN_EVENT_KINDS`, `TRACK_TRACE_EVENT_KINDS`, and the catalog's
`meta.track_trace_events.event_kind` `CHECK`). The rule is one sentence: **the act that changes the
hierarchy reports it once, when it happens; a document that moves the goods only observes it.**

| Write | Event | EPCIS (EDA 1.2 XML, Tatmeen 2.0 JSON-LD) | RSD |
|---|---|---|---|
| a unit closes | `aggregate` | one `AggregationEvent` ADD, `packing`, `in_progress`; no `ObjectEvent` | not told |
| a unit reopens | `disaggregate` | one `AggregationEvent` DELETE, `unpacking`, naming what it held | not told |
| a receipt posts | `receive` | `AggregationEvent` **OBSERVE**, `receiving`, per received unit, then the receiving `ObjectEvent` | packs, as before |
| a shipment ships | `dispatch` | ADD `packing` only for units loaded **open** (ADR-0549's, before this); none for closed units | packs, as before |

- **Queued in the write's own transaction**, by ADR-0543's track-trace write effect, now also reading
  `pharmaAggregationEvents` (the closing or reopening `LogisticUnit` update). A failure to queue fails
  the write, as before. A unit closed by a receipt's posting is an effect's write, which reaches no
  write effect, so it reports no packing — correctly: the supplier packed it, and the receipt observes it.
- **OBSERVE on receipt, not ADD.** The distributor saw the supplier's hierarchy at its dock; it did
  not make it. EPCIS's `OBSERVE` action on an `AggregationEvent` asserts a parent–child relationship
  without claiming to have created it, which is what a receiver can truthfully say.
- **No double reporting at dispatch.** A closed unit's packing went to the authority when it closed, so
  the dispatch names none of it again; the shipping `ObjectEvent` still lists every pack's SGTIN, as
  before. The only units a dispatch still carries (as ADD) are those loaded **open** — possible only
  for units ADR-0549 deployments loaded before this change — whose packing nothing reported. That is
  decided from the unit's own `closed` flag, so no outbox read is needed.
- **One event per unit.** A pallet closed over closed cases names the cases (with their prefix
  lengths, `SupplyChainAggregation.childUnits`) and its loose packs; each case was reported by its own
  closing. The dedupe key includes the write's `updated_at`, so closing, reopening and closing again
  are three reports.
- **RSD is told none of it**: `AUTHORITY_REPORTS_KIND`, a total map over authority × kind, answers
  `false` for RSD's `aggregate`/`disaggregate`, because the services its integration guide names
  (Accept, Dispatch, Return, Deactivate, Import, Export, as read for ADR-0543) carry packs and no SSCC.
  `RSD_SERVICE_FOR_KIND` names `null` for both and the builder refuses them.
- **Submission order.** A drain claims a batch with `UPDATE … RETURNING`, which answers in heap order,
  not the subquery's `ORDER BY` — found live: the first run submitted a pallet's packing before the
  receipt that brought its packs in. The drain now sorts each claimed batch by queue time, then by
  `TRACK_TRACE_SUBMISSION_RANK` (receive, unpack, pack, ship, decommission — the order events of one
  write happen in), then by id. Retries can still reorder events across batches; that is ADR-0543's
  behaviour and is an open question.

**None of these formats has been checked against a real authority.** The EDA's published Masar B2B
material describes packing events in EPCIS 1.2; Tatmeen's message specification is not public; and
whether either accepts a document holding only an `AggregationEvent`, an `OBSERVE` aggregation on
receipt, or a DELETE naming its children has not been tested anywhere.

### The console and the scan

`/pharma/track-trace` lists each unit's **origin** and a fourth state, **closed** (open → closed →
loaded → shipped), labels the two new event kinds, and its explanatory text says that closing reports
packing and that RSD is told none of it — English and Arabic. `POST /v1/pharma/scan` answers a unit's
`origin`, `goodsReceiptId` and `closed`. The six new refusal codes are in both refusal catalogs, and the
existing `pharma_logistic_unit_empty` entry now covers closing and receiving as well as loading. The
three new fields have Arabic labels (`field.origin`, `field.closed`, `value.packed_here`, and an
entity-scoped `received`, because core's مستلَم agrees with a masculine noun and وحدة is feminine).

## Alternatives considered

- **Report packing per pack write** (each `PackSerial.logistic_unit_id` set is an ADD with one child).
  - **Why not:** a 200-pack pallet would be 200 submissions to a national system, and a pack moved
    between two cases while packing would be reported twice. A warehouse seals a case once; reporting
    the seal is reporting the fact.
- **Keep reporting at dispatch and add pack-time events as well.**
  - **Why not:** that is double reporting by design — the same ADD twice for every shipped unit.
- **Dispatch carries the hierarchy as OBSERVE for every unit.**
  - **Why not:** harmless in EPCIS terms, but it sends the same relationship a second time and makes a
    verifier unable to say "shipping does not re-report packing". Carrying ADD only for units whose
    packing nothing reported is exact and covers ADR-0549's units.
- **Ask the outbox whether a unit's packing was already queued, at dispatch time.**
  - **Why not:** the runtime does not see the serving layer's outbox, and the answer is per authority;
    the unit's own `closed` flag says the same thing from the record.
- **A second entity for inbound units.**
  - **Why not:** an inbound unit becomes an ordinary unit once received (loaded intact, or reopened and
    repacked), and every guard about packs in units would have to look in two places. `origin` and
    `goods_receipt_id` on one entity keep "a pack is in at most one unit" a property of one field.
- **A `closed` status value on `LogisticUnit.status`.**
  - **Why not:** `status` is an effect stamp the server moves (open → shipped) and changing an enum's
    values on `--store pg-columns` is a type change the additive migrator does not make. A separate
    client-written boolean keeps the server's lifecycle and the person's act apart.
- **Let the clerk close an arriving unit by hand.**
  - **Why not:** closing reports packing (ADD), and the distributor did not pack a supplier's unit. The
    receipt's posting closes it with no packing report, and the receipt reports what it observed.

## Consequences

- **Positive:** a supplier's pallet is recorded at the dock with its cases and packs and can be shipped
  onward unopened; packing and unpacking reach the EDA and Tatmeen when they happen and once each; a
  receipt's report carries what arrived in which unit; RSD's reports are unchanged.
- **Negative:** loading now requires closing every case and the pallet first — one write per unit more
  than ADR-0549. A unit loaded open by an ADR-0549 deployment before upgrading still ships (its
  packing goes with the dispatch), but cannot be closed while loaded; unload it, close it, reload.
- **Neutral:** a unit event's `pack_count` is the packs the unit directly holds, at least 1 (the
  column's `CHECK`), so a pallet holding only cases shows 1.
- **Reversibility:** the three fields and two event kinds are additive. Reverting the loading rule is
  one guard; reverting the dispatch rule is one predicate.

## Implementation notes

- `pack-erp-pharma`: `LogisticUnit.origin`, `goods_receipt_id`, `closed`; Arabic labels.
- `operate-runtime/src/pharma-aggregation.ts`: six new refusal codes; `PHARMA_AGGREGATION_REQUIREMENTS`
  lists the three new fields; `arrivingOn` (a received unit's receipt while it is a draft) and
  `packArrivingOn`; the closing, nesting, packing and receipt-posting guards; the posting effect that
  closes received units; `pharmaAggregationEvents`, `receiptAggregation`, `shipmentAggregation` (open
  units only) and `withLogisticUnits` (which replaces `withShipmentAggregation`).
- `operate-runtime/src/pharma-serialisation.ts`: the two kinds; `SupplyChainAggregation.childUnits`;
  `describeSupplyChainPacks` / `describeSupplyChainLocation` exported so the unit events describe packs
  and locations exactly as the pack events do.
- `apps/operate-server`: `AUTHORITY_REPORTS_KIND` and `TRACK_TRACE_SUBMISSION_RANK` in
  `track-trace-model.ts`; `AGGREGATION_CBV_FOR_KIND` and `CbvShape.objectEvent` in `track-trace-epcis.ts`;
  the queue filter and the batch sort in `track-trace-service.ts`; the effect reads both event sources.
- `packages/kernel/src/bootstrap/meta-schema.ts`: `meta.track_trace_events.event_kind` admits the two
  kinds. On an applied database this is a widening the reconciler proves and plans (ADR-0363) —
  measured below.
- A defect found by the workspace rules while writing this: naming a local function `keyOf` made
  `pg-unreadable-rows.ts` resolve `operate-runtime-pg/document-integrity.ts`'s own `keyOf` callee to it
  (callees resolve by bare name) and report that page read undeclared; the local is `packKeyOf`.
- Tests: `pharma-aggregation.test.ts` 13 (6 new: closing, the events a closing reports, the legacy
  dispatch, a received pallet end to end, receipt pairing and intact loading, reopening a received case);
  `track-trace-epcis.test.ts` 4 new, `track-trace-service.test.ts` 2 new, `track-trace-model.test.ts`
  1 new; `operate-web` `track-trace.test.ts` extended. Mutation-checked: eleven mutations of the runtime
  (loading without closing, the dispatch carrying closed units, posting not closing, no receipt pairing,
  no arriving refusal, no receipt aggregation, unpacking a closed unit, posting an empty label, reopening
  under a closed pallet, no origin check, no `childUnits`), five of the EPCIS builders (receipt ADD for
  OBSERVE, a closing with an `ObjectEvent` in either format, the child URN fallback, DELETE as ADD), RSD
  told of packing, and the drain without its sort — every one caught.

### Verified live

PostgreSQL 16, compose order (extensions with the pure-SQL `uuid_generate_v7`, `crossengin apply
--confirm` 1040 statements, `app-role`, `column-schema`, `eraser-role`, `document-indexes` 69 of 69),
the API as **`crossengin_app`** (`NOSUPERUSER NOBYPASSRLS`) with `--industry-packs --track-trace`, a
company assigned `erp-pharma` and connected to local **fake** EDA, Tatmeen and RSD authorities, on
**both `--store pg` and `--store pg-columns`** (the pharma company served from its own schema), with
identical results:

- a received pallet with two cases and three packs recorded on a draft receipt, the packs scanned
  straight into their cases; a received unit with no receipt refused `origin_invalid`; closing an
  arriving case refused `inbound_pending`;
- posting the receipt: all three packs `in_stock`, the pallet and both cases `closed`, `origin
  received`; a received unit on the posted receipt refused `receipt_locked`;
- unpacking: removing a pack from the closed case refused `closed`, reopening the case under the closed
  pallet refused `closed`; reopening the pallet, then the case, then unpacking succeeded;
- packing the freed pack into a case packed here and closing it, closing the pallet again, loading the
  received pallet intact onto a shipment and shipping it;
- the outbox: `receive` (3 packs), two `disaggregate`, two `aggregate`, one `dispatch` (2 packs), all
  accepted by the fake EDA; the documents it received: the receipt with three `OBSERVE receiving`
  `AggregationEvent`s before its `ObjectEvent`, each unpacking a lone `DELETE unpacking`, each closing a
  lone `ADD packing`, and **the dispatch with no `AggregationEvent` at all**;
- submission order: before the batch sort, the fake received a pallet's packing before the receipt
  that brought its packs; after it, receipt, unpackings, packings, shipping, on both stores;
- the catalog widening on a populated table: with the old five-value `CHECK` restored and four rows
  present, `crossengin apply --plan` planned one guarded `replace_column_check`, `--confirm` executed
  it, and the re-plan was clean.

Not run live: the Tatmeen and RSD transports with these events (covered by the service and builder
tests against the same fakes), an upgrade of an existing `--store pg-columns` tenant schema gaining the
three columns (the additive migrator backfills defaults; not exercised), and a unit loaded open by an
ADR-0549 deployment shipping after the upgrade (covered by a runtime test only).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| None of the aggregation shapes — a document holding only an `AggregationEvent`, `OBSERVE` on receipt, `DELETE` naming its children — has been checked against the EDA, Tatmeen or SFDA. | Pharma | before the first production connection |
| A retried event can be submitted after a later one of the same tenant (the batch sort orders one claim only). Should a tenant's events be strictly serial per authority? | Pharma | 2027-03-31 |
| Should an inbound unit's SSCC be checked against the supplier's despatch advice (an ASN), rather than taken from the scan? No ASN is received today. | Pharma | 2027-06-30 |
| A received pack decommissioned by a recall while in a closed unit stays recorded in it; the unit can then be loaded only after it is reopened and the pack removed. Should a recall reopen the units its packs are in? | Pharma | 2027-06-30 |
| Cancelling a posted goods receipt is not reflected on its packs or units (pre-existing ADR-0543 behaviour). | Pharma | 2027-06-30 |

## References

- GS1 EPCIS 1.2 and 2.0, `AggregationEvent` actions ADD, OBSERVE, DELETE; CBV `packing`, `unpacking`,
  `receiving`.
- EDA, *XML Commissioning, Packing, and Shipping in Masar B2B EPCIS Events* (as cited by ADR-0543).
- ADR-0533, ADR-0542, ADR-0543, ADR-0549.
