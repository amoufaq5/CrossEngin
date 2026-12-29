import { ManifestSchema, type Manifest } from "@crossengin/kernel/manifest";
import { InMemoryEntityStore } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { InMemorySavedReportStore } from "./report-builder-store.js";
import {
  DECLARED_SCHEDULE_MAX_RECIPIENTS,
  declaredReportAdmits,
  declaredReports,
  declaredPathTemplateProblems,
  declaredScheduleOf,
  type DeclaredReport,
} from "./report-declared.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ADMIN = "00000000-0000-4000-8000-0000000000c1";
const ACCOUNTANT = "00000000-0000-4000-8000-0000000000c3";
const HR = "00000000-0000-4000-8000-0000000000c5";
const NOW = new Date("2026-12-23T10:00:00.000Z");

/** The core pack with reports of every kind declared on it, parsed so every default is filled. */
async function withReports(reports: Record<string, unknown>): Promise<Manifest> {
  const core = await loadBuiltinPack("erp-core");
  return ManifestSchema.parse({ ...core, reports });
}

const REPORTS = {
  invoicesByCurrency: {
    kind: "tabular",
    label: { en: "Invoices by currency" },
    entity: "Invoice",
    groupBy: ["currency"],
    columns: ["currency"],
    aggregations: [
      { name: "invoices", kind: "count" },
      { name: "billed", kind: "sum", field: "total" },
    ],
    sort: [{ field: "billed", direction: "desc" }],
    filters: [{ field: "state", operator: "neq", value: "void" }],
    permissions: { roles: ["erp_accountant", "erp_admin"] },
  },
  invoiceList: {
    kind: "tabular",
    entity: "Invoice",
    columns: ["invoice_number", "account_id.name", "total"],
    filters: [{ field: "total", operator: "between", range: [10, 1000] }],
    sort: [{ field: "invoice_number", direction: "asc" }],
    limit: 50,
  },
  monthlyBilling: {
    kind: "timeseries",
    entity: "Invoice",
    timeField: "issue_date",
    bucket: "month",
    series: [{ name: "billed", kind: "sum", field: "total" }],
  },
  weeklyBilling: {
    kind: "timeseries",
    entity: "Invoice",
    timeField: "issue_date",
    bucket: "week",
    series: [{ name: "billed", kind: "sum", field: "total" }],
  },
  openInvoices: {
    kind: "kpi",
    entity: "Invoice",
    filters: [{ field: "state", operator: "in", values: ["sent", "overdue"] }],
    measure: { name: "open", kind: "count" },
    comparison: { period: "prev_month" },
  },
  pivotByState: {
    kind: "pivot",
    entity: "Invoice",
    rows: ["state"],
    columns: ["currency"],
    measures: [{ name: "n", kind: "count" }],
  },
  customSql: {
    kind: "custom",
    entity: "Invoice",
    curatedBy: "finance",
    sqlTemplate: "select 1",
  },
  medianInvoice: {
    kind: "kpi",
    entity: "Invoice",
    measure: { name: "median", kind: "median", field: "total" },
  },
  draftsOnly: {
    kind: "tabular",
    entity: "Invoice",
    columns: ["invoice_number"],
    filters: [{ field: "state", operator: "nin", values: ["sent"] }],
  },
  guarded: {
    kind: "kpi",
    entity: "Invoice",
    measure: { name: "n", kind: "count" },
    permissions: { roles: ["erp_accountant"], abac: "own_region" },
  },
};

function find(all: readonly DeclaredReport[], id: string): DeclaredReport {
  const r = all.find((x) => x.id === id);
  if (r === undefined) throw new Error(`no declared report ${id}`);
  return r;
}

describe("declaredReports translates a manifest's own reports (ADR-0598)", () => {
  it("lists every declaration in id order, runnable or not", async () => {
    const all = declaredReports(await withReports(REPORTS));
    expect(all.map((r) => r.id)).toEqual(Object.keys(REPORTS).sort());
  });

  it("turns a grouped tabular report into the builder's grouped report, sorting by a total by name", async () => {
    const r = find(declaredReports(await withReports(REPORTS)), "invoicesByCurrency");
    expect(r.runnable).toBe(true);
    if (!r.runnable) return;
    expect(r.definition).toMatchObject({
      entity: "Invoice",
      columns: [],
      groupBy: [{ field: "currency" }],
      aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
      sort: [{ key: "sum:total", direction: "desc" }],
      filters: [{ field: "state", op: "ne", value: "void" }],
    });
    expect(r.roles).toEqual(["erp_accountant", "erp_admin"]);
  });

  it("turns a list into a detail report, reads one step through a reference, and splits a between", async () => {
    const r = find(declaredReports(await withReports(REPORTS)), "invoiceList");
    if (!r.runnable) throw new Error(r.detail);
    expect(r.definition.columns).toEqual([
      { field: "invoice_number" },
      { field: "account_id", via: "name" },
      { field: "total" },
    ]);
    expect(r.definition.filters).toEqual([
      { field: "total", op: "gte", value: "10" },
      { field: "total", op: "lte", value: "1000" },
    ]);
    expect(r.definition.limit).toBe(50);
  });

  it("runs a monthly series and a KPI, naming what of the KPI it does not compute", async () => {
    const all = declaredReports(await withReports(REPORTS));
    const series = find(all, "monthlyBilling");
    if (!series.runnable) throw new Error(series.detail);
    expect(series.definition.groupBy).toEqual([{ field: "issue_date", bucket: "month" }]);
    const kpi = find(all, "openInvoices");
    if (!kpi.runnable) throw new Error(kpi.detail);
    expect(kpi.definition.filters).toEqual([{ field: "state", op: "in", value: "sent,overdue" }]);
    expect(kpi.omitted).toEqual(["comparison"]);
  });

  it("lists what the engine cannot compute as not runnable, with the reason, and never approximates it", async () => {
    const all = declaredReports(await withReports(REPORTS));
    const reasons = Object.fromEntries(
      all.filter((r) => !r.runnable).map((r) => [r.id, r.runnable ? null : r.reason]),
    );
    expect(reasons).toEqual({
      weeklyBilling: "bucket_not_runnable",
      customSql: "kind_not_runnable",
      medianInvoice: "aggregation_not_runnable",
      draftsOnly: "filter_not_runnable",
      guarded: "obligation_not_discharged",
    });
  });

  it("refuses a list longer than a report shows rather than cutting it silently", async () => {
    const all = declaredReports(
      await withReports({
        big: { kind: "tabular", entity: "Invoice", columns: ["invoice_number"], limit: 10_000 },
      }),
    );
    expect(find(all, "big")).toMatchObject({ runnable: false, reason: "limit_not_runnable" });
  });

  it("refuses a column beside a grouping that is not one of the groups", async () => {
    const all = declaredReports(
      await withReports({
        mixed: {
          kind: "tabular",
          entity: "Invoice",
          groupBy: ["currency"],
          columns: ["invoice_number"],
        },
      }),
    );
    expect(find(all, "mixed")).toMatchObject({ runnable: false, reason: "shape_not_runnable" });
  });

  it("is empty for every builtin pack, none of which declares a report", async () => {
    expect(declaredReports(await loadBuiltinPack("erp-core"))).toEqual([]);
  });
});

describe("declaredReportAdmits", () => {
  it("admits every role when no grant is declared, and follows inheritance when one is", async () => {
    const manifest = await withReports(REPORTS);
    const all = declaredReports(manifest);
    expect(declaredReportAdmits(manifest, find(all, "invoiceList"), new Set(["anyone"]))).toBe(
      true,
    );
    const granted = find(all, "invoicesByCurrency");
    expect(declaredReportAdmits(manifest, granted, new Set(["erp_accountant"]))).toBe(true);
    expect(declaredReportAdmits(manifest, granted, new Set(["hr_manager"]))).toBe(false);
    // A role the manifest does not declare contributes nothing, even if named exactly.
    expect(declaredReportAdmits(manifest, granted, new Set(["ghost"]))).toBe(false);
  });
});

async function harness() {
  const manifest = await withReports(REPORTS);
  const store = new InMemoryEntityStore();
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    reportBuilder: { store: new InMemorySavedReportStore(() => NOW) },
    apiKeys: [
      parseApiKeySpec(`key-admin:erp_admin:${TENANT}:${ADMIN}`),
      parseApiKeySpec(`key-acct:erp_accountant:${TENANT}:${ACCOUNTANT}`),
      parseApiKeySpec(`key-hr:hr_manager:${TENANT}:${HR}`),
    ],
    now: () => NOW,
  });
  const seed = (entity: string, record: Record<string, unknown>) =>
    store.create(TENANT, entity, {
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      ...record,
    });
  const acme = await seed("Account", {
    name: "Acme",
    billing_email: "ap@acme.example",
    status: "active",
  });
  const invoice = (n: string, currency: string, total: string, state = "sent") =>
    seed("Invoice", {
      account_id: acme.id,
      invoice_number: n,
      state,
      document_type: "invoice",
      currency,
      subtotal: total,
      tax_total: "0.000",
      total,
      issue_date: "2026-12-01",
      due_date: "2026-12-31",
    });
  await invoice("INV-1", "USD", "100.000");
  await invoice("INV-2", "USD", "50.000");
  await invoice("INV-3", "EUR", "20.000");
  await invoice("INV-4", "USD", "999.000", "void");
  return { server: httpServer };
}

async function get(server: OperateHttpServer, url: string, key: string) {
  const raw: RawHttpRequest = {
    method: "GET",
    url,
    headers: { "x-api-key": key, host: "api.example.com" },
    remoteAddress: "203.0.113.1",
  };
  const res = await server.dispatch(raw, null);
  const text = res.body === null ? "" : new TextDecoder().decode(res.body);
  const json =
    String(res.headers["content-type"] ?? "").includes("json") && text.length > 0
      ? (JSON.parse(text) as Record<string, unknown>)
      : {};
  return { status: res.status, text, json };
}

describe("the declared reports' routes (ADR-0598)", () => {
  it("lists them beside saved reports, read-only, with not-runnable ones and their reasons", async () => {
    const { server } = await harness();
    const res = await get(server, "/v1/report-builder/reports", "key-acct");
    expect(res.status).toBe(200);
    const declared = res.json["declared"] as {
      id: string;
      builtIn: boolean;
      canEdit: boolean;
      runnable: boolean;
      reason?: string;
    }[];
    expect(declared.every((d) => d.builtIn && !d.canEdit)).toBe(true);
    expect(declared.find((d) => d.id === "customSql")).toMatchObject({
      runnable: false,
      reason: "kind_not_runnable",
    });
    expect(declared.find((d) => d.id === "pivotByState")).toMatchObject({ runnable: true });
    expect(declared.find((d) => d.id === "invoicesByCurrency")).toMatchObject({ runnable: true });
  });

  it("runs one as the viewer, totalled per currency, with the report it ran", async () => {
    const { server } = await harness();
    const res = await get(server, "/v1/report-builder/declared/invoicesByCurrency/run", "key-acct");
    expect(res.status).toBe(200);
    expect(res.json["rows"]).toEqual([
      expect.objectContaining({ keys: { currency: "USD" } }),
      expect.objectContaining({ keys: { currency: "EUR" } }),
    ]);
    expect(res.json["totals"]).toMatchObject({ count: { count: 3 } });
    expect(res.json["report"]).toMatchObject({ id: "invoicesByCurrency", builtIn: true });
  });

  it("enforces the report's own grant: a role it does not name sees it nowhere and is told it does not exist", async () => {
    const { server } = await harness();
    // The administrator holds a role the grant names; the HR manager neither holds one nor may list invoices.
    expect(
      (await get(server, "/v1/report-builder/declared/invoicesByCurrency/run", "key-admin")).status,
    ).toBe(200);
    const hr = await get(server, "/v1/report-builder/declared/invoicesByCurrency/run", "key-hr");
    expect([hr.status, hr.json["error"]]).toEqual([404, "report_not_found"]);
    const listed = await get(server, "/v1/report-builder/reports", "key-hr");
    expect((listed.json["declared"] as { id: string }[]).map((d) => d.id)).not.toContain(
      "invoicesByCurrency",
    );
  });

  it("refuses to run a report it lists as not runnable, naming why", async () => {
    const { server } = await harness();
    const res = await get(server, "/v1/report-builder/declared/medianInvoice/run", "key-acct");
    expect([res.status, res.json["error"], res.json["reason"]]).toEqual([
      409,
      "report_not_runnable",
      "aggregation_not_runnable",
    ]);
    const unknown = await get(server, "/v1/report-builder/declared/noSuchReport/run", "key-acct");
    expect([unknown.status, unknown.json["error"]]).toEqual([404, "report_not_found"]);
  });

  it("exports one as CSV", async () => {
    const { server } = await harness();
    const res = await get(server, "/v1/report-builder/declared/invoiceList/export", "key-acct");
    expect(res.status).toBe(200);
    expect(res.text.split("\n")[0]).toContain("Invoice Number");
    expect(res.text).toContain("INV-1");
  });
});

describe("a declared KPI's parts (ADR-0620)", () => {
  it("computes a comparison and a sparkline over the sparkline's time field, and a threshold", async () => {
    const r = find(
      declaredReports(
        await withReports({
          k: {
            kind: "kpi",
            entity: "Invoice",
            measure: { name: "billed", kind: "sum", field: "total" },
            comparison: { period: "prev_quarter", showAsPercent: false },
            sparkline: { timeField: "issue_date", bucket: "month", points: 6 },
            threshold: { critical: 10, direction: "lower_is_better" },
          },
        }),
      ),
      "k",
    );
    if (!r.runnable) throw new Error(r.detail);
    expect(r.omitted).toEqual([]);
    expect(r.kpi).toEqual({
      measureKey: "sum:total",
      timeField: "issue_date",
      comparison: {
        declared: "prev_quarter",
        period: "quarter",
        showAsPercent: false,
        timeField: "issue_date",
      },
      sparkline: { bucket: "month", points: 6, timeField: "issue_date" },
      threshold: { critical: 10, direction: "lower_is_better" },
    });
  });

  it("omits a sparkline cut by a bucket the database does not cut, and its comparison with it", async () => {
    const r = find(
      declaredReports(
        await withReports({
          k: {
            kind: "kpi",
            entity: "Invoice",
            measure: { name: "n", kind: "count" },
            comparison: { period: "prev_week" },
            sparkline: { timeField: "issue_date", bucket: "week", points: 4 },
          },
        }),
      ),
      "k",
    );
    if (!r.runnable) throw new Error(r.detail);
    expect(r.omitted).toEqual(["sparkline"]);
    expect(r.omittedReasons["sparkline"]).toMatch(/day, month or year/);
    // The comparison still bounds the declared time field; only the sparkline's buckets are refused.
    expect(r.kpi?.comparison).toEqual({
      declared: "prev_week",
      period: "week",
      showAsPercent: true,
      timeField: "issue_date",
    });
    expect(r.kpi?.sparkline).toBeNull();
  });

  it("omits a comparison and a sparkline read through a reference", async () => {
    const r = find(
      declaredReports(
        await withReports({
          k: {
            kind: "kpi",
            entity: "Invoice",
            measure: { name: "n", kind: "count" },
            comparison: { period: "prev_month" },
            sparkline: { timeField: "account_id.created_at", bucket: "day", points: 7 },
          },
        }),
      ),
      "k",
    );
    if (!r.runnable) throw new Error(r.detail);
    expect(r.omitted).toEqual(["comparison", "sparkline"]);
    expect(r.kpi?.timeField).toBeNull();
  });
});

describe("a declared report's schedule (ADR-0620)", () => {
  const base = { cron: "0 6 * * 1", timezone: "Asia/Dubai", enabled: true, suppressIfEmpty: false };

  it("runs for the people an email delivery names, and serves storage and webhooks in csv or json", () => {
    expect(
      declaredScheduleOf("weekly", {
        ...base,
        deliverTo: [
          { kind: "email", recipients: ["Boss@Acme.example", "ops@acme.example"] },
          {
            kind: "r2",
            bucket: "exports",
            pathTemplate: "weekly/{date}",
            formats: ["csv", "pdf", "json"],
          },
          { kind: "webhook", url: "https://hooks.example.com/r", format: "json" },
          { kind: "webhook", url: "https://hooks.example.com/x", format: "xlsx" },
        ],
      } as never),
    ).toEqual({
      schedule: {
        cron: "0 6 * * 1",
        timezone: "Asia/Dubai",
        suppressIfEmpty: false,
        recipients: ["boss@acme.example", "ops@acme.example"],
        storage: [{ bucket: "exports", pathTemplate: "weekly/{date}", formats: ["csv", "json"] }],
        webhooks: [{ url: "https://hooks.example.com/r", format: "json" }],
        channelsNotServed: [
          {
            kind: "r2",
            reason: "format_not_served",
            detail:
              "weekly's storage delivery asks for pdf; a scheduled report is written as csv or json",
          },
          {
            kind: "webhook",
            reason: "format_not_served",
            detail: "weekly's webhook asks for xlsx; a scheduled report is sent as csv or json",
          },
        ],
      },
      scheduleNotRun: null,
    });
  });

  it("refuses a storage path naming an unknown placeholder, and storage with no person to copy", () => {
    const of = (deliverTo: unknown[]) => declaredScheduleOf("r", { ...base, deliverTo } as never);
    const bad = of([
      { kind: "email", recipients: ["a@acme.example"] },
      { kind: "r2", bucket: "b", pathTemplate: "{tenant}/{date}", formats: ["csv"] },
    ]);
    expect(bad.schedule?.storage).toEqual([]);
    expect(bad.schedule?.channelsNotServed.map((c) => c.reason)).toEqual(["path_template_invalid"]);
    const orphan = of([
      { kind: "r2", bucket: "b", pathTemplate: "{date}", formats: ["csv"] },
      { kind: "webhook", url: "https://hooks.example.com/r", format: "csv" },
    ]);
    expect(orphan.schedule?.storage).toEqual([]);
    expect(orphan.schedule?.channelsNotServed.map((c) => c.reason)).toEqual([
      "r2_needs_person_recipient",
    ]);
    expect(orphan.schedule?.webhooks).toHaveLength(1);
  });

  it("names each placeholder it would not honour, including the contract's own <name> style (ADR-0637)", () => {
    expect(declaredPathTemplateProblems("bank/{reportId}/{date}/{slot}")).toEqual([]);
    expect(declaredPathTemplateProblems("reports/<tenant>/<yyyy-mm>/<report>.pdf")).toEqual([
      "<tenant> is not a placeholder here; leave it out: every key already starts with the company's own prefix",
      "<yyyy-mm> is not a placeholder here; a placeholder is written {reportId}, {date}, {slot}",
      "<report> is not a placeholder here; write {reportId}",
    ]);
    expect(declaredPathTemplateProblems("{tenant}/{date}")).toEqual([
      "{tenant} is not a placeholder here (they are {reportId}, {date}, {slot})",
    ]);
    expect(declaredPathTemplateProblems("a/{date")).toEqual([
      "it holds a brace that opens or closes no placeholder",
    ]);
    expect(declaredPathTemplateProblems("a>b")).toEqual([
      "it holds an angle bracket that opens or closes no name",
    ]);
    const s = declaredScheduleOf("weekly", {
      ...base,
      deliverTo: [
        { kind: "email", recipients: ["a@acme.example"] },
        {
          kind: "r2",
          bucket: "b",
          pathTemplate: "reports/<tenant>/<yyyy-mm>/<report>.pdf",
          formats: ["csv"],
        },
      ],
    } as never).schedule;
    expect(s?.storage).toEqual([]);
    expect(s?.channelsNotServed).toEqual([
      {
        kind: "r2",
        reason: "path_template_invalid",
        detail:
          "weekly's storage path \"reports/<tenant>/<yyyy-mm>/<report>.pdf\" is not served: <tenant> is not a placeholder here; leave it out: every key already starts with the company's own prefix; <yyyy-mm> is not a placeholder here; a placeholder is written {reportId}, {date}, {slot}; <report> is not a placeholder here; write {reportId}",
      },
    ]);
  });

  it("sends one webhook address once per schedule, however it is spelled (ADR-0637)", () => {
    const s = declaredScheduleOf("weekly", {
      ...base,
      deliverTo: [
        { kind: "webhook", url: "https://hooks.example.com/r?token=s3cret", format: "json" },
        { kind: "webhook", url: "HTTPS://Hooks.Example.com:443/r?token=s3cret", format: "csv" },
        { kind: "webhook", url: "https://hooks.example.com/other", format: "json" },
      ],
    } as never).schedule;
    expect(s?.webhooks).toEqual([
      { url: "https://hooks.example.com/r?token=s3cret", format: "json" },
      { url: "https://hooks.example.com/other", format: "json" },
    ]);
    expect(s?.channelsNotServed).toEqual([
      {
        kind: "webhook",
        reason: "webhook_duplicate",
        detail:
          "weekly's delivery 2 names the same webhook address as delivery 1; only the first is sent",
      },
    ]);
    // The detail is logged at boot; a URL may carry a token, so it is never in it.
    expect(JSON.stringify(s?.channelsNotServed)).not.toContain("s3cret");
  });

  it("refuses by name what it cannot run safely", () => {
    const reason = (id: string, s: Record<string, unknown>) =>
      declaredScheduleOf(id, { ...base, ...s } as never).scheduleNotRun?.reason;
    const email = [{ kind: "email", recipients: ["a@acme.example"] }];
    expect(reason("r", { enabled: false, deliverTo: email })).toBe("schedule_disabled");
    expect(reason("r", { timezone: "Mars/Olympus", deliverTo: email })).toBe(
      "timezone_unresolvable",
    );
    expect(reason("r", { cron: "0 0 30 2 *", deliverTo: email })).toBe("cron_never_matches");
    expect(
      reason("r", {
        deliverTo: [{ kind: "r2", bucket: "exports", pathTemplate: "{date}", formats: ["csv"] }],
      }),
    ).toBe("no_served_delivery");
    expect(reason("has space", { deliverTo: email })).toBe("report_id_not_addressable");
    const many = Array.from(
      { length: DECLARED_SCHEDULE_MAX_RECIPIENTS + 1 },
      (_, i) => `p${i.toString()}@acme.example`,
    );
    expect(reason("r", { deliverTo: [{ kind: "email", recipients: many }] })).toBe(
      "too_many_recipients",
    );
    expect(declaredScheduleOf("r", undefined)).toEqual({ schedule: null, scheduleNotRun: null });
  });
});

describe("declared pivot, funnel and cohort reports (ADR-0627)", () => {
  it("translates a pivot into a grouped run by its row field then its column field", async () => {
    const r = find(
      declaredReports(
        await withReports({
          p: {
            kind: "pivot",
            entity: "Invoice",
            rows: ["account_id.name"],
            columns: ["currency"],
            measures: [
              { name: "n", kind: "count" },
              { name: "billed", kind: "sum", field: "total" },
            ],
            filters: [{ field: "state", operator: "neq", value: "void" }],
          },
        }),
      ),
      "p",
    );
    if (!r.runnable) throw new Error(r.detail);
    expect(r.definition.groupBy).toEqual([
      { field: "account_id", via: "name" },
      { field: "currency" },
    ]);
    expect(r.definition.aggregates).toEqual([{ fn: "count" }, { fn: "sum", field: "total" }]);
    expect(r.pivot).toEqual({
      rowKeys: ["account_id.name"],
      columnKeys: ["currency"],
      measureKeys: ["count", "sum:total"],
    });
    expect([r.definition.kind, r.definition.pivot]).toEqual(["pivot", { rows: 1 }]);
    expect([r.funnel, r.cohort, r.kpi]).toEqual([null, null, null]);
  });

  it("refuses a pivot it cannot lay out, naming why", async () => {
    const all = declaredReports(
      await withReports({
        // Three row fields are runnable since ADR-0656; four are not.
        fourRows: {
          kind: "pivot",
          entity: "Invoice",
          rows: ["state", "document_type", "account_id", "invoice_number"],
          columns: ["currency"],
          measures: [{ name: "n", kind: "count" }],
        },
        threeColumns: {
          kind: "pivot",
          entity: "Invoice",
          rows: ["state"],
          columns: ["currency", "document_type", "account_id"],
          measures: [{ name: "n", kind: "count" }],
        },
        threeRows: {
          kind: "pivot",
          entity: "Invoice",
          rows: ["state", "document_type", "account_id"],
          columns: ["currency"],
          measures: [{ name: "n", kind: "count" }],
        },
        byInstant: {
          kind: "pivot",
          entity: "Invoice",
          rows: ["sent_at"],
          columns: ["currency"],
          measures: [{ name: "n", kind: "count" }],
        },
        byItself: {
          kind: "pivot",
          entity: "Invoice",
          rows: ["currency"],
          columns: ["currency"],
          measures: [{ name: "n", kind: "count" }],
        },
        median: {
          kind: "pivot",
          entity: "Invoice",
          rows: ["state"],
          columns: ["currency"],
          measures: [{ name: "m", kind: "median", field: "total" }],
        },
      }),
    );
    expect(Object.fromEntries(all.map((r) => [r.id, r.runnable ? "runnable" : r.reason]))).toEqual({
      byInstant: "shape_not_runnable",
      byItself: "shape_not_runnable",
      fourRows: "shape_not_runnable",
      median: "aggregation_not_runnable",
      threeColumns: "shape_not_runnable",
      threeRows: "runnable",
    });
  });

  it("pivots up to two row fields by up to two column fields (ADR-0636)", async () => {
    const r = find(
      declaredReports(
        await withReports({
          wide: {
            kind: "pivot",
            entity: "Invoice",
            rows: ["state", "document_type"],
            columns: ["currency", "account_id"],
            measures: [{ name: "n", kind: "count" }],
          },
        }),
      ),
      "wide",
    );
    if (!r.runnable) throw new Error(r.detail);
    expect(r.pivot).toEqual({
      rowKeys: ["state", "document_type"],
      columnKeys: ["currency", "account_id"],
      measureKeys: ["count"],
    });
    expect(r.definition.groupBy).toHaveLength(4);
    expect(r.definition.pivot).toEqual({ rows: 2 });
  });

  it("translates a funnel's steps into list filters and bounds its window by created_at", async () => {
    const r = find(
      declaredReports(
        await withReports({
          f: {
            kind: "funnel",
            entity: "Invoice",
            steps: [
              {
                name: "issued",
                filter: { field: "state", operator: "in", values: ["sent", "paid"] },
              },
              { name: "paid", filter: { field: "state", operator: "eq", value: "paid" } },
            ],
            timeWindow: "P3M",
          },
        }),
      ),
      "f",
    );
    if (!r.runnable) throw new Error(r.detail);
    expect(r.definition.aggregates).toEqual([{ fn: "count" }]);
    expect(r.funnel).toEqual({
      steps: [
        { name: "issued", filters: [{ field: "state", op: "in", value: "sent,paid" }] },
        { name: "paid", filters: [{ field: "state", op: "eq", value: "paid" }] },
      ],
      window: { declared: "P3M", amount: 3, unit: "M" },
      windowField: "created_at",
    });
    expect(r.omitted).toEqual([]);
  });

  it("bounds a funnel's window by the date its declaration names, and refuses one that is not a date (ADR-0646)", async () => {
    const steps = [
      { name: "issued", filter: { field: "state", operator: "in", values: ["sent", "paid"] } },
      { name: "paid", filter: { field: "state", operator: "eq", value: "paid" } },
    ];
    const all = declaredReports(
      await withReports({
        byIssue: {
          kind: "funnel",
          entity: "Invoice",
          steps,
          timeWindow: "P3M",
          timeField: "issue_date",
        },
        byCurrency: {
          kind: "funnel",
          entity: "Invoice",
          steps,
          timeWindow: "P3M",
          timeField: "currency",
        },
      }),
    );
    const byIssue = find(all, "byIssue");
    if (!byIssue.runnable) throw new Error(byIssue.detail);
    expect(byIssue.funnel).toMatchObject({ windowField: "issue_date" });
    expect(byIssue.definition.funnel).toMatchObject({ window: "P3M", windowField: "issue_date" });
    expect(find(all, "byCurrency")).toMatchObject({
      runnable: false,
      reason: "shape_not_runnable",
    });
  });

  it("names a window it cannot bound on an entity that records no created_at, and refuses too many steps", async () => {
    const core = await loadBuiltinPack("erp-core");
    const manifest = ManifestSchema.parse({
      ...core,
      entities: (core.entities ?? []).map((e) => (e.name === "Lead" ? { ...e, traits: [] } : e)),
      reports: {
        noWindow: {
          kind: "funnel",
          entity: "Lead",
          steps: [
            { name: "working", filter: { field: "state", operator: "eq", value: "working" } },
            { name: "qualified", filter: { field: "state", operator: "eq", value: "qualified" } },
          ],
        },
        tooLong: {
          kind: "funnel",
          entity: "Invoice",
          steps: Array.from({ length: 11 }, (_, i) => ({
            name: `s${i.toString()}`,
            filter: { field: "state", operator: "eq", value: "sent" },
          })),
        },
      },
    });
    const all = declaredReports(manifest);
    const noWindow = find(all, "noWindow");
    if (!noWindow.runnable) throw new Error(noWindow.detail);
    expect(noWindow.omitted).toEqual(["timeWindow"]);
    expect(noWindow.funnel).toMatchObject({ window: null, windowField: null });
    expect(find(all, "tooLong")).toMatchObject({ runnable: false, reason: "shape_not_runnable" });
  });

  it("translates a cohort into a size reading and a (cohort, activity) reading", async () => {
    const r = find(
      declaredReports(
        await withReports({
          c: {
            kind: "cohort",
            entity: "Invoice",
            cohortField: "issue_date",
            cohortBucket: "month",
            retentionEvent: { field: "paid_at", operator: "is_not_null" },
            retentionBuckets: 4,
          },
        }),
      ),
      "c",
    );
    if (!r.runnable) throw new Error(r.detail);
    expect(r.definition.groupBy).toEqual([{ field: "issue_date", bucket: "month" }]);
    expect(r.cohort).toMatchObject({
      cohortField: "issue_date",
      cohortKind: "date",
      activityField: "paid_at",
      activityKind: "datetime",
      bucket: "month",
      retentionBuckets: 4,
      retentionFilters: [],
    });
    expect(r.cohort?.activityDefinition.groupBy).toEqual([
      { field: "issue_date", bucket: "month" },
      { field: "paid_at", bucket: "month" },
    ]);
  });

  it("refuses a cohort it cannot cut, naming why", async () => {
    const event = { field: "paid_at", operator: "is_not_null" };
    const all = declaredReports(
      await withReports({
        weekly: {
          kind: "cohort",
          entity: "Invoice",
          cohortField: "issue_date",
          cohortBucket: "week",
          retentionEvent: event,
        },
        notADate: {
          kind: "cohort",
          entity: "Invoice",
          cohortField: "currency",
          retentionEvent: event,
        },
        throughReference: {
          kind: "cohort",
          entity: "Invoice",
          cohortField: "account_id.created_at",
          retentionEvent: event,
        },
        noActivity: {
          kind: "cohort",
          entity: "Invoice",
          cohortField: "issue_date",
          retentionEvent: { field: "paid_at", operator: "is_null" },
        },
      }),
    );
    expect(Object.fromEntries(all.map((r) => [r.id, r.runnable ? "runnable" : r.reason]))).toEqual({
      noActivity: "filter_not_runnable",
      notADate: "shape_not_runnable",
      throughReference: "field_path_not_runnable",
      weekly: "bucket_not_runnable",
    });
  });

  it("lets a KPI's comparison bound its own time field, with no sparkline", async () => {
    const r = find(
      declaredReports(
        await withReports({
          k: {
            kind: "kpi",
            entity: "Invoice",
            measure: { name: "n", kind: "count" },
            timeField: "sent_at",
            comparison: { period: "prev_month" },
            sparkline: { timeField: "issue_date", bucket: "month", points: 3 },
          },
        }),
      ),
      "k",
    );
    if (!r.runnable) throw new Error(r.detail);
    expect(r.omitted).toEqual([]);
    expect(r.kpi).toMatchObject({
      timeField: "sent_at",
      comparison: { timeField: "sent_at" },
      sparkline: { timeField: "issue_date" },
    });
  });
});
