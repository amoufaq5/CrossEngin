// The console's contract with `/v1/platform/deletion-requests` (ADR-0584 over ADR-0321/0322/0387).
//
// An Article 17 request is a handle a person holds while the deletion runs on a scheduler: submitted
// by one person, verified by a different one (the platform attesting the data subject's identity was
// checked), then executed by the runner. This module is the page's whole vocabulary for that flow.
//
// It holds no copy of the server's transition map. Which buttons a row offers is decided from the
// handle's own `status` against the three moves the routes serve (verify, reject, extend), and the
// server answers anything else with a refusal the page explains from the refusal catalog. The two
// vocabularies it does hold — the verification methods and the deadline standings — are what a form
// and a filter need before any request is loaded, and `deletion-requests.test.ts` compares each
// against the server's source as text.

import { ApiError, detailNamesNoRoute } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export const VERIFICATION_METHODS = [
  "email_link",
  "phone_otp",
  "in_app_re_authentication",
  "government_id_check",
  "in_person",
] as const;
export type VerificationMethod = (typeof VERIFICATION_METHODS)[number];

export const DEADLINE_STANDINGS = [
  "breached",
  "approaching",
  "within_deadline",
  "answered_late",
  "answered_in_time",
  "answer_time_unstated",
  "deadline_unstated",
] as const;
export type DeadlineStanding = (typeof DEADLINE_STANDINGS)[number];

/** Article 12(3)'s ceiling, as the contract states it: one month extended by two, from submission. */
export const ARTICLE_12_MAX_DEADLINE_MS = 30 * 86_400_000 * 3.1;

/** The handle every route answers (`requestHandle` on the server), plus the pending list's standing. */
export interface DeletionRequestHandle {
  readonly requestId: string;
  readonly tenantId: string;
  readonly status: string;
  readonly legalBasis: string;
  readonly submittedAt: string;
  readonly submittedBy: string;
  readonly deadlineAt: string;
  readonly verificationMethod: string | null;
  readonly verifiedAt: string | null;
  readonly verifiedBy: string | null;
  readonly inProgressAt: string | null;
  readonly completedAt: string | null;
  readonly rejectedAt: string | null;
  readonly tombstoneId: string | null;
  readonly completionSha256: string | null;
  readonly terminal: boolean;
  readonly lastAttemptRefusal: string | null;
  readonly lastAttemptRefusalWithheld?: boolean;
  readonly releaseCount: number | null;
  readonly retryNotBefore: string | null;
  readonly executeNotBefore: string | null;
  /** On a pending-list row only. */
  readonly standing?: string;
  readonly msPastDeadline?: number | null;
  readonly deadlineExtendedAt?: string | null;
  /** On a verify answer: whether the tenant was made read-only. */
  readonly tenantReadOnly?: boolean | null;
  /** On a reject answer: whether the tenant was restored. */
  readonly tenantRestored?: boolean | null;
}

export interface PendingPage {
  readonly data: readonly DeletionRequestHandle[];
  readonly unreadable: readonly { readonly requestId: string | null; readonly detail: string }[];
  readonly complete: boolean;
  readonly warningDays: number;
}

export interface ReconciliationView {
  readonly requestId: string;
  readonly tenantId: string;
  readonly verdict: string;
  readonly tombstoneId: string | null;
  readonly applied: boolean;
  readonly strandedForMs: number;
  readonly detail: string | null;
  readonly evidence: { readonly ok: boolean; readonly defects: readonly string[] } | null;
}

export interface StrandedRow extends DeletionRequestHandle {
  readonly reconciliation: ReconciliationView;
}

export interface StrandedPage {
  readonly data: readonly StrandedRow[];
  readonly unreadable: readonly { readonly requestId: string | null; readonly detail: string }[];
}

export interface EvidenceFinding {
  readonly requestId: string;
  readonly tenantId: string;
  readonly tombstoneId: string;
  readonly present: boolean;
  readonly digestMatches: boolean;
  readonly check: { readonly ok: boolean; readonly defects: readonly string[] } | null;
  readonly detail: string;
}

export interface UnprovenPage {
  readonly findings: readonly EvidenceFinding[];
  readonly clean: boolean;
}

/** The moves a row offers, from its status alone. The server is still the one that decides. */
export interface RowActions {
  readonly verify: boolean;
  readonly reject: boolean;
  readonly extend: boolean;
}

const UNANSWERED: ReadonlySet<string> = new Set([
  "submitted",
  "verified",
  "in_progress",
  "deferred",
]);

export function rowActions(
  handle: Pick<DeletionRequestHandle, "status" | "deadlineExtendedAt">,
): RowActions {
  return {
    verify: handle.status === "submitted",
    // `in_progress` is deliberately not offered: a running deletion is resolved by reconciling it
    // from evidence, never by a person declaring it refused while the runner may have committed.
    reject:
      handle.status === "submitted" || handle.status === "verified" || handle.status === "deferred",
    // Article 12(3) allows one extension, of a request not yet answered. `deadlineExtendedAt` is known
    // only on a pending-list row; where it is unknown the server answers a second extension itself.
    extend: UNANSWERED.has(handle.status) && (handle.deadlineExtendedAt ?? null) === null,
  };
}

/** Whether this viewer submitted the request, so the verify step must fall to somebody else. */
export function viewerSubmitted(
  handle: Pick<DeletionRequestHandle, "submittedBy">,
  viewerUserId: string | null | undefined,
): boolean {
  return (
    typeof viewerUserId === "string" &&
    viewerUserId !== "" &&
    handle.submittedBy.toLowerCase() === viewerUserId.toLowerCase()
  );
}

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * The latest day an extension may name: the contract's ceiling from submission. Answered as the
 * last whole UTC day that fits, because the form takes a date and sends the end of that day.
 */
export function extensionCeilingDay(submittedAt: string): string | null {
  const submitted = Date.parse(submittedAt);
  if (Number.isNaN(submitted)) return null;
  const ceiling = submitted + ARTICLE_12_MAX_DEADLINE_MS;
  const endOfDay = (ms: number): number => Date.parse(`${isoDay(ms)}T23:59:59.000Z`);
  return endOfDay(ceiling) <= ceiling ? isoDay(ceiling) : isoDay(ceiling - 86_400_000);
}

/**
 * The day the extension form starts on: two months after the current deadline, as Article 12(3)
 * allows, or the ceiling when that is sooner. Null when the handle's instants cannot be read.
 */
export function defaultExtensionDay(
  handle: Pick<DeletionRequestHandle, "submittedAt" | "deadlineAt">,
): string | null {
  const ceiling = extensionCeilingDay(handle.submittedAt);
  const deadline = Date.parse(handle.deadlineAt);
  if (ceiling === null || Number.isNaN(deadline)) return null;
  const twoMonths = isoDay(deadline + 60 * 86_400_000);
  return twoMonths < ceiling ? twoMonths : ceiling;
}

/** The instant an extension to `day` sends: the end of that UTC day. */
export function extensionInstant(day: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const ms = Date.parse(`${day}T23:59:59.000Z`);
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** A fresh idempotency key for one submission: the route requires one, and a retry reuses it. */
export function newSubmissionKey(): string {
  return `dreq-submit-${crypto.randomUUID()}`;
}

const BASE = "/api/v1/platform/deletion-requests";

async function refused(res: Response): Promise<never> {
  handleUnauthorized(res);
  throw new ApiError(res.status, await res.text().catch(() => ""));
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { accept: "application/json" } });
  if (!res.ok) return refused(res);
  return (await res.json()) as T;
}

async function postJson<T>(
  path: string,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) return refused(res);
  return (await res.json()) as T;
}

export function listPending(standing?: string): Promise<PendingPage> {
  const qs =
    standing !== undefined && standing !== "" ? `?standing=${encodeURIComponent(standing)}` : "";
  return getJson<PendingPage>(`${BASE}/pending${qs}`);
}

export function listStranded(): Promise<StrandedPage> {
  return getJson<StrandedPage>(`${BASE}/stranded`);
}

export function auditUnproven(): Promise<UnprovenPage> {
  return getJson<UnprovenPage>(`${BASE}/unproven`);
}

export function readRequest(id: string): Promise<DeletionRequestHandle> {
  return getJson<DeletionRequestHandle>(`${BASE}/${encodeURIComponent(id)}`);
}

export function submitRequest(
  body: { readonly tenantId: string; readonly subjectIdentifier: string; readonly notes?: string },
  idempotencyKey: string,
): Promise<DeletionRequestHandle> {
  return postJson<DeletionRequestHandle>(BASE, body, { "idempotency-key": idempotencyKey });
}

export function verifyRequest(
  id: string,
  verificationMethod: VerificationMethod,
): Promise<DeletionRequestHandle> {
  return postJson<DeletionRequestHandle>(`${BASE}/${encodeURIComponent(id)}/verify`, {
    verificationMethod,
  });
}

export function rejectRequest(id: string, reason: string): Promise<DeletionRequestHandle> {
  return postJson<DeletionRequestHandle>(`${BASE}/${encodeURIComponent(id)}/reject`, { reason });
}

export function extendDeadline(
  id: string,
  deadlineAt: string,
  reason: string,
): Promise<DeletionRequestHandle> {
  return postJson<DeletionRequestHandle>(`${BASE}/${encodeURIComponent(id)}/extend-deadline`, {
    deadlineAt,
    reason,
  });
}

/**
 * Reconciles one stranded request. The server answers 409 when the verdict needs an operator and
 * nothing was written; that is an answer and not a failure, so it is returned with `applied: false`.
 */
export async function reconcileRequest(
  id: string,
  acceptNeverCommitted: boolean,
): Promise<DeletionRequestHandle & { readonly reconciliation: ReconciliationView }> {
  const res = await fetch(`${BASE}/${encodeURIComponent(id)}/reconcile`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ acceptNeverCommitted }),
  });
  if (res.ok || res.status === 409) {
    const body = (await res.json().catch(() => null)) as
      | (DeletionRequestHandle & { reconciliation?: ReconciliationView })
      | null;
    if (body !== null && body.reconciliation !== undefined) {
      return body as DeletionRequestHandle & { readonly reconciliation: ReconciliationView };
    }
    throw new ApiError(res.status, JSON.stringify(body ?? {}));
  }
  return refused(res);
}

/**
 * Whether this person can reach the deletion-request routes at all, for the sidebar. A read of an id
 * that cannot exist answers the handler's own `404 not_found` when the routes are mounted and the
 * person may read a handle; the route matcher's 404 when they are not mounted; a 403 when the role
 * reaches none of them. The pending list is asked second, because an operator granted only the
 * reconcile role reads that list and no single handle.
 */
export async function deletionRequestsReachable(): Promise<boolean> {
  const probe = await fetch(`${BASE}/dreq_reachability_probe`, {
    headers: { accept: "application/json" },
  }).catch(() => null);
  if (probe === null) return false;
  if (probe.status === 404) {
    const err = new ApiError(404, await probe.text().catch(() => ""));
    return err.code === "not_found" && !detailNamesNoRoute(err.detail);
  }
  const pending = await fetch(`${BASE}/pending?limit=1`, {
    headers: { accept: "application/json" },
  }).catch(() => null);
  return pending !== null && pending.ok;
}
