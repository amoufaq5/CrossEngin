# ADR-0509: Match suggestions propose spreading a recorded payment over several lines

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-14 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0504, ADR-0505, ADR-0507, ADR-0508 |

## Context

Since ADR-0508 one payment can be recorded by several bank statement lines, as shares. But the
console only offered it one line at a time. A payment recorded by hand was listed under a line with
how much of it the line would take, and the person had to work out which other lines made up the
rest. Then they linked each in turn. ADR-0508's open question 3: the suggestions (ADR-0505) proposed
new payments only, never spreading one already recorded.

The common case is easy to recognise. A 900.00 transfer the bank booked as 500.00, 250.00 and 150.00
on three days leaves three open lines that add up to the payment's cash to the cent.

## Decision

**The candidates route also answers `spreadSuggestions`: a recorded payment, this line, and other
open lines that together come to the payment's unrecorded cash exactly.**

1. **What is searched** (`bank-spread-suggestions.ts`, pure):
   - **Payments**: the same ones the line is already offered under *Already recorded by hand*
     (ADR-0507). That means draft, pending or completed, in the line's direction and currency,
     naming no line of their own, with cash their shares do not yet record. Only a payment whose
     unrecorded cash is **more** than what is left of this line is considered, because one the line
     can hold whole is a link and not a spread.
   - **Other lines**: open lines in the same currency and direction, booked within
     `BANK_SPREAD_LINE_WINDOW_DAYS` (14) of this line's date, with something left to record, and
     not already recorded by that payment. They are read as a bounded window
     (`BANK_SPREAD_LINE_SCAN`, 1,000 rows). `spreadLinesTruncated` says when the window held more.
2. **Exact, not near.** A suggestion's lines add up to the payment's unrecorded cash to the cent,
   with this line taking all that is left of it and each other line all of its own. A payment's cash
   is its own figure, so a set of lines that matches it exactly is evidence that the bank split one
   transfer. A set that only comes close leaves a remainder nobody can explain. A payment worth more
   than the line with no such set is still offered as before, to link as part of this line.
3. **Bounds**:
   - at most `BANK_SPREAD_MAX_LINES` (4) lines including this one;
   - at most `BANK_SPREAD_LINE_POOL` (30) other lines per payment, nearest booking date first;
   - `BANK_SPREAD_SEARCH_BUDGET` (50,000) combinations across all payments, with
     `spreadSearchExhausted` saying when it stopped;
   - at most `BANK_SPREAD_SUGGESTION_LIMIT` (5) suggestions.

   These bound what is *offered*, not what can be recorded.
4. **A spread across bank accounts is offered for a payment only when none on one account is.** A
   cross-account spread is allowed (ADR-0508), but the live run showed that leftover open lines on
   other accounts make coincidental sums easily. A same-account spread for one payment came with
   four cross-account ones beside it, all built from lines of earlier, unrelated statements. When the
   payment has a spread on this line's own account, the others are noise; when it has none, they
   are the only candidates and are offered, after any same-account spread of another payment.
5. **Ranking**, in this order:
   1. a payment whose number or reference appears in one of the lines' text;
   2. every line on this line's bank account rather than several (a cross-account spread is allowed,
      ADR-0508, and its reason says so);
   3. fewer lines;
   4. lines booked closer together.
6. **`POST /v1/bank-statements/payments/{paymentId}/spread`** records one in a single request. The
   body is `{lines: [{lineId, amount}]}`, two to twenty lines.
   - **Checked before anything is written**:
     - the payment is visible and holding (draft, pending or completed);
     - the payment names no line of its own;
     - the deployment serves `PaymentBankLine`;
     - every line is visible, named once, in the payment's direction and currency, and not already
       recorded by this payment;
     - each amount is no more than what is left of its line;
     - the total is no more than the payment's unrecorded cash.

     So a refusal on those grounds records nothing.
   - **Writing**: one `paymentBankLine.create` per line, in the order given, as the caller. The
     guards (ADR-0508) decide again as each share is written, under their locks. A share refused
     there (another person took the line in between) stops the spread, and the response is 207
     with what was recorded. A refusal of the first share is returned as it is.
7. **New refusals**:
   - `bank_spread_invalid`: a line named twice, the wrong direction or currency, or a non-positive
     amount;
   - `bank_spread_exceeds_payment`: more than the payment's unrecorded cash.

   Existing codes are reused where they mean the same thing (`bank_link_payment_unknown`,
   `bank_link_payment_released`, `bank_payment_already_linked`, `bank_shares_not_served`,
   `bank_line_not_found`, `bank_allocation_exceeds_line`). The console's refusal catalog has
   entries for both new codes. Its `bank_payment_already_linked` sentence still said "a payment
   records one line" and is corrected.
8. **The console** (`/bank`) lists the suggestions under **One payment over several lines** when a
   line's matches are opened. Each shows the payment, each line with its date, reference and amount,
   and whether a line is on another bank account. The **Spread over N lines** button calls the
   route.

Like every route in this module, the spread route is not an entity route, so the autonomy rule
(ADR-0501) refuses it to an agent. An agent still files `paymentBankLine.create` requests for a
person to approve.

## Alternatives considered

- **Add the spread to `suggestions` as a fourth kind.** Refused. Those suggestions are allocations
  of the line to documents, and clients read their `allocations`. A spread is lines of a payment, a
  different shape. Mixing them would make every existing reader branch on the kind.
- **Let the console link each line in turn.** That needs no new route, but it gives a partial
  outcome on any refusal after the first, with no check before the first write. The route checks
  everything it can first, so the common mistakes (a line already taken, an amount over) record
  nothing.
- **Near sums within a tolerance.** Refused for the reason in decision 2. A bank's fee on a spread
  payment is the payment's own fee (ADR-0505), and is already outside its cash.

## Consequences

- Opening a line's matches makes one more bounded read (the lines in a 29-day window) and computes
  their standing, only when some offered payment is worth more than what is left of the line.
- A spread is several shares written in several transactions. It is not one transaction, like
  ADR-0505's split, and a 207 says what stands.

## Verification

- Unit tests (`bank-spread-suggestions.test.ts`, 10): exact-sum matching; no near sums; a payment
  the line holds whole is not a spread; three- and four-line spreads and the line limit; the
  booking-date window at its edge; lines the payment already records; the ranking; a cross-account
  spread offered only when the payment has no same-account one; the suggestion limit.
- Route tests: a 1000.00 payment is suggested over its 600.00, 250.00 and 150.00 lines and recorded
  in one request (201, three shares, all matched). These are refused with no share written: one
  line, a line twice, a money-out line, an amount over its line, a total over the payment, and an
  unknown line. A partial spread followed by one naming a line already recorded is 409. The rest is
  then offered as an ordinary link. A viewer is 403, and an unknown payment is 404.
- Live on PG 16, API connecting as `crossengin_app`, `--store pg`. A completed 900.00 payment was
  recorded by hand, and its three lines (500.00, 250.00, 150.00 on three days) were imported beside
  a line outside the window, a money-out line and unrelated lines.
  - The 500.00 line suggested the payment over all three. A sales rep's spread was 403. The
    controller's spread was 201: three shares, three lines matched, and `-BANK`, `-BANK-2` and
    `-BANK-3` moved 900.00 into the bank account's ledger account.
  - The first run also offered four cross-account spreads from earlier statements' open lines,
    which is what decision 4 removes. After it, the same line offered the same-account spread alone.
  - Spreading the payment again was 422 `bank_spread_exceeds_payment`.
  - A 300.00 draft was suggested over a 200.00 line and a 100.00 line. These were each refused with
    no share written: a money-out line (`bank_spread_invalid`), a total of 350.00
    (`bank_spread_exceeds_payment`), and 100.01 on the 100.00 line (`bank_allocation_exceeds_line`).
    The suggested spread was then 201, and completing the payment settled it straight into the bank
    account's ledger account with no `-BANK` entry.
  - In the console, a completed 450.00 payment showed under **One payment over several lines** on
    its 300.00 line ("this line: 300.00", "line of 2026-12-17: 150.00"). **Spread over 2 lines**
    recorded both, and the rows read "300.00 of it on this line" and "150.00 of it on this line",
    with no failed calls.

## Open questions

1. **Closed by ADR-0512**, which makes a spread one transaction. A spread is not one transaction (consequence 2). A refused share after the first leaves the
   earlier ones. On a completed payment those cannot be removed, so the person finishes by linking
   the rest.
2. The window is 14 days and fixed. A payment booked in parts further apart is linked line by line.
   **Closed by ADR-0519**: the window is the workspace's `finance.bankSpreadWindowDays` (1 to 90 days, 14 when unset).
3. Suggestions look for one payment over several lines. Several recorded payments together making
   up one line (the reverse) are offered one at a time. Closed by ADR-0510.
4. `--store pg-columns` is not verified.
