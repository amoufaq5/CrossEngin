import { randomUUID } from "node:crypto";

import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { constantTimeEqualHex, sha256 } from "@crossengin/crypto";
import {
  DEADLINE_STANDING_FACTS,
  SUBJECT_ACCESS_ANSWER_INSTANT,
  SUBJECT_ACCESS_DEADLINES,
  SUBJECT_ACCESS_STATUSES,
  UNANSWERED_SUBJECT_ACCESS_STATUSES,
  assessSubjectAccessDeadline,
  computeDeadline,
  deadlineZoneOf,
  planSubjectAccessExtension,
  type DeadlineZone,
  type SubjectAccessLegalBasis,
  type SubjectAccessRequest,
  type SubjectAccessStatus,
} from "@crossengin/data-lineage";
import {
  dataSubjectIdentifiers,
  ERASURE_RETENTION_MARGIN_YEARS,
  ERASURE_RETENTION_MAX_YEARS,
  ERASURE_RETENTION_PERIOD_YEARS,
  ERASURE_RETENTION_REVIEW_INTERVAL_YEARS,
  ERASURE_REVIEW_INTERVAL_MAX_MONTHS,
  ERASURE_REVIEW_INTERVAL_MIN_MONTHS,
  erasureRetentionPeriodRefusal,
  erasureReviewIntervalRefusal,
  isErasureRetentionObligation,
  type DataSubjectIdentifier,
} from "@crossengin/kernel/manifest";
import type { ErasureRetentionObligation } from "@crossengin/types/meta-schema";

import type { OpenApiRouteDescription, OpenApiRouteRefusal } from "./openapi.js";
import { canonicalJson } from "./license.js";
import {
  exportSubjectAccess,
  identifierComparisonForm,
  type SubjectAccessContext,
  type SubjectAccessExport,
} from "./subject-access.js";
import { runAsSubjectErasure } from "./entity-audit.js";
import {
  applySubjectErasure,
  erasureAuditKeep,
  planSubjectErasure,
  scheduledDeletionsOf,
  SUBJECT_ERASURE_SCHEDULE_STATUSES,
  SubjectErasureWriteRefused,
  type SubjectErasureCompanyPeriods,
  type SubjectErasureCompanyReviewIntervals,
  type SubjectErasureEntityOps,
  type SubjectErasureRedatePreview,
  type SubjectErasureRedateResult,
  type SubjectErasureRetentionPeriod,
  type SubjectErasureScheduleEntry,
  type SubjectErasureScheduleEvent,
  type SubjectErasureScheduleStatus,
  type SubjectErasurePlan,
  type SubjectErasureProofInput,
  type SubjectErasureWiring,
} from "./subject-erasure.js";

/*
 * A data subject's access (GDPR Article 15) or portability (Article 20) request, as a handle with a
 * deadline (ADR-0595). ADR-0488 built the *answer* — the export — and recorded each export; what it
 * left open is that a request has a life before it is answered: it is received, the requester's
 * identity is checked, and Article 12(3)'s clock runs from receipt whether or not anybody has looked.
 * These routes are that life, the Article 17 request's shape (ADR-0321, ADR-0387) on the controller's
 * side of the platform:
 *
 *   GET  /v1/meta/subject-access/requests              list, each with where it stands
 *   POST /v1/meta/subject-access/requests              submit   → `submitted`
 *   GET  /v1/meta/subject-access/requests/{id}         read
 *   POST /v1/meta/subject-access/requests/{id}/verify  verify   → `verified` (by another person)
 *   POST /v1/meta/subject-access/requests/{id}/fulfil  fulfil   → `complete` or `partial_complete`
 *   POST /v1/meta/subject-access/requests/{id}/reject  reject   → `rejected`, with a reason
 *   POST /v1/meta/subject-access/requests/{id}/extend  extend   the deadline once, with a reason
 *   POST /v1/meta/subject-access/requests/{id}/erasure-plan   what an erasure would do (ADR-0615)
 *   POST /v1/meta/subject-access/requests/{id}/erase          erase, by the verifier → `complete`
 *   GET  /v1/meta/subject-access/erasure-schedule             the deletions and reviews erasures scheduled (ADR-0629)
 *   POST /v1/meta/subject-access/erasure-schedule/{id}/retry  put a failed row back in the sweep's queue (ADR-0638)
 *   POST /v1/meta/subject-access/erasure-schedule/{id}/close  close a failed row, or a review whose obligation ended
 *   GET  /v1/meta/subject-access/retention-periods            each obligation's period, and the company's own
 *   PUT  /v1/meta/subject-access/retention-periods/{obligation}  lengthen one, or return it to the statutory period
 *        (with `dryRun: true`, what it would do — the re-dates it would make — and nothing written; ADR-0648)
 *   PUT  /v1/meta/subject-access/retention-periods/{obligation}/review-interval  the company's review interval
 *
 * An erasure request (`right: "erasure"`, Article 17) runs the same life — submitted, verified by
 * another person, one month with one extension — and is answered by an erasure and a signed proof
 * instead of an export; `subject-erasure.ts` holds the plan and the act.
 *
 * Four properties these routes own because nothing below them can:
 *
 * **The identifier is never stored.** Submit takes the value, digests it under ADR-0488's keyed
 * digest, and keeps the digest and the key's version; fulfil takes the value again, proves it digests
 * to the stored one, and only then runs the export. So the record of a request names its subject in a
 * form only this deployment's pepper can confirm, and an operator holding the table and a candidate
 * address learns nothing. The requester's own contact email, which a submitter may give so the
 * Article 12(3) notice of an extension can be sent (ADR-0600), is a different fact and is stored as
 * given: it is where the platform writes to, and no route returns it.
 *
 * **The deadline is computed here, from receipt, and never accepted from a body** — one calendar month
 * under Article 12(3) (`computeDeadline`), and an extension is a number of months the server adds
 * to receipt, once, with a reason.
 *
 * **A person acts, and the verifier is not the submitter.** Every route refuses a credential naming no
 * person — a shared api-key, and an agent, which `principalUserId` never names — because each act is
 * attributed; verification is the attestation that the requester's identity was checked, and the
 * person who took the request down cannot also attest that.
 *
 * **Each act is recorded before it is written** (ADR-0313's rule), and an unrecordable act is refused
 * with a 503 and writes nothing. The record carries the request id, the act and the status it moves
 * to — never the identifier, and never a free-text reason, because the audit trail outlives an
 * Article 17 erasure and a reason may name a person. A write that then does not land (a concurrent
 * act won the row) leaves a second record, `subject_access.request_act_not_applied`, so the trail does
 * not claim an act that did not happen.
 */

export const SUBJECT_ACCESS_REQUEST_OPERATION_IDS = {
  list: "meta.subjectAccess.requests.list",
  submit: "meta.subjectAccess.requests.submit",
  read: "meta.subjectAccess.requests.read",
  verify: "meta.subjectAccess.requests.verify",
  fulfil: "meta.subjectAccess.requests.fulfil",
  reject: "meta.subjectAccess.requests.reject",
  extend: "meta.subjectAccess.requests.extend",
  erasurePlan: "meta.subjectAccess.requests.erasurePlan",
  erase: "meta.subjectAccess.requests.erase",
  erasureSchedule: "meta.subjectAccess.erasureSchedule.list",
  erasureScheduleRetry: "meta.subjectAccess.erasureSchedule.retry",
  erasureScheduleClose: "meta.subjectAccess.erasureSchedule.close",
  retentionPeriods: "meta.subjectAccess.retentionPeriods.list",
  retentionPeriodSet: "meta.subjectAccess.retentionPeriods.set",
  reviewIntervalSet: "meta.subjectAccess.retentionPeriods.reviewIntervalSet",
} as const;
export type SubjectAccessRequestRoute = keyof typeof SUBJECT_ACCESS_REQUEST_OPERATION_IDS;

/** The rights a submitted request may name, and the GDPR article each is made under. */
export const SUBJECT_ACCESS_RIGHTS = ["access", "portability", "erasure"] as const;
export type SubjectAccessRight = (typeof SUBJECT_ACCESS_RIGHTS)[number];
export const SUBJECT_ACCESS_RIGHT_BASIS: Readonly<
  Record<SubjectAccessRight, SubjectAccessLegalBasis>
> = Object.freeze({
  access: "gdpr_article_15",
  portability: "gdpr_article_20",
  erasure: "gdpr_article_17",
});

/** Which answer a right is given: an export (`fulfil`) or an erasure (`erase`). */
const RIGHT_ANSWERED_BY: Readonly<Record<SubjectAccessRight, "export" | "erasure">> = Object.freeze(
  {
    access: "export",
    portability: "export",
    erasure: "erasure",
  },
);

/** At most this many further identifiers an erasure may search beside the one it was submitted for. */
const MAX_ALSO_IDENTIFIED_BY = 10;

/** A request id: the column's own CHECK (`^sar_[a-z0-9]{8,40}$`), unanchored for the route matcher. */
const REQUEST_ID_PATTERN = "sar_[a-z0-9]{8,40}";
const REQUEST_ID_RE = new RegExp(`^${REQUEST_ID_PATTERN}$`);
const MAX_IDENTIFIER_LENGTH = 1024;
const MAX_REASON_LENGTH = 500;
const MAX_NOTES_LENGTH = 2000;
const MAX_CONTACT_LENGTH = 200;
/**
 * An address an extension notice can be sent to: one `@`, no spaces, a dot in the domain. Deliberately
 * not RFC 5322 — the platform sends to it, so what it must refuse is a value that is plainly not an
 * address, and the provider refuses the rest. The store's notice statement holds the same shape.
 */
const CONTACT_EMAIL_RE = /^[^@\s]{1,64}@[^@\s]+\.[^@\s]+$/;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;

/** The acts a request records, each one `meta.audit_log` operation (`subject_access.request_<act>`). */
export const SUBJECT_ACCESS_REQUEST_ACTS = [
  "submitted",
  "verified",
  "extended",
  "fulfilled",
  "rejected",
  "erasure_planned",
  "erased",
  "act_not_applied",
] as const;
export type SubjectAccessRequestAct = (typeof SUBJECT_ACCESS_REQUEST_ACTS)[number];

export interface SubjectAccessRequestActEvent {
  readonly tenantId: string;
  readonly at: string;
  readonly actorUserId: string;
  readonly requestId: string;
  readonly act: SubjectAccessRequestAct;
  readonly legalBasis: SubjectAccessLegalBasis;
  /** The status the act moves the request to (for `act_not_applied`, the one it did not reach). */
  readonly status: SubjectAccessStatus;
  readonly deadlineAt: string;
  /** Facts of the act that name nobody: the identifier field, an export's digest and counts. */
  readonly facts?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface SubjectAccessRequestSubmission {
  readonly requestId: string;
  readonly tenantId: string;
  readonly legalBasis: SubjectAccessLegalBasis;
  readonly subjectEntity: string;
  readonly subjectField: string;
  readonly subjectIdentifierDigest: string;
  readonly digestKeyVersion: number;
  readonly submittedAt: string;
  readonly submittedBy: string;
  readonly deadlineAt: string;
  /** The zone the deadline was counted in (ADR-0600). */
  readonly deadlineTimeZone: string;
  /** The requester's email, for the Article 12(3) extension notice; absent when none was given. */
  readonly submittedByContact?: string;
  readonly notes?: string;
}

/**
 * A status move, each arm carrying exactly the columns it writes under the columns' own names, so the
 * store binds `verifiedAt` into `verified_at` rather than a generic `at` (`pg-binding-names.ts`).
 */
export type SubjectAccessRequestChange =
  | { readonly to: "verified"; readonly verifiedAt: string; readonly verifiedBy: string }
  | {
      readonly to: "complete";
      readonly completedAt: string;
      readonly completedBy: string;
      readonly bundleSha256: string;
    }
  /** A re-runnable answer: the export's digest, and no completion — the clock keeps running. */
  | { readonly to: "partial_complete"; readonly bundleSha256: string }
  | {
      readonly to: "rejected";
      readonly rejectedAt: string;
      readonly rejectedBy: string;
      readonly rejectedReason: string;
    };

export interface SubjectAccessRequestExtension {
  readonly deadlineAt: string;
  readonly deadlineExtendedAt: string;
  readonly deadlineExtendedBy: string;
  readonly deadlineExtensionReason: string;
  /** The deadline the extension was planned against; the write lands only if it is still in force. */
  readonly expectedDeadlineAt: string;
}

/**
 * Where requests live. Every method is scoped to one tenant, and every write re-asserts the state it
 * was decided from **in its own predicate** (ADR-0321's "the row is the lock"), answering `null` when
 * that state no longer holds rather than overwriting a concurrent act.
 */
export interface SubjectAccessRequestStore {
  submit(input: SubjectAccessRequestSubmission): Promise<SubjectAccessRequest>;
  /** `null` when no such request exists for the tenant; throws when a stored row cannot be read. */
  read(tenantId: string, requestId: string): Promise<SubjectAccessRequest | null>;
  list(
    tenantId: string,
    opts: { readonly statuses: readonly SubjectAccessStatus[] | null; readonly limit: number },
  ): Promise<{ readonly records: readonly SubjectAccessRequest[]; readonly unreadable: number }>;
  transition(
    tenantId: string,
    requestId: string,
    from: readonly SubjectAccessStatus[],
    change: SubjectAccessRequestChange,
  ): Promise<SubjectAccessRequest | null>;
  extend(
    tenantId: string,
    requestId: string,
    extension: SubjectAccessRequestExtension,
  ): Promise<SubjectAccessRequest | null>;
}

export interface SubjectAccessRequestWiring {
  readonly store: SubjectAccessRequestStore;
  /** Records an act before it is written; a throw refuses the act with a 503. */
  readonly recordAct: (event: SubjectAccessRequestActEvent) => Promise<void>;
  /** The key version a new request's digest is computed under (the pepper's current version). */
  readonly digestKeyVersion: number;
  /**
   * The identifier digest under a given key version, or `null` when that version's key is no longer
   * held — a request submitted before a pepper rotation is fulfilled under the key it was digested
   * with, or refused by name rather than compared against the wrong key.
   */
  readonly digestIdentifierAt: (
    version: number,
    tenantId: string,
    entity: string,
    field: string,
    value: string,
  ) => string | null;
  /** How many days before its deadline a request reads `approaching`. */
  readonly warningDays: number;
  /**
   * The tenant's configured IANA zone (`defaults.timezone`), which a deadline is counted in
   * (ADR-0600). Absent, or answering nothing usable, the deadline is counted in UTC and the answer
   * says so; a throw is counted in UTC as `utc_unreadable` rather than refusing a request owed an answer.
   */
  readonly timeZoneFor?: (tenantId: string) => Promise<string | null | undefined>;
  /**
   * Whether the store queues the Article 12(3) extension notice to the requester (ADR-0600). Only
   * read to say, on an extension that queued nothing, which of the two reasons applies.
   */
  readonly queuesExtensionNotices?: boolean;
  readonly newRequestId?: () => string;
  /**
   * The proof writer a person's erasure needs (ADR-0615). Absent, an erasure request is refused at
   * submission, because a request the deployment could never answer would only run its clock out.
   */
  readonly erasure?: SubjectErasureWiring;
}

export type SubjectAccessRequestContext = SubjectAccessContext & {
  readonly requests: SubjectAccessRequestWiring;
  /** The compiled server's handler registry and unit of work, which an erasure writes through. */
  readonly entityOps?: SubjectErasureEntityOps;
};

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function refuse(
  status: number,
  error: string,
  detail: string,
  extra?: Record<string, unknown>,
): HandlerOutput {
  return json(status, { error, detail, ...extra });
}

/** The right a stored request was made under, or `null` for a basis these routes do not submit. */
function rightOf(basis: SubjectAccessLegalBasis): SubjectAccessRight | null {
  for (const right of SUBJECT_ACCESS_RIGHTS)
    if (SUBJECT_ACCESS_RIGHT_BASIS[right] === basis) return right;
  return null;
}

export interface SubjectAccessRequestView {
  readonly id: string;
  readonly right: SubjectAccessRight | null;
  readonly legalBasis: SubjectAccessLegalBasis;
  readonly status: SubjectAccessStatus;
  /** Which identifier names the subject. The value itself is not stored and is never returned. */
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
  /** The digest of the export the last fulfilment produced (sha256 over its canonical JSON). */
  readonly exportSha256: string | null;
  readonly notes: string | null;
  /** Whether a contact address is on file for the extension notice. The address itself is not returned. */
  readonly contactAddressOnFile: boolean;
  readonly deadline: {
    readonly at: string;
    /** The zone the deadline was counted in; `null` for a request counted in UTC before it was recorded. */
    readonly timeZone: string | null;
    readonly standing: string;
    readonly breached: boolean;
    readonly canStillBeMet: boolean;
    readonly msPastDeadline: number | null;
    readonly extendedAt: string | null;
    readonly extendedBy: string | null;
    readonly extensionReason: string | null;
    /** When the extension notice was queued for the requester's email, or null. */
    readonly extensionNoticeQueuedAt: string | null;
    /** Whether an extension is still available: unanswered, not extended, and the deadline not passed. */
    readonly extendable: boolean;
  };
}

export function subjectAccessRequestView(
  r: SubjectAccessRequest,
  now: Date,
  warningDays: number,
): SubjectAccessRequestView {
  const assessed = assessSubjectAccessDeadline(r, { now, warningDays });
  const facts = DEADLINE_STANDING_FACTS[assessed.standing];
  const rule = SUBJECT_ACCESS_DEADLINES[r.legalBasis];
  return {
    id: r.id,
    right: rightOf(r.legalBasis),
    legalBasis: r.legalBasis,
    status: r.status,
    subject:
      r.subjectEntity !== null && r.subjectField !== null
        ? { entity: r.subjectEntity, field: r.subjectField }
        : null,
    submittedAt: r.submittedAt,
    submittedBy: r.submittedBy,
    verifiedAt: r.verifiedAt,
    verifiedBy: r.verifiedBy,
    completedAt: r.completedAt,
    completedBy: r.completedBy,
    rejectedAt: r.rejectedAt,
    rejectedBy: r.rejectedBy,
    rejectedReason: r.rejectedReason,
    exportSha256: r.bundleSha256,
    notes: r.notes ?? null,
    contactAddressOnFile: r.submittedByContact !== null,
    deadline: {
      at: r.deadlineAt,
      timeZone: r.deadlineTimeZone,
      standing: assessed.standing,
      breached: facts.breached,
      canStillBeMet: facts.deadlineCanStillBeMet,
      msPastDeadline: assessed.msPastDeadline,
      extendedAt: r.deadlineExtendedAt,
      extendedBy: r.deadlineExtendedBy,
      extensionReason: r.deadlineExtensionReason,
      extensionNoticeQueuedAt: r.extensionNoticeQueuedAt,
      extendable:
        rule.extension !== null &&
        r.deadlineExtendedAt === null &&
        SUBJECT_ACCESS_ANSWER_INSTANT[r.status] === "unanswered" &&
        now.getTime() <= Date.parse(r.deadlineAt),
    },
  };
}

type Admitted =
  | {
      readonly ok: true;
      readonly tenantId: string;
      readonly actorUserId: string;
      readonly principal: ResolvedPrincipal;
    }
  | { readonly ok: false; readonly output: HandlerOutput };

/** The grant, then the person — so a caller with no grant learns nothing about how its credential resolves. */
function admit(ctx: SubjectAccessRequestContext, principal: ResolvedPrincipal | null): Admitted {
  const tenantId = principal?.tenantId ?? null;
  if (principal === null || tenantId === null) {
    return { ok: false, output: json(401, { error: "tenant_required" }) };
  }
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  const held = [primaryRole, ...(secondaryRoles ?? [])];
  if (!held.some((r) => ctx.options.roles.has(r))) {
    return {
      ok: false,
      output: refuse(
        403,
        "subject_access_role_required",
        "subject-access requests need a role granted by --subject-access-role",
      ),
    };
  }
  const actorUserId = principalUserId(principal);
  if (actorUserId === null) {
    return {
      ok: false,
      output: refuse(
        403,
        "subject_access_request_needs_person",
        "each act on a subject-access request is attributed to a person; sign in rather than use a shared credential or an agent",
      ),
    };
  }
  // Lowercased: the actor columns' CHECK is the lowercase uuid shape, and a credential naming the same
  // person in upper case must compare equal for the four-eyes rule.
  return { ok: true, tenantId, actorUserId: actorUserId.toLowerCase(), principal };
}

function unknownKeys(body: Record<string, unknown>, allowed: readonly string[]): string | null {
  const extra = Object.keys(body).filter((k) => !allowed.includes(k));
  return extra.length > 0 ? `unknown key(s): ${extra.sort().join(", ")}` : null;
}

function invalid(detail: string): HandlerOutput {
  return refuse(400, "subject_access_request_invalid", detail);
}

function now(ctx: SubjectAccessRequestContext): Date {
  return ctx.clock?.now() ?? new Date();
}

/** The zone a tenant's deadlines are counted in now, never throwing: a failed read is counted in UTC and said. */
async function zoneFor(ctx: SubjectAccessRequestContext, tenantId: string): Promise<DeadlineZone> {
  const read = ctx.requests.timeZoneFor;
  if (read === undefined) return deadlineZoneOf(null);
  try {
    return deadlineZoneOf(await read(tenantId));
  } catch {
    return { timeZone: "UTC", source: "utc_unreadable" };
  }
}

function newRequestId(ctx: SubjectAccessRequestContext): string {
  return ctx.requests.newRequestId?.() ?? `sar_${randomUUID().replace(/-/g, "")}`;
}

async function recordOr503(
  ctx: SubjectAccessRequestContext,
  event: SubjectAccessRequestActEvent,
): Promise<HandlerOutput | null> {
  try {
    await ctx.requests.recordAct(event);
    return null;
  } catch {
    return refuse(
      503,
      "subject_access_unrecordable",
      "the act could not be recorded, so it was not applied",
    );
  }
}

/**
 * The second record when an act was recorded and its write did not land. Best effort: the act has
 * already been refused to the caller, and a failure here leaves one record claiming an act that the
 * request's own row contradicts — which the row, read later, settles.
 */
async function recordNotApplied(
  ctx: SubjectAccessRequestContext,
  event: SubjectAccessRequestActEvent,
): Promise<void> {
  try {
    await ctx.requests.recordAct({ ...event, act: "act_not_applied" });
  } catch {
    // The 409 below is the caller's answer either way.
  }
}

/**
 * Runs a store write whose act is already recorded. A write that throws leaves that record claiming
 * an act the row does not hold, so the second record says it was not applied before the error goes on
 * to the gateway's fixed 500 (whose cause is logged there).
 */
async function applyRecorded<T>(
  ctx: SubjectAccessRequestContext,
  event: SubjectAccessRequestActEvent,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (err) {
    await recordNotApplied(ctx, event);
    throw err;
  }
}

type Loaded =
  | { readonly ok: true; readonly request: SubjectAccessRequest }
  | { readonly ok: false; readonly output: HandlerOutput };

async function load(
  ctx: SubjectAccessRequestContext,
  tenantId: string,
  id: string | undefined,
): Promise<Loaded> {
  if (id === undefined || !REQUEST_ID_RE.test(id)) {
    return { ok: false, output: invalid("the request id must be a sar_… id") };
  }
  let request: SubjectAccessRequest | null;
  try {
    request = await ctx.requests.store.read(tenantId, id);
  } catch {
    return {
      ok: false,
      output: refuse(
        503,
        "subject_access_request_unreadable",
        "the stored request could not be read; do not treat this as an absence",
      ),
    };
  }
  if (request === null) {
    return {
      ok: false,
      output: refuse(404, "subject_access_request_not_found", `no request ${id} in this tenant`),
    };
  }
  return { ok: true, request };
}

function transitionRefused(request: SubjectAccessRequest, act: string): HandlerOutput {
  return refuse(
    409,
    "subject_access_request_transition_refused",
    `a ${request.status} request cannot be ${act}`,
    { status: request.status },
  );
}

function rightMismatch(
  request: SubjectAccessRequest,
  answeredBy: "fulfil" | "erase",
): HandlerOutput {
  return refuse(
    409,
    "subject_access_request_right_mismatch",
    answeredBy === "erase"
      ? "this is an erasure request; it is answered by erasure-plan and erase, not by an export"
      : "this request asks for an export; only an erasure request is answered by an erasure",
    { right: rightOf(request.legalBasis) },
  );
}

function concurrentlyChanged(): HandlerOutput {
  return refuse(
    409,
    "subject_access_request_concurrently_changed",
    "the request changed while this act was in flight; read it again",
  );
}

function identifierFor(
  identifiers: readonly DataSubjectIdentifier[],
  entity: string,
  field: string,
): DataSubjectIdentifier | undefined {
  return identifiers.find((i) => i.entity === entity && i.field === field);
}

function notAnIdentifier(
  entity: string,
  field: string,
  identifiers: readonly DataSubjectIdentifier[],
): HandlerOutput {
  return refuse(
    422,
    "field_not_a_subject_identifier",
    `${entity}.${field} is not marked dataSubject, so this manifest does not say its value identifies a person`,
    { identifiers: identifiers.map((i) => `${i.entity}.${i.field}`) },
  );
}

function ok(
  ctx: SubjectAccessRequestContext,
  status: number,
  request: SubjectAccessRequest,
  extra?: Record<string, unknown>,
): HandlerOutput {
  return {
    kind: "json",
    status,
    headers: { "cache-control": "no-store" },
    body: {
      request: subjectAccessRequestView(request, now(ctx), ctx.requests.warningDays),
      ...extra,
    },
  };
}

function firstQuery(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : value?.[0];
}

function buildListHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal, request }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    const statusRaw = firstQuery(request.query["status"]);
    let statuses: readonly SubjectAccessStatus[] | null = null;
    if (statusRaw !== undefined && statusRaw !== "") {
      if (statusRaw === "unanswered") statuses = UNANSWERED_SUBJECT_ACCESS_STATUSES;
      else if ((SUBJECT_ACCESS_STATUSES as readonly string[]).includes(statusRaw))
        statuses = [statusRaw as SubjectAccessStatus];
      else
        return invalid(`status must be one of unanswered, ${SUBJECT_ACCESS_STATUSES.join(", ")}`);
    }
    const limitRaw = firstQuery(request.query["limit"]);
    let limit = DEFAULT_LIST_LIMIT;
    if (limitRaw !== undefined && limitRaw !== "") {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n < 1) return invalid("limit must be a positive integer");
      limit = Math.min(n, MAX_LIST_LIMIT);
    }
    let page: Awaited<ReturnType<SubjectAccessRequestStore["list"]>>;
    try {
      page = await ctx.requests.store.list(admitted.tenantId, { statuses, limit });
    } catch {
      return refuse(503, "subject_access_request_unreadable", "the requests could not be read");
    }
    const at = now(ctx);
    return {
      kind: "json",
      status: 200,
      headers: { "cache-control": "no-store" },
      body: {
        data: page.records.map((r) => subjectAccessRequestView(r, at, ctx.requests.warningDays)),
        // Rows the contract refused: counted rather than dropped, because a short page reads as a
        // complete one (ADR-0373).
        unreadable: page.unreadable,
        limit,
        warningDays: ctx.requests.warningDays,
        identifiers: dataSubjectIdentifiers(ctx.manifest).map((i) => ({
          entity: i.entity,
          field: i.field,
          kind: i.kind,
        })),
      },
    };
  };
}

function buildReadHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal, params }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    const loaded = await load(ctx, admitted.tenantId, params["id"]);
    if (!loaded.ok) return loaded.output;
    return ok(ctx, 200, loaded.request);
  };
}

function buildSubmitHandler(ctx: SubjectAccessRequestContext): Handler {
  const identifiers = dataSubjectIdentifiers(ctx.manifest);
  return async ({ principal, parsedBody }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    if (parsedBody === null)
      return invalid("a JSON body {right, entity, field, value} is required");
    const extra = unknownKeys(parsedBody, [
      "right",
      "entity",
      "field",
      "value",
      "notes",
      "contactEmail",
    ]);
    if (extra !== null)
      return invalid(
        `${extra}; the submitter is the signed-in person and the deadline is computed`,
      );
    const { right, entity, field, value, notes, contactEmail } = parsedBody;
    if (
      typeof right !== "string" ||
      !(SUBJECT_ACCESS_RIGHTS as readonly string[]).includes(right)
    ) {
      return invalid(`right must be one of ${SUBJECT_ACCESS_RIGHTS.join(", ")}`);
    }
    if (typeof entity !== "string" || entity.length === 0)
      return invalid("entity must be a non-empty string");
    if (typeof field !== "string" || field.length === 0)
      return invalid("field must be a non-empty string");
    if (typeof value !== "string" || value.trim().length === 0)
      return invalid("value must be a non-empty string");
    if (value.length > MAX_IDENTIFIER_LENGTH) {
      return invalid(`value must be at most ${MAX_IDENTIFIER_LENGTH.toString()} characters`);
    }
    if (notes !== undefined && (typeof notes !== "string" || notes.length > MAX_NOTES_LENGTH)) {
      return invalid(`notes must be a string of at most ${MAX_NOTES_LENGTH.toString()} characters`);
    }
    // Optional: where the Article 12(3) notice of an extension is sent. An empty string is "none given".
    let contact: string | null = null;
    if (contactEmail !== undefined && contactEmail !== null && contactEmail !== "") {
      if (
        typeof contactEmail !== "string" ||
        contactEmail.length > MAX_CONTACT_LENGTH ||
        !CONTACT_EMAIL_RE.test(contactEmail.trim())
      ) {
        return invalid(
          `contactEmail must be an email address of at most ${MAX_CONTACT_LENGTH.toString()} characters`,
        );
      }
      contact = contactEmail.trim();
    }
    const identifier = identifierFor(identifiers, entity, field);
    if (identifier === undefined) {
      const declared = (ctx.manifest.entities ?? []).some((e) => e.name === entity);
      return declared
        ? notAnIdentifier(entity, field, identifiers)
        : refuse(
            400,
            "subject_identifier_unknown",
            `${entity} is not an entity this tenant's manifest declares`,
          );
    }
    if (
      right === "erasure" &&
      (ctx.requests.erasure === undefined || ctx.entityOps?.atomically == null)
    ) {
      return refuse(
        422,
        "subject_erasure_not_served",
        "this deployment does not run per-person erasures (it needs --subject-erasure, a Postgres store and an audit chain to anchor the proof), so it could not answer this request",
      );
    }
    const legalBasis = SUBJECT_ACCESS_RIGHT_BASIS[right as SubjectAccessRight];
    const version = ctx.requests.digestKeyVersion;
    const digest = ctx.requests.digestIdentifierAt(
      version,
      admitted.tenantId,
      entity,
      field,
      identifierComparisonForm(identifier, value),
    );
    if (digest === null) {
      return refuse(
        503,
        "subject_identifier_unverifiable",
        "the identifier digest key is not held by this deployment",
      );
    }
    const receivedAt = now(ctx);
    const at = receivedAt.toISOString();
    // Counted from the receipt day on the controller's calendar (ADR-0600).
    const zone = await zoneFor(ctx, admitted.tenantId);
    const deadlineAt = computeDeadline(receivedAt, legalBasis, zone.timeZone);
    const requestId = newRequestId(ctx);
    const event: SubjectAccessRequestActEvent = {
      tenantId: admitted.tenantId,
      at,
      actorUserId: admitted.actorUserId,
      requestId,
      act: "submitted",
      legalBasis,
      status: "submitted",
      deadlineAt,
      facts: {
        entity,
        field,
        identifierDigest: digest,
        digestKeyVersion: version,
        deadlineTimeZone: zone.timeZone,
        deadlineZoneSource: zone.source,
        contactAddressOnFile: contact !== null,
      },
    };
    const refused = await recordOr503(ctx, event);
    if (refused !== null) return refused;
    const request = await applyRecorded(ctx, event, () =>
      ctx.requests.store.submit({
        requestId,
        tenantId: admitted.tenantId,
        legalBasis,
        subjectEntity: entity,
        subjectField: field,
        subjectIdentifierDigest: digest,
        digestKeyVersion: version,
        submittedAt: at,
        submittedBy: admitted.actorUserId,
        deadlineAt,
        deadlineTimeZone: zone.timeZone,
        ...(contact !== null ? { submittedByContact: contact } : {}),
        ...(typeof notes === "string" && notes.length > 0 ? { notes } : {}),
      }),
    );
    // Said on the answer, so a tenant counted in UTC because no zone is set sees why its deadline
    // falls where it does.
    return ok(ctx, 201, request, { deadlineZone: zone });
  };
}

function bodyIsEmpty(parsedBody: Record<string, unknown> | null): string | null {
  if (parsedBody === null) return null;
  return unknownKeys(parsedBody, []);
}

function buildVerifyHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    const extra = bodyIsEmpty(parsedBody);
    if (extra !== null) return invalid(`${extra}; the verifier is the signed-in person`);
    const loaded = await load(ctx, admitted.tenantId, params["id"]);
    if (!loaded.ok) return loaded.output;
    const request = loaded.request;
    if (request.status !== "submitted") return transitionRefused(request, "verified");
    if (request.submittedBy === admitted.actorUserId) {
      return refuse(
        403,
        "subject_access_verifier_is_submitter",
        "the person who verifies the requester's identity must not be the person who submitted the request",
      );
    }
    const at = now(ctx).toISOString();
    const event: SubjectAccessRequestActEvent = {
      tenantId: admitted.tenantId,
      at,
      actorUserId: admitted.actorUserId,
      requestId: request.id,
      act: "verified",
      legalBasis: request.legalBasis,
      status: "verified",
      deadlineAt: request.deadlineAt,
    };
    const refused = await recordOr503(ctx, event);
    if (refused !== null) return refused;
    const moved = await applyRecorded(ctx, event, () =>
      ctx.requests.store.transition(admitted.tenantId, request.id, ["submitted"], {
        to: "verified",
        verifiedAt: at,
        verifiedBy: admitted.actorUserId,
      }),
    );
    if (moved === null) {
      await recordNotApplied(ctx, event);
      return concurrentlyChanged();
    }
    return ok(ctx, 200, moved);
  };
}

const FULFILABLE_FROM: readonly SubjectAccessStatus[] = ["verified", "partial_complete"];

function buildFulfilHandler(ctx: SubjectAccessRequestContext): Handler {
  const identifiers = dataSubjectIdentifiers(ctx.manifest);
  return async ({ principal, params, parsedBody }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    if (parsedBody === null)
      return invalid("a JSON body {value} is required: the identifier is not stored");
    const extra = unknownKeys(parsedBody, ["value"]);
    if (extra !== null) return invalid(extra);
    const value = parsedBody["value"];
    if (
      typeof value !== "string" ||
      value.trim().length === 0 ||
      value.length > MAX_IDENTIFIER_LENGTH
    ) {
      return invalid(
        `value must be a non-empty string of at most ${MAX_IDENTIFIER_LENGTH.toString()} characters`,
      );
    }
    const loaded = await load(ctx, admitted.tenantId, params["id"]);
    if (!loaded.ok) return loaded.output;
    const request = loaded.request;
    const right = rightOf(request.legalBasis);
    if (right !== null && RIGHT_ANSWERED_BY[right] === "erasure")
      return rightMismatch(request, "erase");
    if (!FULFILABLE_FROM.includes(request.status)) return transitionRefused(request, "fulfilled");
    const {
      subjectEntity: entity,
      subjectField: field,
      subjectIdentifierDigest: stored,
      digestKeyVersion,
    } = request;
    if (entity === null || field === null || stored === null || digestKeyVersion === null) {
      return refuse(
        409,
        "subject_access_request_transition_refused",
        "this request names its subject by a registry id, not an identifier digest, so it cannot be fulfilled here",
        { status: request.status },
      );
    }
    const identifier = identifierFor(identifiers, entity, field);
    if (identifier === undefined) return notAnIdentifier(entity, field, identifiers);
    const digest = ctx.requests.digestIdentifierAt(
      digestKeyVersion,
      admitted.tenantId,
      entity,
      field,
      identifierComparisonForm(identifier, value),
    );
    if (digest === null) {
      return refuse(
        409,
        "subject_identifier_unverifiable",
        `the key this request's identifier was digested under (version ${digestKeyVersion.toString()}) is no longer held, so the value cannot be checked against it`,
      );
    }
    if (!constantTimeEqualHex(digest, stored)) {
      return refuse(
        422,
        "subject_identifier_mismatch",
        `this value is not the ${entity}.${field} the request was submitted for`,
      );
    }
    const exported = await exportSubjectAccess(
      ctx,
      admitted.principal,
      admitted.tenantId,
      admitted.actorUserId,
      {
        entity,
        field,
        value,
      },
    );
    if (exported.kind === "refused") return exported.output;
    const exportBody: SubjectAccessExport = exported.body;
    const exportSha256 = sha256(canonicalJson(exportBody));
    const to = exportBody.complete ? "complete" : "partial_complete";
    const at = now(ctx).toISOString();
    const event: SubjectAccessRequestActEvent = {
      tenantId: admitted.tenantId,
      at,
      actorUserId: admitted.actorUserId,
      requestId: request.id,
      act: "fulfilled",
      legalBasis: request.legalBasis,
      status: to,
      deadlineAt: request.deadlineAt,
      facts: {
        exportSha256,
        recordCount: exportBody.recordCount,
        complete: exportBody.complete,
        answeredLate: Date.parse(at) > Date.parse(request.deadlineAt),
      },
    };
    const refused = await recordOr503(ctx, event);
    if (refused !== null) return refused;
    const change: SubjectAccessRequestChange =
      to === "complete"
        ? { to, completedAt: at, completedBy: admitted.actorUserId, bundleSha256: exportSha256 }
        : { to, bundleSha256: exportSha256 };
    const moved = await applyRecorded(ctx, event, () =>
      ctx.requests.store.transition(admitted.tenantId, request.id, FULFILABLE_FROM, change),
    );
    if (moved === null) {
      await recordNotApplied(ctx, event);
      return concurrentlyChanged();
    }
    return ok(ctx, 200, moved, { exportSha256, export: exportBody });
  };
}

function buildRejectHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    if (parsedBody === null) return invalid("a JSON body {reason} is required");
    const extra = unknownKeys(parsedBody, ["reason"]);
    if (extra !== null) return invalid(extra);
    const raw = parsedBody["reason"];
    const reason = typeof raw === "string" ? raw.trim() : "";
    if (reason.length === 0 || reason.length > MAX_REASON_LENGTH) {
      return invalid(
        `reason must be a non-empty string of at most ${MAX_REASON_LENGTH.toString()} characters: Article 12(4) obliges the controller to give the subject its reasons`,
      );
    }
    const loaded = await load(ctx, admitted.tenantId, params["id"]);
    if (!loaded.ok) return loaded.output;
    const request = loaded.request;
    if (SUBJECT_ACCESS_ANSWER_INSTANT[request.status] !== "unanswered")
      return transitionRefused(request, "rejected");
    const at = now(ctx).toISOString();
    const answeredLate = Date.parse(at) > Date.parse(request.deadlineAt);
    const event: SubjectAccessRequestActEvent = {
      tenantId: admitted.tenantId,
      at,
      actorUserId: admitted.actorUserId,
      requestId: request.id,
      act: "rejected",
      legalBasis: request.legalBasis,
      status: "rejected",
      deadlineAt: request.deadlineAt,
      facts: { answeredLate },
    };
    const refused = await recordOr503(ctx, event);
    if (refused !== null) return refused;
    const moved = await applyRecorded(ctx, event, () =>
      ctx.requests.store.transition(
        admitted.tenantId,
        request.id,
        UNANSWERED_SUBJECT_ACCESS_STATUSES,
        {
          to: "rejected",
          rejectedAt: at,
          rejectedBy: admitted.actorUserId,
          rejectedReason: reason,
        },
      ),
    );
    if (moved === null) {
      await recordNotApplied(ctx, event);
      return concurrentlyChanged();
    }
    // A refusal past the deadline is a breach too (Art. 12(4)); said on the answer and by the sweep.
    return ok(ctx, 200, moved, { answeredLate });
  };
}

function buildExtendHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    if (parsedBody === null) return invalid("a JSON body {months, reason} is required");
    const extra = unknownKeys(parsedBody, ["months", "reason"]);
    if (extra !== null) return invalid(`${extra}; the new deadline is computed from receipt`);
    const months = parsedBody["months"];
    const raw = parsedBody["reason"];
    if (typeof months !== "number")
      return invalid("months must be a number of months to extend by (1 or 2)");
    if (typeof raw !== "string" || raw.length > MAX_REASON_LENGTH) {
      return invalid(
        `reason must be a string of at most ${MAX_REASON_LENGTH.toString()} characters`,
      );
    }
    const loaded = await load(ctx, admitted.tenantId, params["id"]);
    if (!loaded.ok) return loaded.output;
    const request = loaded.request;
    const at = now(ctx).toISOString();
    const reason = raw.trim();
    const plan = planSubjectAccessExtension(request, { extendBy: months, extendedAt: at, reason });
    if (!plan.ok) {
      return refuse(422, "subject_access_extension_refused", plan.detail, {
        refusal: plan.refusal,
      });
    }
    const event: SubjectAccessRequestActEvent = {
      tenantId: admitted.tenantId,
      at,
      actorUserId: admitted.actorUserId,
      requestId: request.id,
      act: "extended",
      legalBasis: request.legalBasis,
      status: request.status,
      deadlineAt: plan.deadlineAt,
      facts: { previousDeadlineAt: request.deadlineAt, extendBy: months },
    };
    const refused = await recordOr503(ctx, event);
    if (refused !== null) return refused;
    const moved = await applyRecorded(ctx, event, () =>
      ctx.requests.store.extend(admitted.tenantId, request.id, {
        deadlineAt: plan.deadlineAt,
        deadlineExtendedAt: at,
        deadlineExtendedBy: admitted.actorUserId,
        deadlineExtensionReason: reason,
        expectedDeadlineAt: request.deadlineAt,
      }),
    );
    if (moved === null) {
      await recordNotApplied(ctx, event);
      return concurrentlyChanged();
    }
    // Article 12(3): the subject is told of the extension, with its reasons. Queued in the
    // extension's own transaction when an address is on file; said either way.
    const subjectNotice =
      moved.extensionNoticeQueuedAt !== null
        ? {
            queued: true as const,
            queuedAt: moved.extensionNoticeQueuedAt,
            channel: "email" as const,
          }
        : {
            queued: false as const,
            reason:
              moved.submittedByContact === null
                ? ("no_contact_address" as const)
                : ctx.requests.queuesExtensionNotices === true
                  ? ("contact_address_not_sendable" as const)
                  : ("notices_not_recorded" as const),
            detail:
              moved.submittedByContact === null
                ? "no contact address is on file for this request, so no notice was sent; tell the requester of the extension and its reasons yourself within the original period"
                : ctx.requests.queuesExtensionNotices === true
                  ? "the contact address on file is not one a notice can be sent to, so no notice was sent; tell the requester yourself"
                  : "this deployment records no notices to a requester, so no notice was sent; tell the requester yourself",
          };
    return ok(ctx, 200, moved, { subjectNotice });
  };
}

// ── A person's erasure (ADR-0615) ────────────────────────────────────────────────────────────────

const PLAN_SHA_RE = /^[0-9a-f]{64}$/;

type ErasureAdmitted =
  | {
      readonly ok: true;
      readonly tenantId: string;
      readonly actorUserId: string;
      readonly principal: ResolvedPrincipal;
      readonly request: SubjectAccessRequest;
      readonly identifiers: readonly DataSubjectIdentifier[];
      readonly value: string;
      readonly digest: string;
      readonly digestKeyVersion: number;
      readonly wiring: SubjectErasureWiring;
      readonly ops: SubjectErasureEntityOps & {
        readonly atomically: <T>(tenantId: string, fn: () => Promise<T>) => Promise<T>;
      };
    }
  | { readonly ok: false; readonly output: HandlerOutput };

function erasureNotServed(): HandlerOutput {
  return refuse(
    503,
    "subject_erasure_not_served",
    "this deployment does not run per-person erasures (it needs --subject-erasure, a Postgres store and an audit chain to anchor the proof)",
  );
}

/**
 * Everything both erasure routes check before reading a record: the grant and the person, the body,
 * the request (an erasure request, verified), the executor being its verifier, and the value digesting
 * to the identifier the request was submitted for.
 */
async function admitErasure(
  ctx: SubjectAccessRequestContext,
  principal: ResolvedPrincipal | null,
  id: string | undefined,
  parsedBody: Record<string, unknown> | null,
  extraKeys: readonly string[],
): Promise<ErasureAdmitted> {
  const admitted = admit(ctx, principal);
  if (!admitted.ok) return admitted;
  if (parsedBody === null) {
    return {
      ok: false,
      output: invalid("a JSON body {value} is required: the identifier is not stored"),
    };
  }
  const extra = unknownKeys(parsedBody, ["value", "alsoIdentifiedBy", ...extraKeys]);
  if (extra !== null)
    return { ok: false, output: invalid(`${extra}; the executor is the signed-in person`) };
  const value = parsedBody["value"];
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > MAX_IDENTIFIER_LENGTH
  ) {
    return {
      ok: false,
      output: invalid(
        `value must be a non-empty string of at most ${MAX_IDENTIFIER_LENGTH.toString()} characters`,
      ),
    };
  }
  const loaded = await load(ctx, admitted.tenantId, id);
  if (!loaded.ok) return loaded;
  const request = loaded.request;
  const right = rightOf(request.legalBasis);
  if (right === null || RIGHT_ANSWERED_BY[right] !== "erasure")
    return { ok: false, output: rightMismatch(request, "fulfil") };
  if (request.status !== "verified")
    return { ok: false, output: transitionRefused(request, "erased") };
  const wiring = ctx.requests.erasure;
  const ops = ctx.entityOps;
  const atomically = ops?.atomically ?? null;
  if (wiring === undefined || ops === undefined || atomically === null)
    return { ok: false, output: erasureNotServed() };
  if (request.verifiedBy !== admitted.actorUserId) {
    return {
      ok: false,
      output: refuse(
        403,
        "subject_erasure_executor_not_verifier",
        "the erasure is planned and executed by the person who verified the request, so the submitter and the executor are two people",
      ),
    };
  }
  const identifiers = dataSubjectIdentifiers(ctx.manifest);
  const {
    subjectEntity: entity,
    subjectField: field,
    subjectIdentifierDigest: stored,
    digestKeyVersion,
  } = request;
  if (
    entity === null ||
    field === null ||
    stored === null ||
    digestKeyVersion === null ||
    request.submittedBy === null
  ) {
    return {
      ok: false,
      output: refuse(
        409,
        "subject_access_request_transition_refused",
        "this request names its subject by a registry id, not an identifier digest, so it cannot be erased here",
        { status: request.status },
      ),
    };
  }
  const primary = identifierFor(identifiers, entity, field);
  if (primary === undefined)
    return { ok: false, output: notAnIdentifier(entity, field, identifiers) };
  const digest = ctx.requests.digestIdentifierAt(
    digestKeyVersion,
    admitted.tenantId,
    entity,
    field,
    identifierComparisonForm(primary, value),
  );
  if (digest === null) {
    return {
      ok: false,
      output: refuse(
        409,
        "subject_identifier_unverifiable",
        `the key this request's identifier was digested under (version ${digestKeyVersion.toString()}) is no longer held, so the value cannot be checked against it`,
      ),
    };
  }
  if (!constantTimeEqualHex(digest, stored)) {
    return {
      ok: false,
      output: refuse(
        422,
        "subject_identifier_mismatch",
        `this value is not the ${entity}.${field} the request was submitted for`,
      ),
    };
  }
  // Further identifiers the same value names the person by (their email is also a candidate's and an
  // employee's). The executor asserts it; the plan and the proof name every identifier searched.
  const also = parsedBody["alsoIdentifiedBy"];
  const chosen: DataSubjectIdentifier[] = [primary];
  if (also !== undefined) {
    if (!Array.isArray(also) || also.length > MAX_ALSO_IDENTIFIED_BY) {
      return {
        ok: false,
        output: invalid(
          `alsoIdentifiedBy must be an array of at most ${MAX_ALSO_IDENTIFIED_BY.toString()} {entity, field} pairs`,
        ),
      };
    }
    for (const item of also as unknown[]) {
      const pair =
        typeof item === "object" && item !== null ? (item as Record<string, unknown>) : {};
      const e = pair["entity"];
      const f = pair["field"];
      if (typeof e !== "string" || typeof f !== "string" || Object.keys(pair).length !== 2) {
        return {
          ok: false,
          output: invalid("each alsoIdentifiedBy entry is exactly {entity, field}"),
        };
      }
      const found = identifierFor(identifiers, e, f);
      if (found === undefined) return { ok: false, output: notAnIdentifier(e, f, identifiers) };
      if (chosen.some((c) => c.entity === found.entity && c.field === found.field)) {
        return { ok: false, output: invalid(`${e}.${f} is named twice`) };
      }
      chosen.push(found);
    }
  }
  return {
    ok: true,
    tenantId: admitted.tenantId,
    actorUserId: admitted.actorUserId,
    principal: admitted.principal,
    request,
    identifiers: chosen,
    value,
    digest: stored,
    digestKeyVersion,
    wiring,
    ops: { ...ops, atomically },
  };
}

function erasureCounts(plan: SubjectErasurePlan): Record<string, number> {
  return { ...plan.counts };
}

/**
 * The company's longer retention periods, for a plan (ADR-0629). Read once per request, **before** any
 * transaction, so the plan the erase re-checks inside its unit of work is computed from the same map
 * and reads nothing on a second pooled connection while the unit holds one (ADR-0422's deadlock). A
 * read that fails refuses the plan rather than planning with the statutory periods: the plan a person
 * reviews must say how long the company keeps what it keeps.
 */
async function companyPeriodsFor(
  ctx: SubjectAccessRequestContext,
  tenantId: string,
): Promise<
  | {
      readonly ok: true;
      readonly periods: SubjectErasureCompanyPeriods;
      readonly reviews: SubjectErasureCompanyReviewIntervals;
    }
  | { readonly ok: false; readonly output: HandlerOutput }
> {
  const source = ctx.requests.erasure?.retentionPeriods;
  if (source === undefined) return { ok: true, periods: new Map(), reviews: new Map() };
  try {
    const rows = await source.read(tenantId);
    const periods = new Map<string, number>();
    const reviews = new Map<string, number>();
    for (const r of rows) {
      if (r.years !== null) periods.set(r.obligation, r.years);
      if (r.reviewEveryMonths !== null) reviews.set(r.obligation, r.reviewEveryMonths);
    }
    return { ok: true, periods, reviews };
  } catch {
    return {
      ok: false,
      output: refuse(
        503,
        "subject_erasure_retention_periods_unreadable",
        "the company's retention periods could not be read, so the plan could not say how long the records it keeps are kept; nothing was planned or erased",
      ),
    };
  }
}

function buildErasurePlanHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const a = await admitErasure(ctx, principal, params["id"], parsedBody, []);
    if (!a.ok) return a.output;
    const periods = await companyPeriodsFor(ctx, a.tenantId);
    if (!periods.ok) return periods.output;
    const planned = await planSubjectErasure(
      ctx,
      a.principal,
      a.tenantId,
      a.request.id,
      a.identifiers,
      a.value,
      periods.periods,
      periods.reviews,
    );
    if (planned.kind === "refused") return planned.output;
    // The plan names records by id and fields by name, never a value; recorded because it tells the
    // planner which records exist, as the export's record does.
    const refused = await recordOr503(ctx, {
      tenantId: a.tenantId,
      at: now(ctx).toISOString(),
      actorUserId: a.actorUserId,
      requestId: a.request.id,
      act: "erasure_planned",
      legalBasis: a.request.legalBasis,
      status: a.request.status,
      deadlineAt: a.request.deadlineAt,
      facts: { planSha256: planned.plan.planSha256, ...erasureCounts(planned.plan) },
    });
    if (refused !== null) return refused;
    // When each retained record would be deleted were the plan executed now (ADR-0621). Outside the
    // plan's digest, because the date moves with the clock; the erase computes it again from its own
    // instant and stores exactly that.
    const scheduledDeletionsIfErasedNow = scheduledDeletionsOf(
      planned.plan,
      now(ctx).toISOString(),
      planned.order,
    ).map((d) => ({
      action: d.action,
      entity: d.entity,
      recordId: d.recordId,
      obligation: d.obligation,
      retainUntil: d.retainUntil,
    }));
    return ok(ctx, 200, a.request, { plan: planned.plan, scheduledDeletionsIfErasedNow });
  };
}

class ErasurePlanChanged extends Error {
  constructor(readonly planSha256: string) {
    super("the plan changed inside the erasure's transaction");
    this.name = "ErasurePlanChanged";
  }
}

class ErasureRequestChanged extends Error {
  constructor() {
    super("the request changed inside the erasure's transaction");
    this.name = "ErasureRequestChanged";
  }
}

function planChanged(planSha256: string): HandlerOutput {
  return refuse(
    409,
    "subject_erasure_plan_changed",
    "the person's records changed since the plan was made; plan again, review it, and erase with the new plan's digest",
    { planSha256 },
  );
}

function writeRefusedOutput(err: SubjectErasureWriteRefused): HandlerOutput {
  const body =
    err.output.kind === "json" && typeof err.output.body === "object" && err.output.body !== null
      ? (err.output.body as Record<string, unknown>)
      : {};
  const code = typeof body["error"] === "string" ? body["error"] : null;
  const detail = typeof body["detail"] === "string" ? body["detail"] : null;
  const status = err.output.kind === "json" ? err.output.status : 500;
  return refuse(
    409,
    "subject_erasure_write_refused",
    `the ${err.operation} of ${err.entity} ${err.recordId} was refused${code !== null ? ` (${code})` : ""}; nothing in this erasure was written`,
    // `code`, not `error`: the inner refusal is the handler's answer quoted, and the body's own `error`
    // is this route's code.
    {
      entity: err.entity,
      recordId: err.recordId,
      operation: err.operation,
      refusal: { status, code, detail },
    },
  );
}

function buildEraseHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal, params, parsedBody, request: incoming }) => {
    const a = await admitErasure(ctx, principal, params["id"], parsedBody, ["planSha256"]);
    if (!a.ok) return a.output;
    const expected = parsedBody?.["planSha256"];
    if (typeof expected !== "string" || !PLAN_SHA_RE.test(expected)) {
      return invalid(
        "planSha256 must be the 64-hex digest of the plan you reviewed (from erasure-plan)",
      );
    }
    const periods = await companyPeriodsFor(ctx, a.tenantId);
    if (!periods.ok) return periods.output;
    const planned = await planSubjectErasure(
      ctx,
      a.principal,
      a.tenantId,
      a.request.id,
      a.identifiers,
      a.value,
      periods.periods,
      periods.reviews,
    );
    if (planned.kind === "refused") return planned.output;
    if (planned.plan.planSha256 !== expected) return planChanged(planned.plan.planSha256);
    const plan = planned.plan;
    const executedAt = now(ctx).toISOString();
    // The retained records whose obligation ends: scheduled from this erasure's own instant, so the
    // proof, the act's record and the stored schedule all name the same date (ADR-0621).
    const scheduled = scheduledDeletionsOf(plan, executedAt, planned.order);
    // The proof names a deletion date only: a review date is not a promise to the person, because a
    // review may keep the record (its obligation has no end the platform can compute).
    const retainUntilByKey = new Map(
      scheduled
        .filter((d) => d.action === "delete")
        .map((d) => [`${d.entity}:${d.recordId}`, d.retainUntil] as const),
    );
    const proof: SubjectErasureProofInput = {
      tenantId: a.tenantId,
      requestId: a.request.id,
      executedAt,
      executedBy: a.actorUserId,
      approvedBy: a.request.submittedBy as string,
      subject: {
        identifiers: plan.identifiers,
        identifierDigest: a.digest,
        digestKeyVersion: a.digestKeyVersion,
      },
      entries: plan.entries.map((e) => ({
        entity: e.entity,
        recordId: e.recordId,
        relation: e.relation,
        outcome: e.outcome,
        ...(e.fields !== undefined ? { fields: e.fields } : {}),
        ...(e.obligation !== undefined ? { obligation: e.obligation } : {}),
        ...(retainUntilByKey.has(`${e.entity}:${e.recordId}`)
          ? { retainUntil: retainUntilByKey.get(`${e.entity}:${e.recordId}`) as string }
          : {}),
      })),
      referencing: plan.referencing.map((r) => ({
        entity: r.entity,
        recordId: r.recordId,
        via: r.via,
        ...(r.afterErasure !== "unchanged" ? { afterErasure: r.afterErasure } : {}),
      })),
      linksRemoved: plan.linked
        .filter((l) => l.afterErasure === "link_removed")
        .map((l) => ({ association: l.association, leftId: l.leftId, rightId: l.rightId })),
    };
    const described = a.wiring.describe(proof);
    const event: SubjectAccessRequestActEvent = {
      tenantId: a.tenantId,
      at: executedAt,
      actorUserId: a.actorUserId,
      requestId: a.request.id,
      act: "erased",
      legalBasis: a.request.legalBasis,
      status: "complete",
      deadlineAt: a.request.deadlineAt,
      facts: {
        planSha256: plan.planSha256,
        manifestSha256: described.manifestSha256,
        tombstoneId: described.tombstoneId,
        ...erasureCounts(plan),
        answeredLate: Date.parse(executedAt) > Date.parse(a.request.deadlineAt),
        // The manifest's record list, by entity and id: what the proof's digest is over.
        manifest: canonicalJson({
          entries: proof.entries,
          referencing: proof.referencing,
          linksRemoved: proof.linksRemoved,
          identifiers: proof.subject.identifiers,
        }),
      },
    };
    const refused = await recordOr503(ctx, event);
    if (refused !== null) return refused;
    let finished: { readonly request: SubjectAccessRequest; readonly chainSequenceNumber: number };
    try {
      finished = await a.ops.atomically(a.tenantId, () =>
        runAsSubjectErasure(erasureAuditKeep(ctx.manifest), async () => {
          // Read again inside the transaction: what is erased is what the plan said, or nothing is.
          const again = await planSubjectErasure(
            ctx,
            a.principal,
            a.tenantId,
            a.request.id,
            a.identifiers,
            a.value,
            periods.periods,
            periods.reviews,
          );
          if (again.kind === "refused" || again.plan.planSha256 !== plan.planSha256) {
            throw new ErasurePlanChanged(
              again.kind === "planned" ? again.plan.planSha256 : plan.planSha256,
            );
          }
          await applySubjectErasure(
            a.ops,
            ctx.manifest,
            a.principal,
            incoming,
            a.tenantId,
            plan,
            again.order,
          );
          const done = await a.wiring.finishWithin({
            proof,
            scheduled,
            from: ["verified"],
            completedAt: executedAt,
            completedBy: a.actorUserId,
          });
          if (done.request === null) throw new ErasureRequestChanged();
          return { request: done.request, chainSequenceNumber: done.chainSequenceNumber };
        }),
      );
    } catch (err) {
      await recordNotApplied(ctx, event);
      if (err instanceof SubjectErasureWriteRefused) return writeRefusedOutput(err);
      if (err instanceof ErasurePlanChanged) return planChanged(err.planSha256);
      if (err instanceof ErasureRequestChanged) return concurrentlyChanged();
      throw err;
    }
    return ok(ctx, 200, finished.request, {
      erasure: {
        tombstoneId: described.tombstoneId,
        manifestSha256: described.manifestSha256,
        chainSequenceNumber: finished.chainSequenceNumber,
        plan,
        scheduledDeletions: scheduled.map((d) => ({
          action: d.action,
          entity: d.entity,
          recordId: d.recordId,
          obligation: d.obligation,
          retainUntil: d.retainUntil,
        })),
      },
    });
  };
}

// ── The schedule and the company's periods (ADR-0629) ───────────────────────────────────────────

const DEFAULT_SCHEDULE_LIMIT = 100;
const MAX_SCHEDULE_LIMIT = 500;

/**
 * `GET /v1/meta/subject-access/erasure-schedule`: the deletions and reviews this company's erasures
 * scheduled, soonest first. Ids, entity names, obligations and dates, never a value. Gated as the
 * erasure routes are — a subject-access role and a person — because the list names which records a
 * person's erasure kept.
 */
function buildErasureScheduleHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal, request }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    const source = ctx.requests.erasure?.schedule;
    if (source === undefined) return erasureNotServed();
    const statusRaw = firstQuery(request.query["status"]);
    let statuses: readonly SubjectErasureScheduleStatus[] | null = null;
    if (statusRaw !== undefined && statusRaw !== "") {
      const asked = statusRaw.split(",").map((x) => x.trim());
      const unknown = asked.filter(
        (x) => !(SUBJECT_ERASURE_SCHEDULE_STATUSES as readonly string[]).includes(x),
      );
      if (unknown.length > 0) {
        return invalid(
          `status must be one or more of ${SUBJECT_ERASURE_SCHEDULE_STATUSES.join(", ")}, comma-separated`,
        );
      }
      statuses = [...new Set(asked)] as SubjectErasureScheduleStatus[];
    }
    const limitRaw = firstQuery(request.query["limit"]);
    let limit = DEFAULT_SCHEDULE_LIMIT;
    if (limitRaw !== undefined && limitRaw !== "") {
      const n = Number(limitRaw);
      if (!Number.isInteger(n) || n < 1) return invalid("limit must be a positive integer");
      limit = Math.min(n, MAX_SCHEDULE_LIMIT);
    }
    let page: Awaited<ReturnType<NonNullable<typeof source>["list"]>>;
    try {
      page = await source.list(admitted.tenantId, { statuses, limit });
    } catch {
      return refuse(503, "subject_erasure_schedule_unreadable", "the schedule could not be read");
    }
    return {
      kind: "json",
      status: 200,
      headers: { "cache-control": "no-store" },
      // Rows the reader refused are counted rather than dropped: a short list reads as a complete one.
      body: { data: page.records, unreadable: page.unreadable, limit },
    };
  };
}

/** A schedule row id: the column is a UUID. Unanchored, because the route matcher splices it into its own pattern. */
const SCHEDULE_ID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const SCHEDULE_ID_RE = new RegExp(`^${SCHEDULE_ID_PATTERN}$`);
const MAX_CLOSE_REASON_LENGTH = 500;

/**
 * The states a person may close a row from (ADR-0638), by its action. A `delete` row is closed only
 * once it has failed — a person looked at a refused deletion and dealt with it — because closing a
 * waiting one would cancel a deletion the erasure promised. A `review` row may be closed while it
 * waits as well, because closing it is how a person says the obligation that kept the record ended.
 */
const SCHEDULE_CLOSABLE_FROM: Readonly<
  Record<SubjectErasureScheduleEntry["action"], readonly SubjectErasureScheduleStatus[]>
> = Object.freeze({
  delete: ["failed"],
  review: ["scheduled", "failed"],
});

type ScheduleRowLoaded =
  | {
      readonly ok: true;
      readonly tenantId: string;
      readonly actorUserId: string;
      readonly row: SubjectErasureScheduleEntry;
      readonly source: NonNullable<SubjectErasureWiring["schedule"]>;
    }
  | { readonly ok: false; readonly output: HandlerOutput };

/** The grant and the person, the deployment serving erasure, and the row itself. */
async function loadScheduleRow(
  ctx: SubjectAccessRequestContext,
  principal: ResolvedPrincipal | null,
  id: string | undefined,
): Promise<ScheduleRowLoaded> {
  const admitted = admit(ctx, principal);
  if (!admitted.ok) return admitted;
  const source = ctx.requests.erasure?.schedule;
  if (source === undefined) return { ok: false, output: erasureNotServed() };
  if (id === undefined || !SCHEDULE_ID_RE.test(id)) {
    return { ok: false, output: invalid("the schedule row id must be a lowercase uuid") };
  }
  let row: SubjectErasureScheduleEntry | null;
  try {
    row = await source.read(admitted.tenantId, id);
  } catch {
    return {
      ok: false,
      output: refuse(
        503,
        "subject_erasure_schedule_unreadable",
        "the schedule row could not be read; do not treat this as an absence",
      ),
    };
  }
  if (row === null) {
    return {
      ok: false,
      output: refuse(
        404,
        "subject_erasure_schedule_row_not_found",
        `no schedule row ${id} in this tenant`,
      ),
    };
  }
  return { ok: true, tenantId: admitted.tenantId, actorUserId: admitted.actorUserId, row, source };
}

function scheduleTransitionRefused(row: SubjectErasureScheduleEntry, act: string): HandlerOutput {
  return refuse(
    409,
    "subject_erasure_schedule_transition_refused",
    `a ${row.status} ${row.action} row cannot be ${act}`,
    { status: row.status, action: row.action },
  );
}

/**
 * Records a schedule act, writes it, and settles the outcome: a write that no longer matched (another
 * person or a sweep moved the row first) leaves a second record saying it was not applied, and a write
 * that throws does the same before the error goes on to the gateway's fixed 500.
 */
async function applyScheduleAct(
  loaded: Extract<ScheduleRowLoaded, { ok: true }>,
  event: SubjectErasureScheduleEvent,
  write: () => ReturnType<NonNullable<SubjectErasureWiring["schedule"]>["retry"]>,
): Promise<HandlerOutput> {
  try {
    await loaded.source.record(event);
  } catch {
    return refuse(
      503,
      "subject_access_unrecordable",
      "the act could not be recorded, so it was not applied",
    );
  }
  const notApplied = async (): Promise<void> => {
    try {
      await loaded.source.record({ ...event, act: "act_not_applied" });
    } catch {
      // The answer below is the caller's either way.
    }
  };
  let outcome: Awaited<ReturnType<typeof write>>;
  try {
    outcome = await write();
  } catch (err) {
    await notApplied();
    throw err;
  }
  if (outcome.kind === "written") {
    return {
      kind: "json",
      status: 200,
      headers: { "cache-control": "no-store" },
      body: { entry: outcome.entry },
    };
  }
  await notApplied();
  return outcome.kind === "claimed"
    ? refuse(
        409,
        "subject_erasure_schedule_row_busy",
        "a sweep is working on this row right now; try again in a few minutes",
      )
    : refuse(
        409,
        "subject_erasure_schedule_row_changed",
        "the row changed while this act was in flight; read the schedule again",
      );
}

/**
 * `POST /v1/meta/subject-access/erasure-schedule/{scheduleId}/retry` (ADR-0638): puts a `failed` row
 * back in the sweep's queue. The row keeps its date — already past, so the next pass takes it — and
 * its attempts and last refusal, so a person can see what happened before. Recorded first.
 */
function buildErasureScheduleRetryHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const loaded = await loadScheduleRow(ctx, principal, params["scheduleId"]);
    if (!loaded.ok) return loaded.output;
    if (parsedBody !== null) {
      const extra = unknownKeys(parsedBody, []);
      if (extra !== null) return invalid(extra);
    }
    const { row } = loaded;
    if (row.status !== "failed") return scheduleTransitionRefused(row, "retried");
    return applyScheduleAct(
      loaded,
      {
        tenantId: loaded.tenantId,
        at: now(ctx).toISOString(),
        actorUserId: loaded.actorUserId,
        scheduleId: row.id,
        requestId: row.requestId,
        entity: row.entity,
        recordId: row.recordId,
        action: row.action,
        fromStatus: row.status,
        toStatus: "scheduled",
        act: "retried",
      },
      () => loaded.source.retry(loaded.tenantId, row.id),
    );
  };
}

/**
 * `POST /v1/meta/subject-access/erasure-schedule/{scheduleId}/close` with `{reason}` (ADR-0638):
 * closes a failed deletion a person dealt with, or a review whose obligation ended. Nothing acts on a
 * closed row again; deleting the record itself, where that is the outcome, stays a person's act. The
 * reason is kept on the row and not in the audit record, which outlives an erasure.
 */
function buildErasureScheduleCloseHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const loaded = await loadScheduleRow(ctx, principal, params["scheduleId"]);
    if (!loaded.ok) return loaded.output;
    if (parsedBody === null) return invalid("a JSON body {reason} is required");
    const extra = unknownKeys(parsedBody, ["reason"]);
    if (extra !== null) return invalid(extra);
    const raw = parsedBody["reason"];
    const reason = typeof raw === "string" ? raw.trim() : "";
    if (reason.length === 0 || reason.length > MAX_CLOSE_REASON_LENGTH) {
      return invalid(
        `reason is required: 1 to ${MAX_CLOSE_REASON_LENGTH.toString()} characters saying why the row is closed`,
      );
    }
    const { row } = loaded;
    const from = SCHEDULE_CLOSABLE_FROM[row.action];
    if (!from.includes(row.status)) return scheduleTransitionRefused(row, "closed");
    const at = now(ctx).toISOString();
    return applyScheduleAct(
      loaded,
      {
        tenantId: loaded.tenantId,
        at,
        actorUserId: loaded.actorUserId,
        scheduleId: row.id,
        requestId: row.requestId,
        entity: row.entity,
        recordId: row.recordId,
        action: row.action,
        fromStatus: row.status,
        toStatus: "closed",
        act: "closed",
      },
      () => loaded.source.close(loaded.tenantId, row.id, from, loaded.actorUserId, at, reason),
    );
  };
}

interface RetentionPeriodView {
  readonly obligation: ErasureRetentionObligation;
  /** The period the obligation's own name states, or `null` when it has none. */
  readonly statutoryYears: number | null;
  /** For an obligation with no period: how often its records are put up for review. */
  readonly reviewEveryYears: number | null;
  /** The company's own longer period, or `null` when the statutory one is in force. */
  readonly companyYears: number | null;
  /** The period an erasure schedules with now, or `null` when the obligation has none. */
  readonly effectiveYears: number | null;
  /** For an obligation with no period: the company's own review interval in months (ADR-0638), or `null`. */
  readonly companyReviewEveryMonths: number | null;
  /** For an obligation with no period: the interval reviews are scheduled with now, in months. */
  readonly effectiveReviewEveryMonths: number | null;
  readonly setBy: string | null;
  readonly setAt: string | null;
}

function periodsView(rows: readonly SubjectErasureRetentionPeriod[]): RetentionPeriodView[] {
  const byObligation = new Map(rows.map((r) => [r.obligation, r] as const));
  return (Object.keys(ERASURE_RETENTION_PERIOD_YEARS) as ErasureRetentionObligation[])
    .sort()
    .map((obligation) => {
      const statutory = ERASURE_RETENTION_PERIOD_YEARS[obligation];
      const reviewYears = ERASURE_RETENTION_REVIEW_INTERVAL_YEARS[obligation];
      const own = byObligation.get(obligation);
      const ownYears = own?.years ?? null;
      const ownReview = own?.reviewEveryMonths ?? null;
      const company = statutory !== null && ownYears !== null && ownYears > statutory ? ownYears : null;
      const companyReview = reviewYears !== null ? ownReview : null;
      const setByCompany = company !== null || companyReview !== null;
      return {
        obligation,
        statutoryYears: statutory,
        reviewEveryYears: reviewYears,
        companyYears: company,
        effectiveYears: statutory === null ? null : Math.max(statutory, company ?? statutory),
        companyReviewEveryMonths: companyReview,
        effectiveReviewEveryMonths:
          reviewYears === null ? null : (companyReview ?? reviewYears * 12),
        setBy: setByCompany ? (own?.setBy ?? null) : null,
        setAt: setByCompany ? (own?.setAt ?? null) : null,
      };
    });
}

function periodsBody(
  rows: readonly SubjectErasureRetentionPeriod[],
  extra?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    data: periodsView(rows),
    maxYears: ERASURE_RETENTION_MAX_YEARS,
    marginYears: ERASURE_RETENTION_MARGIN_YEARS,
    reviewIntervalMinMonths: ERASURE_REVIEW_INTERVAL_MIN_MONTHS,
    reviewIntervalMaxMonths: ERASURE_REVIEW_INTERVAL_MAX_MONTHS,
    ...extra,
  };
}

function periodsUnreadable(): HandlerOutput {
  return refuse(
    503,
    "subject_erasure_retention_periods_unreadable",
    "the company's retention periods could not be read",
  );
}

/** `GET /v1/meta/subject-access/retention-periods`: each obligation, its statutory period and the company's own. */
function buildRetentionPeriodsHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    const source = ctx.requests.erasure?.retentionPeriods;
    if (source === undefined) return erasureNotServed();
    let rows: readonly SubjectErasureRetentionPeriod[];
    try {
      rows = await source.read(admitted.tenantId);
    } catch {
      return periodsUnreadable();
    }
    return {
      kind: "json",
      status: 200,
      headers: { "cache-control": "no-store" },
      body: periodsBody(rows),
    };
  };
}

/**
 * `PUT /v1/meta/subject-access/retention-periods/{obligation}` with `{years}`: lengthens the company's
 * period for one obligation, or (`years: null`) returns it to the statutory one. A shorter period than
 * the statutory one is refused, never clamped. Recorded in the audit trail before it is written, and a
 * change that cannot be recorded is not made.
 */
function buildRetentionPeriodSetHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    const source = ctx.requests.erasure?.retentionPeriods;
    if (source === undefined) return erasureNotServed();
    if (parsedBody === null)
      return invalid(
        "a JSON body {years} is required; years: null returns to the statutory period",
      );
    const extra = unknownKeys(parsedBody, ["years", "redateScheduled", "dryRun"]);
    if (extra !== null) return invalid(extra);
    if (!("years" in parsedBody))
      return invalid("years is required; years: null returns to the statutory period");
    const redateRaw = parsedBody["redateScheduled"];
    if (redateRaw !== undefined && typeof redateRaw !== "boolean")
      return invalid("redateScheduled must be true or false");
    const redate = redateRaw === true;
    const dryRunRaw = parsedBody["dryRun"];
    if (dryRunRaw !== undefined && typeof dryRunRaw !== "boolean")
      return invalid("dryRun must be true or false");
    const dryRun = dryRunRaw === true;
    const obligation = params["obligation"] ?? "";
    const years = parsedBody["years"];
    if (years !== null) {
      const refused = erasureRetentionPeriodRefusal(obligation, years);
      if (refused !== null) {
        return refuse(422, "subject_erasure_retention_period_refused", refused, { obligation });
      }
    } else if (!isErasureRetentionObligation(obligation)) {
      return refuse(
        422,
        "subject_erasure_retention_period_refused",
        erasureRetentionPeriodRefusal(obligation, null) ?? "not a retention obligation",
        { obligation },
      );
    }
    const ob = obligation as ErasureRetentionObligation;
    const statutory = ERASURE_RETENTION_PERIOD_YEARS[ob];
    if (statutory === null) {
      return refuse(
        422,
        "subject_erasure_retention_period_refused",
        erasureRetentionPeriodRefusal(ob, 1) ?? "this obligation has no fixed period",
        { obligation },
      );
    }
    let before: readonly SubjectErasureRetentionPeriod[];
    try {
      before = await source.read(admitted.tenantId);
    } catch {
      return periodsUnreadable();
    }
    const previous = before.find((r) => r.obligation === ob)?.years ?? null;
    // Setting the statutory period itself is stored as no company period: there is nothing to lengthen.
    const next = years === null || years === statutory ? null : (years as number);
    // A re-date only ever moves a date later (ADR-0638), so it is asked only of a change that lengthens
    // the period in force; refused before anything is recorded otherwise.
    if (redate && (next ?? statutory) <= (previous ?? statutory)) {
      return refuse(
        422,
        "subject_erasure_redate_not_lengthening",
        `re-dating moves scheduled deletions later by a lengthening; ${ob} goes from ${(previous ?? statutory).toString()} to ${(next ?? statutory).toString()} years, which does not lengthen it. Nothing changed.`,
        { obligation: ob },
      );
    }
    // ADR-0648: a dry run is the same change asked and refused exactly as the real one, answered with
    // what it would do and neither recorded nor written — the console shows the count before the
    // person confirms. It reads, so it records nothing, as the periods list records nothing.
    if (dryRun) {
      let preview: SubjectErasureRedatePreview | null = null;
      if (redate) {
        try {
          preview = await source.previewRedate(admitted.tenantId, ob, next ?? statutory, statutory);
        } catch {
          return periodsUnreadable();
        }
      }
      return {
        kind: "json",
        status: 200,
        headers: { "cache-control": "no-store" },
        body: periodsBody(before, {
          dryRun: true,
          proposed: {
            obligation: ob,
            statutoryYears: statutory,
            previousYears: previous,
            years: next,
            effectiveYears: next ?? statutory,
            redateScheduled: redate,
          },
          preview,
        }),
      };
    }
    const at = now(ctx).toISOString();
    const event = {
      tenantId: admitted.tenantId,
      at,
      actorUserId: admitted.actorUserId,
      obligation: ob,
      statutoryYears: statutory,
      previousYears: previous,
      years: next,
      act: "retention_period_set" as const,
      redateScheduled: redate,
    };
    try {
      await source.record(event);
    } catch {
      return refuse(
        503,
        "subject_access_unrecordable",
        "the change could not be recorded, so it was not applied",
      );
    }
    let result: SubjectErasureRedateResult;
    try {
      result = await source.set(
        admitted.tenantId,
        ob,
        next,
        admitted.actorUserId,
        at,
        redate ? { statutoryYears: statutory } : null,
      );
    } catch (err) {
      try {
        await source.record({ ...event, act: "act_not_applied" });
      } catch {
        // The error below is the caller's answer either way.
      }
      throw err;
    }
    let after: readonly SubjectErasureRetentionPeriod[];
    try {
      after = await source.read(admitted.tenantId);
    } catch {
      return periodsUnreadable();
    }
    return {
      kind: "json",
      status: 200,
      headers: { "cache-control": "no-store" },
      body: periodsBody(after, { redate: redate ? result : null }),
    };
  };
}

/**
 * `PUT /v1/meta/subject-access/retention-periods/{obligation}/review-interval` with `{months}`
 * (ADR-0638): sets how often the company's records kept under an obligation with no fixed period are
 * put up for review, or (`months: null`) returns to the kernel's interval. Bounded by
 * `erasureReviewIntervalRefusal`. Recorded first, like a period change; rows already scheduled keep
 * their next review date, and the review after uses the new interval.
 */
function buildReviewIntervalSetHandler(ctx: SubjectAccessRequestContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const admitted = admit(ctx, principal);
    if (!admitted.ok) return admitted.output;
    const source = ctx.requests.erasure?.retentionPeriods;
    if (source === undefined) return erasureNotServed();
    if (parsedBody === null)
      return invalid("a JSON body {months} is required; months: null returns to the default");
    const extra = unknownKeys(parsedBody, ["months"]);
    if (extra !== null) return invalid(extra);
    if (!("months" in parsedBody))
      return invalid("months is required; months: null returns to the default");
    const obligation = params["obligation"] ?? "";
    const months = parsedBody["months"];
    const refused = erasureReviewIntervalRefusal(
      obligation,
      months === null ? ERASURE_REVIEW_INTERVAL_MIN_MONTHS : months,
    );
    if (refused !== null) {
      return refuse(422, "subject_erasure_review_interval_refused", refused, { obligation });
    }
    const ob = obligation as ErasureRetentionObligation;
    const defaultMonths = (ERASURE_RETENTION_REVIEW_INTERVAL_YEARS[ob] ?? 0) * 12;
    let before: readonly SubjectErasureRetentionPeriod[];
    try {
      before = await source.read(admitted.tenantId);
    } catch {
      return periodsUnreadable();
    }
    const previous = before.find((r) => r.obligation === ob)?.reviewEveryMonths ?? null;
    // The default itself is stored as no company interval.
    const next = months === null || months === defaultMonths ? null : (months as number);
    const at = now(ctx).toISOString();
    const event = {
      tenantId: admitted.tenantId,
      at,
      actorUserId: admitted.actorUserId,
      obligation: ob,
      defaultMonths,
      previousMonths: previous,
      months: next,
      act: "review_interval_set" as const,
    };
    try {
      await source.recordReviewInterval(event);
    } catch {
      return refuse(
        503,
        "subject_access_unrecordable",
        "the change could not be recorded, so it was not applied",
      );
    }
    try {
      await source.setReviewInterval(admitted.tenantId, ob, next, admitted.actorUserId, at);
    } catch (err) {
      try {
        await source.recordReviewInterval({ ...event, act: "act_not_applied" });
      } catch {
        // The error below is the caller's answer either way.
      }
      throw err;
    }
    let after: readonly SubjectErasureRetentionPeriod[];
    try {
      after = await source.read(admitted.tenantId);
    } catch {
      return periodsUnreadable();
    }
    return {
      kind: "json",
      status: 200,
      headers: { "cache-control": "no-store" },
      body: periodsBody(after),
    };
  };
}

function lit(value: string): PathSegment {
  return { kind: "literal", value };
}

const BASE = [lit("v1"), lit("meta"), lit("subject-access"), lit("requests")];
const ID: PathSegment = { kind: "parameter", name: "id", pattern: REQUEST_ID_PATTERN };
const SUBJECT_ACCESS_BASE = [lit("v1"), lit("meta"), lit("subject-access")];
const OBLIGATION: PathSegment = {
  kind: "parameter",
  name: "obligation",
  pattern: "[a-z][a-z0-9_]{0,63}",
};
const SCHEDULE_ID: PathSegment = {
  kind: "parameter",
  name: "scheduleId",
  pattern: SCHEDULE_ID_PATTERN,
};

export interface SubjectAccessRequestRouteDefinition {
  readonly operationId: string;
  readonly method: RouteDefinition["method"];
  readonly pathSegments: readonly PathSegment[];
  readonly handler: Handler;
}

/** The fifteen routes, in registration order. `compileOperateServer` registers them beside the export. */
export function buildSubjectAccessRequestRoutes(
  ctx: SubjectAccessRequestContext,
): readonly SubjectAccessRequestRouteDefinition[] {
  const ids = SUBJECT_ACCESS_REQUEST_OPERATION_IDS;
  return [
    { operationId: ids.list, method: "GET", pathSegments: BASE, handler: buildListHandler(ctx) },
    {
      operationId: ids.submit,
      method: "POST",
      pathSegments: BASE,
      handler: buildSubmitHandler(ctx),
    },
    {
      operationId: ids.read,
      method: "GET",
      pathSegments: [...BASE, ID],
      handler: buildReadHandler(ctx),
    },
    {
      operationId: ids.verify,
      method: "POST",
      pathSegments: [...BASE, ID, lit("verify")],
      handler: buildVerifyHandler(ctx),
    },
    {
      operationId: ids.fulfil,
      method: "POST",
      pathSegments: [...BASE, ID, lit("fulfil")],
      handler: buildFulfilHandler(ctx),
    },
    {
      operationId: ids.reject,
      method: "POST",
      pathSegments: [...BASE, ID, lit("reject")],
      handler: buildRejectHandler(ctx),
    },
    {
      operationId: ids.extend,
      method: "POST",
      pathSegments: [...BASE, ID, lit("extend")],
      handler: buildExtendHandler(ctx),
    },
    {
      operationId: ids.erasurePlan,
      method: "POST",
      pathSegments: [...BASE, ID, lit("erasure-plan")],
      handler: buildErasurePlanHandler(ctx),
    },
    {
      operationId: ids.erase,
      method: "POST",
      pathSegments: [...BASE, ID, lit("erase")],
      handler: buildEraseHandler(ctx),
    },
    {
      operationId: ids.erasureSchedule,
      method: "GET",
      pathSegments: [...SUBJECT_ACCESS_BASE, lit("erasure-schedule")],
      handler: buildErasureScheduleHandler(ctx),
    },
    {
      operationId: ids.erasureScheduleRetry,
      method: "POST",
      pathSegments: [...SUBJECT_ACCESS_BASE, lit("erasure-schedule"), SCHEDULE_ID, lit("retry")],
      handler: buildErasureScheduleRetryHandler(ctx),
    },
    {
      operationId: ids.erasureScheduleClose,
      method: "POST",
      pathSegments: [...SUBJECT_ACCESS_BASE, lit("erasure-schedule"), SCHEDULE_ID, lit("close")],
      handler: buildErasureScheduleCloseHandler(ctx),
    },
    {
      operationId: ids.retentionPeriods,
      method: "GET",
      pathSegments: [...SUBJECT_ACCESS_BASE, lit("retention-periods")],
      handler: buildRetentionPeriodsHandler(ctx),
    },
    {
      operationId: ids.retentionPeriodSet,
      method: "PUT",
      pathSegments: [...SUBJECT_ACCESS_BASE, lit("retention-periods"), OBLIGATION],
      handler: buildRetentionPeriodSetHandler(ctx),
    },
    {
      operationId: ids.reviewIntervalSet,
      method: "PUT",
      pathSegments: [
        ...SUBJECT_ACCESS_BASE,
        lit("retention-periods"),
        OBLIGATION,
        lit("review-interval"),
      ],
      handler: buildReviewIntervalSetHandler(ctx),
    },
  ];
}

// ── API description ────────────────────────────────────────────────────────────────────────────────

const ROLE_REQUIRED: OpenApiRouteRefusal = {
  status: "403",
  code: "subject_access_role_required",
  sentence: "The caller holds no role granted by --subject-access-role.",
};
const NEEDS_PERSON: OpenApiRouteRefusal = {
  status: "403",
  code: "subject_access_request_needs_person",
  sentence:
    "The credential names no person — a shared api-key or an agent — and every act on a request is attributed to one.",
};
const REQUEST_INVALID: OpenApiRouteRefusal = {
  status: "400",
  code: "subject_access_request_invalid",
  sentence: "The body or query is malformed; `detail` names what is wrong. Nothing was written.",
};
const UNREADABLE: OpenApiRouteRefusal = {
  status: "503",
  code: "subject_access_request_unreadable",
  sentence: "A stored request could not be read; this is not an absence.",
};
const NOT_FOUND: OpenApiRouteRefusal = {
  status: "404",
  code: "subject_access_request_not_found",
  sentence: "No request with this id exists in the caller's tenant.",
};
const UNRECORDABLE: OpenApiRouteRefusal = {
  status: "503",
  code: "subject_access_unrecordable",
  sentence:
    "The act or the export could not be recorded in the audit trail, so nothing was applied or served.",
};
const TRANSITION_REFUSED: OpenApiRouteRefusal = {
  status: "409",
  code: "subject_access_request_transition_refused",
  sentence: "The request's status does not allow this act; `status` is its current status.",
  properties: { status: { type: "string", enum: [...SUBJECT_ACCESS_STATUSES] } },
};
const CONCURRENTLY_CHANGED: OpenApiRouteRefusal = {
  status: "409",
  code: "subject_access_request_concurrently_changed",
  sentence: "Another act changed the request first; nothing was written by this one.",
};
const NOT_AN_IDENTIFIER: OpenApiRouteRefusal = {
  status: "422",
  code: "field_not_a_subject_identifier",
  sentence: "The field is not marked `dataSubject`; `identifiers` lists the ones that are.",
  properties: { identifiers: { type: "array", items: { type: "string" } } },
};

const RIGHT_MISMATCH: OpenApiRouteRefusal = {
  status: "409",
  code: "subject_access_request_right_mismatch",
  sentence:
    "The request's right is answered the other way: an export by fulfil, an erasure by erase. `right` names it.",
  properties: { right: { type: ["string", "null"] } },
};
// One sentence per code, whatever the status (ADR-0621): the API description has one component per
// code, so two declarations of one code with different sentences refused the whole document on every
// deployment that mounts the erasure routes.
const ERASURE_NOT_SERVED_SENTENCE =
  "This deployment does not run per-person erasures (--subject-erasure, a Postgres store and an audit chain), or does not serve a write the erasure needs.";
const IDENTIFIER_UNVERIFIABLE_SENTENCE =
  "The key the identifier is digested under is not held by this deployment, so the identifier cannot be digested or checked. Nothing was read.";
const ERASURE_NOT_SERVED: OpenApiRouteRefusal = {
  status: "503",
  code: "subject_erasure_not_served",
  sentence: ERASURE_NOT_SERVED_SENTENCE,
};
const IDENTIFIER_MISMATCH: OpenApiRouteRefusal = {
  status: "422",
  code: "subject_identifier_mismatch",
  sentence:
    "The value does not digest to the identifier the request was submitted for. Nothing was read.",
};
const IDENTIFIER_UNVERIFIABLE_409: OpenApiRouteRefusal = {
  status: "409",
  code: "subject_identifier_unverifiable",
  sentence: IDENTIFIER_UNVERIFIABLE_SENTENCE,
};
const ERASURE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  {
    status: "403",
    code: "subject_erasure_executor_not_verifier",
    sentence: "An erasure is planned and executed by the person who verified the request.",
  },
  {
    status: "422",
    code: "subject_erasure_incomplete",
    sentence:
      "The person's records could not all be read within the read ceiling; nothing was erased.",
    properties: {
      incompleteSections: { type: "array", items: { type: "string" } },
      unreached: { type: "array", items: { type: "string" } },
    },
  },
  {
    status: "422",
    code: "subject_erasure_undeclared",
    sentence:
      "Entities among the person's records declare no erasure; `entities` names them. Nothing was erased.",
    properties: { entities: { type: "array", items: { type: "string" } } },
  },
  {
    status: "403",
    code: "subject_erasure_grant_insufficient",
    sentence:
      "The erasure would read or change records the caller's roles cannot; `refusals` names the grants.",
    properties: { refusals: { type: "array", items: { type: "object" } } },
  },
  {
    status: "409",
    code: "subject_erasure_delete_restricted",
    sentence:
      "Records referencing the person's records would block their deletion (restrict); `references` names them.",
    properties: { references: { type: "array", items: { type: "object" } } },
  },
];

const PERIODS_UNREADABLE: OpenApiRouteRefusal = {
  status: "503",
  code: "subject_erasure_retention_periods_unreadable",
  sentence:
    "The company's retention periods could not be read, so nothing that depends on them was planned, erased or changed.",
};
const COMMON: readonly OpenApiRouteRefusal[] = [ROLE_REQUIRED, NEEDS_PERSON];
const SCHEDULE_UNREADABLE: OpenApiRouteRefusal = {
  status: "503",
  code: "subject_erasure_schedule_unreadable",
  sentence:
    "The schedule of deletions and reviews could not be read; this is not an empty schedule or a missing row.",
};
/** What retrying or closing a schedule row may answer (ADR-0638). */
const SCHEDULE_ACT_REFUSALS: readonly OpenApiRouteRefusal[] = [
  ...COMMON,
  REQUEST_INVALID,
  ERASURE_NOT_SERVED,
  SCHEDULE_UNREADABLE,
  {
    status: "404",
    code: "subject_erasure_schedule_row_not_found",
    sentence: "No schedule row with this id exists in the caller's tenant.",
  },
  {
    status: "409",
    code: "subject_erasure_schedule_transition_refused",
    sentence:
      "The row's state does not allow this act: only a failed row is retried, a deletion is closed only once it has failed, and a review is closed while it waits or has failed. `status` and `action` say what the row is.",
    properties: {
      status: { type: "string", enum: [...SUBJECT_ERASURE_SCHEDULE_STATUSES] },
      action: { type: "string", enum: ["delete", "review"] },
    },
  },
  {
    status: "409",
    code: "subject_erasure_schedule_row_changed",
    sentence: "Another act or a sweep moved the row first; nothing was written by this one.",
  },
  {
    status: "409",
    code: "subject_erasure_schedule_row_busy",
    sentence:
      "A sweep holds this row right now; nothing was written. Its claim ends within a few minutes.",
  },
  UNRECORDABLE,
];
const LOADED: readonly OpenApiRouteRefusal[] = [...COMMON, REQUEST_INVALID, NOT_FOUND, UNREADABLE];

/** The refusals each route answers, for `GET /v1/meta/openapi` (ADR-0485). */
export const SUBJECT_ACCESS_REQUEST_REFUSALS: Readonly<
  Record<SubjectAccessRequestRoute, readonly OpenApiRouteRefusal[]>
> = Object.freeze({
  list: [...COMMON, REQUEST_INVALID, UNREADABLE],
  read: LOADED,
  submit: [
    ...COMMON,
    REQUEST_INVALID,
    {
      status: "400",
      code: "subject_identifier_unknown",
      sentence: "The entity is not one this tenant's manifest declares.",
    },
    NOT_AN_IDENTIFIER,
    UNRECORDABLE,
    {
      status: "503",
      code: "subject_identifier_unverifiable",
      sentence: IDENTIFIER_UNVERIFIABLE_SENTENCE,
    },
    { status: "422", code: "subject_erasure_not_served", sentence: ERASURE_NOT_SERVED_SENTENCE },
  ],
  verify: [
    ...LOADED,
    TRANSITION_REFUSED,
    CONCURRENTLY_CHANGED,
    {
      status: "403",
      code: "subject_access_verifier_is_submitter",
      sentence: "The verifier must be a different person from the submitter (four-eyes).",
    },
    UNRECORDABLE,
  ],
  fulfil: [
    ...LOADED,
    TRANSITION_REFUSED,
    CONCURRENTLY_CHANGED,
    RIGHT_MISMATCH,
    NOT_AN_IDENTIFIER,
    IDENTIFIER_MISMATCH,
    {
      status: "403",
      code: "subject_access_grant_insufficient",
      sentence:
        "The export would disclose records or fields the caller's roles cannot read; it never withholds, so nothing was served.",
      properties: { refusals: { type: "array", items: { type: "object" } } },
    },
    UNRECORDABLE,
  ],
  reject: [...LOADED, TRANSITION_REFUSED, CONCURRENTLY_CHANGED, UNRECORDABLE],
  erasurePlan: [
    ...LOADED,
    TRANSITION_REFUSED,
    RIGHT_MISMATCH,
    NOT_AN_IDENTIFIER,
    IDENTIFIER_MISMATCH,
    IDENTIFIER_UNVERIFIABLE_409,
    ERASURE_NOT_SERVED,
    PERIODS_UNREADABLE,
    ...ERASURE_REFUSALS,
    UNRECORDABLE,
  ],
  erase: [
    ...LOADED,
    TRANSITION_REFUSED,
    CONCURRENTLY_CHANGED,
    RIGHT_MISMATCH,
    NOT_AN_IDENTIFIER,
    IDENTIFIER_MISMATCH,
    IDENTIFIER_UNVERIFIABLE_409,
    ERASURE_NOT_SERVED,
    PERIODS_UNREADABLE,
    ...ERASURE_REFUSALS,
    {
      status: "409",
      code: "subject_erasure_plan_changed",
      sentence:
        "The person's records changed since the plan; `planSha256` is the current plan's digest. Nothing was erased.",
      properties: { planSha256: { type: "string" } },
    },
    {
      status: "409",
      code: "subject_erasure_write_refused",
      sentence:
        "A write inside the erasure was refused (`refusal` carries the handler's answer); the whole erasure rolled back.",
      properties: {
        entity: { type: "string" },
        recordId: { type: "string" },
        refusal: { type: "object" },
      },
    },
    UNRECORDABLE,
  ],
  erasureSchedule: [...COMMON, REQUEST_INVALID, ERASURE_NOT_SERVED, SCHEDULE_UNREADABLE],
  erasureScheduleRetry: SCHEDULE_ACT_REFUSALS,
  erasureScheduleClose: SCHEDULE_ACT_REFUSALS,
  retentionPeriods: [...COMMON, ERASURE_NOT_SERVED, PERIODS_UNREADABLE],
  retentionPeriodSet: [
    ...COMMON,
    REQUEST_INVALID,
    ERASURE_NOT_SERVED,
    PERIODS_UNREADABLE,
    {
      status: "422",
      code: "subject_erasure_retention_period_refused",
      sentence:
        "A company may lengthen an obligation's retention period, never shorten it below the statutory one; `detail` says why this one was refused. Nothing changed.",
      properties: { obligation: { type: "string" } },
    },
    {
      status: "422",
      code: "subject_erasure_redate_not_lengthening",
      sentence:
        "Re-dating moves the deletions already scheduled later by a lengthening, and this change does not lengthen the period in force. Nothing changed.",
      properties: { obligation: { type: "string" } },
    },
    UNRECORDABLE,
  ],
  reviewIntervalSet: [
    ...COMMON,
    REQUEST_INVALID,
    ERASURE_NOT_SERVED,
    PERIODS_UNREADABLE,
    {
      status: "422",
      code: "subject_erasure_review_interval_refused",
      sentence:
        "A review interval is a whole number of months within the bounds, for an obligation with no fixed period; `detail` says why this one was refused. Nothing changed.",
      properties: { obligation: { type: "string" } },
    },
    UNRECORDABLE,
  ],
  extend: [
    ...LOADED,
    CONCURRENTLY_CHANGED,
    {
      status: "422",
      code: "subject_access_extension_refused",
      sentence: "Article 12(3) does not allow this extension; `refusal` says why.",
      properties: { refusal: { type: "string" } },
    },
    UNRECORDABLE,
  ],
});

const VIEW_SCHEMA = {
  type: "object",
  description:
    "A subject-access request. The subject's identifier value is never stored or returned.",
  properties: {
    id: { type: "string" },
    right: { type: ["string", "null"], enum: [...SUBJECT_ACCESS_RIGHTS, null] },
    status: { type: "string", enum: [...SUBJECT_ACCESS_STATUSES] },
    deadline: { type: "object" },
  },
} as const;

const REQUEST_BODY_DESCRIPTIONS: Partial<
  Record<SubjectAccessRequestRoute, OpenApiRouteDescription["requestBody"]>
> = {
  submit: {
    required: true,
    mediaType: "application/json",
    schema: {
      type: "object",
      required: ["right", "entity", "field", "value"],
      additionalProperties: false,
      properties: {
        right: { type: "string", enum: [...SUBJECT_ACCESS_RIGHTS] },
        entity: { type: "string" },
        field: { type: "string" },
        value: { type: "string" },
        notes: { type: "string" },
        contactEmail: {
          type: "string",
          description: `The requester's email address for the Article 12(3) notice of an extension; at most ${MAX_CONTACT_LENGTH.toString()} characters. Optional.`,
        },
      },
    },
  },
  fulfil: {
    required: true,
    mediaType: "application/json",
    schema: {
      type: "object",
      required: ["value"],
      additionalProperties: false,
      properties: { value: { type: "string" } },
    },
  },
  reject: {
    required: true,
    mediaType: "application/json",
    schema: {
      type: "object",
      required: ["reason"],
      additionalProperties: false,
      properties: { reason: { type: "string", minLength: 1 } },
    },
  },
  erasurePlan: {
    required: true,
    mediaType: "application/json",
    schema: {
      type: "object",
      required: ["value"],
      additionalProperties: false,
      properties: {
        value: { type: "string" },
        alsoIdentifiedBy: {
          type: "array",
          items: {
            type: "object",
            required: ["entity", "field"],
            properties: { entity: { type: "string" }, field: { type: "string" } },
          },
        },
      },
    },
  },
  erase: {
    required: true,
    mediaType: "application/json",
    schema: {
      type: "object",
      required: ["value", "planSha256"],
      additionalProperties: false,
      properties: {
        value: { type: "string" },
        planSha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
        alsoIdentifiedBy: {
          type: "array",
          items: {
            type: "object",
            required: ["entity", "field"],
            properties: { entity: { type: "string" }, field: { type: "string" } },
          },
        },
      },
    },
  },
  retentionPeriodSet: {
    required: true,
    mediaType: "application/json",
    schema: {
      type: "object",
      required: ["years"],
      additionalProperties: false,
      properties: {
        years: {
          type: ["integer", "null"],
          minimum: 1,
          maximum: ERASURE_RETENTION_MAX_YEARS,
          description:
            "The company's period in years, at least the obligation's statutory one; null returns to the statutory period.",
        },
        redateScheduled: {
          type: "boolean",
          description:
            "When true, the deletions already scheduled under the obligation move later by the lengthening, never earlier. Refused when the change does not lengthen the period. Default false.",
        },
        dryRun: {
          type: "boolean",
          description:
            "When true, the change is checked and refused exactly as it would be, and nothing is recorded or written: the answer is the obligations as they stand, `proposed` (the change), and with `redateScheduled` a `preview` counting the deletions it would move and by how many years. Default false.",
        },
      },
    },
  },
  reviewIntervalSet: {
    required: true,
    mediaType: "application/json",
    schema: {
      type: "object",
      required: ["months"],
      additionalProperties: false,
      properties: {
        months: {
          type: ["integer", "null"],
          minimum: ERASURE_REVIEW_INTERVAL_MIN_MONTHS,
          maximum: ERASURE_REVIEW_INTERVAL_MAX_MONTHS,
          description:
            "How often, in months, records kept under the obligation are put up for review; null returns to the default.",
        },
      },
    },
  },
  erasureScheduleClose: {
    required: true,
    mediaType: "application/json",
    schema: {
      type: "object",
      required: ["reason"],
      additionalProperties: false,
      properties: {
        reason: {
          type: "string",
          minLength: 1,
          description: `Why the row is closed, at most ${MAX_CLOSE_REASON_LENGTH.toString()} characters. Kept on the row, not in the audit trail.`,
        },
      },
    },
  },
  extend: {
    required: true,
    mediaType: "application/json",
    schema: {
      type: "object",
      required: ["months", "reason"],
      additionalProperties: false,
      properties: {
        months: { type: "integer", minimum: 1, maximum: 2 },
        reason: { type: "string", minLength: 1 },
      },
    },
  },
};

function describe(
  route: SubjectAccessRequestRoute,
  status: "200" | "201",
  description: string,
  schema: Record<string, unknown>,
): OpenApiRouteDescription {
  const requestBody = REQUEST_BODY_DESCRIPTIONS[route];
  return {
    success: { status, description, content: { mediaType: "application/json", schema } },
    ...(requestBody !== undefined ? { requestBody } : {}),
  };
}

const PERIODS_SCHEMA = {
  type: "object",
  required: ["data", "maxYears", "marginYears", "reviewIntervalMinMonths", "reviewIntervalMaxMonths"],
  properties: {
    data: { type: "array", items: { type: "object" } },
    maxYears: { type: "integer" },
    marginYears: { type: "integer" },
    reviewIntervalMinMonths: { type: "integer" },
    reviewIntervalMaxMonths: { type: "integer" },
    redate: { type: ["object", "null"] },
    dryRun: { type: "boolean" },
    proposed: { type: "object" },
    preview: { type: ["object", "null"] },
  },
} as const;

const SCHEDULE_ENTRY_SCHEMA = {
  type: "object",
  required: ["entry"],
  properties: { entry: { type: "object" } },
} as const;

const ONE = {
  type: "object",
  required: ["request"],
  properties: { request: VIEW_SCHEMA },
} as const;

/** What each route answers on success (ADR-0559). */
export const SUBJECT_ACCESS_REQUEST_DESCRIPTIONS: Readonly<
  Record<SubjectAccessRequestRoute, OpenApiRouteDescription>
> = Object.freeze({
  list: describe(
    "list",
    "200",
    "The tenant's requests, newest first, each with where it stands against its deadline.",
    {
      type: "object",
      required: ["data", "unreadable"],
      properties: { data: { type: "array", items: VIEW_SCHEMA }, unreadable: { type: "integer" } },
    },
  ),
  submit: describe(
    "submit",
    "201",
    "The request, received now, with its deadline computed from the receipt day in the tenant's time zone; `deadlineZone` says which zone and why.",
    {
      type: "object",
      required: ["request", "deadlineZone"],
      properties: { request: VIEW_SCHEMA, deadlineZone: { type: "object" } },
    },
  ),
  read: describe("read", "200", "The request.", ONE),
  verify: describe("verify", "200", "The request, verified.", ONE),
  fulfil: describe("fulfil", "200", "The request, with the export and its digest.", {
    type: "object",
    required: ["request", "exportSha256", "export"],
    properties: {
      request: VIEW_SCHEMA,
      exportSha256: { type: "string" },
      export: { type: "object" },
    },
  }),
  reject: describe(
    "reject",
    "200",
    "The request, rejected; `answeredLate` says whether the refusal came after the deadline.",
    {
      type: "object",
      required: ["request", "answeredLate"],
      properties: { request: VIEW_SCHEMA, answeredLate: { type: "boolean" } },
    },
  ),
  extend: describe(
    "extend",
    "200",
    "The request, with its deadline extended from receipt; `subjectNotice` says whether the Article 12(3) notice to the requester was queued.",
    {
      type: "object",
      required: ["request", "subjectNotice"],
      properties: { request: VIEW_SCHEMA, subjectNotice: { type: "object" } },
    },
  ),
  erasurePlan: describe(
    "erasurePlan",
    "200",
    "What erasing the person would do: each record deleted, anonymised or retained, and the records left alone. Writes nothing.",
    {
      type: "object",
      required: ["request", "plan"],
      properties: { request: VIEW_SCHEMA, plan: { type: "object" } },
    },
  ),
  erase: describe(
    "erase",
    "200",
    "The request, complete, with the proof's tombstone id and manifest digest.",
    {
      type: "object",
      required: ["request", "erasure"],
      properties: { request: VIEW_SCHEMA, erasure: { type: "object" } },
    },
  ),
  erasureSchedule: describe(
    "erasureSchedule",
    "200",
    "The deletions and reviews this company's erasures scheduled, soonest first; `unreadable` counts rows that could not be read.",
    {
      type: "object",
      required: ["data", "unreadable", "limit"],
      properties: {
        data: { type: "array", items: { type: "object" } },
        unreadable: { type: "integer" },
        limit: { type: "integer" },
      },
    },
  ),
  retentionPeriods: describe(
    "retentionPeriods",
    "200",
    "Each retention obligation with its statutory period, the company's own longer period if it set one, and the period an erasure schedules with.",
    PERIODS_SCHEMA,
  ),
  retentionPeriodSet: describe(
    "retentionPeriodSet",
    "200",
    "The obligations after the change; `redate` counts the deletions moved later and those a sweep held, when a re-date was asked. With `dryRun`, the obligations as they stand, `dryRun: true`, the `proposed` change and its `preview`; nothing changed.",
    PERIODS_SCHEMA,
  ),
  reviewIntervalSet: describe(
    "reviewIntervalSet",
    "200",
    "The obligations after the change.",
    PERIODS_SCHEMA,
  ),
  erasureScheduleRetry: describe(
    "erasureScheduleRetry",
    "200",
    "The row, back in the sweep's queue.",
    SCHEDULE_ENTRY_SCHEMA,
  ),
  erasureScheduleClose: describe(
    "erasureScheduleClose",
    "200",
    "The row, closed, naming who closed it, when and why.",
    SCHEDULE_ENTRY_SCHEMA,
  ),
});
