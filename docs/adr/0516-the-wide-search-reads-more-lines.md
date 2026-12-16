# ADR-0516: The wide search reads more lines around the date, and shares its budget

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0509, ADR-0513, ADR-0515 |

## Context

ADR-0515 gave the candidates route a wide depth, and left one limit the same at both depths: the
1,000 open lines read around the line's booking date (14 days either side) to look for spreads. A
line in a busy window could still have its spread's other lines left unread, with
`spreadLinesTruncated` saying so and nothing a person could do about it.

## Decision

1. `BANK_SEARCH_DEPTHS` gains `spreadLineScan`: 1,000 at the standard depth and 5,000 at the wide
   one. `spreadLinesNear` takes it from the depth.
2. `widerSearchCouldHelp` now counts `spreadLinesTruncated`, so that cut offers **Search wider** on
   `/bank` like the others.
3. **The spread search shares its combination budget evenly between payments.** Verifying (1) live
   found that the budget was one counter for every payment searched: at the wide depth, four
   payments with full 120-line pools spent the 1,000,000 combinations and the fifth, whose spread was
   among the lines the wider read had just reached, was never searched. Each payment now gets
   `floor(left / payments still to search)`, and what it does not use passes on to the ones after
   it. The total is unchanged, so a request costs no more; `spreadSearchExhausted` still says when
   any payment stopped short.

## Alternatives considered

- **Read every line in the window at the wide depth.** Refused: a request's cost would then depend
  on how busy the account is, with no bound.
- **A larger total budget instead of sharing it.** Refused: it delays the starvation rather than
  ending it, and costs every wide request more.
- **Read the lines nearest the line's date first.** Not taken here; see the open questions.

## Consequences

- A wide request may read 5,000 lines and look up who records each (in chunks of 100). Measured
  live on a window of 1,202 open lines: 185 ms standard and 268 ms wide, end to end.
- The first payments in a large set may now be searched less deeply than before, because they no
  longer get the whole budget. That is reported as before, and is the trade for every payment being
  searched at all.

## Verification

- Route test: 1,005 newer lines on another account fill the standard read, so the spread is not
  offered; at the wide depth the read is not cut and the spread is. Mutations: the wide scan set to
  1,001, and the standard scan passed at both depths, each fail it.
- Unit test: five payments whose targets nothing reaches, then one whose spread is there, under a
  20,000-combination budget. The sixth is found; restoring the shared counter fails the test.
- Live on PG 16 as `crossengin_app`, `--store pg`: with 1,005 lines dated 12-12 on another account
  and the spread's own lines on 12-08, the standard answer was cut (`spreadLinesTruncated: true`) and
  offered only a cross-account 600 + 400 for PAY-2026-00183. Before the budget fix the wide answer
  read every line but never reached that payment; after it, the wide answer offered its own
  600 + 250 + 150. On `/bank` the cut note and **Search wider** appeared, and clicking it showed the
  three-line spreads.

## Open questions

1. The read around the date takes the newest booking dates first (the `BankStatementLine` view sorts
   `booking_date desc`), not the dates nearest the line. For a line early in a busy window, lines
   after it fill the read before lines just before it. Two reads, one each side of the date, would
   fix it. **Closed by ADR-0517**, which does exactly that.
2. The combine search has one walk per line, so it has no per-payment sharing to fix; its budget
   still covers the whole pool at once.
3. `--store pg-columns` is not verified live.
