# ADR-0599: Bank statement history, where unmatched ledger postings came from, `id[in]`, and opening stock for a revalued item

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0359, ADR-0365, ADR-0431, ADR-0504, ADR-0505, ADR-0506, ADR-0508, ADR-0528, ADR-0594 |

## Context

ADR-0594 compared a bank account's ledger balance with the closing balance its latest statement
states, and posted an opening value for stock that predates inventory posting. It left five open
questions, and each one is a place where the comparison either said less than it knew or refused
something a person needs to do.

1. **Statements from banks that state only `PRCD`.** Some banks give each statement's opening balance
   only as the previous statement's closing (`PRCD`), dated on that closing date, and never send
   `OPBD`. The CAMT reader already took `OPBD` and fell back to `PRCD` (ADR-0594's
   `CAMT_OPENING_CODES`), so these statements were recorded. What was missing was any use of the
   history: when one statement's opening is not the previous statement's closing, or the dates leave
   days no statement covers, a statement is missing or wrong, and the reconciliation said nothing about
   it. The difference landed in "unexplained".
2. **Unmatched ledger postings were one long list.** A bank account's ledger account that also
   receives another bank account's cash, hand journals or payments entered with no statement line
   makes each of those a "ledger posting no line records". The list did not say which kind each was,
   so a person could not tell "another account's receipts" (expected, nothing to do) from "a hand
   journal nobody can explain".
3. **The reconciliation read journal entries one by one** (in parallel batches of 25), because the list
   grammar had no way to ask for a set of ids.
4. **Opening stock for a revalued item was refused** (`inventory_opening_item_revalued`). Once an
   item's standard cost changes after inventory posting began, the revaluation has already valued the
   stock on hand at the change, so posting the opening value at today's cost would count that change
   twice. The refusal was correct, but it left no way to post the opening value at all.
5. **No way to pick a statement.** The panel compared against the latest statement on or before a
   date; a person could not see which statements were recorded or choose one.

## Decision

### Statement history and gaps

`apps/operate-server/src/bank-statement-continuity.ts` (pure) orders an account's recorded statements
by closing date, then opening date, then when they were recorded, and says how each follows the one
before it: `first`, `continuous`, `balance_break` (its opening is not the previous closing; the signed
difference is carried), `date_gap` (the balances agree but whole days lie strictly between the previous
closing date and this opening date), or `opening_unstated`. A `PRCD` opening dated on the previous
closing date is continuous, and so is an `OPBD` dated the day after; two days or more apart is a gap.

The ledger reconciliation adds a `statementGaps` cause: every balance break up to the compared
statement, and every date gap **in which a ledger posting with no statement line is dated**. A date gap
with nothing in the ledger dated inside it is usually a weekend between daily statements and explains
nothing, so it is not reported. Each item names both statements, both balances, the uncovered days and
the postings without a line dated in them. **Gaps are not added into `explained`**: the postings a gap
holds are already counted as postings without a line, and summing both would count that money twice.
The cause says *why* those postings have no line.

### Where unmatched postings came from

Each `ledgerWithoutLine` item carries a `group`, and the cause carries `bySource`: totals and counts
per group, largest first. The groups are `other_bank_account` (the posting belongs to a payment that
records a line of another bank account whose `ledger_account_id` is the same ledger account; that
account is named), `payment_without_line`, `manual_journal` (`JournalEntry.source` `manual` or unset),
and otherwise the entry's own source (`invoice`, `bill`, `payroll`, `fx_revaluation`, `depreciation`,
`system`, …). The other accounts are read only when a payment's posting is among the unmatched ones,
so an ordinary account pays for no extra read. An account sharing the ledger account whose lines are
too many to read is named under `otherAccountsUnread`, and payment postings are then grouped
`payment_unattributed` rather than called "payment without a line", because they may be that account's
— refusing this account's reconciliation over another account's history would be the wrong trade. The
console panel shows the groups.

### `id[in]` in the list grammar

The record id is filterable on every entity with exactly two operators, `eq` and `in`, whether or not a
view declares it (`ID_FILTER_OPS` in `list-query.ts`); a bare `?id=x` is `eq`. Any other operator on
`id` is refused `400 filter_operator_not_served` naming the two served operators, which is ADR-0359's
rule: a dropped filter would answer every row. An empty `id[in]=` is "nothing supplied" (ADR-0365) and
filters nothing. A view that declares `id` filterable keeps every operator, as before. The document
store compares `record_id`, which its `(tenant_id, entity, record_id)` key indexes; the typed store
compares its primary key. The OpenAPI document declares `id`, `id[eq]` and `id[in]` on every list
operation that does not already declare `id`, and its "parameters not listed" note says `id` with any
other operator is refused. The list-surface survey needs no entry: the id is never encrypted, so it is
never a gap there, and its doc comment says so.

The reconciliation reads journal entries 100 ids per `journalEntry.list?id[in]=…`. An id a batch does
not answer for is then read on its own: a list drops rows a record-level `list` policy withholds, where
a `read` refuses them, so a silently short batch would leave lines out of the ledger balance. Read
alone, a withheld entry is a refusal passed back; one that is gone is skipped as before. An id holding a
comma cannot be named in `id[in]` and is caught the same way.

### Opening stock at the pre-revaluation cost

`InventoryOpeningBalance` gains `pre_revaluation_standard_cost` (decimal(14,4), `min 0`,
`commercial_sensitive`, readable by the same roles as the other opening figures). The opening effect:

- item revalued, field absent → `409 inventory_opening_item_revalued`, which now names the field;
- item revalued, field zero → `422 inventory_opening_nothing_to_value`;
- item revalued, field set → the opening value is posted at that cost, the stored `standard_cost` is
  that cost, and the entry's memo says it is the cost before the first revaluation;
- item never revalued, field set → `422 inventory_opening_cost_basis_not_applicable` (it would value
  stock at a cost no posting since uses);
- field negative or not a cost → `422 inventory_opening_cost_basis_invalid`.

The post route accepts `preRevaluationStandardCost` per pair (at most four decimal places, else 400) and
returns the cost it posted at. The plan no longer offers a value at today's cost for a `revalued` pair.
The write is audited like any record: its audit row shows the field present with the value withheld, as
every commercially sensitive value is (ADR-0428).

### Choosing the statement

`GET /v1/bank-statements/statements?bankAccountId=<id>` lists the account's recorded statements, newest
first, with balances, format, whether their lines add up, and their continuity. The ledger
reconciliation accepts `statementId` (404 `bank_statement_unknown` for one this account did not record;
naming both `statementId` and `asOf` is 400). The panel has a statement picker beside the date.

## Alternatives considered

- **Count a date gap whatever the ledger holds.**
  - **Pros:** simpler, and says every hole.
  - **Cons:** every weekend between daily statements would be a cause.
  - **Why not:** a cause should be a lead; the statement list still shows every gap.
- **Sum the gaps into `explained`.**
  - **Why not:** the postings inside a gap are already counted under `ledgerWithoutLine`; adding the
    gap would count them twice and make `unexplained` wrong.
- **Make `id` filterable with every operator.**
  - **Why not:** ranges over generated ids have no meaning a client can rely on, and `contains` would be
    a scan; `eq` and `in` are what a batch needs, and the rest is refused by name.
- **Read all journal entries of the period instead of naming ids.**
  - **Why not:** the lines already name their entries; reading the period would read every entry of
    every ledger account.
- **Derive the pre-revaluation cost from history.**
  - **Pros:** no figure for a person to type.
  - **Cons:** the revaluation entry records only the difference times the quantity then on hand; the
    old cost is not stored anywhere reliable, and the item's audit rows withhold it.
  - **Why not:** an explicit, recorded figure that a person answers for is better than a derived one
    that may be wrong silently.
- **Refuse the whole reconciliation when another account sharing the ledger account cannot be read in
  full.**
  - **Why not:** it would make one account's reconciliation depend on another account's size.

## Consequences

- **Positive:** a missing or wrong statement is named; unmatched postings say where they came from; the
  reconciliation makes one list read per hundred entries; a revalued item's opening stock can be
  posted; a person can compare against any recorded statement.
- **Negative:** every list operation gains three query parameters in the API description; a typed-in
  pre-revaluation cost is not checked against anything.
- **Neutral:** `explained`/`unexplained` are unchanged by the new cause.
- **Reversibility:** all additive. The new field is a nullable column (`column-schema` adds it on
  `--store pg-columns`).

## Implementation notes

- Statement continuity: `apps/operate-server/src/bank-statement-continuity.ts`.
- Reconciliation, statement list, grouping and batching: `apps/operate-server/src/bank-statement-routes.ts`
  (`BANK_LEDGER_ENTRY_BATCH = 100`, `paymentNamedBy`, `otherAccountPayments`, `ledgerWithoutLineGroup`,
  `groupBySource`, `statementList`). New refusal code `bank_statement_unknown`, with English and Arabic
  catalog entries.
- List grammar: `ID_FILTER_OPS` and `UnservedListSurface.servedOperators` in
  `packages/operate-runtime/src/list-query.ts`; the remedy sentence in `handlers.ts`; OpenAPI in
  `openapi-list-params.ts`; the document store's `id` → `record_id` in
  `packages/operate-runtime-pg/src/entity-ops.ts`.
- Opening stock: `INVENTORY_OPENING_PRE_REVALUATION_COST_FIELD` and the effect in
  `packages/operate-runtime/src/inventory.ts`; the field in `pack-erp-core` (entity, permissions,
  Arabic label); the route in `apps/operate-server/src/inventory-opening-routes.ts`.
- Console: `apps/operate-web/components/BankLedgerReconciliation.tsx` and `lib/bank-statements.ts`,
  with English and Arabic strings.
- Count pins moved: sensitive fields 72 → 73 (`operate-server`), 47 → 48 (`pack-erp-core`); `erp-core`
  own/resolved fields 576/820 → 577/821; OpenAPI list parameters examined 2447 → 2630.

### Verified

Tests: `operate-runtime` 2477 (the one failing pin before the field count was updated, then the file
26 of 26), `operate-runtime-pg` 1023, `pack-erp-core` 69, `operate-web` 5242, `testing` 840 (including
the refusal-code rule), and the changed `operate-server` files (bank routes, continuity, statement
parsing, opening routes, sensitive-field policy); typecheck clean on all six packages.

Live on PostgreSQL 16, in compose order (`crossengin apply` 1,133 statements, `app-role`,
`eraser-role`, `document-indexes`; for `--store pg-columns` `app-role` again, `column-schema` and
`eraser-role`), the API connecting as `crossengin_app` with the shipped compose `command:`, on **both
stores**, each in a fresh tenant with the starter chart:

- five real CAMT.053 statements stating only `PRCD`, and one MT940 statement on a second bank account
  sharing the same ledger account, imported;
- the statement list: newest first, continuities `continuous`, `date_gap` (two uncovered days),
  `balance_break` (−50.00), `continuous`, `first`; 400 without an account, 404 for an unknown one;
- the reconciliation: `statementGaps` names the break (−50.00) and the date gap carrying the hand
  journal dated inside it (−5.00); `bySource` groups the second account's payment (−40.00, naming
  "Second EUR"), a payment with no line (−15.00) and the hand journal (−5.00);
- a picked statement compared against; `bank_statement_unknown` 404; both names 400;
- `journal-entries?id[in]=<id>,missing` returns exactly the one entry; `?id=` is `eq`; `id[gt]` is
  `400 filter_operator_not_served`; an empty `id[in]=` filters nothing; the OpenAPI document declares
  `id` and `id[in]` and not `id[gt]`;
- opening stock: an item revalued 10 → 12 with five on hand is `revalued` in the plan, refused without
  the field, a pre-revaluation cost on an item never revalued is refused, and with
  `preRevaluationStandardCost: "10.0000"` it posts 50.000 at 10.0000 with the memo, leaving the
  inventory account at 60.00 (5 × 12); the audit row carries the field with its value withheld.

The pre-existing stock levels were written into the database by the owner, as data from before
inventory posting would be. The console panel was not exercised in a browser.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Whether a statement's opening came from `OPBD` or `PRCD` is not recorded, so a `PRCD` dated a day early and an `OPBD` are judged with the same one-day tolerance. Should the balance row record the code? | Finance | 2027-03-31 |
| Date gaps count calendar days; a bank's business calendar would let a gap over a holiday be told from a missing statement. | Finance | 2027-06-30 |
| A typed pre-revaluation cost is not checked against anything. The first revaluation's entry and the quantity on hand then would bound it; is that worth a check? | Finance | 2027-03-31 |
| `id[in]` has no cap on the number of values beyond the query string's length; should the list refuse more than a stated count? | Platform | 2027-06-30 |
| The statement list reads every recorded statement of the account (up to the route's read ceiling); an account with years of daily statements will need paging. | Product | 2027-06-30 |
| Other accounts sharing a ledger account are matched through their payments; a hand journal that moved cash between two such accounts is grouped as a hand journal, not as a transfer. | Finance | 2027-06-30 |

## References

- ISO 20022 camt.053.001.02, `Bal/Tp/CdOrPrtry/Cd` (OPBD, PRCD, CLBD).
- SWIFT MT940 fields 60F/60M and 62F/62M.
- ADR-0594 (the open questions this closes), ADR-0359 (refusing a dropped filter), ADR-0365 (an empty
  value is nothing supplied), ADR-0428 (write audit and withheld values).
