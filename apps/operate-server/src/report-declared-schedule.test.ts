import { ManifestSchema } from "@crossengin/kernel/manifest";
import { InMemoryEntityStore } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import {
  AUTOMATION_NOTICE_TEMPLATES,
  automationNoticeContent,
  buildDeclaredReportReadyDispatch,
  declaredReportNoticeParts,
} from "./automation-notices.js";
import { loadBuiltinPack } from "./manifest-source.js";
import type { DispatchInput } from "./notification-store.js";
import { parseApiKeySpec } from "./principals.js";
import type { RawHttpRequest } from "./http.js";
import { InMemorySavedReportStore } from "./report-builder-store.js";
import {
  declaredObjectKey,
  DeclaredReportScheduleRunner,
  type DeclaredObjectSweep,
  type DeclaredPeoplePort,
  type DeclaredStoragePort,
  type DeclaredWebhookEndpoint,
  type DeclaredWebhookPort,
} from "./report-declared-schedule.js";
import { declaredDeliveryId, InMemoryDeclaredReportStore } from "./report-declared-store.js";
import type { PersonStanding } from "./report-schedule-runner.js";
import { InMemoryReportScheduleStore } from "./report-schedule-store.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ACCOUNTANT = "00000000-0000-4000-8000-0000000000c3";
const HR = "00000000-0000-4000-8000-0000000000c5";
const LEAVER = "00000000-0000-4000-8000-0000000000c6";
const OWNER = "00000000-0000-4000-8000-0000000000c7";
// Monday 21 December 2026, 06:00 in Dubai is 02:00 UTC; the tick runs at 02:10 UTC.
const SLOT = new Date("2026-12-21T02:00:00.000Z");
const TICK = new Date("2026-12-21T02:10:00.000Z");
const HOOK = "https://hooks.example.com/r";

interface HarnessOptions {
  readonly suppressIfEmpty?: boolean;
  readonly state?: string;
  readonly lineDeliveries?: readonly unknown[];
  readonly linesGroupBy?: boolean;
  readonly storage?: DeclaredStoragePort | null;
  readonly webhooks?: DeclaredWebhookPort | null;
  readonly store?: InMemoryDeclaredReportStore;
  readonly onlyLines?: boolean;
}

function storageFake(bucket = "exports"): DeclaredStoragePort & {
  readonly objects: Map<string, { readonly body: string; readonly type: string }>;
  readonly removed: string[];
  failRemove: boolean;
} {
  const objects = new Map<string, { readonly body: string; readonly type: string }>();
  const removed: string[] = [];
  const fake = {
    bucket,
    keyPrefix: "crossengin/",
    objects,
    removed,
    failRemove: false,
    put: (key: string, body: string, type: string) => {
      objects.set(key, { body, type });
      return Promise.resolve();
    },
    remove: (key: string) => {
      if (fake.failRemove) return Promise.reject(new Error("storage is down"));
      removed.push(key);
      objects.delete(key);
      return Promise.resolve();
    },
  };
  return fake;
}

function webhookFake(
  answer: DeclaredWebhookEndpoint = { kind: "endpoint", endpointId: "whe_1", ownerId: OWNER },
): DeclaredWebhookPort & { readonly queued: { endpointId: string; payload: unknown }[] } {
  const queued: { endpointId: string; payload: unknown }[] = [];
  return {
    queued,
    endpointFor: () => Promise.resolve(answer),
    queue: (_t, endpointId, e) => {
      queued.push({ endpointId, payload: e.payload });
      return Promise.resolve();
    },
  };
}

async function harness(opts: HarnessOptions = {}) {
  const core = await loadBuiltinPack("erp-core");
  const kpi = {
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
        ],
      },
    },
  };
  const lines =
    opts.lineDeliveries === undefined
      ? {}
      : {
          bankLines: {
            kind: "tabular",
            entity: "BankStatementLine",
            ...(opts.linesGroupBy === true
              ? {
                  groupBy: ["counterparty"],
                  columns: ["counterparty"],
                  aggregations: [{ name: "n", kind: "count" }],
                }
              : { columns: ["external_id", "counterparty", "amount"] }),
            schedule: {
              cron: "0 6 * * 1",
              timezone: "Asia/Dubai",
              suppressIfEmpty: false,
              deliverTo: opts.lineDeliveries,
            },
          },
        };
  const manifest = ManifestSchema.parse({
    ...core,
    reports: opts.onlyLines === true ? lines : { ...kpi, ...lines },
  });
  const store = new InMemoryEntityStore();
  const now = { value: TICK };
  const declared = opts.store ?? new InMemoryDeclaredReportStore();
  const saved = new InMemorySavedReportStore(() => now.value);
  const schedules = new InMemoryReportScheduleStore(() => now.value);
  const unused = (): Promise<never> => Promise.reject(new Error("not exercised here"));
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    reportBuilder: {
      store: saved,
      schedules: {
        reports: saved,
        schedules,
        people: { standing: unused, activeMembers: unused },
        run: {
          reports: saved,
          schedules,
          people: { standing: unused, activeMembers: unused },
          notices: { record: unused },
          audit: unused,
          retentionDays: 30,
          defaultLocale: "en",
        },
        schedulerRunning: true,
        declared,
      },
    },
    apiKeys: [
      parseApiKeySpec(`key-acct:erp_accountant:${TENANT}:${ACCOUNTANT}`),
      parseApiKeySpec(`key-owner:erp_accountant:${TENANT}:${OWNER}`),
      parseApiKeySpec(`key-hr:hr_manager:${TENANT}:${HR}`),
    ],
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
  const bank = await store.create(TENANT, "BankAccount", {
    name: "Main",
    currency: "USD",
    account_identifier: "AE00",
  });
  for (const [ext, who] of [
    ["L-1", "Jane Customer"],
    ["L-2", "Acme Trading"],
  ] as const) {
    await store.create(TENANT, "BankStatementLine", {
      bank_account_id: bank.id,
      external_id: ext,
      booking_date: "2026-12-20",
      amount: "10.000",
      currency: "USD",
      counterparty: who,
    });
  }
  const standings = new Map<string, PersonStanding>([
    [
      ACCOUNTANT,
      { kind: "active", primaryRole: "erp_accountant", secondaryRoles: [], locale: null },
    ],
    [HR, { kind: "active", primaryRole: "hr_manager", secondaryRoles: [], locale: null }],
    [LEAVER, { kind: "user_not_active" }],
    [OWNER, { kind: "active", primaryRole: "erp_accountant", secondaryRoles: [], locale: null }],
  ]);
  const byEmail: Record<string, string> = {
    "acct@corp.example": ACCOUNTANT,
    "hr@corp.example": HR,
    "leaver@corp.example": LEAVER,
  };
  const lookups: string[] = [];
  const people: DeclaredPeoplePort = {
    standing: (_t, id) => Promise.resolve(standings.get(id) ?? { kind: "not_member" }),
    // A schedule never scans the company's people; it asks about each address.
    activeMembers: () => Promise.reject(new Error("a declared schedule must not list members")),
    userIdByEmail: (email) => {
      lookups.push(email);
      return Promise.resolve(byEmail[email] ?? null);
    },
  };
  const notices: DispatchInput[] = [];
  const runner = httpServer.reportBuilderRunner;
  if (runner === null) throw new Error("no report builder runner");
  const recorder = {
    // The ledger's idempotency key, as the notification store applies it: a second record is not new.
    record: (d: DispatchInput): Promise<boolean> => {
      const fresh = !notices.some((n) => n.idempotencyKey === d.idempotencyKey);
      if (fresh) notices.push(d);
      return Promise.resolve(fresh);
    },
  };
  const objectSweeps: DeclaredObjectSweep[] = [];
  const make = (
    replicaId: string,
    overrides: { record?: (d: DispatchInput) => Promise<boolean> } = {},
  ) =>
    new DeclaredReportScheduleRunner({
      runnerFor: () => Promise.resolve({ kind: "runner", runner }),
      people,
      notices: { record: overrides.record ?? recorder.record },
      store: declared,
      retentionDays: 30,
      defaultLocale: "en",
      replicaId,
      storage: opts.storage === undefined ? null : opts.storage,
      webhooks: opts.webhooks === undefined ? null : opts.webhooks,
      onObjectSweep: (e) => objectSweeps.push(e),
      now: () => now.value,
    });
  return {
    objectSweeps,
    entities: store,
    bankAccountId: bank.id,
    scheduler: make("replica-a"),
    make,
    notices,
    runner,
    now,
    declared,
    lookups,
    httpServer,
  };
}

describe("a declared report's schedule runs as each recipient (ADR-0620, ADR-0628)", () => {
  it("lists the declared schedules the gateway runs, with what each serves", async () => {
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
          storage: [],
          webhooks: [],
          channelsNotServed: [],
        },
      },
    ]);
  });

  it("notifies only a person the report admits, as them, and stores what they were sent", async () => {
    const { scheduler, notices, declared, lookups } = await harness();
    const runs = await scheduler.runTenant(TENANT);
    expect(runs).toEqual([
      {
        tenantId: TENANT,
        reportId: "openInvoices",
        slot: SLOT.toISOString(),
        claimedElsewhere: false,
        retaken: false,
        notified: 1,
        alreadyNotified: 0,
        suppressed: 0,
        // The leaver is not active, the stranger is nobody here.
        notPeople: 2,
        // The HR manager may not list invoices, so the report does not run for them.
        refused: 1,
        stored: 0,
        webhooksQueued: 0,
        channelRefusals: [],
      },
    ]);
    // Each address is asked about by itself; nobody's place in a list of members matters.
    expect(lookups).toEqual([
      "acct@corp.example",
      "hr@corp.example",
      "leaver@corp.example",
      "stranger@elsewhere.example",
    ]);
    expect(notices).toHaveLength(1);
    const d = notices[0]!;
    expect(d.templateId).toBe(AUTOMATION_NOTICE_TEMPLATES.declaredReportReady);
    expect(d.audienceJson).toEqual({ kind: "specific_user", userId: ACCOUNTANT });
    const parts = declaredReportNoticeParts(d.correlationId ?? "");
    expect(parts?.kind).toBe("summary");
    const content = automationNoticeContent(d.templateId, d.correlationId, () => null);
    // A KPI's notice describes a summary, not "1 row".
    expect(content?.detail).toContain("a summary of the records you may see");
    expect(content?.detail).not.toContain("row");
    expect(content?.href).toBe(
      `/reports/builder/declared/openInvoices?delivery=${parts?.deliveryId}`,
    );

    const person = declared.deliveries.filter((x) => x.channel === "person");
    expect(person.map((x) => [x.recipientId, x.status, x.reason])).toEqual([
      [ACCOUNTANT, "delivered", null],
      [HR, "skipped", "report_not_found"],
    ]);
    const stored = await declared.delivery(TENANT, parts!.deliveryId!);
    expect(stored?.id).toBe(person[0]!.id);
    const body = JSON.parse(stored!.resultJson!) as { kpi?: { value: unknown }; report: unknown };
    expect(body.kpi?.value).toEqual({ count: 2 });
    expect(declared.slots[0]).toMatchObject({ status: "finished", delivered: 1, skipped: 3 });
  });

  it("runs one slot once across two replicas racing for it", async () => {
    const h = await harness();
    const other = h.make("replica-b");
    const [a, b] = await Promise.all([h.scheduler.runTenant(TENANT), other.runTenant(TENANT)]);
    const runs = [...a, ...b];
    expect(runs.filter((r) => r.claimedElsewhere)).toHaveLength(1);
    expect(runs.filter((r) => !r.claimedElsewhere).map((r) => r.notified)).toEqual([1]);
    expect(h.notices).toHaveLength(1);
    expect(h.declared.slots).toHaveLength(1);
    expect(h.declared.deliveries.filter((x) => x.status === "delivered")).toHaveLength(1);
  });

  it("does not ask again within the hour about a slot another replica holds", async () => {
    const h = await harness();
    await h.make("replica-b").runTenant(TENANT);
    const [held] = await h.scheduler.runTenant(TENANT);
    expect(held).toMatchObject({ claimedElsewhere: true, notified: 0 });
    expect(await h.scheduler.runTenant(TENANT)).toEqual([]);
  });

  it("takes a claim whose holder died an hour ago, and delivers only what it did not record", async () => {
    const h = await harness();
    const crashed = h.make("replica-dead", {
      record: () => Promise.reject(new Error("the ledger went away")),
    });
    await expect(crashed.runTenant(TENANT)).rejects.toThrow("the ledger went away");
    // A failure hands the claim back, so the next tick takes it.
    expect(h.declared.slots[0]?.status).toBe("released");
    const [run] = await h.scheduler.runTenant(TENANT);
    expect(run).toMatchObject({ retaken: true, notified: 1, alreadyNotified: 0 });
    expect(h.notices).toHaveLength(1);

    // A claim still running from a process that never came back is taken after an hour.
    const h2 = await harness();
    h2.declared.slots.push({
      id: "00000000-0000-4000-8000-00000000d001",
      tenantId: TENANT,
      reportId: "openInvoices",
      slot: SLOT.toISOString(),
      status: "running",
      claimedBy: "replica-dead",
      claimedAt: new Date(TICK.getTime() - 61 * 60 * 1000).toISOString(),
      finishedAt: null,
      delivered: 0,
      skipped: 0,
      expiresAt: "2027-01-30T00:00:00.000Z",
    });
    const [retaken] = await h2.scheduler.runTenant(TENANT);
    expect(retaken).toMatchObject({ retaken: true, notified: 1 });
  });

  it("records the delivery under the id the notice already links to, after a crash between them", async () => {
    const h = await harness();
    const [slotRun] = await h.scheduler.runTenant(TENANT);
    expect(slotRun?.notified).toBe(1);
    const id = h.declared.deliveries.find(
      (x) => x.channel === "person" && x.status === "delivered",
    )!.id;
    expect(id).toBe(declaredDeliveryId(TENANT, h.declared.slots[0]!.id, `person:${ACCOUNTANT}`));
    expect(declaredReportNoticeParts(h.notices[0]!.correlationId ?? "")?.deliveryId).toBe(id);
  });

  it("runs the next slot on the next week, and nothing for a slot older than a day", async () => {
    const { scheduler, notices, now } = await harness();
    await scheduler.runTenant(TENANT);
    now.value = new Date("2026-12-28T02:05:00.000Z");
    const next = await scheduler.runTenant(TENANT);
    expect(next.map((r) => r.slot)).toEqual(["2026-12-28T02:00:00.000Z"]);
    expect(notices).toHaveLength(2);
    now.value = new Date("2026-12-30T02:10:00.000Z");
    expect(await scheduler.runTenant(TENANT)).toEqual([]);
  });

  it("suppresses a run in which no record matched, and says nothing", async () => {
    const { scheduler, notices, declared } = await harness({
      suppressIfEmpty: true,
      state: "void",
    });
    const [run] = await scheduler.runTenant(TENANT);
    expect(run).toMatchObject({ notified: 0, suppressed: 1 });
    expect(notices).toEqual([]);
    expect(declared.deliveries.find((x) => x.recipientId === ACCOUNTANT)?.status).toBe(
      "suppressed",
    );
  });

  it("describes an empty KPI as empty when the schedule sends it anyway", async () => {
    const { scheduler, notices } = await harness({ state: "void" });
    await scheduler.runTenant(TENANT);
    const content = automationNoticeContent(
      notices[0]!.templateId,
      notices[0]!.correlationId,
      () => null,
    );
    expect(content?.detail).toContain("no record you may see matched it");
  });

  it("refuses to build a notice for an id or a person it cannot address", () => {
    const n = { slot: SLOT, rowsTotal: 1, kind: "rows" as const, deliveryId: ACCOUNTANT };
    expect(() =>
      buildDeclaredReportReadyDispatch(
        TENANT,
        { ...n, reportId: "has space", recipientId: ACCOUNTANT },
        TICK.toISOString(),
      ),
    ).toThrow();
    expect(() =>
      buildDeclaredReportReadyDispatch(
        TENANT,
        { ...n, reportId: "r", recipientId: "nobody" },
        TICK.toISOString(),
      ),
    ).toThrow();
  });
});

describe("a declared schedule's storage and webhook deliveries (ADR-0628)", () => {
  const STORAGE = {
    kind: "r2",
    bucket: "exports",
    pathTemplate: "bank/{date}",
    formats: ["csv", "json"],
  };
  const EMAIL = { kind: "email", recipients: ["acct@corp.example"] };
  const WEBHOOK = { kind: "webhook", url: HOOK, format: "json" };

  it("refuses storage and webhooks by name when the deployment has neither", async () => {
    const h = await harness({ lineDeliveries: [EMAIL, STORAGE, WEBHOOK], onlyLines: true });
    const [run] = await h.scheduler.runTenant(TENANT);
    expect(run?.channelRefusals).toEqual([
      "r2_storage_not_configured",
      "r2_storage_not_configured",
      "webhook_integrations_not_configured",
    ]);
    expect(run?.notified).toBe(1);
    expect(
      h.declared.deliveries.filter((x) => x.status === "refused").map((x) => x.reason),
    ).toEqual([
      "r2_storage_not_configured",
      "r2_storage_not_configured",
      "webhook_integrations_not_configured",
    ]);
  });

  it("refuses a bucket the deployment does not serve", async () => {
    const h = await harness({
      lineDeliveries: [EMAIL, STORAGE],
      onlyLines: true,
      storage: storageFake("other-bucket"),
    });
    const [run] = await h.scheduler.runTenant(TENANT);
    expect(run?.channelRefusals).toEqual(["r2_bucket_not_served", "r2_bucket_not_served"]);
  });

  it("writes each recipient's copy under the company's prefix, without sensitive values", async () => {
    const storage = storageFake();
    const h = await harness({ lineDeliveries: [EMAIL, STORAGE], onlyLines: true, storage });
    const [run] = await h.scheduler.runTenant(TENANT);
    expect(run).toMatchObject({ notified: 1, stored: 2, channelRefusals: [] });
    const csvKey = `crossengin/t_${TENANT}/reports/bank/2026-12-21/${ACCOUNTANT}.csv`;
    expect([...storage.objects.keys()].sort()).toEqual([
      csvKey,
      `crossengin/t_${TENANT}/reports/bank/2026-12-21/${ACCOUNTANT}.json`,
    ]);
    const csv = storage.objects.get(csvKey)!.body;
    expect(csv).toContain("L-1");
    // The recipient may read the counterparty, and their own delivery carries it; a stored copy
    // that nobody's access is checked against does not.
    expect(csv).not.toContain("Jane Customer");
    const person = h.declared.deliveries.find((x) => x.channel === "person")!;
    expect(person.resultJson).toContain("Jane Customer");
    const r2 = h.declared.deliveries.filter((x) => x.channel === "r2");
    expect(r2.every((x) => x.columnsWithheld.includes("counterparty"))).toBe(true);
    expect(r2.every((x) => !x.columnsShown.includes("counterparty"))).toBe(true);
  });

  it("keeps a storage key inside the company's prefix whatever the template says", () => {
    const key = declaredObjectKey(
      { keyPrefix: "p/" },
      TENANT,
      { pathTemplate: "../../t_other/{reportId}/./x y" },
      { reportId: "r1", slot: SLOT, recipientId: ACCOUNTANT, format: "csv" },
    );
    expect(key).toBe(`p/t_${TENANT}/reports/t_other/r1/x-y/${ACCOUNTANT}.csv`);
  });

  it("refuses a webhook to an endpoint the company has not registered or subscribed", async () => {
    const unregistered = await harness({
      lineDeliveries: [WEBHOOK],
      onlyLines: true,
      webhooks: webhookFake({ kind: "not_registered" }),
    });
    expect((await unregistered.scheduler.runTenant(TENANT))[0]?.channelRefusals).toEqual([
      "webhook_endpoint_not_registered",
    ]);
    const unsubscribed = await harness({
      lineDeliveries: [WEBHOOK],
      onlyLines: true,
      webhooks: webhookFake({ kind: "not_subscribed" }),
    });
    expect((await unsubscribed.scheduler.runTenant(TENANT))[0]?.channelRefusals).toEqual([
      "webhook_endpoint_not_subscribed",
    ]);
    const orphaned = await harness({
      lineDeliveries: [WEBHOOK],
      onlyLines: true,
      webhooks: webhookFake({ kind: "endpoint", endpointId: "whe_1", ownerId: LEAVER }),
    });
    expect((await orphaned.scheduler.runTenant(TENANT))[0]?.channelRefusals).toEqual([
      "webhook_endpoint_owner_not_active",
    ]);
  });

  it("queues a webhook run as the endpoint's owner, without sensitive values, once per slot", async () => {
    const webhooks = webhookFake();
    const h = await harness({ lineDeliveries: [WEBHOOK], onlyLines: true, webhooks });
    const [run] = await h.scheduler.runTenant(TENANT);
    expect(run).toMatchObject({ webhooksQueued: 1, notified: 0, channelRefusals: [] });
    expect(webhooks.queued).toHaveLength(1);
    const payload = JSON.stringify(webhooks.queued[0]!.payload);
    expect(payload).toContain("L-1");
    expect(payload).not.toContain("Jane Customer");
    const recorded = h.declared.deliveries.find((x) => x.channel === "webhook")!;
    expect(recorded).toMatchObject({
      recipientId: OWNER,
      destination: "whe_1",
      status: "delivered",
    });
    // Another replica reaching the slot later queues nothing.
    const [again] = await h.make("replica-b").runTenant(TENANT);
    expect(again?.claimedElsewhere).toBe(true);
    expect(webhooks.queued).toHaveLength(1);
  });

  it("refuses a machine copy grouped by a sensitive field", async () => {
    const webhooks = webhookFake();
    const h = await harness({
      lineDeliveries: [WEBHOOK],
      onlyLines: true,
      webhooks,
      linesGroupBy: true,
    });
    const [run] = await h.scheduler.runTenant(TENANT);
    expect(run?.channelRefusals).toEqual(["report_groups_by_sensitive_field"]);
    expect(webhooks.queued).toEqual([]);
  });
});

describe("a declared schedule's stored objects expire with their deliveries (ADR-0637)", () => {
  const STORAGE = {
    kind: "r2",
    bucket: "exports",
    pathTemplate: "bank/{date}",
    formats: ["csv", "json"],
  };
  const EMAIL = { kind: "email", recipients: ["acct@corp.example"] };
  // Past the 30-day retention the harness runs with.
  const EXPIRED = new Date(TICK.getTime() + 31 * 86_400_000).toISOString();

  it("deletes each expired object from storage, then the rows that named it", async () => {
    const storage = storageFake();
    const h = await harness({ lineDeliveries: [EMAIL, STORAGE], onlyLines: true, storage });
    await h.scheduler.runTenant(TENANT);
    expect(storage.objects.size).toBe(2);
    // Inside the retention nothing is touched.
    await h.scheduler.sweep(TENANT, TICK.toISOString());
    expect(storage.removed).toEqual([]);
    expect(h.objectSweeps).toEqual([]);
    await h.scheduler.sweep(TENANT, EXPIRED);
    expect(storage.removed.sort()).toEqual([
      `crossengin/t_${TENANT}/reports/bank/2026-12-21/${ACCOUNTANT}.csv`,
      `crossengin/t_${TENANT}/reports/bank/2026-12-21/${ACCOUNTANT}.json`,
    ]);
    expect(storage.objects.size).toBe(0);
    expect(h.declared.deliveries).toEqual([]);
    expect(h.declared.slots).toEqual([]);
    expect(h.objectSweeps).toEqual([
      { tenantId: TENANT, removed: 2, failed: 0, outsidePrefix: 0, notReachable: 0 },
    ]);
  });

  it("keeps the row of an object it could not delete, and deletes it on a later sweep", async () => {
    const storage = storageFake();
    const h = await harness({ lineDeliveries: [EMAIL, STORAGE], onlyLines: true, storage });
    await h.scheduler.runTenant(TENANT);
    storage.failRemove = true;
    await h.scheduler.sweep(TENANT, EXPIRED);
    // The person's delivery goes; the two storage rows, and the slot holding them, stay.
    expect(h.declared.deliveries.map((d) => d.channel)).toEqual(["r2", "r2"]);
    expect(h.declared.slots).toHaveLength(1);
    expect(h.objectSweeps.at(-1)).toMatchObject({ removed: 0, failed: 2 });
    storage.failRemove = false;
    await h.scheduler.sweep(TENANT, EXPIRED);
    expect(storage.objects.size).toBe(0);
    expect(h.declared.deliveries).toEqual([]);
    expect(h.declared.slots).toEqual([]);
  });

  it("never deletes a key outside the company's own prefix, whatever a row says", async () => {
    const storage = storageFake();
    const h = await harness({ lineDeliveries: [EMAIL, STORAGE], onlyLines: true, storage });
    await h.scheduler.runTenant(TENANT);
    const foreign = "crossengin/t_00000000-0000-4000-8000-0000000000a2/reports/bank/x.csv";
    storage.objects.set(foreign, { body: "theirs", type: "text/csv" });
    for (const d of h.declared.deliveries) if (d.channel === "r2") d.destination = foreign;
    await h.scheduler.sweep(TENANT, EXPIRED);
    expect(storage.removed).toEqual([]);
    expect(storage.objects.has(foreign)).toBe(true);
    expect(h.objectSweeps).toEqual([
      { tenantId: TENANT, removed: 0, failed: 0, outsidePrefix: 1, notReachable: 0 },
    ]);
    expect(h.declared.deliveries).toEqual([]);
  });

  it("leaves an object a newer delivery wrote to the same key", async () => {
    const storage = storageFake();
    const h = await harness({
      lineDeliveries: [EMAIL, { ...STORAGE, pathTemplate: "bank/latest", formats: ["csv"] }],
      onlyLines: true,
      storage,
    });
    await h.scheduler.runTenant(TENANT);
    // The next week's slot writes the same key, since the template names no date.
    h.now.value = new Date(TICK.getTime() + 7 * 86_400_000);
    await h.scheduler.runTenant(TENANT);
    const key = `crossengin/t_${TENANT}/reports/bank/latest/${ACCOUNTANT}.csv`;
    expect(h.declared.deliveries.filter((d) => d.channel === "r2")).toHaveLength(2);
    // The first slot's rows expire; the second slot's row still points at the object.
    await h.scheduler.sweep(TENANT, new Date(TICK.getTime() + 32 * 86_400_000).toISOString());
    expect(storage.removed).toEqual([]);
    expect(storage.objects.has(key)).toBe(true);
    // Once the second slot's row expires too, the object goes.
    await h.scheduler.sweep(TENANT, new Date(TICK.getTime() + 39 * 86_400_000).toISOString());
    expect(storage.removed).toEqual([key]);
    expect(h.declared.deliveries).toEqual([]);
  });

  it("says so, and drops the rows, when this deployment has no object storage now", async () => {
    const storage = storageFake();
    const h = await harness({ lineDeliveries: [EMAIL, STORAGE], onlyLines: true, storage });
    await h.scheduler.runTenant(TENANT);
    // The same store, swept by a process configured without object storage.
    const sweeps: DeclaredObjectSweep[] = [];
    const unused = (): Promise<never> => Promise.reject(new Error("a sweep runs nothing"));
    const bare = new DeclaredReportScheduleRunner({
      runnerFor: unused,
      people: { standing: unused, activeMembers: unused, userIdByEmail: unused },
      notices: { record: unused },
      store: h.declared,
      retentionDays: 30,
      defaultLocale: "en",
      replicaId: "replica-c",
      storage: null,
      webhooks: null,
      onObjectSweep: (e) => sweeps.push(e),
    });
    await bare.sweep(TENANT, EXPIRED);
    expect(sweeps).toEqual([
      { tenantId: TENANT, removed: 0, failed: 0, outsidePrefix: 0, notReachable: 2 },
    ]);
    expect(storage.objects.size).toBe(2);
    expect(h.declared.deliveries).toEqual([]);
  });
});

async function get(server: OperateHttpServer, url: string, key: string) {
  const raw: RawHttpRequest = {
    method: "GET",
    url,
    headers: { "x-api-key": key, host: "api.example.com" },
    remoteAddress: "203.0.113.1",
  };
  const res = await server.dispatch(raw, null);
  const text = res.body === null ? "" : new TextDecoder().decode(res.body);
  return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
}

async function getText(server: OperateHttpServer, url: string, key: string) {
  const raw: RawHttpRequest = {
    method: "GET",
    url,
    headers: { "x-api-key": key, host: "api.example.com" },
    remoteAddress: "203.0.113.1",
  };
  const res = await server.dispatch(raw, null);
  return {
    status: res.status,
    type: res.headers["content-type"] ?? "",
    // Keep the byte-order mark, which the default decoder strips, so the test can see it is sent.
    text: res.body === null ? "" : new TextDecoder("utf-8", { ignoreBOM: true }).decode(res.body),
  };
}

describe("a declared report's delivery downloads as the CSV it sent (ADR-0637)", () => {
  it("writes the stored rows, for the recipient only, and refuses a slot that kept nothing", async () => {
    const h = await harness({
      lineDeliveries: [{ kind: "email", recipients: ["acct@corp.example"] }],
      onlyLines: true,
    });
    await h.scheduler.runTenant(TENANT);
    const person = h.declared.deliveries.find((d) => d.channel === "person")!;
    const url = `/v1/report-builder/declared-deliveries/${person.id}/csv?locale=en`;
    const mine = await getText(h.httpServer, url, "key-acct");
    expect(mine.status).toBe(200);
    expect(mine.type).toContain("text/csv");
    expect(mine.text.startsWith("\uFEFF")).toBe(true);
    expect(mine.text).toContain("L-1");
    // The recipient may read the counterparty, so their own copy carries it, as the page does.
    expect(mine.text).toContain("Jane Customer");
    // A later record is not in it: it is what the slot sent, not the report run again.
    await h.entities.create(TENANT, "BankStatementLine", {
      bank_account_id: h.bankAccountId,
      external_id: "L-9",
      booking_date: "2026-12-22",
      amount: "1.000",
      currency: "USD",
      counterparty: "Late Comer",
    });
    expect((await getText(h.httpServer, url, "key-acct")).text).not.toContain("L-9");
    expect((await getText(h.httpServer, url, "key-owner")).status).toBe(404);
    // The same delivery as a slot that kept nothing records it.
    h.declared.deliveries.splice(h.declared.deliveries.indexOf(person), 1, {
      ...person,
      status: "too_large",
      resultJson: null,
    });
    const nothing = await getText(h.httpServer, url, "key-acct");
    expect(nothing.status).toBe(404);
    expect(nothing.text).toContain("report_delivery_not_found");
  });
});

describe("a declared report's delivery opens for its recipient (ADR-0628)", () => {
  it("lists and opens the recipient's own delivery, and nobody else's", async () => {
    const h = await harness();
    await h.scheduler.runTenant(TENANT);
    const id = declaredReportNoticeParts(h.notices[0]!.correlationId ?? "")!.deliveryId!;
    const listed = await get(
      h.httpServer,
      "/v1/report-builder/declared/openInvoices/deliveries",
      "key-acct",
    );
    expect(listed.status).toBe(200);
    expect((listed.json["deliveries"] as { id: string }[]).map((d) => d.id)).toEqual([id]);
    const opened = await get(
      h.httpServer,
      `/v1/report-builder/declared-deliveries/${id}`,
      "key-acct",
    );
    expect(opened.status).toBe(200);
    expect((opened.json["result"] as { kpi: { value: unknown } }).kpi.value).toEqual({ count: 2 });
    // Another person who may run the report still cannot open this person's delivery.
    const other = await get(
      h.httpServer,
      `/v1/report-builder/declared-deliveries/${id}`,
      "key-owner",
    );
    expect(other.status).toBe(404);
    // A person the report is not shown to is told it does not exist.
    const hr = await get(
      h.httpServer,
      "/v1/report-builder/declared/openInvoices/deliveries",
      "key-hr",
    );
    expect(hr.status).toBe(404);
    const unknown = await get(
      h.httpServer,
      "/v1/report-builder/declared-deliveries/not-a-uuid",
      "key-acct",
    );
    expect(unknown.status).toBe(404);
  });
});
