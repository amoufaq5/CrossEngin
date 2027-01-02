import { resolvedFieldNames } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel";
import {
  pvAddDays,
  approveClassTransitions,
  currencyMinorUnits,
  deadlineStanding,
  exchangeRateSourceRank,
  financeAccountCodeIsSet,
  functionalCurrencyOf,
  isApproveClassTransition,
  parseDecimal,
  ReadCeilingExceeded,
  reconcilePharmaLotBalances,
  type EntityRecord,
  type EntityStore,
  type ListFilter,
  type SettingsStore,
  type SystemEntityAccess,
  type SystemWriteResult,
  type TenantEntityAccess,
  TenantNotWritable,
  TenantStandingUnknown,
  type TenantStandingReader,
  unplannedCaseDeadline,
} from "@crossengin/operate-runtime";
import type {
  JobHandlerContext,
  JobHandlerProvider,
  JobHandlerResult,
} from "@crossengin/workflow-runtime-pg";

import {
  buildActivityDueDispatch,
  buildLotBalanceDriftDispatches,
  buildPackReminderDispatches,
  type PackReminderKey,
  buildPaymentDisputeDispatches,
  buildPvDeadlineDispatches,
  type NoticeRecorder,
  type PaymentDisputeStage,
  type PvDeadlineNotice,
} from "./automation-notices.js";
import type { CarrierName, CarrierTrackingClient } from "./carrier-tracking.js";
import {
  chargeInvoiceRef,
  GatewayKeyUnopenable,
  STRIPE_DISPUTE_OUTCOME,
  STRIPE_EVENT_RETENTION_SECONDS,
  STRIPE_READ_OVERLAP_SECONDS,
  StripeUnavailable,
  stripeAmountToDecimal,
  type PaymentDisputeStatus,
  type PaymentGatewayProvider,
  type StripeCharge,
  type StripeDispute,
  type StripeGatewayEvent,
  type StripePayout,
  type StripePayoutTransaction,
  type StripeRefund,
} from "./payment-gateway.js";
import {
  ADYEN_BATCHES_PER_RUN,
  AdyenUnavailable,
  type AdyenSettlementRow,
} from "./payment-gateway-adyen.js";
import {
  nextDisputeStatus,
  PAYMENT_DISPUTE_LIST_LIMIT,
  PENDING_PAYOUT_ITEM_LIMIT,
  PENDING_PAYOUT_ITEM_MAX_AGE_DAYS,
  type PendingPayoutItem,
  type AdyenGatewaySource,
  type OpenedAdyenGateway,
  type OpenedPaymentGateway,
  type PaymentDisputeLedger,
  type PaymentDisputeRecord,
  type PaymentGatewaySource,
} from "./payment-gateway-store.js";
import {
  FxRatesUnavailable,
  pegDrift,
  resolveFxRate,
  type FxRatesPlan,
  type FxRatesSnapshot,
  type FxRatesSourceName,
} from "./fx-rates.js";

/**
 * Real handlers for the `erp-core` job declarations whose work the shipped entities can express,
 * and the stated reason for every one they cannot.
 *
 * **Every write goes through the gateway's own handlers**, never the store: a job holds a
 * `TenantEntityAccess` from `@crossengin/operate-runtime`'s system writer, which dispatches to the
 * very handler a request is served by. So the double-entry guard refuses an unbalanced depreciation
 * entry, the document locks hold, a state moves only by a transition, the recognition GL posting a
 * transition triggers is posted, and the audit row is written in the write's own transaction —
 * filed under the job run, naming no person. Authority is the deployment's `--job-actor-role`,
 * checked against the manifest's grants like any principal's.
 *
 * Every handler is **idempotent by a marker on the record it writes**, because the queue retries a
 * failed run and a re-run of a half-finished one must finish it rather than repeat it: a
 * depreciation entry's memo, an invoice's notes, a stock movement's reference, a reorder PO's notes.
 */

/** Rows one read may return before the run refuses rather than act on a prefix (ADR-0367). */
export const JOB_READ_CEILING = 20_000;

/** Why a declared job has no handler in this binary. */
export interface JobHandlerAbsence {
  readonly jobId: string;
  readonly reason: string;
}

/**
 * The `erp-core` declarations this binary deliberately serves with no handler, each with the fact
 * that decides it. Written down so the boot line can say *why* rather than only *that*, and so a
 * handler is never added for one of them by someone reading "unserved" as "unfinished".
 */
export const ERP_JOB_ABSENCES: Readonly<Record<string, string>> = Object.freeze({
  "erp-core-tax-calculation":
    "would call an external tax engine (Avalara/TaxJar) on quote send; the tax itself does not wait on it — since ADR-0432 each line's TaxRule and TaxJurisdiction decide the rate in force in the write's own transaction and a header total that disagrees is refused — and what an engine would add (address-level US sales-tax rates, nexus) has no client in this repository",
  "erp-core-crm-lead-enrichment":
    "would send each new lead's company and contact to a firmographics provider (Clearbit/ZoomInfo) and write back what it answers; no enrichment client exists in this repository, and sending a lead's personal data to a third party is a tenant's consent decision no setting records, so a person fills those fields",
  "erp-core-payroll-disbursement":
    "pushes net pay to a banking provider; no banking client exists in this repository — payroll itself is served (ADR-0606): an approved run's salary transfer file (Saudi WPS, Emirati SIF, UK Bacs Standard 18 since ADR-0618) is downloaded from GET /v1/payroll/runs/{id}/payment-file and uploaded to the bank by a person, who then records it with the run's pay transition; the declared event erp.payroll_approved also has no producer (a run's approval is the payrollrun transition, not that name)",
  // ── pack-erp-pharma (ADR-0533, ADR-0543) ── the reporting these three name is done, but not by a
  // job: `--track-trace` queues each serialised event in the document's own transaction and drains
  // the outbox on a server scheduler across every tenant, because a pack sold per company gets no
  // manifest jobs (ADR-0523) and an outbox row must commit with the document that owes it.
  "erp-pharma-rsd-reporting":
    "served by --track-trace (ADR-0543), not by this job: each serialised pack event is queued for the SFDA Drug Track and Trace System (RSD) in the document's own transaction and submitted by the outbox drain; the RSD transport is a reference shape not verified against SFDA",
  "erp-pharma-tatmeen-reporting":
    "served by --track-trace (ADR-0543), not by this job: serialised supply-chain events are queued for the UAE Tatmeen platform and submitted by the outbox drain; Tatmeen publishes no specification, so its transport is a reference shape",
  "erp-pharma-eda-reporting":
    "served by --track-trace (ADR-0543), not by this job: serialised supply-chain events are queued for the Egyptian Drug Authority's track-and-trace system (EDA) as EPCIS 1.2 XML and submitted by the outbox drain; not verified against the EDA",
  // ── end pack-erp-pharma ──
  "erp-core-payment-received-handler":
    "its work — applying a payment to the invoice it names and marking the invoice paid once covered — is already done in the same transaction as the Payment write by paymentApplicationEffect, so a handler would apply every payment twice; its event name also has no producer",
  // ── industry packs (ADR-0604) ── the event-triggered declarations. Each event name is spelled
  // `<pack>.<act>`, which the entity-event producer (`<entity>.<verb>`) never emits, and the work each
  // describes has no entity or no channel to do it with — so a handler would never be enqueued and
  // would have nothing honest to do if it were.
  "erp-construction-inspection-completed-handler":
    "the pack declares no Inspection entity, so nothing records an inspection and nothing emits construction.inspection_completed; advancing a work order on an inspection is a person's transition today",
  "erp-education-grade-posted-handler":
    "nothing emits education.grade_posted (the producer would emit enrollment.completed for the same moment), the pack declares no transcript to update — a grade is a field on the Enrollment a person already wrote — and a student's address is not a notification recipient, so there is no one to tell",
  "erp-government-permit-issued-handler":
    "Permit has no lifecycle, so nothing emits government.permit_issued; the audit row its description asks for is already written for every Permit write by the write audit (ADR-0428), and a citizen's address is not a notification recipient, so the confirmation email has no channel",
  "erp-healthcare-lab-result-received-handler":
    "its event comes from a lab integration, and no lab client (HL7 v2 or FHIR) exists in this repository to receive one; a clinician records the Observation",
  "erp-retail-order-placed-handler":
    "nothing emits retail.order_placed (the producer emits salesorder.placed), decrementing stock per order line has nothing to decrement — retail's OrderLine names a Product, which carries no stock, while stock is kept per inventory Item — and a customer_email is not a notification recipient, so the confirmation has no channel",
});

type Operation = { readonly entity: string; readonly transition: string };

interface HandlerRequirements {
  /** Entity → the fields the handler reads or writes on it. */
  readonly fields: Readonly<Record<string, readonly string[]>>;
  /** Lifecycle transitions the handler fires. */
  readonly transitions: readonly Operation[];
  /** Entities whose records the handler creates, which a person may later have to approve. */
  readonly creates: readonly string[];
}

/**
 * Declarations served only when the deployment names the outside source their work reads, with the
 * sentence that says so when it does not (ADR-0503). Kept apart from {@link ERP_JOB_ABSENCES}
 * because the remedy is a flag rather than code.
 */
export const ERP_JOB_SOURCE_ABSENCES: Readonly<Record<string, string>> = Object.freeze({
  "erp-core-payment-gateway-sync":
    "records a company's settled Stripe or Adyen card payments against the invoices they name, and the refunds made on them, and payment-gateway sync is not configured; pass --payment-gateway-sync with PAYMENT_GATEWAY_SECRET set, and connect each company's account with 'operate-server payment-gateway connect' (ADR-0604, ADR-0622)",
  "erp-core-shipment-tracking-sync":
    "asks a carrier where each shipped shipment is, and carrier tracking is not configured; pass --shipment-tracking dhl, fedex or ups (repeatable) with that carrier's credentials set (ADR-0604, ADR-0622)",
  "erp-core-fx-rate-refresh":
    "pulls daily rates from an outside source and none is configured; pass --fx-rates-source ecb to record the European Central Bank's reference rates, and --fx-rates-source openexchangerates (with OPENEXCHANGERATES_APP_ID) for the currencies the ECB does not quote",
  "erp-core-einvoice-submission":
    "submits e-invoices to ZATCA or a UAE accredited service provider, and e-invoicing is not configured; pass --einvoicing with EINVOICE_SECRET set (ADR-0530, ADR-0531)",
  "erp-core-bank-statement-import":
    "syncs bank statement lines from each linked bank feed, and bank feeds are not configured; pass --bank-feeds with BANK_FEED_SECRET set (ADR-0616) — until then a person imports the bank's CAMT.053, MT940 or CSV export through POST /v1/bank-statements/import (ADR-0504)",
});

/** Whether the outside source a {@link ERP_JOB_SOURCE_ABSENCES} declaration needs is configured. */
function sourceConfigured(jobId: string, options: ErpJobCoverageOptions): boolean {
  if (jobId === "erp-core-fx-rate-refresh") return options.fxRatesSources.length > 0;
  if (jobId === "erp-core-einvoice-submission") return options.einvoicing === true;
  if (jobId === "erp-core-payment-gateway-sync") return options.paymentGatewaySync === true;
  if (jobId === "erp-core-shipment-tracking-sync")
    return (options.shipmentTracking ?? []).length > 0;
  if (jobId === "erp-core-bank-statement-import") return options.bankFeeds === true;
  return false;
}

/** What a handler in this module actually performs, where its declaration promises more. */
const PHARMA_ALERT_NOTE =
  "counts what it finds into the run's output in meta.job_runs; it raises no in-app notice (ADR-0500's notices cover failed runs and the unusual-entries scan, and these alerts have no notice template — only the pharmacovigilance deadlines do, ADR-0544); on a deployment selling the pack per company it runs for each company holding the pack, and stops while the pack is lapsed (ADR-0541)";

const PARTIAL_COVERAGE: Readonly<Record<string, string>> = Object.freeze({
  "erp-pharma-lot-expiry-alert": PHARMA_ALERT_NOTE,
  "erp-pharma-licence-expiry-alert": PHARMA_ALERT_NOTE,
  "erp-pharma-registration-expiry-alert": PHARMA_ALERT_NOTE,
  "erp-pharma-recall-follow-up": PHARMA_ALERT_NOTE,
  "erp-pharma-lot-balance-reconciliation":
    "checks at most 500 batches a run, a window that moves through the batches by date so every batch is checked within ceil(batches / 500) days, and counts the rest as not checked; tells the tenant's qualified persons and inventory managers once per distinct set of disagreements only where the deployment has a notification store; never rewrites a balance (ADR-0549); on a deployment selling the pack per company it runs for each company holding the pack and stops while the pack is lapsed (ADR-0541)",
  "erp-pharma-pv-deadlines":
    "raises an in-app notice to the tenant's pharmacovigilance officers two days before a reporting deadline and again when it is missed (and to its administrators when missed) only where the deployment has a notification store; without one it counts into the run's output alone; on a deployment selling the pack per company it runs for each company holding the pack and stops while the pack is lapsed (ADR-0541)",
  "erp-core-payment-gateway-sync":
    "records a settled Stripe charge only when its metadata names an invoice (crossengin_invoice_id or crossengin_invoice_number), and an Adyen settled row only when its merchant reference names one (its number, else its id), in the payment's own currency; records the provider's fee only when it is in that currency; reads each charge once — one naming an invoice that does not exist yet is counted and passed, and a person records it or re-syncs the window from Settings (ADR-0622); a later refund reverses the recorded payment by recording what the charge kept and refunding the rest (a window older than Stripe's 30-day event retention is also read from Stripe's refund and dispute lists), and carries the provider's fee onto the replacement only where it still fits; a dispute or chargeback raises a notice to the finance roles, a lost Stripe dispute and every Adyen chargeback reverse the payment the same way and book the dispute fee to bank charges once, against the gateway clearing account when finance.paymentGatewayClearingAccountCode names one and cash otherwise (ADR-0630, ADR-0639); money Stripe gives back after a lost dispute is recorded again once, and an Adyen ChargebackReversed row closes the chargeback it reverses when its Dispute Reference, or the payment's one unreversed chargeback, says which (ADR-0639), and otherwise only the one open chargeback of its amount and currency, leaving it unmatched and named when that is not exactly one; with finance.paymentGatewayClearingAccountCode set, a card payment waits in that clearing account until an automatic Stripe payout or an Adyen batch with a MerchantPayout row says it was paid out, and a manual Stripe payout is named and not traced; a dispute fee Stripe returns on a win is reversed once (ADR-0649); a payout that later fails or is canceled is read again for 14 days and undoes what it marked, a refund or chargeback after a payout stays in clearing until the payout that deducted it is traced, a charge a payout names before the ERP records it is marked when it is recorded (items wait at most 180 days, 1000 a gateway), and an Adyen batch carrying no payout is traced through the later batch whose payout received its balance when the report's Modification Merchant Reference column says so (ADR-0658); a dispute fee booked to the clearing account leaves cash with the payout that carried the dispute and comes back if that payout fails (ADR-0664); the Stripe and Adyen clients have been verified against local stand-ins only",
  "erp-core-shipment-tracking-sync":
    "asks the configured carriers (DHL, FedEx, UPS) only about shipments in 'shipped' whose carrier text names one of them; it records the carrier's status and moves a delivered shipment to 'delivered', and asks at most --shipment-tracking-per-run shipments a run against each carrier's deployment-wide credentials, whose quota every company shares; UPS's GMT time is recorded as the status instant, and where UPS gives only a local time with no zone it is kept as tracking_status_local_time and no instant is invented (ADR-0630); every carrier client has been verified against a local stand-in only",
  "erp-construction-milestone-reminder":
    "tells the tenant's project managers, once per distinct set, about active projects past or within 14 days of their target completion and work orders scheduled for a past date, only where the deployment has a notification store; the subcontractor is not told (a subcontractor's contact_email is not a notification recipient), and no milestone entity exists, so the target completion date stands for one",
  "erp-education-enrollment-reminder":
    "tells the tenant's registrars, once per distinct set, about enrollments still 'enrolled' (never activated), only where the deployment has a notification store; the email to the students its description promises is NOT sent — a student's address is not a notification recipient — and the pack records no enrollment hold or registration deadline, so 'not yet activated' is the one fact it reads",
  "erp-government-case-sla-reminder":
    "tells every case worker, once per distinct set, about open cases past or within 24 hours of their SLA due time, only where the deployment has a notification store; a case names no assignee, so the whole role is told rather than 'the assigned case worker'",
  "erp-grocery-expiring-lots-reminder":
    "tells the tenant's grocery administrators, once per distinct set, about received or shelved lots expiring within three days or already expired, only where the deployment has a notification store; it marks nothing down and expires nothing",
  "erp-healthcare-appointment-reminder":
    "moves an encounter still 'scheduled' a day after its time to 'no_show' and counts the next 24 hours' encounters; the reminder to the patient its description promises is NOT sent — a patient's email and phone are phi and no channel addresses a patient",
  "erp-retail-low-stock-reminder":
    "tells the tenant's store managers, once per distinct set, about active items whose stock on hand across warehouses is below their reorder point, only where the deployment has a notification store; a retail Product carries no stock or reorder point, so it reads the inherited inventory Items and StockLevels (erp-core-inventory-reorder drafts the purchase orders for the same items)",
  "erp-core-overdue-invoice-reminder":
    "moves past-due invoices to 'overdue'; the reminder email its description promises is NOT sent — an account's billing_email is not a notification recipient and no channel addresses it",
  "erp-core-depreciation-run":
    "posts straight-line depreciation only; an asset declared declining_balance or units_of_production is counted and skipped, and the run refuses until the tenant's depreciationExpenseAccountCode and accumulatedDepreciationAccountCode settings name real accounts; a missed month is caught up only after the asset's latest posted one and at most 12 months back, and a month closed before its charge posted is posted in the run's own month",
  "erp-core-sales-order-to-invoice":
    "needs each tenant's finance.defaultPaymentTermsDays: an Account carries no payment terms, so that setting is the invoice's only due_date, and an order of a tenant without it fails payment_terms_unconfigured with nothing written",
  "erp-core-work-order-completion":
    "writes the issue and receipt stock movements, which move each StockLevel and post at standard cost against the inventory variance account (there is no work-in-progress account); a component issue that would take stock below zero is refused unless the tenant's inventory.allowNegativeStock is set, and the finished good is then not received until a later run consumes it, and an item with no standard_cost moves quantity and posts nothing",
});

const REQUIREMENTS: Readonly<Record<string, HandlerRequirements>> = Object.freeze({
  // ── pack-erp-pharma (ADR-0533) ── read and report; they write nothing.
  "erp-pharma-lot-expiry-alert": {
    fields: { PharmaLot: ["qa_status", "expires_on"] },
    transitions: [],
    creates: [],
  },
  "erp-pharma-licence-expiry-alert": {
    fields: {
      CustomerLicence: ["account_id", "licence_type", "status", "valid_from", "expires_on"],
      PharmaCustomer: ["account_id"],
    },
    transitions: [],
    creates: [],
  },
  "erp-pharma-registration-expiry-alert": {
    fields: { ProductRegistration: ["status", "expires_on"] },
    transitions: [],
    creates: [],
  },
  "erp-pharma-recall-follow-up": {
    fields: { Recall: ["state"], RecallImpact: ["recall_id", "status"] },
    transitions: [],
    creates: [],
  },
  // Reads the stored balances and everything they are derived from; writes nothing (ADR-0549).
  "erp-pharma-lot-balance-reconciliation": {
    fields: {
      PharmaLot: ["pharma_product_id", "item_id", "lot_number", "expires_on"],
      PharmaLotBalance: ["pharma_lot_id", "warehouse_id", "quantity_on_hand", "quantity_allocated"],
      StockMovement: ["item_id", "warehouse_id", "lot_number", "movement_type", "quantity"],
      ReceiptLot: ["goods_receipt_id", "pharma_lot_id", "quantity"],
      ShipmentLot: ["shipment_id", "pharma_lot_id", "quantity"],
      GoodsReceipt: ["status", "warehouse_id"],
      Shipment: ["state", "warehouse_id"],
    },
    transitions: [],
    creates: [],
  },
  // Reads and notifies; writes no entity record (ADR-0544).
  "erp-pharma-pv-deadlines": {
    fields: {
      SafetyCase: [
        "state",
        "case_kind",
        "day_zero",
        "country_of_occurrence",
        "expectedness",
        "results_in_death",
        "life_threatening",
        "hospitalisation",
        "disability",
        "congenital_anomaly",
        "other_medically_important",
      ],
      SafetyCaseSubmission: ["case_id", "follow_up_id", "state", "due_on"],
      SafetyCaseFollowUp: ["case_id", "received_on", "significant"],
    },
    transitions: [],
    creates: [],
  },
  // ── end pack-erp-pharma ──
  "erp-core-einvoice-submission": {
    // Writes no entity record: it submits stored e-invoices and records what the authority answered.
    fields: { Invoice: ["invoice_number", "state", "document_type"] },
    transitions: [],
    creates: [],
  },
  // Reads and tells; writes nothing (ADR-0565).
  "erp-core-activity-due-reminder": {
    fields: { Activity: ["state", "due_at", "owner_user_id", "created_by"] },
    transitions: [],
    creates: [],
  },
  // Syncs every linked bank feed of the run's company (ADR-0616): the provider's booked lines become
  // statement lines through the same create a file import makes, and a booked closing balance a
  // statement record.
  "erp-core-bank-statement-import": {
    fields: {
      BankAccount: ["currency", "account_identifier"],
      BankStatementLine: ["bank_account_id", "external_id", "booking_date", "amount", "currency"],
    },
    transitions: [],
    creates: ["BankStatementLine"],
  },
  "erp-core-fx-rate-refresh": {
    fields: {
      Currency: ["code", "is_active"],
      ExchangeRate: [
        "from_currency_id",
        "to_currency_id",
        "rate_type",
        "rate_date",
        "rate",
        "source",
        "basis",
      ],
    },
    transitions: [],
    creates: ["ExchangeRate"],
  },
  // Anonymises talent-pool candidates whose consent has lapsed (ADR-0564); the transition's own
  // effect blanks the candidate's personal fields and those of their applications and interviews.
  "erp-core-talent-pool-expiry": {
    fields: { Candidate: ["pool_status", "pool_consent_expires_on"] },
    transitions: [{ entity: "Candidate", transition: "anonymise" }],
    creates: [],
  },
  "erp-core-overdue-invoice-reminder": {
    fields: { Invoice: ["state", "due_date"] },
    transitions: [{ entity: "Invoice", transition: "mark_overdue" }],
    creates: [],
  },
  "erp-core-depreciation-run": {
    fields: {
      FixedAsset: [
        "state",
        "acquisition_date",
        "acquisition_cost",
        "depreciation_method",
        "useful_life_months",
        "salvage_value",
      ],
      JournalEntry: ["entry_date", "source", "memo", "state"],
      JournalLine: [
        "journal_entry_id",
        "ledger_account_id",
        "debit",
        "credit",
        "currency",
        "description",
      ],
      LedgerAccount: ["account_code"],
    },
    transitions: [{ entity: "JournalEntry", transition: "post" }],
    creates: ["JournalEntry", "JournalLine"],
  },
  "erp-core-inventory-reorder": {
    fields: {
      Item: ["status", "reorder_point", "reorder_quantity", "name"],
      StockLevel: ["item_id", "quantity_on_hand", "quantity_reserved", "quantity_incoming"],
      PurchaseOrder: ["vendor_id", "state", "order_date", "currency", "notes", "subtotal", "total"],
      PurchaseOrderLine: [
        "purchase_order_id",
        "item_id",
        "quantity",
        "unit_price",
        "received_quantity",
        "line_total",
      ],
    },
    transitions: [],
    creates: ["PurchaseOrder", "PurchaseOrderLine"],
  },
  "erp-core-sales-order-to-invoice": {
    fields: {
      SalesOrder: ["account_id", "state", "currency", "tax_total"],
      SalesOrderLine: [
        "sales_order_id",
        "description",
        "quantity",
        "fulfilled_quantity",
        "unit_price",
      ],
      Invoice: ["account_id", "currency", "issue_date", "subtotal", "tax_total", "total", "notes"],
      InvoiceLine: [
        "invoice_id",
        "position",
        "description",
        "quantity",
        "unit_price",
        "line_total",
      ],
    },
    transitions: [{ entity: "SalesOrder", transition: "invoice" }],
    creates: ["Invoice", "InvoiceLine"],
  },
  // ── outside connections (ADR-0604) ──
  "erp-core-payment-gateway-sync": {
    fields: {
      Payment: [
        "direction",
        "method",
        "account_id",
        "invoice_id",
        "amount",
        "fee_amount",
        "currency",
        "state",
        "reference",
      ],
      Invoice: ["account_id", "currency", "invoice_number"],
      // ADR-0630: a closed dispute's fee is booked to bank charges in its own journal entry.
      JournalEntry: ["entry_date", "source", "memo", "state"],
      JournalLine: [
        "journal_entry_id",
        "ledger_account_id",
        "debit",
        "credit",
        "currency",
        "description",
      ],
      LedgerAccount: ["account_code"],
    },
    transitions: [
      { entity: "Payment", transition: "submit" },
      { entity: "Payment", transition: "complete" },
      // ADR-0622: a later refund reverses the recorded payment through the gateway's own transition;
      // ADR-0630: so does a lost dispute (a chargeback).
      { entity: "Payment", transition: "refund" },
      { entity: "JournalEntry", transition: "post" },
    ],
    creates: ["Payment", "JournalEntry", "JournalLine"],
  },
  "erp-core-shipment-tracking-sync": {
    fields: {
      Shipment: [
        "state",
        "carrier",
        "tracking_number",
        "tracking_status",
        "tracking_status_at",
        "tracking_status_local_time",
        "delivered_at",
      ],
    },
    transitions: [{ entity: "Shipment", transition: "deliver" }],
    creates: [],
  },
  // ── industry packs (ADR-0604) ── read and remind; only the appointment sweep writes.
  "erp-construction-milestone-reminder": {
    fields: {
      Project: ["status", "target_completion_date"],
      WorkOrder: ["status", "scheduled_date"],
    },
    transitions: [],
    creates: [],
  },
  "erp-education-enrollment-reminder": {
    fields: { Enrollment: ["status"] },
    transitions: [],
    creates: [],
  },
  "erp-government-case-sla-reminder": {
    fields: { Case: ["state", "sla_due_at"] },
    transitions: [],
    creates: [],
  },
  "erp-grocery-expiring-lots-reminder": {
    fields: { PerishableLot: ["state", "expiration_date"] },
    transitions: [],
    creates: [],
  },
  "erp-healthcare-appointment-reminder": {
    fields: { Encounter: ["state", "scheduled_at"] },
    transitions: [{ entity: "Encounter", transition: "mark_no_show" }],
    creates: [],
  },
  "erp-retail-low-stock-reminder": {
    fields: { Item: ["status", "reorder_point"], StockLevel: ["item_id", "quantity_on_hand"] },
    transitions: [],
    creates: [],
  },
  "erp-core-work-order-completion": {
    fields: {
      WorkOrder: ["state", "item_id", "bom_id", "warehouse_id", "completed_quantity"],
      BillOfMaterials: ["output_quantity"],
      BomLine: ["bom_id", "component_item_id", "quantity", "scrap_pct"],
      StockMovement: [
        "item_id",
        "warehouse_id",
        "movement_type",
        "quantity",
        "reference",
        "reason",
        "occurred_at",
      ],
    },
    transitions: [],
    creates: ["StockMovement"],
  },
});

/** Which declarations of this manifest this binary will serve, and why each other one is not. */
export interface ErpJobCoverage {
  readonly handled: readonly string[];
  readonly declined: readonly JobHandlerAbsence[];
  /** Served declarations whose handler does less than the declaration's description says. */
  readonly partial: readonly JobHandlerAbsence[];
  readonly actorRoles: readonly string[];
}

export interface ErpJobCoverageOptions {
  /**
   * `--segregation-of-duties`. Required, because it decides what a job may finish: a record a job
   * writes has no recorded creator (a job names no person), and `makerCheckerRefusal` answers
   * `maker_checker_unverifiable` for such a record **whoever fires the approve-class transition** —
   * the job, and every person after it. A draft left "for a person to post" could never be posted.
   */
  readonly segregationOfDuties: boolean;
  /**
   * `--fx-rates-source`: which outside sources the rate refresh reads, empty for none. Required, so
   * a caller cannot serve the refresh without saying where its rates come from.
   */
  readonly fxRatesSources: readonly FxRatesSourceName[];
  /**
   * `--einvoicing` (ADR-0530, ADR-0531). Absent or false declines the submission job by name — the
   * safe direction, since a run with nowhere to submit would only fail.
   */
  readonly einvoicing?: boolean;
  /**
   * `--payment-gateway-sync` (ADR-0604). Absent or false declines the Stripe sync by name, the safe
   * direction: a run with no sealing secret could open no company's key.
   */
  readonly paymentGatewaySync?: boolean;
  /**
   * `--shipment-tracking`: the carriers tracking is asked of (ADR-0604, ADR-0622), empty, null or
   * absent for none.
   */
  readonly shipmentTracking?: readonly CarrierName[] | null;
  /** `--bank-feeds` (ADR-0616). Absent or false declines the bank-statement sync by name. */
  readonly bankFeeds?: boolean;
}

/**
 * Pure: decided from the manifest and the actor roles alone, so it can be asked before anything is
 * compiled and gives one answer on every replica of one deployment — which is what lets the
 * producers enqueue only what this binary serves without starving a worker tier.
 *
 * A requirement is checked over the resolved field set and the lifecycle transitions, so a pack
 * that replaces `WorkOrder` with one lacking `completed_quantity` (`erp-construction` does) declines
 * the handler by name instead of failing every run with a 422.
 */
export function erpJobCoverage(
  manifest: Manifest,
  actorRoles: readonly string[],
  options: ErpJobCoverageOptions,
): ErpJobCoverage {
  const approveClass = options.segregationOfDuties ? approveClassTransitions(manifest) : [];
  const declared = new Set(Object.keys(manifest.jobs ?? {}));
  const handled: string[] = [];
  const declined: JobHandlerAbsence[] = [];
  const partial: JobHandlerAbsence[] = [];
  const roleNames = new Set(Object.keys(manifest.roles ?? {}));
  const undeclaredRole = actorRoles.filter((r) => !roleNames.has(r));
  for (const jobId of [...declared].sort()) {
    const absence = ERP_JOB_ABSENCES[jobId];
    if (absence !== undefined) {
      declined.push({ jobId, reason: absence });
      continue;
    }
    const sourceAbsence = ERP_JOB_SOURCE_ABSENCES[jobId];
    if (sourceAbsence !== undefined && !sourceConfigured(jobId, options)) {
      declined.push({ jobId, reason: sourceAbsence });
      continue;
    }
    const requirements = REQUIREMENTS[jobId];
    if (requirements === undefined) continue;
    if (actorRoles.length === 0 || undeclaredRole.length === actorRoles.length) {
      declined.push({
        jobId,
        reason: `--job-actor-role names no role this manifest declares (${actorRoles.join(", ") || "none"}), so no write a job made could be authorized`,
      });
      continue;
    }
    const missing = missingRequirements(manifest, requirements);
    if (missing.length > 0) {
      declined.push({ jobId, reason: `this manifest does not declare ${missing.join(", ")}` });
      continue;
    }
    // Declined by name rather than failing every run with a 403: an industry pack's entities are
    // granted to the pack's own roles, so a deployment whose job role is erp-core's `erp_admin` reaches
    // none of them (ADR-0604).
    const ungranted = ungrantedRequirements(manifest, requirements, actorRoles);
    if (ungranted.length > 0) {
      declined.push({
        jobId,
        reason:
          `--job-actor-role (${actorRoles.join(", ")}) holds no grant to ${ungranted.join(", ")} under this manifest;` +
          " add a role this manifest grants them to with another --job-actor-role",
      });
      continue;
    }
    if (options.segregationOfDuties) {
      const fired = requirements.transitions.filter((t) =>
        isApproveClassTransition(t.entity, t.transition),
      );
      if (fired.length > 0) {
        declined.push({
          jobId,
          reason:
            `--segregation-of-duties refuses ${fired.map((t) => `${t.entity}.${t.transition}`).join(", ")} to a job:` +
            " a job names no person, and what it would draft would record no creator, which the maker-checker" +
            " rule refuses for every person afterwards too (maker_checker_unverifiable) — so nothing is drafted",
        });
        continue;
      }
    }
    handled.push(jobId);
    const notes: string[] = [];
    const note = PARTIAL_COVERAGE[jobId];
    if (note !== undefined) notes.push(note);
    const unapprovable = approveClass.filter((q) =>
      requirements.creates.includes(q.slice(0, q.indexOf("."))),
    );
    if (unapprovable.length > 0) {
      notes.push(
        `under --segregation-of-duties the records it creates name no creator, so ${unapprovable.join(", ")}` +
          " refuses them for every person (maker_checker_unverifiable); a person must re-enter one to approve it",
      );
    }
    if (notes.length > 0) partial.push({ jobId, reason: notes.join("; ") });
  }
  return { handled, declined, partial, actorRoles };
}

/**
 * The coverage of several manifests at once — the deployment's and every pack it sells per company
 * (ADR-0541) — as the set the handler providers are built from: a job is provided when **some**
 * manifest a company can be served has it handled. Whether it runs for a given company is then the
 * company's own question ({@link ErpJobProvidersInput.admits}), asked of its own manifest, so the
 * union never lets a job run under a manifest that declined it.
 *
 * `declined` lists what no manifest serves and `partial` the notes of what some manifest serves; the
 * actor roles are the deployment's one `--job-actor-role` set, the same under every manifest.
 */
export function unionErpJobCoverage(coverages: readonly ErpJobCoverage[]): ErpJobCoverage {
  if (coverages.length === 0) throw new Error("unionErpJobCoverage needs at least one coverage");
  const handled = [...new Set(coverages.flatMap((c) => c.handled))].sort();
  const handledSet = new Set(handled);
  const declined = new Map<string, JobHandlerAbsence>();
  const partial = new Map<string, JobHandlerAbsence>();
  for (const c of coverages) {
    for (const d of c.declined)
      if (!handledSet.has(d.jobId) && !declined.has(d.jobId)) declined.set(d.jobId, d);
    for (const p of c.partial) if (!partial.has(p.jobId)) partial.set(p.jobId, p);
  }
  const sorted = <T extends { jobId: string }>(m: Map<string, T>): T[] =>
    [...m.values()].sort((a, b) => a.jobId.localeCompare(b.jobId));
  return {
    handled,
    declined: sorted(declined),
    partial: sorted(partial),
    actorRoles: coverages[0]!.actorRoles,
  };
}

/** The actor roles and every role they inherit, as the manifest declares them. */
function effectiveActorRoles(
  manifest: Manifest,
  actorRoles: readonly string[],
): ReadonlySet<string> {
  const roles = manifest.roles ?? {};
  const out = new Set<string>();
  const visit = (name: string): void => {
    if (out.has(name)) return;
    const def = roles[name];
    if (def === undefined) return;
    out.add(name);
    for (const parent of def.inherits ?? []) visit(parent);
  };
  for (const r of actorRoles) visit(r);
  return out;
}

/**
 * The grants a handler needs that the actor roles do not hold: `list` on every entity it reads, each
 * transition it fires, `create` on every entity it creates. A grant carrying an ABAC obligation counts
 * as not held, because a job's principal carries no attributes and the obligation would answer
 * `undischargeable` on every run.
 */
function ungrantedRequirements(
  manifest: Manifest,
  req: HandlerRequirements,
  actorRoles: readonly string[],
): string[] {
  const held = effectiveActorRoles(manifest, actorRoles);
  const admits = (
    grant: { readonly roles: readonly string[]; readonly abac?: string } | undefined,
  ): boolean =>
    grant !== undefined && grant.abac === undefined && grant.roles.some((r) => held.has(r));
  const permissions = manifest.permissions ?? {};
  const out: string[] = [];
  for (const entity of Object.keys(req.fields))
    if (!admits(permissions[entity]?.list)) out.push(`list ${entity}`);
  for (const { entity, transition } of req.transitions) {
    if (!admits(permissions[entity]?.transitions?.[transition]))
      out.push(`fire ${entity}.${transition}`);
  }
  for (const entity of req.creates)
    if (!admits(permissions[entity]?.create)) out.push(`create ${entity}`);
  return out;
}

function missingRequirements(manifest: Manifest, req: HandlerRequirements): string[] {
  const missing: string[] = [];
  const byName = new Map((manifest.entities ?? []).map((e) => [e.name, e]));
  for (const [entity, fields] of Object.entries(req.fields)) {
    const decl = byName.get(entity);
    if (decl === undefined) {
      missing.push(`entity ${entity}`);
      continue;
    }
    const names = resolvedFieldNames(decl, manifest.traits ?? []);
    for (const f of fields) if (!names.has(f)) missing.push(`${entity}.${f}`);
  }
  for (const { entity, transition } of req.transitions) {
    const found = Object.values(manifest.workflows ?? {}).some(
      (wf) =>
        wf.kind === "entityLifecycle" &&
        wf.entity === entity &&
        wf.transitions.some((t) => t.name === transition),
    );
    if (!found) missing.push(`transition ${entity}.${transition}`);
  }
  return missing;
}

/** Where a run finds its tenant's entity layer: the deployment's gateway, or the tenant's own. */
export type JobAccessResolution =
  | { readonly kind: "access"; readonly access: SystemEntityAccess }
  | { readonly kind: "unavailable"; readonly reason: string; readonly retryable: boolean };

export type JobAccessResolver = (tenantId: string) => Promise<JobAccessResolution>;

/** Whether one job runs for one company, the handler's first question (ADR-0541). */
export type JobTenantAdmission =
  | { readonly kind: "served" }
  | { readonly kind: "not_served"; readonly reason: string; readonly retryable: boolean };

export interface ErpJobProvidersInput {
  readonly coverage: ErpJobCoverage;
  /**
   * Whether the run's company is served this job, asked **before anything else**, so a run enqueued
   * before the company's pack lapsed, or for a company whose own manifest does not declare the job,
   * does nothing. Required, because the providers are built from the union of every manifest this
   * deployment can serve a company (`unionErpJobCoverage`), and a run's job being in that union says
   * nothing about the run's company.
   */
  readonly admits: (tenantId: string, jobId: string) => Promise<JobTenantAdmission>;
  /**
   * Asked per run, because a tenant serving its own activated manifest is served by its own
   * compiled gateway (ADR-0314): a job writing through the deployment's would write that tenant's
   * rows under another manifest's grants and guards.
   */
  readonly resolveAccess: JobAccessResolver;
  /**
   * Whether the run's tenant may be written. Required and asked first, before the run reads
   * anything (ADR-0469): a run for a `suspended`, `archived` or `pending_deletion` tenant is still
   * *claimed* — so it is finalized and reported, never silently skipped — and then refused here,
   * non-retryably, because the tenant's state is a fact the next attempt would meet again.
   */
  readonly tenantStanding: TenantStandingReader;
  readonly settings: SettingsStore;
  /** The rates sources and pegs the refresh reads; null when `--fx-rates-source` names none. */
  readonly fxRates: FxRatesPlan | null;
  /** What the e-invoice submission submits through; null or absent when `--einvoicing` is off. */
  readonly einvoicing?: EinvoiceSubmitter | null;
  /**
   * Where a job's in-app notices are recorded (ADR-0500's ledger); null or absent when the
   * deployment has no notification store, and the pharmacovigilance deadline job then only counts.
   */
  readonly notices?: NoticeRecorder | null;
  /** Each company's Stripe connection; null or absent when `--payment-gateway-sync` is off (ADR-0604). */
  readonly paymentGateway?: PaymentGatewaySource | null;
  /** The carrier tracking client and how many shipments a run asks it about; null or absent when off. */
  readonly carrierTracking?: CarrierTracking | null;
  /** The bank-feed service the statement sync drives; null or absent when `--bank-feeds` is off. */
  readonly bankFeeds?: BankFeedSyncer | null;
  readonly now?: () => Date;
}

/** `--shipment-tracking`'s clients and per-run budget (ADR-0604, ADR-0622). */
export interface CarrierTracking {
  /** One per carrier named; a shipment is asked of the first whose name its carrier text matches. */
  readonly clients: readonly CarrierTrackingClient[];
  readonly perRun: number;
}

/** The slice of the bank-feed service the statement sync drives (ADR-0616). */
export interface BankFeedSyncer {
  syncTenant(
    access: TenantEntityAccess,
    reason: "schedule",
  ): Promise<{
    readonly revocationsRetried: number;
    readonly revocationsCompleted: number;
    readonly revocationsGivenUp: number;
    readonly links: number;
    readonly imported: number;
    readonly alreadyImported: number;
    readonly refusedLines: number;
    readonly failedLinks: number;
    readonly stoppedLinks: number;
    readonly deferredLinks: number;
    readonly skippedLinks: number;
  }>;
}

/** The slice of the e-invoicing service the submission job drives (ADR-0530). */
export interface EinvoiceSubmitter {
  submitPending(tenantId: string): Promise<{
    readonly examined: number;
    readonly byStatus: Readonly<Record<string, number>>;
    readonly overdue: number;
  }>;
}

interface Run {
  readonly ctx: JobHandlerContext;
  readonly access: TenantEntityAccess;
  readonly at: Date;
  readonly settings: SettingsStore;
  readonly fxRates: FxRatesPlan | null;
  readonly einvoicing: EinvoiceSubmitter | null;
  readonly notices: NoticeRecorder | null;
  readonly paymentGateway: PaymentGatewaySource | null;
  readonly carrierTracking: CarrierTracking | null;
  readonly bankFeeds: BankFeedSyncer | null;
  readonly tally: Tally;
}

/** A sweep's outcome per record, so one refused record does not stop the others being written. */
class Tally {
  readonly counts: Record<string, number> = {};
  readonly refused: { readonly where: string; readonly status: number; readonly error: string }[] =
    [];

  count(key: string, n = 1): void {
    this.counts[key] = (this.counts[key] ?? 0) + n;
  }

  refuse(where: string, r: Extract<SystemWriteResult, { kind: "refused" }>): void {
    this.refused.push({ where, status: r.status, error: r.error });
  }
}

type Impl = (run: Run) => Promise<JobHandlerResult | null>;

const IMPLEMENTATIONS: Readonly<Record<string, Impl>> = Object.freeze({
  "erp-core-overdue-invoice-reminder": overdueInvoices,
  "erp-core-talent-pool-expiry": talentPoolExpiry,
  "erp-core-depreciation-run": depreciationRun,
  "erp-core-inventory-reorder": inventoryReorder,
  "erp-core-sales-order-to-invoice": salesOrderToInvoice,
  "erp-core-work-order-completion": workOrderCompletion,
  "erp-core-fx-rate-refresh": fxRateRefresh,
  "erp-pharma-lot-expiry-alert": pharmaLotExpiryAlert,
  "erp-pharma-licence-expiry-alert": pharmaLicenceExpiryAlert,
  "erp-pharma-registration-expiry-alert": pharmaRegistrationExpiryAlert,
  "erp-pharma-recall-follow-up": pharmaRecallFollowUp,
  "erp-pharma-lot-balance-reconciliation": pharmaLotBalanceReconciliation,
  "erp-pharma-pv-deadlines": pharmaPvDeadlines,
  "erp-core-einvoice-submission": einvoiceSubmission,
  "erp-core-activity-due-reminder": activityDueReminder,
  // ── industry packs (ADR-0604) ──
  "erp-construction-milestone-reminder": constructionMilestoneReminder,
  "erp-education-enrollment-reminder": educationEnrollmentReminder,
  "erp-government-case-sla-reminder": governmentCaseSlaReminder,
  "erp-grocery-expiring-lots-reminder": groceryExpiringLotsReminder,
  "erp-healthcare-appointment-reminder": healthcareAppointmentReminder,
  "erp-retail-low-stock-reminder": retailLowStockReminder,
  // ── outside connections (ADR-0604) ──
  "erp-core-payment-gateway-sync": paymentGatewaySync,
  "erp-core-shipment-tracking-sync": shipmentTrackingSync,
  "erp-core-bank-statement-import": bankStatementSync,
});

/** The job ids this module has an implementation for — the domain `erpJobCoverage` decides over. */
export const ERP_JOB_HANDLER_IDS: readonly string[] = Object.freeze(
  Object.keys(IMPLEMENTATIONS).sort(),
);

/**
 * Every job id this binary knows: one it implements, or one it declines by name with a reason
 * (ADR-0548). A design declaring an id outside this set has invented a job — a declaration names its
 * work by id and carries none of it — so nothing can make it run, where a known id declined under one
 * manifest has a remedy (the fields it needs, a source flag, a role).
 */
export const ERP_KNOWN_JOB_IDS: ReadonlySet<string> = new Set([
  ...ERP_JOB_HANDLER_IDS,
  ...Object.keys(ERP_JOB_ABSENCES),
  ...Object.keys(ERP_JOB_SOURCE_ABSENCES),
]);

export function buildErpJobProviders(input: ErpJobProvidersInput): readonly JobHandlerProvider[] {
  const now = input.now ?? (() => new Date());
  return input.coverage.handled.map((jobId): JobHandlerProvider => {
    const impl = IMPLEMENTATIONS[jobId];
    if (impl === undefined) throw new Error(`no implementation for covered job ${jobId}`);
    return {
      serves: "job",
      jobId,
      handler: async (ctx) => {
        let admission: JobTenantAdmission;
        try {
          admission = await input.admits(ctx.tenantId, jobId);
        } catch {
          return failed(
            "tenant_jobs_unresolved",
            "which jobs this company is served could not be read",
            true,
          );
        }
        if (admission.kind === "not_served") {
          // Nothing read, nothing written: the reason names the job and the rule, never a record.
          return failed("job_not_served_for_tenant", admission.reason, admission.retryable);
        }
        let resolved: JobAccessResolution;
        try {
          resolved = await input.resolveAccess(ctx.tenantId);
        } catch {
          return failed(
            "tenant_gateway_unresolved",
            "the tenant's gateway could not be resolved",
            true,
          );
        }
        if (resolved.kind === "unavailable") {
          return failed("tenant_gateway_unavailable", resolved.reason, resolved.retryable);
        }
        const access = resolved.access.forTenant(ctx.tenantId, {
          roles: input.coverage.actorRoles,
          origin: { kind: "job", jobId: ctx.jobDefinitionId, runId: ctx.runId },
          standing: input.tenantStanding,
        });
        const tally = new Tally();
        try {
          // Asked once up front so a blocked tenant's run reads nothing; every write asks again, so a
          // tenant whose state changes while the run is under way stops being written at that write.
          await access.assertWritable();
          const early = await impl({
            ctx,
            access,
            at: fireTime(ctx, now),
            settings: input.settings,
            fxRates: input.fxRates,
            einvoicing: input.einvoicing ?? null,
            notices: input.notices ?? null,
            paymentGateway: input.paymentGateway ?? null,
            carrierTracking: input.carrierTracking ?? null,
            bankFeeds: input.bankFeeds ?? null,
            tally,
          });
          return early ?? conclude(tally);
        } catch (err) {
          if (err instanceof TenantNotWritable) {
            // The code and the message carry the lifecycle state's name and nothing from any row.
            // Writes made before a mid-run state change stay made, and the markers on them make a
            // later run — once the tenant is writable again — finish rather than repeat the work.
            return failed("tenant_not_writable", err.message, false);
          }
          if (err instanceof TenantStandingUnknown) {
            return failed(
              "tenant_standing_unknown",
              "the tenant's lifecycle state could not be read",
              true,
            );
          }
          // A ceiling is a property of the tenant's data and will be there next attempt too, so it
          // is a non-retryable failure rather than a throw — a throw is retried up to the job's
          // attempt ceiling, re-reading the same 20,000 rows each time for an answer that cannot change.
          if (err instanceof ReadCeilingExceeded) {
            return failed("read_ceiling_exceeded", err.message, false);
          }
          throw err;
        }
      },
    };
  });
}

function failed(code: string, message: string, retryable: boolean): JobHandlerResult {
  return { status: "failed", error: { code, message }, retryable };
}

/**
 * A sweep that wrote what it could and was refused on some records fails, naming each refusal by
 * record and code — never by value. A refusal at 5xx is retried; a 4xx is a fact about the data
 * that a retry would meet again. The writes that landed stay landed and the markers make the retry
 * skip them.
 */
function conclude(tally: Tally): JobHandlerResult {
  if (tally.refused.length === 0) return { status: "completed", output: tally.counts };
  const transient = tally.refused.some((r) => r.status >= 500);
  const shown = tally.refused
    .slice(0, 5)
    .map((r) => `${r.where} ${r.status.toString()} ${r.error}`)
    .join("; ");
  const more = tally.refused.length > 5 ? ` (+${(tally.refused.length - 5).toString()} more)` : "";
  return failed(
    transient ? "writes_failed" : "writes_refused",
    `${tally.refused.length.toString()} write(s) refused: ${shown}${more}; done: ${JSON.stringify(tally.counts)}`,
    transient,
  );
}

function fireTime(ctx: JobHandlerContext, now: () => Date): Date {
  const trigger = ctx.trigger;
  if (trigger !== null && typeof trigger === "object") {
    const fireAt = (trigger as { fireAt?: unknown }).fireAt;
    if (typeof fireAt === "string") {
      const t = new Date(fireAt);
      if (!Number.isNaN(t.getTime())) return t;
    }
  }
  return now();
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function str(r: EntityRecord | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** A decimal at `scale` as integer units, rounded half away from zero; null when not a numeral. */
export function units(value: unknown, scale: number): bigint | null {
  if (value === null || value === undefined) return null;
  const d = parseDecimal(value);
  if (d === null) return null;
  let u = d.units;
  if (d.scale < scale) u = u * 10n ** BigInt(scale - d.scale);
  else if (d.scale > scale) u = divRound(u, 10n ** BigInt(d.scale - scale));
  return d.negative ? -u : u;
}

/** `a / b` for non-negative `a` and positive `b`, rounded half away from zero. */
function divRound(a: bigint, b: bigint): bigint {
  const q = a / b;
  return (a % b) * 2n >= b ? q + 1n : q;
}

/** `a * b`, each at its own scale, rounded to `scale`. */
function mul(a: bigint, aScale: number, b: bigint, bScale: number, scale: number): bigint {
  const raw = a * b;
  const from = aScale + bScale;
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const r =
    from > scale ? divRound(abs, 10n ** BigInt(from - scale)) : abs * 10n ** BigInt(scale - from);
  return negative ? -r : r;
}

export function renderUnits(u: bigint, scale: number): string {
  const negative = u < 0n;
  const text = (negative ? -u : u).toString().padStart(scale + 1, "0");
  const body =
    scale === 0 ? text : `${text.slice(0, text.length - scale)}.${text.slice(text.length - scale)}`;
  return negative ? `-${body}` : body;
}

function aborted(run: Run): JobHandlerResult | null {
  return run.ctx.signal.aborted
    ? failed("cancelled", "the run was cancelled while it ran", false)
    : null;
}

async function readAll(
  run: Run,
  entity: string,
  filters: readonly ListFilter[],
  computing: string,
) {
  return run.access.readAll(entity, { filters }, { ceiling: JOB_READ_CEILING, computing });
}

// ---- exchange rates (ADR-0503, ADR-0529) --------------------------------------------------------

/**
 * Records the latest rate from each of the tenant's active currencies into its functional currency
 * (`defaults.currency`), as a `spot` `ExchangeRate` dated the **source's** date — the row shape
 * `resolvePostingRate` and the FX revaluation read (document currency → functional, latest
 * `rate_date` on or before, highest-ranked source on that date).
 *
 * Which figure: `resolveFxRate` — a market quote from the first configured source that quotes the
 * pair, else a derivation through a declared US-dollar peg, recorded `source: "peg"` with its inputs
 * in `basis`. Whether to write it: only when the pair's date holds no rate of equal or higher rank
 * (`EXCHANGE_RATE_SOURCE_PRECEDENCE`), so a rate a person entered for the day wins, a market rate is
 * added beside a peg derivation for the same date (and the lookup then prefers it), and a re-run
 * writes nothing twice. A currency nothing quotes is listed in the output and never derived.
 *
 * Every configured source is read before anything is written, and one that cannot be read fails the
 * run: writing the others' figures would record pairs from a lower-precedence source that the missing
 * one would have answered.
 */
/**
 * Submits the tenant's pending e-invoices (ADR-0530, ADR-0531): simplified Saudi invoices to ZATCA's
 * reporting, standard ones whose clearance was not reached, UAE ones to the ASP. What the authority
 * answers is recorded on each document by the service, and a rejection notifies the administrators
 * there; the run itself fails only when a simplified invoice is still unreported past its 24-hour
 * window, so ADR-0500's failure notice tells someone the deadline was missed. Not retried as a run:
 * the next scheduled run submits again.
 */
/**
 * Every linked bank feed of the company (ADR-0616). One account that failed or stopped is recorded on
 * its own link and told to the bank-feed admins; the run completes with the counts, because the next
 * run is the retry and a failed run would page the job's failure notice for a fault the feed already
 * reported.
 */
async function bankStatementSync(run: Run): Promise<JobHandlerResult | null> {
  if (run.bankFeeds === null)
    return failed("bank_feeds_unconfigured", "--bank-feeds is not configured", false);
  const sum = await run.bankFeeds.syncTenant(run.access, "schedule");
  run.tally.count("bank_feed_links", sum.links);
  run.tally.count("bank_statement_lines_imported", sum.imported);
  run.tally.count("bank_statement_lines_already_imported", sum.alreadyImported);
  run.tally.count("bank_statement_lines_refused", sum.refusedLines);
  run.tally.count("bank_feed_links_failed", sum.failedLinks);
  run.tally.count("bank_feed_links_stopped", sum.stoppedLinks);
  run.tally.count("bank_feed_links_busy", sum.skippedLinks);
  run.tally.count("bank_feed_links_deferred", sum.deferredLinks);
  run.tally.count("bank_feed_revocations_retried", sum.revocationsRetried);
  run.tally.count("bank_feed_revocations_completed", sum.revocationsCompleted);
  run.tally.count("bank_feed_revocations_given_up", sum.revocationsGivenUp);
  return null;
}

async function einvoiceSubmission(run: Run): Promise<JobHandlerResult | null> {
  if (run.einvoicing === null)
    return failed("einvoicing_unconfigured", "--einvoicing is not configured", false);
  const result = await run.einvoicing.submitPending(run.ctx.tenantId);
  for (const [status, n] of Object.entries(result.byStatus))
    run.tally.count(`einvoice_${status}`, n);
  run.tally.count("einvoice_examined", result.examined);
  if (result.overdue > 0) {
    return failed(
      "einvoice_reporting_overdue",
      `${result.overdue.toString()} simplified e-invoice(s) are still unreported past ZATCA's 24-hour window; the next run submits them again`,
      false,
    );
  }
  return null;
}

async function fxRateRefresh(run: Run): Promise<JobHandlerResult | null> {
  if (run.fxRates === null || run.fxRates.sources.length === 0) {
    return failed("rates_source_unconfigured", "no --fx-rates-source is configured", false);
  }
  const targets = await fxRateTargets(run.access, run.settings);
  if (targets.kind === "nothing_to_rate")
    return { status: "completed", output: { nothing_to_rate: 1 } };
  if (targets.kind === "refused") return failed(targets.code, targets.message, false);

  const snapshots: FxRatesSnapshot[] = [];
  for (const source of run.fxRates.sources) {
    try {
      snapshots.push(await source.latest());
    } catch (err) {
      if (err instanceof FxRatesUnavailable)
        return failed("rates_unavailable", `${source.name}: ${err.message}`, err.retryable);
      throw err;
    }
  }
  const { pegs } = run.fxRates;
  const recorded = await recordFxRates({
    access: run.access,
    targets,
    snapshots,
    pegs,
    plan: false,
    signal: run.ctx.signal,
    tally: run.tally,
  });
  if (recorded.kind === "cancelled")
    return failed("cancelled", "the run was cancelled while it ran", false);
  if (recorded.kind === "functional_unquoted")
    return failed("functional_currency_unquoted", recorded.message, false);
  const done = conclude(run.tally);
  if (done.status !== "completed") return done;
  return {
    status: "completed",
    output: {
      ...run.tally.counts,
      sources: snapshots.map((x) => x.source),
      rateDates: Object.fromEntries(snapshots.map((x) => [x.source, x.date])),
      bySource: recorded.bySource,
      functional: targets.functional,
      unquoted: recorded.unquoted,
      pegs: [...pegs.keys()].sort(),
      pegDrift: pegDrift(snapshots, pegs),
    },
  };
}

/** What a rate refresh rates, for one tenant: into its functional currency, from each other active one. */
export type FxRateTargets =
  | { readonly kind: "nothing_to_rate" }
  | {
      readonly kind: "refused";
      readonly code: "functional_currency_unset" | "functional_currency_unrecorded";
      readonly message: string;
    }
  | {
      readonly kind: "ready";
      readonly functional: string;
      readonly functionalId: string;
      /** `[code, Currency id]`, in code order, the functional currency excluded. */
      readonly foreign: readonly (readonly [string, string])[];
    };

/**
 * The tenant's functional currency and the active currencies rated into it (ADR-0503). Shared by the
 * daily refresh and `operate-server fx-backfill` (ADR-0537), so the two decide alike which pairs a
 * tenant has and refuse alike when the functional currency is unset or has no Currency record.
 */
export async function fxRateTargets(
  access: TenantEntityAccess,
  settings: SettingsStore,
): Promise<FxRateTargets> {
  const currencies = (
    await access.readAll(
      "Currency",
      { filters: [] },
      { ceiling: JOB_READ_CEILING, computing: "the currencies" },
    )
  ).filter((c) => c["is_active"] !== false);
  const codes = new Map<string, string>();
  for (const c of currencies) {
    const code = str(c, "code")?.toUpperCase();
    const id = str(c, "id");
    if (code !== undefined && id !== null && !codes.has(code)) codes.set(code, id);
  }
  const functional = functionalCurrencyOf(await settings.get(access.tenantId));
  if (functional === null) {
    if (codes.size <= 1) return { kind: "nothing_to_rate" };
    return {
      kind: "refused",
      code: "functional_currency_unset",
      message:
        "this tenant records more than one currency and has no functional currency; set defaults.currency in its settings so rates know what they convert into",
    };
  }
  const functionalId = codes.get(functional);
  if (functionalId === undefined) {
    if (codes.size === 0) return { kind: "nothing_to_rate" };
    return {
      kind: "refused",
      code: "functional_currency_unrecorded",
      message: `the functional currency ${functional} has no active Currency record, so no rate into it can name one`,
    };
  }
  const foreign = [...codes.entries()]
    .filter(([code]) => code !== functional)
    .sort(([a], [b]) => a.localeCompare(b));
  if (foreign.length === 0) return { kind: "nothing_to_rate" };
  return { kind: "ready", functional, functionalId, foreign };
}

/** Where a rate recording counts what it did and names what was refused; the job's own tally is one. */
export interface FxRateTally {
  count(key: string, n?: number): void;
  refuse(where: string, r: Extract<SystemWriteResult, { kind: "refused" }>): void;
}

export type FxRateRecording =
  | { readonly kind: "cancelled" }
  | { readonly kind: "functional_unquoted"; readonly message: string }
  | {
      readonly kind: "recorded";
      /** Rows written (or, under `plan`, that would be), by `ExchangeRate.source`. */
      readonly bySource: Readonly<Record<string, number>>;
      /** Foreign currencies no snapshot quotes and no peg derives, in code order. */
      readonly unquoted: readonly string[];
    };

/**
 * Records one rate per foreign currency from `snapshots` (ADR-0503, ADR-0529) — the daily refresh's
 * write, shared with the backfill (ADR-0537) so both obey one precedence rule.
 *
 * Which figure: `resolveFxRate` — a market quote from the first snapshot that quotes the pair, else a
 * derivation through a declared US-dollar peg, recorded `source: "peg"` with its inputs in `basis`.
 * Whether to write it: only when the pair's date holds no rate of equal or higher rank
 * (`EXCHANGE_RATE_SOURCE_PRECEDENCE`), so a rate a person entered for the day wins, a market rate is
 * added beside a peg derivation for the same date (and the lookup then prefers it), and a re-run
 * writes nothing twice. A currency nothing quotes is listed and never derived. Under `plan` nothing is
 * written and `would_record` is counted where `recorded` would be.
 *
 * Every write goes through `access`, which dispatches to the gateway's own create handler, so the row
 * meets the grants, the guards and the audit row a person's write does.
 */
export async function recordFxRates(input: {
  readonly access: TenantEntityAccess;
  readonly targets: Extract<FxRateTargets, { kind: "ready" }>;
  readonly snapshots: readonly FxRatesSnapshot[];
  readonly pegs: FxRatesPlan["pegs"];
  readonly plan: boolean;
  readonly signal?: AbortSignal;
  readonly tally: FxRateTally;
}): Promise<FxRateRecording> {
  const { access, targets, snapshots, pegs, tally } = input;
  const { functional, functionalId } = targets;
  if (resolveFxRate(snapshots, pegs, functional, functional) === null) {
    return {
      kind: "functional_unquoted",
      message: `no configured rates source (${snapshots.map((x) => x.source).join(", ")}) quotes ${functional}, this tenant's functional currency, and no declared peg derives it, so no rate into it can be recorded; record rates by hand`,
    };
  }
  const unquoted: string[] = [];
  const bySource: Record<string, number> = {};
  for (const [code, fromId] of targets.foreign) {
    if (input.signal?.aborted === true) return { kind: "cancelled" };
    const resolved = resolveFxRate(snapshots, pegs, code, functional);
    if (resolved === null) {
      unquoted.push(code);
      continue;
    }
    const existing = await access.readAll(
      "ExchangeRate",
      {
        filters: [
          { field: "from_currency_id", value: fromId },
          { field: "to_currency_id", value: functionalId },
          { field: "rate_date", value: resolved.date },
        ],
      },
      { ceiling: JOB_READ_CEILING, computing: `the ${code} rates dated ${resolved.date}` },
    );
    const rank = exchangeRateSourceRank(resolved.source);
    if (existing.some((x) => exchangeRateSourceRank(x["source"]) >= rank)) {
      tally.count("already_recorded");
      continue;
    }
    if (input.plan) {
      tally.count("would_record");
      bySource[resolved.source] = (bySource[resolved.source] ?? 0) + 1;
      continue;
    }
    const r = await access.create("ExchangeRate", {
      from_currency_id: fromId,
      to_currency_id: functionalId,
      rate_type: "spot",
      rate_date: resolved.date,
      rate: resolved.rate,
      source: resolved.source,
      basis: resolved.basis,
    });
    if (r.kind === "written") {
      tally.count("recorded");
      bySource[resolved.source] = (bySource[resolved.source] ?? 0) + 1;
      if (existing.length > 0) tally.count("outranked_lower_source");
    } else tally.refuse(`ExchangeRate ${code}->${functional} ${resolved.date}`, r);
  }
  return { kind: "recorded", bySource, unquoted };
}

// ---- overdue invoices ---------------------------------------------------------------------------

async function overdueInvoices(run: Run): Promise<JobHandlerResult | null> {
  const today = isoDate(run.at);
  const due = await readAll(
    run,
    "Invoice",
    [
      { field: "state", value: "sent" },
      { field: "due_date", op: "lt", value: today },
    ],
    "the invoices past their due date",
  );
  for (const inv of due) {
    const stop = aborted(run);
    if (stop !== null) return stop;
    const id = str(inv, "id");
    if (id === null) continue;
    const r = await run.access.transition("Invoice", id, "mark_overdue");
    if (r.kind === "written") run.tally.count("marked_overdue");
    else if (r.status === 409) run.tally.count("moved_by_someone_else");
    else run.tally.refuse(`Invoice ${id} mark_overdue`, r);
  }
  run.tally.count("examined", due.length);
  return null;
}

// ---- recruiting (ADR-0564) ----------------------------------------------------------------------

/**
 * Removes from the talent pool everyone whose consent to be kept has run out, by anonymising them:
 * `Candidate.anonymise` blanks their name, contact details, CV and answers on the candidate and on
 * each of their applications and interviews, and keeps the rows so the hiring history still counts.
 * The expiry date is the server's (the pool months the tenant set when they were pooled), so a run
 * compares a stored date with today and decides nothing else. The output is the report: how many
 * were examined and how many anonymised — never who.
 */
async function talentPoolExpiry(run: Run): Promise<JobHandlerResult | null> {
  const today = isoDate(run.at);
  const lapsed = await readAll(
    run,
    "Candidate",
    [
      { field: "pool_status", value: "pooled" },
      { field: "pool_consent_expires_on", op: "lt", value: today },
    ],
    "the talent-pool candidates whose consent has lapsed",
  );
  for (const candidate of lapsed) {
    const stop = aborted(run);
    if (stop !== null) return stop;
    const id = str(candidate, "id");
    if (id === null) continue;
    const r = await run.access.transition("Candidate", id, "anonymise");
    if (r.kind === "written") run.tally.count("anonymised");
    else if (r.status === 409) run.tally.count("moved_by_someone_else");
    else run.tally.refuse(`Candidate ${id} anonymise`, r);
  }
  run.tally.count("examined", lapsed.length);
  return null;
}

// ---- pack-erp-pharma alerts (ADR-0533) ----------------------------------------------------------

/** `YYYY-MM-DD` plus `days`. */
function plusDays(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return isoDate(d);
}

/** Released batches expiring within 90 days, and batches past expiry still released or in quarantine. */
async function pharmaLotExpiryAlert(run: Run): Promise<JobHandlerResult | null> {
  const today = isoDate(run.at);
  const horizon = plusDays(today, 90);
  const soon = await readAll(
    run,
    "PharmaLot",
    [
      { field: "qa_status", value: "released" },
      { field: "expires_on", op: "lte", value: horizon },
    ],
    "batches expiring within 90 days",
  );
  for (const lot of soon)
    run.tally.count(
      (str(lot, "expires_on") ?? "") < today
        ? "past_expiry_still_released"
        : "released_expiring_within_90_days",
    );
  const held = await readAll(
    run,
    "PharmaLot",
    [
      { field: "qa_status", value: "quarantine" },
      { field: "expires_on", op: "lt", value: today },
    ],
    "quarantined batches past expiry",
  );
  run.tally.count("past_expiry_in_quarantine", held.length);
  return null;
}

/** Licences expiring within 30 days, and licensed customers with no licence valid today. */
async function pharmaLicenceExpiryAlert(run: Run): Promise<JobHandlerResult | null> {
  const today = isoDate(run.at);
  const horizon = plusDays(today, 30);
  const licences = await readAll(
    run,
    "CustomerLicence",
    [{ field: "status", value: "active" }],
    "active customer licences",
  );
  const validToday = new Set<string>();
  for (const l of licences) {
    const until = str(l, "expires_on") ?? "";
    const from = str(l, "valid_from");
    if (
      until >= today &&
      (from === null || from <= today) &&
      str(l, "licence_type") !== "controlled_substances"
    ) {
      validToday.add(str(l, "account_id") ?? "");
      if (until <= horizon) run.tally.count("licences_expiring_within_30_days");
    }
  }
  const customers = await readAll(run, "PharmaCustomer", [], "licensed customers");
  for (const c of customers)
    if (!validToday.has(str(c, "account_id") ?? ""))
      run.tally.count("customers_without_a_valid_licence");
  run.tally.count("customers_examined", customers.length);
  return null;
}

/** Marketing authorisations expiring within 90 days. */
async function pharmaRegistrationExpiryAlert(run: Run): Promise<JobHandlerResult | null> {
  const today = isoDate(run.at);
  const due = await readAll(
    run,
    "ProductRegistration",
    [
      { field: "status", value: "active" },
      { field: "expires_on", op: "lte", value: plusDays(today, 90) },
    ],
    "registrations expiring within 90 days",
  );
  for (const r of due)
    run.tally.count(
      (str(r, "expires_on") ?? "") < today
        ? "registrations_lapsed"
        : "registrations_expiring_within_90_days",
    );
  return null;
}

/** For every initiated recall, the customer quantities not yet returned. */
async function pharmaRecallFollowUp(run: Run): Promise<JobHandlerResult | null> {
  const recalls = await readAll(
    run,
    "Recall",
    [{ field: "state", value: "initiated" }],
    "initiated recalls",
  );
  for (const recall of recalls) {
    const id = str(recall, "id");
    if (id === null) continue;
    const open = await readAll(
      run,
      "RecallImpact",
      [
        { field: "recall_id", value: id },
        { field: "status", value: "open" },
      ],
      "a recall's open customer quantities",
    );
    if (open.length > 0) run.tally.count("recalls_with_open_customers");
    run.tally.count("open_customer_quantities", open.length);
  }
  run.tally.count("initiated_recalls", recalls.length);
  return null;
}

// ---- batch-balance reconciliation (ADR-0549) ----------------------------------------------------

/** How many batches one run reconciles; the rest are counted as not checked and come round later. */
export const LOT_BALANCE_RECONCILIATION_BATCH = 500;

/**
 * The batches one run checks: at most {@link LOT_BALANCE_RECONCILIATION_BATCH}, a window over the
 * batches in id order whose start moves on by one window each day, so a tenant with more batches than
 * one run checks has every batch checked within `ceil(total / batch)` days and nothing is skipped for
 * ever. Pure, so the window is testable without a store.
 */
export function lotReconciliationWindow(
  ids: readonly string[],
  at: Date,
  batch = LOT_BALANCE_RECONCILIATION_BATCH,
): readonly string[] {
  const sorted = [...ids].sort();
  if (sorted.length <= batch) return sorted;
  const day = Math.floor(at.getTime() / 86_400_000);
  const windows = Math.ceil(sorted.length / batch);
  const start = (day % windows) * batch;
  return sorted.slice(start, start + batch);
}

/**
 * A read-only {@link EntityStore} over the job's tenant access, for the runtime's reconciliation: every
 * read goes through the gateway's own handlers as the job actor (so the grants hold), a list answers in
 * one page under the job's read ceiling, and anything that would write throws — the reconciliation reads
 * only, and an adapter that could write would be a second write path past the guards.
 */
function readOnlyStoreOver(access: TenantEntityAccess, computing: string): EntityStore {
  const refused = (op: string): Error =>
    new Error(`the batch-balance reconciliation reads only; ${op} is not available to it`);
  const bounds = { ceiling: JOB_READ_CEILING, computing };
  return {
    list: async (_tenant, entity) => access.readAll(entity, {}, bounds),
    listPage: async (_tenant, entity, query) => ({
      records: await access.readAll(entity, { filters: query.filters ?? [] }, bounds),
      nextCursor: null,
    }),
    get: async (_tenant, entity, id) => access.read(entity, id),
    getLocked: () => Promise.reject(refused("a row lock")),
    create: () => Promise.reject(refused("create")),
    update: () => Promise.reject(refused("update")),
    updateIf: () => Promise.reject(refused("a conditional update")),
    remove: () => Promise.reject(refused("remove")),
    removeIf: () => Promise.reject(refused("a conditional remove")),
  };
}

/**
 * Compares each batch's stored stock per warehouse (`PharmaLotBalance`, ADR-0542) with the balance
 * derived from its movements, receipts and shipments, and tells the people who handle stock and quality
 * when they disagree. **It never rebuilds**: which figure is right is a judgement — a direct database
 * edit, a lost write, a path that moved a batch without naming it — and a rebuild is a person's act
 * through `POST /v1/pharma/lot-balances/rebuild`. Counts what it checked and what it did not.
 */
async function pharmaLotBalanceReconciliation(run: Run): Promise<JobHandlerResult | null> {
  const all = await readAll(run, "PharmaLot", [], "every batch, for the balance reconciliation");
  const ids = all.map((l) => str(l, "id")).filter((id): id is string => id !== null);
  const window = lotReconciliationWindow(ids, run.at);
  run.tally.count("lots_total", ids.length);
  run.tally.count("lots_checked", window.length);
  run.tally.count("lots_not_checked_this_run", ids.length - window.length);
  if (window.length === 0) return null;
  const store = readOnlyStoreOver(run.access, "a batch's balance reconciliation");
  const result = await reconcilePharmaLotBalances(store, run.ctx.tenantId, { lotIds: window });
  run.tally.count("pairs_checked", result.pairsChecked);
  run.tally.count("pairs_agree", result.agree);
  run.tally.count("pairs_disagree", result.disagree.length);
  // Moved before the stored row existed and not since: not a disagreement (the next change creates the
  // row from the derived balance), counted so a reader of the stored rows alone is not misled.
  run.tally.count("pairs_unmaterialised", result.unmaterialised.length);
  if (result.disagree.length === 0) return null;
  if (run.notices === null) {
    run.tally.count("notices_not_configured", 1);
    return null;
  }
  const drift = result.disagree.map((d) => ({
    lotId: d.lotId,
    warehouseId: d.warehouseId,
    stored: d.stored,
    derived: d.derived,
  }));
  for (const dispatch of buildLotBalanceDriftDispatches(
    run.ctx.tenantId,
    drift,
    run.at.toISOString(),
  )) {
    if (await run.notices.record(dispatch)) run.tally.count("notices_raised");
  }
  return null;
}

// ---- pharmacovigilance deadlines (ADR-0544) ---------------------------------------------------

const PV_BATCH = 200;

async function readInBatches(
  run: Run,
  entity: string,
  field: string,
  ids: readonly string[],
  extra: readonly ListFilter[],
  computing: string,
): Promise<EntityRecord[]> {
  const out: EntityRecord[] = [];
  for (let i = 0; i < ids.length; i += PV_BATCH) {
    out.push(
      ...(await readAll(
        run,
        entity,
        [{ field, op: "in", value: ids.slice(i, i + PV_BATCH) }, ...extra],
        computing,
      )),
    );
  }
  return out;
}

/**
 * Every planned submission and every case awaiting one, measured against its deadline. A planned
 * submission carries its own `due_on` (stamped from day zero, the case's seriousness and its
 * recipient); a case with nothing planned faces its country's authority's deadline from day zero,
 * or — once it has been reported and reopened — from its earliest significant follow-up no
 * submission covers. Notices are raised two days before a deadline and again when it is missed.
 */
async function pharmaPvDeadlines(run: Run): Promise<JobHandlerResult | null> {
  const today = isoDate(run.at);
  const notices: PvDeadlineNotice[] = [];
  const due = await readAll(
    run,
    "SafetyCaseSubmission",
    [{ field: "state", value: "due" }],
    "planned safety submissions",
  );
  const casesWithDueSubmission = new Set<string>();
  for (const sub of due) {
    const id = str(sub, "id");
    const caseId = str(sub, "case_id");
    const dueOn = str(sub, "due_on")?.slice(0, 10) ?? null;
    if (caseId !== null) casesWithDueSubmission.add(caseId);
    if (id === null || caseId === null || dueOn === null) {
      run.tally.count("submissions_without_due_date");
      continue;
    }
    const standing = deadlineStanding(dueOn, today);
    run.tally.count(`submissions_${standing}`);
    if (standing !== "pending")
      notices.push({ stage: standing, subject: "submission", subjectId: id, caseId, dueOn });
  }
  const open = (
    await readAll(
      run,
      "SafetyCase",
      [{ field: "state", op: "in", value: ["received", "triaged"] }],
      "safety cases awaiting a submission",
    )
  ).filter((c) => !casesWithDueSubmission.has(str(c, "id") ?? ""));
  const openIds = open.map((c) => str(c, "id")).filter((id): id is string => id !== null);
  const earlier = await readInBatches(
    run,
    "SafetyCaseSubmission",
    "case_id",
    openIds,
    [{ field: "state", op: "in", value: ["submitted", "acknowledged"] }],
    "earlier submissions of open cases",
  );
  const reported = new Map<string, Set<string>>();
  for (const sub of earlier) {
    const caseId = str(sub, "case_id");
    if (caseId === null) continue;
    const covered = reported.get(caseId) ?? new Set<string>();
    covered.add(str(sub, "follow_up_id") ?? "initial");
    reported.set(caseId, covered);
  }
  const reopened = openIds.filter((id) => reported.has(id));
  const followUps = await readInBatches(
    run,
    "SafetyCaseFollowUp",
    "case_id",
    reopened,
    [],
    "follow-ups of reopened cases",
  );
  for (const c of open) {
    const id = str(c, "id");
    if (id === null) continue;
    const covered = reported.get(id);
    let clockStart: string | null;
    if (covered === undefined) {
      clockStart = str(c, "day_zero")?.slice(0, 10) ?? null;
    } else {
      const pending = followUps
        .filter(
          (f) =>
            str(f, "case_id") === id &&
            f["significant"] === true &&
            !covered.has(str(f, "id") ?? ""),
        )
        .map((f) => str(f, "received_on")?.slice(0, 10) ?? "")
        .filter((d) => d.length === 10)
        .sort();
      clockStart = pending[0] ?? null;
      if (clockStart === null) {
        run.tally.count("reopened_cases_without_new_information");
        continue;
      }
    }
    if (clockStart === null) {
      run.tally.count("cases_without_day_zero");
      continue;
    }
    const dueOn = pvAddDays(clockStart, unplannedCaseDeadline(c).days);
    const standing = deadlineStanding(dueOn, today);
    run.tally.count(`unplanned_cases_${standing}`);
    if (standing !== "pending")
      notices.push({ stage: standing, subject: "case", subjectId: id, caseId: id, dueOn });
  }
  if (run.notices === null) {
    run.tally.count("notices_not_configured", notices.length);
    return null;
  }
  const at = run.at.toISOString();
  for (const notice of notices) {
    for (const dispatch of buildPvDeadlineDispatches(run.ctx.tenantId, notice, at)) {
      if (await run.notices.record(dispatch)) run.tally.count("notices_raised");
    }
  }
  return null;
}

// ---- sales activities (ADR-0565) ---------------------------------------------------------------

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Whether an open activity is due today or overdue at `at`, by its `due_at` instant against the end
 * of the UTC day: due before the run's day began is overdue, due any time today is due today, later
 * is not yet anything. UTC because a tenant's working timezone is not a setting this pack has.
 */
export function activityDueStage(dueAt: string, at: Date): "due_today" | "overdue" | null {
  const due = Date.parse(dueAt);
  if (!Number.isFinite(due)) return null;
  const dayStart = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate());
  if (due < dayStart) return "overdue";
  if (due < dayStart + 86_400_000) return "due_today";
  return null;
}

/**
 * Tells each open activity's owner when it falls due (ADR-0565): the owner is `owner_user_id`, else
 * whoever created it. Writes nothing; one notice per activity and due time, so an hourly run repeats
 * nothing, and an activity with no person to tell is counted rather than sent anywhere.
 */
async function activityDueReminder(run: Run): Promise<JobHandlerResult | null> {
  const open = await readAll(
    run,
    "Activity",
    [{ field: "state", value: "open" }],
    "open activities",
  );
  const at = run.at.toISOString();
  for (const activity of open) {
    const id = str(activity, "id");
    const dueAt = str(activity, "due_at");
    if (id === null || dueAt === null) {
      run.tally.count("activities_without_due_time");
      continue;
    }
    const stage = activityDueStage(dueAt, run.at);
    if (stage === null) continue;
    run.tally.count(`activities_${stage}`);
    const owner = str(activity, "owner_user_id") ?? str(activity, "created_by");
    if (owner === null || !USER_ID.test(owner)) {
      run.tally.count("activities_without_owner");
      continue;
    }
    if (run.notices === null) {
      run.tally.count("notices_not_configured");
      continue;
    }
    const dispatch = buildActivityDueDispatch(
      run.ctx.tenantId,
      {
        stage,
        activityId: id,
        dueAt: new Date(Date.parse(dueAt)).toISOString(),
        ownerUserId: owner,
      },
      at,
    );
    if (await run.notices.record(dispatch)) run.tally.count("notices_raised");
  }
  return null;
}

// ---- depreciation -------------------------------------------------------------------------------

/** The month before the fire month, as `YYYY-MM`, and its last day. */
export function depreciationPeriod(at: Date): {
  readonly key: string;
  readonly year: number;
  readonly month: number;
  readonly endDate: string;
} {
  const y = at.getUTCFullYear();
  const m = at.getUTCMonth(); // 0-based: the previous month is m, 1-based
  const year = m === 0 ? y - 1 : y;
  const month = m === 0 ? 12 : m;
  const endDate = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  return { key: `${year.toString()}-${String(month).padStart(2, "0")}`, year, month, endDate };
}

/**
 * One period's straight-line charge, in units at the functional currency's minor unit (the cost's
 * own scale as given), or null when the asset is not
 * depreciating in that period.
 *
 * The convention is the first full month: an asset acquired in March is first charged for April,
 * and charged for exactly `life` months. Each month carries `round(depreciable / life)` and the last
 * carries the remainder, so the charges sum to the depreciable amount exactly — rounding is not
 * allowed to leave a cent on the books or take one too many.
 */
export function straightLineCharge(input: {
  readonly acquisitionDate: string;
  readonly cost: bigint;
  readonly salvage: bigint;
  readonly lifeMonths: number;
  readonly year: number;
  readonly month: number;
}): bigint | null {
  const acq = /^(\d{4})-(\d{2})-\d{2}$/.exec(input.acquisitionDate);
  if (acq === null || input.lifeMonths <= 0) return null;
  const k = input.year * 12 + input.month - (Number(acq[1]) * 12 + Number(acq[2]));
  if (k < 1 || k > input.lifeMonths) return null;
  const depreciable = input.cost - input.salvage;
  if (depreciable <= 0n) return null;
  const life = BigInt(input.lifeMonths);
  const monthly = divRound(depreciable, life);
  const before = monthly * BigInt(k - 1);
  const remaining = depreciable - before;
  const charge = k === input.lifeMonths ? remaining : monthly < remaining ? monthly : remaining;
  return charge > 0n ? charge : null;
}

const DEPRECIATING_STATES = new Set(["in_service", "under_maintenance"]);

/**
 * How many periods back a run reaches for an asset's missed charges, at most. Bounded, because the
 * lookup is a read of every depreciation entry in the window, which is up to one entry per asset per
 * period — see {@link depreciationCatchUpWindow} for how the window shrinks with the asset count.
 */
export const DEPRECIATION_CATCH_UP_PERIODS = 12;

/**
 * The catch-up window for a tenant holding `assets` fixed assets: as many periods as keep the window's
 * entries under `JOB_READ_CEILING`, between one and {@link DEPRECIATION_CATCH_UP_PERIODS}. A fixed
 * twelve made the entry read exceed the ceiling at 1,667 assets, so a tenant whose single-period run
 * worked failed the whole run `read_ceiling_exceeded`; at one period the read is the old one. Counted
 * over every asset rather than the eligible ones, since a disposed asset's entries sit in the window too.
 */
export function depreciationCatchUpWindow(assets: number): number {
  return Math.max(
    1,
    Math.min(DEPRECIATION_CATCH_UP_PERIODS, Math.floor(JOB_READ_CEILING / Math.max(1, assets))),
  );
}

type DepreciationPeriod = ReturnType<typeof depreciationPeriod>;

/** The period `n` months before `p` (negative `n` moves forward). */
export function shiftDepreciationPeriod(p: DepreciationPeriod, n: number): DepreciationPeriod {
  const index = p.year * 12 + (p.month - 1) - n;
  const year = Math.floor(index / 12);
  const month = (index % 12) + 1;
  return depreciationPeriod(new Date(Date.UTC(year, month, 1)));
}

const MARKER = /\[depreciation:([^:\]]+):(\d{4}-\d{2})\]/;

/**
 * Which periods a run charges an asset for, oldest first.
 *
 * The run's own period always; every period after the asset's latest **posted** entry in the window
 * up to it, which is the catch-up for months a run failed or never ran; and every period holding a
 * **draft** for the asset in the window, which is how a draft a refused run left behind is resumed
 * instead of being orphaned. An asset with no posted entry in the window is charged for the run's
 * period and its drafts only: the job does not assume what was booked before it first ran — a
 * migrated asset's earlier depreciation may be in another system, and back-filling from acquisition
 * would post it twice.
 */
export function depreciationPeriodsDue(
  current: DepreciationPeriod,
  posted: ReadonlySet<string>,
  drafts: ReadonlySet<string>,
  periods: number = DEPRECIATION_CATCH_UP_PERIODS,
): readonly DepreciationPeriod[] {
  const window = Array.from({ length: periods }, (_, i) =>
    shiftDepreciationPeriod(current, i),
  ).reverse();
  let latestPosted = -1;
  window.forEach((p, i) => {
    if (posted.has(p.key)) latestPosted = i;
  });
  const due = window.filter(
    (p, i) => p.key === current.key || drafts.has(p.key) || (latestPosted >= 0 && i > latestPosted),
  );
  // A draft older than the window is still a charge a refused run started and must be finished:
  // the window bounds the *catch-up* read, and a draft is found by its own unbounded read instead
  // (ADR-0469), so it is resumed however far back it sits. Newer-than-current drafts are not charged
  // early; there is no such draft unless a clock moved backwards.
  const first = window[0]?.key ?? current.key;
  const older = [...drafts]
    .filter((key) => key < first && DEPRECIATION_PERIOD_KEY.test(key))
    .sort()
    .map(depreciationPeriodFromKey);
  return [...older, ...due];
}

const DEPRECIATION_PERIOD_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The period a `YYYY-MM` marker names — the inverse of `depreciationPeriod`'s `key`. */
export function depreciationPeriodFromKey(key: string): DepreciationPeriod {
  const year = Number(key.slice(0, 4));
  const month = Number(key.slice(5, 7));
  // `depreciationPeriod` answers the month *before* the date it is given.
  return depreciationPeriod(new Date(Date.UTC(year, month, 1)));
}

async function depreciationRun(run: Run): Promise<JobHandlerResult | null> {
  const period = depreciationPeriod(run.at);
  // A charge is in the tenant's functional currency (the lines carry it) and is computed and rounded
  // in that currency's minor unit (ADR-0528): a KWD ledger depreciates to the fils, a JPY one to the yen.
  const settings = await run.settings.get(run.access.tenantId);
  const currency = settings.defaults?.currency;
  const moneyPlaces = currencyMinorUnits(currency ?? "USD");
  const assets = await readAll(run, "FixedAsset", [], "the fixed assets to depreciate");
  const eligible: EntityRecord[] = [];
  for (const asset of assets) {
    if (!DEPRECIATING_STATES.has(str(asset, "state") ?? "")) continue;
    const method = str(asset, "depreciation_method") ?? "straight_line";
    if (method === "none") continue;
    if (method !== "straight_line") {
      run.tally.count(`method_unsupported_${method}`);
      continue;
    }
    const cost = units(asset["acquisition_cost"], moneyPlaces);
    const life = asset["useful_life_months"];
    if (cost === null || typeof life !== "number" || str(asset, "acquisition_date") === null) {
      run.tally.count("missing_depreciation_basis");
      continue;
    }
    eligible.push(asset);
  }
  if (eligible.length === 0) {
    run.tally.count("charges_due", 0);
    return null;
  }

  // Every depreciation entry in the catch-up window, keyed by the marker's (asset, period) rather
  // than by its date: a catch-up for a closed month is dated into an open one, and a draft a refused
  // run left must be found again whatever date it carries.
  const windowPeriods = depreciationCatchUpWindow(assets.length);
  if (windowPeriods < DEPRECIATION_CATCH_UP_PERIODS)
    run.tally.count("catch_up_window_periods", windowPeriods);
  const windowStart = shiftDepreciationPeriod(period, windowPeriods - 1);
  const existing = await readAll(
    run,
    "JournalEntry",
    [
      { field: "source", value: "depreciation" },
      { field: "entry_date", op: "gte", value: `${windowStart.key}-01` },
    ],
    "the depreciation entries in the catch-up window",
  );
  // Every depreciation **draft**, however old, read separately and with no date bound (ADR-0469).
  // The window read alone orphaned a draft a refused run left once its period fell out of the window:
  // nothing would ever find it again, so the charge was neither posted nor reported. The population
  // is the drafts refused runs left behind, which is small, and the read still refuses past the
  // ceiling rather than acting on a prefix.
  const strandedDrafts = await readAll(
    run,
    "JournalEntry",
    [
      { field: "source", value: "depreciation" },
      { field: "state", value: "draft" },
    ],
    "the depreciation drafts earlier runs left behind",
  );
  const byMarker = new Map<string, EntityRecord>();
  for (const je of existing) {
    const m = MARKER.exec(str(je, "memo") ?? "");
    if (m !== null) byMarker.set(m[0], je);
  }
  // Merged without overwriting: a draft the window read already found is the same row.
  for (const je of strandedDrafts) {
    const m = MARKER.exec(str(je, "memo") ?? "");
    if (m !== null && !byMarker.has(m[0])) byMarker.set(m[0], je);
  }

  const charges: {
    readonly asset: EntityRecord;
    readonly period: DepreciationPeriod;
    readonly amount: bigint;
  }[] = [];
  for (const asset of eligible) {
    const assetId = str(asset, "id") as string;
    const posted = new Set<string>();
    const drafts = new Set<string>();
    for (const [marker, je] of byMarker) {
      const m = MARKER.exec(marker);
      if (m === null || m[1] !== assetId) continue;
      (str(je, "state") === "draft" ? drafts : posted).add(m[2] as string);
    }
    for (const p of depreciationPeriodsDue(period, posted, drafts, windowPeriods)) {
      const amount = straightLineCharge({
        acquisitionDate: str(asset, "acquisition_date") as string,
        cost: units(asset["acquisition_cost"], moneyPlaces) as bigint,
        salvage: units(asset["salvage_value"], moneyPlaces) ?? 0n,
        lifeMonths: asset["useful_life_months"] as number,
        year: p.year,
        month: p.month,
      });
      if (amount !== null) charges.push({ asset, period: p, amount });
    }
  }
  run.tally.count("charges_due", charges.length);
  if (charges.length === 0) return null;

  const expenseCode = settings.finance?.depreciationExpenseAccountCode;
  const accumulatedCode = settings.finance?.accumulatedDepreciationAccountCode;
  const expense = expenseCode === undefined ? null : await accountId(run, expenseCode);
  const accumulated = accumulatedCode === undefined ? null : await accountId(run, accumulatedCode);
  if (expense === null || accumulated === null) {
    return failed(
      "depreciation_accounts_unconfigured",
      `${charges.length.toString()} charge(s) are due through ${period.key} and the tenant's finance settings` +
        " do not name both depreciationExpenseAccountCode and accumulatedDepreciationAccountCode as existing" +
        " LedgerAccount codes; nothing was posted",
      false,
    );
  }
  for (const { asset, period: p, amount } of charges) {
    const stop = aborted(run);
    if (stop !== null) return stop;
    const assetId = str(asset, "id") as string;
    const marker = `[depreciation:${assetId}:${p.key}]`;
    let entry: EntityRecord | null = byMarker.get(marker) ?? null;
    if (entry !== null && str(entry, "state") !== "draft") {
      run.tally.count("already_posted");
      continue;
    }
    if (entry === null) {
      const created = await run.access.create("JournalEntry", {
        entry_date: p.endDate,
        source: "depreciation",
        memo: `Depreciation ${p.key} — ${str(asset, "name") ?? str(asset, "asset_tag") ?? assetId} ${marker}`,
      });
      if (created.kind !== "written" || created.record === null) {
        if (created.kind === "refused") run.tally.refuse(`FixedAsset ${assetId} entry`, created);
        continue;
      }
      entry = created.record;
    }
    const entryId = str(entry, "id") as string;
    const lines = await readAll(
      run,
      "JournalLine",
      [{ field: "journal_entry_id", value: entryId }],
      "a depreciation entry's lines",
    );
    const has = new Set(lines.map((l) => str(l, "ledger_account_id")));
    const value = renderUnits(amount, moneyPlaces);
    const wanted: readonly [string, Record<string, unknown>][] = [
      [expense, { debit: value, credit: "0" }],
      [accumulated, { debit: "0", credit: value }],
    ];
    let linesOk = true;
    for (const [account, side] of wanted) {
      if (has.has(account)) continue;
      const line = await run.access.create("JournalLine", {
        journal_entry_id: entryId,
        ledger_account_id: account,
        description: `Depreciation ${p.key}`,
        ...side,
        ...(currency !== undefined ? { currency } : {}),
      });
      if (line.kind === "refused") {
        run.tally.refuse(`JournalEntry ${entryId} line`, line);
        linesOk = false;
      }
    }
    if (!linesOk) continue;
    let posted = await run.access.transition("JournalEntry", entryId, "post");
    // A period that was closed before its charge posted is caught up in the run's own period: the
    // draft is re-dated there and posted, so the expense lands in the first open month instead of
    // never, and the draft does not outlive the refusal. The marker keeps naming the month charged.
    const lateDate = period.endDate;
    if (
      posted.kind === "refused" &&
      posted.error === "period_locked" &&
      str(entry, "entry_date") !== lateDate
    ) {
      const redated = await run.access.update("JournalEntry", entryId, { entry_date: lateDate });
      if (redated.kind === "refused") {
        run.tally.refuse(`JournalEntry ${entryId} re-date`, redated);
        continue;
      }
      posted = await run.access.transition("JournalEntry", entryId, "post");
      if (posted.kind === "written") run.tally.count("caught_up_into_open_period");
    }
    if (posted.kind === "written") {
      run.tally.count("posted");
      if (p.key !== period.key) run.tally.count("caught_up");
    } else if (posted.status === 409) run.tally.count("moved_by_someone_else");
    else run.tally.refuse(`JournalEntry ${entryId} post`, posted);
  }
  return null;
}

async function accountId(run: Run, code: string): Promise<string | null> {
  const rows = await readAll(
    run,
    "LedgerAccount",
    [{ field: "account_code", value: code }],
    "a ledger account by code",
  );
  return rows.length === 1 ? str(rows[0], "id") : null;
}

// ---- inventory reorder --------------------------------------------------------------------------

const OPEN_PO_STATES = ["draft", "submitted", "approved"] as const;
const QTY_SCALE = 3;
const PRICE_SCALE = 4;

async function inventoryReorder(run: Run): Promise<JobHandlerResult | null> {
  const items = await readAll(
    run,
    "Item",
    [{ field: "status", value: "active" }],
    "the active items",
  );
  const watched = items.filter((i) => units(i["reorder_point"], QTY_SCALE) !== null);
  run.tally.count("items_with_reorder_point", watched.length);
  if (watched.length === 0) return null;

  const levels = await readAll(run, "StockLevel", [], "the stock levels");
  const projected = new Map<string, bigint>();
  for (const l of levels) {
    const item = str(l, "item_id");
    if (item === null) continue;
    const p =
      (units(l["quantity_on_hand"], QTY_SCALE) ?? 0n) -
      (units(l["quantity_reserved"], QTY_SCALE) ?? 0n) +
      (units(l["quantity_incoming"], QTY_SCALE) ?? 0n);
    projected.set(item, (projected.get(item) ?? 0n) + p);
  }

  const openPos = await readAll(
    run,
    "PurchaseOrder",
    [{ field: "state", op: "in", value: [...OPEN_PO_STATES] }],
    "the open purchase orders",
  );
  const openPoIds = new Set(openPos.map((p) => str(p, "id")));
  const openPoLines =
    openPoIds.size === 0
      ? []
      : await linesOf(
          run,
          [...openPoIds].filter((x): x is string => x !== null),
        );
  const onOrder = new Set<string>();
  for (const line of openPoLines) {
    const outstanding =
      (units(line["quantity"], QTY_SCALE) ?? 0n) -
      (units(line["received_quantity"], QTY_SCALE) ?? 0n);
    const item = str(line, "item_id");
    if (item !== null && outstanding > 0n) onOrder.add(item);
  }

  const groups = new Map<
    string,
    { vendor: string; currency: string; lines: Record<string, unknown>[] }
  >();
  for (const item of watched) {
    const itemId = str(item, "id") as string;
    const point = units(item["reorder_point"], QTY_SCALE) as bigint;
    const level = projected.get(itemId) ?? 0n;
    if (level >= point) continue;
    run.tally.count("below_reorder_point");
    if (onOrder.has(itemId)) {
      run.tally.count("already_on_order");
      continue;
    }
    const supplier = await lastSupplier(run, itemId);
    if (supplier === null) {
      run.tally.count("no_supplier_history");
      continue;
    }
    const configured = units(item["reorder_quantity"], QTY_SCALE);
    const qty = configured !== null && configured > 0n ? configured : point - level;
    if (qty <= 0n) continue;
    const key = `${supplier.vendor}\u0000${supplier.currency}`;
    const group = groups.get(key) ?? {
      vendor: supplier.vendor,
      currency: supplier.currency,
      lines: [],
    };
    group.lines.push({
      item_id: itemId,
      description: str(item, "name") ?? itemId,
      quantity: renderUnits(qty, QTY_SCALE),
      unit_price: renderUnits(supplier.unitPrice, PRICE_SCALE),
      // Rounded to the order currency's minor unit (ADR-0528): a fils for a KWD order.
      line_total: renderUnits(
        mul(qty, QTY_SCALE, supplier.unitPrice, PRICE_SCALE, currencyMinorUnits(supplier.currency)),
        currencyMinorUnits(supplier.currency),
      ),
    });
    groups.set(key, group);
  }

  const today = isoDate(run.at);
  const marker = `[reorder:${today}]`;
  for (const group of groups.values()) {
    const stop = aborted(run);
    if (stop !== null) return stop;
    const groupPlaces = currencyMinorUnits(group.currency);
    const subtotal = group.lines.reduce(
      (s, l) => s + (units(l["line_total"], groupPlaces) ?? 0n),
      0n,
    );
    // A previous attempt of this run may have created the header and not every line; finishing that
    // draft rather than opening a second is what makes the retry a retry.
    const reuse = openPos.find(
      (p) =>
        str(p, "state") === "draft" &&
        str(p, "vendor_id") === group.vendor &&
        str(p, "currency") === group.currency &&
        (str(p, "notes") ?? "").includes(marker),
    );
    let poId = reuse === undefined ? null : str(reuse, "id");
    if (poId === null) {
      const po = await run.access.create("PurchaseOrder", {
        vendor_id: group.vendor,
        order_date: today,
        currency: group.currency,
        subtotal: renderUnits(subtotal, groupPlaces),
        total: renderUnits(subtotal, groupPlaces),
        notes: `Drafted by the reorder-point sweep ${marker}`,
      });
      if (po.kind === "refused" || po.record === null) {
        if (po.kind === "refused") run.tally.refuse(`PurchaseOrder for vendor ${group.vendor}`, po);
        continue;
      }
      poId = str(po.record, "id");
      run.tally.count("purchase_orders_drafted");
    }
    for (const line of group.lines) {
      const r = await run.access.create("PurchaseOrderLine", { purchase_order_id: poId, ...line });
      if (r.kind === "written") run.tally.count("lines_drafted");
      else run.tally.refuse(`PurchaseOrderLine item ${String(line["item_id"])}`, r);
    }
  }
  return null;
}

async function linesOf(run: Run, poIds: readonly string[]): Promise<EntityRecord[]> {
  const out: EntityRecord[] = [];
  for (let i = 0; i < poIds.length; i += 200) {
    out.push(
      ...(await readAll(
        run,
        "PurchaseOrderLine",
        [{ field: "purchase_order_id", op: "in", value: poIds.slice(i, i + 200) }],
        "the open purchase order lines",
      )),
    );
  }
  return out;
}

/**
 * The vendor, currency and price of the latest non-cancelled purchase of an item. `Item` declares
 * no preferred vendor, so the purchase history is the only evidence of who supplies it — and an item
 * never bought is reported rather than drafted against a vendor nobody chose.
 */
async function lastSupplier(
  run: Run,
  itemId: string,
): Promise<{ vendor: string; currency: string; unitPrice: bigint } | null> {
  const lines = await readAll(
    run,
    "PurchaseOrderLine",
    [{ field: "item_id", value: itemId }],
    "an item's purchase history",
  );
  if (lines.length === 0) return null;
  const poIds = [
    ...new Set(
      lines.map((l) => str(l, "purchase_order_id")).filter((x): x is string => x !== null),
    ),
  ];
  const pos: EntityRecord[] = [];
  for (let i = 0; i < poIds.length; i += 200) {
    pos.push(
      ...(await readAll(
        run,
        "PurchaseOrder",
        [{ field: "id", op: "in", value: poIds.slice(i, i + 200) }],
        "an item's purchase orders",
      )),
    );
  }
  const byId = new Map(
    pos.filter((p) => str(p, "state") !== "cancelled").map((p) => [str(p, "id"), p]),
  );
  let best: { po: EntityRecord; line: EntityRecord } | null = null;
  for (const line of lines) {
    const po = byId.get(str(line, "purchase_order_id"));
    if (po === undefined) continue;
    if (best === null || orderKey(po) > orderKey(best.po)) best = { po, line };
  }
  if (best === null) return null;
  const vendor = str(best.po, "vendor_id");
  const currency = str(best.po, "currency");
  const unitPrice = units(best.line["unit_price"], PRICE_SCALE);
  return vendor === null || currency === null || unitPrice === null
    ? null
    : { vendor, currency, unitPrice };
}

function orderKey(po: EntityRecord): string {
  return `${str(po, "order_date") ?? ""}|${str(po, "created_at") ?? ""}|${str(po, "id") ?? ""}`;
}

// ---- sales order → invoice ----------------------------------------------------------------------

function eventRecordId(ctx: JobHandlerContext): string | null {
  const input = ctx.input;
  if (input === null || typeof input !== "object") return null;
  const id = (input as { id?: unknown }).id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

async function salesOrderToInvoice(run: Run): Promise<JobHandlerResult | null> {
  const soId = eventRecordId(run.ctx);
  if (soId === null)
    return failed("event_record_missing", "the event names no sales order id", false);
  const so = await run.access.read("SalesOrder", soId);
  if (so === null)
    return failed(
      "sales_order_not_found",
      `sales order ${soId} does not exist in this tenant`,
      false,
    );
  const state = str(so, "state");
  if (state === "invoiced" || state === "closed") {
    run.tally.count("already_invoiced");
    return null;
  }
  if (state !== "fulfilled") {
    run.tally.count(`skipped_state_${state ?? "unknown"}`);
    return null;
  }

  const lines = [
    ...(await readAll(
      run,
      "SalesOrderLine",
      [{ field: "sales_order_id", value: soId }],
      "a sales order's lines",
    )),
  ].sort((a, b) =>
    `${str(a, "created_at") ?? ""}|${str(a, "id") ?? ""}`.localeCompare(
      `${str(b, "created_at") ?? ""}|${str(b, "id") ?? ""}`,
    ),
  );
  const fulfilled = lines.filter((l) => (units(l["fulfilled_quantity"], QTY_SCALE) ?? 0n) > 0n);
  if (fulfilled.length === 0) {
    // `fulfilled_quantity` defaults to 0; a shipment entering `shipped` advances it for a stocked
    // item's line, and nothing advances it for a service line or a line with no item — a person
    // does. An order marked fulfilled with none recorded is not evidence of what was delivered, and
    // invoicing the ordered quantity instead would bill a figure nobody confirmed.
    return failed(
      "nothing_fulfilled",
      `sales order ${soId} is 'fulfilled' and none of its lines records a fulfilled_quantity; nothing was invoiced`,
      false,
    );
  }
  const partial =
    fulfilled.length < lines.length ||
    fulfilled.some(
      (l) =>
        (units(l["fulfilled_quantity"], QTY_SCALE) ?? 0n) < (units(l["quantity"], QTY_SCALE) ?? 0n),
    );
  // Every figure in the order's own currency's minor unit (ADR-0528).
  const soPlaces = currencyMinorUnits(str(so, "currency") ?? "USD");
  const soTax = units(so["tax_total"], soPlaces) ?? 0n;
  if (partial && soTax !== 0n) {
    // The order carries tax at the header only, with no rate on any line, so the share of it a
    // partial delivery owes is not recorded anywhere; apportioning it by value would invent a tax
    // figure on a document that is a tax record.
    return failed(
      "partial_fulfilment_tax_unallocable",
      `sales order ${soId} is partly fulfilled and carries header-level tax with no per-line rate; its invoice needs a person`,
      false,
    );
  }

  const invoiceLines = fulfilled.map((l, i) => {
    const qty = units(l["fulfilled_quantity"], QTY_SCALE) as bigint;
    const price = units(l["unit_price"], PRICE_SCALE) ?? 0n;
    return {
      position: i,
      description: str(l, "description") ?? `Line ${(i + 1).toString()}`,
      quantity: renderUnits(qty, QTY_SCALE),
      unit_price: renderUnits(price, PRICE_SCALE),
      line_total: renderUnits(mul(qty, QTY_SCALE, price, PRICE_SCALE, soPlaces), soPlaces),
    };
  });
  const subtotal = invoiceLines.reduce((s, l) => s + (units(l.line_total, soPlaces) ?? 0n), 0n);
  const tax = partial ? 0n : soTax;

  const marker = `[sales_order:${soId}]`;
  const accountIdOf = str(so, "account_id");
  const candidates =
    accountIdOf === null
      ? []
      : await readAll(
          run,
          "Invoice",
          [{ field: "account_id", value: accountIdOf }],
          "the account's invoices",
        );
  let invoice = candidates.find((i) => (str(i, "notes") ?? "").includes(marker)) ?? null;
  if (invoice === null) {
    // `due_date` is required and this handler sends none: `applySettingsDefaults` fills it from the
    // tenant's payment terms, the only place a customer's terms exist (an Account carries none). So
    // without them the create is a 422 *after* the order was read and the lines computed, named only
    // as `validation_failed`. Asked first and named, and deliberately not defaulted: a term is a
    // contractual fact between the tenant and its customer, and "due on receipt" would make every
    // invoice this job writes overdue at once — which the overdue job would then act on.
    const terms = (await run.settings.get(run.access.tenantId)).finance?.defaultPaymentTermsDays;
    if (terms === undefined) {
      return failed(
        "payment_terms_unconfigured",
        `sales order ${soId} is ready to invoice and the tenant's finance settings name no defaultPaymentTermsDays,` +
          " the only source of an invoice's due_date; nothing was written. Set finance.defaultPaymentTermsDays" +
          " (PUT /v1/admin/settings), then invoke this job again for the order",
        false,
      );
    }
    const created = await run.access.create("Invoice", {
      account_id: accountIdOf,
      currency: str(so, "currency"),
      issue_date: isoDate(run.at),
      subtotal: renderUnits(subtotal, soPlaces),
      tax_total: renderUnits(tax, soPlaces),
      total: renderUnits(subtotal + tax, soPlaces),
      notes: `Generated from sales order ${str(so, "so_number") ?? soId} ${marker}`,
    });
    if (created.kind === "refused" || created.record === null) {
      if (created.kind === "refused") run.tally.refuse(`Invoice for SalesOrder ${soId}`, created);
      return null;
    }
    invoice = created.record;
    run.tally.count("invoices_created");
  } else {
    run.tally.count("invoice_resumed");
  }
  const invoiceId = str(invoice, "id") as string;
  const present = await readAll(
    run,
    "InvoiceLine",
    [{ field: "invoice_id", value: invoiceId }],
    "an invoice's lines",
  );
  const positions = new Set(present.map((l) => l["position"]));
  for (const line of invoiceLines) {
    if (positions.has(line.position)) continue;
    const r = await run.access.create("InvoiceLine", { invoice_id: invoiceId, ...line });
    if (r.kind === "written") run.tally.count("lines_created");
    else run.tally.refuse(`InvoiceLine ${line.position.toString()} of ${invoiceId}`, r);
  }
  if (run.tally.refused.length > 0) return null;
  const moved = await run.access.transition("SalesOrder", soId, "invoice");
  if (moved.kind === "written") run.tally.count("sales_order_invoiced");
  else if (moved.status === 409) run.tally.count("moved_by_someone_else");
  else run.tally.refuse(`SalesOrder ${soId} invoice`, moved);
  return null;
}

// ---- work order completion ----------------------------------------------------------------------

async function workOrderCompletion(run: Run): Promise<JobHandlerResult | null> {
  const woId = eventRecordId(run.ctx);
  if (woId === null)
    return failed("event_record_missing", "the event names no work order id", false);
  const wo = await run.access.read("WorkOrder", woId);
  if (wo === null)
    return failed(
      "work_order_not_found",
      `work order ${woId} does not exist in this tenant`,
      false,
    );
  if (str(wo, "state") !== "completed") {
    run.tally.count(`skipped_state_${str(wo, "state") ?? "unknown"}`);
    return null;
  }
  const completed = units(wo["completed_quantity"], QTY_SCALE) ?? 0n;
  if (completed <= 0n) {
    return failed(
      "no_completed_quantity",
      `work order ${woId} is 'completed' with no completed_quantity recorded; nothing was moved`,
      false,
    );
  }
  const warehouse = str(wo, "warehouse_id");
  if (warehouse === null) {
    return failed(
      "work_order_has_no_warehouse",
      `work order ${woId} names no warehouse to move stock in`,
      false,
    );
  }
  const bomId = str(wo, "bom_id");
  if (bomId === null) {
    // An item may have several bills of materials (versions, drafts); choosing one for the work
    // order would consume stock by a recipe nobody named.
    return failed("work_order_has_no_bom", `work order ${woId} names no bill of materials`, false);
  }
  const bom = await run.access.read("BillOfMaterials", bomId);
  const output = units(bom?.["output_quantity"], QTY_SCALE) ?? 0n;
  if (bom === null || output <= 0n) {
    return failed(
      "bom_unusable",
      `bill of materials ${bomId} is missing or has no output quantity`,
      false,
    );
  }
  const bomLines = await readAll(
    run,
    "BomLine",
    [{ field: "bom_id", value: bomId }],
    "a bill of materials' lines",
  );

  const reference = `WO:${woId}`;
  const existing = await readAll(
    run,
    "StockMovement",
    [{ field: "reference", value: reference }],
    "a work order's movements",
  );
  const done = new Set(
    existing.map((m) => `${str(m, "movement_type") ?? ""}|${str(m, "item_id") ?? ""}`),
  );
  const occurredAt = run.at.toISOString();
  // One issue per component, summed: the idempotency marker is (movement type, item), so two BOM
  // lines naming one component written as two movements would read as one already moved on a retry
  // that found only the first, and the second would never be issued.
  const issues = new Map<string, bigint>();
  for (const line of bomLines) {
    const component = str(line, "component_item_id");
    const per = units(line["quantity"], 4);
    if (component === null || per === null) continue;
    const scrap = units(line["scrap_pct"], 2) ?? 0n;
    // per × completed / output × (1 + scrap/100), exact and rounded once. Scales: per 4 + completed
    // 3 − output 3 = 4, and the trailing ×10 in the divisor brings it to the movement's 3. Scrap is
    // at scale 2 so 5.00% is 500, and (10000 + 500) / 10000 is the 1.05 it means.
    const qty = divRound(per * completed * (10000n + scrap), output * 10000n * 10n);
    issues.set(component, (issues.get(component) ?? 0n) + qty);
  }
  const movements: Record<string, unknown>[] = [...issues].map(([component, qty]) => ({
    item_id: component,
    movement_type: "issue",
    quantity: renderUnits(qty, QTY_SCALE),
    reason: "Consumed by work order",
  }));
  movements.push({
    item_id: str(wo, "item_id"),
    movement_type: "receipt",
    quantity: renderUnits(completed, QTY_SCALE),
    reason: "Produced by work order",
  });
  let issueRefused = false;
  for (const m of movements) {
    const key = `${String(m["movement_type"])}|${String(m["item_id"])}`;
    if (done.has(key)) {
      run.tally.count("already_moved");
      continue;
    }
    // The finished good is received only once every component was consumed: a receipt beside a
    // refused issue would put stock on hand (and its value in the inventory account) that nothing
    // was used to make. A later run writes it beside the issue that was missing.
    if (m["movement_type"] === "receipt" && issueRefused) {
      run.tally.count("receipt_withheld");
      continue;
    }
    const r = await run.access.create("StockMovement", {
      ...m,
      warehouse_id: warehouse,
      reference,
      occurred_at: occurredAt,
    });
    if (r.kind === "written") run.tally.count(`${String(m["movement_type"])}_movements`);
    else {
      if (m["movement_type"] === "issue") issueRefused = true;
      run.tally.refuse(`StockMovement ${key}`, r);
    }
  }
  return null;
}

// ---- industry pack reminders (ADR-0604) ---------------------------------------------------------

/** A record a reminder found, by id and the stage it was found in — what the notice fingerprints. */
interface Found {
  readonly id: string;
  readonly stage: string;
}

/**
 * Tells the reminder's roles about what the sweep found, once per distinct set: the notice is keyed
 * on the role and a fingerprint of the ids and stages, so an hourly sweep over the same set raises
 * nothing new. Without a notification store the run only counts, and says so in its output.
 */
async function remind(run: Run, key: PackReminderKey, found: readonly Found[]): Promise<void> {
  run.tally.count("found", found.length);
  if (found.length === 0) return;
  if (run.notices === null) {
    run.tally.count("notices_not_configured");
    return;
  }
  for (const dispatch of buildPackReminderDispatches(
    run.ctx.tenantId,
    key,
    found,
    run.at.toISOString(),
  )) {
    if (await run.notices.record(dispatch)) run.tally.count("notices_raised");
  }
}

/** Active projects at or past their target completion, and work orders scheduled for a past date. */
async function constructionMilestoneReminder(run: Run): Promise<JobHandlerResult | null> {
  const today = isoDate(run.at);
  const horizon = plusDays(today, 14);
  const found: Found[] = [];
  const projects = await readAll(
    run,
    "Project",
    [{ field: "status", value: "active" }],
    "the active projects",
  );
  for (const p of projects) {
    const id = str(p, "id");
    const target = str(p, "target_completion_date");
    if (id === null || target === null) continue;
    if (target < today) {
      run.tally.count("projects_past_target_completion");
      found.push({ id, stage: "project_overdue" });
    } else if (target <= horizon) {
      run.tally.count("projects_due_within_14_days");
      found.push({ id, stage: "project_due_soon" });
    }
  }
  const orders = await readAll(
    run,
    "WorkOrder",
    [{ field: "status", value: "scheduled" }],
    "the scheduled work orders",
  );
  for (const w of orders) {
    const id = str(w, "id");
    const date = str(w, "scheduled_date");
    if (id === null || date === null || date >= today) continue;
    run.tally.count("work_orders_past_scheduled_date");
    found.push({ id, stage: "work_order_late" });
  }
  await remind(run, "construction_schedule", found);
  return null;
}

/** Enrollments still `enrolled`, never activated — the pack's only open-enrollment fact. */
async function educationEnrollmentReminder(run: Run): Promise<JobHandlerResult | null> {
  const pending = await readAll(
    run,
    "Enrollment",
    [{ field: "status", value: "enrolled" }],
    "the enrollments not yet activated",
  );
  const found: Found[] = [];
  for (const e of pending) {
    const id = str(e, "id");
    if (id !== null) found.push({ id, stage: "not_activated" });
  }
  run.tally.count("enrollments_not_activated", found.length);
  await remind(run, "education_enrollments_pending", found);
  return null;
}

/** A case's SLA standing at `at`: past its due time, due within 24 hours, or neither. */
export function caseSlaStage(slaDueAt: string, at: Date): "overdue" | "due_within_24h" | null {
  const due = Date.parse(slaDueAt);
  if (!Number.isFinite(due)) return null;
  if (due < at.getTime()) return "overdue";
  if (due <= at.getTime() + 86_400_000) return "due_within_24h";
  return null;
}

async function governmentCaseSlaReminder(run: Run): Promise<JobHandlerResult | null> {
  const open = await readAll(
    run,
    "Case",
    [{ field: "state", op: "in", value: ["intake", "under_review"] }],
    "the open cases",
  );
  const found: Found[] = [];
  for (const c of open) {
    const id = str(c, "id");
    const due = str(c, "sla_due_at");
    if (id === null) continue;
    if (due === null) {
      run.tally.count("cases_without_sla");
      continue;
    }
    const stage = caseSlaStage(due, run.at);
    if (stage === null) continue;
    run.tally.count(`cases_${stage}`);
    found.push({ id, stage });
  }
  await remind(run, "government_case_sla", found);
  return null;
}

/** Received or shelved lots expiring within three days, or already past their date. Changes nothing. */
async function groceryExpiringLotsReminder(run: Run): Promise<JobHandlerResult | null> {
  const today = isoDate(run.at);
  const lots = await readAll(
    run,
    "PerishableLot",
    [
      { field: "state", op: "in", value: ["received", "on_shelf"] },
      { field: "expiration_date", op: "lte", value: plusDays(today, 3) },
    ],
    "the lots expiring within three days",
  );
  const found: Found[] = [];
  for (const lot of lots) {
    const id = str(lot, "id");
    const expires = str(lot, "expiration_date");
    if (id === null || expires === null) continue;
    const stage = expires < today ? "expired" : "expiring_within_3_days";
    run.tally.count(`lots_${stage}`);
    found.push({ id, stage });
  }
  await remind(run, "grocery_expiring_lots", found);
  return null;
}

/** How long after its scheduled time an encounter still `scheduled` is taken as a no-show. */
export const NO_SHOW_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * Counts tomorrow's encounters (the patient reminder its description promises is not sent: a
 * patient's address is `phi` and no channel addresses a patient) and moves every encounter still
 * `scheduled` a day after its time to `no_show`, through the transition a person would fire, so the
 * grant, the guards and the audit row are a person's. Idempotent: a moved encounter is no longer
 * `scheduled`, so a re-run finds nothing to move.
 */
async function healthcareAppointmentReminder(run: Run): Promise<JobHandlerResult | null> {
  const scheduled = await readAll(
    run,
    "Encounter",
    [{ field: "state", value: "scheduled" }],
    "the scheduled encounters",
  );
  const now = run.at.getTime();
  for (const e of scheduled) {
    const id = str(e, "id");
    const at = Date.parse(str(e, "scheduled_at") ?? "");
    if (id === null || !Number.isFinite(at)) continue;
    if (at > now && at <= now + 86_400_000) {
      run.tally.count("encounters_within_24_hours");
      continue;
    }
    if (at >= now - NO_SHOW_AFTER_MS) continue;
    if (aborted(run) !== null) return aborted(run);
    const r = await run.access.transition("Encounter", id, "mark_no_show");
    if (r.kind === "refused") run.tally.refuse(`Encounter ${id}`, r);
    else run.tally.count("marked_no_show");
  }
  return null;
}

/** Active items whose stock on hand, across warehouses, is below their reorder point. */
async function retailLowStockReminder(run: Run): Promise<JobHandlerResult | null> {
  const items = await readAll(
    run,
    "Item",
    [{ field: "status", value: "active" }],
    "the active items",
  );
  const watched = items.filter((i) => units(i["reorder_point"], QTY_SCALE) !== null);
  run.tally.count("items_with_reorder_point", watched.length);
  if (watched.length === 0) return null;
  const levels = await readAll(run, "StockLevel", [], "the stock levels");
  const onHand = new Map<string, bigint>();
  for (const l of levels) {
    const item = str(l, "item_id");
    if (item !== null)
      onHand.set(item, (onHand.get(item) ?? 0n) + (units(l["quantity_on_hand"], QTY_SCALE) ?? 0n));
  }
  const found: Found[] = [];
  for (const item of watched) {
    const id = str(item, "id");
    if (id === null) continue;
    if ((onHand.get(id) ?? 0n) < (units(item["reorder_point"], QTY_SCALE) as bigint))
      found.push({ id, stage: "below_reorder_point" });
  }
  run.tally.count("below_reorder_point", found.length);
  await remind(run, "retail_low_stock", found);
  return null;
}

// ---- payment gateway sync (ADR-0604, ADR-0622) ---------------------------------------------------

/** Every way a settled charge is left unrecorded on purpose, counted by this name in the run's output. */
export const CHARGE_SKIP_REASONS = [
  "not_settled",
  "livemode_mismatch",
  "no_invoice_named",
  "fully_refunded",
  "currency_unsupported",
  "invoice_not_found",
  "currency_mismatch",
  "payment_closed",
] as const;
type ChargeSkip = (typeof CHARGE_SKIP_REASONS)[number];

/**
 * Every way a refund is left unapplied on purpose (ADR-0622), counted as `refund_<reason>`. None of
 * them moves money; each is a refund the ERP already reflects, or one it has no payment to reverse.
 */
export const REFUND_SKIP_REASONS = [
  /** The ERP already records no more than the charge kept: the refund was applied, or recorded at once. */
  "already_applied",
  /** No Payment was recorded for the charge (it named no invoice, or a person recorded it by hand). */
  "charge_not_recorded",
  "livemode_mismatch",
  "currency_unsupported",
  /**
   * The replacement this refund calls for exists and is `failed` (a person failed it by hand), so the
   * job does not record a second one; a person decides. Not held — nothing the job does would change it.
   */
  "replacement_failed",
  /** A replacement reference would exceed `Payment.reference`'s 120 characters. */
  "reference_too_long",
] as const;
type RefundSkip = (typeof REFUND_SKIP_REASONS)[number];

/** `Payment.reference`'s declared length. */
const PAYMENT_REFERENCE_MAX = 120;

/**
 * Records the company's settled Stripe charges since the watermark, each as one inbound `Payment`
 * against the invoice its metadata names (`crossengin_invoice_id`, or `crossengin_invoice_number`),
 * through the gateway's own create, submit and complete — so the allocation guard, the settlement
 * posting (Dr cash, Dr bank charges for Stripe's fee, Cr AR) and the invoice's paid mark are a
 * person's. Idempotent by the charge id in `reference`: a re-read charge is resumed where a previous
 * run stopped, or skipped. A charge left unrecorded on purpose is counted by its reason; a write the
 * gateway refuses fails the run, and the watermark stops before that charge so the next run asks
 * again once a person has put it right.
 *
 * Then the refunds made since the refund watermark (ADR-0622), read from Stripe's `charge.refunded`
 * events, are applied to the payments this sync recorded — see {@link applyStripeRefunds}. Then the
 * company's Adyen settlement batches, where it connected Adyen — see {@link adyenSync}.
 */
async function paymentGatewaySync(run: Run): Promise<JobHandlerResult | null> {
  const source = run.paymentGateway;
  if (source === null)
    return failed(
      "payment_gateway_unconfigured",
      "--payment-gateway-sync is not configured",
      false,
    );
  const tenantId = run.access.tenantId;
  let gw: OpenedPaymentGateway | null;
  try {
    gw = await source.open(tenantId);
  } catch (err) {
    if (err instanceof GatewayKeyUnopenable)
      return failed("payment_gateway_key_unopenable", err.message, false);
    throw err;
  }
  let adyen: OpenedAdyenGateway | null = null;
  if (source.adyen !== null) {
    try {
      adyen = await source.adyen.open(tenantId);
    } catch (err) {
      if (err instanceof GatewayKeyUnopenable)
        return failed("payment_gateway_key_unopenable", err.message, false);
      throw err;
    }
  }
  if (gw === null && adyen === null) {
    run.tally.count("not_connected");
    return null;
  }
  if (gw !== null) {
    const early = await stripeSync(run, source, gw);
    if (early !== null) return early;
  }
  if (adyen !== null && source.adyen !== null) {
    const early = await adyenSync(run, source, source.adyen, adyen);
    if (early !== null) return early;
  }
  return aborted(run);
}

async function stripeSync(
  run: Run,
  source: PaymentGatewaySource,
  gw: OpenedPaymentGateway,
): Promise<JobHandlerResult | null> {
  const tenantId = run.access.tenantId;
  const sinceMs = gw.syncedThrough !== null ? Date.parse(gw.syncedThrough) : run.at.getTime();
  let charges: readonly StripeCharge[];
  try {
    charges = await source.charges(gw.key, Math.floor(sinceMs / 1000));
  } catch (err) {
    if (err instanceof StripeUnavailable) {
      await source.record(tenantId, { lastSyncError: err.message.slice(0, 500) });
      return failed(
        err.retryable ? "payment_gateway_unavailable" : "payment_gateway_refused",
        err.message,
        err.retryable,
      );
    }
    throw err;
  }
  run.tally.count("charges_read", charges.length);
  let latest: number | null = null;
  // The watermark stops before the earliest charge that may still need recording: one whose write was
  // refused, and one Stripe still reports `pending` (a bank debit settles days after it is created, so
  // moving past it would lose it when it succeeds). A failed or otherwise unrecordable charge does not
  // hold it — it would hold it for ever.
  let earliestHeld: number | null = null;
  for (const charge of charges) {
    if (aborted(run) !== null) break;
    const before = run.tally.refused.length;
    const skip = await recordCharge(run, gw, charge);
    if (skip !== null) run.tally.count(`skipped_${skip}`);
    if (run.tally.refused.length > before || charge.status === "pending") {
      earliestHeld =
        earliestHeld === null ? charge.created : Math.min(earliestHeld, charge.created);
    }
    latest = latest === null ? charge.created : Math.max(latest, charge.created);
  }
  const mark = earliestHeld ?? latest;
  const chargesRefused = run.tally.refused.length;

  // ── Refunds (ADR-0622) and disputes (ADR-0630) ── one event watermark, which starts where the
  // charge watermark started on a row connected before it existed. Every read starts a little before
  // it (re-reading is harmless: both are applied by state). A window older than Stripe keeps events
  // for is also read from the refund and dispute lists, because its events no longer exist.
  const refundsFromIso = gw.refundsSyncedThrough ?? gw.syncedThrough;
  const refundsFromMs = refundsFromIso !== null ? Date.parse(refundsFromIso) : run.at.getTime();
  const refundsFrom = Math.floor(refundsFromMs / 1000);
  const readFrom = Math.max(0, refundsFrom - STRIPE_READ_OVERLAP_SECONDS);
  let refundMark: number | null = null;
  let refundError: string | null = null;
  if (aborted(run) === null) {
    try {
      const events = await source.events(gw.key, readFrom);
      let listed: StripeListed | null = null;
      const retainedFrom = Math.floor(run.at.getTime() / 1000) - STRIPE_EVENT_RETENTION_SECONDS;
      if (refundsFrom < retainedFrom) {
        run.tally.count("listed_beyond_event_retention");
        listed = {
          refunds: await source.refunds(gw.key, readFrom),
          disputes: await source.disputes(gw.key, readFrom),
          // Everything before this was read from the lists, and everything after it is still in
          // Stripe's events, so the watermark may move here even when no event arrived — otherwise
          // every later run would list the same old window again.
          through: retainedFrom,
        };
      }
      refundMark = await applyStripeGatewayEvents(run, source, gw, events, listed);
    } catch (err) {
      if (!(err instanceof StripeUnavailable)) throw err;
      refundError = err.message;
    }
  }
  // ── Payouts (ADR-0649) ── only for a company keeping a gateway clearing account, after the charges
  // and refunds above so a replacement recorded this run is paid out with the charge it replaces.
  const payouts = aborted(run) === null ? await stripePayouts(run, source, gw) : null;
  await source.record(tenantId, {
    syncedThrough: {
      to: mark === null ? null : new Date(mark * 1000).toISOString(),
      readFrom: gw.syncedThrough,
    },
    ...(refundError === null
      ? {
          refundsSyncedThrough: {
            to: refundMark === null ? null : new Date(refundMark * 1000).toISOString(),
            readFrom: gw.refundsSyncedThrough ?? null,
          },
        }
      : {}),
    ...(payouts !== null && payouts.error === null
      ? {
          payoutsSyncedThrough: {
            to: payouts.mark === null ? null : new Date(payouts.mark * 1000).toISOString(),
            readFrom: gw.payoutsSyncedThrough ?? null,
          },
        }
      : {}),
    ...(payouts !== null ? { payoutItemsPending: payouts.pending } : {}),
    lastSyncError:
      refundError !== null
        ? `refunds were not read: ${refundError}`.slice(0, 500)
        : payouts !== null && payouts.error !== null
          ? `payouts were not read: ${payouts.error}`.slice(0, 500)
        : run.tally.refused.length === 0
          ? null
          : `${run.tally.refused.length.toString()} write(s) refused (${chargesRefused.toString()} for charges); the run's record in meta.job_runs names each`.slice(
              0,
              500,
            ),
  });
  if (refundError !== null) return failed("payment_gateway_refunds_unavailable", refundError, true);
  if (payouts !== null && payouts.error !== null)
    return failed("payment_gateway_payouts_unavailable", payouts.error, true);
  return null;
}

/**
 * How far back the first payout read reaches (ADR-0649): a payout is created days after the charges
 * it pays out, so a company that sets the clearing account finds the payouts of the charges recorded
 * just before. A payment settled to cash before the setting gains a payout and moves nothing.
 */
export const STRIPE_PAYOUT_FIRST_WINDOW_SECONDS = 30 * 86_400;

/**
 * How far behind the payout watermark every run reads payouts again, only to find one Stripe
 * reported `paid` and has since reported `failed` (ADR-0658). Stripe says a bank can return a
 * payout several business days after it arrived; fourteen days covers that with room. A payout
 * failing later than this is found only by a person, or when a later payout pays its money again
 * (its `payout_failure` balance transaction names it).
 */
export const STRIPE_PAYOUT_FAILURE_LOOKBACK_SECONDS = 14 * 86_400;

/** Stripe's payout statuses that are not final yet: the watermark holds at the earliest of them. */
const STRIPE_PAYOUT_NOT_YET_PAID = new Set(["pending", "in_transit"]);
/** Stripe's payout statuses whose money went back to the balance: anything recorded as paid in it is not. */
const STRIPE_PAYOUT_RETURNED = new Set(["failed", "canceled"]);
/** How many failed payouts deep a re-paid payout's own failures are followed. */
const PAYOUT_FAILURE_DEPTH = 5;

/**
 * Moves each card payment a Stripe payout paid out between the gateway clearing account and cash
 * (ADR-0649, ADR-0658) — only for a company whose `finance.paymentGatewayClearingAccountCode` names
 * one; otherwise nothing is read and nothing changes.
 *
 * Every payout created since the payout watermark is read, and, in a look-back window behind it
 * ({@link STRIPE_PAYOUT_FAILURE_LOOKBACK_SECONDS}), again — for one reported `paid` that has since
 * failed. Then, in this order:
 *
 * 1. **A failed or canceled payout** has whatever was recorded as paid out in it undone
 *    ({@link stripePayoutReturned}): the money is back in the gateway's balance.
 * 2. **What earlier traces left pending** — a charge the ERP had not recorded, a refund it had not
 *    applied — is looked at again ({@link resolvePendingPayoutItems}), before this run adds to it.
 * 3. **A `paid` automatic payout** since the watermark is traced ({@link traceStripePayout}): the
 *    refunds and disputes it deducted, the earlier failed payouts it pays again, and the charges it
 *    paid out. A manual payout is named and left (Stripe lists balance transactions for automatic
 *    payouts only). A payout still `pending` or `in_transit` holds the watermark, as does one whose
 *    payments a write refused.
 *
 * Returns the new watermark (Unix seconds, or null to leave it), a read failure, and the pending
 * items as the run leaves them; or null when the company keeps no clearing account.
 */
async function stripePayouts(
  run: Run,
  source: PaymentGatewaySource,
  gw: OpenedPaymentGateway,
): Promise<{
  readonly mark: number | null;
  readonly error: string | null;
  readonly pending: readonly PendingPayoutItem[];
} | null> {
  const finance = (await run.settings.get(run.access.tenantId)).finance;
  if (!financeAccountCodeIsSet(finance?.paymentGatewayClearingAccountCode)) return null;
  const pending = new PendingPayouts(gw.payoutItemsPending ?? [], run.at);
  const fromIso = gw.payoutsSyncedThrough ?? null;
  const fromS =
    fromIso !== null
      ? Math.floor(Date.parse(fromIso) / 1000)
      : Math.floor(run.at.getTime() / 1000) - STRIPE_PAYOUT_FIRST_WINDOW_SECONDS;
  const freshFrom = Math.max(0, fromS - STRIPE_READ_OVERLAP_SECONDS);
  // Payouts before the watermark were traced already; they are read again only to find a failure.
  const readFrom =
    fromIso !== null ? Math.max(0, fromS - STRIPE_PAYOUT_FAILURE_LOOKBACK_SECONDS) : freshFrom;
  const live = gw.environment === "live";
  let read: readonly StripePayout[];
  try {
    read = await source.payouts(gw.key, readFrom);
  } catch (err) {
    if (!(err instanceof StripeUnavailable)) throw err;
    return { mark: null, error: err.message, pending: pending.items };
  }
  run.tally.count("payouts_read", read.length);
  let latest: number | null = null;
  let earliestHeld: number | null = null;
  const hold = (at: number): void => {
    earliestHeld = earliestHeld === null ? at : Math.min(earliestHeld, at);
  };
  // 1. Failures first, so a payout read in the same run that pays the money again finds it unmarked.
  for (const p of read) {
    if (aborted(run) !== null) break;
    if (p.livemode !== live || !STRIPE_PAYOUT_RETURNED.has(p.status)) continue;
    run.tally.count(`payouts_${p.status}`);
    if (!p.automatic) {
      run.tally.count(`payout_manual_failed_not_traced:${p.id}`);
      continue;
    }
    try {
      await stripePayoutReturned(run, source, gw, p.id, null, pending, 0);
    } catch (err) {
      if (!(err instanceof StripeUnavailable)) throw err;
      return { mark: earliestHeld ?? p.created, error: err.message, pending: pending.items };
    }
  }
  // 2. What earlier traces could not act on, before this run adds to it (so nothing is asked twice).
  if (aborted(run) === null) await resolvePendingPayoutItems(run, pending, "", source);
  // 3. Paid payouts since the watermark.
  for (const p of read) {
    if (p.created < freshFrom) {
      run.tally.count("payouts_looked_back");
      continue;
    }
    if (aborted(run) !== null) {
      hold(p.created);
      break;
    }
    latest = latest === null ? p.created : Math.max(latest, p.created);
    if (p.livemode !== live) {
      run.tally.count("payout_livemode_mismatch");
      continue;
    }
    if (STRIPE_PAYOUT_NOT_YET_PAID.has(p.status)) {
      run.tally.count("payouts_not_yet_paid");
      hold(p.created);
      continue;
    }
    if (STRIPE_PAYOUT_RETURNED.has(p.status)) continue;
    if (p.status !== "paid") {
      run.tally.count("payouts_status_unknown");
      continue;
    }
    if (!p.automatic) {
      // Named, because nothing else in the run says which payout a person must trace by hand.
      run.tally.count(`payout_manual_not_traced:${p.id}`);
      continue;
    }
    const before = run.tally.refused.length;
    try {
      await traceStripePayout(run, source, gw, p.id, p.id, pending, 0);
    } catch (err) {
      if (!(err instanceof StripeUnavailable)) throw err;
      return { mark: earliestHeld ?? p.created, error: err.message, pending: pending.items };
    }
    if (run.tally.refused.length > before) hold(p.created);
    run.tally.count("payouts_traced");
  }
  return { mark: earliestHeld ?? latest ?? fromS, error: null, pending: pending.finish(run, "") };
}

/**
 * Traces what one Stripe payout carried, as paid out in `payoutRef` (ADR-0649, ADR-0658): normally
 * the payout itself; for a failed payout whose money a later payout pays again, the failed one's
 * transactions traced as the later one's. Deductions — refunds and disputes the payout took out —
 * come first, then failed payouts it pays again, then the charges it paid out; whatever the ERP
 * cannot act on yet is left pending. Throws `StripeUnavailable` when a list cannot be read.
 */
async function traceStripePayout(
  run: Run,
  source: PaymentGatewaySource,
  gw: OpenedPaymentGateway,
  sourcePayoutId: string,
  payoutRef: string,
  pending: PendingPayouts,
  depth: number,
): Promise<void> {
  const txns = await source.payoutTransactions(gw.key, sourcePayoutId);
  await traceStripeTransactions(
    run,
    source,
    gw,
    withoutOwnFailure(txns, sourcePayoutId),
    payoutRef,
    pending,
    depth,
  );
}

async function traceStripeTransactions(
  run: Run,
  source: PaymentGatewaySource,
  gw: OpenedPaymentGateway,
  txns: readonly StripePayoutTransaction[],
  payoutRef: string,
  pending: PendingPayouts,
  depth: number,
): Promise<void> {
  const charges = new Set<string>();
  const deductions = new Map<string, string>();
  const disputes = new Set<string>();
  for (const t of txns) {
    if ((t.kind === "refund" || t.kind === "dispute") && t.chargeId !== null && t.ref !== null) {
      deductions.set(`${t.chargeId}|${t.ref}`, t.chargeId);
      if (t.kind === "dispute") disputes.add(t.ref);
    } else if (t.kind === "charge" && t.chargeId !== null) charges.add(t.chargeId);
    else if (t.kind === "other") run.tally.count("payout_transactions_other");
  }
  for (const [key, chargeId] of [...deductions.entries()].sort()) {
    const ref = key.slice(chargeId.length + 1);
    const outcome = await traceDeduction(run, chargeId, payoutRef, "");
    if (outcome === "pending")
      pending.add({ payout: payoutRef, kind: "deduction", charge: chargeId, ref });
    if (outcome === "refused") return;
    // The dispute's fee left the gateway's balance with this payout too, whatever became of the
    // disputed money (ADR-0664). A fee not booked yet (an open dispute) is moved when the pending
    // deduction is resolved.
    if (
      disputes.has(ref) &&
      (await moveDisputeFeeWithPayout(run, source.disputeLedger, "stripe", ref, payoutRef)) ===
        "refused"
    )
      return;
  }
  for (const t of txns) {
    if (t.kind !== "payout_failure" || t.ref === null) continue;
    if (depth >= PAYOUT_FAILURE_DEPTH) {
      run.tally.count(`payout_failure_too_deep:${t.ref}`);
      continue;
    }
    // The failed payout's money is paid again here: what it had marked is undone, then its
    // transactions are traced as this payout's.
    run.tally.count("payout_failures_repaid");
    await stripePayoutReturned(run, source, gw, t.ref, payoutRef, pending, depth + 1);
  }
  for (const chargeId of [...charges].sort()) {
    const outcome = await traceCharge(run, chargeId, payoutRef, "");
    if (outcome === "pending")
      pending.add({ payout: payoutRef, kind: "charge", charge: chargeId, ref: null });
    if (outcome === "refused") return;
  }
}

/**
 * Undoes what was recorded as paid out in a Stripe payout that failed or was canceled (ADR-0658):
 * every payment of every charge it carried that names it in `payout_reference` has the field
 * cleared, and every refunded payment that names it in `refund_payout_reference` likewise — each a
 * plain update the payment's lock admits, whose effect moves the cash back to the gateway clearing
 * account (and is filed in the audit trail as the job's write). Idempotent: a payment naming another
 * payout, or none, is left as it is. Its pending items are dropped. With `repaidIn`, the failed
 * payout's transactions are then traced as that later payout's, which pays the money again.
 */
async function stripePayoutReturned(
  run: Run,
  source: PaymentGatewaySource,
  gw: OpenedPaymentGateway,
  failedId: string,
  repaidIn: string | null,
  pending: PendingPayouts,
  depth: number,
): Promise<void> {
  const txns = await source.payoutTransactions(gw.key, failedId);
  pending.removeWhere((i) => i.payout === failedId);
  const charges = new Set<string>();
  for (const t of txns) if (t.chargeId !== null) charges.add(t.chargeId);
  for (const chargeId of [...charges].sort()) {
    const found = await chargePayments(run, chargeId);
    if (found === null) continue;
    for (const p of found.siblings) {
      const id = str(p, "id");
      if (id === null) continue;
      const state = str(p, "state");
      const field =
        state === "completed" && str(p, "payout_reference") === failedId
          ? "payout_reference"
          : state === "refunded" && str(p, "refund_payout_reference") === failedId
            ? "refund_payout_reference"
            : null;
      if (field === null) {
        // A refunded payment keeps its payout (its lock admits no change there): named, for a person
        // to correct by journal, because its refund is the gateway's and the failed money is not.
        if (state === "refunded" && str(p, "payout_reference") === failedId)
          run.tally.count(`payout_failed_after_refund:${id}`);
        continue;
      }
      const r = await run.access.update("Payment", id, { [field]: null });
      if (r.kind === "refused") {
        run.tally.refuse(`Payment ${id} (${str(p, "reference") ?? chargeId}) failed payout`, r);
        return;
      }
      run.tally.count(
        field === "payout_reference" ? "payouts_unmarked" : "refund_payouts_unmarked",
      );
    }
  }
  // A dispute fee this payout carried out of cash is back in the gateway's balance too (ADR-0664).
  for (const t of txns) {
    if (t.kind !== "dispute" || t.ref === null) continue;
    if (
      (await returnDisputeFeeFromFailedPayout(
        run,
        source.disputeLedger,
        "stripe",
        t.ref,
        failedId,
      )) === "refused"
    )
      return;
  }
  if (repaidIn !== null) {
    await traceStripeTransactions(
      run,
      source,
      gw,
      withoutOwnFailure(txns, failedId),
      repaidIn,
      pending,
      depth,
    );
  }
}

/** A payout's own failure transaction, where Stripe lists it with the payout, is not a payout it repays. */
function withoutOwnFailure(
  txns: readonly StripePayoutTransaction[],
  payoutId: string,
): readonly StripePayoutTransaction[] {
  return txns.filter((t) => !(t.kind === "payout_failure" && t.ref === payoutId));
}

/** What a window older than Stripe's event retention was also read from (ADR-0630). */
interface StripeListed {
  readonly refunds: readonly StripeRefund[];
  readonly disputes: readonly StripeDispute[];
  /** Where Stripe's event retention starts: the lists covered everything before it. */
  readonly through: number;
}

/** Everything one run learned about one charge, from its events and the lists. */
interface ChargeWork {
  /** The charge as the latest refund event carried it (the largest cumulative refund), if any. */
  snapshot: StripeCharge | null;
  /** The dispute as the latest dispute event, or the dispute list, carried it. */
  dispute: StripeDispute | null;
  disputeSeen: number;
  /** The earliest event or listed object naming the charge: where the watermark holds if it fails. */
  first: number;
  /** Whether the charge must be read as it stands now rather than trusted from a snapshot. */
  mustFetch: boolean;
  livemodeMismatch: boolean;
}

/**
 * Applies what Stripe reported about charges after they were recorded (ADR-0622, ADR-0630): refunds
 * from `charge.refunded` events, disputes from `charge.dispute.*` events, and — for a window older
 * than Stripe's event retention — refunds and disputes listed directly.
 *
 * Each charge is brought to what it **kept**: `amount_captured − amount_refunded`, less the disputed
 * amount once the dispute is **lost** — by {@link reconcileChargeRefund}, so by state and never by a
 * count of events. A refund event carries the charge's cumulative refunded total, so for a charge
 * with no dispute the largest total read is used as it stands; a charge with a dispute, or one found
 * only by a list, is read again with `GET /v1/charges/{id}` so the refunded total and the dispute's
 * status are both current. A dispute's state is then kept, told and its fee booked by
 * {@link settleDispute}.
 *
 * Returns the event watermark: the creation time of the latest event (or, when the lists were read,
 * at least where Stripe's event retention starts), or of the earliest event or listed object whose
 * charge could not be brought into line (held, so the next run asks again).
 * Throws `StripeUnavailable` when a charge cannot be read; what was written before stays written.
 */
async function applyStripeGatewayEvents(
  run: Run,
  source: PaymentGatewaySource,
  gw: OpenedPaymentGateway,
  events: readonly StripeGatewayEvent[],
  listed: StripeListed | null,
): Promise<number | null> {
  const live = gw.environment === "live";
  const works = new Map<string, ChargeWork>();
  const work = (chargeId: string, at: number): ChargeWork => {
    let w = works.get(chargeId);
    if (w === undefined) {
      w = {
        snapshot: null,
        dispute: null,
        disputeSeen: -1,
        first: at,
        mustFetch: false,
        livemodeMismatch: false,
      };
      works.set(chargeId, w);
    }
    w.first = Math.min(w.first, at);
    return w;
  };
  const takeDispute = (w: ChargeWork, d: StripeDispute, seen: number): void => {
    if (seen >= w.disputeSeen) {
      w.dispute = d;
      w.disputeSeen = seen;
    }
    w.mustFetch = true;
  };
  let latest: number | null = null;
  let refundEvents = 0;
  let disputeEvents = 0;
  for (const e of events) {
    latest = latest === null ? e.created : Math.max(latest, e.created);
    if (e.kind === "refund") {
      refundEvents += 1;
      const w = work(e.charge.id, e.created);
      if (e.livemode !== live || e.charge.livemode !== live) w.livemodeMismatch = true;
      if (w.snapshot === null || e.charge.amountRefunded >= w.snapshot.amountRefunded)
        w.snapshot = e.charge;
      if (e.charge.disputed === true) w.mustFetch = true;
    } else {
      disputeEvents += 1;
      const w = work(e.dispute.chargeId, e.created);
      if (e.livemode !== live || e.dispute.livemode !== live) w.livemodeMismatch = true;
      takeDispute(w, e.dispute, e.created);
    }
  }
  run.tally.count("refund_events_read", refundEvents);
  if (disputeEvents > 0) run.tally.count("dispute_events_read", disputeEvents);
  if (listed !== null) {
    latest = latest === null ? listed.through : Math.max(latest, listed.through);
    run.tally.count("refunds_listed", listed.refunds.length);
    run.tally.count("disputes_listed", listed.disputes.length);
    for (const r of listed.refunds) {
      if (r.chargeId === "") {
        run.tally.count("refund_names_no_charge");
        continue;
      }
      work(r.chargeId, r.created).mustFetch = true;
    }
    for (const d of listed.disputes) {
      const w = work(d.chargeId, d.created);
      if (d.livemode !== live) w.livemodeMismatch = true;
      takeDispute(w, d, d.created);
    }
  }
  let earliestHeld: number | null = null;
  for (const [chargeId, w] of [...works].sort((a, b) => a[1].first - b[1].first)) {
    if (aborted(run) !== null) break;
    const before = run.tally.refused.length;
    await applyChargeWork(run, source, gw, chargeId, w);
    if (run.tally.refused.length > before)
      earliestHeld = earliestHeld === null ? w.first : Math.min(earliestHeld, w.first);
  }
  return earliestHeld ?? latest;
}

async function applyChargeWork(
  run: Run,
  source: PaymentGatewaySource,
  gw: OpenedPaymentGateway,
  chargeId: string,
  w: ChargeWork,
): Promise<void> {
  const disputed = w.dispute !== null;
  const prefix = disputed ? "dispute" : "refund";
  if (w.livemodeMismatch) {
    run.tally.count(`${prefix}_livemode_mismatch`);
    return;
  }
  let charge = w.snapshot;
  if (w.mustFetch || charge === null) {
    charge = await source.charge(gw.key, chargeId);
    if (charge === null) {
      run.tally.count(`${prefix}_charge_not_found_at_gateway`);
      return;
    }
    run.tally.count("charges_reread");
    if (charge.livemode !== (gw.environment === "live")) {
      run.tally.count(`${prefix}_livemode_mismatch`);
      return;
    }
  }
  // The charge as read now carries the dispute's current status; an event's copy is the fallback.
  const dispute = charge.dispute ?? w.dispute;
  const outcome: PaymentDisputeStatus | null =
    dispute === null ? null : (STRIPE_DISPUTE_OUTCOME[dispute.status] ?? null);
  const lost = dispute === null ? 0 : stripeDisputeLostUnits(dispute, outcome);
  const before = run.tally.refused.length;
  if (charge.amountRefunded > 0 || lost > 0) {
    const kept = stripeAmountToDecimal(
      Math.max(0, charge.amountCaptured - charge.amountRefunded - lost),
      charge.currency,
    );
    // The replacement's reference names every fact the kept amount was computed from, so a later
    // refund or a lost dispute calls for a different one: `~r<refunded>`, and `~l<lost>` once lost.
    const targetRef = `${chargeId}~r${charge.amountRefunded.toString()}${lost > 0 ? `~l${lost.toString()}` : ""}`;
    const skip =
      kept === null
        ? "currency_unsupported"
        : await reconcileChargeRefund(run, {
            chargeRef: chargeId,
            targetRef,
            kept: () => kept,
          });
    if (skip !== null) run.tally.count(`${lost > 0 ? "dispute" : "refund"}_${skip}`);
  }
  if (dispute === null) return;
  if (outcome === null) {
    run.tally.count("dispute_status_unknown");
    return;
  }
  // ADR-0639: money Stripe gave back after a dispute this ERP already reversed — a late win, or a
  // reinstatement on a dispute still lost — is recorded again, once. Only for a dispute the ledger
  // holds as `lost`: that is the evidence the reversal was the sync's, so a payment a person refunded
  // by hand is never brought back up by this.
  if (run.tally.refused.length === before) {
    await reinstateStripeDispute(run, source, {
      chargeId,
      charge,
      dispute,
      outcome,
      lost,
    });
  }
  // A lost dispute whose reversal was refused is not told as lost, nor its fee booked: the run holds
  // the watermark at it and the next one tries the reversal again first.
  if (run.tally.refused.length > before) return;
  const original = earliestRecorded(
    await readAll(
      run,
      "Payment",
      [{ field: "reference", value: chargeId }],
      "the payment a disputed charge was recorded as",
    ),
  );
  if (original === null) {
    run.tally.count("dispute_charge_not_recorded");
    return;
  }
  // A net fee at or below zero (Stripe returned what it took) books nothing.
  const feeUnits =
    dispute.fee === null
      ? null
      : dispute.fee <= 0
        ? 0n
        : units(stripeAmountToDecimal(dispute.fee, dispute.currency), LEDGER_SCALE);
  await settleDispute(run, source, {
    provider: "stripe",
    disputeRef: dispute.id,
    paymentRef: chargeId,
    status: outcome,
    invoiceId: str(original, "invoice_id"),
    // Stripe's fee is booked once the dispute closes, whichever way: a lost dispute's fee is a cost,
    // and a won one's is too where Stripe kept it (net of any fee it returned).
    fee:
      outcome === "open"
        ? "not_yet"
        : feeUnits === null
          ? null
          : { units: feeUnits, currency: dispute.currency.toUpperCase() },
  });
}

/**
 * The disputed money a Stripe dispute has taken and kept, in the charge currency's minor units
 * (ADR-0630, ADR-0639): nothing while it is open (Stripe holds the funds, and the payment still
 * settles its invoice until the dispute is decided) or once it is won; once it is lost, what its
 * balance transactions withdrew less what they reinstated — Stripe gives back the over-debited part
 * of a partly refunded payment, and an issuer may correct the amount — and the disputed amount where
 * those are unreadable or show no withdrawal (a dispute can open already `lost`).
 */
export function stripeDisputeLostUnits(
  dispute: StripeDispute,
  outcome: PaymentDisputeStatus | null,
): number {
  if (outcome !== "lost") return 0;
  const withdrawn = dispute.withdrawn ?? null;
  const reinstated = dispute.reinstated ?? null;
  if (withdrawn === null || reinstated === null || withdrawn <= 0) return dispute.amount;
  return Math.max(0, withdrawn - reinstated);
}

/**
 * Records again the money Stripe gave back on a dispute the ERP reversed (ADR-0639). Stripe documents
 * two ways this happens after a loss: a late win (the card issuer changes the outcome from `lost` to
 * `won` and Stripe credits the disputed amount, raising `charge.dispute.funds_reinstated`), and a
 * reinstatement on a dispute that stays lost (an issuer correcting the amount). Either way the charge
 * now keeps more than the ERP holds, so the payments are brought **up** to what it keeps by the
 * refund rule run the other way ({@link reconcileChargeRefund} with `direction: "up"`): one
 * replacement for the kept amount, then every other payment of the charge refunded. The replacement's
 * reference names the reinstated amount, `<charge>~r<refunded>[~l<lost>]~i<reinstated>`, so it can
 * never be a reference an earlier reversal used, and a second run finds it complete and does nothing.
 *
 * Only for a dispute the ledger holds as `lost`, because that is the one fact that says the reversal
 * was the sync's: with no ledger nothing is brought up, and a payment a person refunded by hand is
 * never undone by this. A reinstatement refused by the write path holds the dispute at `lost`, so the
 * next run tries again before the dispute is told as won.
 */
async function reinstateStripeDispute(
  run: Run,
  source: PaymentGatewaySource,
  d: {
    readonly chargeId: string;
    readonly charge: StripeCharge;
    readonly dispute: StripeDispute;
    readonly outcome: PaymentDisputeStatus;
    readonly lost: number;
  },
): Promise<void> {
  const reinstated = d.dispute.reinstated ?? null;
  const givenBack =
    d.outcome === "won" || (d.outcome === "lost" && reinstated !== null && reinstated > 0);
  if (!givenBack) return;
  const ledger = source.disputeLedger;
  if (ledger === null) {
    run.tally.count("dispute_reinstatement_unverifiable");
    return;
  }
  const record = await ledger.get(run.access.tenantId, "stripe", d.dispute.id);
  if (record === null || record.status !== "lost") return;
  // A late win whose balance transactions this binary cannot read gave back the disputed amount.
  const back = reinstated !== null && reinstated > 0 ? reinstated : d.dispute.amount;
  const kept = stripeAmountToDecimal(
    Math.max(0, d.charge.amountCaptured - d.charge.amountRefunded - d.lost),
    d.charge.currency,
  );
  if (kept === null) {
    run.tally.count("dispute_reinstatement_currency_unsupported");
    return;
  }
  const targetRef =
    `${d.chargeId}~r${d.charge.amountRefunded.toString()}` +
    `${d.lost > 0 ? `~l${d.lost.toString()}` : ""}~i${back.toString()}`;
  const skip = await reconcileChargeRefund(run, {
    chargeRef: d.chargeId,
    targetRef,
    kept: () => kept,
    direction: "up",
  });
  if (skip !== null) run.tally.count(`dispute_reinstatement_${skip}`);
  else run.tally.count("dispute_reinstatements_applied");
}

/**
 * Keeps one dispute's state, tells the finance roles, and books its fee (ADR-0630).
 *
 * `fee`: `"not_yet"` for a dispute whose fee is not booked at this point (an open Stripe dispute),
 * `null` when the fee cannot be booked here (in another currency, or unreadable — counted, left to a
 * person), or the fee in ledger thousandths and its currency. A zero fee books nothing.
 *
 * The status recorded is the ledger's, which never reopens a closed dispute, so a stale event read
 * after the closing one tells nobody it is open again. Each stage is told once per role.
 */
async function settleDispute(
  run: Run,
  source: PaymentGatewaySource,
  d: {
    readonly provider: PaymentGatewayProvider;
    readonly disputeRef: string;
    readonly paymentRef: string;
    readonly status: PaymentDisputeStatus;
    readonly invoiceId: string | null;
    readonly fee: { readonly units: bigint; readonly currency: string } | null | "not_yet";
    /** The gateway's reference for the whole dispute (Adyen's `Dispute Reference`), when known. */
    readonly gatewayDisputeRef?: string | null;
    /** What an Adyen chargeback row took, in ledger thousandths, and its currency (ADR-0649). */
    readonly chargebackAmount?: string | null;
    readonly chargebackCurrency?: string | null;
  },
): Promise<void> {
  const ledger = source.disputeLedger;
  let status = d.status;
  let feeEntryId: string | null = null;
  let feeReversalEntryId: string | null = null;
  // The stage is decided from the status stored before this run and the one it moves to, and told
  // **before** the move is stored (ADR-0639): a run stopped in between tells the same stage again
  // next time under the same idempotency key, and a run that finds nothing changed tells nothing —
  // so a dispute won after it was lost is told "reinstated" once and never "won" afterwards.
  let prior: PaymentDisputeStatus | null = null;
  if (ledger === null) run.tally.count("dispute_ledger_unavailable");
  else prior = (await ledger.get(run.access.tenantId, d.provider, d.disputeRef))?.status ?? null;
  const next = prior === null ? d.status : nextDisputeStatus(prior, d.status);
  // A dispute won after it was lost is its own stage: the money came back and the reversed payment
  // was recorded again, which the plain "won" notice (nothing moved) does not say.
  const stage: PaymentDisputeStage =
    next === "open" ? "opened" : next === "won" && prior === "lost" ? "reinstated" : next;
  if (prior === null || prior !== next) {
    if (run.notices === null) run.tally.count("notices_not_configured");
    else {
      for (const dispatch of buildPaymentDisputeDispatches(
        run.access.tenantId,
        { provider: d.provider, stage, disputeRef: d.disputeRef, invoiceId: d.invoiceId },
        run.at.toISOString(),
      )) {
        if (await run.notices.record(dispatch)) run.tally.count("notices_raised");
      }
    }
  }
  if (ledger !== null) {
    const record = await ledger.upsert({
      tenantId: run.access.tenantId,
      provider: d.provider,
      disputeRef: d.disputeRef,
      paymentRef: d.paymentRef,
      status: d.status,
      gatewayDisputeRef: d.gatewayDisputeRef ?? null,
      chargebackAmount: d.chargebackAmount ?? null,
      chargebackCurrency: d.chargebackCurrency ?? null,
    });
    status = record.status;
    feeEntryId = record.feeJournalEntryId;
    feeReversalEntryId = record.feeReversalJournalEntryId;
  }
  run.tally.count(`disputes_${status}`);
  // A stale `open` read after the dispute closed must not stop a closing run's fee from being booked;
  // it is the ledger's status that decides.
  if (d.fee === "not_yet" && status === "open") return;
  if (d.fee === null || d.fee === "not_yet") {
    if (d.fee === null) run.tally.count("dispute_fee_not_booked");
    return;
  }
  if (ledger === null) {
    if (d.fee.units > 0n) run.tally.count("dispute_fee_not_booked");
    return;
  }
  const before = run.tally.refused.length;
  if (d.fee.units > 0n) await bookDisputeFee(run, ledger, { ...d, fee: d.fee, feeEntryId });
  // A fee booked by an earlier run that the gateway has since returned, in whole or part (a Stripe
  // dispute won after it was lost): reversed once, by what was returned (ADR-0649). Stripe only: an
  // Adyen chargeback row is its own ledger entry whose fee never changes, and Adyen books a returned
  // fee, if any, as a row of its own.
  if (d.provider === "stripe" && feeEntryId !== null && run.tally.refused.length === before) {
    await reverseReturnedDisputeFee(run, ledger, {
      provider: d.provider,
      disputeRef: d.disputeRef,
      fee: d.fee,
      feeEntryId,
      feeReversalEntryId,
    });
  }
}

/**
 * Reverses the part of a booked dispute fee the gateway has returned (ADR-0649). Stripe returns the
 * dispute fee — and, where it charges one, the dispute countered fee — when the merchant wins, as a
 * negative `fee` on the dispute's reinstating balance transaction, so the dispute's net fee falls below
 * what was booked when it was lost. The difference is posted once, in its own journal entry mirroring
 * the fee entry's two accounts (Dr the account the fee was credited to, Cr the account it was charged
 * to — so it lands where the fee left, whatever the clearing setting says now), through the same
 * guarded path the fee took. The entry is named in the dispute ledger before its lines are written, so
 * a stopped run leaves a draft the next run finishes rather than a second reversal. A fee entry this
 * binary cannot read as two lines, one debit and one credit, in the fee's currency, is reported and
 * left alone.
 */
async function reverseReturnedDisputeFee(
  run: Run,
  ledger: PaymentDisputeLedger,
  d: {
    readonly provider: PaymentGatewayProvider;
    readonly disputeRef: string;
    readonly fee: { readonly units: bigint; readonly currency: string };
    readonly feeEntryId: string;
    readonly feeReversalEntryId: string | null;
  },
): Promise<void> {
  const where = `PaymentDispute ${d.disputeRef} fee return`;
  const fee = await run.access.read("JournalEntry", d.feeEntryId);
  if (fee === null || str(fee, "state") !== "posted") return;
  const feeLines = await readAll(
    run,
    "JournalLine",
    [{ field: "journal_entry_id", value: d.feeEntryId }],
    "a dispute fee entry's lines",
  );
  const debits = feeLines.filter((l) => (units(l["debit"], LEDGER_SCALE) ?? 0n) > 0n);
  const credits = feeLines.filter((l) => (units(l["credit"], LEDGER_SCALE) ?? 0n) > 0n);
  const charged = debits[0];
  const creditedTo = credits[0];
  if (feeLines.length !== 2 || charged === undefined || creditedTo === undefined) {
    run.tally.count("dispute_fee_return_entry_unreadable");
    return;
  }
  const booked = units(charged["debit"], LEDGER_SCALE) ?? 0n;
  if ((str(charged, "currency") ?? "").toUpperCase() !== d.fee.currency) {
    run.tally.count("dispute_fee_return_currency_changed");
    return;
  }
  const returned = booked - (d.fee.units < 0n ? 0n : d.fee.units);
  if (returned <= 0n) return;
  const chargesAccount = str(charged, "ledger_account_id");
  const creditAccount = str(creditedTo, "ledger_account_id");
  if (chargesAccount === null || creditAccount === null) {
    run.tally.count("dispute_fee_return_entry_unreadable");
    return;
  }
  let entryId = d.feeReversalEntryId;
  if (entryId === null) {
    const created = await run.access.create("JournalEntry", {
      entry_date: isoDate(run.at),
      source: "payment",
      memo: `Card payment dispute fee returned — ${d.provider} ${d.disputeRef} [gateway-dispute-fee-return:${d.provider}:${d.disputeRef}]`,
    });
    if (created.kind !== "written" || created.record === null) {
      if (created.kind === "refused") run.tally.refuse(where, created);
      return;
    }
    const madeId = str(created.record, "id");
    if (madeId === null) return;
    entryId = await ledger.setFeeReversalEntry(run.access.tenantId, d.provider, d.disputeRef, madeId);
    if (entryId === null) return;
  }
  const entry = await run.access.read("JournalEntry", entryId);
  if (entry === null) {
    run.tally.refused.push({ where, status: 409, error: "dispute_fee_return_entry_missing" });
    return;
  }
  if (str(entry, "state") !== "draft") {
    run.tally.count("dispute_fee_return_already_booked");
    return;
  }
  const lines = await readAll(
    run,
    "JournalLine",
    [{ field: "journal_entry_id", value: entryId }],
    "a dispute fee return entry's lines",
  );
  const has = new Set(lines.map((l) => str(l, "ledger_account_id")));
  const value = renderUnits(returned, LEDGER_SCALE);
  const wanted: readonly [string, Record<string, unknown>][] = [
    [creditAccount, { debit: value, credit: "0" }],
    [chargesAccount, { debit: "0", credit: value }],
  ];
  for (const [account, side] of wanted) {
    if (has.has(account)) continue;
    const line = await run.access.create("JournalLine", {
      journal_entry_id: entryId,
      ledger_account_id: account,
      description: `Card payment dispute fee returned ${d.disputeRef}`,
      currency: d.fee.currency,
      ...side,
    });
    if (line.kind === "refused") {
      run.tally.refuse(`${where} line`, line);
      return;
    }
  }
  const posted = await run.access.transition("JournalEntry", entryId, "post");
  if (posted.kind === "refused") {
    run.tally.refuse(`${where} post`, posted);
    return;
  }
  run.tally.count("dispute_fee_returns_booked");
}

/**
 * Books a dispute's fee once (ADR-0630): Dr bank charges (`finance.bankChargesAccountCode`, else the
 * operating expense code, as the settlement's fee leg does — ADR-0505), Cr cash
 * (`finance.cashAccountCode`), in the fee's currency, in its own journal entry dated the run's day.
 * The entry is named in the dispute ledger **before** its lines are written, so a run stopped half
 * way leaves a draft the next run finds and finishes rather than a second entry.
 */
async function bookDisputeFee(
  run: Run,
  ledger: NonNullable<PaymentGatewaySource["disputeLedger"]>,
  d: {
    readonly provider: PaymentGatewayProvider;
    readonly disputeRef: string;
    readonly fee: { readonly units: bigint; readonly currency: string };
    readonly feeEntryId: string | null;
  },
): Promise<void> {
  const where = `PaymentDispute ${d.disputeRef} fee`;
  const finance = (await run.settings.get(run.access.tenantId)).finance;
  const chargesCode = finance?.bankChargesAccountCode ?? finance?.expenseAccountCode;
  // The credit side is where the gateway's money sits (ADR-0639): its clearing account when the
  // company books card money through one, else cash, as before. A clearing code that names no
  // account is refused below rather than quietly falling back to cash.
  const clearingCode = finance?.paymentGatewayClearingAccountCode;
  const cashCode = financeAccountCodeIsSet(clearingCode) ? clearingCode : finance?.cashAccountCode;
  const charges = chargesCode === undefined ? null : await accountId(run, chargesCode);
  const cash = cashCode === undefined ? null : await accountId(run, cashCode);
  if (charges === null || cash === null) {
    // A fact about the tenant's settings that a retry meets again: held, named, never guessed.
    run.tally.refused.push({ where, status: 422, error: "dispute_fee_accounts_unconfigured" });
    return;
  }
  let entryId = d.feeEntryId;
  if (entryId === null) {
    const created = await run.access.create("JournalEntry", {
      entry_date: isoDate(run.at),
      source: "payment",
      memo: `Card payment dispute fee — ${d.provider} ${d.disputeRef} [gateway-dispute-fee:${d.provider}:${d.disputeRef}]`,
    });
    if (created.kind !== "written" || created.record === null) {
      if (created.kind === "refused") run.tally.refuse(where, created);
      return;
    }
    const madeId = str(created.record, "id");
    if (madeId === null) return;
    entryId = await ledger.setFeeEntry(run.access.tenantId, d.provider, d.disputeRef, madeId);
    if (entryId === null) return;
  }
  const entry = await run.access.read("JournalEntry", entryId);
  if (entry === null) {
    run.tally.refused.push({ where, status: 409, error: "dispute_fee_entry_missing" });
    return;
  }
  if (str(entry, "state") !== "draft") {
    run.tally.count("dispute_fee_already_booked");
    return;
  }
  const lines = await readAll(
    run,
    "JournalLine",
    [{ field: "journal_entry_id", value: entryId }],
    "a dispute fee entry's lines",
  );
  const has = new Set(lines.map((l) => str(l, "ledger_account_id")));
  // A draft a stopped run left with a line on another account (the clearing setting changed between
  // the two runs) would post unbalanced if finished: held, named, for a person to correct.
  if ([...has].some((a) => a !== charges && a !== cash)) {
    run.tally.refused.push({ where, status: 409, error: "dispute_fee_entry_accounts_changed" });
    return;
  }
  const value = renderUnits(d.fee.units, LEDGER_SCALE);
  const wanted: readonly [string, Record<string, unknown>][] = [
    [charges, { debit: value, credit: "0" }],
    [cash, { debit: "0", credit: value }],
  ];
  for (const [account, side] of wanted) {
    if (has.has(account)) continue;
    const line = await run.access.create("JournalLine", {
      journal_entry_id: entryId,
      ledger_account_id: account,
      description: `Card payment dispute fee ${d.disputeRef}`,
      currency: d.fee.currency,
      ...side,
    });
    if (line.kind === "refused") {
      run.tally.refuse(`${where} line`, line);
      return;
    }
  }
  const posted = await run.access.transition("JournalEntry", entryId, "post");
  if (posted.kind === "refused") {
    run.tally.refuse(`${where} post`, posted);
    return;
  }
  run.tally.count("dispute_fees_booked");
}

/** One account's side of a journal entry's lines, as the fee payout moves read and write them. */
interface FeeMoveLine {
  readonly account: string;
  /** Debit less credit, in ledger thousandths. */
  readonly net: bigint;
}

/** A posted journal entry's lines on each account, netted; null when it is not posted or unreadable. */
async function postedEntryNet(
  run: Run,
  entryId: string,
  what: string,
): Promise<{ readonly lines: readonly FeeMoveLine[]; readonly currency: string | null } | null> {
  const entry = await run.access.read("JournalEntry", entryId);
  if (entry === null || str(entry, "state") !== "posted") return null;
  const raw = await readAll(
    run,
    "JournalLine",
    [{ field: "journal_entry_id", value: entryId }],
    what,
  );
  const byAccount = new Map<string, bigint>();
  let currency: string | null = null;
  for (const l of raw) {
    const account = str(l, "ledger_account_id");
    const debit = units(l["debit"], LEDGER_SCALE);
    const credit = units(l["credit"], LEDGER_SCALE);
    if (account === null || debit === null || credit === null) return null;
    const c = (str(l, "currency") ?? "").toUpperCase();
    if (currency !== null && c !== currency) return null;
    currency = c;
    byAccount.set(account, (byAccount.get(account) ?? 0n) + debit - credit);
  }
  return { lines: [...byAccount].map(([account, net]) => ({ account, net })), currency };
}

/**
 * Writes a fee payout move's lines into its draft entry and posts it (ADR-0664). A draft a stopped
 * run left is finished only when the lines it already holds are exactly the ones wanted; anything
 * else is held and named rather than posted unbalanced or twice.
 */
async function finishFeeMoveEntry(
  run: Run,
  entryId: string,
  wanted: readonly FeeMoveLine[],
  currency: string,
  description: string,
  where: string,
): Promise<"moved" | "already" | "refused"> {
  const entry = await run.access.read("JournalEntry", entryId);
  if (entry === null) {
    run.tally.refused.push({ where, status: 409, error: "dispute_fee_payout_entry_missing" });
    return "refused";
  }
  if (str(entry, "state") !== "draft") return "already";
  const lines = await readAll(
    run,
    "JournalLine",
    [{ field: "journal_entry_id", value: entryId }],
    "a dispute fee payout entry's lines",
  );
  const want = new Map(wanted.map((w) => [w.account, w.net]));
  for (const l of lines) {
    const account = str(l, "ledger_account_id");
    const net = (units(l["debit"], LEDGER_SCALE) ?? 0n) - (units(l["credit"], LEDGER_SCALE) ?? 0n);
    if (account === null || want.get(account) !== net) {
      run.tally.refused.push({ where, status: 409, error: "dispute_fee_payout_entry_changed" });
      return "refused";
    }
    want.delete(account);
  }
  for (const [account, net] of want) {
    const value = renderUnits(net < 0n ? -net : net, LEDGER_SCALE);
    const line = await run.access.create("JournalLine", {
      journal_entry_id: entryId,
      ledger_account_id: account,
      description,
      currency,
      ...(net > 0n ? { debit: value, credit: "0" } : { debit: "0", credit: value }),
    });
    if (line.kind === "refused") {
      run.tally.refuse(`${where} line`, line);
      return "refused";
    }
  }
  const posted = await run.access.transition("JournalEntry", entryId, "post");
  if (posted.kind === "refused") {
    run.tally.refuse(`${where} post`, posted);
    return "refused";
  }
  return "moved";
}

/**
 * Moves a dispute's fee out of cash with the gateway payout that carried it (ADR-0664).
 *
 * With `finance.paymentGatewayClearingAccountCode` set, a dispute's fee is booked Dr bank charges /
 * Cr the clearing account (ADR-0639): the gateway took it from its balance, not from the bank. It
 * leaves the bank when a payout carries the dispute — the payout arrives that much short — so, like
 * a charge (ADR-0649), it is moved then: whatever this dispute's fee entries (the fee, a returned fee,
 * earlier moves) hold in the account the fee was credited to goes to cash, in its own journal entry.
 * The clearing account is read from the fee entry, never the settings, so a setting changed since
 * cannot move the fee from somewhere it never was; a fee booked straight to cash moves nothing.
 *
 * Once per payout: the entry is named in the dispute ledger (`fee_payout_moves`) before its lines are
 * written, so a stopped run leaves a draft the next run finishes, and a payout read again moves
 * nothing. Nothing moves, and it is counted, where there is no dispute (a refund), no fee entry yet,
 * or nothing held. A write refused holds the payout for the next run.
 */
async function moveDisputeFeeWithPayout(
  run: Run,
  ledger: PaymentDisputeLedger | null,
  provider: PaymentGatewayProvider,
  disputeRef: string,
  payoutRef: string,
): Promise<"moved" | "none" | "refused"> {
  if (ledger === null) return "none";
  const record = await ledger.get(run.access.tenantId, provider, disputeRef);
  // A refund, or a dispute the sync never applied: no fee of it is booked here.
  if (record === null) return "none";
  const where = `PaymentDispute ${disputeRef} fee payout ${payoutRef}`;
  const existing = record.feePayoutMoves.find(
    (m) => m.payout === payoutRef && m.direction === "out",
  );
  if (existing !== undefined) {
    const made = await run.access.read("JournalEntry", existing.entry);
    if (made !== null && str(made, "state") !== "draft") {
      run.tally.count("dispute_fee_payout_already_moved");
      return "none";
    }
  }
  if (record.feeJournalEntryId === null) {
    run.tally.count("dispute_fee_payout_fee_not_booked");
    return "none";
  }
  const fee = await postedEntryNet(run, record.feeJournalEntryId, "a dispute fee entry's lines");
  const credited = fee?.lines.find((l) => l.net < 0n) ?? null;
  if (fee === null || fee.currency === null || credited === null || fee.lines.length !== 2) {
    run.tally.count("dispute_fee_payout_fee_entry_unreadable");
    return "none";
  }
  const clearing = credited.account;
  const finance = (await run.settings.get(run.access.tenantId)).finance;
  const cashCode = finance?.cashAccountCode;
  const cash = cashCode === undefined ? null : await accountId(run, cashCode);
  if (cash === null) {
    run.tally.refused.push({
      where,
      status: 422,
      error: "dispute_fee_payout_accounts_unconfigured",
    });
    return "refused";
  }
  if (cash === clearing) {
    // Booked to cash (no clearing account when it was booked): the payout moves nothing of it.
    run.tally.count("dispute_fee_not_in_clearing");
    return "none";
  }
  // What the dispute's fee entries hold in the clearing account, posted ones only (this move's own
  // draft is not posted, so a run finishing it computes the same figure as the run that began it).
  let held = credited.net;
  const others = [
    record.feeReversalJournalEntryId,
    ...record.feePayoutMoves.filter((m) => m !== existing).map((m) => m.entry),
  ];
  for (const id of others) {
    if (id === null) continue;
    const e = await postedEntryNet(run, id, "a dispute fee entry's lines");
    if (e === null) continue;
    if (e.currency !== null && e.currency !== fee.currency) {
      run.tally.count("dispute_fee_payout_currency_changed");
      return "none";
    }
    held += e.lines.find((l) => l.account === clearing)?.net ?? 0n;
  }
  if (existing === undefined && held === 0n) {
    run.tally.count("dispute_fee_payout_nothing_held");
    return "none";
  }
  let entryId = existing?.entry ?? null;
  if (entryId === null) {
    const created = await run.access.create("JournalEntry", {
      entry_date: isoDate(run.at),
      source: "payment",
      memo: `Card payment dispute fee deducted from gateway payout ${payoutRef} — ${provider} ${disputeRef} [gateway-dispute-fee-payout:${provider}:${disputeRef}:${payoutRef}]`,
    });
    if (created.kind !== "written" || created.record === null) {
      if (created.kind === "refused") run.tally.refuse(where, created);
      return created.kind === "refused" ? "refused" : "none";
    }
    const madeId = str(created.record, "id");
    if (madeId === null) return "none";
    entryId = await ledger.addFeePayoutMove(run.access.tenantId, provider, disputeRef, {
      payout: payoutRef,
      direction: "out",
      entry: madeId,
    });
    if (entryId === null) {
      run.tally.refused.push({ where, status: 409, error: "dispute_fee_payout_not_recorded" });
      return "refused";
    }
  }
  const outcome = await finishFeeMoveEntry(
    run,
    entryId,
    [
      { account: clearing, net: -held },
      { account: cash, net: held },
    ],
    fee.currency,
    `Card payment dispute fee deducted from gateway payout ${payoutRef}`,
    where,
  );
  if (outcome === "moved") run.tally.count("dispute_fee_payouts_moved");
  else if (outcome === "already") run.tally.count("dispute_fee_payout_already_moved");
  return outcome === "refused" ? "refused" : outcome === "moved" ? "moved" : "none";
}

/**
 * Undoes a dispute fee's move with a payout that failed (ADR-0664), as ADR-0658 undoes a payment's:
 * the gateway put the payout's money back in its balance, so the fee's move out of cash is reversed
 * by the mirror of the entry that made it, once (`direction: "back"` in the ledger). A payout that
 * moved nothing of the fee, or whose move is not posted, is left; the payout that pays the money
 * again moves the fee anew.
 */
async function returnDisputeFeeFromFailedPayout(
  run: Run,
  ledger: PaymentDisputeLedger | null,
  provider: PaymentGatewayProvider,
  disputeRef: string,
  failedPayout: string,
): Promise<"moved" | "none" | "refused"> {
  if (ledger === null) return "none";
  const record = await ledger.get(run.access.tenantId, provider, disputeRef);
  if (record === null) return "none";
  const out = record.feePayoutMoves.find((m) => m.payout === failedPayout && m.direction === "out");
  if (out === undefined) return "none";
  const moved = await postedEntryNet(run, out.entry, "a dispute fee payout entry's lines");
  if (moved === null || moved.currency === null) return "none";
  const where = `PaymentDispute ${disputeRef} fee payout ${failedPayout} failed`;
  let entryId =
    record.feePayoutMoves.find((m) => m.payout === failedPayout && m.direction === "back")?.entry ??
    null;
  if (entryId === null) {
    const created = await run.access.create("JournalEntry", {
      entry_date: isoDate(run.at),
      source: "payment",
      memo: `Card payment dispute fee back in the gateway clearing account: payout ${failedPayout} failed — ${provider} ${disputeRef} [gateway-dispute-fee-payout-failed:${provider}:${disputeRef}:${failedPayout}]`,
    });
    if (created.kind !== "written" || created.record === null) {
      if (created.kind === "refused") run.tally.refuse(where, created);
      return created.kind === "refused" ? "refused" : "none";
    }
    const madeId = str(created.record, "id");
    if (madeId === null) return "none";
    entryId = await ledger.addFeePayoutMove(run.access.tenantId, provider, disputeRef, {
      payout: failedPayout,
      direction: "back",
      entry: madeId,
    });
    if (entryId === null) {
      run.tally.refused.push({ where, status: 409, error: "dispute_fee_payout_not_recorded" });
      return "refused";
    }
  }
  const outcome = await finishFeeMoveEntry(
    run,
    entryId,
    moved.lines.map((l) => ({ account: l.account, net: -l.net })),
    moved.currency,
    `Card payment dispute fee back in clearing: payout ${failedPayout} failed`,
    where,
  );
  if (outcome === "moved") run.tally.count("dispute_fee_payouts_unmoved");
  return outcome === "refused" ? "refused" : outcome === "moved" ? "moved" : "none";
}

/** A payment's amount in ledger thousandths; null when it does not read as a decimal. */
function paymentUnits(p: EntityRecord): bigint | null {
  return units(p["amount"], LEDGER_SCALE);
}
const LEDGER_SCALE = 3;

/**
 * Brings the payments recorded for one gateway charge to what the charge kept after its refunds
 * (ADR-0622), through the gateway's own transitions — never by editing a completed payment, which is
 * locked (ADR-0419).
 *
 * A charge's payments are the one recorded with `reference = chargeRef` and any replacement recorded
 * by an earlier refund, `reference = chargeRef~<refund>`. `targetRef` names the replacement this refund
 * calls for, and `kept(live)` the amount the charge still holds given the total `live` of its completed
 * payments (ledger thousandths; a decimal string at the currency's unit, or null to skip).
 *
 * 1. A replacement already named `targetRef` that is refunded means this refund was applied and later
 *    superseded: nothing to do. One that is draft or pending is finished first.
 * 2. Otherwise, if what the completed payments hold is already no more than `kept`, the ERP reflects
 *    the refund (or a later one): nothing to do. **This is what makes it impossible to refund more
 *    than the gateway did** — the ERP is only ever brought down to `kept`, and a stale or repeated
 *    refund finds it there.
 * 3. Otherwise the replacement for `kept` is recorded **first** (create, submit, complete, carrying the
 *    original's invoice, account and method, and Stripe's fee where it still fits), and only then is
 *    every other completed payment of the charge refunded through `refund`, whose reversal posting
 *    and the invoice's re-opening are a person's (ADR-0429, ADR-0475). Replacement first, because a
 *    run stopped half-way then leaves the ERP holding more than the charge kept — which the next run
 *    finishes — and never less.
 */
async function reconcileChargeRefund(
  run: Run,
  args: {
    readonly chargeRef: string;
    readonly targetRef: string;
    readonly kept: (liveUnits: bigint) => string | null;
    /**
     * `down` (a refund, a lost dispute, a chargeback; the default) brings the payments down to
     * `kept` and does nothing when they already hold no more; `up` (money given back on a dispute
     * the sync reversed, ADR-0639) brings them up to it and does nothing when they already hold no
     * less. Either way it is one replacement for `kept`, recorded first, and every other payment
     * of the charge refunded after it.
     */
    readonly direction?: "down" | "up";
  },
): Promise<RefundSkip | null> {
  const up = args.direction === "up";
  if (args.targetRef.length > PAYMENT_REFERENCE_MAX) return "reference_too_long";
  const found = await chargePayments(run, args.chargeRef);
  if (found === null) return "charge_not_recorded";
  const { original, siblings } = found;
  const invoiceId = str(original, "invoice_id");
  // The replacement carries no payout (ADR-0658). If the charge's money was already paid out, the
  // refund comes out of the gateway's balance: the refunded payment's cash stays in the bank, its
  // reversal sits in the clearing account, and the replacement's settlement sits beside it there —
  // both leave clearing with the later payout that deducts the refund (`traceDeduction`). If it was
  // not, the replacement is paid out with the charge (`traceCharge`).
  let target = siblings.find((p) => str(p, "reference") === args.targetRef) ?? null;
  const targetPreExisted = target !== null;
  if (target !== null && str(target, "state") === "refunded") return "already_applied";
  if (target !== null && str(target, "state") === "failed") return "replacement_failed";
  // A payment of the charge an earlier run left draft or pending (a refused submit or complete) holds
  // money too, so it is finished before anything is compared — otherwise the comparison would read it
  // as nothing and call the refund applied, and the charge pass would then complete it at its old
  // amount with the refund already passed.
  const live: EntityRecord[] = [];
  for (const p of siblings) {
    if (p === target) continue;
    const state = str(p, "state");
    if (state === "completed") live.push(p);
    else if (state === "draft" || state === "pending") {
      const done = await finishPayment(run, p, args.chargeRef);
      if (done === null) return null;
      live.push(done);
    }
  }
  if (target === null) {
    let liveUnits = 0n;
    for (const p of live) liveUnits += paymentUnits(p) ?? 0n;
    const kept = args.kept(liveUnits);
    if (kept === null) return "currency_unsupported";
    const keptUnits = units(kept, LEDGER_SCALE) ?? 0n;
    if (up ? liveUnits >= keptUnits : liveUnits <= keptUnits) return "already_applied";
    if (keptUnits > 0n) {
      const fee = units(original["fee_amount"], LEDGER_SCALE);
      const feeFits = fee !== null && fee > 0n && fee < keptUnits;
      if (fee !== null && fee > 0n && !feeFits) run.tally.count("refund_fee_not_carried");
      const created = await run.access.create("Payment", {
        direction: "inbound",
        method: str(original, "method") ?? "card",
        account_id: str(original, "account_id"),
        invoice_id: invoiceId,
        amount: kept,
        currency: str(original, "currency"),
        reference: args.targetRef,
        ...(feeFits ? { fee_amount: renderUnits(fee, LEDGER_SCALE) } : {}),
      });
      if (created.kind === "refused" || created.record === null) {
        if (created.kind === "refused") run.tally.refuse(`Payment for ${args.targetRef}`, created);
        return null;
      }
      target = created.record;
      run.tally.count("refund_replacements_created");
    }
  }
  if (target !== null) {
    const done = await finishPayment(run, target, args.targetRef);
    if (done === null) return null;
    target = done;
  }
  const targetId = target === null ? null : str(target, "id");
  // A replacement found rather than made here may have been superseded by a later refund whose own
  // replacement a stopped run left beside it. Only what is older than it — the original, and earlier
  // replacements — is refunded then; a newer replacement is the later refund's and is kept.
  // (An unreadable creation time keeps every replacement: the safe direction.)
  const targetCreated = target !== null ? Date.parse(str(target, "created_at") ?? "") : Number.NaN;
  let refunded = 0;
  for (const p of live) {
    const id = str(p, "id");
    if (id === null || id === targetId) continue;
    if (
      targetPreExisted &&
      str(p, "reference") !== args.chargeRef &&
      !(Date.parse(str(p, "created_at") ?? "") < targetCreated)
    ) {
      run.tally.count("refund_newer_replacement_kept");
      continue;
    }
    const r = await run.access.transition("Payment", id, "refund");
    if (r.kind === "refused") {
      run.tally.refuse(`Payment ${id} (${str(p, "reference") ?? args.chargeRef}) refund`, r);
      return null;
    }
    refunded += 1;
  }
  if (refunded > 0) run.tally.count("refunds_applied");
  // A replacement found already complete with nothing older left to refund: applied by an earlier run.
  else if (targetPreExisted) return "already_applied";
  return null;
}

/**
 * The payments recorded for one gateway charge (ADR-0622, ADR-0639), or null when none holds its
 * reference: the charge's own (the earliest of those holding the bare reference) and every payment on
 * its invoice whose reference is the charge's or a replacement's (`<charge>~…`).
 *
 * The sync records a charge under its bare reference once and never again (a second read is
 * `already_recorded`), so a second payment holding the bare reference was typed in by a person —
 * before ADR-0639 refused re-using a refunded card payment's reference. It is not the charge's: it is
 * left out of what the charge holds, so a later refund, dispute or payout of the charge neither counts
 * it nor touches it, and it is counted so the run says so.
 */
async function chargePayments(
  run: Run,
  chargeRef: string,
): Promise<{ readonly original: EntityRecord; readonly siblings: readonly EntityRecord[] } | null> {
  const originals = await readAll(
    run,
    "Payment",
    [{ field: "reference", value: chargeRef }],
    "the payment a gateway charge was recorded as",
  );
  const original = earliestRecorded(originals);
  if (original === null) return null;
  const originalId = str(original, "id");
  const rerecorded = new Set(
    originals.map((p) => str(p, "id")).filter((id): id is string => id !== null && id !== originalId),
  );
  if (rerecorded.size > 0) run.tally.count("charge_reference_rerecorded_ignored");
  const invoiceId = str(original, "invoice_id");
  const siblings = (
    invoiceId === null
      ? originals
      : (
          await readAll(
            run,
            "Payment",
            [{ field: "invoice_id", value: invoiceId }],
            "the payments recorded for a gateway charge's invoice",
          )
        ).filter((p) => {
          const ref = str(p, "reference") ?? "";
          return ref === chargeRef || ref.startsWith(`${chargeRef}~`);
        })
  ).filter((p) => !rerecorded.has(str(p, "id") ?? ""));
  return { original, siblings };
}

/** What tracing one payout item came to (ADR-0658). */
type PayoutTraceOutcome =
  /** Recorded on the payments it moves. */
  | "marked"
  /** This payout was recorded already, or there was nothing of it left to move. */
  | "already"
  /** Netted into the charge's own payout: nothing for this payout to move (a refund before payout). */
  | "netted"
  /** The ERP cannot act on it yet; looked at again on later runs. */
  | "pending"
  /** A write was refused; the run's watermark holds so the next run asks again. */
  | "refused";

const nonEmpty = (v: string | null): v is string => v !== null && v.length > 0;

/**
 * Records on the completed card payments of one gateway charge that the gateway paid them out in
 * `payoutRef` (ADR-0649), through a plain update the payment's lock admits once — whose effect moves
 * the payment's cash from the gateway clearing account to cash. A payment already carrying a payout
 * is left as it is. A draft or pending one is not settled yet: the item stays pending. A charge the
 * ERP has not recorded at all is pending too, so a payment recorded later — by the sync once its
 * invoice exists, or by a person — is marked by this payout (ADR-0658).
 *
 * One exception (ADR-0658): when the charge's money was paid out once already and then refunded, and
 * that refund's payout is not recorded yet, the charge's remaining payments (the refund's
 * replacement) are not this payout's: they leave clearing with the payout that deducts the refund.
 */
async function traceCharge(
  run: Run,
  chargeRef: string,
  payoutRef: string,
  prefix: "" | "adyen_",
): Promise<PayoutTraceOutcome> {
  const found = await chargePayments(run, chargeRef);
  if (found === null) {
    run.tally.count(`${prefix}payout_charge_not_recorded`);
    return "pending";
  }
  const awaitingRefund = found.siblings.some(
    (p) =>
      str(p, "state") === "refunded" &&
      nonEmpty(str(p, "payout_reference")) &&
      !nonEmpty(str(p, "refund_payout_reference")),
  );
  let notSettled = false;
  let marked = 0;
  for (const p of found.siblings) {
    const id = str(p, "id");
    const state = str(p, "state");
    if (id === null || state === "refunded" || state === "failed") continue;
    if (state !== "completed") {
      run.tally.count(`${prefix}payout_payment_not_completed`);
      notSettled = true;
      continue;
    }
    if (str(p, "method") !== "card") continue;
    if (nonEmpty(str(p, "payout_reference"))) {
      run.tally.count(`${prefix}payout_already_recorded`);
      continue;
    }
    if (awaitingRefund) {
      run.tally.count(`${prefix}payout_awaits_refund_payout`);
      continue;
    }
    const r = await run.access.update("Payment", id, { payout_reference: payoutRef });
    if (r.kind === "refused") {
      run.tally.refuse(`Payment ${id} (${str(p, "reference") ?? chargeRef}) payout`, r);
      return "refused";
    }
    run.tally.count(`${prefix}payments_paid_out`);
    marked += 1;
  }
  if (notSettled) return "pending";
  return marked > 0 ? "marked" : "already";
}

/**
 * Records that a gateway payout deducted a refund or a dispute of one charge (ADR-0658).
 *
 * A card refund made after the gateway paid the charge's money out is not taken from the bank: the
 * gateway takes it from its balance and pays the company that much less in a later payout. So when
 * the ERP refunds such a payment it leaves the cash where the payout put it and reverses the
 * settlement into the clearing account, where the refund's replacement settles beside it; this is
 * what moves both out of clearing when the payout that deducted the refund is known:
 *
 * - every refunded payment of the charge that was paid out and whose refund's payout is not recorded
 *   gains `refund_payout_reference = payoutRef` — its refund leaves cash;
 * - every completed card payment of the charge not yet paid out (the replacement) gains
 *   `payout_reference = payoutRef` — what the charge still holds is paid out net in this payout.
 *
 * Nothing moves, and it is said why, when this payout's deductions for the charge are recorded
 * already; when the charge was never paid out (a refund before the payout is netted into the charge's
 * own payout, which {@link traceCharge} records); and when the ERP has not applied the refund or lost
 * the dispute yet — then the item is pending, and the run that finds it applied moves it.
 */
async function traceDeduction(
  run: Run,
  chargeRef: string,
  payoutRef: string,
  prefix: "" | "adyen_",
): Promise<PayoutTraceOutcome> {
  const found = await chargePayments(run, chargeRef);
  if (found === null) {
    // A charge recorded later is recorded net of the refunds made on it (or with its refunds, from a
    // re-read Adyen batch that traces this again): nothing for this payout to move now.
    run.tally.count(`${prefix}payout_deduction_charge_not_recorded`);
    return "netted";
  }
  const { siblings } = found;
  if (
    siblings.some(
      (p) =>
        str(p, "payout_reference") === payoutRef || str(p, "refund_payout_reference") === payoutRef,
    )
  ) {
    run.tally.count(`${prefix}payout_deduction_already_recorded`);
    return "already";
  }
  if (!siblings.some((p) => nonEmpty(str(p, "payout_reference")))) {
    run.tally.count(`${prefix}payout_deduction_netted`);
    return "netted";
  }
  const targets = siblings.filter(
    (p) =>
      str(p, "state") === "refunded" &&
      nonEmpty(str(p, "payout_reference")) &&
      !nonEmpty(str(p, "refund_payout_reference")),
  );
  const unpaid = siblings.filter(
    (p) =>
      str(p, "state") === "completed" &&
      str(p, "method") === "card" &&
      !nonEmpty(str(p, "payout_reference")),
  );
  if (targets.length === 0 && unpaid.length === 0) {
    run.tally.count(`${prefix}payout_deduction_awaiting`);
    return "pending";
  }
  for (const p of targets) {
    const id = str(p, "id");
    if (id === null) continue;
    const r = await run.access.update("Payment", id, { refund_payout_reference: payoutRef });
    if (r.kind === "refused") {
      run.tally.refuse(`Payment ${id} (${str(p, "reference") ?? chargeRef}) refund payout`, r);
      return "refused";
    }
    run.tally.count(`${prefix}refund_payouts_recorded`);
  }
  for (const p of unpaid) {
    const id = str(p, "id");
    if (id === null) continue;
    const r = await run.access.update("Payment", id, { payout_reference: payoutRef });
    if (r.kind === "refused") {
      run.tally.refuse(`Payment ${id} (${str(p, "reference") ?? chargeRef}) payout`, r);
      return "refused";
    }
    run.tally.count(`${prefix}payments_paid_out`);
  }
  return "marked";
}

/**
 * The pending payout items a run reads, adds to and resolves (ADR-0658), as stored on the company's
 * gateway connection. Deduplicated by payout, kind, charge and reference, so re-tracing a payout
 * adds nothing twice.
 */
class PendingPayouts {
  private list: PendingPayoutItem[];
  constructor(
    initial: readonly PendingPayoutItem[],
    private readonly at: Date,
  ) {
    this.list = [...initial];
  }
  get items(): readonly PendingPayoutItem[] {
    return this.list;
  }
  add(item: Omit<PendingPayoutItem, "since">): void {
    if (
      this.list.some(
        (i) =>
          i.payout === item.payout &&
          i.kind === item.kind &&
          i.charge === item.charge &&
          i.ref === item.ref,
      )
    )
      return;
    this.list.push({ ...item, since: this.at.toISOString() });
  }
  removeWhere(pred: (i: PendingPayoutItem) => boolean): void {
    this.list = this.list.filter((i) => !pred(i));
  }
  /** The list as stored: items older than the limit, then the oldest beyond the cap, dropped and counted. */
  finish(run: Run, prefix: "" | "adyen_"): readonly PendingPayoutItem[] {
    const cutoff = this.at.getTime() - PENDING_PAYOUT_ITEM_MAX_AGE_DAYS * 86_400_000;
    const fresh = this.list.filter((i) => Date.parse(i.since) >= cutoff);
    if (fresh.length < this.list.length)
      run.tally.count(`${prefix}payout_items_expired`, this.list.length - fresh.length);
    fresh.sort((a, b) => a.since.localeCompare(b.since));
    const kept = fresh.slice(Math.max(0, fresh.length - PENDING_PAYOUT_ITEM_LIMIT));
    if (kept.length < fresh.length)
      run.tally.count(`${prefix}payout_items_dropped`, fresh.length - kept.length);
    if (kept.length > 0) run.tally.count(`${prefix}payout_items_pending`, kept.length);
    this.list = kept;
    return kept;
  }
}

/**
 * Looks again at what earlier payout traces left pending (ADR-0658): a charge now recorded is marked
 * paid out by the payout that carried it, and a refund or dispute now applied leaves cash with the
 * payout that deducted it. A resolved item is removed; one a write refused stays, and stops the pass.
 * A Stripe dispute pending against a payout that withdrew its money and since won moves nothing in
 * the ERP (nothing was reversed), so it is dropped.
 */
async function resolvePendingPayoutItems(
  run: Run,
  pending: PendingPayouts,
  prefix: "" | "adyen_",
  source: PaymentGatewaySource,
): Promise<void> {
  for (const item of [...pending.items]) {
    if (aborted(run) !== null) return;
    const outcome =
      item.kind === "charge"
        ? await traceCharge(run, item.charge, item.payout, prefix)
        : await traceDeduction(run, item.charge, item.payout, prefix);
    if (outcome === "refused") return;
    // A dispute deduction's fee left with the payout that carried it (ADR-0664); one booked since the
    // item was left pending is moved now. A refund's item names no dispute, and moves nothing here.
    if (
      item.kind === "deduction" &&
      item.ref !== null &&
      (await moveDisputeFeeWithPayout(
        run,
        source.disputeLedger,
        prefix === "" ? "stripe" : "adyen",
        item.ref,
        item.payout,
      )) === "refused"
    )
      return;
    if (outcome === "pending") {
      if (
        item.kind === "deduction" &&
        prefix === "" &&
        item.ref !== null &&
        item.ref.startsWith("dp_") &&
        source.disputeLedger !== null &&
        (await source.disputeLedger.get(run.access.tenantId, "stripe", item.ref))?.status === "won"
      ) {
        run.tally.count("payout_deduction_dispute_won");
        pending.removeWhere((i) => i === item);
      }
      continue;
    }
    pending.removeWhere((i) => i === item);
    run.tally.count(`${prefix}payout_items_resolved`);
  }
}

/**
 * The payment recorded first of several holding one reference: the earliest creation time, then the
 * lowest id. An unreadable creation time sorts last, so it is never chosen over a readable one.
 */
function earliestRecorded(payments: readonly EntityRecord[]): EntityRecord | null {
  let best: EntityRecord | null = null;
  let bestAt = Number.POSITIVE_INFINITY;
  for (const p of payments) {
    const parsed = Date.parse(str(p, "created_at") ?? "");
    const at = Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
    if (
      best === null ||
      at < bestAt ||
      (at === bestAt && (str(p, "id") ?? "") < (str(best, "id") ?? ""))
    ) {
      best = p;
      bestAt = at;
    }
  }
  return best;
}

/** Submits and completes a draft or pending payment; the payment as it then stands, or null when refused. */
async function finishPayment(
  run: Run,
  payment: EntityRecord,
  label: string,
): Promise<EntityRecord | null> {
  const id = str(payment, "id");
  if (id === null) return null;
  let state = str(payment, "state") ?? "draft";
  for (const step of ["submit", "complete"] as const) {
    if ((step === "submit" && state !== "draft") || (step === "complete" && state !== "pending"))
      continue;
    const r = await run.access.transition("Payment", id, step);
    if (r.kind === "refused") {
      run.tally.refuse(`Payment ${id} (${label}) ${step}`, r);
      return null;
    }
    state = step === "submit" ? "pending" : "completed";
  }
  return { ...payment, state };
}

async function recordCharge(
  run: Run,
  gw: OpenedPaymentGateway,
  charge: StripeCharge,
): Promise<ChargeSkip | null> {
  if (charge.status !== "succeeded" || !charge.paid) return "not_settled";
  if (charge.livemode !== (gw.environment === "live")) return "livemode_mismatch";
  const ref = chargeInvoiceRef(charge);
  if (ref === null) return "no_invoice_named";
  const net = charge.amountCaptured - charge.amountRefunded;
  if (net <= 0) return "fully_refunded";
  const amount = stripeAmountToDecimal(net, charge.currency);
  if (amount === null) return "currency_unsupported";
  // Stripe's fee only when it is in the charge's own currency and below what was paid: the
  // allocation guard refuses an inbound fee at or above the amount (ADR-0505).
  const fee =
    charge.fee !== null && charge.fee > 0 && charge.fee < net
      ? stripeAmountToDecimal(charge.fee, charge.currency)
      : null;
  return recordGatewayPayment(run, {
    reference: charge.id,
    invoice: ref,
    currency: charge.currency.toUpperCase(),
    amount,
    fee,
  });
}

/**
 * Records one gateway payment as an inbound card `Payment` on the invoice it names — Stripe's charge
 * or Adyen's settled row — through create, submit and complete. Idempotent by `reference`: one already
 * recorded is resumed where a previous run stopped, or counted as `already_recorded`.
 */
async function recordGatewayPayment(
  run: Run,
  p: {
    readonly reference: string;
    readonly invoice:
      | { readonly kind: "id" | "number"; readonly value: string }
      | { readonly kind: "number_or_id"; readonly value: string };
    readonly currency: string;
    readonly amount: string;
    readonly fee: string | null;
  },
): Promise<ChargeSkip | null> {
  const existing = await readAll(
    run,
    "Payment",
    [{ field: "reference", value: p.reference }],
    "the payment a charge was recorded as",
  );
  let payment = existing[0] ?? null;
  if (payment === null) {
    const byNumber = async (): Promise<EntityRecord | null> =>
      (
        await readAll(
          run,
          "Invoice",
          [{ field: "invoice_number", value: p.invoice.value }],
          "the invoice a charge names",
        )
      )[0] ?? null;
    const invoice =
      p.invoice.kind === "id"
        ? await run.access.read("Invoice", p.invoice.value)
        : p.invoice.kind === "number"
          ? await byNumber()
          : ((await byNumber()) ??
            (/^[A-Za-z0-9_-]{1,64}$/.test(p.invoice.value)
              ? await run.access.read("Invoice", p.invoice.value)
              : null));
    if (invoice === null) return "invoice_not_found";
    if ((str(invoice, "currency") ?? "").toUpperCase() !== p.currency) return "currency_mismatch";
    const created = await run.access.create("Payment", {
      direction: "inbound",
      method: "card",
      account_id: str(invoice, "account_id"),
      invoice_id: str(invoice, "id"),
      amount: p.amount,
      currency: p.currency,
      reference: p.reference,
      ...(p.fee !== null ? { fee_amount: p.fee } : {}),
    });
    if (created.kind === "refused" || created.record === null) {
      if (created.kind === "refused") run.tally.refuse(`Payment for ${p.reference}`, created);
      return null;
    }
    payment = created.record;
    run.tally.count("payments_created");
  }
  const id = str(payment, "id");
  if (id === null) return null;
  let state = str(payment, "state") ?? "draft";
  // A payment later refunded was recorded, and its refund is the refund pass's (ADR-0622).
  if (state === "completed" || state === "refunded") {
    run.tally.count("already_recorded");
    return null;
  }
  if (state !== "draft" && state !== "pending") return "payment_closed";
  for (const step of ["submit", "complete"] as const) {
    if ((step === "submit" && state !== "draft") || (step === "complete" && state !== "pending"))
      continue;
    const r = await run.access.transition("Payment", id, step);
    if (r.kind === "refused") {
      run.tally.refuse(`Payment ${id} (${p.reference}) ${step}`, r);
      return null;
    }
    state = step === "submit" ? "pending" : "completed";
  }
  run.tally.count("payments_completed");
  return null;
}

/**
 * Reads the company's Adyen settlement batches after its cursor, at most {@link ADYEN_BATCHES_PER_RUN}
 * a run (ADR-0622). In each batch, every `Settled` row whose merchant reference names an invoice (its
 * number, else its id) is recorded as a Payment exactly as a Stripe charge is, with Adyen's fees as
 * `fee_amount` where they are in the payment's currency; then every `Refunded` row is applied to the
 * payment its PSP reference was recorded as, by {@link reconcileChargeRefund}, keyed by the refund's
 * own modification reference so it is applied once. A batch Adyen has not generated yet (404) ends
 * the run's reading; a batch where any write was refused stops the cursor before it, so the next run
 * reads it again — re-reading is safe, because every row is applied by reference.
 *
 * Counted with an `adyen_` prefix so its figures sit apart from Stripe's in one run's output.
 */
async function adyenSync(
  run: Run,
  gateway: PaymentGatewaySource,
  source: AdyenGatewaySource,
  gw: OpenedAdyenGateway,
): Promise<JobHandlerResult | null> {
  const tenantId = run.access.tenantId;
  if (gw.settledBatchThrough === null) {
    run.tally.count("adyen_no_first_batch");
    return null;
  }
  const finance = (await run.settings.get(tenantId)).finance;
  // Payout tracing (ADR-0649, ADR-0658) only for a company keeping a gateway clearing account.
  const pending = financeAccountCodeIsSet(finance?.paymentGatewayClearingAccountCode)
    ? new PendingPayouts(gw.payoutItemsPending ?? [], run.at)
    : null;
  if (pending !== null && aborted(run) === null)
    await resolvePendingPayoutItems(run, pending, "adyen_", gateway);
  const pendingOutcome = (): { readonly payoutItemsPending?: readonly PendingPayoutItem[] } =>
    pending === null ? {} : { payoutItemsPending: pending.finish(run, "adyen_") };
  let through = gw.settledBatchThrough;
  for (let i = 0; i < ADYEN_BATCHES_PER_RUN; i++) {
    if (aborted(run) !== null) break;
    const n = through + 1;
    let batch;
    try {
      batch = await source.batch(gw.credentials, gw.environment, n);
    } catch (err) {
      if (!(err instanceof AdyenUnavailable)) throw err;
      await source.record(tenantId, {
        lastSyncError: `settlement batch ${n.toString()}: ${err.message}`.slice(0, 500),
        settledBatchThrough: { to: through, readFrom: gw.settledBatchThrough },
        ...pendingOutcome(),
      });
      return failed(
        err.retryable ? "payment_gateway_unavailable" : "payment_gateway_refused",
        err.message,
        err.retryable,
      );
    }
    if (batch === null) break;
    run.tally.count("adyen_batches_read");
    const before = run.tally.refused.length;
    try {
      await applyAdyenBatch(run, gateway, batch.rows, n, {
        source,
        gw,
        pending,
        ledger: gateway.disputeLedger,
      });
    } catch (err) {
      if (!(err instanceof AdyenCarriedBatchUnreadable)) throw err;
      // A batch whose payout pays out an earlier batch's balance is not passed until that earlier
      // batch can be read again: the cursor stays before it, and re-reading it is safe.
      await source.record(tenantId, {
        lastSyncError: err.message.slice(0, 500),
        settledBatchThrough: { to: through, readFrom: gw.settledBatchThrough },
        ...pendingOutcome(),
      });
      return failed(
        err.cause.retryable ? "payment_gateway_unavailable" : "payment_gateway_refused",
        err.message,
        err.cause.retryable,
      );
    }
    if (run.tally.refused.length > before) break;
    through = n;
  }
  await source.record(tenantId, {
    settledBatchThrough: { to: through, readFrom: gw.settledBatchThrough },
    ...pendingOutcome(),
    lastSyncError:
      run.tally.refused.length === 0
        ? null
        : `${run.tally.refused.length.toString()} write(s) refused; the run's record in meta.job_runs names each`.slice(
            0,
            500,
          ),
  });
  return null;
}

/** An earlier settlement batch a payout pays out could not be read (ADR-0658). */
class AdyenCarriedBatchUnreadable extends Error {
  constructor(
    readonly batch: number,
    readonly payoutBatch: number,
    override readonly cause: AdyenUnavailable,
  ) {
    super(
      `settlement batch ${batch.toString()}, whose balance batch ${payoutBatch.toString()} pays out: ${cause.message}`,
    );
    this.name = "AdyenCarriedBatchUnreadable";
  }
}

/** What tracing an Adyen batch's payout needs beyond its rows (ADR-0658). */
interface AdyenPayoutTracing {
  readonly source: AdyenGatewaySource;
  readonly gw: OpenedAdyenGateway;
  /** Null when the company keeps no gateway clearing account: nothing is traced. */
  readonly pending: PendingPayouts | null;
  /** Where a chargeback's fee entry and its payout moves are named (ADR-0664); null when none is kept. */
  readonly ledger: PaymentDisputeLedger | null;
}

async function applyAdyenBatch(
  run: Run,
  gateway: PaymentGatewaySource,
  rows: readonly AdyenSettlementRow[],
  batchNumber: number,
  tracing: AdyenPayoutTracing,
): Promise<void> {
  for (const row of rows) {
    if (row.kind !== "settled") continue;
    if (row.merchantReference === "") {
      run.tally.count("adyen_skipped_no_invoice_named");
      continue;
    }
    const skip = await recordGatewayPayment(run, {
      reference: row.pspReference,
      invoice: { kind: "number_or_id", value: row.merchantReference },
      currency: row.currency,
      amount: row.amount,
      fee: row.fee,
    });
    if (skip !== null) run.tally.count(`adyen_skipped_${skip}`);
    else run.tally.count("adyen_settled_rows");
  }
  for (const row of rows) {
    if (row.kind === "other") {
      run.tally.count(`adyen_other_rows`);
      continue;
    }
    if (row.kind !== "refunded") continue;
    const refund = units(row.amount, LEDGER_SCALE) ?? 0n;
    const skip = await reconcileChargeRefund(run, {
      chargeRef: row.pspReference,
      targetRef: `${row.pspReference}~${row.modificationReference}`,
      kept: (live) => renderUnits(live > refund ? live - refund : 0n, LEDGER_SCALE),
    });
    if (skip !== null) run.tally.count(`adyen_refund_${skip}`);
    else run.tally.count("adyen_refunded_rows");
  }
  // Chargebacks (ADR-0630), in the batch's own order, after the payments and refunds they act on.
  for (const row of rows) {
    if (row.kind === "chargeback") await applyAdyenChargeback(run, gateway, row);
    else if (row.kind === "chargeback_reversed") await applyAdyenChargebackReversal(run, gateway, row);
  }
  await adyenBatchPayout(run, rows, batchNumber, tracing);
}

/** The payout reference an Adyen settlement batch's payout is recorded under (ADR-0649). */
export function adyenBatchPayoutReference(batchNumber: number): string {
  return `adyen-batch-${batchNumber.toString()}`;
}

/** How many batches back a payout's carried balances are followed. */
const ADYEN_CARRIED_BATCH_DEPTH = 10;

/**
 * Moves the card payments an Adyen settlement batch paid out between the gateway clearing account and
 * cash (ADR-0649, ADR-0658), for a company keeping one, when the batch carries its `MerchantPayout`
 * row — last, after the batch's refunds and chargebacks have made their replacements:
 *
 * - the refunds and chargebacks the batch deducted ({@link traceDeduction}), then the payments its
 *   `Settled` and `ChargebackReversed` rows recorded ({@link traceCharge}), all as paid out in the
 *   batch's payout; what the ERP cannot act on yet is left pending;
 * - every earlier batch whose balance a `Balancetransfer from batch K` row says this batch received
 *   is read again and its rows traced the same way, as paid out in this batch's payout — and so on
 *   back, at most {@link ADYEN_CARRIED_BATCH_DEPTH} batches.
 *
 * A batch with no payout row is reported by its number, naming the batch it carried its balance to
 * when the report says so; its payments stay in clearing until that batch is read.
 */
async function adyenBatchPayout(
  run: Run,
  rows: readonly AdyenSettlementRow[],
  batchNumber: number,
  tracing: AdyenPayoutTracing,
): Promise<void> {
  if (tracing.pending === null) return;
  const pending = tracing.pending;
  if (!rows.some((r) => r.kind === "payout")) {
    const to = rows.find(
      (r): r is Extract<AdyenSettlementRow, { kind: "balance_transfer" }> =>
        r.kind === "balance_transfer" && r.direction === "to",
    );
    if (to !== undefined)
      run.tally.count(
        `adyen_batch_carried_forward:${batchNumber.toString()}>${to.batch.toString()}`,
      );
    else if (adyenPayoutItems(rows).size > 0)
      run.tally.count(`adyen_batch_without_payout:${batchNumber.toString()}`);
    return;
  }
  const reference = adyenBatchPayoutReference(batchNumber);
  if ((await traceAdyenBatchItems(run, rows, reference, pending, tracing.ledger)) === "refused")
    return;
  // Earlier batches whose balance this batch received: paid out in this batch's payout.
  const visited = new Set<number>([batchNumber]);
  let frontier = adyenCarriedFrom(rows, batchNumber);
  for (let depth = 0; frontier.length > 0; depth++) {
    if (depth >= ADYEN_CARRIED_BATCH_DEPTH) {
      run.tally.count(`adyen_carried_batches_too_deep:${batchNumber.toString()}`);
      break;
    }
    const next: number[] = [];
    for (const k of frontier) {
      if (visited.has(k)) continue;
      visited.add(k);
      let carried;
      try {
        carried = await tracing.source.batch(tracing.gw.credentials, tracing.gw.environment, k);
      } catch (err) {
        if (!(err instanceof AdyenUnavailable)) throw err;
        throw new AdyenCarriedBatchUnreadable(k, batchNumber, err);
      }
      if (carried === null) {
        run.tally.count(`adyen_carried_batch_missing:${k.toString()}`);
        continue;
      }
      if (
        (await traceAdyenBatchItems(run, carried.rows, reference, pending, tracing.ledger)) ===
        "refused"
      )
        return;
      run.tally.count("adyen_carried_batches_traced");
      next.push(...adyenCarriedFrom(carried.rows, k));
    }
    frontier = next;
  }
  run.tally.count("adyen_payouts_traced");
}

/** The earlier batches a batch's `Balancetransfer from` rows name (only earlier ones can be followed). */
function adyenCarriedFrom(rows: readonly AdyenSettlementRow[], batchNumber: number): number[] {
  const from = new Set<number>();
  for (const r of rows)
    if (r.kind === "balance_transfer" && r.direction === "from" && r.batch < batchNumber)
      from.add(r.batch);
  return [...from].sort((a, b) => a - b);
}

/** The charges a batch paid out: its `Settled` rows naming an invoice and its `ChargebackReversed` rows. */
function adyenPayoutItems(rows: readonly AdyenSettlementRow[]): Set<string> {
  const refs = new Set<string>();
  for (const row of rows) {
    if (row.kind === "settled" && row.merchantReference !== "") refs.add(row.pspReference);
    else if (row.kind === "chargeback_reversed") refs.add(row.pspReference);
  }
  return refs;
}

/** Traces one batch's deductions, then its charges, as paid out in `reference` (ADR-0658). */
async function traceAdyenBatchItems(
  run: Run,
  rows: readonly AdyenSettlementRow[],
  reference: string,
  pending: PendingPayouts,
  ledger: PaymentDisputeLedger | null,
): Promise<"done" | "refused"> {
  const deductions = new Map<string, string>();
  const chargebacks = new Set<string>();
  for (const row of rows)
    if (row.kind === "refunded" || row.kind === "chargeback") {
      const ref = `${row.pspReference}~${row.modificationReference}`;
      deductions.set(ref, row.pspReference);
      if (row.kind === "chargeback") chargebacks.add(ref);
    }
  for (const [ref, psp] of [...deductions.entries()].sort()) {
    const outcome = await traceDeduction(run, psp, reference, "adyen_");
    if (outcome === "refused") return "refused";
    if (outcome === "pending")
      pending.add({ payout: reference, kind: "deduction", charge: psp, ref });
    // The chargeback's fee left the balance with this batch's payout (ADR-0664).
    if (
      chargebacks.has(ref) &&
      (await moveDisputeFeeWithPayout(run, ledger, "adyen", ref, reference)) === "refused"
    )
      return "refused";
  }
  for (const psp of [...adyenPayoutItems(rows)].sort()) {
    const outcome = await traceCharge(run, psp, reference, "adyen_");
    if (outcome === "refused") return "refused";
    if (outcome === "pending")
      pending.add({ payout: reference, kind: "charge", charge: psp, ref: null });
  }
  return "done";
}

/**
 * An Adyen chargeback row (ADR-0630). Adyen's settlement report is money that **moved**: a
 * `Chargeback` row means Adyen took the payment's money from the merchant's balance, so — unlike a
 * Stripe dispute, which moves nothing in the ERP until it is lost — the payment is reversed at once,
 * by the refund rule (by state, keyed by the row's modification reference, never below zero), its
 * fees are booked to bank charges, and the finance roles are told to defend it. A
 * `SecondChargeback` (after a reversal) is the same money taken again, and is told as lost.
 */
async function applyAdyenChargeback(
  run: Run,
  gateway: PaymentGatewaySource,
  row: Extract<AdyenSettlementRow, { kind: "chargeback" }>,
): Promise<void> {
  const before = run.tally.refused.length;
  const amount = units(row.amount, LEDGER_SCALE) ?? 0n;
  const disputeRef = `${row.pspReference}~${row.modificationReference}`;
  // A chargeback's kept amount is relative (what the ERP holds less the row), so — unlike a Stripe
  // charge, whose kept amount is read from the gateway — a row read again would take the money a
  // second time from whatever was recorded since (a reversal, say). The dispute ledger is what says
  // this row was applied: a row it holds is not applied again, and with no ledger none is applied.
  const ledger = gateway.disputeLedger;
  if (ledger === null) {
    run.tally.count("adyen_chargeback_not_applied_no_ledger");
    return;
  }
  if ((await ledger.get(run.access.tenantId, "adyen", disputeRef)) !== null) {
    run.tally.count("adyen_chargeback_already_applied");
  } else {
    const skip = await reconcileChargeRefund(run, {
      chargeRef: row.pspReference,
      targetRef: disputeRef,
      kept: (live) => renderUnits(live > amount ? live - amount : 0n, LEDGER_SCALE),
    });
    if (skip === "charge_not_recorded") {
      run.tally.count("adyen_chargeback_charge_not_recorded");
      return;
    }
    if (skip !== null) run.tally.count(`adyen_chargeback_${skip}`);
    else run.tally.count("adyen_chargeback_rows");
    if (run.tally.refused.length > before) return;
  }
  const original = (
    await readAll(
      run,
      "Payment",
      [{ field: "reference", value: row.pspReference }],
      "the payment a chargeback names",
    )
  )[0];
  const fee = row.fee === null ? null : (units(row.fee, LEDGER_SCALE) ?? null);
  await settleDispute(run, gateway, {
    provider: "adyen",
    disputeRef,
    paymentRef: row.pspReference,
    status: row.second ? "lost" : "open",
    invoiceId: original === undefined ? null : str(original, "invoice_id"),
    // The money moved with the row, so its fee did too: booked now, open or not.
    fee: fee === null ? null : { units: fee, currency: row.currency },
    gatewayDisputeRef: row.disputeReference,
    // Kept so a reversal from a report without the Dispute Reference column can be matched by them
    // when the payment carries more than one open chargeback (ADR-0649).
    chargebackAmount: renderUnits(amount, LEDGER_SCALE),
    chargebackCurrency: row.currency,
  });
}

/**
 * An Adyen `ChargebackReversed` row (ADR-0630): the merchant won and the money came back, so it is
 * recorded again as a payment on the invoice the original settled, referenced
 * `<psp>~<modification>`. Never above what was settled: if the payments the ERP holds for the PSP
 * reference plus this amount would exceed the original settled amount — a reversal of a chargeback
 * the ERP never booked — nothing is recorded and it is counted.
 */
async function applyAdyenChargebackReversal(
  run: Run,
  gateway: PaymentGatewaySource,
  row: Extract<AdyenSettlementRow, { kind: "chargeback_reversed" }>,
): Promise<void> {
  const reference = `${row.pspReference}~${row.modificationReference}`;
  const before = run.tally.refused.length;
  const payments = await readAll(
    run,
    "Payment",
    [{ field: "reference", value: row.pspReference }],
    "the payment a chargeback reversal names",
  );
  const original = payments[0];
  if (original === undefined) {
    run.tally.count("adyen_chargeback_charge_not_recorded");
    return;
  }
  const invoiceId = str(original, "invoice_id");
  const existing = await readAll(
    run,
    "Payment",
    [{ field: "reference", value: reference }],
    "the payment a chargeback reversal was recorded as",
  );
  if (existing.length === 0) {
    const siblings =
      invoiceId === null
        ? []
        : (
            await readAll(
              run,
              "Payment",
              [{ field: "invoice_id", value: invoiceId }],
              "the payments recorded for a chargeback's invoice",
            )
          ).filter((p) => {
            const ref = str(p, "reference") ?? "";
            return ref === row.pspReference || ref.startsWith(`${row.pspReference}~`);
          });
    let held = 0n;
    for (const p of siblings) {
      const state = str(p, "state");
      if (state === "completed" || state === "draft" || state === "pending")
        held += paymentUnits(p) ?? 0n;
    }
    const settled = paymentUnits(original) ?? 0n;
    const amount = units(row.amount, LEDGER_SCALE) ?? 0n;
    if (invoiceId === null || held + amount > settled) {
      run.tally.count("adyen_chargeback_reversal_not_applicable");
      return;
    }
  }
  const skip = await recordGatewayPayment(run, {
    reference,
    invoice: { kind: "id", value: invoiceId ?? "" },
    currency: row.currency,
    amount: row.amount,
    fee: null,
  });
  if (skip !== null) run.tally.count(`adyen_chargeback_reversal_${skip}`);
  else run.tally.count("adyen_chargeback_reversed_rows");
  if (run.tally.refused.length > before) return;
  // The reversal closes the chargeback it reverses (ADR-0639), so the "won" notice names the dispute
  // the finance roles were told was opened, not the reversal's own modification reference.
  const ledger = gateway.disputeLedger;
  const reverses = ledger === null ? null : await adyenReversalTarget(run, ledger, row, reference);
  await settleDispute(run, gateway, {
    provider: "adyen",
    disputeRef: reverses ?? reference,
    paymentRef: row.pspReference,
    status: "won",
    invoiceId,
    fee: "not_yet",
    gatewayDisputeRef: row.disputeReference,
  });
}

/**
 * Which recorded chargeback an Adyen `ChargebackReversed` row reverses (ADR-0639): the `dispute_ref`
 * to settle as won, or null when none can be told, and the reversal is then settled under its own
 * reference as ADR-0630 did.
 *
 * Adyen's documented link is the dispute's own reference: every stage of one dispute carries the same
 * one (the dispute webhooks' `pspReference`, the settlement report's optional `Dispute Reference`
 * column). With it, the reversal reverses the latest unreversed chargeback of that dispute. Without
 * it — the column is not in the default report — the only fact is the payment's PSP reference, and
 * the reversal is matched only when exactly one unreversed chargeback is recorded for that payment:
 * Adyen's own sequence (`Chargeback`, defended and `ChargebackReversed`, then `SecondChargeback`)
 * leaves one at a time, and a payment with two disputes open at once is left unmatched, counted,
 * rather than matched to a guess.
 *
 * The match is named once, on the reversal's own ledger row (`reverses_ref`), **before** the
 * chargeback is settled, so a run stopped in between settles the same chargeback next time rather
 * than re-matching against a ledger where it already reads won.
 */
async function adyenReversalTarget(
  run: Run,
  ledger: PaymentDisputeLedger,
  row: Extract<AdyenSettlementRow, { kind: "chargeback_reversed" }>,
  reference: string,
): Promise<string | null> {
  const tenantId = run.access.tenantId;
  const marker = await ledger.get(tenantId, "adyen", reference);
  // Named by an earlier run, or a reversal ADR-0630 settled under its own reference: as it was.
  if (marker !== null) return marker.reversesRef;
  const listed = await ledger.listForPayment(tenantId, "adyen", row.pspReference);
  // A full page may not be every dispute on the payment, so "exactly one candidate" cannot be told.
  if (listed.length >= PAYMENT_DISPUTE_LIST_LIMIT) {
    run.tally.count("adyen_chargeback_reversal_unmatched");
    return null;
  }
  const records = listed.filter(
    (r) => r.disputeRef !== reference && r.reversesRef === null && r.status !== "won",
  );
  let target: PaymentDisputeRecord | null = null;
  const inDispute =
    row.disputeReference === null
      ? []
      : records.filter((r) => r.gatewayDisputeRef === row.disputeReference);
  if (inDispute.length > 0) {
    target = inDispute[inDispute.length - 1] ?? null;
  } else {
    // A chargeback read before the column was configured carries no dispute reference; one that
    // carries a different one is another dispute and is never this reversal's.
    const unlabelled = records.filter(
      (r) => row.disputeReference === null || r.gatewayDisputeRef === null,
    );
    if (unlabelled.length === 1) target = unlabelled[0] ?? null;
    else if (unlabelled.length > 1) {
      // ADR-0649: with several open chargebacks on the payment and no Dispute Reference to say which,
      // the one whose amount and currency are the reversal's — only when exactly one fits and every
      // candidate's amount is known, since a chargeback recorded before its amount was kept might be
      // the one. Otherwise unmatched, and named in the run's output, never guessed.
      const wanted = units(row.amount, LEDGER_SCALE);
      const known = unlabelled.every((r) => r.chargebackAmount !== null && r.chargebackCurrency !== null);
      const fits = unlabelled.filter(
        (r) =>
          r.chargebackCurrency === row.currency &&
          r.chargebackAmount !== null &&
          wanted !== null &&
          units(r.chargebackAmount, LEDGER_SCALE) === wanted,
      );
      if (known && fits.length === 1) {
        target = fits[0] ?? null;
        run.tally.count("adyen_chargeback_reversals_matched_by_amount");
      } else {
        run.tally.count("adyen_chargeback_reversal_unmatched");
        run.tally.count(`adyen_chargeback_reversal_unmatched:${reference}`);
      }
    }
  }
  if (target === null) {
    if (records.length === 0) run.tally.count("adyen_chargeback_reversal_no_chargeback");
    return null;
  }
  await ledger.upsert({
    tenantId,
    provider: "adyen",
    disputeRef: reference,
    paymentRef: row.pspReference,
    status: "won",
    gatewayDisputeRef: row.disputeReference,
    reversesRef: target.disputeRef,
  });
  run.tally.count("adyen_chargeback_reversals_matched");
  return target.disputeRef;
}

// ---- carrier tracking (ADR-0604, ADR-0622) ------------------------------------------------------

/**
 * Asks the configured carrier where each shipped shipment with a tracking number is, at most `perRun`
 * of them a run — a window that moves through the shipments by id with the fire time, so every one is
 * asked within ceil(shipments / perRun) runs (`lotReconciliationWindow`'s shape) and the carrier's
 * quota is not spent on the same few. A changed status is written to `tracking_status` and
 * `tracking_status_at`; a delivered one also writes `delivered_at` and fires `deliver`, through the
 * transition a person would fire. A shipment whose carrier text names another carrier is counted and
 * left alone; a quota or outage answer stops the run, retryably, with what it wrote kept.
 */
async function shipmentTrackingSync(run: Run): Promise<JobHandlerResult | null> {
  const tracking = run.carrierTracking;
  if (tracking === null)
    return failed("carrier_tracking_unconfigured", "--shipment-tracking is not configured", false);
  const shipped = await readAll(
    run,
    "Shipment",
    [{ field: "state", value: "shipped" }],
    "the shipped shipments",
  );
  const ours: EntityRecord[] = [];
  const clientOf = new Map<string, CarrierTrackingClient>();
  for (const s of shipped) {
    const client = tracking.clients.find((c) => c.matches(str(s, "carrier") ?? ""));
    if (str(s, "tracking_number") === null) run.tally.count("without_tracking_number");
    else if (client === undefined) run.tally.count("other_carrier");
    else {
      ours.push(s);
      clientOf.set(str(s, "id") as string, client);
    }
  }
  const byId = new Map(ours.map((s) => [str(s, "id") as string, s]));
  const window = lotReconciliationWindow([...byId.keys()], run.at, tracking.perRun);
  if (window.length < ours.length)
    run.tally.count("not_asked_this_run", ours.length - window.length);
  for (const id of window) {
    if (aborted(run) !== null) return aborted(run);
    const s = byId.get(id)!;
    const client = clientOf.get(id)!;
    const answer = await client.track(str(s, "tracking_number") as string);
    if (answer.kind === "unavailable") {
      return failed(
        answer.retryable ? "carrier_unavailable" : "carrier_refused",
        `${client.carrier}: ${answer.detail}`,
        answer.retryable,
      );
    }
    if (answer.kind === "not_found") {
      run.tally.count("not_found_by_carrier");
      continue;
    }
    run.tally.count(`status_${answer.status}`);
    const patch: Record<string, unknown> = {};
    if (str(s, "tracking_status") !== answer.status) patch["tracking_status"] = answer.status;
    if (answer.statusAt !== null && str(s, "tracking_status_at") !== answer.statusAt)
      patch["tracking_status_at"] = answer.statusAt;
    // A carrier that gives a local time with no zone (UPS without its GMT fields, ADR-0630): kept as
    // the carrier gave it, and cleared once an instant replaces it.
    if (answer.statusLocalTime !== undefined) {
      const local = answer.statusAt !== null ? null : answer.statusLocalTime;
      if (str(s, "tracking_status_local_time") !== local)
        patch["tracking_status_local_time"] = local;
    }
    if (answer.status === "delivered" && str(s, "delivered_at") === null)
      patch["delivered_at"] = answer.statusAt ?? run.at.toISOString();
    if (Object.keys(patch).length > 0) {
      const u = await run.access.update("Shipment", id, patch);
      if (u.kind === "refused") {
        run.tally.refuse(`Shipment ${id}`, u);
        continue;
      }
      run.tally.count("shipments_updated");
    }
    if (answer.status === "delivered") {
      const t = await run.access.transition("Shipment", id, "deliver");
      if (t.kind === "refused") run.tally.refuse(`Shipment ${id} deliver`, t);
      else run.tally.count("shipments_delivered");
    }
  }
  return null;
}
