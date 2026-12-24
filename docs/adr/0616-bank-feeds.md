# ADR-0616: Bank statement lines arrive from bank feeds and SFTP drops, not only from uploaded files

| | |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Deciders** | CrossEngin maintainers |
| **Supersedes** | — |
| **Superseded by** | — |
| **Related** | ADR-0301, ADR-0500, ADR-0504, ADR-0505, ADR-0541, ADR-0548, ADR-0594, ADR-0430 |

## Context

ADR-0504 made bank reconciliation work from a statement file a person exports from their bank and
uploads (CAMT.053, MT940 or CSV). That ADR's own first open question was a live feed: without one,
a company reconciles only as often as somebody remembers to download and upload a file, and every
upload is a chance to pick the wrong account or the wrong period.

Nothing in the workspace talked to a bank or an open-banking aggregator. The customers this ERP is
sold to are in the Gulf, the UK and Europe, and the US, and no single provider covers them: Lean
covers Saudi Arabia and the UAE, TrueLayer, Yapily and Tink cover the UK and Europe, and Plaid the
US. Many companies, and most banks for corporate accounts, instead drop statement files on an SFTP
server on a schedule.

## Decision

A bank-feed connector behind `--bank-feeds` (off by default, and **not** on the shipped compose).
Every source writes statement lines through the same system writer the file import uses, so a feed
line is an ordinary `BankStatementLine` that the existing match suggestions, splits and
reconciliation (ADR-0504 – ADR-0515, ADR-0594) already understand. No matching or reconciliation
code was changed.

### One provider interface

`BankFeedProvider` (`apps/operate-server/src/bank-feed-model.ts`) is the whole contract:

- `start` begins a consent and answers what the browser must do (`redirect`, `lean_sdk`,
  `plaid_link`, or `none` for a source that needs no consent);
- `complete` finishes it from what the browser brought back;
- `accounts` lists what the consent reaches, with currency and any IBAN, account number or mask;
- `sync` returns one page of **booked** transactions and closing balances since a cursor, plus any
  removed or modified transaction ids the provider reports, and the consent's expiry when it knows it.

Errors are one class, `BankFeedError`, with three kinds: `retryable` (recorded, the link stays
active, the next run tries again), `consent_ended` (the connection and every link on it stop, and
the bank-feed administrators get one notice), and `rejected` (recorded, nothing stops).

Credentials pass through a `CredentialHolder`, and a provider that rotates a credential calls
`replace` the moment it does, which writes it sealed before the rotated value is used. That matters
for TrueLayer, which rotates the refresh token on every refresh: a rotation lost between two calls
is a spent token and an ended consent.

### Six sources

| Source | Consent | Account identity | Cursor | Webhooks |
|---|---|---|---|---|
| Lean (Saudi Arabia, UAE) | Lean Link SDK; customer created server-side | IBAN | booking date, 3-day overlap | `lean-signature: sha512=` HMAC-SHA512, verified |
| TrueLayer | OAuth auth link, `offline_access` | IBAN or account number | booking date, 3-day overlap | none signed for the Data API: schedule only |
| Yapily | account-authorisation request with callback | IBAN or account number | booking date, 3-day overlap, paginated | private beta, no documented signature: schedule only |
| Plaid | Link token → Plaid Link → public token exchange | mask (last digits) | `/transactions/sync` cursor | `Plaid-Verification` ES256 JWT, body SHA-256, 5-minute age, verified |
| Tink | Tink Link continuous access | IBAN | booking date, 3-day overlap, `pageToken` | `X-Tink-Signature` HMAC-SHA256 over `t.body`, verified |
| SFTP drop | none; the settings are the source | none (the file's currency) | files remembered by name, size, mtime | none: schedule only |

A transaction's provider id becomes `external_id`, prefixed per provider (`lean:`, `tl:`, `yap:`,
`plaid:`, `tink:`). TrueLayer's volatile `transaction_id` is not used; its
`normalised_provider_transaction_id` (else `provider_transaction_id`) is. An SFTP line keeps the
file's own bank reference with no prefix, exactly as a hand upload of that file would, so a file
imported by hand and later picked up by SFTP is not written twice. Pending transactions are skipped
everywhere. A Plaid `removed` or `modified` transaction is **reported** in the sync result and never
deleted or changed, because a matched line may already have settled an invoice.

A first sync reads 90 days back; later ones read from the cursor with a 3-day overlap, and the
existing line's `external_id` makes the overlap write nothing. The cursor moves only after its page
is written, and does not move at all when every line on the page was refused for one shared reason,
so a permissions problem is not skipped past.

### Secrets and sealing

Provider client ids and secrets come from the environment only (ADR-0301): `LEAN_CLIENT_ID`,
`LEAN_CLIENT_SECRET`, `LEAN_WEBHOOK_SECRET`; `TRUELAYER_CLIENT_ID`, `TRUELAYER_CLIENT_SECRET`;
`YAPILY_APPLICATION_KEY`, `YAPILY_APPLICATION_SECRET`; `PLAID_CLIENT_ID`, `PLAID_SECRET`;
`TINK_CLIENT_ID`, `TINK_CLIENT_SECRET`, `TINK_WEBHOOK_SECRET`. A provider is offered only when its
variables are all set. Each has `*_API_URL` (and `*_AUTH_URL` where the provider has one) to point it
elsewhere, accepted only over https or loopback http, plus `*_ENVIRONMENT` (sandbox or production).

What a company's connection holds (tokens, Lean customer id, the Plaid access token, SFTP password
or private key) is sealed with AES-256-GCM under a key derived from one environment-only master
secret, `BANK_FEED_SECRET`, per tenant (HKDF, salt = tenant id), with the tenant, connection and
field in the additional data. `--bank-feeds` with `BANK_FEED_SECRET` absent or weaker than 32 bytes
**refuses to boot**, naming the variable. Provider handles used to route a webhook are stored only as
keyed digests. Where a provider lets the caller choose an identifier that comes back in its webhooks
(Lean's `app_user_id`, Tink's `external_user_id`, a Plaid webhook URL path), it is a sealed tenant
token, so a webhook is routed to its company without any cross-tenant lookup.

### Two tables

`meta.bank_feed_connections` (provider, status, sealed credentials, consent expiry, lookup digest)
and `meta.bank_feed_accounts` (one link per feed account, at most one per bank account, sealed
provider account id, cursor, lease, last result). Both are tenant-scoped with the isolation policy
only, erased by Article 17 (they hold credentials, not records anybody must keep), and not retained.
The catalog is 181 tables. A one-row lease column stops two syncs of one link running together; a
second one is `409 bank_feed_sync_in_progress`.

### Linking

`POST /v1/bank-feeds/links` links one feed account to one existing `BankAccount`, read as the caller
so they must be able to see it. The currency must match (`bank_feed_currency_mismatch`), and when the
provider names the account the bank account's identifier must agree
(`bank_feed_account_identifier_unset`, `bank_feed_account_mismatch`); a feed account and a bank
account each take one link (`bank_feed_account_linked`, `bank_feed_bank_account_linked`). Every route
needs `--bank-feed-admin-role` (default `erp_admin`, tenant-scoped, never a platform authority) and a
person; agents are refused by ADR-0501's gate as for every non-entity route.

Routes: `GET /v1/bank-feeds`, `POST /v1/bank-feeds/connections`, `…/{id}/complete`,
`GET …/{id}/accounts`, `POST …/{id}/reconnect`, `POST …/{id}/disconnect`, `POST /v1/bank-feeds/links`,
`POST …/links/{id}/unlink`, `POST …/links/{id}/sync`. Sixteen named refusals, each in the console's
refusal catalog in English and Arabic.

### Sync

The served per-company job `erp-core-bank-statement-import` (ADR-0541), hourly at minute 17 in
`erp-core`, syncs every active link; a company's own design may reschedule it (ADR-0548). It writes
as `--job-actor-role` through the system writer with a new `bank_feed` origin, so every line has an
audit row. **Sync now** runs the same code for one link as the person. A verified webhook (Lean
`results.ready` and entity events, Plaid `SYNC_UPDATES_AVAILABLE` and item errors, Tink
`refresh:finished` and consent status) syncs or stops that company's connection. The webhook
receiver is a pre-auth interceptor at `POST /v1/webhooks/bank-feeds/{lean,plaid/<token>,tink}`,
behind the pre-auth limiter, capped at 256 KiB, declared in `served-surface.ts`, answering 401 to a
bad signature and never naming a company.

A consent that ends — revoked, expired by date (TrueLayer, Yapily and Tink's 90 days), or Plaid's
`ITEM_LOGIN_REQUIRED`/`PENDING_EXPIRATION` — stops the connection and its links, and sends one
ADR-0500 notice (`automation.bank_feed`, in-app and the usual email copy, English and Arabic) to each
bank-feed administrator naming the remedy: reconnect the bank on the Bank feeds page. A stored
expiry in the past stops the link without asking the provider.

### SFTP

A source is host, port, username, private key (preferred) or password, remote directory, filename
glob, format (CAMT.053, MT940, CSV) and a **pinned host-key SHA-256 fingerprint**: a source without
one is refused (`bank_feed_source_invalid`), and a server presenting a different key is refused before
authentication (`sftp_host_key_mismatch`). The settings are sealed. Each file is parsed by the
existing statement parsers; a file that does not parse is refused whole, nothing of it is written,
the administrators are told once, and it is not tried again until its size or modification time
changes. An imported file may optionally be moved to `processed/` afterwards.

The transport is the `ssh2` package (pure JavaScript, MIT, one runtime dependency added to
`apps/operate-server`, with its two optional native dependencies `cpu-features` and `nan` refused in
the root `pnpm.ignoredOptionalDependencies`), behind a small `SftpSession` interface. Shelling out to
OpenSSH was the alternative and was not taken: the runtime image ships no `ssh` or `sftp` binary,
pinning a host key through `known_hosts` files written per run is more moving parts than a
`hostVerifier` callback, and parsing an interactive client's output to list a directory is
fragile. `pnpm audit --prod` reports no finding in `ssh2` or its dependencies.

### Console

`/bank/feeds` lists connections and links, connects each provider, links accounts, shows the last
result (including refused files and removed or modified transactions) and has **Sync now**;
`/bank/feeds/return` finishes a redirect-style consent and resumes Plaid Link after an OAuth bank.
`/bank` gains one link to it. Lean and Plaid open a widget in the page, which needs a Content
Security Policy addition; it is **opt-in** through `OPERATE_WEB_BANK_FEED_SDKS=lean,plaid`, and adds
only: Lean `script-src` and `frame-src https://cdn.leantech.me` and `connect-src
https://*.leantech.me` (Lean's API hosts differ by region, hence the wildcard); Plaid `script-src`
and `frame-src https://cdn.plaid.com`. Without the variable the policy is unchanged.

### Boot line

One line per provider naming its environment, the base URL's host and whether webhooks are verified
or it is schedule-only, a line for SFTP, and a line naming the sync job and the administrator role.

## What was verified

Nothing was sent to Lean, TrueLayer, Yapily, Plaid or Tink, and no real bank or SFTP server was
contacted. Every provider was exercised against a local stand-in written from the provider's public
documentation, and SFTP against a real local SFTP server (the `ssh2` server, under `/var/tmp`).

Live on PostgreSQL 16 in compose order (`crossengin apply`, `app-role.sql`, `document-indexes`,
and for the column store `column-schema` as the owner), the API connecting as the confined
`crossengin_app` with the shipped compose command plus `--bank-feeds`, on **both** `--store pg` and
`--store pg-columns`, every step passed on both:

- a viewer and a bare api-key are refused; an SFTP source without a pinned key is refused;
- **Lean**: connect answers the SDK configuration with no secret in it; completing before Lean records
  the entity is 503; a signed `entity.created` webhook completes it; a wrong-currency link is refused,
  the right one linked, the same feed account cannot be linked twice (409); a sync writes the two
  booked lines and skips the pending one, records the closing balance, and a re-sync writes nothing;
  the line is offered as the match for a 1,150.00 SAR invoice by the existing candidates route, and
  matching it marks the invoice paid; a signed `results.ready` webhook syncs a new transaction; a bad
  signature is 401; a revoked consent stops the connection and its link, a later sync is skipped, and
  one notice reaches the administrator's inbox;
- **TrueLayer** (access tokens living 4 seconds): the auth link round trip, a forged state refused,
  the link, a sync, and after the access token expired the next syncs refreshed and stored each
  rotated refresh token (no refresh ever presented a spent one); a consent expiry date in the past
  stops the connection;
- **SFTP**: a wrong host key fingerprint refused; a CAMT.053 source with a key and an MT940 source
  with a password both import their booked lines and the CAMT closing balance, the CAMT file moves to
  `processed/`; a re-run writes nothing; a malformed MT940 file is refused once with its line number,
  writes nothing and is not tried again;
- **Yapily**: consent, link, one booked line (pending skipped), nothing on re-sync, a refused consent
  stops the link;
- **Plaid**: link token, public-token exchange, two posted transactions with the sign turned to bank
  convention; a verified `SYNC_UPDATES_AVAILABLE` webhook syncs and reports the removed and the
  modified transaction, and the removed line stays; a forged JWT and a tampered body are both 401;
  `ITEM_LOGIN_REQUIRED` stops the link;
- **Tink**: Tink Link round trip, two booked lines over two pages (pending skipped), a signed webhook
  accepted and a forged one 401, and a `SESSION_EXPIRED` consent stops the link;
- every ended consent and the refused file produced exactly one `automation.bank_feed` notice, shown
  in the administrator's inbox with its title, sentence and link;
- a second company sees none of the first company's connections or links, and its attempts to sync,
  read or link the first company's are 404;
- the scheduled job ran on its own on `--store pg` for the company (it synced the active link and
  found 3 lines already imported);
- `BANK_FEED_SECRET` unset, and set to 5 bytes, each refuse the boot naming the variable;
- no client secret, token, password or key appeared in any API log.

Running it live found one defect, fixed: TrueLayer's completion reads the consent's expiry, which can
itself refresh the access token, and the rotated refresh token was discarded, so the first later
refresh presented a spent token and ended the consent. A unit test now covers it.

Tests: `apps/operate-server` 8,807 (295 files, plus three added after the full run), `operate-runtime`
2,470, `kernel` 1,009, `kernel-pg` 948, `crypto` 426, `tenant-lifecycle-pg` 609, `testing` 840,
`pack-erp-core` 69, `operate-web` 5,341; typecheck clean for each. The console pages were typechecked
and their strings scanned, but not opened in a browser.

## Open questions

1. **Disconnecting does not revoke at the provider.** The credentials are forgotten and the links
   stop, but the consent stays live at Lean, TrueLayer, Yapily, Plaid or Tink until it expires or the
   person revokes it at their bank.
2. **Yapily's consent expiry is not read** from its consent resource, so a Yapily consent ending by
   date is learnt from the next refused call rather than ahead of it.
3. **Plaid's country codes are fixed to `GB`** in the link token; a US deployment needs them
   configurable before use.
4. **Plaid's cursor is per link over the item's whole stream**, filtered to the linked account. Two
   linked accounts on one item each read the other's transactions and drop them: correct, wasteful.
5. **No balances from TrueLayer, Plaid or Tink**: only booked closing balances are recorded
   (Lean, Yapily, SFTP), so ADR-0594's ledger-against-statement comparison covers those three only.
6. **Webhook deliveries are not deduplicated or replay-windowed** for Lean and Tink beyond what the
   signature proves; a replayed valid webhook triggers a sync, which writes nothing new.
7. **The sync interval is the job's cron.** "Every N minutes" is a company redeclaring the job
   (ADR-0548); there is no flag for it.
8. **Every provider client is written from documentation alone.** Field names, error codes and the
   webhook shapes should be checked against each provider's sandbox before a company relies on one.

### Sources

Lean: https://docs.leantech.me/v2.0-KSA/docs/authentication, https://docs.leantech.me/v2.0-KSA/docs/authentication-1,
https://docs.leantech.me/v2.0-KSA/docs/set-up-webhooks, https://docs.leantech.me/v2.0-KSA/docs/getting-your-first-insight,
https://docs.leantech.me/v2.0-KSA/docs/connect-a-bank-and-retrieve-data, https://docs.leantech.me/v2.0-KSA/docs/manage-connections-and-refreshes,
https://docs.leantech.me/v2.0-KSA/docs/web, https://docs.leantech.me/v2.0-KSA/reference/createcustomer,
https://docs.leantech.me/v2.0-KSA/reference/fetchaccountsv2, https://docs.leantech.me/v2.0-KSA/reference/fetchtransactionsv2,
https://docs.leantech.me/v2.0-KSA/reference/fetchbalancesv2, https://docs.leantech.me/v2.0-KSA/reference/getentitybyid,
https://docs.leantech.me/v2.0-KSA/reference/postoauth2token, https://docs.leantech.me/llms.txt.

TrueLayer: https://docs.truelayer.com/docs/generate-an-auth-link, https://docs.truelayer.com/docs/create-a-connection-v1,
https://docs.truelayer.com/docs/quickstart-retrieve-bank-data, https://docs.truelayer.com/docs/account-and-card-data,
https://docs.truelayer.com/docs/data-api-errors, https://docs.truelayer.com/docs/asynchronous-calls-and-webhooks,
https://docs.truelayer.com/docs/extend-a-connection, https://docs.truelayer.com/docs/general-data-api-concepts,
https://docs.truelayer.com/reference/getme, https://docs.truelayer.com/reference/generateaccesstoken, https://docs.truelayer.com/llms.txt.

Yapily: https://docs.yapily.com/data/tutorial-account-and-trans-data, https://docs.yapily.com/open-banking-flow/handling-redirects/callback-url,
https://docs.yapily.com/data/financial-data-resources/financial-data-consents, https://docs.yapily.com/data/uk-data-consent-changes,
https://docs.yapily.com/pagination, https://docs.yapily.com/tools-and-services/webhooks/get-started,
https://docs.yapily.com/concepts/consent-lifecycle, https://docs.yapily.com/llms.txt.

Plaid: https://plaid.com/docs/api/webhooks/webhook-verification/, https://plaid.com/docs/api/products/transactions/,
https://plaid.com/docs/api/link/, https://plaid.com/docs/api/items/, https://plaid.com/docs/api/accounts/.

Tink: https://docs.tink.com/resources/transactions/continuous-connect-to-a-bank-account,
https://docs.tink.com/resources/transactions/list-accounts-and-balances, https://docs.tink.com/resources/transactions/list-transactions,
https://docs.tink.com/resources/transactions/webhooks-for-transactions, https://docs.tink.com/resources/transactions/managing-consents,
https://docs.tink.com/resources/transactions/handle-transactions-error-codes, https://docs.tink.com/llms.txt.
