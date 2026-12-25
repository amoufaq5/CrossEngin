# ADR-0607: Payroll rules for the UK (2026-27) and Egypt (2026)

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | The payroll contract package (`packages/payroll/src/contract.ts`); the SA and AE rules modules |

## Context

`@crossengin/payroll` defines one contract for four jurisdictions. The GB and EG modules were stubs
that refused every run (`jurisdiction_not_implemented`). A company paying people in the UK or Egypt
could not run payroll at all.

The UK computation is defined in detail by HMRC: the PAYE tax table routines, the NIC exact
percentage method and the student loan specification each fix their own rounding. Getting one of
them slightly wrong does not refuse; it deducts a wrong figure, and on a cumulative tax code the
error carries through the year. Egypt has no published computer specification. Its rules are in
the income tax law, the social insurance law and annual notices.

## Decision

Both modules are implemented against the contract unchanged. Each carries one effective-dated rule
set that names its sources and says whether every figure was checked against an official one.

**GB, rule set `GB-2026-27` (6 April 2026 – 5 April 2027), verified.**

- PAYE follows the *Specification for PAYE Tax Table Routines* v24.0, step for step:
  - free pay or additional pay from the code number, split into units of 500 plus a remainder;
  - thresholds and threshold tax to four decimal places, truncated;
  - income tests against thresholds rounded up to the pound;
  - taxable pay rounded down to the pound, tax rounded down to the penny;
  - the 50% overriding regulatory limit on the period's pay, carried forward on a cumulative code.

  Arithmetic below the penny is BigInt in units of 1/10000 of a pound.
- Every code form is read: suffix L/M/N/T, `0T`, K codes, BR, D0/D1, NT, Scottish (S) and Welsh (C)
  prefixes with their own bands (SD0..SD3, CD0/CD1), and the W1/M1/X week 1/month 1 markers.
  Anything else is refused.
- A cumulative code uses the tables for the tax week or month the pay date falls in, as CWG2 says,
  so a fortnightly payroll paid in week 2 uses week 2. A pay date in week 53 is taxed
  non-cumulatively on the week 1, 2 or 4 table.
- A refund appears as an income tax deduction line with a negative amount, so it reduces the
  income tax liability and adds to net pay.
- Class 1 NICs use the exact percentage method for every category letter: A, B, C, D, E, F, H, I,
  J, K, L, M, N, S, V, X and Z.
  - Rounding is HMRC's reading of regulation 12(1)(b): look only at the third decimal place of a
    pound; 5 or less rounds down, 6 or more rounds up.
  - The employee's two bands are rounded separately. The employer's two lower bands are summed and
    rounded together, and the band above the UEL on its own.
  - Per-period thresholds are HMRC's published table. A test checks that HMRC's derivation rule
    (nearest pound for one week or month, otherwise round up) reproduces it for all four
    frequencies.
- Student loans (plans 1, 2, 4, 5) and the postgraduate loan:
  - threshold = annual threshold ÷ periods in the year, rounded down to the penny;
  - deduction = rate × earnings over the threshold, rounded down to the pound;
  - the base is the earnings used for secondary NICs;
  - only one plan is operated, the one with the lowest threshold, with a warning when several are
    held. A postgraduate loan is deducted alongside it.
- Workplace pension, on qualifying earnings (TPR's per-period band) or on pensionable pay:
  - net pay arrangement: deducted before PAYE (not before NICs);
  - relief at source: 80% of the gross contribution is deducted from net pay, and an information
    line shows the 20% the scheme claims;
  - a warning when contributions on qualifying earnings fall below the statutory minimum (8% in
    total, 3% from the employer).
- Refused by name, inside the existing codes: a company director (`facts_invalid`; the annual
  earnings period is not implemented), a period number that disagrees with the pay date, and a
  cumulative later period with no year-to-date tax figures (`period_invalid`).
- No payment file: `paymentFile` is undefined, so the caller refuses `payment_file_not_supported`.
- RTI (FPS/EPS) submission to HMRC is out of scope for a calculation module.

**EG, rule set `EG-2026` (calendar 2026), not verified.** Monthly only.

- Social insurance under Law 148/2019: 11% from the employee and 18.75% from the employer, on the
  insurable wage held between EGP 2,700 and EGP 16,700. A wage below the minimum is raised to it,
  with a warning. A month with no insurable wage is charged nothing, also with a warning.
- Salary tax under Law 91/2005 as replaced by Law 7/2024:
  - the month's taxable pay, after the employee's social insurance, is annualised;
  - the EGP 20,000 exemption comes off, and the result is rounded down to ten pounds;
  - the schedule is 0 / 10 / 15 / 20 / 22.5 / 25 / 27.5%. Above 600,000 the falling-bracket rule
    applies: the lower bands are withdrawn column by column, until above 1,200,000 the first
    1,200,000 is charged at 25%;
  - the month's tax is one twelfth of the annual tax, rounded half up.
- The Martyrs' Fund contribution is 0.05% of gross salary. Its liability is `other_statutory`.

**Pay-line flags.** On an earning, `taxable`, `insurable` and `pensionable` put it in a base. On a
deduction, the same flags mean the deduction comes off that base (salary sacrifice, a pre-tax
deduction). A post-tax deduction sets them all false. The contract does not say what the flags
mean on a deduction, and this is the only reading under which they mean anything.

## Alternatives considered

- **Compute UK PAYE as "annual tax ÷ periods", without the spec's routines.**
  - **Pros:** a fraction of the code.
  - **Cons:** it differs from HMRC's tables by pennies every period (free pay rounding, the
    Cvalue tests, the four-decimal truncation), and those differences accumulate on a cumulative
    code.
  - **Why not:** an employee or HMRC checking a payslip against the tables would find it wrong.
- **Derive the NIC and qualifying-earnings period thresholds from the annual figures.**
  - **Why not:** the qualifying-earnings band does not follow one rule (the monthly upper limit
    rounds down, the weekly one up), so the published tables are the source. The NIC derivation is
    kept, and a test checks it against the table.
- **Egyptian salary tax cumulatively over the year to date.**
  - **Pros:** a bonus would not be annualised as if it recurred every month.
  - **Why not:** we found no published method, and the brief asked for annualising the month. It is
    an open question.
- **Add a refusal code for "rule not implemented" (directors).**
  - **Why not:** it would change a contract other modules share. `facts_invalid` with a message
    naming the gap is used instead.

## Consequences

- **Positive:** GB and EG payroll runs return figures, and every statutory line carries a
  plain-English basis.
- **Negative:** the EG figures are unconfirmed against official text (see the rule set's notes). A
  caller should show `verified: false`.
- **Neutral:** a negative income tax deduction line is a new shape for anything that totals
  deductions. It is arithmetically correct.
- **Reversibility:** contained in two modules and their helper files; no catalog or API change.

## Implementation notes

- GB: `gb-rules.ts` (figures and the rule set), `gb-tax-code.ts`, `gb-paye.ts`, `gb-nic.ts`,
  `gb-student-loan.ts`, `gb-pension.ts`, `gb-period.ts`, `gb-format.ts`, and the module in
  `gb.ts`.
- EG: `eg-rules.ts`, `eg-tax.ts`, and the module in `eg.ts`.
- Year-to-date keys, in minor units:
  - GB: `gross_pay`, `taxable_pay`, `tax_paid`, `ni_earnings`, `ni_employee`, `ni_employer`,
    `student_loan`, `postgraduate_loan`, `pension_employee`, `pension_employer`.
  - EG: `gross_pay`, `taxable_pay`, `tax_paid`, `social_insurance_employee`,
    `social_insurance_employer`, `martyrs_fund`.

  Other keys passed in are carried through unchanged.
- No change to `contract.ts`, `index.ts`, `registry.ts` or the SA/AE files.

### What was verified, and how

- Every GB figure was read from an official page and is listed in the rule set's sources:
  - HMRC's rates and thresholds for employers 2026-27;
  - the PAYE specification v24.0, fetched from GOV.UK (Appendices A–C);
  - HMRC's NI guidance for software developers 2026-27;
  - HMRC's student loan specification from 6 April 2026;
  - TPR's 2026-27 earnings thresholds;
  - nidirect's minimum contribution rates;
  - the Scottish Government's 2026-27 rates and bands.

  The Scottish Rate Resolution was agreed by the Scottish Parliament in February 2026.
- Tests (`pnpm --filter @crossengin/payroll test`, 153 tests in 11 files) reproduce published
  figures:
  - HMRC's four NIC worked examples (weekly A, fortnightly B, weekly M, and the £129.53 LEL case);
  - free pay of £241.92 a week and £1,048.26 a month for 1257L;
  - the cumulative annual tax HMRC prints for rUK and Scotland, derived from bands and rates;
  - every published monthly and weekly student loan threshold.

  They also cover band boundaries, cumulative against week 1/month 1, refunds, the K-code limit and
  its carry-forward, Scottish and Welsh codes, every flat-rate code, and a refusal for each
  malformed fact.
- EG: tests reproduce two published worked examples. Gross 15,000 with insurable 10,000 gives tax of
  1,592.50 a month. Annual net 1,000,000 gives tax of 240,000.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Confirm every EG figure against the Official Gazette, the ETA and NOSI. Then set `verified: true`, or correct it. In particular: whether the falling-bracket column is chosen before or after the personal exemption, and whether the Martyrs' Fund base is gross or basic salary. | Payroll owner | 2027-01-31 |
| EG 2027: the insurable wage bounds rise in January (reported as EGP 3,200 / 19,300). This needs a new rule set. | Payroll owner | 2026-12-31 |
| EG irregular pay: annualising a one-off bonus overstates its tax. Decide on a separate bonus method, or a cumulative year-to-date method. | Payroll owner | 2027-03-31 |
| GB directors: NICs on an annual or pro-rata earnings period. | Payroll owner | 2027-03-31 |
| GB payment file (BACS Standard 18) and RTI FPS/EPS submission. | Payroll owner | _open_ |
| What the contract's pay-line flags mean on a deduction. This ADR's reading should be written into `contract.ts` so that SA and AE agree. Closed by ADR-0617. | Contract owner | 2027-01-31 |
| GB 2027-28 rule set once HMRC publishes PAYE specification v25. | Payroll owner | 2027-02-28 |

## References

- HMRC, Rates and thresholds for employers 2026 to 2027.
- HMRC, Specification for PAYE Tax Table Routines, version 24.0 (February 2026).
- HMRC, NI guidance for software developers 2026 to 2027, v1.1.
- HMRC, Collection of student loans from 6 April 2026; Special rules for student loans.
- The Pensions Regulator, Earnings thresholds 2026-2027.
- PwC Worldwide Tax Summaries (Egypt): personal income, other taxes.
- NPI Egypt, Personal income tax brackets and the falling-bracket rule.
