import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import {
  DEADLINE_STANDINGS,
  VERIFICATION_METHODS,
  deadlineZoneOf,
  deletionExecuteNotBefore,
  localDayDeadline,
  type DeadlineZone,
  type LifecycleAction,
  type TenantLifecycleState,
} from "@crossengin/tenant-lifecycle";
import {
  RELEASE_REASONS_RE,
  lifecycleEventFor,
  type PostgresLifecycleEventStore,
} from "@crossengin/tenant-lifecycle-pg";
import { z } from "zod";

/**
 * `/v1/platform/deletion-requests` — the handle a caller holds while a deletion runs.
 *
 * ADR-0320 put the atomic pipeline behind `POST /v1/platform/tenants/{id}/delete` and named what that
 * cost: the deletion holds `ACCESS EXCLUSIVE` on a tenant's tables plus a full `count(*)` *inside an
 * HTTP request*, so a large tenant can outlast a proxy timeout — and the client then never learns the
 * receipt it is obliged to keep. A longer timeout does not fix that. Holding a **handle** instead of an
 * open connection does.
 *
 * So these four routes own the request, and a scheduler owns the work:
 *
 *   `POST /v1/platform/deletion-requests`             submit   → `submitted`
 *   `POST /v1/platform/deletion-requests/{id}/verify` verify   → `verified`  (the runner's queue)
 *   `POST /v1/platform/deletion-requests/{id}/reject` reject   → `rejected`
 *   `GET  /v1/platform/deletion-requests/{id}`        poll     → the handle, and the tombstone id
 *                                                                once there is one
 *
 * Three properties the route owns because nothing below it can.
 *
 * **The request id is generated here, and the POST requires an idempotency key.** The store is
 * idempotent on `request_id`, so a caller-chosen id would be the natural handle — but a caller who
 * picked an id another tenant's request already held would be *handed that request back*, which turns
 * an id collision into a cross-tenant disclosure. Generated here it cannot collide, and the gateway's
 * idempotency layer is what makes the retry return the same handle. The same reasoning ADR-0320 used
 * to refuse a caller-supplied tombstone id.
 *
 * **Submitting and verifying are different grants, and the verifier may not be the submitter.**
 * Verification is the platform attesting that the subject's identity was checked; the person who typed
 * the request in cannot also be the one who attests the check passed. Note this is *not* the pipeline's
 * four-eyes — that one is between the executor and the approver of the deletion itself, and the runner
 * supplies both.
 *
 * **The deadline is computed here, not accepted from the body.** GDPR Article 12(3) gives one month,
 * extendable to three; the contract caps it and would refuse a longer one, so a body field would only
 * ever let a caller ask for a shorter deadline than the platform committed to — or trip a contract
 * refusal on a typo. `--deletion-request-deadline-days` sets it per deployment instead.
 */

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Mirrors the column's CHECK and the store's guard, so a generated id cannot fail downstream. */
const REQUEST_ID_RE = /^dreq_[A-Za-z0-9_-]{8,40}$/;

export const DEFAULT_DEADLINE_DAYS = 30;

/** Structural mirror of a `GdprDeletionRequest`, so the route layer imports no contracts package. */
export interface DeletionRequestLike {
  readonly id: string;
  readonly tenantId: string;
  readonly subjectIdentifier: string;
  readonly legalBasis: string;
  readonly status: string;
  readonly submittedAt: string;
  readonly submittedBy: string;
  readonly deadlineAt: string;
  readonly verificationMethod: string | null;
  readonly verifiedAt: string | null;
  readonly verifiedBy: string | null;
  readonly inProgressAt: string | null;
  readonly completedAt: string | null;
  readonly completionSha256: string | null;
  readonly rejectedAt: string | null;
  readonly tombstoneId: string | null;
  /**
   * Why the last attempt handed the request back to `verified` (ADR-0453), and when the runner may
   * claim it again (ADR-0458). Optional because a store that predates either answers neither, and
   * an absent field is rendered `null` — *never attempted*, which is what such a request is.
   */
  readonly lastAttemptRefusal?: string;
  readonly releaseCount?: number;
  readonly retryNotBefore?: string;
}

/**
 * Moves a tenant row between lifecycle states as a deletion request advances.
 *
 * Two methods rather than one `setStatus(tenantId, status)`, because the two are authorised by
 * different facts and a single setter would make the route the place that decides which state a
 * rejection restores. `restore` also has to answer "restore to *what*" — a tenant suspended for
 * non-payment while its deletion request was pending must not come back `active` — and that is a
 * question for whatever implements this, not for the route.
 */
export interface TenantStateMover {
  markPendingDeletion(tenantId: string): Promise<TenantMoveOutcome>;
  restore(tenantId: string): Promise<TenantMoveOutcome>;
}

/**
 * What one guarded tenant move did, and what it moved *out of*.
 *
 * `fromState` is here because the lifecycle trail needs it and nothing else can answer: the route
 * does not read `meta.tenants`, and re-reading it after the move would be reading the state the move
 * produced — while reading it before would open a window in which the trail records a source state
 * the predicate did not match. So the mover, which issued the statement, reports it.
 *
 * `moved: false` with `fromState: null` is a **no-match**, not a failure: the tenant was not in one
 * of the transition's source states. Nothing transitioned, so there is nothing to record.
 */
export interface TenantMoveOutcome {
  readonly moved: boolean;
  readonly fromState: TenantLifecycleState | null;
}

/** Structural mirror of a `ReconciliationResult` (ADR-0322, ADR-0323). */
export interface ReconciliationLike {
  readonly requestId: string;
  readonly tenantId: string;
  readonly verdict: string;
  readonly tombstoneId: string | null;
  readonly tombstoneIds: readonly string[];
  readonly evidence: {
    readonly ok: boolean;
    readonly defects: readonly string[];
    readonly matchesAttestations: boolean | null;
  } | null;
  readonly applied: boolean;
  readonly tenantRetired: boolean | null;
  readonly strandedForMs: number;
  readonly detail: string | null;
}

/** Structural mirror of an `EvidenceAudit` — a completed request whose proof no longer stands up. */
export interface EvidenceAuditLike {
  readonly requestId: string;
  readonly tenantId: string;
  readonly tombstoneId: string;
  readonly present: boolean;
  readonly digestMatches: boolean;
  readonly check: {
    readonly ok: boolean;
    readonly defects: readonly string[];
    readonly matchesAttestations: boolean | null;
  } | null;
  readonly detail: string;
}

/** The slice of `DeletionReconciler` the reconcile route drives. */
export interface DeletionReconcilerLike {
  assess(request: DeletionRequestLike): Promise<ReconciliationLike>;
  reconcileOne(
    request: DeletionRequestLike,
    opts?: { readonly applyNeverCommitted?: boolean },
  ): Promise<ReconciliationLike>;
  /** Completed requests whose proof no longer stands up (ADR-0323). Findings only. */
  auditCompleted(limit?: number): Promise<readonly EvidenceAuditLike[]>;
  /**
   * Every tombstone, whether or not a request names one (ADR-0327). Findings only.
   *
   * Optional on the mirror, unlike `auditCompleted`, because this route is the only caller and a
   * deployment on an older store should mount the rest rather than fail to mount at all.
   */
  auditTombstones?(input?: {
    readonly limit?: number;
    readonly afterTombstoneId?: string | null;
  }): Promise<TombstoneAuditPageLike>;
}

/** The slice of `TombstoneAudit` this route serves. Structural, so it imports no store type. */
export interface TombstoneAuditLike {
  readonly tombstoneId: string;
  readonly tenantId: string;
  readonly reference: string;
  readonly relatedDeletionRequestId: string | null;
  readonly detail: string;
}

export interface TombstoneAuditPageLike {
  readonly examined: number;
  readonly findings: readonly TombstoneAuditLike[];
  /**
   * Rows the store read and could not represent (ADR-0373). **Required**, and not expressible as a
   * `TombstoneAuditLike`: that shape carries a reference state and a `verifyStoredEvidence` verdict,
   * neither of which can be computed for a row nobody could parse.
   *
   * Spelled inline the way `stranded`'s reporter row is, so this file still imports no store type —
   * `kernel-pg`'s `UnreadableRow`, whose identity is the best-effort handle read off the refused row
   * and is `null` when that column is itself what the contract refused.
   *
   * The member was missing from this mirror for one commit, and a missing member on a structural
   * mirror does not fail to compile — it *discards* the field. So the route answered `clean: true`
   * over a page that had just reported a proof it could not read, and recorded that claim in the
   * forensic trail, where the same database state used to reach the `catch` below and 503. Where a
   * sweep's purpose is to find defective rows, an unreadable row is the finding.
   */
  readonly unreadable: readonly { readonly identity: string | null; readonly detail: string }[];
  readonly nextAfterTombstoneId: string | null;
}

/** The slice of `PostgresDeletionRequestStore` these routes drive. */
export interface DeletionRequestStoreLike {
  submit(input: {
    readonly requestId: string;
    readonly tenantId: string;
    readonly subjectIdentifier: string;
    readonly legalBasis: string;
    readonly submittedBy: string;
    readonly submittedAt: string;
    readonly deadlineAt: string;
    readonly retentionObligations?: readonly string[];
    readonly notes?: string;
  }): Promise<DeletionRequestLike>;
  read(requestId: string): Promise<DeletionRequestLike | null>;
  transition(
    requestId: string,
    to: string,
    fields: {
      readonly at: string;
      readonly verifiedBy?: string;
      readonly verificationMethod?: string;
      readonly rejectedReason?: string;
    },
  ): Promise<DeletionRequestLike | null>;
  /**
   * Requests left `in_progress` since before `olderThan` (ADR-0322).
   *
   * `onUnreadable` is required and precedes `limit`, mirroring the store: a sweep that drops a row
   * the contract refused is indistinguishable from a sweep that found nothing, and the row it would
   * drop is a completed Article 17 erasure whose request record has stopped being readable.
   */
  stranded(
    olderThan: string,
    onUnreadable: (row: { readonly requestId: string | null; readonly detail: string }) => void,
    limit?: number,
  ): Promise<readonly DeletionRequestLike[]>;
  /**
   * Article 12(3)'s extension, applied to `deadlineAt` in place (ADR-0387). `null` means somebody
   * else moved or extended it first. Throws a refusal carrying `refusal` for a plan that does not
   * hold — already answered, already extended, past the cap, no reason.
   */
  extendDeadline(
    requestId: string,
    input: {
      readonly deadlineAt: string;
      readonly deadlineExtendedAt: string;
      readonly deadlineExtensionReason: string;
    },
  ): Promise<DeletionRequestLike | null>;
}

/** One unanswered request on the operator's pending list, with its Article 12(3) standing. */
export interface PendingRequestLike {
  readonly request: DeletionRequestLike;
  readonly assessment: {
    readonly standing: string;
    readonly deadlineAt: string;
    readonly msPastDeadline: number | null;
    readonly extendedAt: string | null;
  };
}

export interface PendingPageLike {
  readonly requests: readonly PendingRequestLike[];
  readonly unreadable: readonly { readonly requestId: string | null; readonly detail: string }[];
  readonly complete: boolean;
  readonly warningDays: number;
}

export const DELETION_REQUEST_SUBMITTED_OPERATION = "platform.deletion_request_submitted";
export const DELETION_REQUEST_VERIFIED_OPERATION = "platform.deletion_request_verified";
export const DELETION_REQUEST_REJECTED_OPERATION = "platform.deletion_request_rejected";
export const DELETION_REQUEST_READ_OPERATION = "platform.deletion_request_read";
export const DELETION_REQUEST_RECONCILED_OPERATION = "platform.deletion_request_reconciled";
export const DELETION_EVIDENCE_AUDITED_OPERATION = "platform.deletion_evidence_audited";
/** The sweep that starts from the tombstone table rather than from a request (ADR-0327). */
export const TOMBSTONE_SWEEP_AUDITED_OPERATION = "platform.tombstone_sweep_audited";
export const DELETION_REQUESTS_STRANDED_READ_OPERATION = "platform.deletion_requests_stranded_read";
export const DELETION_REQUESTS_PENDING_READ_OPERATION = "platform.deletion_requests_pending_read";
export const DELETION_REQUEST_DEADLINE_EXTENDED_OPERATION =
  "platform.deletion_request_deadline_extended";

export interface DeletionRequestEvent {
  readonly tenantId: string;
  readonly requestId: string;
  readonly principalId: string;
  readonly operation: string;
  readonly status: string;
  readonly tombstoneId: string | null;
  readonly detail: string | null;
  readonly at: string;
}

export type DeletionRequestRecorder = (event: DeletionRequestEvent) => Promise<void>;

export interface DeletionRequestRoutesContext {
  readonly store: DeletionRequestStoreLike;
  /**
   * What this route does with a stranded row the contract refused.
   *
   * **Required**, for the reason the store's own reporter is: a default that drops the row silently
   * is the defect restated as a default. This route's audience is an operator reading
   * `GET .../stranded` to find requests a failed run left behind, so a row that cannot be
   * represented is the most interesting kind of finding on that page and the one a silent drop
   * would hide.
   */
  readonly onUnreadableRequest: (row: {
    readonly requestId: string | null;
    readonly detail: string;
  }) => void;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Roles permitted to submit a request. Fail-closed: empty ⇒ nobody. */
  readonly submitRoles: ReadonlySet<string>;
  /** Roles permitted to verify or reject one. Fail-closed, and separate from submitting. */
  readonly verifyRoles: ReadonlySet<string>;
  /** Roles permitted to poll a handle. Defaults to the union of the two above. */
  readonly readRoles?: ReadonlySet<string>;
  /**
   * Moves the **tenant row** alongside the request (ADR-0334). Absent ⇒ the request's status is the
   * only record, which is what every deployment had: `meta.tenants.status` could not hold
   * `pending_deletion` at all, so a tenant whose erasure was verified and queued sat `active` and
   * went on accepting writes into data that was about to be destroyed.
   *
   * The request's transition is the authoritative act — it carries the in-predicate guard, the
   * four-eyes rule and the audit row — and this is its consequence, so it runs **after** and its
   * failure is *reported* on the handle rather than thrown. ADR-0320's rule: a verify that moved the
   * request and could not move the tenant has happened, and answering 500 would say otherwise;
   * `tenantReadOnly: false` on the 202 is what tells an operator the window is still open.
   */
  readonly tenantState?: TenantStateMover;
  /**
   * Where the tenant move is recorded as a lifecycle transition. Optional, like `tenantState`, so a
   * deployment without it still verifies and rejects — and the response **says which**, because
   * `meta.tenant_lifecycle_events`' own protection note is that without it nothing in the database
   * distinguishes a tenant that was deleted from one that never existed. A trail quietly not written
   * is the defect, so `lifecycleRecorded` is `null` for "this deployment keeps no trail" and `false`
   * for "it keeps one and this transition is not in it".
   *
   * Appended **after** the request's transition and the tenant move, both of which are the
   * authoritative acts, and a failure here is *reported* rather than thrown: ADR-0320's rule — a
   * verify that moved the request and could not write its trail has happened, and a 5xx would say
   * otherwise.
   */
  readonly lifecycleEvents?: PostgresLifecycleEventStore;
  /** Event ids. A UUID, because the column is `UUID`; injectable so a test can name the row. */
  readonly newEventId?: () => string;
  readonly onLifecycleError?: (err: unknown, action: LifecycleAction) => void;
  /**
   * Reconciling a stranded request (ADR-0322). Absent ⇒ the two routes are not mounted at all, since
   * a reconciler is needed to serve them.
   */
  readonly reconciler?: DeletionReconcilerLike;
  /**
   * Roles permitted to reconcile. Fail-closed, and its own grant: the verdict comes from evidence,
   * but authorising the inference from an *absence* of evidence is a judgement.
   */
  readonly reconcileRoles?: ReadonlySet<string>;
  /**
   * Declares an incident for a finding the chain cannot raise (ADR-0324). Absent ⇒ nothing is
   * escalated from these routes, which is what a deployment without an alert policy gets.
   */
  readonly escalate?: (finding: EvidenceAuditLike) => Promise<void>;
  /**
   * The same, for a finding the **tombstone sweep** produced (ADR-0328).
   *
   * Separate from `escalate` because the input differs where it matters: a sweep finding names a
   * proof and may name no request at all, which is the whole reason the sweep exists. Escalated
   * even though a human triggered the look, for the reason `unproven` already carries — the
   * escalator is idempotent per episode, so re-running the sweep adopts rather than re-declares.
   */
  readonly escalateTombstone?: (finding: TombstoneAuditLike) => Promise<void>;
  /**
   * The same, for a verdict reached through `POST .../{id}/reconcile`. Separate from `escalate`
   * because the inputs genuinely differ — a finding always names a tombstone, a verdict need not —
   * and because a deployment may expose these routes without running the scheduler (ADR-0321), in
   * which case this is the only path that would ever see an `evidence_unverified`.
   */
  readonly escalateVerdict?: (result: ReconciliationLike) => Promise<void>;
  readonly deadlineDays?: number;
  /**
   * The subject tenant's configured IANA zone (`defaults.timezone`), which the deadline is counted in
   * (ADR-0600): the receipt day and the closing day are that zone's days. Absent, or answering nothing
   * usable, the deadline is counted in UTC and the answer says so (`deadlineZone`).
   */
  readonly tenantTimeZone?: (tenantId: string) => Promise<string | null | undefined>;
  /**
   * The runner's grace (C-04), so a verified request's handle says when it may first be executed.
   * Absent ⇒ the handle carries `executeNotBefore: null` — this deployment runs no grace-gated
   * runner, and the field says *not computed* rather than *now*.
   */
  readonly graceMs?: number;
  /**
   * The operator's pending list (H-20): every unanswered request with its Article 12(3) standing.
   * Absent ⇒ `GET …/pending` answers 501. Mounted behind `reconcileRoles`, the grant that already
   * reads which tenants' deletions are in doubt.
   */
  readonly pending?: (opts: { readonly limit: number }) => Promise<PendingPageLike>;
  readonly recordAction: DeletionRequestRecorder;
  readonly newRequestId?: () => string;
  readonly clock?: () => Date;
  readonly onRecordError?: (err: unknown, operation: string) => void;
}

export const SubmitDeletionRequestBodySchema = z
  .object({
    tenantId: z.string().regex(UUID_RE),
    subjectIdentifier: z.string().min(1).max(500),
    legalBasis: z.string().min(1).max(100).default("article_17_right_to_erasure"),
    /*
     * `submittedBy` used to stand here as free text, and the verify route's four-eyes rule compared
     * the verifier's principal against it — so the submitter could type any name and verify their
     * own request (H-05). The submitter is the authenticated credential now, recorded by this route;
     * who the request is *about* is `subjectIdentifier`, and how it arrived belongs in `notes`.
     */
    retentionObligations: z.array(z.string().min(1)).default(["none"]),
    notes: z.string().min(1).max(2000).optional(),
  })
  .strict();

/*
 * `verificationMethod` is the contract's own enum (ADR-0477). It was a free string here while
 * `GdprDeletionRequestSchema` holds it to `VERIFICATION_METHODS`, so an unknown method passed this
 * parse, reached the store, was refused by the contract on the way back, and was answered as a 409
 * `illegal_transition` — a claim about the request's *state* for what was a caller's typo.
 */
export const VerifyDeletionRequestBodySchema = z
  .object({ verificationMethod: z.enum(VERIFICATION_METHODS) })
  .strict();

/**
 * The refusal a credential naming no person gets on the two routes that record a person (ADR-0477).
 * `submittedBy` and `verifiedBy` are the two sides of this flow's four-eyes rule, and a bare
 * `key:role:tenant` api-key resolves as a `service_account` on the one shared `DEFAULT_PRINCIPAL_ID`
 * (ADR-0331) — so two such keys were the *same* principal to the rule, and a key whose holder
 * submitted could not be told from one whose holder verified. The remedy is a credential that names
 * somebody, which is why the detail names both forms and no flag.
 */
export const PRINCIPAL_NAMES_NO_PERSON_DETAIL =
  "this route records who acted, and this credential names no person; sign in, or use an api-key spec of the form key:role:tenant:<principal-uuid> naming a provisioned meta.users id";

function principalNamesNoPerson(): HandlerOutput {
  return json(403, {
    error: "principal_names_no_person",
    detail: PRINCIPAL_NAMES_NO_PERSON_DETAIL,
  });
}

function invalidBody(issues: readonly z.ZodIssue[]): HandlerOutput {
  const method = issues.find((i) => i.path[0] === "verificationMethod");
  if (method !== undefined) {
    return json(400, {
      error: "invalid_verification_method",
      detail: `verificationMethod must be one of: ${VERIFICATION_METHODS.join(", ")}`,
      allowed: VERIFICATION_METHODS,
    });
  }
  return json(400, {
    error: "invalid_request",
    detail: issues.map((i) => `${i.path.join(".")}: ${i.message}`),
  });
}

export const RejectDeletionRequestBodySchema = z
  .object({ reason: z.string().min(1).max(500) })
  .strict();

export const ExtendDeadlineBodySchema = z
  .object({
    deadlineAt: z.string().datetime({ offset: true }),
    reason: z.string().trim().min(1).max(500),
  })
  .strict();

const PENDING_LIMIT_MAX = 500;
const DEADLINE_STANDINGS_SET: ReadonlySet<string> = new Set(DEADLINE_STANDINGS);

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function rolesOf(
  ctx: DeletionRequestRoutesContext,
  principal: ResolvedPrincipal | null,
): readonly string[] {
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  return [primaryRole, ...(secondaryRoles ?? [])];
}

function allowed(
  ctx: DeletionRequestRoutesContext,
  principal: ResolvedPrincipal | null,
  grant: ReadonlySet<string>,
): boolean {
  if (grant.size === 0) return false;
  return rolesOf(ctx, principal).some((r) => grant.has(r));
}

function readGrant(ctx: DeletionRequestRoutesContext): ReadonlySet<string> {
  return ctx.readRoles ?? new Set([...ctx.submitRoles, ...ctx.verifyRoles]);
}

/** A `dreq_…` id the column's CHECK accepts, from a UUID's hex. */
export function newRequestId(uuid: string): string {
  const id = `dreq_${uuid.replace(/-/g, "").slice(0, 32)}`;
  if (!REQUEST_ID_RE.test(id)) {
    throw new Error(`generated deletion request id is invalid: ${JSON.stringify(id)}`);
  }
  return id;
}

function releaseReasonsView(value: string | undefined): {
  readonly lastAttemptRefusal: string | null;
  readonly lastAttemptRefusalWithheld: boolean;
} {
  if (value === undefined) return { lastAttemptRefusal: null, lastAttemptRefusalWithheld: false };
  return RELEASE_REASONS_RE.test(value)
    ? { lastAttemptRefusal: value, lastAttemptRefusalWithheld: false }
    : { lastAttemptRefusal: null, lastAttemptRefusalWithheld: true };
}

/**
 * The handle. Everything a caller needs to know whether the deletion has happened and, once it has,
 * to find the receipt — which is the whole reason the flow became asynchronous (ADR-0320, ADR-0321).
 */
export function requestHandle(
  request: DeletionRequestLike,
  graceMs?: number,
): Record<string, unknown> {
  return {
    requestId: request.id,
    tenantId: request.tenantId,
    status: request.status,
    legalBasis: request.legalBasis,
    submittedAt: request.submittedAt,
    submittedBy: request.submittedBy,
    deadlineAt: request.deadlineAt,
    verificationMethod: request.verificationMethod,
    verifiedAt: request.verifiedAt,
    verifiedBy: request.verifiedBy,
    inProgressAt: request.inProgressAt,
    completedAt: request.completedAt,
    rejectedAt: request.rejectedAt,
    // The join ADR-0321 added: `completionSha256` commits to the proof and cannot find it.
    tombstoneId: request.tombstoneId,
    completionSha256: request.completionSha256,
    terminal: request.status === "completed" || request.status === "rejected",
    // The retry history (ADR-0458). `lastAttemptRefusal` is surfaced only when it is `stage/reason`
    // codes joined by "; " (`RELEASE_REASONS_RE`). This binary's release refuses any other shape, but
    // the column admits any non-empty text and other writers exist — a hand-run UPDATE, the app role's
    // own UPDATE grant on the table, a row from an earlier binary — so the shape is checked again here,
    // where the value leaves, and anything else is withheld rather than echoed: free text can name a
    // tenant, a table or a figure. Withheld is said apart from absent, which means never released.
    ...releaseReasonsView(request.lastAttemptRefusal),
    releaseCount: request.releaseCount ?? null,
    retryNotBefore: request.retryNotBefore ?? null,
    // When the runner may first execute a verified request, and until then `POST …/reject` cancels
    // it (C-04). `null` before verification, after the run, and where this deployment has no
    // grace-gated runner to say it for.
    executeNotBefore:
      graceMs !== undefined && request.status === "verified"
        ? deletionExecuteNotBefore(request, graceMs)
        : null,
  };
}

async function record(
  ctx: DeletionRequestRoutesContext,
  event: DeletionRequestEvent,
): Promise<void> {
  try {
    await ctx.recordAction(event);
  } catch (err) {
    // Unlike the erasure's recorder, nothing has been destroyed at this point — a submitted or
    // verified request is a piece of bookkeeping, and refusing it because the audit line failed would
    // block the flow without protecting anything.
    ctx.onRecordError?.(err, event.operation);
  }
}

function buildSubmitHandler(ctx: DeletionRequestRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!allowed(ctx, principal, ctx.submitRoles)) {
      return json(403, {
        error: "forbidden",
        detail: "submitting a deletion request is not granted to this role",
      });
    }
    // After the grant check, so a caller with no grant learns nothing about how their credential
    // resolves; before the body, so nothing about the request is read for an act nobody can sign.
    const submitter = principalUserId(principal);
    if (submitter === null) return principalNamesNoPerson();
    const body = input.parsedBody;
    if (typeof body === "object" && body !== null && "submittedBy" in body) {
      // Refused rather than ignored (ADR-0331's rule): a client sending it believes it chose the
      // submitter, and the four-eyes rule depends on that name being the credential's.
      return json(400, {
        error: "submitter_is_the_credential",
        detail:
          "submittedBy is recorded from the authenticated caller and may not be supplied; put how the request arrived in notes",
      });
    }
    const parsed = SubmitDeletionRequestBodySchema.safeParse(body ?? {});
    if (!parsed.success) {
      return json(400, {
        error: "invalid_request",
        detail: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
    }
    const now = (ctx.clock ?? ((): Date => new Date()))();
    const at = now.toISOString();
    const days = ctx.deadlineDays ?? DEFAULT_DEADLINE_DAYS;
    // Counted from the receipt day on the subject tenant's calendar and ending with the expiry of the
    // closing day there (ADR-0600), where it was `now + days × 24h` — an instant that ended the period
    // mid-day and read the receipt day in no zone at all.
    let zone: DeadlineZone;
    try {
      zone = deadlineZoneOf(
        ctx.tenantTimeZone === undefined ? null : await ctx.tenantTimeZone(parsed.data.tenantId),
      );
    } catch {
      zone = { timeZone: "UTC", source: "utc_unreadable" };
    }
    const deadlineAt = localDayDeadline(now, days, zone.timeZone);
    const requestId = (ctx.newRequestId ?? (() => newRequestId(crypto.randomUUID())))();

    let request: DeletionRequestLike;
    try {
      request = await ctx.store.submit({
        requestId,
        tenantId: parsed.data.tenantId,
        subjectIdentifier: parsed.data.subjectIdentifier,
        legalBasis: parsed.data.legalBasis,
        submittedBy: submitter,
        submittedAt: at,
        deadlineAt,
        retentionObligations: parsed.data.retentionObligations,
        ...(parsed.data.notes !== undefined ? { notes: parsed.data.notes } : {}),
      });
    } catch (err) {
      // The contract refuses an unknown legal basis or retention obligation, and Article 12(3) caps
      // the deadline. A 400 rather than a 500: the body is what is wrong.
      return json(400, { error: "invalid_request", detail: messageOf(err) });
    }

    await record(ctx, {
      tenantId: request.tenantId,
      requestId: request.id,
      principalId: principal.principalId,
      operation: DELETION_REQUEST_SUBMITTED_OPERATION,
      status: request.status,
      tombstoneId: null,
      detail: request.subjectIdentifier,
      at,
    });
    return json(201, { ...requestHandle(request, ctx.graceMs), deadlineZone: zone });
  };
}

function buildVerifyHandler(ctx: DeletionRequestRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!allowed(ctx, principal, ctx.verifyRoles)) {
      return json(403, {
        error: "forbidden",
        detail: "verifying a deletion request is not granted to this role",
      });
    }
    const verifier = principalUserId(principal);
    if (verifier === null) return principalNamesNoPerson();
    const requestId = input.params["id"] ?? "";
    if (!REQUEST_ID_RE.test(requestId)) {
      return json(400, { error: "invalid_request", detail: "request id must be a dreq_… id" });
    }
    const parsed = VerifyDeletionRequestBodySchema.safeParse(input.parsedBody ?? {});
    if (!parsed.success) return invalidBody(parsed.error.issues);
    const existing = await ctx.store.read(requestId).catch(() => undefined);
    if (existing === undefined) {
      return json(503, {
        error: "request_unreadable",
        detail: "a stored deletion request could not be read; do not treat this as an absence",
      });
    }
    if (existing === null) return json(404, { error: "not_found" });
    if (existing.submittedBy === verifier) {
      // Verification is the platform attesting that the subject's identity was checked. The person who
      // typed the request in cannot also be the one who attests the check passed.
      return json(403, {
        error: "four_eyes_required",
        detail: "the verifier must not be the submitter of the request",
      });
    }

    const at = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    let moved: DeletionRequestLike | null;
    try {
      moved = await ctx.store.transition(requestId, "verified", {
        at,
        verifiedBy: verifier,
        verificationMethod: parsed.data.verificationMethod,
      });
    } catch (err) {
      // `illegal_transition` — a request already verified, completed or rejected. A 409, because
      // nothing is broken and the current state is the answer.
      return json(409, { error: "illegal_transition", detail: messageOf(err) });
    }
    if (moved === null) {
      // The in-predicate re-assertion did not match: somebody moved it between the read and the write.
      return json(409, {
        error: "concurrent_modification",
        detail: "the request changed status while this verification was in flight",
      });
    }

    await record(ctx, {
      tenantId: moved.tenantId,
      requestId: moved.id,
      principalId: principal.principalId,
      operation: DELETION_REQUEST_VERIFIED_OPERATION,
      status: moved.status,
      tombstoneId: null,
      detail: parsed.data.verificationMethod,
      at,
    });
    // The tenant goes read-only here, which is the point of the state existing: between this moment
    // and the runner's commit the tenant is serving data that is about to be destroyed.
    const readOnly = await moveTenant(ctx, "markPendingDeletion", moved.tenantId);
    // Last, because it is the record of the two acts above and not one of them.
    const lifecycleRecorded = await recordTenantLifecycle(ctx, {
      tenantId: moved.tenantId,
      action: "schedule_deletion",
      fromState: readOnly.fromState,
      occurredAt: at,
      reason: `deletion request ${moved.id} verified`,
      actorUserId: principal.principalId,
    });
    // Verified is the queue: nothing here runs the deletion, and a 202 says so.
    return json(202, {
      ...requestHandle(moved, ctx.graceMs),
      tenantReadOnly: readOnly.claim,
      lifecycleRecorded,
    });
  };
}

/**
 * Runs one side of the tenant move and answers whether it landed. `null` means no mover is
 * configured at all, which is a different fact from a mover that failed and is reported as such —
 * `false` says the window is open and somebody should look, `null` says this deployment does not
 * move tenant rows.
 */
async function moveTenant(
  ctx: DeletionRequestRoutesContext,
  method: keyof TenantStateMover,
  tenantId: string,
): Promise<{ readonly claim: boolean | null; readonly fromState: TenantLifecycleState | null }> {
  const mover = ctx.tenantState;
  if (mover === undefined) return { claim: null, fromState: null };
  try {
    const outcome = await mover[method](tenantId);
    // `true` through a no-match is the existing claim and stays: the source sets are chosen so the
    // complement of each already satisfies what `tenantReadOnly` / `tenantRestored` assert. What a
    // no-match does change is the trail, which has nothing to record — hence `fromState: null`.
    return { claim: true, fromState: outcome.fromState };
  } catch (err) {
    console.error(`[deletion-request] tenant ${method} failed for ${tenantId}: ${messageOf(err)}`);
    return { claim: false, fromState: null };
  }
}

/**
 * The three fields `recordTenantLifecycle` reads, so the synchronous deletion route — which restores a
 * tenant after a refused deletion — writes its trail through this one spelling rather than a second.
 */
export type TenantLifecycleTrail = Pick<
  DeletionRequestRoutesContext,
  "lifecycleEvents" | "newEventId" | "onLifecycleError"
>;

/**
 * Appends one lifecycle event for a tenant move that actually happened, and never fails the request.
 *
 * Three answers rather than two, following `moveTenant`'s own precedent in this file: `null` is "this
 * deployment keeps no trail", `false` is "it keeps one and this transition is not in it", `true` is
 * recorded. Collapsing the first two would reproduce in the response the very confusion the table
 * exists to resolve.
 *
 * `fromState === null` means no row moved, and then there is nothing to record — not a failure, so it
 * reports `false` beside a `tenantReadOnly` that already explains why.
 *
 * The trigger is `customer_request` for both verify and reject: an Article 17 request *is* a data
 * subject request, and the alternatives that read as more official — `compliance_directive` among
 * them — are in `PROTECTED_TRIGGERS`, which the contract requires a `relatedIncidentId` for. These
 * routes hold no incident and must not name a trigger they cannot substantiate.
 */
export async function recordTenantLifecycle(
  ctx: TenantLifecycleTrail,
  input: {
    readonly tenantId: string;
    readonly action: LifecycleAction;
    readonly fromState: TenantLifecycleState | null;
    readonly occurredAt: string;
    readonly reason: string;
    readonly actorUserId: string;
    /** The log line's tag, so a failure names the surface that moved the tenant. */
    readonly source?: string;
  },
): Promise<boolean | null> {
  const store = ctx.lifecycleEvents;
  if (store === undefined) return null;
  if (input.fromState === null) return false;
  try {
    await store.append(
      lifecycleEventFor({
        id: (ctx.newEventId ?? ((): string => crypto.randomUUID()))(),
        tenantId: input.tenantId,
        action: input.action,
        fromState: input.fromState,
        trigger: "customer_request",
        occurredAt: input.occurredAt,
        reason: input.reason,
        actorUserId: input.actorUserId,
      }),
    );
    return true;
  } catch (err) {
    ctx.onLifecycleError?.(err, input.action);
    console.error(
      `[${input.source ?? "deletion-request"}] lifecycle ${input.action} for ${input.tenantId} not recorded: ${messageOf(err)}`,
    );
    return false;
  }
}

function buildRejectHandler(ctx: DeletionRequestRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!allowed(ctx, principal, ctx.verifyRoles)) {
      return json(403, {
        error: "forbidden",
        detail: "rejecting a deletion request is not granted to this role",
      });
    }
    const requestId = input.params["id"] ?? "";
    if (!REQUEST_ID_RE.test(requestId)) {
      return json(400, { error: "invalid_request", detail: "request id must be a dreq_… id" });
    }
    const parsed = RejectDeletionRequestBodySchema.safeParse(input.parsedBody ?? {});
    if (!parsed.success) {
      return json(400, {
        error: "invalid_request",
        detail: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
    }
    const at = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    let moved: DeletionRequestLike | null;
    try {
      moved = await ctx.store.transition(requestId, "rejected", {
        at,
        rejectedReason: parsed.data.reason,
      });
    } catch (err) {
      return json(409, { error: "illegal_transition", detail: messageOf(err) });
    }
    if (moved === null) {
      return json(409, {
        error: "concurrent_modification",
        detail: "the request changed status while this rejection was in flight",
      });
    }
    await record(ctx, {
      tenantId: moved.tenantId,
      requestId: moved.id,
      principalId: principal.principalId,
      operation: DELETION_REQUEST_REJECTED_OPERATION,
      status: moved.status,
      tombstoneId: null,
      detail: parsed.data.reason,
      at,
    });
    // `verified -> rejected` is a permitted request transition, so a rejection can arrive for a
    // tenant this flow already made read-only. Restoring is conditional on the tenant actually
    // being in `pending_deletion` — the mover decides that, not this route.
    const restored = await moveTenant(ctx, "restore", moved.tenantId);
    // `restore` and **not** `cancel_deletion`, which is the action whose name fits and whose target
    // state does not: `ACTION_TARGET_STATE.cancel_deletion` is `archived`, while a rejected request
    // returns the tenant to `active` on ADR-0334's stated grounds that routing through `archived`
    // would cost a tenant their write access for somebody else's mistake. So the action that *means*
    // "the deletion was cancelled" cannot express what this route does, and `cancel_deletion` is
    // declared to have no producer rather than being bent to fit.
    const lifecycleRecorded = await recordTenantLifecycle(ctx, {
      tenantId: moved.tenantId,
      action: "restore",
      fromState: restored.fromState,
      occurredAt: at,
      reason: `deletion request ${moved.id} rejected`,
      actorUserId: principal.principalId,
    });
    return json(200, {
      ...requestHandle(moved, ctx.graceMs),
      tenantRestored: restored.claim,
      lifecycleRecorded,
    });
  };
}

function buildReadHandler(ctx: DeletionRequestRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!allowed(ctx, principal, readGrant(ctx))) {
      return json(403, {
        error: "forbidden",
        detail: "reading a deletion request is not granted to this role",
      });
    }
    const requestId = input.params["id"] ?? "";
    if (!REQUEST_ID_RE.test(requestId)) {
      return json(400, { error: "invalid_request", detail: "request id must be a dreq_… id" });
    }
    let request: DeletionRequestLike | null;
    try {
      request = await ctx.store.read(requestId);
    } catch {
      // The store re-parses every row (ADR-0289), so a throw can mean a stored request no longer
      // satisfies its contract. Reporting that as a 404 would read as "no such request", which is the
      // opposite of true — and this is the route a caller polls to learn whether a deletion happened.
      return json(503, {
        error: "request_unreadable",
        detail: "a stored deletion request could not be read; do not treat this as an absence",
      });
    }
    if (request === null) return json(404, { error: "not_found" });
    const at = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    await record(ctx, {
      tenantId: request.tenantId,
      requestId: request.id,
      principalId: principal.principalId,
      operation: DELETION_REQUEST_READ_OPERATION,
      status: request.status,
      tombstoneId: request.tombstoneId,
      detail: null,
      at,
    });
    return json(200, requestHandle(request, ctx.graceMs));
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export const ReconcileDeletionRequestBodySchema = z
  .object({
    /**
     * Authorises applying the one verdict the evidence does not establish: marking the request
     * `rejected` because *no* tombstone names it. An absence is an inference — "not committed" and
     * "not committed yet" look identical — so it belongs to an operator looking at the row, never to
     * a default. The conclusive verdict is applied regardless of this flag.
     */
    acceptNeverCommitted: z.boolean().default(false),
  })
  .strict();

function buildStrandedHandler(ctx: DeletionRequestRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!allowed(ctx, principal, ctx.reconcileRoles ?? new Set())) {
      return json(403, {
        error: "forbidden",
        detail: "reconciling deletion requests is not granted to this role",
      });
    }
    const reconciler = ctx.reconciler;
    if (reconciler === undefined) return json(501, { error: "reconciliation_unavailable" });
    // Same rule as `unproven`: a privileged read is recorded against the *reader's* own tenant, and
    // an unrecordable one is refused rather than served unaudited (ADR-0313). A platform-scope audit
    // row exists since ADR-0331 and is deliberately NOT used here — see `AuditReadEvent.readerTenantId`
    // for why a human's read belongs in their tenant's trail and an unattributable one is refused.
    const readerTenant = principal.tenantId;
    if (readerTenant === null) {
      return json(503, {
        error: "audit_unrecordable",
        detail: "this read is recorded against the reader's tenant, and none could be resolved",
      });
    }
    const now = (ctx.clock ?? ((): Date => new Date()))();
    let stranded: readonly DeletionRequestLike[];
    // Collected for the RESPONSE as well as reported to the deployment, and the two are different
    // audiences rather than a duplication. The reporter is where a standing condition belongs; this
    // body is read by the one caller who can act on it, and this route's whole purpose is to find
    // the requests a failed run left behind — so a row the contract refused is the most interesting
    // kind on the page and a silently-short list would hide exactly it. Before the store stopped
    // throwing per row the page was not short, it was a 503; now it would be short and look
    // complete, which is the worse of the two (ADR-0345's rule that a withheld row must leave the
    // response able to say so).
    const unreadable: Array<{ requestId: string | null; detail: string }> = [];
    try {
      stranded = await ctx.store.stranded(
        now.toISOString(),
        (row) => {
          unreadable.push({ ...row });
          ctx.onUnreadableRequest(row);
        },
        50,
      );
    } catch {
      // Now reachable only for a failure of the read ITSELF — the connection, the policy, the
      // elevation — because a single unrepresentable row no longer escapes the store's own mapping.
      // The sentence changed with the cause: it used to say "a stored deletion request could not be
      // read", which was true when one bad row threw out of `.map()` and is the wrong diagnosis for
      // what reaches this catch today. "Do not treat this as an absence" is the half that survives
      // and is the half that matters, since the caller is deciding whether anything is stranded.
      return json(503, {
        error: "requests_unreadable",
        detail: "the stranded listing could not be read; do not treat this as an absence",
      });
    }
    // The verdict per row, writing nothing: a list is for looking at. Applying is the POST.
    const assessed = await Promise.all(
      stranded.map(async (request) => ({
        ...requestHandle(request, ctx.graceMs),
        reconciliation: await reconciler.assess(request),
      })),
    );
    // Recorded, which it was not before (ADR-0323 flagged its own inconsistency): this is a
    // privileged read over which tenants' deletions are in doubt, exactly like `unproven`. Same rule
    // for the reader's tenant, and the same refusal when none resolves.
    await record(ctx, {
      tenantId: readerTenant,
      requestId: assessed[0]?.reconciliation.requestId ?? "-",
      principalId: principal.principalId,
      operation: DELETION_REQUESTS_STRANDED_READ_OPERATION,
      status: assessed.length === 0 ? "none" : "stranded",
      tombstoneId: null,
      detail:
        unreadable.length === 0
          ? `${assessed.length.toString()} stranded`
          : `${assessed.length.toString()} stranded, ${unreadable.length.toString()} unreadable`,
      at: now.toISOString(),
    });
    // `unreadable` is always present and `[]` is the claim that every row in the window could be
    // represented — never omitted, because an absent field reads as "none" and is indistinguishable
    // from "nobody looked", which is this increment's own subject (ADR-0331).
    return json(200, { data: assessed, unreadable });
  };
}

function buildUnprovenHandler(ctx: DeletionRequestRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!allowed(ctx, principal, ctx.reconcileRoles ?? new Set())) {
      return json(403, {
        error: "forbidden",
        detail: "auditing deletion evidence is not granted to this role",
      });
    }
    const reconciler = ctx.reconciler;
    if (reconciler === undefined) return json(501, { error: "reconciliation_unavailable" });
    // Recorded against the reader's own tenant, although the findings may span several tenants or
    // none. Not because nowhere else is possible — ADR-0331 made a platform-scope row expressible —
    // but because this record is about a person, and their tenant's trail is where it is accountable
    // (see `AuditReadEvent.readerTenantId`). A reader with no resolvable tenant is refused rather
    // than recorded at platform scope, which would be an unattributable privileged read.
    const readerTenant = principal.tenantId;
    if (readerTenant === null) {
      return json(503, {
        error: "audit_unrecordable",
        detail: "this read is recorded against the reader's tenant, and none could be resolved",
      });
    }
    let findings: readonly EvidenceAuditLike[];
    // THE SAME GAP AS THE SWEEP'S, AND IT IS NOT CLOSED HERE — because it cannot be closed from this
    // file. `auditCompleted` returns findings alone and sends a row the contract refused to the
    // *constructor-level* `onUnreadableRequest` the deployment wired (`node.ts` → `console.error`),
    // so the refusals never reach this handler and `clean` below can read true over a completed
    // Article 17 request whose record has stopped being readable. ADR-0372-era, not new: the sweep's
    // copy was a regression because the store started reporting instead of throwing, where this one
    // has always had a reporter.
    //
    // Closing it is a signature change in `@crossengin/tenant-lifecycle-pg` — `auditCompleted`
    // returning its refusals beside its findings, the way `auditTombstones` now returns a page —
    // plus its callers. Adding a per-call reporter parameter to the mirror alone would be WORSE than
    // leaving it: the store would ignore the extra argument, the refusals would still go only to the
    // constructor's reporter, and this route would report `unreadable: []` — a falsely-true control
    // where today there is an honest silence (ADR-0337's direction). So it is declared, not papered.
    try {
      findings = await reconciler.auditCompleted(100);
    } catch {
      // The store re-parses every row, so a throw can mean a stored tombstone or request no longer
      // satisfies its contract — which is itself the finding this route exists to surface. An empty
      // list would read as "every completed deletion is provable", the opposite of what is known.
      return json(503, {
        error: "evidence_unreadable",
        detail: "the evidence could not be read; do not treat this as an absence of findings",
      });
    }
    const at = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    // Recorded even when clean: "we checked and found nothing" is the claim an auditor needs, and it
    // cannot be made from the absence of a log line.
    await record(ctx, {
      tenantId: readerTenant,
      requestId: findings[0]?.requestId ?? "-",
      principalId: principal.principalId,
      operation: DELETION_EVIDENCE_AUDITED_OPERATION,
      status: findings.length === 0 ? "clean" : "findings",
      tombstoneId: null,
      detail: `${findings.length.toString()} finding(s)`,
      at,
    });
    // Escalated even though a human triggered the look. This audit's whole purpose is to find a
    // compromise the chain cannot see, so one found gets an incident and a page regardless of who
    // was looking — and the escalator is idempotent per episode, so re-running the audit does not
    // declare again (ADR-0324).
    for (const finding of findings) {
      try {
        await ctx.escalate?.(finding);
      } catch (err) {
        ctx.onRecordError?.(err, DELETION_EVIDENCE_AUDITED_OPERATION);
      }
    }
    return json(200, { findings, clean: findings.length === 0 });
  };
}

/**
 * The `?after=` cursor, read the way the audit-read routes read a query parameter: off
 * `input.request`, which carries it, rather than off `HandlerInput`, which does not.
 */
function cursorParam(input: Parameters<Handler>[0]): string | null {
  const query = (input.request as { query?: Record<string, string | string[]> } | undefined)?.query;
  const raw = query?.["after"];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return first === undefined || first.length === 0 ? null : first;
}

/**
 * `GET /v1/platform/tombstones/unproven` — the sweep that starts from the proofs (ADR-0327).
 *
 * Both existing audit directions start from a *request*, so a tombstone written by the synchronous
 * `--tenant-deletion-routes` path — which has no request at all — was verified by nothing. That is
 * not a small hole: `verifyStoredEvidence` is the only detector for a tampered `scope`, because
 * nothing in the forensic chain commits to the scope (ADR-0323), so for those tombstones a rewritten
 * scope left every digest and the chain entry byte-identical and no code path looked.
 *
 * Paged, because the tombstone table only grows and a sweep that cannot be resumed is one that stops
 * being run. `?after=` carries the cursor the previous page returned.
 */
function buildTombstoneSweepHandler(ctx: DeletionRequestRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!allowed(ctx, principal, ctx.reconcileRoles ?? new Set())) {
      return json(403, {
        error: "forbidden",
        detail: "auditing deletion evidence is not granted to this role",
      });
    }
    const reconciler = ctx.reconciler;
    if (reconciler?.auditTombstones === undefined) {
      return json(501, { error: "reconciliation_unavailable" });
    }
    // ADR-0313's rule, as on `unproven`: the findings span tenants or none, the read is recorded
    // against the reader's own tenant, and an unrecordable privileged read is refused rather than
    // served unaudited. ADR-0331 does not change it; see `AuditReadEvent.readerTenantId`.
    const readerTenant = principal.tenantId;
    if (readerTenant === null) {
      return json(503, {
        error: "audit_unrecordable",
        detail: "this read is recorded against the reader's tenant, and none could be resolved",
      });
    }
    const after = cursorParam(input);
    let page: TombstoneAuditPageLike;
    try {
      page = await reconciler.auditTombstones({
        ...(after !== null && after.length > 0 ? { afterTombstoneId: after } : {}),
      });
    } catch {
      // The store re-parses every row, so a throw can itself be the finding. An empty list would
      // read as "every proof on file is sound", the opposite of what is known.
      return json(503, {
        error: "evidence_unreadable",
        detail: "the evidence could not be read; do not treat this as an absence of findings",
      });
    }
    const at = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    // One predicate, two readers. The body's `clean` and the audit row's `status` answer the same
    // question, and the regression ADR-0373 left here was that only one of them was ever going to be
    // corrected if the two were spelled separately — so they are not: `clean` is computed once and
    // the row's status is derived from the same two lengths. A refusal is reported under its own
    // status rather than folded into `findings`, because the detail beside it reads "0 finding(s)"
    // and a row claiming findings with none named is a different wrong answer; what matters is that
    // neither state is `clean`.
    const clean = page.findings.length === 0 && page.unreadable.length === 0;
    // Recorded even when clean, and recording the *examined* count is the point: "we verified 412
    // proofs and found nothing" is a claim an auditor can use, where the absence of a log line is
    // not (ADR-0323). The refusal count is appended rather than replacing the sentence, following
    // `stranded`: the plain form stays the plain form on the page that really found nothing.
    await record(ctx, {
      tenantId: readerTenant,
      requestId: page.findings[0]?.relatedDeletionRequestId ?? "-",
      principalId: principal.principalId,
      operation: TOMBSTONE_SWEEP_AUDITED_OPERATION,
      status: page.findings.length > 0 ? "findings" : clean ? "clean" : "unreadable",
      tombstoneId: page.findings[0]?.tombstoneId ?? null,
      detail:
        page.unreadable.length === 0
          ? `${page.examined.toString()} examined, ${page.findings.length.toString()} finding(s)`
          : `${page.examined.toString()} examined, ${page.findings.length.toString()} finding(s), ` +
            `${page.unreadable.length.toString()} unreadable`,
      at,
    });
    // Escalated even though a human asked, exactly as `unproven` does: this sweep's whole purpose
    // is to find a falsified proof the forensic chain cannot see, so one found gets an incident and
    // a page regardless of who was looking (ADR-0324, ADR-0328).
    //
    // The refusals are deliberately not escalated with them, and the reason is the escalator's own
    // shape rather than a judgement about severity: `escalateTombstone` takes a `TombstoneAuditLike`
    // and keys its episode on the tombstone id, while a refused row's identity is a best-effort
    // handle that may itself be the column the contract refused — so an episode keyed on it could
    // name the wrong row or no row. They reach the response and the audit line instead, which is
    // where this route's own caller acts on them.
    for (const finding of page.findings) {
      try {
        await ctx.escalateTombstone?.(finding);
      } catch (err) {
        ctx.onRecordError?.(err, TOMBSTONE_SWEEP_AUDITED_OPERATION);
      }
    }
    return json(200, {
      // Rows **verified**, and never rows read — so the refusals sit beside it rather than inside
      // it, which is the store's own split: `examined: 2` next to one refusal says what happened,
      // where `3` would claim an examination that did not occur (ADR-0371). They are beside
      // `findings` for the second reason in `TombstoneAuditPageLike`: a refused row cannot carry a
      // reference state or a verify verdict, so it is not expressible in that list.
      examined: page.examined,
      findings: page.findings,
      // Always present, and `[]` is the claim that every row on this page could be represented —
      // never omitted, because an absent field reads as "none" and is indistinguishable from
      // "nobody looked" (ADR-0331), as on `stranded`. The `detail` is safe to hand back: it is a
      // field path and an issue code, never a value off the row (`unreadableDetail`, ADR-0373).
      unreadable: page.unreadable,
      clean,
      nextAfter: page.nextAfterTombstoneId,
    });
  };
}

function buildReconcileHandler(ctx: DeletionRequestRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!allowed(ctx, principal, ctx.reconcileRoles ?? new Set())) {
      return json(403, {
        error: "forbidden",
        detail: "reconciling a deletion request is not granted to this role",
      });
    }
    const reconciler = ctx.reconciler;
    if (reconciler === undefined) return json(501, { error: "reconciliation_unavailable" });
    const requestId = input.params["id"] ?? "";
    if (!REQUEST_ID_RE.test(requestId)) {
      return json(400, { error: "invalid_request", detail: "request id must be a dreq_… id" });
    }
    const parsed = ReconcileDeletionRequestBodySchema.safeParse(input.parsedBody ?? {});
    if (!parsed.success) {
      return json(400, {
        error: "invalid_request",
        detail: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
    }
    let request: DeletionRequestLike | null;
    try {
      request = await ctx.store.read(requestId);
    } catch {
      return json(503, {
        error: "request_unreadable",
        detail: "a stored deletion request could not be read; do not treat this as an absence",
      });
    }
    if (request === null) return json(404, { error: "not_found" });

    const at = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    const result = await reconciler.reconcileOne(request, {
      applyNeverCommitted: parsed.data.acceptNeverCommitted,
    });
    await record(ctx, {
      tenantId: result.tenantId,
      requestId: result.requestId,
      principalId: principal.principalId,
      operation: DELETION_REQUEST_RECONCILED_OPERATION,
      status: result.verdict,
      tombstoneId: result.tombstoneId,
      detail: result.applied ? `applied: ${result.verdict}` : `assessed: ${result.verdict}`,
      at,
    });

    try {
      await ctx.escalateVerdict?.(result);
    } catch (err) {
      ctx.onRecordError?.(err, DELETION_REQUEST_RECONCILED_OPERATION);
    }

    let updated = request;
    if (result.applied) {
      const reread = await ctx.store.read(requestId).catch(() => null);
      if (reread !== null) updated = reread;
    }
    // 200 when something was written, 409 when a verdict needs an operator and nothing was: the
    // caller asked for a resolution and did not get one, and a 200 would read as "resolved".
    const status = result.applied ? 200 : 409;
    return json(status, { ...requestHandle(updated, ctx.graceMs), reconciliation: result });
  };
}

/**
 * `GET /v1/platform/deletion-requests/pending` — every request the data subject is still waiting
 * on, nearest deadline first, each with its Article 12(3) standing (H-20).
 *
 * The deadline sweep reports breaches to a log; until this route nothing *listed* the pending
 * requests, so an operator had no page to work the queue from. `?standing=` narrows the page to one
 * standing and an unknown one is a 400, never a dropped filter (ADR-0359: an ignored filter widens
 * the answer). Recorded against the reader's tenant like `stranded`, and refused when none resolves.
 */
function buildPendingHandler(ctx: DeletionRequestRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!allowed(ctx, principal, ctx.reconcileRoles ?? new Set())) {
      return json(403, {
        error: "forbidden",
        detail: "listing pending deletion requests is not granted to this role",
      });
    }
    const pending = ctx.pending;
    if (pending === undefined) return json(501, { error: "pending_list_unavailable" });
    const query: Readonly<Record<string, string | readonly string[]>> = input.request.query ?? {};
    const first = (v: string | readonly string[] | undefined): string | undefined =>
      typeof v === "string" ? v : v?.[0];
    const standing = first(query["standing"]);
    if (standing !== undefined && standing !== "" && !DEADLINE_STANDINGS_SET.has(standing)) {
      return json(400, {
        error: "invalid_request",
        detail: `standing must be one of ${[...DEADLINE_STANDINGS_SET].join(", ")}`,
      });
    }
    const limitRaw = first(query["limit"]);
    let limit = 100;
    if (limitRaw !== undefined && limitRaw !== "") {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n < 1) {
        return json(400, { error: "invalid_request", detail: "limit must be a positive integer" });
      }
      limit = Math.min(n, PENDING_LIMIT_MAX);
    }
    const readerTenant = principal.tenantId;
    if (readerTenant === null) {
      return json(503, {
        error: "audit_unrecordable",
        detail: "this read is recorded against the reader's tenant, and none could be resolved",
      });
    }
    let page: PendingPageLike;
    try {
      page = await pending({ limit });
    } catch {
      return json(503, {
        error: "requests_unreadable",
        detail: "the pending listing could not be read; do not treat this as an absence",
      });
    }
    for (const row of page.unreadable) ctx.onUnreadableRequest(row);
    const wanted = standing === undefined || standing === "" ? null : standing;
    const rows = page.requests.filter((r) => wanted === null || r.assessment.standing === wanted);
    const at = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    await record(ctx, {
      tenantId: readerTenant,
      requestId: rows[0]?.request.id ?? "-",
      principalId: principal.principalId,
      operation: DELETION_REQUESTS_PENDING_READ_OPERATION,
      status: rows.length === 0 ? "none" : "pending",
      tombstoneId: null,
      detail: `${rows.length.toString()} pending${wanted === null ? "" : ` (${wanted})`}, ${page.unreadable.length.toString()} unreadable`,
      at,
    });
    return json(200, {
      data: rows.map((r) => ({
        ...requestHandle(r.request, ctx.graceMs),
        standing: r.assessment.standing,
        msPastDeadline: r.assessment.msPastDeadline,
        deadlineExtendedAt: r.assessment.extendedAt,
      })),
      unreadable: page.unreadable,
      complete: page.complete,
      warningDays: page.warningDays,
    });
  };
}

/**
 * `POST /v1/platform/deletion-requests/{id}/extend-deadline` — Article 12(3)'s two-further-months
 * extension, which had a store method and no surface (ADR-0387's open question 1), so the sweep's
 * findings named a remedy nobody could apply.
 *
 * The verify grant, because extending is the controller adjudicating the request, which is what a
 * verifier does. The plan's refusals are a 409 naming the refusal, since the request is fine and its
 * state is the answer.
 */
function buildExtendDeadlineHandler(ctx: DeletionRequestRoutesContext): Handler {
  return async (input) => {
    const principal = input.principal;
    if (principal === null) return json(401, { error: "authentication_required" });
    if (!allowed(ctx, principal, ctx.verifyRoles)) {
      return json(403, {
        error: "forbidden",
        detail: "extending a deletion request's deadline is not granted to this role",
      });
    }
    const requestId = input.params["id"] ?? "";
    if (!REQUEST_ID_RE.test(requestId)) {
      return json(400, { error: "invalid_request", detail: "request id must be a dreq_… id" });
    }
    const parsed = ExtendDeadlineBodySchema.safeParse(input.parsedBody ?? {});
    if (!parsed.success) {
      return json(400, {
        error: "invalid_request",
        detail: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
    }
    const at = (ctx.clock ?? ((): Date => new Date()))().toISOString();
    let moved: DeletionRequestLike | null;
    try {
      moved = await ctx.store.extendDeadline(requestId, {
        deadlineAt: new Date(parsed.data.deadlineAt).toISOString(),
        deadlineExtendedAt: at,
        deadlineExtensionReason: parsed.data.reason,
      });
    } catch (err) {
      // Both of the store's refusal classes carry a `refusal` name; anything else is a read or a
      // write that did not happen, and a 404 or a 409 for it would be a claim about the request.
      const carried = (err as { readonly refusal?: unknown } | null)?.refusal;
      const named = typeof carried === "string" ? carried : null;
      if (named === "not_found") return json(404, { error: "not_found" });
      if (named !== null) {
        return json(409, { error: "extension_refused", refusal: named, detail: messageOf(err) });
      }
      return json(503, {
        error: "request_unreadable",
        detail:
          "the deletion request could not be read or written; do not treat this as an absence",
      });
    }
    if (moved === null) {
      return json(409, {
        error: "concurrent_modification",
        detail: "the request changed status, or was extended, while this extension was in flight",
      });
    }
    await record(ctx, {
      tenantId: moved.tenantId,
      requestId: moved.id,
      principalId: principal.principalId,
      operation: DELETION_REQUEST_DEADLINE_EXTENDED_OPERATION,
      status: moved.status,
      tombstoneId: null,
      detail: `deadline ${moved.deadlineAt}: ${parsed.data.reason}`,
      at,
    });
    return json(200, requestHandle(moved, ctx.graceMs));
  };
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string }>,
  idempotencyRequired: boolean,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: null },
  );
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    idempotencyRequired,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

export function buildDeletionRequestRoutes(
  ctx: DeletionRequestRoutesContext,
): readonly ExtraGatewayRoute[] {
  return [
    {
      /**
       * Requires an idempotency key, like the synchronous delete does and for the mirror of its
       * reason: the id is generated here, so a retry without a key would open a *second* request for
       * the same subject — and both would run.
       */
      route: route(
        "platform.deletion_requests.submit",
        "POST",
        ["v1", "platform", "deletion-requests"],
        true,
      ),
      handler: buildSubmitHandler(ctx),
    },
    {
      route: route(
        "platform.deletion_requests.verify",
        "POST",
        ["v1", "platform", "deletion-requests", { param: "id" }, "verify"],
        false,
      ),
      handler: buildVerifyHandler(ctx),
    },
    {
      route: route(
        "platform.deletion_requests.reject",
        "POST",
        ["v1", "platform", "deletion-requests", { param: "id" }, "reject"],
        false,
      ),
      handler: buildRejectHandler(ctx),
    },
    {
      route: route(
        "platform.deletion_requests.reconcile",
        "POST",
        ["v1", "platform", "deletion-requests", { param: "id" }, "reconcile"],
        false,
      ),
      handler: buildReconcileHandler(ctx),
    },
    {
      route: route(
        "platform.deletion_requests.extend_deadline",
        "POST",
        ["v1", "platform", "deletion-requests", { param: "id" }, "extend-deadline"],
        false,
      ),
      handler: buildExtendDeadlineHandler(ctx),
    },
    {
      /** Literal, and before the `{id}` route for the same reason `stranded` is. */
      route: route(
        "platform.deletion_requests.pending",
        "GET",
        ["v1", "platform", "deletion-requests", "pending"],
        false,
      ),
      handler: buildPendingHandler(ctx),
    },
    {
      /** Literal, and before the `{id}` route for the same reason `stranded` is (ADR-0323). */
      route: route(
        "platform.deletion_requests.unproven",
        "GET",
        ["v1", "platform", "deletion-requests", "unproven"],
        false,
      ),
      handler: buildUnprovenHandler(ctx),
    },
    {
      /**
       * The third audit direction, and the only one that starts from the proofs rather than from a
       * request — so it is the only one that ever looks at a tombstone the synchronous deletion
       * route wrote (ADR-0327).
       */
      route: route(
        "platform.tombstones.unproven",
        "GET",
        ["v1", "platform", "tombstones", "unproven"],
        false,
      ),
      handler: buildTombstoneSweepHandler(ctx),
    },
    {
      /**
       * **Declared before the `{id}` route on purpose.** `matchRoute` returns the first route whose
       * segments match, in declaration order, with no preference for a literal over a parameter — so
       * after the `{id}` route this would be read as a request whose id is "stranded". The ordering
       * is pinned by a test against the real matcher rather than left to this comment.
       */
      route: route(
        "platform.deletion_requests.stranded",
        "GET",
        ["v1", "platform", "deletion-requests", "stranded"],
        false,
      ),
      handler: buildStrandedHandler(ctx),
    },
    {
      route: route(
        "platform.deletion_requests.read",
        "GET",
        ["v1", "platform", "deletion-requests", { param: "id" }],
        false,
      ),
      handler: buildReadHandler(ctx),
    },
  ];
}
