# ADR-0643: Saudi, Emirati and Egyptian payslips freeze their filing facts

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0606, ADR-0607, ADR-0608, ADR-0618, ADR-0625 |

## Context

ADR-0625 fixed a defect in the UK payroll: the RTI Full Payment Submission read the employee's facts
when the document was built, not when the pay was calculated, so a tax code changed in between was
filed against pay calculated under the old one. It closed that for the UK by storing the facts on the
payslip (`Payslip.filing_facts`) at calculation and having the filing read only that. Its open
question was the other three jurisdictions: "the other filings (EG, SA, AE) do not use the snapshot
yet; their payslips carry none."

The same defect was live in two outputs:

- **The Saudi WPS wages file** (`sa-wps.ts`) read the worker's national ID or iqama (`[MOL-ID]`) and
  nationality from the payroll profile when the file was built. An ID corrected on the profile after
  the run was calculated and approved changed whose wage the file reported.
- **The UAE WPS Salary Information File** (`ae-sif.ts`) read the MOHRE person code (the EDR's
  Employee Unique ID) from the profile in the same way.

Egypt has no statutory output in this build (no NOSI contribution schedule, no salary-tax form, no
payment file), so nothing read the wrong facts; but a later output would have had nothing to read
except the profile.

## Decision

The rule is ADR-0625's: **a statutory output reports what was calculated, so what it reads is fixed at
calculation and stored on the payslip.**

1. **Each Gulf and Egyptian calculation returns a snapshot** in `PayrollCalculationResult.filingFacts`,
   which `operate-runtime` already stores on `Payslip.filing_facts` (classified `pii`, read by the
   payroll readers, written by nobody). Each has its own schema with `v: 1` and cross-field checks, so
   an incoherent snapshot cannot be stored or read:
   - **Saudi Arabia** (`sa-filing-facts.ts`): nationality, national ID or iqama, GOSI number and
     registration date, GOSI coverage (annuities, SANED and hazards for a Saudi; occupational hazards
     only otherwise), the annuity scheme (`legacy` or `2024_law`, taken from the same `saAnnuityRates`
     the contribution lines were charged at), whether the worker is a GCC national under the extension,
     whether housing was part of the contributory wage, hire and leaving dates.
   - **UAE** (`ae-filing-facts.ts`): nationality, emirate, pension scheme, registration date, the
     GPSSA law that date put the worker under (Federal Law 7 of 1999 or Decree-Law 57 of 2023, decided
     by the same comparison the contribution lines use), where the contribution salary came from (the
     declared annual salary or the period's insurable earnings) and the declared figure, the GCC home
     rates, the MOHRE person code, hire and leaving dates.
   - **Egypt** (`eg-filing-facts.ts`): nationality, whether insured and the NOSI number, the tax
     exemption reason, the irregular-pay codes and method, how this payslip's irregular pay was
     actually taxed (`annualise`, `difference`, or none), hire and leaving dates. Nothing reads it yet;
     it is kept so an output written later has it.
2. **The two transfer files read the snapshot, not the profile.** `PaymentFileEntry` gains an optional
   `filingFacts`, and the payslip handler passes the stored snapshot to every payment file and filing.
   The Saudi file takes `[MOL-ID]` and the nationality check from it; the UAE SIF takes the person
   code. Neither reads the profile's jurisdiction facts at all now. A payslip with no snapshot is
   refused by name, `payroll_filing_facts_missing` (the code ADR-0625 added), naming the employees and
   telling the officer to calculate the run again; it does not fall back to the profile, because that
   is the defect. A snapshot that does not parse is refused as `payroll_payment_facts_invalid`, naming
   the entry and the paths, never a value.
3. **Not frozen, deliberately:** the bank account and agent routing (a transfer pays the account the
   money should reach now, as the UK Bacs file does), the employer's WPS facts (company settings, not
   the employee's), and names. The Saudi housing allowance the file reports apart is a figure of the
   payslip's lines and was already read from them.
4. **No calculated figure moves.** The snapshot is added beside the result; every existing Saudi,
   Emirati and Egyptian test keeps its numbers. The rule sets are still not verified against the
   authorities (ADR-0607, ADR-0608), and nothing here changes that.

Payroll shipped in the release batch of ADR-0606, so as with ADR-0625 no deployment is expected to
hold Gulf payslips without a snapshot; one that does has the WPS file refused until the run is
calculated again.

## Alternatives considered

- **Fall back to the profile's facts for a payslip with no snapshot.**
  - **Pros:** no recalculation for older payslips.
  - **Cons:** reports a worker under an identity the pay was not calculated under, silently.
  - **Why not:** it is the defect being closed, and ADR-0625 refused it for the same reason.
- **Freeze the bank details too.**
  - **Pros:** the file would be fully reproducible from the payslip.
  - **Cons:** a worker who changed account between approval and payment would be paid into the closed
    one.
  - **Why not:** a transfer is an instruction for now; the UK Bacs file reads current bank details, and
    the Gulf files follow it.
- **One shared Gulf snapshot schema.**
  - **Pros:** one file.
  - **Cons:** GOSI and GPSSA facts have nothing in common beyond nationality and dates, and a union
    would allow a Saudi snapshot to carry a pension law.
  - **Why not:** a schema per jurisdiction refuses what does not belong; only the missing-snapshot
    refusal (`frozenFactsOf` in `gulf-common.ts`) is shared.
- **Snapshot nothing for Egypt until an output exists.**
  - **Pros:** less code.
  - **Cons:** the first Egyptian output would face the same choice ADR-0625 faced, with history that
    has no snapshot.
  - **Why not:** the facts are cheap to keep now and impossible to recover later.

## Consequences

- **Positive:** a Saudi WPS file and a UAE SIF report the identity the pay was calculated under; a
  later GOSI, GPSSA or NOSI report has the coverage and scheme facts it needs on each payslip.
- **Negative:** a Gulf payslip calculated before this change cannot go into a transfer file until the
  run is calculated again. An identity corrected on the profile now needs the run recalculated to
  reach the file, which is the intended behaviour but is new.
- **Neutral:** no new field or table; `Payslip.filing_facts` already exists and is `pii`. The refusal
  catalog sentence for `payroll_filing_facts_missing` now names the transfer file too, in English and
  Arabic.
- **Reversibility:** the snapshot can be ignored by deleting the reads in the two files.

## Implementation notes

- `packages/payroll/src/jurisdictions/{sa,ae,eg}-filing-facts.ts`: schemas and builders.
- `sa.ts`, `ae.ts`, `eg.ts`: add `filingFacts` to the result.
- `gulf-common.ts`: `frozenFactsOf` refuses missing and unreadable snapshots.
- `sa-wps.ts`, `ae-sif.ts`: read only the snapshot for identity.
- `contract.ts`: `PaymentFileEntry.filingFacts?` (optional, so the UK Bacs file is untouched).
- `packages/operate-runtime/src/payroll-handler.ts`: passes the stored snapshot to payment files as
  well as filings.

## Verification

- Payroll unit tests: the snapshot for a Saudi on each annuity scheme, a non-Saudi, a GCC national
  and a zero-wage period; an Emirati GPSSA member under each law, a declared contribution salary, a
  GCC national and an expatriate; an Egyptian with no irregular pay, each irregular-pay method, an
  exemption and an uninsured worker; each schema refusing incoherent snapshots. The two files: the ID
  or person code reported is the frozen one after the profile is changed, the profile's facts are not
  read at all, a missing snapshot is refused naming the employees, an unreadable one names the entry
  and no value, and a file built from what `calculate` stored. The golden WPS and SIF outputs are
  byte-identical to before.
- `operate-runtime`: a Saudi run through the compiled server stores the snapshot; after the profile's
  ID is changed the WPS file still reports the calculated ID; with the snapshot removed from the
  stored payslip the file answers 422 `payroll_filing_facts_missing`.
- Tests: payroll 404, operate-runtime 2,600, pack-erp-core 69, operate-server 9,352, operate-web
  5,817, testing 840, all passing; typecheck clean in each.
- **Live, on Postgres 16** in compose order (`crossengin apply`, `app-role.sql`, `eraser-role.sql`,
  `document-indexes`), the API as the confined `crossengin_app` role with the shipped compose command
  on `--store pg`: a tenant, two people signed in with passwords, and the SA and AE employer facts set
  through the settings route with `If-Match`. A Saudi run (basic 10,000, housing 2,500) calculated by
  one person and approved by the other stored the snapshot (`iqamaOrNationalId` 1012345678, coverage
  `annuities_saned_hazards`, scheme `legacy`) and the WPS file (200) carried that ID. The profile's ID
  was then changed to 1099999999 through the API, and the file (200) still carried 1012345678 and not
  the new one. A UAE run for a GPSSA member registered in 2024 stored `pensionLaw:
  decree_law_57_2023` and the person code, and the SIF (200) carried it. An Egyptian run with an
  irregular bonus taxed by the difference method stored `irregularPayTaxedBy: difference` (its
  payment-file request answers 409, as before: there is no Egyptian file). With the snapshot removed
  from both stored payslips, the WPS file and the SIF each answered 422
  `payroll_filing_facts_missing` naming the employee.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| No GOSI or GPSSA contribution report and no Egyptian NOSI schedule or salary-tax form exist; the snapshots are what they would read. | Payroll owner | _open_ |
| The Egyptian facts hold no national ID or tax registration number, which an ETA salary-tax return would need. | Payroll owner | _open_ |
| End-of-service settlements read the profile at calculation and store their own figures; whether they need a snapshot of the facts they read is not decided. | Payroll owner | _open_ |
| The Saudi, Emirati and Egyptian rule sets remain unverified against the authorities (ADR-0607, ADR-0608). | Payroll owner | _open_ |

## References

- ADR-0606, ADR-0607, ADR-0608, ADR-0618, ADR-0625.
- Ministry of Human Resources, WPS Wages File Specification (Saudi Arabia).
- CBUAE Wage Protection System SIF layout, as published in agent banks' guides.
