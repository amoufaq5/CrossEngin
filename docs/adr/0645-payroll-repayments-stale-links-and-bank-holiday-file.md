# ADR-0645: Repaying a reversed end-of-service award, telling payroll staff about stale sign-in links, and supplying later bank holidays at boot

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-28 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0635, ADR-0626, ADR-0617, ADR-0606, ADR-0500, ADR-0421, ADR-0301 |

## Context

ADR-0635 left three buildable questions open:

1. **Repaying a receivable was a manual journal.** A paid end-of-service settlement reversed with
   `reversal_recovery: receivable` posts Dr employee receivable (1150), Cr the end-of-service
   provision: the award is owed back by the leaver. When the leaver pays, nothing on the settlement
   recorded it. Someone posted a journal by hand, nothing checked it against what was owed, and the
   settlement never said how much was still owed.
2. **Payroll staff were not told when a sign-in link went stale.** ADR-0635 withholds an employee's
   own payslips (`403 payroll_user_link_stale`) when the sign-in named on their payroll profile no
   longer exists, is no longer an active member of the company, or no longer has the employee's
   email. The employee found out first, by being refused; payroll staff had no list and no notice.
3. **The bank holiday table stops at 2029, and 2030 is not published.** Checked again on
   28 December 2026: GOV.UK's `https://www.gov.uk/bank-holidays.json` lists England and Wales
   holidays for 2021 to 2029 and none for 2030. ADR-0635's open question asked for 2030 before
   1 January 2029. There are no dates to add yet, and inventing them is not acceptable: one-off
   holidays are proclaimed. What was wrong was that the only remedy was a release, and the
   refusal said "ask the operator to update the system" without saying what that means.

## Decision

**1. A repayment is its own record against the settlement: `GratuityRepayment`.**

`pack-erp-core` gains `GratuityRepayment` (settlement, amount, currency, repaid on, method
`bank_transfer` / `cheque` / `cash`, a reference, and server stamps), a lifecycle
`draft → posted → reversed`, a list view and Arabic labels, and
`GratuitySettlement.receivable_outstanding`. Because it is an ordinary manifest entity, it gets its
create, read, list, update and delete routes, the console's generic pages, the write audit, the
`Idempotency-Key` handling and the write surface's refusals with no new route code. The console's
payroll page links to it beside the settlements.

The rules (`repaymentGuard` and two effects in `operate-runtime/src/payroll.ts`):

- **Only against a receivable.** The settlement must be `reversed` with
  `reversal_recovery: receivable` and a posted payment reversal. Otherwise 409
  `payroll_repayment_not_receivable`; a missing settlement is 422
  `payroll_repayment_settlement_missing`.
- **A positive amount in whole units of the settlement's currency.** 422
  `payroll_repayment_amount_invalid`, `amount_finer_than_currency`, or `payroll_currency_mismatch`.
- **Never more than is still owed.** Outstanding is the award less every posted repayment, read in
  full or refused. Checked on create and update, and again when posting. A post takes a transaction
  lock per settlement (`payroll_end_of_service_repayment:<id>`), so two drafts that each fit cannot
  both post. 409 `payroll_repayment_exceeds_outstanding` carries the outstanding figure.
- **Four-eyes, as the settlement flow has it.** The person who recorded a repayment may not post it,
  and the person who posted it may not reverse it (`payroll_four_eyes`,
  `payroll_four_eyes_unverifiable`). `GratuityRepayment.post` is therefore one of the approve-class
  transitions `--segregation-of-duties` names.
- **Posting goes through the guarded posting.** `EOS-RPY-<id>`: Dr cash, Cr the employee receivable
  account (`payrollEmployeeReceivableAccountCode`, 1150 in the starter chart), dated the day it was
  repaid, through `postSignedEntry`, so period locks, currency conversion and minor units apply. An
  unset account is 422 `payroll_account_unset` and the repayment stays a draft.
- **Reversible by the same path.** `reverse` posts the mirror and puts the amount back on what is
  owed. A posted or reversed repayment cannot be edited or deleted (409 `payroll_repayment_fixed`).
  The lifecycle refuses reversing a draft; a posted repayment whose entry cannot be found is 409
  `payroll_repayment_not_posted` rather than a reversal with nothing to mirror.
- **The settlement shows what is still owed.** The reversal stamps `receivable_outstanding` with the
  award, and each repayment post or reverse restamps it. The field is an effect stamp, so a client
  that sends it is refused `field_server_owned`.

**2. Stale links: a list route and a notice, each told once.**

`GET /v1/payroll/stale-sign-in-links` (operation `payroll.profiles.stale_sign_in_links`) checks every
payroll profile that names a sign-in with the same test the payslip self-read uses
(`payrollSignInLinkStanding`, now shared by both) and answers `{checked, stale: [{profileId,
employeeId, employeeNumber, userId, standing}]}`. It never returns an email. It needs `list` on
`PayrollProfile` (403 `forbidden` otherwise), answers 503 `payroll_user_unverifiable` when the sign-in
directory is absent or fails, and 409 `payroll_read_ceiling` past 20,000 profiles.

The automation notice scheduler (ADR-0500) runs the same check hourly for each active tenant and
records `automation.payroll_link_stale` for each stale link: one dispatch to the holders of
`payroll_officer`, one to the tenant's administrators. The ledger's idempotency key is the profile
plus a fingerprint of the two records' `updated_at`, so a link is told once however many passes find
it. If either record changes and the link is still stale, it is told again. The standing is not in
the fingerprint, so a link that only moves from one kind of stale to another is not told twice. The
notice names the profile and the reason, and links to the profile page. It has English and Arabic
copies, and an email copy (no SMS, no push). The console's payroll page has a "Check sign-in links"
panel over the route.

**3. Later bank holidays come from GOV.UK's own file, supplied at boot.**

`GB_BANK_HOLIDAYS_FILE` names GOV.UK's `bank-holidays.json`, saved unchanged, by absolute path
(`apps/operate-server/src/gb-bank-holidays-env.ts`). It is read whole or the server does not start:

- it must be UTF-8 JSON of at most 1 MiB with an `england-and-wales` division;
- its dates for the shipped years, 2025 to 2029, must be exactly the dates this build holds. A
  changed past year is a release's to take, because payroll files may already have been made with it;
- each later year must look complete: at least eight holidays, one in January, two in December, and
  Good Friday and Easter Monday on the days Easter gives (computed to check, never to supply a date);
- later years must follow 2029 with no gap, and no holiday may fall at a weekend.

The years it adds are installed process-wide, like the modulus table. A file that adds nothing, such
as today's download, starts the server with a warning naming the next year to wait for. The boot line
names the file and the first sixteen hex digits of its SHA-256. The coverage warning and the Bacs
refusal now name exactly what to supply: "once GOV.UK publishes {year} at
https://www.gov.uk/bank-holidays.json, the operator saves that file unchanged and names it in
GB_BANK_HOLIDAYS_FILE, then restarts the server (or a release adds the year)". The console's refusal
catalog says the same in both languages. `deploy/README.md` documents the mount. No 2030 date is in
the code; the test fixture that adds a year is labelled as a fixture.

## Alternatives considered

- **A payroll route on the settlement (`POST …/gratuity-settlements/{id}/repayments`) storing
  repayments in a field.**
  - **Why not:** it would need its own audit, idempotency, list and console code, and repayments in a
    JSON field cannot be reversed one at a time by the guarded path. An entity gets all of that from
    the manifest.
- **Outstanding computed on read only, with no stamp.**
  - **Why not:** the generic record page shows stored fields. A stamp written in the same transaction
    as each posting is the figure every reader sees.
- **One notice audience (`payroll_officer` only).**
  - **Why not:** a company may have no payroll officer, and an administrator can repair the link.
- **Fingerprint on the standing too.**
  - **Why not:** a link that drifts from "email no longer matches" to "sign-in removed" with nobody
    acting is the same problem, and telling it twice teaches people to ignore the notice.
- **Accepting a hand-written list of extra holidays.**
  - **Why not:** substitute days and one-off holidays are proclaimed. Accepting only GOV.UK's file,
    checked against the shipped years, is the only way to know the dates came from there.

## Consequences

- **Positive:** a repayment is checked against what is owed, posted by a second person, reversible,
  audited and visible on the settlement; payroll staff hear about a stale link before the employee
  is refused; and an operator can extend the bank holiday table the day GOV.UK publishes a year,
  with no release.
- **Negative:** one more entity (69 in `erp-core`, 114 relations, 27 workflows, 35 views; every count
  pin that measures them moved), one more hourly per-tenant read, and a boot refusal path for a
  malformed holiday file. On `--store pg-columns` the new table and column are created by the owner's
  `column-schema` step on the next `up`.

## Implementation notes

- `packages/payroll`: `parseGovUkBankHolidays`, `buildGbBankHolidaySupplement`,
  `installGbBankHolidays`, `gbBankHolidayLastYear`, `gbBankHolidaySource`, `gregorianEasterSunday`;
  `gb-bacs.ts` reads the installed last year and names the remedy.
- `packages/operate-runtime`: the repayment guard and effects, `PAYROLL_ENTITY.repayment`,
  `END_OF_SERVICE_REPAYMENT_CEILING`, `findStalePayrollSignInLinks`, the stale-link handler and route,
  and `CompiledOperateServer.payrollStaleLinkScan`.
- `apps/operate-server`: `gb-bank-holidays-env.ts`; the boot wiring in `node.ts`; the notice builders,
  content and scheduler pass in `automation-notices.ts`; the English/Arabic kind in
  `builtin-notice-content.ts`; the producer line in `notification-channel-survey.ts`; and
  `OperateHttpServer.payrollStaleLinkScan`.
- The refusal census (`packages/testing/src/strategy/refusal-codes.ts`) requires a literal code at
  each `PostingRefused` site, so the effect writes both repayment refusals out rather than passing a
  guard's code through.
- Found while building: `pg-unreachable-stores.ts`' text scan lost every construction in `node.ts`
  when one nested template literal contained an apostrophe
  (`` `payroll profile ${e.subject}'s …` `` inside a ternary inside an outer template). The text was
  reworded; the scanner is unchanged (open question).

## Verification

Tests: `@crossengin/payroll` 452, `@crossengin/pack-erp-core` 69, `@crossengin/operate-runtime`
2,636, `@crossengin/testing` 840, `@crossengin/operate-server` 9,498, `apps/operate-web` 5,973; each
package's typecheck clean. New tests cover the strict file parser and supplement, a supplied year
making a Bacs file that was refused, the repayment rules (partial, over, concurrent posts, reversal,
currency, zero, unset account, four-eyes), the stale-link route and standings, the notice builders,
fingerprint, Arabic copy and the scheduler's once-per-link behaviour.

Live on PostgreSQL 16, catalog applied as the owner (1,175 statements), `app-role.sql` and
`eraser-role.sql` run, `document-indexes` 74 of 74, and the API as `crossengin_app` with the shipped
compose command, on `--store pg`:

- **Bank holidays:** booting with today's real GOV.UK download in `GB_BANK_HOLIDAYS_FILE` started
  with "agrees with the shipped table and adds no year after 2029; replace it … once GOV.UK lists
  2030". A file that is not JSON, a file with one 2027 date moved, and a relative path each refused
  the boot by name.
- **Repayment:** a tenant with the starter chart (receivable 1150, cash 1000) and three payroll
  officers. A settlement was calculated, approved, posted and paid. A repayment against it while paid
  was 409 `payroll_repayment_not_receivable`. Then recovery `receivable`, reversal requested and
  reversed: `receivable_outstanding` 84,232.880, the award. A partial repayment of 28,077.62 recorded
  by A: A's post was 422 `payroll_four_eyes`, B's posted it and outstanding fell to 56,155.260. An
  over-repayment of 56,155.27 was 409 `payroll_repayment_exceeds_outstanding` carrying 56,155.260;
  1.005 was 422 `amount_finer_than_currency`. Two drafts of 28,077.64 that together exceed what is
  owed, posted concurrently: one 200, one 409. Reversing the first repayment: B (its poster) 422
  `payroll_four_eyes`, C 200, outstanding 56,155.240. Editing it after was 409
  `payroll_repayment_fixed`. A create retried with one `Idempotency-Key` gave the same record with
  `x-idempotent-replay: true`.
- **GL:** 14 journal lines, net by account in thousandths: 1150 +56,155,240, 1000 −56,155,240, 2470
  0, 6320 0. Every line sums to zero, and 1150 equals the stamped outstanding. The write audit held
  4 repayment creates, 2 posts and 1 reversal.
- **Stale links:** an employee's sign-in linked to their profile read 1 checked, 0 stale. Renaming the
  employee was refused `payroll_user_link_broken` (ADR-0626). Revoking the sign-in's membership: the
  route listed the profile as `membership_inactive`, with no email in the body; an `erp_viewer` got
  403. After a restart the scheduler's first pass logged "payroll profile … has a stale sign-in link →
  2 notice(s) queued". The ledger held one dispatch to `payroll_officer` and one to the tenant's
  administrators. Payroll officer B's inbox showed the notice and its link. After a second restart,
  still 2 dispatches.

Not verified: `--store pg-columns`, the Arabic email copy as delivered, and a real 2030 file (none
exists).

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| When GOV.UK publishes 2030, add it to the shipped table in a release too, so deployments without the file are covered. | Payroll owner | 2028-12-31 |
| A repayment in a currency other than the tenant's functional currency is posted at its own day's rate, so the receivable can keep a functional-currency remainder after the leaver has repaid in full. It needs a realized-FX leg like the settlement posting's. | Payroll owner | _open_ |
| Settlements reversed to a receivable before this change have no `receivable_outstanding` until their first repayment posts; repayments still check against the award. A one-off backfill would show the figure at once. | Payroll owner | _open_ |
| A person holding both `payroll_officer` and an administrator role gets two copies of a stale-link notice (two audiences, two dispatches). | Engineering | _open_ |
| A link that goes stale and stays stale with no record edited is told once; nothing reminds anyone later. | Payroll owner | _open_ |
| `pg-unreachable-stores.ts`' text scan does not handle an apostrophe inside a template literal nested in another template's `${}`; it then misses every construction after it in the file. | Engineering | _open_ |

## References

- GOV.UK, UK bank holidays, `https://www.gov.uk/bank-holidays.json`, fetched 28 December 2026
  (England and Wales: 2021 to 2029).
- ADR-0635, ADR-0626, ADR-0617, ADR-0606, ADR-0500, ADR-0421, ADR-0301.
