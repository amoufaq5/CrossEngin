import { InMemoryEntityStore, InMemorySettingsStore } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import { signConsentWithdrawalToken, verifyConsentWithdrawalToken } from "./careers-consent.js";
import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const HR = "00000000-0000-4000-8000-0000000000c1";
const RECRUITER = "00000000-0000-4000-8000-0000000000c2";
const VIEWER = "00000000-0000-4000-8000-0000000000c3";
const NOW = new Date("2026-12-13T10:00:00.000Z");

const RING = {
  version: 1,
  pepper: "pepper-for-recruiting-route-tests-0123456789",
  retired: new Map<number, string>(),
};

async function harness(careers?: { served: boolean; slug: string | null; signs?: boolean }) {
  const manifest = await loadBuiltinPack("erp-core");
  const store = new InMemoryEntityStore();
  const settings = new InMemorySettingsStore();
  await settings.put(TENANT, { recruiting: { talentPoolMonths: 12 } });
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    settingsStore: settings,
    apiKeys: [
      parseApiKeySpec(`key-hr:hr_manager:${TENANT}:${HR}`),
      parseApiKeySpec(`key-rec:recruiter:${TENANT}:${RECRUITER}`),
      parseApiKeySpec(`key-viewer:erp_viewer:${TENANT}:${VIEWER}`),
    ],
    ...(careers !== undefined
      ? {
          recruitingCareers: {
            served: careers.served,
            resolveSlug: async () => careers.slug,
            withdrawalToken:
              careers.signs === false
                ? null
                : (tenantId: string, candidateId: string) =>
                    signConsentWithdrawalToken(RING, tenantId, candidateId),
          },
        }
      : {}),
    now: () => NOW,
  });
  return { server: httpServer, store };
}

function send(server: OperateHttpServer, method: string, url: string, key: string, body?: unknown) {
  const raw: RawHttpRequest = {
    method,
    url,
    headers: {
      "x-api-key": key,
      host: "api.example.com",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    remoteAddress: "203.0.113.1",
  };
  return server
    .dispatch(raw, body === undefined ? null : new TextEncoder().encode(JSON.stringify(body)))
    .then((res) => ({
      status: res.status,
      json:
        res.body === null || res.body.length === 0
          ? {}
          : (JSON.parse(new TextDecoder().decode(res.body)) as Record<string, unknown>),
    }));
}

/** An open opening with no screening rules, so every application lands in `screening` for a person. */
async function openOpening(server: OperateHttpServer, extra: Record<string, unknown> = {}) {
  const position = await send(server, "POST", "/v1/positions", "key-hr", {
    code: "WH-SUP",
    title: "Warehouse supervisor",
  });
  const created = await send(server, "POST", "/v1/job-openings", "key-rec", {
    title: "Warehouse supervisor",
    employment_type: "full_time",
    ...(position.status === 201 ? { position_id: position.json["id"] } : {}),
    ...extra,
  });
  expect(created.status).toBe(201);
  const id = String(created.json["id"]);
  expect((await send(server, "POST", `/v1/job-openings/${id}/publish`, "key-rec", {})).status).toBe(
    200,
  );
  return { id, positionId: position.status === 201 ? String(position.json["id"]) : null };
}

async function apply(
  server: OperateHttpServer,
  openingId: string,
  candidate: Record<string, unknown> = {},
) {
  const c = await send(server, "POST", "/v1/candidates", "key-rec", {
    given_name: "Mona",
    family_name: "Saleh",
    email: "mona@example.com",
    pool_consent: true,
    ...candidate,
  });
  expect(c.status).toBe(201);
  const a = await send(server, "POST", "/v1/job-applications", "key-rec", {
    opening_id: openingId,
    candidate_id: c.json["id"],
    source: "manual",
    consent_to_process: true,
  });
  expect(a.status).toBe(201);
  return { candidateId: String(c.json["id"]), applicationId: String(a.json["id"]) };
}

describe("overriding the screening", () => {
  it("records the person's decision and why, and moves the application where it sends it", async () => {
    const h = await harness();
    const opening = await openOpening(h.server);
    const { applicationId } = await apply(h.server, opening.id);
    expect(
      (await send(h.server, "GET", `/v1/job-applications/${applicationId}`, "key-rec")).json,
    ).toMatchObject({
      stage: "screening",
      fit_result: "needs_review",
    });

    const fit = await send(
      h.server,
      "POST",
      `/v1/recruiting/applications/${applicationId}/override`,
      "key-rec",
      {
        decision: "fit",
        reason: "strong references from the last site",
      },
    );
    expect(fit.status).toBe(200);
    expect(fit.json).toMatchObject({
      moved: true,
      application: { stage: "shortlisted", override_decision: "fit", fit_result: "needs_review" },
    });
  });

  it("refuses an override the stage cannot take, and a body without a reason", async () => {
    const h = await harness();
    const opening = await openOpening(h.server);
    const { applicationId } = await apply(h.server, opening.id);
    expect(
      await send(
        h.server,
        "POST",
        `/v1/recruiting/applications/${applicationId}/override`,
        "key-rec",
        { decision: "fit" },
      ),
    ).toMatchObject({
      status: 400,
      json: { error: "invalid_request" },
    });
    // A person may still change their mind at the offer: the misfit goes to the pool, not to rejection.
    await send(h.server, "POST", `/v1/job-applications/${applicationId}/shortlist`, "key-rec", {});
    await send(h.server, "POST", `/v1/job-applications/${applicationId}/make_offer`, "key-rec", {});
    const late = await send(
      h.server,
      "POST",
      `/v1/recruiting/applications/${applicationId}/override`,
      "key-rec",
      {
        decision: "not_fit",
        reason: "changed our mind",
      },
    );
    expect(late).toMatchObject({
      status: 200,
      json: { moved: true, application: { stage: "talent_pool" } },
    });
  });
});

describe("the talent pool", () => {
  it("keeps a pooled candidate searchable and lets a recruiter put them forward for another job", async () => {
    const h = await harness();
    const first = await openOpening(h.server);
    const { candidateId, applicationId } = await apply(h.server, first.id, {
      skills: "forklift, reach truck",
    });
    expect(
      (
        await send(
          h.server,
          "POST",
          `/v1/job-applications/${applicationId}/move_to_pool`,
          "key-rec",
          {},
        )
      ).status,
    ).toBe(200);
    expect(
      (await send(h.server, "GET", `/v1/candidates/${candidateId}`, "key-rec")).json,
    ).toMatchObject({
      pool_status: "pooled",
      pool_consent_expires_on: "2027-12-13",
    });
    const search = await send(
      h.server,
      "GET",
      "/v1/candidates?pool_status=pooled&q=forklift",
      "key-rec",
    );
    expect((search.json["data"] as { id: string }[]).map((c) => c.id)).toEqual([candidateId]);

    const second = await openOpening(h.server, { title: "Forklift lead" });
    const moved = await send(h.server, "POST", "/v1/job-applications", "key-rec", {
      opening_id: second.id,
      candidate_id: candidateId,
      source: "talent_pool",
      consent_to_process: true,
    });
    expect(moved.status).toBe(201);
    expect(
      await send(h.server, "POST", "/v1/job-applications", "key-rec", {
        opening_id: second.id,
        candidate_id: candidateId,
        source: "talent_pool",
        consent_to_process: true,
      }),
    ).toMatchObject({ status: 409, json: { error: "recruiting_duplicate_application" } });
  });
});

describe("hiring", () => {
  it("refuses an application that is not at the offer stage", async () => {
    const h = await harness();
    const opening = await openOpening(h.server);
    const { applicationId } = await apply(h.server, opening.id);
    expect(
      await send(h.server, "POST", `/v1/recruiting/applications/${applicationId}/hire`, "key-hr", {
        employeeNumber: "E-100",
        workEmail: "mona@acme.example",
        hireDate: "2027-01-04",
      }),
    ).toMatchObject({ status: 409, json: { error: "recruiting_hire_needs_offer" } });
  });

  it("refuses a recruiter, who may not hire, and leaves nothing written", async () => {
    const h = await harness();
    const opening = await openOpening(h.server);
    const { applicationId } = await apply(h.server, opening.id);
    await send(h.server, "POST", `/v1/job-applications/${applicationId}/shortlist`, "key-rec", {});
    await send(h.server, "POST", `/v1/job-applications/${applicationId}/make_offer`, "key-rec", {});
    const res = await send(
      h.server,
      "POST",
      `/v1/recruiting/applications/${applicationId}/hire`,
      "key-rec",
      {
        employeeNumber: "E-100",
        workEmail: "mona@acme.example",
        hireDate: "2027-01-04",
      },
    );
    expect(res.status).toBe(403);
    expect(
      (await send(h.server, "GET", `/v1/job-applications/${applicationId}`, "key-rec")).json[
        "stage"
      ],
    ).toBe("offer");
    expect(
      (
        await h.store.listPage(TENANT, "Employee", {
          limit: 10,
          cursor: null,
          sort: [],
          filters: [],
        })
      ).records,
    ).toHaveLength(0);
  });

  it("hires an offer: the application is hired, the employee exists, and the two are linked", async () => {
    const h = await harness();
    const opening = await openOpening(h.server);
    const { applicationId, candidateId } = await apply(h.server, opening.id, {
      phone: "+971 50 123 4567",
    });
    await send(h.server, "POST", `/v1/job-applications/${applicationId}/shortlist`, "key-rec", {});
    await send(h.server, "POST", `/v1/job-applications/${applicationId}/make_offer`, "key-rec", {});
    const res = await send(
      h.server,
      "POST",
      `/v1/recruiting/applications/${applicationId}/hire`,
      "key-hr",
      {
        employeeNumber: "E-100",
        workEmail: "mona@acme.example",
        hireDate: "2027-01-04",
      },
    );
    expect(res.status).toBe(201);
    const employeeId = String(res.json["employeeId"]);
    const employee = (await send(h.server, "GET", `/v1/employees/${employeeId}`, "key-hr")).json;
    expect(employee).toMatchObject({
      given_name: "Mona",
      family_name: "Saleh",
      personal_email: "mona@example.com",
      work_email: "mona@acme.example",
      employment_type: "full_time",
    });
    if (opening.positionId !== null) expect(employee["position_id"]).toBe(opening.positionId);
    expect(
      (await send(h.server, "GET", `/v1/job-applications/${applicationId}`, "key-hr")).json,
    ).toMatchObject({
      stage: "hired",
      employee_id: employeeId,
    });
    expect(
      (await send(h.server, "GET", `/v1/candidates/${candidateId}`, "key-hr")).json["pool_status"],
    ).toBe("hired");
    // A hire is final: no override moves it.
    expect(
      await send(
        h.server,
        "POST",
        `/v1/recruiting/applications/${applicationId}/override`,
        "key-hr",
        {
          decision: "not_fit",
          reason: "second thoughts",
        },
      ),
    ).toMatchObject({ status: 409, json: { error: "recruiting_override_not_possible" } });
  });
});

describe("the careers link", () => {
  it("answers the workspace's path, and whether the deployment serves the page", async () => {
    const h = await harness({ served: true, slug: "acme" });
    expect(await send(h.server, "GET", "/v1/recruiting/careers", "key-rec")).toMatchObject({
      status: 200,
      json: { served: true, slug: "acme", path: "/careers/acme" },
    });
    const off = await harness();
    expect((await send(off.server, "GET", "/v1/recruiting/careers", "key-rec")).json).toMatchObject(
      { served: false, slug: null },
    );
  });
});

describe("a candidate's withdrawal link (ADR-0570)", () => {
  async function candidate(h: Awaited<ReturnType<typeof harness>>): Promise<string> {
    const c = await send(h.server, "POST", "/v1/candidates", "key-rec", {
      given_name: "Mona",
      family_name: "Saleh",
      email: "m@example.com",
    });
    expect(c.status).toBe(201);
    return String(c.json["id"]);
  }

  it("answers a signed path the public route will honour, to who may read the candidate", async () => {
    const h = await harness({ served: true, slug: "acme" });
    const id = await candidate(h);
    const res = await send(
      h.server,
      "GET",
      `/v1/recruiting/candidates/${id}/withdrawal-link`,
      "key-rec",
    );
    expect(res).toMatchObject({ status: 200, json: { unavailable: null } });
    const path = String(res.json["path"]);
    expect(path.startsWith(`/careers/acme/withdraw#c=${id}&t=`)).toBe(true);
    const token = decodeURIComponent(path.split("&t=")[1] ?? "");
    expect(verifyConsentWithdrawalToken(RING, TENANT, id, token)).toBe(true);
    // A viewer may not read candidates, so no link.
    expect(
      (await send(h.server, "GET", `/v1/recruiting/candidates/${id}/withdrawal-link`, "key-viewer"))
        .status,
    ).toBe(403);
  });

  it("says why there is no link, rather than giving one that cannot work", async () => {
    const off = await harness({ served: false, slug: "acme" });
    const a = await candidate(off);
    expect(
      (await send(off.server, "GET", `/v1/recruiting/candidates/${a}/withdrawal-link`, "key-rec"))
        .json,
    ).toEqual({
      path: null,
      unavailable: "careers_not_served",
    });
    const unsigned = await harness({ served: true, slug: "acme", signs: false });
    const b = await candidate(unsigned);
    expect(
      (
        await send(
          unsigned.server,
          "GET",
          `/v1/recruiting/candidates/${b}/withdrawal-link`,
          "key-rec",
        )
      ).json["unavailable"],
    ).toBe("links_not_signed");
    const noSlug = await harness({ served: true, slug: null });
    const c = await candidate(noSlug);
    expect(
      (
        await send(
          noSlug.server,
          "GET",
          `/v1/recruiting/candidates/${c}/withdrawal-link`,
          "key-rec",
        )
      ).json["unavailable"],
    ).toBe("workspace_has_no_slug");
    const done = await harness({ served: true, slug: "acme" });
    const d = await candidate(done);
    expect(
      (await send(done.server, "POST", `/v1/candidates/${d}/anonymise`, "key-rec", {})).status,
    ).toBe(200);
    expect(
      (await send(done.server, "GET", `/v1/recruiting/candidates/${d}/withdrawal-link`, "key-rec"))
        .json["unavailable"],
    ).toBe("candidate_anonymised");
  });
});
