# ADR-0605: Every declared notification provider has a client, chosen one per channel

| | |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Deciders** | CrossEngin maintainers |
| **Supersedes** | — |
| **Superseded by** | — |
| **Related** | ADR-0274, ADR-0301, ADR-0302, ADR-0310, ADR-0327, ADR-0328, ADR-0329, ADR-0568, ADR-0579, ADR-0587 |

## Context

Register item P1.14. `@crossengin/notifications` declares sixteen providers across four channels:
email (`smtp_relay`, `sendgrid`, `mailgun`, `ses`, `postmark`), SMS (`twilio`, `vonage`, `aws_sns`,
`messagebird`, `aws_pinpoint`), push (`fcm`, `apns`, `expo`, `web_push`) and voice (`twilio_voice`,
`vonage_voice`). Six had a client: SES, Twilio SMS, Twilio Voice, FCM and Web Push. The other ten were
names in an enum. A deployment whose mail goes out through its own relay, SendGrid, Mailgun or Postmark,
or whose texts go through Vonage, SNS or Bird, could not send anything but in-app notices.

Three further things were missing around the clients:

- **Choosing.** `buildSenderRegistryFromEnv` built every sender whose variables were complete and pushed
  them all into a registry that holds one sender per channel. With two email providers there was no rule
  for which one served, and nothing said which one did.
- **Provider status.** Only SES, Twilio and Twilio Voice had a bounce or status webhook parser. A hard
  bounce reported by any other provider never became a suppression, so a dead address was retried for
  ever.
- **`Retry-After`.** A 429 from a provider was retried on the drain's own ladder (30 s, 60 s, ...),
  however long the provider asked us to wait.

Two of the declared vendors have moved since the vocabulary was written. MessageBird became Bird, and its
SMS API is now `POST https://{us1|eu1}.platform.bird.com/v1/sms/messages` with a regional `bk_…` key.
Amazon Pinpoint's SMS sending moved to AWS End User Messaging SMS (`PinpointSMSVoiceV2.SendTextMessage`),
and Pinpoint's engagement features reach end of support on 30 October 2026.

## Decision

**Every declared provider has a client** in `packages/notification-providers`, with no runtime
dependencies and an injectable `fetch`, behind the same `ChannelSender` contract as the existing ones:

- **SMTP relay** (`smtp-client.ts`, `email-mime.ts`, `email-smtp.ts`) over `node:net` and `node:tls`:
  `starttls` (default, port 587), implicit `tls` (465) or `none` (25). In `starttls` mode a server that does not offer
  STARTTLS is refused, and the upgraded socket checks the certificate against the configured host
  (node would otherwise check it against `localhost`). AUTH PLAIN or LOGIN, and credentials are refused
  over a connection that is not TLS. Dot-stuffing, a message size limit of our own plus the server's
  advertised `SIZE`, `SMTPUTF8` required for a non-ASCII address, bounded reply lines. One connection per
  message: no pipelining and no pool. The message is MIME with base64 parts, `multipart/alternative`
  when there is HTML, RFC 2047 subjects, and the existing header sanitiser.
- **SendGrid** (v3 Mail Send), **Mailgun** (messages API, EU host by `MAILGUN_BASE_URL`), **Postmark**
  (`/email`, message stream defaulting to `outbound`).
- **Vonage SMS** (`/sms/json`), **Amazon SNS** (`Publish`, SigV4 with the existing signer),
  **AWS End User Messaging SMS** under the stored name `aws_pinpoint`, **Bird** under the stored name
  `messagebird`. The stored names stay because they are values in the dispatch ledger and the provider
  column; the clients speak the current APIs and their module headers say so.
- **APNs** with token authentication: an ES256 provider JWT signed with `node:crypto`, reused for 50
  minutes and discarded when Apple says it expired or is invalid, sent over HTTP/2 with `node:http2`.
  **Expo** push. **Vonage Voice** (Voice API calls with an inline `talk` action, an RS256 application JWT).

Every client classifies a failure the same way: 429 or a throttling code is `rate_limited`, a 5xx is
`failed`, a named permanent-recipient code is `bounced_hard`, a configuration code or 401/403 is `failed`
(ADR-0274's rule, because a revoked key is fixed by an operator, not by giving up on the message), and any
other 4xx is `dropped`. A transport error propagates, so the drain records `sender_threw`. No client puts
message text, a recipient's address or provider prose into an error message, and no credential into
anything. `SendResult` gains an optional `retryAfterMs`, parsed from `Retry-After` and capped at the
drain's one-hour ceiling, and `planRetry` uses it to move the next attempt **later, never earlier**.

**One provider per channel, from the environment only.** `NOTIFICATION_EMAIL_PROVIDER`,
`NOTIFICATION_SMS_PROVIDER`, `NOTIFICATION_PUSH_PROVIDER` and `NOTIFICATION_VOICE_PROVIDER` name the
provider, or `none`. Each provider's settings are variables with its own prefix
(`apps/operate-server/src/delivery-providers-env.ts`); secrets never come from argv (ADR-0301). The rule:

1. A named provider that this binary does not build, or that is not fully configured, **refuses the
   boot** with the reason. Other providers' settings beside it are named as ignored.
2. With nothing named, the provider is inferred when exactly one provider's own variables are present.
   The shared AWS credentials are evidence for no provider, because SES, SNS and End User Messaging all
   use them.
3. Two providers' settings on one channel with none named **refuses the boot**. The one exception is
   Web Push beside FCM, which ADR-0579 already resolved in Web Push's favour.
4. An inferred provider that ADR-0605 added and that is half configured refuses the boot. An inferred
   SES, Twilio, Twilio Voice, FCM or Web Push that is half configured keeps costing its channel with a
   warning, which is what every boot before this did.

The choice is said: a `[notify] providers: email via sendgrid (declared), sms via vonage (inferred)` boot
line, and the channel survey names the provider (`email via sendgrid: delivers …`).

**Status webhooks for the providers that send them**, in the existing bounce webhook pattern: new sources
`sendgrid`, `mailgun`, `postmark`, `vonage` and `aws_sms` on `/v1/notifications/bounces/{tenant}/{source}`,
behind the platform signature (the edge verifies the provider's own signature and re-signs the body, as for
SES and Twilio). Each recogniser maps only events that mean a recipient is unreachable or opted out:
SendGrid `bounce`/`spamreport`/`unsubscribe`/address-`dropped`, Mailgun permanent `failed`/`complained`/
`unsubscribed`, Postmark `HardBounce`/`SpamComplaint`/`SubscriptionChange`, Vonage delivery receipts with
error codes 3 and 9 (hard) and 4 (opted out), and AWS End User Messaging SMS events `INVALID` (hard) and
`BLOCKED` (opted out), bare or wrapped in an SNS notification. A transient signal suppresses only when
`transientSuppressionHours` is configured, as before. A batch with nothing suppressible answers 422.
Amazon SNS SMS has no per-message receipt over HTTP (its delivery logs go to CloudWatch), so it has no
source, and the boot says so.

**A company's own sender stays SES and Twilio only** (ADR-0587). A company's domain is an identity in the
platform's SES account and its number is the platform's Twilio account or a subaccount. With email or SMS
going through another provider, every company sends from the platform's address and number; the
`[message-senders]` boot line says so, and the routes' refusal now reads "this deployment does not send
email through Amazon SES" rather than "sends no email".

Push through APNs, Expo or FCM registers on `push_mobile` and delivers nothing, because no table holds a
native device token. The boot says so for APNs and Expo, and `deliverableChannels` leaves all three out of
every copy policy, as it already did for FCM.

## Alternatives considered

- **A mail library for SMTP** (nodemailer). Pros: mature. Cons: the package's rule is zero runtime
  dependencies, and the parts we need (one message per connection, STARTTLS, two AUTH mechanisms, size
  and SMTPUTF8 checks) are a few hundred lines that the tests drive against a real socket. Why not: the
  dependency would be larger than the code it replaces.
- **Build every configured provider and pick the first.** Pros: no new variables. Cons: the order would
  decide where mail goes, and nobody reads an order. Why not: it is the defect this fixes.
- **Refuse the boot on any half-configured provider, including the five that existed.** Pros: one rule.
  Cons: an existing deployment with a stray `SES_REGION` that booted yesterday would not boot today, for
  a channel it is not using. Why not: the refusal is reserved for configurations the operator named or
  that ADR-0605 introduces.
- **Remove `messagebird` and `aws_pinpoint` from the vocabulary.** Pros: names match vendors. Cons: both
  are stored values in the dispatch ledger and delivery rows. Why not: the current APIs exist, so the
  clients speak them under the old names and say so.
- **Verify each provider's native signature in the API.** Pros: no edge needed. Cons: five more signature
  schemes (SendGrid ECDSA, Mailgun HMAC, Postmark basic auth, Vonage JWT, SNS certificate chains) and
  their key distribution in the request path. Why not: the bounce webhook already has one contract, the
  platform signature, and the edge is where provider secrets live today.

## Consequences

- **Positive:** a deployment can send email, SMS and voice through any declared provider, says which one,
  and suppresses addresses the provider reports dead. A provider's `Retry-After` is respected.
- **Positive:** an ambiguous or half-written notification configuration stops the boot with the reason
  instead of silently sending through whichever provider won.
- **Negative:** more variables to document (`deploy/.env.example`, forwarded by `deploy/docker-compose.yml`).
- **Negative:** a deployment that had a new provider's variables set by accident now refuses to boot until
  it names a provider or `none`.

## Verification

Package: `@crossengin/notification-providers` 20 test files, 730 tests, typecheck clean. The SMTP tests run
a loopback SMTP sink, including a STARTTLS upgrade with a generated certificate, AUTH PLAIN and LOGIN, a
refused untrusted certificate, a `SIZE` refusal and a `550 5.1.1` recipient. The APNs test runs a local
HTTP/2 server. App: `@crossengin/operate-server` 291 files, 8,788 tests; one timing test
(`activation-check`, "costs a few milliseconds") failed under load in the full run and passes alone.
`@crossengin/testing` 840 tests.

Live, on PostgreSQL 16 in compose order (`crossengin apply` 1,133 statements, `app-role`, `eraser-role`,
`document-indexes` 71 of 71), with the API as `crossengin_app` and the shipped compose command, minus the
AI, FX, checkpoint and integrity-proof flags (no model, no network, no chain key here), with
`--bounce-webhook`, a 3 s drain and `--scheme http`:

- SES and SendGrid settings with no provider named: the API exited 1 with `email has settings for ses and
  sendgrid; set NOTIFICATION_EMAIL_PROVIDER …`. `SENDGRID_API_KEY` alone: exit 1 naming
  `SENDGRID_FROM_ADDRESS`. `NOTIFICATION_SMS_PROVIDER=sendgrid`: exit 1 listing the SMS providers. No
  credential value appeared in any of the three logs.
- `NOTIFICATION_EMAIL_PROVIDER=smtp_relay` against a local SMTP sink with STARTTLS (a self-signed
  certificate trusted through `SMTP_TLS_CA`) and AUTH, and Vonage inferred against a local HTTP stand-in.
  The boot printed `[notify] providers: email via smtp_relay (declared), sms via vonage (inferred)`. A
  tenant, two users and a chat mention produced a real SMTP exchange (`EHLO`, `STARTTLS`, `EHLO`,
  `AUTH PLAIN`, `MAIL FROM … SIZE=1973 BODY=8BITMIME`, `RCPT`, `DATA`) carrying a MIME message with the
  dispatch and tenant headers, and a delivery row `smtp_relay / delivered / SINK123`. Setting a phone sent
  the confirmation text through the Vonage stand-in.
- Signed status webhooks: an unsigned Vonage receipt 401; signed Vonage (JSON and form), SendGrid,
  Postmark, Mailgun and AWS SMS events wrote seven suppressions attributed `provider:<source>`; a SendGrid
  batch of only `delivered` answered 422.
- With SendGrid named and its stand-in answering 429 `Retry-After: 600`, the delivery row read
  `rate_limited / 429 / sendgrid_throttled` with the next attempt ten minutes after the send.

Not verified: any real provider API. The request and response shapes come from each vendor's public
documentation and are checked only against stand-ins.

## Open questions

- A device-token table, so APNs, Expo and FCM can reach a phone app.
- Vonage Voice call events are not parsed, so a dead number reached only by voice is never suppressed.
- Native signature verification for the five new webhook sources, if an edge that re-signs is too much to
  ask of a deployment.
- SMTP: no XOAUTH2, no DSN requests, no pooling of connections.
- A company's own sender through a provider other than SES or Twilio.
