# ADR-0510: Match suggestions propose several recorded payments making up one line

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-14 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0504, ADR-0507, ADR-0508, ADR-0509 |

## Context

ADR-0509 suggests one recorded payment spread over several bank lines. Its open question 3 is the
reverse, and it is the more common case: a customer pays two invoices with one transfer, and the clerk
had already recorded a payment for each by hand. The bank line is 500.00 and the payments are 300.00
and 200.00. The console listed each payment under *Already recorded by hand* with "leaves 200.00 of
the line". The person had to see that the two add up and then link them one at a time.

Linking each in turn already works (ADR-0507). What was missing was finding the set and recording it
in one checked step.

## Decision

**The candidates route also answers `combineSuggestions`: two to four recorded payments whose cash not
yet on a line adds up to what is left of the line exactly. A new route records all of them.**

1. **What is searched** (`bank-combine-suggestions.ts`, pure):
   - The same payments the line is already offered under *Already recorded by hand* (ADR-0507). That
     means draft, pending or completed, in the line's direction and currency, naming no line of their
     own, and not already recording this line.
   - Only payments whose unrecorded cash is **less** than what is left of the line. A payment the line
     holds whole is a link, and one worth more is a spread (ADR-0509).
   - Dated within `BANK_COMBINE_DATE_WINDOW_DAYS` (14) of the line's booking date. An undated payment
     (a draft) is kept and ranked as though it were at the edge of the window.
   - At most 30 payments, nearest date first, and 50,000 combinations (`combineSearchExhausted`).
2. **Exact, not near**, for ADR-0509's reason. The line is the bank's own figure, so a set that comes
   to it to the cent is evidence the bank booked those payments as one. A set that comes close is a
   coincidence with a remainder nobody can explain.
3. **One customer or supplier before several.** Each payment's party is its account (money in) or its
   bill's supplier (money out). A set whose payments are with different parties is offered only when
   no one-party set adds up. A card processor's batch deposit genuinely spans customers, so mixed sets
   are kept. But beside a set from one customer, a mixed set is a coincidence of open payments. This is
   ADR-0509's cross-account rule applied to parties.
4. **Ranking.** Most payments named by the line's text, then one party over several, then fewer
   payments, then dates nearer the line. At most 5 suggestions.
5. **Recording.** `POST /v1/bank-statements/lines/{lineId}/combine` with `{paymentIds}` (2 to 20).
   Each payment records all of its unrecorded cash on the line, in the order given, as the caller:
   - a payment not spread over other lines gets the line as its own reference (`payment.update`);
   - one already spread records a share (`paymentBankLine.create`).

   These are the same two writes as the link route (ADR-0507, ADR-0508).
6. **Checked before anything is written.** Every payment must be visible (404
   `bank_link_payment_unknown`) and holding money (422 `bank_link_payment_released`). Each must be in
   the line's direction and currency, and named once (422 `bank_combine_invalid`, new). None may
   already record this line or a line of its own (409 `bank_payment_already_linked`). The total must be
   no more than what is left of the line (422 `bank_allocation_exceeds_line`). The guards then decide
   again as each payment is written. If one is refused part-way, what was recorded stands, with a 207.
7. **The console** shows **Several payments making up this line** with **Record all N**. When the line
   names a suggested set and no suggested spread, that section comes before the spreads. The bank's
   own text is the strongest evidence there is. The live run showed why this is needed: two leftover
   test payments were offered as cross-account spreads above a set the line named twice.

## Alternatives considered

- **Let the console link each payment in turn.** No new route is needed, but there is no check before
  the first write, so a combine that cannot fit the line records part of itself. Refused for the same
  reason as in ADR-0509.
- **Treat a combine as a spread suggestion of a different shape.** Refused. A spread is one payment and
  several lines; a combine is several payments and one line. One array would make every reader branch
  on the kind.
- **Allow each payment a partial amount.** Refused for now. A set that makes up the line takes each
  payment whole, and a payment worth more than its share of the line is ADR-0508's link with an amount.
- **Drop mixed-party sets entirely.** Refused. A processor's batch deposit is exactly a mixed set, and
  the live run offered one on its own line.

## Consequences

- Opening a line's matches now also reads the bills of the offered outbound payments, to find each
  payment's supplier. This is one chunked read, and only for payments that name a bill.
- A combine is several writes in several transactions, like a split (ADR-0505) and a spread
  (ADR-0509), and a 207 says what stands.
- One new refusal code, `bank_combine_invalid`, with its sentence in the console's refusal catalog.

## Verification

- Unit tests (`bank-combine-suggestions.test.ts`, 10): two payments adding up exactly; no near sums;
  a payment the line holds whole, worth more, or with nothing left is never part of a set; sets of up
  to four and not five; the date window at its edge and an undated payment; a payment already
  recording the line; mixed-party sets offered only when no one-party set adds up; a payment with no
  party never making a set one-party; the ranking; the suggestion limit.
- Route tests (3): a 500.00 line is suggested its 300.00 and 200.00 payments and records both (201,
  both as their own reference, matched). These are refused with nothing written: one payment, a payment
  twice, the money-out line, a line smaller than the set, an unknown payment, and an unknown line. A
  viewer is 403. Recording the set again is 409 `bank_line_already_matched`. A payment already partly
  on another line is recorded as a share of what it has left.
- Live on PG 16, API connecting as `crossengin_app`, `--store pg`, on a bank account with its own
  ledger account:
  - A 300.00 completed payment and a 200.00 draft for one customer, and two other customers' 250.00
    drafts. A 500.00 line naming the first two was suggested exactly that set (named 2, one party). The
    mixed 250.00 + 250.00 set was hidden.
  - A sales rep was 403. Each of these was refused with no payment linked: the same payment twice
    (`bank_combine_invalid`), the money-out line (`bank_combine_invalid`), and the 100.00 line
    (`bank_allocation_exceeds_line`).
  - The controller's combine was 201, recorded 500.00, and the line was matched. The completed
    payment's cash moved to the bank account's ledger account (`-BANK`). Recording it again was 409.
  - Completing the draft settled it straight to the bank account's ledger account with no `-BANK`
    entry. Both invoices read `paid`, and the ledger account held 500.00.
  - A 500.00 card-batch line on the same account was suggested the two 250.00 payments, flagged as
    across more than one customer.
  - In the console, a 200.00 line naming a 120.00 and an 80.00 payment showed **Several payments making
    up this line** first. **Record all 2** recorded both, with no failed calls.

## Open questions

1. A combine is not one transaction (consequence 2). On completed payments a refused write after the
   first leaves the earlier ones, which cannot be unlinked. **Closed by ADR-0511.**
2. The window is 14 days and fixed, as in ADR-0509. ADR-0519 made the spread window a workspace
   setting and left this one fixed (its open question 1).
3. A line made up of several payments **and** part of another payment is not suggested. Each set takes
   its payments whole.
4. Suggestions are ranked within each kind but not across kinds. Only the console orders the two
   sections.
5. `--store pg-columns` is not verified.
