# ADR-0570: Recruiters hear of applications, applicants can withdraw their consent, and one company cannot crowd out another's careers page

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-21 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0500, ADR-0564, ADR-0464, ADR-0482, ADR-0488, ADR-0369 |

## Context

ADR-0564 put a public careers page in front of every company that turns it on, and left three open
ends this increment closes.

1. **Nobody heard about an application.** The intake wrote a `JobApplication` and answered the
   applicant 202, and the only place the application then appeared was the recruiting console, for
   whoever happened to open it. A recruiter learned of an applicant by looking.
2. **An applicant could not take back their consent.** An applicant placed in the talent pool
   consents to being kept for `recruiting.talentPoolMonths` (default 12), and the expiry job
   anonymises them when that runs out. Until then there was no way for the applicant to withdraw —
   no account, no link, no route — although withdrawal must be as easy as giving consent (GDPR
   Art. 7(3)) and erasure is owed on request (Art. 17(1)(b)).
3. **One company's flood refused everybody's applicants.** The intake had one process-wide window
   of 60 submissions a minute. A script aimed at one company's page spent it, and every other
   company's real applicants were answered 429 for the rest of the minute.

## Decision

**A new-application notice to recruiters.** When the public intake writes a **new** application —
not an absorbed duplicate, not a honeypot submission, and never an application a recruiter types into
the console — it records one in-app notice per notified role, in ADR-0500's shape: a row in
`meta.notification_dispatches`, template `recruiting.application_received`, audience
`role_in_tenant` for `recruiter`, delivered by the ordinary drain and counted unread like any other.
The ledger stores no text, so the correlation id carries the application id, the opening id and the
opening's title (base64url); `recruitingNoticeContent` turns it into the reader's title, detail and
link (`/recruiting/applications/<id>`) at read time, and the inbox resolves it beside the chat and
job notices. The notice never carries the applicant's name or contact details: those sit behind the
application's own field grants, and a notice is read by every holder of the role. The title is the
one piece of text and is safe for a reason particular to this notice — it is raised only for an
opening the careers page listed, so the title was already published. The notice is recorded before
the 202, awaited, and a failure to record it is logged and never changes the applicant's answer.

The notified role is `recruiter` alone. Not the opening's hiring manager: `JobOpening.hiring_manager_id`
names an `Employee`, and an employee carries no link to a login, so reaching one would mean matching
a work email to a `meta.users` address — an inference, and a notice sent on one goes to whoever holds
the address. Not `erp_admin` or `hr_manager`: they hold everything, and an administrator told of every
applicant stops reading the inbox. A company that wants HR told grants `recruiter` as a secondary
role (ADR-0369). The compose grants `recruiter` its inbox (`--read-state-role recruiter`), with the
paired-lists deployment test, and a `[careers]` boot line warns when the notified role has no inbox,
when nothing drains, or when there is no notification store.

**A signed consent-withdrawal link.** The token is `<pepper version>.<base64url HMAC-SHA256>` over
the canonical JSON `[purpose, tenantId, candidateId]`, under a key derived per tenant from the
credential pepper by HKDF with its own info label (`crossengin.careers.consent-withdrawal.v1`,
`deriveCareersConsentWithdrawalKey` in `@crossengin/crypto`). It names the pepper version, so a
rotation that keeps the old pepper retired (ADR-0482) does not break a link sent before it. It has no
expiry: a withdrawal must be possible for as long as the data is kept, and once the candidate is
anonymised the link has nothing left to act on.

`POST /v1/public/careers/<slug>/consent-withdrawals` `{candidateId, token}` is a fourth public
careers route, out of the gateway like the other three. A valid link anonymises the candidate through
the `anonymise` transition — the same transition and effect the expiry job runs — as the system
writer with origin `intake` and operation `consent_withdrawal`, so the audit row reads
`intake:consent_withdrawal id:<uuid> transition:anonymise`. A hired candidate is not anonymised (the
application is the record of the hire, held under their employment); their `pool_consent` is set to
false. **Every request the route can parse answers the same 202** — forged token, a token for another
candidate or another company, an unknown slug, an already-anonymised candidate, a repeat — so the
route says nothing about who applied where. The one exception is reachable only with a valid link: a
workspace that cannot be written right now (suspended, archived, pending deletion) answers 503
`careers_unavailable`, because "received" would then be false and a valid link proves the holder
already knows the rest. A deleted workspace is no workspace here: its data is gone, so "received" is
true. The route is not gated on the careers page being published — a company that unpublished its
page still holds the applicant's details. With no credential pepper it answers 503
`careers_withdrawal_unavailable` and the boot line says so.

The applicant reaches it through a public console page, `/careers/<slug>/withdraw?c=<id>&t=<token>`,
which asks for confirmation before acting and then says only that the request was received. A
recruiter can fetch a candidate's link from `GET /v1/recruiting/candidates/{id}/withdrawal-link` —
given to exactly who may read the candidate, because it dispatches `candidate.read` as the caller —
and answer a request made by email or phone either by sending the link or by recording the withdrawal
directly (the console's Consent section runs `anonymise` as the recruiter, after a confirmation).

**A per-company submission window.** Each company slug gets its own window of 20 submissions a minute
(applications and withdrawals together), checked **before** the 60-a-minute process ceiling, which
stays. A company counts a submission only once the ceiling also admitted it, so a company over its
own limit spends none of the ceiling and a request the ceiling refused leaves no entry behind. The
window is keyed by the slug in the path, before it is resolved — no database read per flooded request,
and an unknown slug counts like a known one, so the limit is not an oracle for which slugs exist. The
map is bounded at 10,000 slugs, pruning stale windows first and refusing past the bound. The 429 has
the same shape and `retry-after` as before.

## Alternatives considered

- **Notify the opening's hiring manager by matching their employee email to a user.**
  - **Pros:** the person who will interview hears first.
  - **Cons:** an inference; a stale or shared address notifies the wrong person about an applicant.
  - **Why not:** a notice about a person must not be addressed by a guess. A link from `Employee` to a
    login is a schema decision of its own.
- **A new deployment secret for the withdrawal links.**
  - **Pros:** independent rotation.
  - **Cons:** one more required variable, and the deployments that serve the careers page already hold
    the credential pepper; with no new variable the link works on every shipped deployment.
  - **Why not:** the pepper is already a high-entropy secret the database does not hold, and HKDF with
    a dedicated label keeps this key separate from every other use of it (a test pins that it differs
    from the subject-access digest key derived from the same pepper).
- **A token that expires.**
  - **Why not:** the data it withdraws is kept for up to 36 months; an expired link would leave an
    applicant unable to withdraw something still held.
- **Answer "not found" for an unknown candidate or a bad link.**
  - **Why not:** it would confirm to anybody holding a candidate id whether that person applied.
- **Key the per-company window by tenant id.**
  - **Why not:** a database read per request, and only for slugs that exist — the flood would be
    resolved before being refused, and the limit would distinguish real slugs from invented ones.
- **Replace the ceiling by per-company windows only.**
  - **Why not:** the ceiling bounds the server's write load whatever the number of companies; the
    stated price of keeping it is that a flood across three or more companies still binds it.

## Consequences

- **Positive:** recruiters hear of each public application once, in their inbox, with a link and no
  personal details. An applicant can withdraw with one click and no account, and a recruiter can honour
  a request made any other way. A flood of one company no longer refuses another's applicants.
- **Negative:** the withdrawal link is a bearer credential for one act: whoever holds it can anonymise
  that one candidate — which is only what the applicant may ask for anyway — and it travels in a URL,
  so it may appear in a proxy's access log. Losing a retired pepper retires its links.
- **Neutral:** the 20-a-minute company limit and 60-a-minute ceiling are constants, said at boot.
- **Reversibility:** no catalog change. The notice is one template id; removing it leaves recorded
  dispatches readable as their template name. The route and the page can be removed without migration.

## Implementation notes

- `apps/operate-server/src/recruiting-notices.ts`: `buildApplicationReceivedDispatches(tenantId,
  notice, now, roles?)`, `recruitingNoticeContent(templateId, correlationId)` (exported for any channel
  that carries the notice), `formatCareersFollowUp`. The correlation id is kept within the 128
  characters `NotificationDispatchSchema` reads back — a longer one would be stored and then make the
  row unreadable to the drain and the inbox — by cutting the title by whole characters; a test parses
  the whole dispatch through the real schema.
- `apps/operate-server/src/careers-consent.ts`: `signConsentWithdrawalToken(ring, tenantId,
  candidateId)`, `verifyConsentWithdrawalToken(ring, tenantId, candidateId, token)` (constant-time,
  never throws), `careersWithdrawalPath(slug, candidateId, token)`, and `careersWithdrawalLink({origin,
  slug, tenantId, candidateId, ring})` for a sender that needs the absolute link.
- `apps/operate-server/src/careers.ts`: `CompanySubmissionWindows`, the `withdraw` route,
  `CareersTenant.active` (required), and the intake context's `onApplicationReceived` and `withdrawal`
  (required and nullable, so a deployment that cannot do either says so rather than defaulting).
- `served-surface.ts` declares `careers_consent_withdrawal`; the pre-authentication limiter counts it.
- `@crossengin/operate-runtime`'s intake origin gains the `consent_withdrawal` operation.
- New refusal code `careers_withdrawal_unavailable`, in both console refusal catalogs.

## Verification

Live on PostgreSQL 16 in compose order (`crossengin apply` 1,058 statements, `app-role` with DML on
136 of 161 tables, `document-indexes` 69 of 69), the API as `crossengin_app` (not superuser, no
`BYPASSRLS`) with the shipped compose `command:`; two companies (acme, beta), each with a recruiter
login, careers pages published:

- Applying twice with the same body answered 202 and 202; exactly **one** dispatch was recorded
  (`recruiting.application_received`, audience `recruiter`), the drain delivered it (status
  `completed`, delivered 1), the recruiter's inbox showed "New application: Warehouse supervisor:
  nights" linking to `/recruiting/applications/<id>`, and an `erp_admin` without the role saw nothing.
- The recruiter route answered the candidate's withdrawal link. A forged token, a token naming the
  wrong pepper version, a token for another candidate, and the valid token presented at the other
  company's slug each answered 202 and left the candidate `pooled` with their email intact. The valid
  link answered 202 and the candidate was `anonymised` with email and name blanked and the application's
  answers cleared; the audit row read `intake:consent_withdrawal … transition:anonymise`; a repeat
  answered 202. The same through the console's careers proxy (`next start`): the page loaded without a
  session and the proxied POST answered 202 and anonymised a second candidate.
- 30 rapid submissions to acme answered 13 × 202 and 17 × 429 (20 in the minute including 7 earlier),
  with `retry-after`; beta's next application answered 202.

Unit and package suites: `@crossengin/crypto` 415, `@crossengin/operate-runtime` 2,404,
`@crossengin/operate-server` 8,172 (257 files), `@crossengin/operate-web` 4,170, `@crossengin/testing`
838 (the refusal-code rule both ways); typecheck clean; `next build` clean.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| `notification-channel-survey.ts` lists no producer for the careers notice in `CHANNEL_DISPATCH_PRODUCERS`; its test only names the file. Whoever owns that module adds the entry. | Orchestrator | 2027-01-15 |
| The notice is recorded after the application is written, in a separate statement; a crash between the two loses the notice (the application stands). | Engineering | 2027-03-31 |
| The withdrawal link is not sent to the applicant by the platform; a recruiter copies it, or the email slice sends it with the acknowledgement. | Engineering | 2027-01-31 |
| An anonymised active candidate's applications stay in their pipeline stages, blanked; whether withdrawal also closes them is a recruiting decision. | Product | 2027-03-31 |
| The console's "record withdrawal" stores no channel or reason (email, phone, letter). | Product | 2027-03-31 |
| The per-company limit and the ceiling are constants; a deployment with many small companies under attack at once still meets the ceiling. | Engineering | 2027-06-30 |
| The notice copy is English on the server; the inbox shows it as sent. | Engineering | 2027-06-30 |
| The token travels in a URL query and may be written to an edge proxy's access log. | Engineering | 2027-03-31 |

## References

- GDPR Art. 7(3) (withdrawal as easy as giving consent), Art. 17(1)(b) (erasure on withdrawal).
- ADR-0500 (notices in the ledger), ADR-0564 (recruiting and the careers page), ADR-0464 (the
  same-answer intake), ADR-0482 (pepper rotation), ADR-0369 (secondary roles).
