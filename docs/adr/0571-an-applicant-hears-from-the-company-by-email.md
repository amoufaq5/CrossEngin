# ADR-0571: An applicant hears from the company by email

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-21 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0564, ADR-0568, ADR-0570, ADR-0422, ADR-0421, ADR-0430, ADR-0543, ADR-0567 |

## Context

ADR-0564 gave every company a public careers page, and ADR-0570 told its recruiters about each
application and gave applicants a signed link to withdraw their consent. The applicant still heard
nothing. They applied and saw a 202 page; after that the company could shortlist them, book an
interview, reject them or keep them in the talent pool, and none of it reached them. Three things
stood in the way.

1. **An applicant is not a user.** Every notice the platform sends goes to an audience the drain
   resolves to `meta.users` rows through memberships. An applicant has no user row, no membership
   and no inbox. Their only address is the `email` on the `Candidate` record they created by
   applying.
2. **The ledger stores no addresses and no variables.** `meta.notification_dispatches` holds a
   template id, a correlation id of at most 128 characters and an audience; the content is rendered
   at send time (ADR-0568). An applicant's email must keep to that, so it cannot carry the address
   or the message text.
3. **The withdrawal link needed somewhere to go.** ADR-0570 built the link and handed it to the
   recruiter to pass on. Nothing gave it to the applicant.

## Decision

**A company that turns on `recruiting.applicantEmails` writes to people who applied through its
careers page: an acknowledgement, an interview's time, and a decision a person makes.** Nothing else
is sent, nothing is sent to anybody who applied another way, and the setting is off unless the
company turns it on.

### What is sent, and when

| Message | Sent when | Not sent when |
|---|---|---|
| Acknowledgement | the public intake writes a new application | the application is a repeat (the intake absorbs it, nothing is written), a honeypot hit, or a recruiter typed it in |
| Interview invitation | a person creates a scheduled interview in the future, or books a cancelled one again | the interview is in the past |
| Interview moved | a person changes a scheduled future interview's time | only the notes, the rating or the interviewer changed |
| Interview cancelled | a person cancels or deletes a scheduled future interview | the interview had already happened or been cancelled |
| Decision: not selected | a person rejects the application, or moves it to the talent pool for an applicant who did not agree to be kept | the intake's own screening moved it |
| Decision: kept for other roles | a person moves it to the talent pool and the candidate is pooled; the email names the day the consent ends | as above |
| Decision: offer | a person moves it to `offer` | `hired` sends nothing: it follows the applicant's own acceptance |

A **person** is read from the write: the handler stamps `created_by` / `updated_by` with the person's
id and with null for the system writer (ADR-0421, ADR-0430). The intake's screening is a store update
by the system writer and never a transition, so an applicant is never told "no" seconds after
applying by an automatic rule. An agent cannot make a decision alone (ADR-0501); a request it filed
and a person approved runs as that person, so it counts.

Each message is exactly once per event through the ledger's `UNIQUE (tenant_id, idempotency_key)`:
one acknowledgement per application, one decision per decision kind per application, one invitation
and one cancellation per interview, and one "moved" per new time. A recruiter who rejects, reopens
and rejects again sends one rejection.

### Who receives it

The dispatch's audience is `{kind: "job_applicant", tenantId, candidateId}`. Like `tenant_admins`, it
is the drain's own audience and not in `@crossengin/notifications`' `AUDIENCE_KINDS`. The audience
column is JSONB with no CHECK, so no catalog change carries it.

The drain's resolver reads the address **when it sends**, from the candidate record through the
tenant's own served store (the system writer's read, so an industry-pack company is read from its own
schema). The address never enters the ledger. A candidate anonymised since the message was queued —
consent withdrawn through ADR-0570's link, or the talent pool's time run out — has no address left,
and the message is recorded `dropped` with `applicant_anonymised` and sent nothing. A missing
candidate is `applicant_not_found`, one with no address `applicant_no_address`, a tenant whose served
store cannot be reached for a lasting reason `applicant_lookup_unavailable` (a passing one is retried
on the next tick). Hard-bounce suppressions apply as for any email: the category is `transactional`,
which no preference governs (an applicant has none) and which a suppression for a dead mailbox still
stops.

### What it says

The three kinds are built-in notice kinds (`BUILTIN_NOTICE_KINDS`), English and Arabic, with a new
`reader` field: a **member** kind is written in-app and copied as before; an **applicant** kind is
written straight to email, never in-app (there is no inbox to put it in), and copied nowhere. The
email names the company by its sender identity (`notifications.emailFromName`, then the company name,
then the tenant name), carries no console link (the applicant has no console) and no
`List-Unsubscribe` (the message is about their own application; the remedy for not wanting the
company to hold their details is the withdrawal). It says why it came and whether a reply reaches
anyone.

The acknowledgement and every decision except an offer carry the **signed consent-withdrawal link**,
computed at send time from ADR-0570's signer, so the token is never written to the ledger. Without
`--console-url` or a credential pepper, the email says to write to the company instead. An offer
carries no link: the company is about to employ them and the hire keeps the record anyway.

An interview's time is written in the company's time zone (`defaults.timezone`, else UTC) with the
zone named, and its mode in words. The interview's `notes` are never read. The `Interview` entity has
no location or meeting-link field, so the email says the company will send the address or the link;
adding a field was left out of this increment (see open questions). The language is the company's
`defaults.locale` where the platform writes in it, else English.

An applicant's message that cannot be rendered is recorded `dropped`
(`applicant_notice_unrendered`) rather than sent as the provider's identifier-only notice, which to
someone outside the company would be a message from nobody about nothing. An applicant's message is
not held by the company's quiet hours and is not pooled into a digest: both are the company's rules
for its own people.

### Where it is recorded

A write effect (`applicant-notice-effect.ts`) records the message **in the entity write's own
transaction**, through the ambient transaction, for the outbox reason ADR-0543 and ADR-0567 give: a
message recorded after the write could be lost to a crash, and one recorded before could describe a
write that rolled back. A failure to record fails the write. The company's setting is read on the
held transaction (`PostgresSettingsStore.getWithin`), never on the pool, which is ADR-0422's measured
deadlock; `PostgresNotificationStore.recordWithin` writes on it the same way and plans no copies
(the copy planner reads settings on the pool).

The effect is built only when an email can be sent — a registered email sender and a running drain,
ADR-0568's rule — and `--careers` is on. Otherwise the `[careers]` line says applicants are never
emailed and why.

### Why off by default

`recruiting.applicantEmails` unset is **off**. ADR-0338's rule is to default a protection on when
nothing that worked would break. This is not a protection: it is the platform writing to outsiders in
the company's name. A company that already published its careers page has recruiters who move
applications around as a way of tidying the pipeline; turning this on silently at upgrade would email
rejections to people for clicks made with no thought of them, and an email cannot be recalled. Off
breaks nothing that worked — no applicant was emailed before — and the switch is on the recruiting
page beside the one that publishes the careers page.

## Alternatives considered

- **Store the address in the audience.** Simplest for the drain, and it breaks the ledger's rule and
  ADR-0570's withdrawal: a message queued before the applicant withdrew would still go to them.
  Rejected.
- **Send from the request path after the write commits.** No transaction to hold, and a crash between
  the commit and the send loses the message; a refused send would answer the recruiter's click with
  an error about an email. Rejected for the in-transaction outbox every other producer here uses.
- **Default on.** Rejected for the reason above.
- **Email every stage change.** "Screening" and "shortlisted" are the company's working states, often
  moved back and forth; telling an applicant each one invites questions the company has not decided
  how to answer. The three messages are the ones an applicant is owed.
- **Email `hired`.** The applicant accepted the offer themselves, so the email would tell them what
  they did, and onboarding is HR's to write. Rejected.

## Consequences

- An upgraded deployment sends nothing new until a company turns the switch on.
- `deploy/README.md`'s *Sending email and SMS* section said nothing in the binary produces an email.
  That was already false since ADR-0568's copies; it now names both producers, and
  `deployment-defaults.test.ts` asserts the two and the sentence.
- A dispatch whose every recipient was dropped settles `failed`, as for any other dispatch; for an
  applicant who withdrew, that is the honest status.
- No catalog change: the audience is JSONB, the channel and category CHECKs already admit `email` and
  `transactional`, and the new setting lives in the settings document. **No `crossengin apply` is
  needed for this increment.**
- No new refusal code: the five `applicant_*` codes are delivery outcomes recorded on
  `meta.notification_deliveries`, not answers a route gives.

## Implementation notes

- `apps/operate-server/src/applicant-notices.ts` (new): template ids, the audience, the correlation
  grammar (each within 128 characters, the opening title cut to fit), the dispatch builder, the
  withheld codes and `applicantAddressOf`.
- `apps/operate-server/src/applicant-notice-effect.ts` (new): what each write plans and the effect.
- `builtin-notice-content.ts`: the three kinds, `NoticeReader`, `composeApplicantEmail`, the
  `applicant` content options (withdrawal link and time zone), `NoticeReadContext.companyName` and
  `timeZone`.
- `recipient-resolver.ts`: the `job_applicant` audience and its `withheld` recipient.
- `delivery-drain.ts`: a withheld recipient is recorded dropped; an applicant's dispatch bypasses
  quiet hours and digests; an unrenderable one is dropped on the first attempt and on a retry.
- `notification-store.ts`: `recordWithin`. `operate-runtime-pg` `settings-store.ts`: `getWithin`.
- `operate-runtime` `settings.ts`: `recruiting.applicantEmails`, `applicantEmailsOn`.
  `system-writer.ts`: the `applicant_notice` intake operation (the drain's address read).
- `recruiting-notices.ts` and `notification-channel-survey.ts`: the `[careers]` and `[notify]` lines.
- `node.ts`: the effect's wiring, the resolver's address source and the content options. The notice
  store is resolved per write, because the shared store is built later in `serve()`.
- `apps/operate-web/app/recruiting/page.tsx`: the switch on the careers tab, English and Arabic.

## Verification

Unit tests beside each module (operate-server 8,246, operate-runtime 2,406, operate-runtime-pg 1,002,
testing 838, operate-web 4,172, all green; typecheck clean).

Live on PostgreSQL 16.15, in compose order (`crossengin apply` 1,058 statements, `app-role`,
`column-schema`, `eraser-role`, `document-indexes` 69 of 69), the API connecting as the confined
`crossengin_app` role with the shipped compose `command:` and SES pointed at a local stand-in through
`SES_ENDPOINT_URL`. One company, `acme`, a person signed in as `erp_admin`:

1. Careers page published, applicant emails **off**: an application wrote nothing to the ledger and
   sent nothing (0 emails).
2. Switch on, Ann applied: **one** acknowledgement to `ann@applicant.test` (address folded to lower
   case), naming the opening and the company, with the withdrawal link. Ann applied again: 202, no
   second email.
3. Shortlisted (no email), interview booked three days ahead in person: an invitation stating
   "Thursday, 24 December 2026 at 14:00 (Asia/Dubai)", no notes. Time moved by two hours: a "moved"
   email at 16:00. A note edited: no email.
4. A person rejected Ann: a "not selected" decision with the withdrawal link.
5. Bob applied with 1 year for an opening requiring 10: the intake's screening moved him to the
   talent pool; he got the acknowledgement and **no** decision.
6. Carol applied (acknowledgement), and her withdrawal link was followed (the console page's own
   POST to `/v1/public/careers/acme/consent-withdrawals`): 202, Carol anonymised, email gone. A person
   then rejected her: the decision was recorded and **dropped** with `applicant_anonymised`; nothing
   was sent.
7. Eve applied agreeing to be kept, and a person moved her to the pool: "kept for other roles until
   21 December 2027" with the withdrawal link. An interview for Eve booked, cancelled and booked
   again: invitation, cancellation, invitation.
8. With `defaults.locale` set to `ar`, Fay's acknowledgement came in Arabic, HTML `dir="rtl"`.

Twelve emails in all, each matching the list above. No row of `meta.notification_dispatches` for
these templates holds an `@` in its audience or correlation id.

Not verified: `--store pg-columns`, an industry-pack company, a real SES account.

## Open questions

- **Where the interview is.** `Interview` has no location or meeting-link field, so the email says
  the company will send it. A field (and the form to fill it) is a pack change.
- **Rejecting an application leaves its interview booked.** Nothing cancels a scheduled interview when
  its application is rejected, so the applicant could get a rejection and keep an invitation. The
  recruiter cancels it by hand today; whether the rejection should cancel it is a recruiting decision.
- **The Arabic text mixes scripts without bidi isolation.** An opening title or company name in Latin
  script inside an Arabic sentence is written as is; mail clients render it acceptably, and wrapping
  in Unicode isolates is the cleaner form.
- **A per-company reply-to.** Without `notifications.emailReplyTo` the email says replies are not
  read. Recruiting may want its own reply address distinct from the notifications one.
- **An applicant's messages are not in a subject-access export.** ADR-0488's export reads entity
  records; the ledger rows for an applicant name the candidate id only.

## References

- ADR-0564 (recruiting), ADR-0568 (notices by email), ADR-0570 (recruiter notices and consent
  withdrawal), ADR-0422 (the pool deadlock), ADR-0421 and ADR-0430 (who a write is attributed to).
