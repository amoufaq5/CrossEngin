# ADR-0579: Notices reach the installed console as push notifications, without Firebase

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Deciders** | CrossEngin engineering |
| **Supersedes** | — |
| **Superseded by** | — |
| **Related** | ADR-0301, ADR-0310, ADR-0328, ADR-0335, ADR-0373, ADR-0500, ADR-0552, ADR-0566, ADR-0568, ADR-0569 |

## Context

ADR-0552 made the ERP console installable as an app, and ADR-0568 made the platform's own notices
reach people by email and text. What an installed app is expected to do — tell its person, on that
device, that something needs them — it could not: the only push sender in the binary is FCM
(ADR-0310), which needs a Firebase project and a device-token table nobody writes, and which
`deliverableChannels` already reports as unable to reach a recipient.

Every browser that can install the console speaks the open Web Push protocol instead: the browser
vendor runs a push service (Google's for Chrome and Edge, Mozilla's for Firefox, Apple's for Safari
on macOS 13+ and on iPhone/iPad 16.4+ once installed), hands a page a `PushSubscription` (an endpoint,
a P-256 public key and a 16-byte authentication secret), and accepts a POST to that endpoint carrying
a message encrypted to the key (RFC 8291) and authorised by a JWT signed with the site's own VAPID key
(RFC 8292). No account with anybody is needed.

Three constraints decided most of the design:

- **ADR-0310's rule.** A push body renders on a lock screen through somebody else's servers. A push
  payload may not vary with the notice's content. The fixed text and the two places it is enforced
  are below.
- **ADR-0552's rule.** The service worker caches nothing behind a session, so nothing the push path
  adds may either.
- **The drain addresses a recipient by one string** (`addressFor`), while one person may have
  several browsers.

## Decision

**Web Push is a second provider on the existing `push_mobile` channel.** `NOTIFICATION_CHANNELS` and
the catalog's channel CHECKs already admit `push_mobile`, and `PUSH_PROVIDERS` already names
`web_push`, so there is no contract or CHECK migration. When both are configured Web Push takes the
channel and FCM is skipped with a line saying so, because FCM has no address source in this binary.
`deliverableChannels` counts `push_mobile` only under the `web_push` provider, so the copy planner
and the channel survey stay true.

**The address is the person; the sender fans out.** For `push_mobile` the drain's address is the
recipient's user id, and only when they have at least one subscribed browser (the recipient query
reads an `EXISTS` over the new table, only when Web Push is configured). `WebPushChannelSender` reads
that person's subscriptions in the dispatch's tenant and sends to each, in parallel (a person has at
most ten, and each send is bounded at 10 s, so one slow push service cannot hold the drain for the sum
of them): delivered if any browser took
it, a retryable failure if one was only unreachable, dropped if all are gone. A 404 or 410 from a push
service deletes that subscription (row id *and* endpoint, so a concurrent re-subscribe of the same
endpoint is not removed).

**The payload is fixed and checked twice.** `webPushPayload(language, path)` builds
`{v, title, body, path, tag, lang, dir}` from the notice text in `WEB_PUSH_NOTICE` ("You have a new
notification in CrossEngin." / "لديك إشعار جديد في CrossEngin.") and a console path, and from nothing
else; `webPushPayloadViolations` refuses any departure before encryption (`push_payload_refused`).
The path is the notice's own console link (the same `href` the inbox uses) or `/notifications`,
accepted only as a same-origin path (`/` not followed by `/` or `\`, a closed character set, ≤512).
The service worker then **decides the words itself**: it shows its own copy of the fixed text in the
payload's language and reads only `lang` and `path` from the payload, re-checking the path before
opening it. A server that put something else in a payload still could not put it on a lock screen. A
test reads `public/sw.js` and asserts both texts match, so the two ends cannot drift.

**Which notices are pushed** is a fourth column in ADR-0568's copy table (`copies.push_mobile`):
design decisions, chat mentions, failed or dead-lettered jobs, rejected e-invoices, pharmacovigilance
deadlines, batch-balance drift and activities due — each a thing waiting on that person. Not pushed:
the unusual-entries scan and billing band (summaries; email carries them), a new job application (a
recruiter's queue, not an interruption) and both applicant notices (an applicant has no console). A
kind with an SMS copy is sent with `Urgency: high`; the rest `normal`.

**A catalog table holds the subscriptions.** `meta.notification_push_subscriptions` (162nd table):
`tenant_id`, `user_id` (`USER_OWNED_FK`, so it goes with the user), `endpoint` (≤2048), `p256dh`
(87 base64url characters, an uncompressed P-256 point), `auth_secret` (22 base64url characters),
timestamps; unique per (tenant, endpoint); tenant isolation as its only RLS arm; erased with the
company and not fenced. Not sealed: every subscription is made with this deployment's VAPID public
key, so a push service accepts a message for it only under a JWT signed with the private key, which
lives in the environment. At most 10 per person per tenant; a new one evicts the oldest in the same
transaction. An endpoint re-subscribed by another person in the same tenant moves to them (a shared
browser follows whoever turned notifications on last).

**Endpoints are allow-listed.** https on port 443, no credentials or fragment, and a host that is
one of the browser vendors' push services (`fcm.googleapis.com`, `updates.push.services.mozilla.com`,
`web.push.apple.com`, and the `*.push.services.mozilla.com`, `*.notify.windows.com` and
`*.push.apple.com` families). The check runs when a subscription is stored and again before every
send. Loopback http is admitted only with `WEB_PUSH_ALLOW_LOOPBACK` (development and the live check).
A server-side request to an arbitrary URL a browser hands over is the one thing this feature must not
become.

**Four routes, for the signed-in person** (`--preference-routes`, the same grant as the notification
settings page): `GET /v1/account/push` (whether push is configured, the VAPID public key, how many
browsers are subscribed), `PUT /v1/account/push/subscription`, `POST /v1/account/push/subscription/remove`
and `POST /v1/account/push/test` (the fixed notice to every subscribed browser, at most every 30 s).
A credential naming no person (an api-key, a service account, an agent) is refused `not_a_person`.
Turning a browser on is recorded in the audit trail before it lands (503 `audit_unavailable` if the
row cannot be written); turning one off is recorded after, best effort. The row names the push
service host, never the endpoint, which identifies one browser.

**The console.** `public/sw.js` handles `push`, `notificationclick` (focus an open console window and
navigate it, or open one) and `pushsubscriptionchange`; it caches nothing new. The notification
settings page gains **Notifications on this device**: turn on (the browser's own permission prompt,
then subscribe with the server key, replacing a subscription made under an older key), turn off, and
send a test. It says why it cannot work where it cannot: not configured on the server, a browser
without the Push API, notifications blocked in the browser, and on iPhone and iPad a Safari tab, which
must install the console to the home screen first (iOS/iPadOS 16.4+). A failure inside the browser
(its push service refusing the registration) is said as the browser's, not as a server refusal,
because the generic request-failure sentence would send the person to check whether the API is
running. English and Arabic.

**Configuration.** `WEB_PUSH_VAPID_PRIVATE_KEY` (the 32-byte P-256 scalar, base64url — a JWK `d`;
the public key is derived, so a mismatched pair cannot be configured) and `WEB_PUSH_VAPID_SUBJECT`
(`mailto:` or `https:`), both from the environment and never argv (ADR-0301). Either without the
other, a placeholder, a key that is not a P-256 scalar or a bad subject is refused at boot with a line
naming the variable, and push is left off; the refusal never echoes the key. The boot line
`[web-push]` says either way whether push to the console is configured.

## Alternatives considered

- **A new `web_push` channel beside `push_mobile`.**
  - **Pros:** separates a browser from a native app.
  - **Cons:** a contract enum member and a CHECK on four catalog columns that `apply` would have to
    widen on every deployment, a preference column nobody asked for, and a second channel the survey,
    copies and preferences would each have to learn.
  - **Why not:** `push_mobile` already names the thing a person experiences, and `web_push` already
    exists as its provider. Nothing in the binary sends native push today.

- **Keep the endpoint as the dispatch's address, one dispatch per browser.**
  - **Pros:** one delivery row per browser; the drain's existing retry per address.
  - **Cons:** the copy planner writes one copy per notice, before the drain resolves recipients;
    multiplying copies by browsers needs the subscription list at write time and makes a person with
    three browsers three dispatches for one notice.
  - **Why not:** the fan-out belongs to the sender, which is the only place that knows browsers.

- **A third-party push library (`web-push`).**
  - **Pros:** widely used.
  - **Cons:** a runtime dependency in a package whose senders have none; everything it does is ECDH,
    HKDF, AES-128-GCM and an ES256 JWT, all in `node:crypto`.
  - **Why not:** the implementation reproduces RFC 8291's published test vector byte for byte.

- **Seal the subscription keys under a per-tenant derived key.**
  - **Pros:** a database reader could not encrypt to a browser.
  - **Cons:** a second secret to manage for no gain: without the VAPID private key no push service
    accepts the request, and with it the attacker already holds more than the subscription.
  - **Why not:** sealing protects nothing the VAPID binding does not.

## Consequences

- **Positive:** an installed console receives a push for the notices that wait on its person, with
  no Firebase project and nothing on a lock screen beyond one fixed sentence.
- **Negative:** a person cannot choose which kinds are pushed, only whether this browser receives
  them; per-kind choice lives on the in-app/email/text matrix (ADR-0569), which does not show push.
  One more catalog table, so an upgraded database needs `crossengin apply`.
- **Neutral:** a deployment that configured FCM and not Web Push sends nothing on `push_mobile`, as
  before (no copy is written there, and the channel survey says so as it does for an unconfigured
  email or text channel); one that configures both now uses Web Push. A person's push subscriptions
  are erased with the company (they carry `tenant_id`) and with the person (`ON DELETE CASCADE`).
- **Reversibility:** unset the two variables and push stops; the table and routes stay, harmless.

## Implementation notes

- `packages/notification-providers/src/push-web.ts`: RFC 8291 encryption and decryption, VAPID
  JWT and header, `WebPushClient` (never throws; `redirect: "manual"`, 10 s timeout), outcome
  classification (404/410 gone; 413, 400, 401/403 rejected; 429 and 5xx retryable), the endpoint fence.
- `apps/operate-server`: `web-push-notice.ts` (the payload and its check), `web-push-env.ts`,
  `web-push-sender.ts`, `push-subscription-store.ts`, `push-subscription-routes.ts`; the copy table,
  `deliverableChannels`, the drain's `addressFor`, the recipient query and the survey's `push_mobile`
  row in their existing files.
- `meta.notification_push_subscriptions` is appended at the end of `META_TABLES`.
- Generate a key: `node -e "console.log(require('crypto').generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'jwk'}).d)"`.
  Replacing it orphans every subscription; browsers subscribed under the old key are shown "set up
  under an older server key" and must turn notifications off and on.

## Verification

Live on PostgreSQL 16 in compose order (`crossengin apply` — 1063 statements on a fresh database —,
`app-role.sql`, `column-schema`, `eraser-role.sql`, `document-indexes`), the API connected as the
confined `crossengin_app` role (`app-role` reported DML on 137 of 162 tables, superuser and
bypassrls false) with the shipped compose `command:` and `WEB_PUSH_VAPID_PRIVATE_KEY`,
`WEB_PUSH_VAPID_SUBJECT` and `WEB_PUSH_ALLOW_LOOPBACK=1`, and a local HTTP server playing the push
service, 28 of 28 checks: the boot line named the configuration; a person subscribed a key pair
generated in the harness (a foreign endpoint `400 push_endpoint_refused`, bad keys
`400 push_subscription_invalid`); a second person mentioned them in a chat channel and the drain
copied the in-app notice to `push_mobile`; the stand-in received `POST` with
`Content-Encoding: aes128gcm`, `TTL: 86400`, `Urgency: normal` and `Authorization: vapid t=…, k=…`
whose `k` is the published key and whose ES256 JWT verifies under it (`aud` the stand-in's origin,
`sub` the configured contact); the body decrypted with the subscription's private key to
`{"v":1,"title":"CrossEngin","body":"You have a new notification in CrossEngin.","path":"/chat?channel=…&message=…",…}`,
containing none of the message's text or either person's name; the delivery row read
`push_mobile / web_push / delivered`; a test send while the stand-in answered 410 reported
`{"devices":1,"gone":1}` (the Arabic notice, opening `/account/notifications`) and the subscription
was gone from the table; a second test within 30 s was `429 push_test_too_soon`; the audit trail held
`account.push_subscribed` / `account.push_unsubscribed` rows naming the push service host and no
endpoint. In headless Chromium against `next start`: the settings page showed the panel with the
service worker registered; turning it on showed the browser's own refusal (headless Chromium reaches
no push service from here) rather than a server error; an iPhone Safari user agent was told to install
the console first; the Arabic page rendered right to left; and a push delivered to the real service
worker through the DevTools protocol, carrying an invoice number and an amount as its title and body,
was shown as the fixed Arabic line with the path kept, and an unreadable push as the fixed English
line opening `/notifications`.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Show push on the per-kind preference matrix, so a person can mute a kind on push only. | Engineering | 2027-03-31 |
| Remove this browser's subscription on sign-out (today it keeps receiving the fixed notice until turned off or its endpoint goes). | Engineering | 2027-03-31 |
| A key rotation path that re-subscribes browsers rather than orphaning them. | Engineering | 2027-06-30 |
| Not verified against a real push service from this environment (Google's, Mozilla's or Apple's); the live check used a local stand-in. | Engineering | 2027-01-31 |
| A subject access export (ADR-0488) does not list a person's push subscriptions. | Engineering | 2027-03-31 |
| A stored subscription the endpoint fence no longer admits (say after `WEB_PUSH_ALLOW_LOOPBACK` is unset) is refused at every send and never removed. | Engineering | 2027-03-31 |

## References

- RFC 8030 (Generic Event Delivery Using HTTP Push), RFC 8291 (Message Encryption for Web Push),
  RFC 8188 (Encrypted Content-Encoding for HTTP), RFC 8292 (VAPID).
- Apple: "Sending web push notifications in web apps and browsers" (iOS/iPadOS 16.4, home-screen web apps).
- ADR-0310 (a push payload may not vary with content), ADR-0552 (the installable console), ADR-0568
  (the copy table), ADR-0569 (own notification settings).
