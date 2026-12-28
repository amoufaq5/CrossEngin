# ADR-0653: Payroll filing envelopes, contribution schedules and settlement snapshots

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-28 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0606, ADR-0607, ADR-0608, ADR-0617, ADR-0618, ADR-0625, ADR-0626, ADR-0635, ADR-0643 |

## Context

ADR-0643 made Saudi, Emirati and Egyptian payslips store the facts their filings read, and ADR-0625
did the same for the UK. Four things were still missing.

1. **Egyptian identity.** An Egyptian employee's facts had an insurance number and no national ID or
   tax registration number, so nothing an Egyptian return or the NOSI form reports about the person
   could be recorded, checked or frozen.
2. **End-of-service settlements read the profile.** A payslip froze its facts; a settlement did not.
   Posting read the settlement's own columns (termination date, reason) and nothing tied them to the
   figures the award was calculated from, and there was no payment file for an award at all, so the
   only way to pay one through a bank was by hand.
3. **No contribution schedule.** The Gulf and Egyptian payslips carried every social-insurance and
   pension line, and nothing summed them per employee for the officer who fills in the authority's
   return or reconciles the ledger.
4. **No UK envelope.** ADR-0618 produced the bare RTI Full Payment Submission. HMRC takes an FPS only
   inside a GovTalk envelope carrying an IRmark, so payroll software still had to wrap and mark it.

## Decision

**Egyptian identity facts.** `EgPayrollFactsSchema` gains `nationalId` and `taxRegistrationNumber`,
both optional and stored in `PayrollProfile.jurisdiction_facts` (classified `pii`).
`parseEgNationalId` checks what is published about the 14-digit national ID: the first digit is the
century of birth (2 for the 1900s, 3 for the 2000s), digits 2 to 7 are a real calendar date of birth,
and digits 8 and 9 are a governorate code from the list in `EG_NATIONAL_ID_GOVERNORATES` (28 codes,
88 meaning born abroad). The last digit is a check digit whose algorithm is not published, so it is
not checked. When the profile has a birth date, the ID must encode that date. A tax registration
number is nine digits, written with or without hyphens (`123-456-789`), stored as nine digits. An
Egyptian national with no ID calculates with a warning, because a return reports it. Both facts are
frozen in the payslip's `filing_facts` with the contribution base (null when the employee is not
insured).

**Contribution bases in every snapshot.** Saudi (`gosi_contributory_wage`), Emirati (the pension
outcome's base: null for no scheme, 0 for no earnings) and Egyptian (the insurable wage) payslips
store `contributionBaseMinor`. Saudi and Emirati snapshots are now parsed when built, and an
incoherent set of facts is refused (`facts_invalid`) rather than stored.

**Settlement snapshot.** `GratuitySettlement.calculation_facts` (json, `pii`, server-stamped) holds
what the award was calculated from: version, country, currency, rule set, calculation time, the
employee facts used (identity, dates, country facts), the award inputs and amount, and the country
module's filing facts. Posting reads the award, termination date and reason from it, and refuses:

- `409 payroll_end_of_service_facts_missing` when there is no readable snapshot (a settlement
  calculated before this change): reopen, calculate again, approve again;
- `409 payroll_end_of_service_facts_disagree` when the stamped amount or currency no longer matches
  the snapshot, so one of the two has been changed since calculation.

Paying a settlement **posted before this change** (no snapshot) uses its stamped amount, because a
posted settlement cannot be reopened and refusing would strand an award that is owed; an unreadable
or disagreeing snapshot is still refused.

**Settlement payment file.** `GET /v1/payroll/end-of-service/{id}/payment-file[?payDate=YYYY-MM-DD]`
builds the country's salary transfer file (Saudi WPS, UAE SIF) with one entry for a `posted` or
`paid` award. Identity and employee facts come from the snapshot; only the bank account is read from
the profile now. The award goes as other income: Saudi housing allowance 0, UAE variable income the
whole award. It needs the right to read settlements and profiles in full, refuses an unposted award
(`409 payroll_end_of_service_not_payable`), a settlement with no snapshot (`422
payroll_filing_facts_missing`) and missing employer facts, and answers 404 for another company's id.

**Internal contribution schedules.** Three new run documents, served by the existing
`GET /v1/payroll/runs/{id}/payment-file?format=…` for an approved, posted or paid run:
`gosi_contribution_schedule` (SA), `gpssa_contribution_schedule` (AE) and
`nosi_contribution_schedule` (EG). Each is a CSV: two `#` lines saying it is an internal schedule and
**not** the authority's file or upload format, then one row per covered employee (identity from the
payslip snapshot, contribution base, each contribution, employee and employer totals) and a total
row. Text cells that would start a formula get a leading apostrophe. Employees not covered are
counted, not listed. A run not approved is refused as for every run document
(`409 payroll_run_not_approved`), a payslip with no snapshot or no base is refused by name, and the
schedules need no employer facts (`filingsWithoutEmployerFacts`).

**UK FPS in its GovTalk envelope.** `rti_fps_govtalk` wraps the FPS `IRenvelope` in a
`GovTalkMessage` (envelope 2.0, class `HMRC-PAYE-RTI-FPS`, function `submit`, `GatewayTest` from the
facts, the tax office number and reference as keys, the software's channel routing) and adds the
IRmark to the `IRheader`, computed as HMRC specifies: the `Body` with the namespaces it inherits, the
`IRmark` removed, inclusive Canonical XML 1.0, SHA-1, base 64 in the document and base 32 in the
`x-crossengin-irmark` response header. The software facts live in
`payroll.employerFacts.GB.govTalk` (`vendorId`, `productName`, `productVersion`, `gatewayTest`, no
defaults). The envelope carries no `SenderDetails`, no credential is stored, and nothing is sent: a
`GovTalkTransport` seam exists with a local fake only (`LocalGovTalkTransport`), and
`submitGovTalkMessage` refuses a message whose IRmark is missing or wrong before calling a transport.
`withSenderDetails` shows where credentials would be added without touching the IRmark.

The payroll console page offers each country's documents as buttons, the schedules labelled
internal.

## Alternatives considered

- **Imitate the authorities' upload formats for GOSI, GPSSA and NOSI.**
  - **Pros:** one less retyping step for the officer.
  - **Cons:** no layout could be checked against an authority from this build.
  - **Why not:** a file shaped like an upload and not verified as one is worse than a schedule that
    says plainly what it is.
- **Submit the FPS to HMRC.**
  - **Why not:** out of scope by instruction; it needs Government Gateway credentials, a vendor ID
    from HMRC and a real transport, none of which this build holds or should hold yet.
- **Recompute a settlement's facts from the profile at posting.**
  - **Why not:** that is the defect: a profile corrected after approval would change what is posted and
    reported for an award already decided.
- **Refuse paying a settlement posted before snapshots existed.**
  - **Why not:** posted settlements cannot be reopened, so the award would be stranded; its posted
    entry was booked from the stamped amount, which is what it is paid from.

## Consequences

- **Positive:** settlements, like payslips, report the facts they were decided on; payroll officers
  get per-employee contribution summaries; UK payroll software can take an FPS ready marked.
- **Negative:** a settlement calculated before this change must be reopened and recalculated before it
  can be posted. A Saudi settlement whose employee facts are incoherent (for example an annuity scheme
  that needs a GOSI registration date with none recorded) is now refused at calculation, where it
  used to calculate. A new `pii` field raises the seven-pack sensitive-field count to 98.
- **Neutral:** `payroll.employerFacts.GB` accepts a `govTalk` block; the Bacs file ignores it.
- **Reversibility:** additive. The new documents are routes; the snapshot field is optional to read.

## Implementation notes

- `packages/payroll`: `eg-national-id.ts`, `contribution-schedule.ts`, `gb-govtalk.ts` (new, with
  HMRC's published IRmark example as fixtures); `eg.ts`, `sa.ts`, `ae.ts` and their filing-facts
  modules; `contract.ts` (`EndOfServiceResult.filingFacts`, `filingsWithoutEmployerFacts`,
  `PayrollPaymentFile.irmark`). `gb.ts` gains only the new filing entry. Depends on `@crossengin/xml`.
- `packages/operate-runtime`: `end-of-service-facts.ts`, `payroll.ts` (snapshot, posting reads),
  `payroll-handler.ts` (settlement payment file, employer facts skipped for schedules, IRmark header),
  `compile.ts` (route `payroll.end_of_service.payment_file`).
- `packages/pack-erp-core`: `GratuitySettlement.calculation_facts` with English and Arabic labels.
- `apps/operate-web`: refusal catalog entries (English, Arabic) for the three new codes; run document
  buttons on the payroll page.
- Count pins moved: seven-pack sensitive fields 97 → 98, erp-core classified fields 72 → 73, erp-core
  OpenAPI field census 692/964 → 693/965; the refusal census's PayrollRefusal site now has two
  occurrences; `LocalGovTalkTransport` is declared in `pg-unreachable-stores.ts`.

**Verified.**

- IRmark: our code reproduces HMRC's example canonical payload byte for byte and its IRmark in both
  encodings (including the base 32 form in HMRC's response). For our own envelope, the stated IRmark
  was recomputed independently with Python's lxml inclusive C14N, and earlier also with
  `xmllint --c14n`; all agreed.
- Schemas: the generated envelope validates against HMRC's `envelope-v2-0-HMRC.xsd` (with a local
  stub for the signature schema), its `IRenvelope` against `FullPaymentSubmission-2027-v1-0.xsd`, and
  HMRC's FPS business-rules XSLT reports 0 errors (a negative control reports 1).
- Live, on Postgres 16 in compose order (migrate, app role, eraser role, document indexes), with the
  API running as `crossengin_app` on `--store pg` and the compose command's flags: a company with
  the starter chart and two payroll officers; Saudi, Emirati, Egyptian and UK runs each refused the
  document before approval (`409 payroll_run_not_approved`) and refused self-approval; after a second
  person approved, GOSI, GPSSA and NOSI schedules downloaded as labelled CSV (Saudi contributions
  10,000 base: 900/75 employee, 900/75/200 employer), and the UK envelope downloaded with its IRmark
  in the header, matching lxml's recomputation, schema-valid and 0 business-rule errors. A Saudi
  settlement stored its snapshot; a client write to it was `422 field_server_owned`; its payment file
  was `409` before posting; after posting and a change to the profile's ID, the WPS file still
  carried the ID frozen at calculation and not the new one; `payDate=2027-02-30` was 400. A second
  settlement, tampered in the database, was refused `payroll_end_of_service_facts_disagree`, and with
  its snapshot removed, `payroll_end_of_service_facts_missing`; paying the first and re-downloading
  its file worked. Another company's user got 404 for both the settlement file and the schedule.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The GOSI, GPSSA and NOSI layouts are not verified; should a later build produce the authorities' own upload files once a published spec can be checked? | Payroll | 2027-03-31 |
| The Egyptian national ID check digit is unpublished and unchecked, and the governorate list was not confirmed against a CSO publication. | Payroll | 2027-03-31 |
| No transport to HMRC exists; submitting needs a vendor ID, credentials held by the submitter and HMRC's test service. Only `HMRC-PAYE-RTI-FPS` is enveloped (not EPS or the test-in-live class). | Payroll | 2027-06-30 |
| The WPS row for a settlement says "Salary" as its payment description, because the file has no other value in this build; is a distinct gratuity description needed by the banks? | Payroll | 2027-03-31 |
| The console has no button for a settlement's payment file; it is an API route only. | Product | 2027-03-31 |
| The Saudi, Emirati and Egyptian rule sets remain unverified against the authorities' calculators (ADR-0607, ADR-0608). | Payroll | 2027-06-30 |

## References

- HMRC, *IRmark generation step by step guide for Gateway protocol services* (v2.0) and the example
  submission, canonical payload and response published with it on GOV.UK.
- HMRC, *Generic IRmark specification* (v1.2); RTI RIM 2027 v1.0 (FPS schema, envelope schema,
  business-rules XSLT).
- W3C Canonical XML 1.0; RFC 4648 (base 32).
- ADR-0606, ADR-0607, ADR-0608, ADR-0618, ADR-0625, ADR-0643.
