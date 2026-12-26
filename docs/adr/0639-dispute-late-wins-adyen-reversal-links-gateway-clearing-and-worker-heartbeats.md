# ADR-0639: Late dispute wins, Adyen reversals that name their chargeback, a gateway clearing account, refunded card references, and job worker heartbeats

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _self-review_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0389, ADR-0465, ADR-0500, ADR-0604, ADR-0622, ADR-0630 |

## Context

ADR-0630 made card disputes move money in the ERP and left five open questions that could be built:

1. **Money Stripe gave back after a lost dispute was not recorded.** The ERP reverses a Stripe payment
   only when the dispute is `lost`. Stripe documents that the outcome can change after that: "In rare
   cases, the card issuer changes the outcome from `lost` to `won` outside the regular dispute process.
   Stripe labels the dispute Late win and credits the disputed amount"
   (<https://docs.stripe.com/disputes/how-disputes-work>). The credit arrives as the event
   `charge.dispute.funds_reinstated`, "Occurs when funds are reinstated to your account after a
   dispute is closed. This includes partially refunded payments"
   (<https://docs.stripe.com/api/events/types>). The dispute object lists the money as zero, one or two
   balance transactions, the withdrawal negative and the reinstatement positive
   (<https://docs.stripe.com/api/disputes/object>). Before this change a late win left the payment
   refunded and the invoice open while Stripe held the money.
2. **Adyen's "won" notice named the reversal, not the chargeback.** A `ChargebackReversed` row carries
   its own modification reference, so the ledger row and notice were keyed on it and the `Chargeback`
   it reversed stayed `open` for ever. Adyen does document a shared key: "pspReference: The PSP reference
   of the dispute. All events related to a dispute have the same PSP reference"
   (<https://docs.adyen.com/risk-management/disputes-api/dispute-notifications>), and the settlement
   details report can carry it as the optional column **Dispute Reference**, "Adyen's unique 16
   character reference for the dispute"
   (<https://docs.adyen.com/reporting/settlement-reconciliation/transaction-level/settlement-details-report>).
   The column is not in the default report.
3. **The dispute fee was always credited to cash.** A company that books card money through a gateway
   clearing account had no way to say so.
4. **A card payment recorded again on a refunded charge's reference counted as the charge's.** A later
   refund or dispute event for that charge could refund the person's new payment.
5. **"Another worker runs the sync" was read from a past claim.** The re-sync route treated a worker
   that had claimed the sync job within four scheduled ticks as running, so a worker that died minutes
   earlier still counted, and a re-synced window waited for nobody.

## Decision

1. **A late win records the money again, once.** `parseDispute` reads `withdrawn` and `reinstated`
   from the dispute's balance transactions (null when any is in another currency). A lost dispute now
   reverses `withdrawn − reinstated` when both are readable, else the disputed amount as before. When
   the dispute is `won`, or still `lost` with money reinstated, and the dispute ledger already holds it
   as `lost` (the one fact that says the reversal was the sync's), the refund rule runs upward:
   `reconcileChargeRefund` gains `direction: "up"`, records one replacement payment for what the charge
   now keeps, under the reference `<charge>~r<refunded>[~l<lost>]~i<reinstated>`, and refunds the
   payments it replaces. A second run finds that reference complete and does nothing. With no dispute
   ledger nothing is brought up and the run counts `dispute_reinstatement_unverifiable`. The ledger's
   status may now move `lost → won` (and only that move out of a closed status), in `nextDisputeStatus`
   and in the same rule in SQL. Finance roles get a new notice stage, `reinstated`, in English and
   Arabic. Notices are now raised only when the stored status changes, before it is written, so a late
   win is told once as "reinstated" and never again as "won". The dispute fee already booked stays
   booked.
2. **An Adyen reversal closes the chargeback it reverses.** The settlement parser reads the optional
   `Dispute Reference` column (a non-empty cell must be 1–32 letters and digits, else the report is
   refused). `meta.payment_gateway_disputes` gains `gateway_dispute_ref` and `reverses_ref`. A
   `ChargebackReversed` row is matched to the latest unreversed chargeback carrying the same dispute
   reference; without one, only to the payment's single unreversed chargeback, and with two or more it
   is left unmatched, counted (`adyen_chargeback_reversal_unmatched`) and settled under its own
   reference as before. The match is written first as a marker row (`reverses_ref`) so a run stopped in
   between resolves the same way next time.
3. **A gateway clearing account.** The finance setting `paymentGatewayClearingAccountCode` names it.
   When set, the dispute fee posts Dr bank charges / Cr that account; when unset, Cr cash as before. A
   code naming no account is refused (`dispute_fee_accounts_unconfigured`), never replaced by cash. A
   half-built fee entry on the other account is held (`dispute_fee_entry_accounts_changed`). The starter
   chart (version `2026-12-6`) creates account **1050 Card gateway clearing** and deliberately leaves the
   setting unset (`STARTER_SETTINGS_LEFT_UNSET`): the sync still settles card payments into cash, so
   pointing only the fee at clearing would split one card's money across two accounts. A rerun on an
   existing workspace adds 1050 and nothing else. The console's finance settings show the field.
4. **Refuse re-recording a refunded card reference.** `paymentReferenceGuard` now refuses
   `409 payment_reference_refunded`, naming the refunded payment, when a payment in the same direction
   with the same reference was refunded and either payment is by card. A live holder is still named
   first (`payment_reference_taken`). Bank transfers sharing remittance text are unaffected. For rows
   recorded before this change, the sync treats the earliest payment holding a charge's bare reference
   as the charge's, leaves any later one out of what the charge holds, and counts
   `charge_reference_rerecorded_ignored`, so it is neither counted nor refunded. The trade is ADR-0630's
   "fail and record again" path for a refunded charge: a person now records a new charge under its own
   reference.
5. **Job worker heartbeats.** A new platform-wide table `meta.job_worker_heartbeats` (190th) holds one
   row per job worker: its id (`host:pid`), the job ids it executes, its beat interval and its last beat.
   The job worker writes it at the start of every poll and every 30 seconds while a poll runs, through
   `buildJobWorkerHeartbeat` (throttled, never failing a poll; failures logged at most once a minute),
   and deletes it on a clean shutdown. A row is swept after a day. The re-sync route counts another
   worker only when `liveJobWorker` finds a beat within three intervals, judged on the database clock.
   `latestJobClaimAt` and the claim-window arithmetic are deleted.

## Alternatives considered

- **Reverse on `funds_withdrawn` rather than on `lost`, and reinstate on `funds_reinstated` alone.**
  - **Pros:** follows the money event by event.
  - **Cons:** ADR-0630's rule is that an open dispute moves nothing, and Stripe withdraws when the
    dispute opens; acting on withdrawal would reverse payments whose disputes are later won normally.
  - **Why not:** the late-win case is the only one where money returns after the ERP reversed, and the
    ledger's `lost` status already identifies it.
- **Match Adyen reversals by amount.** Two chargebacks of one payment can have the same amount; a match
  by amount is a guess. Refused.
- **Point the starter chart's clearing setting at 1050 by default.** Card payments are settled into
  cash by the sync, so the fee alone would land in clearing. Refused until card settlement can follow
  the setting (open question).
- **Allow re-recording a refunded card reference and teach the sync to ignore it.** This keeps the
  re-record path, but the ERP would then hold two payments under one processor reference with nothing
  to say which is the processor's. The sync-side rule is kept only for rows that already exist.
- **An advisory lock held by the worker instead of a table.** A lock shows a live session, but the
  re-sync route runs in other processes and would have to probe each lock; the table also tells an
  operator which host is serving which jobs. A lock was not tried.

## Consequences

- **Positive:** a late Stripe win puts the payment back and the invoice back to paid; an Adyen reversal
  closes its chargeback when Adyen says which one; the fee can follow a clearing account; a person can
  no longer record a payment the sync would later refund; a dead worker stops counting after 90 seconds.
- **Negative:** re-recording a refunded charge now needs a new reference. The heartbeat adds one small
  write per worker every 30 seconds. The starter chart grows to 43 accounts.
- **Neutral:** the new columns, index and table are additions the migration plans; the new CHECKs ride
  on added columns. `app-role` grants the app role DML on the new table on its next run.

## Verification

- Unit tests: kernel 1035, kernel-pg 973, tenant-lifecycle-pg 631, workflow-runtime-pg 768 (8 new for
  the heartbeat), testing 840, operate-runtime 2604, operate-server 9365 plus one added after the last
  full run (late win replayed twice, the unverifiable path, partial reinstatement, the clearing account
  and its cash fallback, the held fee entry, the re-recorded reference, Adyen linking with and without
  the dispute reference and its unmatched case, the parser's new column, the ledger SQL, the heartbeat
  loop), operate-web 5820. Typecheck passes in each. Three mutations were checked to fail their tests:
  removing the re-recorded filter, dropping `direction: "up"`, and matching any of several unlabelled
  Adyen chargebacks.
- Live, on PostgreSQL 16 in compose order (`crossengin apply` 1174 statements, `app-role` reporting DML
  on 162 of 190 tables, `eraser-role`, `document-indexes` 74 of 74), the API as `crossengin_app` with the
  shipped compose command plus `--payment-gateway-sync`, against a local Stripe stand-in on loopback:
  - The starter chart answered `complete`, version `2026-12-6`, with 1050 created.
  - A connected charge of 120.00 was recorded and the invoice paid. With
    `paymentGatewayClearingAccountCode = 1050` set through the settings route, a lost dispute
    (withdrawal −120.00, fee 15.00) refunded the payment and posted the fee Dr 6100 15.000 / Cr 1050
    15.000.
  - `charge.dispute.funds_reinstated` (won, balance transactions −120.00 and +120.00) recorded
    `ch_live1~r0~i12000` completed at 120.000 with its settlement entry, set the ledger row to `won`,
    and raised two `stripe:reinstated` notices. Two further re-syncs over the same events recorded
    nothing and raised nothing.
  - A second server with no workers answered a re-sync `claimant: another_worker` while the first was
    beating, still `another_worker` right after the first was killed with SIGKILL, and
    `409 payment_gateway_sync_not_running` once its last beat was 104 seconds old. A clean SIGTERM
    removed the worker's row.
  - A card payment re-using the refunded charge's reference was `409 payment_reference_refunded`; one
    with a fresh reference was 201.
  - The cluster was stopped and deleted.
- **Not verified:** any real Stripe or Adyen endpoint; the Adyen reversal linking was checked through
  unit tests only; the stand-in did not model Stripe's dispute fee return on a win.

## Open questions

- **A dispute fee Stripe returns on a win is not reversed.** Stripe returns the "dispute countered fee"
  when the merchant wins in some countries; the fee entry booked at `lost` stays booked. The net fee is
  read already; reversing the entry when it falls is the follow-up.
- **Card settlements still post to cash.** The clearing account covers the dispute fee only. Settling
  card payments into it (and clearing it on payout) would let the starter chart set the setting.
- **Adyen reports without the Dispute Reference column** leave a reversal unmatched when a payment has
  two unreversed chargebacks. The operator can add the column in Adyen's report settings; nothing here
  prompts them.
- **A rolling upgrade** has older replicas that run jobs and write no heartbeat; until they are
  replaced, a re-sync from a new replica with no worker of its own answers `sync_not_running`.
- **A completed card payment recorded by mistake on a refunded reference** before this change can only
  be refunded or failed by a person; the sync leaves it alone and says so.
