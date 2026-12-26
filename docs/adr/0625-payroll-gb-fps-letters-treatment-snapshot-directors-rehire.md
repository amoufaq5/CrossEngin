# ADR-0625: UK FPS per NI letter, line treatment, a filing snapshot, directors' alternative NICs, re-hires

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0606, ADR-0607, ADR-0608, ADR-0617, ADR-0618 |

## Context

ADR-0618 built the RTI Full Payment Submission (FPS) for an approved UK run and left five open
questions about what it could not say correctly:

1. **NI figures to date were one set of totals.** The FPS carries one `NIlettersAndValues` block per
   NI category letter used in the tax year, each with that letter's earnings bands and
   contributions to date. With one set of totals, an employee who changed letter in the year
   (turning 21, reaching State Pension age, a married woman's reduced-rate election ending) could not
   be filed: ADR-0618 refused the FPS when it could see figures from another letter.
2. **Payslip lines kept no tax and NI treatment.** The FPS's item 59 (`PayAfterStatDedns`), item 58A
   (`NonTaxOrNICPmt`, payments not subject to tax or NI) and item 58B (`DednsFromNetPay`) need to
   know which entered lines were outside tax and NI. ADR-0618 wrote net pay as item 59 and omitted
   58A and 58B.
3. **The FPS read the employee's facts when it was built,** not when the pay was calculated. A tax
   code or NI letter changed after calculation (the usual case: HMRC sends a new code) was filed
   against pay calculated under the old one.
4. **Directors could only use the annual earnings period.** HMRC lets a director pay NICs on account
   each pay period, as an ordinary employee does, and settle on the annual basis at the last payment
   of the year (CA44 paragraphs 6 to 9). That arrangement was not available.
5. **The starter test could not tell a re-hire.** "Hired in this tax year and this is the first
   payslip" was true of a person who left and came back in the same year only if their earlier
   payslips were ignored; in fact their earlier payslips made the first new payslip look like a
   continuing one, and their earlier figures were carried into the new employment.

Measuring the code for item 5 found one more defect: a starter's P45 figures typed into the
profile's opening year to date were stored under `taxable_pay` and `tax_paid`, so the FPS reported
the previous employer's pay as this employment's pay to date.

## Decision

All five are closed for GB. The rule behind all of them is the same: **a filing reports what was
calculated, so everything the filing reads is fixed at calculation and stored on the payslip.**

1. **NI figures are kept per letter.** Each payslip's year to date carries, beside the totals, six
   figures per letter used (`ni_letter_<L>_earnings`, `_employee`, `_employer`, `_at_lel`,
   `_lel_to_pt`, `_pt_to_uel`), and a director's year to date the same under `director_ni_letter_<L>_*`
   plus the order the letters were first used. The FPS writes one block per letter, refuses more than
   four (the schema's limit) and refuses letter figures that do not add up to the totals. A director
   whose letter changed is worked out as CA44 paragraphs 57 to 61 say: the year's earnings are stacked
   with the reduced-rate letters (B, E, I) first and the others in the order they were used, and each
   letter's slice is charged at its own rates against the annual thresholds.
2. **Each entered payslip line stores its treatment** (`PayslipLine.taxable`, `insurable`). The FPS
   writes item 58A as the entered earnings that are neither taxable nor insurable, 58B as the entered
   deductions that are neither (plus relief-at-source pension contributions), and 59 as
   net + 58B − 58A, which is HMRC's identity. A line with no stored treatment is refused by name.
3. **The payslip freezes its filing facts** (`Payslip.filing_facts`, classified `pii`, read by the
   payroll readers and written by nobody): tax code, NI letter, student and postgraduate loans,
   pension scheme, payroll ID, the director's NIC method and week of appointment, starter and re-hire,
   birth, hire and leaving dates, the RTI facts, and the period's NI figures per letter. The FPS reads
   only this snapshot. **A payslip calculated before this change has no snapshot, and the FPS refuses
   it** with `payroll_filing_facts_missing` naming the payslips, telling the officer to calculate the
   run again (reversing it first if posted). It does not fall back to the employee's current facts,
   because that is the defect being closed. Payroll shipped in the same release batch as ADR-0606, so
   no deployment holds such payslips yet. Names are deliberately not frozen: the FPS takes the
   employee's current name, as the Bacs file does.
4. **The alternative arrangement is opt-in per director**: `directorNicMethod: "alternative"` in the
   GB facts, refused for someone who is not a director. Each period is on account at the period
   thresholds; at the last regular payment of the year (tax month 12, or a pay date with no regular pay
   date left in the year) or at the payment on or after a leaving date, the year is reassessed on the
   annual basis and the difference paid or refunded. The FPS reports such a director with
   `DirectorsNIC` `AL`. Switching back to the standard method part-way is the early reassessment of
   CA44 paragraph 8 (the annual basis from then on); switching to the alternative arrangement after
   NICs have been worked out on the annual basis in the year is refused.
5. **A re-hire is a new employment.** For GB, a payslip whose period ended before the profile's
   current hire date belongs to an earlier employment: its figures are not carried, but handed to the
   calculation as the earlier employment. The new employment's figures start at nought, its payroll ID
   must be given and must differ from the earlier one (refused otherwise, as RTI requires), and the
   earlier employment's taxable pay and tax are carried as previous-employment figures so cumulative
   PAYE is right. The first payslip of the new employment is the starter.

P45 figures now go under `previous_employment_taxable_pay` and `previous_employment_tax_paid` in the
opening year to date: they count for PAYE and are not reported as this employment's pay to date.

## Alternatives considered

- **Fall back to the employee's current facts for a payslip with no snapshot.**
  - **Pros:** no recalculation needed for older payslips.
  - **Cons:** files pay under facts it was not calculated under, silently.
  - **Why not:** it is the defect. No stored payslip needs it, and a recalculation is cheap.
- **Re-derive per-letter figures from the payslip history at filing time.**
  - **Pros:** no new year-to-date keys.
  - **Cons:** a director's per-letter split depends on the stacking order over the whole year, and a
    history read at filing time is the "read later what was decided earlier" shape item 3 removes.
  - **Why not:** the figures are a result of the calculation and belong with it.
- **A per-payslip flag for "new employment" instead of comparing period end with hire date.**
  - **Pros:** explicit.
  - **Cons:** one more thing to set by hand, and forgetting it carries the wrong figures.
  - **Why not:** the hire date already says when this employment began; a payslip before it is not
    this employment's.

## Consequences

- **Positive:** an FPS can be built for letter changes, directors on either method, re-hires, and
  untaxed payments or deductions from net pay, and reports what was calculated.
- **Negative:** a year to date that predates per-letter keys (a payslip calculated before this change
  earlier in the same year) cannot be split: the calculation keeps the totals and warns, and the FPS
  falls back to ADR-0618's single block, refusing when it can see figures from another letter.
  Correcting a hire date forward past a posted payslip now reads as a re-hire and asks for a new
  payroll ID.
- **Neutral:** three new fields on ERP Core (`Payslip.filing_facts`, `PayslipLine.taxable`,
  `PayslipLine.insurable`), additive on both stores, with Arabic labels.
- **Reversibility:** the fields can be ignored; the per-letter keys sit beside the totals the old code
  read.

## Implementation notes

- `packages/payroll/src/jurisdictions/gb-ni-letters.ts`: per-letter keys, the split check, and
  `stackDirectorNic` (CA44's change-of-category order).
- `packages/payroll/src/jurisdictions/gb-filing-facts.ts`: the snapshot's schema (`v: 1`).
- `gb.ts`: the alternative arrangement, the re-hire handling, per-letter writes, line treatment, and
  the snapshot. `isLastRegularPaymentOfYear` is exported for tests.
- `gb-rti-fps.ts`: reads only the snapshot and the stored treatment.
- `packages/operate-runtime/src/payroll.ts`: `yearToDateFor` splits by employment for a module with
  `yearToDatePerEmployment`; the snapshot and treatment are stored. `payroll-handler.ts` passes them
  to the filing.
- `payroll_filing_facts_missing` is in the refusal catalog in English and Arabic.

## Verification

- **HMRC CA44 (2026-27) worked examples as tests, figure for figure:** the alternative arrangement for
  Mr Armstrong (A, £1,615 a month), Mr Taylor (M), Mr Morris (A, £10,000 bonus in June) and Mr Johnson
  (F, freeport, with the employer's £137.55 refund at month 12); and the change of category for
  Mr Williams (M then A), Mr Roberts (A then C; CA44 prints the band as 17,340 where its own arithmetic
  gives 17,430), Mrs Brown (B then A) and Mrs Cross (B then A). A one-letter year gives exactly the old
  single-letter calculation.
- **Schema and business rules:** two five-employee FPS documents (month 12 with a letter change, a
  director M then A, an AL director, untaxed payments and deductions from net pay; month 7 with a
  re-hire and a new payroll ID) validated against HMRC's `FullPaymentSubmission-2027-v1-0.xsd` with
  lxml and against HMRC's published 2027 business-rule stylesheets, as ADR-0618 did: valid, no
  business-rule errors. A negative control with the same letter twice fails `NILETTER.1`.
- **Through the compiled server** (`operate-runtime` tests): the snapshot and line treatment are
  stored at calculation, an FPS built after the profile's tax code changed still files the calculated
  code, a payslip with no snapshot is refused `payroll_filing_facts_missing`, and a re-hire's first
  payslip is refused until a new payroll ID is given and then restarts the employment's figures with
  the earlier pay carried as previous employment.
- Tests: payroll 333, operate-runtime 2,570, pack-erp-core 69, testing 840, operate-web 5,689, all
  passing; typecheck clean in each.
- **Live, on Postgres 16** in compose order (`crossengin apply`, `app-role.sql`, `eraser-role.sql`,
  `document-indexes`), the API as the confined `crossengin_app` role with the shipped compose command
  on `--store pg`: a tenant, two people signed in, a GB profile with a £3,000 salary and a £90 staff
  loan, a run calculated by one person and approved by the other. The stored payslip carried its
  filing facts (`1257L M1`, letter A), the loan line `taxable: false, insurable: false` and the
  salary line both `true`. The profile's tax code was then changed to `BR`, and the FPS (200) still
  filed `1257L`, with `DednsFromNetPay` 90.00, `PayAfterStatDedns` and one block for letter A; that
  document passed the 2027 XSD and business rules. With the snapshot removed from the stored row,
  the FPS answered 422 `payroll_filing_facts_missing` while the Bacs file for the same run still
  answered 200.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| `PayIdChgd` / `OldPayId`: a payroll ID changed within one employment is not reported. | Payroll owner | 2027-03-31 |
| A director's end of directorship that is not a leaving date (stays an employee) is not modelled, so the alternative arrangement reassesses only at a leaving date or the year's last payment. | Payroll owner | 2027-03-31 |
| An early reassessment under the alternative arrangement is expressed only by switching to the standard method. | Payroll owner | _open_ |
| A re-hire whose earlier employment had opening figures on the profile: the profile holds one opening year to date, which belongs to the first employment and is not read for the second. | Payroll owner | _open_ |
| The other filings (EG, SA, AE) do not use the snapshot yet; their payslips carry none. | Payroll owner | _open_ |
| FPS submission itself (GovTalk envelope, IRmark, credentials) remains ADR-0618's open question. | Product owner | _open_ |

## References

- HMRC CA44, National Insurance for company directors, 2026 to 2027 (paragraphs 6 to 9, 57 to 61, and
  the worked examples).
- HMRC RTI Data Items Guide 2026-27 (items 58A, 58B, 59; payroll ID on re-employment).
- HMRC `FullPaymentSubmission-2027-v1-0.xsd` and the 2027 RIM business rules.
- ADR-0606, ADR-0607, ADR-0608, ADR-0617, ADR-0618.
