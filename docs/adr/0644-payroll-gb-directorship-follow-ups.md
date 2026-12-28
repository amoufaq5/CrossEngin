# ADR-0644: UK directors reappointed in the year, earnings for an ended directorship, an early reassessment that lasts one year, and converting opening figures

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-28 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0606, ADR-0625, ADR-0626, ADR-0634 |

## Context

ADR-0634 left five open questions this change can close in code. The rules below are quoted from
HMRC's CA44, National Insurance for company directors, 2026 to 2027, read from the published PDF.

1. **A director who resigns and is reappointed in the same tax year.** CA44 paragraph 27: "in the
   same tax year, the earnings period is the one which applied before resignation". The GB facts had
   one `directorSince` and one `directorUntil`. The only way to record a reappointment was to move
   `directorSince` to the reappointment date, which gave a pro-rata earnings period from the wrong
   week, and paid everything before it as an ordinary employee's.
2. **Earnings for a directorship paid in a later tax year.** CA44 paragraph 35: "do not add these
   earnings to any other earnings paid in that tax year; work out NICs using an annual earnings
   period ... If the former director is working as an employee, separately work out the NICs due on
   their earnings as an employee." Nothing modelled this. A payment to someone whose directorship had
   ended before the year was worked out as ordinary pay, with the directorship earnings added in.
3. **Single-form opening figures on a re-hire.** The single `{taxYear, figures}` form is not read
   once a payslip of an earlier employment in the year is posted here. Nothing converted it into the
   per-employment form, and nothing told anybody it was being ignored.
4. **An early reassessment changed the next year.** ADR-0625 and ADR-0634 recorded an early
   reassessment under the alternative arrangement (CA44 paragraph 8) by switching the director to
   `standard`. That gives the right figures for the rest of the year. But the facts then say
   `standard`, so the next tax year runs on the standard method unless the officer remembers to set
   `alternative` again.
5. **Four `no-useless-assignment` lint errors in `gb.ts`.** They had been there since before
   ADR-0634.

## Decision

### 1. A list of directorships, and the first appointment in the year decides its earnings period

The GB facts gain `directorships`: up to eight spans `{since?, until?}`, in order and not
overlapping. Only the first span may omit `since` (a directorship that began before anything here
records), and only the last may omit `until` (one that goes on). Each span after the first begins
after the one before it ended.

The list replaces `directorSince` and `directorUntil`. Those stay readable as the one-span form
(`gbDirectorshipSpans` turns them into one span), and giving both forms is refused. Every stored
profile keeps working unchanged.

`directorshipYear` (`gb-director.ts`) places the spans in a tax year. The rules:

- **The earnings period comes from the first appointment that reaches the year.** That is what
  paragraph 27 says. A reappointment later in the year does not start a new pro-rata period.
- **Between two directorships the person is paid on the director's earnings period** (paragraph 34),
  as after any directorship that ends in the year.
- **Under the alternative arrangement, the first directorship to end in the year is the last payment
  of a directorship**, and is reassessed on the annual basis (paragraph 7).
- **After that reassessment the annual basis holds for the rest of the year, through the
  reappointment.** Paragraph 34 says that for the rest of the year "any earnings paid ... should be
  assessed ... using the annual or ... pro rata annual earnings period". A reappointed director does
  not go back to paying on account. This is a reading of paragraphs 7 and 34 together. CA44 does not
  address a reappointment under the alternative arrangement directly.
- **A directorship that ended in an earlier tax year, followed by a reappointment in this one, gives
  a pro-rata period from the reappointment** (paragraph 27's third case).
- **The refusal of a dropped director flag part-way through a year (ADR-0634) still applies**, now
  over the list.

### 2. Earnings for a former directorship in a later tax year are refused by name

CA44's rule for the NICs is clear. This payroll still does not calculate it, for two reasons:

- **A pay line cannot say which directorship it is for.** The contract's `PayLineInput` has no such
  field, and a pay component's code is the only thing a line carries.
- **The FPS has no shape for it.** A payslip here carries one NIC calculation. The RTI FPS reports one
  set of NI figures per letter: earnings at the LEL, LEL to PT, PT to UEL, and contributions to date.
  CA44 asks for two separate calculations on two different earnings periods. HMRC's FPS guidance does
  not say how two such calculations are reported on one record. Adding two calculations' band figures
  under one letter would be a guess in a statutory filing.

A wrong NIC figure, or a wrong FPS, is worse than a refusal. So:

- **The GB module reserves the pay line code `former_directorship_earnings`**
  (`GB_FORMER_DIRECTORSHIP_EARNINGS_CODE`). It is how an officer says "these earnings are for a
  directorship".
- **A payment carrying such a line is refused `former_directorship_earnings_unsupported`** when the
  earnings may be for a directorship that ended before the year. That is when no directorship reaches
  the year and has begun by the pay date, or when any recorded directorship ended before the year.
  The second case is refused because the line cannot say which directorship it is for.
- **The same code on a directorship that ended within the year is ordinary director pay**, added to
  the director's earnings period, as paragraph 34 requires.
- **Using the code for someone with no recorded directorship is refused `facts_invalid`.**
- **A payment to someone whose directorship ended before the year now says so.** The existing warning
  ("paid as an ordinary employee") now names paragraph 35 and the code, so earnings for that
  directorship are refused rather than silently added to ordinary pay.

`former_directorship_earnings_unsupported` is a new `PAYROLL_REFUSAL_CODES` member. It is in the
workspace refusal rule's payroll list and has English and Arabic entries in the console's refusal
catalog.

### 3. Converting single-form opening figures, and a warning for a re-hire

**The conversion is a route.** `POST /v1/payroll/profiles/{id}/opening-year-to-date/per-employment`
(`payroll.profiles.opening_per_employment`) works out the per-employment form and writes it through
the profile's own update handler. That handler is resolved at request time, so it is the handler as
the deployment decorated it, run with the caller's principal. So the write runs every guard, the
write mask and the write audit row (ADR-0428), as an ordinary edit would, and carries the
`updated_at` it read as `expectedUpdatedAt`, so a concurrent edit is a 409.

- **What it writes:** one entry for the profile's current hire date, carrying the same figures, and
  optionally `payrollId`, the ID the employment was last reported under before the figures were
  entered (body `{"payrollId": "..."}`). The single form means "the opening figures of the current
  employment", so the entry for the current hire date reads the same.
- **It refuses rather than converts where the two forms would read differently:**
  `payroll_opening_conversion_ambiguous` (409) when a payslip of an earlier employment in that tax
  year is posted here. The single form is not read in that case, and an entry for the current hire
  date would start being read. The single form cannot say whose the figures are, so the officer
  enters them per employment by hand.
- **Its other refusals:**
  - `payroll_opening_already_per_employment` (409).
  - `payroll_opening_absent` (409).
  - `payroll_opening_single_set` (422), for a country whose figures run through the year.
  - `payroll_opening_hire_date_missing` (422).
  - `payroll_profile_needs_full_read` (403). A caller who may not read the profile's classified
    fields cannot convert them. That is also what makes it safe that the route's response, the
    updated profile, is not redacted by an entity redaction spec.
  - `not_found` (404), for a profile the caller may not read.
  - `payroll_read_ceiling`.
  - `payroll_profile_update_unavailable` (503), if the deployment serves no profile update.

**The warning is a calculation warning.** When a re-hire's earlier employment is posted here and the
profile still has the single form for that tax year, the payslip carries
`SINGLE_FORM_OPENING_NOT_READ_WARNING`: the single form is not read for this employment, and the
officer should give the figures per employment if they belong to it. This follows the existing
pattern: payslip warnings are stored with the payslip and shown with it. A boot survey would need
to read every profile's payslips.

### 4. An early reassessment recorded for its year, keeping the agreed method

The GB facts gain `directorEarlyReassessment`, a tax-year label such as `2026-27`. It is allowed
only with `directorNicMethod: "alternative"`.

- **In the year it names**, the next payment and every payment after it use the annual (or pro-rata
  annual) earnings period. Those are exactly the figures switching to `standard` gave.
- **In any later year the field is inert.** The method is still `alternative`, so the director pays on
  account again, as they agreed, unless the officer changes it.
- **A label after the payment's own tax year is refused**, because an early reassessment is recorded
  in the year it is made.
- `gbDirectorNicMethodFor(facts, taxYear)` is the one reading of the pair.

The old expression (switching to `standard`) still works and gives the same figures. A director
whose year-to-date shows the alternative arrangement, and whose facts now say `standard`, gets a
warning: it names the next-year consequence and the new field.

### 5. The lint errors

- `mainSpan`, `aboveUelSpan` and `stSpan` are declared without an initial value. They are assigned on
  both branches.
- `directorEarningsBefore` is a block-local constant where it is read.

The existing 433 payroll tests passed unchanged with only this fix applied. Those tests include
CA44's worked examples, HMRC's PAYE examples and the NIC letter tests. So no figure moved.

## Alternatives considered

- **Calculate paragraph 35's separate NICs with a second calculation inside the GB module.**
  - **Pros:** CA44's NIC rule is clear and testable.
  - **Cons:**
    - It needs a field saying which earnings are for the directorship.
    - It needs year-to-date figures for a second calculation.
    - The FPS figures for two calculations on one record are not something HMRC documents.
  - **Why not:** a correct NIC figure reported in an FPS of a guessed shape is still a wrong filing.
    It is refused by name until HMRC's reporting is settled.
- **Several `directorSince`/`directorUntil` pairs as numbered fields.**
  - **Pros:** no array.
  - **Cons:** an arbitrary limit spelled into field names, and ordering that cannot be checked as one
    list.
  - **Why not:** a list with an order rule is clearer.
- **Keep the early reassessment as the switch to `standard`, and copy `alternative` forward at the
  turn of the year.**
  - **Cons:** nothing in payroll runs at the turn of the year, and rewriting a profile's facts on a
    schedule is a write nobody asked for.
  - **Why not:** a fact naming the year it applies to needs no writer.
- **Convert opening figures with an operate-server maintenance subcommand.**
  - **Pros:** it could sweep every profile.
  - **Cons:** a second write path for one profile's field, and it would need its own audit and its own
    guards.
  - **Why not:** a route through the profile's own update handler gets both for nothing, and an
    officer converts one profile at a time when they meet the warning.
- **Make the profile guard refuse the single form for a re-hire.**
  - **Cons:** the guard cannot see payslips cheaply, and refusing would block unrelated edits to the
    profile.
  - **Why not:** a warning where the figures are actually ignored is the honest signal.

## Consequences

- **Positive:**
  - A reappointed director's year is worked out on the earnings period CA44 says.
  - Earnings for a directorship that ended before the year can no longer be silently added to ordinary
    pay by an officer who marks them.
  - A re-hire's ignored opening figures are named on the payslip, and a meaning-preserving conversion
    exists.
  - An early reassessment no longer moves the next tax year to the standard method.
- **Negative:**
  - Earnings for a former directorship that are entered under an ordinary code are still added to
    ordinary pay. Only the warning points at the code.
  - A payment marked with the code is refused even when it is really for an in-year directorship, if
    the person also has a directorship that ended before the year. The line cannot say which.
  - The warning for a director whose facts went back to `standard` repeats on every payment in that
    year.
- **Neutral:**
  - Two optional GB facts.
  - One reserved pay line code.
  - One payroll refusal code.
  - One route with seven named refusals, all in the console catalog.
  - No catalog table, no policy, no migration.
- **Reversibility:** every fact is optional. Removing `directorships` returns to the two dates.
  Removing the route leaves profiles as they were written.

## Implementation notes

- `packages/payroll/src/jurisdictions/gb-director.ts`: `DirectorshipSpan`, `directorshipYear`.
- `packages/payroll/src/jurisdictions/gb.ts`:
  - `directorships`, `directorEarlyReassessment` and their refinements;
  - `gbDirectorshipSpans`, `gbDirectorNicMethodFor`;
  - `GB_FORMER_DIRECTORSHIP_EARNINGS_CODE` and the refusal;
  - the lint fix.
- `packages/payroll/src/contract.ts`: `former_directorship_earnings_unsupported`.
- `packages/operate-runtime/src/payroll.ts`:
  - `openingYearToDatePerEmploymentFrom`, `earlierEmploymentPostedHere`;
  - `SINGLE_FORM_OPENING_NOT_READ_WARNING`;
  - `yearToDateFor` returns notes the calculation adds to the payslip's warnings.
- `packages/operate-runtime/src/payroll-handler.ts`: `buildOpeningPerEmploymentHandler`.
- `packages/operate-runtime/src/compile.ts`: the route, registered when payroll is wired, and in
  `manifestDerivedOperationIds`.
- `apps/operate-web/lib/refusal-catalog.ts` and `refusal-catalog-ar.ts`: eight entries each.
- `packages/testing/src/strategy/refusal-codes.ts`: the payroll refusal list.

## Verification

- **Unit tests** (`gb-director-follow-ups.test.ts`, 17). HMRC publishes no worked example for these
  cases, so the expected figures follow CA44's rules on paragraph 7's Mr Armstrong (£1,615 a month,
  category A). Each year ends on CA44's own annual figures, £544.80 and £2,157.00.
  - **Reappointed under the standard method:** every payment equals a director throughout.
  - **A pro-rata period from the first appointment:** every payment equals a single `directorSince`
    on the first appointment, with 49 weeks from tax week 4, differs from one on the reappointment,
    and reports `taxWeekOfAppointment` 4.
  - **Reappointed under the alternative arrangement:** on account in months 1 and 2 (£45.36,
    £179.70), reassessed in month 3 at −£90.72 and −£359.40, annual after it, `AL` all year, and the
    same when the second directorship also ends in the year.
  - **Reappointment in a later year:** a pro-rata period from it.
  - **Validation:** the two-date form read as one span, and the list's order, overlap and size rules.
  - **The dropped-history refusal over the list.**
  - **Paragraph 35:** refused with no in-year directorship and with a pre-year one; the code refused
    with no directorship; accepted under paragraph 34, where it equals an ordinary bonus; the warning
    names the code.
  - **Early reassessment:** figure for figure (lines and year-to-date) the same as switching to
    `standard`, `AL` all year, only the switch warned. A `2025-26` label in 2026-27 pays on account
    exactly as plain `alternative` does, the following-year behaviour. A future label is refused.
    `gbDirectorNicMethodFor` is checked for both years.
- **Mutation checks**, each reverted by reversing the edit:
  - taking the earnings period from the last appointment: 4 failing tests;
  - dropping the early-reassessment clause: 1;
  - disabling the paragraph 35 refusal: 2;
  - reading only the last directorship end: 1;
  - in operate-runtime, disabling the ambiguity refusal: 1, and dropping the warning: 1.
- **Through the compiled server** (`operate-runtime` payroll tests, 4 new):
  - a conversion through the audited profile update, whose recalculation reads the same year to date
    and filing facts;
  - a conversion naming an old payroll ID, reported then as `payrollIdChangedFrom`;
  - the re-hire refused as ambiguous, with its calculation carrying the warning;
  - the other refusals, and no warning while the single form is read.
- **Tests:**
  - payroll: 450.
  - operate-runtime: 2,629.
  - testing: 840.
  - operate-web: 5,967.
  - operate-server: 9,481.
  - Typecheck is clean in each.
  - `eslint` reports nothing in `packages/payroll/src`.
- **Live, on Postgres 16**, in compose order: `crossengin apply` (1,175 statements), `app-role.sql`,
  `eraser-role.sql`, `document-indexes --pack erp-core` (74 of 74). The API ran as the confined
  `crossengin_app` role with the shipped compose command and `--store pg`, on api-key credentials
  naming two people with active memberships.
  - The route is listed in `/v1/meta/openapi`.
  - A GB profile with single-form opening figures was calculated for September. The conversion
    answered 200 with one entry for hire date 2024-01-15. The same run recalculated gave a byte-equal
    year to date and filing facts.
  - The write left a `payrollProfile.update` row in `meta.audit_log` (unanchored, as no chain key was
    set).
  - A second conversion answered 409 `payroll_opening_already_per_employment`. An `erp_viewer` got
    404. A body with an unknown key got 400.
  - **The re-hire.** A second profile was paid in April. That payslip's status was set to `posted` by
    SQL as a fixture, because posting needs a chart of accounts this check did not set up. The profile
    was then re-hired in September with the single form. The conversion answered 409
    `payroll_opening_conversion_ambiguous`. The September payslip was calculated as a re-hire and
    carried the warning.
  - The cluster was deleted afterwards.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| How does HMRC want two separate NIC calculations (paragraph 35's directorship earnings and the employee's own pay) reported on one FPS record? Until it says, such a payment is refused. Ask HMRC. | Payroll owner | 2027-03-31 |
| A reappointed director under the alternative arrangement stays on the annual basis for the rest of the year after the first directorship ends (paragraphs 7 and 34 read together). CA44 does not address the case directly. Confirm with HMRC. | Payroll owner | 2027-03-31 |
| A pay line cannot say which directorship it is for. A contract field naming it would let paragraph 34 earnings sit beside a pre-year directorship without a refusal. | Payroll owner | _open_ |
| Earnings for a former directorship entered under an ordinary code are still added to ordinary pay; only the warning names the reserved code. | Payroll owner | _open_ |
| The console has no button for the conversion route; an officer calls it from the API, or edits the per-employment form by hand. | Product owner | _open_ |
| `DirectorsNIC` on payments after a directorship ends, carried from ADR-0634. | Payroll owner | 2027-03-31 |

## References

- HMRC CA44, National Insurance for company directors, 2026 to 2027, paragraphs 7, 8, 22 to 27, 33
  to 35.
- ADR-0606, ADR-0625, ADR-0626, ADR-0634.
