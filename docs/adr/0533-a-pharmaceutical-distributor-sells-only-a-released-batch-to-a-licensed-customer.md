# ADR-0533: A pharmaceutical distributor sells only a released batch to a licensed customer

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0419 (document locks), ADR-0430 (system writer), ADR-0431 (inventory), ADR-0432 (tax and numbering), ADR-0500 (automation notices), ADR-0522 (stock movement trace), ADR-0523 (industry packs per company); CRM ADR-0005 and ADR-0009 (`-crm-pharma-`, read only) |

## Context

The first market for the pharma CRM is pharmaceutical and medical-supply distributors in the Gulf and
Egypt. Their back office is an ERP that knows which **batch** moved, refuses to sell one that quality
has not released, sells it only to a customer whose licence is current, keeps to the regulated price,
and can say, when a batch is recalled, which customers received how much of it. ERP Core already has
items, warehouses, purchase orders, goods receipts, sales orders, shipments and (since ADR-0522) lot
and expiry on a stock movement. It has none of the distributor's rules, and its goods-receipt and
shipment postings write their movements with **no lot** (ADR-0522 measured it and declined per-lot
balances for that reason).

ADR-0523 sells an industry pack to one company on a shared server and refuses to assign a pack that
**redefines** a core entity while the company holds records in it. A distributor usually starts on
ERP Core, so a pack that redefined `Item`, `SalesOrder` or `Shipment` could not be sold to the
customers it is for.

### What the regulations require (primary sources)

- **WHO Good storage and distribution practices for medical products**, TRS 1025 Annex 7 (2020):
  quality-system release before supply, storage under the labelled conditions, first-expiry-first-out,
  documented returns kept apart until assessed, a recall procedure able to identify every customer of
  a batch, records of temperature excursions. <https://www.who.int/publications/m/item/trs-1025-annex-7>
- **SFDA** (Saudi Arabia): Guidelines on Good Storage and Distribution Practices (GSDP) and the
  *Products Recall Guidance*; the *Drug Track and Trace System* (RSD) requires a GS1 DataMatrix
  carrying GTIN, serial, expiry and batch — AIs (01)(21)(17)(10) — with locations identified by GLN;
  the integration guide is DTTS v2.1 (<https://www.sfda.gov.sa/sites/default/files/2024-08/IntegrationGuideDTTSV21.pdf>).
  SFDA *Pricing Rules* (effective 14 January 2021) fix a public price per registered product built
  from ex-factory, wholesale and pharmacy margins.
- **UAE MOHAP — Tatmeen**: the national track-and-trace platform, mandated by ministerial decree in
  2021 and launched in 2023; distributors report packing, shipping and receiving events against
  GS1-serialised packs.
- **Egypt EDA**: Decree 475 of 2025 establishes the unified national electronic pharmaceutical
  track-and-trace system, with Decree 804 of 2025 its guideline (and 499 of 2021 on barcodes); the EDA
  GSDP guide (EDREX:GL.CIP.005, v05/2025) requires FEFO.
- **GS1 General Specifications**: AI (17) is `YYMMDD`; AI (10) is up to 20 characters and needs an FNC1
  separator when not last; a day of `00` means the last day of the month — and GS1 healthcare
  guidance withdraws `00` for regulated healthcare from 1 January 2025.

**Not verified here**: the distributor-specific RSD event sequence and message fields beyond the
integration guide's summary; Tatmeen's message specification (not public); the SFDA wholesale and
pharmacy margin percentages; Egypt's Phase-1 dates. GS1's General Specifications Change Notification
21-040 could not be fetched (403). Nothing in this ADR depends on any of them: they are the content of
the three reporting clients this ADR declines to write.

## Decision

**`pack-erp-pharma` extends ERP Core and redefines nothing.** It adds sixteen companion entities,
derived as `overriddenEntities = []` by ADR-0523's catalog, so it can be assigned to a company that
already holds core records. A core entity is never copied: a batch, a licence and a registration are
records *about* an item or an account.

| Entity | What it records |
|---|---|
| `PharmaProduct` | the item as a medicine: GTIN (check digit verified), dosage form, storage class, controlled schedule, lot or serial tracking |
| `ProductRegistration` | the marketing authorisation per market and authority, its expiry, the regulated public price |
| `PharmaLot` | a batch: lot number, manufacture and expiry dates, QA status (`quarantine` → `released` / `rejected` / `recalled` / `expired`) |
| `PharmaCustomer` | an account as a licensed customer: type, market, minimum remaining shelf life |
| `CustomerLicence` | a pharmacy, hospital, clinic, wholesale or controlled-substances licence, its validity and which schedules it authorises |
| `PharmaStorageProfile` | what a warehouse may hold: quarantine area, ambient / controlled-room / cold-chain / frozen, controlled-drug vault |
| `ReceiptLot`, `ShipmentLot` | the batches a goods receipt received and a shipment carried |
| `ControlledDrugApproval`, `PriceException` | a qualified person's approval of a controlled-drug order; an approved price above the registered one |
| `Recall`, `RecallLot`, `RecallImpact` | a recall, its batches, and the customer quantities it reaches |
| `PharmaReturn` | a customer return held in quarantine until decided |
| `TemperatureExcursion`, `ExcursionLot` | a cold-chain excursion and the batches it touched |

Roles added: `qualified_person` (releases, rejects and recalls batches; approves controlled-drug
orders; decides returns and excursions) and `regulatory_affairs` (registrations, licences, price
exceptions). Warehouse, sales and finance use core's roles.

**The rules are write guards and effects** (`operate-runtime/src/pharma-distribution.ts`, wired by
`compileOperateServer` only when the manifest has the pack's entities, and reaching only an item that
has a `PharmaProduct`):

1. **A batch is born in quarantine and released by someone other than the person who received it.**
   The release transition reads the batch's creator, the creators of the lot-naming receipt movements
   and of its `ReceiptLot` rows; any of them, or an unattributed actor, is `422 pharma_four_eyes`. An
   expired batch cannot be released (`409 pharma_lot_expired`). A batch's identity (product, item, lot
   number, dates) never changes.
2. **The core postings are covered, because they move stock without a lot.** A goods receipt of a
   pharmaceutical line cannot be posted until its `ReceiptLot` rows add up to the outstanding quantity
   (`409 pharma_receipt_not_allocated`), each naming a batch still in quarantine. A shipment cannot
   ship until its `ShipmentLot` rows add up to each line's remainder
   (`409 pharma_shipment_not_allocated`). A batch's quantity in a warehouse is derived from the
   lot-naming movements written directly, the receipt lots of posted receipts and the shipment lots of
   shipped shipments — never from `StockLevel`, which counts the item across batches.
3. **Only a released, unexpired batch, not under an open excursion, is sold or issued**
   (`409 pharma_lot_not_released`, `pharma_lot_expired`, `pharma_lot_under_excursion`). A batch that is
   not released may only be received into quarantine, returned, moved into a quarantine area or
   destroyed.
4. **FEFO is refused, not warned.** Picking a batch when an earlier-expiring released batch is free in
   the same warehouse and acceptable to the customer is `409 pharma_fefo_violation`, naming the batch
   to take. There is no override: a warning that can be clicked through is not what a GSDP inspector
   reads, and the eligible set already excludes what may legitimately be skipped — a batch short of
   the customer's minimum shelf life, one under excursion, one fully allocated.
5. **Customer shelf life.** A batch expiring before *today + the customer's minimum shelf life* is
   `409 pharma_shelf_life_insufficient`.
6. **Licensing.** A sales-order line, a confirmation, a shipment and an invoice to a pharma customer are
   refused when no pharmacy / hospital / clinic / wholesale licence is valid that day
   (`409 pharma_licence_missing`). A controlled line needs a licence authorising its schedule
   (`pharma_controlled_not_authorised`) and, before confirmation, a `ControlledDrugApproval` approved by
   a qualified person who did not raise the order (`pharma_controlled_approval_required`).
7. **Registration and price.** A product is not sold into a market without an active, unexpired
   registration (`pharma_registration_missing`). A price above the registered public price is
   **refused** (`422 pharma_price_above_registered`) unless an approved `PriceException` for that
   customer and product covers it; a price exception is approved by regulatory affairs or the
   controller, never by its author. Refused rather than warned because the price is regulated, and an
   exception is the documented path the regulators already expect.
8. **Storage.** Stock is received or transferred only into a warehouse whose profile supports the
   product's storage class (`pharma_storage_class_unsupported`), controlled drugs only into a vault
   (`pharma_controlled_storage_required`); nothing is issued from a quarantine area.
9. **Recalls.** A recall names its batches before it is initiated (`pharma_recall_has_no_lots`) and its
   batches are fixed afterwards. Initiating it is an **effect**: each batch becomes `recalled`, and one
   `RecallImpact` row is written per (customer, shipment, batch) from the shipped shipment lots — the
   affected customers and quantities, as records the recall page and a follow-up can read.
10. **Returns** come back only into a quarantine area (`422 pharma_return_not_quarantined`); a
    `PharmaReturn` is restocked, destroyed or returned to the supplier by a qualified person who did
    not raise it, and restocked only into a released batch.
11. **Excursions** are assessed with a disposition by someone other than the reporter; assessing one
    `quarantine` or `reject` moves its batches.

**Destruction of an expired batch** uses ADR-0522's `destruction` movement unchanged: a responsible
employee and a different, active witness, posting Dr inventory write-offs (5200) / Cr inventory at
standard cost.

**GS1 DataMatrix.** `operate-runtime/src/gs1.ts` parses both the raw (FNC1 / `\x1d`) and the
human-readable `(01)…` forms for AIs (01)(10)(17)(21), refusing an unknown AI, a repeated AI, a
malformed value, a wrong GTIN check digit and an impossible expiry. A day of `00` is read as the
month's last day **with the warning `expiry_day_unspecified`**, because regulated healthcare should no
longer print it. `POST /v1/pharma/scan` (authorised as a read of `PharmaProduct`) answers the product,
the registered batch, any disagreement (`product_unknown`, `lot_unregistered`,
`expiry_differs_from_registered_lot`) and a `receipt` object ready to post. It writes nothing.

**Jobs.** Four daily alerts are served through the ADR-0430 handler registry and write nothing: batch
expiry (released within 90 days, past expiry still on the shelf), licence expiry (30 days, and
customers with none valid), registration expiry (90 days) and recall follow-up (open customer
quantities per initiated recall). Their counts go to the run's output. **Saudi RSD, UAE Tatmeen and
Egypt EDA reporting are declared and declined by name** (`ERP_JOB_ABSENCES`): there is no client, and a
`ShipmentLot` carries a batch but not the pack serials those systems need.

**Console.** A *Pharma distribution* page (sidebar link shown when the viewer may list batches): an
expiry dashboard (batches on the shelf by months to expiry), a QA queue (release and reject through
the batch's own transitions, so the four-eyes refusal is the server's, shown through the refusal
catalog) and the recalls with their affected customers. Every refusal code has a catalog entry. The
pack's ten list views drive the ordinary entity pages. English labels only.

**PHI and pharmacovigilance are out.** The pack declares no `phi` or `regulated` field, so ADR-0523's
encryption rule does not stop it being sold on the shipped `--store pg`.

## Alternatives considered

- **Redefine `Item` / `SalesOrder` / `Shipment` with pharma fields.**
  - **Pros:** one record per thing.
  - **Cons:** ADR-0523 refuses the assignment while the company holds records in a redefined entity —
    which is every company already on ERP Core.
  - **Why not:** the pack would be unsellable to its own market.
- **Make the core goods-receipt and shipment postings lot-aware.**
  - **Pros:** the movements themselves would carry the batch, and per-lot `StockLevel` would follow.
  - **Cons:** changes postings every pack uses, ADR-0522's declined per-lot balance with them.
  - **Why not:** the companion rows plus a coverage guard give the same traceability with no change to
    core's postings; the derived balance is computed where it is needed.
- **Warn on FEFO and price, refuse nothing.** Rejected above: a warning a person can dismiss is not a
  control, and both decisions already have a documented exception path (an ineligible batch; an
  approved price exception).
- **Write the three track-and-trace clients now.** No message specification for Tatmeen is public, the
  RSD distributor events and the EDA Phase-1 interface were not verified, and serial-level shipment
  records do not exist yet. Declining by name says so.

## Consequences

- A company assigned `erp-pharma` gets the rules on its own writes; every other company is untouched,
  and an item without a `PharmaProduct` is untouched in a pharma company too — which is also what lets
  the CRM's field-force movements of non-medicine items through.
- **CRM fit** (ADR-0005, ADR-0009 of the CRM): the CRM moves samples with `transfer_out`/`transfer_in`
  into a rep's `field_custody` warehouse, `sample_disbursement` and `destruction`, all naming lot and
  expiry since ADR-0522. Under this pack those movements of a medicine must name a **registered,
  released** batch (a recalled batch cannot be disbursed), a transfer into a field-custody warehouse
  needs a storage profile supporting the product's class, and a disbursement cannot come from a
  quarantine area. The CRM's own `controlled` product flag and this pack's `controlled_schedule` are
  separate vocabularies; mapping them is the CRM's to decide.
- `meta` gains no table: every pack entity is an entity record (`--store pg`) or a table in the
  company's schema (`--store pg-columns`, ADR-0523).
- The event-name workspace rule now picks a lifecycle helper's transitions as the object array that
  carries `to:` — pharma's helper passes its states as objects first, and the rule read them as the
  transition list and reported no targets, silently.

## Verification

- Unit tests: `pack-erp-pharma` (11, including lineage resolution and validation), `gs1.ts` (7),
  `pharma-distribution.ts` (20, one per rule plus the destruction GL), `pharma-scan-handler.ts` (3),
  coverage over the resolved pack in `erp-job-handlers.test.ts`, `operate-web/lib/pharma.test.ts` (7),
  the industry-pack catalog counting seven sellable packs, and the workspace rules (837).
- One full sweep, `pnpm -r build && pnpm -r typecheck && pnpm -r test`: exit 0, **27,133 tests over
  91 members**. Two string comparisons a lint run caught afterwards were tightened (a price compared
  at its own scale; a batch expiry read only when it is a string), and the affected package's suite
  and the live run below were repeated on the final code. The sweep also surfaced the counts other
  suites pin over the built-in packs (seven → eight packs, 146 → 175 list views, the event-name census)
  and a test that lists the packs `operate-runtime` can reach, which now measures pharma too.
- **Live on PostgreSQL 16, API as `crossengin_app`** (confined on all 121 policied tables), ERP Core
  with `--industry-packs`, `erp-pharma` assigned to one company, **on both `--store pg` and
  `--store pg-columns`, 77 checks each, no failure**: the pack listed as sellable on `pg`; a bad GTIN
  refused; a scan before and after the batch was registered, a day-`00` scan warned, a misread scan
  refused; a goods receipt refused until its batches were recorded, then posted (Dr 1200 / Cr 2100,
  200.00); the receiver refused releasing their own batch, another qualified person released it; a
  line to a customer whose licence expired refused; a price above the registered one refused; an
  unreleased batch refused at picking; shipping with nothing picked refused; picking the later batch
  refused FEFO, the earlier one picked and shipped (COGS 60.00); a 400-day customer refused a batch
  with less life left; a recall refused until it named a batch, then initiated — the batch became
  `recalled` and one `RecallImpact` named the customer and 30 units; an issue from the recalled batch
  refused; a return into the saleable warehouse refused and accepted into quarantine; an expired
  batch refused release, marked expired, its destruction refused without a witness and posted with
  one (Dr 5200 / Cr 1200, 10.00). On `pg-columns` the company's batches live in its own schema.

## Open questions

1. **Track-and-trace clients** for RSD, Tatmeen and EDA, which need serial-level `ShipmentLot` rows
   (serials per pick) and GLNs on warehouses and accounts.
2. **Pharmacovigilance** (adverse-event intake, PSURs) is PHI-adjacent and out of this pack.
3. **Notices.** The alerts count into the run output; ADR-0500's notices have no pharma template, so a
   recall or a lapsing licence notifies nobody yet.
4. **Jobs per company.** On a deployment selling the pack per company the scheduler does not enqueue
   pack jobs for that company (ADR-0523 open question 1), so the alerts run only where the pack is the
   deployment's own.
5. **A per-company pack's `unique` declarations are not enforced on `--store pg`.** Measured live: a
   second `PharmaProduct` with an existing GTIN is **201** on `pg` and **409 `unique_violation`** on
   `pg-columns`. `document-indexes` builds the indexes of the manifest its `--pack` names, and nothing
   builds them for a pack sold per company — true of every pack ADR-0523 sells, not only this one. The
   pack's entities have distinct names, so building every sellable pack's indexes in that one-shot
   would be safe; it is ADR-0523's step to change.
6. A customer return movement posts at standard cost against the variance account (ADR-0522's rule
   for a direct `return`), not as a credit note; the commercial side of a return is a credit note
   raised separately.
7. Per-lot `StockLevel`, so a batch balance is read rather than derived.
