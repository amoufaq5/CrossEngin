# ADR-0572: Notification follow-ups — a person's language, a confirmed phone, one-click unsubscribe, read state for everyone

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0568, ADR-0569, ADR-0571, ADR-0532, ADR-0476, ADR-0456, ADR-0570, ADR-0482 |

## Context

ADR-0568 gave the platform's own notices email and text copies, ADR-0569 gave each person their own
notification settings and phone number, and ADR-0571 wrote to applicants. Four things were left
wrong or missing.

1. **Every email and text went out in the tenant's language, whatever the reader chose.** The
   console's language is a per-browser cookie (ADR-0532); a notice is rendered by the drain minutes
   later with no browser in sight, so `builtinNoticeContent` read `dispatch.locale` — the language
   the dispatch was recorded in — and nothing else. An Arabic-reading person in an English-speaking
   company was mailed in English after choosing Arabic everywhere they could.
2. **An unverified number received alerts.** `PUT /v1/account/phone` stored what a person typed and
   the drain's SMS addressing read `meta.users.phone_e164` directly. A typo sent somebody's security
   alerts to a stranger, and an operator-provisioned number was treated as the person's own. ADR-0569
   recorded this as its open question and said so on the page.
3. **The unsubscribe header pointed at a page behind a sign-in.** ADR-0568's `List-Unsubscribe:
   <…/account/notifications>` is something a person can follow and a mailbox provider cannot act on,
   and bulk-sender rules now expect RFC 8058 one-click.
4. **The inbox's read state needed a role list.** `--read-state-role` was a list the compose file had
   to keep in step with every role any notice can reach — nine of them by ADR-0570, each added in the
   increment that started notifying it — and a notice to a role left off was read by no one. The
   grant is a person's access to their own inbox, which is ADR-0569's argument for
   `--preference-any-person`.

## Decision

**1. A person's language is stored on their user record and chosen per recipient at send time.**
`meta.users.preferred_locale` (nullable TEXT, a BCP 47-shaped CHECK). `GET`/`PUT
/v1/account/language` (`account-language-routes.ts`) reads and writes the caller's own, under the
preference routes' grant: the subject is the credential, a body naming one is 400, a credential naming
nobody is 403 `not_a_person`, and a language no notice is written in (anything but `en`, `ar` or
`null`) is 400 `language_unsupported` rather than stored and silently ignored. Not audited: a language
changes which words a notice is in, not whether or where it goes. The console writes it when the
person changes the console's language (`chooseLocale`, best-effort with a 2-second bound) and on the
notification settings page. The recipient resolver reads `u.preferred_locale` into
`ResolvedRecipient.locale`; the drain now renders content **per recipient**
(`DispatchContentSource(dispatch, recipient?)`, `ContentRecipient {userId, locale}`), and
`builtinNoticeContent` writes in the recipient's language, then the dispatch's, then English. The
sender identity is read once per dispatch (a `WeakMap`), not per recipient. A tenant-authored template
ignores the recipient, as before.

**2. A number is confirmed by a six-digit code before anything is texted to it.**
`meta.user_phone_verifications` (one row per person: the number the code was sent to, the code's
**hash**, its expiry, failed attempts, the send window, and `confirmed_at`), with a table CHECK that a
live code and a confirmation never coexist. A number is confirmed iff `confirmed_at` is set **and** the
row's number equals the user's current number, so changing the number unconfirms it with no second
write (`phoneConfirmed`, and `confirmedPhoneOf` over the resolver's row). The resolver outer-joins the
row and puts only a confirmed number in `phoneE164`, which is the one value the drain's SMS and voice
addressing read. Setting a number texts a code through the registered SMS sender (a send, not a
dispatch, so it is in no ledger); `POST /v1/account/phone/code` re-sends, `POST
/v1/account/phone/confirmation {code}` confirms. Codes are HMAC-SHA256 under a key derived from the
credential pepper with its own HKDF label (`crossengin.phone-verification.v1`, salt = the user id),
named by pepper version so a rotation keeps them checkable; they expire after 10 minutes, allow 5
tries (the try is spent **before** the comparison, in one conditional `UPDATE`), and are re-sent at
most once a minute per number and 5 times a day per person — both limits enforced in the recording
statement's `ON CONFLICT … DO UPDATE … WHERE`, so the decision is the write. Confirming is audited
before it lands (`account.phone_confirmed`, without the number). With no SMS sender the number is
kept unconfirmed and the read route says `verification: "sms_not_configured"`; with no credential
pepper, `"unavailable"`. Refusals: `phone_code_malformed`, `phone_code_wrong` (with `attemptsLeft`),
`phone_code_absent`, `phone_already_confirmed`, `phone_number_absent`, `phone_code_rate_limited`
(429 with `Retry-After`), `phone_code_not_sent` (502), `phone_sms_not_configured`,
`phone_verification_unavailable` (503). The code text is in the person's language.

**3. A notice email carries an RFC 8058 one-click unsubscribe link for that person.** The token is
`<pepper version>.<base64url AES-256-GCM sealed [tag, tenant, user, category, channel]>` under a key
derived from the credential pepper (`crossengin.notification.unsubscribe.v1`, platform-salted), sealed
at send time per recipient so it never enters the ledger, and naming neither the company nor the
person in the clear. `List-Unsubscribe` names **only** that HTTPS link (RFC 8058 allows one HTTPS URI)
with `List-Unsubscribe-Post: List-Unsubscribe=One-Click`; the settings page stays in the email's
footer. The link is the console's `/api/unsubscribe?t=…`, which forwards a POST to the API's
`POST /v1/public/notifications/unsubscribe` (an out-of-registry interceptor, declared in
`served-surface.ts`) and answers a GET with a 303 to a public page that asks before acting, because a
GET must never act. The endpoint opts that one person out of that one category on that one channel
through the preference store (`source: user_set`), refuses a non-suppressible category, and answers
the same 200 for a valid token, a forged one and a refused category; only a valid token can reach the
503 for a refused write. The opt-out is audited after it lands, best-effort. With no `--console-url`
or no credential pepper, emails keep ADR-0568's settings-page header and the `[unsubscribe]` boot line
says which is missing.

**4. `--read-state-any-person`** grants read state to every signed-in person, exclusive with
`--read-state-role`. A credential naming nobody is still refused (`resolveViewer` takes the viewer
from the credential), and the tenant-wide list still needs `tenantScopeRoles`. The own-inbox list
follows it (`NotificationListGrant.source: "every_person"`), and the automation and careers boot
surveys read it as covering every notified role. The compose file passes it instead of the nine-role
list.

## Alternatives considered

- **The language as a per-dispatch field.** Rejected: a dispatch has many recipients, so a field on it
  would be one language for a set of people who may each have chosen another.
- **Read the language from `Accept-Language` or the cookie at request time.** Rejected: nothing about
  a person's browser is in hand when the drain renders a notice.
- **A `phone_verified_at` column on `meta.users`.** Rejected: `USER_COLUMNS` feeds a strict schema
  read by seven statements, and a verification is a process with state (code, attempts, window) that
  does not belong on the identity row.
- **Store the code in the clear with a short TTL.** Rejected: anyone with read access to the table
  could confirm any pending number.
- **Treat existing numbers as confirmed on upgrade.** Rejected: an operator-provisioned or mistyped
  number is exactly what this closes; a confirmation nobody gave would be a falsely-true control.
- **A signed (not sealed) unsubscribe token**, as the careers withdrawal link is. Rejected: that link
  names its candidate in the request body anyway, while an unsubscribe URL is logged by mailbox
  providers and would name the person and company in the clear.
- **Keep the settings URL beside the one-click URL in `List-Unsubscribe`.** Rejected: RFC 8058 allows
  exactly one HTTPS URI, and a provider might POST to the settings page.
- **Point the link at the API directly.** Rejected: the console's origin is the one a deployment
  configures for links (`--console-url`), and the API is not necessarily reachable from the internet.

## Consequences

- **Positive:** a person's emails and texts follow the language they chose; no text reaches a number
  its holder did not confirm; a mailbox provider can unsubscribe a person in one request; every person
  can open their own inbox without the compose file naming their role.
- **Negative — behaviour change on upgrade:** every phone number on record before this release is
  **unconfirmed** until its holder confirms it, so SMS copies of notices (e-invoice rejections and
  pharmacovigilance deadlines) reach nobody until then. Confirming needs both an SMS sender and
  `--credential-login`.
- **Negative:** the phone routes can send up to 5 texts a day per person to numbers they type, a
  bounded cost an account holder controls.
- **Neutral:** a second one-click POST writes the same preference again and leaves a second audit row.
- **Reversibility:** the column and table are additive; dropping the join in the resolver restores the
  old addressing; the compose flag can go back to a role list.

## Implementation notes

- Upgrade: `crossengin apply` adds `meta.users.preferred_locale` and `meta.user_phone_verifications`
  (now 162 catalog tables); `app-role.sql` grants on all `meta` tables, so no grant change.
- New: `account-language-routes.ts`, `phone-verification.ts`, `notification-unsubscribe.ts`;
  `deriveNotificationUnsubscribeKey` and `derivePhoneVerificationKey` in `@crossengin/crypto`;
  `PostgresUserStore.preferredLocaleOf` / `setPreferredLocale`; console `app/api/unsubscribe/route.ts`
  and `app/unsubscribe/page.tsx`, excluded from the middleware's session gate and from Caddy's
  apex-to-application redirect list.
- `served-surface.ts` declares the interceptor (`EXPECTED_INTERCEPTORS` 7), mounted by
  `--credential-login` on a Postgres store, behind the pre-auth limiter.

## Verified live

PostgreSQL 16 in compose order (`crossengin apply`, `app-role.sql`, `eraser-role.sql`,
`document-indexes`), the API as `crossengin_app` (`NOSUPERUSER NOBYPASSRLS`) with the shipped compose
`command:` on `--store pg`, SES and Twilio pointed at a local stand-in:

- A `sales_rep` (a role on no read-state list before) read `GET /v1/notifications/unread`: 200,
  `exact: true`.
- Language: `fr` → 400 `language_unsupported`; `ar` → 200 and `meta.users.preferred_locale = 'ar'`.
- Phone: setting `+971 50 123 4567` texted one Arabic code to `+971501234567`; the row held a
  `1.<64 hex>` hash not containing the code; an immediate re-send → 429 `retryAfterSeconds: 60`; a
  wrong code → 422 `attemptsLeft: 4`; a malformed one → 400; the right one → 200 `confirmed: true`;
  again → 409; audit rows `account.phone_set` and `account.phone_confirmed`, none carrying the number.
- The recipient resolver run as `crossengin_app`: the confirmed person's SMS address was her number
  and her locale `ar`; a person with an unconfirmed number had no SMS address; after she changed her
  number, hers was null too.
- A chat mention emailed the Arabic reader in Arabic (subject `ورد ذكرك في رسالة مباشرة`) and an
  English reader in English, each with `List-Unsubscribe: <https://localhost/api/unsubscribe?t=1.…>`
  and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`, the settings link in the body, and neither
  id in the token.
- One-click: GET → 405; forged token → 200 and no row; wrong body → 400; the real token → 200 and a
  `system_notice/email/opted_in=false/user_set` preference with an audit row `via:
  one_click_unsubscribe`; a second mention then emailed her nothing while her in-app unread count rose.
- Through the console (`next start`): the link answered 303 to `/unsubscribe?t=…`, which rendered
  signed out; a POST with no cookie and no `Origin` → 200 and the preference row;
  `/account/notifications` signed out → 307 to `/login`.
- With no Twilio variables the boot line said numbers cannot be confirmed, the read route said
  `verification: "sms_not_configured"`, and a re-send → 503 `phone_sms_not_configured`.

Not verified live: `--store pg-columns` (the changes are to `meta` tables, identical on both stores);
the notification settings page's new controls in a browser (built and typechecked only); an SMS copy
of a notice (the two kinds that have one, e-invoice rejections and PV deadlines, were not triggered;
the resolver's address was checked instead).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The tenant-wide notification list still needs a role; should a person's language also be settable by an administrator on their behalf? | Product | 2027-02-01 |
| A one-click link names one category on email; should a provider's complaint feedback also opt out (FBL)? | Engineering | 2027-02-01 |
| Phone confirmation needs `--credential-login`; a deployment using only `--jwks-*` cannot confirm numbers. | Engineering | 2027-03-01 |
| No voice-call confirmation for numbers that cannot receive SMS (landlines). | Product | 2027-03-01 |
| Existing numbers become unconfirmed on upgrade; should holders get an in-app notice asking them to confirm? | Product | 2027-02-01 |

## References

- RFC 8058, *Signaling One-Click Functionality for List Email Headers*.
- RFC 2369, *The Use of URLs as Meta-Syntax for Core Mail List Commands* (`List-Unsubscribe`).
- ADR-0568, ADR-0569, ADR-0571 (the notification stack), ADR-0532 (console language), ADR-0456 and
  ADR-0570 (HKDF-derived keys from a deployment secret), ADR-0482 (pepper rotation).
