# ADR-0514: The combine search says when it stops at its payment pool

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0510, ADR-0513 |

## Context

`suggestPaymentCombinations` (ADR-0510) looks for two to four recorded payments whose unrecorded
cash adds up to what is left of a bank line. It searches at most `BANK_COMBINE_PAYMENT_POOL` (30)
payments: those small enough to be part of a set and dated within 14 days of the line, nearest date
first, with an undated draft ranked at the window's edge. Payments beyond the 30 were dropped with
nothing saying so, the same silence ADR-0513 removed from the spread search.

## Decision

1. `SuggestPaymentCombinationsResult.poolCut` is `{paymentsSearched, paymentsLeftOut}` when the pool
   was cut and `null` when it was not. It is one value rather than a list, because unlike the spread
   search the pool is one per line, not one per payment.
2. The candidates route answers it as `combinePoolCut`, `null` when the line has nothing left.
3. `/bank` shows one sentence naming both counts and the remedy (link each payment in turn), and
   shows it whether or not a set was found.
4. The count is of payments the search could have used. Payments the route never read are not in
   it: that limit is `existingPaymentsTruncated`, which already has its own sentence on the page.

## Alternatives considered

- **A boolean.** Refused: the count tells a person how much was skipped, which decides whether
  looking by hand is worth it.
- **Fold it into `combineSearchExhausted`.** Refused for ADR-0513's reason: a different limit with a
  different cause.

## Consequences

- One new field on the candidates response. An older server omits it, and the page treats it as
  absent.

## Verification

- Unit: 35 eligible payments (plus one the line holds whole and one outside the window) report 30
  searched and 5 left out; exactly 30 report nothing. Mutations: `>=` for `>` fails 2 tests, and
  always answering `null` fails 1.
- Live on PG 16 as `crossengin_app`, `--store pg`: a 9,000.00 line beside 35 new draft payments
  answered `combinePoolCut: {paymentsSearched: 30, paymentsLeftOut: 57}`. It was 57 because earlier
  runs had left other open payments on the tenant. `/bank` showed "Only the 30 payments dated nearest
  this line were searched for a set making it up; 57 other payments were not looked at." with no set
  suggested.

## Open questions

1. ~~Nothing lets a person ask for a wider search for one line.~~ Closed by ADR-0515.
2. `--store pg-columns` is not verified live.
