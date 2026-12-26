# ADR-0634: UK payroll ID changes, a directorship that ends, early reassessment, and opening figures per employment

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0606, ADR-0618, ADR-0625, ADR-0626 |

## Context

ADR-0625 closed five gaps in the UK Full Payment Submission (FPS) and left four of its own open:

1. **A payroll ID changed within one employment was not reported.** RTI data items 39 and 40 ask
   the employer to say, on the first FPS after the change, that the payroll ID changed and what it
   was. HMRC's data items guide (appendix 1.6) explains why it matters: without the old ID, HMRC can
   only match the record on its figures, and a change in month 1 cannot be matched at all, so HMRC
   opens a duplicate employment. It names "updating existing employee details onto a new payroll
   software package" as one way this happens.
2. **A director whose directorship ended but who stayed an employee was not modelled.** Under the
   alternative arrangement the year was reassessed only at a leaving date or the year's last payment.
   HMRC CA44 2026-27 paragraph 7 says the reassessment happens at "the last payment of earnings in the
   tax year (or directorship)".
3. **An early reassessment under the alternative arrangement could only be expressed by switching
   the director to the standard method.** The question was whether HMRC gives it a path of its own.
4. **A profile held one opening year to date.** It belongs to the employment the profile was set up
   for. When the employee left and came back in the same tax year, it was read only when no payslip
   of the earlier employment was posted here. In that case it was read as the new employment's
   figures. If the earlier employment ran entirely on other software, there was nowhere to put its
   figures or its payroll ID.

## Decision

### 1. A payroll ID change is reported once, with the old ID

The calculation is told what the previous payment of the same employment was reported under. The
contract gains `PreviousPayment { payrollId }` on the calculation input. The caller fills it from the
payslip the year to date came from, read through a new optional `JurisdictionModule.payrollIdOf`.
That function answers the ID, `null` for none, or `undefined` when the filing facts are absent or
unreadable. `undefined` means nothing can be said, so the caller passes nothing.

The GB module compares the previous ID with the current facts:

- If they differ, the payslip's filing facts store `payrollIdChangedFrom`. The FPS writes
  `PayIdChgd` with `PayrollIdChangedIndicator` `yes` and `OldPayrollId` (the 2027 schema nests both
  under `PayIdChgd`, after `PayId`).
- The next payment's previous payment carries the new ID, so the change is reported once. A
  recalculation reads the same posted payslip, so it reports the same thing.
- If the previous payment carried no payroll ID, nothing is reported. Item 39 applies "if present on
  last submission".
- A first payment of an employment has no previous payment. A starter or a re-hire never reports a
  change.
- Removing a payroll ID that the employment was reported under is refused (`facts_invalid`). HMRC
  could not then match the record. The refusal does not print the ID.
- A previous ID longer than the FPS's 35 characters is refused rather than failing the snapshot.

The filing snapshot keeps version 1. `payrollIdChangedFrom` is optional, so snapshots taken before it
still parse; the FPS reads a missing value as no change. A refinement refuses a snapshot that claims a
change but has no new ID or the same one. `EarlierEmployment` also gains an optional `payrollId`, so
the re-hire check of ADR-0625 can use an earlier employment's ID that is not in any payslip (item 4).

### 2. A directorship that ends while the employment goes on

The GB facts gain `directorUntil`, the last day of the directorship. It is not a leaving date: the
employment goes on. The rules, all from CA44 2026-27:

- **Under the alternative arrangement**, the payment in the period the directorship ends is the last
  payment of the directorship. NICs are reassessed then on the annual (or pro-rata annual) earnings
  period (paragraph 7). The basis line says "reassessed at the last payment of the directorship".
- **For the rest of the tax year**, earnings paid as an employee too stay on the director's earnings
  period (paragraph 34). The reassessment flag already keeps a reassessed director on the annual
  basis, so nothing else changes.
- **Under the standard method**, nothing changes: "the earnings period does not change" when a
  director resigns (paragraph 26). A test pins that every payment is the same with and without
  `directorUntil`.
- **Dropping `director` part-way through a year is refused** once this employment's NICs have been
  worked out as a director's. The same applies to dating `directorUntil` before the year those NICs
  were paid in. Before this change, clearing the flag silently moved the rest of the year to
  period-by-period NICs, against paragraph 34. The refusal tells the officer to keep `director` set
  and give `directorUntil`.
- A `directorUntil` before the tax year makes the person an ordinary employee in it, with a warning.
- `directorUntil` requires `director` and may not precede `directorSince`.

HMRC publishes no worked example of a directorship that ends while the employment continues. The
test uses CA44's own rules on paragraph 7's Mr Armstrong (category A, £1,615 a month), with the
directorship ending in tax month 6:

| Month | Basis | Employee NICs | Employer NICs |
|---|---|---|---|
| 1 to 5 | on account at the monthly thresholds | £45.36 | £179.70 |
| 6 | annual basis on £9,690: nothing due for the director, £703.50 for the company | −£226.80 | −£195.00 |
| 7 | annual basis | £0.00 | £242.25 |

The year ends on £544.80 and £2,157.00, which is CA44's own annual figure for £19,380 (paragraph 7's
month 12 table).

**One reading, stated as a reading.** The FPS keeps reporting `DirectorsNIC` (`AN` or `AL`) on
payments after the directorship ends. HMRC's data item 84A says to enter it "if a payment of earnings
is made to a company director" and also that it indicates "which method of calculation has been used
to calculate NICs". Those payments' NICs are still worked out on the director's earnings period
(paragraph 34), so we report the method used. HMRC does not address this case. It is an open
question.

### 3. Early reassessment: switching to the standard method stays the expression

CA44 paragraph 8: "You can, if you wish, carry out the reassessment at the time of the change.
However, you must then continue to use the appropriate annual (or pro rata annual) earnings period
rules ... for the rest of that tax year." That is the standard method. HMRC gives the early
reassessment no calculation of its own, so ADR-0625's expression (switch the director to `standard`)
is correct. The FPS still reports `AL` for the year, because the director was on the alternative
arrangement in it.

A test now pins the other half of paragraph 8. After an early reassessment, setting the facts back to
`alternative` keeps the annual basis for the rest of the year, payment for payment the same as the
standard method. The cost of this expression is stated in the consequences below.

### 4. Opening figures per employment, keyed by the date the employment began

`opening_year_to_date` on a profile may now take a second form, for a module whose figures run per
employment (GB):

```json
{
  "taxYear": "2026-27",
  "employments": [
    { "hireDate": "2026-04-06", "payrollId": "OLD-1", "figures": { "taxable_pay": 900000, "tax_paid": 54000 } },
    { "hireDate": "2026-09-01", "figures": {} }
  ]
}
```

Each entry is one employment in the tax year:

- **`figures`** are that employment's own opening figures, including its previous-employment figures,
  as a P45 would carry them.
- **`payrollId`** is the ID the employment was last reported under before these figures were entered
  (by the previous software, for example).

Entries are keyed by hire date, not payroll ID, because the payroll ID is the one thing that can
change inside an employment (item 1).

How the year to date is read:

- The entry for the profile's current hire date opens this employment. Its `payrollId` becomes the
  previous payment, so moving software with a new ID reports `PayIdChgd` on the first FPS here.
- When no payslip of an earlier employment is posted here, the latest entry before the hire date is
  the earlier employment. Its figures are carried as previous employment, as ADR-0625 does for an
  earlier employment's payslips, and its `payrollId` refuses a reused ID.
- A posted payslip still wins over an opening entry, for either employment.
- The single `{taxYear, figures}` form keeps its meaning: the opening figures of the profile's current
  employment, read only when no earlier employment is posted here.
- The per-employment form is refused for a module whose figures run through the year (Egypt, Saudi
  Arabia, the UAE): there the opening figures are one set.
- Two entries with the same hire date are refused, and at most eight entries are allowed.

## Alternatives considered

- **Key opening entries by payroll ID.**
  - **Pros:** matches HMRC's word for an employment.
  - **Cons:** an employment whose ID changed would no longer find its own entry, and the old ID would
    be lost.
  - **Why not:** the hire date is what already decides employment boundaries (ADR-0625), and it does
    not change inside an employment.
- **Read the previous payroll ID from the employee's history at filing time.**
  - **Pros:** no new input to the calculation.
  - **Cons:** it is the "read later what was decided earlier" shape ADR-0625 removed.
  - **Why not:** the change is a fact about the payment and is frozen at calculation.
- **A one-shot fact for an early reassessment (`directorReassessNow`).**
  - **Pros:** the facts would keep saying `alternative`.
  - **Cons:** a one-shot flag stays set into later periods, and HMRC's rule after the reassessment is
    exactly the standard method.
  - **Why not:** HMRC gives no distinct path, so a second spelling adds a way to get it wrong.
- **Stop reporting `DirectorsNIC` after the directorship ends.**
  - **Pros:** follows the literal wording of item 84A.
  - **Cons:** the NICs on those payments are worked out on the director's earnings period, and the FPS
    would say nothing about how.
  - **Why not:** the indicator describes the method, and the method did not change. This is recorded
    as an open question.

## Consequences

- **Positive:**
  - An FPS reports a payroll ID change, including the move from other software.
  - A director whose directorship ends is reassessed when CA44 says, and cannot be dropped to
    period-by-period NICs part-way through a year.
  - A re-hire whose earlier employment ran elsewhere can be opened correctly.
- **Negative:**
  - Clearing `director` part-way through a year now refuses a payslip where it used to calculate.
  - The single opening form is still ambiguous for a re-hire whose earlier employment was never paid
    here. The per-employment form is the answer, and nothing converts the old form.
  - After an early reassessment the facts say `standard`. Unless the officer sets `alternative` again,
    the next tax year runs on the standard method, which is lawful but not what the director agreed.
- **Neutral:**
  - Additive contract fields (`PreviousPayment`, `EarlierEmployment.payrollId`,
    `JurisdictionModule.payrollIdOf`), one optional snapshot field, one GB fact.
  - No catalog change, no new refusal code, no new route.
- **Reversibility:** every addition is optional. Removing `payrollIdOf` stops change reporting, and
  removing `directorUntil` returns to ADR-0625's behaviour.

## Implementation notes

- `packages/payroll/src/contract.ts`: `PreviousPaymentSchema`, `EarlierEmploymentSchema.payrollId`,
  `JurisdictionModule.payrollIdOf`.
- `packages/payroll/src/jurisdictions/gb.ts`: `directorUntil`, the reassessment at the end of a
  directorship, the refusal of a dropped director flag, the payroll ID change and its refusals,
  `payrollIdOf`.
- `gb-filing-facts.ts`: `payrollIdChangedFrom`. `gb-rti-fps.ts`: `PayIdChgd`.
- `gb-director.ts`: its doc comment said the alternative arrangement was not implemented, which was
  false since ADR-0625, and is corrected.
- `packages/operate-runtime/src/payroll.ts`: `OpeningYearToDatePerEmploymentSchema`, the profile check,
  and `yearToDateFor` reading per-employment openings and returning the previous payment.

## Verification

- **Unit tests** (`gb-filing-follow-ups.test.ts`, 14): the change reported once and not again, no
  report when the previous payment had no ID, removal refused, an over-long previous ID refused, no
  report on a first payment or a re-hire, a re-hire refused for reusing an ID named outside the
  filing facts, `payrollIdOf`, the snapshot refinement, the end-of-directorship table above, the
  standard method unchanged, the dropped flag refused (and its pre-year variant), a pre-year
  directorship, the facts refinements, and the early reassessment staying annual.
- **Mutation checks:** removing the change assignment fails 1 test; removing the directorship end from
  the last-payment test fails 2; making operate-runtime ignore per-employment openings fails 2.
- **Through the compiled server** (`operate-runtime` payroll tests, 4 new): a change frozen once
  across three posted months, removal refused; a re-hire opened from an earlier opening entry (with
  its ID refused for reuse, then a new ID); a software move whose own entry reports the old ID; the
  per-employment form refused for Saudi Arabia and for two entries with one date.
- **Schema and business rules:** two documents from the unit tests (the change, and the month a
  directorship ends) validated against HMRC's `FullPaymentSubmission-2027-v1-0.xsd` with lxml and
  HMRC's 2027 business-rule stylesheet: valid, no errors. As a negative control, moving `PayId` after
  `PayIdChgd` fails the schema.
- **Tests:** payroll 398, operate-runtime 2,604, pack-erp-core 69, operate-server 9,352, all
  passing. Typecheck is clean in each.
- **Live, on Postgres 16** in compose order (`crossengin apply`, `app-role.sql`, `eraser-role.sql`,
  `document-indexes`), with the API as the confined `crossengin_app` role, the shipped compose command
  and `--store pg`:
  - Setup: a tenant with the starter chart, two people signed in, and two GB profiles. One has payroll
    ID `EMP-1`. The other is a director on the alternative arrangement on £1,615, with `directorUntil`
    2026-05-31.
  - **Month 1** (calculated by one person, approved and posted by the other): no change reported, the
    director on account at £45.36 and £179.70, and an FPS with no `PayIdChgd`.
  - **Month 2**, after the ID was changed to `EMP-1-NEW`: the payslip froze `payrollIdChangedFrom`
    `EMP-1`. The figures ran on (`employment_payments` 2), and the FPS carried `PayIdChgd` with
    `OldPayrollId` `EMP-1`. The director was reassessed at −£45.36 and −£179.70, with the basis naming
    the directorship and `DirectorsNIC` `AL`. That document passed the 2027 XSD and business rules.
  - **Month 3**: no `PayIdChgd`, and the former director on the annual basis at £0.00.
  - **Opening figures:** a Saudi profile with per-employment opening figures was refused 422. A GB
    re-hire opened from an earlier opening entry calculated as a starter and re-hire, with £9,000
    carried as previous employment.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should `DirectorsNIC` be reported on payments made after a directorship ends (item 84A's wording against CA44 paragraph 34)? We report it. Ask HMRC. | Payroll owner | 2027-03-31 |
| A director who resigns and is reappointed in the same tax year keeps the earlier earnings period (CA44 paragraph 27); the facts have one `directorSince` and one `directorUntil`, so a reappointment is not modelled. | Payroll owner | _open_ |
| Earnings for a directorship paid in a later tax year (CA44 paragraph 35) are not modelled. | Payroll owner | _open_ |
| Nothing converts a single-form opening year to date into the per-employment form, and nothing warns when a re-hire's profile still has the single form. | Payroll owner | _open_ |
| After an early reassessment the facts say `standard`, and next year runs on the standard method unless the officer sets `alternative` again. | Payroll owner | _open_ |
| FPS submission (GovTalk envelope, IRmark, credentials) remains out of scope. | Product owner | _open_ |
| `gb.ts` has four pre-existing `no-useless-assignment` lint errors (the NI band spans and `directorEarningsBefore`), present before this change and not suppressed. | Payroll owner | _open_ |

## References

- HMRC CA44, National Insurance for company directors, 2026 to 2027 (paragraphs 7, 8, 26, 27, 34, 35).
- HMRC RTI data items guide 2026-27 (items 38, 39, 40, 84A, 84B; appendix 1.6, payroll ID).
- HMRC `FullPaymentSubmission-2027-v1-0.xsd` and the 2027 RIM business rules.
- ADR-0606, ADR-0618, ADR-0625, ADR-0626.
