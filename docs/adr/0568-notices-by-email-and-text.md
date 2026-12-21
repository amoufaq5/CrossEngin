# ADR-0568: Notices reach people by email and text, not only in the console

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-21 |
| **Deciders** | CrossEngin engineering |
| **Supersedes** | — |
| **Superseded by** | — |
| **Related** | ADR-0274, ADR-0301, ADR-0302, ADR-0313, ADR-0416, ADR-0500, ADR-0525, ADR-0530, ADR-0544, ADR-0566, ADR-0567 |

## Context

Register P1.14 recorded that filling the SES and Twilio variables printed
`[notify] channels: in_app, email, sms` and nothing was ever sent on email or SMS, and ADR-0416 made
the boot line honest about it. The cause was upstream of the senders, in three places:

- **No producer wrote a non-`in_app` dispatch.** Every notice this binary raises — a design-review
  decision, a failed or dead-lettered job and the unusual-entries scan (ADR-0500), a team-chat
  mention (ADR-0566), a billing band (ADR-0525), an e-invoice rejection (ADR-0530) and the notices
  served jobs raise (the pharmacovigilance deadlines of ADR-0544 among them) — builds one in-app
  dispatch. The only `INSERT` into `meta.notification_dispatches` is `PostgresNotificationStore.record`.
- **No message body existed for those notices.** The ledger stores a digest of the variables and
  not the variables; the inbox renders a built-in notice from its template id and correlation id
  (`automationNoticeContent`, `chatNoticeContent`). The drain's content source only knew tenant-
  authored, approved templates, so an email for a built-in notice would have been the provider's
  identifier-only fallback.
- **Every tenant's mail left one platform identity**, with no company name, no reply-to and no way
  to find the notification settings from the message.

A fifth, smaller defect was in the bounce loop: `meta.users.email` carries no case rule, while
`planSuppression` lowercases the address SES reports and the drain matches suppressions exactly, so
a person stored as `Bob@Acme.TEST` whose mailbox hard-bounced was mailed again on every notice. The
phone side was already sound: `meta.users.phone_e164` has an E.164 CHECK, which is the form a Twilio
`To` normalises to.

## Decision

**1. Built-in content.** `builtin-notice-content.ts` renders, for each built-in notice kind, an email
(subject, plaintext, escaped HTML) and an SMS, from the same template id and correlation id the inbox
renders from and through the same parsers, so the two cannot describe one notice differently. It is a
**total map** keyed on template id (`BUILTIN_NOTICE_KINDS`), so a new built-in template is a compile
error until it says which producer raises it, which copies it gets and how it reads; slice C1 adds
`recruiting.application_received` there. Nothing the ledger does not already hold reaches a message:
no record value, no classified field, no chat message text (a mention says *you were mentioned* and
links to the conversation), and a design decision carries neither the proposal's name nor the
reviewer's notes — it links to `/notifications`. Each kind has an English and an Arabic text; the
language is the dispatch's locale, default English. A message links to the console page the notice
is about when `--console-url` is set, and to `/account/notifications` in its footer (built by slice
B). A tenant-authored template keeps its behaviour: `builtinFirst` answers a built-in template and
falls through to `templateContentSource` for everything else.

**2. Copies, recorded by the store.** Rather than teach seven producers about email, the notification
store records the copies beside the in-app notice **in the same transaction**, from the in-app notice
itself (`notification-channel-copies.ts`): one dispatch per channel, the same template, correlation
id, audience and category, and an idempotency key derived from the in-app one (`<key>#email`, or a
digest when that would exceed 255 characters) with a deterministic dispatch id. Copies are written
only beside a notice that was new, so re-recording an old one never adds a late email, and a retry
cannot write a copy twice. The copy plan is computed **before** the transaction, because it reads the
tenant's settings on another pooled connection (ADR-0422's deadlock).

- **Every kind gets an email copy. Only two get an SMS copy**: an e-invoice the tax authority rejected
  (ZATCA's 24-hour reporting window is the clock) and a pharmacovigilance submission deadline (a
  regulatory clock measured in days, ADR-0544). A text costs money per segment and an interruption
  on a phone is a stronger claim on attention than an inbox line, so it is reserved for the notices
  where an hour matters.
- **A copy is recorded only for a channel this deployment can send on** — a registered sender
  (`SenderRegistry.channels()`) and a running drain. A copy for a channel with no sender is retried
  for about 450 seconds and recorded `dropped` (ADR-0274's ladder), and one recorded with no drain is
  sent stale whenever a drain is mounted; neither is a notice anyone gets, so neither is written.
- **Consent is the existing eligibility check, per channel.** The drain delivers each copy to each
  recipient exactly as it delivers the in-app notice, so `computeDispatchEligibility` applies the
  person's preferences and the suppressions on that channel. A category nobody may opt out of
  (`transactional`, `security_alert`) stays one: a design decision is `transactional`, so its email
  is sent whatever the person's preferences, and its footer says so instead of offering an opt-out.

**3. The channel survey tells the truth about it.** `CHANNEL_DISPATCH_PRODUCERS` is derived from
`BUILTIN_NOTICE_KINDS`, so email and SMS now have producers, and the survey gains a verdict
`copies_withheld` (info) for a copy channel whose copies are not written because the deployment has no
sender or no drain for it. A new info line says, when copies are written, whether they carry links
(`--console-url` set) or say *open the console* because it is not.

**4. Per-tenant sender identity.** The `From` display name is the tenant's `notifications.emailFromName`
setting, else `company.name`, else the tenant's name; the address stays the platform's verified one,
and credentials stay platform-wide. `notifications.emailReplyTo` sets an optional reply-to. A
non-ASCII display name is RFC 2047 encoded; a name carrying `<`, `>`, `"`, `@`, `\` or a control
character is refused by the settings schema (400 `invalid_settings`) rather than escaped, because a
display name that looks like an address is a phishing shape. A suppressible notice carries a
`List-Unsubscribe` header pointing at the console's notification settings, sent through SES v2's
`Content.Simple.Headers`; a non-suppressible one carries none.

**5. The bounce loop.** `addressFor("email")` returns the address normalised the way a suppression is
(`normalizeRecipientAddress`), so a bounced mixed-case address is suppressed.

The compose passes `--console-url https://${DOMAIN:-localhost}` (the flag existed since ADR-0567), so a
shipped deployment's copies link to its console. No new flag, no new environment variable, no new
refusal code: two settings fields (`notifications.emailFromName`, `notifications.emailReplyTo`) and
a validation message.

## Alternatives considered

- **Each producer records its own email and SMS dispatches.**
  - **Pros:** a producer could decide per notice.
  - **Cons:** seven call sites now and every future producer must remember; the copies would not be
    in the in-app notice's transaction unless every producer opened one.
  - **Why not:** the decision is a property of the notice kind, which the total map already holds.
- **Render a copy at record time and store the body.**
  - **Pros:** the drain would need no content source for built-ins.
  - **Cons:** the ledger deliberately stores no variables (ADR-0313); a stored body is text that
    outlives an erasure and can disagree with what the inbox shows.
  - **Why not:** rendering from the correlation id at send time is what the inbox already does.
- **Copy every notice to SMS.**
  - **Pros:** simpler.
  - **Cons:** cost per segment, and a text for a billing band or a routine job failure trains people
    to ignore texts.
  - **Why not:** two kinds have a clock measured in hours or days and the rest do not.
- **Write copies whether or not a sender is registered, so configuring SES later delivers the backlog.**
  - **Why not:** ADR-0274's ladder drops an unrouted delivery in about 450 seconds, so the backlog is
    not delivered anyway, and a drain mounted weeks later would send stale notices.

## Consequences

- **Positive:** a person learns of a failed job, a mention, a rejected e-invoice or a looming
  pharmacovigilance deadline without opening the console; the email is in their tenant's language
  and under their company's name; a bounced mixed-case address stops being mailed.
- **Negative:** every built-in notice on a deployment with SES configured now sends email, which is a
  behaviour change on upgrade for any deployment that had the variables set (nothing was sent before).
  A design decision's email cannot be opted out of, because its category cannot.
- **Neutral:** the inbox and unread count read `channel = 'in_app'` only, so copies do not duplicate
  there.
- **Reversibility:** unsetting the SES or Twilio variables stops copies on that channel at the next
  boot; copies already recorded are delivered or dropped by the drain as before.

## Implementation notes

- `apps/operate-server/src/builtin-notice-content.ts`, `notification-channel-copies.ts` (new);
  `notification-store.ts` (`copies` option, `insertWithin`); `delivery-senders.ts` and
  `delivery-senders-env.ts` (sender and headers on `DispatchContent`); `delivery-drain.ts`
  (`addressFor`); `notification-channel-survey.ts`; `node.ts` (the sender registry is built earlier,
  beside the copy policy, and the policy is passed to the three stores that record producers'
  notices — not the digest assembler's); `cli.ts` (`--console-url` help text).
- `packages/notification-providers/src/email-ses.ts`: `ComposedEmail.fromName`, `replyTo`, `headers`;
  `formatDisplayName` (RFC 2047 B-words of at most 45 bytes); reserved header names refused.
- `packages/operate-runtime/src/settings.ts`: `notifications.emailFromName`, `emailReplyTo`.
- `deploy/docker-compose.yml`: `--console-url`.

**Verified live** on PostgreSQL 16 in compose order (`crossengin apply --confirm` 1,058 statements,
`app-role` → `crossengin_app ready superuser=f bypassrls=f; DML on 136 of 161 tables`, `eraser-role`,
`document-indexes` 69 of 69), the API as `crossengin_app` with SES and Twilio pointed at a local
stand-in through their endpoint overrides, `--notification-drain-ms 2000 --console-url
https://cloud.example.test --team-chat`:

- Boot: `[notify] channels — email, sms, in_app: delivers …` and the copy line *linking to the console
  page it is about*; a second boot without `--console-url` printed *with no link, because
  --console-url is not set*.
- Tenant "Acme Trading", three administrators; Cat opted out of `system_notice` on email and SMS; Bob
  stored as `Bob@Acme.TEST` with a `hard_bounce` suppression on `bob@acme.test`.
- A mention of Ann and Cat: the email copy delivered 1 (Ann), suppressed 1 (Cat, `not_opted_in`). The
  stand-in received subject *You were mentioned in a channel*, `From: Acme Trading
  <notices@crossengin.test>`, a `List-Unsubscribe` header and the chat link; the message text
  (*secret detail 42*) was in neither body.
- A failed job (`payment_terms_unconfigured`): in-app delivered 3; email recipients 3, delivered 1,
  suppressed 2 — Bob by the normalised hard-bounce match (the item-5 fix) and Cat by preference. The
  email named the job, the remedy and linked `/admin/settings`.
- With `defaults.locale = ar-AE`, `emailFromName = شركة أكمي للتجارة` and `emailReplyTo = ops@acme.test`,
  the next mention's email was Arabic (`lang="ar" dir="rtl"`), `From:
  =?UTF-8?B?2LTYsdmD2Kkg2KPZg9mF2Yog2YTZhNiq2KzYp9ix2Kk=?= <notices@crossengin.test>`, ReplyTo
  `ops@acme.test`. A display name of `Acme <x@evil.test>` was 400 `invalid_settings`.
- A pharmacovigilance deadline notice recorded through the real store and copy planner as
  `crossengin_app`: the Twilio stand-in received `Body=شركة أكمي للتجارة: Safety report submission is
  late https://cloud.example.test/pharmacovigilance?case=case_1`; email and SMS each delivered 1 and
  suppressed 1 (Cat, `not_opted_in`), in-app delivered 2. The probe's planner was given no tenant
  locale, so the copy was English, under the tenant's Arabic sender name — which is also what a
  tenant whose locale is not English or Arabic gets.

Tests: `@crossengin/operate-server` 8,175 passed, `notification-providers` 625, `operate-runtime`
2,405, `testing` 838; build and typecheck clean.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The language is the tenant's, not the person's: there is no per-user locale. | Engineering | — |
| A job failure's remedy sentence comes from the job's own English refusal text; the Arabic copy translates the frame and not the remedy. | Engineering | — |
| `List-Unsubscribe` points at a page and is not RFC 8058 one-click (`List-Unsubscribe-Post`); some mailbox providers want one-click for bulk senders. | Engineering | — |
| The console has no field for `emailFromName` / `emailReplyTo` yet; they are set through `PUT /v1/admin/settings`. | Engineering | — |
| Job names in a copy come from the boot manifest, as the inbox's do (ADR-0500). | Engineering | — |
| An email copy pooled into a digest renders the digest summary through the provider's fallback, not through the built-in content. | Engineering | — |
| SES `Content.Simple.Headers` and `ReplyToAddresses` were verified against a stand-in, not real SES. | Engineering | — |
| Notices recorded before the upgrade get no copies, and a design decision's email cannot be opted out of because its category cannot. | Product | — |
| The SMS copy policy (two kinds) is a constant; a tenant cannot choose more or fewer. | Product | — |

## References

- RFC 2047 (encoded words), RFC 2369 (`List-Unsubscribe`), RFC 8058 (one-click unsubscribe).
- Amazon SES v2 `SendEmail` — `Content.Simple.Headers`, `ReplyToAddresses`.
- ADR-0274 (retry ladder), ADR-0301 (senders from the environment), ADR-0302 (suppressions),
  ADR-0313 (the ledger stores no variables), ADR-0416 (the channel survey), ADR-0500 (automation
  notices), ADR-0566 (team chat), ADR-0567 (`--console-url`).
