import { NotificationDispatchSchema } from "@crossengin/notifications";
import { describe, expect, it } from "vitest";

import {
  APPLICANT_NOTICE_TEMPLATES,
  APPLICANT_WITHHELD_CODES,
  acknowledgementCorrelation,
  applicantAddressOf,
  applicantAudience,
  applicantAudienceOf,
  applicantNoticeKey,
  applicantRecipientKey,
  buildApplicantDispatch,
  decisionCorrelation,
  interviewCorrelation,
  parseAcknowledgement,
  parseDecision,
  parseInterview,
} from "./applicant-notices.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const NOW = "2026-12-21T09:00:00.000Z";

describe("the applicant audience", () => {
  it("names one candidate in one tenant, and nothing else parses as one", () => {
    const a = applicantAudience(TENANT, "rec_cand1");
    expect(a).toEqual({ kind: "job_applicant", tenantId: TENANT, candidateId: "rec_cand1" });
    expect(applicantAudienceOf(a)).toEqual(a);
    expect(applicantAudienceOf({ kind: "tenant_admins", tenantId: TENANT })).toBeNull();
    expect(applicantAudienceOf({ ...a, email: "x@example.test" })).toBeNull();
    expect(applicantAudienceOf({ ...a, candidateId: "a:b" })).toBeNull();
    expect(applicantAudienceOf(null)).toBeNull();
  });

  it("keys a recipient so it can never equal a user id", () => {
    expect(applicantRecipientKey("rec_cand1")).toBe("applicant:rec_cand1");
  });
});

describe("the correlation grammar", () => {
  it("round-trips an acknowledgement, with and without a title", () => {
    expect(parseAcknowledgement(acknowledgementCorrelation({ applicationId: "rec_a1", openingTitle: "Driver: night shift" }))).toEqual({
      applicationId: "rec_a1",
      openingTitle: "Driver: night shift",
    });
    expect(parseAcknowledgement(acknowledgementCorrelation({ applicationId: "rec_a1", openingTitle: null }))).toEqual({
      applicationId: "rec_a1",
      openingTitle: null,
    });
  });

  it("round-trips each interview stage and mode", () => {
    for (const stage of ["invited", "moved", "cancelled"] as const) {
      for (const mode of ["video", "phone_call", "in_person"] as const) {
        const c = interviewCorrelation({ interviewId: "rec_i1", stage, mode, at: "2026-12-24T10:30:00.000Z", openingTitle: "Clerk" });
        const p = parseInterview(c);
        expect(p?.stage).toBe(stage);
        expect(p?.mode).toBe(mode);
        expect(p?.at.toISOString()).toBe("2026-12-24T10:30:00.000Z");
        expect(p?.openingTitle).toBe("Clerk");
      }
    }
  });

  it("round-trips each decision, and a pooled one carries its day", () => {
    expect(parseDecision(decisionCorrelation({ applicationId: "rec_a1", decision: "pooled", keptUntil: "2027-12-21", openingTitle: null }))).toEqual({
      applicationId: "rec_a1",
      decision: "pooled",
      keptUntil: "2027-12-21",
      openingTitle: null,
    });
    expect(parseDecision(decisionCorrelation({ applicationId: "rec_a1", decision: "not_selected", keptUntil: "2027-12-21", openingTitle: "X" }))?.keptUntil).toBeNull();
    expect(() => decisionCorrelation({ applicationId: "rec_a1", decision: "pooled", keptUntil: null, openingTitle: null })).toThrow(/kept until/);
  });

  it("keeps every correlation id within the ledger's 128 characters, cutting the title", () => {
    const long = "x".repeat(500);
    for (const c of [
      acknowledgementCorrelation({ applicationId: "rec_a1", openingTitle: long }),
      interviewCorrelation({ interviewId: "rec_i1", stage: "moved", mode: "in_person", at: "2026-12-24T10:30:00.000Z", openingTitle: long }),
      decisionCorrelation({ applicationId: "rec_a1", decision: "pooled", keptUntil: "2027-12-21", openingTitle: long }),
    ]) {
      expect(c.length).toBeLessThanOrEqual(128);
    }
  });

  it("refuses ids that are not record ids, and reads nothing it cannot", () => {
    expect(() => acknowledgementCorrelation({ applicationId: "a:b", openingTitle: null })).toThrow();
    expect(parseAcknowledgement("garbage")).toBeNull();
    expect(parseInterview("rec_i1:invited:z:1:")).toBeNull();
    expect(parseInterview("rec_i1:sung:v:1:")).toBeNull();
    expect(parseDecision("rec_a1:hired::")).toBeNull();
    expect(parseDecision("rec_a1:pooled::")).toBeNull();
    expect(parseDecision("rec_a1:offer:2027-01-01:")).toBeNull();
    expect(parseDecision(null)).toBeNull();
  });
});

describe("buildApplicantDispatch", () => {
  const dispatch = buildApplicantDispatch({
    tenantId: TENANT,
    candidateId: "rec_cand1",
    templateId: APPLICANT_NOTICE_TEMPLATES.acknowledgement,
    correlationId: acknowledgementCorrelation({ applicationId: "rec_a1", openingTitle: "Driver" }),
    idempotencyKey: applicantNoticeKey(APPLICANT_NOTICE_TEMPLATES.acknowledgement, "rec_a1", "received"),
    locale: "ar",
    now: NOW,
  });

  it("is one transactional email naming the candidate and carrying no address", () => {
    expect(dispatch.channel).toBe("email");
    expect(dispatch.category).toBe("transactional");
    expect(dispatch.audienceJson).toEqual({ kind: "job_applicant", tenantId: TENANT, candidateId: "rec_cand1" });
    expect(JSON.stringify(dispatch)).not.toContain("@");
    expect(dispatch.requestedBy).toBeNull();
    expect(NotificationDispatchSchema.safeParse(dispatch).success).toBe(true);
  });

  it("is deterministic per tenant and key, so a replay records nothing new", () => {
    const again = buildApplicantDispatch({
      tenantId: TENANT,
      candidateId: "rec_cand1",
      templateId: APPLICANT_NOTICE_TEMPLATES.acknowledgement,
      correlationId: dispatch.correlationId ?? "",
      idempotencyKey: dispatch.idempotencyKey,
      locale: "ar",
      now: "2026-12-22T00:00:00.000Z",
    });
    expect(again.id).toBe(dispatch.id);
  });
});

describe("applicantAddressOf", () => {
  it("answers the address on an active candidate, trimmed", () => {
    expect(applicantAddressOf({ pool_status: "active", email: " a@example.test " })).toEqual({ kind: "address", email: "a@example.test" });
  });

  it("withholds for an anonymised candidate, a missing one, and one with no address", () => {
    expect(applicantAddressOf({ pool_status: "anonymised", email: "a@example.test" })).toMatchObject({ code: APPLICANT_WITHHELD_CODES.anonymised });
    expect(applicantAddressOf(null)).toMatchObject({ code: APPLICANT_WITHHELD_CODES.notFound });
    expect(applicantAddressOf({ pool_status: "active", email: "" })).toMatchObject({ code: APPLICANT_WITHHELD_CODES.noAddress });
  });
});
