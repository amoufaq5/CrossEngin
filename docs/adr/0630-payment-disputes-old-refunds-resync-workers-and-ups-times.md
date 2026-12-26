# ADR-0630: Payment disputes, refunds older than Stripe's event retention, re-sync with no worker, UPS local times, and card payment references

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-26 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _self-review_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0333, ADR-0419, ADR-0429, ADR-0475, ADR-0500, ADR-0505, ADR-0548, ADR-0554, ADR-0604, ADR-0617, ADR-0622 |

## Context

ADR-0622 left five open questions about the payment-gateway sync and carrier tracking. Each was a
place where the ERP said nothing, or said something untrue:

1. **A dispute (chargeback) was not reflected at all.** A Stripe charge the sync recorded as a
   completed payment stayed completed after the customer's bank disputed it and won. The invoice read
   paid while the money was gone. Adyen's settlement report lists `Chargeback` rows, which are money
   already taken, and the parser counted them as "other".
2. **A refund older than Stripe's 30-day event retention was never found.** Refunds were read only
   from `charge.refunded` events. A re-sync reaching back further than 30 days, or a deployment whose
   sync was down for longer than that, missed every refund in the gap, and the payments stayed
   completed for good.
3. **A re-sync answered `enqueued` when nothing would ever claim the run.** The route rewound the
   watermark, enqueued a run and said "Re-sync started" even on a deployment running no job worker
   for the sync. The run sat pending and the window was never read.
4. **UPS's status time was dropped.** UPS's activity carries a local date and time with no zone, and
   ADR-0622 recorded no time rather than invent an instant. UPS also sends a GMT date and time beside
   the local one, which was not read.
5. **A card payment's reference could be recorded twice.** `Payment.reference` is free text and not
   unique. A person could hand-record a payment carrying a Stripe charge id or Adyen PSP reference the
   sync had already recorded, and the same money counted twice. Later refunds and disputes then could
   not tell which payment was "the charge".

## Decision

### 1. Disputes and chargebacks

**The accounting rule: the ERP moves money only when the gateway has moved it.**

- **Stripe, open dispute** (`needs_response`, `under_review` and the `warning_*` inquiry statuses):
  a notice to the finance roles and nothing in the ledger. Stripe holds the disputed funds, but the
  payment still settles the invoice until the dispute is decided, and reversing it early would have
  to be undone on most disputes (merchants win many of them).
- **Stripe, lost dispute**: the payment is brought to what the charge kept, by the same rule refunds
  use (ADR-0622): kept = captured − refunded − the disputed amount. A replacement payment is recorded
  first for the kept amount (none when it is zero) and every other completed payment of the charge
  goes through `refund`, so the reversal posting and the invoice's reopening are the existing ones
  (ADR-0429, ADR-0475). The replacement's reference names every fact it was computed from,
  `<charge>~r<refunded>~l<lost>`, so a later refund calls for a new one.
- **Stripe, won dispute** (including `warning_closed`): a notice that closes the first one, and no
  reversal.
- **The dispute fee**, once the dispute is closed either way: Stripe's net fee over the dispute's
  balance transactions (it returns the fee in some countries when the merchant wins). When it is
  above zero and in the dispute's currency, it is booked once as its own journal entry, Dr bank
  charges (`finance.bankChargesAccountCode`, else the operating expense code, as ADR-0505's fee leg
  does) / Cr cash (`finance.cashAccountCode`), dated the run's day, posted through the guarded path. A
  fee in another currency is not booked and the notice says so.
- **Adyen**: the settlement report is money already moved. A `Chargeback` row reverses the payment at
  once by the refund rule, books its fee, and tells the finance roles to defend it. A
  `SecondChargeback` row does the same and is told as lost. A `ChargebackReversed` row records the
  money again as a payment on the original invoice, referenced `<psp>~<modification>`, but only if the
  payments held for the PSP reference plus the reversal do not exceed what was settled. If they would
  (a reversal of a chargeback the ERP never booked), it is counted and nothing is recorded.

**Idempotency is a new table, `meta.payment_gateway_disputes`** (186th table): one row per
(tenant, provider, dispute reference) with the payment reference, the status (`open`, `won`, `lost`)
and the journal entry the fee was booked in. Tenant-scoped with the ordinary isolation policy and
erased with the company. Two rules hold in it:

- a closed dispute is never reopened, so a stale `open` event read after the closing one changes
  nothing and tells nobody it is open again;
- the fee entry is named in the row **before** its lines are written, so a run stopped half way
  leaves a draft entry the next run finds and finishes, never a second entry.

The table was needed because a journal entry has no caller-settable key the sync could find again
(its number is a server-owned sequence and its memo is not filterable). For Adyen it also guards the
reversal itself. A chargeback's kept amount is relative ("what the ERP holds less the row"), so a row
read again would take the money a second time from anything recorded since, such as the reversal's
payment. A chargeback row the ledger already holds is therefore not applied again, and with no
ledger none is applied. Stripe needs no such guard, because its kept amount is read from the charge
itself.

**Notices** follow ADR-0500: template `automation.payment_dispute`, three stages (opened, won, lost),
sent to the tenant's `controller` and `erp_accountant` roles, one per role per dispute per stage. The
correlation id is `<provider>:<stage>:<dispute ref>:<invoice id or ->`, so it carries no customer text
and no amount. The words are in English and Arabic, and copies go to email and push (not SMS).

**What the sync now reads from Stripe**: `/v1/events` with `types[]` for `charge.refunded` and the
five `charge.dispute.*` types, and `GET /v1/charges/{id}?expand[]=balance_transaction&expand[]=dispute`
whenever a charge has a dispute or was found only by a list. That way the refunded total and the
dispute's status used are the current ones, not an event's copy.

### 2. Refunds older than Stripe's event retention

Every event read now starts 300 seconds before the stored watermark, because an object can become
listable a moment after its `created` second. Re-reading is harmless, since refunds and disputes are
applied by state.

When the window starts earlier than Stripe's retention (29 days, one day inside Stripe's documented
30), the run also lists `GET /v1/refunds` and `GET /v1/disputes` from the same point. For every charge
a listed refund names, it re-reads the charge and applies the refunded total by state. That is
idempotent with the event path: the same refund arriving later as an event finds the payments already
at what the charge kept. With the lists read, the watermark moves at least to where retention starts,
even when no event arrived, so later runs read events alone and do not list the same old window
again. A charge that cannot be brought into line still holds the watermark at its earliest object.

### 3. A re-sync that nothing would claim

The re-sync route asks, **before** recording or rewinding anything, whether any worker will claim the
run:

- **here**: this server runs the job worker (`--workflow-workers`) and the sync is one of its
  executable jobs (decided at boot);
- **elsewhere**: a run of the sync was claimed for this company recently, from
  `max(meta.job_runs.claimed_at)` read under the company's context. "Recently" is four of the
  company's own scheduled ticks (its design may reschedule the job, ADR-0548), at least an hour and
  at most eight days. For the shipped `*/15` cron that is one hour;
- **none**: neither of the above. The route answers **409 `payment_gateway_sync_not_running`**
  naming the reason, and writes no audit row, moves no watermark and enqueues nothing;
- **unknown**: the evidence could not be read. The re-sync proceeds, and the answer says nobody
  confirmed a claimant.

The `enqueued` answer now names its `claimant` (`this_server`, `another_worker` or `unconfirmed`), and
the console says so when it is unconfirmed.

### 4. UPS times

The latest UPS activity's `gmtDate` (`YYYYMMDD`) and `gmtTime` (`HH:MM:SS`) are an instant and are
recorded as `tracking_status_at`. When UPS gives only its local `date` and `time`, they are recorded as
written in a new `Shipment.tracking_status_local_time` field (text, `YYYY-MM-DDTHH:MM:SS`, labelled "in
the carrier's local time"), with no instant invented. The local time is cleared once an instant
arrives. A date or time that is not a real calendar value records neither. A delivered shipment with
only a local time still gets `delivered_at` = the run's time, as before.

### 5. Card payment references

**Refused, not flagged.** Among live payments (draft, pending or completed) of one direction, a
non-empty reference that either payment records as a **card** payment is held by one payment. A
second one is **409 `payment_reference_taken`**, with the holder's id in the body. Two bank transfers
may still share remittance text. A failed or refunded payment holds nothing, so a payment recorded
wrongly can be failed and recorded again.

The check runs on create and on any update that changes the reference, the method or the direction.
It takes a transaction key lock on the reference (`EntityStore.lockKey`), and a store without one is
refused (`503 payment_reference_lock_unavailable`) rather than checked unlocked.

The rule binds the sync too, which never trips it: the sync finds a payment by its reference before
creating one, and its replacements carry `~` suffixes. A person who records a charge by hand
**before** the sync reads it is not refused: the sync then finds that payment and counts it as
already recorded, so the money is counted once either way.

It was refused rather than flagged because, once a duplicate exists, the only remedy is a person
noticing it, and the write is the one place the conflict is visible. Both refusal codes, and the
re-sync's, are in the console's refusal catalogs (English and Arabic).

## Alternatives considered

- **Reverse a Stripe payment when the dispute opens.**
  - **Pros:** Matches Stripe's balance the day the funds are withdrawn.
  - **Cons:** Many disputes are won, so most reversals would have to be undone, and the invoice
    would flip open and paid again. Stripe's own dashboard treats the funds as held, not lost.
  - **Why not:** The ERP moves money only when the gateway has finished moving it. The finance team is
    told at once, which is what the open stage needs.
- **Book the dispute fee when the dispute opens.**
  - **Why not:** Stripe returns the fee in some countries when the merchant wins, so the fee is known
    only when the dispute closes. Booking the net fee at close avoids a second, reversing entry.
- **Find a fee entry by its memo instead of a ledger table.**
  - **Why not:** `JournalEntry.memo` is not filterable and the entry number is server-owned, so there
    is no key to find the entry again. A scan of every journal entry each run does not scale. The
    ledger also gives Adyen's relative reversal the idempotency it needs.
- **Use the Stripe refund list on every run instead of events.**
  - **Why not:** The list carries no dispute state, and reading it every run multiplies the calls to
    Stripe. Events are the cheap path, and the list is read only for a window events no longer cover.
- **On a re-sync with no worker, answer 200 `not_enqueued` instead of refusing.**
  - **Why not:** A re-sync that rewinds a watermark nothing will read is a change with no effect,
    reported as success. Refusing before anything is written leaves the state as it was and says why.
- **Treat "no worker here" alone as "none".**
  - **Why not:** A deployment can run its workers on another replica. A recent claim for the company
    is real evidence that some worker serves the job. The boot-known fact decides only the "here" case.
- **Resolve UPS's zone from the activity's location.**
  - **Why not:** Mapping a city, state or country to an IANA zone needs a gazetteer this repository does
    not have, and a wrong zone is a wrong instant. UPS's own GMT fields answer it exactly when present.
- **Make `Payment.reference` unique, or flag duplicates in a report.**
  - **Why not:** A unique constraint would refuse two bank transfers with the same remittance text,
    which is ordinary. A report would leave the duplicate in the ledger until somebody read it.

## Consequences

- **Positive:**
  - a lost dispute or an Adyen chargeback reverses the payment, so aging, the invoice and the GL
    agree, and the finance roles hear about every stage;
  - each dispute fee is booked exactly once;
  - a long sync outage, or a re-sync beyond 30 days, still finds every refund;
  - a re-sync never reports a start that will not happen;
  - UPS shipments carry a time;
  - a card payment cannot be counted twice by hand.
- **Negative:**
  - the sync now reads one more Stripe endpoint per disputed or listed charge, plus two list endpoints
    for an old window;
  - the job's requirements now include journal entries, journal lines and ledger accounts, so a
    company design that drops those fields loses the sync (declined at boot by name);
  - a deployment whose restricted Stripe key lacks read access to disputes or refunds sees the run
    refused with Stripe's 403, naming the access to grant;
  - **behaviour change**: a hand-recorded payment that copies a live card payment's reference is now
    refused (409), where it used to be stored.
- **Neutral:**
  - `meta.payment_gateway_disputes` is erased with the company like the gateway connection;
  - on upgrade the catalog adds the table with no manual SQL (`crossengin apply` plans it);
  - the shipped compose still passes no `--payment-gateway-sync`.

## Verification

- **Unit and integration tests (all against local stand-ins and fakes; no real provider was called):**
  - `apps/operate-server`, 9,230 tests:
    - Stripe dispute opened, lost (reversal, fee booked once, a retry and a stale open event change
      nothing), won with a net-zero fee, and a partly lost dispute;
    - no dispute ledger: the fee is not booked and the output says so;
    - the refund and dispute lists read only beyond retention, with the watermark advanced and the late
      event idempotent;
    - the dispute's net fee parsed from balance transactions;
    - Adyen chargeback, second chargeback and reversal parsing, and their application, including a
      reversal the ERP never booked and a re-read that does not take the money again;
    - the re-sync refusal, claimant naming and window bounds;
    - the dispute ledger's SQL;
    - UPS GMT and local times, and a shipment keeping and then clearing its local time.
  - `packages/operate-runtime`, 2,576 tests, including the reference guard (refused both ways,
    shared remittance text admitted, failed, refunded and other-direction holders admitted, the update
    trigger, self-exclusion and the lock refusal).
  - kernel 1,031, kernel-pg 973, testing 840 (all sixteen workspace rules), tenant-lifecycle-pg 631,
    workflow-runtime-pg 755, pack-erp-core 69 and operate-web 5,693 tests, with typecheck clean on each.
- **Live, on PG 16 in compose order.**
  - Setup: `crossengin apply` (1,159 statements), `app-role.sql`, `eraser-role.sql` and
    `document-indexes`. The API ran as the confined `crossengin_app` with the shipped compose
    `command:` plus `--payment-gateway-sync`, and `STRIPE_API_BASE_URL` pointed at a local Stripe
    stand-in.
  - A company with the starter chart and an `erp_admin`/`controller` person, two sent invoices of
    120.00 and Stripe connected by `operate-server payment-gateway connect`.
  - **Re-sync and recording**: the re-sync answered `enqueued`, `claimant: this_server`, and both
    charges were recorded as completed payments.
  - **Open dispute**: a `charge.dispute.created` event led to a re-read of the charge, a ledger row
    `open`, two in-app `automation.payment_dispute` notices (controller and accountant, shown in the
    inbox with their text) and no change to either payment.
  - **Lost dispute**: a `charge.dispute.closed` event `lost` refunded the payment, raised two "lost"
    notices and posted one journal entry, Dr 6100 bank charges 15.000 / Cr 1000 cash 15.000.
  - **Retry**: re-running the same events booked nothing more (`dispute_fee_already_booked`).
  - **Refund older than retention**: a re-sync from 36 days back read `/v1/refunds` and `/v1/disputes`
    (`listed_beyond_event_retention`), re-read the charge, recorded the 100.00 replacement and refunded
    the original for a refund whose event no longer existed.
  - **Workers**: a server restarted without `--workflow-workers` answered `claimant: another_worker`
    for the company the earlier server had served minutes before. For a new company with no claims it
    answered **409 `payment_gateway_sync_not_running`** with no audit row and no run enqueued.
  - **References**: a hand-recorded bank transfer carrying the sync's `ch_live2~r2000` reference was
    **409 `payment_reference_taken`** naming the holder. Two bank transfers sharing remittance text
    were both 201, and a card payment re-using a refunded charge's reference was 201.
  - The cluster was stopped and deleted.
- **Not verified:** any real Stripe, Adyen or UPS endpoint. Adyen's chargeback rows were checked against
  the documented settlement-detail report format through unit tests only, not live.

## Open questions

- **Adyen's won notice names the reversal's reference, not the chargeback's.** A
  `ChargebackReversed` row carries its own modification reference, so the "won" notice and its ledger
  row are keyed on it, and the earlier "opened" notice for the chargeback stays as it was. Linking the
  two needs Adyen's dispute PSP reference, which the settlement report does not carry.
- **A won Stripe dispute after an early reversal is not modelled**, because Stripe's `lost` is final
  and the ERP never reverses before `lost`. If Stripe ever reinstates funds after `lost`, nothing records
  them.
- **A card payment re-recorded on a refunded charge's reference is live again.** A later run that
  re-reads that charge (a new refund or dispute event) will treat the new payment as one of the charge's
  and may refund it. Refusing a card reference whose only holder is refunded would close this, at the
  cost of the "fail and record again" path for a refunded charge.
- **The "elsewhere" evidence is a claim timestamp, not a heartbeat.** A worker that stopped less than
  four ticks ago still counts as serving the job. A per-replica heartbeat table would be exact.
- **Notices go to `controller` and `erp_accountant`, which every shipped pack declares.** A company
  design that renames them gets notices nobody receives (ADR-0500's limit).
- **The dispute fee is booked against cash, not a gateway clearing account.** A deployment that books
  Stripe payouts through a clearing account would want the fee there; there is no setting for it yet.
