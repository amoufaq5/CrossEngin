# ADR-0525: A company's band moves up at once, and an approved sign-up starts a trial

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0524, ADR-0464, ADR-0465, ADR-0500, ADR-0526 |

## Context

With every module line recorded (ADR-0524) the ERP knows a company's band; nothing counted the
company's users against it, nothing moved the line when the company grew, and a sign-up approved
under ADR-0464 had no subscription at all, so under the Stripe gate a new workspace answered 402 on
every entity request until someone created one by hand.

The accepted rules: each module counts its own users; an ERP user is an **active** membership
(invited, suspended and revoked do not count, and neither do ERP agents or the CRM's connection
agent); over a band, move up at once with proration and tell the administrators; under a band, the
move takes effect at renewal; a membership is never refused for billing reasons; a trial is 30 days,
needs no card, and covers up to 10 users per module.

## Decision

All of it is behind `--module-billing` over a Postgres store, wired in one place
(`module-billing-wiring.ts`) so `node.ts` holds one call.

**Counting and moving** (`BandReconciler` in `module-billing.ts`). The count is
`SELECT count(*) … user_tenant_membership WHERE status = 'active'` under the tenant's context, so
agents (a separate table) are never counted. It runs when a membership turns active — the platform
users route's provision, grant and transition handlers call `onMembershipActivated` — and hourly and
at boot for every active tenant. Concurrent runs for one company coalesce into one more pass, so an
eleventh membership activated during a pass is still counted. For each ERP-counted line (ERP Core,
and the industry pack, which counts the same users):

- **over the cap, subscription `active`**: the item's price is changed to the right band's
  (`proration_behavior=always_invoice`, so the difference is invoiced now — on an annual line
  `create_prorations` would leave it a year), with an idempotency key per item and target band; the
  subscription is read back and its snapshot written, so the next count is against the new band; the
  administrators get one in-app notice per band reached, through ADR-0500's ledger (template
  `automation.billing_band`, audience `tenant_admins`, idempotency key per item, event and band);
- **over the cap, `trialing`**: not moved (no card); the administrators are told the trial is over
  its cap and the line moves at conversion;
- **over 200 users**: not moved; the administrators are told to ask for a quoted plan;
- **over the cap, lapsed**: not moved — a lapsed company owes money first;
- **under the band**: waits for renewal, and is applied in the last day before it with
  `proration_behavior=none`, so it changes only the next period;
- **a quoted line**: never moved — the quote decides.

Without a Stripe API key nothing is called and every move is logged as `move_up_not_configured`.
Every line's outcome is reported, the ones an operator must act on (`price_missing`,
`move_up_failed`, `needs_quote`, …) at warning. A membership is never refused: the reconciler runs
after the membership write and cannot fail it.

**The trial** (`TrialStarter`). The access-request approval calls `startTrial` after the starter
chart; it records a row in the new platform-wide table `meta.billing_trial_starts` (keyed by the
ERP tenant id, holding no personal data — the contact is a user id), then creates a Stripe customer
(metadata `erp_tenant_id`, idempotency key per tenant) and a 30-day trial subscription with the ERP
Core 10-user monthly line and the AI metered line, `trial_settings.end_behavior.
missing_payment_method=cancel`, metadata `tenant_id` and `erp_tenant_id` (idempotency key per
tenant), and writes the trialing snapshot without waiting for the webhook. **It never throws and
never fails the approval**: if Stripe cannot be reached the row stays `pending` (or
`customer_created` once the customer exists) with its error and a next attempt, retried every minute
with backoff from one minute doubling to an hour; a retry searches for the customer an earlier
attempt may have created before creating one. The 201 carries `trial: {outcome, …}`, and the
`[billing]` boot line counts companies still waiting.

**The page.** `GET /v1/meta/billing` answers the caller's own company: each module line with its
band, cap, interval and renewal, the active ERP user count against it, the status, the access the
grace leaves (`full`/`read_only`/`blocked`), the trial's end, the month's AI use against the
allowance and the trial step if it has not started. It is registered only under
`--module-billing`, ungated by the subscription so a lapsed company can still see why, and its one
refusal (503 `billing_unavailable`) is declared in the API description and the console's refusal
catalog. `/admin/billing` renders it above the existing plan card and keeps the billing-portal link.

## Consequences

- An approved company can use the ERP at once under the Stripe gate, and a company that grows is
  billed for it the moment it grows, without anyone watching.
- The industry pack moves with ERP Core, because both count the same users.
- A move made in Stripe's dashboard reaches the ERP through the webhook, and the next count is
  against it.

## Verified live

PG 16, the API as `crossengin_app`, a local Stripe stand-in:

- eleven memberships provisioned one by one in a company on ERP Core u10: the eleventh moved the
  item to `crossengin_erp_core_u25_month` with `proration_behavior=always_invoice`, the CRM line
  (users counted elsewhere) was not touched, exactly one notice
  `moved_up:erp_core:u10:u25:11` was recorded, and the stored line read `u25`; a twelfth moved nothing;
- an approved access request answered 201 with `trial.outcome: started`; the stand-in held one
  customer and one `trialing` subscription carrying the ERP Core u10 line and the AI line, 30 days,
  cancelled without a payment method; the trial row read `started` and a trialing snapshot existed
  before any webhook;
- with the stand-in dropping every connection, a second approval still answered 201 with
  `trial.outcome: pending` (`fetch failed`) and a `pending 1` row; once it answered again the
  minute retry started the trial, and the stand-in held exactly one customer and one subscription
  for that company.

## Open questions

1. A trialing company over its 10-user cap is told and not moved; whether conversion should land on
   the band it has grown into (today it converts at u10 and moves at the next count) is a pricing
   decision.
2. A downgrade made in the last day before renewal is a small race with Stripe's own renewal; one
   that lands after renewal is charged a period at the higher band, refunded by hand.
3. The trial needs the contact's email; an approval attaching an existing user reads that user's
   address.
4. Nothing sweeps `meta.billing_trial_starts` rows for tenants later deleted.
