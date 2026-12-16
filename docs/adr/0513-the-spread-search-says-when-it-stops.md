# ADR-0513: The spread search says when it stops at its line pool

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0509, ADR-0512 |

## Context

`suggestPaymentSpreads` (ADR-0509) looks, for each recorded payment worth more than what is left
of a bank line, for other open lines that bring it to the payment's cash exactly. For each payment
it searches at most `BANK_SPREAD_LINE_POOL` (30) lines: the line's own bank account first, then the
nearest booking dates (ADR-0512). Lines beyond the 30 were dropped with nothing saying so.

The candidates response already had two flags beside the suggestions, and neither covered this:

- `spreadSearchExhausted` says the 50,000-combination budget ran out.
- `spreadLinesTruncated` says the route's 1,000-row read around the line's date was cut.

So a person shown no spread for a payment could not tell "no set of lines adds up" from "the lines
that might were never looked at". The bank page also folded the two existing flags into one
sentence, which named neither.

## Decision

1. `SuggestPaymentSpreadsResult.poolCuts` lists every payment whose search stopped at the pool,
   with `linesSearched` (the pool's size) and `linesLeftOut` (lines in the 14-day window, small
   enough to be part of a spread of that payment, that were not looked at). It is per payment
   because the pool is per payment: each payment filters the lines by its own unrecorded cash.
   A payment the line can hold whole is a link rather than a spread, is not searched, and is never
   reported.
2. The candidates route returns it as `spreadPoolCuts`, `[]` when the line has nothing left.
3. The bank page shows one sentence per cut payment, naming it and both counts, with the remedy
   (link the payment to each line in turn). It shows **even when there is no spread suggestion**,
   because that is exactly when the cut matters.
4. The page now gives the three limits three sentences: the combination budget stays under the
   spread suggestions, and the 1,000-row read and the per-payment pool each get their own.

The pool stays at 30. Raising it trades the search budget for breadth, and the budget then runs
out sooner, which is reported but no more useful. Saying the cut is the decision here.

## Alternatives considered

- **One boolean, `spreadPoolCut`.** Refused: it cannot say which payment, and a person can act on
  the cut only by linking that payment to lines by hand.
- **Fold the cut into `spreadSearchExhausted`.** Refused: they are different limits with different
  causes, and folding them is the defect being fixed (the page already folded two).
- **Search every line in the window.** Refused for now: with up to three other lines per spread
  the combinations grow with the cube of the pool, and the budget would stop the search anyway.

## Consequences

- A client of the candidates route gets one new field. An older server omits it, and the page
  treats it as absent.
- The figure counts lines the search filtered as eligible for that payment, so two payments on one
  line can report different counts.

## Verification

- Unit: a payment with 35 eligible lines reports 30 searched and 5 left out; a payment holding
  fewer lines and a payment the line holds whole report nothing; exactly 30 eligible lines report
  nothing. Mutations: `>=` for `>` fails 3 tests, and dropping the report fails 1.
- Live on PG 16 as `crossengin_app`, `--store pg`: a 600.00 line, 35 new open lines near it and a
  completed payment of 1,000.00 answered `spreadPoolCuts: [{linesSearched: 30, linesLeftOut: 59}]`.
  59 and not 5 because earlier runs had left other open lines in the same window. `/bank` showed
  "For PAY-2026-00144, only the 30 nearest lines (this account's first) were searched for a
  spread; 59 other lines were not looked at." with no spread suggestion beside it.

## Open questions

1. ~~The combine search (ADR-0510) cuts its payment pool at 30 the same way and still says
   nothing.~~ Closed by ADR-0514.
2. ~~Nothing lets a person ask for a wider search for one payment.~~ Closed by ADR-0515.
3. `--store pg-columns` is not verified live.
