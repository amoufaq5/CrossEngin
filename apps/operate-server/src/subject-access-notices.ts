import { sha256 } from "@crossengin/crypto";
import { z } from "zod";

import type { DispatchInput } from "./notification-store.js";

/*
 * The Article 12(3) notice to a data subject whose access request's deadline was extended (ADR-0600).
 *
 * GDPR Article 12(3): the controller "shall inform the data subject of any such extension within one
 * month of receipt of the request, together with the reasons for the delay". The platform records the
 * extension and its reasons (ADR-0595); this is the message that tells the requester, sent to the
 * contact address given when the request was taken down.
 *
 * It follows the applicant's message (ADR-0571) in every way that matters, because the requester is
 * in the same position — not a user, no inbox, reachable only at an address held on a record:
 *
 * - the ledger (`meta.notification_dispatches`) holds **no address and no reason**: a dispatch names
 *   the **request**, by id, in its audience, and the drain reads the address (`submitted_by_contact`)
 *   and the reason and new deadline from the request row when it sends (`recipient-resolver.ts`,
 *   `builtin-notice-content.ts`). So the free text a person typed as the reason is never copied into a
 *   table the Article 17 erasure keeps, and a request the tenant's erasure removed has nothing to send;
 * - it is recorded **in the extension's own transaction** (`PostgresSubjectAccessRequestStore.extend`):
 *   a notice recorded after the extension could be lost by a crash between the two, and one recorded
 *   before could describe an extension that rolled back;
 * - it is email only, never in-app, and a message that cannot be rendered is recorded dropped rather
 *   than sent as a provider's identifier-only notice.
 */

export const SUBJECT_ACCESS_NOTICE_TEMPLATES = Object.freeze({
  extensionNotice: "subject_access.extension_notice",
} as const);
export type SubjectAccessNoticeTemplateId =
  (typeof SUBJECT_ACCESS_NOTICE_TEMPLATES)[keyof typeof SUBJECT_ACCESS_NOTICE_TEMPLATES];

export const SUBJECT_ACCESS_NOTICE_TEMPLATE_VERSION = "1.0.0";

const REQUESTING_SYSTEM = "operate-server.subject-access";
const DISPATCH_ID_HEX = 32;
const REQUEST_ID = /^sar_[a-z0-9]{8,40}$/;

/**
 * The drain's own audience for one requester, like `job_applicant`: never in
 * `@crossengin/notifications`' `AUDIENCE_KINDS`, written only by this module and read only by the
 * drain's resolver. The audience column is JSONB with no CHECK, so no catalog change carries it.
 */
export const SubjectAccessRequesterAudienceSchema = z
  .object({
    kind: z.literal("subject_access_requester"),
    tenantId: z.string().uuid(),
    requestId: z.string().regex(REQUEST_ID),
  })
  .strict();
export type SubjectAccessRequesterAudience = z.infer<typeof SubjectAccessRequesterAudienceSchema>;

/** Whether a dispatch's audience names a requester; anything that does not parse does not. */
export function requesterAudienceOf(audience: unknown): SubjectAccessRequesterAudience | null {
  const parsed = SubjectAccessRequesterAudienceSchema.safeParse(audience);
  return parsed.success ? parsed.data : null;
}

/** The key the drain records a requester's attempts under in place of a user id; never a user id. */
export function requesterRecipientKey(requestId: string): string {
  return `requester:${requestId}`;
}

/**
 * Why a requester's message was recorded dropped rather than sent. Codes, never an address: the
 * attempt row is read by operators.
 */
export const REQUESTER_WITHHELD_CODES = Object.freeze({
  /** The request names no contact address (or no longer does), so there is nobody to write to. */
  noAddress: "requester_no_contact_address",
  /** The request row is not there any more — erased with its tenant — or is in another tenant. */
  requestGone: "requester_request_gone",
  /** The message could not be rendered (its reason or deadline could not be read). */
  unrendered: "requester_message_unrendered",
} as const);

/** The one shape an address must have to be written to — the route's own check, restated for the store. */
export const REQUESTER_CONTACT_EMAIL_SQL_PATTERN =
  "^[^@[:space:]]{1,64}@[^@[:space:]]+\\.[^@[:space:]]+$";
const REQUESTER_CONTACT_EMAIL = /^[^@\s]{1,64}@[^@\s]+\.[^@\s]+$/;

export function isSendableRequesterAddress(value: string | null | undefined): value is string {
  return typeof value === "string" && value.length <= 200 && REQUESTER_CONTACT_EMAIL.test(value);
}

/** One notice per request: Article 12(3) grants one extension, so the key is the request. */
export function extensionNoticeKey(requestId: string): string {
  return `${SUBJECT_ACCESS_NOTICE_TEMPLATES.extensionNotice}:${requestId}`;
}

/**
 * The extension notice's dispatch. The correlation id is the request id alone: the reason and the new
 * deadline are read from the request when the message is sent, so neither is in the ledger.
 */
export function buildExtensionNoticeDispatch(input: {
  readonly tenantId: string;
  readonly requestId: string;
  /** The tenant's language for the message (`defaults.locale`); `en` when none is set. */
  readonly locale: string;
  readonly queuedAt: string;
}): DispatchInput {
  if (!REQUEST_ID.test(input.requestId))
    throw new Error("an extension notice needs a sar_ request id");
  const key = extensionNoticeKey(input.requestId);
  return {
    id: `disp_${sha256(key).slice(0, DISPATCH_ID_HEX)}`,
    tenantId: input.tenantId,
    templateId: SUBJECT_ACCESS_NOTICE_TEMPLATES.extensionNotice,
    templateVersion: SUBJECT_ACCESS_NOTICE_TEMPLATE_VERSION,
    locale: input.locale,
    channel: "email",
    // A statutory notice: a requester has no preferences to consult, and it is not marketing.
    category: "transactional",
    priority: "high",
    audienceJson: SubjectAccessRequesterAudienceSchema.parse({
      kind: "subject_access_requester",
      tenantId: input.tenantId,
      requestId: input.requestId,
    }),
    variablesSha256: sha256(
      JSON.stringify([SUBJECT_ACCESS_NOTICE_TEMPLATES.extensionNotice, input.requestId]),
    ),
    correlationId: input.requestId,
    idempotencyKey: key,
    status: "queued",
    queuedAt: input.queuedAt,
    startedAt: null,
    completedAt: null,
    recipientCount: 1,
    deliveredCount: 0,
    failedCount: 0,
    suppressedCount: 0,
    cancelledReason: null,
    requestedBy: null,
    requestingSystem: REQUESTING_SYSTEM,
  };
}

/** The request id a notice is about, or null when the correlation id is not one. */
export function parseExtensionNotice(correlationId: string | null): string | null {
  return correlationId !== null && REQUEST_ID.test(correlationId) ? correlationId : null;
}

/** What the message says, read from the request when it is sent. */
export interface ExtensionNoticeFacts {
  readonly deadlineExtensionReason: string;
  readonly deadlineAt: string;
  /** The zone the deadline was counted in, or null for UTC: the day is written on that calendar. */
  readonly deadlineTimeZone: string | null;
  readonly submittedAt: string;
}
