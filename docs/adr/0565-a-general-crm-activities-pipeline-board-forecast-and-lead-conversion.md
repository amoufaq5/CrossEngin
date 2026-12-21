# ADR-0565: A general CRM: activities, a pipeline board, a forecast and lead conversion

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-21 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _pending_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0500 (automation notices), ADR-0511 (unit of work), ADR-0495 (refusal catalog), ADR-0532 (Arabic console), ADR-0546 (slugs) |

## Context

ERP Core has had leads, opportunities, quotes, accounts and contacts since Phase 2, served as plain
CRUD lists. What a sales team does every day was missing: there was nowhere to log a call or set a
follow-up, no view of the pipeline by stage, no forecast, and turning a qualified lead into a
customer meant creating three records by hand and remembering to mark the lead converted. Two facts
measured before designing shaped the answers:

- **The sales roles could not read or create a customer account or contact.** `sales_manager` and
  `sales_rep` held Lead/Opportunity/Quote grants and nothing on `Account` or `Contact`, so a
  conversion run as a sales rep was refused at its first step (403 on `account.create`).
- **The dispatcher returns bodies unredacted** (`OperationDispatcher` runs the decorated handlers,
  not the gateway's response stage), so anything a route copies from one record into another, or
  adds up, must check the caller's field read grants itself.

## Decision

1. **Activities.** ERP Core gains `Activity` (`entities-crm.ts`): kind (`call`, `meeting`, `email`,
   `task`, `note`), subject, notes, `due_at`, outcome, `owner_user_id` and optional links to a lead,
   opportunity, account, contact and quote (each `set_null` on delete). A lifecycle `open → done |
   cancelled`, with `reopen`. Granted to the sales readers and writers. The owner is a **sign-in user
   id** (`uuid`), not an `Employee`, because `Employee` carries no link to a person who signs in and
   the reminder has to reach somebody's inbox; with no owner the creator is used.
2. **A due-activity reminder.** `erp-core-activity-due-reminder` (hourly at :23) sends the owner one
   ADR-0500 in-app notice per activity when it falls due today and one when it is overdue, keyed on
   the activity and its due instant, so a rescheduled activity is reminded again and a re-run sends
   nothing. The shipped compose grants `sales_manager` and `sales_rep` the inbox, fenced by a
   deployment test, because a notice in an inbox its reader may not open is read by no one.
3. **Boards.** The manifest's `kanban` view kind is now served: `UiEntitySchema.boards` carries every
   kanban view whose state field is the entity's lifecycle state field, with its columns in order and
   the transitions it allows (a view naming an undeclared transition or another field is skipped). The
   console renders `/e/<slug>/board`: columns are states, cards show the view's card fields, and a
   card can be dragged, or moved with a select, only to a column a single transition the viewer's
   roles may fire reaches. The move runs the ordinary transition, so every guard applies; a refusal is
   shown through the refusal catalog. ERP Core declares `opportunity.pipeline` (stage) and
   `lead.board` (status, without `convert`, which needs the conversion form) and an Activity list view.
4. **Lead conversion.** `POST /v1/crm/leads/{id}/convert` creates or links the account, a contact and
   an opportunity, records the three links on the lead and fires `convert`, **as the caller** through
   the gateway's own handlers, inside one ADR-0511 unit of work: any refusal rolls back everything and
   is answered as that step's own status and code, naming the step. Only a qualified, unconverted lead
   converts. Lead fields are copied only when the caller may read them; the estimated value is not
   copied into the opportunity amount (a lead's guess is not a deal's amount).
5. **Forecast.** `GET /v1/crm/forecast?from=&to=&owner=` weights each open opportunity's amount by
   its probability, or by its stage's default when it carries none (prospecting 10, qualification
   25, proposal 50, negotiation 75; `probability_pct` 0 is "none", since that is its declared
   default), and reports won separately and lost not at all. **Amounts are summed per currency and
   never converted**: a single figure would need a rate date and a functional currency decision the
   report has no business making, and a converted forecast is wrong the day rates move. It is refused
   (403) to a caller who may not read `Opportunity.amount`.
6. **Sales roles get customers.** `Account` and `Contact` admit `sales_manager` and `sales_rep` to
   read and write, with contact-data field grants. This is a behaviour change on every deployment
   serving ERP Core.

## Alternatives considered

- **Owner as an `Employee` reference.** Consistent with `Lead.owner_id`, but an employee row names
  nobody who can sign in, so the reminder would have no inbox. Refused.
- **A three-request conversion in the browser.** The console already has generic create forms; three
  sequential creates plus a transition would leave a half-converted lead on any refusal. Refused for
  the unit of work.
- **A forecast in the functional currency.** Refused for the reason above; the console shows one row
  per currency.
- **A board per entity in code.** Refused: the `kanban` view kind was already in the manifest
  vocabulary and validated, served by nothing, so the board is generic and any pack or design can
  declare one.

## Consequences

- ERP Core serves one more collection, `/v1/activities`. Because ADR-0546 derives a deprecated
  alias whenever the old `name + s` spelling differs, `/v1/activitys` is also served as a deprecated
  alias although it was never a real path.
- Every pack inheriting ERP Core gains the entity, its three transitions, the job and the boards; the
  pharma pack's `field.outcome` and `value.email` labels are now entity-scoped so they no longer
  shadow core's new generic keys.
- Several measured figures moved (event names 243 → 249 for core, OpenAPI filter parameters, required
  fields 149 → 150, the record-query prompt's test bound raised from 16,000 to 20,000 characters);
  each test carries the reason.

## Implementation notes

Verified live on PostgreSQL 16 as `crossengin_app` (catalog applied, `app-role.sql`, the
`document-indexes` one-shot, then the API with the shipped compose command on `--store pg`), with an
`erp_admin`, a `sales_rep` and an `erp_viewer` provisioned by `deploy/onboard-tenant.sh`:

- conversion refused while `new` (409 `crm_lead_not_qualified`); `convert` from `working` 409
  `invalid_transition`; a viewer refused 403 at "the account" step; a sales rep's conversion 201,
  creating account, contact and opportunity and the lead reading `converted` with its three links;
  a second conversion 409 `crm_lead_already_converted`; conversion into an existing account with no
  opportunity 201;
- **rollback**: conversions refused at the contact step (after the account was written) and at the
  opportunity step (after account and contact were written) left the account, contact and
  opportunity counts unchanged and the lead `qualified`;
- board moves through the API: `advance_to_qualification` 200, `win` from qualification 409, a viewer
  403; forecast EUR 1200 at 40% → 480 and USD 5000 at the qualification default → 1250, month filter,
  `crm_forecast_invalid` 400, viewer 403 `crm_forecast_amount_not_readable`;
- activities created, completed (a second `complete` 409), listed by account;
- the scheduled reminder ran twice: the first run raised 2 notices (one overdue, high priority; one due
  today), the second raised none; both appeared in the rep's Notifications page linking to the
  activity;
- in headless Chromium: the opportunity board, a select move and a drag move, a drag of a stale card
  refused with the catalog's sentence, the forecast page, the account page's timeline, logging an
  activity from a lead page, the Convert panel, and the lead board in Arabic, right to left.

## Open questions

- Notice texts are English, as every automation notice's are.
- The board loads at most 600 records and says so; a larger pipeline needs server-side grouping.
- The forecast's stage defaults are constants; a tenant setting would let a company use its own.
- A tenant's own design can declare a `kanban` view and be served, but the designer is not taught the
  view kind.
- The deprecated `/v1/activitys` alias, which ADR-0546's derivation adds for a collection that never
  had that spelling.
- The forecast "unassigned" group: a converted opportunity inherits the lead's `owner_id` (an
  `Employee`), which leads rarely carry, so most land there.

## References

- `packages/pack-erp-core/src/entities-crm.ts`, `views.ts`, `workflows-ext.ts`, `jobs-ext.ts`
- `packages/operate-runtime/src/ui-schema.ts` (`boards`)
- `apps/operate-server/src/crm-routes.ts`, `erp-job-handlers.ts`, `automation-notices.ts`
- `apps/operate-web/app/e/[slug]/board/page.tsx`, `app/reports/forecast/page.tsx`,
  `components/ActivityTimeline.tsx`, `components/ConvertLeadPanel.tsx`, `lib/crm.ts`
