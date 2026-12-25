# ADR-0618: UK Bacs file, RTI FPS document, director NICs, and Egyptian irregular pay

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-25 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0606, ADR-0607, ADR-0488 |

## Context

ADR-0607 built UK and Egyptian payroll calculation and left four of its open questions about output and method:

- **No UK salary transfer file.** The UK module had no `paymentFile`, so `GET /v1/payroll/runs/{id}/payment-file` answered 409 `payroll_payment_file_not_supported` for a GB run. A UK employer pays salaries by Bacs, and the file it uploads is Bacs Standard 18.
- **No RTI document.** An employer must send HMRC a Full Payment Submission (FPS) on or before each pay day. Nothing in the repository produced one.
- **Directors were refused.** A profile flagged `director` was refused calculation. A director's NICs are worked out on an annual (or pro-rata annual) earnings period, not period by period, and that method was not built.
- **Egyptian bonuses were overtaxed in the month paid.** A one-off bonus was annualised with the month: added to the month's pay, multiplied by twelve, then taxed. This overstates the month's withholding. The year-end settlement corrects it, but only later.

## Decision

1. **Bacs Standard 18 is the UK payment file.** `gbBacsStandard18File` builds one single-processing-day direct-credit submission:
   - labels VOL1, HDR1, HDR2, UHL1;
   - one credit record (transaction code 99) per employee paid;
   - one contra record (transaction code 17) debiting the employer;
   - labels EOF1, EOF2, UTL1.

   Labels are 80 characters and records 100. Lines are joined by CRLF. It is served from the existing payment-file route with no format, exactly as the Saudi and Emirati files are.

2. **The FPS is a document served from the same route with `?format=rti_fps`.**
   - It is the `IRenvelope` that HMRC's 2026-27 schema defines.
   - It has no GovTalk envelope and no IRmark. The envelope carries the submitter's Government Gateway credentials, and the IRmark is a digest computed over that envelope's body, so both belong to the software that submits.
   - **Nothing is sent to HMRC.** The console labels the download as not sent.
   - A module declares such documents in a new optional contract field, `JurisdictionModule.filings`. It is a map of format name to builder, and each builder takes a `PayrollFilingInput`: the run's period, currency and employer facts, plus each employee's payslip lines and stored year-to-date figures.
   - An unknown format is 400 `payroll_file_format_unknown`, and the body lists the formats the jurisdiction has. A repeated `format` is 400 `invalid_request`.

3. **No EPS is built.** An approved run always has payments, because the approve guard refuses an empty run. And nothing this build models needs an Employer Payment Summary: statutory pay recovery, Employment Allowance, Apprenticeship Levy and CIS deductions are absent.

4. **Directors' NICs use the standard annual method** from HMRC's NI guidance for software developers 2026-27, section 6. A profile with `director: true` gets this method:
   - NICs are due on the cumulative director earnings to date, measured against annual thresholds.
   - If the person was appointed after tax week 1, the thresholds are pro-rata: ST, PT, FUST and UEL are each the annual figure × weeks ÷ 52, rounded up to the next pound (nearest pound when the period is one week). LEL is the weekly LEL × weeks. Weeks = 53 − the appointment week.
   - The NIC charged this period is the NICs due to date minus the NICs already paid in the year.
   - The appointment date is `directorSince`, and setting it without `director` is refused.
   - The alternative arrangement (period-by-period NICs with an annual recalculation) is not built.

5. **Egypt gains a configurable irregular-pay method, and the default stays conservative.**
   - Earnings whose codes are listed in `irregularPayCodes` can be taxed by the difference method: annual tax on (regular pay × 12 + the bonus) minus annual tax on (regular pay × 12). Choose it with `irregularPayMethod: "difference"`.
   - The default stays `annualise`. It is the literal reading of Law 91/2005 Art. 10 (monthly revenue converted to annual), and it never withholds less than is due, because Art. 14 has the employer settle the difference at year end.
   - Choosing `difference` puts that method's name in the payslip basis. When listed irregular pay is annualised, the payslip warns that this month's tax is overstated and that the year-end settlement corrects it.
   - **The Egyptian rule set stays `verified: false`.**

## How each source was followed

**Bacs Standard 18.** Bacs publishes Standard 18 only to approved software suppliers, so the layouts follow published bank implementation guides:

- HSBC, *Bacs Standard 18 Message Implementation Guide* (February 2022), which covers the full label set and is followed where the two differ.
- ING, *Domestic UK payments file format description* v1.5 (August 2025), as a cross-check.

Fields used:

- **VOL1:** serial number, service user number in owner identification.
- **HDR1:** file identifier `A` + SUN + serial; set identification; generation 0001; creation and expiry dates as ` YYDDD`.
- **HDR2:** record format F, block length 02000, record length 00100, buffer offset 00.
- **UHL1:** processing day as ` YYDDD`, receiving party 999999, currency 00, work code `1 DAILY  `.
- **Data record:** destination sort code (6), account (8), `0`, transaction code (2), originating sort code (6) and account (8), a 4-character free-format field (left blank), amount in pence (11), service user name (18), reference (18), destination account name (18).
- **Contra record:** transaction code 17, reference `CONTRA`, carrying the total.
- **EOF1 / EOF2:** HDR1/HDR2 repeated with block count 000000, as HSBC's example shows.
- **UTL1:** debit and credit value totals (13 digits) and counts (7 digits).

The processing day is the weekday before the pay date. UK bank holidays are not known, so `bacs.processingDay` overrides it. A weekend pay date, a processing day not before the pay date, or a processing day already passed is refused.

Text uses the Bacs character set (A–Z, 0–9, space, `.`, `&`, `/`, `-`). An employee's name is upper-cased, accents are dropped and anything else becomes a space. The employer's own fields are refused rather than rewritten.

**No bank or bureau has accepted a file built here.** No sort-code modulus check is performed.

**RTI FPS.** The FPS follows HMRC's *Real Time Information internet submissions 2026 to 2027 technical specifications* (RIM 2027 v1.0): element order from `FullPaymentSubmission-2027-v1-0.xsd`, and meanings from the RTI data item guide 2026-27.

What it carries:

- employee details: NINO, or a two-line address when there is no NINO; birth date; gender;
- director markers: `DirectorsNIC AN`, and `TaxWkOfApptOfDirector` once, on the first payment after an appointment after week 1;
- starter details for an employee hired in the tax year, on their first payment;
- figures to date (taxable pay, tax, student and postgraduate loans, pension contributions split by net-pay or relief-at-source arrangement);
- the payment: frequency, date, month or week number, hours band, tax code with the `S`/`C` regime and non-cumulative basis, taxable pay this period, loans, tax;
- NI letter values: in-period and year-to-date earnings, the three earnings bands to date, and employee and employer NICs.

Taxable pay and NI earnings this period come from two information lines the GB calculation now writes (`taxable_pay`, `ni_earnings`). The earnings bands to date (`ni_at_lel`, `ni_lel_to_pt`, `ni_pt_to_uel`) are stored year-to-date figures. When they are not known (an employee whose earlier payslips predate this change), the payslip says so and the FPS is refused rather than guessed.

What it leaves out: `PayAfterStatDedns`, `DednsFromNetPay` and `NonTaxOrNICPmt`. These need each entered line's tax and NI treatment, which a stored payslip line does not keep. Benefits in kind, statutory payments, pensions in payment and secondments are also left out, because they are not modelled.

Refusals are `payroll_facts_invalid` naming the employee id and the missing item, never a value. The refusal cases:

- missing gender or hours band;
- no NINO and fewer than two address lines;
- a freeport or investment-zone letter without a workplace postcode;
- a reduced-rate letter on a man or on someone born after 5 April 1961;
- missing year-to-date figures;
- an employee who changed NI letter during the year, because the year-to-date figures are not kept per letter.

**Directors.** HMRC's section 6 worked examples are reproduced to the penny in `gb-director.test.ts`:

- Example 5 (category A, appointed with 18 weeks left, £37,643): employee £1,448.82, employer £5,386.80.
- Example 6 (category M, annual, £52,000): employee £3,050.60, employer £259.50.

Twelve monthly payments to a director reach exactly the annual NIC.

**Egypt.** Source: Income Tax Law No. 91 of 2005, Art. 10 (revenue converted to annual) and Art. 14 (employer withholding and year-end settlement), English text published by WIPO. The difference method is consistent with these articles and is described in practitioners' guidance. It was **not** found in any Egyptian Tax Authority publication, so confidence is low and it is opt-in.

## Alternatives considered

- **Submit the FPS to HMRC's Transaction Engine.**
  - **Pros:** completes the obligation.
  - **Cons:** needs Government Gateway credentials, HMRC recognition as software, the GovTalk envelope, the IRmark, polling, and a test service this environment cannot reach.
  - **Why not:** the task is a document to download; submitting is a separate product decision.
- **A separate route per filing.**
  - **Pros:** one URL per document.
  - **Cons:** repeats the payment-file route's authorization and full-read rule.
  - **Why not:** `?format=` reuses one route and one rule.
- **Bacs Standard 18 multi-day or 18-character-reference variants (e.g. BACSTEL-IP bureau formats).**
  - **Why not:** a single-processing-day, single-SUN file is what a company uploading its own payroll sends.
- **EG difference method as the default.**
  - **Pros:** a correct month-by-month withholding where it is the practice.
  - **Cons:** unconfirmed against the ETA, and if wrong it under-withholds, which the employer then owes.
  - **Why not:** the conservative method's error is corrected by the year-end settlement; the other's is a liability.
- **Directors on the alternative arrangement.**
  - **Why not:** the standard method is the one HMRC's examples test; the alternative needs a choice recorded per director and a year-end recalculation. Left open.

## Consequences

- **Positive:**
  - A UK employer can download the Bacs file and the FPS for an approved run.
  - Directors can be paid.
  - An Egyptian bonus can be withheld by the difference method where the employer uses it.
- **Negative:**
  - The FPS reads the employee's tax code, NI letter and RTI facts when it is built, not as they were at calculation. A change between calculation and download shows in the document.
  - The FPS is refused for anyone whose NI band figures to date predate this change.
- **Neutral:**
  - The GB route that answered 409 now answers a file, or a 422 naming the missing employer or employee facts.
  - The UK module now writes two information lines per payslip.
- **Reversibility:** both documents are derived on request and nothing is stored, so removing either is a code change with no data to migrate.

## Implementation notes

- `packages/payroll/src/contract.ts`: `PayrollFilingEntry`, `PayrollFilingInput`, `JurisdictionModule.filings`.
- `packages/payroll/src/jurisdictions/gb-bacs.ts`, `gb-rti-fps.ts`, `gb-rti-facts.ts`, `gb-director.ts`; `gb-nic.ts` gains `fpsNicBands`; `gb.ts` wires both documents, the director method and the information lines.
- `packages/payroll/src/jurisdictions/eg-tax.ts` gains `annualSalaryTax` and `irregularPayTax`; `eg.ts` gains `irregularPayCodes` and `irregularPayMethod`.
- `packages/operate-runtime/src/payroll-handler.ts`: `?format=` selects a filing. A filing needs the same full read of payslips, profiles and lines as the payment file. Its identity facts come from the profile; the name is taken as the transfer file takes it.
- Employer facts: `payroll.employerFacts.GB = { bacs: {serviceUserNumber, originatingSortCode, originatingAccountNumber, originatingAccountName, paymentReference?, contraNarrative?, processingDay?}, rti: {payeReference, accountsOfficeReference} }`.
- Profile: `bank_facts: {sortCode, accountNumber, accountName?, rollNumber?}`; `jurisdiction_facts.rti: {nino?, gender, hoursWorked, title?, address?, starterDeclaration?, workplacePostcode?}`; `birth_date`.
- Console: the payroll page offers "RTI FPS (XML)" beside the transfer file on a GB run, in English and Arabic. The refusal catalog explains `payroll_file_format_unknown`.

## Verification

- Package tests: `@crossengin/payroll` 274, `@crossengin/operate-runtime` 2,533, `@crossengin/testing` 840 (including the refusal-code rule), `@crossengin/operate-web` 5,615. Typecheck is clean for each.
- **FPS validated against HMRC's own artefacts from RIM 2027 v1.0.** Using lxml, a five-employee document was checked:
  - the employees: net-pay pension with student and postgraduate loans; a Scottish pro-rata director with relief at source; a starter and leaver on K475 category F with a workplace postcode; a Welsh 0T category X employee; a BR category M employee.
  - It is **valid against the XSD**.
  - It gives **zero errors** from HMRC's compiled business-rule XSLT, run on a minimal GovTalk wrapper made only for this check.
  - Negative controls fail: gender `X` fails the XSD, and an earlier category-X-with-category-A-figures document gave five business-rule errors, which is why that case is now refused.
- The Bacs layout is checked by position in `gb-bacs.test.ts` against the HSBC field table. It has not been checked by any bank, bureau or Bacs-approved validator.
- Live on PostgreSQL 16, in compose order, with the API running as the confined `crossengin_app` role and the shipped compose command:
  1. A company was created and given the starter chart.
  2. Two `erp_admin` people were created and signed in with passwords.
  3. One person built a GB run (pay date 29 January 2027, tax month 10) and calculated it. Their own approval was refused 422 `payroll_four_eyes`, and the second person approved it.
  4. Before the employer facts were set, the payment file was 422 `payroll_employer_facts_unset`. After they were set through a conditional settings `PUT`:
     - `GET …/payment-file` returned `BACS18-2026-27-M10.txt` (`text/plain; charset=us-ascii`). It had nine lines: 80-character labels, two 100-character records (credit 99 for £2,453.64, contra 17), processing day ` 27028`, all ASCII, CRLF-separated.
     - `GET …/payment-file?format=rti_fps` returned `FPS-2026-27-M10.xml`. That file is valid against the RIM 2027 XSD and gives zero errors from HMRC's compiled business rules. A copy with `Gender` changed to `X` fails the XSD.
  5. `?format=eps` was 400 `payroll_file_format_unknown` with `formats: ["rti_fps"]`, a repeated `format` was 400 `invalid_request`, and the bootstrap `platform_admin` api-key was 403.
  6. The cluster was deleted afterwards.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Keep NI year-to-date figures per NI letter, so an employee who changes letter mid-year can be filed. | Payroll owner | 2027-03-31 |
| Store each payslip line's tax and NI treatment, so the FPS can carry `PayAfterStatDedns`, `DednsFromNetPay` and `NonTaxOrNICPmt`. | Payroll owner | 2027-03-31 |
| Snapshot the tax code, NI letter and RTI facts on the payslip at calculation, rather than reading them when the FPS is built. | Payroll owner | 2027-03-31 |
| UK bank holidays for the Bacs processing day, and sort-code modulus checking against the Vocalink tables. | Payroll owner | 2027-03-31 |
| Have a bank or Bacs-approved bureau accept a Standard 18 file built here. | Payroll owner | _open_ |
| FPS submission: GovTalk envelope, IRmark, Government Gateway credentials, HMRC recognition. | Product owner | _open_ |
| EPS, once statutory pay recovery, Employment Allowance or Apprenticeship Levy is modelled. | Payroll owner | _open_ |
| The directors' alternative NIC arrangement. | Payroll owner | 2027-03-31 |
| The FPS starter test is "hired in this tax year and this is the first payslip"; an employee re-hired in the same year is not distinguished. | Payroll owner | 2027-03-31 |
| Confirm the Egyptian irregular-pay method with the ETA, then decide the default; EG stays unverified until every figure is confirmed. | Payroll owner | 2027-03-31 |

## References

- HSBC, Bacs Standard 18 Message Implementation Guide, February 2022.
- ING, Domestic UK payments file format description, v1.5, August 2025.
- HMRC, Real Time Information internet submissions 2026 to 2027 technical specifications (RIM 2027 v1.0): `FullPaymentSubmission-2027-v1-0.xsd` and its business rules.
- HMRC, RTI data item guide 2026 to 2027.
- HMRC, NI guidance for software developers 2026 to 2027, section 6 (directors), examples 5 and 6.
- Egypt, Income Tax Law No. 91 of 2005, Arts. 10 and 14 (WIPO Lex English text).
- ADR-0606, ADR-0607.
