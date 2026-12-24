import {
  InMemoryEntityStore,
  InMemorySettingsStore,
  NO_TENANT_REGISTRY_STANDING,
  type EntityRecord,
  type FileService,
  type StoredFileView,
} from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import { SubmissionWindow } from "./access-requests.js";
import { signConsentWithdrawalToken, verifyConsentWithdrawalToken } from "./careers-consent.js";
import {
  CAREERS_INTAKE_UPLOADER_ID,
  CAREERS_MAX_BODY_BYTES,
  CompanySubmissionWindows,
  buildCareersIntake,
  careersRouteOf,
  cvStorageFromFileService,
  isCareersApplyPath,
  isCareersSubmissionPath,
  type CareersApplicationReceived,
  type CareersIntakeOperation,
  type CvStorage,
} from "./careers.js";
import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { buildOperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ADMIN = "00000000-0000-4000-8000-0000000000c1";
const NOW = new Date("2026-12-13T10:00:00.000Z");
const SLUG = "acme";

const QUESTIONS = [
  {
    key: "relocate",
    question: "Can you work from Dubai?",
    kind: "yes_no",
    required: true,
    knockout: { equals: true },
  },
  { key: "notice", question: "Notice period in weeks", kind: "number" },
];

/** The file ids the stub storage completed, which is all a `file` field's reference check asks. */
function stubFiles(available: Set<string>): FileService {
  const view = (id: string): StoredFileView => ({
    id,
    entity: "JobApplication",
    field: "cv_file",
    filename: "cv.pdf",
    contentType: "application/pdf",
    sizeBytes: 14,
    checksumSha256: null,
    status: "available",
    uploadedBy: CAREERS_INTAKE_UPLOADER_ID,
    uploadedAt: NOW.toISOString(),
  });
  const refuse = async () => ({
    ok: false as const,
    refusal: "unrecordable" as const,
    detail: "stub",
  });
  return {
    limits: { maxBytes: 1024 * 1024, contentTypes: new Set(["application/pdf"]) },
    requestUpload: refuse,
    completeUpload: refuse,
    issueDownload: refuse,
    remove: refuse,
    get: async (_t, id) => (available.has(id) ? view(id) : null),
    list: async () => ({ files: [], nextAfterId: null }),
    resolve: async (_t, ids) =>
      new Map(ids.filter((id) => available.has(id)).map((id) => [id, view(id)] as const)),
  };
}

const RING = {
  version: 2,
  pepper: "pepper-for-careers-withdrawal-tests-0123456789",
  retired: new Map([[1, "an-older-pepper-for-withdrawal-links-9876543210"]]),
};

async function harness(
  opts: {
    published?: boolean;
    cvStorage?: CvStorage | null;
    perMinute?: number;
    perCompany?: number;
    files?: FileService;
    active?: boolean;
    withdrawal?: boolean;
    noticeFails?: boolean;
  } = {},
) {
  const manifest = await loadBuiltinPack("erp-core");
  const store = new InMemoryEntityStore();
  const settings = new InMemorySettingsStore();
  await settings.put(TENANT, {
    recruiting: {
      careersPage: opts.published ?? true,
      careersIntro: "Join us.",
      talentPoolMonths: 6,
    },
  });
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    settingsStore: settings,
    ...(opts.files !== undefined ? { files: opts.files } : {}),
    apiKeys: [parseApiKeySpec(`key-admin:erp_admin:${TENANT}:${ADMIN}`)],
    now: () => NOW,
  });
  const submitted: { outcome: string; applicationId: string | null }[] = [];
  const errors: unknown[] = [];
  const operations: CareersIntakeOperation[] = [];
  const received: CareersApplicationReceived[] = [];
  const withdrawn: string[] = [];
  const intake = buildCareersIntake({
    resolveTenant: async (slug) =>
      slug === SLUG
        ? { tenantId: TENANT, name: "Acme Trading", active: opts.active ?? true }
        : null,
    settings,
    access: async (tenantId, intakeId, operation) => {
      operations.push(operation);
      return httpServer.systemEntityAccess.forTenant(tenantId, {
        roles: ["erp_admin"],
        origin: { kind: "intake", operation, intakeId },
        standing: NO_TENANT_REGISTRY_STANDING,
      });
    },
    cvStorage: opts.cvStorage ?? null,
    window: new SubmissionWindow(opts.perMinute ?? 60),
    companyWindows: new CompanySubmissionWindows(opts.perCompany ?? 60),
    onApplicationReceived: async (event) => {
      if (opts.noticeFails === true) throw new Error("ledger down");
      received.push(event);
    },
    withdrawal:
      opts.withdrawal === false
        ? null
        : {
            verify: (tenantId, candidateId, token) =>
              verifyConsentWithdrawalToken(RING, tenantId, candidateId, token),
          },
    clock: () => NOW,
    onSubmitted: (_t, outcome, applicationId) => submitted.push({ outcome, applicationId }),
    onWithdrawn: (_t, outcome) => withdrawn.push(outcome),
    onError: (err) => errors.push(err),
  });
  const seed = (entity: string, record: Record<string, unknown>) =>
    store.create(TENANT, entity, {
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      ...record,
    });
  const opening = await seed("JobOpening", {
    title: "Warehouse supervisor",
    status: "open",
    work_mode: "on_site",
    employment_type: "full_time",
    location: "Dubai",
    description: "Run the night shift.",
    auto_screening: true,
    min_years_experience: 3,
    required_skills: "forklift, inventory",
    requires_work_authorization: true,
    screening_questions: QUESTIONS,
    published_at: NOW.toISOString(),
  });
  const draft = await seed("JobOpening", {
    title: "Draft role",
    status: "draft",
    employment_type: "full_time",
  });
  const call = async (method: string, url: string, body?: unknown) => {
    const raw: RawHttpRequest = {
      method,
      url,
      headers: { host: "api.example.com" },
      remoteAddress: "203.0.113.9",
    };
    const bytes =
      body === undefined
        ? null
        : body instanceof Uint8Array
          ? body
          : new TextEncoder().encode(JSON.stringify(body));
    const res = await intake(raw, bytes);
    if (res === null) return null;
    return {
      status: res.status,
      headers: res.headers,
      json:
        res.body === null || res.body.length === 0
          ? {}
          : (JSON.parse(new TextDecoder().decode(res.body)) as Record<string, unknown>),
    };
  };
  const all = async (entity: string): Promise<readonly EntityRecord[]> =>
    (await store.listPage(TENANT, entity, { limit: 100, cursor: null, sort: [], filters: [] }))
      .records;
  return {
    store,
    call,
    all,
    submitted,
    errors,
    operations,
    received,
    withdrawn,
    openingId: String(opening["id"]),
    draftId: String(draft["id"]),
  };
}

const FIT = {
  givenName: "Mona",
  familyName: "Saleh",
  email: "Mona.Saleh@Example.com",
  location: "Dubai, UAE",
  yearsExperience: 5,
  skills: "Forklift licence, inventory counts",
  workAuthorization: true,
  answers: { relocate: true, notice: 4 },
  consentToProcess: true,
  keepInPool: true,
};

describe("careersRouteOf", () => {
  it("reads the three addresses and nothing else", () => {
    expect(careersRouteOf("/v1/public/careers/acme")).toEqual({ kind: "listing", slug: "acme" });
    expect(careersRouteOf("/v1/public/careers/acme/jobs/rec_1")).toMatchObject({
      kind: "job",
      jobId: "rec_1",
    });
    expect(careersRouteOf("/v1/public/careers/acme/jobs/rec_1/applications?x=1")).toMatchObject({
      kind: "apply",
    });
    expect(careersRouteOf("/v1/public/careers/acme/other")).toEqual({ kind: "unknown" });
    expect(careersRouteOf("/v1/invoices")).toBeNull();
    expect(isCareersApplyPath("/v1/public/careers/acme/jobs/rec_1/applications")).toBe(true);
    expect(isCareersApplyPath("/v1/public/careers/acme/jobs/rec_1")).toBe(false);
  });

  it("reads the consent-withdrawal address, which the pre-authentication limiter counts too (ADR-0570)", () => {
    expect(careersRouteOf("/v1/public/careers/acme/consent-withdrawals")).toEqual({
      kind: "withdraw",
      slug: "acme",
    });
    expect(careersRouteOf("/v1/public/careers/acme/consent-withdrawals/x")).toEqual({
      kind: "unknown",
    });
    expect(isCareersSubmissionPath("/v1/public/careers/acme/consent-withdrawals")).toBe(true);
    expect(isCareersSubmissionPath("/v1/public/careers/acme/jobs/rec_1/applications")).toBe(true);
    expect(isCareersSubmissionPath("/v1/public/careers/acme/jobs/rec_1")).toBe(false);
    expect(isCareersApplyPath("/v1/public/careers/acme/consent-withdrawals")).toBe(false);
  });
});

describe("the public careers page", () => {
  it("falls through for a path outside its prefix", async () => {
    const h = await harness();
    expect(await h.call("GET", "/v1/invoices")).toBeNull();
  });

  it("answers one 404 for an unknown slug and for an unpublished page", async () => {
    const unknown = await (await harness()).call("GET", "/v1/public/careers/nobody");
    const unpublished = await (
      await harness({ published: false })
    ).call("GET", "/v1/public/careers/acme");
    expect(unknown).toMatchObject({ status: 404, json: { error: "careers_not_found" } });
    expect(unpublished).toEqual(unknown);
  });

  it("lists only open jobs and never the screening rules", async () => {
    const h = await harness();
    const res = await h.call("GET", "/v1/public/careers/acme");
    expect(res?.status).toBe(200);
    expect(res?.json["company"]).toEqual({ name: "Acme Trading", slug: SLUG });
    const jobs = res?.json["jobs"] as Record<string, unknown>[];
    expect(jobs.map((j) => j["id"])).toEqual([h.openingId]);
    expect(await h.call("GET", `/v1/public/careers/acme/jobs/${h.draftId}`)).toMatchObject({
      status: 404,
    });
    const job = await h.call("GET", `/v1/public/careers/acme/jobs/${h.openingId}`);
    const body = JSON.stringify(job?.json);
    expect(body).toContain("Can you work from Dubai?");
    expect(body).not.toContain("knockout");
    expect(body).not.toContain("forklift");
    expect(job?.json["cvUpload"]).toEqual({ accepted: false });
    expect(job?.json["talentPoolMonths"]).toBe(6);
  });

  it("takes an application, screens it fit and shortlists it", async () => {
    const h = await harness();
    const res = await h.call(
      "POST",
      `/v1/public/careers/acme/jobs/${h.openingId}/applications`,
      FIT,
    );
    expect(res).toMatchObject({ status: 202, json: { status: "received" } });
    const [app] = await h.all("JobApplication");
    expect(app).toMatchObject({
      stage: "shortlisted",
      fit_result: "fit",
      source: "careers_page",
      consent_to_process: true,
    });
    const [candidate] = await h.all("Candidate");
    expect(candidate).toMatchObject({
      email: "mona.saleh@example.com",
      pool_consent: true,
      pool_status: "active",
    });
    expect(h.submitted).toEqual([{ outcome: "applied", applicationId: app?.["id"] }]);
  });

  it("moves a misfit to the talent pool rather than rejecting it, when they agreed to be kept", async () => {
    const h = await harness();
    await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, {
      ...FIT,
      yearsExperience: 1,
      answers: { relocate: false },
    });
    const [app] = await h.all("JobApplication");
    expect(app).toMatchObject({ stage: "talent_pool", fit_result: "not_fit" });
    const [candidate] = await h.all("Candidate");
    expect(candidate).toMatchObject({
      pool_status: "pooled",
      pool_consent_expires_on: "2027-06-13",
    });
  });

  it("absorbs a second application to the same job with the same 202, and never rewrites the profile", async () => {
    const h = await harness();
    await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, FIT);
    const again = await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, {
      ...FIT,
      givenName: "Someone Else",
    });
    expect(again).toMatchObject({ status: 202, json: { status: "received" } });
    expect(await h.all("JobApplication")).toHaveLength(1);
    expect((await h.all("Candidate"))[0]?.["given_name"]).toBe("Mona");
    expect(h.submitted.map((s) => s.outcome)).toEqual(["applied", "absorbed"]);
  });

  it("answers a honeypot hit with the same 202 and writes nothing", async () => {
    const h = await harness();
    const res = await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, {
      ...FIT,
      ce_hp_extra: "buy now",
    });
    expect(res).toMatchObject({ status: 202, json: { status: "received" } });
    expect(await h.all("Candidate")).toHaveLength(0);
  });

  it("names the fields to fix, and refuses an answer the job does not ask for or a missing required one", async () => {
    const h = await harness();
    const bad = await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, {
      ...FIT,
      email: "not-an-address",
    });
    expect(bad).toMatchObject({
      status: 400,
      json: { error: "invalid_request", fields: ["email"] },
    });
    const answers = await h.call(
      "POST",
      `/v1/public/careers/acme/jobs/${h.openingId}/applications`,
      {
        ...FIT,
        answers: { salary: "lots" },
      },
    );
    expect(answers?.json["fields"]).toEqual(["answers.salary", "answers.relocate"]);
    const consent = await h.call(
      "POST",
      `/v1/public/careers/acme/jobs/${h.openingId}/applications`,
      { ...FIT, consentToProcess: false },
    );
    expect(consent?.json["fields"]).toEqual(["consentToProcess"]);
    expect(await h.all("Candidate")).toHaveLength(0);
  });

  it("refuses a CV file when the deployment stores none, and an oversize body before reading it", async () => {
    const h = await harness();
    const cv = await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, {
      ...FIT,
      cv: {
        filename: "cv.pdf",
        contentType: "application/pdf",
        dataBase64: Buffer.from("%PDF-1.4").toString("base64"),
      },
    });
    expect(cv).toMatchObject({ status: 400, json: { error: "careers_cv_upload_unavailable" } });
    const big = new Uint8Array(CAREERS_MAX_BODY_BYTES + 1);
    expect(
      await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, big),
    ).toMatchObject({
      status: 413,
      json: { error: "careers_application_too_large" },
    });
  });

  it("stores a CV through the storage it was given and records the file on the application", async () => {
    const stored: { filename: string; bytes: number }[] = [];
    const storage: CvStorage = {
      maxBytes: 1024 * 1024,
      contentTypes: new Set(["application/pdf"]),
      store: async (input) => {
        stored.push({ filename: input.filename, bytes: input.bytes.byteLength });
        return { fileId: "11111111-2222-4333-8444-555555555555" };
      },
    };
    const h = await harness({
      cvStorage: storage,
      files: stubFiles(new Set(["11111111-2222-4333-8444-555555555555"])),
    });
    const res = await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, {
      ...FIT,
      cv: {
        filename: "cv.pdf",
        contentType: "application/pdf",
        dataBase64: Buffer.from("%PDF-1.4 hello").toString("base64"),
      },
    });
    expect({ status: res?.status, errors: h.errors.map(String) }).toEqual({
      status: 202,
      errors: [],
    });
    expect(stored).toEqual([{ filename: "cv.pdf", bytes: 14 }]);
    expect((await h.all("JobApplication"))[0]?.["cv_file"]).toBe(
      "11111111-2222-4333-8444-555555555555",
    );
    expect((await h.all("Candidate"))[0]?.["cv_file"]).toBeUndefined();
  });

  it("refuses the wrong method and a burst past the window", async () => {
    const h = await harness({ perMinute: 1 });
    expect(await h.call("POST", "/v1/public/careers/acme")).toMatchObject({ status: 405 });
    expect(
      await h.call("GET", `/v1/public/careers/acme/jobs/${h.openingId}/applications`),
    ).toMatchObject({ status: 405 });
    await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, FIT);
    const second = await h.call(
      "POST",
      `/v1/public/careers/acme/jobs/${h.openingId}/applications`,
      FIT,
    );
    expect(second).toMatchObject({ status: 429, json: { error: "too_many_requests" } });
    expect(second?.headers["retry-after"]).toBeDefined();
  });
});

describe("the recruiters' notice (ADR-0570)", () => {
  it("is raised once for a new application, naming the application and the listed opening", async () => {
    const h = await harness();
    await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, FIT);
    const [app] = await h.all("JobApplication");
    expect(h.received).toEqual([
      {
        tenantId: TENANT,
        applicationId: app?.["id"],
        openingId: h.openingId,
        openingTitle: "Warehouse supervisor",
      },
    ]);
    // Nothing the applicant typed travels with it.
    expect(JSON.stringify(h.received)).not.toMatch(/Mona|Saleh|example\.com/i);
  });

  it("is not raised for an absorbed repeat or a honeypot hit", async () => {
    const h = await harness();
    await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, FIT);
    await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, FIT);
    await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, {
      ...FIT,
      email: "bot@example.com",
      ce_hp_extra: "x",
    });
    expect(h.received).toHaveLength(1);
  });

  it("does not change the applicant's answer when the notice cannot be recorded", async () => {
    const h = await harness({ noticeFails: true });
    const res = await h.call(
      "POST",
      `/v1/public/careers/acme/jobs/${h.openingId}/applications`,
      FIT,
    );
    expect(res).toMatchObject({ status: 202, json: { status: "received" } });
    expect(await h.all("JobApplication")).toHaveLength(1);
    expect(h.errors.map(String)).toEqual(["Error: ledger down"]);
  });
});

describe("one company's flood (ADR-0570)", () => {
  it("is refused at that company and not at another", async () => {
    const h = await harness({ perCompany: 1 });
    expect(
      await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, FIT),
    ).toMatchObject({ status: 202 });
    const flooded = await h.call(
      "POST",
      `/v1/public/careers/acme/jobs/${h.openingId}/applications`,
      { ...FIT, email: "b@example.com" },
    );
    expect(flooded).toMatchObject({ status: 429, json: { error: "too_many_requests" } });
    expect(flooded?.headers["retry-after"]).toBeDefined();
    // Another slug is past the limit check: it reaches the page, which does not exist here.
    expect(
      await h.call("POST", `/v1/public/careers/beta/jobs/${h.openingId}/applications`, FIT),
    ).toMatchObject({ status: 404 });
  });

  it("spends none of the process ceiling once a company is over its own limit", async () => {
    const h = await harness({ perCompany: 1, perMinute: 2 });
    await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, FIT);
    for (let i = 0; i < 5; i++) {
      expect(
        await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, FIT),
      ).toMatchObject({ status: 429 });
    }
    // One ceiling slot is left after acme's flood, and another company takes it.
    expect(
      await h.call("POST", `/v1/public/careers/beta/jobs/${h.openingId}/applications`, FIT),
    ).toMatchObject({ status: 404 });
    expect(
      await h.call("POST", `/v1/public/careers/gamma/jobs/${h.openingId}/applications`, FIT),
    ).toMatchObject({ status: 429 });
  });
});

describe("CompanySubmissionWindows", () => {
  it("counts per key, rolls each window on its own, and refuses rather than growing past its bound", () => {
    const w = new CompanySubmissionWindows(2, 60_000, 2);
    expect(w.peek("a", 0)).toBeNull();
    expect(w.commit("a", 0)).toBe(true);
    expect(w.commit("a", 1)).toBe(true);
    expect(w.peek("a", 2)).toBe(60);
    expect(w.peek("b", 2)).toBeNull();
    expect(w.commit("b", 2)).toBe(true);
    expect(w.commit("c", 3)).toBe(false);
    // Once a minute has passed the stale windows are dropped and a new company is remembered.
    expect(w.commit("c", 60_001)).toBe(true);
    expect(w.size).toBe(2);
    expect(w.peek("a", 60_001)).toBeNull();
  });
});

describe("a consent withdrawal (ADR-0570)", () => {
  async function pooled(h: Awaited<ReturnType<typeof harness>>): Promise<string> {
    await h.call("POST", `/v1/public/careers/acme/jobs/${h.openingId}/applications`, {
      ...FIT,
      yearsExperience: 1,
      answers: { relocate: false },
    });
    const [candidate] = await h.all("Candidate");
    return String(candidate?.["id"]);
  }
  const withdraw = (h: Awaited<ReturnType<typeof harness>>, body: unknown, slug = SLUG) =>
    h.call("POST", `/v1/public/careers/${slug}/consent-withdrawals`, body);

  it("anonymises the candidate a valid link names, as the intake's own write", async () => {
    const h = await harness();
    const id = await pooled(h);
    const res = await withdraw(h, {
      candidateId: id,
      token: signConsentWithdrawalToken(RING, TENANT, id),
    });
    expect(res).toMatchObject({ status: 202, json: { status: "received" } });
    const [candidate] = await h.all("Candidate");
    expect(candidate).toMatchObject({
      pool_status: "anonymised",
      given_name: "Anonymised",
      pool_consent: false,
    });
    expect(candidate?.["email"] ?? null).toBeNull();
    const [app] = await h.all("JobApplication");
    expect([app?.["answers"] ?? null, app?.["skills"] ?? null]).toEqual([null, null]);
    expect(h.operations.at(-1)).toBe("consent_withdrawal");
    expect(h.withdrawn).toEqual(["anonymised"]);
  });

  it("honours a link signed under a retired pepper version", async () => {
    const h = await harness();
    const id = await pooled(h);
    const old = signConsentWithdrawalToken(
      { version: 1, pepper: RING.retired.get(1)!, retired: new Map() },
      TENANT,
      id,
    );
    expect(old.startsWith("1.")).toBe(true);
    await withdraw(h, { candidateId: id, token: old });
    expect((await h.all("Candidate"))[0]?.["pool_status"]).toBe("anonymised");
  });

  it("answers the same 202 for a forged link, another candidate's link, an unknown company and a repeat, changing nothing", async () => {
    const h = await harness();
    const id = await pooled(h);
    const valid = signConsentWithdrawalToken(RING, TENANT, id);
    const forged = `${valid.slice(0, -2)}AA`;
    const answers = [
      await withdraw(h, { candidateId: id, token: forged }),
      await withdraw(h, {
        candidateId: id,
        token: signConsentWithdrawalToken(RING, TENANT, "rec_other"),
      }),
      await withdraw(h, {
        candidateId: id,
        token: signConsentWithdrawalToken(RING, "00000000-0000-4000-8000-0000000000b2", id),
      }),
      await withdraw(h, { candidateId: id, token: valid }, "nobody"),
      await withdraw(h, {
        candidateId: "rec_nobody",
        token: signConsentWithdrawalToken(RING, TENANT, "rec_nobody"),
      }),
    ];
    for (const a of answers) expect(a).toEqual(answers[0]);
    expect(answers[0]).toMatchObject({ status: 202, json: { status: "received" } });
    expect((await h.all("Candidate"))[0]?.["pool_status"]).toBe("pooled");
    await withdraw(h, { candidateId: id, token: valid });
    expect(await withdraw(h, { candidateId: id, token: valid })).toEqual(answers[0]);
    expect(h.withdrawn).toEqual(["anonymised"]);
  });

  it("is heard although the careers page is unpublished", async () => {
    const h = await harness({ published: false });
    const created = await h.store.create(TENANT, "Candidate", {
      given_name: "Omar",
      family_name: "Haddad",
      email: "omar@example.com",
      pool_status: "active",
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
    });
    const id = String(created["id"]);
    expect(
      await withdraw(h, { candidateId: id, token: signConsentWithdrawalToken(RING, TENANT, id) }),
    ).toMatchObject({ status: 202 });
    const [omar] = await h.all("Candidate");
    expect(omar?.["pool_status"]).toBe("anonymised");
    expect(omar?.["email"] ?? null).toBeNull();
  });

  it("answers 503 to a valid link for a workspace that cannot be written, and nothing changes", async () => {
    const h = await harness({ active: false });
    const res = await withdraw(h, {
      candidateId: "rec_1",
      token: signConsentWithdrawalToken(RING, TENANT, "rec_1"),
    });
    expect(res).toMatchObject({ status: 503, json: { error: "careers_unavailable" } });
    // A forged link to the same workspace is still the 202 everybody gets.
    expect(
      await withdraw(h, {
        candidateId: "rec_1",
        token: "2.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      }),
    ).toMatchObject({ status: 202 });
  });

  it("answers 503 when this deployment cannot check links, and 400 for a malformed body", async () => {
    const off = await harness({ withdrawal: false });
    expect(await withdraw(off, { candidateId: "rec_1", token: "x" })).toMatchObject({
      status: 503,
      json: { error: "careers_withdrawal_unavailable" },
    });
    const h = await harness();
    expect(await withdraw(h, { candidateId: "rec 1", token: "x" })).toMatchObject({
      status: 400,
      json: { error: "invalid_request" },
    });
    expect(await withdraw(h, { candidateId: "rec_1", token: "x", extra: 1 })).toMatchObject({
      status: 400,
    });
    expect(await h.call("GET", "/v1/public/careers/acme/consent-withdrawals")).toMatchObject({
      status: 405,
    });
  });

  it("withdraws a hired candidate's pool consent and keeps the record of the hire", async () => {
    const h = await harness();
    const created = await h.store.create(TENANT, "Candidate", {
      given_name: "Hana",
      family_name: "Ali",
      email: "hana@example.com",
      pool_status: "hired",
      pool_consent: true,
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
    });
    const id = String(created["id"]);
    expect(
      await withdraw(h, { candidateId: id, token: signConsentWithdrawalToken(RING, TENANT, id) }),
    ).toMatchObject({ status: 202 });
    expect((await h.all("Candidate"))[0]).toMatchObject({
      pool_status: "hired",
      pool_consent: false,
      email: "hana@example.com",
    });
    expect(h.withdrawn).toEqual(["pool_consent_withdrawn"]);
  });
});

describe("cvStorageFromFileService", () => {
  it("requests the upload as the intake, PUTs the bytes, then completes it", async () => {
    const calls: string[] = [];
    const storage = cvStorageFromFileService(
      {
        limits: {
          maxBytes: 10 * 1024 * 1024,
          contentTypes: new Set(["application/pdf", "image/png"]),
        },
        requestUpload: async (input) => {
          calls.push(
            `request ${input.entity}.${input.field} ${input.actor.principalId ?? ""} ${input.sizeBytes.toString()}`,
          );
          return {
            ok: true,
            file: { id: "f1" },
            upload: {
              url: "https://store.example/put",
              headers: { "content-type": "application/pdf" },
            },
          };
        },
        completeUpload: async (_t, file) => {
          calls.push(`complete ${file.id}`);
          return { ok: true, file };
        },
      },
      async (url, init) => {
        calls.push(`${init.method} ${url} ${init.body.byteLength.toString()}`);
        return { ok: true, status: 200 };
      },
    );
    expect(storage.maxBytes).toBe(2 * 1024 * 1024);
    expect([...storage.contentTypes]).toEqual(["application/pdf"]);
    expect(
      await storage.store({
        tenantId: TENANT,
        filename: "cv.pdf",
        contentType: "application/pdf",
        bytes: new Uint8Array(3),
        intakeId: "i1",
      }),
    ).toEqual({ fileId: "f1" });
    expect(calls).toEqual([
      `request JobApplication.cv_file ${CAREERS_INTAKE_UPLOADER_ID} 3`,
      "PUT https://store.example/put 3",
      "complete f1",
    ]);
  });

  it("answers refused when the object store refuses the PUT", async () => {
    const storage = cvStorageFromFileService(
      {
        limits: { maxBytes: 1024, contentTypes: new Set(["application/pdf"]) },
        requestUpload: async () => ({
          ok: true,
          file: { id: "f1" },
          upload: { url: "https://s/put", headers: {} },
        }),
        completeUpload: async (_t, file) => ({ ok: true, file }),
      },
      async () => ({ ok: false, status: 403 }),
    );
    expect(
      await storage.store({
        tenantId: TENANT,
        filename: "a.pdf",
        contentType: "application/pdf",
        bytes: new Uint8Array(1),
        intakeId: "i",
      }),
    ).toEqual({
      refused: "object_store_403",
    });
  });
});
