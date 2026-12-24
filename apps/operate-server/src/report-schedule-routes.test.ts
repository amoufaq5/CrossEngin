import { InMemoryEntityStore } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import type { DispatchInput } from "./notification-store.js";
import { parseApiKeySpec } from "./principals.js";
import { InMemorySavedReportStore } from "./report-builder-store.js";
import type {
  PersonStanding,
  ReportPeoplePort,
  ReportRunAuditEvent,
} from "./report-schedule-runner.js";
import { InMemoryReportScheduleStore } from "./report-schedule-store.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ADMIN = "00000000-0000-4000-8000-0000000000c1";
const ADMIN2 = "00000000-0000-4000-8000-0000000000c2";
const VIEWER = "00000000-0000-4000-8000-0000000000c4";
const HR = "00000000-0000-4000-8000-0000000000c5";
const NOW = new Date("2026-12-23T10:00:00.000Z");

async function harness() {
  const manifest = await loadBuiltinPack("erp-core");
  const store = new InMemoryEntityStore();
  const reports = new InMemorySavedReportStore(() => NOW);
  const schedules = new InMemoryReportScheduleStore(() => NOW);
  const notices: DispatchInput[] = [];
  const audit: ReportRunAuditEvent[] = [];
  // Each person's membership as the database would answer it now; a test changes it to take a role away.
  const standings = new Map<string, PersonStanding>([
    [ADMIN, { kind: "active", primaryRole: "erp_admin", secondaryRoles: [], locale: null }],
    [ADMIN2, { kind: "active", primaryRole: "erp_admin", secondaryRoles: [], locale: "ar" }],
    [VIEWER, { kind: "active", primaryRole: "erp_viewer", secondaryRoles: [], locale: null }],
    [HR, { kind: "active", primaryRole: "hr_manager", secondaryRoles: [], locale: null }],
  ]);
  const people: ReportPeoplePort = {
    standing: (_t, id) => Promise.resolve(standings.get(id) ?? { kind: "not_member" }),
    activeMembers: () =>
      Promise.resolve(
        [...standings.entries()]
          .filter(([, s]) => s.kind === "active")
          .map(([userId, s]) => ({
            userId,
            displayName: null,
            email: `${userId.slice(-2)}@corp.example`,
            primaryRole: s.kind === "active" ? s.primaryRole : "",
            secondaryRoles: [],
          })),
      ),
  };
  let ids = 0;
  const run = {
    reports,
    schedules,
    people,
    notices: { record: (d: DispatchInput) => (notices.push(d), Promise.resolve(true)) },
    audit: (e: ReportRunAuditEvent) => (audit.push(e), Promise.resolve()),
    retentionDays: 30,
    defaultLocale: "en",
    now: () => NOW,
    newId: () => `dddddddd-0000-4000-8000-${(++ids).toString().padStart(12, "0")}`,
  };
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    reportBuilder: {
      store: reports,
      schedules: { reports, schedules, people, run, schedulerRunning: true },
    },
    apiKeys: [
      parseApiKeySpec(`key-admin:erp_admin:${TENANT}:${ADMIN}`),
      parseApiKeySpec(`key-admin2:erp_admin:${TENANT}:${ADMIN2}`),
      parseApiKeySpec(`key-admin2-low:erp_viewer:${TENANT}:${ADMIN2}`),
      parseApiKeySpec(`key-viewer:erp_viewer:${TENANT}:${VIEWER}`),
      parseApiKeySpec(`key-hr:hr_manager:${TENANT}:${HR}`),
      parseApiKeySpec(`key-service:erp_admin:${TENANT}`),
    ],
    now: () => NOW,
  });
  await store.create(TENANT, "Employee", {
    employee_number: "E-1",
    given_name: "Ada",
    family_name: "Lovelace",
    work_email: "ada@corp.example",
    status: "active",
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
  });
  return { server: httpServer, reports, schedules, notices, audit, standings };
}

async function send(
  server: OperateHttpServer,
  method: string,
  url: string,
  key: string,
  body?: unknown,
) {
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
  const res = await server.dispatch(
    raw,
    body === undefined ? null : new TextEncoder().encode(JSON.stringify(body)),
  );
  const text = res.body === null ? "" : new TextDecoder().decode(res.body);
  const contentType = String(res.headers["content-type"] ?? "");
  return {
    status: res.status,
    text,
    json:
      text.length > 0 && contentType.includes("json")
        ? (JSON.parse(text) as Record<string, unknown>)
        : {},
  };
}

const EMPLOYEES = {
  entity: "Employee",
  columns: [{ field: "given_name" }, { field: "work_email" }],
  filters: [],
  groupBy: [],
  aggregates: [],
  sort: [],
  limit: 10,
};

const DAILY = { frequency: "daily", localTime: "08:00", timeZone: "Asia/Dubai" };

async function savedEmployeeReport(server: OperateHttpServer): Promise<string> {
  const saved = await send(server, "POST", "/v1/report-builder/reports", "key-admin", {
    name: "Staff",
    sharing: "entity_readers",
    definition: EMPLOYEES,
  });
  expect(saved.status).toBe(201);
  return String(saved.json["id"]);
}

describe("scheduling a saved report", () => {
  it("lets the owner schedule it for people who can already see it, and refuses anyone else", async () => {
    const { server, audit } = await harness();
    const id = await savedEmployeeReport(server);
    const candidates = await send(
      server,
      "GET",
      `/v1/report-builder/reports/${id}/schedule/candidates`,
      "key-admin",
    );
    expect(candidates.status).toBe(200);
    const ids = (candidates.json["data"] as { userId: string }[]).map((c) => c.userId).sort();
    // HR managers may list employees in erp-core, and the owner is never a candidate.
    expect(ids).not.toContain(ADMIN);
    expect(ids).toContain(VIEWER);

    const saved = await send(
      server,
      "PUT",
      `/v1/report-builder/reports/${id}/schedule`,
      "key-admin",
      {
        rule: DAILY,
        recipients: [VIEWER, ADMIN2],
        enabled: true,
      },
    );
    expect(saved.status).toBe(200);
    // 08:00 in Dubai is 04:00 UTC; it is 10:00 UTC now, so the next slot is tomorrow's.
    expect(saved.json["nextRunAt"]).toBe("2026-12-24T04:00:00.000Z");
    expect(saved.json["schedulerRunning"]).toBe(true);
    expect(audit.map((a) => a.operation)).toEqual(["report.schedule_changed"]);

    const stale = await send(
      server,
      "PUT",
      `/v1/report-builder/reports/${id}/schedule`,
      "key-admin",
      {
        rule: DAILY,
        recipients: [],
        enabled: true,
      },
    );
    expect(stale.status).toBe(409);
    expect(stale.json["error"]).toBe("report_schedule_version_conflict");

    const stranger = await send(
      server,
      "PUT",
      `/v1/report-builder/reports/${id}/schedule`,
      "key-admin",
      {
        rule: DAILY,
        recipients: ["00000000-0000-4000-8000-0000000000ff"],
        enabled: true,
        expectedVersion: 1,
      },
    );
    expect(stranger.status).toBe(400);
    expect(stranger.json["error"]).toBe("report_schedule_recipient_ineligible");
  });

  it("keeps the schedule to its owner", async () => {
    const { server } = await harness();
    const id = await savedEmployeeReport(server);
    const other = await send(
      server,
      "PUT",
      `/v1/report-builder/reports/${id}/schedule`,
      "key-viewer",
      {
        rule: DAILY,
        recipients: [],
        enabled: true,
      },
    );
    expect(other.status).toBe(403);
    expect(other.json["error"]).toBe("report_not_owner");
    expect(
      (await send(server, "GET", `/v1/report-builder/reports/${id}/schedule`, "key-admin")).json[
        "error"
      ],
    ).toBe("report_schedule_not_found");
  });
});

describe("a run started by hand", () => {
  it("gives each recipient their own result, which only they open", async () => {
    const { server, notices } = await harness();
    const id = await savedEmployeeReport(server);
    await send(server, "PUT", `/v1/report-builder/reports/${id}/schedule`, "key-admin", {
      rule: DAILY,
      recipients: [VIEWER],
      enabled: true,
    });
    const ran = await send(
      server,
      "POST",
      `/v1/report-builder/reports/${id}/schedule/run`,
      "key-admin",
    );
    expect(ran.status).toBe(200);
    expect(ran.json).toMatchObject({ kind: "ran", status: "delivered", delivered: 2, skipped: 0 });
    expect(notices).toHaveLength(2);

    const viewerHistory = await send(
      server,
      "GET",
      `/v1/report-builder/reports/${id}/runs`,
      "key-viewer",
    );
    expect(viewerHistory.json["runs"]).toEqual([]);
    const [mine] = viewerHistory.json["deliveries"] as { id: string; columnsWithheld: string[] }[];
    expect(mine?.columnsWithheld).toEqual(["work_email"]);

    const opened = await send(
      server,
      "GET",
      `/v1/report-builder/deliveries/${mine?.id ?? ""}`,
      "key-viewer",
    );
    expect(opened.status).toBe(200);
    expect(String(opened.json["csv"])).toContain("Ada");
    // The viewer may not read work_email, so their own result does not carry it.
    expect(String(opened.json["csv"])).not.toContain("ada@corp.example");

    // Nobody else opens the viewer's delivery, the owner included.
    const byOwner = await send(
      server,
      "GET",
      `/v1/report-builder/deliveries/${mine?.id ?? ""}`,
      "key-admin",
    );
    expect(byOwner.status).toBe(404);
    expect(byOwner.json["error"]).toBe("report_delivery_not_found");

    const ownerHistory = await send(
      server,
      "GET",
      `/v1/report-builder/reports/${id}/runs`,
      "key-admin",
    );
    expect((ownerHistory.json["runs"] as unknown[]).length).toBe(1);
    const [ownDelivery] = ownerHistory.json["deliveries"] as { id: string }[];
    const csv = await send(
      server,
      "GET",
      `/v1/report-builder/deliveries/${ownDelivery?.id ?? ""}/csv`,
      "key-admin",
    );
    expect(csv.status).toBe(200);
    expect(csv.text).toContain("ada@corp.example");
  });

  it("refuses a delivery whose recipient has since lost a column it shows", async () => {
    const { server } = await harness();
    const id = await savedEmployeeReport(server);
    await send(server, "PUT", `/v1/report-builder/reports/${id}/schedule`, "key-admin", {
      rule: DAILY,
      recipients: [ADMIN2],
      enabled: true,
    });
    await send(server, "POST", `/v1/report-builder/reports/${id}/schedule/run`, "key-admin");
    const history = await send(
      server,
      "GET",
      `/v1/report-builder/reports/${id}/runs`,
      "key-admin2",
    );
    const [delivery] = history.json["deliveries"] as {
      id: string;
      columnsShown: string[];
      locale: string;
    }[];
    expect(delivery?.columnsShown).toContain("work_email");
    expect(delivery?.locale).toBe("ar");
    expect(
      (
        await send(
          server,
          "GET",
          `/v1/report-builder/deliveries/${delivery?.id ?? ""}`,
          "key-admin2",
        )
      ).status,
    ).toBe(200);
    // The same person now holds only the viewer's role: the snapshot shows a column they may no longer read.
    const narrowed = await send(
      server,
      "GET",
      `/v1/report-builder/deliveries/${delivery?.id ?? ""}`,
      "key-admin2-low",
    );
    expect(narrowed.status).toBe(403);
    expect(narrowed.json["error"]).toBe("report_delivery_access_narrowed");
  });

  it("is refused, and sends nothing, once the owner has lost their membership", async () => {
    const { server, notices, standings } = await harness();
    const id = await savedEmployeeReport(server);
    await send(server, "PUT", `/v1/report-builder/reports/${id}/schedule`, "key-admin", {
      rule: DAILY,
      recipients: [VIEWER],
      enabled: true,
    });
    standings.set(ADMIN, { kind: "not_member" });
    const ran = await send(
      server,
      "POST",
      `/v1/report-builder/reports/${id}/schedule/run`,
      "key-admin",
    );
    expect(ran.json).toMatchObject({
      status: "refused",
      code: "report_owner_not_member",
      delivered: 0,
    });
    expect(notices.map((n) => n.templateId)).toEqual(["automation.report_run_refused"]);
  });

  it("is refused to a credential naming nobody", async () => {
    const { server } = await harness();
    const id = await savedEmployeeReport(server);
    const res = await send(
      server,
      "POST",
      `/v1/report-builder/reports/${id}/schedule/run`,
      "key-service",
    );
    // The service key holds the admin's role but names no person, so it is not the report's owner.
    expect(res.status).toBe(403);
    expect(res.json["error"]).toBe("report_not_owner");
  });
});
