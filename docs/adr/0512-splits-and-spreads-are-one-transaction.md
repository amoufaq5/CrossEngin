# ADR-0512: Splits and spreads are one transaction

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-15 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0421, ADR-0505, ADR-0509, ADR-0511 |

## Context

ADR-0511 added a unit of work: several handler writes for one tenant share one transaction, and a
refusal rolls all of them back. It used the unit for the combine route only. Two other bank routes
still wrote piecemeal:

- **The split match** (`POST /v1/bank-statements/lines/{id}/match` with `allocations`, ADR-0505)
  creates one payment per allocation and takes each through submit and complete. A create refused
  part-way, for example because another person recorded part of the line in between, left the earlier
  payments standing and answered 207.
- **The spread** (`POST /v1/bank-statements/payments/{id}/spread`, ADR-0509) writes one
  `PaymentBankLine` share per line. A share refused part-way left the earlier shares. On a completed
  payment those cannot be removed (ADR-0508), so a person finished by linking the rest by hand.

Both had been measured to fail this way in their own ADRs, and both were recorded as open questions
there.

A split has one more step than the other two acts. Each payment it creates is then submitted and
completed by the same person. `Payment.complete` is an approve-class transition, so under
`--segregation-of-duties` the person who created a payment may not complete it. On such a deployment
every split stops at `pending`, and another person completes the payments. That is the designed
flow (ADR-0421), not a failure.

## Decision

1. **A spread writes all of its shares in one transaction.** If any share is refused, the shares
   before it are rolled back and the answer is that share's own status and code. The body carries
   `lineId` and the detail "the share on line … was refused: … — nothing in this spread was
   recorded". Success is 201 every time; there is no 207.
2. **A split creates all of its payments in one transaction.** The creates are what record the line,
   because a draft payment already holds its share of it. If any create is refused, the payments
   before it are rolled back and the answer is that refusal, with `documentId` and the detail "the
   payment for invoice … was refused: … — nothing in this split was recorded".
3. **Submit and complete stay outside that transaction, one payment at a time.** A refusal there
   leaves that payment where it stopped, still recording its part of the line, and the 201 says so with
   `stoppedAt`. Putting the steps inside the transaction would roll back every split on a deployment
   with segregation of duties, because each one stops at complete by design. It would also mean a
   closed period refuses the whole split rather than leaving payments a person can finish.
4. **A split is answered 201 whenever every payment was created.** A payment stopped at a step no
   longer makes it a 207, which matches what the single exact match already answered.
5. **One helper, `inOneTransaction`, serves all three acts.** It runs the writes inside
   `dispatcher.atomically` and turns a thrown `UnitRefused` into the answer above. On a store with no
   transaction it answers 503 `bank_statements_unavailable`. `CombineRefused` is replaced by
   `UnitRefused`, which carries the label of what was refused and the field that points at it
   (`paymentId`, `lineId` or `documentId`). Because all three acts answer through one site, the
   refusal-codes rule's one forwarded declaration still covers them.
6. **A single write needs no unit.** The exact match and a one-allocation split create one payment
   and answer that create's refusal as the payment route gave it. They work on any store.
7. **The console reads the three pointers the same way.** `combineSentence` becomes
   `allOrNothingSentence` and accepts `paymentId`, `lineId` or `documentId`. The spread's partial
   note is gone, and so is the split's "Not every payment was recorded" branch.

**Found live and fixed in the same change: the spread search could hide a payment's own lines.**
`suggestPaymentSpreads` cut its candidate pool at the 30 lines nearest by booking date, across every
bank account, sorted by id on a tie. With dozens of open lines on other accounts booked the same day,
the payment's own two lines were cut from the pool. The cross-account fallback, which applies only
when no spread exists on one account, then offered five two-line spreads that each took 400.00 from
another account, a coincidence of open lines. The real three-line spread on the payment's own account
was never shown. The pool now puts the line's own account first, then booking date. Live, the same
line then offered exactly one suggestion, the three lines on one account, and recording it gave 201.

## Alternatives considered

- **Make submit and complete part of the split's transaction.** This is the strictest version of
  all-or-nothing. It is refused for the reason in decision 3: under segregation of duties every split
  would roll back, so the route would stop working on the deployments that most need the control.
- **Keep a partial 207 for the split's lifecycle steps.** This is refused because the line is
  recorded in full either way. The per-payment `state` and `stoppedAt` already say what is left to do,
  and the single match never used 207 for this.
- **A savepoint per write, keeping what succeeded.** This would be ADR-0511's open question 2. Nobody
  has asked for partial recording, and partial recording is what the open questions on ADR-0505 and
  ADR-0509 recorded as the defect.

## Consequences

1. A spread or a split refused part-way records nothing. A client that read a 207 for these routes
   now reads the refused write's own status, with a pointer field.
2. A split's payments are now created first and taken through their steps afterwards, where before
   each was created, submitted and completed before the next. The end state is the same.
3. Splits of more than one allocation, and every spread, need a store with transactions. Every
   Postgres store has one, and the in-memory store emulates one.
4. The statement import is now the only bank route that answers 207. That is by design: it is
   idempotent per line, and a re-import fills in what is missing.

## Verification

- Route tests: 25 pass, three of them new.
  - A split races another person's payment written after the first create. The second create is
    refused 422 `bank_line_overallocated` with `documentId`, and no payment exists for either invoice.
  - A spread races in the same way on its second line. It answers 422 with `lineId`, and no share
    exists.
  - With `segregationOfDuties: true`, a two-allocation split answers 201 with both payments
    `pending` and `stoppedAt: "complete"`, and the line matched.
- Mutation check: running the writes without the unit fails exactly the four rollback tests (the two
  new ones and ADR-0511's two). The mutation was reversed by string replacement and the restore
  confirmed.
- The spread-pool fix has a test of 40 open lines on another account booked the same day. Without
  the fix it fails; with it, the three same-account lines are the only suggestion.
- **Live on PG 16 as `crossengin_app`, `--store pg`:**
  - **Split, fault on the second create** (an insert trigger raising for invoice B's payment):
    500 `write_failed` with `documentId` B and "nothing in this split was recorded". Neither invoice
    had a payment, and no audit row was written. The forensic chain grew by 1, which is the
    request-level record, as in ADR-0511. After the trigger was dropped, the same split answered 201
    with both payments completed and both invoices paid.
  - **Split race:** 8 runs of a 300 + 200 split against a concurrent link of 100 on a 500.00 line.
    All 8 answered 422 `bank_line_overallocated` with no payment left for either invoice, and the link
    stood. The code comes from the write guard, not from the route's pre-check, so the refusal fell on
    the second create and the first was rolled back.
  - **Spread, fault on the second share:** 500 `write_failed` with `lineId`. The payment had no share,
    no `-BANK` entry was posted, and the bank account's ledger balance was unchanged. After the fault
    was dropped, the spread answered 201 with three shares, and the balance rose by 1000.00.
  - **Spread race:** 8 runs of a 300 + 200 spread against a link of 100 on the second line. All 8
    answered 422 `bank_line_overallocated` with no share, and the link stood.
  - **Console:** with the fault on the second share, Spread over 2 lines showed "the share on line …
    was refused: the write could not be completed — nothing in this spread was recorded." with the
    catalog's remedy. The line stayed unmatched and the payment held no share.
  - **The spread-pool fix**, after a rebuild: the same line offered one suggestion, 600 + 250 + 150
    on its own account, and recording it answered 201.
  - The test triggers and their functions were dropped afterwards.

## Open questions

1. The spread pool is still cut at 30 lines with nothing saying so. `spreadLinesTruncated` reports
   the route's 1000-row window, not this cut, so a fourth same-account line beyond 30 is missed
   silently.
2. A split whose payments stopped at a step is finished payment by payment, from each payment.
   Nothing finishes them together.
3. `--store pg-columns` is not verified live.
