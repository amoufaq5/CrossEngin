# ADR-0594: A bank account's ledger balance is compared with its statement, and stock on hand gets an opening value

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0431, ADR-0465, ADR-0504, ADR-0505, ADR-0506, ADR-0507, ADR-0508, ADR-0521, ADR-0528, ADR-0547 |

## Context

Two things a finance team checks on day one could not be checked.

**A bank account's ledger was never compared with its statement.** ADR-0504 imports a statement's
lines and ADR-0506 gives each bank account its own ledger account, but nothing read the balance a
statement states. CAMT.053 states it as `Bal` entries and MT940 as `:60F:`/`:62F:`; the parsers threw
both away. So there was no way to see whether the ledger account holding a bank's cash agreed with
what the bank says it holds, and when it did not, no way to see why without exporting the journal.

**Stock that predates inventory posting has no value in the ledger.** Since ADR-0431 every receipt,
shipment and level edit moves stock through a `StockMovement` that posts its value. A level typed in
before that has none: the quantity is on hand and the inventory account is short by its value, with
no route to post it once. A hand journal can do it, but nothing stops it being posted twice, nothing
ties it to the item and warehouse it values, and nothing tells the person which quantity predates
posting (on hand less what the movements since explain).

## Decision

### Statement balances and the ledger comparison

1. **The parsers read the stated balances, strictly.** CAMT.053: per `Stmt`, the booked opening
   (`OPBD`, else `PRCD`) and booked closing (`CLBD`); other codes (available, interim, forward) are not
   read. MT940: per statement (`:20:`), `:60F:`/`:60M:` and `:62F:`/`:62M:`. A balance of a code read
   here with no amount, indicator or date, a malformed `:60`/`:62` field, an amount finer than the
   currency's minor unit, or two booked closings in one statement refuses the whole file, as an
   unreadable line does. Each balance records whether the statement's booked lines carry its opening
   to its closing (`addsUp`); one that does not is still recorded and the import says so. A CSV export
   states none. The statement is named by its own id (CAMT `Stmt/Id`, MT940 `:20:` plus `:28C:`), or a
   content fingerprint when it has none.
2. **A `BankStatementBalance` entity in ERP Core** holds them: bank account, statement reference
   (unique per account), file format, opening date and balance, closing date and balance (a money
   field, ADR-0528), currency, and `lines_add_up`. The import writes one per statement, as the caller,
   after the lines, skipping a reference already recorded, so a re-import writes nothing.
   `bankStatementGuard` holds it to the bank account's currency (`bank_statement_currency_mismatch`),
   refuses an opening after the closing (`bank_statement_dates_invalid`), and refuses changing its
   figures once written (`bank_statement_fixed`): a reconciliation against a closing balance somebody
   edited would compare the ledger with a figure the bank never gave.
3. **`GET /v1/bank-statements/ledger-reconciliation?bankAccountId=&asOf=`** takes the latest recorded
   closing balance on or before `asOf` (today if unset) and compares it with the balance of the bank
   account's own ledger account up to that statement's closing date, counting posted (and reversed)
   journal entries only, with the same rule as the remittance posting's balance (ADR-0467): in the
   functional currency, transaction amounts for lines in it and functional amounts otherwise. A bank
   account in another currency is compared in its own currency, summing only lines in that currency;
   lines in any other currency are listed and not counted. It answers `agrees`, `differs`,
   `no_ledger_account` or `no_statement_balance`, and for a difference lists what explains it:
   statement lines no payment records yet or whose payment is not completed; postings to the account
   that no statement line records (a hand payment never linked, a manual journal); payments the
   statement records that were posted after its date; and payments posted before the bank booked
   them. What none of these explains is reported as `unexplained`. Every figure is rendered at the
   account currency's minor unit. It is read-only and dispatched as the caller, like every other bank
   route, so a person who may not read the journal is refused.
4. **`/bank` shows it** in a panel beside the import, in English and Arabic, recomputed after an import
   or a match.

### Opening stock

5. **An `InventoryOpeningBalance` entity in ERP Core**, one per item and warehouse (unique), whose
   create posts Dr inventory / Cr opening balance equity in its own transaction:
   `inventoryOpeningBalanceEffect` locks the stock level, takes the opening quantity as on hand less
   the net of the item's movements in that warehouse, values it at the item's standard cost, posts
   `INV-OPEN-<id>`, and stamps `opening_quantity`, `standard_cost`, `opening_value`, `currency` and
   `journal_entry_id` (server-owned fields, so a client value is `field_server_owned`). It is refused by
   name when nothing predates posting (`inventory_opening_nothing_to_value`), when the item is not a
   stocked item, has no standard cost, or was already revalued at a new standard cost
   (`inventory_opening_item_not_stocked`, `inventory_opening_standard_cost_unset`,
   `inventory_opening_item_revalued` — the revaluation already valued some of the old stock, at a cost
   this cannot know), when either account setting is unset or names no account
   (`inventory_opening_account_unset`, `inventory_opening_account_unresolved`), and when the period is
   closed (`period_locked`, through the ordinary posting check). A posted value cannot be changed or
   deleted (`inventory_opening_balance_fixed`).
6. **Posted once, also under a race.** `inventoryOpeningBalanceGuard` takes the stock level's row lock
   in the write's transaction before looking for an existing value, so a second post of the same pair
   waits for the first to commit and is refused `inventory_opening_balance_exists` by name; the unique
   index on (item, warehouse) is the backstop.
7. **A finance setting, `openingBalanceEquityAccountCode`, and a starter chart account, 3900 Opening
   balance equity** (chart version `2026-12-3`, 29 accounts). Rerunning the starter chart on an existing
   workspace adds only what it lacks and fills only unset settings. The settings page edits it.
8. **An admin route, not a job**: `GET /v1/inventory/opening-balances/plan` lists every stock level the
   caller can read with its opening quantity, value and status and the total per currency, and
   `POST /v1/inventory/opening-balances/post` (`{}` or named pairs) writes each ready pair as the
   caller through the create handler, so every guard, effect and audit row is theirs. Only `erp_admin`
   may create (`controller` and `inventory_manager` read). An admin route because the figure enters
   equity and a person should answer for it: a system writer would write it as `--job-actor-role`, an
   escalation nobody asked for, at a time nobody chose. A `207` lists each pair refused beside those
   posted.

## Alternatives considered

- **Compare against the statement lines' sum instead of a stated balance.** Needs no new entity, but
  the lines only add up to a movement, not a balance, and say nothing about what the account held
  before the first import. Refused: the point is the bank's own figure.
- **Keep the balance on `BankStatementLine` or the bank account.** A balance belongs to a statement,
  of which an account has many over time, and a line carries no statement. Refused.
- **Name the entity `BankStatement`.** Its derived collection, `/v1/bank-statements/{id}`, was matched
  ahead of the existing `/v1/bank-statements/reconciliation` route and answered `not_found` for it,
  found by the route tests. Hence `BankStatementBalance`.
- **Read the ledger by `id[in]` in batches.** `id` is not filterable through the list grammar, so the
  journal entries are read one by one, bounded by a 20,000-line ceiling past which the route refuses
  rather than answers from part of the ledger.
- **Post opening stock from a job, or as a side effect of the starter chart.** Refused for the reason
  in decision 8; a job would also run before anybody checked the standard costs.
- **Value opening stock at an average or last purchase cost.** The inventory postings since ADR-0431
  use standard cost, so any other basis would leave a variance the first movement then contradicts.
- **Let the unique index alone stop a second post.** It does, but answers `unique_violation` naming a
  field; the lock in the guard makes the race answer the same named refusal as a retry. Measured live:
  before the lock, 7 of 8 concurrent posts answered `unique_violation`; after it, 7 of 8 answered
  `inventory_opening_balance_exists`, on both stores.

## Consequences

- **Positive:** a finance team can see, per bank account and date, whether the ledger agrees with the
  bank and why not; stock that predates inventory posting gets its value once, tied to its item and
  warehouse, with an audit row naming who posted it.
- **Negative:** the reconciliation reads every journal line on the account and each entry once, which
  is bounded but not cheap on a large ledger; past 20,000 lines it refuses. Statements imported before
  this change have no recorded balance until their file is imported again.
- **Neutral:** an import now also answers a `statements` block and is `207` when a balance was
  refused. Two new entities in ERP Core, inherited by every pack.
- **Reversibility:** both entities are additive. Rolling back needs `openingBalanceEquityAccountCode`
  removed from tenant settings first, because the older binary's finance settings are strict.

## Implementation notes

- Parser: `apps/operate-server/src/bank-statements.ts` (`ParsedStatement.balances`,
  `camtBalances`, `mt940Balance`). CAMT's `<Dt><Dt>…</Dt></Dt>` nests a same-named element, so the
  balance date is read by one pattern rather than through `tag`, whose shortest match stopped at the
  inner closing tag — found by the parser tests.
- Import and comparison: `apps/operate-server/src/bank-statement-routes.ts` (`recordBalances`,
  `ledgerReconciliation`). A payment's postings are attributed to it by a dash-delimited prefix of the
  entry number (`<payment>-SETTLE`, `-BANK`, `-BANK-2`, `-SETTLE-REFUND`), the payment named by its
  number or, where no number is allocated, its id, as the settlement posting numbers its entries.
- Guard: `packages/operate-runtime/src/bank-line-match.ts` (`bankStatementGuard`, wired when the
  manifest declares the entity).
- Opening stock: `packages/operate-runtime/src/inventory.ts` (guard, effect, `inventoryOpeningWired`)
  and `apps/operate-server/src/inventory-opening-routes.ts`.
- Console: `apps/operate-web/components/BankLedgerReconciliation.tsx`, `lib/bank-statements.ts`,
  `lib/finance-settings.ts`, catalog keys in `bank.ts` and `financeSettings.ts`, refusal catalog
  entries in both languages.
- Upgrade: on `--store pg-columns` the `column-schema` one-shot creates the two tables; on `--store pg`
  `document-indexes` builds their unique indexes (71 declared unique fields after this change).
- Count pins moved: 61 ERP Core entities and 96 relations, 22 finance account settings, 29 starter
  accounts, 72 sensitive-classified fields across the packs, 281 producible event names on core and
  441 across the eight packs.

### Verified

- Unit and route tests: `bank-statements.test.ts` (balances read, `addsUp`, the refusals),
  `bank-statement-routes.test.ts` (import records once, `differs` with each cause, `agrees`,
  posted-after-date, `no_ledger_account`, `no_statement_balance`, 400/404, the guard),
  `inventory-opening.test.ts` (16) and `inventory-opening-routes.test.ts` (3).
- Live on PostgreSQL 16, compose order (owner `crossengin`, `crossengin apply` 1,127 statements,
  `app-role.sql`, `eraser-role.sql`, `document-indexes` 71 of 71, and for the column store
  `column-schema` then the role scripts again), the API as `crossengin_app` (confined on all 144
  policied tables) with the shipped compose command less the AI, scheduler and exchange-rate flags,
  through HTTP, on **both** `--store pg` and `--store pg-columns`, identically: the starter chart
  created 3900 and filled the setting; a CAMT.053 import recorded one statement balance and a re-import
  recorded none; the comparison said `differs` by 1,169.50 explained by two unmatched lines, then
  `differs` by −80.50 after matching one line, then `agrees` after matching the other; an `asOf` before
  any statement said `no_statement_balance`; editing a recorded statement was `bank_statement_fixed`;
  an `inventory_manager` was refused. For opening stock, stock levels written directly to the database
  (as pre-ADR-0431 data is) planned as `ready` 500.00 + 26.00 and `no_standard_cost`; an
  `inventory_manager` post was `403`; the first post wrote the record and `INV-OPEN-…` (Dr 1200 500.000
  / Cr 3900 500.000, checked in the table); the second was `inventory_opening_balance_exists`; eight
  concurrent posts of one pair gave one `200` and seven named refusals and one entry; the item with no
  standard cost was `inventory_opening_standard_cost_unset`; editing and deleting the posted record were
  `field_server_owned` and `inventory_opening_balance_fixed`. A level set through the HTTP route was
  correctly `nothing_to_value`, since that route already posts an adjustment movement.
- Not run live: the `period_locked` and unset-setting refusals (unit and route tests only), MT940
  imports, and a bank account in a non-functional currency.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should the comparison also read the `PRCD`-only statements of banks that never send `OPBD`, and flag a gap between one statement's closing and the next one's opening? | Finance | 2027-03-31 |
| A bank account's ledger account that also receives other banks' or hand postings makes every such posting a `ledgerWithoutLine` cause; should the panel group them by source? | Finance | 2027-03-31 |
| The reconciliation reads entries one by one; a filterable `id[in]` in the list grammar would make it one read per hundred. | Platform | 2027-06-30 |
| Opening stock for an item already revalued at a new standard cost is refused; a route that takes the pre-revaluation cost would close it. | Finance | 2027-03-31 |
| The panel is not wired to the bank account's own `asOf` history; a statement list per account would let a person pick one. | Product | 2027-06-30 |

## References

- ISO 20022 camt.053.001.02, `Bal/Tp/CdOrPrtry/Cd` (OPBD, PRCD, CLBD).
- SWIFT MT940 fields 60F/60M and 62F/62M.
- ADR-0431 (inventory postings), ADR-0504–ADR-0508 (bank statements), ADR-0528 (minor units).
