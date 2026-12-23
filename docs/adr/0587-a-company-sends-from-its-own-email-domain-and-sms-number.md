# ADR-0587: A company sends from its own email domain and SMS number

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Deciders** | CrossEngin engineering |
| **Supersedes** | — |
| **Superseded by** | — |
| **Related** | ADR-0301, ADR-0302, ADR-0313, ADR-0328, ADR-0333, ADR-0389, ADR-0396, ADR-0490, ADR-0530, ADR-0567, ADR-0568, ADR-0569, ADR-0572 |

## Context

Every company's notices left one SES identity and one Twilio number. `delivery-senders-env.ts` reads
flat process-wide variables (`SES_FROM_ADDRESS`, `TWILIO_FROM_NUMBER`, …) with no tenant parameter
anywhere in resolution, so a customer of company A received A's invoices and alerts from the
platform's address, under A's display name at best (ADR-0568 added the name, never the address).
Register P1.14 records this as a commercial blocker on its own: a company that has told its
customers to trust mail from its own domain cannot use the platform's notices at all.

Three facts shaped the design:

- The drain asks the registry for **one sender per channel** and hands it a `SendRequest` that
  already carries `tenantId`. So routing per company does not need a second registry or a change to
  the drain: it needs a sender that looks the company up.
- An SES **domain identity is account-wide**. If company A and company B both claimed `acme.com`
  in the platform's one SES account, both would see it verified the moment either added the DNS
  records — so whoever controls a domain's DNS, the other company would inherit a verified sender it
  never proved. The same holds for an identity an operator created by hand.
- A company's own Twilio **subaccount** is authenticated by its auth token, which is the account's
  root credential. It must be stored to send, and it must never leave the server.

## Decision

`--message-senders` (off by default; needs a Postgres store) gives each company **Settings → Email
and SMS sender**, and replaces the registry's email and SMS senders with routing ones that pick the
company's sender per dispatch.

**One table**, `meta.tenant_message_senders` (172nd): one row per company, tenant isolation only,
erased with the company. `email_mode` (`platform` | `own_domain`) and `sms_mode` (`platform` |
`assigned_number` | `subaccount`) are what the drain obeys; the domain, its SES status and DKIM
tokens, the assigned number and the subaccount are configuration that takes effect only when a mode
names it. Two unique partial indexes are the cross-company fences: one domain per company, one
platform number per company. A unique index is enforced across tenants whatever row security a
session is under, so the claim is decided by the database rather than by a read this session's
policy could narrow (ADR-0389).

**Email from a company's own domain, in the platform's SES account.** The administrator enters a
domain and a From address at it. The server calls SES v2 `CreateEmailIdentity`, signed with the
platform's credentials, **inside the transaction that writes the claim**, so a refused create leaves
no claim; it stores the three Easy DKIM tokens, and the console shows the three CNAME records to add.
*Check now* calls `GetEmailIdentity` and records the status. `own_domain` may be chosen only while
the status is `verified`, decided in the `UPDATE`'s own predicate. Three refusals keep the shared
account safe: the platform's own sending domain (`sender_domain_reserved`); a domain another company
claimed (`sender_domain_claimed`, from the unique index); and a domain SES already holds that this
company did not create (`sender_domain_identity_exists`, from SES's `AlreadyExistsException`) —
adopting it would hand over a verified status nobody proved here. Releasing a domain deletes its SES
identity before the release commits, so the next claimant must prove it again.

**SMS from an assigned number or the company's own Twilio account.** A platform operator assigns one
of the platform account's own numbers (`PUT /v1/platform/tenants/{id}/message-sender/sms-number`,
`--platform-admin-role`; the number is checked against the platform account's `IncomingPhoneNumbers`
first). Or the administrator enters a subaccount SID, its auth token and a number; the server checks
with Twilio that the credential authenticates, the account is active and owns the number before
anything is saved.

**The token is sealed under its own secret.** `MESSAGE_SENDER_SECRET` (environment only, ADR-0301)
with a new HKDF label `crossengin.message-sender-sealing.v1`, tenant-salted, and AES-256-GCM with the
tenant and the account SID in the associated data, so a copied row does not open. Its own variable
rather than `WEBHOOK_SECRET` for `WEBHOOK_SEALING_KEY_DERIVATION_INFO`'s reason: rotating an
unrelated variable must not strand every company's texts, and one leaked deployment secret must not
open another's columns — and `WEBHOOK_SECRET` is required only by `--integrations`, which a
deployment using this need not mount. Only the subaccount needs it: a company's own domain stores no
secret at all. Without it, saving a subaccount is refused `message_sender_secret_unset`; a weak value
refuses the boot. No route returns the token, no audit row carries it, and no error message names it.

**When the platform's sender is used, and when it is not.** A company with nothing configured, or
whose mode is `platform`, is sent from the platform's sender exactly as before. A company that chose
its own domain or account is **never sent from the platform's instead**: if SES later reports the
domain unverified, its email fails `tenant_sender_unverified`; if its token does not open (the secret
was rotated or unset), its texts fail `tenant_sender_unusable`. Both are retryable failures, so a
check that turns verified again within the drain's backoff ladder still delivers, and one that does
not ends `dropped` with that code. The reason is the one the company gave by switching: it told its
customers where mail from it comes from, and a silent fallback would send its invoices and security
alerts from an address it told them to distrust. Because choosing `own_domain` is refused until the
domain is verified, the refusal arm is reachable only when verification is lost later.

**The grant is `--admin-role`**, the settings grant (ADR-0396): the sender is how the company
presents itself, set by the administrator who sets `notifications.emailFromName` beside it, and
ADR-0567's integrations made the same choice. Every change needs a person and is recorded in the
company's audit scope before it lands (503 `audit_unavailable` otherwise, ADR-0313). The exception
is the platform number: the platform owns and pays for it, so assigning one is the operator's act.

**Bounces keep their attribution.** A company's domain is an identity in the platform's account, so
SES events still reach the platform's configuration set, carrying the `tenant_id` tag every send
already has. A company-routed text asks for the platform's `TWILIO_STATUS_CALLBACK_URL` with
`crossengin_tenant=<id>` added, so the edge that re-signs bounces can name the tenant without a
lookup.

**Voice stays on the platform's number** for every company: an assigned number may be
messaging-only, and a subaccount's voice caller id is a separate decision (ADR-0328's reason a voice
number is never inherited).

## Alternatives considered

- **Fall back to the platform's sender whenever the company's is unusable.**
  - **Pros:** no notice is ever held.
  - **Cons:** a company that switched to its own domain would see some of its notices leave under
    the platform's address with no signal, and its customers have been told to distrust that.
  - **Why not:** the brief named this case; a refusal recorded on the delivery row is visible, a
    fallback is not. Before switching there is nothing to fall back *from*: the mode stays `platform`
    until the domain is verified.

- **Adopt an SES identity that already exists for the domain.**
  - **Pros:** an operator who verified a domain by hand would not need to delete it.
  - **Cons:** SES identities are account-wide, so the company claiming it would inherit a verified
    status it never proved, and so would a squatter claiming a customer's domain.
  - **Why not:** refused by name; the operator deletes it in SES and the company claims it again.

- **Seal the subaccount token under `WEBHOOK_SECRET`.**
  - **Pros:** one secret fewer to set.
  - **Cons:** couples two unrelated rotations, and requires `--integrations`' secret on a deployment
    that may not use integrations.
  - **Why not:** every other sealed column in this repository has its own label and variable
    (ADR-0530, ADR-0543, ADR-0567); this follows them.

- **Let a company type in any platform-owned number.**
  - **Pros:** no operator step.
  - **Cons:** two companies could pick one number, and a company could pick a number the platform
    uses for its own pages.
  - **Why not:** the platform owns the number, so the platform assigns it; the unique index stops
    two companies holding one.

- **A dedicated grant (`--message-sender-role`).**
  - **Pros:** a sender could be delegated without the rest of the settings.
  - **Cons:** a second flag for one company setting that sits beside `notifications.emailFromName`.
  - **Why not:** ADR-0396 and ADR-0567 set the precedent; a dedicated grant can be added if asked.

## Consequences

- **Positive:** a company's notices can leave its own domain and number; a company that configured
  nothing is unaffected; no secret of a company's ever leaves the server.
- **Negative:** a company in `own_domain` whose domain stops verifying receives no notice email until
  it is fixed, by design. One more deployment secret for the subaccount option. A refused claim (a
  domain another company holds, a number assigned elsewhere) is still recorded in the audit trail as
  attempted, because the record comes before the write.
- **Neutral:** voice is unchanged; a deployment not passing `--message-senders` is unchanged.
- **Reversibility:** drop the flag and every company is sent from the platform's sender again; the
  rows stay. Released domains are deleted from SES, so a released claim cannot be undone without
  re-adding DNS records.

## Implementation notes

- `apps/operate-server/src/message-sender-model.ts` — modes, statuses, normalisers, DKIM records,
  sealing, the view (the token is not in it).
- `message-sender-store.ts` — `PostgresMessageSenderStore`, every statement under the row's own
  tenant context (the operator's assignment included, ADR-0333).
- `message-sender-providers.ts` — `SesIdentityClient` (create/get/delete, SigV4 with the platform's
  credentials) and `TwilioAccountChecker` (account + owned number).
- `tenant-message-senders.ts` — `TenantRoutedEmailSender`, `TenantRoutedSmsSender`,
  `MessageSenderDirectory` (30 s cache, forgotten on every change in this process) and
  `installTenantRouting`, installed in `node.ts` right after the registry is built, so the drain and
  the phone-confirmation texts (ADR-0572) route alike.
- `message-sender-routes.ts` — eight tenant routes under `/v1/admin/message-sender` and the
  operator's number route; refusal codes in `MESSAGE_SENDER_ROUTE_REFUSALS`, each with an English and
  Arabic catalog entry.
- `delivery-senders-env.ts` returns the platform's SES and Twilio settings (`platform`) and
  `sesSenderFrom`, so a company's sender reuses the platform's account and configuration set.
- `@crossengin/crypto`: `MESSAGE_SENDER_SEALING_KEY_DERIVATION_INFO`, `parseMessageSenderSecret`,
  `deriveMessageSenderSealingKey`.
- Console: `/admin/message-sender` and a sidebar link, English and Arabic.
- An upgraded database needs `crossengin apply` for the new table.

**Verified live** on PostgreSQL 16 with the API as `crossengin_app` and the shipped compose command
plus `--message-senders`, SES and Twilio pointed at a local stand-in (`SES_ENDPOINT_URL`,
`TWILIO_BASE_URL`): company A claimed `acme-mail.example` (DKIM records shown), claiming the
platform's domain and B claiming A's domain were refused, and switching to `own_domain` while pending
was refused 409; a chat-mention email for A and for B both left `noreply@platform.example`; after the
stand-in verified the domain and A switched, A's next email left `Acme Notices
<notices@acme-mail.example>` with A's reply-to and its `tenant_id` tag while B's still left the
platform's address; when SES then reported the domain failed, A's next email was recorded
`failed / tenant_sender_unverified` and nothing was sent. A's subaccount was refused with a wrong
token and with an unowned number, then saved; A's phone-confirmation text was sent with the
subaccount's SID and credential from its number, with `crossengin_tenant` on the callback; B's went
from the platform's number, and after the operator assigned B a number and B switched, from that
number. Assigning the same number to A was refused, and B's administrator could not assign one. The
subaccount token, `MESSAGE_SENDER_SECRET`, the AWS secret and the platform's Twilio token appeared in
no response, no API log line, no audit row and no table column in plaintext. Not verified against
real SES or Twilio.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A subaccount's status callbacks are signed by Twilio with the **subaccount's** token, which the edge that re-signs bounces does not hold, so such a company's carrier failures do not reach the bounce webhook. Verify the callback in the server, or hand the edge a per-tenant secret? | engineering | 2027-02-01 |
| Nothing re-checks a verified domain on a schedule; it changes only when an administrator presses *Check now* or SES refuses a send. Add a daily re-check job? | engineering | 2027-02-01 |
| An unverified claim can squat a customer's domain indefinitely; the operator can only clear it with SQL. Add an operator release route, or let an unverified claim lapse? | engineering | 2027-02-01 |
| Voice from a company's own number. | product | 2027-03-01 |
| The routes take no `If-Match`; two administrators editing at once see the last writer win. | engineering | 2027-03-01 |
| If SES created an identity and the claim's commit then failed, the identity is left with no claim and a retry is refused `sender_domain_identity_exists`. | engineering | 2027-03-01 |

## References

- Amazon SES API v2: `CreateEmailIdentity`, `GetEmailIdentity`, `DeleteEmailIdentity`, Easy DKIM.
- Twilio REST: Accounts, IncomingPhoneNumbers, Messages; subaccounts.
- ADR-0301 (secrets from the environment), ADR-0567 (sealed integration secrets), ADR-0568 (notice
  copies), ADR-0572 (phone confirmation), register P1.14.
