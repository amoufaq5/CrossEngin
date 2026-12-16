# ADR-0517: The read around a bank line takes the nearest lines first

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0509, ADR-0515, ADR-0516 |

## Context

To suggest spreading a recorded payment over several bank lines (ADR-0509), the candidates route
reads the other open lines booked within 14 days of the line, bounded at 1,000 rows (5,000 at the
wide depth, ADR-0516). That read went through the `BankStatementLine` list view, whose default sort
is `booking_date desc`, so a bounded read kept the **newest** dates in the window and dropped the
oldest. For a line early in a busy period, the lines booked after it filled the read before the
lines booked just before it, which are the likelier parts of the same payment. ADR-0516 recorded
this as its first open question.

## Decision

`spreadLinesNear` reads the window as two reads that each walk away from the line's date:

- on or before the date, `?sort=booking_date&order=desc` (the newest of the older lines first);
- after the date, `?sort=booking_date&order=asc` (the oldest of the newer lines first).

Each read is bounded at the depth's scan size, and the union is sorted by distance from the date
(equal distance: the earlier date first, then the id) and cut to the scan size. `truncated` is true
if either read had more or the union was cut.

Reading the scan size from **each** side is what makes the cut exact: the nearest *n* lines overall
are a nearest-first prefix of each side, so neither side can owe more than *n*. The cost is at most
twice the rows of one read.

## Alternatives considered

- **Half the scan size from each side, topping up from the other when one side runs short.**
  Refused: it needs a third read in the common lopsided case and saves rows only when both sides are
  full, which is exactly when the cut is reported anyway.
- **Sort by distance in the database.** The list grammar has no computed sort, and adding one to
  serve one route is a change to the public query surface.

## Consequences

- A request reads up to twice as many rows as before around the date: 2,000 at the standard depth
  and 10,000 at the wide one in the worst case. Measured live over 2,210 lines in the window: 175 ms
  standard and 488 ms wide.
- If a tenant's own manifest made `booking_date` unsortable, the server would fall back to the view
  order and this read would keep other lines. The cut is still reported, because `truncated` comes
  from the cursor and the cut, not from the order.

## Verification

- Route test: 1,005 lines booked ten days after the line, on another account, against the spread's
  own lines two days before it. The standard search reports the read as cut and still suggests the
  spread from the nearest lines. Reverting to one newest-first read fails it.
- The ADR-0516 route test now dates its flood one day after the line (nearer than the spread's own
  lines), so it still shows the standard read missing what the wide one finds.
- Live on PG 16 as `crossengin_app`, `--store pg`: a line on 12-02 with its 250.00 and 150.00 on
  11-30, and 1,005 lines on 12-12 on another account. Of the 2,210 USD lines in the window, 2,208 are
  dated after 11-30, so the old 1,000-line newest-first read could not have held the two 11-30
  lines. Now the standard search suggests 600 + 250 + 150 using exactly `N-HERE`, `N-2` and `N-3`,
  with the read reported as cut.

## Open questions

1. `--store pg-columns` is not verified live.
2. The read keeps lines in either direction and currency-matching only; the direction filter is
   applied after the read, so outbound lines still take room in it. **Closed by ADR-0518**, which filters
   each read by direction.
