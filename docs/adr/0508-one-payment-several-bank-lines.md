# ADR-0508: One payment can be matched to several bank statement lines

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-14 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0504, ADR-0505, ADR-0506, ADR-0507 |

## Context

Since ADR-0505 several payments can record one bank statement line, but a payment names at most one
line (`Payment.bank_statement_line_id`). The opposite case is common too:

- a customer pays one invoice in two transfers, and someone records one payment from the remittance
  advice;
- the bank books one large outgoing transfer as two lines, or a card settlement arrives in parts;
- a payment recorded by hand turns out to have arrived as several statement lines (ADR-0507's open
  question 1).

Before this change the console could only refuse such a payment (it is worth more than either line),
so the lines stayed open, or the person recorded the money a second time.

## Decision

**A payment's cash can be recorded by several lines, as shares.**

1. **`PaymentBankLine`** (new `erp-core` entity): `payment_id`, `bank_statement_line_id` (unique per
   payment) and `amount`, which is cash, like the line's own amount. It is deleted with its payment,
   and a line it names cannot be deleted. It has the same read grants as a payment, and is written
   by whoever records payments.
2. **The payment's own line holds the rest.** `Payment.bank_statement_line_id` keeps its meaning for
   the common case (ADR-0504, ADR-0505, ADR-0507). When it is set beside shares, that line holds
   the payment's net cash less what the shares hold. Nothing existing changes, and no data is
   migrated.
3. **The guards, as one rule.** A line never records more than its amount: the payments naming it
   by reference count their net less their shares, and the shares naming it count their amount.
   A payment's shares never record more cash than it moved (less than that, when it names a line of
   its own). Shares are in the line's currency and direction. A share cannot name the payment's own
   line, and a failed or refunded payment cannot gain one. A completed payment's shares can be
   added but not changed or removed. Locks are taken payment first, then lines in id order, by
   both guards, so two writes over one line or one payment are decided in turn.
4. **The settlement splits the cash.** At completion each share's cash posts to its line's bank
   ledger account, and the rest to the payment's own line's account (ADR-0506). Each falls back to
   the tenant's cash account, and accounts are merged, so the cash leg is one or more `Settlement —
   cash` lines whose functional values add up exactly (any rounding goes to the largest).
5. **Moves after completion.** `bankCashPlacementEffect` replaces ADR-0507's reclassification. When
   a completed payment gains a line, it reads where the payment's cash is now (the settlement's cash
   lines plus every earlier move), computes where it belongs, and posts the difference as the next
   entry: `-BANK`, then `-BANK-2`, and so on. The cash is carried at the rate it was posted at, so a
   move never makes an exchange gain or loss. A gain is either the payment's own line filled in, or
   a share added. A refund reverses every move as `<move>-REFUND` beside the settlement's own
   reversal.
6. **Linking.** `POST /v1/bank-statements/lines/{id}/link` takes an optional `amount`.
   - A payment with no shares whose whole cash fits what is left of the line gets the line as its own
     reference, exactly as in ADR-0507.
   - Otherwise the line records a share: of `amount`, or by default the smaller of what is left of
     the line and what no line records of the payment yet.
   - A payment fully recorded elsewhere, or already on this line, is 409 `bank_payment_already_linked`.
   - A manifest with no `PaymentBankLine` answers 422 `bank_shares_not_served` for a payment that
     does not fit whole.
   - The candidates offer now includes payments worth more than the line, with `unrecorded`,
     `wouldRecord` and `spreads`.
   - Reconciliation and candidates count shares, and `matchedPayments` says what each line records
     (`recorded`, `shareId`).

## Alternatives considered

- **Replace the payment's line with shares everywhere.** One spelling, but every existing link, the
  match route and agents' requests that name a line would need rewriting, plus a data migration on
  both stores. The reference-holds-the-rest rule keeps the single-line case exactly as it was.
- **A JSON list of shares on the payment.** It cannot be filtered by line, so neither the guard nor
  the reconciliation could find what holds a line without scanning every payment. A completed
  payment's lock would also have to understand list appends.
- **Move cash per share with a fixed entry per share.** Reading the current placement and posting
  the difference also covers ADR-0507's own-line link with the same code, and never moves cash twice.

## Verification

- Unit (operate-runtime): both guards cover the line limit across references and shares, the
  payment limit, direction, the payment's own line, released payments, a zero amount, held shares of
  a completed payment, a draft payment's shares released, and lowering a payment below its shares.
  The settlement split across two bank accounts at 1.10 (77.01 and 33.00, from cash of 110.01). Two
  shares added after completion post `-BANK` and `-BANK-2`, and a refund leaves every account at zero.
- Route tests: a completed 1000.00 payment is offered to a 600.00 line (`wouldRecord` 600.00,
  `spreads`), is linked to it, is then offered to the 400.00 line with 400.00 unrecorded, and is
  linked to that too. Both lines read matched and all 1000.00 sits in the bank's ledger account. A
  third link is refused, and removing a completed payment's share is refused. A payment spread
  before completion settles straight into the bank's account. A share over the payment is refused,
  and a viewer is 403.
- Live on PG 16, API connecting as `crossengin_app`, `--store pg`. A hand payment of 1000.00
  posted its cash to the default account 1000. The 600.00 line offered it (`wouldRecord` 600.00,
  `spreads`), a sales rep's link was 403, and the controller's link recorded 600.00 and posted
  `-BANK` (1017 Dr 600, 1000 Cr 600). The 400.00 line then offered 400.00 unrecorded, and its link
  posted `-BANK-2`, leaving 1017 at 1000.00. A third link was 409 `bank_payment_already_linked`, and
  a DELETE or PATCH of a completed payment's share was 422 `payment_bank_line_fixed`. A draft
  payment of 500.00: a 300.01 share of the 300.00 line was 422 `bank_line_overallocated`; a link to
  that line recorded 300.00; a 200.01 share of the 200.00 line was 422
  `payment_bank_lines_exceed_payment`; a link to it recorded 200.00. Completing it posted the
  settlement straight to 1017 with no `-BANK` entry. Reconciliation read 4 of 4 lines matched, each
  with `recorded` and `shareId`. Refunding the 1000.00 payment posted `-REFUND`, `-BANK-REFUND` and
  `-BANK-2-REFUND`, which left 1017 at 500.00 and the totals at 2 matched. A second share of one line
  for one payment was 409 `unique_violation`. In the console, a 300.00 payment was linked to a
  200.00 line and a 100.00 line through **Link**. The rows read "200.00 of it on this line" and
  "100.00 of it on this line", with no failed calls.

## Open questions

1. A spread payment's share can only be removed while the payment is draft or pending. A completed
   one spread over the wrong lines is corrected by refunding it.
2. The console links the default amount. Recording a chosen amount on a line is possible only
   through the API's `amount`.
3. Suggestions (ADR-0505) still propose new payments only. They do not propose spreading an existing
   payment.
4. `--store pg-columns` needs the owner's `column-schema` step once for the new table; not verified
   there.
