# ADR-0604: Declared jobs that did nothing

| Field | Value |
|---|---|
| **Status** | Accepted |
| **Date** | 2026-12-24 |
| **Authors** | CrossEngin engineering |
| **Reviewers** | _self-review_ |
| **Supersedes** | _N/A_ |
| **Superseded by** | _N/A_ |
| **Related** | ADR-0430, ADR-0432, ADR-0500, ADR-0505, ADR-0510, ADR-0541, ADR-0543, ADR-0548 |

## Context

Register item P1.6: the shipped packs declare jobs, and many of them had no handler. ADR-0430 gave
`erp-core` five real handlers and ADR-0541 made jobs run per company, but the industry packs' own
jobs and two `erp-core` connector jobs still did nothing. Before this change, across the eight
built-in packs:

- Six industry-pack reminder jobs had no handler: construction milestones, education enrollments,
  government case deadlines, grocery expiring lots, healthcare appointments, and retail low stock.
- Five industry-pack event jobs had no handler, and nothing emits their events.
- `erp-core-payment-gateway-sync` and `erp-core-shipment-tracking-sync` were declined because no
  payment-gateway or carrier client existed.
- `erp-core-tax-calculation` and `erp-core-crm-lead-enrichment` were declined with reasons that no
  longer described the system. Tax is decided in the write's own transaction since ADR-0432.

Payroll is out of scope here. Another change builds payroll and the payroll-disbursement job.

Measuring the reminders found a problem one level up. Industry-pack entities are granted to that
pack's own roles, and not to `erp_admin`, the compose's only `--job-actor-role`. So a handler for
construction's `Project` would have failed every run with a 403 under the shipped configuration.

## Decision

1. **Every reminder writes through the guarded system writer and raises one notice.** Each of the
   six reminders reads through `TenantEntityAccess` as the job actor and runs per company through
   ADR-0541's job source. It raises one in-app notice (ADR-0500's ledger) to the pack's own role.
   The template is `automation.pack_reminder`, with a closed table of five keys:

   | Key | Notifies | Where it links |
   |---|---|---|
   | `construction_schedule` | `project_manager` | `/e/projects` |
   | `education_enrollments_pending` | `registrar` | `/e/enrollments` |
   | `government_case_sla` | `case_worker` | `/e/cases` |
   | `grocery_expiring_lots` | `grocery_admin` | `/e/perishable-lots` |
   | `retail_low_stock` | `store_manager` | `/e/items` |

   The idempotency key carries a fingerprint of the records found, so a person is told once per new
   set of findings. Healthcare's reminder raises no notice. It marks scheduled encounters more than
   24 hours past as no-shows through the `mark_no_show` transition. Grocery's reminder changes
   nothing. Each handler's partial-coverage note says what it does not do, for example that no
   student, patient or citizen is told, because those people are not notification recipients.

2. **A handler the job actor cannot reach is declined at boot, by name.** `erpJobCoverage` now checks
   the manifest's grants for the job actor roles, with `inherits` expanded. The actor needs `list`
   on every entity the handler reads, the grant for every transition it fires, and `create` for
   every entity it creates. A grant that carries an `abac` obligation counts as not held. When a
   grant is missing, the job is declined with a reason naming the missing grants, and the run is
   never enqueued. This applies to every handler, including ADR-0430's. The compose now passes
   `--job-actor-role` for `project_manager`, `registrar`, `case_worker`, `receiving_clerk` and
   `front_desk` beside `erp_admin`. Jobs act as the union of these roles. The boot line already
   names the roles.

3. **`erp-core-payment-gateway-sync` reads each company's own Stripe account.** It is off unless
   `--payment-gateway-sync` is passed with `PAYMENT_GATEWAY_SECRET` set. The secret comes from the
   environment only (ADR-0301), and a missing or weak secret refuses boot.
   - Each company connects a Stripe **restricted** key with `operate-server payment-gateway
     connect`. A secret key (`sk_`) is refused, because the sync never needs to move money.
   - The key is sealed with AES-256-GCM under an HKDF key derived per tenant from the secret. It is
     stored in `meta.tenant_payment_gateways`, a new catalog table with tenant isolation. That table
     also holds the watermark, the last error and the status.
   - Every 15 minutes the job reads `GET /v1/charges` created since the watermark, oldest first. A
     settled charge whose metadata names an invoice (`crossengin_invoice_id` or
     `crossengin_invoice_number`) in the charge's own currency becomes an inbound card `Payment`.
     The payment is created, submitted and completed through the gateway, so the allocation guard,
     the settlement posting and the invoice's paid mark are exactly those of a person's payment.
   - Stripe's fee becomes `fee_amount` (ADR-0505's fee leg) only when it is in the charge's currency.
   - The charge id goes in `reference`, so a re-read charge is resumed or counted as
     `already_recorded`, never recorded twice.
   - Charges are skipped and counted by reason. The watermark only moves forward. It stops before a
     charge whose write was refused, and before a charge Stripe still reports `pending`.
   - Amounts are built from the integer's digits at the ISO minor unit. The four currencies whose
     Stripe exponent differs from ISO's (ISK, HUF, TWD, UGX) are skipped rather than guessed.

   **Why a Payment and not a bank statement line:** the bank's own statement already brings Stripe's
   payout as one line. ADR-0510's combine flow matches that payout line to the payments that make it
   up. If the sync wrote bank lines, the payout would be counted twice.

4. **`erp-core-shipment-tracking-sync` asks DHL.** It is off unless `--shipment-tracking dhl` is
   passed with `DHL_API_KEY` set. `CarrierTrackingClient` is the interface, and DHL's Shipment
   Tracking Unified API is the one implementation (`GET /track/shipments?trackingNumber=…` with a
   `DHL-API-Key` header).
   - `Shipment` gains `tracking_status` (awaiting pickup, in transit, delivered, exception, not
     reported) and `tracking_status_at`, with Arabic labels.
   - A shipped shipment whose carrier text names DHL is asked about. A changed status is written,
     and a delivered one also gets `delivered_at` and moves through `deliver`.
   - At most `--shipment-tracking-per-run` shipments are asked per company per run (default 5).
     The window moves through them, so each is asked in turn.
   - The key belongs to the deployment, because DHL issues keys to an application, not to each
     shipper. So its daily quota is shared by every company.

5. **Six jobs stay declined, each with a true reason.**
   - `erp-core-tax-calculation`: since ADR-0432, `TaxRule` and `TaxJurisdiction` decide the rate in
     the write's own transaction. An engine would add only address-level US rates and nexus, and no
     engine client exists.
   - `erp-core-crm-lead-enrichment`: no enrichment client exists, and sending a lead's personal data
     to a third party is a consent decision that no setting records.
   - `erp-core-payment-received-handler`: its work is already done by `paymentApplicationEffect`, in
     the payment's own transaction.
   - The five industry event jobs are declined with what is missing:
     - construction's inspection handler: no `Inspection` entity, and nothing emits the event;
     - education's grade-posted handler: nothing emits the event, there is no transcript, and a
       student is not a notification recipient;
     - government's permit-issued handler: `Permit` has no lifecycle, and the write audit (ADR-0428)
       already records the change;
     - healthcare's lab-result handler: no HL7 or FHIR lab client exists;
     - retail's order-placed handler: nothing emits `retail.order_placed`, and an order line names a
       `Product`, which carries no stock.

## Alternatives considered

- **Grant `erp_admin` the industry entities instead of adding job actor roles.**
  - **Pros:** no compose change.
  - **Cons:** it widens a person's authority in every pack to make a background job work.
  - **Why not:** a job should act as the roles the pack gives that work, and the union of roles is
    already how ADR-0430's job actor is expressed.
- **Record Stripe charges as bank statement lines.**
  - **Why not:** the bank statement already brings the payout, so the money would be counted twice.
    Stripe is the evidence of the customer's payment; the bank is the evidence of the payout.
- **Hold the watermark at every unrecordable charge.**
  - **Why not:** a charge naming an invoice that will never exist would stop the sync for ever. Only
    refused writes and pending charges hold it, because those can still change.
- **One notice template per pack.**
  - **Why not:** five templates repeating one shape. One template with a closed key table needs a
    single Arabic table and a single parser.

## Consequences

- **Positive:** 6 of the 11 industry-pack declarations and both connector jobs run. Every one of the
  36 distinct shipped declarations is handled, declined by name, or declined until its flag configures a
  source; the connector test asserts this for all eight packs.
- **Negative:** jobs now act with five more roles. The two connectors call third parties that have
  been tried only against a local stand-in.
- **Neutral:** a handler the job actor's roles cannot reach is now declined at boot rather than
  failing at run time. No shipped deployment loses a job this way, because the compose passes the
  pack roles.
- **Reversibility:** both connectors are off without their flags. The new table and the two
  `Shipment` fields are additive.

## Implementation notes

- **Upgrade, `--store pg`:** apply the catalog as usual. The table and the two fields are additive.
- **Upgrade, `--store pg-columns`:** the compose's `column-schema` one-shot adds the two `Shipment`
  columns.
- **Count pins re-derived:**
  - catalog tables: 179 → 180;
  - references to `meta.tenants`: 129 → 130;
  - the erasure's examined tables move by one, with the new table erased with the company;
  - two new CHECKs in the admission census;
  - three value-set domain declarations.
- **Live check:** PG 16 on port 57007 in compose order: `crossengin apply` (1136 statements),
  `app-role.sql`, then for pg-columns the `column-schema` step, `eraser-role.sql`, and
  `document-indexes` (71 of 71). The API ran as `crossengin_app` on port 47007 with the shipped
  compose `command:` plus `--enable-job-invoke --payment-gateway-sync --shipment-tracking dhl`.
  Stripe and DHL were one local stand-in (`STRIPE_API_BASE_URL`, `DHL_API_BASE_URL`).
- **How runs were started:** the real scheduler fired every job's current tick at boot. To run a job
  again after seeding data, the real producer (`enqueueScheduledJobs`) was called with an earlier
  injected clock, and the API's own worker claimed the run.
- **Results on both stores:**
  - Payment sync, before any connection: `not_connected`.
  - Payment sync, after connecting: three charges read, one payment created and completed
    (120.000 with a fee of 3.800), the invoice marked paid, and a settlement entry of Dr cash
    116.200, Dr bank charges 3.800, Cr AR 120.000. Audit rows name the job and the run. The charge
    with no invoice and the charge naming a missing invoice were counted as skipped.
  - Payment sync, run again from an earlier watermark: `already_recorded`, still one payment.
  - Payment sync, with the key revoked at the stand-in: failed `payment_gateway_refused`
    (non-retryable), `last_sync_error` stored, and the administrators got a failed-job notice.
  - Shipment tracking: the DHL shipment moved to delivered with its status and timestamps, the UPS
    one was counted as another carrier, and an unknown tracking number as not found.
  - Retail low stock: one item below its reorder point, and one notice to `store_manager`, which
    the inbox shows as "1 item to act on". A second run raised none.
  - Construction milestones: an overdue active project, and one notice to `project_manager`.
  - The control: the retail job run for a company not holding the pack failed
    `job_not_served_for_tenant`.
- **Where the stores differed:** on pg-columns the real scheduler raised the retail and construction
  notices first, so the injected runs found the same fingerprint and raised none. That shows both
  the producer and the idempotency.
- **Not run live:** the government and healthcare reminders. Those packs declare
  `phi`/`regulated` fields and are not sellable on `--store pg` without `--allow-plaintext-phi`.
  Their handlers are covered by unit tests only.

## Open questions

| Question | Owner | Deadline |
|---|---|---|
| A charge naming an invoice that does not exist yet is passed after one run; should a person be able to re-sync a window from the console rather than with `payment-gateway connect --since`? | Product | 2027-03-31 |
| A later Stripe refund does not reverse the recorded Payment; read `charge.refunded` events and refund the Payment? | Finance | 2027-03-31 |
| Adyen, FedEx and UPS have no client. | Product | open |
| The DHL free-key quota of 250 calls a day is from DHL's developer documentation and was not confirmed from this environment; neither Stripe nor DHL was called for real. | Operations | before enabling in production |
| The pharma track-and-trace reporting jobs still read `handler_missing` ("registering a handler is the whole remedy") in the per-pack boot lines, which understates that they need authority clients (pre-existing since ADR-0541). | Engineering | 2027-02-28 |
| Government and healthcare reminders are not live-verified (PHI packs on `--store pg`). | Engineering | next pg-columns run with a column secret |

## References

- Stripe API: List charges (`GET /v1/charges`), restricted API keys.
- DHL Shipment Tracking — Unified API (`GET /track/shipments`).
- ADR-0430 (guarded system writer), ADR-0500 (automation notices), ADR-0505 (fee leg), ADR-0510
  (combining payments to a bank line), ADR-0541 (jobs per company).
