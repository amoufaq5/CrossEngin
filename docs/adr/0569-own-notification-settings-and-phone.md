# ADR-0569: A person chooses how they are notified, and can give a phone number

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-21 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0302, ADR-0313, ADR-0331, ADR-0335, ADR-0364, ADR-0376, ADR-0385, ADR-0396, ADR-0532 |

## Context

A sibling increment makes notices go out by email and SMS as well as in the app, decided per
recipient by `meta.notification_preferences` through `computeDispatchEligibility`. That table has
had a writer since ADR-0335 (`PostgresNotificationPreferenceStore`, behind `--preference-routes`),
and three things kept it from mattering:

1. **No page could set a preference.** `operate-web` had no consumer of the preference routes, which
   is why the register (P0.3) recorded the flag as "default-off, blocked on a surface": mounting the
   routes changed nothing anyone could reach. ADR-0376 withheld `--read-state-routes` on the same
   ground until ADR-0385 built `/notifications`.
2. **The grant was a role list.** `--preference-role` takes role names, and the shipped compose
   would have had to name every role any pack declares. The read-state list beside it shows the
   cost: it has grown to eight roles one increment at a time, and a person whose membership carries
   a role not on it is silently refused. Measured live in this increment: a person holding
   `hr_manager` — on no list — got 403 from the inbox badge and the notices list. For preferences
   the same omission would mean that person could not unsubscribe from anything.
3. **Only an operator could set a phone number.** `meta.users.phone_e164` is written by
   `provision` and nothing else, so a person who wanted their alerts by text had no way to say where.

## Decision

**A console page, `/account/notifications`.** Five rows (every content category the contract has,
including the two that cannot be switched off, shown locked with the reason) × three channels (in
the app, email, text message). Every cell renders the server's answer — current value, whether it is
the default or the person's choice, whether it is suppressible — so the page holds no copy of the
defaults. A toggle sends the precondition the store requires (`expect`: `absent` for a default, the
stored value otherwise), a 409 from a stale tab is said as "changed in another window" and the grid
is re-read, and a stored choice can be returned to its default (`DELETE`). It is linked from
`/account` and from the sidebar's signed-in block, shown only to a credential that names a person.
Every string is in both catalogs (`notificationSettings` area); new refusal codes are in both
refusal catalogs.

**The read route says which channels have a sender.** `GET /v1/notifications/preferences` gains
`configuredChannels`, read from `buildSenderRegistryFromEnv`'s registry through a thunk (the routes
are built before the registry is), or `null` when the deployment does not say. It is reported as
*configured* and never as *delivers*: a sender is the last hop, and whether anything addresses a
channel is the sibling increment's survey. The page names each unconfigured channel ("not set up on
this server yet; your choice is kept") rather than hiding its column, so consent can be stated ahead
of the channel and the person is not told a channel works.

**An "every person" grant, `--preference-any-person`.** `PreferenceRoutesContext.allowedRoles` is
now `ReadonlySet<string> | EVERY_PERSON`. `EVERY_PERSON` admits any principal; `resolveSubject` then
refuses every credential that names nobody (a bare api-key's `service_account`, an agent), exactly
as before. It is a value of its own and not the empty set, because the empty set is the fail-closed
"nobody". The flag is exclusive with `--preference-role` (a role list beside a grant to everyone
restricts nothing, so it would read as a restriction the deployment does not have) and requires
`--preference-routes`. The boot line names the grant: `[preferences] own notification settings and
phone number: every signed-in person`. The argument is ADR-0364's for `/v1/account/password`: the
routes gate a person's access to their **own** consent.

**The shipped compose passes `--preference-routes --preference-any-person`.** Turning them on
changes no delivery by itself: with no stored row every person keeps the built-in defaults, and a
row exists only because somebody chose it. `--preference-admin-role` (changing somebody else's
consent) stays off. `deployment-defaults.test.ts` fences all three facts.

**`GET`/`PUT /v1/account/phone`** (`account-phone-routes.ts`), mounted with the preference routes and
under the same grant, because the number is only read to deliver a notification and the page that
sets it is the page that sets the preferences.
- The subject is the credential; a body naming one is refused (ADR-0331), and a credential naming
  nobody is 403 `not_a_person`.
- The body is `{phoneE164, expected}`, both required, `null` meaning no number. The input is folded
  to E.164 (spaces, hyphens, dots, brackets dropped; a leading `00` becomes `+`) and anything else is
  400 `phone_number_invalid` — a national number is refused rather than given a guessed country code.
- The write is conditional on `expected` and `status = 'active'` in one `UPDATE … WHERE`
  (`PostgresUserStore.setPhoneIfUnchanged`, the row is the lock), so a second tab cannot silently
  undo the first: 409 `phone_number_changed`, carrying the number on record.
- **Setting a number is recorded before it lands and an unrecordable one is refused (503); clearing
  is recorded after, best-effort.** A number widens where notices go, security alerts included, so a
  session that is not the person's own could redirect them; clearing narrows delivery, and refusing
  it because the audit log is down would keep texting somebody who asked to stop. ADR-0302's consent
  rule read for a destination.
- The audit row (`account.phone_set` / `account.phone_cleared`, entity `User`, the caller's own
  tenant) carries the roles and whether a number was held before — **never the number**, because
  `meta.audit_log` is a platform record retained after an Article 17 erasure.
- No identity-cache eviction is needed, checked rather than assumed: ADR-0396's resolver caches name
  and email only, and the recipient resolver reads `phone_e164` on every drain.

**A defect in the preference route, found live and fixed.** A self-service write that answered 409
(the precondition failed, nothing was written) was still audited as `notifications.preference_set`
with `optedIn: true` — a consent history the table never held. The audit is now skipped on a
conflict.

## Alternatives considered

- **Name every role in `--preference-role` on the compose.**
  - **Pros:** no new flag.
  - **Cons:** a maintained list over every pack's roles; a missing role is a person who cannot
    unsubscribe, found only by trying.
  - **Why not:** the read-state list is the measured cost of exactly this shape.
- **Accept `--preference-role '*'` as a wildcard.**
  - **Pros:** no new flag name.
  - **Cons:** a role named `*` and the empty-set-means-nobody rule would share one input; a typo in
    a role list could not be told from the wildcard.
  - **Why not:** a grant to everyone deserves its own spelling, and its own exclusivity refusal.
- **Hide channels this deployment cannot send on.**
  - **Pros:** a shorter page.
  - **Cons:** a person cannot state consent ahead of a channel being configured, and the page would
    silently differ per deployment.
  - **Why not:** saying "not set up yet" is true and keeps the choice.
- **Validate the phone format in the browser too.**
  - **Why not:** a second spelling of the server's rule; the server's 400 is explained by the refusal
    catalog, and a copy removed cannot drift.
- **Require the current password to change the phone number.**
  - **Pros:** a stolen session could not redirect SMS alerts.
  - **Cons:** SSO-only and api-key-provisioned people have no password; the change is recorded
    before it lands and email and in-app delivery are unaffected.
  - **Why not (for now):** recorded as an open question rather than decided here.

## Consequences

- **Positive:** a person can turn notices off or on per channel and give an SMS number without an
  operator; the consent half of `computeDispatchEligibility` is reachable on the shipped stack; the
  grant cannot silently miss a role.
- **Negative:** the phone number is unverified; a mistyped number receives that person's texts,
  security alerts included. The page says so.
- **Neutral:** no delivery changes until somebody stores a choice.

## Verified live

PostgreSQL 16 in compose order (`crossengin apply` 1058/1058, `app-role` — `crossengin_app`
superuser=f bypassrls=f, `eraser-role`, `document-indexes` 69 of 69), the API as the confined
`crossengin_app` with the shipped compose `command:` (port and the ECB source changed only), the
console with `next start` against it, and a person holding `hr_manager`, a role on no list:

- Boot: `[preferences] own notification settings and phone number: every signed-in person`.
- Preferences: grid read (`configuredChannels: ["in_app"]`, 30 cells); an opt-in without `expect` is
  400; opt in `marketing/email` and opt out `system_notice/sms` read back as stored; turning
  `security_alert/email` off is 400; a stale opt-in is 409 **and, after the fix, leaves no audit
  row** (before the fix it left a false `preference_set`); a clear restores the default; each change
  is one audit row with the person's roles.
- Phone: `050 123 4567` is 400 `phone_number_invalid`; `+971 50 123 4567` is stored as
  `+971501234567` (read back from `meta.users`); a stale write is 409 `phone_number_changed`; the
  same number is 200 `unchanged` with no write and no row; a body naming `userId` is 400; clearing
  stores NULL; the two audit rows carry `hadNumber` and no digits.
- A service-account api-key in a provisioned tenant: `GET /v1/account/phone` 403 `not_a_person`,
  `GET /v1/notifications/preferences` 403.
- In the browser: the `/account` card and the sidebar link; toggling a cell (Saved, "Your choice",
  a "Use the default" button), returning a cell to its default, the invalid-number refusal explained
  by the catalog, saving and removing a number; the page in Arabic, right to left, after a restart
  with the stored choices intact.

Tests: `operate-server` build, typecheck and 8,176 tests; `packages/testing` 838 (the refusal-code
census and the binding-name rule both caught first drafts: a computed `error` value and a bare
`next` bound into `phone_e164`); `operate-web` typecheck, 4,201 tests, `next build`.

## Open questions

1. **Verify the number.** Nothing sends a code; confirming needs the SMS delivery this enables.
2. **Should changing the number need the current password** (or a recent sign-in), given it
   redirects security alerts?
3. **Read state still uses a role list.** The live `hr_manager` was refused the inbox badge and list
   (`--read-state-role` does not name it). The same `EVERY_PERSON` shape would fit there.
4. **`configuredChannels` says "sender configured", not "delivers".** Once the sibling channel survey
   can answer per channel, the read route could carry that instead.
5. **The store's opt-in precondition does not apply to an absent row**: an opt-in with
   `expect: "opted_in"` over no row inserts. The end state is what the person asked for, so it is
   noted rather than changed here.
6. Push, webhook and voice are in the grid the server serves and not offered on the page.
7. The new routes declare no OpenAPI success responses or refusals (`undeclared_success_response`).
