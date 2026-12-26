# ADR-0626: Bacs bank holidays and modulus checking, one live settlement per profile, reversing a paid settlement

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-25 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0606, ADR-0607, ADR-0617, ADR-0618, ADR-0422 |

## Context

ADR-0617 and ADR-0618 left six payroll questions open. This ADR closes them.

1. **The Bacs processing day skipped weekends only.** UK bank holidays were not known, so a pay
   date the day after a bank holiday got a processing day on the holiday itself, and the credit
   would arrive a day late. The only remedy was typing `bacs.processingDay` by hand.
2. **No sort-code modulus check.** A mistyped sort code or account number went into the Bacs file
   and only came back days later as a returned payment.
3. **Nothing stopped two end-of-service settlements for one profile.** Two officers, or one officer
   twice, could settle one leaver's award twice, and both could be posted and paid.
4. **A paid settlement could not be reversed.** Correcting one meant a new settlement plus a manual
   journal.
5. **A linked payroll sign-in was not re-checked when the employee's email changed.** ADR-0617 links
   `PayrollProfile.user_id` only to a sign-in whose email is the employee's work or personal email.
   Changing that email afterwards left the link standing, against the rule it was made under.
6. **GB and EG computed their flagged bases in their own modules** instead of through the contract's
   `enteredBase`.

## Decision

**1. Bank holidays come from a declared table, and a date outside it is refused.**
`gb-bank-holidays.ts` holds the England and Wales bank holidays for 2025 to 2028, copied from
GOV.UK's `https://www.gov.uk/bank-holidays.json` (division `england-and-wales`), fetched on
25 December 2026. Substitute days are the dates GOV.UK lists, not computed. Bacs is one UK clearing
on the England and Wales calendar, so a Scottish-only or Northern Irish-only holiday is still a
processing day.

`bacsProcessingDay` steps back over weekends and bank holidays. Every day it steps over must be in a
covered year. A pay date, a processing day, or a day between them outside 2025 to 2028 is refused
with the new code **`bank_holidays_unknown`** (422 `payroll_bank_holidays_unknown` on the route).
Treating an unknown year as having no holidays would make a late payment look like a good file. A
pay date that is itself a bank holiday is refused, as a weekend pay date already was. An overriding
`bacs.processingDay` must be a banking day too. GOV.UK already publishes 2029; extending the table
means adding those dates and moving `GB_BANK_HOLIDAY_LAST_YEAR`.

**2. Every account in a Bacs file is modulus checked first.** `gb-modulus.ts` implements Vocalink's
specification "Validating account numbers — UK modulus checking", version 9.20 of 4 November 2026:
- the standard modulus 10 and 11 checks and the double alternate check;
- exceptions 1 to 14;
- the sorting-code substitution table.

The tables were reachable. `valacdos.txt` (1,172 rows) and `scsubtab.txt` (21 rows) were downloaded
from `https://www.vocalink.com/tools/modulus-checking/` and are shipped in `gb-modulus-table.ts`
byte for byte, apart from line endings. A malformed line refuses the whole table rather than being
skipped, because a skipped row is a range whose accounts silently go unchecked.

`gbBacsStandard18File` checks the employer's originating account and then every employee paid. A
failure is refused with the new code **`bank_account_invalid`** before any file is produced. The
refusal names the employee ids, or "the employer's originating account", and never the digits.

Following the specification, two outcomes let a payment go:
- a sort code no row covers cannot be checked (`not_checkable`);
- an exception-6 foreign currency account (`foreign_currency`).

`MODULUS_OUTCOME_ADMITS` is the total map that decides which outcomes pass. The specification says
to check the sort code against the EISCD first; this build has no EISCD, so a sort code inside a
covered range is checked against that range's rule whether or not it is in use. Only the standard
eight-digit account is checked; the Bacs file already insists on eight digits.

**3. A profile holds one live settlement.** A settlement is live unless it is `reversed`. On create,
and on a draft's update that moves `profile_id`, the guard does three things:
1. locks `payroll_end_of_service:<profileId>` through `EntityStore.lockKey` (the advisory
   transaction lock ADR-0617 added);
2. lists the profile's settlements;
3. refuses **409 `payroll_end_of_service_exists`** naming the one that stands.

Under the lock, two concurrent creates queue, and the second reads what the first committed. Deleting
a draft or reversing a settlement frees the profile. A paid settlement is live: settling again means
reversing it first.

**4. A paid settlement is reversed in two steps, by two people.** `GratuitySettlement` gains a
`reversal_requested` state and three transitions:

| Transition | From | To | Effect |
|---|---|---|---|
| `request_reversal` | `paid` | `reversal_requested` | stamps `reversal_requested_by` and `reversal_requested_at` |
| `withdraw_reversal` | `reversal_requested` | `paid` | clears the stamps; nothing is paid again |
| `reverse` | `posted` or `reversal_requested` | `reversed` | from `posted`, unchanged (ADR-0617); from `reversal_requested`, as below |

Approving the award is four-eyes, so reversing a paid one is too. The person who asked may not carry
it out (422 `payroll_four_eyes`); a request or a reversal that names no person is 422
`payroll_four_eyes_unverifiable`.

The reversal goes through `postMirror`, the guarded posting a run's reversal uses (period lock,
currency conversion, minor units). It posts two entries:
1. the mirror of the payment (`EOS-<id>-PAID-REV`: Dr cash, Cr provision);
2. the mirror of the award (`EOS-<id>-REV`: Dr provision, Cr end-of-service expense).

Both originals are marked `reversed`. The mirror of the payment is stamped
`payment_reversal_entry_id` and the mirror of the award `reversal_entry_id`. The provision, the
expense and cash then net to nothing across the four entries, and the profile may be settled again.
The three new fields are effect stamps, so a client body cannot set them (ADR-0421).

**5. An employee email change that would break a payroll link is refused.** The new employee guard
runs on an update that changes the case-folded work or personal email. It refuses
**409 `payroll_user_link_broken`**, naming the profile, when a payroll profile's linked sign-in email
was one of the employee's emails before the change and is not after it.

The alternative was to unlink the profile and notify somebody. It is refused because the link
decides who reads payslips as their own, and a silent unlink changes that with nobody having asked
for it. The remedy is explicit: change or clear the profile's `user_id`, then change the email.

Only a change that **breaks** a link is refused. A link that was already broken (the sign-in's own
email moved in `meta.users`, or the user is gone) is not this write's doing and is let through. With
a linked profile and no sign-in directory, or a lookup that fails, the change is refused
503 `payroll_user_unverifiable`.

The guard and ADR-0617's profile sign-in check both lock `payroll_employee_sign_in:<employeeId>`.
The profile check now takes that lock before it reads the employee. So a profile link and an email
change cannot pass each other unseen. The lock order is employee then user, with no cycle.

**6. GB and EG compute their bases through the contract.** The contract gains `enteredNet` (flagged
earnings less flagged deductions, possibly negative), and `enteredBase` is now
`max(0, enteredNet)`.

| Module | Base | Spelling |
|---|---|---|
| GB | NI earnings | `enteredBase`, which is what its own `max(0, …)` was |
| GB | pensionable pay | `enteredNet`, unfloored as before |
| GB | taxable pay | `enteredNet`, unfloored as before, because a negative period lowers cumulative pay to date |
| EG | insurable wage | `enteredBase` |
| EG | taxable pay | `enteredNet` |

No figure moved. The existing PAYE 390.20 example, the director examples and every EG test pass
unchanged, and `pay-line-flags.test.ts` now also fences that no rule module sums a flagged base
itself.

## Alternatives considered

- **Compute UK bank holidays (Easter and the substitute rules) rather than declare them.**
  - **Pros:** no table to extend.
  - **Cons:** one-off holidays (a coronation, a state funeral, a moved May holiday) are proclaimed,
    not computed, and a computed calendar would treat them as banking days.
  - **Why not:** a declared table that refuses beyond its range is wrong in the safe direction.
- **Treat a year beyond the table as weekends only.**
  - **Why not:** that is the defect this ADR closes, moved into 2029.
- **Ship only the algorithm and a small fixture, and require the deployment to supply the tables.**
  - **Pros:** no third-party data in the repository.
  - **Cons:** the check is inert on every deployment until somebody supplies the tables.
  - **Why not:** the tables were reachable and are published for exactly this use. Whether
    redistribution is permitted is recorded as an open question.
- **Warn on a failing account instead of refusing.**
  - **Why not:** a Bacs file is sent whole. A warning on a download is read after the credit has
    already bounced.
- **A unique index on `GratuitySettlement.profile_id`.**
  - **Why not:** a reversed settlement must not block the next one, and a partial index on status is
    not something the document store's unique machinery expresses (ADR-0423 builds indexes for
    declared `unique` fields only).
- **Reverse a paid settlement in one step by a second person, compared against the approver.**
  - **Why not:** the approver may well be the right person to reverse it. Two steps make the request
    and the act two recorded decisions by two people, which is what four-eyes means here, and let a
    mistaken request be withdrawn.
- **Unlink the profile and notify somebody on an email change.**
  - **Why not:** see decision 5.
- **Route GB and EG through `enteredBase` and accept a floor at zero.**
  - **Why not:** it would change UK cumulative PAYE wherever flagged deductions exceed flagged
    earnings in a period, and the task was to move no figure.

## Consequences

- **Positive:**
  - A Bacs file's processing day skips bank holidays.
  - A file carrying a mistyped account is refused before it is made.
  - One leaver cannot be settled twice. Measured live: 10 concurrent creates gave one 201 and nine
    409, on both stores.
  - A paid award can be reversed, by two people, through the ledger.
  - A payroll sign-in link cannot be broken by an email edit.
- **Negative:**
  - The bank holiday table stops at 2028. A UK run paid in 2029 cannot get a Bacs file until the
    table is extended, and the shipped compose has no way to extend it without a release.
  - The modulus tables go stale as Vocalink revises them (several times a year). A stale table can
    refuse a valid account at a sort code whose rule changed. Nothing reads a newer table at run
    time.
  - Every settlement create and every employee email change takes a lock.
- **Neutral:**
  - Reversing a paid award books the money as returned to the account it was paid from (Dr cash).
    Where the leaver has not repaid it yet, a receivable is the better debit; see open questions.
  - `GratuitySettlement`'s `paid` state is now `active` rather than `terminal`, because it has
    outgoing transitions.
- **Reversibility:** all of it is code and additive fields. Removing the transitions leaves any
  `reversal_requested` row unable to move until it is moved back by hand.

## Implementation notes

- `packages/payroll/src/jurisdictions/gb-bank-holidays.ts`, `gb-modulus.ts`, `gb-modulus-table.ts`
  (data), `gb-modulus.test.ts` (Vocalink's 34 published test cases, each asserted not to pass as
  uncheckable). `gb-bacs.ts` and its test.
- `packages/payroll/src/contract.ts`: `enteredNet`; two new `PAYROLL_REFUSAL_CODES`;
  `packages/testing/src/strategy/refusal-codes.ts` mirrors them.
- `packages/payroll/src/jurisdictions/gb.ts` and `eg.ts`: base routing only. The FPS and NI work in
  `gb.ts` is another increment's.
- `packages/pack-erp-core/src/payroll.ts`: the state, transitions, fields, relation, permissions and
  Arabic labels.
- `packages/operate-runtime/src/payroll.ts`: `liveSettlementRefusal`, `reversalFourEyesRefusal`,
  `reversePaidEndOfService`, `employeeEmailGuard`, and the employee lock in `signInGuard`.
- Refusal catalog entries in English and Arabic for the four new codes.
- Count pins moved: erp-core relations 110 → 111; producible event names +1 in every pack (core
  315, union 475); OpenAPI filter parameters 3,181 → 3,190 and 2,646 → 2,655; resolved schema fields
  684/956 → 687/959; and three new effect stamps in the write-surface list.

## Verification

- **Package tests:**

  | Package | Tests passed |
  |---|---|
  | `@crossengin/payroll` | 351, including all 34 Vocalink cases (the holiday table was compared with the downloaded GOV.UK JSON once, by script: 32 of 32 dates) |
  | `@crossengin/operate-runtime` | 2,576 |
  | `@crossengin/pack-erp-core` | 69 |
  | `@crossengin/testing` | 840 |
  | `@crossengin/operate-web` | 5,695 |
  | `@crossengin/operate-server` | 9,214 of 9,215; the one failure, a timing test in `design-runner.test.ts` run while ten agents shared the machine, passed 22 of 22 when its file was re-run alone |

  Typecheck is clean for each.
- **Mutation check:** removing the settlement lock makes the concurrency test fail.
- **Live on PostgreSQL 16, in compose order**, with the API as the confined `crossengin_app` role
  and the shipped compose command, on `--store pg` and then on `--store pg-columns`:
  - Compose order: catalog applied, app role, eraser role, document indexes. For `pg-columns`, also
    `column-schema`, with the role scripts re-run.
  - Setup: a tenant, two `erp_admin` people (api-keys naming each) and the starter chart.
  - Both stores gave identical results:
    1. An employee and a Saudi payroll profile linked to the employee's own sign-in.
    2. 10 concurrent settlement creates: one 201 and nine 409 `payroll_end_of_service_exists`.
    3. Calculate (A), approve (B), post (B), pay (B).
    4. A second settlement while paid: 409, naming the paid one.
    5. Request reversal (A), withdraw (B), request again (A).
    6. Reverse by A: 422 `payroll_four_eyes`. Reverse by B: 200.
    7. The four entries were `EOS-…`, `-PAID`, `-PAID-REV` and `-REV`, and accounts 1000, 2470 and
       6320 each net to 0.000.
    8. A new settlement after the reversal: 201.
    9. The employee's work email changed away from the linked address: 409
       `payroll_user_link_broken`, naming the profile.
    10. A name change: 200 (positive control).
    11. The work email changed while the personal email took the linked address: 200.
  - The cluster was deleted afterwards.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Confirm Vocalink permits redistributing `valacdos.txt` and `scsubtab.txt` in this repository. If not, delete `gb-modulus-table.ts` and supply the tables at deployment. | Product owner | 2027-01-31 |
| Let a deployment supply a newer modulus table (an environment route or a settings upload), so a Vocalink revision does not need a release. | Payroll owner | 2027-03-31 |
| Extend the bank holiday table to 2029 before any 2029 pay date; consider a dated reminder or a boot warning within a year of the last covered year. | Payroll owner | 2027-12-31 |
| Check sort codes against the EISCD, which the specification asks for first. | Payroll owner | _open_ |
| A reversal of a paid award debits cash. Where the leaver has not repaid it, the debit belongs on an employee receivable. | Product owner | 2027-06-30 |
| A sign-in whose own email changes in `meta.users` still leaves a linked profile unchecked; only the employee side is guarded. | Engineering | 2027-03-31 |

## References

- GOV.UK, UK bank holidays, `https://www.gov.uk/bank-holidays.json`, fetched 25 December 2026.
- Vocalink, "Validating account numbers — UK modulus checking", version 9.20, 4 November 2026, with
  `valacdos.txt` and `scsubtab.txt`, from `https://www.vocalink.com/tools/modulus-checking/`.
- ADR-0617 (payroll correctness), ADR-0618 (Bacs Standard 18), ADR-0606, ADR-0607, ADR-0421,
  ADR-0423.
