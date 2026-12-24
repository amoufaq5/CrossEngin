import { describe, expect, it } from "vitest";
import {
  DELIVERY_FORMATS,
  DataSubjectSchema,
  STRONG_SUBJECT_IDENTIFIERS,
  SUBJECT_ACCESS_LEGAL_BASES,
  SUBJECT_ACCESS_STATUSES,
  SUBJECT_ACCESS_TRANSITIONS,
  SUBJECT_ACCESS_DEADLINES,
  SUBJECT_ACCESS_ANSWER_INSTANT,
  UNANSWERED_SUBJECT_ACCESS_STATUSES,
  assessSubjectAccessDeadline,
  planSubjectAccessExtension,
  SUBJECT_IDENTIFIER_KINDS,
  SubjectAccessRequestSchema,
  SubjectNodeOccurrenceSchema,
  canTransitionSubjectAccess,
  computeDeadline,
  isRequestOverdue,
  isStrongIdentifier,
  type DataSubject,
  type SubjectAccessRequest,
} from "./subjects.js";

const baseSubject: DataSubject = {
  id: "ds_alice0001",
  tenantId: "11111111-1111-1111-1111-111111111111",
  primaryIdentifierKind: "email_address",
  primaryIdentifierSha256: "a".repeat(64),
  alternateIdentifiers: [
    {
      kind: "user_id",
      identifierSha256: "b".repeat(64),
    },
  ],
  isVerified: true,
  verifiedAt: "2026-05-15T10:00:00.000Z",
  verificationMethod: "email_link",
  firstSeenAt: "2025-01-15T10:00:00.000Z",
  lastSeenAt: "2026-05-16T09:00:00.000Z",
  nodeOccurrenceCount: 12,
};

const baseRequest: SubjectAccessRequest = {
  id: "sar_alice0001",
  tenantId: "11111111-1111-1111-1111-111111111111",
  subjectId: "ds_alice0001",
  subjectEntity: null,
  subjectField: null,
  subjectIdentifierDigest: null,
  digestKeyVersion: null,
  legalBasis: "gdpr_article_15",
  status: "submitted",
  submittedAt: "2026-05-16T10:00:00.000Z",
  submittedBy: null,
  submittedByContact: "alice@example.com",
  deadlineAt: "2026-06-15T10:00:00.000Z",
  deadlineExtendedAt: null,
  deadlineExtendedBy: null,
  deadlineExtensionReason: null,
  deadlineTimeZone: null,
  extensionNoticeQueuedAt: null,
  verifiedAt: null,
  verifiedBy: null,
  inProgressAt: null,
  completedAt: null,
  completedBy: null,
  rejectedAt: null,
  rejectedBy: null,
  rejectedReason: null,
  deferredUntil: null,
  deferralReason: null,
  requestedFormat: "json",
  includeDerivedData: true,
  nodeCount: 0,
  edgeCount: 0,
  bytesProduced: null,
  bundleSha256: null,
  bundleStorageUri: null,
  bundleEncryptionKeyFingerprint: null,
  deliveredAt: null,
  downloadCount: 0,
  maxDownloads: 3,
};

describe("constants", () => {
  it("has 10 subject identifier kinds", () => {
    expect(SUBJECT_IDENTIFIER_KINDS).toHaveLength(10);
  });
  it("has 7 access request statuses", () => {
    expect(SUBJECT_ACCESS_STATUSES).toHaveLength(7);
  });
  it("has 8 legal bases, Articles 17 and 20 among them", () => {
    expect(SUBJECT_ACCESS_LEGAL_BASES).toHaveLength(8);
    expect(SUBJECT_ACCESS_LEGAL_BASES).toContain("gdpr_article_20");
    // ADR-0615: an erasure request is tracked on the same handle as an access request.
    expect(SUBJECT_ACCESS_LEGAL_BASES).toContain("gdpr_article_17");
  });
  it("has 5 delivery formats", () => {
    expect(DELIVERY_FORMATS).toHaveLength(5);
  });
  it("STRONG_SUBJECT_IDENTIFIERS includes email/user_id/patient_mrn/national/tax", () => {
    expect(STRONG_SUBJECT_IDENTIFIERS.has("email_address")).toBe(true);
    expect(STRONG_SUBJECT_IDENTIFIERS.has("patient_mrn")).toBe(true);
    expect(STRONG_SUBJECT_IDENTIFIERS.has("ip_address")).toBe(false);
  });
  it("GDPR Articles 15 and 20 run one month, extendable by two (Art. 12(3))", () => {
    for (const basis of ["gdpr_article_15", "gdpr_article_20"] as const) {
      expect(SUBJECT_ACCESS_DEADLINES[basis].initial).toEqual({ unit: "months", amount: 1 });
      expect(SUBJECT_ACCESS_DEADLINES[basis].extension).toEqual({ unit: "months", amount: 2 });
    }
  });
  it("LGPD Article 18 deadline is 15 days with no extension", () => {
    expect(SUBJECT_ACCESS_DEADLINES.lgpd_article_18).toMatchObject({
      initial: { unit: "days", amount: 15 },
      extension: null,
    });
  });
  it("CCPA deadline is 45 days, extendable once by 45", () => {
    expect(SUBJECT_ACCESS_DEADLINES.ccpa_right_to_know).toMatchObject({
      initial: { unit: "days", amount: 45 },
      extension: { unit: "days", amount: 45 },
    });
  });
  it("partial_complete is unanswered and complete/rejected are the only answers", () => {
    expect(SUBJECT_ACCESS_ANSWER_INSTANT.partial_complete).toBe("unanswered");
    expect([...UNANSWERED_SUBJECT_ACCESS_STATUSES].sort()).toEqual([
      "deferred",
      "in_progress",
      "partial_complete",
      "submitted",
      "verified",
    ]);
  });
});

describe("canTransitionSubjectAccess", () => {
  it("allows submitted → verified", () => {
    expect(canTransitionSubjectAccess("submitted", "verified")).toBe(true);
  });
  it("blocks submitted → complete (must verify first)", () => {
    expect(canTransitionSubjectAccess("submitted", "complete")).toBe(false);
  });
  it("complete is terminal", () => {
    expect(SUBJECT_ACCESS_TRANSITIONS.complete).toEqual([]);
  });
});

describe("DataSubjectSchema", () => {
  it("accepts a verified subject", () => {
    expect(() => DataSubjectSchema.parse(baseSubject)).not.toThrow();
  });

  it("rejects verified without verifiedAt + method", () => {
    expect(() =>
      DataSubjectSchema.parse({
        ...baseSubject,
        verifiedAt: null,
        verificationMethod: null,
      }),
    ).toThrow(/verified subject requires/);
  });

  it("rejects duplicate identifier kinds across primary + alternate", () => {
    expect(() =>
      DataSubjectSchema.parse({
        ...baseSubject,
        alternateIdentifiers: [
          {
            kind: "email_address",
            identifierSha256: "c".repeat(64),
          },
        ],
      }),
    ).toThrow(/duplicate identifier kind/);
  });

  it("rejects lastSeenAt < firstSeenAt", () => {
    expect(() =>
      DataSubjectSchema.parse({
        ...baseSubject,
        lastSeenAt: "2024-01-01T00:00:00.000Z",
      }),
    ).toThrow(/cannot precede firstSeenAt/);
  });
});

describe("SubjectNodeOccurrenceSchema", () => {
  it("accepts a valid occurrence", () => {
    expect(() =>
      SubjectNodeOccurrenceSchema.parse({
        id: "sno_alice0001",
        subjectId: "ds_alice0001",
        nodeId: "lng_userstable",
        tenantId: "11111111-1111-1111-1111-111111111111",
        firstObservedAt: "2026-01-15T10:00:00.000Z",
        lastObservedAt: "2026-05-16T09:00:00.000Z",
        occurrenceCount: 7,
        columnsContaining: ["email"],
        derivedThroughEdgeIds: [],
      }),
    ).not.toThrow();
  });
});

describe("SubjectAccessRequestSchema", () => {
  it("accepts a submitted GDPR Article 15 request", () => {
    expect(() => SubjectAccessRequestSchema.parse(baseRequest)).not.toThrow();
  });

  it("rejects deadlineAt beyond legal-basis maximum", () => {
    expect(() =>
      SubjectAccessRequestSchema.parse({
        ...baseRequest,
        deadlineAt: "2026-12-31T10:00:00.000Z",
      }),
    ).toThrow(/exceeds legal basis/);
  });

  it("rejects rejected without rejectedAt + reason", () => {
    expect(() =>
      SubjectAccessRequestSchema.parse({
        ...baseRequest,
        status: "rejected",
      }),
    ).toThrow(/rejected request requires/);
  });

  it("rejects deferred without deferredUntil + reason", () => {
    expect(() =>
      SubjectAccessRequestSchema.parse({
        ...baseRequest,
        status: "deferred",
      }),
    ).toThrow(/deferred request requires/);
  });

  it("rejects complete without the export's digest", () => {
    expect(() =>
      SubjectAccessRequestSchema.parse({
        ...baseRequest,
        status: "complete",
        verifiedAt: "2026-05-20T10:00:00.000Z",
        completedAt: "2026-06-01T10:00:00.000Z",
      }),
    ).toThrow(/bundleSha256/);
  });

  it("accepts complete with the export digest and no stored bundle", () => {
    expect(() =>
      SubjectAccessRequestSchema.parse({
        ...baseRequest,
        status: "complete",
        verifiedAt: "2026-05-20T10:00:00.000Z",
        completedAt: "2026-06-01T10:00:00.000Z",
        bundleSha256: "c".repeat(64),
      }),
    ).not.toThrow();
  });

  it("refuses a stored bundle that names no key, and a key with no bundle", () => {
    for (const extra of [
      { bundleStorageUri: "s3://b/x" },
      { bundleEncryptionKeyFingerprint: "d".repeat(64) },
    ]) {
      expect(() => SubjectAccessRequestSchema.parse({ ...baseRequest, ...extra })).toThrow(
        /together/,
      );
    }
  });

  it("represents an Article 12(3) extension, which the old contract refused", () => {
    const extended = {
      ...baseRequest,
      deadlineAt: "2026-08-16T23:59:59.999Z",
      deadlineExtendedAt: "2026-06-01T09:00:00.000Z",
      deadlineExtensionReason: "a large number of records across three systems",
    };
    expect(() => SubjectAccessRequestSchema.parse(extended)).not.toThrow();
    expect(() =>
      SubjectAccessRequestSchema.parse({ ...extended, deadlineAt: "2026-08-17T10:00:00.000Z" }),
    ).toThrow(/exceeds legal basis/);
  });

  it("refuses an extension past one month when nothing records it", () => {
    expect(() =>
      SubjectAccessRequestSchema.parse({ ...baseRequest, deadlineAt: "2026-07-01T10:00:00.000Z" }),
    ).toThrow(/not extended/);
  });

  it("refuses an extension under a basis that grants none", () => {
    expect(() =>
      SubjectAccessRequestSchema.parse({
        ...baseRequest,
        legalBasis: "lgpd_article_18",
        deadlineAt: "2026-05-20T10:00:00.000Z",
        deadlineExtendedAt: "2026-05-18T10:00:00.000Z",
        deadlineExtensionReason: "x",
      }),
    ).toThrow(/grants no extension/);
  });

  it("pairs the extension's instant and reason", () => {
    expect(() =>
      SubjectAccessRequestSchema.parse({
        ...baseRequest,
        deadlineExtendedAt: "2026-06-01T09:00:00.000Z",
      }),
    ).toThrow(/together/);
  });

  it("refuses a verifier who is the submitter (four-eyes)", () => {
    const actor = "22222222-2222-4222-8222-222222222222";
    expect(() =>
      SubjectAccessRequestSchema.parse({
        ...baseRequest,
        status: "verified",
        submittedBy: actor,
        verifiedBy: actor,
        verifiedAt: "2026-05-17T10:00:00.000Z",
      }),
    ).toThrow(/verifier of a request may not be its submitter/);
  });

  it("names its subject by all four digest facts or none", () => {
    const digest = {
      subjectId: null,
      subjectEntity: "Employee",
      subjectField: "work_email",
      subjectIdentifierDigest: "e".repeat(64),
      digestKeyVersion: 1,
    };
    expect(() => SubjectAccessRequestSchema.parse({ ...baseRequest, ...digest })).not.toThrow();
    expect(() =>
      SubjectAccessRequestSchema.parse({ ...baseRequest, ...digest, digestKeyVersion: null }),
    ).toThrow(/recorded together/);
    expect(() =>
      SubjectAccessRequestSchema.parse({
        ...baseRequest,
        ...digest,
        subjectIdentifierDigest: null,
        subjectEntity: null,
        subjectField: null,
        digestKeyVersion: null,
      }),
    ).toThrow(/names its subject/);
  });

  it("rejects downloadCount > maxDownloads", () => {
    expect(() =>
      SubjectAccessRequestSchema.parse({
        ...baseRequest,
        downloadCount: 5,
        maxDownloads: 3,
      }),
    ).toThrow(/cannot exceed maxDownloads/);
  });
});

describe("isRequestOverdue", () => {
  it("returns true past deadline for in-progress request", () => {
    expect(isRequestOverdue(baseRequest, new Date("2026-07-01T00:00:00Z"))).toBe(true);
  });
  it("returns false within deadline", () => {
    expect(isRequestOverdue(baseRequest, new Date("2026-06-01T00:00:00Z"))).toBe(false);
  });
  it("returns false for completed request even past deadline", () => {
    expect(
      isRequestOverdue(
        {
          ...baseRequest,
          status: "complete",
          verifiedAt: "2026-05-20T00:00:00.000Z",
          completedAt: "2026-05-25T00:00:00.000Z",
          bundleSha256: "a".repeat(64),
          bundleStorageUri: "s3://x",
          bundleEncryptionKeyFingerprint: "b".repeat(64),
        },
        new Date("2026-07-01T00:00:00Z"),
      ),
    ).toBe(false);
  });
});

describe("computeDeadline", () => {
  it("is one calendar month, ending with the expiry of that day (Reg. 1182/71 Art. 3(2)(c))", () => {
    expect(computeDeadline(new Date("2026-05-16T10:00:00Z"), "gdpr_article_15")).toBe(
      "2026-06-16T23:59:59.999Z",
    );
  });
  it("clamps to the month's last day where the date does not exist", () => {
    expect(computeDeadline(new Date("2026-01-31T08:00:00Z"), "gdpr_article_20")).toBe(
      "2026-02-28T23:59:59.999Z",
    );
    expect(computeDeadline(new Date("2028-01-31T08:00:00Z"), "gdpr_article_15")).toBe(
      "2028-02-29T23:59:59.999Z",
    );
  });
  it("counts days for a basis measured in days", () => {
    expect(computeDeadline(new Date("2026-05-16T10:00:00Z"), "ccpa_right_to_know")).toBe(
      "2026-06-30T23:59:59.999Z",
    );
  });
});

describe("the controller's calendar (ADR-0600)", () => {
  it("counts the receipt day and the closing day in the tenant's zone", () => {
    // 21:00 UTC on 10 January is 11 January in Dubai: the month runs to 11 February there, ending at
    // 23:59:59.999 Dubai time, which is 19:59:59.999 UTC.
    expect(computeDeadline(new Date("2027-01-10T21:00:00Z"), "gdpr_article_15", "Asia/Dubai")).toBe(
      "2027-02-11T19:59:59.999Z",
    );
    // The same instant in UTC: 10 January, so 10 February.
    expect(computeDeadline(new Date("2027-01-10T21:00:00Z"), "gdpr_article_15")).toBe(
      "2027-02-10T23:59:59.999Z",
    );
    // West of UTC, 03:00 UTC on 11 January is still 10 January in Los Angeles.
    expect(
      computeDeadline(new Date("2027-01-11T03:00:00Z"), "gdpr_article_15", "America/Los_Angeles"),
    ).toBe("2027-02-11T07:59:59.999Z");
  });

  it("holds a zoned deadline to the cap computed in its own zone", () => {
    const zoned = {
      ...baseRequest,
      submittedAt: "2027-01-10T21:00:00.000Z",
      deadlineAt: "2027-02-11T19:59:59.999Z",
      deadlineTimeZone: "Asia/Dubai",
    };
    expect(() => SubjectAccessRequestSchema.parse(zoned)).not.toThrow();
    // The same deadline read as UTC would be the 11th, a day past UTC's cap of the 10th.
    expect(() => SubjectAccessRequestSchema.parse({ ...zoned, deadlineTimeZone: null })).toThrow(
      /exceeds/,
    );
    // One millisecond past the Dubai cap.
    expect(() =>
      SubjectAccessRequestSchema.parse({ ...zoned, deadlineAt: "2027-02-11T20:00:00.000Z" }),
    ).toThrow(/exceeds/);
    expect(() =>
      SubjectAccessRequestSchema.parse({ ...zoned, deadlineTimeZone: "Mars/Olympus" }),
    ).toThrow(/not a time zone this process can resolve/);
  });

  it("extends on the request's own calendar", () => {
    const zoned = {
      ...baseRequest,
      submittedAt: "2027-01-10T21:00:00.000Z",
      deadlineAt: "2027-02-11T19:59:59.999Z",
      deadlineTimeZone: "Asia/Dubai",
    };
    expect(
      planSubjectAccessExtension(zoned, {
        extendBy: 2,
        extendedAt: "2027-01-20T00:00:00.000Z",
        reason: "volume",
      }),
    ).toEqual({ ok: true, deadlineAt: "2027-04-11T19:59:59.999Z" });
  });

  it("refuses an extension notice recorded without an extension", () => {
    expect(() =>
      SubjectAccessRequestSchema.parse({
        ...baseRequest,
        extensionNoticeQueuedAt: "2026-05-20T00:00:00.000Z",
      }),
    ).toThrow(/notice/);
  });

  it("refuses an extension whose grant instant is unreadable", () => {
    expect(
      planSubjectAccessExtension(baseRequest, {
        extendBy: 1,
        extendedAt: "not an instant",
        reason: "volume",
      }),
    ).toMatchObject({ ok: false, refusal: "deadline_already_passed" });
  });
});

describe("assessSubjectAccessDeadline", () => {
  const opts = (now: string) => ({ now: new Date(now), warningDays: 7 });
  it("reads within, approaching and breached off the wall clock while unanswered", () => {
    expect(assessSubjectAccessDeadline(baseRequest, opts("2026-05-20T00:00:00Z")).standing).toBe(
      "within_deadline",
    );
    expect(assessSubjectAccessDeadline(baseRequest, opts("2026-06-10T00:00:00Z")).standing).toBe(
      "approaching",
    );
    const breached = assessSubjectAccessDeadline(baseRequest, opts("2026-06-16T00:00:00Z"));
    expect(breached.standing).toBe("breached");
    expect(breached.msPastDeadline).toBeGreaterThan(0);
  });
  it("reads a refusal recorded after the deadline as answered late (Art. 12(4))", () => {
    const rejected = {
      ...baseRequest,
      status: "rejected" as const,
      rejectedAt: "2026-06-20T00:00:00.000Z",
      rejectedReason: "manifestly unfounded",
    };
    expect(assessSubjectAccessDeadline(rejected, opts("2026-07-01T00:00:00Z")).standing).toBe(
      "answered_late",
    );
    expect(
      assessSubjectAccessDeadline(
        { ...rejected, rejectedAt: "2026-06-01T00:00:00.000Z" },
        opts("2026-07-01T00:00:00Z"),
      ).standing,
    ).toBe("answered_in_time");
  });
  it("keeps a partial export's clock running", () => {
    const partial = {
      ...baseRequest,
      status: "partial_complete" as const,
      verifiedAt: "2026-05-17T00:00:00.000Z",
      bundleSha256: "a".repeat(64),
    };
    expect(assessSubjectAccessDeadline(partial, opts("2026-06-16T00:00:00Z")).standing).toBe(
      "breached",
    );
  });
});

describe("planSubjectAccessExtension", () => {
  const input = { extendBy: 2, extendedAt: "2026-06-01T00:00:00.000Z", reason: "complexity" };
  it("computes the new deadline from receipt, never from the caller", () => {
    expect(planSubjectAccessExtension(baseRequest, input)).toEqual({
      ok: true,
      deadlineAt: "2026-08-16T23:59:59.999Z",
    });
    expect(planSubjectAccessExtension(baseRequest, { ...input, extendBy: 1 })).toEqual({
      ok: true,
      deadlineAt: "2026-07-16T23:59:59.999Z",
    });
  });
  it("refuses each way an extension can be wrong", () => {
    const refusal = (r: SubjectAccessRequest, i = input): string | null => {
      const plan = planSubjectAccessExtension(r, i);
      return plan.ok ? null : plan.refusal;
    };
    expect(refusal(baseRequest, { ...input, reason: "   " })).toBe("reason_not_stated");
    expect(
      refusal({
        ...baseRequest,
        deadlineExtendedAt: "2026-05-30T00:00:00.000Z",
        deadlineExtensionReason: "x",
      }),
    ).toBe("already_extended");
    expect(refusal(baseRequest, { ...input, extendBy: 3 })).toBe("extension_out_of_range");
    expect(refusal(baseRequest, { ...input, extendBy: 0 })).toBe("extension_out_of_range");
    expect(refusal(baseRequest, { ...input, extendedAt: "2026-06-17T00:00:00.000Z" })).toBe(
      "deadline_already_passed",
    );
    expect(
      refusal({
        ...baseRequest,
        legalBasis: "lgpd_article_18",
        deadlineAt: "2026-05-30T00:00:00.000Z",
      }),
    ).toBe("extension_not_available");
    expect(
      refusal({
        ...baseRequest,
        status: "rejected",
        rejectedAt: "2026-05-20T00:00:00.000Z",
        rejectedReason: "x",
      }),
    ).toBe("request_already_answered");
  });
});

describe("isStrongIdentifier", () => {
  it("email is strong", () => {
    expect(isStrongIdentifier("email_address")).toBe(true);
  });
  it("ip_address is weak", () => {
    expect(isStrongIdentifier("ip_address")).toBe(false);
  });
});
