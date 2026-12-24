import { sha256 } from "@crossengin/crypto";
import { z } from "zod";

import type { DispatchInput } from "./notification-store.js";
import {
  DISPATCH_CORRELATION_ID_MAX,
  NOTICE_RECORD_ID,
  decodeNoticeTitle,
  encodeNoticeTitle,
} from "./recruiting-notices.js";

/*
 * The messages an applicant gets from a company they applied to through its careers page (ADR-0571).
 *
 * An applicant is not a user: they hold no `meta.users` row, no membership and no inbox, so the only
 * way to reach one is their own email address on the `Candidate` record they created by applying. The
 * ledger (`meta.notification_dispatches`) stores no variables and no recipient addresses, and that
 * holds here too: a dispatch names the **candidate**, by record id, in its audience, and the drain
 * reads the address from the tenant's own served store when it sends (`recipient-resolver.ts`). So an
 * applicant who withdrew their consent, or whose talent-pool consent expired, has no address by then —
 * the anonymisation blanked it — and the message is recorded dropped instead of sent, whatever was
 * queued before. What the message says is carried the same way every built-in notice carries it: the
 * template id and a correlation id the content source reads at send time (`builtin-notice-content.ts`).
 *
 * This module is pure: the template ids, the audience, the correlation grammar and the dispatch rows.
 * The write effect that records them is `applicant-notice-effect.ts`.
 */

export const APPLICANT_NOTICE_TEMPLATES = Object.freeze({
  acknowledgement: "recruiting.applicant.acknowledgement",
  interview: "recruiting.applicant.interview",
  decision: "recruiting.applicant.decision",
} as const);
export type ApplicantNoticeTemplateId =
  (typeof APPLICANT_NOTICE_TEMPLATES)[keyof typeof APPLICANT_NOTICE_TEMPLATES];

export const APPLICANT_NOTICE_TEMPLATE_VERSION = "1.0.0";

const REQUESTING_SYSTEM = "operate-server.careers.applicant";
const DISPATCH_ID_HEX = 32;

/**
 * The drain's own audience for one applicant. Like `tenant_admins`, it is never in
 * `@crossengin/notifications`' `AUDIENCE_KINDS`, which models the declarative notification contract;
 * this one is written only by this module and read only by the drain's resolver. The audience column
 * is JSONB with no CHECK, so no catalog change carries it.
 */
export const ApplicantAudienceSchema = z
  .object({
    kind: z.literal("job_applicant"),
    tenantId: z.string().uuid(),
    candidateId: z.string().regex(NOTICE_RECORD_ID),
  })
  .strict();
export type ApplicantAudience = z.infer<typeof ApplicantAudienceSchema>;

export function applicantAudience(tenantId: string, candidateId: string): ApplicantAudience {
  return ApplicantAudienceSchema.parse({ kind: "job_applicant", tenantId, candidateId });
}

/** Whether a dispatch's audience names an applicant; anything that does not parse does not. */
export function applicantAudienceOf(audience: unknown): ApplicantAudience | null {
  const parsed = ApplicantAudienceSchema.safeParse(audience);
  return parsed.success ? parsed.data : null;
}

/**
 * The key the drain records an applicant's attempts under in place of a user id. Namespaced so it can
 * never equal a user id, and stable per candidate so a re-drain finds its attempt on record.
 */
export function applicantRecipientKey(candidateId: string): string {
  return `applicant:${candidateId}`;
}

/**
 * Where an application came from that lets the platform write to the applicant. Only the careers page:
 * the applicant gave their address there themselves, to the company, on a form that says they will
 * hear back. An agency's, a referral's or a recruiter's own entry carries an address nobody told the
 * platform it could write to, and an agency expects its candidates to be contacted through it.
 */
export const APPLICANT_EMAIL_SOURCES: ReadonlySet<string> = new Set(["careers_page"]);

// ── The correlation grammar ───────────────────────────────────────────────────────────────────────

/**
 * A decision the applicant is told of. Three, decided in ADR-0571:
 *
 * - `not_selected` — a recruiter rejected the application, or moved it to the talent pool while the
 *   applicant had not agreed to be kept (the candidate is then not pooled, so "we are keeping you"
 *   would be false);
 * - `pooled` — moved to the pool and kept, with the day the consent runs out;
 * - `offer` — the company is making an offer. Not `hired`: that follows the applicant's own
 *   acceptance, so an email would tell them what they did, and onboarding is HR's to write.
 */
export const APPLICANT_DECISIONS = ["not_selected", "pooled", "offer"] as const;
export type ApplicantDecision = (typeof APPLICANT_DECISIONS)[number];

/**
 * An interview message: a new interview, a new time for one, one called off, or — since ADR-0573 —
 * the place of one changed (an address or a meeting link added or changed with the time unchanged).
 */
export const APPLICANT_INTERVIEW_STAGES = ["invited", "moved", "cancelled", "updated"] as const;
export type ApplicantInterviewStage = (typeof APPLICANT_INTERVIEW_STAGES)[number];

/** The interview's mode, one letter in the correlation id. */
export const APPLICANT_INTERVIEW_MODES = Object.freeze({
  video: "v",
  phone_call: "p",
  in_person: "i",
} as const);
export type ApplicantInterviewMode = keyof typeof APPLICANT_INTERVIEW_MODES;
const MODE_OF_LETTER: Readonly<Record<string, ApplicantInterviewMode>> = Object.freeze(
  Object.fromEntries(
    Object.entries(APPLICANT_INTERVIEW_MODES).map(([m, l]) => [l, m as ApplicantInterviewMode]),
  ),
);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const EPOCH_MS = /^\d{1,15}$/;

function assertId(value: string, what: string): void {
  if (!NOTICE_RECORD_ID.test(value))
    throw new Error(`an applicant notice needs the ${what}'s record id`);
}

/** `<prefix><encoded title>`, the title cut to what the ledger can read back (128 characters). */
function withTitle(prefix: string, title: string | null): string {
  if (prefix.length > DISPATCH_CORRELATION_ID_MAX) {
    throw new Error(
      "an applicant notice's record ids are too long for the ledger's correlation id",
    );
  }
  return prefix + encodeNoticeTitle(title, DISPATCH_CORRELATION_ID_MAX - prefix.length);
}

export interface AcknowledgementNotice {
  readonly applicationId: string;
  readonly openingTitle: string | null;
}

export interface InterviewNotice {
  readonly interviewId: string;
  readonly stage: ApplicantInterviewStage;
  readonly mode: ApplicantInterviewMode;
  /** The interview's time, as an instant. */
  readonly at: string;
  readonly openingTitle: string | null;
}

export interface DecisionNotice {
  readonly applicationId: string;
  readonly decision: ApplicantDecision;
  /** The day the talent-pool consent runs out (`pooled` only), `YYYY-MM-DD`. */
  readonly keptUntil: string | null;
  readonly openingTitle: string | null;
  /**
   * How many booked interviews the decision cancelled (ADR-0573), said in the decision rather than in a
   * separate cancellation per interview. Absent or 0: none.
   */
  readonly interviewsCancelled?: number;
}

/** The most interviews a decision names as cancelled; more reads as "your interviews". */
const MAX_CANCELLED_COUNT = 99;

export function acknowledgementCorrelation(n: AcknowledgementNotice): string {
  assertId(n.applicationId, "application");
  return withTitle(`${n.applicationId}:`, n.openingTitle);
}

export function interviewCorrelation(n: InterviewNotice): string {
  assertId(n.interviewId, "interview");
  const ms = Date.parse(n.at);
  if (!Number.isFinite(ms) || ms < 0)
    throw new Error("an interview notice needs the interview's time");
  return withTitle(
    `${n.interviewId}:${n.stage}:${APPLICANT_INTERVIEW_MODES[n.mode]}:${ms.toString()}:`,
    n.openingTitle,
  );
}

export function decisionCorrelation(n: DecisionNotice): string {
  assertId(n.applicationId, "application");
  if (n.decision === "pooled" && (n.keptUntil === null || !DAY.test(n.keptUntil))) {
    throw new Error("a talent-pool notice needs the day the applicant is kept until");
  }
  const until = n.decision === "pooled" ? (n.keptUntil ?? "") : "";
  const cancelled = Math.min(
    Math.max(0, Math.trunc(n.interviewsCancelled ?? 0)),
    MAX_CANCELLED_COUNT,
  );
  if (cancelled > 0 && n.decision === "offer") throw new Error("an offer cancels no interviews");
  // Four parts when no interview was cancelled — byte-identical to the ids recorded before ADR-0573 —
  // and a fifth, `x<count>`, before the title when one was.
  const interviews = cancelled > 0 ? `x${cancelled.toString()}:` : "";
  return withTitle(`${n.applicationId}:${n.decision}:${until}:${interviews}`, n.openingTitle);
}

export interface ParsedAcknowledgement {
  readonly applicationId: string;
  readonly openingTitle: string | null;
}

export interface ParsedInterview {
  readonly interviewId: string;
  readonly stage: ApplicantInterviewStage;
  readonly mode: ApplicantInterviewMode;
  readonly at: Date;
  readonly openingTitle: string | null;
}

export interface ParsedDecision {
  readonly applicationId: string;
  readonly decision: ApplicantDecision;
  readonly keptUntil: string | null;
  readonly openingTitle: string | null;
  /** Interviews the decision cancelled; 0 for an id recorded before ADR-0573 or one that cancelled none. */
  readonly interviewsCancelled: number;
}

/** `null` for an id this build cannot read: the message is then not sent rather than guessed at. */
export function parseAcknowledgement(correlationId: string | null): ParsedAcknowledgement | null {
  const parts = (correlationId ?? "").split(":");
  if (parts.length !== 2) return null;
  const [applicationId, title] = parts as [string, string];
  if (!NOTICE_RECORD_ID.test(applicationId)) return null;
  return { applicationId, openingTitle: decodeNoticeTitle(title) };
}

export function parseInterview(correlationId: string | null): ParsedInterview | null {
  const parts = (correlationId ?? "").split(":");
  if (parts.length !== 5) return null;
  const [interviewId, stage, letter, ms, title] = parts as [string, string, string, string, string];
  if (!NOTICE_RECORD_ID.test(interviewId)) return null;
  if (!(APPLICANT_INTERVIEW_STAGES as readonly string[]).includes(stage)) return null;
  const mode = MODE_OF_LETTER[letter];
  if (mode === undefined || !EPOCH_MS.test(ms)) return null;
  const at = new Date(Number(ms));
  if (!Number.isFinite(at.getTime())) return null;
  return {
    interviewId,
    stage: stage as ApplicantInterviewStage,
    mode,
    at,
    openingTitle: decodeNoticeTitle(title),
  };
}

export function parseDecision(correlationId: string | null): ParsedDecision | null {
  const parts = (correlationId ?? "").split(":");
  if (parts.length !== 4 && parts.length !== 5) return null;
  const [applicationId, decision, until] = parts as [string, string, string];
  const title = parts[parts.length - 1] ?? "";
  let interviewsCancelled = 0;
  if (parts.length === 5) {
    const m = /^x([1-9][0-9]?)$/.exec(parts[3] ?? "");
    if (m === null || decision === "offer") return null;
    interviewsCancelled = Number(m[1]);
  }
  if (!NOTICE_RECORD_ID.test(applicationId)) return null;
  if (!(APPLICANT_DECISIONS as readonly string[]).includes(decision)) return null;
  if (decision === "pooled" ? !DAY.test(until) : until !== "") return null;
  return {
    applicationId,
    decision: decision as ApplicantDecision,
    keptUntil: decision === "pooled" ? until : null,
    openingTitle: decodeNoticeTitle(title),
    interviewsCancelled,
  };
}

// ── The ledger rows ───────────────────────────────────────────────────────────────────────────────

/**
 * The idempotency keys: what makes each message exactly once per event under the ledger's
 * `UNIQUE (tenant_id, idempotency_key)`.
 *
 * - One acknowledgement per application.
 * - One message per decision kind per application: a recruiter who rejects, reopens and rejects again
 *   has decided once as far as the applicant is concerned, and a second identical rejection is noise.
 * - One invitation and one cancellation per interview, and one "moved" message per new time — so a
 *   time changed twice is two messages, each naming the time it moved to.
 */
export function applicantNoticeKey(
  templateId: ApplicantNoticeTemplateId,
  subjectId: string,
  qualifier: string,
): string {
  return `${templateId}:${subjectId}:${qualifier}`;
}

export interface ApplicantDispatchInput {
  readonly tenantId: string;
  readonly candidateId: string;
  readonly templateId: ApplicantNoticeTemplateId;
  readonly correlationId: string;
  readonly idempotencyKey: string;
  /** `en` or `ar` — the company's language where the platform writes in it. */
  readonly locale: string;
  readonly now: string;
}

/**
 * One email to one applicant. `transactional`: a message about the applicant's own application, which
 * no preference of theirs governs (they have none — they are not a user) and which a hard bounce still
 * suppresses, because a suppression for a dead mailbox is unconditional.
 */
export function buildApplicantDispatch(input: ApplicantDispatchInput): DispatchInput {
  assertId(input.candidateId, "candidate");
  if (input.correlationId.length > DISPATCH_CORRELATION_ID_MAX) {
    throw new Error("an applicant notice's correlation id is longer than the ledger can read back");
  }
  return {
    // Deterministic, like every other notice's: the id follows the tenant and the key.
    id: `disp_${sha256(`${input.tenantId}:${input.idempotencyKey}`).slice(0, DISPATCH_ID_HEX)}`,
    tenantId: input.tenantId,
    templateId: input.templateId,
    templateVersion: APPLICANT_NOTICE_TEMPLATE_VERSION,
    locale: input.locale,
    channel: "email",
    category: "transactional",
    priority: "normal",
    audienceJson: applicantAudience(input.tenantId, input.candidateId),
    variablesSha256: sha256(JSON.stringify([input.templateId, input.correlationId])),
    correlationId: input.correlationId,
    idempotencyKey: input.idempotencyKey,
    status: "queued",
    queuedAt: input.now,
    startedAt: null,
    completedAt: null,
    recipientCount: 1,
    deliveredCount: 0,
    failedCount: 0,
    suppressedCount: 0,
    cancelledReason: null,
    // An applicant's message is caused by a recruiter's act or a visitor's submission; `requested_by`
    // references meta.users and the applicant is no one there, so the act is in the audit row instead.
    requestedBy: null,
    requestingSystem: REQUESTING_SYSTEM,
  };
}

/** Why an applicant's message is recorded dropped rather than sent; the drain's attempt carries the code. */
export const APPLICANT_WITHHELD_CODES = Object.freeze({
  anonymised: "applicant_anonymised",
  notFound: "applicant_not_found",
  noAddress: "applicant_no_address",
  unrendered: "applicant_notice_unrendered",
  lookupUnavailable: "applicant_lookup_unavailable",
} as const);

/**
 * Where an applicant's message goes, decided at send time from the candidate record as it is then.
 * Never an address from the ledger: a candidate anonymised since the message was queued — their
 * consent withdrawn, or the pool's time run out — has no address left, and the message is dropped.
 */
export type ApplicantAddress =
  | { readonly kind: "address"; readonly email: string }
  | { readonly kind: "withheld"; readonly code: string; readonly reason: string };

/**
 * Where one interview happens, read when its message is sent (ADR-0573) — like the address, never from
 * the ledger, so a recruiter who adds the meeting link after booking is reflected in what is sent.
 * `null` fields where the record holds none.
 */
export interface InterviewPlace {
  readonly location: string | null;
  readonly meetingLink: string | null;
}

/** The interview record's answer; `null` is an interview the store does not hold. */
export function interviewPlaceOf(
  interview: Readonly<Record<string, unknown>> | null,
): InterviewPlace | null {
  if (interview === null) return null;
  const str = (v: unknown): string | null =>
    typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  const link = str(interview["meeting_link"]);
  return {
    location: str(interview["location"]),
    // Only an https link reaches an email, whatever a stored row holds: the write guard refuses any
    // other, and this is the second fence for a row written before it or around it.
    meetingLink: link !== null && /^https:\/\/[^\s]+$/.test(link) ? link : null,
  };
}

/** Reads one candidate's address in one tenant, through the tenant's own served store. */
export type ApplicantAddressSource = (
  tenantId: string,
  candidateId: string,
) => Promise<ApplicantAddress>;

/** The candidate record's answer; `null` is a candidate the store does not hold. */
export function applicantAddressOf(
  candidate: Readonly<Record<string, unknown>> | null,
): ApplicantAddress {
  if (candidate === null) {
    return {
      kind: "withheld",
      code: APPLICANT_WITHHELD_CODES.notFound,
      reason: "the candidate record no longer exists",
    };
  }
  if (candidate["pool_status"] === "anonymised") {
    return {
      kind: "withheld",
      code: APPLICANT_WITHHELD_CODES.anonymised,
      reason: "the candidate's details were anonymised (consent withdrawn or expired)",
    };
  }
  const email = candidate["email"];
  if (typeof email !== "string" || email.trim() === "") {
    return {
      kind: "withheld",
      code: APPLICANT_WITHHELD_CODES.noAddress,
      reason: "the candidate record carries no email address",
    };
  }
  return { kind: "address", email: email.trim() };
}
