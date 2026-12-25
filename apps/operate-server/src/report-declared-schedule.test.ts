import { ManifestSchema } from "@crossengin/kernel/manifest";
import { InMemoryEntityStore } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import {
  AUTOMATION_NOTICE_TEMPLATES,
  automationNoticeContent,
  buildDeclaredReportReadyDispatch,
} from "./automation-notices.js";
import { loadBuiltinPack } from "./manifest-source.js";
import type { DispatchInput } from "./notification-store.js";
import { parseApiKeySpec } from "./principals.js";
import { InMemorySavedReportStore } from "./report-builder-store.js";
import { DeclaredReportScheduleRunner } from "./report-declared-schedule.js";
import type { PersonStanding, ReportPeoplePort } from "./report-schedule-runner.js";
import { buildOperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ACCOUNTANT = "00000000-0000-4000-8000-0000000000c3";
const HR = "00000000-0000-4000-8000-0000000000c5";
const LEAVER = "00000000-0000-4000-8000-0000000000c6";
// Monday 21 December 2026, 06:00 in Dubai is 02:00 UTC; the tick runs at 02:10 UTC.
const SLOT = new Date("2026-12-21T02:00:00.000Z");
const TICK = new Date("2026-12-21T02:10:00.000Z");

async function harness(opts: { readonly suppressIfEmpty?: boolean; readonly state?: string } = {}) {
  const core = await loadBuiltinPack("erp-core");
  const manifest = ManifestSchema.parse({
    ...core,
    reports: {
      openInvoices: {
        kind: "kpi",
        entity: "Invoice",
        filters: [{ field: "state", operator: "eq", value: opts.state ?? "sent" }],
        measure: { name: "open", kind: "count" },
        schedule: {
          cron: "0 6 * * 1",
          timezone: "Asia/Dubai",
          suppressIfEmpty: opts.suppressIfEmpty ?? false,
          deliverTo: [
            {
              kind: "email",
              recipients: [
                "Acct@Corp.example",
                "hr@corp.example",
                "leaver@corp.example",
                "stranger@elsewhere.example",
              ],
            },
            { kind: "webhook", url: "https://hooks.example.com/r" },
          ],
        },
      },
    },
  });
  const store = new InMemoryEntityStore();
  const now = { value: TICK };
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    reportBuilder: { store: new InMemorySavedReportStore(() => now.value) },
    apiKeys: [parseApiKeySpec(`key-acct:erp_accountant:${TENANT}:${ACCOUNTANT}`)],
    now: () => now.value,
  });
  const account = await store.create(TENANT, "Account", {
    name: "Acme",
    billing_email: "ap@acme.example",
    status: "active",
  });
  for (const n of ["INV-1", "INV-2"]) {
    await store.create(TENANT, "Invoice", {
      account_id: account.id,
      invoice_number: n,
      state: "sent",
      document_type: "invoice",
      currency: "USD",
      subtotal: "1.000",
      tax_total: "0.000",
      total: "1.000",
      issue_date: "2026-12-01",
      due_date: "2026-12-31",
    });
  }
  const standings = new Map<string, PersonStanding>([
    [
      ACCOUNTANT,
      { kind: "active", primaryRole: "erp_accountant", secondaryRoles: [], locale: null },
    ],
    [HR, { kind: "active", primaryRole: "hr_manager", secondaryRoles: [], locale: null }],
    [LEAVER, { kind: "user_not_active" }],
  ]);
  const emails: Record<string, string> = {
    [ACCOUNTANT]: "acct@corp.example",
    [HR]: "hr@corp.example",
    [LEAVER]: "leaver@corp.example",
  };
  const people: ReportPeoplePort = {
    standing: (_t, id) => Promise.resolve(standings.get(id) ?? { kind: "not_member" }),
    activeMembers: () =>
      Promise.resolve(
        [...standings.keys()].map((userId) => ({
          userId,
          displayName: null,
          email: emails[userId]!,
          primaryRole: "x",
          secondaryRoles: [],
        })),
      ),
  };
  const notices: DispatchInput[] = [];
  const runner = httpServer.reportBuilderRunner;
  if (runner === null) throw new Error("no report builder runner");
  const scheduler = new DeclaredReportScheduleRunner({
    runnerFor: () => Promise.resolve({ kind: "runner", runner }),
    people,
    // The ledger's idempotency key, as the notification store applies it: a second record is not new.
    notices: {
      record: (d) => {
        const fresh = !notices.some((n) => n.idempotencyKey === d.idempotencyKey);
        if (fresh) notices.push(d);
        return Promise.resolve(fresh);
      },
    },
    now: () => now.value,
  });
  return { scheduler, notices, runner, now };
}

describe("a declared report's schedule runs as each recipient (ADR-0620)", () => {
  it("lists the declared schedules the gateway runs", async () => {
    const { runner } = await harness();
    expect(runner.declaredSchedules()).toEqual([
      {
        reportId: "openInvoices",
        schedule: {
          cron: "0 6 * * 1",
          timezone: "Asia/Dubai",
          suppressIfEmpty: false,
          recipients: [
            "acct@corp.example",
            "hr@corp.example",
            "leaver@corp.example",
            "stranger@elsewhere.example",
          ],
          channelsNotServed: ["webhook"],
        },
      },
    ]);
  });

  it("notifies only a person the report admits, as them, with their row count and never the rows", async () => {
    const { scheduler, notices } = await harness();
    const runs = await scheduler.runTenant(TENANT);
    expect(runs).toEqual([
      {
        tenantId: TENANT,
        reportId: "openInvoices",
        slot: SLOT.toISOString(),
        notified: 1,
        alreadyNotified: 0,
        suppressed: 0,
        // The leaver is not active, the stranger is nobody here.
        notPeople: 2,
        // The HR manager may not list invoices, so the report does not run for them.
        refused: 1,
      },
    ]);
    expect(notices).toHaveLength(1);
    const d = notices[0]!;
    expect(d.templateId).toBe(AUTOMATION_NOTICE_TEMPLATES.declaredReportReady);
    expect(d.audienceJson).toEqual({ kind: "specific_user", userId: ACCOUNTANT });
    const content = automationNoticeContent(d.templateId, d.correlationId, () => null);
    expect(content?.title).toBe("A scheduled report is ready");
    expect(content?.detail).toContain("1 row");
    expect(content?.href).toBe("/reports/builder/declared/openInvoices");
  });

  it("runs a slot once per process, and the next slot on the next week", async () => {
    const { scheduler, notices, now } = await harness();
    await scheduler.runTenant(TENANT);
    expect(await scheduler.runTenant(TENANT)).toEqual([]);
    now.value = new Date("2026-12-28T02:05:00.000Z");
    const next = await scheduler.runTenant(TENANT);
    expect(next.map((r) => r.slot)).toEqual(["2026-12-28T02:00:00.000Z"]);
    expect(notices).toHaveLength(2);
    // A notice for one person, report and slot has one idempotency key, so a second replica records one.
    expect(new Set(notices.map((n) => n.idempotencyKey)).size).toBe(2);
  });

  it("counts a slot another replica already notified as already notified, not as sent", async () => {
    const first = await harness();
    await first.scheduler.runTenant(TENANT);
    // A second runner (a restart, or another replica) over the same ledger.
    const second = new DeclaredReportScheduleRunner({
      runnerFor: () => Promise.resolve({ kind: "runner", runner: first.runner }),
      people: {
        standing: () =>
          Promise.resolve({
            kind: "active",
            primaryRole: "erp_accountant",
            secondaryRoles: [],
            locale: null,
          }),
        activeMembers: () =>
          Promise.resolve([
            {
              userId: ACCOUNTANT,
              displayName: null,
              email: "acct@corp.example",
              primaryRole: "erp_accountant",
              secondaryRoles: [],
            },
          ]),
      },
      notices: {
        record: (d) =>
          Promise.resolve(!first.notices.some((n) => n.idempotencyKey === d.idempotencyKey)),
      },
      now: () => TICK,
    });
    const [run] = await second.runTenant(TENANT);
    expect(run).toMatchObject({ notified: 0, alreadyNotified: 1 });
  });

  it("sends nothing for a slot older than a day", async () => {
    const { scheduler, now } = await harness();
    now.value = new Date("2026-12-23T02:10:00.000Z");
    expect(await scheduler.runTenant(TENANT)).toEqual([]);
  });

  it("suppresses an empty run when the schedule says so", async () => {
    const { scheduler, notices } = await harness({ suppressIfEmpty: true, state: "void" });
    const [run] = await scheduler.runTenant(TENANT);
    expect(run).toMatchObject({ notified: 0, suppressed: 1 });
    expect(notices).toEqual([]);
  });

  it("refuses to build a notice for an id or a person it cannot address", () => {
    expect(() =>
      buildDeclaredReportReadyDispatch(
        TENANT,
        { reportId: "has space", slot: SLOT, recipientId: ACCOUNTANT, rowsTotal: 1 },
        TICK.toISOString(),
      ),
    ).toThrow();
    expect(() =>
      buildDeclaredReportReadyDispatch(
        TENANT,
        { reportId: "r", slot: SLOT, recipientId: "nobody", rowsTotal: 1 },
        TICK.toISOString(),
      ),
    ).toThrow();
  });
});
