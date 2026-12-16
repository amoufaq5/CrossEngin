# ADR-0519: A workspace sets how far apart a spread's lines may be

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0509, ADR-0515, ADR-0518 |

## Context

ADR-0509 suggests spreading one recorded payment over several bank lines that add up to it. It
looks only at lines booked within 14 days of the line, and its open question 2 said so: "The window
is 14 days and fixed. A payment booked in parts further apart is linked line by line."

How far apart one transfer can land depends on the bank. Some book a split credit over two business
days; some settle card batches or instalments weeks apart. A fixed 14 days is too narrow for the
second kind, which then gets no suggestion, and wider than the first kind needs, which then gets sums
of unrelated lines offered as spreads.

## Decision

The window is a per-workspace finance setting, `finance.bankSpreadWindowDays`: a whole number of days
either side of the line's date, from 1 to 90. Unset means 14, the value ADR-0509 fixed.

- **Per workspace, not per deployment.** The window is a fact about the workspace's banks, so a
  deployment flag would make one operator decide it for every tenant. It sits with the other finance
  settings and is edited on the settings page.
- **Bounded.** At least 1 day, because a split credit lands on two business days at the least. At
  most 90 days: past that, lines adding up to a payment are more likely a coincidence than one
  transfer, and the read around the date (ADR-0516, ADR-0518) stays bounded by its row limits
  whatever the window.
- **One value for the read and the search.** The candidates route reads the setting once per
  request and passes the same number to the read around the date and to `suggestPaymentSpreads`, so
  the search never looks at lines the read did not fetch, nor drops lines it did.
- **Said in the answer.** The candidates response carries `spreadWindowDays`, and the bank page
  names it ("lines within 21 days of this one").
- **A failed settings read is refused, not defaulted.** When the workspace's settings cannot be read,
  the route answers 503 `bank_statements_unavailable` rather than searching 14 days and reporting a
  window the workspace did not choose.

The combine search (ADR-0510) keeps its fixed 14 days; see open questions.

## Alternatives considered

- **A deployment flag.** Refused: one window for every tenant, set by someone who does not hold
  their bank accounts.
- **A per-request query parameter**, like `search=wide` (ADR-0515). Refused as the only control: a
  person would have to ask for the wider window on every line, and an agent would not know to. It
  could be added beside the setting later.
- **A per-bank-account setting.** Closer to the cause, since two accounts at different banks may
  differ. Not done yet: the account record has no such field, and a workspace-wide value covers the
  common case. Recorded as an open question.

## Consequences

- A workspace with no setting behaves exactly as before.
- Setting 0, 91, or a fraction is refused with 400 `invalid_settings`.
- A wider window can offer more coincidental sums on a busy account; the setting's help text says to
  narrow it when that happens.

## Verification

- Schema test: 1, 14 and 90 accepted; 0, 91, 2.5, -1 and the string "14" refused.
- Search test: a line 20 days away is found with a window of 20 and not with 14 or with a window of
  20 when it is 21 days away; a line 4 days away is found with 14 and not with 3.
- Route tests: with no settings store and with an empty one the answer says 14 and a 20-day pair is
  not suggested; with 21 it is; with 3 a 4-day pair is not. A settings store that fails only after
  setup turns the same request from 200 into 503 `bank_statements_unavailable`. Removing the window
  from the read, or from the search, each fails one of these tests.
- Live on PG 16 as `crossengin_app`, `--store pg`: a 600.00 / 400.00 pair 20 days apart and another
  4 days apart, each against a 1000.00 recorded payment. Unset: window 14, the 4-day spread offered,
  the 20-day one not. 21 and 90: both offered. 3: neither. 0, 91 and 2.5 refused 400. In the
  browser, the settings page saved 21 and the bank page headed the spreads "lines within 21 days of
  this one" with the 20-day spread first. The setting was cleared afterwards.

## Open questions

1. The combine search (ADR-0510) still uses a fixed 14 days. It could read the same setting, but
   its window is between a line and payment dates rather than between two lines, so whether one
   setting should govern both is a separate decision.
2. A per-bank-account window, for a workspace whose accounts are at banks that behave differently.
3. `--store pg-columns` is not verified live; the change reads a setting and passes a number, and
   touches no SQL a store builds.
