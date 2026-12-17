# ADR-0532: AI past the allowance is billed rather than stopped, and the Stripe catalog is code

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-16 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0530, ADR-0531, ADR-0450, ADR-0492 |

## Context

The accepted model includes AI up to an allowance set by the ERP Core band ($10 / $25 / $50 / $100 /
$200 a month); use beyond it is billed at cost plus 20% as a metered Stripe line and is **not**
stopped; a company that brings its own provider key gets no allowance and pays no AI charge. Until
now the only bound was `--ai-max-usd-per-month`, one figure for every company, past which a design
was refused — the opposite of the accepted rule.

The Stripe side — three products, the module × band × interval prices, the metered AI price, the
non-profit coupon — had to exist before any of ADR-0530 or ADR-0531 could resolve a price, and
creating sixty-odd objects by hand in a dashboard is how a price ends up with the wrong amount or a
missing lookup key.

## Decision

**Billed, with a hard ceiling.** `aiBillingTerms` derives a company's terms from its snapshot:

| Company | Allowance | Ceiling the AI budget enforces | Overage billed |
|---|---|---|---|
| ERP Core line, not trialing | by band (quoted: the largest) | allowance + `--ai-overage-ceiling-usd` | yes |
| ERP Core line, trialing | by band | the allowance | no (no card) |
| `crossengin_ai=byok` on the subscription | 0 | the deployment's `--ai-max-usd-per-month` | no |
| no ERP Core line, or no subscription | 0 | the deployment's `--ai-max-usd-per-month` | no |

The ceiling reaches the existing per-tenant budget (ADR-0450, shared with every assist feature,
ADR-0492) through a new optional `limitFor`, cached 30 seconds and forgotten when a webhook or a
band move changes the company. **`--ai-overage-ceiling-usd` defaults to 200** (0 to 100,000): it is
the safety stop, not a price — one runaway workspace (a loop, a stolen session) cannot run up an
unbounded bill before a person looks — and 200 is one month of the largest listed ERP Core
allowance, so a company's worst month past its allowance costs at most what its own allowance does
at the top band.

Hourly (and at boot), `AiOverageReporter` reads the month's cost from the shared ledger
(`meta.architect_tenant_cost`, which gains `overage_billed_cents`), computes
`floor((used − allowance) × 1.2)` in cents in integer arithmetic, and sends only the difference since
the last report to the Stripe Billing Meter `crossengin_ai_overage` (value in cents, payload
`stripe_customer_id`). The meter event's identifier is the month's new **total**, so a retry after
Stripe accepted a report this process did not hear back about is deduplicated by Stripe, and the
ledger only moves forward (`GREATEST`).

**The catalog is code.** `operate-server stripe-catalog [--apply] [--plan-catalog f] [--format]`
reads `STRIPE_API_KEY` (or `STRIPE_SECRET_KEY`; two that differ are refused) from the environment and
never from argv, and creates four products (`crossengin_<module>` and `crossengin_ai_overage`, ids
this command chooses), thirty prices by lookup key (annual at ten months), the meter and its two
metered prices (one cent per unit, monthly and yearly, so an annual subscription can carry the AI
line too), and the coupon `crossengin_nonprofit_30` (30% off, forever). Each object is read before it
is created, so a second run creates nothing. A price that exists with another amount is reported
and left alone, exit 1: a Stripe price's amount cannot be changed, and moving its lookup key to a
new price is a pricing decision for a person. Without `--apply` it reads and says what it would
create. Quoted bands are written per company and not created here. `STRIPE_API_BASE_URL` (https, or
http on loopback only) points it — and the serving binary's Stripe clients — at a Stripe-compatible
stand-in; it is the seam the live verification used.

## Consequences

- A company's AI keeps working past its allowance and is billed for it, up to a bound the operator
  chose; a trial stops at its allowance because there is no card to bill.
- The overage line is reported for any non-trial status, including a lapsed one, so use made before
  a lapse is still billed; Stripe invoices it only while a subscription carries the metered line.
- The meter is reported per calendar month (`YYYY-MM`, the ledger's key) while Stripe invoices per
  subscription period; for a period not aligned to the month, usage is invoiced in the period in
  which it was reported, which can be one invoice late.
- BYOK only zeroes the allowance and the charge. Per-company provider keys are not built, so such a
  company still uses the deployment's provider, bounded by the deployment's monthly figure.

## Verified live

PG 16, the API as `crossengin_app`, a local Stripe stand-in:

- `stripe-catalog` without `--apply` reported 38 objects to create and created none; with it, four
  products, 32 prices, one meter and one coupon; a second run reported 38 existing and created
  nothing; ERP Core u10 monthly is 14,900 cents and yearly 149,000;
- a company on ERP Core u25 ($25 allowance) with $40 spent this month: at boot one meter event of
  1,800 cents with identifier `crossengin-ai-overage-<tenant>-2026-12-1800`, the ledger recorded
  1,800, `GET /v1/meta/billing` answered `allowanceUsd: 25, ceilingUsd: 225, overageBilledUsd: 18`,
  and a restart sent nothing more;
- without `--module-billing`, `GET /v1/meta/billing` answered 404 and the boot line said
  `module billing: off`.

## Open questions

1. Per-company provider keys (the full BYOK) are not built.
2. Stripe Tax is the operator's decision; the catalog leaves each price's tax behaviour unset.
3. A pricing change means new prices and moving lookup keys, done by a person; the command reports
   mismatches and changes nothing.
