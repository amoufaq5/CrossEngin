# ADR-0527: The industry-pack line on a company's subscription switches its pack on and off, and the ERP shares the CRM's subscription

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-17 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _N/A_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0523 (industry pack per company), ADR-0524 (module lines from Stripe), ADR-0525 (band moves, the trial), ADR-0526 (Stripe catalog), ADR-0313 (record before writing); the Pharma CRM's ADR-0010 (branch `claude/crm-billing`, f4541f1) |

## Context

Two increments met here. ADR-0523 sells an industry pack per company and exposes a billing seam,
`industryPackService.assign(tenantId, pack, {source: "billing", …})` and `remove(…)`, which nothing
called. ADR-0524 records every line of a company's Stripe subscription, including an
`erp_industry_pack` line — but that line could not say **which** pack, because the add-on is priced
per band (`crossengin_erp_industry_pack_u10_month`), one price shared by every pack. So a company
could pay for the add-on and be served nothing, or be served a pack it had stopped paying for.

Measured before designing: the band reconciler (ADR-0525) moves a line by changing its price
(`POST /v1/subscription_items/{id}` with `price` and `proration_behavior`), which Stripe applies to the
same item; and `mapStripeSubscriptionItems` read a line's **price** metadata and not the line's own.

## Decision

### 1. The line names the pack in its own metadata

An `erp_industry_pack` line carries `crossengin_pack: <pack alias>` in its **subscription item**
metadata. Three alternatives were weighed:

- **A price per pack** (lookup key or price metadata naming the pack): six packs × five bands × two
  intervals is sixty more prices, the lookup key scheme and the band reconciler would have to carry
  the pack, and a change of pack would be a change of price that the band reconciler could move back.
- **Subscription metadata**: a second record beside the line, which can outlive it (a stale
  `crossengin_pack` on a subscription whose add-on line was removed) or name a pack while the line is
  absent — two facts to keep in step.
- **The line's own metadata** (chosen): the pack's name lives on the one record of the sale. It
  survives a band move, because the reconciler changes the item's price and Stripe keeps the item's
  metadata; a change of pack is one metadata update on the item; and removing the line removes the
  name with it. Nothing new has to exist in Stripe, so `stripe-catalog` is unchanged.

`StripeSubscriptionItem` gains `metadata` (the item's), `SubscriptionLine` gains an optional `pack`
(`industryPackNamedBy`: trimmed, null when absent, blank or over 100 characters), set only on an
`erp_industry_pack` line, and `SubscriptionLineSchema` refuses it on any other line. Stored rows
written before carry no `pack` and still read. The value is recorded as given; whether this
deployment sells it is the industry-pack service's question, which refuses an unknown or unsellable
pack by name.

### 2. The pack follows the stored snapshot, not the event

`IndustryPackBilling` (`apps/operate-server/src/industry-pack-billing.ts`) reconciles one company:
it reads the **stored** subscription row and the current assignment, decides (two pure functions,
`billedPackOf` and `planPackBillingAction`), and calls the service as `source: "billing"`, naming no
person. It runs after every applied webhook event — written or not — and on the hourly module-billing
pass (and at boot), one company at a time, coalescing a request that arrives mid-pass into one more
pass.

Reading the stored row is what makes it safe against Stripe's ordering. ADR-0524's store keeps the
newest event (`stripe_event_at`), so a late older event re-reads the newer answer and changes nothing,
a replayed event reads the same row and changes nothing, and two events reconciled in either order
converge. The hourly pass is what removes a pack when a cancellation's grace ends with no event to
say so, and what retries a change that was refused for a transient reason (a concurrent change, an
unrecordable change). The webhook does not wait for the reconcile: a relocation on `--store
pg-columns` can outlast Stripe's timeout, and the answer to Stripe is about the subscription row,
which is written first. Every outcome is reported and none is thrown.

What billing says:

| Stored subscription | Billing says |
|---|---|
| none, or not priced by module | nothing |
| an `erp_industry_pack` line naming P | P |
| no `erp_industry_pack` line | no pack |
| `canceled`, within its 14-day read-only grace (ADR-0524) | hold: change nothing |
| `canceled`, past its grace (or with no lapse instant, as the old rule had it) | no pack |
| a pack line naming nothing, or two naming different packs | unclear: change nothing, warn |

A `past_due` or `unpaid` subscription keeps its pack: only a cancellation ends the add-on, and the
entitlement gate already makes a lapsed company read-only.

### 3. An operator's assignment is the operator's (the decision this ADR records)

An assignment's `source` says who owns it. **Billing removes only what billing assigned.**

| Current pack | Billing names P | Billing says no pack |
|---|---|---|
| none, or removed | assign P | nothing |
| P, billing's, active | nothing | remove P |
| P, billing's, lapsed | reactivate P | remove P again (it detaches once the company's records are gone) |
| P, an operator's | **adopt**: an audited change of owner to billing | **keep**, and warn |
| Q ≠ P, billing's | remove Q; assign P only if Q detached | remove Q |
| Q ≠ P, an operator's | **keep**, and warn that an operator must remove Q | **keep**, and warn |

The reasoning: an operator's hand assignment is a deliberate act by a person — a pack given before
the line existed, a comp, a correction — and billing never undoes a person's decision. But when the
line names the very pack the operator gave, the company is now paying for it, and leaving it
operator-owned would mean its later removal from the subscription removed nothing: the company would
keep a pack it no longer pays for. So billing adopts it (`outcome: "adopted"`, recorded before it is
written like every change, nothing moved), and from then on the line governs it. The reverse is not
symmetric on purpose: an operator assigning a pack billing already holds changes nothing, because the
line still says what was sold. Each standing conflict is logged at warning once per change of state,
not every hour.

### 4. The ADR-0523 refusals apply unchanged

Billing calls the same service an operator does, so a pack that redefines an entity the company
holds records of (`industry_pack_replaces_held_records`), a PHI pack this deployment cannot encrypt
(`industry_pack_not_assignable`), a design extending another parent, and a removal that must lapse
rather than detach are all decided there. A replacement stops at the first step when the old pack is
retained read-only, and says so: the company is still served the old pack while it holds its records.

### 5. Wiring and the screen

The seam is built inside the `--industry-packs` block in `node.ts` when `--module-billing` is on, read
late (a cell) by the webhook and by `ModuleBillingScheduler`, which gained an optional `packs` hook.
A boot line says which half is missing when only one of the two flags is set. `GET /v1/meta/billing`
names the pack on the add-on line and `/admin/billing` says which pack the line switches on, or that it
names none, and that the add-on is counted on ERP Core's users so it moves band with it.

### 6. One customer and one subscription per company, whichever product starts it

The Pharma CRM bills its own `crm_pharma` line on the company's subscription (its ADR-0010). It
writes `crm_tenant_id`, `erp_tenant_id` and `tenant_id` on the customer and the subscription, and
every CRM tenant id **is** the ERP tenant id. Building that found two ERP defects, both fixed here:

- **The trial starter always created a subscription**, and searched for an existing customer by
  `erp_tenant_id` only, and only on a retry. A company whose CRM trial existed first would have
  ended with two customers and two subscriptions. Now, on every attempt and before creating anything,
  it looks the customer up by `erp_tenant_id`, then by `crm_tenant_id`; it then lists that customer's
  subscriptions and, if one is live (`trialing`, `active` or `past_due`) and names no **other**
  company under any of the three keys, it **adds** the ERP Core line (at the trial band) and the AI
  metered line to it rather than creating a second. The lines are added at the subscription's own
  interval — Stripe refuses mixing intervals — with no proration on a trialing or monthly one (free
  until that subscription's renewal; Stripe cannot trial one item of an existing subscription) and
  prorated now on an annual active one, the CRM's rule for its own line. A line already present is not
  added again and each add carries an idempotency key, so a retry after a lost answer adds nothing;
  only missing tenant keys are set on the subscription. The answer says `joined: true`.
- **The webhook attributed a subscription by `tenant_id` only.** It now reads `tenant_id`, then
  `erp_tenant_id`, then `crm_tenant_id` (`SUBSCRIPTION_TENANT_METADATA_KEYS`), and a subscription
  whose keys name **different** companies is not applied — answered 200 (a retry would meet the same
  metadata) and logged at warning — rather than guessed at, which is the CRM's rule too. A deployment
  that names its own key reads that key alone, as before.

## Consequences

- A company that buys the add-on is served the pack without an operator, and one that stops paying
  loses it (read-only while it holds records) without one.
- An operator still assigns packs by hand where no line exists; billing leaves those alone, and adopts
  them only by naming the same pack.
- Naming the pack is an item-metadata update, which Stripe's API supports; `deploy/README.md` gives
  the two `curl` forms. No command in this repository sets it.

## Verified live

PG 16 on a throwaway cluster (port 55485), the API as the confined `crossengin_app`
(`[pg] row-level security: role crossengin_app is confined on all 121 policied table(s)`, 175 on the
column store), an `erp-core` deployment with `--industry-packs --module-billing`, Stripe answered by a
local stand-in through `STRIPE_API_BASE_URL`, the catalog created by `stripe-catalog --apply`. The same
script on `--store pg` and `--store pg-columns`, 30 checks each, **0 failed on both**:

- A signed webhook with ERP Core and an industry-pack line whose item metadata names `erp-retail`:
  A's row became `erp-retail|active|billing|1` with one audit row, actor `system`; the stored line
  carried `pack: erp-retail`; A's `store_manager` listed `/v1/products` (404 before) and created a
  Product (on `pg-columns`, in A's own schema); `/v1/meta/billing` named the pack on the add-on line.
- The same event replayed: 200, revision unchanged, no second audit row.
- An event an hour older with no pack line: 200, the stored row kept its pack line, the pack and its
  revision unchanged.
- A newer event without the line: retail **lapsed** (A holds a Product), the Product read 200 and a
  Product write was `409 industry_pack_lapsed`; the line back reactivated it.
- A cancellation dated twenty days ago: lapsed again (canceled past grace).
- A line naming `erp-healthcare` with no column key: the subscription was recorded, no pack was
  assigned, and the log said `refused industry_pack_not_assignable` with the PHI fields and the remedy.
- An operator assigned education to C; a subscription with no pack line left it
  (`erp-education|active|operator`) and said so; a line naming education adopted it
  (`…|billing|2`); the line then going detached it, and `/v1/students` answered 404.
- A restart's boot pass changed no assignment and no revision.

The billing increments' earlier scenarios, re-run on the merged tree with their own harness: the
catalog (38 objects, a second run creating none), two module lines recorded, eleven memberships moving
ERP Core to u25 with one notice, past-due read-only, a twenty-day cancellation blocked, a late older
event not written, the trial started on approval and started by the retry after Stripe was dropped
(one customer, one subscription), the AI overage reported as 1,800 cents once, and the route absent
without `--module-billing` — all passing.

The CRM-first case (section 6): an approval answered 201 `pending` while Stripe dropped every
connection; the CRM's customer (metadata `crm_tenant_id`, `erp_tenant_id`) and trialing subscription
(the `crm_pharma` u10 line, all three tenant keys) were then put in the stand-in; when Stripe answered
again the retry recorded `started cus_crmfirst2 sub_crmfirst2`, the stand-in held **one** customer and
**one** subscription carrying `crm_pharma`, `erp_core` and the AI line (both added with
`proration_behavior=none`), and the ERP's snapshot recorded both module lines. An event naming the
company by `crm_tenant_id` alone was applied and recorded; one whose keys named two companies answered
`applied: false` and the server logged the warning. The first-attempt path (the CRM's customer already
there when approval runs) is covered by unit tests, because a company's tenant id is minted by the
approval itself.

Two harness defects were found and fixed on the way, neither in the product: the operator's api-key
named a person with no active membership in its tenant (refused `principal_disabled`, as ADR-0381
says it should be), and a test event dated to the whole second preceding the join's own read-back
(stamped to the millisecond) was, correctly, refused as older.

## Open questions

1. **No command sets `crossengin_pack`.** An operator uses Stripe's API (or Checkout/the dashboard
   where they expose item metadata); a `stripe-catalog`-style helper that sets it by tenant would be
   cheap.
2. **A replacement blocked by a lapsed old pack waits for the company's records to go**, then the
   hourly pass detaches it and assigns the new one in the same pass; until then nothing tells the
   company why its new pack has not arrived.
3. **`past_due` and `unpaid` never remove a pack**, however long they last; the entitlement gate
   blocks the company after its grace, so the pack is unreachable, but it is still assigned.
4. **An event for a company whose tenant is not active** reconciles on the webhook but not on the
   hourly pass, which visits active tenants only.
5. **The ERP and the CRM can still race.** If both start a trial for one company at the same moment,
   each may find no live subscription and create one; Stripe's customer search is also eventually
   consistent (about a minute). Neither product detects the second subscription afterwards.
