# ADR-0515: A person can ask for a wider search for one line

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0507, ADR-0509, ADR-0510, ADR-0513, ADR-0514 |

## Context

ADR-0513 and ADR-0514 made the spread and combine searches say when they stop at their pools of 30
lines or 30 payments. The remedy they named was linking by hand, line by line or payment by
payment. A person told "93 other lines were not looked at" had no way to ask the server to look.

Four limits bound a candidates request: the 30-line spread pool per payment, the 30-payment combine
pool, a 50,000-combination budget for each search, and the 200 most recent payments read to find
candidates at all. A fifth, the 1,000 lines read around the line's date for spreads, was not part of
any cut reported so far.

## Decision

1. The candidates route takes `?search=standard|wide`, defaulting to `standard`. Anything else is
   400 `invalid_request`, checked before anything is read, so a mistyped depth is never answered as
   a standard search the person believes was wide.
2. `BANK_SEARCH_DEPTHS` holds both depths in one place:

   | | standard | wide |
   |---|---|---|
   | lines per payment (spread) | 30 | 120 |
   | payments (combine) | 30 | 120 |
   | combinations per search | 50,000 | 1,000,000 |
   | recent payments read | 200 | 1,000 |

   The 1,000-line read around the date is the same at both depths.
3. The search functions take the limits as an input (`SpreadSearchLimits`, `CombineSearchLimits`),
   defaulting to the standard ones, so a caller that passes none gets exactly the old behaviour.
4. The answer carries `searchDepth`, and the cut reports from ADR-0513 and ADR-0514 carry the numbers
   the wide search actually used, so a wide answer that still stopped short says so with 120.
5. `/bank` offers **Search wider** only when it could show something new: the answer was standard
   and one of the limits the wide depth raises was reached (`widerSearchCouldHelp`). After a wide
   answer it says "Searched wider for this line." and offers nothing further.
6. `listBounded` asks for a page no larger than it wants (`min(500, max)`), so the 200-payment
   standard read still asks for 200 now that it shares the helper with the 1,000-payment wide read.

The wide depth is a fixed second step rather than a number the person types: it keeps every request
bounded, and the ADR can state what it costs.

## Alternatives considered

- **Raise the standard limits.** Refused: every line would pay the wider cost, including the many
  where the standard search already found the match or reported nothing cut.
- **A depth the client chooses freely (`?linePool=500`).** Refused: a request's cost would be set by
  the caller with no bound but the one we would then have to add anyway.
- **Search every line and payment in the window.** Refused: with up to four items per set the
  combinations grow with the fourth power of the pool, so a budget would stop it regardless.

## Consequences

- Measured worst case, with amounts chosen so nothing prunes (1,000 lines, 250 payments, no exact
  hit): spread 30 ms standard and 44 ms wide, combine 5 ms standard and 36 ms wide. Both searches
  stop at their budget well before they finish, so the wide cost is bounded by the budget.
- A wide request reads up to 1,000 payments and their bank-line shares (in chunks of 100), where a
  standard one reads 200. It is only made when a person clicks.

## Verification

- Unit and route tests: a spread whose two other lines sit at the edge of the window behind 35
  nearer small lines is not offered at the standard depth (30 searched, 7 left out) and is offered
  at the wide one; `?search=deep` is 400; `widerSearchCouldHelp` is true for each raised limit,
  false for the date-window read alone, and false once the answer was wide.
- Live on PG 16 as `crossengin_app`, `--store pg`: the same shape on a real tenant answered no
  spread, 30 searched and 93 left out at the standard depth, and the 600 + 250 + 150 spread with 120
  searched at the wide one; `?search=deep` answered 400. On `/bank`, **Search wider** appeared,
  clicking it showed the spread and "Searched wider for this line.", and the button was gone.

## Open questions

1. The 1,000-line read around the date is not widened, so a line in a very busy window can still
   miss lines no depth looks at (`spreadLinesTruncated`).
2. The wide depth is still a pool of 120. A person with more than that still links by hand.
3. `--store pg-columns` is not verified live.
