# ADR-0544: A safety report reaches the authority on time, or says why it did not

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-18 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0338 (at-rest PHI), ADR-0348 (field grants), ADR-0372 (a fact with no claim), ADR-0419 (lifecycle state moves only by transition), ADR-0421 (server-owned fields), ADR-0500 (automation notices), ADR-0523 (industry packs per company), ADR-0532 (Arabic console), ADR-0533 (pharma distribution pack) |

## Context

ADR-0533 gave a pharmaceutical distributor batches, licences, registrations and recalls. It gave it
nothing for **adverse events and quality complaints**, and a distributor in the Gulf and Egypt
receives them every week: a pharmacist tells a medical representative that a patient was hospitalised,
a hospital returns a carton of discoloured tablets.

Three regulators state the same obligation in three documents, all read for this increment:

- **SFDA, Guideline on Good Pharmacovigilance Practices v4.1** (DS-G-008-V4.1, retrieved from
  `sfda.gov.sa`). VI.B.6: the clock starts when the information reaches *"any personnel of the MAH,
  including medical representatives and contractors"*, and contractual arrangements must specify the
  exchange timelines. VI.C.3's table: serious — 15 days; non-serious unexpected — 15 days;
  non-serious expected — 90 days; lack of efficacy — 15 days; **product quality — immediately (within
  1 day)**. VI.B.2: a patient is identifiable by *initials, ID, date of birth, age, age group **or
  gender***, and a report without the reporter's contact details is still valid if the organisation
  confirmed it with the reporter. VI.C.2.1.4: a confirmed quality defect is notified to the
  manufacturer and the SFDA separately and may require a recall.
- **EDA (Egypt), GVP v3 2026** (EDREX:GL.CAP.Care.015, retrieved from `edaegypt.gov.eg`). §6.1.1.15:
  day zero is counted in calendar days irrespective of weekends; the clock starts at any personnel
  including medical representatives and contractors. §6.2.2.2: serious — 15 calendar days,
  non-serious — 90.
- **EDE (UAE), Resolution No. 27 of 2026**, the GVP guideline of 27 July 2026: serious initial report
  within **5** days, final within 15; non-serious 90. **The resolution's own text was not retrieved**
  (the MOHAP site reset the connection); the figures are from a law firm's summary and are marked
  so in the code.

So a distributor's obligation is: record what it was told, on the day it was told, without identifying
the patient; tell the marketing authorisation holder within the days their agreement sets (which may
not exceed what the authority allows the holder); where it is itself the local responsible party, tell
the authority within the authority's deadline; have someone other than the person who entered it check
it before it goes; and be able to show, afterwards, what went late and why. ICH E2B(R3) is the format
every one of the three accepts.

Nothing in the repository did any of it.

## Decision

**Three companion entities in `pack-erp-pharma`, in their own module** (`src/pharmacovigilance.ts`,
so the batch-stock and track-and-trace increments editing the same pack conflict with this one in one
line of `pack.ts`): `SafetyCase` (an adverse event, an adverse event with a quality defect, a quality
complaint, or lack of efficacy), `SafetyCaseFollowUp`, and `SafetyCaseSubmission` — one per recipient
(the marketing authorisation holder, or an authority: SFDA, EDE, EDA or other) per report (the initial
report, or a follow-up). A new role, `pharmacovigilance_officer`. Nothing in core is redefined, so
ADR-0523 can still sell the pack to a company holding core records.

**A case identifies no patient, and that is what keeps the pack sellable on the shipped store.** It
records sex and age group (SFDA's own sufficient criterion) and never a name, initials, date of birth
or ID; when the reporter *is* the patient, a reporter name or contact is refused
(`pv_patient_identity_not_recorded`). The health facts (reaction, narrative, sex, age group) and the
reporter's name and contact are classified **`pii`** and read-restricted to the officer, the qualified
person and the administrator through field grants (ADR-0348); a sales representative may *enter* them
(they already know them) and cannot read them back. Measured in
`pharmacovigilance-classification.test.ts`: the pack declares no `phi` or `regulated` field, so
`decidePhiStorage` serves it on `--store pg`; reclassifying the same three fields `phi` refuses the
whole pack there — ADR-0523's `cannotServe` is that function — which would make a distributor with no
column-encryption secret unable to buy the pack at all. See Alternatives.

**The deadline is the server's, stamped and never typed.** A submission's `clock_start_on` (day zero,
or the follow-up's received date), `due_on` and `deadline_basis` (a sentence citing the guideline) are
effect stamps (ADR-0421: a body naming them is `field_server_owned`), recomputed while the submission
is still due if the case's seriousness or kind changes. The authority's deadline comes from the
recipient and the case's facts (`authorityDeadline`); the holder's from `exchange_agreement_days`,
which is refused when longer than the authority's deadline for that case
(`pv_exchange_days_exceed_authority`) — an agreement that lets the holder report late is not one a
distributor can sign under VI.B.6.

**Four eyes, by the server.** A case moves `received → triaged → reviewed → submitted → closed` by
transition only (ADR-0419). `triage` needs the minimum criteria (reporter, patient, product, reaction —
`pv_minimum_criteria_unmet`); `approve` is refused to whoever created, triaged or last changed the case
(`pv_four_eyes`) and to a case with nothing planned (`pv_no_submission_planned`); once reviewed the
case's content is frozen (`pv_case_locked`) and new information is a follow-up. A **significant**
follow-up reopens a reported case (`reopen` refuses without one), and its submissions are clocked
from the follow-up's date. A case closed is not terminal for the same reason.

**A late submission is recorded with its reason, never refused.** `submit` needs the day it was sent
(no earlier than the clock start, no later than today); past `due_on` it also needs a `late_reason`
and the server stamps `submitted_late`. This is the opposite of register P2.13's GDPR breach
notification, where a late fact is unstorable and so the one thing a regulator asks for cannot be
answered; here the late submission, its reason and the deadline it missed are all in the row.

**A served job tells someone before and at a missed deadline.** `erp-pharma-pv-deadlines` (hourly)
reads every due submission and every case with nothing planned (whose deadline is its country's
authority's, from day zero or the earliest uncovered significant follow-up) and raises an ADR-0500
notice through the existing ledger: two days before, to the tenant's `pharmacovigilance_officer`
holders (`role_in_tenant`); when missed, to them and to the administrators. The notice carries ids and
a date and nothing from the case; the due date is in the idempotency key, so a recomputed deadline is a
new notice and a re-run is not. Without a notification store it counts into the run's output.

**One ICH E2B(R3) export per submission.** `GET /v1/pharma/safety-submissions/{id}/icsr` builds an
`MCCI_IN200100UV01` batch around one `PORR_IN049016UV` message, using the OIDs and codes of the FDA's
published E2B(R3) example instances, with the patient's name `nullFlavor="MSK"`, sex in ISO 5218, the
age group, each seriousness criterion `true` or `NI`, the outcome, the suspect product with its
registration and batch, the primary source and the sender. It refuses a person who cannot read every
classified field (`pv_export_needs_full_read`), because an export with fields silently missing is a
different report.

**A quality complaint can start the recall.** When the qualified person sets a quality complaint's
assessment to `recall_required` with a proposed class, the server raises a **draft** `Recall` for the
case's batch (`RCL-<case number>`, class as proposed, reason naming the case and not its text) and
links it; ADR-0533's recall flow takes it from there.

**A console page, in English and Arabic.** `/pharmacovigilance` lists the open cases by urgency with
their nearest planned deadline, and the due submissions with their export and a mark-submitted button;
every string is in the catalog (ADR-0532), and every refusal code has an English and an Arabic entry in
the refusal catalog.

## Alternatives considered

- **Classify the patient fields `phi`.** Rejected on the measurement above: it makes the whole pharma
  pack — batches and recalls included — unsellable on `--store pg` without
  `--allow-plaintext-phi`, for data the pack deliberately does not hold. SFDA's identifiability
  criterion is met by sex and age group; a name is what the export masks anyway. The residual is
  stated below: free text can still identify a patient.
- **Refuse a late submission.** Rejected: that is the P2.13 defect. A regulator's first question is
  *what was late and why*.
- **Let the person type the due date.** Rejected: the deadline is the regulation applied to the case,
  and a typed date is a claim nothing checks.
- **Compute the unplanned-case deadline in the console too.** Rejected for now: it is the authority
  table a second time in the client. The page shows *no submission planned* and the job, which runs the
  server's function, raises the notice.
- **Submit to the authorities' gateways.** Not built: the SFDA and EDA platforms are upload portals
  and EDE's electronic route was not established; the export is what a person uploads.
- **Read the manifest's `entities: [...A, ...B]` only by its first spread** (the event-name rule's
  previous behaviour). Changed: the rule now follows every spread, because a pack may keep a module's
  entities in their own list. The producible-name census moved 307 → 324 for pharma and the union
  371 → 388, both re-measured against `resolveManifest`.

## Consequences

- A distributor can record a safety case on the day it is told, get it reviewed by a second person,
  report it in E2B(R3), and show afterwards which reports were late and why.
- The pack still declares no `phi`/`regulated` field and stays sellable on `--store pg`.
- 29 new refusal codes, each with an English and an Arabic catalog entry.
- The pharma pack has 19 entities, 2 more list views (the view total across the eight packs is 177)
  and 5 alert jobs, one of which notifies.

## Implementation notes

Files: `packages/pack-erp-pharma/src/pharmacovigilance.ts` (new; `workflows.ts` exports its
`lifecycle` helper, `pack.ts` spreads the new lists); `packages/operate-runtime/src/pharmacovigilance.ts`
(guards, effects, deadlines) and `pv-icsr.ts` (the export and its route); `apps/operate-server`:
`automation-notices.ts` (`automation.pv_deadline`, `buildPvDeadlineDispatches`),
`erp-job-handlers.ts` (`erp-pharma-pv-deadlines`); `apps/operate-web`: the page, `lib/pharmacovigilance.ts`,
two i18n area files, a sidebar link, catalog entries. Shared files, each a marked block or one line:
`operate-runtime/src/compile.ts` (guards, effects, stamps, the export route), `operate-server/src/node.ts`
(one line: `notices: automationNoticeStore()` into `buildErpJobProviders`), `testing/src/strategy/refusal-codes.ts`
(the `PV_REFUSAL_STATUS` vocabulary) and `manifest-event-names.ts` (every spread is a root), and
`deploy/Caddyfile` (`/pharmacovigilance` joins the console routes the apex redirects, which
`deployment-defaults.test.ts` fences against `apps/operate-web/app` in both directions — the first
full run failed on exactly that).

Tests: `pack-erp-pharma` 11; `operate-runtime` 2,276 in 79 files (17 new across `pharmacovigilance.test.ts`
and `pv-icsr.test.ts`); `operate-server` 7,693 in 233 files (8 new: the job, the notice, the classification
measurement); `testing` 837; `operate-web` 3,340 in 30 files. Typecheck clean in all five; one `next build`.

Verified live on PG 16 as `crossengin_app` (NOSUPERUSER, NOBYPASSRLS) in compose order — migrate,
app role, document indexes, then `--pack erp-pharma` with five api-keys naming principals — on
**both** `--store pg` and `--store pg-columns` (after `column-schema --grant-to crossengin_app`):
**39 of 39 checks each**. Among them: a sales representative records a case and reads it back with
every personal field withheld; a future day zero and a named patient-reporter are refused; the SFDA
submission is stamped `due_on` = day zero + 15 with its basis; a 20-day holder agreement is refused;
the triager's approval is `pv_four_eyes` and the qualified person's succeeds; the reviewed case is
locked; the export parses as XML, masks the name, carries the batch and escapes the narrative;
regulatory affairs is refused the export; the deadline job, run as the worker claims it, writes four
notices (two overdue submissions to officers and administrators) with no case text in the ledger and
none on a second run; a late submission is refused without a reason and stamped late with one; and a
quality complaint raises a draft class II recall naming the batch.

## Open questions

1. **The job is not enqueued for a company that bought the pack per company** (ADR-0523 open question
   1): on such a deployment the console's deadline column is the only signal. This is the sharpest gap.
2. **A notified officer may not be able to open their inbox**: the shipped compose grants read state to
   `erp_admin`, `platform_admin` and `controller`, not `pharmacovigilance_officer`, and the
   `[automation]` boot line checks only the unusual-entries roles.
3. **A write's response does not show the server's stamps** (`triaged_by`, `due_on`, `submitted_late`,
   `recall_id`): effects run after the response is built, so they appear on the next read. True of
   every effect stamp in the repository; the console reloads after each action.
4. **The E2B(R3) export is schema-shaped and not validated**: no ICH XSD or business-rule validator was
   run, no authority accepted a file, MedDRA is a free-text code with no dictionary, and the reporter's
   contact (`pii`) is in the file because the recipient needs it.
5. **The EDE figures are from a secondary source.**
6. **Free text can identify a patient**, and `pii` is plaintext at rest; the console and the export say
   nothing about it.
7. **Retention**: a pharmacovigilance record outlives a marketing authorisation by years, and an
   Article 17 tenant deletion destroys the cases with everything else; neither retention set names them.
8. `deadline_basis` is an English sentence the Arabic console shows as stored.

## References

- SFDA, Guideline on Good Pharmacovigilance Practices v4.1 (DS-G-008-V4.1): VI.B.2, VI.B.6, VI.C.2.1.4, VI.C.3.
- EDA, Guideline on Good Pharmacovigilance Practices v3 (2026), EDREX:GL.CAP.Care.015: §6.1.1.15, §6.2.2.2.
- EDE Resolution No. 27 of 2026 (GVP guideline), as summarised by Clyde & Co, September 2026.
- ICH E2B(R3) Implementation Guide; FDA E2B(R3) example instances; ICH E2D.

## For CLAUDE.md

**A safety report reaches the authority on time, or says why it did not (ADR-0544).**
`pack-erp-pharma` gains `SafetyCase`, `SafetyCaseFollowUp` and `SafetyCaseSubmission` (own module,
role `pharmacovigilance_officer`); the rules are in `operate-runtime/src/pharmacovigilance.ts`. A case
names no patient — sex and age group only, enough under SFDA GVP v4.1 VI.B.2 — and its health facts
and reporter contact are `pii`, read-restricted by field grants, so the pack still declares no
`phi`/`regulated` field and stays sellable on `--store pg` (`phi` would refuse the whole pack there,
measured). A submission's `due_on` is stamped by the server from day zero, seriousness and recipient
(SFDA quality 1 day, serious 15, non-serious expected 90; EDE serious 5; EDA serious 15; a holder's
agreed days, refused past the authority's); approval is refused to whoever created, triaged or last
changed the case; a late submission needs a reason and is stamped `submitted_late`, never refused.
`erp-pharma-pv-deadlines` raises `automation.pv_deadline` notices two days before and at a missed
deadline; `GET /v1/pharma/safety-submissions/{id}/icsr` exports ICH E2B(R3) XML (unvalidated); a
quality complaint marked `recall_required` raises a draft `Recall`. Console page `/pharmacovigilance`
in English and Arabic. Open: the job is not enqueued for a per-company pack, officers are not granted
the inbox on the shipped compose, and the export has not been validated against an XSD or an authority.

## Addendum: both open items closed at the merge

The deadline job now runs for each company holding the pharma pack through ADR-0541's per-company job
source (live: `erp-pharma-pv-deadlines` queued and completed for the pharma company alone), and the
shipped compose grants `pharmacovigilance_officer` read state, with a deployment test pairing the grant
with the notified role and an `[automation]` boot line naming the role when a deployment that serves the
job does not grant it.
