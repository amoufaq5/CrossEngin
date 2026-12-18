# ADR-0536: A catalog coupon can be limited to one product

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0524 (module billing), ADR-0526 (the Stripe catalog is code), ADR-0527 (the ERP shares the CRM's subscription) |

## Context

ADR-0526 made `operate-server stripe-catalog [--apply]` create the four products, 32 prices, the AI
meter and **one** coupon — the non-profit 30% — idempotently from the accepted `ModuleCatalog`. The
coupon path knew three terms: an id, a percentage and `duration: forever`. It could not express
two things a launch offer needs:

- **A product restriction.** The Pharma CRM's launch offer is the first month free on the CRM line
  only. Since ADR-0527 the ERP and the CRM share one subscription per company, so an unrestricted
  100% coupon would also zero that month's ERP Core, industry-pack and AI lines — a free ERP month
  nobody offered. Stripe's `applies_to.products` is the one mechanism that limits a coupon.
- **Metadata**, which the CRM's billing build reads to know which offer a subscription carries.

Two Stripe facts constrain the design. A coupon's terms (percentage, duration, products) are
**immutable** once created; only its name and metadata can change. And `applies_to` is an
expandable field: a plain retrieve answers without it, so comparing a stored coupon's restriction
needs `?expand[]=applies_to`.

## Decision

1. **The catalog declares coupons.** `CatalogCouponSchema` holds an id, a name (≤ 40), a
   percentage, a duration (`once` / `repeating` / `forever`, `durationInMonths` iff `repeating`),
   optional `appliesToModules`, and metadata (≤ 50 keys). The document's `coupons` default to `[]`;
   `ModuleCatalog.coupons` is the non-profit coupon followed by the document's, and the constructor
   refuses a duplicate id or a module the catalog does not declare.

2. **A restriction names modules, never Stripe product ids.** `couponProductIds(coupon)` maps each
   module to the product id the same catalog creates for it, so the coupon and the product cannot
   disagree about which product is meant, and `null` means unrestricted — kept distinct from `[]`
   rather than collapsed into it.

3. **The new coupon.** `crossengin_crm_pharma_first_month_free`: "Pharma CRM: first month free",
   100% off, `once`, limited to the `crm_pharma` product, metadata
   `{crossengin_module: crm_pharma, crossengin_offer: first_month_free}`.

4. **An existing coupon is compared and never changed.** `couponDifferences` reports a mismatch on
   the percentage, the duration and its months, the product set (as a set; unrestricted and a list
   are different answers), and every metadata key the catalog declares. The coupon's **name** and
   metadata keys the catalog does **not** declare are not compared: neither changes what a customer
   is charged, and an operator or the CRM may legitimately annotate a coupon. A mismatch is reported
   and left alone, the run exits non-zero, and the remedy printed is to delete the coupon, give the
   catalog's coupon a new id, or keep it deliberately — because Stripe cannot change the terms in
   place and deleting a live coupon is the operator's decision.

5. **The client carries the shape.** `retrieveCoupon` expands `applies_to`, `createCoupon` sends
   `applies_to[products][i]`, `duration_in_months` and `metadata[k]` only when given, with
   idempotency key `crossengin-coupon-<id>`.

## Alternatives

- **Update a mismatched coupon's metadata in place.** Refused: it would make the run mutate a
  customer-facing object it found, which no other arm of the command does, and a metadata-only fix
  is a one-line action in the dashboard once reported.
- **Name Stripe product ids in the catalog.** Refused for decision 2's reason.
- **Make the CRM line's first month free with a trial on that item.** Not expressible: a Stripe
  trial is per subscription, not per item, and the subscription already carries the ERP trial.

## Consequences

- An existing non-profit coupon created by ADR-0526 (no metadata, unrestricted) still reads
  `exists`: the catalog declares no metadata for it, so there is nothing to compare.
- `stripe-catalog` plans two coupons on a fresh account; `deploy/README.md`'s paragraph says so and
  states the mismatch rule.

## Verification

`module-catalog.test.ts` (27 tests: the coupon list, the duplicate-id and undeclared-module refusals,
the product mapping), `client.test.ts` in `billing-stripe` (64 tests: the expanded retrieve, the
form encoding of products and metadata, the idempotency key), and `stripe-catalog.test.ts` (18
tests: the plan detail `100% off, once, on crossengin_crm_pharma`, five mismatch arms, name and
extra metadata not compared, the legacy non-profit coupon reading `exists`). **Not verified against
Stripe or the ADR-0526 stand-in**: the coupon's request shape follows Stripe's documented form
encoding and is pinned by the client tests.

## Open questions

1. Whether a coupon should be redeemable only by a new customer (`first_time_transaction` is a
   promotion-code restriction, not a coupon term); today the CRM decides when to apply it.
2. An offer's end date (`redeem_by`) is not expressible in the catalog.

## For CLAUDE.md

**A catalog coupon can be limited to one product (ADR-0536).** `ModuleCatalog.coupons` is the
non-profit coupon plus the document's `coupons`, each with a duration (`once`/`repeating`/`forever`),
optional `appliesToModules` mapped to the catalog's own product ids, and metadata. The accepted
catalog adds `crossengin_crm_pharma_first_month_free` (100% off, once, the CRM product only),
because an unrestricted coupon on the shared ERP+CRM subscription would also zero the ERP lines.
`stripe-catalog` compares an existing coupon's percentage, duration, months, product set and
declared metadata keys, reports a difference and never changes it; name and undeclared metadata are
not compared.
