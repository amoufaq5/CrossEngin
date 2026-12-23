# ADR-0573: Where an interview happens, what a rejection cancels, and what an applicant's export holds

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-23 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0564, ADR-0566, ADR-0570, ADR-0571, ADR-0488, ADR-0443 |

## Context

Four gaps were left by the recruiting increments (ADR-0564, ADR-0570, ADR-0571).

1. **An interview had a time and a mode, and no place.** `Interview` declared `interview_at`,
   `interview_mode` and `notes`; the invitation ADR-0571 sends said "by video call; the company will
   send you the link" because there was no field to hold the link, and an in-person invitation named
   no address. The only free-text field near a place was `notes`, which is internal and must never
   reach the applicant.
2. **Rejecting an application left its interviews booked.** A recruiter who rejected or pooled an
   application after booking an interview left the interview `scheduled`: the applicant held a
   decision saying they were not going forward and an invitation saying they were, and the
   interviewer kept a slot for nobody. Cancelling each interview by hand would send the applicant a
   separate cancellation email per interview after the decision.
3. **An applicant's subject access export missed what the platform sent them and what staff wrote
   about them.** ADR-0488's export walks records: `Candidate.email` is a `dataSubject` identifier, and
   `JobApplication` → `Candidate` and `Interview` → `JobApplication` are both `cascade`, so the owned
   closure already brought the applications and interviews (checked here against the real pack, not
   assumed). What it could not bring is anything outside the entity store: the emails ADR-0571 sends
   live in `meta.notification_dispatches` as ledger rows with no text (the copy is composed at send
   time), and team-chat discussions of a record (ADR-0566) live in `meta.chat_*`.
4. **The withdrawal link carried a bearer token in the URL query.** ADR-0570's link was
   `/careers/<slug>/withdraw?c=<candidate>&t=<token>`. The token is the whole authorisation to erase
   that applicant's details, and a query string is written to every reverse proxy's and server's
   access log, kept in browser history in full, and sent in a `Referer` header.

## Decision

**Where.** `Interview` gains `location` (text, ≤300) and `meeting_link` (url), both unclassified. A
write guard decides by mode, through one total map `INTERVIEW_PLACE_FIELD_BY_MODE`
(`in_person → location`, `video → meeting_link`, `phone_call → none`): a place the mode does not use
is **refused** (`422 recruiting_interview_place_mismatch`) rather than kept, because the email writes
the place the mode names and a stored place it ignores is one the recruiter believes was sent. A link
must be an absolute `https:` URL with a host, no spaces, no credentials, at most 2048 characters
(`422 recruiting_interview_link_invalid`, the detail naming which). Both fields are optional: a video
interview may be booked before the link exists.

The applicant's email reads the place **from the interview record when it is sent**, through the
tenant's served store, exactly as the address is read; the ledger row still carries no text. A place
that cannot be read costs the place sentence and never the message. A changed place with the time
unchanged is a fourth interview stage, `updated` ("Details of your interview … The time is
unchanged"), keyed per place (a 16-hex digest of the trimmed pair), so a link added after the
invitation reaches the applicant once and the same edit saved twice sends nothing. A place changed
together with the time is the existing `moved`, which now carries the place too. `notes` never
reaches an email; a test asserts it.

**What a rejection cancels.** A JobApplication transition entering `rejected` or `talent_pool`
cancels every interview of that application still `scheduled` with `interview_at` in the future, in
the same transaction, attributed to the person who decided. A past interview still `scheduled` is
left alone, because whether it happened is the recruiter's to record. The applicant gets **one**
email: the decision, carrying "The interview that was booked with you for this role is cancelled" (or
"The N interviews …") in both languages. That is the honest message — the decision is the news and the
cancellation follows from it — and it is also the only one the platform can make atomic: the
cancellation writes through the store, as every recruiting effect does, so no interview effect runs
and no separate cancellation is queued; the decision effect learns the count from the cancellation
effect on the same write input (a `WeakMap` keyed on that input, `interviewsCancelledBy`). The count
rides in the decision's correlation id as a fifth part `x<n>` (1–99) **only when non-zero**, so every
decision id recorded before reads as before and the idempotency key is unchanged. An offer cancels
nothing.

**What the export holds.** The export gains `supplements`, read only after the grant check has passed
and only from records the export itself found as the subject's own (`subject` and `owned` sections —
never `references`, which name another person):

- `applicant_messages` — every applicant email the ledger holds for those candidates, re-rendered in
  the language and wording the applicant received, with its status and last delivery attempt. It
  carries **no withdrawal link and no interview place**: a link is a bearer credential an export must
  not mint again, and the place is the interview record's, already in the export.
  `containsOtherDataSubjects: false`.
- `record_discussions` — the team-chat discussion of each of those records, when team chat is mounted:
  author user id, body (null once deleted), times, reply parent. These are staff-authored, so they are
  the subject's personal data and the author's at once: `containsOtherDataSubjects: true`, which tells
  the controller to review before handing on. Reading them through the export's own grant check is
  ADR-0566's rule unchanged: a discussion is readable by whoever can read the record, and the export
  has already refused unless the caller can read every owned record.

Notices addressed to a workspace **user** are not followed: an applicant has no account, and a staff
member's own data is a different export. A supplement that cannot be read is reported
(`supplements_unavailable`, `complete: false`), not raised: refusing the whole export because a
ledger read failed would withhold the records too, and a new refusal code would be a 500 dressed as a
policy. Each supplement is capped at 1000 items and says when the cap is reached. The audit row of the
export records each supplement's kind, count and completeness. The format tag becomes
`crossengin.subject-access.v2`, because a consumer reading v1 would silently miss the new array.

**The withdrawal link.** New links put the candidate and token in the fragment:
`/careers/<slug>/withdraw#c=<candidate>&t=<token>`. A fragment is never sent to any server, so it
reaches no access log and no `Referer`. The page reads the fragment first and the query second, then
removes both from the address bar with `history.replaceState` before posting them in a body (the API
already took them in a body). A link sent before this change — `?c=…&t=…` — still works, because the
page still reads the query and the token format is unchanged; nothing re-sends old links.

**Resending the acknowledgement** is not built: the dispatch's idempotency key is per application, so a
resend needs a new key scheme and a reason to exist, and none was asked for beyond "if trivial".

## Alternatives considered

- **One free-text `where` field for every mode.**
  - **Pros:** one field, no guard.
  - **Cons:** cannot tell a link from an address, so the email cannot say "at this link" and nothing
    can refuse an `http:` or `javascript:` value.
  - **Why not:** the validation is the point for a link sent to an outsider.
- **Keep a stale place when the mode changes.**
  - **Pros:** a mistaken mode change loses nothing.
  - **Cons:** the record holds a place the applicant was never told, which reads as told.
  - **Why not:** refusing makes the recruiter clear it, which the console does when the mode changes.
- **Send a cancellation per interview after the decision.**
  - **Pros:** reuses ADR-0571's `cancelled` stage with no grammar change.
  - **Cons:** two or three emails for one decision, the cancellations arriving after a rejection that
    already ended the matter; the interview writes would also have to run through the interview
    handlers inside the application transition.
  - **Why not:** one message that says everything is what a person would write.
- **Cancel past `scheduled` interviews too.**
  - **Why not:** it would rewrite a record of something that may have happened.
- **Put the interview place in the ledger row's correlation id.**
  - **Why not:** the ledger stores no text (ADR-0571), the id is 128 characters, and a link changed
    after queueing would send the old one.
- **Refuse the export when a supplement cannot be read.**
  - **Why not:** it withholds the records the export did read, for a ledger fault the controller
    cannot fix; reporting `complete: false` names the gap and keeps the rest.
- **Rotate or expire the old query-form withdrawal links.**
  - **Pros:** closes the logged-token exposure for links already sent.
  - **Cons:** an applicant holding an old email could no longer withdraw consent, which must remain
    possible for as long as the data is kept (ADR-0570).
  - **Why not:** the legal duty outweighs the residual log exposure; it is named as an open item.

## Consequences

- **Positive:** an applicant is told where the interview is and hears once when a link arrives; a
  rejection no longer leaves contradictory bookings; an Article 15 export for an applicant carries
  what the platform sent them and what staff wrote about them; a new withdrawal token reaches no log.
- **Negative:** the export's format tag moved to v2, so a consumer pinned to v1 must accept the new
  array; a recruiter changing an interview's mode must clear the old place first.
- **Neutral:** `Interview` has two more fields on every pack that extends ERP Core
  (`entitySchemas` pin 558/794 → 560/796); `RECRUITING_REQUIREMENTS` is deliberately unchanged, so a
  manifest serving an older `Interview` stays recruiting-wired (the anonymise step blanks a link only
  when the record carries one).
- **Reversibility:** the fields are additive and nullable; the grammar change is backward-readable
  (four-part decision ids parse as before); the fragment link can be reverted by changing one path
  builder, since the page reads both forms.

## Implementation notes

- `packages/pack-erp-core/src/recruiting.ts` — the two fields and `field.meeting_link` in Arabic
  (`field.location` already had a generic label).
- `packages/operate-runtime/src/recruiting.ts` — `interviewGuard`, `meetingLinkProblem`,
  `INTERVIEW_PLACE_FIELD_BY_MODE`, `interviewCancellationEffect` (registered after the stage effect),
  `interviewsCancelledBy`, `STAGES_ENDING_INTERVIEWS`; the anonymise effect blanks `meeting_link`.
- `packages/operate-runtime/src/subject-access.ts` — `SubjectAccessSupplement`,
  `SubjectAccessOptions.supplements`, the v2 tag, the supplement counts on the event;
  `openapi.ts` declares the array.
- `apps/operate-server/src/applicant-notices.ts` — the `updated` stage, the `x<n>` decision part,
  `interviewPlaceOf` (only an `https:` link passes, a second fence for a row written around the guard).
- `apps/operate-server/src/applicant-notice-effect.ts` — the decision count and the `updated` plan.
- `apps/operate-server/src/builtin-notice-content.ts` — `interviewHow`, the place sentence, the
  `updated` copy, the cancellation sentence in the decision; `ApplicantContentOptions.interviewPlace`.
- `apps/operate-server/src/subject-access-supplements.ts` (new) — `PostgresSubjectAccessSupplementReads`
  (four reads, each under the tenant's context: dispatches by applicant template and audience, their
  delivery attempts, `record`-kind chat channels, their messages) and `buildSubjectAccessSupplements`.
- `apps/operate-server/src/careers-consent.ts` — the fragment path; `apps/operate-web` reads it
  (`withdrawalLinkFromAddress`) and the application page books an interview with its place
  (`interviewPlaceBody`).
- `apps/operate-server/src/node.ts` — wiring only: the supplement source when a Postgres connection
  exists, and the drain's `interviewPlace` reader.
- **Upgrade:** on `--store pg-columns` run `operate-server column-schema` as the owner (the compose
  `column-schema` step does, on every `up`) to add `interview.location` and `interview.meeting_link`;
  measured on a populated database with both columns dropped, the step added them back with nothing
  else to do. `--store pg` needs nothing. No meta-schema change.

**Verified live** on PostgreSQL 16 in compose order (`crossengin apply` 1058 statements, `app-role`,
`column-schema`, `eraser-role`, `document-indexes` 69 of 69), the API as the confined
`crossengin_app` with the shipped compose `command:` plus `--subject-access-role erp_admin`, against a
local SES stand-in (`SES_ENDPOINT_URL`), **26 of 26 checks on `--store pg` and 26 of 26 on
`--store pg-columns`**: the acknowledgement's withdrawal link had no `?` and carried `#c=…&t=…`; an
`http:` link was 422 `recruiting_interview_link_invalid` and a link on an in-person interview 422
`recruiting_interview_place_mismatch`; a video interview booked without a link was invited with "the
company will send you the link", the link added by `PATCH` sent exactly one "Details of your
interview" email carrying it, and a notes change sent nothing and no email ever held the note; an
in-person invitation named the address; rejecting cancelled both future interviews and the applicant
received exactly one email, the decision, saying "The 2 interviews that were booked with you for this
role are cancelled"; the export answered v2 and complete with the candidate, the application and both
interviews, five rendered applicant emails (acknowledgement, three interview emails, decision) and no
withdrawal link, and the record discussion flagged `containsOtherDataSubjects`; its audit row recorded
`[{applicant_messages, 5}, {record_discussions, 1}]`; the fragment's values withdrew consent (202, the
candidate anonymised). The console's withdrawal page, opened in a browser at a `#c=…&t=…` link,
dropped the fragment from the address bar and withdrew consent on submit. The old `?c=…&t=…` form is
covered by the page's unit tests; the live browser check of it was not completed.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Links already sent carry the token in the query and stay valid; should a deployment be able to see how many withdrawals still arrive that way? | Product | 2027-03-31 |
| A rejection, reopening and second rejection is told once (the decision key is per application and decision kind, as in ADR-0571), so interviews cancelled by the second rejection are not mentioned to the applicant. | Engineering | 2027-03-31 |
| The export follows record discussions only; a staff member's direct message or channel post that names the applicant is not found, because nothing links it to a record. | Product | 2027-06-30 |
| `applicant_messages` re-renders with today's copy and the company's current name; a message whose wording has since changed is shown as it would read now, not byte-for-byte as sent. | Engineering | 2027-06-30 |
| The recruiter "resend acknowledgement" action was not built. | Product | 2027-03-31 |

## References

- ADR-0488 (subject access), ADR-0564 (recruiting), ADR-0566 (team chat), ADR-0570 (consent
  withdrawal), ADR-0571 (applicant emails), ADR-0443 (a null field is absent on every store).
- GDPR Article 15(1) and 15(3) (a copy of the personal data undergoing processing); Article 15(4)
  (the rights of others).
- WHATWG URL, fragment: not sent in an HTTP request; RFC 9110 §10.1.3 (`Referer` excludes the fragment).
