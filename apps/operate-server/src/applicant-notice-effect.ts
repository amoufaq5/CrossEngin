import { sha256 } from "@crossengin/crypto";
import type { PgConnection } from "@crossengin/kernel-pg";
import {
  applicantEmailsOn,
  interviewsCancelledBy,
  manifestScopedEffect,
  RECRUITING_ENTITY,
  recruitingWired,
  type EntityRecord,
  type TenantSettings,
  type WriteEffect,
  type WriteEffectInput,
} from "@crossengin/operate-runtime";

import {
  APPLICANT_EMAIL_SOURCES,
  APPLICANT_INTERVIEW_MODES,
  APPLICANT_NOTICE_TEMPLATES,
  acknowledgementCorrelation,
  applicantNoticeKey,
  buildApplicantDispatch,
  decisionCorrelation,
  interviewCorrelation,
  type ApplicantDecision,
  type ApplicantInterviewMode,
  type ApplicantInterviewStage,
  type ApplicantNoticeTemplateId,
} from "./applicant-notices.js";
import { noticeLanguageOf } from "./builtin-notice-content.js";
import type { DispatchInput } from "./notification-store.js";

/*
 * The write effect that records an applicant's emails (ADR-0571), **in the entity write's own
 * transaction**: an acknowledgement when the public careers intake writes a new application, an
 * invitation (a new time, a cancellation) when a person schedules an interview, and a decision when a
 * person moves an application to rejected, to the talent pool or to an offer.
 *
 * In the write's transaction for the outbox's reason (ADR-0543, ADR-0567): a message recorded after
 * the write could be lost by a crash between the two, and one recorded before could describe a write
 * that rolled back. **A failure to record fails the write** — an applicant a recruiter rejected and
 * nobody remembers to tell is exactly what this exists to prevent, and a failed statement has aborted
 * the transaction anyway.
 *
 * Who causes a message is read from the write, not from the route: the handler stamps `updated_by`
 * (`created_by` on a create) with the person who made it and with null for the system writer
 * (ADR-0421, ADR-0430). So the screening the intake runs — an effect's own store update, never a
 * transition, and by the system actor besides — sends nothing: an applicant is never told "no" seconds
 * after applying by an automatic rule. A decision is a person's act or it is not a decision.
 *
 * Every message needs the company's `recruiting.applicantEmails` on, and the application to have come
 * through the careers page (`APPLICANT_EMAIL_SOURCES`). The settings are read on the held transaction
 * (`PostgresSettingsStore.getWithin`), never on the pool: a second pooled connection taken while this
 * one holds its locks is ADR-0422's measured deadlock.
 */

export interface ApplicantNoticeRecorder {
  /** Records one dispatch on the held transaction; whether it was new. */
  recordWithin(tx: PgConnection, input: DispatchInput): Promise<boolean>;
  /** Records one dispatch in its own transaction, for a write that holds none. */
  record(input: DispatchInput): Promise<boolean>;
}

export interface ApplicantNoticeEffectDeps {
  readonly notices: ApplicantNoticeRecorder;
  /** The tenant's settings on the held transaction. */
  readonly settingsWithin: (tx: PgConnection, tenantId: string) => Promise<TenantSettings>;
  /** The tenant's settings outside any transaction. */
  readonly settings: (tenantId: string) => Promise<TenantSettings>;
  /** The transaction the entity write is running in (`ambient-transaction.ts`), or undefined. */
  readonly currentTransaction: () => PgConnection | undefined;
  readonly clock?: () => Date;
  /** Told of each message recorded; never with an address. */
  readonly onRecorded?: (tenantId: string, templateId: ApplicantNoticeTemplateId) => void;
}

function text(r: EntityRecord | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** Entered `state` by this write: not there before, there after. */
function entered(input: WriteEffectInput, field: string, state: string): boolean {
  return (
    input.operation !== "delete" && input.before?.[field] !== state && input.after[field] === state
  );
}

/** The person (or approved agent request) a write is attributed to, or null for the system writer. */
function actorOf(input: WriteEffectInput): string | null {
  return text(input.after, input.operation === "create" ? "created_by" : "updated_by");
}

const INTERVIEW_MODE_OF: Readonly<Record<string, ApplicantInterviewMode>> = Object.freeze(
  Object.fromEntries(
    Object.keys(APPLICANT_INTERVIEW_MODES).map((m) => [m, m as ApplicantInterviewMode]),
  ),
);

/** An interview's place as one comparable string: the address and the link, as the email would read them. */
function placeOf(record: EntityRecord | null): string {
  const value = (field: string): string => {
    const v = record?.[field];
    return typeof v === "string" ? v.trim() : "";
  };
  return JSON.stringify([value("location"), value("meeting_link")]);
}

/** What one write asks to be sent, before the company's switch is read. */
interface Planned {
  readonly candidateId: string;
  readonly templateId: ApplicantNoticeTemplateId;
  readonly correlationId: string;
  readonly idempotencyKey: string;
}

async function applicationOf(
  input: WriteEffectInput,
  applicationId: string | null,
): Promise<EntityRecord | null> {
  if (applicationId === null) return null;
  return input.store.get(input.tenantId, RECRUITING_ENTITY.application, applicationId);
}

async function openingTitleOf(
  input: WriteEffectInput,
  application: EntityRecord,
): Promise<string | null> {
  const openingId = text(application, "opening_id");
  if (openingId === null) return null;
  return text(await input.store.get(input.tenantId, RECRUITING_ENTITY.opening, openingId), "title");
}

function fromCareersPage(application: EntityRecord | null): application is EntityRecord {
  return application !== null && APPLICANT_EMAIL_SOURCES.has(text(application, "source") ?? "");
}

/** A new application written by the public intake: the system writer, from the careers page. */
async function planAcknowledgement(input: WriteEffectInput): Promise<Planned | null> {
  if (input.operation !== "create" || input.id === null || actorOf(input) !== null) return null;
  const application = { ...input.after, id: input.id };
  if (!fromCareersPage(application)) return null;
  const candidateId = text(application, "candidate_id");
  if (candidateId === null) return null;
  return {
    candidateId,
    templateId: APPLICANT_NOTICE_TEMPLATES.acknowledgement,
    correlationId: acknowledgementCorrelation({
      applicationId: input.id,
      openingTitle: await openingTitleOf(input, application),
    }),
    idempotencyKey: applicantNoticeKey(
      APPLICANT_NOTICE_TEMPLATES.acknowledgement,
      input.id,
      "received",
    ),
  };
}

/** The decision a person's transition makes, or null when it makes none the applicant is told of. */
async function decisionOf(
  input: WriteEffectInput,
  candidateId: string,
): Promise<{ decision: ApplicantDecision; keptUntil: string | null } | null> {
  if (entered(input, "stage", "rejected")) return { decision: "not_selected", keptUntil: null };
  if (entered(input, "stage", "offer")) return { decision: "offer", keptUntil: null };
  if (!entered(input, "stage", "talent_pool")) return null;
  // The recruiting effects ran first and pooled the candidate if — and only if — they agreed to be
  // kept. A candidate who did not is not kept, and "we are keeping your details" would be false.
  const candidate = await input.store.get(input.tenantId, RECRUITING_ENTITY.candidate, candidateId);
  const until = text(candidate, "pool_consent_expires_on");
  return text(candidate, "pool_status") === "pooled" && until !== null
    ? { decision: "pooled", keptUntil: until.slice(0, 10) }
    : { decision: "not_selected", keptUntil: null };
}

async function planDecision(input: WriteEffectInput): Promise<Planned | null> {
  if (input.operation !== "transition" || input.id === null || actorOf(input) === null) return null;
  const application = { ...input.after, id: input.id };
  if (!fromCareersPage(application)) return null;
  const candidateId = text(application, "candidate_id");
  if (candidateId === null) return null;
  const decided = await decisionOf(input, candidateId);
  if (decided === null) return null;
  return {
    candidateId,
    templateId: APPLICANT_NOTICE_TEMPLATES.decision,
    correlationId: decisionCorrelation({
      applicationId: input.id,
      decision: decided.decision,
      keptUntil: decided.keptUntil,
      openingTitle: await openingTitleOf(input, application),
      // The recruiting effects ran first and cancelled the interviews still booked for this
      // application (ADR-0573); the decision says so, and no separate cancellation follows it.
      ...(decided.decision !== "offer"
        ? { interviewsCancelled: interviewsCancelledBy(input).length }
        : {}),
    }),
    idempotencyKey: applicantNoticeKey(
      APPLICANT_NOTICE_TEMPLATES.decision,
      input.id,
      decided.decision,
    ),
  };
}

/**
 * An interview a person scheduled, moved, cancelled or deleted. Only a future interview is announced:
 * one recorded after the fact is history, and a past time moved or cancelled concerns nobody now.
 */
async function planInterview(input: WriteEffectInput, now: Date): Promise<Planned | null> {
  if (input.id === null) return null;
  // A delete names no actor on the record, and is a person's act on the request path: the gateway's
  // delete is a route, and no system writer deletes an interview.
  if (input.operation !== "delete" && actorOf(input) === null) return null;
  const current = input.operation === "delete" ? (input.before ?? {}) : input.after;
  const before = input.before;
  const wasScheduled = before !== null && text(before, "interview_status") === "scheduled";
  const isScheduled =
    input.operation !== "delete" && text(current, "interview_status") === "scheduled";
  let stage: ApplicantInterviewStage | null = null;
  let qualifier = "";
  const at = text(current, "interview_at");
  if (at === null) return null;
  if (input.operation === "create" && isScheduled) {
    stage = "invited";
    qualifier = "invited";
  } else if (input.operation === "update" && !wasScheduled && isScheduled) {
    // A cancelled (or completed, or missed) interview booked again is a new invitation, keyed by its
    // time so it is never the first one's key, which the ledger already holds.
    stage = "invited";
    qualifier = `invited:${Date.parse(at).toString()}`;
  } else if (
    input.operation === "update" &&
    wasScheduled &&
    isScheduled &&
    text(before, "interview_at") !== at
  ) {
    stage = "moved";
    qualifier = `moved:${Date.parse(at).toString()}`;
  } else if (
    wasScheduled &&
    (input.operation === "delete" || text(current, "interview_status") === "cancelled")
  ) {
    stage = "cancelled";
    qualifier = "cancelled";
  } else if (
    input.operation === "update" &&
    wasScheduled &&
    isScheduled &&
    placeOf(before) !== placeOf(current)
  ) {
    // The address or the link changed with the time unchanged (ADR-0573): an invitation that said the
    // company would send the link is followed by the link. Keyed by the new place, so each change is
    // told once and changing it back is told again.
    stage = "updated";
    qualifier = `updated:${sha256(placeOf(current)).slice(0, 16)}`;
  }
  if (stage === null) return null;
  const atMs = Date.parse(at);
  if (!Number.isFinite(atMs) || atMs <= now.getTime()) return null;
  const application = await applicationOf(input, text(current, "application_id"));
  if (!fromCareersPage(application)) return null;
  const candidateId = text(application, "candidate_id");
  if (candidateId === null) return null;
  return {
    candidateId,
    templateId: APPLICANT_NOTICE_TEMPLATES.interview,
    correlationId: interviewCorrelation({
      interviewId: input.id,
      stage,
      mode: INTERVIEW_MODE_OF[text(current, "interview_mode") ?? ""] ?? "video",
      at,
      openingTitle: await openingTitleOf(input, application),
    }),
    idempotencyKey: applicantNoticeKey(APPLICANT_NOTICE_TEMPLATES.interview, input.id, qualifier),
  };
}

/** What a write asks to be sent; pure apart from the store reads it needs. Exported for the tests. */
export async function planApplicantNotice(
  input: WriteEffectInput,
  now: Date,
): Promise<Planned | null> {
  switch (input.entity) {
    case RECRUITING_ENTITY.application:
      return (await planAcknowledgement(input)) ?? (await planDecision(input));
    case RECRUITING_ENTITY.interview:
      return planInterview(input, now);
    default:
      return null;
  }
}

/**
 * The effect, scoped to a manifest that serves recruiting: a gateway compiled for one that does not
 * gets none. Build it only when an email can be sent — a registered email sender and a running drain —
 * for ADR-0568's reason: a message recorded on a channel nothing sends is retried and dropped, or sent
 * weeks late.
 */
export function applicantNoticeEffect(deps: ApplicantNoticeEffectDeps): WriteEffect {
  const clock = deps.clock ?? ((): Date => new Date());
  const effect: WriteEffect = async (input) => {
    const now = clock();
    const planned = await planApplicantNotice(input, now);
    if (planned === null) return;
    const tx = deps.currentTransaction();
    const settings =
      tx !== undefined
        ? await deps.settingsWithin(tx, input.tenantId)
        : await deps.settings(input.tenantId);
    if (!applicantEmailsOn(settings)) return;
    const dispatch = buildApplicantDispatch({
      tenantId: input.tenantId,
      candidateId: planned.candidateId,
      templateId: planned.templateId,
      correlationId: planned.correlationId,
      idempotencyKey: planned.idempotencyKey,
      // The company's language where the platform writes in it; English otherwise.
      locale: noticeLanguageOf(settings.defaults?.locale ?? null) ?? "en",
      now: now.toISOString(),
    });
    const isNew =
      tx !== undefined
        ? await deps.notices.recordWithin(tx, dispatch)
        : await deps.notices.record(dispatch);
    if (isNew) deps.onRecorded?.(input.tenantId, planned.templateId);
  };
  return manifestScopedEffect((manifest) => (recruitingWired(manifest) ? effect : null));
}
