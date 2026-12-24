import { InMemoryEntityStore } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { InMemorySavedReportStore } from "./report-builder-store.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const OTHER_TENANT = "00000000-0000-4000-8000-0000000000a2";
const ADMIN = "00000000-0000-4000-8000-0000000000c1";
const ACCOUNTANT = "00000000-0000-4000-8000-0000000000c3";
const VIEWER = "00000000-0000-4000-8000-0000000000c4";
const HR = "00000000-0000-4000-8000-0000000000c5";
const NOW = new Date("2026-12-23T10:00:00.000Z");

async function harness() {
  const manifest = await loadBuiltinPack("erp-core");
  const store = new InMemoryEntityStore();
  const reports = new InMemorySavedReportStore(() => NOW);
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    reportBuilder: { store: reports },
    apiKeys: [
      parseApiKeySpec(`key-admin:erp_admin:${TENANT}:${ADMIN}`),
      parseApiKeySpec(`key-acct:erp_accountant:${TENANT}:${ACCOUNTANT}`),
      parseApiKeySpec(`key-viewer:erp_viewer:${TENANT}:${VIEWER}`),
      parseApiKeySpec(`key-hr:hr_manager:${TENANT}:${HR}`),
      parseApiKeySpec(`key-other:erp_admin:${OTHER_TENANT}:${ADMIN}`),
      parseApiKeySpec(`key-service:erp_admin:${TENANT}`),
    ],
    now: () => NOW,
  });
  const seed = (entity: string, record: Record<string, unknown>, tenant = TENANT) =>
    store.create(tenant, entity, {
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      ...record,
    });
  return { server: httpServer, store, reports, seed };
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
    headers: res.headers,
    json:
      text.length > 0 && contentType.includes("json")
        ? (JSON.parse(text) as Record<string, unknown>)
        : {},
  };
}

const BY_CUSTOMER = {
  entity: "Invoice",
  columns: [],
  filters: [],
  groupBy: [{ field: "account_id", via: "name" }, { field: "currency" }],
  aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
  sort: [],
  limit: 100,
};

async function seedInvoices(seed: Awaited<ReturnType<typeof harness>>["seed"]) {
  const acme = await seed("Account", {
    name: "Acme",
    billing_email: "ap@acme.example",
    status: "active",
  });
  const zeta = await seed("Account", {
    name: "Zeta",
    billing_email: "ap@zeta.example",
    status: "active",
  });
  const invoice = (account: unknown, currency: string, total: string, n: string) =>
    seed("Invoice", {
      account_id: account,
      invoice_number: n,
      state: "sent",
      document_type: "invoice",
      currency,
      subtotal: total,
      tax_total: "0.000",
      total,
      issue_date: "2026-12-01",
      due_date: "2026-12-31",
    });
  await invoice(acme.id, "USD", "100.000", "INV-1");
  await invoice(acme.id, "USD", "50.500", "INV-2");
  await invoice(acme.id, "EUR", "10.250", "INV-3");
  await invoice(zeta.id, "KWD", "7.125", "INV-4");
  await seed(
    "Invoice",
    {
      account_id: zeta.id,
      invoice_number: "INV-X",
      state: "draft",
      document_type: "invoice",
      currency: "USD",
      subtotal: "1",
      tax_total: "0",
      total: "1.000",
      issue_date: "2026-12-01",
      due_date: "2026-12-31",
    },
    OTHER_TENANT,
  );
  return { acme, zeta };
}

describe("the report builder's routes (ADR-0578)", () => {
  it("previews invoices grouped by customer and currency, summed per currency, as the viewer", async () => {
    const { server, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(server, "POST", "/v1/report-builder/preview", "key-acct", {
      definition: BY_CUSTOMER,
    });
    expect(res.status).toBe(200);
    const rows = res.json["rows"] as {
      keys: Record<string, unknown>;
      labels: Record<string, unknown>;
      values: Record<string, unknown>;
    }[];
    expect(
      rows.map((r) => [
        r.labels["account_id.name"],
        r.keys["currency"],
        r.values["count"],
        r.values["sum:total"],
      ]),
    ).toEqual([
      ["Acme", "EUR", { count: 1 }, { byCurrency: [{ currency: "EUR", value: "10.250" }] }],
      ["Acme", "USD", { count: 2 }, { byCurrency: [{ currency: "USD", value: "150.500" }] }],
      ["Zeta", "KWD", { count: 1 }, { byCurrency: [{ currency: "KWD", value: "7.125" }] }],
    ]);
    expect(res.json["scan"]).toEqual({ recordsRead: 4, complete: true, ceiling: 20_000 });
  });

  it("reads a column through a reference, as the viewer", async () => {
    const { server, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(server, "POST", "/v1/report-builder/preview", "key-admin", {
      definition: {
        ...BY_CUSTOMER,
        groupBy: [],
        aggregates: [],
        columns: [{ field: "invoice_number" }, { field: "account_id", via: "name" }],
      },
    });
    expect(res.status).toBe(200);
    const rows = res.json["rows"] as { cells: Record<string, unknown> }[];
    expect(rows.map((r) => r.cells["account_id.name"]).sort()).toEqual([
      "Acme",
      "Acme",
      "Acme",
      "Zeta",
    ]);
  });

  it("withholds and names a field the viewer may not read, and refuses grouping by it", async () => {
    const { server, seed } = await harness();
    await seed("Employee", {
      employee_number: "E-1",
      given_name: "Ada",
      family_name: "Lovelace",
      work_email: "ada@corp.example",
      status: "active",
    });
    const definition = {
      entity: "Employee",
      columns: [{ field: "given_name" }, { field: "work_email" }],
      filters: [],
      groupBy: [],
      aggregates: [{ fn: "count" }],
      sort: [],
      limit: 10,
    };
    const viewer = await send(server, "POST", "/v1/report-builder/preview", "key-viewer", {
      definition,
    });
    expect(viewer.status).toBe(200);
    expect(viewer.json["withheld"]).toEqual([
      { key: "work_email", entity: "Employee", field: "work_email", reason: "field_not_readable" },
    ]);
    const rows = viewer.json["rows"] as { cells: Record<string, unknown> }[];
    expect(rows.map((r) => Object.keys(r.cells).sort())).toEqual([["given_name"]]);
    expect(viewer.text).not.toContain("ada@corp.example");
    const admin = await send(server, "POST", "/v1/report-builder/preview", "key-admin", {
      definition,
    });
    expect(
      (admin.json["rows"] as { cells: Record<string, unknown> }[])[0]?.cells["work_email"],
    ).toBe("ada@corp.example");
    const grouped = await send(server, "POST", "/v1/report-builder/preview", "key-viewer", {
      definition: { ...definition, columns: [], groupBy: [{ field: "work_email" }] },
    });
    expect([grouped.status, grouped.json["error"]]).toEqual([403, "report_field_not_readable"]);
  });

  it("refuses an entity the viewer may not list", async () => {
    const { server, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(server, "POST", "/v1/report-builder/preview", "key-hr", {
      definition: BY_CUSTOMER,
    });
    expect([res.status, res.json["error"]]).toEqual([403, "report_entity_not_listable"]);
  });

  it("refuses a filter the list does not serve", async () => {
    const { server } = await harness();
    const res = await send(server, "POST", "/v1/report-builder/preview", "key-admin", {
      definition: { ...BY_CUSTOMER, filters: [{ field: "booking_rate", op: "gt", value: "1" }] },
    });
    expect([res.status, res.json["error"]]).toEqual([400, "report_filter_not_served"]);
  });

  it("saves, shares and runs a report for a second person, under that person's own grants", async () => {
    const { server, seed } = await harness();
    await seedInvoices(seed);
    const saved = await send(server, "POST", "/v1/report-builder/reports", "key-acct", {
      name: "By customer",
      sharing: "entity_readers",
      definition: BY_CUSTOMER,
    });
    expect(saved.status).toBe(201);
    const id = String(saved.json["id"]);
    // The viewer may list invoices, so a report shared with entity readers opens for them.
    const list = await send(server, "GET", "/v1/report-builder/reports", "key-viewer");
    expect(
      (list.json["data"] as { id: string; canEdit: boolean }[]).map((r) => [r.id, r.canEdit]),
    ).toEqual([[id, false]]);
    const run = await send(server, "GET", `/v1/report-builder/reports/${id}/run`, "key-viewer");
    expect(run.status).toBe(200);
    expect((run.json["rows"] as unknown[]).length).toBe(3);
    // Not the owner: may not edit or delete.
    const edit = await send(server, "PUT", `/v1/report-builder/reports/${id}`, "key-viewer", {
      name: "x",
      sharing: "private",
      definition: BY_CUSTOMER,
      expectedVersion: 1,
    });
    expect([edit.status, edit.json["error"]]).toEqual([403, "report_not_owner"]);
    // Another company never sees it.
    expect(
      (await send(server, "GET", `/v1/report-builder/reports/${id}`, "key-other")).status,
    ).toBe(404);
    // A person who may not list invoices does not see it either.
    expect((await send(server, "GET", `/v1/report-builder/reports/${id}`, "key-hr")).status).toBe(
      404,
    );
  });

  it("keeps a private report to its owner, and shares by role only with that role", async () => {
    const { server } = await harness();
    const priv = await send(server, "POST", "/v1/report-builder/reports", "key-acct", {
      name: "Mine",
      sharing: "private",
      definition: BY_CUSTOMER,
    });
    expect(
      (
        await send(
          server,
          "GET",
          `/v1/report-builder/reports/${String(priv.json["id"])}`,
          "key-viewer",
        )
      ).status,
    ).toBe(404);
    const roles = await send(server, "POST", "/v1/report-builder/reports", "key-acct", {
      name: "Admins",
      sharing: "roles",
      sharedRoles: ["erp_admin"],
      definition: BY_CUSTOMER,
    });
    const id = String(roles.json["id"]);
    expect(
      (await send(server, "GET", `/v1/report-builder/reports/${id}`, "key-admin")).status,
    ).toBe(200);
    expect(
      (await send(server, "GET", `/v1/report-builder/reports/${id}`, "key-viewer")).status,
    ).toBe(404);
    const bad = await send(server, "POST", "/v1/report-builder/reports", "key-acct", {
      name: "X",
      sharing: "roles",
      sharedRoles: ["ghost"],
      definition: BY_CUSTOMER,
    });
    expect(bad.json["error"]).toBe("report_sharing_invalid");
  });

  it("makes an edit conditional on the version loaded, so a shared link keeps working", async () => {
    const { server } = await harness();
    const saved = await send(server, "POST", "/v1/report-builder/reports", "key-acct", {
      name: "A",
      sharing: "private",
      definition: BY_CUSTOMER,
    });
    const id = String(saved.json["id"]);
    const body = {
      name: "B",
      sharing: "private",
      definition: { ...BY_CUSTOMER, limit: 10 },
      expectedVersion: 1,
    };
    const first = await send(server, "PUT", `/v1/report-builder/reports/${id}`, "key-acct", body);
    expect([first.status, first.json["version"]]).toEqual([200, 2]);
    const stale = await send(server, "PUT", `/v1/report-builder/reports/${id}`, "key-acct", body);
    expect([stale.status, stale.json["error"], stale.json["currentVersion"]]).toEqual([
      409,
      "report_version_conflict",
      2,
    ]);
    expect(
      (await send(server, "GET", `/v1/report-builder/reports/${id}`, "key-acct")).json["name"],
    ).toBe("B");
    expect(
      (await send(server, "DELETE", `/v1/report-builder/reports/${id}`, "key-acct")).status,
    ).toBe(204);
    expect((await send(server, "GET", `/v1/report-builder/reports/${id}`, "key-acct")).status).toBe(
      404,
    );
  });

  it("keeps a blank description as none, which the catalog's length check would otherwise refuse", async () => {
    const { server } = await harness();
    const res = await send(server, "POST", "/v1/report-builder/reports", "key-acct", {
      name: "A",
      description: "   ",
      sharing: "private",
      definition: BY_CUSTOMER,
    });
    expect([res.status, res.json["description"]]).toEqual([201, null]);
  });

  it("refuses to keep a report for a credential that names no person", async () => {
    const { server } = await harness();
    const res = await send(server, "POST", "/v1/report-builder/reports", "key-service", {
      name: "A",
      sharing: "private",
      definition: BY_CUSTOMER,
    });
    expect([res.status, res.json["error"]]).toEqual([403, "report_person_required"]);
  });

  it("exports CSV with labelled headings and one line per currency", async () => {
    const { server, seed } = await harness();
    await seedInvoices(seed);
    const saved = await send(server, "POST", "/v1/report-builder/reports", "key-acct", {
      name: "By customer / currency",
      sharing: "private",
      definition: BY_CUSTOMER,
    });
    const res = await send(
      server,
      "GET",
      `/v1/report-builder/reports/${String(saved.json["id"])}/export`,
      "key-acct",
    );
    expect(res.status).toBe(200);
    expect(String(res.headers["content-type"])).toContain("text/csv");
    expect(String(res.headers["content-disposition"])).toContain(
      'filename="By-customer-currency.csv"',
    );
    const lines = res.text
      .replace(/^\uFEFF/, "")
      .trim()
      .split("\r\n");
    expect(lines[0]).toContain("Totals currency");
    expect(lines[0]).toContain("Sum of");
    expect(lines.some((l) => l.endsWith(",Acme,USD,USD,2,150.500"))).toBe(true);
    const ar = await send(
      server,
      "GET",
      `/v1/report-builder/reports/${String(saved.json["id"])}/export?locale=ar`,
      "key-acct",
    );
    expect(ar.text).toContain("مجموع");
  });
});
