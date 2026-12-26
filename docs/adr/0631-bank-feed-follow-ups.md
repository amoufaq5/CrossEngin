# ADR-0631: A failed bank-feed revocation is retried, Plaid reads per account, interim balances keep the latest reading, and Yapily's reconfirm date is its own fact

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | CrossEngin maintainers |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0616, ADR-0619, ADR-0624, ADR-0500, ADR-0599 |

## Context

ADR-0616 and ADR-0619 left five bank-feed questions open, and ADR-0624 left one console gap.

1. **A failed revocation was never asked again.** ADR-0619 made disconnect ask the provider to end the
   consent, and then forget the credentials whatever the provider answered. When the provider was down
   (a 503, a timeout), the consent stayed live at the bank until it expired, the company was told so
   once in the connection's reason, and nothing else happened. A company whose provider had a bad
   minute was left to revoke at its bank by hand, without being reminded.
2. **Plaid's cursor covered the whole item** (ADR-0616 open question 4). `/transactions/sync` was called
   once per link with the item's cursor, and the response was filtered to the link's account. With two
   links on one item, each link moved the shared stream on for the other: whatever one link's call
   consumed was gone for the other link. Adding a link to an item that already had one started the new
   link part-way through the stream, so it skipped the earlier transactions.
3. **Only the first interim reading of a UTC day was kept.** ADR-0619 recorded interim balances
   (`interim_booked`, `interim_available`) keyed by provider, type and day, and created the row once. A
   sync later that day that read a different balance was dropped as a duplicate, so the bank page
   showed the morning's balance all day.
4. **Yapily's expiry was the earlier of two different dates.** Yapily states `expiresAt` (the consent
   ends) and `reconfirmBy` (the person must reconfirm with the bank, under the 90-day rule). ADR-0619
   stored whichever came first as `consent_expires_at`. Passing the expiry marks the connection as
   needing a new consent, so the console asked people to reconnect when only a reconfirmation was due,
   and a consent past `reconfirmBy` but not yet expired read as expired.
5. **The ledger-reconciliation statement picker read one page.** ADR-0624 paged the statement list,
   but the picker on the bank page loaded only the first page, so older statements could not be chosen.

Plaid's documentation for `/transactions/sync` describes `options.account_id`: a separate stream and
cursor per account, starting from a null cursor, with `INVALID_ACCOUNT_ID` when the account is not
on the item. That is what item 2 is built on.

## Decision

**1. A revocation that failed for a reason a retry could clear is retried, then the company is told.**

- `meta.bank_feed_connections` gains `revocation_status` (`pending`, `given_up`, `abandoned`; NULL when
  nothing is owed), `revocation_attempts`, `revocation_next_at` and `revocation_last_error`.
- On disconnect, a failure classed `retryable` (a provider outage, an unexpected error, or the provider
  not configured here now) keeps the credentials sealed under their own field, `revoking`, and marks the
  revocation `pending`. The active credentials are forgotten, the links stop and nothing more is read,
  exactly as before. The `revoking` credentials are used for the revocation call and for nothing else.
- The bank-feed job's scheduled run retries every due revocation of the company. Each is taken with a
  conditional claim (`UPDATE … WHERE revocation_status = 'pending' AND revocation_next_at <= now()`,
  pushing `revocation_next_at` out by a ten-minute lease), so two runs never call the provider twice
  for one connection. A webhook-driven run and "Sync now" do not retry.
- Waits double from 60 minutes to a cap of 24 hours. Eight attempts in all, the one at disconnect
  included.
- A revocation that ends (the provider confirms it, or reports the consent already gone) forgets the
  credentials and clears the status. One whose last attempt fails, or that fails for a reason a retry
  would meet again (the provider refused the request, the credentials do not open, the provider no
  longer documents a revocation call), is `given_up`: the credentials are forgotten and the tenant's
  administrators get one ADR-0500 notice, `revocation_failed`, telling them to revoke the access in
  their bank's online banking. English and Arabic copy.
- `POST /v1/bank-feeds/connections/{id}/stop-revocation` stops the retries and forgets the credentials
  (`abandoned`), for a person who would rather revoke at the bank now. This keeps ADR-0619's promise that
  a disconnect stops this deployment holding the credentials, on request.
- Every write that ends or advances a retry is conditional on the revocation still being `pending`, so
  an attempt that finishes after a person stopped it does not reopen it, and a token the provider
  rotated during the attempt is saved only while it is still pending.
- Disconnecting a connection that is already disconnected changes nothing, so it cannot cancel a retry.

The rule is that a retry is owed only where a later attempt could plausibly succeed, and that holding a
credential is justified only by a call still owed with it.

**2. Plaid keeps a cursor per account.** Each link calls `/transactions/sync` with
`options.account_id` set to its own account and keeps that account's cursor, stored as
`plaid-account-v1:<cursor>`. A link's state without that prefix is an item-wide cursor written before
this change: it is set aside and the account's stream starts from a null cursor, as Plaid requires when
moving from the item stream. That first sync replays the account's history, and the lines already
recorded are skipped by their `external_id`, so nothing is recorded twice. `INVALID_ACCOUNT_ID` is a
refusal (`plaid_account_not_in_item`), not a retry. The account filter on the response is kept as a
backstop.

**3. The latest interim reading of the day is kept.** An interim reading describes the balance now, so
the latest one is the true one; a closing balance is what a statement stated and stays as first written.
A sync that reads a different interim balance for a row it already holds updates that row's
`closing_balance`, and reports it as `balancesRefreshed`. `bankStatementGuard` allows exactly that edit:
only `closing_balance`, only on a row whose type is interim, and only when the type stays the same. Its
date, its type and everything else stay fixed, and a closing balance stays fully fixed. Interim readings
are kept out of the statement chain and out of the ledger reconciliation (ADR-0619), so refreshing one
changes no reconciliation result. The update goes through the gateway as the job actor; a deployment
whose job actor cannot update `BankStatementBalance` keeps the first reading and reports the refusal as
`balanceRefused`.

**4. Yapily's reconfirm date is stored apart from its expiry.** `meta.bank_feed_connections` gains
`consent_reconfirm_by`. Yapily's provider returns both instants, as stated, on connect and on every sync
that reads the consent (a missing instant is stated as null, so a cleared date clears the column).
Passing `consent_expires_at` still means the consent has ended; passing `consent_reconfirm_by` sets
`needsReconfirm` on the connection view and does not stop the sync. The console shows "Reconfirm with
the bank by …", or that the date has passed, and offers Reconnect.

**5. The statement picker pages.** The ledger-reconciliation picker keeps the statement list's cursor
and shows "Show older statements" while there is one, adding each page to the list without duplicates.
English and Arabic strings.

## Alternatives considered

- **Keep the credentials and retry forever.**
  - **Pros:** a long outage still ends with the consent revoked.
  - **Cons:** the deployment holds a live credential for a feed a person asked to disconnect, with no end.
  - **Why not:** after a day of doubling waits the provider is not coming back for this call; the bank is
    the reliable place to revoke, so the company is told to do it there.
- **Retry inside the disconnect request.**
  - **Pros:** no stored state.
  - **Cons:** a person waits on a provider that is down, and an outage longer than the request is not covered.
  - **Why not:** the retry belongs on the schedule that already runs the feed.
- **Keep the first interim reading and add a second row per reading.**
  - **Pros:** no edit to a stored balance.
  - **Cons:** many rows a day per account, all but one stale, and a unique key that would need a time in it.
  - **Why not:** the page needs today's balance, and the history of intraday readings is not asked for.
- **Plaid: keep the item cursor and replay per link.**
  - **Pros:** no change to the stored state.
  - **Cons:** links still consume each other's stream.
  - **Why not:** Plaid documents per-account streams for exactly this.
- **Yapily: keep one date and label it.**
  - **Why not:** the two dates have different consequences (reconfirm keeps reading, expiry stops), so a
    single column cannot carry both.

## Consequences

- **Positive:** a provider outage at disconnect no longer leaves a consent live without anyone being
  asked again or told; two Plaid links on one item no longer skip each other's transactions; the bank
  page shows the current interim balance; a reconfirmation is no longer shown as an expiry.
- **Negative:** a disconnected connection may hold credentials for up to about four days, for the
  revocation call only, unless a person stops the retries. A Plaid link upgraded from an item cursor
  replays its account's history once (deduplicated). A stored interim balance can now change.

## Implementation notes

- Catalog: five nullable or defaulted columns on `meta.bank_feed_connections`, no new table, no policy
  change. The added columns carry no data on an existing row, so `apply` adds them on a populated table.
- Code: `bank-feed-model.ts` (statuses, limits, `FeedConsentState`), `bank-feed-store.ts`
  (`claimRevocation`, the conditional patch), `bank-feed-service.ts` (retry, stop, consent state,
  interim refresh), `bank-feed-plaid.ts`, `bank-feed-yapily.ts`, `bank-feed-routes.ts`,
  `automation-notices.ts` and `builtin-notice-content.ts` (the notice), `erp-job-handlers.ts` (run
  output counts), `operate-runtime/src/bank-line-match.ts` (the guard), and the console's bank-feeds
  page, ledger reconciliation component and catalogs.
- Workspace rules: `revocation_status` declares its domain (`BANK_FEED_REVOCATION_STATUSES`), and the
  admission census lists `revocation_last_error` as a length check.

## Verification

- Tests: `operate-server` full suite 9,225 of 9,226 passed (the one failure, `http-listener.test.ts`'s
  drain test answering `fetch failed`, ran while the live API was up and passes alone, 14 of 14), and
  its bank-feed files 84 of 84 after the review fix; `operate-runtime` 2,569, `kernel` 1,031, `kernel-pg` 973, `testing` 840, `tenant-lifecycle-pg` 631,
  `operate-web` 5,699; typecheck clean for each.
- Live, on PostgreSQL 16 in compose order (`crossengin apply` 1,156 statements, the app role, document
  indexes), the API connecting as `crossengin_app`, against a local TrueLayer stand-in:
  - Interim refresh: a sync recorded two interim readings; the stand-in's current balance was changed to
    150.75 and the next sync reported `balancesRefreshed: 1` and the row held `150.750`; a further sync
    refreshed nothing.
  - Retry to success: disconnect with the stand-in's revocation answering 503 left the connection
    `disabled`, `pending`, one attempt, next attempt an hour out, active lookup cleared. With the next
    attempt made due and the stand-in answering 204, a scheduled run of `erp-core-bank-statement-import`
    reported `bank_feed_revocations_retried: 1, completed: 1`; the row read "the provider confirmed the
    revocation on attempt 2" with the status cleared.
  - Given up: a second connection at seven attempts, due, with 503: the run reported
    `given_up: 1`, the row read `given_up`, 8 attempts, and one in-app notice
    `truelayer:revocation_failed:<id>` reached the administrator's inbox with the "revoke with your bank"
    copy.
  - Stopped: a third connection, pending, then `stop-revocation`: `abandoned`, and the run did not call
    the provider for it (the stand-in counted five revocation calls in all, as expected).
  - No credential or token value appeared in the API log.
- Not verified: any real provider (TrueLayer, Plaid, Yapily); Plaid and Yapily were checked against
  stand-ins in unit tests only; the console pages were type-checked and unit-tested, not driven in a
  browser; `--store pg-columns` was not run.

## Open questions

- A Yapily connection stored before this change holds `reconfirmBy` in `consent_expires_at` when that
  date came first. Its next sync restores both dates, but one whose stored date has already passed reads
  as expired and stops syncing until the person reconnects.
- The retry runs on the bank-feed job's schedule (hourly), so a due attempt can wait up to an hour past
  its time.
- A retry is not attempted when the company's runs are refused for its tenant state (suspended and the
  like); the attempt waits until runs resume.
- Within one sync, an interim reading recorded on one page and read again with a different figure on a
  later page of the same sync is refreshed on the next sync, not on that one.
