# ADR-0649: Card payouts through the clearing account, returned dispute fees, Adyen reversals matched by amount, and a survey of refunded card references

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-28 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _self-review_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0505, ADR-0506, ADR-0507, ADR-0508, ADR-0604, ADR-0622, ADR-0630, ADR-0639 |

## Context

ADR-0639 left five open questions. Four could be built:

1. **A dispute fee Stripe returns on a win was not reversed.** When a lost Stripe dispute is later won,
   the reinstating balance transaction can carry a negative `fee` (the dispute fee, and where Stripe
   charges one the dispute countered fee, given back). The sync already read the dispute's net fee —
   the sum of `fee` over `balance_transactions`, documented on Stripe's Dispute object — but the fee
   entry booked at `lost` stayed booked.
2. **Card settlements posted to cash.** `finance.paymentGatewayClearingAccountCode` was read only by
   the dispute fee. A card processor pays out days later and in one lump, so card money booked
   straight to cash says the bank holds money it does not hold yet.
3. **Adyen reports without the `Dispute Reference` column** left a `ChargebackReversed` row unmatched
   whenever its payment carried two unreversed chargebacks, and nothing said which.
4. **Card payments recorded on a refunded card reference before ADR-0639** are still in the books.
   ADR-0639 refuses the write now (`409 payment_reference_refunded`) and the sync leaves such a payment
   out of the charge it reads, but nothing lists them.

The fifth, older replicas writing no heartbeat during a rolling upgrade, is documentation only.

## Decision

**1. A returned dispute fee is reversed once.** After a Stripe dispute's fee has been booked, every
later run compares the dispute's current net fee with what the booked fee entry debited. When the net
is lower, the difference is posted in its own journal entry (`[gateway-dispute-fee-return:stripe:<dp>]`)
that mirrors the fee entry's two accounts — Dr the account the fee was credited to, Cr the account it
was charged to — so it lands where the fee left, whatever the clearing setting says now. It goes
through the same guarded system writer as the fee (create, lines, `post`). The entry's id is stored on
the dispute ledger row (`fee_reversal_journal_entry_id`) before its lines are written, so a stopped run
leaves a draft the next run finishes, and a posted one is never repeated. A fee entry that is not two
lines (one debit, one credit) in the fee's currency is counted and left alone. Stripe only: an Adyen
chargeback row is its own ledger row whose fee never changes.

**2. With the clearing account set, a card payment waits in it until its payout is known.**
- `Payment` gains `payout_reference` (text, 120). A completed payment accepts it once and never again,
  beside its bank line (ADR-0507's `fillableWhileLocked`).
- The settlement posting puts a **card** payment's cash that no bank line accounts for in the clearing
  account when `paymentGatewayClearingAccountCode` is set and the manifest's `Payment` declares
  `payout_reference`; otherwise cash, as before. A code no usable account carries is refused,
  `409 payment_gateway_clearing_account_unusable`, never quietly posted to cash (ADR-0506's rule).
- Filling `payout_reference` on a completed payment (or completing one that already carries it) posts
  the payment's next `-BANK` entry, moving whatever its settlement and earlier moves left in clearing to
  cash. What moves is read from the ledger, not recomputed, so a payment settled to cash before the
  setting, or already moved to a bank by a statement line, moves nothing. A refund reverses it with
  every other `-BANK` move (ADR-0508's reversal), so refunds mirror.
- The sync fills it. **Stripe**: `GET /v1/payouts` from a new watermark
  (`meta.tenant_payment_gateways.payouts_synced_through`; first read 30 days back), and for each `paid`,
  `automatic` payout `GET /v1/balance_transactions?payout=…&type=charge`, whose `source` is the charge
  id. Stripe documents that list for automatic payouts only, so a manual payout is named
  (`payout_manual_not_traced:<po_…>`) and not traced. `pending`/`in_transit` hold the watermark;
  `failed`/`canceled` are counted. **Adyen**: a settlement batch that carries a `MerchantPayout` row
  marks its settled and reversal rows' payments `adyen-batch-<n>`; a batch with none is named
  (`adyen_batch_without_payout:<n>`). A refund's replacement payment carries the payout of the charge it
  replaces.
- No payouts are read, and nothing changes, for a company that does not set the clearing account.

**3. An Adyen reversal without a Dispute Reference is matched by amount, or not at all.** Each
chargeback row's amount and currency are kept on its ledger row (`chargeback_amount`,
`chargeback_currency`). Among two or more unreversed chargebacks of the payment, a reversal is matched
only when every candidate's amount is known and exactly one has the reversal's amount and currency;
otherwise it is left unmatched and counted by name
(`adyen_chargeback_reversal_unmatched:<psp>~<modification>`).

**4. `operate-server card-reference-survey`** lists, read-only, every live payment carrying the
reference of a refunded payment in the same direction where either is a card payment — the guard's own
rule read the other way — each beside the refunded payment. It builds the store the API serves from, as
the serving role, writes nothing, refuses tenants it cannot read correctly (its own manifest; an
industry-pack company on `--store pg-columns`), stops at 50,000 refunded payments per tenant and says
so, and exits 1 when anything was found or not read.

**Rolling upgrades** are documented in `deploy/README.md`: a re-sync asked of a new replica with no
worker can be refused `payment_gateway_sync_not_running` while only pre-ADR-0639 replicas run the sync.

## Alternatives considered

- **A payout table keyed by payout id, holding which payments it moved.** Idempotent, but a second
  record of something the payment itself can carry; a field filled once on the payment, plus the
  ledger read, gives the same idempotency with no new table and a manual route for free (a person sets
  the field).
- **Move a payout's whole amount in one entry.** Matches the bank line, but a refund of one payment
  could then not mirror its own share; per-payment moves keep refunds exact.
- **Reverse the returned fee by a negative fee entry.** A posted entry with negative lines is refused
  by the ledger; a mirrored entry is the house idiom.
- **Match an Adyen reversal to the oldest open chargeback.** A guess; the task forbids guessing and so
  does the ledger.
- **Fill the clearing setting from the starter chart.** It would park card money of a workspace that
  runs no gateway sync in an account nothing clears; it stays opt-in.

## Consequences

- **Positive:** a card payment's cash is where the money is: at the gateway until paid out, then in
  cash. A won dispute leaves no fee booked. A reversal is never put on the wrong chargeback. Finance can
  find the pre-ADR-0639 duplicates.
- **Negative:** a refund or lost dispute after a payout comes out of cash at once, while the gateway
  takes it from a later payout; until that payout is recorded cash reads that much low and clearing
  that much high. A company that already set the clearing account for dispute fees now has every card
  payment, including hand-recorded ones, wait in clearing until a payout is recorded on it.
- **Neutral:** four nullable columns, added by `crossengin apply` with no manual SQL.
- **Reversibility:** clearing the setting returns new card payments to cash; posted moves stay.

## Implementation notes

- `packages/operate-runtime/src/write-effects.ts`: `gatewayClearingAccountFor`, `settledCashHoldings`
  (extracted from `bankCashPlacementEffect`), `gatewayPayoutCashEffect`; `desiredCashPlacement` takes the
  default for unlinked cash. Wired in `compile.ts` only when `Payment` declares `payout_reference`.
- `apps/operate-server/src/erp-job-handlers.ts`: `stripePayouts`, `markPaidOut`, `adyenBatchPayout`,
  `chargePayments` (extracted), `reverseReturnedDisputeFee`, the amount match in `adyenReversalTarget`.
- `apps/operate-server/src/card-reference-survey.ts`: the survey; `bin/operate-server.ts` dispatches it.
- The record-reads workspace rule's interface scan matches an indented interface's body up to the next
  top-level `}` (so `OpenDocumentRow` in `bank-statement-routes.ts` swallows following code). Adding a
  column named `amount` pushed that bogus shape over the rule's floor, which is why the new columns are
  named `chargeback_amount`/`chargeback_currency`.

## Verification

- Unit tests: `operate-runtime` 2,632 (7 new in `gateway-clearing.test.ts`: card settles to clearing,
  unset or non-card to cash, unusable code refused, payout moves once and a refund mirrors it to zero,
  a payment settled before the setting moves nothing, a replacement carrying a payout settles and moves,
  a bank link moves clearing cash to the bank and a later payout moves nothing); `operate-server`
  connectors file 70 (11 new: fee return once and partially, Stripe payout pending then paid, manual and
  unknown payouts named, no payouts read without the setting, refund after payout, Adyen amount match,
  same-amount refusal, batch payout and batch without payout, the `MerchantPayout` parser); the survey 4;
  the store routes 16. kernel 1,037, kernel-pg 973, testing 840, tenant-lifecycle-pg 631,
  pack-erp-core 69. Typecheck passes in each.
- Live, on PostgreSQL 16 in compose order (`crossengin apply` 1175 statements, `app-role` DML on 161 of
  190 tables, `eraser-role`, `document-indexes` 74 of 74), the API as `crossengin_app` with the shipped
  compose command plus `--payment-gateway-sync`, against a local Stripe and Adyen stand-in on loopback:
  - With `paymentGatewayClearingAccountCode = 1050`, three charges of 120.00 (fee 3.78) settled
    Dr 1050 116.220 each; payout `po_1` `in_transit` held (`payouts_not_yet_paid: 1`), a paid manual
    payout was named (`payout_manual_not_traced:po_m`).
  - `po_1` paid: the run reported `payouts_traced: 1, payments_paid_out: 1`, the payment carried
    `payout_reference: po_1`, and `-BANK` moved 116.220 from 1050 to 1000. Later runs reported
    `payout_already_recorded`.
  - A lost dispute booked the fee Dr 6100 15.000 / Cr 1050 15.000; the late win (balance transactions
    −120.00 fee 15.00, +120.00 fee −15.00) posted the return Dr 1050 15.000 / Cr 6100 15.000 once
    (`dispute_fee_returns_booked: 1`, then `dispute_fee_return_already_booked: 1` on the next run).
  - A full refund of the paid-out charge posted `-REFUND` and `-BANK-REFUND`, leaving 1000 at 0.
  - Positive control by hand: `PATCH payout_reference` on a completed card payment answered 200 and moved
    its 116.220 to cash; changing it again and editing its amount answered 422 `payment_locked`.
  - Clearing set to an unknown code: completing a card payment answered
    409 `payment_gateway_clearing_account_unusable`; with the setting cleared the same payment completed
    to 1000, and the next run read no payouts (no `/v1/payouts` request reached the stand-in).
  - Adyen: batch 1 (settled + `MerchantPayout`) marked its payment `adyen-batch-1` and moved 118.800 to
    cash; batches 2 and 4 were named `adyen_batch_without_payout`; two chargebacks of 30.00 and 50.00 and a
    reversal of 50.00 with no Dispute Reference matched the 50.00 one
    (`adyen_chargeback_reversals_matched_by_amount: 1`), leaving the 30.00 one open.
  - `card-reference-survey` as the serving role found nothing (exit 0), then, after a completed payment
    on a refunded reference was inserted by hand to stand for a pre-ADR-0639 row, named it (exit 1) and
    wrote nothing.
  - The cluster was stopped and deleted.
- **Not verified:** any real Stripe or Adyen endpoint. Stripe's dispute countered fee was modelled only
  as a negative `fee` on the reinstating balance transaction, as Stripe's Dispute object documents it.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A refund or chargeback after a payout comes out of cash at once rather than out of the next payout; tracing refund and dispute balance transactions per payout would place it in clearing instead. | Finance | 2027-03-31 |
| A payout reported `paid` and later `failed` is not read again once the watermark has passed it; the payments stay marked paid out. | Finance | 2027-03-31 |
| A payout naming a charge the sync never recorded (counted `payout_charge_not_recorded`) passes the watermark, so that charge, if recorded later, is never marked paid out by the sync. | Finance | 2027-03-31 |
| Manual Stripe payouts and Adyen batches without a `MerchantPayout` row (their balance carried) leave their payments in clearing until a person records a payout on each. | Finance | 2027-03-31 |
| An Adyen reversal arriving in a batch with no payout row stays in clearing; nothing traces it to the later batch that paid it out. | Finance | 2027-03-31 |
| The record-reads rule's interface scan reads an indented interface's body to the next top-level brace; fixing it is a scanner change with a census behind it. | Platform | 2027-03-31 |

## References

- Stripe API: the Dispute object (`balance_transactions`, `fee`), the Payout object (`status`,
  `automatic`), and List balance transactions (`payout`, `type`, `source`).
- Adyen: Settlement details report, journal types `MerchantPayout`, `Chargeback`, `ChargebackReversed`.
- ADR-0505, ADR-0506, ADR-0507, ADR-0508, ADR-0604, ADR-0622, ADR-0630, ADR-0639.
