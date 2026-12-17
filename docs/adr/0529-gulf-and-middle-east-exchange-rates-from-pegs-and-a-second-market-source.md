# ADR-0529: Gulf and Middle East exchange rates, from pegs and a second market source

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0121, ADR-0367, ADR-0441, ADR-0475, ADR-0500, ADR-0503 |

## Context

ADR-0503 gave the daily rate refresh (`erp-core-fx-rate-refresh`) one source, the European Central
Bank's reference rates. The ECB quotes about thirty currencies against the euro, and none of AED, SAR,
QAR, KWD, BHD, OMR, JOD or EGP is among them. So for a workspace in the Gulf, ADR-0503 did one of two
things:

- **The functional currency is AED or SAR.** The run fails `functional_currency_unquoted` every day,
  so no foreign-currency document can post on a rate this platform recorded. Every rate is typed in
  by hand.
- **The functional currency is quoted (USD, EUR) and the workspace bills in AED, SAR or EGP.** The run
  lists those currencies as `unquoted` and leaves them alone. Each invoice in one of them is refused
  `exchange_rate_unresolved` until somebody enters the day's rate.

Two facts shape the fix.

1. **Six of the eight are pegged to the US dollar** by their central banks: AED 3.6725, SAR 3.75,
   QAR 3.64, BHD 0.376, OMR 0.3845 and JOD 0.709 units per dollar. With a dollar quote from any market
   source, each of these follows by arithmetic. The rate is not a market observation, so a row derived
   this way must say so.
2. **KWD and EGP cannot be pegged.** The Kuwaiti dinar is pegged to an undisclosed basket, so no fixed
   dollar figure exists. The Egyptian pound has floated since 2016 (and again since March 2024). Both
   need a market source that quotes them.

## Decision

### Two market sources behind one seam, plus a peg table

`apps/operate-server/src/fx-rates.ts` keeps ADR-0503's `FxRatesSource` seam (`fetchLatest()` answers
one dated snapshot of quotes against one base) and gains a second source and a peg table.

**`--fx-rates-source openexchangerates`** reads Open Exchange Rates' `latest.json` (base USD, about 170
currencies including all eight above). It is chosen over the alternatives for three reasons:

- **Format stability.** The `latest.json` shape (`timestamp`, `base`, `rates`) has been the same since
  2012 and is documented as a contract. The central banks' own sites were examined and rejected: the
  pages the Saudi Central Bank and the Central Bank of Jordan publish render their figures with
  JavaScript, the UAE, Bahrain and Qatar sites refused or dropped the connection from here, and none
  offers a documented machine-readable feed. Scraping an HTML page is the format instability this
  repository refuses elsewhere.
- **Reliability.** One HTTPS document, one request per hour for the whole deployment (the same hourly
  cache ADR-0503 uses), and an explicit `timestamp` that becomes the rate's date.
- **Licence.** Open Exchange Rates needs an app id, and its terms (including the free plan's limits on
  commercial use and request count) bind the **operator**, not this repository. Nothing ships a key.
  The app id comes from `OPENEXCHANGERATES_APP_ID` in the environment only (argv is readable through
  `ps`, ADR-0301), must be 16 to 64 letters and digits, and is sent as an `Authorization: Token <id>`
  header so it never appears in a URL, a proxy log or an error message. Boot refuses
  `--fx-rates-source openexchangerates` without it.

The parse is as strict as ADR-0503's: the document is refused **whole** for a missing or non-USD base,
a base rate other than exactly 1, a missing or non-positive `timestamp`, a code that is not three
capital letters, a duplicated key (counted in the text, because `JSON.parse` silently keeps the last),
or a rate that is not a positive finite decimal. Rates are read as the exact decimal text the document
carries (a `JSON.parse` reviver reads `context.source`), never through a double, so `3.6725` is
`3.6725`. `--fx-rates-openexchangerates-url` points the source at a mirror or a stand-in and accepts
HTTPS, or HTTP to loopback only, as `--fx-rates-url` does. A 401 or 403 is not retried; a 429 or a 5xx
is.

`--fx-rates-source` is repeatable. The sources are asked in a **fixed** order, `ecb` then
`openexchangerates`, whatever the order on the command line, so precedence never depends on argv.

**`--fx-usd-pegs builtin`** adopts the six-row table `BUILTIN_USD_PEGS`, each row naming its figure as
text, its issuing authority, and the units per dollar. **`--fx-usd-peg CODE=rate`** (repeatable, one
per code) declares a peg or replaces a built-in figure; that is how an operator follows a peg that
changes, without a release. `--fx-usd-peg USD=…`, `KWD=…` and `EGP=…` are refused by name with the
reason (USD is the anchor; KWD is basket-pegged; EGP floats). Pegs need at least one market source,
because a peg turns a dollar quote into a rate and has nothing to turn without one.

### Is a peg table honest?

Yes, on three conditions, all enforced:

- **It is labelled.** A rate derived through a peg is stored with `source: peg` (a new member of
  `ExchangeRate.source`'s enum) and never as a market source.
- **It is traceable.** `ExchangeRate` gains an optional `basis` text field. Every row the refresh
  writes carries the inputs it was computed from, for example
  `peg AED 3.6725 per USD (Central Bank of the UAE); ecb 2026-12-16 per EUR: USD 1.0820` for EUR→AED,
  or `openexchangerates 2026-12-17T10:00:00.000Z per USD: EUR 0.924214, EGP 48.6125` for EUR→EGP.
- **It is checked against the market.** When a market source also quotes a pegged currency, the run's
  output carries `pegDrift`, naming any peg more than 1% from that quote. It does not change what is
  recorded; it tells an operator their table may be stale.

It is **opt-in**, and the shipped compose does not pass it, because the six figures could not be
confirmed against the issuing banks from this environment (below).

### Peg values and citations

| Code | Units per USD | Issuing authority | Page that states it |
|---|---|---|---|
| AED | 3.6725 | Central Bank of the UAE | https://www.centralbank.ae/en/our-operations/monetary-policy/ |
| SAR | 3.75 | Saudi Central Bank (SAMA) | https://www.sama.gov.sa/en-US/Currency/FinExc/Pages/Currency.aspx |
| QAR | 3.64 | Qatar Central Bank | https://www.qcb.gov.qa/en/ |
| BHD | 0.376 | Central Bank of Bahrain | https://www.cbb.gov.bh/monetary-policy/ |
| OMR | 0.3845 | Central Bank of Oman | https://cbo.gov.om/ |
| JOD | 0.709 | Central Bank of Jordan | https://www.cbj.gov.jo/en/Pages/foreignexchangerates |

**None of the six could be confirmed from the issuing bank's own page in this environment, and each
needs confirmation before `--fx-usd-pegs builtin` is relied on.** Attempted from this container on
2026-12-17: the Central Bank of the UAE and the Central Bank of Bahrain answered 403 through the
outbound proxy; the Qatar Central Bank and the Central Bank of Oman dropped the connection; the Saudi
Central Bank's home page answered 200 and its exchange-rate pages render the figure with JavaScript,
so the fetched HTML carries no number; the Central Bank of Jordan likewise. The figures are the
long-standing published pegs (the dirham since 1997, the riyal since 1986, the Qatari riyal since
2001, the Bahraini dinar since 1980, the Omani rial since 1986, the Jordanian dinar since 1995), but
"long-standing" is not a citation. An operator confirms each figure, or declares their own with
`--fx-usd-peg`, before adopting the table.

### Crossing

A pegged currency becomes one more column of a **single** market snapshot: its dollar quote is the
peg times that snapshot's own USD quote. A rate between two currencies is then a cross within that
one snapshot, in the same integer arithmetic ADR-0503 uses (scale 10, half away from zero). Two pegs
against each other cancel the dollar exactly: SAR→AED is 3.6725 / 3.75 = 0.9793333333 whichever
snapshot dates it.

A rate is **never** crossed between two sources. EUR→AED with the euro from the ECB and the dirham
derived from Open Exchange Rates' dollar would mix two observation times and two methods in one
figure, and its basis could not be stated as one snapshot. If neither source can carry a pair alone,
the pair is reported `unquoted`.

### Precedence

**A person's rate, then a market source's, then a peg's.** The order is one total map,
`EXCHANGE_RATE_SOURCE_PRECEDENCE` in `packages/operate-runtime/src/write-effects.ts`:
`manual` 3; `central_bank`, `ecb` and `provider` 2; `peg` 1. A source value it does not know ranks as
`manual`, so an unknown value is never overwritten by the job.

It is read in two places, and they must agree:

- **The job.** For each currency it resolves one rate: every market source natively first, in source
  order (the ECB before Open Exchange Rates), and only then through a peg. It writes that rate only if
  no row of equal or higher rank exists for the pair and date. So a typed-in rate is never replaced or
  joined; a market rate is added beside a peg row of the same date (the counter
  `outranked_lower_source`); a peg row is never written beside a market row; and a second run writes
  nothing.
- **The posting.** `lookupPeriodEndRate` (ADR-0367, ADR-0441) took one row of the latest date with no
  tie rule, so with two rows on one date the choice was arbitrary. It now reads every row of the
  latest date and takes the highest rank, the newest id within a rank. More than 100 rows on one date
  for one pair is refused `409 exchange_rate_ambiguous` rather than decided on a truncated read
  (ADR-0367's rule: a prefix is not the set).

### Failure

Every configured source is read on every run. If any one cannot be read, the run fails
`rates_unavailable` naming that source, and writes nothing: a run that recorded the ECB's rows and
silently skipped the currencies only the other source quotes would read as a complete day. ADR-0500's
notice tells the workspace administrators, and the next run retries.

The functional-currency check now asks the same resolver: an AED workspace with pegs configured is
served, and one without fails `functional_currency_unquoted` with a message naming "no declared peg".

## Alternatives considered

- **A bigger hard-coded table of rates.** Refused: a rate table goes stale silently. A peg table is
  defensible only because a peg is a published policy, labelled, checked against the market and
  replaceable by flag.
- **Scraping the central banks' pages.** Refused on format stability, and three of the six refused
  the connection here anyway.
- **exchangerate.host, Fixer, Currencylayer, a commercial bank feed.** Each needs a key or a contract
  as Open Exchange Rates does; Open Exchange Rates was chosen for its documented, unchanged format and
  dollar base, which makes peg derivation a single multiplication. A second provider fits the same
  seam with one parser and one `FX_RATES_SOURCES` member.
- **Crossing across sources.** Refused above.
- **Pegs on by default.** Refused while the figures are unconfirmed (above).

## Consequences

- `ExchangeRate` gains `basis` (optional text, 500) and `source: peg`. On `--store pg` nothing moves.
  On `--store pg-columns` the new column needs the owner's `column-schema` step once (ADR-0440), as
  any added field does.
- Pinned counts in `operate-runtime`'s OpenAPI tests moved by one field.
- `exchange_rate_ambiguous` is a new refusal code and has a catalog entry in
  `apps/operate-web/lib/refusal-catalog.ts` (the sixteenth workspace rule requires one).
- The job's output gains `sources`, `rateDates`, `bySource`, `functional`, `pegs` and `pegDrift`.

## Verification

- **Unit tests**, with local fakes only and no network: every peg crossed through the ECB, every
  crossing path (EUR→AED 3.9736450000; GBP→AED 4.7585713430; SAR→AED 0.9793333333; AED→SAR
  1.0211027910; QAR→AED 1.0089285714; BHD→AED 9.7672872340; AED→USD 0.2722940776; AED→EGP
  13.2368958475; EGP→AED 0.0755464130; KWD→AED 11.9426233773; EUR→EGP 52.5987487746), market beating
  a peg, the ECB beating the provider, no cross-source crossing, every refusal of the new parser, the
  app id travelling in a header and never the URL, the peg-spec refusals, an AED-functional and an
  EGP-functional workspace end to end in the job, precedence against a manual row and a lower-ranked
  row, a failed source writing nothing, and the posting lookup choosing manual over ECB over peg on
  one date (mutation-checked: removing the rank ordering fails it).
- **Full sweep** `pnpm -r build && pnpm -r typecheck && pnpm -r test`, green.
- **Live**, PG 16 as `crossengin_app` (`NOSUPERUSER NOBYPASSRLS`), the real server with
  `--workflow-workers`, both sources pointed at a local fake on loopback, and the real job claimed by
  the worker. 20 checks, 0 failed:
  - An AED workspace (one manual QAR row entered first) recorded USD 3.6725000000, EUR 3.9736450000,
    SAR 0.9793333333 (dated by the ECB) and EGP 0.0755464130 (dated by the provider), each
    `source: peg` with its basis; the manual QAR row was left alone and alone for its date.
  - An EGP workspace recorded EUR 52.5987487746 and USD 48.6125000000 from the provider and AED
    13.2368958475 through the peg.
  - A second run wrote nothing; each written row has an audit row by the job's system actor.
  - A SAR invoice on the AED workspace sent with booking rate 0.9793333333 and posted 100.00 SAR as
    97.93 AED on both journal lines.
  - The app id appeared only in the request header; each source was read once across two workspaces
    and three runs.
  - With the provider now quoting AED as 3.6729, a third run added three provider rows beside the peg
    rows (`outranked_lower_source: 2`), a USD invoice then posted at 3.6729000000, and a further run
    wrote no peg row.
  - Without `OPENEXCHANGERATES_APP_ID`, boot refused naming the variable.

## Open questions

1. **The six peg figures are unconfirmed** against the issuing banks from this environment; an
   operator must confirm them, or declare their own, before adopting `--fx-usd-pegs builtin`.
2. **KWD, BHD, OMR and JOD have three minor units**, and `currencyPrecisionGuard` (ADR-0441) refuses a
   currency declaring three decimal places, because every money column is scale 2. Their rates now
   resolve; amounts in them still cannot be held exactly.
3. **`rate_type` is still not read by the posting lookup**, so a `spot` and an `average` row on one
   date are ranked by source alone.
4. **No backfill.** Each run records the latest published day only.
5. **The drift tolerance is fixed at 1%** and only reported, never acted on.
6. **Open Exchange Rates' free plan** limits requests and commercial use; whether a deployment's plan
   covers its use is the operator's to check.
7. **Cross-source crossing** is refused, so a pair needing the euro from one source and the dirham's
   dollar from the other is reported `unquoted` even when both are configured.
