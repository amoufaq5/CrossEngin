# ADR-0658: Card payouts that follow refunds, failures, late charges and carried Adyen batches

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-29 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _self-review_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0507, ADR-0622, ADR-0630, ADR-0639, ADR-0649 |

## Context

ADR-0649 made a card payment wait in the gateway clearing account
(`finance.paymentGatewayClearingAccountCode`) until the payment-gateway sync records the payout that
carried it in `Payment.payout_reference`, which posts a `-BANK` entry moving the money from clearing
to cash. It left four questions open, each one a way for the ledger to disagree with the bank:

1. **A payout reported `paid` and later `failed` was never read again.** Stripe can report a payout
   `paid` and then `failed` days later, when the bank returns the money to the Stripe balance. The
   payout watermark had passed it, so its payments stayed marked paid out and cash read high.
2. **A refund or chargeback after a payout came out of cash at once.** The refund reversal mirrored
   the `-BANK` move, so cash dropped the day the refund was applied. The gateway does not take a
   refund from the bank: it takes it from its balance and pays the company that much less in a later
   payout. Until that payout, cash read low and clearing read high.
3. **A payout naming a charge the sync had not recorded passed the watermark.** The charge (whose
   invoice did not exist yet) was counted `payout_charge_not_recorded` and forgotten, so when it was
   recorded later it stayed in clearing for good.
4. **An Adyen batch with no `MerchantPayout` row stayed in clearing.** Adyen carries a batch's
   balance to the next batch when it is under the payout threshold, and the settlement report says
   which batch in a `Balancetransfer` row; ADR-0649 named such a batch and stopped.

## Decision

**A refund after the payout is the gateway's, so it is settled through clearing and leaves cash with
the payout that deducted it.** When a card payment that was paid out through clearing (its gateway
payout moves net to something) is refunded, its cash moves are left standing and only the settlement
is reversed — into the clearing account, which then reads negative: owed to the gateway. A new field,
`Payment.refund_payout_reference`, filled once on a refunded payment, records the payout that
deducted the refund; filling it posts a `-BANK-n` entry ("Gateway refund payout") moving the refunded
payment's clearing holding out of cash, between the same two accounts its own payout moved the money
(read from the ledger, not the settings). A part refund's replacement payment no longer copies the
charge's payout: it waits in clearing and leaves with the payout that deducted the refund, so the two
payouts together move exactly what the charge kept. A refund before any payout is netted, as before.
A refunded payment that was never paid out is unchanged.

**A payout that failed is undone, and the payout that pays it again marks it anew.** Payouts are read
from 14 days before the payout watermark (`STRIPE_PAYOUT_FAILURE_LOOKBACK_SECONDS`). One now `failed`
or `canceled` has `payout_reference` cleared on every completed payment naming it, and
`refund_payout_reference` on every refunded payment naming it — each a plain update through the
guarded system writer, so each leaves an audit row as the job's write, and the effect posts a
`-BANK-n` entry moving the money back to clearing. Clearing is idempotent: a payment naming another
payout, or none, is left. A later payout's `payout_failure` balance transaction names the failed
payout; its transactions are then traced as the later payout's. A completed payment's
`payout_reference` (and a refunded payment's `refund_payout_reference`) may now be **cleared** as well
as filled once while locked (`clearableWhileLocked`); changing one value to another in one write is
still refused, with "clear it first". A refunded payment's own `payout_reference` is not cleared (its
lock does not admit it): it is named `payout_failed_after_refund:<id>` for a person.

**A payout is traced from its balance transactions.** `GET /v1/balance_transactions?payout=…` with
`expand[]=data.source` is read as charges, refunds (`re_`/`pyr_` sources naming their charge), dispute
adjustments (`dp_` sources) and payout failures; anything else is counted. Deductions are traced
first: a refunded, paid-out payment of the charge whose refund payout is unknown gains
`refund_payout_reference`, and the charge's completed, not-yet-paid-out card payment (the replacement)
gains `payout_reference`. Then charges, as in ADR-0649, except that a charge whose earlier payout's
refund is still unaccounted for waits for that refund's payout.

**What cannot be acted on yet is kept and asked again.** A charge a payout names before the ERP
recorded it, and a refund or dispute a payout deducted before the ERP applied it, are kept on the
gateway connection (`meta.tenant_payment_gateways.payout_items_pending`, JSONB, per provider) and
resolved on every run before new payouts are traced. A payment recorded by the sync is marked in the
same run; one recorded by a person, on the next. At most 1000 are kept and none longer than 180 days;
expired and dropped items are counted in the run's output. A pending Stripe dispute deduction is
dropped once the dispute ledger says the dispute was won, because nothing in the ERP moved.

**An Adyen batch carried forward is traced through the batch whose payout received it.** The report's
optional `Modification Merchant Reference` column carries `Balancetransfer to batch N` /
`Balancetransfer from batch N` (Adyen's documented format); a `Balancetransfer` row is read into a
`balance_transfer` row only from that column, otherwise it is `other`. A batch with a payout row reads
each earlier batch named by a `from` row again (up to 10 batches back), and traces its deductions and
settled rows as paid out in this batch's payout. A carried batch that cannot be downloaded holds the
cursor before the paying batch (`AdyenCarriedBatchUnreadable`), and re-reading it is safe. Adyen
refunds and chargebacks after a batch's payout are deductions of the batch that carried them, exactly
as Stripe's.

The rule behind all four: **a payment's cash leaves clearing only with a payout the gateway reports,
and comes back when that payout is reported failed; nothing moves on the ERP's own guess of when the
gateway took the money.**

## Alternatives considered

- **Keep reversing the cash move on a refund, and post a second move when the deducting payout
  arrives.**
  - **Pros:** no new field.
  - **Cons:** cash still reads low from the refund to the payout, which is the defect; and a second
    move would need a marker on the payment anyway to stay idempotent.
  - **Why not:** it moves the symptom rather than the money.
- **Copy the charge's payout onto a part refund's replacement, as ADR-0649 did.**
  - **Cons:** with the refund now settled through clearing, the replacement's money would leave
    clearing twice — once with the charge's payout and once with the deduction.
  - **Why not:** the replacement's kept amount would reach cash twice.
- **A table of payout lines (one row per balance transaction).**
  - **Pros:** a full record of what each payout carried.
  - **Cons:** a new catalog table, an erasure decision and a writer for a fact Stripe and Adyen
    already hold; the ERP only needs the items it cannot act on yet.
  - **Why not:** the pending list on the connection row is enough, and is bounded.
- **Re-read every payout ever made instead of a look-back window.**
  - **Why not:** unbounded reads every 15 minutes; Stripe reports a failure within days.

## Consequences

- **Positive:** cash and clearing follow the bank for refunds, disputes, failed payouts, late charges
  and carried Adyen batches. Every posting balances (live: 20 of 20 entries balanced in both
  currencies). Every undo is an audited write of the job.
- **Negative:** clearing reads negative between a refund and the payout that deducted it, which is
  correct but new. A refund recorded by a person on a paid-out card payment stays in clearing until a
  person sets `refund_payout_reference`. The failure look-back re-lists the balance transactions of
  each failed payout in the window on every run.
- **Neutral:** cash posted before the upgrade is not restated; a refund reversed under ADR-0649 stays
  out of cash as posted, and filling its refund payout moves nothing (its clearing holding is zero).
- **Reversibility:** the field and the column are additive; reverting the code restores ADR-0649's
  behaviour for new refunds and leaves moves already posted balanced.

## Implementation notes

- `packages/operate-runtime`: `write-guards.ts` (`clearableWhileLocked`), `locked-documents.ts`
  (Payment fills/clears), `bank-line-match.ts` (`paymentRefundPayoutGuard`,
  `422 payment_refund_payout_not_refunded`), `write-effects.ts` (`gatewayPayoutCashEffect`'s four
  triggers; `bankCashPlacementReversalEffect` leaves a paid-out payment's moves), `compile.ts`.
- `packages/pack-erp-core`: `Payment.refund_payout_reference` (text 120, indexed) and its Arabic label.
- `packages/kernel`: `meta.tenant_payment_gateways.payout_items_pending` (`JSONB NOT NULL DEFAULT
  '[]'`, CHECK array). `crossengin apply` adds it with no manual SQL; on `--store pg-columns` run
  `column-schema` for the new Payment field.
- `apps/operate-server`: `payment-gateway.ts` (`payoutTransactions`), `payment-gateway-store.ts`
  (pending items read, stored and refused when unreadable), `payment-gateway-adyen.ts`
  (`balance_transfer`), `erp-job-handlers.ts` (`stripePayouts`, `traceStripePayout`,
  `stripePayoutReturned`, `traceCharge`, `traceDeduction`, `PendingPayouts`,
  `resolvePendingPayoutItems`, `adyenBatchPayout`, `traceAdyenBatchItems`).
- `apps/operate-web`: the refusal catalog entries for the new code (English and Arabic).
- `deploy/README.md`: an upgrade section.

## Verification

- Unit tests: `operate-runtime` 2,664 (new: a refund after the payout stays in cash and leaves with the
  refund payout, its failure puts it back; a cleared payout moves the payment back and a repaid one
  out again; a refund before any payout is netted; the payout fill/clear lock; the refund-payout
  guard); `operate-server` 9,637 (new in the connectors file: full and part refund after payout,
  failed payout undone and repaid via `payout_failure`, look-back behind the watermark, a charge
  recorded after its payout, a won dispute's pending deduction dropped, the balance-transaction
  reader, the `Balancetransfer` parser, an Adyen batch carried forward, a carried batch that cannot
  be read holding the cursor, an Adyen refund after the batch's payout; a store test for the pending
  column); `kernel` 1,037, `kernel-pg` 986, `testing` 840, `tenant-lifecycle-pg` 631,
  `pack-erp-core` 69, `operate-web` 6,044. Typecheck passes in each.
- Live, on PostgreSQL 16 in compose order (`crossengin apply` 1175 statements, `app-role` DML on 161 of
  190 tables, `eraser-role`, `document-indexes` 74 of 74), the API as `crossengin_app` with the
  shipped compose command plus `--payment-gateway-sync`, against a local Stripe and Adyen stand-in,
  clearing set to 1050:
  - Three charges of 120.00 (fee 3.78); `po_1` paid carried all three while the third named an invoice
    not yet created: two paid out (1000 = 232.44), `payout_charge_not_recorded: 1`,
    `payout_items_pending: 1`.
  - The invoice created: the next run recorded the charge and resolved the pending item
    (`payout_items_resolved: 1`), 1000 = 348.66, the stored list empty.
  - A full refund of the first charge: `-REFUND` credited 1050 116.22 and no cash move was reversed;
    1000 = 348.66, 1050 = −116.22.
  - `po_2` carrying the refund's balance transaction: `refund_payouts_recorded: 1`,
    `refund_payout_reference = po_2`, `-BANK-2` moved 116.22 out of cash; 1000 = 232.44, 1050 = 0.
  - `po_1` reported `failed`, behind the watermark: `payouts_looked_back: 1`, `payouts_unmarked: 2`,
    `payout_failed_after_refund:<id>` for the refunded one; 1000 = 0, 1050 = 232.44.
  - `po_3` with a `payout_failure` transaction naming `po_1`: `payout_failures_repaid: 1`,
    `payments_paid_out: 2`; 1000 = 232.44, 1050 = 0. Read again: nothing moved.
  - Audit rows: each mark, clear and refund payout an anchored `payment.update` by the job; a person's
    clear and refill by hand answered 200, a change from `po_3` to `po_9` and a refund payout on a
    completed payment answered 422 `payment_locked`.
  - Adyen: batch 1 (settled + `Balancetransfer to batch 2`) and batch 2 (`MerchantPayout` +
    `Balancetransfer from batch 1`): `adyen_batch_carried_forward:1>2`,
    `adyen_carried_batches_traced: 1`, the payment marked `adyen-batch-2`, 118.80 moved to cash.
  - Every journal entry balanced (20 of 20, transaction and functional). The cluster was stopped and
    deleted.
- **Not verified:** any real Stripe or Adyen endpoint. Whether Stripe's `balance_transactions?payout=`
  list for a failed payout, and its `payout_failure` transaction in the next payout, look exactly as
  modelled, and whether Adyen's report carries `Modification Merchant Reference` by default, rest on
  the vendors' documentation.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A dispute fee booked to clearing (ADR-0639) is never moved out by a payout; should the payout trace move it? | CrossEngin engineering | 2027-03-31 |
| A refunded payment whose own payout later failed keeps its payout (named `payout_failed_after_refund`); should the lock admit clearing it and the effect undo both moves? | CrossEngin engineering | 2027-03-31 |
| Two refunds of one charge deducted in two payouts between runs record the second deduction under the first payout's reference: the end state is right, the payout attribution is not. Track deductions per refund id? | CrossEngin engineering | 2027-06-30 |
| Adyen payouts that later fail, and Stripe manual payouts, are still not traced. | CrossEngin engineering | 2027-06-30 |
| The pending list is visible only in the run's output; should the settings page show it? | CrossEngin engineering | 2027-03-31 |

## References

- Stripe: Balance transactions (`payout` filter, `source` expansion), Payouts (`failed`, `canceled`),
  balance transaction type `payout_failure`.
- Adyen: Balance transfers (docs.adyen.com/reporting/balance-transfers), Settlement details report.
- ADR-0649 (card payouts through the clearing account), ADR-0639, ADR-0630, ADR-0622, ADR-0507.
