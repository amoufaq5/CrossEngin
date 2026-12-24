import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import {
  addMonths,
  interviewsCancelledBy,
  listEntries,
  meetingLinkProblem,
  publicScreeningQuestions,
  RECRUITING_EFFECT_STAMPS,
  recruitingWired,
  SCREENING_STAGE,
  ScreeningQuestionsSchema,
  screenApplication,
} from "./recruiting.js";
import { InMemorySettingsStore } from "./settings.js";
import type { WriteEffect } from "./write-effects.js";
import { InMemoryEntityStore, type EntityRecord } from "./store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const AT = "2026-06-15T12:00:00.000Z";

const QUESTIONS = [
  {
    key: "licence",
    question: "Do you hold a driving licence?",
    kind: "yes_no",
    required: true,
    knockout: { equals: true },
  },
  { key: "notice", question: "Notice period in weeks", kind: "number", knockout: { min: 0 } },
  { key: "why", question: "Why us?", kind: "text", required: true },
];

const OPENING: EntityRecord = {
  id: "op1",
  status: "open",
  work_mode: "on_site",
  auto_screening: true,
  min_years_experience: 3,
  required_skills: "TypeScript, Postgres\nReact",
  accepted_locations: "Riyadh, Dubai",
  requires_work_authorization: true,
  screening_questions: QUESTIONS,
};

describe("screenApplication", () => {
  const fit: EntityRecord = {
    years_experience: "5",
    skills: "typescript, react, postgres",
    location: "Riyadh, Saudi Arabia",
    has_work_authorization: true,
    answers: { licence: "yes", notice: 4, why: "the product" },
  };

  it("answers fit only when every declared check passes", () => {
    const out = screenApplication({ opening: OPENING, application: fit, candidate: null });
    expect(out.result).toBe("fit");
    expect(out.score).toBe(100);
    expect(out.reasons.map((r) => r.check).sort()).toEqual(
      [
        "experience",
        "knockout",
        "knockout",
        "location",
        "required_answer",
        "skills",
        "work_authorization",
      ].sort(),
    );
  });

  it("answers not_fit on any failed check, naming it", () => {
    const out = screenApplication({
      opening: OPENING,
      application: { ...fit, answers: { ...(fit["answers"] as object), licence: false } },
      candidate: null,
    });
    expect(out.result).toBe("not_fit");
    expect(out.reasons.find((r) => r.check === "knockout" && r.key === "licence")?.outcome).toBe(
      "fail",
    );
    expect(
      screenApplication({
        opening: OPENING,
        application: { ...fit, years_experience: 1 },
        candidate: null,
      }).result,
    ).toBe("not_fit");
    expect(
      screenApplication({
        opening: OPENING,
        application: { ...fit, location: "Cairo" },
        candidate: null,
      }).result,
    ).toBe("not_fit");
    expect(
      screenApplication({
        opening: OPENING,
        application: { ...fit, has_work_authorization: false },
        candidate: null,
      }).result,
    ).toBe("not_fit");
    const skills = screenApplication({
      opening: OPENING,
      application: { ...fit, skills: "cobol" },
      candidate: null,
    });
    expect(skills.result).toBe("not_fit");
    expect(skills.reasons.find((r) => r.check === "skills")?.missing).toEqual([
      "typescript",
      "postgres",
      "react",
    ]);
  });

  it("answers needs_review when something cannot be told, and never rejects on a gap", () => {
    const out = screenApplication({
      opening: OPENING,
      application: { ...fit, years_experience: null },
      candidate: null,
    });
    expect(out.result).toBe("needs_review");
    expect(
      screenApplication({
        opening: OPENING,
        application: { ...fit, skills: "typescript, react" },
        candidate: null,
      }).result,
    ).toBe("needs_review");
  });

  it("reads the candidate's profile where the application is silent", () => {
    const { years_experience: _y, ...rest } = fit;
    expect(
      screenApplication({ opening: OPENING, application: rest, candidate: { years_experience: 4 } })
        .result,
    ).toBe("fit");
  });

  it("matches a skill as a word, not inside another", () => {
    const out = screenApplication({
      opening: { status: "open", required_skills: "go" },
      application: { skills: "mongodb, django" },
      candidate: null,
    });
    expect(out.result).toBe("not_fit");
    expect(
      screenApplication({
        opening: { required_skills: "go" },
        application: { skills: "Go, Rust" },
        candidate: null,
      }).result,
    ).toBe("fit");
  });

  it("calls nobody fit against no rules", () => {
    const out = screenApplication({
      opening: { status: "open" },
      application: {},
      candidate: null,
    });
    expect(out).toMatchObject({ result: "needs_review", score: 0 });
    expect(out.reasons[0]?.check).toBe("rules");
  });

  it("sends a result to a stage and never to rejected", () => {
    expect(Object.values(SCREENING_STAGE)).not.toContain("rejected");
    expect(SCREENING_STAGE.not_fit).toBe("talent_pool");
  });
});

describe("screening questions", () => {
  it("parses a valid declaration and refuses a knockout that does not fit its kind", () => {
    expect(ScreeningQuestionsSchema.safeParse(QUESTIONS).success).toBe(true);
    expect(
      ScreeningQuestionsSchema.safeParse([
        { key: "a", question: "x", kind: "text", knockout: { equals: true } },
      ]).success,
    ).toBe(false);
    expect(
      ScreeningQuestionsSchema.safeParse([
        { key: "a", question: "x", kind: "choice", options: ["x"], knockout: { oneOf: ["y"] } },
      ]).success,
    ).toBe(false);
    expect(ScreeningQuestionsSchema.safeParse([QUESTIONS[0], QUESTIONS[0]]).success).toBe(false);
  });

  it("never shows an applicant the answer a knockout requires", () => {
    const shown = publicScreeningQuestions(OPENING);
    expect(shown).toHaveLength(3);
    expect(JSON.stringify(shown)).not.toContain("knockout");
  });

  it("splits a list on commas, semicolons and lines", () => {
    expect(listEntries("A, b;c\n a")).toEqual(["a", "b", "c"]);
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2026-06-15", 12)).toBe("2027-06-15");
  });
});

function principal(role: string, id = "00000000-0000-4000-8000-0000000000a1"): ResolvedPrincipal {
  return {
    principalId: id,
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [role],
    abacAttributes: {},
    mfaProofAgeSeconds: null,
    resolvedAt: AT,
  };
}

function harness(extraEffects: readonly WriteEffect[] = []) {
  const store = new InMemoryEntityStore();
  const settingsStore = new InMemorySettingsStore();
  void settingsStore.put(TENANT, { recruiting: { talentPoolMonths: 6 } });
  const server = compileOperateServer(buildErpCorePack(), {
    store,
    clock: { now: () => new Date(AT) },
    settingsStore,
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous" }),
    additionalWriteEffects: extraEffects,
  });
  const call = async (
    opId: string,
    body: Record<string, unknown> | null,
    params: Record<string, string> = {},
    role = "recruiter",
  ): Promise<HandlerOutput> => {
    const route = server.routes.list().find((r) => r.operationId === opId);
    if (route === undefined) throw new Error(`no route ${opId}`);
    const handler = server.handlers.resolve(opId)!;
    return handler({
      request: buildIncomingRequest({
        id: "req_rec0000000001",
        receivedAt: AT,
        method: route.method,
        path: "/v1/x",
        headers: {},
        host: "api.example.com",
        scheme: "https",
        bodyBytes: null,
        clientIp: "203.0.113.1",
        edgeTrust: "untrusted",
      }),
      route,
      principal: principal(role),
      params,
      parsedBody: body,
    });
  };
  const ok = async (
    opId: string,
    body: Record<string, unknown> | null,
    params?: Record<string, string>,
    role?: string,
  ) => {
    const out = await call(opId, body, params, role);
    if (out.kind !== "json" || out.status >= 300)
      throw new Error(`${opId} → ${JSON.stringify(out)}`);
    return out.body as EntityRecord;
  };
  const get = async (entity: string, id: string) => (await store.get(TENANT, entity, id))!;
  return { call, ok, get };
}

describe("recruiting through the handlers", () => {
  it("is wired on ERP Core and stamps what a client may not write", () => {
    expect(recruitingWired(buildErpCorePack())).toBe(true);
    expect(RECRUITING_EFFECT_STAMPS.map((s) => `${s.entity}.${s.field}`)).toContain(
      "JobApplication.fit_result",
    );
  });

  it("screens a new application, shortlists a fit one and pools a consenting misfit", async () => {
    const h = harness();
    const opening = await h.ok("jobOpening.create", {
      title: "Engineer",
      required_skills: "TypeScript",
      min_years_experience: 2,
    });
    const openingId = String(opening["id"]);
    // Not open yet: no applications.
    const ann = await h.ok("candidate.create", {
      given_name: "Ann",
      family_name: "Lee",
      email: "ann@example.test",
      pool_consent: true,
    });
    const early = await h.call("jobApplication.create", {
      opening_id: openingId,
      candidate_id: ann["id"],
    });
    expect(early.kind === "json" && (early.body as { error: string }).error).toBe(
      "recruiting_opening_not_open",
    );
    await h.ok("jobOpening.publish", {}, { id: openingId });
    expect((await h.get("JobOpening", openingId))["published_at"]).toBe(AT);

    const misfit = await h.ok("jobApplication.create", {
      opening_id: openingId,
      candidate_id: ann["id"],
      years_experience: 1,
      skills: "TypeScript",
    });
    const stored = await h.get("JobApplication", String(misfit["id"]));
    expect(stored).toMatchObject({ fit_result: "not_fit", stage: "talent_pool" });
    expect(await h.get("Candidate", String(ann["id"]))).toMatchObject({
      pool_status: "pooled",
      pool_consent_expires_on: "2026-12-15",
    });

    const dup = await h.call("jobApplication.create", {
      opening_id: openingId,
      candidate_id: ann["id"],
    });
    expect(dup.kind === "json" && (dup.body as { error: string }).error).toBe(
      "recruiting_duplicate_application",
    );

    const bob = await h.ok("candidate.create", { given_name: "Bob", family_name: "Ray" });
    const fit = await h.ok("jobApplication.create", {
      opening_id: openingId,
      candidate_id: bob["id"],
      years_experience: 6,
      skills: "TypeScript, Go",
    });
    expect(await h.get("JobApplication", String(fit["id"]))).toMatchObject({
      fit_result: "fit",
      stage: "shortlisted",
      fit_score: 100,
    });
    // Bob gave no consent to be kept: moving him to the pool parks the application, not the person.
    await h.ok("jobApplication.move_to_pool", {}, { id: String(fit["id"]) });
    expect((await h.get("Candidate", String(bob["id"])))["pool_status"]).toBe("active");
  });

  it("refuses a forged screening result and an unreadable rule", async () => {
    const h = harness();
    const forged = await h.call("jobOpening.create", { title: "x", published_at: AT });
    expect(forged.kind === "json" && forged.status).toBe(422);
    const bad = await h.call("jobOpening.create", {
      title: "x",
      screening_questions: [{ key: "a", question: "q", kind: "text", knockout: { min: 1 } }],
    });
    expect(bad.kind === "json" && (bad.body as { error: string }).error).toBe(
      "recruiting_screening_rules_invalid",
    );
  });

  it("anonymises a candidate and every application's answers", async () => {
    const h = harness();
    const opening = await h.ok("jobOpening.create", { title: "Analyst" });
    await h.ok("jobOpening.publish", {}, { id: String(opening["id"]) });
    const c = await h.ok("candidate.create", {
      given_name: "Cy",
      family_name: "Ng",
      email: "cy@example.test",
      phone: "+971500000000",
    });
    const a = await h.ok("jobApplication.create", {
      opening_id: opening["id"],
      candidate_id: c["id"],
      answers: { why: "x" },
      cover_letter: "hello",
    });
    await h.ok("candidate.anonymise", {}, { id: String(c["id"]) });
    const gone = await h.get("Candidate", String(c["id"]));
    // A null field is absent on every store (ADR-0443).
    expect(gone).toMatchObject({
      given_name: "Anonymised",
      pool_status: "anonymised",
      anonymised_at: AT,
    });
    expect([gone["email"] ?? null, gone["phone"] ?? null]).toEqual([null, null]);
    const app = await h.get("JobApplication", String(a["id"]));
    expect([app["answers"] ?? null, app["cover_letter"] ?? null]).toEqual([null, null]);
    const again = await h.call("candidate.update", { headline: "x" }, { id: String(c["id"]) });
    expect(again.kind === "json" && (again.body as { error: string }).error).toBe(
      "recruiting_candidate_anonymised",
    );
  });

  it("keeps a candidate out of the pool by hand without their consent", async () => {
    const h = harness();
    const c = await h.ok("candidate.create", { given_name: "Di", family_name: "Ko" });
    const out = await h.call("candidate.add_to_pool", {}, { id: String(c["id"]) });
    expect(out.kind === "json" && (out.body as { error: string }).error).toBe(
      "recruiting_pool_consent_required",
    );
  });

  it("refuses an interview place its mode does not use, and a link that is not https (ADR-0573)", async () => {
    const h = harness();
    const opening = await h.ok("jobOpening.create", { title: "Designer", auto_screening: false });
    await h.ok("jobOpening.publish", {}, { id: String(opening["id"]) });
    const c = await h.ok("candidate.create", { given_name: "Eli", family_name: "Ma" });
    const a = await h.ok("jobApplication.create", {
      opening_id: opening["id"],
      candidate_id: c["id"],
    });
    const base = {
      application_id: a["id"],
      interview_at: "2026-06-20T10:00:00.000Z",
      interview_status: "scheduled",
    };
    const refusal = async (body: Record<string, unknown>): Promise<string | null> => {
      const out = await h.call("interview.create", { ...base, ...body });
      return out.kind === "json" && out.status >= 400
        ? (out.body as { error: string }).error
        : null;
    };
    expect(
      await refusal({ interview_mode: "video", meeting_link: "http://meet.example.com/x" }),
    ).toBe("recruiting_interview_link_invalid");
    expect(await refusal({ interview_mode: "video", meeting_link: "javascript:alert(1)" })).toBe(
      "recruiting_interview_link_invalid",
    );
    expect(
      await refusal({ interview_mode: "video", meeting_link: "https://u:p@meet.example.com/x" }),
    ).toBe("recruiting_interview_link_invalid");
    expect(
      await refusal({ interview_mode: "in_person", meeting_link: "https://meet.example.com/x" }),
    ).toBe("recruiting_interview_place_mismatch");
    expect(await refusal({ interview_mode: "video", location: "Floor 3" })).toBe(
      "recruiting_interview_place_mismatch",
    );
    expect(await refusal({ interview_mode: "phone_call", location: "Floor 3" })).toBe(
      "recruiting_interview_place_mismatch",
    );
    expect(
      await refusal({ interview_mode: "video", meeting_link: "https://meet.example.com/abc-def" }),
    ).toBeNull();
    expect(
      await refusal({ interview_mode: "in_person", location: "Tower 2, Floor 3, Dubai" }),
    ).toBeNull();
    expect(meetingLinkProblem("https://meet.example.com/x y")).not.toBeNull();
    expect(meetingLinkProblem(`https://meet.example.com/${"a".repeat(2100)}`)).not.toBeNull();
  });

  it("a rejection cancels the application's future interviews and leaves past and finished ones (ADR-0573)", async () => {
    const h = harness();
    const opening = await h.ok("jobOpening.create", { title: "Buyer", auto_screening: false });
    await h.ok("jobOpening.publish", {}, { id: String(opening["id"]) });
    const c = await h.ok("candidate.create", { given_name: "Fa", family_name: "Lo" });
    const a = await h.ok("jobApplication.create", {
      opening_id: opening["id"],
      candidate_id: c["id"],
    });
    const other = await h.ok("candidate.create", { given_name: "Gi", family_name: "Po" });
    const b = await h.ok("jobApplication.create", {
      opening_id: opening["id"],
      candidate_id: other["id"],
    });
    const book = (app: EntityRecord, at: string, status = "scheduled") =>
      h.ok("interview.create", {
        application_id: app["id"],
        interview_at: at,
        interview_status: status,
        interview_mode: "phone_call",
      });
    const future = await book(a, "2026-06-20T10:00:00.000Z");
    const future2 = await book(a, "2026-06-22T10:00:00.000Z");
    const past = await book(a, "2026-06-10T10:00:00.000Z");
    const done = await book(a, "2026-06-21T10:00:00.000Z", "completed");
    const othersInterview = await book(b, "2026-06-20T11:00:00.000Z");
    await h.ok("jobApplication.reject", {}, { id: String(a["id"]) });
    const status = async (iv: EntityRecord) =>
      (await h.get("Interview", String(iv["id"])))["interview_status"];
    expect(await status(future)).toBe("cancelled");
    expect(await status(future2)).toBe("cancelled");
    expect(await status(past)).toBe("scheduled");
    expect(await status(done)).toBe("completed");
    expect(await status(othersInterview)).toBe("scheduled");
    // The talent pool ends them too; an offer does not.
    const late = await book(b, "2026-06-25T10:00:00.000Z");
    await h.ok("jobApplication.shortlist", {}, { id: String(b["id"]) });
    await h.ok("jobApplication.make_offer", {}, { id: String(b["id"]) });
    expect(await status(late)).toBe("scheduled");
    await h.ok("jobApplication.move_to_pool", {}, { id: String(b["id"]) });
    expect(await status(late)).toBe("cancelled");
    expect(await status(othersInterview)).toBe("cancelled");
  });

  it("tells a later effect on the same write which interviews it cancelled (ADR-0573)", async () => {
    const seen: string[][] = [];
    const h = harness([
      async (input) => {
        if (input.entity === "JobApplication" && input.operation === "transition")
          seen.push([...interviewsCancelledBy(input)]);
      },
    ]);
    const opening = await h.ok("jobOpening.create", { title: "Clerk", auto_screening: false });
    await h.ok("jobOpening.publish", {}, { id: String(opening["id"]) });
    const c = await h.ok("candidate.create", { given_name: "Ia", family_name: "Ru" });
    const a = await h.ok("jobApplication.create", {
      opening_id: opening["id"],
      candidate_id: c["id"],
    });
    const iv = await h.ok("interview.create", {
      application_id: a["id"],
      interview_at: "2026-06-20T10:00:00.000Z",
      interview_mode: "phone_call",
    });
    await h.ok("jobApplication.shortlist", {}, { id: String(a["id"]) });
    await h.ok("jobApplication.reject", {}, { id: String(a["id"]) });
    // The shortlist cancelled nothing; the rejection cancelled the one booked interview.
    expect(seen).toEqual([[], [String(iv["id"])]]);
  });

  it("blanks a video interview's link when its candidate is anonymised (ADR-0573)", async () => {
    const h = harness();
    const opening = await h.ok("jobOpening.create", { title: "Ops", auto_screening: false });
    await h.ok("jobOpening.publish", {}, { id: String(opening["id"]) });
    const c = await h.ok("candidate.create", { given_name: "Ha", family_name: "Qi" });
    const a = await h.ok("jobApplication.create", {
      opening_id: opening["id"],
      candidate_id: c["id"],
    });
    const iv = await h.ok("interview.create", {
      application_id: a["id"],
      interview_at: "2026-06-10T10:00:00.000Z",
      interview_mode: "video",
      meeting_link: "https://meet.example.com/ha-qi",
    });
    await h.ok("candidate.anonymise", {}, { id: String(c["id"]) });
    expect((await h.get("Interview", String(iv["id"])))["meeting_link"] ?? null).toBeNull();
  });
});
