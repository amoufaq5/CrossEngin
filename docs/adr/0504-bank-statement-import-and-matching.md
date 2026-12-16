# ADR-0504: Bank statement import and matching

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-13 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0367, ADR-0391, ADR-0421, ADR-0423, ADR-0428, ADR-0468, ADR-0497, ADR-0501, ADR-0502, ADR-0503 |

## Context

This is the second increment of the fourth automation step: outside connections, one at a time,
starting with exchange rates (ADR-0503) and bank statements.

Before this change, `erp-core` had no record of the money a bank says moved. `Payment` carried a free-text
`bank_reference` and nothing else, and `erp-core-bank-statement-import` was one of the jobs declined
by name because "no banking client exists in this repository". So reconciliation was a person comparing
a PDF with the invoice list by eye, and an agent (ADR-0502) had no bank lines to read.

A live bank feed (Plaid, Open Banking, a bank's own API) needs a client, credentials per tenant and
an aggregator contract that do not exist here. Every bank, however, exports a statement file in one
of three formats: ISO 20022 CAMT.053, SWIFT MT940, or a CSV. A file import therefore reaches every
bank today and leaves the feed for later.

## Decision

### Records

- `BankAccount`: name (unique), currency, `account_identifier` (classified
  `commercial_sensitive`), an optional `ledger_account_id`, `is_active`.
- `BankStatementLine`: `bank_account_id`, `external_id` (unique per account), `booking_date`,
  `value_date`, a **signed** `amount` (positive is money in), `currency`, `description`,
  `counterparty` (classified `pii`), `reference`.
- `Payment.bank_statement_line_id`: a unique reference. A line is recorded by at most one payment.

Grants follow the finance pattern. Finance readers list and read. `erp_admin`, `ap_clerk` and
`erp_accountant` create lines (the payment writers). Only `erp_admin` updates or deletes them.

### Parsing (`apps/operate-server/src/bank-statements.ts`)

Parsing is strict. **One unreadable line refuses the whole file**
(422 `bank_statement_unreadable`, naming the line), because a misread date or amount posts money on
the wrong day or in the wrong amount with nothing to say so.
- CAMT.053 imports `BOOK` entries only. Pending entries are counted and left out.
- MT940 handles the `RC`/`RD` reversal marks and statement lines that cross a year boundary.
- CSV needs a header row naming a date column (`YYYY-MM-DD`) and either an amount column or a
  credit/debit pair. A day-first or month-first date is refused rather than guessed.
- Each file is capped at 5 MB and 5,000 lines.

A line's id is the bank's own reference when the file carries one. Otherwise it is a fingerprint of
the line's content (`fp:<sha256>:<ordinal>`), so importing the same file again writes nothing.
Identical lines within one file are kept apart by the ordinal.

### Routes (`apps/operate-server/src/bank-statement-routes.ts`)

All four routes dispatch **as the caller** through the gateway's own handlers (ADR-0502's dispatcher).
An import is that person's `bankStatementLine.create` per line, and a match is their `payment.create`
followed by `submit` and `complete`. So RBAC, the write mask, the guards, segregation of duties and
the write audit (ADR-0428) are exactly those of the same act done by hand.

- `POST /v1/bank-statements/import` takes `{bankAccountId, format, content, dryRun}`. It refuses
  an inactive or unknown account (`bank_account_unknown`), a file naming another account
  (`bank_account_mismatch`) and a file in another currency (`bank_statement_currency_mismatch`). A
  dry run writes nothing. Lines the account already holds are skipped by reading the file's
  booking-date range first, and the unique index answers a race. If the caller may not create
  lines, they get their own 403 before anything is written.
- `GET /v1/bank-statements/reconciliation?bankAccountId=&status=all|matched|unmatched` lists lines
  with the payment that records each one, if any.
- `GET /v1/bank-statements/lines/{id}/candidates` lists open invoices (for money in) or bills (for
  money out), in the line's currency, whose outstanding amount **equals** the line's amount. The
  outstanding amount is total, minus withholding, minus completed payments in the same direction
  (ADR-0466, ADR-0468). Candidates whose number appears in the line's reference rank first.
- `POST /v1/bank-statements/lines/{id}/match` takes `{documentType, documentId}`. A line that
  already has a payment is 409 `bank_line_already_matched`. A document whose outstanding amount
  differs is 422 `bank_match_amount_differs`. On success the payment is created, submitted and
  completed. If a later step is refused, the answer says where it stopped and what refused it.

Only an exact match is offered. A part payment is recorded by hand from the payment screen; the
console says so.

### Guards (`packages/operate-runtime/src/bank-line-match.ts`)

The routes are a convenience, so the rule lives in the write path:
- `bankLineMatchGuard` holds any payment that names a line to that line's money. The amount must
  equal the line's amount without its sign, the currency must match, and the direction must follow
  the sign. Otherwise it answers 422 `bank_line_mismatch` (or `bank_line_unknown`). It runs on a
  create and on any update that changes the line, the amount, the currency or the direction.
- `bankStatementLineFixedGuard` refuses changing an imported line's account, id, dates, amount or
  currency (409 `bank_line_fixed`). A line is what the bank said.

Both guards are wired only when the manifest declares both entities and the field
(`bankLineMatchWired`).

### Agents and jobs

None of the four routes is an entity route, so the autonomy rule (ADR-0501) refuses them to an agent.
An agent reconciles by reading lines and filing `payment.create` requests that name a line; a person
approves them, and the guard holds each request to the line's money. `erp-core-bank-statement-import`
stays declined, now with a reason that points at the import route.

### Console

`/bank`, linked in the sidebar when the viewer may list bank statement lines. It offers:
- an account picker;
- a file picker that guesses the format from the file;
- a preview, then an import;
- a list filtered by To match / Matched / All;
- **Find match** and **Record payment** on each unmatched line.

## Verified live

On PG 16, in compose order, with the API connecting as `crossengin_app` on `--store pg`. Output is in
`live-0504.txt`; the console run used Playwright.

| Arm | Result |
|---|---|
| sales_rep imports | 403 `forbidden`, nothing written |
| CAMT for another IBAN / day-first CSV | 422 `bank_account_mismatch` / `bank_statement_unreadable` |
| dry run | 3 lines read, no rows written |
| import, then the same file again | `imported=3`, then `imported=0 alreadyImported=3`; 3 `bankStatementLine.create` audit rows |
| candidates for +250.00 | the one invoice owing 250.00, reference matched |
| match +250.00 | 201: payment `completed`, invoice `paid`, settlement Dr cash 250.00 / Cr AR 250.00 |
| match it again | 409 `bank_line_already_matched` |
| match a line to an invoice owing a different amount | 422 `bank_match_amount_differs` |
| hand payment naming the -80.50 line: 10.00 outbound / 80.50 inbound / 80.50 outbound | 422 `bank_line_mismatch` / 422 `bank_line_mismatch` / 201 |
| a second payment naming that line | 409 `unique_violation` |
| PATCH an imported line's amount | 409 `bank_line_fixed` |
| console `/bank` as erp_admin | link shown; preview reads 2 lines; import adds 2; no-candidate sentence shown; no failed API call |
| console as sales_rep | no Bank statements link |

## Also fixed

The full sweep was red on seven pinned counts, and five of them **predate this increment**. ADR-0501
and ADR-0502 added `meta.agents`, `meta.agent_proposals` and `meta.agent_runs` without updating:
- `tenant-lifecycle-pg`'s erasure counts (117 → 120 tenant-scoped tables, 99 → 102 and 101 → 104
  examined);
- `kernel-pg`'s admission census (53 → 56 instant ranges, plus 22 agent-table checks the test now
  names explicitly).

Those increments ran package-level tests and not the full sweep, which is the lesson. The other two
pins are this increment's: 139 views and 55 sensitive fields across the seven packs.

## Open questions

1. **No live bank feed.** The job stays declined until a client and per-tenant credentials exist.
   An aggregator choice (and its data-processing terms) is an owner decision.
2. **Only exact matches.** A part payment, a fee netted out of a transfer or one line settling
   several invoices is recorded by hand. Proposing a split is the next step and could be an agent's job.
3. **A second payment naming a matched line answers the generic `unique_violation`**, not a named
   refusal. The guard could check first and answer `bank_line_already_matched`.
4. **`BankAccount.ledger_account_id` is not read.** The settlement still posts to the tenant's
   configured cash account, so two bank accounts share one GL cash account.
5. **Not verified live on `--store pg-columns`.** The compose has no step that creates the new tables
   there, so an upgrade runs `column-schema` once as the owner (deploy/README.md says how), and only
   unit tests cover that store. On `--store pg`, `document-indexes` built both new unique indexes on
   the live run (35 declared, 35 enforced).
6. **Matching a negative line to an invoice is reported as an amount difference**, which is true
   but not the most useful sentence. The direction check runs after the amount check.
