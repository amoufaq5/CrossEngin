# ADR-0641: Bank-feed revocations retry on time, stored Yapily expiries are asked about, a moved phone token is told by email, and two more webhook events have a producer

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin maintainers |
| **Reviewers** | CrossEngin maintainers |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0631, ADR-0633, ADR-0616, ADR-0619, ADR-0567, ADR-0568, ADR-0574, ADR-0422, ADR-0371, ADR-0399, ADR-0335 |

## Context

ADR-0631 (bank feeds) and ADR-0633 (console small items) each left open questions, and the outbound
integrations of ADR-0567 and ADR-0574 left 7 of the 18 declared `WEBHOOK_EVENTS` with no producer.

**Bank feeds (ADR-0631's four open questions).**

1. A Yapily connection stored before ADR-0631 holds the consent's reconfirm-by date in
   `consent_expires_at` when that date came first. When that stored date has passed, `syncLink` treated
   the consent as ended without asking the provider, so a live consent stopped syncing until the person
   reconnected.
2. A revocation that failed at disconnect was retried only on the bank-feed job's scheduled run, which
   is hourly. An attempt due at 10:01 waited until 11:00, and the credentials kept for it were held
   that much longer than the schedule said.
3. The retry ran inside the job's per-company run, which is refused for a company whose tenant state
   blocks writes (suspended, archived, pending deletion). A company suspended for billing kept a live
   bank consent it had asked to end.
4. ADR-0631 said an interim reading read again on a later page of the same sync is refreshed on the
   next sync. **That was wrong when written**: `writePage` re-reads the stored balances on every page,
   so a later page's reading already refreshed the row in the same sync. The real defect was two
   readings of one reference **on one page**: the first won, and the row it created was held without
   its id, so a second reading on that page could not refresh it.

**Console (ADR-0633's open questions).**

5. A moved phone token told its previous holder in-app only. ADR-0633 kept it off email because the
   notice is written in the registration's own transaction, and the copy planner reads the tenant's
   language on the pool, which inside a held transaction is ADR-0422's deadlock.
6. A token removed twice concurrently with a registration made the store throw a plain error, which the
   route answered as a 503 "unavailable" for a condition a retry clears.
7. Whether any other write guard reads mid-write through a pool-built `PostgresUserStore`.

**Webhook producers.** Of the 18 `WEBHOOK_EVENTS`, 11 had a producer. The other seven were
`tenant.created`, `audit.high_severity_event`, `deployment.succeeded`, `deployment.failed`,
`deployment.rolled_back`, `ai_architect.session_aborted` and `compliance.attestation_recorded`.

## Decision

### Bank feeds

- **A stored expiry that has passed is asked about.** `BankFeedProvider` gains an optional
  `readConsentState(creds, {connectionId})`; Yapily implements it from its consent resource. When the
  stored `consent_expires_at` has passed and the provider can be asked, the provider's answer decides:
  a later expiry (or none) is stored with its reconfirm-by date, the sync continues, and the run's
  `lastResult` carries `consentRestated` with both old and new dates; an expiry the provider confirms
  as passed, a consent it does not know (`null`), or a `consent_ended` error stops the feed as before.
  A provider without the method is not asked, and the stored date is the answer. A read that fails for
  any other reason fails this sync **without** ending the consent: a stored date the provider could not
  be asked about is not evidence enough to stop a feed for good. This migrates the pre-ADR-0631 rows
  lazily, on their next sync, with no data migration.
- **A due revocation retries when it is due.** `BankFeedRevocationTimers` keeps one in-process timer per
  pending revocation, set for its `revocation_next_at`. It is armed when a disconnect leaves a retry
  pending, re-armed after every retry for the next attempt, dropped when the revocation ends, is given
  up or stopped, and armed once at boot (`armPendingRevocations`, one short read per tenant). When it
  fires it calls `retryRevocations` for that company, which takes each due revocation with the same
  conditional claim the job uses, so a replica, the job and a timer racing still call the provider once.
  Not hammering the provider: a timer never fires sooner than 60 s after it was set (plus up to 30 s of
  jitter), the claim holds a revocation for ten minutes once taken, and attempts still back off from an
  hour doubling to a day over eight attempts. At most 10,000 timers per process; past that, a pending
  revocation waits for the hourly job and the first such one is logged. The hourly job's retry stays as
  the backstop.
- **The timer path is not gated on tenant state, deliberately.** Ending a consent at the bank writes no
  business record and only removes this deployment's access, so a suspended or archived company's
  revocation is retried. The boot pass visits every tenant but a deleted one. The job's per-company run
  is unchanged and still refused for a company whose state blocks writes.
- **One rule for two readings of one reference in one page.** `latestBalanceReadings` keeps the first
  closing balance (what a statement stated) and the **last** interim reading (the one read latest) of
  each statement reference in a page, and a balance created on a page is held with its id so a later
  page's reading refreshes it.

### Console

- **The device-moved notice is also emailed.** The copy plan's one pool read (the tenant's language) is
  done before the registration's transaction opens: the device routes take a *preparer*,
  `(tenantId) => Promise<hook>`, called once before the store; `PostgresNotificationStore.prepareForTenant`
  plans the copies up front (`ChannelCopyPlanner.prepare` answers a pure planner for one tenant) and
  answers a writer that records the notice and its copies on the held transaction with no read of its
  own. A notice or copy for another tenant is refused. `DEVICE_TOKEN_MOVED_KIND` now copies to email;
  never SMS or push, since the phone it is about is the one that moved.
- **A contended registration retries, then answers.** The store raises `DeviceTokenContended` when a
  concurrent removal leaves the token unsettled; the route retries up to three attempts and then
  answers **409 `device_token_contended`** ("register it again"), in the console's refusal catalog in
  English and Arabic. Any other error is still a 503.
- **No other write guard needed moving.** Every `new PostgresUserStore(` in `node.ts` and every guard and
  effect that reads a user was checked: the e-invoice guard already reads on the write's own
  connection, the applicant and payslip effects use the held transaction, the access-request approval
  and the device and push routes read before the store's transaction, and the report runner is not a
  write guard. Nothing was changed for item 7. One pool read inside a write that is not a user read was
  found and **not** changed: `PostgresEntityEventSink.emit` enqueues a job run on the pool from a write
  effect, which is jobs territory and outside this increment.

### Webhook producers

Two of the seven now have an honest producer; the census is **13 of the 18**.

- **`audit.high_severity_event`** is the hourly integrity proof finding a company's own audit trail
  `compromised` — the one audit finding this platform defines as high severity (the verdict that pages a
  `sev1`). It is queued in the verdict row's transaction by `PostgresIntegrityVerdictStore`'s new
  `onCompromiseRecorded` hook, **once per episode**: the scope's previous verdict is read in the same
  transaction, before the insert, and a compromised verdict following a compromised one announces
  nothing. Never for the platform's own trail (no tenant subscriber is entitled to hear about it).
  The body is the finding's figures (anchors tampered, chain ok, truncated, the chain sequence) and
  nothing from the trail itself.
- **`compliance.attestation_recorded`** is a company's access-review evidence pack being sealed — the
  compliance attestation this deployment writes. It is queued in the seal's transaction by
  `PostgresAccessReviewEvidenceStore`'s new `onSealedWithin` hook, after the guarded update landed. The
  body is the pack's identity, framework, period, completion figure and digest, never a reviewer, a
  principal or a decision.
- `producedPlatformEventsFor` offers each to a tenant only when its surface is mounted (the integrity
  proof with verdict recording on; the access-review scheduler), through a total map over the surfaces.
- The other five stay unproduced, with the reasons in the workspace rule kept true: a tenant has no
  endpoint before it exists (`tenant.created`), and the three `deployment.*` events and
  `ai_architect.session_aborted` describe deployments and the CLI Architect, which are not tenant acts
  this server performs.

The console's integrations page heading for these events was "Workspace and people"; it is now
"Workspace, people, billing and compliance" in both languages.

## Alternatives considered

- **A deployment-wide probe for due revocations.** `meta.bank_feed_connections` carries one
  tenant-isolation policy, so the confined serving role can ask only one tenant at a time; a probe would
  need a new owner-defined function, which is background-pass scheduling territory. Timers armed where
  the facts already are avoid it.
- **Shortening the job's interval to a few minutes.** Every company would pay a sync attempt that often
  to speed up a rare retry.
- **A data migration for the Yapily rows.** Nothing in a stored row says which date it holds; only the
  provider can answer, and a sync already holds the credentials to ask.
- **Recording the device-moved email copy after the transaction.** Then the copy could be lost when the
  process dies between the two, and a move could be told in-app and not by email; planning before the
  transaction keeps both in one commit.
- **Announcing every compromised verdict.** A trail that stays broken would be announced every hour.

## Consequences

- A disconnect whose provider was down is retried within about one to one and a half minutes of each
  scheduled attempt instead of up to an hour later, on the replica that armed it.
- A pre-ADR-0631 Yapily connection resumes on its next sync if the provider states it live; the console
  may show it as needing reconsent until that sync runs.
- A previous holder of a moved phone token gets an email when an email sender and the drain are
  configured, in the tenant's language.
- A tenant can subscribe to two more events when the integrity proof or access reviews run.

## Implementation notes

- `apps/operate-server/src/bank-feed-revocation-timers.ts` (new), `bank-feed-service.ts`
  (`confirmStoredExpiry`, `latestBalanceReadings`, `RevocationTimerPort`), `bank-feed-model.ts`,
  `bank-feed-yapily.ts`; wired in `node.ts`, stopped on shutdown.
- `device-token-store.ts` (`DeviceTokenContended`, `DeviceTokenTakeoverPreparer`),
  `device-token-routes.ts`, `notification-channel-copies.ts` (`prepare`), `notification-store.ts`
  (`prepareForTenant`), `builtin-notice-content.ts`.
- `integrations-platform-events.ts`, `integrations-model.ts`, `integrations-wiring.ts`,
  `integrity-verdict-store.ts`, `integrity-proof.ts`, `access-reviews-lifecycle.ts`;
  `packages/access-reviews-runtime-pg` (`onSealedWithin`, `onEvidenceSealed`);
  `packages/testing/src/strategy/webhook-event-producers.ts` (census 11 → 13).

## Verification

See the increment's report for the commands. Unit tests cover each part: the timers (floor, keep the
earlier, cap, fire, error, stop, bound, boot pass), the service arming and disarming them, the stored
expiry probe in its four outcomes, both balance cases, the prepared copy planner and writer, the
contended registration, the episode rule through the verdict store's fake, the seal hook, the two event
builders and the narrowed subscribable set. `operate-server` 9,380 tests, `operate-web` 5,819,
`testing` 840 (the workspace rules, including the webhook census and the refusal-catalog rule),
`access-reviews-runtime-pg` 205; all typecheck.

Live on PG 16 in compose order (`crossengin apply` 1,172 statements; `app-role.sql` reporting
`crossengin_app` with `superuser=f bypassrls=f`; `document-indexes` 74 of 74), the API started with the
shipped compose `command:` plus `--integrations --integrations-allow-loopback`, connected as
`crossengin_app` (boot line: confined on all 154 policied tables), with an SMTP relay and Expo declared:

- Two people in one company registered the same Expo token. The second registration moved it, and
  `meta.notification_dispatches` held two rows for the previous holder: the in-app
  `automation.device_token_moved` notice (`completed`) and its **email copy** (`en`, idempotency key
  `…#email`), picked up by the drain. The first registration and a repeat by the current holder
  recorded nothing.
- A webhook endpoint asking for `compliance.attestation_recorded` was refused 422
  `integration_events_invalid` (access reviews not mounted, so no producer here); one asking for
  `audit.high_severity_event` was created. A restart's integrity pass over the clean trail stored
  `verified` and delivered nothing. One anchored audit row was then edited as the owner; the next
  pass stored `compromised` and a signed `audit.high_severity_event` was **delivered** to the local
  receiver (`CrossEngin-Event`, `CrossEngin-Signature`, body carrying `anchorsTampered: 1`,
  `chainSequenceNumber`, no trail content). A further restart stored a second `compromised` verdict
  and delivered nothing more: one announcement per episode.
- Not verified live: the revocation timers and the Yapily expiry probe (bank feeds need provider
  stand-ins; covered by unit tests), and an email actually received (the SMTP relay pointed at a
  closed port, so the copy was planned and its send failed).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Revocation timers are per process; a replica that did not arm one leaves it to the hourly job. Is a shared due-work probe (owner-defined, like ADR-0623's) worth it for a rare retry? | Maintainers | 2027-03-31 |
| A pre-ADR-0631 Yapily connection reads as needing reconsent in the console until its next sync restates the dates. | Maintainers | 2027-03-31 |
| `PostgresEntityEventSink.emit` enqueues a job on the pool from inside a write effect (ADR-0422's shape); it was found, not changed. | Maintainers | 2027-03-31 |
| `tenant.created`, the three `deployment.*` events and `ai_architect.session_aborted` stay unproduced; should a platform-scope subscriber exist for `tenant.created`? | Maintainers | 2027-03-31 |
