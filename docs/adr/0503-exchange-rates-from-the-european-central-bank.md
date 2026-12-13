# ADR-0503: Exchange rates from the European Central Bank

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0121, ADR-0367, ADR-0378, ADR-0430, ADR-0441, ADR-0475, ADR-0500, ADR-0502 |

## Context

This is the first increment of the fourth automation step the owner agreed: outside connections, one
at a time, starting with exchange rates and bank statements.

`erp-core` has declared `erp-core-fx-rate-refresh` (daily at 04:00 UTC) since Phase 1, and it was one
of the nine jobs declined by name because "no rates client exists in this repository". Meanwhile
ADR-0441 made a foreign-currency document on a tenant with a declared functional currency refuse
**409 `exchange_rate_unresolved`** when no `ExchangeRate` covers its date. So every foreign invoice or
bill needed a person to type in a rate first, and an agent working on the books (ADR-0502) had
nothing to read.

Measured before designing:

- The rate a posting reads is the latest `ExchangeRate` with `from_currency_id` = the document's
  currency, `to_currency_id` = the functional currency (`defaults.currency`) and `rate_date` on or
  before the document's date. It does not filter `rate_type` or `source`, so two rows for one pair
  and date are picked between arbitrarily.
- `ExchangeRate.source` has declared an `ecb` member since Phase 1, with nothing writing it.
- The ECB's daily reference-rate document is public, needs no key, and was reachable from the build
  container: about 30 currencies quoted against the euro, dated by the ECB's last business day.
  It does **not** quote AED, SAR or EGP.

## Decision

### One source, read once and shared

`apps/operate-server/src/fx-rates.ts` holds the ECB client:

- `parseEcbDaily` is strict: exactly one dated rate set, a real calendar date, three-letter codes each
  quoted once, positive decimals, and the euro absent. A document breaking any of these is refused
  whole, because a partly read rate table writes some pairs and silently skips others.
- `crossRate` computes units of the functional currency per unit of the foreign one through the euro
  with integer arithmetic, rounded half away from zero at the 10 places `ExchangeRate.rate` stores.
  A cross rate through doubles is off in the last places for about one pair in three. A rate that
  rounds to zero is not written, since a zero rate would convert every amount to nothing.
- `buildEcbRatesSource` reads the document at most once an hour for all tenants, collapses
  concurrent reads into one, does not remember a failure, refuses a redirect and a body over 256 KB,
  and calls a network failure or a 5xx retryable and a 4xx or unreadable document not.
- `--fx-rates-url` overrides the URL. It must be `https`, or plain `http` to a loopback host, because
  a rates document rewritten in transit would set the rate every foreign document posts at.

### The job writes through the gateway

`erp-core-fx-rate-refresh` is served when `--fx-rates-source ecb` is passed, and declined by name
otherwise (`ERP_JOB_SOURCE_ABSENCES`, with the flag as the remedy). Like every job since ADR-0430, it
writes through the gateway's own create handler as `--job-actor-role`, so the grants, the write
guards and the audit row apply, and the audit row names the job run.

For each tenant run:

1. Read the active currencies and the functional currency.
2. With one currency or none, finish with nothing to do. Read no rates.
3. With several currencies and no functional currency, fail `functional_currency_unset`, not
   retryable. Its notice (ADR-0500) tells the administrators to set `defaults.currency`.
4. With a functional currency that has no `Currency` record, fail `functional_currency_unrecorded`.
5. If the ECB does not quote the functional currency, fail `functional_currency_unquoted`: no rate
   into it can be derived.
6. For each other currency, write a `spot` rate dated **the ECB's date**, `source: "ecb"`, unless that
   pair already has any rate for that date. A rate a person typed in for the day therefore wins, and a
   re-run writes nothing twice.
7. A currency the ECB does not quote is listed in the run's output (`unquoted`) and never derived.

The output carries the source, the rate date, the functional currency, the counts and the unquoted
codes.

### The compose turns it on

The compose passes `--fx-rates-source ecb`, beside the worker and the scheduler it needs. It reads one
public document over HTTPS. `deployment-defaults.test.ts` pins the flag together with
`--workflow-workers` and `--schedule-ms`, because without both the flag is inert.

## Verified live

On Postgres 16, compose order, API connecting as `crossengin_app` (no superuser, no `BYPASSRLS`),
against the real ECB document:

- Boot line: `[fx-rates] daily rates from ecb (https://www.ecb.europa.eu/…) into each tenant's
  functional currency, by erp-core-fx-rate-refresh`, and the job listed among the registered
  handlers.
- A tenant with USD, EUR, GBP and AED and no functional currency: the run failed
  `functional_currency_unset` and the administrators got one notice.
- After setting `defaults.currency` to USD: the run recorded `EUR→USD 1.0820000000` and
  `GBP→USD 1.2957307946`, dated 2026-12-11 (the ECB's date, two days before the run), and listed AED
  as unquoted. Both writes have an audit row with actor `system` and reason
  `job:erp-core-fx-rate-refresh run:…`.
- A second run wrote nothing (`already_recorded: 2`).
- A EUR invoice of 100.00 then sent with `booking_rate` 1.0820000000 and posted AR 100.00 EUR and
  revenue 100.00 EUR at 108.20 USD functional, where without the rate it is refused
  `exchange_rate_unresolved`.

## Alternatives

- **A paid rates API (Open Exchange Rates, OANDA, Fixer).** Broader coverage, including AED and SAR,
  but each needs a key, a contract and per-call cost. ECB covers the major currencies with no key.
  The `FxRatesSource` interface is where a second source would plug in.
- **Derive pegged currencies (AED at 3.6725 per USD).** Refused: a peg is a policy statement, not an
  observed rate, and a stale or broken peg would post a wrong figure that balances (ADR-0378).
- **Write closing and average rates too.** Nothing in the posting path reads them, and the lookup
  ignores `rate_type`, so extra rows would only make the pick arbitrary.
- **Replace a manual rate for the same day.** Refused: a person's rate is a decision about which rate
  applies, and overwriting it unattended would change what the next posting uses without anyone
  saying so.

## Consequences

- Foreign invoices and bills in ECB-quoted currencies post without anyone typing a rate. Agents can
  read the rates.
- Currencies the ECB does not quote still need rates entered by hand, and the run says which.
- Because the posting lookup does not filter `rate_type` or `source`, a tenant who enters a
  non-spot rate for a date the ECB also covers has two rows for that date; this increment avoids
  creating that when the manual row is already there, but not when it is entered after the run.

## Open questions

1. A second source for currencies the ECB does not quote, behind the same interface.
2. Whether the posting lookup should prefer `spot`, or a manual rate over an ECB one, when several
   rows share a date.
3. Backfilling: the job records only the latest day. A tenant that starts mid-month has no rates for
   earlier dates; the ECB also publishes a 90-day and a full-history document.
