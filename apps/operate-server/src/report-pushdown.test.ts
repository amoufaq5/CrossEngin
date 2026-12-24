import type { Manifest } from "@crossengin/kernel/manifest";
import {
  AggregateDeclined,
  InMemoryEntityStore,
  type EntityAggregateGroup,
  type EntityAggregatePart,
  type EntityAggregateQuery,
  type EntityAggregateResult,
  type EntityAggregator,
  type EntityRecord,
} from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { renderUnits, scaledUnits, type ReportPlan } from "./report-builder-model.js";
import { InMemorySavedReportStore } from "./report-builder-store.js";
import { pushdownFor, REPORT_GROUP_CEILING } from "./report-pushdown.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const OTHER_TENANT = "00000000-0000-4000-8000-0000000000a2";
const ADMIN = "00000000-0000-4000-8000-0000000000c1";
const ACCOUNTANT = "00000000-0000-4000-8000-0000000000c3";
const VIEWER = "00000000-0000-4000-8000-0000000000c4";
const HR = "00000000-0000-4000-8000-0000000000c5";
const NOW = new Date("2026-12-23T10:00:00.000Z");

/**
 * The aggregate contract computed in JavaScript over the in-memory store's own filtered list — the
 * contract's executable specification, written independently of the SQL. A run through it and a run
 * record by record must agree on every figure; the SQL is held to the same answer live (ADR-0591).
 */
class ReferenceAggregatingStore extends InMemoryEntityStore implements EntityAggregator {
  calls: EntityAggregateQuery[] = [];
  declineWith: AggregateDeclined | null = null;

  async aggregateRecords(tenantId: string, entity: string, q: EntityAggregateQuery): Promise<EntityAggregateResult> {
    this.calls.push(q);
    if (this.declineWith !== null) throw this.declineWith;
    const rows: EntityRecord[] = [];
    let cursor: string | null = null;
    for (;;) {
      const page = await this.listPage(tenantId, entity, {
        limit: 500,
        cursor,
        sort: [],
        filters: q.filters,
        ...(q.valueTypes !== undefined ? { valueTypes: q.valueTypes } : {}),
      });
      rows.push(...page.records);
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    const present = (v: unknown): boolean => v !== null && v !== undefined && v !== "";
    const text = (v: unknown): string | null =>
      typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : null;
    const instant = (v: unknown): string | null => {
      if (typeof v !== "string") return null;
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    };
    const keyOf = (r: EntityRecord, g: EntityAggregateQuery["groups"][number]): string | null => {
      const raw = r[g.field];
      if (g.kind === "text") return text(raw);
      if (g.kind === "date") {
        const t = text(raw);
        if (g.bucket === null || t === null) return t;
        return /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, { day: 10, month: 7, year: 4 }[g.bucket]) : null;
      }
      const i = instant(raw);
      return i === null ? null : i.slice(0, { day: 10, month: 7, year: 4 }[g.bucket ?? "day"]);
    };
    const parts = new Map<string, { keys: (string | null)[]; cur: string | null; rows: EntityRecord[] }>();
    for (const r of rows) {
      const keys = q.groups.map((g) => keyOf(r, g));
      const cur = q.currencyField === null ? null : text(r[q.currencyField]);
      const id = JSON.stringify([keys, cur]);
      const p = parts.get(id) ?? { keys, cur, rows: [] };
      p.rows.push(r);
      parts.set(id, p);
    }
    const groups = new Map<string, EntityAggregateGroup & { parts: EntityAggregatePart[] }>();
    for (const p of parts.values()) {
      const part: EntityAggregatePart = {
        currency: p.cur,
        count: p.rows.length,
        bucketUnreadable: q.groups.map((g) =>
          g.kind !== "text" && g.bucket !== null ? p.rows.filter((r) => present(r[g.field]) && keyOf(r, g) === null).length : 0,
        ),
        measures: q.measures.map((m) => {
          if (m.kind === "number") {
            let sum = 0n;
            let min: bigint | null = null;
            let max: bigint | null = null;
            let n = 0;
            let unreadable = 0;
            for (const r of p.rows) {
              if (!present(r[m.field])) continue;
              const u = scaledUnits(r[m.field], m.scale);
              if (u === null) {
                unreadable += 1;
                continue;
              }
              sum += u;
              n += 1;
              if (min === null || u < min) min = u;
              if (max === null || u > max) max = u;
            }
            return {
              sum: n === 0 ? null : renderUnits(sum, m.scale),
              min: min === null ? null : renderUnits(min, m.scale),
              max: max === null ? null : renderUnits(max, m.scale),
              n,
              unreadable,
            };
          }
          const values = p.rows
            .map((r) => r[m.field])
            .filter(present)
            .map((v) => (m.kind === "datetime" ? instant(v) : text(v)))
            .filter((v): v is string => v !== null)
            .sort();
          return { sum: null, min: values[0] ?? null, max: values[values.length - 1] ?? null, n: values.length, unreadable: 0 };
        }),
      };
      const gid = JSON.stringify(p.keys);
      const g = groups.get(gid) ?? { keys: p.keys, parts: [] };
      g.parts.push(part);
      groups.set(gid, g);
    }
    const ordered = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, g]) => g);
    return { groups: ordered.slice(0, q.groupCeiling), groupCount: ordered.length };
  }
}

async function harness(opts: { readonly manifest?: Manifest } = {}) {
  const manifest = opts.manifest ?? (await loadBuiltinPack("erp-core"));
  const store = new ReferenceAggregatingStore();
  const reports = new InMemorySavedReportStore(() => NOW);
  const apiKeys = [
    parseApiKeySpec(`key-admin:erp_admin:${TENANT}:${ADMIN}`),
    parseApiKeySpec(`key-acct:erp_accountant:${TENANT}:${ACCOUNTANT}`),
    parseApiKeySpec(`key-viewer:erp_viewer:${TENANT}:${VIEWER}`),
    parseApiKeySpec(`key-hr:hr_manager:${TENANT}:${HR}`),
  ];
  const build = (pushdown: boolean) =>
    buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store,
      reportBuilder: { store: reports, pushdown },
      apiKeys,
      now: () => NOW,
    }).httpServer;
  const seed = (entity: string, record: Record<string, unknown>, tenant = TENANT) =>
    store.create(tenant, entity, { created_at: NOW.toISOString(), updated_at: NOW.toISOString(), ...record });
  return { database: build(true), memory: build(false), store, seed, manifest };
}

async function send(server: OperateHttpServer, key: string, body: unknown) {
  const raw: RawHttpRequest = {
    method: "POST",
    url: "/v1/report-builder/preview",
    headers: { "x-api-key": key, host: "api.example.com", "content-type": "application/json" },
    remoteAddress: "203.0.113.1",
  };
  const res = await server.dispatch(raw, new TextEncoder().encode(JSON.stringify(body)));
  const text = res.body === null ? "" : new TextDecoder().decode(res.body);
  return { status: res.status, json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

/** The parts of an answer both paths must agree on: everything but where it was computed and when. */
function figures(body: Record<string, unknown>): Record<string, unknown> {
  const { aggregation: _aggregation, runAt: _runAt, ...rest } = body;
  return rest;
}

async function seedInvoices(seed: Awaited<ReturnType<typeof harness>>["seed"]) {
  const acme = await seed("Account", { name: "Acme", billing_email: "ap@acme.example", status: "active" });
  const zeta = await seed("Account", { name: "Zeta", billing_email: "ap@zeta.example", status: "active" });
  const invoice = (account: unknown, currency: string, total: string, n: string, issue: string, created: string, state = "sent") =>
    seed("Invoice", {
      account_id: account,
      invoice_number: n,
      state,
      document_type: "invoice",
      currency,
      subtotal: total,
      tax_total: "0.000",
      total,
      issue_date: issue,
      due_date: "2026-12-31",
      created_at: created,
    });
  await invoice(acme.id, "USD", "100.000", "INV-1", "2026-11-03", "2026-11-03T23:30:00.000Z");
  await invoice(acme.id, "USD", "50.500", "INV-2", "2026-12-01", "2026-12-01T00:15:00.000Z");
  await invoice(acme.id, "EUR", "10.250", "INV-3", "2026-12-04", "2026-12-04T08:00:00.000Z", "draft");
  await invoice(zeta.id, "KWD", "7.125", "INV-4", "2025-06-30", "2025-06-30T12:00:00.000Z");
  await invoice(zeta.id, "USD", "-3.333", "INV-5", "2026-12-20", "2026-12-20T10:00:00.000Z");
  await seed("Invoice", { account_id: zeta.id, invoice_number: "INV-X", state: "draft", document_type: "invoice", currency: "USD", subtotal: "1", tax_total: "0", total: "999.000", issue_date: "2026-12-01", due_date: "2026-12-31" }, OTHER_TENANT);
  return { acme, zeta };
}

const BASE = { entity: "Invoice", columns: [], filters: [], groupBy: [], aggregates: [], sort: [], limit: 100 };

const PARITY_CASES: readonly { readonly name: string; readonly definition: Record<string, unknown> }[] = [
  {
    name: "grouped by customer and currency, with a label read through the reference",
    definition: {
      ...BASE,
      groupBy: [{ field: "account_id", via: "name" }, { field: "currency" }],
      aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }, { fn: "avg", field: "total" }, { fn: "min", field: "total" }, { fn: "max", field: "total" }],
    },
  },
  {
    name: "grouped by issue month, money totalled per currency across groups",
    definition: {
      ...BASE,
      groupBy: [{ field: "issue_date", bucket: "month" }],
      aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }, { fn: "min", field: "issue_date" }, { fn: "max", field: "created_at" }],
      sort: [{ key: "count", direction: "desc" }],
    },
  },
  {
    name: "grouped by the creation instant's year and state, with a filter",
    definition: {
      ...BASE,
      groupBy: [{ field: "created_at", bucket: "year" }, { field: "state" }],
      filters: [{ field: "state", op: "eq", value: "sent" }],
      aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
    },
  },
  {
    name: "totals alone, filtered by a money range",
    definition: { ...BASE, filters: [{ field: "total", op: "gt", value: "10" }], aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }, { fn: "max", field: "issue_date" }] },
  },
  {
    name: "totals over a filter matching nothing",
    definition: { ...BASE, filters: [{ field: "currency", op: "eq", value: "JPY" }], aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }] },
  },
  {
    name: "grouped, cut at the row limit",
    definition: { ...BASE, groupBy: [{ field: "invoice_number" }], aggregates: [{ fn: "sum", field: "total" }], limit: 2 },
  },
];

describe("a report computed by the database agrees with the same report computed record by record (ADR-0591)", () => {
  for (const c of PARITY_CASES) {
    it(c.name, async () => {
      const { database, memory, store, seed } = await harness();
      await seedInvoices(seed);
      const viaDatabase = await send(database, "key-acct", { definition: c.definition });
      const viaMemory = await send(memory, "key-acct", { definition: c.definition });
      expect(viaDatabase.status).toBe(200);
      expect(viaMemory.status).toBe(200);
      expect(viaDatabase.json["aggregation"]).toMatchObject({ path: "database", groupsComplete: true });
      expect(viaMemory.json["aggregation"]).toEqual({ path: "memory", reason: "pushdown_disabled", field: null });
      expect(store.calls.length).toBeGreaterThan(0);
      expect(figures(viaDatabase.json)).toEqual(figures(viaMemory.json));
    });
  }

  it("never totals another tenant's rows: the store is asked for the viewer's tenant", async () => {
    const { database, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(database, "key-acct", { definition: { ...BASE, aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }] } });
    expect(res.json["totals"]).toEqual({
      count: { count: 5 },
      "sum:total": { byCurrency: [{ currency: "EUR", value: "10.250" }, { currency: "KWD", value: "7.125" }, { currency: "USD", value: "147.167" }] },
    });
  });
});

describe("what the database path does not decide", () => {
  it("answers the list handler's refusal first: a viewer who may not list the entity is refused before anything is totalled", async () => {
    const { database, store, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(database, "key-hr", { definition: { ...BASE, aggregates: [{ fn: "count" }] } });
    expect([res.status, res.json["error"]]).toEqual([403, "report_entity_not_listable"]);
    expect(store.calls).toHaveLength(0);
  });

  it("withholds a total over a field the viewer may not read, and never asks the store for it", async () => {
    const { database, memory, store, seed } = await harness();
    await seed("Employee", { employee_number: "E-1", given_name: "Ada", family_name: "Lovelace", work_email: "ada@corp.example", status: "active", date_of_birth: "1990-01-02" });
    await seed("Employee", { employee_number: "E-2", given_name: "Bob", family_name: "Lee", work_email: "bob@corp.example", status: "active", date_of_birth: "1985-05-06" });
    const definition = { ...BASE, entity: "Employee", groupBy: [{ field: "status" }], aggregates: [{ fn: "count" }, { fn: "min", field: "date_of_birth" }] };
    const viaDatabase = await send(database, "key-viewer", { definition });
    const viaMemory = await send(memory, "key-viewer", { definition });
    expect(viaDatabase.status).toBe(200);
    expect(viaDatabase.json["withheld"]).toEqual([{ key: "min:date_of_birth", entity: "Employee", field: "date_of_birth", reason: "field_not_readable" }]);
    expect(figures(viaDatabase.json)).toEqual(figures(viaMemory.json));
    expect(JSON.stringify(viaDatabase.json)).not.toContain("1985-05-06");
    expect(store.calls.every((q) => q.measures.every((m) => m.field !== "date_of_birth"))).toBe(true);
    // And the administrator, who may read it, gets it from the database.
    const admin = await send(database, "key-admin", { definition });
    expect((admin.json["totals"] as Record<string, unknown>)["min:date_of_birth"]).toEqual({ value: "1985-05-06" });
    const grouped = await send(database, "key-viewer", { definition: { ...definition, groupBy: [{ field: "date_of_birth" }] } });
    expect([grouped.status, grouped.json["error"]]).toEqual([403, "report_field_not_readable"]);
  });

  it("reads records when a filter key is one of the list's own parameters, which the list reads otherwise", async () => {
    const manifest = await loadBuiltinPack("erp-core");
    for (const key of ["q", "limit", "sort[eq]"]) {
      const plan = { mode: "totals", entity: "Invoice", groups: [], aggregates: [], listQuery: { [key]: "x" } } as unknown as ReportPlan;
      const decision = pushdownFor(plan, manifest, { fields: [] } as unknown as Parameters<typeof pushdownFor>[2]);
      expect(decision).toEqual({ kind: "memory", reason: "filter_not_expressible", field: key.replace(/\[.*$/, "") });
    }
  });

  it("computes a detail report record by record, and says so", async () => {
    const { database, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(database, "key-acct", { definition: { ...BASE, columns: [{ field: "invoice_number" }], aggregates: [{ fn: "count" }] } });
    expect(res.json["aggregation"]).toEqual({ path: "memory", reason: "detail_report", field: null });
  });

  it("falls back to reading records when the store declines, naming the field and the reason", async () => {
    const { database, memory, store, seed } = await harness();
    await seedInvoices(seed);
    store.declineWith = new AggregateDeclined("encrypted_at_rest", "currency");
    const definition = { ...BASE, groupBy: [{ field: "currency" }], aggregates: [{ fn: "sum", field: "total" }] };
    const viaDatabase = await send(database, "key-acct", { definition });
    const viaMemory = await send(memory, "key-acct", { definition });
    expect(viaDatabase.json["aggregation"]).toEqual({ path: "memory", reason: "encrypted_at_rest", field: "currency" });
    expect(figures(viaDatabase.json)).toEqual(figures(viaMemory.json));
  });

  it("falls back to reading records when a record policy filters the entity's list, and counts only the rows it admits", async () => {
    const base = await loadBuiltinPack("erp-core");
    const invoice = base.permissions?.["Invoice"];
    const manifest = {
      ...base,
      permissions: { ...base.permissions, Invoice: { ...invoice, list: { roles: invoice?.list?.roles ?? [], abac: "usd_only" } } },
    } as Manifest;
    const store = new ReferenceAggregatingStore();
    const server = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store,
      reportBuilder: { store: new InMemorySavedReportStore(() => NOW) },
      apiKeys: [parseApiKeySpec(`key-acct:erp_accountant:${TENANT}:${ACCOUNTANT}`)],
      // A record policy: answerable only with the record, and admitting a USD invoice alone.
      abac: {
        evaluator: (input) => (input.record === undefined ? "deferred" : input.record["currency"] === "USD" ? "satisfied" : "denied"),
        answerableKeys: new Set(["usd_only"]),
        recordBearingKeys: new Set(["usd_only"]),
        attributeDirectory: { attributesFor: async () => ({}) },
      },
      // The page cursor is not what this test is about; accepting it unsealed lets the gateway build.
      cursorSealing: { mode: "plaintext_accepted", sealer: null },
      now: () => NOW,
    }).httpServer;
    const seed = (entity: string, record: Record<string, unknown>, tenant = TENANT) =>
      store.create(tenant, entity, { created_at: NOW.toISOString(), updated_at: NOW.toISOString(), ...record });
    await seedInvoices(seed);
    const res = await send(server, "key-acct", { definition: { ...BASE, groupBy: [{ field: "currency" }], aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }] } });
    expect(res.status).toBe(200);
    expect(res.json["aggregation"]).toEqual({ path: "memory", reason: "row_policy", field: null });
    expect(store.calls).toHaveLength(0);
    // Three USD invoices are admitted; the EUR and KWD ones the policy refuses are not counted.
    expect(res.json["totals"]).toEqual({ count: { count: 3 }, "sum:total": { byCurrency: [{ currency: "USD", value: "147.167" }] } });
  });
});

describe("the group ceiling", () => {
  it("cuts the groups shown when there are more than it, keeps the totals over every record, and says so", async () => {
    const { manifest } = await harness();
    const store = new ReferenceAggregatingStore();
    const reports = new InMemorySavedReportStore(() => NOW);
    const server = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store,
      reportBuilder: { store: reports },
      apiKeys: [parseApiKeySpec(`key-acct:erp_accountant:${TENANT}:${ACCOUNTANT}`)],
      now: () => NOW,
    }).httpServer;
    const acme = await store.create(TENANT, "Account", { name: "Acme", billing_email: "ap@acme.example", status: "active" });
    for (let i = 0; i < 5; i += 1) {
      await store.create(TENANT, "Invoice", {
        account_id: acme.id,
        invoice_number: `INV-${i.toString()}`,
        state: "sent",
        document_type: "invoice",
        currency: "USD",
        subtotal: "1.000",
        tax_total: "0.000",
        total: "1.000",
        issue_date: "2026-12-01",
        due_date: "2026-12-31",
        created_at: NOW.toISOString(),
        updated_at: NOW.toISOString(),
      });
    }
    // The ceiling is a constant of the route; a store answering fewer groups than it counted stands
    // in for a run over more groups than the ceiling.
    const original = store.aggregateRecords.bind(store);
    store.aggregateRecords = async (t, e, q) => {
      const r = await original(t, e, q);
      return q.groups.length === 0 ? r : { groups: r.groups.slice(0, 3), groupCount: r.groupCount };
    };
    const res = await send(server, "key-acct", {
      definition: { ...BASE, groupBy: [{ field: "invoice_number" }], aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }] },
    });
    expect(res.status).toBe(200);
    expect(res.json["aggregation"]).toEqual({ path: "database", groupsRead: 3, groupCount: 5, groupCeiling: REPORT_GROUP_CEILING, groupsComplete: false });
    expect(res.json["rowsTotal"]).toBe(5);
    expect(res.json["truncated"]).toBe(true);
    expect((res.json["rows"] as unknown[]).length).toBe(3);
    expect(res.json["totals"]).toEqual({ count: { count: 5 }, "sum:total": { byCurrency: [{ currency: "USD", value: "5.000" }] } });
  });
});
