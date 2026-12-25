# ADR-0619: Bank feeds revoke at the provider, read Yapily's consent, record interim balances and drop repeated webhooks

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-25 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | CrossEngin maintainers |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0616, ADR-0594, ADR-0504, ADR-0301, ADR-0541, ADR-0548 |

## Context

ADR-0616 added bank feeds from Lean, TrueLayer, Yapily, Plaid, Tink and an SFTP drop, and left eight
open questions. Six of them are about how a feed behaves after it is connected:

1. **Disconnecting did not revoke at the provider.** The links stopped and the sealed credentials
   were forgotten, but the consent stayed live at the provider until it expired or the person
   revoked it at their bank. A person who presses Disconnect expects the bank access to end.
2. **Yapily's consent expiry was never read**, so a Yapily consent ending by date was learnt from the
   next refused call, after the fact.
3. **Plaid's link token was fixed to `GB`**, so a deployment serving US, Canadian or EU companies
   could not offer their banks.
4. **TrueLayer, Plaid and Tink recorded no balances.** Only Lean, Yapily and SFTP wrote
   `BankStatementBalance` rows, so ADR-0594's ledger-against-statement comparison had nothing to work
   from for the other three.
5. **Lean and Tink webhooks were not deduplicated or replay-windowed.** A valid delivery replayed
   later triggered another sync. The sync writes nothing new, so this cost provider calls rather than
   data, but a webhook that is not checked for repeats is a lever anyone holding one capture can pull.
6. **The sync interval was the job's cron.** A company wanting a slower sync for one account had to
   redeclare the whole job (ADR-0548).

Every provider client is still written from the providers' public documentation and tested against
local stand-ins only. Nothing in this ADR was tried against a real Lean, TrueLayer, Yapily, Plaid or
Tink sandbox.

## Decision

### Disconnecting revokes first, then forgets

`BankFeedProvider` gains an optional `revoke(creds, {connectionId})`. `disconnect` calls it before
anything else, then stops the links, marks the connection `disabled` and forgets the credentials, as
before. The answer now carries a `revocation`:

| Outcome | When |
|---|---|
| `revoked` | the provider accepted the revocation |
| `already_ended` | the provider said the consent was already gone |
| `not_supported` | the provider has no documented revocation (SFTP) |
| `nothing_held` | there were no active credentials to revoke (pending, or already disconnected) |
| `failed` (`code`, `detail`) | the call failed, or this deployment no longer configures the provider |

**A failed revocation never stops the local disconnect.** The person asked this deployment to stop
holding the credentials, so they are forgotten either way. The failure is not hidden: it is on the
response, in the connection's `statusReason` ("the provider's revocation failed (code), so the consent
may stay live there until it expires"), in a log line, and in an amber notice on the console's feeds
page telling the person they can also revoke it with their bank.

Each provider revokes what one connection holds, so disconnecting one feed does not end another:

| Provider | Call | Documentation |
|---|---|---|
| Lean | `DELETE /customers/v1/{customer_id}/entities/{entity_id}` with `{"reason":"USER_REQUESTED"}` ("Please always pass in the value USER_REQUESTED") | https://docs.leantech.me/reference/deleteentity |
| TrueLayer | `DELETE {auth}/api/delete` with the connection's access token (refreshed first; a 401 retries once) | https://docs.truelayer.com/reference/deletecredential |
| Yapily | `DELETE /consents/{consentId}?forceDelete=true` ("will attempt to delete the Consent both in the Yapily system and from the Institution") | https://docs.yapily.com/api-reference/consents/delete-consent |
| Plaid | `POST /item/remove` (the access token is invalid afterwards) | https://plaid.com/docs/api/items/#itemremove |
| Tink | `POST /api/v1/user/delete` with a `user:delete` user token ("When a user is deleted, all consents, related account information, and transactions are also permanently deleted") | https://docs.tink.com/resources/transactions/managing-consents |

Tink's revocation deletes the Tink user, which is safe because ADR-0616 creates one Tink user per
connection: its `external_user_id` is the company's token sealed afresh for that connection, with a
random nonce, so no two connections share a user.

### Yapily's consent is read from its resource

`POST /account-auth-requests` answers the consent's `id`; it is now kept with the credentials.
A connection made before that is found once through `GET /consents?filter[applicationUserId]=` by its
consent token and the id is kept. `GET /consents/{consentId}` gives `status`, `expiresAt` and, for UK
consents, `reconfirmBy` (https://docs.yapily.com/api-reference/consents/get-consent,
https://docs.yapily.com/data/financial-data-resources/financial-data-consents). The connection's
`consentExpiresAt` is the earlier of `expiresAt` and `reconfirmBy`. A status of `REVOKED`, `EXPIRED`,
`REJECTED`, `FAILED`, `INVALID` or `AWAITING_RE_AUTHORIZATION`, or a 404 for the consent, ends the
consent before any data is asked for. The expiry is read at completion and at every sync; a read that
fails for another reason does not stop the sync.

The connection view gains `needsReconsent`: true for `consent_ended`, and for an active connection
whose `consentExpiresAt` has passed. The console shows "Access has expired — reconnect" and offers
Reconnect on that flag rather than only on `consent_ended`.

### Plaid's country codes are configurable

`PLAID_COUNTRY_CODES` (comma- or space-separated) sets the countries a deployment offers Plaid banks
from. Unset is `GB`, so no deployment changes. Each code must be one Plaid's `country_codes`
accepts (US, GB, ES, NL, FR, IE, CA, DE, IT, PL, DK, NO, SE, EE, LT, LV, PT, BE, AT, FI,
https://plaid.com/docs/api/link/#linktokencreate); an unknown one refuses the boot by name. A
connection may ask for a non-empty subset with `input.countryCodes`; a code outside the deployment's
list is refused `bank_feed_source_invalid`. The chosen list is kept with the connection and reused when
it is reconnected.

### Interim balances are recorded beside closing ones, kept distinct

`BankStatementBalance` gains `balance_type`: `closing_booked` (the default), `interim_booked` or
`interim_available`, the ISO 20022 balance types a CAMT statement already uses. It is optional, and
absent means closing, so an upgrade adds a nullable column and moves no row. It is fixed once written,
like the other stated fields, so an interim reading cannot be turned into a closing balance.

| Provider | Source | Booked | Available | Dated | Documentation |
|---|---|---|---|---|---|
| TrueLayer | `GET /data/v1/accounts/{id}/balance` | `current` ("does not include any pending transactions") | `available` ("takes into account any pending transactions and includes any overdraft facility") | `update_timestamp`, else today | https://docs.truelayer.com/reference/getaccountbalance |
| Plaid | `/accounts/get` on the last page of a sync, depository accounts only | `current` | `available` | today (Plaid gives no balance timestamp except for Apple Card) | https://plaid.com/docs/api/accounts/#accountsget |
| Tink | the accounts list | `balances.booked` | `balances.available` | `dates.lastRefreshed`, else today | https://docs.tink.com/resources/transactions/list-accounts-and-balances |

Each reading is a row with reference `<provider>:<type>:<date>`, unique per bank account, so one
reading per type per UTC day is kept: the first of the day. A reading that cannot be read (other than
an ended consent) does not stop the transactions; the sync result says `balanceSkipped`.

**Only a closing balance takes part in ADR-0594's statement chain and ledger comparison.** An interim
reading is a different fact about a different moment and would show as a break or a gap.
`GET /v1/bank-statements/statements` returns the newest 20 interim readings separately as
`interimReadings`, and the ledger reconciliation picks, and may be named, only a closing balance.

### Lean and Tink webhook repeats are dropped

A new platform-wide table, `meta.bank_feed_webhook_deliveries` (`provider`, `delivery_digest`,
`received_at`; primary key on the first two, no `tenant_id`, no RLS), remembers each verified delivery
for 24 hours. It must be platform-wide: a Lean delivery is routed to its company only after a Lean API
call, and a repeat must be dropped before that call. The digest is keyed with this deployment's bank
feed routing key, so the table holds no provider identifier in the clear. Expired rows are swept at
most every 10 minutes by the receiver; a failed sweep is ignored.

- **Lean** signs the body only (`lean-signature`), but the body carries `event_id` ("A unique ID for
  this event. Use it to spot repeat deliveries.") and `timestamp`
  (https://docs.leantech.me/v2.0-KSA/docs/set-up-webhooks). After the signature, a delivery whose
  `timestamp` is missing, more than 4 hours old or more than 5 minutes in the future is refused
  **400 `webhook_stale`**. Lean retries "1, 2, 5, 10, 60 and 180 minutes after the first attempt", so
  4 hours covers every retry. The repeat key is `event_id`, or the body's hash when there is none.
- **Tink** signs `t.body` and gives no delivery id
  (https://docs.tink.com/resources/transactions/webhooks-for-transactions); its timestamp tolerance
  is the existing 5 minutes ("Consider keeping the threshold at no less than 5 minutes to allow for
  retries"). The repeat key is the signed timestamp with the body's hash.
- **Plaid** is not deduplicated: its JWT is checked against a 5-minute `iat` window already.

A repeat answers **200 `{received: true, duplicate: true}`**, so the provider stops retrying. If the
delivery memory cannot be reached the webhook answers **503 `bank_feeds_unavailable`**, so the provider
retries rather than this deployment acting on a delivery it cannot tell from a replay.

### A per-link sync interval

`POST /v1/bank-feeds/links/{linkId}/interval` with `{"minutes": n | null}` sets the least time between
two **scheduled** syncs of one link (60 to 10080 minutes; null syncs on every run of the job). Outside
that range is 400. The interval is stored in `meta.bank_feed_accounts.sync_interval_minutes` (with a
CHECK on the same range) and shown and set on the console's linked-accounts table. The job skips a
link whose last sync is newer than the interval less 10 minutes of slack, so an hourly job does not
miss a 60-minute link by a few seconds; the run counts it as `bank_feed_links_deferred`. Sync now and a
provider's webhook are not held back by it.

## Alternatives considered

- **Refuse to disconnect when the revocation fails.**
  - **Pros:** the provider-side consent and the local state always agree.
  - **Cons:** a provider outage, or a provider this deployment no longer configures, would keep the
    credentials here against the person's request.
  - **Why not:** the person's request is about what this deployment holds. Forgetting locally and
    saying plainly that the provider did not confirm is honest and does what was asked.
- **Store an interim balance as a closing balance with a special reference.**
  - **Pros:** no new field.
  - **Cons:** the statement chain and the ledger comparison would read it as a statement, and show a
    break or a gap for every reading.
  - **Why not:** a field that says what the balance is, and readers that filter on it, keep the two
    facts apart.
- **Deduplicate webhooks per company, under its RLS policy.**
  - **Pros:** no platform-wide table.
  - **Cons:** a Lean delivery's company is known only after a Lean API call, which is the cost a
    repeat should not incur.
  - **Why not:** a keyed digest in a platform-wide table answers before any provider call and stores
    nothing readable.
- **Keep the job's cron as the only interval** (ADR-0548's redeclaration).
  - **Pros:** no new column.
  - **Cons:** one slow account forces the whole company's job to slow down.
  - **Why not:** a floor per link was cheap: one column, one check in the scheduled path.

## Consequences

- **Positive:** Disconnect ends the bank access where the provider documents how, and says so when it
  could not. Yapily expiries show before a call fails. Plaid serves the 20 countries it supports.
  TrueLayer, Plaid and Tink feeds now record balances. A replayed Lean or Tink webhook does nothing.
- **Negative:** one more catalog table (183). A Lean webhook with no usable `timestamp` is now refused.
  A disconnect makes one more provider call and can be slower when the provider is slow.
- **Neutral:** `BankStatementBalance` has one more field; rows written before it read as closing.
- **Reversibility:** each part is separable. The table and the column can be dropped; removing
  `revoke` from a provider returns it to `not_supported`.

## Implementation notes

- Providers: `apps/operate-server/src/bank-feed-{lean,truelayer,yapily,plaid,tink}.ts`. Model and
  helpers: `bank-feed-model.ts` (`BANK_FEED_BALANCE_TYPES`, `BANK_FEED_WEBHOOK_DEDUP_PROVIDERS`,
  `balancesOrProblem`). Service: `bank-feed-service.ts` (`disconnect`, `revoke`, `setSyncInterval`,
  `deferredByInterval`). Store: `bank-feed-store.ts` (`setLinkSyncInterval`,
  `PostgresBankFeedWebhookDeliveries`). Webhooks: `bank-feed-webhooks.ts`. Wiring:
  `bank-feed-wiring.ts` (`PLAID_COUNTRY_CODES`). Statement readers: `bank-statement-routes.ts`
  (`isClosingBalance`). The `balance_type` guard is in `operate-runtime/src/bank-line-match.ts`.
- Catalog: `meta.bank_feed_webhook_deliveries` (183rd table) and
  `meta.bank_feed_accounts.sync_interval_minutes`. Both apply with `crossengin apply`. On an existing
  `--store pg-columns` deployment the new `bank_statement_balance.balance_type` column is added by the
  `column-schema` one-shot, which the compose runs on every `up`.
- New refusal code `webhook_stale`, with English and Arabic catalog entries.
- Every new figure lives in one place; no secret or token is logged (checked live by grepping the API
  log for every provider secret, the bank feed secret and the stand-in's tokens: zero hits).

### What was verified

Tests: `apps/operate-server` 9,088 tests (309 files) pass except one timing test in
`auth-token-route.test.ts` that fails only under load and passes alone (57 of 57); the bank feed and
statement files are 137 tests in 12 files. New test files: `bank-feed-yapily.test.ts` (4),
`bank-feed-plaid.test.ts` (5), `bank-feed-tink.test.ts` (3), `bank-feed-store.test.ts` (4). Also
`packages/operate-runtime` 2,533 (one count pin raised for the new field), `packages/pack-erp-core`
69, `packages/kernel` 1,025 (table count 183), `packages/kernel-pg` 973, `packages/testing` 840 (the
new value set declared; one store parameter renamed to agree with its column),
`packages/tenant-lifecycle-pg` 631 and `apps/operate-web` 5,619. Typecheck clean for every one.

Live, on PostgreSQL 16 in compose order (catalog applied as the owner, `app-role.sql`,
`eraser-role.sql`, `document-indexes`), with the API running as the confined `crossengin_app` role
with the shipped compose command (AI flags left out, since no model was configured) plus
`--bank-feeds`, against a local TrueLayer-shaped stand-in on loopback and signed Lean and Tink
webhooks:

- A tenant onboarded with `deploy/onboard-tenant.sh`, signed in, created a GBP bank account,
  connected TrueLayer, completed, linked and synced: 1 line imported and `balancesRecorded: 2`. The
  rows read back as the app role under the tenant's context were
  `tl:interim_available:2026-12-24 | interim_available | 2150.800` and
  `tl:interim_booked:2026-12-24 | interim_booked | 1161.200`. The statement list returned an empty
  chain and both readings under `interimReadings`.
- An interval of 59 was refused 400 and 240 was stored.
- Disconnect answered `revocation: revoked`, the stand-in received exactly one more
  `DELETE /api/delete`, and the connection was `disabled` with its credentials forgotten. With the
  stand-in answering 503 to the delete, a second connection's disconnect answered
  `revocation: failed (provider_http_503)`, the connection was still `disabled`, its reason named the
  failure, and the log said so.
- A signed Tink webhook answered `{received: true}`, the same delivery again
  `{received: true, duplicate: true}`, and a bad signature 401. A signed Lean webhook answered
  `{received: true}`, the same `event_id` again `duplicate: true`, and one timestamped 5 hours ago
  400 `webhook_stale`. `meta.bank_feed_webhook_deliveries` held one row per provider per delivery.

Not verified: any real provider sandbox; Yapily, Plaid and Tink revocation and balances live (unit
tests against stand-ins only); the per-link interval on a scheduled run; the console in a browser
(typecheck and the test suite only); `--store pg-columns`.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Every provider call in this ADR is written from documentation and tried against local stand-ins only; each should be checked in the provider's sandbox before a company relies on it. | Maintainers | Before first production use |
| Only the first interim reading of a UTC day is kept per type. Is the latest reading of the day more useful to show? | Maintainers | 2027-02-01 |
| For a regulated AISP, Yapily says it does not block access at `reconfirmBy`; this ADR still shows the earlier of `expiresAt` and `reconfirmBy` as the expiry. There is no flow to extend a Yapily consent in place. | Maintainers | 2027-02-01 |
| Plaid notes that some OAuth institutions may still show a connection after `/item/remove`; nothing here can confirm the bank side. | Maintainers | 2027-03-01 |
| Lean's webhook `timestamp` format is read as ISO 8601 or epoch seconds/milliseconds; the documentation does not fix it. | Maintainers | Before first production use |
| The per-link interval is a floor on the hourly job, so anything under 60 minutes is not offered; a faster cadence would need the job's cron changed too. | Maintainers | 2027-03-01 |
| Plaid's `current` is recorded as an interim booked balance; Plaid says only that it is "the total amount of funds in or owed by the account", and whether an institution includes pending items in it is not stated. | Maintainers | Before first production use |
| Plaid's cursor is still per link over the item's whole stream (ADR-0616 open question 4). | Maintainers | 2027-03-01 |
| A disconnected provider-side consent that failed to revoke is not retried later; the person is told to revoke it at their bank. | Maintainers | 2027-03-01 |

## References

- Lean: https://docs.leantech.me/reference/deleteentity, https://docs.leantech.me/v2.0-KSA/docs/set-up-webhooks
- TrueLayer: https://docs.truelayer.com/reference/deletecredential, https://docs.truelayer.com/reference/getaccountbalance
- Yapily: https://docs.yapily.com/api-reference/consents/get-consent, https://docs.yapily.com/api-reference/consents/delete-consent, https://docs.yapily.com/api-reference/consents/get-consents, https://docs.yapily.com/data/financial-data-resources/financial-data-consents
- Plaid: https://plaid.com/docs/api/items/, https://plaid.com/docs/api/link/, https://plaid.com/docs/api/accounts/
- Tink: https://docs.tink.com/resources/transactions/managing-consents, https://docs.tink.com/resources/transactions/webhooks-for-transactions, https://docs.tink.com/resources/transactions/list-accounts-and-balances
- ADR-0616 (bank feeds), ADR-0594 (statement balances and ledger reconciliation), ADR-0504 (bank statements), ADR-0301 (secrets in the environment), ADR-0541 and ADR-0548 (per-company jobs)
