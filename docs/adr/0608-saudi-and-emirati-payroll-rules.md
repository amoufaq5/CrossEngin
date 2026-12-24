# ADR-0608: Saudi and Emirati payroll rules

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | The payroll contract package (`packages/payroll/src/contract.ts`) |

## Context

The payroll contract package defines one interface for four jurisdictions and ships a stub for each
that refuses every run with `jurisdiction_not_implemented`. Saudi Arabia (`SA`) and the United Arab
Emirates (`AE`) share a shape the other two do not: monthly pay, no income tax on salaries,
contributions on a declared wage rather than on tax bands, an end-of-service award computed from
service length, and a salary-transfer file the Wage Protection System inspects. This increment
replaces the two stubs.

## Decision

`saPayroll` and `aePayroll` are implemented against the contract with no change to its exported
shapes. Each carries one effective-dated rule set for 2026 (`SA-2026`, `AE-2026`) that names its
sources and is marked `verified: false`, with notes saying which figure could not be confirmed on an
official page. A period, termination or file outside 2026 is refused `rule_set_not_found`. Helpers
the two share (dates, exact rounding, IBAN check digits, input gates, result assembly) are in
`jurisdictions/gulf-common.ts`.

**Common rules.** A run is monthly, falls inside one calendar month, has `taxYear` equal to the
calendar year and `periodNumber` equal to the month, and carries year-to-date figures for the same
year; anything else is `period_invalid`. Entered earnings and deductions are copied as entered; an
entered line may not take a statutory line's code. A negative net is refused. Every figure is an
integer count of halalas or fils, computed as one exact fraction and rounded once, half up.

**Saudi Arabia.**
- GOSI is computed on the contributory wage, the sum of entered `insurable` earnings (basic wage
  plus housing allowance by GOSI's definition), raised to the floor (SR 1,500 for a Saudi, SR 400
  for occupational hazards alone) and cut at the SR 45,000 ceiling.
- A Saudi pays annuities and SANED (0.75%); the employer pays annuities, SANED and occupational
  hazards (2%). Anyone else costs the employer occupational hazards alone.
- The annuity rate follows `gosiRegistrationDate`: before 3 July 2024 it is 9% each; on or after,
  the Social Insurance Law schedule (9%, then 9.5% from July 2025, 10% from July 2026, 10.5% from
  July 2027, 11% from July 2028). A monthly period takes the step in force on its end date, which
  removes the 1-versus-3-July disagreement between the two sources for monthly pay.
- `housingAllowanceInContributoryWage` is checked against the payslip: a housing line whose
  `insurable` flag disagrees is refused rather than silently included or dropped.
- A GCC national other than a Saudi gets a warning that the GCC-extension contributions are not
  computed.
- End of service (Articles 84, 85, 87, 80; 81 as commonly summarised): half a month's last wage a
  year for five years and a month a year after, part years in proportion on a 365-day year, unpaid
  leave not counted; resignation pays nothing under two years, a third to five, two thirds to ten,
  all after; force majeure, marriage, childbirth and employer breach pay all, read from the
  `resignationCircumstance` fact; dismissal for cause pays nothing.
- The payment file is the Ministry's WPS wages file: tab-separated UTF-8, one header line in the
  specification's field order, one content line per employee, comma-decimal amounts, bank-only
  fields empty, IBAN check digits verified, and the per-employee identity (national ID or iqama)
  checked against nationality.

**United Arab Emirates.**
- The pension scheme must match nationality and emirate: a UAE national in Abu Dhabi is `adpf`,
  elsewhere `gpssa`; another GCC national is `gcc_extension`; anyone else is `none`. A mismatch is
  `facts_invalid`.
- GPSSA, Law 7 of 1999 (first registered before 31 October 2023): employee 5%, employer 12.5%,
  government 2.5%. Decree-Law 57 of 2023 (on or after): employee 11%, employer 12.5%, government
  2.5% below a contribution-account salary of AED 20,000, and the employer 15% at or above it.
  Floor AED 3,000, ceiling AED 70,000. The government share is an `information` line and not an
  employer cost. `contributionAccountSalaryMinor` holds GPSSA's January-fixed salary for the year;
  without it the period's insurable earnings are used and a warning says so.
- ADPF is **refused by name** (`jurisdiction_not_implemented`, message naming ADPF): its current
  rates could not be read from an official page.
- GCC-extension contributions use employer-supplied home-scheme rates (`gccEmployeeRate`,
  `gccEmployerRate`), since the module does not hold six home schemes' rates.
- Expatriates pay no pension. The ILOE unemployment premium is paid by the worker to the scheme
  directly, so it is not a payroll deduction and the module produces no line for it; the rule set
  notes say so.
- End of service (Article 51): 21 days' basic wage a year for five years and 30 after, daily wage
  basic × 12 / 365, part years in proportion, nothing under one counted year, unpaid leave not
  counted, capped at 24 months of the last monthly wage, the same for every reason. A pension
  member is refused `end_of_service_not_supported`.
- The payment file is the WPS SIF: comma-separated, one `EDR` per employee and one `SCR` last, as
  in Dubai Islamic Bank's published guide and sample; net pay is split into fixed and variable
  income by the `variableIncomeMinor` bank fact; the file name is `<employer id><YYMMDDHHMMSS>.SIF`.

## Alternatives considered

- **Implement ADPF from secondary sources.** Vendors give 11%/15% for new joiners and disagree on
  whether the government's 2.5% applies in Abu Dhabi. Refused: a wrong pension figure on every
  Abu Dhabi Emirati payslip is worse than a refusal that names the gap.
- **Hold the GCC home schemes' rates.** Six schemes, each with its own wage definition and limits.
  Refused for now: the employer reads them from the home authority anyway, and a module figure
  would claim knowledge it does not have.
- **Use `basic` lines plus a `housing` code as the GOSI wage.** Refused: the contract defines
  `insurable` as the social-insurance wage, so a second definition would let the two disagree. The
  housing declaration is kept as a consistency check instead.
- **Cap the UAE gratuity at 24 months of basic wage.** That is the more common reading of
  Article 51's "wage of two years"; the module was specified with the total wage, which is what it
  applies, and the rule set notes record the difference.

## Consequences

- **Positive:** a Saudi or Emirati payroll run, end-of-service award and salary file are now
  computed rather than refused, with every figure traceable to a named source and an explained
  `basis`.
- **Negative:** neither rule set is verified against the official source for every figure. GOSI's
  and GPSSA's own pages did not load from this environment, the Decree-Law 33/2021 text could not be
  read, and the CBUAE SIF specification is not public. The Saudi file follows the Ministry's
  2012-era bank file specification, which Mudad uploads may have superseded.

## Verification

- `pnpm --filter @crossengin/payroll test`: 98 tests in 8 files pass, including byte-exact golden
  output for both payment files, contributions by nationality and registration date, floor and
  ceiling, every end-of-service reason and service length, part years, unpaid leave, the UAE cap,
  and a refusal for each malformed fact.
- `pnpm --filter @crossengin/payroll typecheck` and `build` pass.
- No SQL, auth or request path is touched, so no live check applies.

## Open questions

1. Confirm SANED at 0.75% and the new-scheme step dates on a GOSI page; two vendors print 1% and
   one dates the steps 1 July.
2. Confirm on a GPSSA page whether the government's 2.5% under Decree-Law 57/2023 stops at
   AED 20,000, and the floor and ceiling that apply to Law 7/1999 members.
3. ADPF rates, so an Abu Dhabi Emirati payslip can be computed; and whether a dedicated refusal code
   is wanted rather than `jurisdiction_not_implemented`.
4. The Saudi file: whether banks and Mudad expect a line of field tags before the values, a
   trailing `-` line, and a CRLF line ending; and the same for the SIF's record order and EDR count
   padding, which vary by agent.
5. GOSI's treatment of in-kind housing (a notional amount) is warned about and not computed.
6. Each rule set covers 2026 only; 2027 needs its own rule set before any 2027 period can run.
