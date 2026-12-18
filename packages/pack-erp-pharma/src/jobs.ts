import type { JobDeclaration } from "@crossengin/jobs";

/*
 * Four alerts and a reconciliation that read and report, and three track-and-trace reports this repository has no client
 * for. The reports are declared so a deployment can see what a pharmaceutical distributor owes its
 * regulators; the server declines each by name until a client exists (ADR-0533).
 */

const RETRY: JobDeclaration["retry"] = {
  maxAttempts: 3,
  backoff: { kind: "exponential", initialDelay: "PT1M", maxDelay: "PT30M", jitter: true },
};

function daily(id: string, name: string, cron: string, description: string): JobDeclaration {
  return {
    id,
    name,
    description,
    trigger: { kind: "scheduled", cron, timezone: "UTC" },
    concurrency: { limit: 1, key: "event.data.tenant_id" },
    retry: RETRY,
    onFailure: { strategy: "alert-and-dead-letter", alertChannel: "pharma-qa" },
    idempotent: true,
    inputDataClass: "internal",
    outputDataClass: "internal",
  };
}

export const PHARMA_LOT_EXPIRY_ALERT_JOB = daily(
  "erp-pharma-lot-expiry-alert",
  "Batch expiry alert",
  "15 4 * * *",
  "Daily: lists released batches expiring within 90 days and batches already past expiry that are still released or quarantined, so QA can expire them and plan the destruction.",
);

export const PHARMA_LICENCE_EXPIRY_ALERT_JOB = daily(
  "erp-pharma-licence-expiry-alert",
  "Customer licence expiry alert",
  "25 4 * * *",
  "Daily: lists active customer licences expiring within 30 days, and customers whose every licence has lapsed — the server refuses their orders and invoices.",
);

export const PHARMA_REGISTRATION_EXPIRY_ALERT_JOB = daily(
  "erp-pharma-registration-expiry-alert",
  "Product registration expiry alert",
  "35 4 * * *",
  "Daily: lists marketing authorisations expiring within 90 days; a product is not sold into a market whose registration has lapsed.",
);

export const PHARMA_RECALL_FOLLOW_UP_JOB = daily(
  "erp-pharma-recall-follow-up",
  "Recall follow-up",
  "45 4 * * *",
  "Daily: for every initiated recall, counts the customer quantities not yet returned, so QA can chase them and close the recall.",
);

export const PHARMA_LOT_BALANCE_RECONCILIATION_JOB = daily(
  "erp-pharma-lot-balance-reconciliation",
  "Batch balance reconciliation",
  "55 4 * * *",
  "Daily: compares each batch's stored stock per warehouse with the balance derived from its movements, receipts and shipments, and tells QA and the inventory manager when they disagree. It never rewrites a balance: a person reads the difference and rebuilds the batch.",
);

function trackAndTrace(id: string, name: string, description: string): JobDeclaration {
  return {
    id,
    name,
    description,
    trigger: { kind: "scheduled", cron: "5 * * * *", timezone: "UTC" },
    concurrency: { limit: 1, key: "event.data.tenant_id" },
    retry: RETRY,
    onFailure: { strategy: "alert-and-dead-letter", alertChannel: "pharma-regulatory" },
    idempotent: true,
    inputDataClass: "internal",
    outputDataClass: "internal",
  };
}

export const PHARMA_RSD_REPORTING_JOB = trackAndTrace(
  "erp-pharma-rsd-reporting",
  "Saudi RSD track-and-trace reporting",
  "Hourly: reports the period's receipts, shipments, returns and destructions of serialised packs (GTIN + serial) to the SFDA Drug Track and Trace System (RSD).",
);

export const PHARMA_TATMEEN_REPORTING_JOB = trackAndTrace(
  "erp-pharma-tatmeen-reporting",
  "UAE Tatmeen track-and-trace reporting",
  "Hourly: reports the period's supply-chain events for serialised packs to the UAE Tatmeen platform.",
);

export const PHARMA_EDA_REPORTING_JOB = trackAndTrace(
  "erp-pharma-eda-reporting",
  "Egypt EPTTS track-and-trace reporting",
  "Hourly: reports the period's supply-chain events for serialised packs to the Egyptian Drug Authority's track-and-trace system (EPTTS).",
);

export const ERP_PHARMA_JOBS: Readonly<Record<string, JobDeclaration>> = Object.fromEntries(
  [
    PHARMA_LOT_EXPIRY_ALERT_JOB,
    PHARMA_LICENCE_EXPIRY_ALERT_JOB,
    PHARMA_REGISTRATION_EXPIRY_ALERT_JOB,
    PHARMA_RECALL_FOLLOW_UP_JOB,
    PHARMA_LOT_BALANCE_RECONCILIATION_JOB,
    PHARMA_RSD_REPORTING_JOB,
    PHARMA_TATMEEN_REPORTING_JOB,
    PHARMA_EDA_REPORTING_JOB,
  ].map((j) => [j.id, j]),
);
