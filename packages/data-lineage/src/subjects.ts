import { z } from "zod";

import { isResolvableTimeZone, type DeadlineStanding } from "@crossengin/tenant-lifecycle";

/**
 * The deadline vocabulary this request shares with the Article 17 request (ADR-0387), re-exported so
 * a reader of a subject-access request's standing does not need a second package to interpret it.
 */
export {
  DEADLINE_STANDINGS,
  DEADLINE_STANDING_FACTS,
  DEFAULT_DEADLINE_WARNING_DAYS,
  isDeadlineFinding,
  type DeadlineStanding,
  // The controller's calendar the deadline is counted on (ADR-0600).
  DEADLINE_ZONE_SOURCES,
  deadlineZoneOf,
  isResolvableTimeZone,
  type DeadlineZone,
  type DeadlineZoneSource,
} from "@crossengin/tenant-lifecycle";

import { deadlineFor, maxDeadlineFor, type SubjectAccessDeadlineRule } from "./access-deadlines.js";

export const SUBJECT_IDENTIFIER_KINDS = [
  "email_address",
  "user_id",
  "external_user_id",
  "patient_mrn",
  "national_id",
  "tax_id",
  "phone_e164",
  "device_fingerprint",
  "ip_address",
  "pseudonymous_id",
] as const;
export type SubjectIdentifierKind = (typeof SUBJECT_IDENTIFIER_KINDS)[number];

export const STRONG_SUBJECT_IDENTIFIERS: ReadonlySet<SubjectIdentifierKind> = new Set([
  "email_address",
  "user_id",
  "patient_mrn",
  "national_id",
  "tax_id",
]);

export const SUBJECT_ACCESS_STATUSES = [
  "submitted",
  "verified",
  "in_progress",
  "partial_complete",
  "complete",
  "rejected",
  "deferred",
] as const;
export type SubjectAccessStatus = (typeof SUBJECT_ACCESS_STATUSES)[number];

/**
 * `verified -> partial_complete | complete` directly since ADR-0595: fulfilling a verified request is
 * one act that produces the export, so there is no observable `in_progress` between them, and
 * `partial_complete -> partial_complete` is a re-run that the ceiling cut short again. A
 * `partial_complete` request is still unanswered (`SUBJECT_ACCESS_ANSWER_INSTANT`), so its clock keeps
 * running until a complete export or a refusal answers it.
 */
export const SUBJECT_ACCESS_TRANSITIONS: Readonly<
  Record<SubjectAccessStatus, readonly SubjectAccessStatus[]>
> = {
  submitted: ["verified", "rejected"],
  verified: ["in_progress", "partial_complete", "complete", "rejected"],
  in_progress: ["partial_complete", "complete", "rejected", "deferred"],
  partial_complete: ["partial_complete", "complete", "rejected", "deferred"],
  deferred: ["in_progress", "rejected"],
  complete: [],
  rejected: [],
};

export const canTransitionSubjectAccess = (
  from: SubjectAccessStatus,
  to: SubjectAccessStatus,
): boolean => SUBJECT_ACCESS_TRANSITIONS[from].includes(to);

/**
 * `gdpr_article_20` since ADR-0595: portability is a right of its own under its own article, and a
 * request names the article it is made under. Both run on Article 12(3)'s clock.
 *
 * `gdpr_article_17` since ADR-0615: one person's erasure is a request on the same handle — received,
 * verified by another person, answered within one calendar month (Art. 12(3) applies to Articles 15
 * to 22 alike) — and its answer is an erasure and a signed proof rather than an export.
 */
export const SUBJECT_ACCESS_LEGAL_BASES = [
  "gdpr_article_15",
  "gdpr_article_20",
  "gdpr_article_17",
  "ccpa_right_to_know",
  "lgpd_article_18",
  "pipeda_principle_9",
  "uae_data_protection_law",
  "custom_contract_obligation",
] as const;
export type SubjectAccessLegalBasis = (typeof SUBJECT_ACCESS_LEGAL_BASES)[number];

export const DELIVERY_FORMATS = [
  "json",
  "ndjson",
  "csv",
  "pdf_report",
  "machine_readable_archive",
] as const;
export type DeliveryFormat = (typeof DELIVERY_FORMATS)[number];

/**
 * Each legal basis's clock. A total map, so an eighth basis is a compile error until it says what
 * period it owes and whether that period can be extended.
 *
 * It replaces `SUBJECT_DEADLINE_DAYS`, which stated GDPR's period as 30 days (see `access-deadlines.ts`
 * for why that is wrong) and modelled no extension for any basis. Only the GDPR bases are served by a
 * route; the others are the contract's, and an extension is stated where the statute states one and
 * `null` where this package has not established it — `null` refuses an extension, which is the safe
 * reading of an unknown.
 */
export const SUBJECT_ACCESS_DEADLINES: Readonly<
  Record<SubjectAccessLegalBasis, SubjectAccessDeadlineRule>
> = Object.freeze({
  gdpr_article_15: {
    initial: { unit: "months", amount: 1 },
    extension: { unit: "months", amount: 2 },
    source: "GDPR Art. 12(3)",
  },
  gdpr_article_20: {
    initial: { unit: "months", amount: 1 },
    extension: { unit: "months", amount: 2 },
    source: "GDPR Art. 12(3)",
  },
  gdpr_article_17: {
    initial: { unit: "months", amount: 1 },
    extension: { unit: "months", amount: 2 },
    source: "GDPR Art. 12(3)",
  },
  ccpa_right_to_know: {
    initial: { unit: "days", amount: 45 },
    extension: { unit: "days", amount: 45 },
    source: "Cal. Civ. Code §1798.130(a)(2)",
  },
  lgpd_article_18: {
    initial: { unit: "days", amount: 15 },
    extension: null,
    source: "LGPD Art. 19(II)",
  },
  pipeda_principle_9: {
    initial: { unit: "days", amount: 30 },
    extension: { unit: "days", amount: 30 },
    source: "PIPEDA s. 8(3)-(4)",
  },
  uae_data_protection_law: {
    initial: { unit: "days", amount: 30 },
    extension: null,
    source: "not established; no extension modelled",
  },
  custom_contract_obligation: {
    initial: { unit: "days", amount: 30 },
    extension: null,
    source: "a contract's own term; no extension modelled",
  },
});

export const DataSubjectSchema = z
  .object({
    id: z.string().regex(/^ds_[a-z0-9]{8,40}$/),
    tenantId: z.string().uuid(),
    primaryIdentifierKind: z.enum(SUBJECT_IDENTIFIER_KINDS),
    primaryIdentifierSha256: z.string().regex(/^[0-9a-f]{64}$/),
    alternateIdentifiers: z
      .array(
        z.object({
          kind: z.enum(SUBJECT_IDENTIFIER_KINDS),
          identifierSha256: z.string().regex(/^[0-9a-f]{64}$/),
        }),
      )
      .max(20)
      .default([]),
    isVerified: z.boolean(),
    verifiedAt: z.string().datetime({ offset: true }).nullable(),
    verificationMethod: z
      .enum([
        "email_link",
        "phone_otp",
        "in_app_re_authentication",
        "government_id_check",
        "in_person",
      ])
      .nullable(),
    firstSeenAt: z.string().datetime({ offset: true }),
    lastSeenAt: z.string().datetime({ offset: true }),
    nodeOccurrenceCount: z.number().int().min(0).default(0),
  })
  .superRefine((s, ctx) => {
    if (s.isVerified) {
      if (s.verifiedAt === null || s.verificationMethod === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["verifiedAt"],
          message: "verified subject requires verifiedAt + verificationMethod",
        });
      }
    }
    const kinds = new Set<string>([s.primaryIdentifierKind]);
    for (const alt of s.alternateIdentifiers) {
      if (kinds.has(alt.kind)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["alternateIdentifiers"],
          message: `duplicate identifier kind: ${alt.kind}`,
        });
        return;
      }
      kinds.add(alt.kind);
    }
    if (Date.parse(s.lastSeenAt) < Date.parse(s.firstSeenAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["lastSeenAt"],
        message: "lastSeenAt cannot precede firstSeenAt",
      });
    }
  });
export type DataSubject = z.infer<typeof DataSubjectSchema>;

export const SubjectNodeOccurrenceSchema = z.object({
  id: z.string().regex(/^sno_[a-z0-9]{8,40}$/),
  subjectId: z.string().regex(/^ds_[a-z0-9]{8,40}$/),
  nodeId: z.string().regex(/^lng_[a-z0-9]{8,40}$/),
  tenantId: z.string().uuid(),
  firstObservedAt: z.string().datetime({ offset: true }),
  lastObservedAt: z.string().datetime({ offset: true }),
  occurrenceCount: z.number().int().min(1),
  columnsContaining: z.array(z.string().max(120)).default([]),
  derivedThroughEdgeIds: z.array(z.string().regex(/^lne_[a-z0-9]{8,40}$/)).default([]),
});
export type SubjectNodeOccurrence = z.infer<typeof SubjectNodeOccurrenceSchema>;

const Instant = z.string().datetime({ offset: true });
const Hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const ActorId = z.string().uuid();

/**
 * A data subject's access or portability request, as `meta.subject_access_requests` stores it.
 *
 * Reshaped by ADR-0595, when the table got its first writer. The subject is named by **a keyed digest
 * of a `dataSubject` identifier** (`subjectEntity.subjectField`, ADR-0488's marker) and never by the
 * value: the identifier is personal data, and a request record is kept as accountability after the
 * request is answered. `subjectId` (a `meta.data_subjects` registry row) and `submittedByContact` (a
 * plaintext contact) are the older model's and are nullable now, because the deployment writes
 * neither; a request must name its subject one way or the other.
 *
 * The actors (`submittedBy`, `verifiedBy`, `completedBy`, `rejectedBy`, `deadlineExtendedBy`) are the
 * people who performed each act, as `meta.users` ids carried with no foreign key (ADR-0335's rule: an
 * act's actor is a record of the past and must not make the actor undeletable).
 */
export const SubjectAccessRequestSchema = z
  .object({
    id: z.string().regex(/^sar_[a-z0-9]{8,40}$/),
    tenantId: z.string().uuid(),
    subjectId: z
      .string()
      .regex(/^ds_[a-z0-9]{8,40}$/)
      .nullable(),
    subjectEntity: z.string().min(1).max(120).nullable(),
    subjectField: z.string().min(1).max(120).nullable(),
    subjectIdentifierDigest: Hex64.nullable(),
    digestKeyVersion: z.number().int().min(1).nullable(),
    legalBasis: z.enum(SUBJECT_ACCESS_LEGAL_BASES),
    status: z.enum(SUBJECT_ACCESS_STATUSES),
    submittedAt: Instant,
    submittedBy: ActorId.nullable(),
    submittedByContact: z.string().min(1).max(200).nullable(),
    deadlineAt: Instant,
    /**
     * The IANA zone the deadline was counted in (ADR-0600): the receipt day and the closing day are
     * that zone's calendar days. `null` is a request counted in UTC before the zone was recorded.
     */
    deadlineTimeZone: z.string().min(1).max(64).nullable(),
    deadlineExtendedAt: Instant.nullable(),
    deadlineExtendedBy: ActorId.nullable(),
    deadlineExtensionReason: z.string().min(1).max(500).nullable(),
    /**
     * When the Article 12(3) notice of the extension (its reasons and the new deadline) was queued for
     * the requester's email, in the extension's own transaction (ADR-0600). `null` when no notice was
     * queued: no contact address, or a deployment that records no notices to a requester.
     */
    extensionNoticeQueuedAt: Instant.nullable(),
    verifiedAt: Instant.nullable(),
    verifiedBy: ActorId.nullable(),
    inProgressAt: Instant.nullable(),
    completedAt: Instant.nullable(),
    completedBy: ActorId.nullable(),
    rejectedAt: Instant.nullable(),
    rejectedBy: ActorId.nullable(),
    rejectedReason: z.string().max(500).nullable(),
    deferredUntil: Instant.nullable(),
    deferralReason: z.string().max(500).nullable(),
    requestedFormat: z.enum(DELIVERY_FORMATS),
    includeDerivedData: z.boolean(),
    nodeCount: z.number().int().min(0),
    edgeCount: z.number().int().min(0),
    bytesProduced: z.number().int().min(0).nullable(),
    bundleSha256: Hex64.nullable(),
    bundleStorageUri: z.string().min(1).max(500).nullable(),
    bundleEncryptionKeyFingerprint: Hex64.nullable(),
    deliveredAt: Instant.nullable(),
    downloadCount: z.number().int().min(0).default(0),
    maxDownloads: z.number().int().min(1).max(10).default(3),
    notes: z.string().max(2000).optional(),
  })
  .superRefine((r, ctx) => {
    const rule = SUBJECT_ACCESS_DEADLINES[r.legalBasis];
    const extended = r.deadlineExtendedAt !== null;
    if (extended && rule.extension === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["deadlineExtendedAt"],
        message: `legal basis ${r.legalBasis} grants no extension (${rule.source})`,
      });
    } else if (r.deadlineTimeZone !== null && !isResolvableTimeZone(r.deadlineTimeZone)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["deadlineTimeZone"],
        message: `deadlineTimeZone ${JSON.stringify(r.deadlineTimeZone)} is not a time zone this process can resolve`,
      });
    } else if (Number.isFinite(Date.parse(r.submittedAt))) {
      const max = maxDeadlineFor(r.submittedAt, rule, extended, r.deadlineTimeZone ?? "UTC");
      if (Date.parse(r.deadlineAt) > Date.parse(max)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["deadlineAt"],
          message:
            `deadlineAt exceeds legal basis ${r.legalBasis} max (${max}, ` +
            `${extended ? "extended" : "not extended"}, ${rule.source})`,
        });
      }
    }
    // The extension is one act: when, why and by whom move together, or not at all.
    if (extended !== (r.deadlineExtensionReason !== null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["deadlineExtensionReason"],
        message: "an extension records deadlineExtendedAt and deadlineExtensionReason together",
      });
    }
    if (!extended && r.deadlineExtendedBy !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["deadlineExtendedBy"],
        message: "deadlineExtendedBy names the actor of an extension that was not recorded",
      });
    }
    if (!extended && r.extensionNoticeQueuedAt !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["extensionNoticeQueuedAt"],
        message: "an extension notice was queued for an extension that was not recorded",
      });
    }
    if (extended && Date.parse(r.deadlineExtendedAt!) < Date.parse(r.submittedAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["deadlineExtendedAt"],
        message: "an extension cannot precede the request's receipt",
      });
    }
    // A subject named by digest is named by all four facts, or the digest cannot be recomputed.
    const digestFacts = [
      r.subjectEntity,
      r.subjectField,
      r.subjectIdentifierDigest,
      r.digestKeyVersion,
    ];
    const named = digestFacts.filter((f) => f !== null).length;
    if (named !== 0 && named !== digestFacts.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["subjectIdentifierDigest"],
        message:
          "subjectEntity, subjectField, subjectIdentifierDigest and digestKeyVersion are recorded together",
      });
    }
    if (named === 0 && r.subjectId === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["subjectId"],
        message: "a request names its subject by a registry id or by an identifier digest",
      });
    }
    // Four-eyes: the person who attests the requester's identity was checked is not the person who
    // took the request down.
    if (r.verifiedBy !== null && r.submittedBy !== null && r.verifiedBy === r.submittedBy) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["verifiedBy"],
        message: "the verifier of a request may not be its submitter",
      });
    }
    if (
      (r.status === "in_progress" || r.status === "partial_complete" || r.status === "complete") &&
      r.verifiedAt === null
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["verifiedAt"],
        message: `a ${r.status} request was verified first, so it records verifiedAt`,
      });
    }
    if (r.status === "rejected") {
      if (
        r.rejectedAt === null ||
        r.rejectedReason === null ||
        r.rejectedReason.trim().length === 0
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["rejectedReason"],
          message: "rejected request requires rejectedAt + rejectedReason",
        });
      }
    }
    if (r.status === "deferred") {
      if (r.deferredUntil === null || r.deferralReason === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["deferralReason"],
          message: "deferred request requires deferredUntil + deferralReason",
        });
      }
    }
    // The answer is the export, handed to the controller in the response, so what the record keeps is
    // its digest. A stored bundle (storage URI and the key it is sealed under) is optional and paired.
    if (r.status === "complete" && (r.completedAt === null || r.bundleSha256 === null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bundleSha256"],
        message: "complete request requires completedAt + bundleSha256",
      });
    }
    if (r.status === "partial_complete" && r.bundleSha256 === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bundleSha256"],
        message: "partial_complete request records the digest of the export it produced",
      });
    }
    if ((r.bundleStorageUri === null) !== (r.bundleEncryptionKeyFingerprint === null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bundleStorageUri"],
        message: "bundleStorageUri and bundleEncryptionKeyFingerprint are recorded together",
      });
    }
    if (r.downloadCount > r.maxDownloads) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["downloadCount"],
        message: "downloadCount cannot exceed maxDownloads",
      });
    }
  });
export type SubjectAccessRequest = z.infer<typeof SubjectAccessRequestSchema>;

export const isRequestOverdue = (request: SubjectAccessRequest, now: Date): boolean => {
  if (SUBJECT_ACCESS_ANSWER_INSTANT[request.status] !== "unanswered") return false;
  return now.getTime() > Date.parse(request.deadlineAt);
};

/**
 * The deadline a request received at `submittedAt` under `legalBasis` carries, before any extension,
 * counted on the calendar of `timeZone` (the controller's, ADR-0600; UTC when omitted).
 */
export const computeDeadline = (
  submittedAt: Date,
  legalBasis: SubjectAccessLegalBasis,
  timeZone = "UTC",
): string => deadlineFor(submittedAt, SUBJECT_ACCESS_DEADLINES[legalBasis], 0, timeZone);

/**
 * When the data subject was answered, keyed by status — `tenant-lifecycle`'s
 * `ARTICLE_12_ANSWER_INSTANT` for this request's statuses, and a total map for its reason: a new
 * status must say whether it answers the subject before any reader can treat it as one.
 *
 * `partial_complete` is **unanswered**: its export stopped at the ceiling, so the controller does not
 * yet hold everything, and the clock keeps running until a complete export or a refusal.
 */
export const SUBJECT_ACCESS_ANSWER_INSTANT: Readonly<
  Record<SubjectAccessStatus, "unanswered" | "completed_at" | "rejected_at">
> = Object.freeze({
  submitted: "unanswered",
  verified: "unanswered",
  in_progress: "unanswered",
  partial_complete: "unanswered",
  deferred: "unanswered",
  complete: "completed_at",
  rejected: "rejected_at",
});

/** The statuses on which the subject is still waiting, derived rather than restated. */
export const UNANSWERED_SUBJECT_ACCESS_STATUSES: readonly SubjectAccessStatus[] = Object.freeze(
  SUBJECT_ACCESS_STATUSES.filter((s) => SUBJECT_ACCESS_ANSWER_INSTANT[s] === "unanswered"),
);

export interface SubjectAccessDeadlineAssessment {
  readonly standing: DeadlineStanding;
  readonly status: SubjectAccessStatus;
  readonly deadlineAt: string;
  readonly answeredAt: string | null;
  /** Signed, positive past the deadline; `null` where there is no instant to subtract. */
  readonly msPastDeadline: number | null;
  readonly extendedAt: string | null;
  readonly warningDays: number;
}

/**
 * Where one request stands against its deadline, in `tenant-lifecycle`'s vocabulary — the same seven
 * standings and the same facts (`DEADLINE_STANDING_FACTS`), so the Article 17 sweep and this one
 * report one kind of finding and a reader does not learn two. The order of the checks is that
 * function's, and so are its reasons: an unreadable deadline first (it decides nothing on either
 * branch), the wall clock while unanswered, the stored instant once answered, and a passed deadline
 * before the warning horizon so a breach never reads as `approaching`. A refusal recorded after the
 * deadline is `answered_late`: Article 12(4) puts a refusal under the same clock.
 */
export function assessSubjectAccessDeadline(
  request: SubjectAccessRequest,
  opts: { readonly now: Date; readonly warningDays: number },
): SubjectAccessDeadlineAssessment {
  const base = {
    status: request.status,
    deadlineAt: request.deadlineAt,
    extendedAt: request.deadlineExtendedAt,
    warningDays: opts.warningDays,
  };
  const deadlineMs = Date.parse(request.deadlineAt);
  const from = SUBJECT_ACCESS_ANSWER_INSTANT[request.status];
  const at =
    from === "completed_at"
      ? request.completedAt
      : from === "rejected_at"
        ? request.rejectedAt
        : null;
  if (!Number.isFinite(deadlineMs)) {
    return { ...base, standing: "deadline_unstated", answeredAt: at, msPastDeadline: null };
  }
  if (from === "unanswered") {
    const msPastDeadline = opts.now.getTime() - deadlineMs;
    if (msPastDeadline > 0)
      return { ...base, standing: "breached", answeredAt: null, msPastDeadline };
    const daysLeft = Math.floor(-msPastDeadline / 86_400_000);
    return {
      ...base,
      standing: daysLeft <= opts.warningDays ? "approaching" : "within_deadline",
      answeredAt: null,
      msPastDeadline,
    };
  }
  const answeredMs = at === null ? Number.NaN : Date.parse(at);
  if (!Number.isFinite(answeredMs)) {
    return { ...base, standing: "answer_time_unstated", answeredAt: null, msPastDeadline: null };
  }
  return {
    ...base,
    standing: answeredMs > deadlineMs ? "answered_late" : "answered_in_time",
    answeredAt: at,
    msPastDeadline: answeredMs - deadlineMs,
  };
}

/**
 * Why an extension is refused. `tenant-lifecycle`'s `DEADLINE_EXTENSION_REFUSALS` where the reason is
 * the same, plus two that request's plan does not have:
 *
 * - `extension_not_available` — this legal basis grants none (`SUBJECT_ACCESS_DEADLINES`).
 * - `deadline_already_passed` — Article 12(3) obliges the controller to tell the subject of an
 *   extension **within one month of receipt**, so an extension recorded after the deadline in force
 *   is one the subject was not told of in time. The Article 17 plan refuses it too since ADR-0600,
 *   under the same name, so the two requests follow one rule.
 *
 * `not_an_extension` and `exceeds_article_12_cap` collapse into `extension_out_of_range`: the route
 * takes the length of the extension rather than a new deadline, so the server computes the deadline
 * and the only thing a caller can get wrong is the length.
 */
export const SUBJECT_ACCESS_EXTENSION_REFUSALS = [
  "reason_not_stated",
  "request_already_answered",
  "already_extended",
  "extension_not_available",
  "extension_out_of_range",
  "deadline_already_passed",
] as const;
export type SubjectAccessExtensionRefusal = (typeof SUBJECT_ACCESS_EXTENSION_REFUSALS)[number];

export type SubjectAccessExtensionPlan =
  | { readonly ok: true; readonly deadlineAt: string }
  | {
      readonly ok: false;
      readonly refusal: SubjectAccessExtensionRefusal;
      readonly detail: string;
    };

/**
 * Whether Article 12(3)'s extension may be applied, and the deadline it produces.
 *
 * Applied to `deadlineAt` **in place**, for `planDeadlineExtension`'s reason: every reader of the
 * deadline then reads the commitment in force, and `deadlineExtendedAt` is the trace. The new deadline
 * is computed from receipt — receipt plus the initial period plus `extendBy` — never accepted from a
 * caller. `extendBy` is in the rule's extension unit (months, for GDPR).
 */
export function planSubjectAccessExtension(
  request: SubjectAccessRequest,
  input: { readonly extendBy: number; readonly extendedAt: string; readonly reason: string },
): SubjectAccessExtensionPlan {
  if (input.reason.trim().length === 0) {
    return {
      ok: false,
      refusal: "reason_not_stated",
      detail: "Article 12(3) obliges the controller to state the reasons for the delay",
    };
  }
  if (SUBJECT_ACCESS_ANSWER_INSTANT[request.status] !== "unanswered") {
    return {
      ok: false,
      refusal: "request_already_answered",
      detail: `status '${request.status}' has already answered the data subject`,
    };
  }
  if (request.deadlineExtendedAt !== null) {
    return {
      ok: false,
      refusal: "already_extended",
      detail: `the deadline was already extended at ${request.deadlineExtendedAt}; it is extended once`,
    };
  }
  const rule = SUBJECT_ACCESS_DEADLINES[request.legalBasis];
  if (rule.extension === null) {
    return {
      ok: false,
      refusal: "extension_not_available",
      detail: `legal basis ${request.legalBasis} grants no extension (${rule.source})`,
    };
  }
  if (
    !Number.isInteger(input.extendBy) ||
    input.extendBy < 1 ||
    input.extendBy > rule.extension.amount
  ) {
    return {
      ok: false,
      refusal: "extension_out_of_range",
      detail: `an extension is 1 to ${rule.extension.amount.toString()} ${rule.extension.unit} (${rule.source})`,
    };
  }
  // Not `granted > deadline`: an unreadable instant on either side must not read as "in time".
  const grantedMs = Date.parse(input.extendedAt);
  const deadlineMs = Date.parse(request.deadlineAt);
  if (!(Number.isFinite(grantedMs) && Number.isFinite(deadlineMs) && grantedMs <= deadlineMs)) {
    return {
      ok: false,
      refusal: "deadline_already_passed",
      detail:
        `the deadline passed at ${request.deadlineAt}; Article 12(3) requires the subject to be told of ` +
        "an extension within the original period",
    };
  }
  // Counted in the zone the request's deadline was counted in, so an extension continues the same
  // calendar rather than re-reading receipt on another one (ADR-0600).
  return {
    ok: true,
    deadlineAt: deadlineFor(
      request.submittedAt,
      rule,
      input.extendBy,
      request.deadlineTimeZone ?? "UTC",
    ),
  };
}

export const isStrongIdentifier = (kind: SubjectIdentifierKind): boolean =>
  STRONG_SUBJECT_IDENTIFIERS.has(kind);
