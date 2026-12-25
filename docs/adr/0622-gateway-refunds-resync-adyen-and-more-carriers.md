# ADR-0622: Gateway refunds, re-sync from Settings, Adyen, and FedEx and UPS tracking

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-25 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _self-review_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0301, ADR-0313, ADR-0419, ADR-0429, ADR-0505, ADR-0541, ADR-0543, ADR-0554, ADR-0604 |

## Context

ADR-0604 gave two declared jobs real work: `erp-core-payment-gateway-sync` reads each company's own
Stripe account and records a settled charge that names an invoice as a completed Payment, and
`erp-core-shipment-tracking-sync` asks DHL where each shipped shipment is. It left five open
questions, and four of them are this ADR's:

1. **A later Stripe refund did not reverse the recorded Payment.** The sync read each charge once.
   A refund made in Stripe afterwards left the invoice reading paid in the ERP while the money had
   gone back to the customer, and nothing reported the difference.
2. **A charge that named an invoice not yet entered was passed after one run.** The only way to read
   the window again was `operate-server payment-gateway connect --since`, a shell command a
   workspace administrator cannot run.
3. **Adyen, FedEx and UPS had no client.** The job description says "Stripe/Adyen"; the shipment
   job could only ask DHL.
4. **The pharma track-and-trace reporting jobs' per-pack boot lines said `handler_missing`**, whose
   sentence ends "the behaviour has to be registered by the deployment". That is false: the work is
   served by `--track-trace` (ADR-0543), and this binary declines the jobs on purpose. The
   deployment-wide line was already right, because `erp-core-shipment-tracking-sync` is in the
   declined list too; the per-pack survey never looked at that list.

## Decision

### 1. A Stripe refund reverses the recorded Payment, by state, never more than Stripe refunded

The sync now reads `charge.refunded` events too (`GET /v1/events?type=charge.refunded`, from its own
watermark, `meta.tenant_payment_gateways.refunds_synced_through`). Each event carries the charge's
**cumulative** refunded total, so for each charge only the largest total read matters, and the ERP is
brought to what the charge kept, `amount_captured − amount_refunded`.

A completed Payment is locked (ADR-0419), and `refund` is a whole-payment transition. So a partial
refund is recorded the way an accountant would: a **replacement** Payment for the kept amount is
recorded and completed first (reference `<charge>~r<refunded total>`, the original's invoice, account
and method, and Stripe's fee where it still fits under the kept amount), and then every other
completed payment of that charge is refunded through `refund`, whose reversal posting and the
invoice's re-opening are the existing ones (ADR-0429, ADR-0475). A full refund records no replacement
and refunds the rest.

The rule that makes it safe is **compare state, not count events**:

- If a replacement for this refund total already exists and is refunded, a later refund superseded
  it: nothing to do.
- Otherwise, if the completed payments of the charge already hold no more than the kept amount, the
  ERP already reflects this refund or a later one: nothing to do.

So an event read twice, a stale event carrying a smaller total, and a refund Stripe already reported
when the charge was first recorded (the charge pass records the net amount) change nothing, and the
ERP is only ever brought **down to** what Stripe kept. Replacement first, because a run stopped half
way then leaves the ERP holding more than the charge kept, which the next run finishes, and never
less. A draft or pending payment a stopped run left is finished before anything is compared, so it is
not read as nothing. A replacement found rather than made only refunds what is older than it (the
original, earlier replacements), so a later refund's replacement left beside it by a stopped run is
kept rather than refunded.

The refund watermark stops at the earliest event of any charge whose refund could not be brought into
line (a refused write), so the next run asks again. A refund on a charge the ERP never recorded, or
from the other Stripe environment, is counted and passed. If the events cannot be read at all, the
charge pass still records, the refund watermark does not move, and the run fails retryably
(`payment_gateway_refunds_unavailable`). A chargeback (a dispute) is not a refund and is left to a
person.

Stripe keeps events for 30 days, so a refund older than that, never read, is not found by a re-sync.
The restricted key now needs read access to Charges and Events.

### 2. Re-sync from Settings → Payment gateway

`GET /v1/admin/payment-gateways` lists the company's connections (never the sealed key: the last four
characters only) and `POST /v1/admin/payment-gateways/{provider}/resync` moves the watermark **back**
so the next run reads a window again, then enqueues a run now. Stripe takes `{since}` (an ISO instant
with an offset) and moves both the charge and refund watermarks there; Adyen takes `{fromBatch}`.

- Who: a person holding an `--admin-role` role. An api-key or an agent names no person and is refused
  (`principal_names_no_person`), because the act is recorded against a person.
- Only back: a re-sync that would move forward is refused (`payment_gateway_resync_forward`), because
  moving forward skips charges nobody recorded; back at most 366 days
  (`payment_gateway_resync_too_old`). A disabled connection is refused (`payment_gateway_disabled`),
  an unconnected provider is 404 (`payment_gateway_not_connected`).
- Recorded first: an audit row `finance.payment_gateway.resync_requested` (entity `PaymentGateway`,
  the provider, the person, the watermark before and after) is written **before** the watermark moves,
  and a re-sync that cannot be recorded is refused 503 (ADR-0313's rule).
- The run is a real job run: `enqueueJobRunNow` (in `workflow-runtime-pg`) inserts one pending row for
  the company's own declaration, due now, under the tenant's context, idempotent per request. The
  worker claims it under the job's limits and its writes carry the job's origin, so the handler cannot
  tell it from a scheduled tick. If the job does not run for that company the answer says so
  (`run.kind: "not_enqueued"`) rather than refusing; the watermark has moved, and the next tick reads
  the window.

Re-reading is safe because every payment carries its gateway reference and a re-read one is counted,
never recorded twice (ADR-0604), and a re-read refund is applied by state (§1).

**A run can no longer undo a re-sync.** The sync used to set the watermark to `GREATEST(old, new)`, so
a run that started before a person rewound the watermark and finished after would push it forward
again. `recordSync` now moves each watermark only if it still holds the value the run read when it
started (`IS NOT DISTINCT FROM`), and only forward.

**One run per company at a time.** `erp-core-payment-gateway-sync`'s concurrency is now 1 (it was 5).
A run records payments and refund replacements by reference, `Payment.reference` is not unique, and a
re-sync makes a run beside a scheduled tick ordinary; two runs at once could both find a reference
unrecorded. The claim limit is enforced per company per job (ADR-0554).

The console page is `/admin/payment-gateway` (English and Arabic), linked from the sidebar beside the
other Settings pages. Connecting a key is still a command-line act, where the key is read from the
environment and never passes through a browser (ADR-0301).

### 3. Adyen, from the settlement details report; FedEx and UPS

**Adyen** (`payment-gateway-adyen.ts`) reads the **Settlement details report**, one CSV per settlement
batch, downloaded from
`/reports/download/MerchantAccount/{merchantAccount}/settlement_detail_report_batch_{n}.csv` with a
report user's API key in `x-API-key`. Chosen over Adyen's webhooks because:

- it is a pull, like the Stripe client: no public endpoint, no HMAC key per company, no event lost
  while the API is down, and re-reading a batch is how a person re-syncs (§2);
- it contains only what was **settled** (`Settled`, `Refunded`), so a payment lands when the money
  does, which matches what an accountant books, where an authorisation webhook would not.

The cost is latency: a batch closes on Adyen's schedule (usually daily), so Adyen payments land a day
after settlement, where Stripe's land within 15 minutes.

The company connects with `operate-server payment-gateway connect --provider adyen
--merchant-account <code> --first-batch <n> [--environment test|live]`, the key from
`ADYEN_REPORT_API_KEY`; the key and merchant account are sealed together under the existing
per-company seal. Each run reads at most 10 batches after the cursor
(`meta.tenant_payment_gateways.settled_batch_through`); a batch Adyen has not generated yet (404) ends
the reading. The report is parsed strictly: a missing required column, a row for another merchant
account or another batch, or an amount finer than the currency's ISO minor unit refuses the whole
batch, and a batch with any refused write stops the cursor before it. A `Settled` row whose merchant
reference names an invoice (its number, else its id) is recorded as a Payment exactly as a Stripe
charge is, with Adyen's fees (commission, markup, scheme fees, interchange) as `fee_amount` when they
are in the payment's currency. A `Refunded` row is applied to the payment its PSP reference was
recorded as, by the same state rule as §1, keyed by its own modification reference
(`<psp>~<modification>`); Adyen reports each refund's own amount, so the kept amount is what the
payment holds less the refund. `ADYEN_REPORTS_BASE_URL` points it at a stand-in.

**FedEx** (`buildFedexTrackingClient`): an OAuth client-credentials token from `/oauth/token`, cached
until a minute before it expires, then `POST /track/v1/trackingnumbers`; FedEx's documented status
codes mapped onto the shipment's tracking status. **UPS** (`buildUpsTrackingClient`): an OAuth token
from `/security/v1/oauth/token` with Basic authentication, then `GET /api/track/v1/details/{number}`
with `transId` and `transactionSrc`. UPS gives a local date and time with no zone, so a UPS status is
recorded without an instant rather than with a guessed one. `--shipment-tracking` is repeatable
(`dhl`, `fedex`, `ups`); each named carrier needs its credentials (`FEDEX_CLIENT_ID`,
`FEDEX_CLIENT_SECRET`, `UPS_CLIENT_ID`, `UPS_CLIENT_SECRET`, with `*_API_BASE_URL` for a stand-in), or
the boot is refused naming the missing variable. Each shipment is asked of the carrier its carrier
text names; one carrier's quota or outage answer stops the run, retryably.

**All three clients and the Stripe refund pass are written from the providers' public documentation
and tested against local stand-ins only. None was called for real.**

### 4. A declined job's boot line says it is declined

`formatUnservableJobFinding` prints a job this binary declines on purpose as
`<job> (declined by this binary, not a missing handler): <reason>`, for both the deployment's own
survey and each sellable pack's. The pharma RSD, Tatmeen and EDA reporting jobs now name
`--track-trace` and say their transport is unverified.

## Alternatives considered

- **Count refunds rather than compare state.** Refund the Payment once per `charge.refunded` event.
  - **Why not:** Stripe sends one event per refund, carrying the cumulative total, and a re-sync or a
    retry re-reads events. Counting would refund twice on a re-read; comparing what the ERP holds
    with what Stripe kept cannot.
- **Edit the completed Payment's amount down.** Simpler than a replacement.
  - **Why not:** a completed payment is locked (ADR-0419) and has posted; editing it would leave the
    general ledger disagreeing with the payment. Replacement-then-refund uses the existing postings.
- **Run the re-sync inline in the request.** Read Stripe while the person waits.
  - **Why not:** the run would not carry the job's origin or limits, could take long on a big window,
    and would race a scheduled tick. Enqueuing a real run keeps one code path.
- **Adyen webhooks (`AUTHORISATION`, `REFUND`).** Real time.
  - **Why not:** needs a public endpoint and an HMAC key per company, loses events while the API is
    down, and reports authorisations rather than settlements; see §3.
- **Lower the concurrency only for runs a re-sync enqueues.** Keep 5 for scheduled ticks.
  - **Why not:** the limit is per job, and a duplicate from two scheduled runs is the same defect.

## Consequences

- **Positive:** an invoice whose card payment was refunded in Stripe or Adyen reads open again in the
  ERP, without a person noticing; an administrator can re-read a window; Adyen merchants and FedEx and
  UPS shippers are served.
- **Negative:** the Stripe restricted key needs Events read access as well; Adyen payments land a day
  after settlement; refunds older than Stripe's 30-day event retention are not found; a chargeback is
  still a person's to record.
- **Neutral:** a partial refund leaves two payments on the invoice (the refunded original and the
  completed replacement), with their reversal and settlement entries, rather than one edited payment.
- **Reversibility:** the two new columns are nullable and additive; dropping the routes or the Adyen
  provider is a code change. A Payment a refund recorded is an ordinary payment.

## Implementation notes

- Catalog: `meta.tenant_payment_gateways` gains `refunds_synced_through TIMESTAMPTZ` and
  `settled_batch_through INTEGER CHECK (settled_batch_through >= 0)`, and its provider CHECK admits
  `adyen`. On an existing deployment the provider CHECK is a widening (the old value set is contained
  in the new), which the reconciler plans once it proves it (ADR-0363); this was checked on a fresh
  database only, not on an upgraded one.
- Stripe refund replacement references are `<charge>~r<cumulative refunded, in Stripe's minor
  units>`; Adyen's are `<psp>~<modification reference>`. Both must fit `Payment.reference`
  (`refund_reference_too_long` otherwise).
- Live check, on PostgreSQL 16 as `crossengin_app` with the shipped compose command plus
  `--payment-gateway-sync`, `PAYMENT_GATEWAY_SECRET` and `STRIPE_API_BASE_URL` pointing at a local
  Stripe stand-in: a company with an `erp_admin` and an `erp_viewer`, an invoice of 100.00 sent, and
  Stripe connected with `payment-gateway connect`. Then: the list answered `connections: []` before
  connecting and 403 for the viewer; a re-sync by the admin answered 200 with an enqueued run, by the
  viewer 403, forward 422; the run recorded one completed Payment of 100.000 with a 3.200 fee and the
  invoice read `paid`. A partial refund of 40.00 then recorded a replacement `~r4000` of 60.000,
  refunded the original, and the invoice read `sent`; a repeat re-sync changed nothing
  (`refund_already_applied`); a full refund refunded the replacement and recorded nothing new, with
  both reversals posted. Each re-sync left one audit row naming the person. An Adyen re-sync with no
  Adyen connection answered 404, and the bootstrap api-key was refused. The pharma reporting jobs'
  boot lines read "declined by this binary". Adyen, FedEx and UPS were not run live; they are covered
  by unit tests against local stand-ins.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| Neither Stripe, Adyen, FedEx nor UPS was called for real; the request shapes and status codes are from their public documentation. | Operations | before enabling in production |
| A refund older than Stripe's 30-day event retention is never found; should the sync also read `GET /v1/refunds` for a window? | Finance | 2027-03-31 |
| A chargeback (dispute) is not reversed; record it as a refund, or notify a person? | Finance | 2027-03-31 |
| A re-sync enqueues a run even when no replica runs the job worker; the answer says `enqueued` and nothing claims it. | Engineering | 2027-02-28 |
| UPS reports a local time with no zone, so a UPS status is recorded without an instant. | Product | open |
| `Payment.reference` is not unique; concurrency 1 prevents the job duplicating a payment, but a person can still record one by hand with the same reference. | Finance | open |

## References

- Stripe API: List events (`GET /v1/events`), `charge.refunded`, List charges, restricted keys.
- Adyen: Settlement details report, Reports download API.
- FedEx Developer Portal: OAuth, Track API. UPS Developer Portal: OAuth client credentials, Tracking
  API.
- ADR-0604 (the jobs this extends), ADR-0419 (locked documents), ADR-0429 (reversals), ADR-0505 (fee
  leg), ADR-0543 (track-and-trace), ADR-0554 (claim limits).
