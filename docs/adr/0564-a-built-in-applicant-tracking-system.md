# ADR-0564: A built-in applicant tracking system, with a public careers page

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-21 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0335 (actor columns), ADR-0348 (field grants), ADR-0421 (server-owned fields), ADR-0430 (system writer), ADR-0464 (public access-request intake), ADR-0487 (object storage), ADR-0488 (subject access), ADR-0492 (AI assist), ADR-0500 (automation notices), ADR-0532 (Arabic console), ADR-0546 (settings revisions) |

## Context

ERP Core's HR module had employees, positions and leave, and nothing before an employee exists. A
company hiring used a separate applicant tracking system and re-typed every hire. The owner asked
for one inside the ERP: job openings with screening criteria, a public careers page applicants use
without an account, automatic screening that sorts applicants and never rejects anyone on its own,
a talent pool for people who were not a fit this time, and a hire that creates the employee.

Three constraints shaped it. A public intake is unauthenticated and so must not be an enumeration or
abuse surface (ADR-0464 is the precedent). An applicant's details are personal data the company may
keep only with consent and only for a stated time. And the person deciding a hire is a person: a
machine may sort applications, but a rejection or a hire is someone's act and is recorded as theirs.

## Decision

**The data model is four ERP Core entities** (`packages/pack-erp-core/src/recruiting.ts`), in a new
`recruiting` module, every label in English and Arabic:

- `JobOpening` — title, department, position, hiring manager, location, work mode, employment type,
  description, closing date, and the screening rules: `auto_screening`, `min_years_experience`,
  `required_skills`, `accepted_locations`, `requires_work_authorization` and `screening_questions`
  (JSON: key, question, kind `yes_no|number|text|choice`, optional `required`, `options` and a
  `knockout`). Lifecycle `draft → open ⇄ paused → closed → open` (publish, pause, resume, close,
  reopen); `published_at` is a server stamp set on first publication.
- `Candidate` — the person: name, email, phone, location, headline, years of experience, skills, CV
  text and file, and the pool fields `pool_status` (`active | pooled | hired | anonymised`),
  `pool_consent`, `pool_consent_expires_on`, `pooled_at`, `anonymised_at`. Personal fields are
  `pii`; `email` is `dataSubject: true`, so ADR-0488's subject access export finds a candidate.
- `JobApplication` — one candidate for one opening: stage, source (`careers_page | referral |
  agency | manual | talent_pool`), answers, CV, cover letter, consent, and the screening result
  `fit_result`/`fit_score`/`fit_reasons`/`screened_at` plus a person's `override_decision`,
  `override_reason`, `overridden_by`, `overridden_at`; `hired_employee_id` links the hire. Lifecycle
  `new → screening → shortlisted → interview → offer → hired`, with `rejected` and `talent_pool`
  reachable from every open stage and back into review.
- `Interview` — time, interviewer (an `Employee`), mode, status, notes.

A `recruiter` role (Arabic «مسؤول التوظيف») holds the pipeline; `hr_manager` and `erp_admin` hold it
too and are the only roles that may hire. The screening, override, stage and anonymisation fields
are server-owned (ADR-0421), so a client cannot write a verdict.

**Screening is deterministic and sorts, never rejects** (`packages/operate-runtime/src/recruiting.ts`).
A new application on an opening with `auto_screening` is checked against exactly what the opening
declares, each check answering `pass`, `fail` or `unknown` with a sentence: any `fail` is `not_fit`,
otherwise any `unknown` is `needs_review`, otherwise `fit`. An opening declaring nothing screens
nobody as fit (`needs_review`, with a reason saying no rules were declared). `fit` moves the
application to `shortlisted`, `needs_review` to `screening`, `not_fit` to `talent_pool`. Nothing is
rejected by the machine. The knockout answers are never sent to the public page.

**A person overrides, and both verdicts stay.** `POST /v1/recruiting/applications/{id}/override`
`{decision: fit|not_fit, reason}` (reason 5..2000 characters) records the person's decision beside
the screening's and moves the application (`shortlist` for fit, `move_to_pool` for not fit), as the
caller, through the gateway's own handlers; a hired application is 409
`recruiting_override_not_possible`.

**The pool keeps people only with their consent, for as long as they agreed.** An application
entering `talent_pool` pools its candidate only when the candidate gave pool consent, until today plus
`recruiting.talentPoolMonths` (a tenant setting, 1..36, default 12); a guard refuses pooling a
candidate without consent (`recruiting_pool_consent_required`). The daily job
`erp-core-talent-pool-expiry` (03:17 UTC) transitions every pooled candidate whose consent has
ended to `anonymised`, and an effect in that transition's transaction blanks the candidate's name
(to a placeholder, since it is required), contact details, CV and every application's answers and
interview notes, keeping the records so pipeline counts stay true. The pool is searched with the
ordinary list (`?pool_status=pooled&q=…`), and putting someone forward for another opening is an
ordinary `JobApplication` create with `source: talent_pool`, screened like any other.

**A hire is one transaction that creates the employee.** `POST /v1/recruiting/applications/{id}/hire`
`{employeeNumber, workEmail, hireDate, positionId?, departmentId?}` runs inside the compiled server's
unit of work (ADR-0511) as the caller: it creates the `Employee` from the candidate and the opening
(position and department defaulting to the opening's) through the guarded create handler, then fires
the application's `hire` transition with `hired_employee_id`. Either refusal rolls both back. Only an
application at `offer` can be hired (`recruiting_hire_needs_offer`), and the hire marks the
candidate `hired`.

**The careers page is a public, out-of-registry intake behind `--careers`**
(`apps/operate-server/src/careers.ts`), shaped after ADR-0464:

- `GET /v1/public/careers/{slug}` lists a company's **open** jobs (at most 200), `GET
  …/{slug}/jobs/{jobId}` one job with its questions (knockouts stripped), and `POST
  …/{slug}/jobs/{jobId}/applications` applies. A company appears only when its tenant is active and
  its `recruiting.careersPage` setting is on; an unknown company, an unpublished page and a closed job
  answer one identical 404 (`careers_not_found`).
- The POST is counted by the pre-auth limiter, takes 64 KiB of JSON plus a base64 CV of up to 2 MiB,
  passes a per-process window (60 a minute), carries a honeypot field, and answers the **same 202
  `{status: "received"}`** for a new applicant, a returning one and a honeypot hit. A body the schema
  refuses is 400 naming only the fields.
- The write is the system writer's `intake` origin (new, `req_intake_` request ids, audit reason
  `intake:job_application id:<intakeId>`), acting as `--job-actor-role`, so the candidate and the
  application go through every guard and effect a console create does, and the screening runs.
- A returning applicant is found by email and **never rewritten** by a public form; only a new
  application is added (a second application to the same opening is absorbed).
- A CV file is accepted only when `--file-routes` configures object storage: the server requests an
  upload bound to `JobApplication.cv_file` (ADR-0487), PUTs the bytes and completes it. Without
  storage the job's detail says `cvUpload: {accepted: false}` and the page asks for text instead; a
  file sent anyway is 400 `careers_cv_upload_unavailable`.
- `served-surface.ts` declares the two paths (`careers_listing`, `careers_application`), and the
  OpenAPI coverage reports them.

**The console** (`apps/operate-web`) gains *Recruiting* in the sidebar (shown when the viewer may list
openings): an openings tab with create and per-opening counts, a talent-pool search with put-forward,
and a careers-page tab with the apply link (`GET /v1/recruiting/careers`), publish toggle, intro and
consent months saved through ADR-0546's conditional settings save. An opening page carries the status
actions, **copy apply link**, a pipeline board whose moves are the caller's transitions with refusals
shown, and the rules editor. An applicant page shows the candidate, answers, the screening's reasons,
the override form, interviews, and the hire form. The public pages `/careers/<slug>` and
`/careers/<slug>/<jobId>` are outside the signed-in middleware and the app chrome, mobile-first, in
English and Arabic, and post through a small proxy (`/api/careers/…`) that refuses cross-site posts and
oversized bodies before reading on.

**The compose passes `--careers`.** Mounting the routes publishes no company: each page is dark until
its administrator publishes it, and the unpublished answer is indistinguishable from an unknown
company. The talent-pool expiry job needs the scheduler and worker the compose already runs.

## Alternatives considered

- **One `Applicant` record per application, no `Candidate`.**
  - **Pros:** one entity fewer.
  - **Cons:** a person applying twice is two people; the talent pool, consent and anonymisation are
    about a person, not an application.
  - **Why not:** the pool would have to deduplicate on every read and the expiry would anonymise one
    application while the person's other ones kept their details.
- **Reject a not-fit application automatically.**
  - **Pros:** the pipeline empties itself.
  - **Cons:** a machine decision with legal weight in several markets, made on rules a recruiter typed
    quickly; and a rejected person is lost to every later job.
  - **Why not:** the owner asked that not-fit applicants go to the pool, and a rejection stays a
    person's act.
- **Let the AI decide fit.**
  - **Pros:** reads CVs a rule cannot.
  - **Cons:** not explainable as checks, not reproducible, and sends CVs (personal data) to a vendor.
  - **Why not:** screening must say why, the same way every time; an AI summary for a recruiter is left
    open (below) and would never set `fit_result`.
- **Mount the careers page in the gateway registry with an anonymous principal.**
  - **Pros:** no new interceptor.
  - **Cons:** the gateway has no anonymous write path, and a public route would need its own rate
    limit, body caps and identical answers anyway.
  - **Why not:** ADR-0464 already built and argued this shape for the access-request form.
- **Leave `--careers` off in the compose.**
  - **Pros:** the smallest public surface by default.
  - **Cons:** every company's "Copy apply link" would say the server does not serve the page, and
    turning it on needs an operator edit for a feature each company already controls.
  - **Why not:** the per-company publish setting is the real switch, and its absence answers 404.

## Consequences

- **Positive:** a company can post a job, take applications on a public page in two languages,
  see them screened with reasons, keep the not-fit ones in a consented pool, and hire into the
  employee register without re-typing anything; every write is guarded and audited.
- **Positive:** consent expiry is enforced by the platform, not by a recruiter remembering.
- **Negative:** `erp-core` grows by four entities, one role and one job, which moves several count
  pins across the workspace (event names, view permissions, sensitive fields, ABAC survey, role
  fence, subject-access fields) — all updated here.
- **Negative:** the intake writes as `--job-actor-role` (default `erp_admin`), a bounded escalation
  the audit row names (`intake:job_application`), as ADR-0465's starter chart does.
- **Negative:** a public POST endpoint exists on every deployment running the compose; it is rate
  limited and answers nothing useful until a company publishes.

## Verification

- Unit: `pack-erp-core` 69, `operate-runtime` 2399 (15 new in `recruiting.test.ts`),
  `operate-runtime-pg` 1001, `operate-server` 8042 (14 in `careers.test.ts`, 7 in
  `recruiting-routes.test.ts`, a talent-pool expiry handler test, the compose fence), all eight
  packs, `@crossengin/testing` 837 (workspace rules, including refusal codes and event names),
  `operate-web` 3854 (catalog parity, English-literal scan, the careers proxy guards, 7 in
  `lib/recruiting.test.ts` comparing the client's transitions with the pack's source). Typecheck clean
  for every touched package. One `next build`, then deleted.
- Live on PG 16 in compose order (`crossengin apply` 1041 statements, `app-role`, `document-indexes`),
  the API as `crossengin_app` (not superuser, no `BYPASSRLS`) with the shipped compose `command:`
  (which now includes `--careers`), a tenant onboarded with `deploy/onboard-tenant.sh`:
  - an unpublished company and an unknown slug answered the same 404; publishing via a conditional
    settings PUT then listed two open jobs; the public job detail carried no knockout;
  - a fit applicant, a not-fit applicant and a honeypot submission all answered the identical 202; the
    honeypot left no record; the fit one was `shortlisted` (score 100), the not-fit one
    `talent_pool` with its five reasons and the candidate pooled until today + 6 months (the tenant's
    setting); an invalid body was 400 naming four fields;
  - the pool search found the pooled candidate; putting him forward created an application on the
    second opening (`source: talent_pool`); an override to fit shortlisted him and kept the screening's
    verdict; a too-short reason was 400;
  - interview → offer → hire created `Employee` E-1001 from the candidate and marked the application
    hired; a second hire was 409 `recruiting_hire_needs_offer` and an override after hire 409;
  - a pooled candidate's consent backdated in SQL was anonymised by an `erp-core-talent-pool-expiry`
    run (`{"examined": 1, "anonymised": 1}`), its application's answers and CV blanked, the audit row
    reading `job:erp-core-talent-pool-expiry run:… transition:anonymise`; intake writes audit as
    `system` with `intake:job_application id:…`;
  - through `next start` against that API: `/careers/acme` and the job page rendered in English and
    Arabic without a session, an Arabic browser submission was screened `fit`, a cross-site POST to
    the proxy was 403, and signed in, the Recruiting board moved an application to interview and the
    applicant page showed the reasons, the override and the interview form.
- Not verified: a CV upload against real object storage (no `--file-routes` storage was available),
  and the console's talent-pool put-forward button (the same create was exercised through the API).

## Open questions

- **An optional AI fit summary** for a recruiter, through ADR-0492's assist guard, written from the
  checks and the CV and never setting `fit_result` — not built. A CV to a vendor model would need
  ADR-0498's opt-in.
- **Notifications**: nothing tells a recruiter a new application arrived, or an applicant that they
  moved; ADR-0500's notice shape would fit the first.
- **A per-company or per-address rate limit** on the public POST: the window is per process, as for
  ADR-0464, and behind a proxy every request shares an address.
- **A put-forward application's create response** carries the pre-screening stage; the screening runs
  in an effect after it, so a client that wants the verdict reads the record again (the console does).
- **Withdrawal of pool consent by the applicant** has no public route; a recruiter can remove someone
  from the pool, and the expiry runs regardless.
- **Interview scheduling** is a record, not a calendar invitation.

## For CLAUDE.md

ERP Core has an applicant tracking system (ADR-0564): `JobOpening`, `Candidate`, `JobApplication`,
`Interview`, role `recruiter`. New applications are screened deterministically against the opening's
rules into shortlisted / screening / talent_pool, never rejected; a person overrides with a reason
(`/v1/recruiting/applications/{id}/override`) and hires in one transaction that creates the employee
(`…/hire`). The pool keeps a candidate only with consent until `recruiting.talentPoolMonths`, and the
daily `erp-core-talent-pool-expiry` job anonymises expired ones. `--careers` (on in the compose) serves
`/v1/public/careers/<slug>` as an out-of-registry intake (identical 202, honeypot, pre-auth limiter,
CV only with `--file-routes`), published per company by `recruiting.careersPage`; operate-web has
Recruiting and public `/careers/<slug>` pages in English and Arabic.
