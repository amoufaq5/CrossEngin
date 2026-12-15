# ADR-0505: Bank line splits, part payments and fee-netted transfers

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-14 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0378, ADR-0423, ADR-0465, ADR-0468, ADR-0475, ADR-0504 |

## Context

ADR-0504 imported bank statements and matched a line to **one** open invoice or bill that owed
exactly its amount. It left three ordinary cases to be recorded by hand, and the model made two of
them impossible to record against the line at all:

- **One transfer settling several documents.** A customer pays three invoices with one transfer of
  300.00. `Payment.bank_statement_line_id` was unique, and `bankLineMatchGuard` held a payment naming
  a line to the line's **whole** amount, so no set of payments could record that line.
- **A part payment.** A customer pays 60.00 of an invoice of 100.00. The guard admitted one payment
  of 60.00, but the match route refused anything but an exact owed amount, so the console could not
  offer it.
- **A transfer net of the bank's fee.** A customer sends 100.00 and 98.00 arrives; or a supplier is
  paid 100.00 and 102.00 leaves. The books need the invoice settled in full, the fee posted as an
  expense and cash moved by what the bank says. `Payment` had nowhere to put the fee — `cash_amount`
  exists but its difference from `amount` is posted as realized FX, which would book a bank charge as
  an exchange loss.

ADR-0504's own open questions recorded these as "split or fee-netted matches" and "a named refusal
for a second payment on one line".

## Decision

### The model (`pack-erp-core`)

- `Payment.fee_amount` (decimal, `min 0`): what the bank took — kept from a receipt, or charged on
  top of a transfer out. The payment's `amount` still settles the document.
- `Payment.bank_statement_line_id` is **no longer unique**. Several payments may record one line.
- **Net cash** of a payment is `amount − fee` on money in and `amount + fee` on money out
  (`paymentNetCents`). It is the quantity a bank line is compared with.

### The guards (`packages/operate-runtime/src/bank-line-match.ts`)

`bankLineMatchGuard` now holds the payments naming a line to its currency and direction, and their
net cash **between them** to no more than the line's amount (`bank_line_overallocated`, naming what
is left). It locks the line row (`getLocked`, exclusive) before summing, so two splits of one line
inside two transactions are decided one after the other. A draft or pending payment holds its share
as firmly as a completed one, so two people cannot both claim the same money while either awaits
approval; a failed or refunded payment releases it, and a payment brought back from one of those
states is checked again. A line may be recorded **in part**; the remainder is what the routes show
as left.

`paymentFeeGuard` refuses a negative fee and an inbound fee not less than the amount
(`payment_fee_invalid`) on every payment, line or not, because the posting reads the fee either way.

### The posting (`paymentSettlementGlPostingEffect`)

With a fee, the settlement entry is, on money in, Dr cash `amount − fee`, Dr bank charges `fee`,
Cr AR `amount`; on money out, Dr AP `amount`, Dr bank charges `fee`, Cr cash `amount + fee`. It
balances in the transaction currency by construction. In the base currency the fee is valued at the
cash's rate — today's, or the one a stated `cash_amount` implies for the net cash — and the realized
FX line absorbs what is left, exactly as before. With no fee the entry is byte-for-byte what it was.

The bank charges account is a new setting, `finance.bankChargesAccountCode`, with **6100 Bank
charges** in the starter chart (ADR-0465's total map makes that a compile error to forget). Unset, the
fee is posted to `expenseAccountCode`, because a bank charge is an operating expense and posting to an
account nobody named would be a charge nobody can find. Unset as well, it falls back to the literal
`bank_charges`, which ADR-0423 refuses `409 server_reference_unresolved` naming the settings remedy.

### Suggestions (`apps/operate-server/src/bank-match-suggestions.ts`)

A pure function of the line, what is left of it, and the open documents of the type its direction
settles — each with what is owed and **not yet claimed** by a draft, pending or completed payment
(ADR-0504 subtracted completed payments only, which would offer an invoice someone else's pending
payment already covers). Three shapes:

- **split** — several documents adding up to exactly what is left. Searched only **within one
  customer or supplier** (`account_id` / `vendor_id`), because a sum that happens to match across
  parties is not evidence; up to 5 documents, 30 per party, 50,000 combinations in all, and
  `searchExhausted` says when the budget stopped it.
- **fee_netted** — one or more documents adding up to what is left plus (in) or minus (out) a fee
  of at most 3% of it. The bound decides what is *offered*; a person may record any fee the guards
  admit.
- **part_payment** — documents the line's own reference or description names, owed more than the
  line, applied earliest due first with the last paid in part.

Documents the line names are tried first whoever they belong to, and rank first. Exact single
matches stay in `candidates`, as before.

### Routes (`apps/operate-server/src/bank-statement-routes.ts`)

- `GET …/lines/{id}/candidates` answers `matchStatus`, `allocated`, `remaining`, every payment
  recording the line, the exact `candidates` against what is left, the `suggestions`, and the
  line's `openDocuments` (100 earliest due) for a split by hand.
- `POST …/lines/{id}/match` takes ADR-0504's `{documentType, documentId}` unchanged, or
  `{allocations: [{documentType, documentId, amount}], fee?}`. It checks everything it can before
  writing (direction, duplicates, each amount positive and no more than the document owes, net cash no
  more than what is left — `bank_allocation_invalid`, `bank_allocation_exceeds_line`,
  `bank_match_document_unknown`), then records one payment per allocation **as the caller**, the fee
  on the largest, each submitted and completed. The payments are separate writes: if one is refused,
  what was recorded stands, nothing after it is attempted, and the answer is `207` with each result.
  A refusal before anything was written is passed back as the payment route gave it (a `403` stays a
  `403`).
- The reconciliation view lists every payment per line with `matchStatus` `matched` / `partial` /
  `unmatched`; "unmatched" includes partly matched lines, and the totals count both.

### Console

`/bank`'s **Find match** (or **Match the rest** on a partly matched line) shows the exact
candidates, the suggestions with what each records, the fee and what it leaves, and **Split by hand**:
any open documents, an amount each, the fee, and a running figure of what it records and what is
left. **Edit** on a suggestion loads it into the editor.

## Verified live

On the compose stack (Postgres 16, `--store pg`, the API connecting as `crossengin_app`), through the
API and the console:

| Check | Result |
|---|---|
| ADR-0504's unique index still in place, a split of 100.00 into 40.00 + 60.00 | `207`: first payment completed, second `500 write_failed`, 60.00 left; `document-indexes` names the index and prints the `DROP` |
| After the `DROP`, the rest of that line | `201`, matched |
| 300.00 line, two invoices of one customer (100.00, 200.00), no reference | suggested `split`, recorded: two payments completed, both invoices `paid`, line matched |
| Another 0.01 payment naming that line by hand | `422 bank_line_overallocated` |
| 146.25 line naming a 150.00 invoice | suggested `fee_netted`, fee 3.75; recorded: invoice `paid`; entry cash 146.25, 6000 operating expenses 3.75 (setting unset), AR 150.00 |
| 250.00 line naming a 400.00 invoice | suggested `part_payment`; recorded; invoice stays `sent` |
| Starter chart run on the existing workspace | 6100 created, `finance.bankChargesAccountCode = 6100` |
| −102.00 line naming a 100.00 bill | suggested `fee_netted`, fee 2.00; recorded: bill `paid`; entry AP 100.00, 6100 bank charges 2.00, cash 102.00 |
| Two concurrent splits of one 70.00 line onto two 70.00 invoices | one `201`, one `422 bank_line_overallocated`; one payment names the line |
| 100.00 of a 500.00 line, then 401.00 more | `201` partial (400.00 left), then `422 bank_allocation_exceeds_line` |
| A sales rep records a split | `403 forbidden` (the payment route's own refusal, passed back) |
| A hand payment with fee −1.00 | `422 payment_fee_invalid` |
| Reconciliation totals | `{lines: 6, matched: 5, partial: 1}` |
| Console, ops: **Find match** on a 300.00 line, **Edit**, change one amount, **Record split** | suggestion shown; running figure "Records 250.00 of the 300.00 left … 50.00 would still be left"; recorded; line shows "50.00 left" and **Match the rest**; no failed API call |

Not run on `--store pg-columns`, where an upgrade needs `column-schema` and the index `DROP` named in
`deploy/README.md`.

## Alternatives

- **A separate allocation entity** instead of several payments per line. Refused: a `Payment`
  already names exactly one document (ADR-0468), carries the settlement posting, the coverage fold and
  the refund reversal, so an allocation *is* a payment; a second record would be a second spelling of
  which document a transfer settled.
- **Reusing `cash_amount` for the fee.** Refused: its difference from `amount` is realized FX, so a
  fee would be posted as an exchange loss, and a foreign-currency fee-netted transfer would have no
  field for its real FX.
- **Posting the fee as a separate journal entry.** Refused: the invoice would still read as owing the
  fee, because coverage is the sum of payment amounts, and the cash line would not equal the bank line.
- **Suggesting combinations across all open documents.** Refused: with a few hundred open invoices,
  coincidental sums are common and would be offered with the same confidence as real ones.

## Open questions

1. **Closed by ADR-0512** (the payments' creates are one transaction; submit and complete stay per payment). **Recording a split is not atomic.** Each payment is its own write; a refusal part-way leaves the
   earlier ones recorded and says so (`207`). One transaction across several dispatched handlers needs
   a dispatcher that shares a transaction, which ADR-0502's does not.
2. **The 3% fee bound is a constant.** A deployment whose wires routinely cost more is offered no
   fee-netted suggestion for them and records them by hand.
3. **A split's suggestion is computed when the line is opened.** Someone else's payment between the
   suggestion and **Record** is caught by the guards (`bank_line_overallocated`, or a document now
   owing less), not by the suggestion.
4. **Combinations across parties are never suggested.** A payment agent paying several suppliers'
   bills in one transfer is split by hand.
5. **The ADR-0504 unique index is not dropped automatically**; `deploy/README.md` gives the
   statement for each store.
6. ~~**`BankAccount.ledger_account_id` is still not read**~~ — closed by ADR-0506.
