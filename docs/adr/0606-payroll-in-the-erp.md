# ADR-0606: Payroll in the ERP

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0607 (UK and Egypt rules), ADR-0608 (Saudi and Emirati rules), ADR-0421 (server-owned fields), ADR-0500 (notices), ADR-0528 (minor units), ADR-0339/0348 (field grants) |

## Context

`@crossengin/payroll` calculates a payslip for the UK, Egypt, Saudi Arabia and the UAE (ADR-0607,
ADR-0608), and the Saudi and Emirati modules build the salary transfer file each country's wage
protection system takes. Nothing in the ERP used it. ERP Core had an `Employee` and no way to pay one:
no place for an employee's tax code or social insurance number, no pay elements, no run, no payslip,
no journal entry for wages, and the job `erp-core-payroll-disbursement` was declared with an absence
reason that said there was no payroll at all.

## Decision

Payroll is part of ERP Core, in its own `payroll` module, with seven entities, one role, two
lifecycles, guards and effects in `operate-runtime`, two routes, a console page and a notice.

**The entities.**

- `PayrollProfile`: one per employee. The payroll country (GB, EG, SA or AE), nationality, pay
  frequency, birth, hire and leaving dates, the country's own facts (tax code and NI category, GOSI
  number and iqama, and so on), bank facts and an optional opening year-to-date. The country facts are
  checked on every write against the module's own `factsSchema`, and a refusal is
  `422 payroll_facts_invalid` naming the paths, never the values.
- `PayComponent`: a pay element. Code, label, earning or deduction, and the taxable, insurable,
  pensionable and basic flags the module reads. On a deduction those flags mean "this comes off that
  base" (salary sacrifice); the contract now says so.
- `EmployeePayComponent`: an employee's amount of a component, in the country's currency, between two
  dates.
- `PayrollRun`: one country and frequency for one period, `draft → calculated → approved → posted →
  paid`, with `reopen` and `reverse`. Only one run that is not reversed may cover a period for a
  country and frequency (`409 payroll_run_exists`).
- `Payslip` and `PayslipLine`: written by the calculation only. There is no create, update or delete
  grant, and a guard refuses any client write (`409 payroll_payslip_read_only`).
- `GratuitySettlement`: a leaver's end-of-service award (shown to people as "End-of-service
  settlements"). It is named for the Gulf award because the entity name `EndOfServiceSettlement`
  pluralises to `ends-of-service-settlement` in the route and the English label.

Every salary figure is classified (`commercial_sensitive`, identity facts `pii`) and readable only by
the roles granted it. `payroll_officer` and `erp_admin` write payroll; `hr_manager` reads it. Labels
are in English and Arabic.

**Calculation.** `calculate` (from `draft` or `calculated`) clears the run's payslips and writes one per
profile in the run's country and frequency that is active and employed in the period. It reads the
profile's components in force on the pay date, the year to date from the employee's last posted or paid
payslip in the same tax year (or the profile's opening figures), and calls the country module. A module
refusal becomes a payslip with status `refused` and the refusal's code and message, not an error, so a
run with one bad profile still shows every other payslip. A run cannot be approved while any payslip is
refused (`payroll_run_has_refused_payslips`). Each payslip records the rule set id and whether that rule
set is verified, and the console warns when a run used an unverified one.

**Four eyes.** The calculation stamps `calculated_by`. `approve` is refused when the approving person is
the person who calculated (`422 payroll_four_eyes`), or when the calculator cannot be established
(`payroll_four_eyes_unverifiable`). The same holds for an end-of-service settlement. This rule is on
for every deployment. Separately, under the opt-in `--segregation-of-duties` (ADR-0421), the run's
`approve` and `post` and the settlement's `approve` are approve-class transitions, so the person who
created the record may not take them either.

**The ledger.** `post` writes one journal entry `PAY-<run number>` dated the pay date, through the same
posting helpers as the rest of the GL (period lock, currency conversion, minor units): Dr salary expense
(gross), Dr employer contribution expense, Cr net pay payable, and Cr one liability account per kind of
deduction or contribution: income tax, social insurance (employee and employer), pension (employee and
employer), student loan, other statutory, other deductions and end of service. Each account is a
finance setting (`payroll…AccountCode`); an unset or unusable one is refused by name before anything is
written. The starter chart (version `2026-12-4`) adds accounts 2400–2470, 6300 and 6310 and fills the
twelve settings. `pay` writes `PAY-<n>-PAID` (Dr net pay payable, Cr cash) and marks the payslips paid.
`reverse` (from `posted`) writes a mirrored entry and marks the original reversed.

**The salary transfer file.** `GET /v1/payroll/runs/{id}/payment-file` builds the module's file for an
approved, posted or paid run: the Saudi WPS file and the Emirati SIF. The UK and Egypt define none, and
the route says so (`409 payroll_payment_file_not_supported`). The employer's facts come from the company
settings (`payroll.employerFacts.<country>`). The file carries every salary figure, so the caller must be
able to read all of them.

**The payslip.** `GET /v1/payroll/payslips/{id}/document` answers payroll staff who can read every
figure, and the employee themselves once the run is posted: a profile's `user_id` names the
`meta.users` id of the employee. Anyone else gets 404. The console prints it from
`/payroll/payslips/<id>`. When a run is paid, each employee whose profile names a user gets an in-app
notice (and email and push copies where those are configured) with a link and the pay date only.

**The disbursement job.** `erp-core-payroll-disbursement` still has no handler, because it pushes net
pay to a banking provider and there is no banking client. Its absence reason now says that payroll is
served, that the transfer file is downloaded from the route above and uploaded by a person, and that
the person then records it with the run's pay transition.

## Alternatives considered

- **Payslips as ordinary records the officer can edit.**
  - **Why not:** a payslip edited after calculation would no longer be what the rules produced, and the
    journal entry would not match it. They are written by the calculation inside the transition's
    transaction and refused to every client.
- **One posting line per payslip line.**
  - **Why not:** the entry for a large run would have thousands of lines. Lines are summed per account;
    the payslips keep the detail.
- **Calculating in a background job.**
  - **Why not:** doing it in the transition means the payslips and the run's totals commit together,
    and a refusal is seen at once. The calculation reads at most a bounded number of profiles and
    refuses past it (`payroll_read_ceiling`); how long a very large run takes was not measured.
- **Sending payslip figures in the notice.**
  - **Why not:** a notice is copied to email and to a lock screen. It carries a link; the payslip page
    checks again who is reading.

## Consequences

- **Positive:** a company can pay UK, Egyptian, Saudi and Emirati staff from the ERP, post wages to the
  ledger with four eyes, and hand the bank a WPS or SIF file.
- **Negative:** only monthly runs were exercised, in tests and live; other frequencies are accepted but
  untested here. The Emirati SIF file is built by the same route and was not exercised live. The one-open-run check has no lock, so two people creating overlapping
  runs at the same instant can both succeed.
- **Neutral:** the starter chart moves to version `2026-12-4`; rerunning it adds only the new accounts.
- **Reversibility:** the entities are additive. Removing payroll would leave posted journal entries in
  place, which is the point.

## Implementation notes

- Manifest: `packages/pack-erp-core/src/payroll.ts`.
- Rules, calculation and posting: `packages/operate-runtime/src/payroll.ts`; routes:
  `payroll-handler.ts`; tests: `payroll.test.ts`.
- Notice: `apps/operate-server/src/payslip-notice-effect.ts`, template `automation.payslip_ready`.
- Console: `apps/operate-web/app/payroll/`, `lib/payroll.ts`, messages `payroll.ts` in English and
  Arabic; refusal catalog entries for every new code.

## Verification

Unit tests: `packages/operate-runtime/src/payroll.test.ts` (13 tests through the real handlers on the
in-memory store): period numbering, facts refused by path, currency mismatch, a GB run calculated,
refused for self-approval, approved by a second person, posted (balanced) and paid, the GB file refused
by name, a refused payslip blocking approval, payslips read-only and one open run per period, the
employee reading only their own posted payslip, reversal, a Saudi run with its WPS file, and an
end-of-service settlement (Saudi computed, UK refused by name).

Live, on PostgreSQL 16 in compose order (`crossengin apply` 1,133 statements, `app-role.sql`,
`eraser-role.sql`, `document-indexes`; for `--store pg-columns`, `column-schema` before the eraser
role), with the API connecting as `crossengin_app` and the shipped compose command less the AI,
careers, agent and scheduling flags that need outside services. One script over real HTTP, run
three times (`pg`, `pg-columns`, `pg` again), 21 of 21 checks each time. It creates a company, applies
the starter chart (which filled every payroll account setting), signs in two payroll officers, an
administrator and an employee by password, sets GBP as the functional currency, the Saudi employer
facts and a SAR→GBP rate, and then:

- refuses a GB profile with an invalid tax code (`422 payroll_facts_invalid`, the value not echoed);
- calculates a GB run for an employee on 1257L category A earning 3,000.00 in tax month 1: PAYE
  390.20 on rule set `GB-2026-27`;
- refuses approval by the officer who calculated (`422 payroll_four_eyes`) and accepts it from the
  second officer;
- refuses the GB transfer file (`409 payroll_payment_file_not_supported`);
- posts `PAY-<run>`: debits equal credits in both the transaction and the functional currency;
- lets the employee read their own posted payslip, and the administrator read it as staff;
- pays the run: the payment entry balances, the payslip is paid, and the employee's inbox holds a
  notice with a link and the pay date and no figure;
- calculates a Saudi run (12,500.00 SAR gross, rule set `SA-2026`, unverified), approves it with the
  second officer, downloads the WPS file (it carries the employee's IBAN and ID), posts it (balanced
  in SAR and in GBP) and pays it;
- in a second GB run, refuses one employee's payslip (deductions over gross: `negative_net_pay`)
  while the other calculates, and refuses approval of the run while it stands;
- refuses an edit of a payslip, and answers 404 for an unknown run's file (the positive control).

The cluster was deleted afterwards. The console pages were typechecked and their message catalogs
tested, but not opened in a browser.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| The one-open-run guard reads and then writes without a lock; take a lock on the run's country and period. Closed by ADR-0617. | Engineering | 2027-03-31 |
| An officer sets `user_id` on a profile by hand, and that decides who reads the payslip as its employee. It should be checked against the employee's own sign-in. Closed by ADR-0617. | Engineering | 2027-03-31 |
| GB RTI submissions (FPS, EPS), Egypt and Gulf social insurance returns are not produced. | Product | 2027-06-30 |
| A bank connection that sends the transfer file and records the payment. | Product | 2027-06-30 |
| End-of-service settlements are calculated and approved but not posted to the ledger. Closed by ADR-0617. | Engineering | 2027-03-31 |

## References

- `packages/payroll/src/contract.ts`
- ADR-0607, ADR-0608
