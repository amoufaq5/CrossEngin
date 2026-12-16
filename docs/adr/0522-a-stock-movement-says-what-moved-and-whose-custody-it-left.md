# ADR-0522: A stock movement says what moved, and whose custody it left

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0431 (inventory), ADR-0359 (list surfaces), ADR-0421 (write surface), ADR-0465, ADR-0495, ADR-0501, ADR-0502, ADR-0521 |

## Context

A pharma CRM tracks medical samples issued to sales reps, and it connects to this ERP as an agent
(ADR-0501/0502). Its own design (the CRM's ADR-0005) records five gaps in `StockMovement`, each
worked around on the CRM side:

- **F1/F2.** A movement carried no lot, no expiry and no serial. The CRM read
  `lot:<n> exp:<YYYY-MM-DD>` out of the free-text `reason`, and reps typed the serials of
  controlled units, so nothing compared what a rep confirmed against what left the warehouse.
- **F3.** The two halves of a transfer were joined only by `reference`, and the list was filterable
  by `item_id` and `warehouse_id` and sortable by nothing (`StockMovement` had no list view, so
  `listConfigForEntity` gave it an empty `sortableFields`, ADR-0359). Every poll re-read every
  movement at every rep location.
- **F4.** Nothing said that a warehouse was a person's own stock, or whose.
- **F5.** The ERP never heard that a sample was handed to a prescriber or destroyed, so it could not
  see a rep whose hand-overs were fictitious.

Separately, `stock_insufficient` answered one fixed sentence for every shortfall, so the CRM's relay
could classify the refusal but not say which item, where, or by how much.

## Decision

Five changes, in `pack-erp-core` (the shape), `operate-runtime/src/stock-trace.ts` (two new guards)
and `operate-runtime/src/inventory.ts` (the types, the shortfall and the postings).

### 1. Lot, expiry and serial numbers

`StockMovement` gains `lot_number` (text 64, indexed), `expiry_date` (date) and `serial_numbers`
(an array of text 64), all optional. `Item` gains `expiry_tracked` (boolean, required, default
`false`), separate from `tracking` because expiry belongs to a lot or a unit and is not a third way of
identifying one: a serial-tracked drug sample expires and a lot-tracked bulk chemical may not.

`stockMovementTraceGuard` holds a **directly written** movement (create only) to its item:

| Item | Movement must | Refused as |
|---|---|---|
| `tracking: lot` | name `lot_number` | `stock_lot_required` |
| `expiry_tracked: true` | name `expiry_date` | `stock_expiry_required` |
| `tracking: serial` | list `serial_numbers`, one per unit, so the quantity is whole and equals the count | `stock_serials_required`, `stock_serials_count_mismatch` |
| any | list no serial twice | `stock_serials_duplicated` |
| any | list at most 10,000 serials | `stock_serials_too_many` |
| `tracking: none` / not serial / not expiry-tracked | name no lot / serials / expiry | `stock_tracking_not_declared` (`field`, `tracking`) |
| one item, one lot | carry one expiry, whoever records it | `409 stock_lot_expiry_conflict` (`lotNumber`, `recordedExpiry`) |

A negative adjustment counts its serials by magnitude. The lot-expiry check asks for "a movement of
this lot naming another expiry": both Postgres stores answer that exactly in one page, since `<>`
excludes a row with no expiry.

**Per-lot balances are out of scope, and the reason is measured, not preferred.** Four writers move
stock without a lot: the goods receipt, its cancellation, the shipment and a stock level set by hand.
Their documents (`PurchaseOrderLine`, `SalesOrderLine`, `StockLevel`) have no lot field, so their
movements carry none. A per-lot balance kept beside `StockLevel` would therefore miss every unit those
writers move, and refusing "an issue of a lot the warehouse does not hold" from that balance would
refuse the depot's legitimate transfer of stock it received through a goods receipt. So the
quantities in any refusal are the item's in that warehouse across every lot, and the shortfall says so.
The prerequisite is a lot on the document lines; it is open question 1.

### 2. Pairing a transfer, and reading movements incrementally

A `transfer_in` may name `transfer_out_movement_id`, and a `transfer_out` may name
`destination_warehouse_id`. Both are optional, so a client writing a transfer as before still can. When
a `transfer_in` names its out, the guard locks the out's row (`FOR NO KEY UPDATE`) and refuses:

- `stock_transfer_pair_mismatch` with `mismatch` one of `type` (the named movement is not a
  `transfer_out`), `item`, `quantity`, `lot`, `expiry`, `serials` (as a set; order does not matter),
  `warehouse` (same warehouse), `destination` (not where the out said it was going). A
  `transfer_out` whose destination is its own warehouse is refused the same way;
- `409 stock_transfer_already_received` (`transferOutMovementId`, `transferInMovementId`) for a second
  receipt. The lock decides concurrent receipts in turn.

A one-directional link is enough because movements are immutable (ADR-0431): the out exists before
the in, and "is this out received?" is the filter `transfer_out_movement_id=<out id>`.

**Incremental reads.** `StockMovement` gains a list view (`stock_movement.list`) sorted by
`created_at` ascending with eleven columns, so a client can filter and sort on `created_at`,
`occurred_at`, `movement_type`, `item_id`, `warehouse_id`, `quantity`, `lot_number`, `expiry_date`,
`reference`, `transfer_out_movement_id` and `destination_warehouse_id` (references stay filterable as
before). The poll key is `created_at`, which the server stamps and a client cannot set (ADR-0421), and
not `occurred_at`, which the client supplies and may backdate:

```
GET /v1/stock-movements?warehouse_id=<id>&created_at[gte]=<last created_at seen − overlap>&limit=100
```

then follow `page.nextCursor` until it is `null`, and drop ids already seen. The overlap is needed
because `created_at` is stamped before the write commits, so a slow write can become visible after a
faster one stamped later. Re-reading is safe because a movement never changes. Ten minutes covers the
serving pool's statement and idle-in-transaction timeouts (ADR-0425) with room to spare.

### 3. A rep's custody location

`Warehouse.warehouse_type` gains `field_custody`, and `Warehouse` gains `custodian_employee_id`
(a reference to `Employee`). `custodyLocationGuard`:

- a `field_custody` warehouse names its custodian (`warehouse_custodian_required`);
- only a `field_custody` warehouse may (`warehouse_custodian_not_custody`, `warehouseType`);
- the custodian is an active employee when the location is made, reassigned or reactivated
  (`warehouse_custodian_not_active`, `employeeStatus`);
- one employee holds at most one **active** custody location (`409 custody_location_exists`,
  `custodianEmployeeId`, `existingWarehouseId`). An inactive or closed location does not count.

The last rule is decided under an exclusive lock on the employee's row, so two locations made for one
person at once are decided in turn. An edit that changes none of type, custodian and status re-checks
nothing.

**The custodian is an `Employee`**, for three reasons. `meta.users` is the platform's login registry:
it has no `tenant_id` and is not an entity, so no entity field can reference it, and a rep may never
log in to the ERP. A CRM profile id would be a reference nothing in this database can enforce or
resolve. `Employee` is the tenant's own record of the people it employs, it is in every pack, and it
carries `status`, which is what "active custodian" and "active witness" need. The CRM maps its rep
profiles to employee ids, as it already maps reps to warehouses.

### 4. A readable `stock_insufficient`

Every refusal of a write below zero now comes from one producer, `stockInsufficient`, and carries:

```json
{
  "error": "stock_insufficient",
  "detail": "item SMP-LOT (lot L1) has 4.000 on hand in warehouse BAG-A and this write takes 50.000; record the receipt first, or set …",
  "shortfall": {
    "itemId": "rec_…", "sku": "SMP-LOT",
    "warehouseId": "rec_…", "warehouseCode": "BAG-A",
    "available": "4.000", "requested": "50.000", "lotNumber": "L1"
  }
}
```

There were four raising sites, and all four use it: `applyStockDelta` (a direct movement, a goods
receipt, a receipt's cancellation, a shipment's issue), the stock-level edit, and the shipment's
pre-check. The sentence is built from the shortfall's own fields, so the two cannot disagree.
`available` is the on-hand quantity before the write. `requested` is the positive amount the write
takes. `lotNumber` is the lot the movement named, or `null`: there is no per-lot balance (see 1).
The standard cost is never read into it. A SKU and a warehouse code are not classified and are read by
everyone who reads the item and the warehouse.

To carry fields beside `error` and `detail`, `PostingRefused` and `WriteGuardBlock` gain an optional
`facts` object. The handler spreads it **before** `error` and `detail`, so a fact cannot replace the
code or the sentence. The OpenAPI handler-error schema already admitted further keys, so no response
declaration changed (ADR-0471).

### 5. Sample disbursement and witnessed destruction

`movement_type` gains `sample_disbursement` and `destruction`, both taking stock out (direction −1).
`STOCK_MOVEMENT_TYPES` and two total maps over it replace the old free `Record<string, …>`:

- `MOVEMENT_TYPE_POSTING` gives each type its direction and where its value goes. `MOVEMENT_DIRECTION`
  is now derived from it.
- `MOVEMENT_TYPE_FIELDS` gives each type the type-specific fields it requires and permits.

So a ninth type is a compile error until it says both. A test also holds `STOCK_MOVEMENT_TYPES` equal
to the pack's enum, which is how the runtime and the pack can no longer drift apart. Before this,
there was no totality fence over movement types at all: `MOVEMENT_DIRECTION` was a `Record<string, …>`,
and a type missing from it moved nothing.

| Type | Requires | Permits | Refused as |
|---|---|---|---|
| `sample_disbursement` | `recipient_reference` | `responsible_employee_id` | `stock_movement_field_required` (`field`, `movementType`) |
| `destruction` | `responsible_employee_id`, `witness_employee_id` | — | the same, and `stock_destruction_witness_is_responsible` when the two are one employee |
| `transfer_in` / `transfer_out` | — | the pairing field above | — |
| any other | — | none of these | `stock_movement_field_not_applicable` (`field`, `movementType`) |

A named responsible employee or witness must be active (`stock_movement_person_not_active`, `field`,
`employeeStatus`). `recipient_reference` is an opaque id from the system that knows the prescriber
(the CRM's `crm:hcp:<id>`). It identifies a person, so it is classified `pii`: its value stays out of
the audit trail that survives an erasure (ADR-0428). It is read and written by `erp_admin`,
`inventory_manager` and `warehouse_clerk`, and not by the general observer or procurement.

**"Different person" is checked between two employees, and that is the honest limit.** The writer is
an ERP user or an agent, and nothing links a `meta.users` id or an agent to an `Employee`. So the
server cannot check that the accountable employee is the person typing. It records both named people,
refuses them being one, and refuses either being inactive.

**Postings**, when the item has a standard cost and the manifest has a ledger (as for every other
direct movement):

| Type | Entry | Debit account |
|---|---|---|
| `sample_disbursement` | Dr promotional expense / Cr inventory, at standard | `finance.sampleDisbursementAccountCode`, else `expenseAccountCode`, else the placeholder `sample_disbursement_expense` |
| `destruction` | Dr write-off / Cr inventory, at standard | `finance.inventoryWriteOffAccountCode`, else `inventoryVarianceAccountCode`, else `inventory_write_off` |

The middle step follows ADR-0505's bank-charges rule: a tenant that upgrades without setting the new
codes posts where the same value went before (the expense account, or the variance account that every
direct movement used), rather than being refused. Neither is a variance, because the stock has left
the business and no later movement reverses it. The entry is `SM-<movement id>`, as before.

The starter chart (version `2026-12-2`, 28 accounts) gains **5200 Inventory write-offs**, which the
new `inventoryWriteOffAccountCode` points at. **6240 Promotional materials** (ADR-0521) moves under
the new `sampleDisbursementAccountCode`, because a sample handed out is a promotional material given
away. Rerunning the starter chart on an existing workspace adds 5200 and fills the two settings when
they are unset.

### Where each rule applies

The guards run only on writes that pass the gateway: a person, an agent or a job writing through the
system writer. The document postings write their movements through the store, and their documents
carry no lot, so those movements carry none either. Each rule is wired only where the manifest has its
fields (`stockTraceShape`), so a tenant's own manifest with an older `StockMovement` keeps working.

### What the CRM changes

- **Lot, expiry, serials.** Read `lot_number`, `expiry_date` and `serial_numbers` instead of parsing
  `reason`. Check a controlled confirmation's serials against the issue's `serial_numbers`, which are
  now what left the warehouse.
- **Pairing.** Read the depot from the `transfer_in`'s `transfer_out_movement_id` (one `GET` of that
  movement), instead of matching `reference`. Ask the warehouse to write that link and
  `destination_warehouse_id`. A `transfer_out` naming a rep's location with no `transfer_in` pointing
  at it is stock in transit to that rep.
- **Polling.** Poll
  `GET /v1/stock-movements?warehouse_id=<location>&created_at[gte]=<watermark − 10 min>&limit=100`
  and page by `nextCursor`. Advance the watermark to the largest `created_at` seen, and drop ids
  already seen.
- **Custody.** A rep's location can be read off the ERP: `GET /v1/warehouses?warehouse_type=field_custody&custodian_employee_id=<employee>`.
- **Refusals.** The relay can read `shortfall` (`sku`, `warehouseCode`, `available`, `requested`,
  `lotNumber`) from a `stock_insufficient` refusal instead of the sentence.
- **Disbursements and destructions (F5)**, if the CRM mirrors them. Write `movement_type:
  "sample_disbursement"` at the rep's location with `recipient_reference` and the rep's
  `responsible_employee_id`. Write `movement_type: "destruction"` with the rep as
  `responsible_employee_id` and the witnessing rep as `witness_employee_id`. Name `lot_number`,
  `expiry_date` and `serial_numbers` as the item's tracking requires.

**Grants.** Reads are automatic for an agent (ADR-0501). They need a role that can list
`StockMovement`, `Item` and `Warehouse`; `warehouse_clerk` can, and it also reads
`recipient_reference`. Reading `Employee`, which the CRM needs to map reps, needs `erp_viewer`,
`hr_manager` or `erp_admin`. To write disbursements or destructions, the agent needs a role in the
movement's create grant (`warehouse_clerk` or `inventory_manager`) **and** the autonomy grant
`StockMovement.create`. Without the autonomy grant, every write becomes a request a person approves
(ADR-0502). The grant is entity-wide: it lets the agent write any movement type (open question 3).

## Alternatives considered

- **Lot and expiry on a `StockLot` master record.** It holds the expiry once and is the natural home
  for a per-lot balance. Refused for now because it buys nothing without that balance, and the
  balance is blocked (see 1). The one-expiry-per-lot rule gives the consistency a master record would.
- **Serials as a child entity (`StockMovementSerial`).** It would make serials filterable one by one.
  Refused because the count rule ("one serial per unit") is a property of the movement and must be
  checked at the movement's create. With children, that check would run before any child exists.
- **A unique index on `transfer_out_movement_id`** as the "received once" fence. Refused in favour of
  the row lock, which gives a named `409` rather than `unique_violation`. The lock is verified under
  concurrency (below). A unique index would also have moved the `unique` census and needed the
  `document-indexes` step.
- **`occurred_at` or `id` as the poll key.** `occurred_at` is caller-supplied and can be backdated.
  Ids are `rec_<time><counter>` per process, so they are not ordered across replicas, and a caller may
  supply its own.
- **A `(warehouse_id, created_at)` entity index.** Refused by the kernel: an entity index may name
  only the entity's own fields, and `created_at` is the `auditable` trait's (open question 4).
- **A witness as a `meta.users` id compared with `created_by`.** That would check the writer. But reps
  are not ERP users, the CRM writes as an agent, and an entity cannot reference `meta.users`.
- **Refusing disbursements unless the warehouse is a custody location.** Not taken: a depot may also
  hand samples out, for example at a congress. The rule can be added once someone asks for it.

## Consequences

- An existing client is unaffected unless it writes a movement of a lot- or serial-tracked item
  without naming them. Such a write was the gap, and is now refused by name. This includes the
  work-order completion job (ADR-0430), which writes component issues and the finished-good receipt
  through the gateway with no lot. On a tracked item that job now fails with `stock_lot_required` or
  `stock_serials_required`, and ADR-0500's notice tells the administrators.
- The list of movements has a default order (oldest recorded first) where it had none, and the
  console shows a Stock movements list.
- `--store pg-columns` must run `column-schema` once as the owner before the upgraded API boots (ten
  new columns, one `NOT NULL DEFAULT false`, backfilled). `--store pg` needs nothing. No enum CHECK
  exists on entity tables, so the two new movement types and the new warehouse type are free on both
  stores.
- **Found live and fixed here:** the column store planned a trigram index for every `VARCHAR` column,
  including an array of `VARCHAR`. `ce_unaccent(col::text)` over an array is not IMMUTABLE, so the
  first array field in any pack (`serial_numbers`) made `column-schema` fail with `functions in index
  expression must be marked IMMUTABLE`, taking the whole schema application with it.
  `isTrigramIndexable` excludes array types now. No list surface searches an array column.
- Rolling back after a tenant sets `sampleDisbursementAccountCode` or `inventoryWriteOffAccountCode`:
  the finance settings schema is strict, so the older binary refuses the whole document. Remove the
  keys first, as for ADR-0465.

## Verification

- `pnpm -r build && pnpm -r typecheck && pnpm -r test`, run once (`0522-sweep.log`): exit 0, 26,962
  tests across 90 members. It ran before the trigram fix and the shipment-shortfall test. After those,
  `operate-runtime` (2,152), `operate-runtime-pg` (941), `operate-server` (7,501) and `testing` (836)
  were re-run green and both packages typechecked.
- `stock-trace.test.ts` covers every guard, refusal and posting above, and fences the three total
  maps against the pack's enum. Three guards were mutation-checked (the received-once check, the
  witness rule, the lot-expiry rule); each mutant fails one test.
- Live on PostgreSQL 16, as the confined `crossengin_app` role (`row-level security: role
  crossengin_app is confined on all 120 policied table(s)`), through the real server's HTTP API, on
  `--store pg` and `--store pg-columns`: 25 of 25 checks on each store. They covered the lot transfer
  pair with expiry round-tripped; the lot, serial and expiry refusals; three incoherent pairs; a
  second receipt `409`; serials read back; the shortfall naming `SMP-LOT`, `BAG-A`, `4.000`, `50.000`
  and `L1` with no standard cost in the body; a custody location and a second one `409`; a
  disbursement and a witnessed destruction, with the self-witness refused; their entries posting
  `6240 Dr 3.00 / 1200 Cr 3.00` and `5200 Dr 3.00 / 1200 Cr 3.00`; and a paged poll over eight
  movements that terminated in four pages, each row once, plus `created_at[gt]` returning exactly the
  two later rows.
- Concurrency, on both stores: six simultaneous receipts of one transfer-out gave one `201` and five
  `409 stock_transfer_already_received`. Five simultaneous custody locations for one employee gave one
  `201` and four `409 custody_location_exists`.
- Upgrade on `--store pg-columns`: the new columns were dropped from a populated database. The API
  then refused to boot, naming each missing column and `column-schema`. `column-schema` re-added them,
  backfilled `expiry_tracked = false` on existing items, and the API booted and served.

## Open questions

1. **Per-lot (and per-serial) balances**, which would let the ERP refuse an issue of a lot the
   warehouse does not hold. The prerequisite is a lot on `PurchaseOrderLine`, `SalesOrderLine` and the
   level edit, so the four document writers carry one.
2. **The work-order job on tracked items** has no lot or serial to name, so it now fails on them
   (see Consequences). It needs the work order to carry the lot it consumes and produces.
3. **An agent cannot be limited to some movement types.** `StockMovement.create` lets the CRM agent
   write a `receipt` into a rep's custody location, which the CRM's own rule forbids. A per-type grant
   (or refusing a `receipt` into a `field_custody` warehouse) would close it.
4. **The poll has no index.** An entity index cannot name a trait field, so
   `(warehouse_id, created_at)` is not declarable. On `--store pg` a `datetime` sort is a guarded
   cast and cannot use an index anyway (ADR-0334). The `warehouse_id` index bounds each poll to one
   location's rows.
5. **No link from a user or an agent to an employee**, so "the recorder is not the witness" is
   checked between the two named employees, not against the writer.
6. **A custodian terminated later keeps their location active.** Nothing closes it, and the
   location's own edits do not re-check the custodian.
7. `MOVEMENT_TYPE_FIELDS` permits `responsible_employee_id` on a disbursement and does not require it.
   Whether a disbursement must name the rep is the CRM's call to make.

## References

- `packages/operate-runtime/src/stock-trace.ts`, `inventory.ts` (`STOCK_MOVEMENT_TYPES`,
  `MOVEMENT_TYPE_POSTING`, `stockInsufficient`)
- `packages/pack-erp-core/src/entities-inventory.ts`, `views.ts` (`stock_movement.list`)
- The CRM's `docs/ADR-0005-a-rep-confirms-stock-the-warehouse-issued.md`, *ERP follow-ups* F1–F5
