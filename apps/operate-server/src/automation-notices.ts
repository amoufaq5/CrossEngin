import { sha256 } from "@crossengin/crypto";
import { formatCalendarDay, localDayOf } from "@crossengin/tenant-lifecycle";
import {
  readRows,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import type {
  UnusualEntriesReport,
  UnusualEntriesScan,
  UnusualFinding,
} from "@crossengin/operate-runtime";
import { withTenantContext } from "@crossengin/operate-runtime-pg";
import type { IntervalHandle, IntervalScheduler } from "./jwks.js";
import type { DispatchInput } from "./notification-store.js";
import { EVERY_PERSON } from "./preference-routes.js";
import type { TenantSource } from "./scheduler.js";
import {
  lateAnswerIds,
  sweepSubjectAccessDeadlines,
  type SubjectAccessDeadlineReport,
  type SubjectAccessDeadlineSource,
} from "./subject-access-deadline-sweep.js";

/*
 * Notices about work nobody watched happen (ADR-0500).
 *
 * Background jobs write into a tenant's books with no person in the loop, and until this module a
 * job that could not do its work said so in exactly one place: a row in `meta.job_runs` that no page
 * shows. The measured case is a fulfilled sales order on a tenant with no default payment terms —
 * the order is left uninvoiced, and nothing anyone looks at says so. The unusual-entries review had
 * the mirror-image gap: it answered when a person opened the page and never on its own.
 *
 * Both notices ride the platform's existing ledger (`meta.notification_dispatches`) and its drain,
 * so they are delivered, counted unread and marked read exactly as a design decision is. The ledger
 * stores no message text by design, only a hash of the variables, so each notice carries what its
 * reader needs in its **correlation id**, in a grammar this module both writes and parses, and the
 * inbox turns that into a sentence at read time. Nothing that could identify a record's contents is
 * in it: a job id, a refusal code, a run id, a count and a fingerprint.
 */

export const AUTOMATION_NOTICE_TEMPLATES = Object.freeze({
  jobFailed: "automation.job_failed",
  unusualEntries: "automation.unusual_entries",
  billingBand: "automation.billing_band",
  einvoiceRejected: "automation.einvoice_rejected",
  pvDeadline: "automation.pv_deadline",
  lotBalanceDrift: "automation.lot_balance_drift",
  activityDue: "automation.activity_due",
  reportDelivered: "automation.report_delivered",
  reportRunRefused: "automation.report_run_refused",
  declaredReportReady: "automation.declared_report_ready",
  packTenancyLapsed: "automation.pack_tenancy_lapsed",
  packReminder: "automation.pack_reminder",
  subjectAccessDeadline: "automation.subject_access_deadline",
  bankFeed: "automation.bank_feed",
  payslipReady: "automation.payslip_ready",
  deviceTokenMoved: "automation.device_token_moved",
  erasureReview: "automation.erasure_review",
  paymentDispute: "automation.payment_dispute",
  payrollLinkStale: "automation.payroll_link_stale",
} as const);

export type AutomationNoticeTemplate =
  (typeof AUTOMATION_NOTICE_TEMPLATES)[keyof typeof AUTOMATION_NOTICE_TEMPLATES];

export const AUTOMATION_NOTICE_TEMPLATE_VERSION = "1.0.0";

/** How often the sweep looks for new failures. Due scans are run on the same tick. */
export const AUTOMATION_NOTICE_TICK_MS = 60_000;

/** A failure older than this when first seen is not announced: a notice is for something still worth acting on. */
export const JOB_FAILURE_LOOKBACK_MS = 24 * 60 * 60 * 1000;

/** At most this many failures are announced per tenant per tick; the rest are announced on the next. */
export const JOB_FAILURE_BATCH = 100;

export const MIN_UNUSUAL_ENTRIES_SCAN_HOURS = 1;
export const MAX_UNUSUAL_ENTRIES_SCAN_HOURS = 168;

const REQUESTING_SYSTEM = "operate-server.automation";
const DISPATCH_ID_HEX = 32;
const FINGERPRINT_HEX = 16;
const JOB_ID = /^[a-z0-9][a-z0-9_.-]{0,99}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COUNT = /^[1-9][0-9]{0,6}$/;
const EINVOICE_DOCUMENT_ID = /^edoc_[0-9a-f]{32}$/;
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FINGERPRINT = new RegExp(`^[0-9a-f]{${FINGERPRINT_HEX.toString()}}$`);

/** A failure code the run did not state, or stated in a shape this module will not repeat to a reader. */
export const UNSTATED_FAILURE_CODE = "unstated";

export function isUnusualEntriesScanHoursInRange(n: number): boolean {
  return (
    Number.isInteger(n) &&
    n >= MIN_UNUSUAL_ENTRIES_SCAN_HOURS &&
    n <= MAX_UNUSUAL_ENTRIES_SCAN_HOURS
  );
}

/**
 * The notified roles a person could hold and still be refused their own inbox. A notice raised for
 * someone who cannot open the page that lists it is a notice nobody reads — measured on the shipped
 * compose, where the scan notified the controller and the inbox was granted to two other roles.
 */
export function notifiedRolesWithoutInbox(
  notified: readonly string[],
  inboxRoles: readonly string[] | typeof EVERY_PERSON,
): readonly string[] {
  // Every person's inbox is granted (ADR-0572): no notified role can be refused it.
  if (inboxRoles === EVERY_PERSON) return [];
  const inbox = new Set(inboxRoles);
  return [...new Set(notified)].filter((r) => !inbox.has(r));
}

// ── Building the two notices ──────────────────────────────────────────────────────────────────────

export interface FailedJobRun {
  readonly runId: string;
  readonly jobId: string;
  readonly status: "failed" | "dead-lettered";
  /** The handler's refusal code, or null when the run recorded none. */
  readonly code: string | null;
  readonly completedAt: string;
}

function baseDispatch(input: {
  readonly tenantId: string;
  readonly templateId: AutomationNoticeTemplate;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly audience: Record<string, unknown>;
  readonly priority: "high" | "normal";
  readonly queuedAt: string;
  /** `system_notice` unless the notice is about the reader's own account's security (ADR-0633). */
  readonly category?: "system_notice" | "security_alert";
}): DispatchInput {
  return {
    // Deterministic, like the design notice's: the ledger's UNIQUE (tenant_id, idempotency_key) is
    // what makes a second sweep over the same failure a no-op, and the id follows the key.
    id: `disp_${sha256(input.idempotencyKey).slice(0, DISPATCH_ID_HEX)}`,
    tenantId: input.tenantId,
    templateId: input.templateId,
    templateVersion: AUTOMATION_NOTICE_TEMPLATE_VERSION,
    locale: "en",
    channel: "in_app",
    category: input.category ?? "system_notice",
    priority: input.priority,
    audienceJson: input.audience,
    variablesSha256: sha256(JSON.stringify([input.templateId, input.correlationId])),
    correlationId: input.correlationId,
    idempotencyKey: input.idempotencyKey,
    status: "queued",
    queuedAt: input.queuedAt,
    startedAt: null,
    completedAt: null,
    recipientCount: 1,
    deliveredCount: 0,
    failedCount: 0,
    suppressedCount: 0,
    cancelledReason: null,
    // A notice background work raises names no person: `requested_by` references meta.users.
    requestedBy: null,
    requestingSystem: REQUESTING_SYSTEM,
  };
}

export function jobFailureIdempotencyKey(runId: string): string {
  return `${AUTOMATION_NOTICE_TEMPLATES.jobFailed}:${runId}`;
}

/** The code as a reader may be shown it: a code the grammar cannot carry becomes `unstated`, never a raw string. */
export function displayableFailureCode(code: string | null): string {
  return code !== null && CODE.test(code) ? code : UNSTATED_FAILURE_CODE;
}

/**
 * One notice per failed run, to the tenant's administrators — the people who can change the setting
 * most of these failures name. `tenant_admins` rather than the job role's holders, because the job
 * role is what the work ran *as*, and fixing a tenant's settings is an administrator's act.
 */
export function buildJobFailureDispatch(
  tenantId: string,
  run: FailedJobRun,
  now: string,
): DispatchInput {
  return baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.jobFailed,
    idempotencyKey: jobFailureIdempotencyKey(run.runId),
    correlationId: `${run.jobId}:${displayableFailureCode(run.code)}:${run.runId}`,
    audience: { kind: "tenant_admins", tenantId },
    priority: "high",
    queuedAt: now,
  });
}

/**
 * Which findings a report holds, independent of the order they were found in. Two scans that find
 * the same records under the same rules have one fingerprint, so a notice is raised once per set of
 * findings rather than once per scan; a new finding, or one gone, is a new set and a new notice.
 */
export function findingsFingerprint(findings: readonly UnusualFinding[]): string {
  const lines = findings
    .map(
      (f) =>
        `${f.detector}|${f.records
          .map((r) => `${r.entity}/${r.id}`)
          .sort()
          .join(",")}`,
    )
    .sort();
  return sha256(lines.join("\n")).slice(0, FINGERPRINT_HEX);
}

/** One notice per reviewer per set of findings, addressed to that person only. */
export function buildUnusualEntriesDispatch(
  tenantId: string,
  userId: string,
  report: Pick<UnusualEntriesReport, "findings">,
  now: string,
): DispatchInput {
  const fingerprint = findingsFingerprint(report.findings);
  return baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.unusualEntries,
    idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.unusualEntries}:${userId}:${fingerprint}`,
    correlationId: `${report.findings.length.toString()}:${fingerprint}`,
    audience: { kind: "specific_user", userId },
    priority: "normal",
    queuedAt: now,
  });
}

/**
 * What the band reconciler tells a company's administrators (ADR-0525). `moved_up` is a band move
 * Stripe accepted; `needs_quote` is a user count past the largest listed band, which nothing can
 * move automatically; `over_trial_cap` is a trial past its user cap, which moves at conversion.
 */
export const BILLING_BAND_NOTICE_EVENTS = ["moved_up", "needs_quote", "over_trial_cap"] as const;
export type BillingBandNoticeEvent = (typeof BILLING_BAND_NOTICE_EVENTS)[number];

const BAND = /^(u[0-9]{1,4}|quoted)$/;
const BILLING_MODULE = /^[a-z][a-z_]{0,40}$/;
const USERS = /^[0-9]{1,7}$/;

export interface BillingBandNotice {
  readonly event: BillingBandNoticeEvent;
  readonly module: string;
  readonly itemId: string;
  readonly fromBand: string;
  readonly toBand: string;
  readonly users: number;
}

/**
 * One notice per line per band reached, to the company's administrators: a second reconciliation
 * of the same move is a no-op on the ledger's idempotency key.
 */
export function buildBillingBandDispatch(
  tenantId: string,
  notice: BillingBandNotice,
  now: string,
): DispatchInput {
  return baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.billingBand,
    idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.billingBand}:${notice.itemId}:${notice.event}:${notice.toBand}`,
    correlationId: `${notice.event}:${notice.module}:${notice.fromBand}:${notice.toBand}:${notice.users.toString()}`,
    audience: { kind: "tenant_admins", tenantId },
    priority: notice.event === "moved_up" ? "normal" : "high",
    queuedAt: now,
  });
}

/**
 * One notice per e-invoice the tax authority rejected (ADR-0530, ADR-0531), to the tenant's
 * administrators. The correlation id carries the document and the invoice it was issued for — ids, and
 * nothing from either record — and the inbox links to the invoice, where the authority's messages are.
 */
export function buildEinvoiceRejectionDispatch(
  tenantId: string,
  doc: { readonly documentId: string; readonly sourceId: string },
  now: string,
): DispatchInput {
  return baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.einvoiceRejected,
    idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.einvoiceRejected}:${doc.documentId}`,
    correlationId: `${doc.documentId}:${doc.sourceId}`,
    audience: { kind: "tenant_admins", tenantId },
    priority: "high",
    queuedAt: now,
  });
}

/**
 * A pharmacovigilance reporting deadline that is close or missed (ADR-0544). The subject is either a
 * planned submission (`submission`) or a case nobody has planned a submission for yet (`case`, whose
 * deadline is its country's authority's). Ids and a date only: nothing from the case — no product,
 * no reaction, no patient detail — travels in the ledger or the notice.
 */
export const PV_DEADLINE_STAGES = ["due_soon", "overdue"] as const;
export type PvDeadlineStage = (typeof PV_DEADLINE_STAGES)[number];
export const PV_DEADLINE_SUBJECTS = ["submission", "case"] as const;
export type PvDeadlineSubject = (typeof PV_DEADLINE_SUBJECTS)[number];

/** Who reports safety cases; the pack declares the role (`pack-erp-pharma`'s `pharmacovigilance_officer`). */
export const PV_NOTICE_ROLE = "pharmacovigilance_officer";

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export interface PvDeadlineNotice {
  readonly stage: PvDeadlineStage;
  readonly subject: PvDeadlineSubject;
  readonly subjectId: string;
  readonly caseId: string;
  readonly dueOn: string;
}

/**
 * One notice per audience per subject per stage per due date. The officers are told on both stages;
 * a missed deadline is told to the tenant's administrators as well, because it is now a compliance
 * finding rather than a reminder. The due date is in the key, so a deadline recomputed after a
 * seriousness change is a new notice rather than a duplicate swallowed by the ledger.
 */
export function buildPvDeadlineDispatches(
  tenantId: string,
  notice: PvDeadlineNotice,
  now: string,
): readonly DispatchInput[] {
  if (
    !RECORD_ID.test(notice.subjectId) ||
    !RECORD_ID.test(notice.caseId) ||
    !DAY.test(notice.dueOn)
  ) {
    throw new Error(
      "a pharmacovigilance deadline notice needs record ids and a YYYY-MM-DD due date",
    );
  }
  const correlationId = `${notice.stage}:${notice.subject}:${notice.subjectId}:${notice.caseId}:${notice.dueOn}`;
  const key = (audience: string): string =>
    `${AUTOMATION_NOTICE_TEMPLATES.pvDeadline}:${audience}:${notice.subject}:${notice.subjectId}:${notice.stage}:${notice.dueOn}`;
  const officers = baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.pvDeadline,
    idempotencyKey: key("officers"),
    correlationId,
    audience: { kind: "role_in_tenant", tenantId, roleSlug: PV_NOTICE_ROLE },
    priority: "high",
    queuedAt: now,
  });
  if (notice.stage !== "overdue") return [officers];
  return [
    officers,
    baseDispatch({
      tenantId,
      templateId: AUTOMATION_NOTICE_TEMPLATES.pvDeadline,
      idempotencyKey: key("admins"),
      correlationId,
      audience: { kind: "tenant_admins", tenantId },
      priority: "high",
      queuedAt: now,
    }),
  ];
}

/**
 * An open sales activity that is due today or overdue, told to the person who owns it (ADR-0565).
 * Once per activity and due time: the due time is in the idempotency key, so an activity first
 * announced as due today is not announced again when it becomes overdue, while one rescheduled is a
 * new reminder. The correlation id carries the stage, the activity's id and its due day — never the
 * subject, which is free text a person typed.
 */
export const ACTIVITY_DUE_STAGES = ["due_today", "overdue"] as const;
export type ActivityDueStage = (typeof ACTIVITY_DUE_STAGES)[number];

export interface ActivityDueNotice {
  readonly stage: ActivityDueStage;
  readonly activityId: string;
  /** The activity's `due_at`, as stored. */
  readonly dueAt: string;
  /** The `meta.users` id of the person told. */
  readonly ownerUserId: string;
}

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/;

export function buildActivityDueDispatch(
  tenantId: string,
  notice: ActivityDueNotice,
  now: string,
): DispatchInput {
  if (
    !RECORD_ID.test(notice.activityId) ||
    !RUN_ID.test(notice.ownerUserId) ||
    !ISO_INSTANT.test(notice.dueAt)
  ) {
    throw new Error(
      "an activity due notice needs a record id, an owner's user id and an ISO due time",
    );
  }
  return baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.activityDue,
    idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.activityDue}:${notice.activityId}:${notice.dueAt}`,
    correlationId: `${notice.stage}:${notice.activityId}:${notice.dueAt.slice(0, 10)}`,
    audience: { kind: "specific_user", userId: notice.ownerUserId },
    priority: notice.stage === "overdue" ? "high" : "normal",
    queuedAt: now,
  });
}

/**
 * An industry pack's scheduled reminder (ADR-0604): a sweep found records a role should act on — a
 * project past its target completion, a case near its SLA, a lot near its expiry. One closed table,
 * so the inbox, the email copy and the job agree about who is told and what the notice says; a key
 * not in it cannot be built and cannot be read. The correlation id is the key, the number of records
 * and a fingerprint of their ids and stages — never a name, a number or a date a person typed — and
 * the idempotency key names the role and the fingerprint, so a set that persists from one run to the
 * next is told once and a change in it is told again.
 */
export const PACK_REMINDERS = Object.freeze({
  construction_schedule: {
    jobId: "erp-construction-milestone-reminder",
    roles: ["project_manager"],
    href: "/e/projects",
    noun: ["project or work order", "projects and work orders"],
    detail:
      "The daily sweep found active projects whose target completion date has passed or falls within 14 days, and work orders still scheduled for a date that has passed. Open the projects to bring their dates or their work forward.",
  },
  education_enrollments_pending: {
    jobId: "erp-education-enrollment-reminder",
    roles: ["registrar"],
    href: "/e/enrollments",
    noun: ["enrollment", "enrollments"],
    detail:
      "The daily sweep found enrollments still in the enrolled state, never activated. Activate or withdraw them. No email was sent to the students: a student's address is not a notification recipient.",
  },
  government_case_sla: {
    jobId: "erp-government-case-sla-reminder",
    roles: ["case_worker"],
    href: "/e/cases",
    noun: ["case", "cases"],
    detail:
      "The hourly sweep found open cases (intake or under review) whose SLA due time has passed or falls within 24 hours. Advance them before the deadline. A case names no assignee, so every case worker is told.",
  },
  grocery_expiring_lots: {
    jobId: "erp-grocery-expiring-lots-reminder",
    roles: ["grocery_admin"],
    href: "/e/perishable-lots",
    noun: ["perishable lot", "perishable lots"],
    detail:
      "The daily sweep found received or shelved lots that expire within three days or have already expired. Mark them down, pull them, or expire them. Nothing was changed.",
  },
  retail_low_stock: {
    jobId: "erp-retail-low-stock-reminder",
    roles: ["store_manager"],
    href: "/e/items",
    noun: ["item", "items"],
    detail:
      "The hourly sweep found active items whose stock on hand, across warehouses, is below their reorder point. Reorder them. A retail product carries no stock of its own, so the sweep reads the inventory items' stock levels.",
  },
} as const);

export type PackReminderKey = keyof typeof PACK_REMINDERS;

export function isPackReminderKey(value: string): value is PackReminderKey {
  return Object.prototype.hasOwnProperty.call(PACK_REMINDERS, value);
}

/** Which records were found, independent of order: the same set on the next run is the same notice. */
export function packReminderFingerprint(
  found: readonly { readonly id: string; readonly stage: string }[],
): string {
  return sha256(
    found
      .map((f) => `${f.stage}|${f.id}`)
      .sort()
      .join("\n"),
  ).slice(0, FINGERPRINT_HEX);
}

/** One notice per role per set of records; none for an empty set. */
export function buildPackReminderDispatches(
  tenantId: string,
  key: PackReminderKey,
  found: readonly { readonly id: string; readonly stage: string }[],
  now: string,
): readonly DispatchInput[] {
  if (found.length === 0) return [];
  const fingerprint = packReminderFingerprint(found);
  return PACK_REMINDERS[key].roles.map((roleSlug) =>
    baseDispatch({
      tenantId,
      templateId: AUTOMATION_NOTICE_TEMPLATES.packReminder,
      idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.packReminder}:${key}:${roleSlug}:${fingerprint}`,
      correlationId: `${key}:${Math.min(found.length, 9_999_999).toString()}:${fingerprint}`,
      audience: { kind: "role_in_tenant", tenantId, roleSlug },
      priority: "normal",
      queuedAt: now,
    }),
  );
}

/**
 * A payslip ready to read (ADR-0606). Raised when a payroll run is paid, for each employee whose
 * payroll profile names a `meta.users` id. The notice carries a link and the pay date and nothing
 * else: no figure, no name, no run number. The payslip page applies its own access check, so a link
 * that reaches the wrong person shows nothing.
 */
export interface PayslipReadyNotice {
  readonly payslipId: string;
  /** The run's pay date, `YYYY-MM-DD`. */
  readonly payDate: string;
  /** The `meta.users` id of the employee. */
  readonly userId: string;
}

export function buildPayslipReadyDispatch(
  tenantId: string,
  notice: PayslipReadyNotice,
  now: string,
): DispatchInput {
  if (
    !RECORD_ID.test(notice.payslipId) ||
    !RUN_ID.test(notice.userId) ||
    !DAY.test(notice.payDate)
  ) {
    throw new Error("a payslip notice needs a payslip id, the employee's user id and a pay date");
  }
  return baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.payslipReady,
    idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.payslipReady}:${notice.payslipId}`,
    correlationId: `${notice.payslipId}:${notice.payDate}`,
    audience: { kind: "specific_user", userId: notice.userId },
    priority: "normal",
    queuedAt: now,
  });
}

/**
 * A phone's push token moving to another person in the same company (ADR-0633). A token is unique
 * per tenant and provider, so when someone else signs in on a phone and registers it, the row moves
 * to them and the phone stops receiving the previous holder's notices (ADR-0624). That is the right
 * outcome for a phone handed on, and the wrong one when somebody copied the token — so the previous
 * holder is told, in their own inbox, and can sign in on the phone again to take it back.
 *
 * The notice names the provider and the token's last characters, which the previous holder's own
 * device list showed them, and nothing about who took it over: the new holder's identity is theirs.
 * The ending travels hex-encoded because an FCM token may contain the correlation id's separator.
 * It is a `security_alert`, so no preference switches it off.
 */
export const DEVICE_TOKEN_MOVED_PROVIDERS = ["apns", "expo", "fcm"] as const;
const DEVICE_TOKEN_ENDING_HEX = /^(?:[0-9a-f]{2}){1,24}$/;

export interface DeviceTokenMovedNotice {
  /** The device row's id, which the move keeps. */
  readonly deviceId: string;
  readonly provider: (typeof DEVICE_TOKEN_MOVED_PROVIDERS)[number];
  /** The token's last six characters, as the device list shows them. */
  readonly tokenEnding: string;
  /** The `meta.users` id of the person the token was registered to before. */
  readonly previousUserId: string;
}

export function buildDeviceTokenMovedDispatch(
  tenantId: string,
  notice: DeviceTokenMovedNotice,
  now: string,
): DispatchInput {
  const endingHex = Buffer.from(notice.tokenEnding, "utf8").toString("hex");
  if (
    !RUN_ID.test(notice.deviceId) ||
    !RUN_ID.test(notice.previousUserId) ||
    !(DEVICE_TOKEN_MOVED_PROVIDERS as readonly string[]).includes(notice.provider) ||
    !DEVICE_TOKEN_ENDING_HEX.test(endingHex) ||
    !ISO_INSTANT.test(now)
  ) {
    throw new Error(
      "a device-moved notice needs the device id, a provider, the token's ending and the previous holder's user id",
    );
  }
  return baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.deviceTokenMoved,
    // One notice per move: the same phone moving away twice is two things to be told.
    idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.deviceTokenMoved}:${notice.deviceId}:${notice.previousUserId}:${now}`,
    correlationId: `${notice.provider}:${endingHex}`,
    audience: { kind: "specific_user", userId: notice.previousUserId },
    priority: "high",
    queuedAt: now,
    category: "security_alert",
  });
}

/** The provider's name as a person knows it, for the device-moved notice. */
export const DEVICE_TOKEN_PROVIDER_LABEL: Readonly<
  Record<(typeof DEVICE_TOKEN_MOVED_PROVIDERS)[number], string>
> = Object.freeze({ apns: "Apple (APNs)", expo: "Expo", fcm: "Firebase (FCM)" });

/** The token ending a device-moved notice carries, or null when the correlation id does not parse. */
export function deviceTokenMovedParts(correlationId: string | null): {
  readonly provider: (typeof DEVICE_TOKEN_MOVED_PROVIDERS)[number];
  readonly ending: string;
} | null {
  const fields = (correlationId ?? "").split(":");
  if (fields.length !== 2) return null;
  const [provider, endingHex] = fields as [string, string];
  if (!(DEVICE_TOKEN_MOVED_PROVIDERS as readonly string[]).includes(provider)) return null;
  if (!DEVICE_TOKEN_ENDING_HEX.test(endingHex)) return null;
  return {
    provider: provider as (typeof DEVICE_TOKEN_MOVED_PROVIDERS)[number],
    ending: Buffer.from(endingHex, "hex").toString("utf8"),
  };
}

/**
 * A batch's stored stock disagreeing with the balance its movements derive (ADR-0549). The scheduled
 * reconciliation (`erp-pharma-lot-balance-reconciliation`) finds it and never repairs it, because which
 * figure is right is a judgement: a direct database edit, a lost write, or a path that moved stock with
 * no batch. Told to the people who handle stock and quality; the correlation id is the number of
 * disagreeing (batch, warehouse) pairs and a fingerprint of them — ids, never a quantity or a lot number.
 */
export const LOT_BALANCE_DRIFT_NOTICE_ROLES = ["qualified_person", "inventory_manager"] as const;

export interface LotBalanceDrift {
  readonly lotId: string;
  readonly warehouseId: string;
  readonly stored: { readonly onHand: string; readonly allocated: string } | null;
  readonly derived: { readonly onHand: string; readonly allocated: string };
}

/** Which pairs disagree and by what, independent of order: the same drift on the next run is the same set. */
export function lotBalanceDriftFingerprint(drift: readonly LotBalanceDrift[]): string {
  const lines = drift
    .map(
      (d) =>
        `${d.lotId}|${d.warehouseId}|${d.stored?.onHand ?? "-"}/${d.stored?.allocated ?? "-"}|${d.derived.onHand}/${d.derived.allocated}`,
    )
    .sort();
  return sha256(lines.join("\n")).slice(0, FINGERPRINT_HEX);
}

/** One notice per role per set of disagreements: a drift that persists is told once, a change in it again. */
export function buildLotBalanceDriftDispatches(
  tenantId: string,
  drift: readonly LotBalanceDrift[],
  now: string,
): readonly DispatchInput[] {
  if (drift.length === 0) return [];
  const fingerprint = lotBalanceDriftFingerprint(drift);
  return LOT_BALANCE_DRIFT_NOTICE_ROLES.map((roleSlug) =>
    baseDispatch({
      tenantId,
      templateId: AUTOMATION_NOTICE_TEMPLATES.lotBalanceDrift,
      idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.lotBalanceDrift}:${roleSlug}:${fingerprint}`,
      correlationId: `${drift.length.toString()}:${fingerprint}`,
      audience: { kind: "role_in_tenant", tenantId, roleSlug },
      priority: "high",
      queuedAt: now,
    }),
  );
}

/**
 * A bank feed that stopped or refused a file (ADR-0616), or whose provider would not confirm that it
 * revoked the access after a disconnect (ADR-0631): told to the people who may connect and link a
 * feed. The correlation id is the provider, the event and the connection — never a bank name, an
 * account, a file name or an amount. A consent that ends is told once per time it ends (the stop's
 * instant discriminates), a refused statement file once per file identity, and a revocation given up
 * once per connection.
 */
export const BANK_FEED_NOTICE_EVENTS = [
  "consent_ended",
  "file_refused",
  "revocation_failed",
] as const;
export type BankFeedNoticeEvent = (typeof BANK_FEED_NOTICE_EVENTS)[number];
const BANK_FEED_PROVIDER = /^(lean|truelayer|yapily|plaid|tink|sftp)$/;
const BANK_FEED_CONNECTION_ID = /^bfc_[0-9a-f]{32}$/;
const BANK_FEED_PROVIDER_NAMES: Readonly<Record<string, string>> = Object.freeze({
  lean: "Lean",
  truelayer: "TrueLayer",
  yapily: "Yapily",
  plaid: "Plaid",
  tink: "Tink",
  sftp: "SFTP",
});

export interface BankFeedNotice {
  readonly provider: string;
  readonly event: BankFeedNoticeEvent;
  readonly connectionId: string;
  /** What makes this occurrence distinct from the last one of the same event. */
  readonly discriminator: string;
}

export function buildBankFeedDispatches(
  tenantId: string,
  notice: BankFeedNotice,
  roles: readonly string[],
  now: string,
): readonly DispatchInput[] {
  const discriminator = sha256(notice.discriminator).slice(0, FINGERPRINT_HEX);
  return roles.map((roleSlug) =>
    baseDispatch({
      tenantId,
      templateId: AUTOMATION_NOTICE_TEMPLATES.bankFeed,
      idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.bankFeed}:${roleSlug}:${notice.connectionId}:${notice.event}:${discriminator}`,
      correlationId: `${notice.provider}:${notice.event}:${notice.connectionId}`,
      audience: { kind: "role_in_tenant", tenantId, roleSlug },
      priority: "high",
      queuedAt: now,
    }),
  );
}

/**
 * A dispute (a chargeback) on a card payment the payment-gateway sync recorded (ADR-0630), told to
 * the company's finance roles. Three stages: `opened` (nothing moved in the ERP: the money is held
 * by the gateway while the merchant answers it — Adyen excepted, whose settlement report has
 * already moved it), `won` (closed in the merchant's favour; this is the notice that closes the
 * first), `lost` (the recorded payment was reversed and the invoice reads open again) and
 * `reinstated` (ADR-0639: won after it was lost — the gateway gave the money back and the reversed
 * payment was recorded again). The correlation id is the provider, the stage, the dispute's own reference and the invoice's id —
 * nothing a customer wrote, and no amount. One notice per role per dispute per stage.
 */
export const PAYMENT_DISPUTE_STAGES = ["opened", "won", "lost", "reinstated"] as const;
export type PaymentDisputeStage = (typeof PAYMENT_DISPUTE_STAGES)[number];
/** Who is told: the roles that keep the receivables (`erp-core`'s controller and accountant). */
export const PAYMENT_DISPUTE_NOTICE_ROLES = ["controller", "erp_accountant"] as const;
const PAYMENT_DISPUTE_PROVIDER = /^(stripe|adyen)$/;
const PAYMENT_DISPUTE_REF = /^[A-Za-z0-9_~]{1,140}$/;

export interface PaymentDisputeNotice {
  readonly provider: "stripe" | "adyen";
  readonly stage: PaymentDisputeStage;
  /** Stripe's dispute id, or Adyen's `<psp>~<modification>`. */
  readonly disputeRef: string;
  /** The invoice the disputed payment settled; null when the payment named none. */
  readonly invoiceId: string | null;
}

export function buildPaymentDisputeDispatches(
  tenantId: string,
  notice: PaymentDisputeNotice,
  now: string,
): readonly DispatchInput[] {
  if (
    !PAYMENT_DISPUTE_REF.test(notice.disputeRef) ||
    (notice.invoiceId !== null && !RECORD_ID.test(notice.invoiceId))
  ) {
    throw new Error("a payment dispute notice needs a dispute reference and an invoice id or none");
  }
  return PAYMENT_DISPUTE_NOTICE_ROLES.map((roleSlug) =>
    baseDispatch({
      tenantId,
      templateId: AUTOMATION_NOTICE_TEMPLATES.paymentDispute,
      idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.paymentDispute}:${roleSlug}:${notice.provider}:${notice.disputeRef}:${notice.stage}`,
      correlationId: `${notice.provider}:${notice.stage}:${notice.disputeRef}:${notice.invoiceId ?? "-"}`,
      audience: { kind: "role_in_tenant", tenantId, roleSlug },
      priority: notice.stage === "won" || notice.stage === "reinstated" ? "normal" : "high",
      queuedAt: now,
    }),
  );
}

/** The English words of a payment dispute notice, from its correlation id; null when unreadable. */
function paymentDisputeContent(
  parts: readonly string[],
): { title: string; detail: string; href: string } | null {
  if (parts.length !== 4) return null;
  const [provider, stage, disputeRef, invoiceId] = parts as [string, string, string, string];
  if (
    !PAYMENT_DISPUTE_PROVIDER.test(provider) ||
    !(PAYMENT_DISPUTE_STAGES as readonly string[]).includes(stage) ||
    !PAYMENT_DISPUTE_REF.test(disputeRef) ||
    (invoiceId !== "-" && !RECORD_ID.test(invoiceId))
  ) {
    return null;
  }
  const name = provider === "stripe" ? "Stripe" : "Adyen";
  const href = invoiceId === "-" ? "/admin/payment-gateway" : `/e/invoices/${invoiceId}`;
  if (stage === "opened") {
    return {
      title: `A card payment is disputed: answer it in ${name}`,
      detail:
        provider === "stripe"
          ? `The customer's bank opened a dispute (${disputeRef}) on a card payment this workspace recorded. Nothing was changed in the ledger: the payment still settles its invoice while the dispute is open. Answer it in the Stripe Dashboard before its deadline. If it is lost, the payment is reversed and the invoice reads open again; if it is won, you are told.`
          : `Adyen's settlement report shows a chargeback (${disputeRef}) on a card payment this workspace recorded. Adyen has already taken the money, so the payment was reversed and the invoice reads open again. Defend it in the Adyen Customer Area; if Adyen reverses the chargeback, the payment is recorded again.`,
      href,
    };
  }
  if (stage === "won") {
    return {
      title: `A card payment dispute was closed in your favour`,
      detail:
        provider === "stripe"
          ? `Stripe closed the dispute (${disputeRef}) in your favour, or the inquiry ended without a chargeback. The payment stands and nothing more is needed. Any dispute fee Stripe kept in the payment's currency was booked to bank charges; a fee in another currency is left to you.`
          : `Adyen reversed the chargeback (${disputeRef}): the money came back, and the payment was recorded again against its invoice. Nothing more is needed.`,
      href,
    };
  }
  if (stage === "reinstated") {
    return {
      title: `A lost card payment dispute was won: the payment was recorded again`,
      detail:
        provider === "stripe"
          ? `Stripe reports the dispute (${disputeRef}) won after it was lost, or gave back disputed money, and returned the funds. The payment this workspace reversed when the dispute was lost was recorded again, so the invoice reads paid. A dispute fee already booked to bank charges stays booked; if Stripe also returned it, correct that by hand.`
          : `Adyen reversed the chargeback (${disputeRef}) after a second chargeback: the money came back, and the payment was recorded again against its invoice. A fee already booked to bank charges stays booked.`,
      href,
    };
  }
  return {
    title: `A card payment dispute was lost: the payment was reversed`,
    detail: `${name} reports the dispute (${disputeRef}) lost. The recorded payment was reversed through its refund transition, so the invoice reads open again. Any dispute fee kept in the payment's currency was booked to bank charges; a fee in another currency is left to you. Decide whether to pursue the customer or write the amount off; nothing was written off.`,
    href,
  };
}

const MODULE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  erp_core: "ERP Core",
  erp_industry_pack: "Industry pack",
  crm_pharma: "Pharma CRM",
});

function bandWords(band: string): string {
  return band === "quoted" ? "a quoted plan" : `the ${band.slice(1)}-user band`;
}

/**
 * An installed marketplace pack that requires a dedicated tenant, on a deployment that is no longer
 * dedicated for its company (ADR-0601): declared `shared`, or declared `dedicated` and now holding a
 * second company. Told to the platform's administrators, because the pack was admitted under a fact
 * that has since changed and nothing uninstalls it on its own. The correlation id is the company, the
 * pack, its version and why — ids and a version, nothing the company wrote.
 */
export const PACK_TENANCY_LAPSED_STANDINGS = ["shared_declared", "disproven"] as const;
export type PackTenancyLapsedStanding = (typeof PACK_TENANCY_LAPSED_STANDINGS)[number];

export interface PackTenancyLapsedNotice {
  readonly affectedTenantId: string;
  readonly installationId: string;
  readonly packId: string;
  /** The installed version, or null for an install no installer completed (it records none). */
  readonly version: string | null;
  /** When the pack was installed or requested; a reinstall is a new install and is told again. */
  readonly installedAt: string | null;
  readonly standing: PackTenancyLapsedStanding;
}

/**
 * One notice per (recipient role, install), dispatched into the tenant where the role's holders are.
 * The ledger's `(tenant_id, idempotency_key)` makes a second revisit of the same install a no-op.
 */
export function buildPackTenancyLapsedDispatch(
  recipient: { readonly tenantId: string; readonly roleSlug: string },
  notice: PackTenancyLapsedNotice,
  now: string,
): DispatchInput {
  const template = AUTOMATION_NOTICE_TEMPLATES.packTenancyLapsed;
  return baseDispatch({
    tenantId: recipient.tenantId,
    templateId: template,
    idempotencyKey: `${template}:${recipient.roleSlug}:${notice.affectedTenantId}:${notice.installationId}:${notice.installedAt ?? "-"}`,
    correlationId: `${notice.affectedTenantId}:${notice.packId}:${notice.version ?? UNRECORDED_PACK_VERSION}:${notice.standing}`,
    audience: {
      kind: "role_in_tenant",
      tenantId: recipient.tenantId,
      roleSlug: recipient.roleSlug,
    },
    priority: "high",
    queuedAt: now,
  });
}

/** The version field of a correlation id for an install that records no version. */
const UNRECORDED_PACK_VERSION = "-";
const PACK_ID = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){1,3}$/;
const PACK_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * A scheduled saved report's result for one person (ADR-0582). The correlation id carries the report,
 * the delivery and whether its result was kept — ids and a state, never the report's name, which is
 * free text a person typed. The inbox links to the report page, which opens the delivery only for its
 * recipient and only while they may still read the report.
 */
export const REPORT_DELIVERY_NOTICE_STATES = ["delivered", "too_large"] as const;
export type ReportDeliveryNoticeState = (typeof REPORT_DELIVERY_NOTICE_STATES)[number];

export function buildReportDeliveredDispatch(
  tenantId: string,
  notice: {
    readonly reportId: string;
    readonly deliveryId: string;
    readonly recipientId: string;
    readonly state: ReportDeliveryNoticeState;
  },
  now: string,
): DispatchInput {
  if (
    !RUN_ID.test(notice.reportId) ||
    !RUN_ID.test(notice.deliveryId) ||
    !RUN_ID.test(notice.recipientId)
  ) {
    throw new Error(
      "a report delivery notice needs the report's, the delivery's and the recipient's ids",
    );
  }
  return baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.reportDelivered,
    idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.reportDelivered}:${notice.deliveryId}`,
    correlationId: `${notice.reportId}:${notice.deliveryId}:${notice.state}`,
    audience: { kind: "specific_user", userId: notice.recipientId },
    priority: "normal",
    queuedAt: now,
  });
}

const DECLARED_REPORT_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** A schedule's slot in a notice: `YYYYMMDDTHHMMZ`, which holds no `:`. */
const SLOT = /^\d{8}T\d{4}Z$/;
const ROWS = /^(0|[1-9][0-9]{0,6})$/;

/** A slot instant as a notice carries it. */
export function declaredReportSlotText(slot: Date): string {
  const iso = slot.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}Z`;
}

/**
 * What a declared report's notice says the delivery holds (ADR-0628). A count of rows means something
 * only for a detail report; a grouped report has groups, and a report of totals — a KPI among them —
 * has one summary however many records it sums, so it is told as a summary rather than "1 row".
 * `empty` is the one state that says no record matched, which is also what `suppressIfEmpty` reads.
 */
export const DECLARED_REPORT_NOTICE_KINDS = [
  "rows",
  "groups",
  "summary",
  "empty",
  "too_large",
] as const;
export type DeclaredReportNoticeKind = (typeof DECLARED_REPORT_NOTICE_KINDS)[number];

/** The notice kind for a run: its mode and how many rows (or groups) it had. */
export function declaredReportNoticeKind(
  mode: string,
  rowsTotal: number,
  tooLarge: boolean,
): DeclaredReportNoticeKind {
  if (tooLarge) return "too_large";
  if (rowsTotal === 0) return "empty";
  if (mode === "totals") return "summary";
  if (mode === "grouped") return "groups";
  return "rows";
}

/**
 * A declared report's scheduled run (ADR-0620, ADR-0628), told to one recipient: the report ran as
 * them at the slot and its result was kept for them, and what it holds — rows, groups, a summary, or
 * nothing matched. The rows themselves are never in the notice; it links to the stored delivery, which
 * opens only for its recipient and only while they may still read every column it shows. Once per
 * recipient per report per slot, so replicas and restarts record one notice.
 */
export function buildDeclaredReportReadyDispatch(
  tenantId: string,
  notice: {
    readonly reportId: string;
    readonly slot: Date;
    readonly recipientId: string;
    readonly deliveryId: string;
    readonly kind: DeclaredReportNoticeKind;
    readonly rowsTotal: number;
  },
  now: string,
): DispatchInput {
  if (
    !DECLARED_REPORT_ID.test(notice.reportId) ||
    !RUN_ID.test(notice.recipientId) ||
    !RUN_ID.test(notice.deliveryId)
  ) {
    throw new Error(
      "a declared report notice needs an addressable report id, a delivery's id and a person's id",
    );
  }
  const slot = declaredReportSlotText(notice.slot);
  const count =
    notice.kind === "rows" || notice.kind === "groups"
      ? Math.max(0, Math.min(9_999_999, Math.trunc(notice.rowsTotal))).toString()
      : "-";
  return baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.declaredReportReady,
    idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.declaredReportReady}:${notice.recipientId}:${notice.reportId}:${slot}`,
    correlationId: `${notice.reportId}:${slot}:${notice.deliveryId}:${notice.kind}:${count}`,
    audience: { kind: "specific_user", userId: notice.recipientId },
    priority: "normal",
    queuedAt: now,
  });
}

/** A declared report notice's parts, from either the current five-part or the earlier three-part id. */
export function declaredReportNoticeParts(correlationId: string): {
  readonly reportId: string;
  readonly slot: string;
  readonly deliveryId: string | null;
  readonly kind: DeclaredReportNoticeKind | null;
  readonly count: string | null;
} | null {
  const parts = correlationId.split(":");
  if (parts.length === 3) {
    // ADR-0620's form: a row count and no stored delivery.
    const [reportId, slot, rows] = parts as [string, string, string];
    if (!DECLARED_REPORT_ID.test(reportId) || !SLOT.test(slot) || !ROWS.test(rows)) return null;
    return { reportId, slot, deliveryId: null, kind: null, count: rows };
  }
  if (parts.length !== 5) return null;
  const [reportId, slot, deliveryId, kind, count] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  if (
    !DECLARED_REPORT_ID.test(reportId) ||
    !SLOT.test(slot) ||
    !RUN_ID.test(deliveryId) ||
    !(DECLARED_REPORT_NOTICE_KINDS as readonly string[]).includes(kind) ||
    !(count === "-" || ROWS.test(count))
  ) {
    return null;
  }
  return {
    reportId,
    slot,
    deliveryId,
    kind: kind as DeclaredReportNoticeKind,
    count: count === "-" ? null : count,
  };
}

/** A notice's slot as a reader sees it. */
export function declaredReportSlotWhen(slot: string): string {
  return `${slot.slice(0, 4)}-${slot.slice(4, 6)}-${slot.slice(6, 8)} ${slot.slice(9, 11)}:${slot.slice(11, 13)} UTC`;
}

/** A scheduled run its owner's authority did not carry, or that failed: told to the owner only. */
export function buildReportRunRefusedDispatch(
  tenantId: string,
  notice: {
    readonly reportId: string;
    readonly runId: string;
    readonly ownerId: string;
    readonly code: string;
  },
  now: string,
): DispatchInput {
  if (!RUN_ID.test(notice.reportId) || !RUN_ID.test(notice.runId) || !RUN_ID.test(notice.ownerId)) {
    throw new Error("a report run notice needs the report's, the run's and the owner's ids");
  }
  return baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.reportRunRefused,
    idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.reportRunRefused}:${notice.runId}`,
    correlationId: `${notice.reportId}:${notice.runId}:${displayableFailureCode(notice.code)}`,
    audience: { kind: "specific_user", userId: notice.ownerId },
    priority: "high",
    queuedAt: now,
  });
}

/**
 * A data subject's access request whose Article 12(3) deadline is close or has passed (ADR-0600), told
 * to each person holding a role granted by `--subject-access-role`. Once per person per request per
 * standing per deadline: the deadline is in the key, so an extension that moves it makes the next
 * `approaching` a new notice, while the hourly sweep finding the same standing again records nothing.
 * The correlation id carries the standing, the request id and the deadline's day on the controller's
 * calendar — never the subject, whose identifier the platform does not hold.
 */
export const SUBJECT_ACCESS_DEADLINE_STAGES = ["approaching", "breached"] as const;
export type SubjectAccessDeadlineStage = (typeof SUBJECT_ACCESS_DEADLINE_STAGES)[number];
const SUBJECT_ACCESS_REQUEST_ID = /^sar_[a-z0-9]{8,40}$/;

export interface SubjectAccessDeadlineNotice {
  readonly stage: SubjectAccessDeadlineStage;
  readonly requestId: string;
  /** The deadline in force, as stored. */
  readonly deadlineAt: string;
  /** The zone the deadline was counted in, or null for UTC. */
  readonly deadlineTimeZone: string | null;
  readonly userId: string;
}

export function buildSubjectAccessDeadlineDispatch(
  tenantId: string,
  notice: SubjectAccessDeadlineNotice,
  now: string,
): DispatchInput {
  if (
    !SUBJECT_ACCESS_REQUEST_ID.test(notice.requestId) ||
    !RUN_ID.test(notice.userId) ||
    !ISO_INSTANT.test(notice.deadlineAt)
  ) {
    throw new Error(
      "a subject-access deadline notice needs a sar_ request id, a user id and an ISO deadline",
    );
  }
  const dueOn = formatCalendarDay(localDayOf(notice.deadlineAt, notice.deadlineTimeZone ?? "UTC"));
  return baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.subjectAccessDeadline,
    idempotencyKey: `${AUTOMATION_NOTICE_TEMPLATES.subjectAccessDeadline}:${notice.userId}:${notice.requestId}:${notice.stage}:${notice.deadlineAt}`,
    correlationId: `${notice.stage}:${notice.requestId}:${dueOn}`,
    audience: { kind: "specific_user", userId: notice.userId },
    priority: notice.stage === "breached" ? "high" : "normal",
    queuedAt: now,
  });
}

/**
 * Records a person's erasure kept under an obligation with no fixed end — pharmacovigilance records,
 * kept for as long as the medicine is authorised — whose review date has come (ADR-0629). Told to the
 * pharmacovigilance officers and to the company's administrators, once per set of reviews: the
 * fingerprint is over the schedule rows and their review dates, so the next year's review of the same
 * records is a new notice. The correlation id is a count and that fingerprint — never an entity, a
 * record id or a person.
 */
export function erasureReviewFingerprint(
  reviews: readonly { readonly scheduleId: string; readonly dueAt: string }[],
): string {
  const lines = reviews.map((r) => `${r.scheduleId}|${r.dueAt}`).sort();
  return sha256(lines.join("\n")).slice(0, FINGERPRINT_HEX);
}

export function buildErasureReviewDispatches(
  tenantId: string,
  reviews: readonly { readonly scheduleId: string; readonly dueAt: string }[],
  now: string,
): readonly DispatchInput[] {
  if (reviews.length === 0) return [];
  const fingerprint = erasureReviewFingerprint(reviews);
  const correlationId = `${reviews.length.toString()}:${fingerprint}`;
  const key = (audience: string): string =>
    `${AUTOMATION_NOTICE_TEMPLATES.erasureReview}:${audience}:${fingerprint}`;
  return [
    baseDispatch({
      tenantId,
      templateId: AUTOMATION_NOTICE_TEMPLATES.erasureReview,
      idempotencyKey: key("officers"),
      correlationId,
      audience: { kind: "role_in_tenant", tenantId, roleSlug: PV_NOTICE_ROLE },
      priority: "normal",
      queuedAt: now,
    }),
    baseDispatch({
      tenantId,
      templateId: AUTOMATION_NOTICE_TEMPLATES.erasureReview,
      idempotencyKey: key("admins"),
      correlationId,
      audience: { kind: "tenant_admins", tenantId },
      priority: "normal",
      queuedAt: now,
    }),
  ];
}

/**
 * A payroll profile whose linked sign-in no longer links it to the employee (ADR-0645): the employee's
 * own payslip read is then refused `payroll_user_link_stale`, and payroll staff are told so they can
 * repair the link before the employee meets the refusal. Told to the payroll officers and to the
 * company's administrators — **one notice per person** (ADR-0654), to the union of the two sets, so a
 * person holding both roles is told once. The first notice for a stale link is keyed on the person,
 * the profile and a fingerprint of the sign-in and when the profile and the employee were last
 * changed, so the hourly scan over a link that stays stale raises nothing new, and a link repaired
 * (by changing either record) and broken again is a new notice. While it stays stale, the person is
 * reminded every {@link PAYROLL_LINK_STALE_REMINDER_EVERY_MS}, counted from when their first notice
 * was recorded. The correlation id is the profile id, why the link is stale and, on a reminder, how
 * many days it has been — never an address, a name or the sign-in's email.
 */
export const PAYROLL_LINK_STALE_NOTICE_ROLE = "payroll_officer";
/** How often each tenant's payroll sign-in links are checked (ADR-0645). */
export const PAYROLL_LINK_SCAN_EVERY_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * The reminder interval a deployment may choose with `--payroll-link-reminder-days` (ADR-0661), in
 * whole days: at least one (an hourly scan reminding every hour would be noise) and at most a year.
 */
export const PAYROLL_LINK_REMINDER_DAYS = { min: 1, max: 365, default: 7 } as const;
/**
 * How long after a person's first notice about a stale link they are reminded, and again each time
 * this much more passes while the link stays stale and unedited (ADR-0654), when the deployment does
 * not choose with `--payroll-link-reminder-days` (ADR-0661).
 */
export const PAYROLL_LINK_STALE_REMINDER_EVERY_MS = PAYROLL_LINK_REMINDER_DAYS.default * DAY_MS;

/** A reminder interval in days, as the scheduler takes it. */
export function payrollLinkReminderEveryMs(days: number): number {
  if (
    !Number.isInteger(days) ||
    days < PAYROLL_LINK_REMINDER_DAYS.min ||
    days > PAYROLL_LINK_REMINDER_DAYS.max
  ) {
    throw new RangeError(
      `a payroll sign-in link reminder interval is a whole number of days from ${PAYROLL_LINK_REMINDER_DAYS.min.toString()} to ${PAYROLL_LINK_REMINDER_DAYS.max.toString()}`,
    );
  }
  return days * DAY_MS;
}

/**
 * The `[automation]` boot line's clause for the stale-link scan (ADR-0661): who is told, and the
 * reminder interval with where it came from, so a deployment can see which it is running.
 */
export function formatPayrollLinkReminderLine(days: number, chosen: boolean): string {
  return (
    `payroll sign-in links are checked hourly; a stale one notifies each holder of ` +
    `${PAYROLL_LINK_STALE_NOTICE_ROLE} or an administrator role once, and reminds them every ` +
    `${days.toString()} day(s) while it stays stale and unedited` +
    (chosen
      ? " (--payroll-link-reminder-days)"
      : " (the default; --payroll-link-reminder-days sets it)") +
    " (ADR-0645, ADR-0654, ADR-0661)"
  );
}
/** The largest reminder day count a notice carries: ten years of weekly reminders. */
const PAYROLL_LINK_STALE_MAX_DAYS = 3660;
export const PAYROLL_LINK_STALE_STANDINGS = [
  "sign_in_missing",
  "membership_inactive",
  "email_mismatch",
] as const;
export type PayrollLinkStaleStanding = (typeof PAYROLL_LINK_STALE_STANDINGS)[number];

export interface PayrollLinkStaleNotice {
  readonly profileId: string;
  readonly userId: string;
  readonly standing: PayrollLinkStaleStanding;
  readonly profileUpdatedAt: string | null;
  readonly employeeUpdatedAt: string | null;
}

/** Which stale link a notice is about: the same link, unchanged on both records, is the same notice. */
export function payrollLinkStaleFingerprint(notice: PayrollLinkStaleNotice): string {
  return sha256(
    [
      notice.profileId,
      notice.userId.toLowerCase(),
      notice.profileUpdatedAt ?? "-",
      notice.employeeUpdatedAt ?? "-",
    ].join("|"),
  ).slice(0, FINGERPRINT_HEX);
}

function assertPayrollLinkNotice(notice: PayrollLinkStaleNotice): void {
  if (
    !RECORD_ID.test(notice.profileId) ||
    !(PAYROLL_LINK_STALE_STANDINGS as readonly string[]).includes(notice.standing)
  ) {
    throw new Error("a stale payroll link notice needs a profile id and why the link is stale");
  }
}

/**
 * The ledger keys of one stale link's notices (ADR-0654). `legacy` are the two per-audience keys
 * ADR-0645 recorded before notices went to people: a link told under one of those before an upgrade
 * is told already, and its reminders count from then, so the upgrade does not tell it twice.
 */
export function payrollLinkStaleKeys(notice: PayrollLinkStaleNotice): {
  readonly legacy: readonly string[];
  readonly first: (userId: string) => string;
  readonly reminder: (userId: string, n: number) => string;
} {
  assertPayrollLinkNotice(notice);
  const template = AUTOMATION_NOTICE_TEMPLATES.payrollLinkStale;
  const fingerprint = payrollLinkStaleFingerprint(notice);
  const first = (userId: string): string =>
    `${template}:user:${userId.toLowerCase()}:${notice.profileId}:${fingerprint}`;
  return {
    legacy: [
      `${template}:officers:${notice.profileId}:${fingerprint}`,
      `${template}:admins:${notice.profileId}:${fingerprint}`,
    ],
    first,
    reminder: (userId, n) => `${first(userId)}:reminder:${n.toString()}`,
  };
}

/**
 * One person's notice about a stale link: the first (`reminder` null) or the `n`th reminder, which
 * says the link has been stale at least `days` days. The audience is the person.
 */
export function buildPayrollLinkStaleDispatch(
  tenantId: string,
  userId: string,
  notice: PayrollLinkStaleNotice,
  now: string,
  reminder: { readonly n: number; readonly days: number } | null = null,
): DispatchInput {
  const keys = payrollLinkStaleKeys(notice);
  if (!RUN_ID.test(userId)) throw new Error("a stale payroll link notice is told to a person");
  if (
    reminder !== null &&
    (!Number.isInteger(reminder.n) ||
      reminder.n < 1 ||
      !Number.isInteger(reminder.days) ||
      reminder.days < 1 ||
      reminder.days > PAYROLL_LINK_STALE_MAX_DAYS)
  ) {
    throw new Error("a stale payroll link reminder needs a whole number of days");
  }
  return baseDispatch({
    tenantId,
    templateId: AUTOMATION_NOTICE_TEMPLATES.payrollLinkStale,
    idempotencyKey: reminder === null ? keys.first(userId) : keys.reminder(userId, reminder.n),
    correlationId:
      reminder === null
        ? `${notice.profileId}:${notice.standing}`
        : `${notice.profileId}:${notice.standing}:${reminder.days.toString()}`,
    audience: { kind: "specific_user", userId },
    priority: "normal",
    queuedAt: now,
  });
}

/**
 * Which reminder is due for a person first told at `firstToldAt`, counted in whole intervals; null
 * before the first interval has passed. Derived from the stored instant alone, so every replica
 * counts the same reminder, and a gap (the server down for three weeks) sends one reminder, not three.
 */
export function payrollLinkStaleReminderDue(
  firstToldAt: string,
  now: Date,
  everyMs: number = PAYROLL_LINK_STALE_REMINDER_EVERY_MS,
): { readonly n: number; readonly days: number } | null {
  const told = Date.parse(firstToldAt);
  if (!Number.isFinite(told) || everyMs <= 0) return null;
  const n = Math.floor((now.getTime() - told) / everyMs);
  if (n < 1) return null;
  const days = Math.min(Math.floor((n * everyMs) / DAY_MS), PAYROLL_LINK_STALE_MAX_DAYS);
  if (days < 1) return null;
  return { n, days };
}

/** A reminder's day count as a notice carries it: a whole number of days, 1 to ten years. */
export function payrollLinkStaleDays(text: string): number | null {
  if (!/^[1-9][0-9]{0,3}$/.test(text)) return null;
  const days = Number(text);
  return days <= PAYROLL_LINK_STALE_MAX_DAYS ? days : null;
}

/** Why the link no longer holds, as payroll staff are told it: what changed, never what it now is. */
export const PAYROLL_LINK_STALE_REASONS: Readonly<Record<PayrollLinkStaleStanding, string>> = {
  sign_in_missing: "the sign-in it names no longer exists",
  membership_inactive: "the sign-in it names is no longer an active member of this company",
  email_mismatch:
    "the sign-in's email is no longer the employee's work or personal email (the sign-in or the employee was renamed)",
};

/** What the owner is told about each way a scheduled run can stop; any other code is a plan refusal. */
export const REPORT_RUN_REFUSAL_SENTENCES: Readonly<Record<string, string>> = Object.freeze({
  report_owner_not_active:
    "Your scheduled report did not run because your account is not active. Nothing was sent to anyone.",
  report_owner_not_member:
    "Your scheduled report did not run because you no longer have an active membership in this company. Nothing was sent to anyone.",
  report_entity_not_listable:
    "Your scheduled report did not run because your roles no longer let you list the records it reports on. Nothing was sent to anyone.",
  report_gateway_unavailable:
    "Your scheduled report did not run because the server could not serve this company's system at the time. It runs again at its next scheduled time.",
  report_run_failed:
    "Your scheduled report did not run because of an error on the server's side. It runs again at its next scheduled time.",
});

// ── What a reader is shown ────────────────────────────────────────────────────────────────────────

export interface AutomationNoticeContent {
  readonly title: string;
  readonly detail: string;
  /** Where the remedy is, or null when it is not on a page. */
  readonly href: string | null;
}

/**
 * What to do about each refusal the served jobs can report. A code not listed gets the generic
 * sentence, which names the run so an operator can find it: saying less beats inventing a remedy
 * (ADR-0334). Each entry says whether the work will be retried, because a reader who fixes the
 * setting will otherwise wait for a retry that never comes.
 */
export const JOB_FAILURE_REMEDIES: Readonly<
  Record<string, { readonly detail: string; readonly href: string | null }>
> = Object.freeze({
  payment_terms_unconfigured: {
    detail:
      "A fulfilled sales order was not invoiced because no default payment terms are set, and an invoice needs a due date. Set them under Settings → Finance. This order will not be retried: raise its invoice by hand.",
    href: "/admin/settings",
  },
  nothing_fulfilled: {
    detail:
      "A sales order was marked fulfilled with no delivered quantity on any line, so there was nothing to invoice. Record what was delivered through a shipment, or raise the invoice by hand.",
    href: null,
  },
  partial_fulfilment_tax_unallocable: {
    detail:
      "A partly fulfilled sales order carries an order-level tax that cannot be split across the delivered lines, so no invoice was raised. Raise it by hand.",
    href: null,
  },
  depreciation_accounts_unconfigured: {
    detail:
      "Depreciation was not posted because the depreciation expense and accumulated depreciation account settings do not name real accounts. Set them under Settings → Finance; the next monthly run posts the missed month.",
    href: "/admin/settings",
  },
  no_completed_quantity: {
    detail:
      "A work order was completed with no completed quantity recorded, so no stock was moved. Record the quantity and move the stock by hand.",
    href: null,
  },
  work_order_has_no_warehouse: {
    detail:
      "A completed work order names no warehouse, so no stock was moved. Set its warehouse and move the stock by hand.",
    href: null,
  },
  work_order_has_no_bom: {
    detail:
      "A completed work order names no bill of materials, so no components were consumed. Set it and move the stock by hand.",
    href: null,
  },
  bom_unusable: {
    detail:
      "A completed work order's bill of materials is missing or has no output quantity, so no stock was moved. Fix the bill of materials and move the stock by hand.",
    href: null,
  },
  writes_refused: {
    detail:
      "The job did part of its work and some records refused a write. What was written stays written, and the run is not retried. The run's record in meta.job_runs names each refused record and its reason.",
    href: null,
  },
  writes_failed: {
    detail:
      "The job did part of its work and some writes failed on the server's side; it was retried and gave up. What was written stays written. The run's record in meta.job_runs names each failed record.",
    href: null,
  },
  einvoice_reporting_overdue: {
    detail:
      "A simplified e-invoice is still unreported to ZATCA past the 24-hour window, usually because ZATCA could not be reached or the unit's credentials were refused. The job keeps submitting it; check the unit and the invoice's e-invoice panel.",
    href: null,
  },
  payment_gateway_refused: {
    detail:
      "Stripe charges were not recorded because Stripe refused this company's restricted key: it was revoked, or it lacks read access to charges. Connect a working key with operate-server payment-gateway connect; the next run picks up from where the last one stopped.",
    href: null,
  },
  payment_gateway_unavailable: {
    detail:
      "Stripe charges were not recorded because Stripe could not be reached or was busy. Nothing is lost: the next run reads from where the last one stopped.",
    href: null,
  },
  payment_gateway_key_unopenable: {
    detail:
      "Stripe charges were not recorded because the stored key cannot be opened with this server's PAYMENT_GATEWAY_SECRET, usually because the secret was changed. Connect the key again with operate-server payment-gateway connect.",
    href: null,
  },
  carrier_refused: {
    detail:
      "Shipment tracking was not updated because the carrier refused the deployment's API key. The operator must replace DHL_API_KEY; shipments are asked again on the next run after that.",
    href: null,
  },
  carrier_unavailable: {
    detail:
      "Shipment tracking was not updated because the carrier could not be reached or its daily quota was spent. What was already written stays written, and the next run asks again.",
    href: null,
  },
  tenant_not_writable: {
    detail:
      "The job did not run because this workspace is suspended, archived or being deleted, and nothing may write to it.",
    href: null,
  },
});

/**
 * Turns a notice's template and correlation id into what the inbox shows, or null when the id does
 * not parse — a notice this build cannot read is shown by its template name rather than guessed at.
 */
export function automationNoticeContent(
  templateId: string,
  correlationId: string | null,
  jobName: (jobId: string) => string | null,
): AutomationNoticeContent | null {
  if (correlationId === null) return null;
  const parts = correlationId.split(":");
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.paymentDispute)
    return paymentDisputeContent(parts);
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.jobFailed) {
    if (parts.length !== 3) return null;
    const [jobId, code, runId] = parts as [string, string, string];
    if (!JOB_ID.test(jobId) || !CODE.test(code) || !RUN_ID.test(runId)) return null;
    const name = jobName(jobId) ?? jobId;
    const remedy = JOB_FAILURE_REMEDIES[code];
    return {
      title: `Background job failed: ${name}`,
      detail:
        remedy?.detail ??
        `The run stopped with "${code}". Its record in meta.job_runs (run ${runId}) says what happened.`,
      href: remedy?.href ?? null,
    };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.einvoiceRejected) {
    if (parts.length !== 2) return null;
    const [documentId, sourceId] = parts as [string, string];
    if (!EINVOICE_DOCUMENT_ID.test(documentId) || !RECORD_ID.test(sourceId)) return null;
    return {
      title: "E-invoice rejected by the tax authority",
      detail:
        "The tax authority rejected an e-invoice. Open the invoice to read its messages; correct the invoice and issue it again, or, if it was already sent, issue a credit note and a new invoice.",
      href: `/e/invoices/${sourceId}`,
    };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.pvDeadline) {
    if (parts.length !== 5) return null;
    const [stage, subject, subjectId, caseId, dueOn] = parts as [
      string,
      string,
      string,
      string,
      string,
    ];
    if (
      !(PV_DEADLINE_STAGES as readonly string[]).includes(stage) ||
      !(PV_DEADLINE_SUBJECTS as readonly string[]).includes(subject) ||
      !RECORD_ID.test(subjectId) ||
      !RECORD_ID.test(caseId) ||
      !DAY.test(dueOn)
    ) {
      return null;
    }
    const href = `/pharmacovigilance?case=${encodeURIComponent(caseId)}`;
    if (subject === "case") {
      return stage === "overdue"
        ? {
            title: "Safety case past its reporting deadline with no submission planned",
            detail: `A safety case was due to be reported by ${dueOn} and has no submission planned. Plan and record its submission; a late report is still accepted with the reason it was late.`,
            href,
          }
        : {
            title: "Safety case due for reporting with no submission planned",
            detail: `A safety case must be reported by ${dueOn} and has no submission planned yet. Triage it and plan its submission to the authority or the marketing authorisation holder.`,
            href,
          };
    }
    return stage === "overdue"
      ? {
          title: "Safety report submission is late",
          detail: `A planned safety report submission was due by ${dueOn} and is not recorded as submitted. Submit it and record it with the reason it was late.`,
          href,
        }
      : {
          title: "Safety report submission due soon",
          detail: `A planned safety report submission is due by ${dueOn}. A second person must review the case before it is submitted.`,
          href,
        };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.activityDue) {
    if (parts.length !== 3) return null;
    const [stage, activityId, dueOn] = parts as [string, string, string];
    if (
      !(ACTIVITY_DUE_STAGES as readonly string[]).includes(stage) ||
      !RECORD_ID.test(activityId) ||
      !DAY.test(dueOn)
    ) {
      return null;
    }
    const href = `/e/activities/${activityId}`;
    return stage === "overdue"
      ? {
          title: "Activity overdue",
          detail: `An activity you own was due on ${dueOn} and is still open. Complete it, reschedule it or cancel it.`,
          href,
        }
      : {
          title: "Activity due today",
          detail: `An activity you own is due today (${dueOn}). Open it to log the outcome when it is done.`,
          href,
        };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.deviceTokenMoved) {
    const moved = deviceTokenMovedParts(correlationId);
    if (moved === null) return null;
    return {
      title: "A phone stopped receiving your notifications",
      detail:
        `A phone registered to you for notifications through ${DEVICE_TOKEN_PROVIDER_LABEL[moved.provider]} ` +
        `(token ending ${moved.ending}) was registered by another person in this company, so it now ` +
        "receives their notifications instead of yours. If someone else now uses that phone, nothing " +
        "needs doing. If it is still your phone, sign in on it again to take it back, and tell your " +
        "administrator.",
      href: "/account",
    };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.payrollLinkStale) {
    if (parts.length !== 2 && parts.length !== 3) return null;
    const [profileId, standing, daysText] = parts as [string, string, string | undefined];
    if (
      !RECORD_ID.test(profileId) ||
      !(PAYROLL_LINK_STALE_STANDINGS as readonly string[]).includes(standing)
    ) {
      return null;
    }
    const reason = PAYROLL_LINK_STALE_REASONS[standing as PayrollLinkStaleStanding];
    const repair =
      " Until the link is repaired the employee cannot read their payslips as their own. Update the employee's email, or the profile's sign-in. The stale sign-in links report on the payroll page lists every one.";
    if (daysText !== undefined) {
      const days = payrollLinkStaleDays(daysText);
      if (days === null) return null;
      return {
        title: "Reminder: an employee's payroll sign-in link is still stale",
        detail:
          `A payroll profile has been linked to a stale sign-in for at least ${days.toString()} days: ${reason}.` +
          repair,
        href: `/e/payroll-profiles/${profileId}`,
      };
    }
    return {
      title: "An employee's payroll sign-in link has gone stale",
      detail: `A payroll profile is linked to a sign-in, but ${reason}.` + repair,
      href: `/e/payroll-profiles/${profileId}`,
    };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.payslipReady) {
    if (parts.length !== 2) return null;
    const [payslipId, payDate] = parts as [string, string];
    if (!RECORD_ID.test(payslipId) || !DAY.test(payDate)) return null;
    return {
      title: "Your payslip is ready",
      detail: `Your payslip for the pay date ${payDate} is ready. Open it to read and print it.`,
      href: `/payroll/payslips/${payslipId}`,
    };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.reportDelivered) {
    if (parts.length !== 3) return null;
    const [reportId, deliveryId, state] = parts as [string, string, string];
    if (
      !RUN_ID.test(reportId) ||
      !RUN_ID.test(deliveryId) ||
      !(REPORT_DELIVERY_NOTICE_STATES as readonly string[]).includes(state)
    ) {
      return null;
    }
    const href = `/reports/builder/${reportId}?delivery=${deliveryId}`;
    return state === "too_large"
      ? {
          title: "A scheduled report ran, and its result is too large to keep",
          detail:
            "A saved report you receive on a schedule ran, and its result was larger than a delivery keeps. Open the report to run it yourself.",
          href,
        }
      : {
          title: "A scheduled report is ready",
          detail:
            "A saved report you receive on a schedule has run. Open it to see the result as your own access allowed when it ran; it is kept for a limited time.",
          href,
        };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.declaredReportReady) {
    const n = declaredReportNoticeParts(correlationId);
    if (n === null) return null;
    const when = declaredReportSlotWhen(n.slot);
    const href =
      n.deliveryId === null
        ? `/reports/builder/declared/${n.reportId}`
        : `/reports/builder/declared/${n.reportId}?delivery=${n.deliveryId}`;
    const holds: Readonly<Record<DeclaredReportNoticeKind, string>> = {
      rows: `${n.count ?? "0"} row(s) you may see`,
      groups: `${n.count ?? "0"} group(s) you may see`,
      summary: "a summary of the records you may see",
      empty: "no record you may see matched it",
      too_large: "a result larger than a delivery keeps",
    };
    if (n.kind === null) {
      return {
        title: "A scheduled report is ready",
        detail: `A report your company's system declares ran on its schedule (${when}) as you, with ${n.count ?? "0"} row(s) you may see. Open it to run it again as you now.`,
        href,
      };
    }
    return {
      title: "A scheduled report is ready",
      detail:
        `A report your company's system declares ran on its schedule (${when}) as you: ${holds[n.kind]}. ` +
        (n.kind === "too_large"
          ? "Open the report to run it yourself."
          : "Open it to see the result as your own access allowed when it ran; it is kept for a limited time."),
      href,
    };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.reportRunRefused) {
    if (parts.length !== 3) return null;
    const [reportId, runId, code] = parts as [string, string, string];
    if (!RUN_ID.test(reportId) || !RUN_ID.test(runId) || !CODE.test(code)) return null;
    return {
      title: "Your scheduled report did not run",
      detail:
        REPORT_RUN_REFUSAL_SENTENCES[code] ??
        `Your scheduled report did not run because it no longer runs for you ("${code}"). Open it to see why and edit it. Nothing was sent to anyone.`,
      href: `/reports/builder/${reportId}`,
    };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.packTenancyLapsed) {
    if (parts.length !== 4) return null;
    const [tenantId, packId, version, standing] = parts as [string, string, string, string];
    if (
      !RUN_ID.test(tenantId) ||
      !PACK_ID.test(packId) ||
      (version !== UNRECORDED_PACK_VERSION && !PACK_VERSION.test(version)) ||
      !(PACK_TENANCY_LAPSED_STANDINGS as readonly string[]).includes(standing)
    ) {
      return null;
    }
    const why =
      standing === "disproven"
        ? "This deployment is declared dedicated (--marketplace-tenancy dedicated) and now holds another company"
        : "This deployment is now declared shared (--marketplace-tenancy shared)";
    return {
      title: `An installed pack needs a dedicated deployment: ${packId}`,
      detail:
        `Company ${tenantId} has ${version === UNRECORDED_PACK_VERSION ? packId : `${packId} ${version}`} installed, and the pack requires a dedicated tenant. ${why}, so the pack would not be admitted today.` +
        " Nothing was uninstalled. Decide whether it may stay; a pack administrator of that company can uninstall it.",
      href: `/platform/${tenantId}`,
    };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.packReminder) {
    if (parts.length !== 3) return null;
    const [key, count, fingerprint] = parts as [string, string, string];
    if (!isPackReminderKey(key) || !COUNT.test(count) || !FINGERPRINT.test(fingerprint))
      return null;
    const reminder = PACK_REMINDERS[key];
    const n = Number(count);
    return {
      title: `${n.toString()} ${n === 1 ? reminder.noun[0] : reminder.noun[1]} to act on`,
      detail: reminder.detail,
      href: reminder.href,
    };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.erasureReview) {
    if (parts.length !== 2) return null;
    const [count, fingerprint] = parts as [string, string];
    if (!COUNT.test(count) || !FINGERPRINT.test(fingerprint)) return null;
    const n = Number(count);
    const records = `${n.toString()} ${n === 1 ? "record" : "records"}`;
    return {
      title: `Kept records due for review: ${records}`,
      detail:
        `${capitalised(records)} kept after a person's erasure under an obligation with no fixed end (pharmacovigilance records) ${n === 1 ? "is" : "are"} due for review.` +
        " Check whether the obligation still applies — the medicine is still authorised, or a case is still open. If it does, nothing needs doing and the next review is in a year; if it no longer does, delete the record. The erasure schedule on the subject access page lists them.",
      href: "/admin/subject-access",
    };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.subjectAccessDeadline) {
    if (parts.length !== 3) return null;
    const [stage, requestId, dueOn] = parts as [string, string, string];
    if (
      !(SUBJECT_ACCESS_DEADLINE_STAGES as readonly string[]).includes(stage) ||
      !SUBJECT_ACCESS_REQUEST_ID.test(requestId) ||
      !DAY.test(dueOn)
    ) {
      return null;
    }
    const href = "/admin/subject-access";
    return stage === "breached"
      ? {
          title: "A data subject's access request is past its deadline",
          detail: `An access request (${requestId}) was due to be answered by ${dueOn} and has not been. Answer it now — fulfil it or refuse it with a reason. A late answer is still recorded as late; nothing undoes the breach.`,
          href,
        }
      : {
          title: "A data subject's access request is due soon",
          detail: `An access request (${requestId}) must be answered by ${dueOn}. Fulfil it, refuse it with a reason, or — once, before the deadline, with a reason — extend it by up to two months.`,
          href,
        };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.bankFeed) {
    if (parts.length !== 3) return null;
    const [provider, event, connectionId] = parts as [string, string, string];
    if (!BANK_FEED_PROVIDER.test(provider) || !BANK_FEED_CONNECTION_ID.test(connectionId))
      return null;
    const name = BANK_FEED_PROVIDER_NAMES[provider] ?? provider;
    if (event === "consent_ended") {
      return {
        title: `A ${name} bank feed stopped: reconnect the bank`,
        detail:
          provider === "sftp"
            ? "The SFTP source stopped because its server refused the credential or presented a different host key. Nothing more is imported from it until it is connected again with corrected settings."
            : `The bank's consent for this ${name} feed expired, was withdrawn, or needs someone to sign in to the bank again. Nothing more is imported from it until a person reconnects it on the Bank feeds page.`,
        href: "/bank/feeds",
      };
    }
    if (event === "revocation_failed") {
      return {
        title: `Revoke the ${name} bank access with your bank`,
        detail: `This ${name} feed was disconnected and nothing more is read from it, but ${name} did not confirm that it ended the bank access, however often it was asked. The consent may stay live at the bank until it expires: revoke the access in your bank's online banking, under connected apps or third-party access.`,
        href: "/bank/feeds",
      };
    }
    if (event === "file_refused") {
      return {
        title: "A statement file in the SFTP drop was refused",
        detail:
          "A statement file the SFTP source picked up could not be imported, so none of its lines were written. It is not tried again until the file changes. The Bank feeds page names the file and why.",
        href: "/bank/feeds",
      };
    }
    return null;
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.lotBalanceDrift) {
    if (parts.length !== 2) return null;
    const [count, fingerprint] = parts as [string, string];
    if (!COUNT.test(count) || !FINGERPRINT.test(fingerprint)) return null;
    const n = Number(count);
    const pairs = `${n.toString()} batch ${n === 1 ? "balance" : "balances"}`;
    return {
      title: `Batch stock disagrees with its movements: ${pairs}`,
      detail:
        `The daily reconciliation found ${pairs} (a batch in one warehouse) whose stored stock is not what its movements, receipts and shipments add up to.` +
        " Nothing was changed. Read GET /v1/pharma/lot-balances/reconciliation for both figures, find why they differ, then rebuild the batch (POST /v1/pharma/lot-balances/rebuild) once the movements are right.",
      href: "/pharma",
    };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.unusualEntries) {
    if (parts.length !== 2) return null;
    const [count, fingerprint] = parts as [string, string];
    if (!COUNT.test(count) || !FINGERPRINT.test(fingerprint)) return null;
    const n = Number(count);
    // Findings, not entries: one finding can name several records (a group of three duplicate bills
    // is one finding), so counting "entries" undercounts what the page shows — found live.
    const findings = `${n.toString()} ${n === 1 ? "finding" : "findings"}`;
    return {
      title: `Unusual entries: ${findings} to review`,
      // The count is the scan's, read with the deployment's job role. A reviewer with narrower access
      // sees their own share on the page, which is why the sentence promises the page and not the number.
      detail: `The scheduled check flagged ${findings}; a finding can cover several records. Open Unusual entries to see the ones your access lets you review.`,
      href: "/review",
    };
  }
  if (templateId === AUTOMATION_NOTICE_TEMPLATES.billingBand) {
    if (parts.length !== 5) return null;
    const [event, module, fromBand, toBand, users] = parts as [
      string,
      string,
      string,
      string,
      string,
    ];
    if (
      !(BILLING_BAND_NOTICE_EVENTS as readonly string[]).includes(event) ||
      !BILLING_MODULE.test(module) ||
      !BAND.test(fromBand) ||
      !BAND.test(toBand) ||
      !USERS.test(users)
    ) {
      return null;
    }
    const name = MODULE_NAMES[module] ?? module;
    const n = Number(users);
    const people = `${n.toString()} active ${n === 1 ? "user" : "users"}`;
    if (event === "moved_up") {
      return {
        title: `${name} moved up to ${bandWords(toBand)}`,
        detail:
          `This workspace has ${people}, more than ${bandWords(fromBand)} covers, so its ${name} line moved up at once.` +
          " The difference for the rest of the billing period is invoiced now; moving back down waits for renewal.",
        href: "/admin/billing",
      };
    }
    if (event === "needs_quote") {
      return {
        title: `${name}: more users than the largest listed band`,
        detail:
          `This workspace has ${people}, more than ${bandWords(fromBand)} covers, and no listed band is larger.` +
          " Nobody was refused; ask for a quoted plan so the subscription covers everyone.",
        href: "/admin/billing",
      };
    }
    return {
      title: `${name} trial: more users than the trial covers`,
      detail:
        `This workspace has ${people} and the trial covers ${bandWords(fromBand)}. Nobody was refused;` +
        ` when the trial becomes a paid subscription, ${name} moves to ${bandWords(toBand)}.`,
      href: "/admin/billing",
    };
  }
  return null;
}

// ── Where failures and reviewers come from ────────────────────────────────────────────────────────

export interface FailedJobRunSource {
  /** Terminal failures completed at or after `since` that no notice has been raised for yet, oldest first. */
  unannounced(tenantId: string, since: string, limit: number): Promise<readonly FailedJobRun[]>;
}

interface FailedRunRow {
  readonly run_id: unknown;
  readonly job_id: unknown;
  readonly status: unknown;
  readonly code: unknown;
  readonly completed_at: unknown;
}

function instant(value: unknown): string | null {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  return typeof value === "string" && !Number.isNaN(Date.parse(value))
    ? new Date(value).toISOString()
    : null;
}

/** Throws on a row it cannot represent, so `readRows` reports it rather than announcing a malformed run. */
function rowToFailedRun(row: FailedRunRow): FailedJobRun {
  const completedAt = instant(row.completed_at);
  if (typeof row.run_id !== "string" || typeof row.job_id !== "string") {
    throw new Error("a failed job run row carries no run_id or job_id");
  }
  if (row.status !== "failed" && row.status !== "dead-lettered") {
    throw new Error("a failed job run row carries a status outside failed and dead-lettered");
  }
  if (completedAt === null)
    throw new Error("a failed job run row carries no readable completed_at");
  return {
    runId: row.run_id,
    jobId: row.job_id,
    status: row.status,
    code: typeof row.code === "string" ? row.code : null,
    completedAt,
  };
}

/**
 * Reads `meta.job_runs` under the tenant's own context, so it works on the confined serving role.
 * The NOT EXISTS against the ledger is what makes this exact across restarts and replicas: a run
 * is unannounced until its notice row exists, and the notice row is the only record of announcing
 * it — there is no cursor to lose, and a backlog larger than one batch is drained a batch per tick.
 */
export class PostgresFailedJobRunSource implements FailedJobRunSource {
  /**
   * `onUnreadable` is required: a run the reader cannot represent is never announced, and silence
   * about it would make "no notice" mean both "nothing failed" and "a failure could not be read".
   */
  constructor(
    private readonly conn: PgConnection,
    private readonly onUnreadable: UnreadableRowReporter,
    private readonly schema = "meta",
  ) {
    if (!/^[a-z_][a-z0-9_]*$/.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
  }

  async unannounced(
    tenantId: string,
    since: string,
    limit: number,
  ): Promise<readonly FailedJobRun[]> {
    const sql =
      `SELECT r.run_id, r.job_id, r.status, r.error ->> 'code' AS code, r.completed_at` +
      ` FROM ${this.schema}.job_runs r` +
      ` WHERE r.tenant_id = $1::uuid AND r.status IN ('failed', 'dead-lettered') AND r.completed_at >= $2::timestamptz` +
      ` AND NOT EXISTS (SELECT 1 FROM ${this.schema}.notification_dispatches d` +
      ` WHERE d.tenant_id = r.tenant_id AND d.idempotency_key = $3 || r.run_id::text)` +
      ` ORDER BY r.completed_at, r.run_id LIMIT $4`;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<FailedRunRow>(sql, [
        tenantId,
        since,
        `${AUTOMATION_NOTICE_TEMPLATES.jobFailed}:`,
        limit,
      ]);
      return readRows(
        result.rows,
        rowToFailedRun,
        (row) => textIdentity(row, "run_id"),
        this.onUnreadable,
      );
    });
  }
}

export interface ReviewerSource {
  /** The users of this tenant whose active membership holds any of these roles, each once. */
  usersHolding(tenantId: string, roles: readonly string[]): Promise<readonly string[]>;
}

export interface NoticeRecorder {
  /** True when the notice was new; false when its idempotency key was already recorded. */
  record(dispatch: DispatchInput): Promise<boolean>;
}

// ── The sweep ─────────────────────────────────────────────────────────────────────────────────────

export interface UnusualEntriesScanPlan {
  /** The scan for this tenant, or null when its gateway serves no review (or cannot be resolved). */
  readonly resolve: (tenantId: string) => Promise<UnusualEntriesScan | null>;
  /** The roles the scan reads as: the deployment's job role, primary first. */
  readonly actorRoles: readonly string[];
  /** Who is told: holders of the roles granted the review. */
  readonly reviewerRoles: readonly string[];
  readonly reviewers: ReviewerSource;
  readonly everyMs: number;
}

/**
 * The stale payroll sign-in link scan (ADR-0645), run on this scheduler: per tenant, every `everyMs`,
 * the compiled server's own check (`payrollStaleLinkScan`), each stale link told once.
 */
export interface PayrollLinkScanPlan {
  /** The tenant's check, or null when its served manifest has no payroll or no directory. */
  readonly resolve: (tenantId: string) => Promise<PayrollStaleLinkScan | null>;
  readonly everyMs: number;
  /**
   * Who is told (ADR-0654): every person holding `payroll_officer` or one of the tenant's
   * administrator roles, **each once** — the union of the two sets, not one notice per set.
   */
  readonly recipients: (tenantId: string) => Promise<readonly string[]>;
  /** When each ledger key was first recorded, for counting reminders from it (ADR-0654). */
  readonly toldAt: (
    tenantId: string,
    idempotencyKeys: readonly string[],
  ) => Promise<ReadonlyMap<string, string>>;
  /** How long after a person's first notice they are reminded, and again each interval after. */
  readonly reminderEveryMs: number;
  /**
   * When each person's membership in the tenant last changed — its roles or its status — for the
   * people the scan is about to treat as told under ADR-0645's per-audience keys (ADR-0661). A
   * person whose membership changed after that notice may have gained the role since, so was not
   * among its readers, and gets a first notice of their own; one whose membership has not changed
   * read it. A person it does not answer for is treated as having changed: an extra notice about a
   * broken payroll link is the safe direction.
   */
  readonly membershipChangedAt: (
    tenantId: string,
    userIds: readonly string[],
  ) => Promise<ReadonlyMap<string, string>>;
}

export type PayrollStaleLinkScan = (tenantId: string) => Promise<{
  readonly checked: number;
  readonly stale: readonly (PayrollLinkStaleNotice & { readonly standing: string })[];
}>;

export interface AutomationNoticeEvent {
  readonly tenantId: string;
  readonly kind:
    | "job_failed"
    | "unusual_entries"
    | "subject_access_deadline"
    | "payroll_link_stale";
  /** The run id, or the findings fingerprint. */
  readonly subject: string;
  readonly recipients: number;
}

/**
 * The Article 12(3) sweep over data subjects' access requests (ADR-0595), run on this scheduler
 * rather than a scheduler of its own. Its own tenant source, because a suspended, archived or
 * pending-deletion company still owes an answer to a request it received, while the other passes
 * read only active companies.
 */
export interface SubjectAccessDeadlinePlan {
  readonly tenants: TenantSource;
  readonly source: SubjectAccessDeadlineSource;
  readonly warningDays: number;
  readonly everyMs: number;
  /** Required: the report is what the sweep says in the log, beside the notices below. */
  readonly onReport: (report: SubjectAccessDeadlineReport) => void;
  /**
   * Who is told of an approaching or breached request (ADR-0600): the people holding any of these
   * roles — the ones granted by `--subject-access-role`. Empty tells nobody and leaves the log.
   */
  readonly notifyRoles: readonly string[];
  readonly recipients: ReviewerSource;
  /**
   * The tenants holding a request the sweep would read (ADR-0650) — one not yet answered, or answered
   * after its deadline — from the due-work probe; `null` when the probe could not answer, which sweeps
   * every tenant whose hour has come. Asked only on a tick where some tenant's hour has come. Absent,
   * every tenant is swept hourly, as before.
   */
  readonly dueTenants?: () => Promise<ReadonlySet<string> | null>;
}

export interface AutomationNoticeSchedulerOptions {
  readonly tenants: TenantSource;
  readonly notices: NoticeRecorder;
  readonly failures: FailedJobRunSource | null;
  /**
   * The tenants with a failed run not yet announced (ADR-0640), from the due-work probe; `null` when
   * the probe could not answer, which makes every tenant's failures read. Absent, every tenant's
   * failures are read on every tick, as before.
   */
  readonly dueFailureTenants?: () => Promise<ReadonlySet<string> | null>;
  readonly scan: UnusualEntriesScanPlan | null;
  /** Absent means no access-request sweep; a deployment with no request store passes nothing. */
  readonly subjectAccessDeadlines?: SubjectAccessDeadlinePlan | null;
  /** Absent means no stale payroll link scan (ADR-0645). */
  readonly payrollLinks?: PayrollLinkScanPlan | null;
  readonly intervalMs?: number;
  readonly now?: () => Date;
  readonly scheduler?: IntervalScheduler;
  readonly onNotice?: (event: AutomationNoticeEvent) => void;
  readonly onScan?: (event: {
    readonly tenantId: string;
    readonly findings: number;
    readonly complete: boolean;
  }) => void;
  /** Required: a sweep that fails in silence is the defect this module exists to end. */
  readonly onError: (
    err: unknown,
    where: { readonly tenantId: string | null; readonly pass: string },
  ) => void;
}

const DEFAULT_SCHEDULER: IntervalScheduler = {
  setInterval(handler, ms) {
    const h = setInterval(handler, ms);
    (h as { unref?: () => void }).unref?.();
    return h;
  },
  clearInterval(handle) {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

export class AutomationNoticeScheduler {
  /** Boxed, because `IntervalHandle` is `unknown` and a bare `| null` beside it says nothing. */
  private handle: { readonly value: IntervalHandle } | null = null;
  private inFlight = false;
  /** When each tenant was last scanned by this process. A restart rescans at once, which the fingerprint makes harmless. */
  private readonly lastScan = new Map<string, number>();
  /** When each tenant's access requests were last swept by this process. */
  private readonly lastDeadlineSweep = new Map<string, number>();
  /** When each tenant's payroll links were last checked by this process. */
  private readonly lastLinkScan = new Map<string, number>();
  private sequence = 0;

  constructor(private readonly opts: AutomationNoticeSchedulerOptions) {}

  start(): void {
    if (this.handle !== null) return;
    void this.tick();
    this.handle = {
      value: (this.opts.scheduler ?? DEFAULT_SCHEDULER).setInterval(
        () => void this.tick(),
        this.opts.intervalMs ?? AUTOMATION_NOTICE_TICK_MS,
      ),
    };
  }

  stop(): void {
    if (this.handle === null) return;
    (this.opts.scheduler ?? DEFAULT_SCHEDULER).clearInterval(this.handle.value);
    this.handle = null;
  }

  /** One pass over every tenant. A tick already running makes this a no-op, so a slow scan cannot stack. */
  async tick(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      let tenantIds: readonly string[] | null = null;
      try {
        tenantIds = await this.opts.tenants.activeTenantIds();
      } catch (err) {
        this.opts.onError(err, { tenantId: null, pass: "tenants" });
      }
      // ADR-0640: the failure read is made only for a tenant the probe lists — one with a failed run in
      // the look-back that has no notice row — so an idle tenant costs this pass nothing. The scan and
      // the access-request sweep keep their own cadences, decided in memory.
      let failuresDue: ReadonlySet<string> | null = null;
      if (this.opts.failures !== null && this.opts.dueFailureTenants !== undefined) {
        try {
          failuresDue = await this.opts.dueFailureTenants();
        } catch (err) {
          this.opts.onError(err, { tenantId: null, pass: "job_failure_probe" });
          failuresDue = null;
        }
      }
      for (const tenantId of tenantIds ?? []) {
        if (this.opts.failures !== null && (failuresDue === null || failuresDue.has(tenantId)))
          await this.announceFailures(tenantId, this.opts.failures);
        if (this.opts.scan !== null) await this.scanIfDue(tenantId, this.opts.scan);
        const links = this.opts.payrollLinks ?? null;
        if (links !== null) await this.scanLinksIfDue(tenantId, links);
      }
      const plan = this.opts.subjectAccessDeadlines ?? null;
      if (plan !== null) await this.sweepDeadlines(plan);
    } finally {
      this.inFlight = false;
    }
  }

  private now(): Date {
    return (this.opts.now ?? ((): Date => new Date()))();
  }

  private async announceFailures(tenantId: string, failures: FailedJobRunSource): Promise<void> {
    const now = this.now();
    try {
      const since = new Date(now.getTime() - JOB_FAILURE_LOOKBACK_MS).toISOString();
      const runs = await failures.unannounced(tenantId, since, JOB_FAILURE_BATCH);
      for (const run of runs) {
        const recorded = await this.opts.notices.record(
          buildJobFailureDispatch(tenantId, run, now.toISOString()),
        );
        if (recorded)
          this.opts.onNotice?.({ tenantId, kind: "job_failed", subject: run.runId, recipients: 1 });
      }
    } catch (err) {
      this.opts.onError(err, { tenantId, pass: "job_failures" });
    }
  }

  private async scanIfDue(tenantId: string, plan: UnusualEntriesScanPlan): Promise<void> {
    const now = this.now();
    const last = this.lastScan.get(tenantId);
    if (last !== undefined && now.getTime() - last < plan.everyMs) return;
    // Marked before the scan runs, so a scan that fails waits a whole interval rather than retrying
    // every minute against a tenant whose reads are failing.
    this.lastScan.set(tenantId, now.getTime());
    try {
      const scan = await plan.resolve(tenantId);
      if (scan === null) return;
      this.sequence += 1;
      const report = await scan({
        tenantId,
        roles: plan.actorRoles,
        requestId: `req_scan_${now.getTime().toString(36)}_${this.sequence.toString()}`,
      });
      this.opts.onScan?.({ tenantId, findings: report.findings.length, complete: report.complete });
      if (report.findings.length === 0) return;
      const users = await plan.reviewers.usersHolding(tenantId, plan.reviewerRoles);
      let recorded = 0;
      for (const userId of users) {
        if (
          await this.opts.notices.record(
            buildUnusualEntriesDispatch(tenantId, userId, report, now.toISOString()),
          )
        ) {
          recorded += 1;
        }
      }
      if (recorded > 0) {
        this.opts.onNotice?.({
          tenantId,
          kind: "unusual_entries",
          subject: findingsFingerprint(report.findings),
          recipients: recorded,
        });
      }
    } catch (err) {
      this.opts.onError(err, { tenantId, pass: "unusual_entries" });
    }
  }

  private async scanLinksIfDue(tenantId: string, plan: PayrollLinkScanPlan): Promise<void> {
    const now = this.now();
    const last = this.lastLinkScan.get(tenantId);
    if (last !== undefined && now.getTime() - last < plan.everyMs) return;
    // Marked first, as the unusual-entries scan is: a failing check waits an interval.
    this.lastLinkScan.set(tenantId, now.getTime());
    try {
      const scan = await plan.resolve(tenantId);
      if (scan === null) return;
      const report = await scan(tenantId);
      const links = report.stale.filter((link) =>
        (PAYROLL_LINK_STALE_STANDINGS as readonly string[]).includes(link.standing),
      );
      if (links.length === 0) return;
      // One set of people for the whole pass: the union of officers and administrators, each once.
      // A recipient that is not a person's id cannot be told, and must not stop the others being.
      const users = [
        ...new Set((await plan.recipients(tenantId)).map((u) => u.toLowerCase())),
      ].filter((u) => RUN_ID.test(u));
      if (users.length === 0) return;
      for (const link of links) {
        const keys = payrollLinkStaleKeys(link);
        const told = await plan.toldAt(tenantId, [
          ...keys.legacy,
          ...users.map((u) => keys.first(u)),
        ]);
        // A link told before notices went to people (ADR-0645's per-audience keys) is told already;
        // its reminders count from the earlier of those two notices.
        const legacyAt = keys.legacy
          .map((k) => told.get(k))
          .filter((at): at is string => at !== undefined)
          .sort()[0];
        // ADR-0661: a legacy notice was read by the people holding the roles when it was delivered,
        // not by whoever holds them now. So it stands in for a person's own first notice only when
        // their membership has not changed since; one changed later may have gained the role after,
        // and is told from the start. Asked only for the people it decides.
        const unkeyed = users.filter((u) => told.get(keys.first(u)) === undefined);
        let changedAt: ReadonlyMap<string, string> = new Map();
        if (legacyAt !== undefined && unkeyed.length > 0) {
          try {
            changedAt = await plan.membershipChangedAt(tenantId, unkeyed);
          } catch (err) {
            // Unknown: count the legacy notice as read, as before ADR-0661, and say so; the next
            // pass asks again.
            this.opts.onError(err, { tenantId, pass: "payroll_link_stale" });
            changedAt = new Map(unkeyed.map((u) => [u, legacyAt] as const));
          }
        }
        const readLegacy = (userId: string): boolean => {
          if (legacyAt === undefined) return false;
          const changed = changedAt.get(userId);
          return changed !== undefined && Date.parse(changed) <= Date.parse(legacyAt);
        };
        let recorded = 0;
        for (const userId of users) {
          const firstAt =
            told.get(keys.first(userId)) ?? (readLegacy(userId) ? legacyAt : undefined);
          const due =
            firstAt === undefined
              ? null
              : payrollLinkStaleReminderDue(firstAt, now, plan.reminderEveryMs);
          if (firstAt !== undefined && due === null) continue;
          const dispatch = buildPayrollLinkStaleDispatch(
            tenantId,
            userId,
            link,
            now.toISOString(),
            due,
          );
          if (await this.opts.notices.record(dispatch)) recorded += 1;
        }
        if (recorded > 0) {
          this.opts.onNotice?.({
            tenantId,
            kind: "payroll_link_stale",
            subject: link.profileId,
            recipients: recorded,
          });
        }
      }
    } catch (err) {
      this.opts.onError(err, { tenantId, pass: "payroll_link_stale" });
    }
  }

  private async sweepDeadlines(plan: SubjectAccessDeadlinePlan): Promise<void> {
    let tenantIds: readonly string[];
    try {
      tenantIds = await plan.tenants.activeTenantIds();
    } catch (err) {
      this.opts.onError(err, { tenantId: null, pass: "subject_access_tenants" });
      return;
    }
    // ADR-0650: the probe is asked once, and only when some tenant's hour has come; a tenant it does not
    // list holds no request either read would return, so its hour is counted as swept unread.
    let listed: ReadonlySet<string> | null = null;
    if (plan.dueTenants !== undefined) {
      const startMs = this.now().getTime();
      const anyDue = tenantIds.some((id) => {
        const last = this.lastDeadlineSweep.get(id);
        return last === undefined || startMs - last >= plan.everyMs;
      });
      if (!anyDue) return;
      try {
        listed = await plan.dueTenants();
      } catch (err) {
        this.opts.onError(err, { tenantId: null, pass: "subject_access_probe" });
        listed = null;
      }
    }
    for (const tenantId of tenantIds) {
      const now = this.now();
      const last = this.lastDeadlineSweep.get(tenantId);
      if (last !== undefined && now.getTime() - last < plan.everyMs) continue;
      // Marked first, as the scan is: a failing read waits an interval rather than retrying every minute.
      this.lastDeadlineSweep.set(tenantId, now.getTime());
      if (listed !== null && !listed.has(tenantId)) continue;
      let report: SubjectAccessDeadlineReport;
      try {
        report = await sweepSubjectAccessDeadlines(tenantId, plan.source, {
          now,
          warningDays: plan.warningDays,
        });
        plan.onReport(report);
      } catch (err) {
        this.opts.onError(err, { tenantId, pass: "subject_access_deadlines" });
        continue;
      }
      // ADR-0659: once the report has been said, its late answers are marked reported, so neither the
      // late read nor the due-work probe returns them again. After `onReport` and never before it, so a
      // report that was not said marks nothing; a mark that fails leaves the answer to be reported again
      // next hour, which is the direction to fail in.
      const late = lateAnswerIds(report);
      if (late.length > 0) {
        try {
          await plan.source.markLateAnswersReported(tenantId, late, now);
        } catch (err) {
          this.opts.onError(err, { tenantId, pass: "subject_access_late_answers" });
        }
      }
      // A separate pass from the report, so a notice store that cannot be written costs the notices
      // and never the log line (ADR-0600). The ledger's idempotency key makes the hourly repeat of one
      // standing a no-op, so a request is told once per standing per deadline, not once per sweep.
      const notifiable = report.findings.filter(
        (f): f is typeof f & { readonly standing: SubjectAccessDeadlineStage } =>
          (SUBJECT_ACCESS_DEADLINE_STAGES as readonly string[]).includes(f.standing),
      );
      if (notifiable.length === 0 || plan.notifyRoles.length === 0) continue;
      try {
        const users = await plan.recipients.usersHolding(tenantId, plan.notifyRoles);
        for (const f of notifiable) {
          let recorded = 0;
          for (const userId of users) {
            const dispatch = buildSubjectAccessDeadlineDispatch(
              tenantId,
              {
                stage: f.standing,
                requestId: f.requestId,
                deadlineAt: f.deadlineAt,
                deadlineTimeZone: f.deadlineTimeZone,
                userId,
              },
              now.toISOString(),
            );
            if (await this.opts.notices.record(dispatch)) recorded += 1;
          }
          if (recorded > 0) {
            this.opts.onNotice?.({
              tenantId,
              kind: "subject_access_deadline",
              subject: f.requestId,
              recipients: recorded,
            });
          }
        }
      } catch (err) {
        this.opts.onError(err, { tenantId, pass: "subject_access_deadline_notices" });
      }
    }
  }
}

function capitalised(s: string): string {
  return s.length === 0 ? s : `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
}
