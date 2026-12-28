// The Subject access page's contract with `/v1/meta/subject-access/requests` (ADR-0595, and the
// erasure routes of ADR-0615). Every request
// goes through this app's /api proxy. The deadline, its standing, who may verify and every refusal are
// the server's answers; this file holds only the response shapes.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export type SubjectAccessRight = "access" | "portability" | "erasure";

export interface SubjectAccessRequestView {
  readonly id: string;
  readonly right: SubjectAccessRight | null;
  readonly legalBasis: string;
  readonly status: string;
  readonly subject: { readonly entity: string; readonly field: string } | null;
  readonly submittedAt: string;
  readonly submittedBy: string | null;
  readonly verifiedAt: string | null;
  readonly verifiedBy: string | null;
  readonly completedAt: string | null;
  readonly completedBy: string | null;
  readonly rejectedAt: string | null;
  readonly rejectedBy: string | null;
  readonly rejectedReason: string | null;
  readonly exportSha256: string | null;
  readonly notes: string | null;
  /** Whether a contact address for the requester is on file (the address itself is never returned). */
  readonly contactAddressOnFile: boolean;
  readonly deadline: {
    readonly at: string;
    readonly standing: string;
    readonly breached: boolean;
    readonly canStillBeMet: boolean;
    readonly msPastDeadline: number | null;
    readonly extendedAt: string | null;
    readonly extendedBy: string | null;
    readonly extensionReason: string | null;
    readonly extendable: boolean;
    /** The IANA zone whose local day the deadline counts from (ADR-0600); `null` on an older row. */
    readonly timeZone: string | null;
    /** When the Article 12(3) notice of the extension was queued to the requester, if it was. */
    readonly extensionNoticeQueuedAt: string | null;
  };
}

/** Whether the extension's notice to the requester was queued, and if not why (ADR-0600). */
export type SubjectNotice =
  | { readonly queued: true; readonly queuedAt: string; readonly channel: "email" }
  | { readonly queued: false; readonly reason: string; readonly detail: string };

/** Which calendar a new request's deadline was counted on (ADR-0600). */
export interface DeadlineZone {
  readonly timeZone: string;
  readonly source: string;
}

export interface SubjectAccessRequestList {
  readonly data: readonly SubjectAccessRequestView[];
  readonly unreadable: number;
  readonly limit: number;
  readonly warningDays: number;
  readonly identifiers: readonly {
    readonly entity: string;
    readonly field: string;
    readonly kind: string;
  }[];
}

export interface FulfilledRequest {
  readonly request: SubjectAccessRequestView;
  readonly exportSha256: string;
  readonly export: unknown;
}

const BASE = "/api/v1/meta/subject-access/requests";

async function call<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers:
      body === undefined
        ? { accept: "application/json" }
        : { "content-type": "application/json", accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  return (await res.json()) as T;
}

export function listSubjectAccessRequests(status: string): Promise<SubjectAccessRequestList> {
  const q = status === "" ? "" : `?status=${encodeURIComponent(status)}`;
  return call("GET", `${BASE}${q}`);
}

export function submitSubjectAccessRequest(body: {
  readonly right: SubjectAccessRight;
  readonly entity: string;
  readonly field: string;
  readonly value: string;
  readonly notes?: string;
  readonly contactEmail?: string;
}): Promise<{ readonly request: SubjectAccessRequestView; readonly deadlineZone?: DeadlineZone }> {
  return call("POST", BASE, body);
}

export function verifySubjectAccessRequest(
  id: string,
): Promise<{ readonly request: SubjectAccessRequestView }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/verify`, {});
}

export function fulfilSubjectAccessRequest(id: string, value: string): Promise<FulfilledRequest> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/fulfil`, { value });
}

export function rejectSubjectAccessRequest(
  id: string,
  reason: string,
): Promise<{ readonly request: SubjectAccessRequestView; readonly answeredLate: boolean }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/reject`, { reason });
}

export function extendSubjectAccessRequest(
  id: string,
  months: number,
  reason: string,
): Promise<{ readonly request: SubjectAccessRequestView; readonly subjectNotice?: SubjectNotice }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/extend`, { months, reason });
}

export interface ErasurePlanEntry {
  readonly entity: string;
  readonly recordId: string;
  readonly relation: "subject" | "owned";
  readonly outcome: "deleted" | "anonymised" | "retained";
  readonly fields?: readonly string[];
  readonly obligation?: string;
  /** For a retained record: the years its obligation runs (ADR-0621); absent when it has no end. */
  readonly retentionPeriodYears?: number;
  /** Whose period that is: the statutory one, or the company's own longer one (ADR-0629). */
  readonly retentionPeriodSource?: "statutory" | "company";
  /** For an obligation with no end: how often the record is put up for review (ADR-0629). */
  readonly reviewEveryYears?: number;
  readonly reason: string;
}

/** A many-to-many link from one of the person's records (ADR-0621). */
export interface ErasurePlanLink {
  readonly association: string;
  readonly ownEntity: string;
  readonly ownId: string;
  readonly linkedEntity: string;
  readonly linkedId: string;
  readonly afterErasure: "link_removed" | "unchanged";
}

export interface ErasurePlan {
  readonly identifiers: readonly { readonly entity: string; readonly field: string }[];
  readonly entries: readonly ErasurePlanEntry[];
  readonly referencing: readonly {
    readonly entity: string;
    readonly recordId: string;
    readonly via: string;
    readonly afterErasure: "unchanged" | "reference_cleared" | "reference_cleared_by_erasure";
  }[];
  readonly linked: readonly ErasurePlanLink[];
  readonly counts: {
    readonly deleted: number;
    readonly anonymised: number;
    readonly retained: number;
    readonly referencing: number;
    readonly referencesCleared: number;
    readonly linked: number;
    readonly linksRemoved: number;
    readonly deletionsScheduled: number;
    readonly reviewsScheduled?: number;
  };
  readonly planSha256: string;
}

export interface ErasureDone {
  readonly request: SubjectAccessRequestView;
  readonly erasure: {
    readonly tombstoneId: string;
    readonly manifestSha256: string;
    readonly chainSequenceNumber: number;
    readonly plan: ErasurePlan;
  };
}

type Identifier = { readonly entity: string; readonly field: string };

export function planSubjectErasure(
  id: string,
  value: string,
  alsoIdentifiedBy: readonly Identifier[],
): Promise<{ readonly request: SubjectAccessRequestView; readonly plan: ErasurePlan }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/erasure-plan`, {
    value,
    ...(alsoIdentifiedBy.length > 0 ? { alsoIdentifiedBy } : {}),
  });
}

export function eraseSubject(
  id: string,
  value: string,
  alsoIdentifiedBy: readonly Identifier[],
  planSha256: string,
): Promise<ErasureDone> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/erase`, {
    value,
    planSha256,
    ...(alsoIdentifiedBy.length > 0 ? { alsoIdentifiedBy } : {}),
  });
}

// ── The erasure schedule and the company's retention periods (ADR-0629) ─────────────────────────────

const META = "/api/v1/meta/subject-access";

export type ErasureScheduleStatus = "scheduled" | "deleted" | "gone" | "failed" | "closed";

export interface ErasureScheduleEntry {
  readonly id: string;
  readonly requestId: string;
  readonly entity: string;
  readonly recordId: string;
  readonly obligation: string;
  readonly action: "delete" | "review";
  readonly retainUntil: string;
  readonly status: ErasureScheduleStatus;
  readonly attempts: number;
  readonly remindersSent: number;
  readonly lastError: string | null;
  readonly completedAt: string | null;
  /** Who closed the row by hand, when and why (ADR-0638); set together, only when closed. */
  readonly closedBy?: string | null;
  readonly closedAt?: string | null;
  readonly closeReason?: string | null;
}

export interface ErasureSchedule {
  readonly data: readonly ErasureScheduleEntry[];
  /** Rows the server could not read; shown, never hidden. */
  readonly unreadable: number;
  readonly limit: number;
}

export function listErasureSchedule(
  statuses: readonly ErasureScheduleStatus[],
): Promise<ErasureSchedule> {
  const q = statuses.length === 0 ? "" : `?status=${encodeURIComponent(statuses.join(","))}`;
  return call("GET", `${META}/erasure-schedule${q}`);
}

/** Sends a failed row (a deletion or a review) back to the sweep, to be tried again (ADR-0638). */
export function retryScheduleRow(id: string): Promise<{ readonly entry: ErasureScheduleEntry }> {
  return call("POST", `${META}/erasure-schedule/${encodeURIComponent(id)}/retry`, {});
}

/**
 * Closes a row by hand with a reason (ADR-0638): a failed deletion the company will handle another
 * way, or a review that has been done. Closing never deletes the record.
 */
export function closeScheduleRow(
  id: string,
  reason: string,
): Promise<{ readonly entry: ErasureScheduleEntry }> {
  return call("POST", `${META}/erasure-schedule/${encodeURIComponent(id)}/close`, { reason });
}

export interface RetentionPeriodView {
  readonly obligation: string;
  readonly statutoryYears: number | null;
  readonly reviewEveryYears: number | null;
  readonly companyYears: number | null;
  readonly effectiveYears: number | null;
  /** The company's own review interval in months, when it set one (ADR-0638). */
  readonly companyReviewEveryMonths?: number | null;
  readonly effectiveReviewEveryMonths?: number | null;
  readonly setBy: string | null;
  readonly setAt: string | null;
}

export interface RetentionPeriods {
  readonly data: readonly RetentionPeriodView[];
  readonly maxYears: number;
  readonly marginYears: number;
  readonly reviewIntervalMinMonths?: number;
  readonly reviewIntervalMaxMonths?: number;
  /** Present on a change that asked to re-date the scheduled deletions (ADR-0638). */
  readonly redate?: { readonly redated: number; readonly skippedClaimed: number } | null;
}

/** What a re-date would move, counted and not moved (ADR-0648). */
export interface RetentionRedatePreview {
  readonly wouldMove: number;
  readonly skippedClaimed: number;
  readonly withoutRecordedPeriod: number;
  readonly byShift: readonly { readonly years: number; readonly rows: number }[];
}

/** The answer to a dry run: the periods as they stand, the proposed change and its preview. */
export interface RetentionPeriodsDryRun extends RetentionPeriods {
  readonly dryRun: true;
  readonly proposed: {
    readonly obligation: string;
    readonly effectiveYears: number;
    readonly redateScheduled: boolean;
  };
  readonly preview: RetentionRedatePreview | null;
}

export function getRetentionPeriods(): Promise<RetentionPeriods> {
  return call("GET", `${META}/retention-periods`);
}

/**
 * Lengthens the company's period for an obligation, or (`null`) returns it to the statutory one.
 * With `redateScheduled`, the deletions already scheduled under it move later by the lengthening
 * (ADR-0638); without it they keep their dates.
 */
export function setRetentionPeriod(
  obligation: string,
  years: number | null,
  redateScheduled = false,
): Promise<RetentionPeriods> {
  return call(
    "PUT",
    `${META}/retention-periods/${encodeURIComponent(obligation)}`,
    redateScheduled ? { years, redateScheduled: true } : { years },
  );
}

/**
 * Asks what lengthening the period and re-dating would move, without recording or writing anything
 * (ADR-0648): the same request with `dryRun: true`, refused exactly as the real one would be.
 */
export function previewRetentionPeriod(
  obligation: string,
  years: number,
): Promise<RetentionPeriodsDryRun> {
  return call("PUT", `${META}/retention-periods/${encodeURIComponent(obligation)}`, {
    years,
    redateScheduled: true,
    dryRun: true,
  });
}

/** Sets how often a record kept with no fixed end is reviewed, in months, or (`null`) the default. */
export function setReviewInterval(
  obligation: string,
  months: number | null,
): Promise<RetentionPeriods> {
  return call(
    "PUT",
    `${META}/retention-periods/${encodeURIComponent(obligation)}/review-interval`,
    { months },
  );
}
