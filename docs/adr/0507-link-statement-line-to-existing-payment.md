# ADR-0507: A bank statement line can be matched to a payment already recorded

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-14 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0419, ADR-0429, ADR-0480, ADR-0504, ADR-0505, ADR-0506 |

## Context

ADR-0504 and ADR-0505 match a statement line by **recording new payments** against open invoices
or bills. Many payments exist before the statement arrives: someone records a customer's transfer
when the remittance advice comes in, or a supplier run is entered when it is sent. When that
payment's statement line was imported, the bank page offered only new payments, so the person had
two wrong choices: record the money a second time, or leave the line unmatched forever.

Three facts shaped the fix:

- A completed payment is **locked** (ADR-0419, ADR-0480): every plain update to it is refused
  `payment_locked`, so not even its bank statement line could be filled in afterwards.
- Since ADR-0506 a payment that records a line posts its cash to that bank account's own ledger
  account. A payment completed **before** it was linked posted its cash to the default cash account
  (no line was named), so linking it afterwards would leave the cash in the wrong account.
- `bankLineMatchGuard` (ADR-0505) already decides whether a payment fits a line — same direction,
  same currency, and no more cash than is left of the line — on every write that names a line,
  including an update. So the fit needs no new rule.

## Decision

**A payment already recorded can be linked to a statement line: the link is the caller's own
`payment.update` setting `bank_statement_line_id`, and linking a completed payment moves its cash to
the bank account's ledger account.**

1. **Route.** `POST /v1/bank-statements/lines/{lineId}/link` with `{paymentId}` dispatches the
   caller's `payment.update`, so their grants, the guards and the audit row are the ones a person
   meets editing the payment by hand. Before writing it refuses a payment it cannot see
   (404 `bank_link_payment_unknown`), one that already names a line
   (409 `bank_payment_already_linked`), a failed or refunded one (422 `bank_link_payment_released`)
   and a line already recorded in full (409 `bank_line_already_matched`). The fit is left to
   `bankLineMatchGuard` (`bank_line_mismatch`, `bank_line_overallocated`), which is the one place
   it is decided.
2. **Offer.** The candidates response gains `existingPayments`: draft, pending or completed payments
   naming no line, in the line's direction and currency, moving no more cash than is left of it —
   one that fills the line first, then one whose reference or number the line names, then the most
   recent. Read as two bounded pages (payments whose amount is exactly what is left, and the 200 most
   recent), because this is an offer and not a decision; `existingPaymentsTruncated` says when the
   recent page was not the whole set.
3. **The lock lets the line be filled once.** `LockedDocumentSpec.fillableWhileLocked` names fields
   a plain update may set **from empty**, per locked state, with nothing else changing but the
   server's `updated_at`/`updated_by` stamps. Payment declares
   `{ completed: ["bank_statement_line_id"] }`. Once set, the line cannot be changed or cleared
   (`payment_locked`, naming the field), and a refunded payment cannot be linked.
4. **Cash follows the link.** `bankLinkCashReclassEffect` runs when a completed payment gains a
   line whose bank account names a ledger account: it reads the settlement entry's cash line as
   posted and posts `<payment>-BANK` moving the same units, functional value and rate from the
   account the cash went to into the bank's account. Copying the posted line rather than
   recomputing it means no gain or loss can appear from re-deriving a rate today. Nothing is posted
   when the payment never posted, the bank account names no ledger account, or the cash is already
   there; a settlement entry without exactly one cash line is refused
   (409 `settlement_cash_unidentified`) rather than guessed at.
5. **Refund.** A second `postingReversalEffect` reverses `-BANK` as `-BANK-REFUND` beside the
   settlement's own `-REFUND`, so a refunded payment's money leaves the account it is in.

A draft or pending payment needs no move: its settlement posts to the bank's account when it
completes (ADR-0506).

## Alternatives considered

- **Allow any edit of a completed payment's line.** Refused: changing or clearing the line after the
  cash has moved would leave the move standing for a line the payment no longer records.
- **Let the person re-record the payment from the line and void the hand one.** That is what the
  platform forced before; it double-counts until the duplicate is refunded, and a refund is a
  business event the audit trail then has to explain.
- **Recompute the cash at today's rate when moving it.** Refused: a foreign-currency payment would
  then post a gain or loss for a move that is only a reclassification.

## Verification

- Unit: the lock fills from empty and refuses change, clearing, an extra field or a refunded
  payment; the effect moves money in and out, posts nothing with no ledger account or for an
  unposted or already-linked payment, and a refund through both reversals leaves every account at
  zero.
- Route tests: the offer, the link, the `-BANK` entry, the refusals (`bank_payment_already_linked`,
  `payment_locked`, `bank_line_overallocated`, `bank_line_mismatch`, `bank_link_payment_released`,
  `bank_link_payment_unknown`, 403 for a viewer) and the refund.
- Live on PG 16 as `crossengin_app`, `--store pg`, through the API and the console:
  - A hand payment of 120.00, completed before its statement arrived, posted `1000 Dr 120 / 1100 Cr 120`.
    The line's candidates offered it first (`fillsLine`, `referenceMatches`), beside a draft 80.00
    that did not fill it.
  - A sales rep's link: 403. The person's link: 200 `matched`, and `-BANK` posted
    `1016 Dr 120 / 1000 Cr 120`, so the cash sits in the bank account's own ledger account.
  - Linking it again, or to another line: 409 `bank_payment_already_linked`. PATCH clearing its line:
    422 `payment_locked`.
  - The draft 80.00 linked to a 200.00 line: 200 `partial` with 120.00 left. Completing it posted
    `1016 Dr 80` directly and wrote no `-BANK` entry.
  - Refunding the 120.00 posted `-REFUND` (`1000 Cr 120 / 1100 Dr 120`) and `-BANK-REFUND`
    (`1016 Cr 120 / 1000 Dr 120`), leaving 1016 at exactly the 80.00 still in the bank.
  - The audit trail shows `payment.update` with the line in `after`, attributed to the person.
  - Console: the bank page offered the payment under **Already recorded by hand**, **Link** recorded
    it, the line moved to matched, and no API call failed.

## Open questions

1. Matching **one** payment to **several** lines (a transfer the bank split) is not supported: a
   payment names one line.
2. The offer reads the 200 most recent payments; an older one is linked by setting its line on the
   payment, which the same guards decide.
3. A completed payment's line cannot be corrected once set. If it was linked to the wrong line, the
   remedy is refunding it and recording it again; an "unlink" that reverses the `-BANK` move would
   need its own rule.
4. Not verified on `--store pg-columns`.
