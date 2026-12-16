# ADR-0518: The read around a bank line skips lines going the other way

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0509, ADR-0516, ADR-0517 |

## Context

To suggest spreading a recorded payment over several bank lines (ADR-0509), the candidates route
reads the other open lines booked within 14 days of the line, in its currency, bounded at 1,000
rows (5,000 at the wide depth). Since ADR-0517 it reads them nearest the line's date first. The read
asked for both directions and dropped the lines going the other way **after** reading them, so on an
account where supplier payments sit on the dates around a customer's receipts, money-out lines took
places in the scan that money-in candidates could have had, and the cut could leave out exactly the
lines a spread is made of. ADR-0517 recorded this as its second open question.

## Decision

Both reads in `spreadLinesNear` ask only for lines going the same way as this one: `amount[gt]=0`
for money in, `amount[lt]=0` for money out. A spread is always one direction (`bankLineMatchGuard`
holds a line's payments to its direction), so a line the other way can never be part of one.

The filter after the read stays: it still drops the line itself and any line of zero. `amount` is a
column of the `BankStatementLine` list view, so it is filterable, and a decimal filter compares as a
number on all three stores (ADR-0333's guarded cast on Postgres, `compareValues` in memory).

## Alternatives considered

- **Raise the scan size instead.** Refused: it costs every request rows that can never be used, and
  any fixed size can still be filled by the other direction.
- **A `direction` column on the line.** Refused for now: the sign of `amount` already says it, and a
  second field would be one more place for the two to disagree.

## Consequences

- A request reads no line it cannot use for its direction, so a busy account's outgoing payments no
  longer cut the search for an incoming spread, and the reverse.
- `spreadLinesTruncated` now counts only lines going the same way, so it reports a cut less often,
  and only when one could have mattered.

## Verification

- Route test: 1,005 money-out lines booked the day after the line, on another account, nearer its
  date than the spread's own lines four days before it. The standard search reports no cut and
  suggests the spread. Reading both directions again fails it.
- Live on PG 16 as `crossengin_app`, `--store pg`: a money-in line on 2027-02-10 whose 250.00 and
  150.00 are on 02-06, and 1,005 money-out lines on 02-11 on another account. The window holds
  1,006 money-out USD lines and 3 money-in, so a read of both directions nearest first would have
  filled its 1,000 places with the 02-11 lines before reaching 02-06. The standard search (68 ms)
  reports no cut and suggests a spread over exactly those three lines; the wide one agrees
  (124 ms).
- The two filters on Postgres, through the same list route the read uses, over that window:
  both ways 1,009, `amount[gt]=0` 3, `amount[lt]=0` 1,006, and the after-side read
  (`booking_date[gte]=02-10`, `amount[lt]=0`, sorted ascending) 1,005 — each equal to the SQL count.

## Open questions

1. `--store pg-columns` is not verified live.
