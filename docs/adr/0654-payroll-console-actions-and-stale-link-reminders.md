# ADR-0654: Console buttons for a settlement's payment file and the opening conversion; stale sign-in link notices once per person, with reminders

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-29 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0644, ADR-0645, ADR-0653, ADR-0500, ADR-0495, ADR-0532 |

## Context

Four open questions from three payroll ADRs:

1. **ADR-0653**: an end-of-service settlement's salary transfer file
   (`GET /v1/payroll/end-of-service/{id}/payment-file`) had no button in the console. Payroll staff
   had to call the API.
2. **ADR-0644**: the opening year-to-date conversion
   (`POST /v1/payroll/profiles/{id}/opening-year-to-date/per-employment`) had no button either. An
   officer called the route or edited the per-employment JSON by hand.
3. **ADR-0645**: a stale payroll sign-in link was told twice to a person holding both
   `payroll_officer` and an administrator role. The scan recorded two dispatches, one with the
   `role_in_tenant` audience and one with `tenant_admins`, and each audience resolved to that person.
4. **ADR-0645**: a link that went stale and stayed stale with no record edited was told once and
   never again. The idempotency key was the profile plus a fingerprint of the sign-in and the two
   records' `updated_at`, so the hourly scan found the same key and recorded nothing.

## Decision

**1. A settlement's payment file is a button on the settlement.** The record page
(`/e/gratuity-settlements/{id}`) shows a "Salary transfer file" panel when the settlement is
`posted` or `paid`, the two states the server builds a file for. It has an optional value date (the
route's `?payDate`, today when empty) and a download button. The browser fetches the existing route
and saves the file under the name the server gives. Every other decision stays with the server: the
country (only SA and AE have a file), the employer facts, a settlement calculated before its facts
were kept, and the reader's grants. A refusal is shown through `RefusalNotice`, so the refusal
catalog's sentence and remedy appear (every code the route names was already catalogued in English and
Arabic, so no new entry was needed). The panel is not hidden by country, because the server's
`payroll_payment_file_not_supported` sentence tells a GB or Egyptian user why there is no file, which
is more useful than a missing button.

**2. The opening conversion is a button on the profile, behind a confirmation.** The record page
(`/e/payroll-profiles/{id}`) shows an "Opening year to date" panel for a GB profile whose opening
figures are in the single form (`{taxYear, figures}` and nothing else). GB is the only country whose
module keeps figures per employment, so the server would refuse every other with
`payroll_opening_single_set`. The single-form check is `isSingleFormOpening` in `lib/payroll.ts`. A
reader who may not see the field gets no panel, since the server would refuse them anyway
(`payroll_profile_needs_full_read`).

"Convert to per employment" opens a confirmation that says what will be written: one employment
beginning on the hire date, with the same figures, as the person's own recorded edit, not reversible
from here. It takes the optional payroll ID the route accepts (up to 35 characters). On success the
panel shows what changed, read back from the updated profile the route answers: the tax year and,
for each employment, its start date, how many figures it carries, and its payroll ID. Figure values
are not shown. If the reader cannot read the field back, the panel says the conversion happened and
that the figures are not shown. The panel stays on screen after the page reloads the profile (which
is no longer in the single form), so the result is not lost. A refusal goes through `RefusalNotice`.
Every code the route names was already catalogued, so no new entry was needed.

**3. A stale-link notice goes to each person once.** The scan no longer records one dispatch per
audience. `PayrollLinkScanPlan.recipients(tenantId)` answers the people. `node.ts` builds that answer
by resolving both audiences (`payroll_officer` holders and the tenant's administrators) through the
same recipient resolver the drain uses, and taking the union of their user ids. The scheduler
lowercases and de-duplicates the ids and drops any that are not a person's id. It then records one
`specific_user` dispatch per person, keyed
`automation.payroll_link_stale:user:<user>:<profile>:<fingerprint>`.

A link already told under ADR-0645's two per-audience keys counts as told. Those keys are read first
and the person-keyed notice is skipped when either exists. So an upgrade does not re-tell every link
that is currently stale. The cost: someone who gained one of the roles after that earlier notice gets
reminders but not a first notice.

**4. A link that stays stale is reminded weekly, exactly once per person per reminder.**
`PAYROLL_LINK_STALE_REMINDER_EVERY_MS` is seven days. On each hourly pass, the scheduler reads from
the ledger when each person's first notice was recorded, using the new
`PostgresNotificationStore.queuedAtFor`, which is one indexed read on `(tenant_id, idempotency_key)`.
It reads all of a link's keys in one query. The reminder number is
`n = floor((now − firstToldAt) / interval)`. When `n ≥ 1`, it records
`…:<fingerprint>:reminder:<n>`.

Because `n` is derived only from a stored instant, every replica computes the same key, and the
ledger's unique constraint makes the reminder happen once. This follows the same idempotency pattern
as every other automation notice. A gap (the server down for three weeks) sends one reminder (the
third), not three. Editing either record changes the fingerprint, so the next notice is a new first
notice and the reminders start again.

A reminder's correlation id adds the whole number of days (`<profile>:<standing>:<days>`). The inbox,
email copy and Arabic reading then say "Reminder: … still stale … for at least 14 days". Day counts
are refused outside 1–3660 and with leading zeros.

## Alternatives considered

- **Keep two audiences and let the drain de-duplicate across dispatches.**
  - **Why not:** the drain resolves one dispatch at a time and the ledger stores no text. De-duplicating
    across dispatches would need a second key nothing else uses. Resolving people at record time is
    what the unusual-entries scan and the subject-access sweep already do.
- **Anchor reminders on a time bucket (week of the year) instead of the first notice's stored time.**
  - **Why not:** the first notice and the current bucket's reminder would be recorded in the same
    pass, so every stale link would be told twice at once. Anchoring on `updated_at` fails the same
    way for a membership deactivated long after both records were last edited.
- **A CLI flag for the reminder interval.**
  - **Why not yet:** nothing asks for another interval. The constant is named and the plan takes it
    as a field, so a flag is a one-line change.
- **Hide the payment-file panel for countries without a file.**
  - **Why not:** the settlement does not carry its country (the profile does), and the server's
    named refusal explains the absence better than a missing button.

## Consequences

- A person holding both roles gets one notice per stale link. Every recipient is reminded weekly
  while the link stays stale and unedited.
- After upgrade, links already told under the per-audience keys are not told again. Their reminders
  count from that notice.
- Someone who loses both roles stops getting reminders. Someone who gains one gets the first notice on
  the next pass (unless the link predates the upgrade, see above).
- Each pass with stale links costs one extra indexed read per link, only in a tenant that has stale
  links.
- The console offers two actions the server already served. No new route, refusal code or table.

## Implementation notes

- Console: `apps/operate-web/components/PayrollRecordPanels.tsx` (`EndOfServicePaymentFilePanel`,
  `OpeningConversionPanel`), wired in `app/e/[slug]/[id]/page.tsx`. `lib/payroll.ts` gains
  `downloadEndOfServicePaymentFile`, `convertOpeningToPerEmployment`, `isSingleFormOpening`,
  `readOpeningPerEmployment`, and a shared download helper. Text is in both `payroll.ts` catalogs.
- Server: `automation-notices.ts` replaces `buildPayrollLinkStaleDispatches` with
  `buildPayrollLinkStaleDispatch` (one person, optional reminder), `payrollLinkStaleKeys`,
  `payrollLinkStaleReminderDue` and `payrollLinkStaleDays`. `PayrollLinkScanPlan` gains `recipients`,
  `toldAt` and `reminderEveryMs`. `notification-store.ts` gains `queuedAtFor`. The Arabic reading is
  in `builtin-notice-content.ts`, and `node.ts` wires the plan and updates the boot line.

## Verification

- Unit tests:
  - `apps/operate-web/lib/payroll.test.ts`: form checks, route URLs and bodies, named refusals
    explained by the catalog.
  - `automation-notices.test.ts`:
    - one notice per person, with the same person given twice and in mixed case;
    - no second notice within the hour;
    - the reminder at one week, recorded once across two schedulers sharing one ledger;
    - a new first notice after an edit;
    - legacy keys counted as told;
    - reminder arithmetic, including a three-week gap;
    - correlation ids refused.
  - `notification-store.test.ts`: `queuedAtFor` is tenant-scoped, runs in a transaction, and does
    nothing for an empty list.
  - `builtin-notice-content.test.ts`: the Arabic sample.
- Test suites and typecheck:
  - operate-web: tests and typecheck pass, including the i18n parity, Arabic and literal-scan tests.
  - operate-server: tests and typecheck pass.
  - packages/testing workspace rules pass.
- Live, against Postgres 16 set up in compose order (catalog applied, app and eraser roles,
  document indexes), with the API running as the confined `crossengin_app` role and the shipped
  compose command (`--store pg`). Real HTTP, real logins:
  - **Stale link, once per person.** One tenant had an officer holding `payroll_officer` with
    `erp_admin` as a secondary role, a second `erp_admin`, and an employee whose payroll profile named
    their sign-in. The stale-link route read 1 checked and 0 stale. Revoking the employee's membership
    made it 1 stale (`membership_inactive`).
    - On restart, the boot scan logged "2 notice(s) queued". The ledger held two `specific_user`
      dispatches, one per person. ADR-0645's code would have recorded the officer twice. Each
      person's inbox route showed the notice once.
  - **Reminders.** With both first notices' `queued_at` moved back eight days:
    - a restart recorded two reminders (correlation `…:membership_inactive:7`, key `…:reminder:1`),
      shown in each inbox as "Reminder: … still stale";
    - a second restart recorded nothing.
    - With the first notices moved back another week, two replicas started together on one database
      recorded exactly two `…:14` reminders between them. One replica logged them and the other's
      inserts were no-ops.
  - **Opening conversion.** On the GB profile with single-form opening figures:
    - `POST …/opening-year-to-date/per-employment` with `{"payrollId":"OLD-1"}` answered 200. The
      profile's figures moved to one employment under the hire date, carrying `OLD-1`, recorded as
      the officer's edit.
    - Repeating it answered 409 `payroll_opening_already_per_employment`.
    - An unknown profile answered 404.
  - **Settlement payment file.** On a Saudi settlement:
    - while it was a draft, the payment file answered 409 `payroll_end_of_service_not_payable`;
    - after it was calculated, approved by the second person and posted, the file downloaded (200)
      with `content-disposition: attachment; filename="EOS-…-PAYDEC26.txt"`, a WPS file of one entry
      paying the employee's account;
    - an impossible `payDate` answered 400.
  - The console panels were not driven in a browser. Building the Next app did not fit the disk
    available. They are covered by `lib/payroll.test.ts` (the exact routes, bodies and refusals they
    send and read), `tsc` over the app, and the i18n parity and literal-scan fences.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Should the reminder interval be a per-tenant setting or a CLI flag? It is a constant today. | Payroll owner | _open_ |
| A person who gained `payroll_officer` or an administrator role after a link was told under ADR-0645's per-audience keys gets that link's reminders but not a first notice. | Engineering | _open_ |
| The settlement panel cannot tell a GB or Egyptian settlement in advance (the country is on the profile), so it shows the server's refusal rather than hiding the button. | Product | _open_ |
| The console's payroll page has no list of settlements awaiting payment, so the panel is reached through the settlement record only. | Product | _open_ |

## References

- ADR-0644, ADR-0645, ADR-0653 (the open questions closed here); ADR-0500 (automation notices);
  ADR-0495 (refusal catalog); ADR-0532 (Arabic console).
