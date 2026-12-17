# ADR-0524: The ERP reads every module line from Stripe, and a lapsed subscription is read-only for 14 days

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0485, ADR-0464, ADR-0500, ADR-0525, ADR-0526 |

## Context

The owner accepted a subscription model: each company is billed per module (ERP Core, an industry
pack add-on, the Pharma CRM) and per user band within each module (1–10, 11–25, 26–50, 51–100,
101–200, over 200 quoted), monthly or annually at ten months' price, with one Stripe customer and
one Stripe subscription per company and one subscription item per module.

The ERP could not read that. The Stripe webhook (ADR-0485) recorded one `plan_id` per tenant — the
**first** item's price — plus a record cap and features, so a subscription with two module lines
was recorded as whichever line Stripe listed first, and no band, interval or quantity was kept.
The entitlement policy had no notion of a module at all.

Two smaller defects sat beside it. The webhook wrote whatever arrived, so an older event delivered
late overwrote a newer snapshot (Stripe does not guarantee order). And a lapsed subscription was
decided by status alone: `past_due` kept reads for ever and `canceled` refused reads at once,
neither of which is the accepted rule (read-only for 14 days from when access would otherwise stop,
then blocked).

## Decision

**A module catalog** (`packages/operate-runtime/src/module-catalog.ts`). `ModuleCatalog` describes
module × band × interval → price, user cap and AI allowance, the trial and the non-profit coupon,
built from a zod document (`ACCEPTED_MODULE_CATALOG_DOCUMENT` is the accepted price list). A Stripe
price is resolved to a module line by, in order, an explicit price-id map in the document, its
lookup key `crossengin_<module>_<band>_<month|year>`, or price metadata
(`crossengin_module`, `crossengin_band`, `crossengin_max_users`) — the third is how a quoted band,
written per company, names its module and cap. The price's own recurring interval is authoritative
over the lookup key's. A price none of these resolves is recorded as `unknown` and gates nothing.
`--plan-catalog` may carry a `modules` section; a catalog with only `plans` keeps working
unchanged, and one with neither is refused.

**Every line is recorded.** `meta.billing_subscriptions` gains `lines` (JSONB array of
`{itemId, priceId, lookupKey, kind, module, band, interval, quantity, maxUsers, currentPeriodEnd}`),
`lapsed_at`, `stripe_event_at` and `ai_byok`. The webhook resolves lines only under
`--module-billing` (otherwise it records them as `unknown`, so nothing changes for a deployment
that does not bill by module). A module line grants its module's features, merged with any plan or
metadata features.

**Out-of-order events are refused at the row.** The upsert carries
`WHERE stored.stripe_event_at IS NULL OR EXCLUDED.stripe_event_at IS NULL OR
EXCLUDED.stripe_event_at >= stored.stripe_event_at`, with the event's own `created` as the
instant, so a late older event leaves the newer snapshot standing and the store reports it was not
written. A read-back from the Stripe API (ADR-0525) uses the moment it was answered.

**The read-only grace.** `lapsed_at` is when access stopped being full: a cancellation's own
`ended_at` (else `canceled_at`), and for `past_due`/`unpaid` the event's instant. The store keeps
the **earliest** while the company stays lapsed (`LEAST`) and clears it when it is healthy again, so
a company that went past due and was then canceled is counted from the first. `evaluateEntitlement`
reads it: within 14 days (`LAPSED_READ_ONLY_GRACE_DAYS`) reads are allowed and writes refused
(`subscription_past_due`, or the new `subscription_lapsed_read_only` for canceled/unpaid); after,
both are refused `subscription_grace_expired`. A row with no `lapsed_at` keeps the previous rule, so
rows written before the upgrade are unchanged until their next event. A module-priced subscription
with no ERP Core line is refused `erp_module_not_subscribed`: the ERP is ERP Core.

## Consequences

- A company's modules, bands and caps are read from Stripe, which is the one record of what was
  sold. The CRM line is recorded beside the ERP lines and counted by the CRM (ADR-0525).
- **A behaviour change for Stripe-gated deployments**, with or without `--module-billing`: once the
  webhook records a lapse, `canceled` keeps reads for 14 days where it used to refuse them at once,
  and `past_due` is blocked after 14 days where it used to keep reads for ever. Said in
  `deploy/README.md` as an upgrade note and in the `[entitlement]` boot line.
- Four nullable columns and one defaulted boolean; `migrate` adds them, nothing is manual.

## Verified live

PG 16 on a throwaway cluster, the API as `crossengin_app` (`[pg] row-level security: role
crossengin_app is confined on all 120 policied table(s)`), `--store pg --module-billing
--stripe-entitlement-gate`, Stripe answered by a local stand-in:

- a signed `customer.subscription.created` carrying ERP Core u10 month, Pharma CRM u25 month and the
  AI metered line was applied, and `lines` held both module lines with band, interval and cap and the
  AI line as `ai_overage`; `GET /v1/meta/billing` named both modules;
- `past_due`: `GET /v1/accounts` 200, `POST /v1/accounts` 402 `subscription_past_due`, `lapsed_at`
  set;
- a second tenant canceled twenty days earlier: `GET /v1/accounts` 402 `subscription_grace_expired`,
  while `GET /v1/meta/billing` still answered with `access: blocked`;
- an older event delivered after the past-due one was answered 200 and left the row `past_due`.

## Open questions

1. Choosing a company's industry pack per company changes ADR-0368's rule that a tenant may extend
   only the manifest the deployment serves; out of scope here. *Since closed*: ADR-0523 built the
   per-company pack, and ADR-0527 has the industry-pack line switch it on and off.
2. The billing of the CRM itself (its own webhook reading its own line) is the CRM's increment.
3. Publishing the prices on the website is not done.
