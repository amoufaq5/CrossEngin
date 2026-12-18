# ADR-0537: Past exchange rates are backfilled from the ECB's history

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0430 (the system writer), ADR-0466 (a maintenance subcommand writing through the gateway), ADR-0503 (daily ECB rates), ADR-0529 (pegs and a second market source) |

## Context

ADR-0503's `erp-core-fx-rate-refresh` records the ECB's **latest** day only, and its open questions
named the gap: nothing backfills earlier dates. A deployment that turns `--fx-rates-source ecb` on
today has no rate for any day before it, so every foreign-currency document dated last month is
refused `409 exchange_rate_unresolved` until somebody types the rates in by hand — reproduced live
below on a EUR invoice dated 2026-11-20.

The ECB publishes the same reference rates for every TARGET working day since 4 January 1999, in the
same Cube format, as two documents: `eurofxref-hist-90d.xml` (the last ninety calendar days; on
2026-12-17 its first date was 2026-09-21) and `eurofxref-hist.xml` (8,249,798 bytes and 7,160 days on
2026-12-17).

## Decision

1. **A maintenance subcommand, not a job.** `operate-server fx-backfill --pack|--manifest
   --store pg|pg-columns --tenant <uuid>|--all-tenants --from --to [--plan]`, run as the serving role.
   A backfill is a one-off act over a chosen range, and a scheduled job would re-read megabytes of
   history to rediscover that nothing is missing.

2. **Exactly the daily job's rows.** `fxRateRefresh` was split into `fxRateTargets` (which pairs a
   tenant has: each active currency into `defaults.currency`) and `recordFxRates` (each figure, the
   precedence decision and the write), and both the job and the backfill call them. For each ECB date
   in the range the backfill hands `recordFxRates` a one-day snapshot, so a backfilled row is the row
   the job would have written that day: `spot`, dated the ECB's date, `source: ecb`, its quotes in
   `basis`. Weekends and TARGET holidays have no ECB date and get no row; a posting on such a day
   already takes the latest rate on or before it.

3. **The job's precedence, so it is idempotent.** A date already holding a rate of equal or higher
   rank (manual > market > peg) is left alone: a typed-in rate is never overwritten, and a re-run
   writes nothing twice.

4. **Through the gateway, audited.** Every write is dispatched through the create handler a request
   is served by, through ADR-0430's system writer with a new maintenance origin
   `fx_rate_backfill`, as `--job-actor-role` (default `erp_admin`), with one `meta.audit_log` row in
   the write's own transaction reading `maintenance:fx_rate_backfill run:<id>`. Each tenant's
   lifecycle state is read first; a tenant that may not be written is refused by name.

5. **Strict, whole-document parsing, read first.** `parseEcbHistory` refuses the document on any
   `<Cube` it cannot place (envelope, dated set or rate), a rate before the first date, a malformed
   or impossible date, a duplicated day, an empty set, or a rate that is not a positive decimal. The
   history is read **before** anything else, so a half-read history can never write some days and
   skip others. The ninety-day document is used for a range starting within 80 days, the full one
   otherwise, and a range the chosen document does not reach is refused `history_does_not_reach`
   naming the URL that would — never silently shortened. Reads are bounded (64 MB) and the URL must
   be https or loopback http.

6. **Pegs: opt-in, and applied as declared today.** The ECB quotes no Gulf currency, so without a
   peg AED, SAR and the others are listed as unquoted, exactly as the daily job lists them. The same
   `--fx-usd-pegs builtin` and `--fx-usd-peg CODE=rate` flags apply a peg through **each day's** ECB
   dollar rate. A peg is a declaration about the present, and the backfill has no record of a past
   peg, so the help text says to pass one only for a range over which that peg held. It is opt-in
   for the same reason ADR-0529's are: a peg is a figure an operator vouches for, not a market quote.

7. **ECB only.** Open Exchange Rates' historical endpoint is a different, plan-dependent API and is
   not read; KWD and EGP history is entered by hand or recorded going forward by the daily job.

8. **Two refusals per tenant that protect where the rows land.** A tenant serving its own activated
   manifest is refused (`tenant_manifest_unsupported`), because writing through the deployment's
   compiled gateway would apply the wrong manifest's grants and guards to its rows. On
   `--store pg-columns` a company holding an active or lapsed industry pack is refused
   (`tenant_industry_pack_unsupported`), because its records live in its own schema (ADR-0523) and a
   rate written to the boot schema is one its postings never read.

## Alternatives

- **Run the daily job with a date parameter.** Refused: the job's input is one snapshot and its
  schedule is daily; a parameter would make the scheduled job's own arguments a backfill surface.
- **Insert rates by SQL.** Refused: it skips the grants, the guards and the audit row, and gives no
  precedence decision, so it could overwrite or duplicate a typed-in rate.
- **Derive past pegs automatically.** Refused for decision 6's reason: nothing records when a peg
  held, and a silent derivation would assert a rate nobody vouched for.

## Consequences

- An operator can make a newly-enabled deployment post its back-dated foreign documents by running
  one command; `deploy/README.md` gains *Rates for past dates* with a `--plan` example.
- The full history is ~8 MB; a backfill over many tenants reads it once.
- `recordFxRates`' refused-write label now names the date as well as the pair.

## Verification

Offline: `fx-backfill.test.ts` (32 tests — history parsing and eight refusal shapes, fetch over
loopback and the https refusal, twelve argument refusals, document choice, range selection, the
cross rates `EUR→USD 1.0711000000` and `GBP→USD 1.2774305887`, manual and peg precedence, an AED
peg `0.2722940776`, plan mode, the report and exit code), `fx-rates.test.ts` (26) and
`erp-job-handlers.test.ts` (54) after the split.

Live on PG 16, the API and the subcommand as `crossengin_app` (`NOSUPERUSER NOBYPASSRLS`, owning
nothing), against the **real** ECB documents served over loopback (the ninety-day document: 64 days;
the full history: 7,160 days, parsed in 413 ms):

- `--store pg`: a EUR invoice dated 2026-11-20 was refused `409 exchange_rate_unresolved`; a
  `--plan` over 2026-11-16..22 reported 9 to record and 1 already recorded (a manual GBP rate),
  AED unquoted; the real run recorded 9; a re-run recorded 0; with `--fx-usd-pegs builtin` 5 AED peg
  rows were added; the manual row was untouched; 14 `meta.audit_log` rows read
  `maintenance:fx_rate_backfill run:<id>`. The same invoice then sent with **200**, posting 100.000
  EUR at 109.900 USD (`fx_rate` 1.0990000000, the ECB's 2026-11-20 figure).
- A range the ninety-day document does not reach: `history_does_not_reach`, exit 1, naming the full
  history's URL. One rate rewritten as `1,0711`: `history_unavailable`, exit 1, nothing written.
  A suspended tenant: `tenant_not_writable`, exit 1.
- `--store pg-columns` after `column-schema --grant-to crossengin_app`: 4 rates recorded for two
  dates, a re-run 0.

## Open questions

1. A record of when a peg held, so a backfill could apply a past peg rather than today's.
2. History for KWD and EGP from a second source.
3. A tenant serving its own manifest, or a pack company on `pg-columns`, is refused rather than
   served through its own gateway; ADR-0523's open question about jobs per company is the same gap.

## For CLAUDE.md

**Past exchange rates are backfilled from the ECB's history (ADR-0537).**
`operate-server fx-backfill --store pg|pg-columns --tenant <uuid>|--all-tenants --from --to [--plan]`
reads the ECB's history document (ninety-day within 80 days, full history otherwise; refused whole on
one unreadable line, and refused `history_does_not_reach` rather than shortened) and writes, per ECB
date, exactly the daily job's rows: `fxRateTargets` + `recordFxRates` are shared with the job, every
write goes through the create handler as `--job-actor-role` with an audit row
`maintenance:fx_rate_backfill run:<id>`, and manual > market > peg precedence makes it idempotent.
Pegs are opt-in and applied per date as declared today; Open Exchange Rates history is not read. A
tenant with its own manifest, or a pack company on `pg-columns`, is refused by name.
