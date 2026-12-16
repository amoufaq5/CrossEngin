# ADR-0506: Each bank account's cash goes to its own ledger account

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-14 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0423, ADR-0429, ADR-0465, ADR-0504, ADR-0505 |

## Context

ADR-0504 gave `BankAccount` a `ledger_account_id` and nothing read it (its open question 4). Every
settlement posting debited or credited the tenant's one cash account (`finance.cashAccountCode`,
starter chart 1000), so a business with an operating account, a savings account and a EUR account
saw one cash balance in the ledger and could not reconcile any of them against its own statement.

## Decision

**A payment that records a bank statement line posts its cash to that line's bank account's ledger
account, when the bank account names one.** The settlement posting follows payment →
`bank_statement_line_id` → line → `bank_account_id` → bank account → `ledger_account_id`. A payment
that names no line, or a bank account that names no ledger account, posts to the tenant's cash
account exactly as before, so nothing changes for a workspace that has not set one.

The refund reversal mirrors the settlement entry line for line (ADR-0429), so a refunded payment
takes its cash back out of the same account with no further change.

**One predicate decides which accounts can hold a bank's cash**, `cashLedgerAccountUnusable`: an
asset, not archived, postable. A revenue account would make received cash read as income; an archived
one would hold a balance nobody looks at. It is read in two places, so the account a person was
allowed to choose is the account the posting accepts:

- `bankAccountLedgerGuard` refuses a bank account create or update naming such an account,
  `422 bank_account_ledger_unusable`.
- The settlement posting refuses, `409 bank_account_ledger_unusable`, when the account the bank
  account names has since become unusable (archived, made non-postable, retyped). It refuses rather
  than falling back to the default cash account, because the person set that account to keep this
  bank's cash apart and posting it elsewhere would mix it back in unseen. Through the match route the
  payment is left `pending` with the refusal named; once the account is fixed, completing the payment
  posts it.

The same increment turns ADR-0505's bare error for an unpostable fee into a named posting refusal
(`422 payment_fee_invalid`), which is what `paymentFeeGuard` already answers before a payment gets
that far.

The console's bank page says, beside the account picker, whether matched cash goes to the account's
own ledger account or to the default cash account, with a link to set it.

## Verified live

On the compose stack (Postgres 16, `--store pg`, the API as `crossengin_app`), with a ledger account
1015 "Operating USD" (asset):

| Check | Result |
|---|---|
| Bank account pointed at 4000 Sales (revenue) | `422 bank_account_ledger_unusable` |
| Bank account pointed at 1015, line of 120.00 matched exactly | settlement Dr 1015 120.00 / Cr 1100 AR 120.00 |
| Line of 98.00 matched to a 100.00 invoice with a 2.00 fee | Dr 1015 98.00, Dr 6100 bank charges 2.00, Cr 1100 100.00 |
| Bank account with no ledger account, line of 33.00 | Dr 1000 (default cash) 33.00 / Cr 1100 33.00 |
| Refund of the 120.00 payment | reversal Dr 1100 120.00 / Cr 1015 120.00 |
| 1015 archived, line of 75.00 matched | `201`, payment `pending`, `stoppedAt: complete`, refusal `bank_account_ledger_unusable` naming 1015 as archived; no settlement entry |
| 1015 reactivated, the waiting payment completed | `200`; Dr 1015 75.00 / Cr 1100 75.00 |

Not run on `--store pg-columns`. The change adds no column and no table, so that store needs no
upgrade step for it.

## Alternatives

- **`Payment.bank_account_id`**, so a payment recorded by hand could name its bank account too.
  Deferred: a hand payment is recorded before its statement arrives, and there is no route yet that
  matches a statement line to an existing payment (ADR-0504's match always creates one), so the
  field would be a second statement of which account the cash moved through with nothing reconciling
  it against the line's. Taken with that route, they are one decision.
- **Falling back to the default cash account when the bank account's ledger account is unusable.**
  Refused above.
- **Choosing the account by currency** (a EUR payment to a EUR cash account). Refused: two bank
  accounts can share a currency, and the bank account is the fact the line already carries.

## Open questions

1. Payments matched before this change posted to the default cash account and are not moved; a
   workspace that sets its bank accounts' ledger accounts afterwards moves the old balances by
   journal entry.
2. Changing a bank account's ledger account later moves only future postings, and nothing says so on
   the bank account.
3. A payment recorded by hand (no statement line) still posts to the default cash account; see the
   first alternative.
4. Nothing reconciles a bank account's ledger balance against its statement lines' running total.
