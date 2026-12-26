# ADR-0635: A deployment-supplied modulus table, 2029 bank holidays, reversing an unrepaid award to a receivable, and the sign-in side of a payroll link

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0626, ADR-0617, ADR-0618, ADR-0465, ADR-0575, ADR-0301 |

## Context

ADR-0626 left four buildable items open (the EISCD check and the redistribution question are not
taken here):

1. **The modulus table could not be replaced without a release.** `buildModulusTable` could parse a
   newer Vocalink download, but nothing a deployment configures supplied one: `gbBacsStandard18File`
   is reached through the jurisdiction-neutral `paymentFile(input)` contract and always took the
   shipped 9.20 table. Vocalink revises it several times a year; a stale table can refuse a valid
   account at a sorting code whose rule changed.
2. **The bank holiday table stopped at 2028**, and nothing said so before a 2029 pay date was refused.
3. **Reversing a paid end-of-service award always debited cash** (`EOS-<id>-PAID-REV`: Dr cash,
   Cr provision), as though the leaver had already handed the money back. Where they have not, the
   ledger then shows cash the company does not have.
4. **Only the employee side of a payroll sign-in link was guarded.** ADR-0626 refuses an employee
   email change that breaks the link; a sign-in whose own email changes in `meta.users` left the
   link standing, so a sign-in reused for somebody else would go on reading the old employee's
   payslips.

## Decision

**1. `GB_MODULUS_TABLE_DIR` and `GB_MODULUS_TABLE_VERSION` supply the table at boot.**
`apps/operate-server/src/gb-modulus-env.ts` reads `valacdos.txt` and `scsubtab.txt`, under exactly
those names, from the directory the first variable names; the second states the Vocalink version,
since the files do not. Both or neither: one without the other is refused, the version must be written
as Vocalink writes it (`9.20`: two digits after the point, because `9.3` would be ambiguous), and the
directory must be absolute. Each file must be a regular file of at most 1 MiB and plain ASCII text
(a byte order mark or a word processor export is refused with the byte's position). Then the same
strict parser the shipped copy goes through runs, and refuses the whole table on any one line it
cannot read, naming the line.

The parser gained the table's arrangement as part of "strict" (`parseModulusWeightTable`): rows in
ascending order of their start, a row overlapping the one above it covering exactly the same range,
and at most two rows per range. `checkUkAccount` reads the first two rows covering a sorting code as
the first and second check, so a reordered or doubled file would pair rows into checks the
specification never wrote. The shipped 9.20 table has this shape (1,172 rows, none out of order,
none overlapping a different range, at most two covering any sorting code), measured by script.

Two refusals guard against a file cut short at a line boundary, which no per-line check can see and
which matters because an uncovered sorting code is `not_checkable` and **admitted**: a weight table
with fewer than half the shipped rows, and an empty substitution table (Vocalink's has never been
empty). Any refusal is a `GbModulusTableRefused` thrown from `serve()`, so the server does not start
on a table nobody can vouch for. The boot line says either way which table is in use, with the
version, the row and substitution counts and, for a supplied table, its directory and the first
sixteen hex digits of each file's SHA-256; it is a warning when the declared version is not newer than
9.20 or the table has fewer rows than the shipped one.

**The installed table is process-wide** (`installGbModulusTable` / `gbModulusTable` /
`gbModulusTableSource` in `@crossengin/payroll`, re-exported by `operate-runtime` because the server
does not depend on the payroll package). The table is reference data about UK sorting codes, the same
for every company a deployment serves, chosen once from the deployment's own configuration; the bank
holiday table is a module constant for the same reason. The alternative is argued below.

**2. GOV.UK's 2029 list is added, and the server warns within a year of the end.** GOV.UK publishes
2029 (fetched 26 December 2026, division `england-and-wales`): New Year's Day 1 January, Good Friday
30 March, Easter Monday 2 April, early May 7 May, spring 28 May, summer 27 August, Christmas 25 and
Boxing Day 26 December. The same download still lists 2025 to 2028 with exactly the 32 dates the
table held (compared by script). `GB_BANK_HOLIDAY_LAST_YEAR` is 2029.
`gbBankHolidayCoverage(today)` reports the reach, and `formatGbBankHolidayCoverage` makes the boot line
a warning from the day one calendar year before 31 December 2029, naming the days left (or that it ran
out) and the refusal a later Bacs file meets. The table is not computed (ADR-0626: one-off holidays are
proclaimed), and there is no runtime route for it.

**3. A paid award being reversed says how it is recovered, and an unrepaid one goes to a
receivable.** `GratuitySettlement` gains `reversal_recovery`, `receivable` or `repaid`:

- It may be set by an ordinary update on a **paid** settlement, and that update may touch nothing
  else (the "a non-draft settlement changes only by its transitions" rule otherwise stands).
- `request_reversal` without it is refused **422 `payroll_reversal_recovery_unset`**, and so is
  `reverse` on a request made before the field existed (withdraw, set it, ask again). Once asked it is
  frozen; the second person who reverses confirms the requester's declaration, so which account the
  reversal debits is a decision two people made, not a default.
- `repaid`: unchanged from ADR-0626 (the mirror of the payment, Dr cash, Cr provision, and the payment
  entry marked reversed).
- `receivable`: a new entry `EOS-<id>-PAID-RCV`, Dr the employee receivable, Cr the provision, built
  from the payment entry's own lines (sides swapped, same currency and rate) with the cash line moved
  to the receivable. Which line is cash is read from the entry (the payment credits it), not from
  today's settings. The payment entry stays **posted**: the money did leave the bank. Then the award's
  mirror, as before. The provision and the expense net to nothing, cash is down by the award and the
  receivable up by it. A later repayment is an ordinary journal (Dr cash, Cr receivable).
- The receivable account is the new finance setting `payrollEmployeeReceivableAccountCode`. The
  starter chart (version `2026-12-6`) adds **1150 Amounts owed by employees** and points the setting at
  it; rerunning it on an existing workspace adds only that code and fills the setting if unset. Unset,
  a receivable reversal is refused **422 `payroll_account_unset`** naming the setting before anything is
  written, ADR-0617's pattern for every payroll account.

**4. A sign-in's email change is not refused; the link is re-checked where it is used.** The only
writer of `meta.users.email` is the SCIM provisioning store (ADR-0575), on behalf of the company's
identity provider. That write is platform-wide (a sign-in may be a member of several companies, and
`meta.users` carries no tenant), so refusing it would mean reading every company's payroll profiles
under each company's context from a platform write, and refusing what the identity provider says,
which desynchronises provisioning. The link decides exactly one thing, that the sign-in reads the
profile's payslips as its own (`GET /v1/payroll/payslips/{id}/document`). So that read re-checks it:
the caller's sign-in must still be an active member whose email is the employee's work or personal
email, as the link required when it was made. Otherwise the employee gets **403
`payroll_user_link_stale`**, naming the remedy (update the employee's email or the profile's sign-in)
and neither address. A directory that cannot be read is 503 `payroll_user_unverifiable`, never the
payslip. Payroll staff reading the payslip are unaffected. The directory is the same
`payrollSignIns` the profile write uses, now also passed to the payroll handlers in `compile.ts`.

## Alternatives considered

- **Thread the modulus table through `PaymentFileInput` and the handler context.**
  - **Pros:** no module state; each file says which table built it.
  - **Cons:** a UK-only field on the jurisdiction-neutral payroll contract, and a new option through
    `cli.ts` → `node.ts` → `server.ts` → `compile.ts` → the handler, each with a forwarding fence, for a
    value no request may choose and every company shares.
  - **Why not:** the table is deployment reference data chosen once at boot. A process-wide install,
    set before the listener binds and reported by the boot line, says the same thing in one place.
- **A settings upload per company.**
  - **Why not:** the table describes UK banks, not a company; per-company copies could disagree about
    one sorting code, and a settings document is the wrong size and audience for a 94 KB data file.
- **Read the table at every payment file.**
  - **Why not:** a malformed file would then surface as a refused payroll file at payday rather than a
    refused boot at deployment, which is when someone can fix it.
- **Default an undeclared recovery to `receivable` (or to `repaid`).**
  - **Pros:** no new refusal.
  - **Cons:** a default decides which account a reversal posts to on silence, which ADR-0328 refuses
    for a deletion's scope and this is the same shape: `repaid` books cash that may not exist, and
    `receivable` records a debt from a leaver who may have repaid.
  - **Why not:** two people decide it; neither default is safe to assume.
- **Always post the receivable, and record any repayment afterwards.**
  - **Pros:** one path; arguably the purer two-fact record.
  - **Cons:** a leaver who handed the money back before the reversal then needs two entries and a
    manual journal for one fact, and the task asked for cash where the money is back.
  - **Why not:** the declaration costs one field and keeps both cases one step.
- **Mark the payment entry reversed in the receivable case too** (reuse `postMirror` with an account
  swap).
  - **Why not:** the bank movement genuinely happened; a payment entry labelled reversed while its
    cash line still stands would mislead bank reconciliation.
- **Refuse the SCIM email change when it breaks a payroll link.**
  - **Why not:** see decision 4. It also could not see the other companies the sign-in belongs to
    without a cross-tenant read from a platform write.
- **Unlink the profile when the sign-in's email changes.**
  - **Why not:** ADR-0626's reason: the link decides who reads payslips as their own, and a silent
    unlink changes that with nobody having asked. Withholding at the read changes nothing stored and
    resumes by itself once the emails agree again.

## Consequences

- **Positive:**
  - A Vocalink revision reaches a deployment without a release, and a damaged download stops the
    boot with the line named instead of weakening every check.
  - A Bacs file can be made for 2029 pay dates, and the server says a year ahead when that runs out.
  - A reversed award the leaver still owes stays on the books as a receivable rather than as cash.
  - A sign-in renamed to somebody else's address no longer reads the old employee's payslips.
- **Negative:**
  - Reversing a paid award takes one more step (setting the recovery), and a reversal requested
    before the upgrade must be withdrawn and asked again.
  - The installed table is module state; a test that installs one must reset it (`installGbModulusTable(null)`).
  - The shipped compose has no volume for the table; a deployment adds an override file
    (`deploy/README.md`, *UK payroll: the Bacs reference tables*).
  - An identity-provider rename of the employee's own address withholds their payslip until payroll
    updates the employee's email, even when the person is the same.
- **Neutral:**
  - The arrangement checks refuse no table Vocalink has published that we know of; a future table
    with a different arrangement would be refused at boot, which is the safe direction.
- **Reversibility:** code and one additive field and setting. Removing the field leaves a settlement
  unable to be reversed while paid until the guard is removed with it.

## Implementation notes

- `packages/payroll/src/jurisdictions/gb-modulus.ts`: the arrangement checks, `gbShippedModulusTable`,
  `installGbModulusTable`, `gbModulusTableSource`, `MODULUS_TABLE_VERSION_PATTERN`,
  `compareModulusTableVersions`. `gb-bank-holidays.ts`: 2029 and `gbBankHolidayCoverage`.
  New `gb-bank-holidays.test.ts`.
- `apps/operate-server/src/gb-modulus-env.ts` and its test; `node.ts` installs the table and prints
  both `[payroll]` lines before the payroll sign-in directory is built.
- `packages/operate-runtime/src/payroll.ts`: `END_OF_SERVICE_REVERSAL_RECOVERIES`, the paid-settlement
  update exception, `payroll_reversal_recovery_unset`, `postPaymentAsReceivable`, the
  `employeeReceivable` account setting, `reversal_recovery` in the wiring requirements.
  `payroll-handler.ts`: `ownLinkRefusal` on the employee's own read. `compile.ts`: the directory
  passed to the payroll handlers. `settings.ts` and `starter-chart.ts`: the setting and account 1150.
- `packages/pack-erp-core/src/payroll.ts`: the field and its English and Arabic labels.
- `apps/operate-web`: the setting on the finance settings form, and catalog entries for the two new
  refusal codes in English and Arabic.
- Count pins moved: finance account settings 35 → 36; starter chart 42 → 43 accounts (and the
  dependent counts in `starter-chart.test.ts`); resolved schema fields 691/963 → 692/964.

## Verification

- **Package tests** (each package's full suite; typecheck clean for each):

  | Package | Tests passed |
  |---|---|
  | `@crossengin/payroll` | 399 |
  | `@crossengin/pack-erp-core` | 69 |
  | `@crossengin/operate-runtime` | 2,606 |
  | `@crossengin/testing` | 840 |
  | `@crossengin/operate-web` | 5,822 |
  | `@crossengin/operate-server` | 9,365 |

- **Mutation checks:** skipping the own-link refusal fails the stale-link test; posting the receivable
  entry to the original cash account fails the receivable test; moving one shipped row out of order,
  or damaging one, refuses the whole shipped table.
- **Live on PostgreSQL 16**, in compose order (`crossengin apply`, the app and eraser roles,
  `document-indexes`), the API as `crossengin_app` with the shipped compose command, two `erp_admin`
  people and the starter chart (which set `payrollEmployeeReceivableAccountCode` to 1150):
  - A Saudi settlement was calculated by one person and approved, posted and paid by the other.
    Asking to reverse it without a recovery was 422 `payroll_reversal_recovery_unset` naming
    `reversal_recovery`; a PATCH changing the recovery and another field was 409
    `payroll_end_of_service_fixed`; the recovery alone was accepted. The requester's own reverse was
    422 `payroll_four_eyes`; the other person's was 200.
  - The general ledger then held the award (Dr 6320 / Cr 2470), its payment (Dr 2470 / Cr 1000)
    still `posted`, `-PAID-RCV` (Dr 1150 / Cr 2470) and `-REV` (Dr 2470 / Cr 6320), each for
    84,232.880 SAR: cash stays paid out and the leaver owes it.
  - Boot with no variables printed the shipped table (Vocalink 9.20, 1,172 rows, 21 substitutions)
    and the bank-holiday line (2025 to 2029). Boot with a supplied directory whose `valacdos.txt`
    had one damaged line refused: `the modulus table in … is refused whole: valacdos line 500 names
    no known algorithm`, and the listener never started. The undamaged copy, declared 9.30, booted
    and named its source, version and digests. A directory with no version declared refused boot.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Confirm Vocalink permits redistributing the shipped tables (ADR-0626, still open). | Product owner | 2027-01-31 |
| Check sort codes against the EISCD (paid dataset). | Payroll owner | _open_ |
| A repayment of a receivable is a manual journal; a payroll route recording it against the settlement would keep the trail on the record. | Payroll owner | 2027-06-30 |
| The supplied table's version is the operator's word; Vocalink's files carry none. A published digest list would let the boot line say whether the files are what that version shipped. | Payroll owner | _open_ |
| Extend the bank holiday table to 2030 before 1 January 2029, when the boot warning starts. | Payroll owner | 2028-12-31 |
| Payroll staff are not told when an employee's link has gone stale; a report or notice would let them fix it before the employee asks. | Engineering | 2027-03-31 |

## References

- GOV.UK, UK bank holidays, `https://www.gov.uk/bank-holidays.json`, fetched 26 December 2026.
- Vocalink, "Validating account numbers — UK modulus checking", version 9.20, 4 November 2026.
- ADR-0626, ADR-0617, ADR-0618, ADR-0465, ADR-0575, ADR-0328, ADR-0301.
