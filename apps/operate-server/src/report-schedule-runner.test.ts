import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Manifest } from "@crossengin/kernel/manifest";
import { describe, expect, it } from "vitest";

import { AUTOMATION_NOTICE_TEMPLATES } from "./automation-notices.js";
import type { ReportDefinition } from "./report-builder-model.js";
import type {
  ReportBuilderRunner,
  ReportDeliveryRun,
  ReportShownNow,
} from "./report-builder-routes.js";
import { InMemorySavedReportStore, type SavedReport } from "./report-builder-store.js";
import type { DispatchInput } from "./notification-store.js";
import { REPORT_DELIVERY_MAX_BYTES, type ReportScheduleRule } from "./report-schedule-model.js";
import {
  ReportPeopleDirectory,
  ReportScheduleScheduler,
  runSavedReport,
  type PersonStanding,
  type ReportPeoplePort,
  type ReportRunAuditEvent,
  type ReportScheduleRunnerDeps,
} from "./report-schedule-runner.js";
import { InMemoryReportScheduleStore } from "./report-schedule-store.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const OWNER = "aaaaaaaa-0000-4000-8000-000000000001";
const ANA = "aaaaaaaa-0000-4000-8000-000000000002";
const BEN = "aaaaaaaa-0000-4000-8000-000000000003";
const NOW = new Date("2026-12-23T08:00:30Z");

const DEFINITION: ReportDefinition = {
  entity: "Invoice",
  columns: [{ field: "invoice_number" }, { field: "total" }],
  filters: [],
  groupBy: [],
  aggregates: [],
  sort: [],
  limit: 100,
};

function people(map: Record<string, PersonStanding>): ReportPeoplePort {
  return {
    standing: (_t, id) => Promise.resolve(map[id] ?? { kind: "not_member" }),
    activeMembers: () => Promise.resolve([]),
  };
}

const active = (primaryRole: string): PersonStanding => ({
  kind: "active",
  primaryRole,
  secondaryRoles: [],
  locale: null,
});

/** A runner that answers as the principal's role says: a role per person, and what that role may see. */
function fakeRunner(opts: {
  readonly viewers?: ReadonlySet<string>;
  readonly refuse?: Readonly<Record<string, { code: string; detail: string }>>;
  readonly csvFor?: (role: string) => string;
}): ReportBuilderRunner & { readonly calls: string[] } {
  const calls: string[] = [];
  const roleOf = (p: ResolvedPrincipal): string => p.grantedScopes[0] ?? "none";
  return {
    calls,
    manifest: {} as Manifest,
    canView: (p) => opts.viewers === undefined || opts.viewers.has(roleOf(p)),
    runForDelivery: (p): Promise<ReportDeliveryRun> => {
      const role = roleOf(p);
      calls.push(`${p.principalId}:${role}`);
      const refused = opts.refuse?.[role];
      if (refused !== undefined)
        return Promise.resolve({ kind: "refused", status: 403, ...refused });
      return Promise.resolve({
        kind: "ran",
        csv: opts.csvFor?.(role) ?? `"Number","Total"\r\n"INV-1","10.00"\r\n`,
        rowsTotal: 1,
        truncated: false,
        shownKeys: role === "viewer" ? ["invoice_number"] : ["invoice_number", "total"],
        withheldKeys: role === "viewer" ? ["total"] : [],
      });
    },
    shownNow: (): ReportShownNow => ({ kind: "shown", keys: new Set(["invoice_number", "total"]) }),
    declaredShownNow: (): ReportShownNow => ({ kind: "refused", code: "report_not_found" }),
    rolesOf: (p) => new Set(p.grantedScopes),
    declaredSchedules: () => [],
    runDeclaredForDelivery: async () => ({ kind: "unavailable", detail: "not exercised here" }),
    declaredDeliveryCsv: () => null,
  };
}

async function setup(
  overrides: Partial<ReportScheduleRunnerDeps> & { runner?: ReportBuilderRunner } = {},
) {
  const reports = new InMemorySavedReportStore(() => NOW);
  const schedules = new InMemoryReportScheduleStore(() => NOW);
  const report: SavedReport = await reports.create(TENANT, OWNER, {
    name: "Open invoices",
    description: null,
    sharing: "entity_readers",
    sharedRoles: [],
    definition: DEFINITION,
  });
  const notices: DispatchInput[] = [];
  const audit: ReportRunAuditEvent[] = [];
  let ids = 0;
  const runner = overrides.runner ?? fakeRunner({});
  const deps: ReportScheduleRunnerDeps = {
    reports,
    schedules,
    people: people({
      [OWNER]: active("accountant"),
      [ANA]: active("accountant"),
      [BEN]: active("viewer"),
    }),
    runnerFor: () => Promise.resolve({ kind: "runner", runner }),
    notices: { record: (d) => (notices.push(d), Promise.resolve(true)) },
    audit: (e) => (audit.push(e), Promise.resolve()),
    retentionDays: 30,
    defaultLocale: "en",
    now: () => NOW,
    newId: () => `bbbbbbbb-0000-4000-8000-${(++ids).toString().padStart(12, "0")}`,
    ...overrides,
  };
  return { deps, reports, schedules, report, notices, audit, runner };
}

const run = (deps: ReportScheduleRunnerDeps, reportId: string, recipients: readonly string[]) =>
  runSavedReport(deps, {
    tenantId: TENANT,
    reportId,
    trigger: "schedule",
    scheduledFor: NOW.toISOString(),
    requestedBy: null,
    recipients,
  });

describe("a scheduled run", () => {
  it("runs as the owner, then gives each recipient a result computed under their own roles", async () => {
    const runner = fakeRunner({ csvFor: (role) => `role ${role}` });
    const { deps, schedules, report, notices, audit } = await setup({ runner });
    const outcome = await run(deps, report.id, [ANA, BEN]);
    expect(outcome).toMatchObject({ kind: "ran", status: "delivered", delivered: 3, skipped: 0 });
    // The owner first, then each recipient under their own role.
    expect(runner.calls).toEqual([`${OWNER}:accountant`, `${ANA}:accountant`, `${BEN}:viewer`]);
    const rows = [...schedules.deliveryRows.values()];
    expect(rows.find((d) => d.recipientId === BEN)).toMatchObject({
      csvBody: "role viewer",
      columnsShown: ["invoice_number"],
      columnsWithheld: ["total"],
    });
    expect(notices.map((n) => n.templateId)).toEqual(
      Array(3).fill(AUTOMATION_NOTICE_TEMPLATES.reportDelivered),
    );
    expect(notices.map((n) => (n.audienceJson as { userId: string }).userId).sort()).toEqual(
      [OWNER, ANA, BEN].sort(),
    );
    expect(audit.map((a) => a.operation)).toEqual(["report.run_started", "report.run_finished"]);
    expect(audit[0]?.personId).toBeNull();
  });

  it("is refused, tells only the owner, and sends nothing when the owner is no longer a member", async () => {
    const { deps, schedules, report, notices } = await setup({
      people: people({ [ANA]: active("accountant") }),
    });
    const outcome = await run(deps, report.id, [ANA]);
    expect(outcome).toMatchObject({
      kind: "ran",
      status: "refused",
      code: "report_owner_not_member",
      delivered: 0,
    });
    expect(schedules.deliveryRows.size).toBe(0);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      templateId: AUTOMATION_NOTICE_TEMPLATES.reportRunRefused,
      audienceJson: { userId: OWNER },
    });
    expect([...schedules.runRows.values()][0]).toMatchObject({
      status: "refused",
      refusalCode: "report_owner_not_member",
    });
  });

  it("reads the owner's roles at the moment it runs: a lost grant refuses the run", async () => {
    const runner = fakeRunner({
      refuse: {
        clerk: { code: "report_entity_not_listable", detail: "your roles may not list Invoice" },
      },
    });
    const { deps, report, notices, schedules } = await setup({
      runner,
      people: people({ [OWNER]: active("clerk"), [ANA]: active("accountant") }),
    });
    const outcome = await run(deps, report.id, [ANA]);
    expect(outcome).toMatchObject({ status: "refused", code: "report_entity_not_listable" });
    expect(runner.calls).toEqual([`${OWNER}:clerk`]);
    expect(schedules.deliveryRows.size).toBe(0);
    expect(notices.map((n) => n.correlationId)).toEqual([
      expect.stringMatching(/:report_entity_not_listable$/),
    ]);
  });

  it("refuses a suspended owner by name", async () => {
    const { deps, report } = await setup({
      people: people({ [OWNER]: { kind: "user_not_active" } }),
    });
    expect(await run(deps, report.id, [])).toMatchObject({
      status: "refused",
      code: "report_owner_not_active",
    });
  });

  it("skips a recipient who may no longer see the report, and tells them nothing", async () => {
    const runner = fakeRunner({ viewers: new Set(["accountant"]) });
    const { deps, report, schedules, notices } = await setup({ runner });
    const outcome = await run(deps, report.id, [ANA, BEN, "aaaaaaaa-0000-4000-8000-00000000ffff"]);
    expect(outcome).toMatchObject({ status: "delivered", delivered: 2, skipped: 2 });
    const byRecipient = new Map(
      [...schedules.deliveryRows.values()].map((d) => [d.recipientId, d]),
    );
    expect(byRecipient.get(BEN)).toMatchObject({
      status: "skipped",
      skipReason: "recipient_cannot_view",
      csvBody: null,
    });
    expect(byRecipient.get("aaaaaaaa-0000-4000-8000-00000000ffff")).toMatchObject({
      skipReason: "recipient_not_active",
    });
    expect(notices).toHaveLength(2);
  });

  it("keeps no body for a result larger than a delivery keeps, and says so", async () => {
    const runner = fakeRunner({ csvFor: () => "x".repeat(REPORT_DELIVERY_MAX_BYTES + 1) });
    const { deps, report, schedules, notices } = await setup({ runner });
    await run(deps, report.id, []);
    expect([...schedules.deliveryRows.values()][0]).toMatchObject({
      status: "too_large",
      csvBody: null,
    });
    expect(notices[0]?.correlationId).toMatch(/:too_large$/);
  });

  it("does not start a second run of a report that is running", async () => {
    const { deps, report, schedules } = await setup();
    await schedules.beginRun(TENANT, {
      id: "cccccccc-0000-4000-8000-000000000001",
      reportId: report.id,
      trigger: "manual",
      scheduledFor: NOW.toISOString(),
      ownerId: OWNER,
      requestedBy: OWNER,
    });
    expect(await run(deps, report.id, [])).toEqual({ kind: "already_running" });
  });

  it("does not run when its start cannot be recorded in the audit trail", async () => {
    const { deps, report, schedules } = await setup({
      audit: () => Promise.reject(new Error("audit down")),
    });
    expect(await run(deps, report.id, [])).toEqual({ kind: "audit_unavailable" });
    expect([...schedules.runRows.values()][0]).toMatchObject({
      status: "failed",
      refusalCode: "report_run_failed",
    });
    expect(schedules.deliveryRows.size).toBe(0);
  });

  it("records a failed run when the tenant's gateway cannot be served, and tells the owner", async () => {
    const { deps, report, notices } = await setup({
      runnerFor: () =>
        Promise.resolve({ kind: "unavailable", reason: "the manifest cannot be served" }),
    });
    expect(await run(deps, report.id, [])).toMatchObject({
      status: "failed",
      code: "report_gateway_unavailable",
    });
    expect(notices[0]?.templateId).toBe(AUTOMATION_NOTICE_TEMPLATES.reportRunRefused);
  });
});

describe("the scheduler", () => {
  const RULE: ReportScheduleRule = { frequency: "daily", localTime: "08:00", timeZone: "UTC" };

  it("claims a due slot once across replicas and moves the schedule to its next slot", async () => {
    const { deps, schedules, report } = await setup();
    await schedules.put(
      TENANT,
      report.id,
      OWNER,
      { rule: RULE, recipients: [ANA], enabled: true, nextRunAt: "2026-12-23T08:00:00.000Z" },
      null,
    );
    const tenants = { activeTenantIds: () => Promise.resolve([TENANT]) };
    const errors: unknown[] = [];
    const a = new ReportScheduleScheduler({ deps, tenants, onError: (e) => errors.push(e) });
    const b = new ReportScheduleScheduler({ deps, tenants, onError: (e) => errors.push(e) });
    await Promise.all([a.tick(), b.tick()]);
    expect(errors).toEqual([]);
    expect([...schedules.runRows.values()]).toHaveLength(1);
    const after = await schedules.get(TENANT, report.id);
    expect(after?.nextRunAt).toBe("2026-12-24T08:00:00.000Z");
    expect(after?.lastRunAt).toBe(NOW.toISOString());
  });

  it("leaves a schedule that is not yet due alone", async () => {
    const { deps, schedules, report } = await setup();
    await schedules.put(
      TENANT,
      report.id,
      OWNER,
      { rule: RULE, recipients: [], enabled: true, nextRunAt: "2026-12-24T08:00:00.000Z" },
      null,
    );
    await new ReportScheduleScheduler({
      deps,
      tenants: { activeTenantIds: () => Promise.resolve([TENANT]) },
      onError: () => undefined,
    }).tick();
    expect(schedules.runRows.size).toBe(0);
  });
});

describe("the people directory", () => {
  const source = {
    getByEmail: (email: string) =>
      Promise.resolve(
        email === "o@x.test" ? { id: OWNER } : email === "bad@x.test" ? { id: "not-an-id" } : null,
      ),
    getById: (id: string) =>
      Promise.resolve(
        id === OWNER
          ? { id, email: "o@x.test", displayName: "Owner", status: "active" }
          : id === ANA
            ? { id, email: "a@x.test", displayName: null, status: "suspended" }
            : null,
      ),
    membershipFor: (_t: string, id: string) =>
      Promise.resolve(
        id === OWNER
          ? { status: "active", primaryRole: "accountant", secondaryRoles: ["viewer"] }
          : null,
      ),
    membershipsForTenant: () =>
      Promise.resolve({
        data: [
          { userId: OWNER, primaryRole: "accountant", secondaryRoles: [] },
          { userId: ANA, primaryRole: "accountant", secondaryRoles: [] },
        ],
        nextCursor: null,
      }),
    preferredLocaleOf: () => Promise.resolve("ar"),
  };

  it("reads a person's status, membership, roles and language each time", async () => {
    const dir = new ReportPeopleDirectory(source);
    expect(await dir.standing(TENANT, OWNER)).toEqual({
      kind: "active",
      primaryRole: "accountant",
      secondaryRoles: ["viewer"],
      locale: "ar",
    });
    expect(await dir.standing(TENANT, ANA)).toEqual({ kind: "user_not_active" });
    expect(await dir.standing(TENANT, BEN)).toEqual({ kind: "not_member" });
    expect(await dir.standing(TENANT, "not-an-id")).toEqual({ kind: "not_member" });
  });

  it("finds a person by their address alone, and nobody for an address nobody holds", async () => {
    const dir = new ReportPeopleDirectory(source);
    expect(await dir.userIdByEmail("o@x.test")).toBe(OWNER);
    expect(await dir.userIdByEmail("nobody@x.test")).toBeNull();
    expect(await dir.userIdByEmail("bad@x.test")).toBeNull();
  });

  it("lists only active people", async () => {
    const members = await new ReportPeopleDirectory(source).activeMembers(TENANT, 10);
    expect(members.map((m) => m.userId)).toEqual([OWNER]);
  });
});
