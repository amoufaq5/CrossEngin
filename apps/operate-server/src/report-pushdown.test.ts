import { ManifestSchema, type Manifest } from "@crossengin/kernel/manifest";
import {
  AggregateDeclined,
  InMemoryEntityStore,
  type EntityAggregateGroup,
  type EntityAggregatePart,
  type EntityAggregateQuery,
  type EntityAggregateResult,
  type EntityAggregator,
  type EntityRecord,
  type EntityStore,
} from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { renderUnits, scaledUnits, type ReportPlan } from "./report-builder-model.js";
import { PIVOT_MARGIN_GROUP_CEILING } from "./report-builder-routes.js";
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

  async aggregateRecords(
    tenantId: string,
    entity: string,
    q: EntityAggregateQuery,
  ): Promise<EntityAggregateResult> {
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
      typeof v === "string"
        ? v
        : typeof v === "number" || typeof v === "boolean"
          ? String(v)
          : null;
    const instant = (v: unknown): string | null => {
      if (typeof v !== "string") return null;
      const d = new Date(v);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    };
    const calendarDate = (v: unknown): string | null => {
      const t = text(v);
      if (t === null || !/^\d{4}-\d{2}-\d{2}$/.test(t)) return null;
      const d = new Date(`${t}T00:00:00.000Z`);
      return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t ? t : null;
    };
    const timeOfDay = (v: unknown): string | null => {
      const t = text(v);
      return t !== null && /^([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]+)?$/.test(t)
        ? t.replace(/(\.[0-9]{6})[0-9]+$/, "$1")
        : null;
    };
    const CAL = { day: 10, month: 7, year: 4 } as const;
    const keyOf = (r: EntityRecord, g: EntityAggregateQuery["groups"][number]): string | null => {
      const raw = r[g.field];
      if (g.kind === "text") return text(raw);
      if (g.kind === "date") {
        const t = calendarDate(raw);
        if (g.bucket === null || t === null) return t;
        if (g.bucket === "hour" || g.bucket === "minute")
          throw new Error("a date is not cut by a time of day");
        return t.slice(0, CAL[g.bucket]);
      }
      if (g.kind === "time") {
        const t = timeOfDay(raw);
        if (g.bucket === null || t === null) return t;
        if (g.bucket !== "hour" && g.bucket !== "minute")
          throw new Error("a time of day is not cut by a date bucket");
        return t.slice(0, g.bucket === "hour" ? 2 : 5);
      }
      const i = instant(raw);
      if (g.bucket === "hour" || g.bucket === "minute")
        throw new Error("an instant is not cut by a time of day");
      return i === null ? null : i.slice(0, CAL[g.bucket ?? "day"]);
    };
    const parts = new Map<
      string,
      { keys: (string | null)[]; cur: string | null; rows: EntityRecord[] }
    >();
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
          g.kind !== "text" && g.bucket !== null
            ? p.rows.filter((r) => present(r[g.field]) && keyOf(r, g) === null).length
            : 0,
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
          const presentValues = p.rows.map((r) => r[m.field]).filter(present);
          const values = presentValues
            .map((v) => (m.kind === "datetime" ? instant(v) : calendarDate(v)))
            .filter((v): v is string => v !== null)
            .sort();
          return {
            sum: null,
            min: values[0] ?? null,
            max: values[values.length - 1] ?? null,
            n: values.length,
            unreadable: presentValues.length - values.length,
          };
        }),
      };
      const gid = JSON.stringify(p.keys);
      const g = groups.get(gid) ?? { keys: p.keys, parts: [] };
      g.parts.push(part);
      groups.set(gid, g);
    }
    // The order the store cuts in: the query's terms, then every key ascending (ADR-0598). Nulls
    // last ascending and first descending, as Postgres orders them by default.
    const cmp = (
      a: string | number | null,
      b: string | number | null,
      dir: "asc" | "desc",
    ): number => {
      if (a === b) return 0;
      if (a === null) return dir === "asc" ? 1 : -1;
      if (b === null) return dir === "asc" ? -1 : 1;
      const numeral = (x: string | number): number | null =>
        typeof x === "number" ? x : /^-?[0-9]+(\.[0-9]+)?$/.test(x) ? Number(x) : null;
      const na = numeral(a);
      const nb = numeral(b);
      const c =
        na !== null && nb !== null
          ? na < nb
            ? -1
            : na > nb
              ? 1
              : 0
          : na !== null
            ? -1
            : nb !== null
              ? 1
              : String(a) < String(b)
                ? -1
                : String(a) > String(b)
                  ? 1
                  : 0;
      return dir === "asc" ? c : -c;
    };
    const figure = (
      g: { parts: EntityAggregatePart[] },
      t: NonNullable<EntityAggregateQuery["order"]>[number],
    ): (string | number | null)[] => {
      if (t.by === "count") return [g.parts.reduce((n, p) => n + p.count, 0)];
      if (t.by === "key") return [];
      const ms = g.parts
        .map((p) => ({ cur: p.currency, m: p.measures[t.measure]! }))
        .filter((x) => x.m.n > 0);
      const units = (v: string | null): bigint | null =>
        v === null ? null : scaledUnits(v, q.measures[t.measure]!.scale);
      const asNumber = (u: bigint | null, scale: number): number | null =>
        u === null ? null : Number(u) / 10 ** scale;
      const measureScale = q.measures[t.measure]!.scale;
      const pick = (sel: typeof ms): number | null => {
        if (sel.length === 0) return t.fn === "sum" && t.emptySum === "zero" ? 0 : null;
        if (t.fn === "min")
          return Math.min(...sel.map((x) => asNumber(units(x.m.min), measureScale)!));
        if (t.fn === "max")
          return Math.max(...sel.map((x) => asNumber(units(x.m.max), measureScale)!));
        const sum = sel.reduce((acc, x) => acc + (asNumber(units(x.m.sum), measureScale) ?? 0), 0);
        return t.fn === "sum" ? sum : sum / sel.reduce((n, x) => n + x.m.n, 0);
      };
      if (t.across === "all_parts") return [pick(ms)];
      const withCurrency = ms
        .filter((x) => x.cur !== null && x.cur !== "")
        .sort((a, b) => (a.cur! < b.cur! ? -1 : 1));
      const first = withCurrency[0];
      return first === undefined ? [null, null] : [first.cur, pick([first])];
    };
    type G = { keys: readonly (string | null)[]; parts: EntityAggregatePart[] };
    const compare = (x: G, y: G): number => {
      for (const t of q.order ?? []) {
        if (t.by === "key") {
          const c = cmp(x.keys[t.group] ?? null, y.keys[t.group] ?? null, t.direction);
          if (c !== 0) return c;
          continue;
        }
        const fx = figure(x, t);
        const fy = figure(y, t);
        for (let i = 0; i < fx.length; i += 1) {
          const c = cmp(fx[i] ?? null, fy[i] ?? null, t.direction);
          if (c !== 0) return c;
        }
      }
      for (let i = 0; i < x.keys.length; i += 1) {
        const c = cmp(x.keys[i] ?? null, y.keys[i] ?? null, "asc");
        if (c !== 0) return c;
      }
      return 0;
    };
    const ordered = [...groups.values()].sort(compare);
    // A page past the first (ADR-0662): the groups strictly after the cursor in the same total order,
    // counted from there, as the SQL does. Only an order made of keys can be paged this way.
    const after = q.groupAfter;
    if (after === undefined) {
      return { groups: ordered.slice(0, q.groupCeiling), groupCount: ordered.length };
    }
    if (q.groups.length === 0 || after.length !== q.groups.length) {
      throw new Error("aggregate keyset: the cursor must hold one key for each group");
    }
    if ((q.order ?? []).some((t) => t.by !== "key")) {
      throw new Error("aggregate keyset: an order by a figure cannot be paged by key");
    }
    const rest = ordered.filter((g) => compare(g, { keys: after, parts: [] }) > 0);
    return { groups: rest.slice(0, q.groupCeiling), groupCount: rest.length };
  }
}

/**
 * The reference store with a read snapshot (ADR-0620): one in-memory store is already one consistent
 * state, so a snapshot is the store itself, counted so a test can see how many a request opened.
 */
class SnapshotReferenceStore extends ReferenceAggregatingStore {
  snapshots = 0;
  async withReadSnapshot<T>(
    _tenantId: string,
    fn: (tx: EntityStore & EntityAggregator) => Promise<T>,
  ): Promise<T> {
    this.snapshots += 1;
    return fn(this);
  }
}

async function harness(opts: { readonly manifest?: Manifest; readonly snapshots?: boolean } = {}) {
  const manifest = opts.manifest ?? (await loadBuiltinPack("erp-core"));
  const store =
    opts.snapshots === true ? new SnapshotReferenceStore() : new ReferenceAggregatingStore();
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
    store.create(tenant, entity, {
      created_at: NOW.toISOString(),
      updated_at: NOW.toISOString(),
      ...record,
    });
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
  return {
    status: res.status,
    json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {},
  };
}

/** The parts of an answer both paths must agree on: everything but where it was computed and when. */
function figures(body: Record<string, unknown>): Record<string, unknown> {
  const { aggregation: _aggregation, runAt: _runAt, ...rest } = body;
  return rest;
}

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
  const invoice = (
    account: unknown,
    currency: string,
    total: string,
    n: string,
    issue: string,
    created: string,
    state = "sent",
  ) =>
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
  await invoice(
    acme.id,
    "EUR",
    "10.250",
    "INV-3",
    "2026-12-04",
    "2026-12-04T08:00:00.000Z",
    "draft",
  );
  await invoice(zeta.id, "KWD", "7.125", "INV-4", "2025-06-30", "2025-06-30T12:00:00.000Z");
  await invoice(zeta.id, "USD", "-3.333", "INV-5", "2026-12-20", "2026-12-20T10:00:00.000Z");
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
      total: "999.000",
      issue_date: "2026-12-01",
      due_date: "2026-12-31",
    },
    OTHER_TENANT,
  );
  return { acme, zeta };
}

const BASE = {
  entity: "Invoice",
  columns: [],
  filters: [],
  groupBy: [],
  aggregates: [],
  sort: [],
  limit: 100,
};

const PARITY_CASES: readonly {
  readonly name: string;
  readonly definition: Record<string, unknown>;
}[] = [
  {
    name: "grouped by customer and currency, with a label read through the reference",
    definition: {
      ...BASE,
      groupBy: [{ field: "account_id", via: "name" }, { field: "currency" }],
      aggregates: [
        { fn: "count" },
        { fn: "sum", field: "total" },
        { fn: "avg", field: "total" },
        { fn: "min", field: "total" },
        { fn: "max", field: "total" },
      ],
    },
  },
  {
    name: "grouped by issue month, money totalled per currency across groups",
    definition: {
      ...BASE,
      groupBy: [{ field: "issue_date", bucket: "month" }],
      aggregates: [
        { fn: "count" },
        { fn: "sum", field: "total" },
        { fn: "min", field: "issue_date" },
        { fn: "max", field: "created_at" },
      ],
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
    definition: {
      ...BASE,
      filters: [{ field: "total", op: "gt", value: "10" }],
      aggregates: [
        { fn: "count" },
        { fn: "sum", field: "total" },
        { fn: "max", field: "issue_date" },
      ],
    },
  },
  {
    name: "totals over a filter matching nothing",
    definition: {
      ...BASE,
      filters: [{ field: "currency", op: "eq", value: "JPY" }],
      aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
    },
  },
  {
    name: "grouped, cut at the row limit",
    definition: {
      ...BASE,
      groupBy: [{ field: "invoice_number" }],
      aggregates: [{ fn: "sum", field: "total" }],
      limit: 2,
    },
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
      expect(viaDatabase.json["aggregation"]).toMatchObject({
        path: "database",
        groupsComplete: true,
      });
      expect(viaMemory.json["aggregation"]).toEqual({
        path: "memory",
        reason: "pushdown_disabled",
        field: null,
      });
      expect(store.calls.length).toBeGreaterThan(0);
      expect(figures(viaDatabase.json)).toEqual(figures(viaMemory.json));
    });
  }

  it("never totals another tenant's rows: the store is asked for the viewer's tenant", async () => {
    const { database, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(database, "key-acct", {
      definition: { ...BASE, aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }] },
    });
    expect(res.json["totals"]).toEqual({
      count: { count: 5 },
      "sum:total": {
        byCurrency: [
          { currency: "EUR", value: "10.250" },
          { currency: "KWD", value: "7.125" },
          { currency: "USD", value: "147.167" },
        ],
      },
    });
  });
});

describe("what the database path does not decide", () => {
  it("answers the list handler's refusal first: a viewer who may not list the entity is refused before anything is totalled", async () => {
    const { database, store, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(database, "key-hr", {
      definition: { ...BASE, aggregates: [{ fn: "count" }] },
    });
    expect([res.status, res.json["error"]]).toEqual([403, "report_entity_not_listable"]);
    expect(store.calls).toHaveLength(0);
  });

  it("withholds a total over a field the viewer may not read, and never asks the store for it", async () => {
    const { database, memory, store, seed } = await harness();
    await seed("Employee", {
      employee_number: "E-1",
      given_name: "Ada",
      family_name: "Lovelace",
      work_email: "ada@corp.example",
      status: "active",
      date_of_birth: "1990-01-02",
    });
    await seed("Employee", {
      employee_number: "E-2",
      given_name: "Bob",
      family_name: "Lee",
      work_email: "bob@corp.example",
      status: "active",
      date_of_birth: "1985-05-06",
    });
    const definition = {
      ...BASE,
      entity: "Employee",
      groupBy: [{ field: "status" }],
      aggregates: [{ fn: "count" }, { fn: "min", field: "date_of_birth" }],
    };
    const viaDatabase = await send(database, "key-viewer", { definition });
    const viaMemory = await send(memory, "key-viewer", { definition });
    expect(viaDatabase.status).toBe(200);
    expect(viaDatabase.json["withheld"]).toEqual([
      {
        key: "min:date_of_birth",
        entity: "Employee",
        field: "date_of_birth",
        reason: "field_not_readable",
      },
    ]);
    expect(figures(viaDatabase.json)).toEqual(figures(viaMemory.json));
    expect(JSON.stringify(viaDatabase.json)).not.toContain("1985-05-06");
    expect(store.calls.every((q) => q.measures.every((m) => m.field !== "date_of_birth"))).toBe(
      true,
    );
    // And the administrator, who may read it, gets it from the database.
    const admin = await send(database, "key-admin", { definition });
    expect((admin.json["totals"] as Record<string, unknown>)["min:date_of_birth"]).toEqual({
      value: "1985-05-06",
    });
    const grouped = await send(database, "key-viewer", {
      definition: { ...definition, groupBy: [{ field: "date_of_birth" }] },
    });
    expect([grouped.status, grouped.json["error"]]).toEqual([403, "report_field_not_readable"]);
  });

  it("reads records when a filter key is one of the list's own parameters, which the list reads otherwise", async () => {
    const manifest = await loadBuiltinPack("erp-core");
    for (const key of ["q", "limit", "sort[eq]"]) {
      const plan = {
        mode: "totals",
        entity: "Invoice",
        groups: [],
        aggregates: [],
        listQuery: { [key]: "x" },
      } as unknown as ReportPlan;
      const decision = pushdownFor(plan, manifest, { fields: [] } as unknown as Parameters<
        typeof pushdownFor
      >[2]);
      expect(decision).toEqual({
        kind: "memory",
        reason: "filter_not_expressible",
        field: key.replace(/\[.*$/, ""),
      });
    }
  });

  it("orders a detail report by two keys through the list, and agrees with the record path (ADR-0620)", async () => {
    const { database, memory, store, seed } = await harness();
    await seedInvoices(seed);
    const definition = {
      ...BASE,
      columns: [{ field: "invoice_number" }, { field: "currency" }, { field: "total" }],
      aggregates: [{ fn: "count" }],
      sort: [
        { key: "currency", direction: "asc" },
        { key: "total", direction: "desc" },
      ],
    };
    const viaDatabase = await send(database, "key-acct", { definition });
    const viaMemory = await send(memory, "key-acct", { definition });
    expect(viaDatabase.json["aggregation"]).toMatchObject({ path: "database" });
    expect(store.calls.at(-1)?.orderableFields).toEqual(["currency", "total"]);
    const order = (json: Record<string, unknown>) =>
      (json["rows"] as { cells: Record<string, unknown> }[]).map((r) => r.cells["invoice_number"]);
    expect(order(viaDatabase.json)).toEqual(order(viaMemory.json));
    expect(figures(viaDatabase.json)).toEqual(figures(viaMemory.json));
  });

  it("reads records for a two-key detail report when one key is not one the list sorts by", async () => {
    const { database, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(database, "key-acct", {
      definition: {
        ...BASE,
        columns: [{ field: "invoice_number" }, { field: "currency" }, { field: "issue_date" }],
        sort: [
          { key: "currency", direction: "asc" },
          { key: "issue_date", direction: "desc" },
        ],
      },
    });
    expect(res.json["aggregation"]).toEqual({
      path: "memory",
      reason: "sort_not_expressible",
      field: "issue_date",
    });
  });

  it("orders a detail report record by record when its sort is not one the list serves", async () => {
    const { database, seed } = await harness();
    await seedInvoices(seed);
    // `issue_date` is a column of the report and not one of the Invoice list's sortable fields.
    const res = await send(database, "key-acct", {
      definition: {
        ...BASE,
        columns: [{ field: "invoice_number" }, { field: "issue_date" }],
        sort: [{ key: "issue_date", direction: "asc" }],
      },
    });
    expect(res.json["aggregation"]).toEqual({
      path: "memory",
      reason: "sort_not_expressible",
      field: "issue_date",
    });
  });

  it("falls back to reading records when the store declines, naming the field and the reason", async () => {
    const { database, memory, store, seed } = await harness();
    await seedInvoices(seed);
    store.declineWith = new AggregateDeclined("encrypted_at_rest", "currency");
    const definition = {
      ...BASE,
      groupBy: [{ field: "currency" }],
      aggregates: [{ fn: "sum", field: "total" }],
    };
    const viaDatabase = await send(database, "key-acct", { definition });
    const viaMemory = await send(memory, "key-acct", { definition });
    expect(viaDatabase.json["aggregation"]).toEqual({
      path: "memory",
      reason: "encrypted_at_rest",
      field: "currency",
    });
    expect(figures(viaDatabase.json)).toEqual(figures(viaMemory.json));
  });

  it("falls back to reading records when a record policy filters the entity's list, and counts only the rows it admits", async () => {
    const base = await loadBuiltinPack("erp-core");
    const invoice = base.permissions?.["Invoice"];
    const manifest = {
      ...base,
      permissions: {
        ...base.permissions,
        Invoice: { ...invoice, list: { roles: invoice?.list?.roles ?? [], abac: "usd_only" } },
      },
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
        evaluator: (input) =>
          input.record === undefined
            ? "deferred"
            : input.record["currency"] === "USD"
              ? "satisfied"
              : "denied",
        answerableKeys: new Set(["usd_only"]),
        recordBearingKeys: new Set(["usd_only"]),
        attributeDirectory: { attributesFor: async () => ({}) },
      },
      // The page cursor is not what this test is about; accepting it unsealed lets the gateway build.
      cursorSealing: { mode: "plaintext_accepted", sealer: null },
      now: () => NOW,
    }).httpServer;
    const seed = (entity: string, record: Record<string, unknown>, tenant = TENANT) =>
      store.create(tenant, entity, {
        created_at: NOW.toISOString(),
        updated_at: NOW.toISOString(),
        ...record,
      });
    await seedInvoices(seed);
    const res = await send(server, "key-acct", {
      definition: {
        ...BASE,
        groupBy: [{ field: "currency" }],
        aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
      },
    });
    expect(res.status).toBe(200);
    expect(res.json["aggregation"]).toEqual({ path: "memory", reason: "row_policy", field: null });
    expect(store.calls).toHaveLength(0);
    // Three USD invoices are admitted; the EUR and KWD ones the policy refuses are not counted.
    expect(res.json["totals"]).toEqual({
      count: { count: 3 },
      "sum:total": { byCurrency: [{ currency: "USD", value: "147.167" }] },
    });
  });
});

const DETAIL_CASES: readonly {
  readonly name: string;
  readonly definition: Record<string, unknown>;
}[] = [
  {
    name: "sorted by a sortable money column, descending, with totals",
    definition: {
      ...BASE,
      columns: [
        { field: "invoice_number" },
        { field: "currency" },
        { field: "total" },
        { field: "account_id", via: "name" },
      ],
      aggregates: [
        { fn: "count" },
        { fn: "sum", field: "total" },
        { fn: "max", field: "issue_date" },
      ],
      sort: [{ key: "total", direction: "desc" }],
    },
  },
  {
    name: "with no sort, in the list's own default order",
    definition: {
      ...BASE,
      columns: [{ field: "invoice_number" }, { field: "due_date" }],
      aggregates: [{ fn: "count" }],
    },
  },
  {
    name: "filtered, sorted by text ascending, and cut at its row limit",
    definition: {
      ...BASE,
      columns: [{ field: "invoice_number" }, { field: "state" }],
      filters: [{ field: "state", op: "eq", value: "sent" }],
      aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
      sort: [{ key: "invoice_number", direction: "asc" }],
      limit: 2,
    },
  },
];

describe("a detail report computed by the database agrees with the record path (ADR-0598)", () => {
  for (const c of DETAIL_CASES) {
    it(c.name, async () => {
      const { database, memory, store, seed } = await harness();
      await seedInvoices(seed);
      const viaDatabase = await send(database, "key-acct", { definition: c.definition });
      const viaMemory = await send(memory, "key-acct", { definition: c.definition });
      expect(viaDatabase.status).toBe(200);
      expect(viaMemory.status).toBe(200);
      expect(viaDatabase.json["aggregation"]).toMatchObject({ path: "database" });
      expect(store.calls.length).toBeGreaterThan(0);
      expect(figures(viaDatabase.json)).toEqual(figures(viaMemory.json));
    });
  }

  it("cuts the rows at the limit and keeps the totals and the row count over every record", async () => {
    const { database, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(database, "key-acct", {
      definition: {
        ...BASE,
        columns: [{ field: "invoice_number" }],
        aggregates: [{ fn: "count" }],
        sort: [{ key: "invoice_number", direction: "desc" }],
        limit: 2,
      },
    });
    expect(res.json["aggregation"]).toMatchObject({ path: "database" });
    expect(res.json["rowsTotal"]).toBe(5);
    expect(res.json["truncated"]).toBe(true);
    expect(
      (res.json["rows"] as { cells: Record<string, unknown> }[]).map(
        (r) => r.cells["invoice_number"],
      ),
    ).toEqual(["INV-5", "INV-4"]);
    expect(res.json["totals"]).toEqual({ count: { count: 5 } });
  });

  it("asks the store whether a page can be ordered by the sort field, and reads records when it cannot", async () => {
    const { database, memory, store, seed } = await harness();
    await seedInvoices(seed);
    const definition = {
      ...BASE,
      columns: [{ field: "invoice_number" }, { field: "total" }],
      sort: [{ key: "total", direction: "asc" }],
    };
    await send(database, "key-acct", { definition });
    expect(store.calls.at(-1)?.orderableFields).toEqual(["total"]);
    store.declineWith = new AggregateDeclined("encrypted_at_rest", "total");
    const viaDatabase = await send(database, "key-acct", { definition });
    expect(viaDatabase.json["aggregation"]).toEqual({
      path: "memory",
      reason: "encrypted_at_rest",
      field: "total",
    });
    expect(figures(viaDatabase.json)).toEqual(
      figures(await send(memory, "key-acct", { definition }).then((r) => r.json)),
    );
  });
});

describe("a record policy the evaluator answers without a record (ADR-0598)", () => {
  it("keeps the database path, because such a policy serves every row or refuses the list whole", async () => {
    const base = await loadBuiltinPack("erp-core");
    const invoice = base.permissions?.["Invoice"];
    const manifest = {
      ...base,
      permissions: {
        ...base.permissions,
        Invoice: { ...invoice, list: { roles: invoice?.list?.roles ?? [], abac: "finance_staff" } },
      },
    } as Manifest;
    const store = new ReferenceAggregatingStore();
    const server = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store,
      reportBuilder: { store: new InMemorySavedReportStore(() => NOW) },
      apiKeys: [parseApiKeySpec(`key-acct:erp_accountant:${TENANT}:${ACCOUNTANT}`)],
      // Answered from the principal alone: never deferred to a record.
      abac: {
        evaluator: () => "satisfied",
        answerableKeys: new Set(["finance_staff"]),
        recordBearingKeys: new Set(),
        attributeDirectory: { attributesFor: async () => ({}) },
      },
      now: () => NOW,
    }).httpServer;
    const seed = (entity: string, record: Record<string, unknown>, tenant = TENANT) =>
      store.create(tenant, entity, {
        created_at: NOW.toISOString(),
        updated_at: NOW.toISOString(),
        ...record,
      });
    await seedInvoices(seed);
    const res = await send(server, "key-acct", {
      definition: { ...BASE, groupBy: [{ field: "currency" }], aggregates: [{ fn: "count" }] },
    });
    expect(res.status).toBe(200);
    expect(res.json["aggregation"]).toMatchObject({ path: "database" });
    expect(res.json["totals"]).toEqual({ count: { count: 5 } });
  });
});

async function timeHarness() {
  const base = await loadBuiltinPack("erp-core");
  const manifest = {
    ...base,
    entities: (base.entities ?? []).map((e) =>
      e.name === "Invoice"
        ? { ...e, fields: [...e.fields, { name: "cutoff_time", type: { kind: "time" } }] }
        : e,
    ),
  } as Manifest;
  const h = await harness({ manifest });
  const acme = await h.seed("Account", {
    name: "Acme",
    billing_email: "ap@acme.example",
    status: "active",
  });
  const invoice = (n: string, cutoff: string | null, total: string) =>
    h.seed("Invoice", {
      account_id: acme.id,
      invoice_number: n,
      state: "sent",
      document_type: "invoice",
      currency: "USD",
      subtotal: total,
      tax_total: "0.000",
      total,
      issue_date: "2026-12-01",
      due_date: "2026-12-31",
      ...(cutoff === null ? {} : { cutoff_time: cutoff }),
    });
  await invoice("T-1", "09:15:00", "1.000");
  await invoice("T-2", "09:45:30", "2.000");
  await invoice("T-3", "17:05:00", "4.000");
  await invoice("T-4", null, "8.000");
  // A value no time of day reads as: counted unreadable on both paths, never a group of its own.
  await invoice("T-5", "25:99", "16.000");
  return h;
}

describe("grouping on a time of day (ADR-0598)", () => {
  for (const bucket of ["hour", "minute"] as const) {
    it(`groups by the ${bucket}, on both paths, and counts an unreadable time once`, async () => {
      const { database, memory } = await timeHarness();
      const definition = {
        ...BASE,
        groupBy: [{ field: "cutoff_time", bucket }],
        aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
      };
      const viaDatabase = await send(database, "key-acct", { definition });
      const viaMemory = await send(memory, "key-acct", { definition });
      expect(viaDatabase.status).toBe(200);
      expect(viaDatabase.json["aggregation"]).toMatchObject({ path: "database" });
      expect(viaDatabase.json["unreadableValues"]).toBe(1);
      expect(figures(viaDatabase.json)).toEqual(figures(viaMemory.json));
      const keys = (viaDatabase.json["rows"] as { keys: Record<string, unknown> }[]).map(
        (r) => r.keys[`cutoff_time:${bucket}`],
      );
      expect(keys).toEqual(
        bucket === "hour" ? ["09", "17", null] : ["09:15", "09:45", "17:05", null],
      );
    });
  }

  it("refuses an hour bucket on a field that is not a time of day, and a calendar bucket on one that is", async () => {
    const { database } = await timeHarness();
    const onDate = await send(database, "key-acct", {
      definition: {
        ...BASE,
        groupBy: [{ field: "issue_date", bucket: "hour" }],
        aggregates: [{ fn: "count" }],
      },
    });
    expect([onDate.status, onDate.json["error"]]).toEqual([400, "report_field_not_reportable"]);
    const onTime = await send(database, "key-acct", {
      definition: {
        ...BASE,
        groupBy: [{ field: "cutoff_time", bucket: "month" }],
        aggregates: [{ fn: "count" }],
      },
    });
    expect([onTime.status, onTime.json["error"]]).toEqual([400, "report_field_not_reportable"]);
  });
});

describe("a stored value the serving contract cannot render (ADR-0598)", () => {
  it("is counted unreadable on both paths rather than refusing the report on one", async () => {
    const { database, memory, seed } = await harness();
    await seedInvoices(seed);
    await seed("Invoice", {
      invoice_number: "INV-BAD",
      state: "sent",
      document_type: "invoice",
      currency: "USD",
      subtotal: "1",
      tax_total: "0",
      total: "not a number",
      issue_date: "2026-12-02",
      due_date: "2026-12-31",
    });
    for (const definition of [
      {
        ...BASE,
        groupBy: [{ field: "currency" }],
        aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
      },
      {
        ...BASE,
        columns: [{ field: "invoice_number" }],
        aggregates: [{ fn: "sum", field: "total" }],
        sort: [{ key: "invoice_number", direction: "asc" }],
      },
    ]) {
      const viaDatabase = await send(database, "key-acct", { definition });
      const viaMemory = await send(memory, "key-acct", { definition });
      expect([viaDatabase.status, viaMemory.status]).toEqual([200, 200]);
      expect(viaDatabase.json["aggregation"]).toMatchObject({ path: "database" });
      expect(viaMemory.json["unreadableValues"]).toBe(1);
      expect(figures(viaDatabase.json)).toEqual(figures(viaMemory.json));
    }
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
    const acme = await store.create(TENANT, "Account", {
      name: "Acme",
      billing_email: "ap@acme.example",
      status: "active",
    });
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
      definition: {
        ...BASE,
        groupBy: [{ field: "invoice_number" }],
        aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
      },
    });
    expect(res.status).toBe(200);
    expect(res.json["aggregation"]).toEqual({
      path: "database",
      groupsRead: 3,
      snapshot: false,
      groupCount: 5,
      groupCeiling: REPORT_GROUP_CEILING,
      groupsComplete: false,
    });
    expect(res.json["rowsTotal"]).toBe(5);
    expect(res.json["truncated"]).toBe(true);
    expect((res.json["rows"] as unknown[]).length).toBe(3);
    expect(res.json["totals"]).toEqual({
      count: { count: 5 },
      "sum:total": { byCurrency: [{ currency: "USD", value: "5.000" }] },
    });
  });
});

describe("which groups a cut keeps (ADR-0598)", () => {
  it("keeps the first groups by the report's sort, not by key", async () => {
    const { manifest } = await harness();
    const store = new ReferenceAggregatingStore();
    const server = buildOperateHttpServer({
      edgeTrust: "untrusted",
      manifest,
      store,
      reportBuilder: { store: new InMemorySavedReportStore(() => NOW) },
      apiKeys: [parseApiKeySpec(`key-acct:erp_accountant:${TENANT}:${ACCOUNTANT}`)],
      now: () => NOW,
    }).httpServer;
    const acme = await store.create(TENANT, "Account", {
      name: "Acme",
      billing_email: "ap@acme.example",
      status: "active",
    });
    for (const [n, total] of [
      ["INV-A", "1.000"],
      ["INV-B", "9.000"],
      ["INV-C", "3.000"],
      ["INV-D", "7.000"],
      ["INV-E", "5.000"],
    ] as const) {
      await store.create(TENANT, "Invoice", {
        account_id: acme.id,
        invoice_number: n,
        state: "sent",
        document_type: "invoice",
        currency: "USD",
        subtotal: total,
        tax_total: "0.000",
        total,
        issue_date: "2026-12-01",
        due_date: "2026-12-31",
        created_at: NOW.toISOString(),
        updated_at: NOW.toISOString(),
      });
    }
    const original = store.aggregateRecords.bind(store);
    store.aggregateRecords = async (t, e, q) => {
      const r = await original(t, e, q);
      return q.groups.length === 0 ? r : { groups: r.groups.slice(0, 3), groupCount: r.groupCount };
    };
    const res = await send(server, "key-acct", {
      definition: {
        ...BASE,
        groupBy: [{ field: "invoice_number" }],
        aggregates: [{ fn: "sum", field: "total" }],
        sort: [{ key: "sum:total", direction: "desc" }],
      },
    });
    expect(store.calls[0]?.order).toEqual([
      {
        by: "measure",
        measure: 0,
        fn: "sum",
        across: "first_currency",
        emptySum: "null",
        scale: 3,
        direction: "desc",
      },
    ]);
    expect(
      (res.json["rows"] as { keys: Record<string, unknown> }[]).map(
        (r) => r.keys["invoice_number"],
      ),
    ).toEqual(["INV-B", "INV-D", "INV-E"]);
    expect(res.json["aggregation"]).toMatchObject({ groupsComplete: false, groupCount: 5 });
  });
});

describe("a column mixing numerals and text orders the same on both paths (ADR-0620)", () => {
  for (const direction of ["asc", "desc"] as const) {
    it(`grouped by it, ${direction}`, async () => {
      const { database, memory, seed } = await harness();
      const { acme } = await seedInvoices(seed);
      for (const n of ["10", "9", "B", "abc", "1e1", "-2"]) {
        await seed("Invoice", {
          account_id: acme.id,
          invoice_number: n,
          state: "sent",
          document_type: "invoice",
          currency: "USD",
          subtotal: "1.000",
          tax_total: "0.000",
          total: "1.000",
          issue_date: "2026-12-02",
          due_date: "2026-12-31",
        });
      }
      const definition = {
        ...BASE,
        groupBy: [{ field: "invoice_number" }],
        aggregates: [{ fn: "count" }],
        sort: [{ key: "invoice_number", direction }],
      };
      const viaDatabase = await send(database, "key-acct", { definition });
      const viaMemory = await send(memory, "key-acct", { definition });
      expect(viaDatabase.json["aggregation"]).toMatchObject({ path: "database" });
      const order = (json: Record<string, unknown>) =>
        (json["rows"] as { keys: Record<string, unknown> }[]).map((r) => r.keys["invoice_number"]);
      const asc = ["-2", "9", "10", "1e1", "B", "INV-1", "INV-2", "INV-3", "INV-4", "INV-5", "abc"];
      expect(order(viaMemory.json)).toEqual(direction === "asc" ? asc : [...asc].reverse());
      expect(order(viaDatabase.json)).toEqual(order(viaMemory.json));
    });
  }
});

describe("a declared KPI's comparison and sparkline, computed by the database (ADR-0620)", () => {
  async function kpiHarness(kpi: Record<string, unknown>) {
    const core = await loadBuiltinPack("erp-core");
    const manifest = ManifestSchema.parse({ ...core, reports: { invoicesKpi: kpi } });
    const h = await harness({ manifest });
    await seedInvoices(h.seed);
    const run = async (server: OperateHttpServer) => {
      const res = await server.dispatch(
        {
          method: "GET",
          url: "/v1/report-builder/declared/invoicesKpi/run",
          headers: { "x-api-key": "key-acct", host: "api.example.com" },
          remoteAddress: "203.0.113.1",
        },
        null,
      );
      const text = res.body === null ? "" : new TextDecoder().decode(res.body);
      return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
    };
    return { ...h, run };
  }

  it("compares this month with last month like for like, and draws the last three months", async () => {
    const { database, run } = await kpiHarness({
      kind: "kpi",
      entity: "Invoice",
      measure: { name: "invoices", kind: "count" },
      comparison: { period: "prev_month" },
      sparkline: { timeField: "issue_date", bucket: "month", points: 3 },
      threshold: { warning: 5, direction: "higher_is_better" },
    });
    const res = await run(database);
    expect(res.status).toBe(200);
    const kpi = res.json["kpi"] as Record<string, unknown>;
    // NOW is 23 December: 1–23 December against 1–23 November, on a calendar date.
    expect(kpi["comparison"]).toMatchObject({
      computed: true,
      period: "month",
      current: { from: "2026-12-01", to: "2026-12-24", value: { count: 3 } },
      previous: { from: "2026-11-01", to: "2026-11-24", value: { count: 1 } },
      changes: [{ currency: null, current: 3, previous: 1, absolute: 2, percent: 200 }],
    });
    expect(kpi["sparkline"]).toMatchObject({
      computed: true,
      bucket: "month",
      points: [
        { bucket: "2026-10", value: { count: 0 } },
        { bucket: "2026-11", value: { count: 1 } },
        { bucket: "2026-12", value: { count: 3 } },
      ],
    });
    expect(kpi["threshold"]).toMatchObject({ computed: true, status: "ok", figure: 5 });
  });

  it("compares money per currency", async () => {
    const { database, run } = await kpiHarness({
      kind: "kpi",
      entity: "Invoice",
      measure: { name: "billed", kind: "sum", field: "total" },
      comparison: { period: "prev_month" },
      sparkline: { timeField: "issue_date", bucket: "month", points: 2 },
    });
    const kpi = (await run(database)).json["kpi"] as Record<string, unknown>;
    expect((kpi["comparison"] as Record<string, unknown>)["changes"]).toEqual([
      { currency: "EUR", current: "10.250", previous: null, absolute: null, percent: null },
      {
        currency: "USD",
        current: "47.167",
        previous: "100.000",
        absolute: "-52.833",
        percent: -52.8,
      },
    ]);
  });

  it("says why it does not compute the periods when reports are computed record by record", async () => {
    const { memory, run } = await kpiHarness({
      kind: "kpi",
      entity: "Invoice",
      measure: { name: "invoices", kind: "count" },
      comparison: { period: "prev_month" },
      sparkline: { timeField: "issue_date", bucket: "month", points: 3 },
    });
    const kpi = (await run(memory)).json["kpi"] as Record<string, unknown>;
    expect(kpi["comparison"]).toMatchObject({ computed: false, reason: "pushdown_disabled" });
    expect(kpi["sparkline"]).toMatchObject({ computed: false, reason: "pushdown_disabled" });
    expect(kpi["value"]).toEqual({ count: 5 });
  });

  it("omits a comparison it cannot bound, naming why, and still runs the total", async () => {
    const { database, run } = await kpiHarness({
      kind: "kpi",
      entity: "Invoice",
      measure: { name: "invoices", kind: "count" },
      comparison: { period: "prev_month" },
    });
    const res = await run(database);
    const report = res.json["report"] as Record<string, unknown>;
    expect(report["omitted"]).toEqual(["comparison"]);
    expect(Object.keys(report["omittedReasons"] as object)).toEqual(["comparison"]);
    expect(res.json["kpi"]).toEqual({ measureKey: "count", value: { count: 5 } });
  });
});

describe("a database report's figures come from one snapshot (ADR-0620)", () => {
  it("reads a detail report's count, totals and rows in one read snapshot when the store has one", async () => {
    const { database, store, seed } = await harness({ snapshots: true });
    await seedInvoices(seed);
    const res = await send(database, "key-acct", {
      definition: {
        ...BASE,
        columns: [{ field: "invoice_number" }, { field: "total" }],
        aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
        sort: [{ key: "total", direction: "desc" }],
      },
    });
    expect(res.status).toBe(200);
    expect(res.json["aggregation"]).toMatchObject({ path: "database", snapshot: true });
    expect((store as SnapshotReferenceStore).snapshots).toBe(1);
  });

  it("says when it could not, on a store with no snapshot", async () => {
    const { database, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(database, "key-acct", {
      definition: {
        ...BASE,
        columns: [{ field: "invoice_number" }],
        aggregates: [{ fn: "count" }],
      },
    });
    expect(res.json["aggregation"]).toMatchObject({ path: "database", snapshot: false });
  });
});

describe("declared pivot, funnel and cohort reports, run as the viewer (ADR-0627)", () => {
  async function declaredHarness(
    reports: Record<string, unknown>,
    opts: { readonly snapshots?: boolean } = {},
  ) {
    const core = await loadBuiltinPack("erp-core");
    const manifest = ManifestSchema.parse({ ...core, reports });
    const h = await harness({ manifest, ...opts });
    const accounts = await seedInvoices(h.seed);
    const run = async (server: OperateHttpServer, id: string, key = "key-acct", query = "") => {
      const res = await server.dispatch(
        {
          method: "GET",
          url: `/v1/report-builder/declared/${id}/run${query}`,
          headers: { "x-api-key": key, host: "api.example.com" },
          remoteAddress: "203.0.113.1",
        },
        null,
      );
      const text = res.body === null ? "" : new TextDecoder().decode(res.body);
      return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
    };
    return { ...h, run, accounts };
  }

  it("lays a pivot out the same on the database and the record path, money per currency", async () => {
    const { database, memory, run } = await declaredHarness({
      byStateAndCurrency: {
        kind: "pivot",
        entity: "Invoice",
        rows: ["state"],
        columns: ["currency"],
        measures: [
          { name: "n", kind: "count" },
          { name: "billed", kind: "sum", field: "total" },
        ],
      },
    });
    const viaDatabase = await run(database, "byStateAndCurrency");
    const viaMemory = await run(memory, "byStateAndCurrency");
    expect(viaDatabase.status).toBe(200);
    expect(viaDatabase.json["aggregation"]).toMatchObject({ path: "database" });
    expect(viaMemory.json["aggregation"]).toMatchObject({ path: "memory" });
    const pivot = viaDatabase.json["pivot"] as Record<string, unknown>;
    const memoryPivot = viaMemory.json["pivot"] as Record<string, unknown>;
    // The same table on both paths; only where it was computed differs (ADR-0636).
    expect({ ...pivot, path: null, snapshot: null }).toEqual({
      ...memoryPivot,
      path: null,
      snapshot: null,
    });
    expect([pivot["path"], memoryPivot["path"], memoryPivot["snapshot"]]).toEqual([
      "database",
      "memory",
      false,
    ]);
    expect(pivot).toMatchObject({
      computed: true,
      rowKeys: ["state"],
      columnKeys: ["currency"],
      columns: [
        {
          keys: ["EUR"],
          labels: [null],
          total: {
            count: { count: 1 },
            "sum:total": { byCurrency: [{ currency: "EUR", value: "10.250" }] },
          },
        },
        { keys: ["KWD"], labels: [null] },
        {
          keys: ["USD"],
          labels: [null],
          total: {
            count: { count: 3 },
            "sum:total": { byCurrency: [{ currency: "USD", value: "147.167" }] },
          },
        },
      ],
      // Money in the grand total stays per currency; it is never added across them.
      grandTotal: {
        count: { count: 5 },
        "sum:total": {
          byCurrency: [
            { currency: "EUR", value: "10.250" },
            { currency: "KWD", value: "7.125" },
            { currency: "USD", value: "147.167" },
          ],
        },
      },
      marginsComplete: true,
      rows: [
        {
          keys: ["draft"],
          total: {
            count: { count: 1 },
            "sum:total": { byCurrency: [{ currency: "EUR", value: "10.250" }] },
          },
          cells: [
            {
              count: { count: 1 },
              "sum:total": { byCurrency: [{ currency: "EUR", value: "10.250" }] },
            },
            null,
            null,
          ],
        },
        {
          keys: ["sent"],
          total: {
            count: { count: 4 },
            "sum:total": {
              byCurrency: [
                { currency: "KWD", value: "7.125" },
                { currency: "USD", value: "147.167" },
              ],
            },
          },
          cells: [
            null,
            {
              count: { count: 1 },
              "sum:total": { byCurrency: [{ currency: "KWD", value: "7.125" }] },
            },
            {
              count: { count: 3 },
              "sum:total": { byCurrency: [{ currency: "USD", value: "147.167" }] },
            },
          ],
        },
      ],
      cellsShown: 3,
      cellsTotal: 3,
      truncated: false,
    });
  });

  it("withholds a pivot measure the viewer may not read, in every cell, and names it", async () => {
    const { database, seed, run } = await declaredHarness({
      ages: {
        kind: "pivot",
        entity: "Employee",
        rows: ["status"],
        columns: ["given_name"],
        measures: [
          { name: "n", kind: "count" },
          { name: "eldest", kind: "min", field: "date_of_birth" },
        ],
      },
    });
    await seed("Employee", {
      employee_number: "E-1",
      given_name: "Ada",
      family_name: "Lovelace",
      work_email: "ada@corp.example",
      status: "active",
      date_of_birth: "1990-01-02",
    });
    const res = await run(database, "ages", "key-viewer");
    expect(res.status).toBe(200);
    expect(res.json["withheld"]).toEqual([
      {
        key: "min:date_of_birth",
        entity: "Employee",
        field: "date_of_birth",
        reason: "field_not_readable",
      },
    ]);
    const pivot = res.json["pivot"] as {
      rows: { cells: unknown[]; total: unknown }[];
      grandTotal: unknown;
    };
    expect(pivot.rows[0]!.cells).toEqual([
      { count: { count: 1 }, "min:date_of_birth": { value: null } },
    ]);
    // Withheld in the margins and the grand total too.
    expect(pivot.rows[0]!.total).toEqual({
      count: { count: 1 },
      "min:date_of_birth": { value: null },
    });
    expect(pivot.grandTotal).toEqual({ count: { count: 1 }, "min:date_of_birth": { value: null } });
    expect(JSON.stringify(res.json)).not.toContain("1990-01-02");
  });

  it("counts a funnel's steps in the database in one snapshot, each step within the ones before", async () => {
    const { database, memory, seed, store, run, accounts } = await declaredHarness(
      {
        invoicePipeline: {
          kind: "funnel",
          entity: "Invoice",
          steps: [
            {
              name: "issued",
              filter: { field: "state", operator: "in", values: ["sent", "paid", "overdue"] },
            },
            { name: "paid", filter: { field: "state", operator: "eq", value: "paid" } },
          ],
          timeWindow: "P3M",
        },
      },
      { snapshots: true },
    );
    await seed("Invoice", {
      account_id: accounts.acme.id,
      invoice_number: "INV-P",
      state: "paid",
      document_type: "invoice",
      currency: "USD",
      subtotal: "5.000",
      tax_total: "0.000",
      total: "5.000",
      issue_date: "2026-12-10",
      due_date: "2026-12-31",
      created_at: "2026-12-10T09:00:00.000Z",
    });
    const before = (store as unknown as { snapshots: number }).snapshots;
    const res = await run(database, "invoicePipeline");
    expect(res.status).toBe(200);
    // INV-4 was created in June 2025, outside the three months the window reaches back.
    expect(res.json["funnel"]).toEqual({
      computed: true,
      path: "database",
      window: {
        declared: "P3M",
        field: "created_at",
        from: "2026-09-23T10:00:00.000Z",
        to: "2026-12-23T10:00:00.000Z",
      },
      steps: [
        { name: "issued", count: 4, fromPrevious: null, fromFirst: null },
        { name: "paid", count: 1, fromPrevious: 25, fromFirst: 25 },
      ],
      snapshot: true,
    });
    // One snapshot holds the report's own total and every step (ADR-0636).
    expect((store as unknown as { snapshots: number }).snapshots - before).toBe(1);
    // On the record path each step is the viewer's own list, drained and counted, and the window is
    // applied to each record's own created_at: the same counts, said to be read record by record —
    // and read, with the run's own drain, in one snapshot (ADR-0646).
    const beforeMemory = (store as unknown as { snapshots: number }).snapshots;
    const viaMemory = await run(memory, "invoicePipeline");
    expect(viaMemory.json["funnel"]).toEqual({
      ...(res.json["funnel"] as Record<string, unknown>),
      path: "memory",
      memoryReason: "pushdown_disabled",
      snapshot: true,
    });
    expect((store as unknown as { snapshots: number }).snapshots - beforeMemory).toBe(1);
    // The report's own total is every record its filters match; only the steps are windowed.
    expect(viaMemory.json["totals"]).toEqual({ count: { count: 6 } });
  });

  it("refuses a funnel whose step addresses rows by a field the viewer may not read", async () => {
    const { database, run } = await declaredHarness({
      byAge: {
        kind: "funnel",
        entity: "Employee",
        steps: [
          { name: "active", filter: { field: "status", operator: "eq", value: "active" } },
          {
            name: "older",
            filter: { field: "date_of_birth", operator: "lt", value: "1980-01-01" },
          },
        ],
      },
    });
    const res = await run(database, "byAge", "key-viewer");
    expect([res.status, res.json["error"]]).toEqual([403, "report_field_not_readable"]);
    // Someone who may read it is refused as the list would refuse the filter: it does not filter by it.
    const admin = await run(database, "byAge", "key-admin");
    expect([admin.status, admin.json["error"]]).toEqual([400, "report_filter_not_served"]);
  });

  it("cuts a cohort by month and places each record's activity in the period it fell in", async () => {
    const { database, memory, seed, run, accounts } = await declaredHarness({
      paidByIssueMonth: {
        kind: "cohort",
        entity: "Invoice",
        cohortField: "issue_date",
        cohortBucket: "month",
        retentionEvent: { field: "paid_at", operator: "is_not_null" },
        retentionBuckets: 3,
      },
    });
    const paid = (n: string, issue: string, paidAt: string) =>
      seed("Invoice", {
        account_id: accounts.zeta.id,
        invoice_number: n,
        state: "paid",
        document_type: "invoice",
        currency: "USD",
        subtotal: "1.000",
        tax_total: "0.000",
        total: "1.000",
        issue_date: issue,
        due_date: "2026-12-31",
        paid_at: paidAt,
      });
    await paid("INV-P1", "2026-10-05", "2026-10-20T10:00:00.000Z");
    await paid("INV-P2", "2026-10-07", "2026-12-02T10:00:00.000Z");
    await paid("INV-P3", "2026-11-01", "2026-11-30T23:00:00.000Z");
    const res = await run(database, "paidByIssueMonth");
    expect(res.status).toBe(200);
    const cohort = res.json["cohort"] as Record<string, unknown>;
    expect(cohort).toMatchObject({
      computed: true,
      cohortField: "issue_date",
      activityField: "paid_at",
      bucket: "month",
      retentionBuckets: 3,
      cohortsShown: 4,
      cohortsTotal: 4,
      withoutCohortDate: 0,
      truncated: false,
    });
    const rows = cohort["rows"] as { cohort: string; size: number; cells: { count: number }[] }[];
    expect(rows.map((r) => [r.cohort, r.size, r.cells.map((c) => c.count)])).toEqual([
      ["2025-06", 1, [0, 0, 0]],
      ["2026-10", 2, [1, 0, 1]],
      ["2026-11", 2, [1, 0, 0]],
      ["2026-12", 3, [0, 0, 0]],
    ]);
    expect(rows[1]).toMatchObject({ withoutEvent: 0, beforeCohort: 0, beyondWindow: 0 });
    expect(rows[3]).toMatchObject({ withoutEvent: 3 });
    expect(cohort).toMatchObject({ path: "database", earlier: false, range: { before: null } });
    // The record path cuts the same cohorts from the run's own records by the builder's own bucket.
    const viaMemory = await run(memory, "paidByIssueMonth");
    expect(viaMemory.json["cohort"]).toEqual({
      ...cohort,
      path: "memory",
      memoryReason: "pushdown_disabled",
      snapshot: false,
    });
  });

  it("shows an earlier range of cohorts when asked, and refuses a period that is not one", async () => {
    const { database, memory, run } = await declaredHarness({
      byIssueMonth: {
        kind: "cohort",
        entity: "Invoice",
        cohortField: "issue_date",
        cohortBucket: "month",
        retentionEvent: { field: "paid_at", operator: "is_not_null" },
        retentionBuckets: 2,
      },
    });
    for (const server of [database, memory]) {
      const res = await run(server, "byIssueMonth", "key-acct", "?cohortsBefore=2026-12");
      expect(res.status).toBe(200);
      const cohort = res.json["cohort"] as Record<string, unknown>;
      const rows = cohort["rows"] as { cohort: string }[];
      expect(rows.map((r) => r.cohort)).toEqual(["2025-06", "2026-11"]);
      // A bounded range leaves out the records with no cohort date, so it does not count them.
      expect(cohort).toMatchObject({
        range: { before: "2026-12" },
        withoutCohortDate: null,
        earlier: false,
      });
    }
    const bad = await run(database, "byIssueMonth", "key-acct", "?cohortsBefore=2026-11-01");
    expect([bad.status, bad.json["error"]]).toEqual([400, "report_request_invalid"]);
  });

  it("refuses a cohort cut by a date the viewer may not read", async () => {
    const { database, run } = await declaredHarness({
      byBirth: {
        kind: "cohort",
        entity: "Employee",
        cohortField: "date_of_birth",
        cohortBucket: "year",
        retentionEvent: { field: "created_at", operator: "is_not_null" },
      },
    });
    const res = await run(database, "byBirth", "key-viewer");
    expect([res.status, res.json["error"]]).toEqual([403, "report_field_not_readable"]);
  });

  it("compares a KPI over its own time field with no sparkline", async () => {
    const { database, run } = await declaredHarness({
      k: {
        kind: "kpi",
        entity: "Invoice",
        measure: { name: "invoices", kind: "count" },
        timeField: "issue_date",
        comparison: { period: "prev_month" },
      },
    });
    const res = await run(database, "k");
    const kpi = res.json["kpi"] as Record<string, unknown>;
    expect(kpi["comparison"]).toMatchObject({
      computed: true,
      timeField: "issue_date",
      current: { from: "2026-12-01", to: "2026-12-24", value: { count: 3 } },
      previous: { from: "2026-11-01", to: "2026-11-24", value: { count: 1 } },
    });
    expect(kpi["sparkline"]).toBeUndefined();
  });
});

describe("saved reports of kind pivot, funnel and cohort, run as the viewer (ADR-0636)", () => {
  async function request(
    server: OperateHttpServer,
    method: string,
    url: string,
    key: string,
    body?: unknown,
  ) {
    const res = await server.dispatch(
      {
        method,
        url,
        headers: {
          "x-api-key": key,
          host: "api.example.com",
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        remoteAddress: "203.0.113.1",
      },
      body === undefined ? null : new TextEncoder().encode(JSON.stringify(body)),
    );
    const text = res.body === null ? "" : new TextDecoder().decode(res.body);
    return {
      status: res.status,
      json: text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : {},
    };
  }

  const withoutWhere = (v: unknown) => ({
    ...(v as Record<string, unknown>),
    path: null,
    snapshot: null,
    memoryReason: null,
  });

  it("lays out two row fields by a column field with margins, the same on both paths", async () => {
    const { database, memory, seed } = await harness({ snapshots: true });
    await seedInvoices(seed);
    const definition = {
      ...BASE,
      groupBy: [{ field: "state" }, { field: "account_id" }, { field: "currency" }],
      aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
      limit: 5000,
      kind: "pivot",
      pivot: { rows: 2 },
    };
    const viaDatabase = await send(database, "key-acct", { definition });
    const viaMemory = await send(memory, "key-acct", { definition });
    expect(viaDatabase.status).toBe(200);
    const pivot = viaDatabase.json["pivot"] as Record<string, unknown>;
    expect(withoutWhere(pivot)).toEqual(withoutWhere(viaMemory.json["pivot"]));
    // The cells, the margins and the report's own total were read in one snapshot.
    expect([pivot["path"], pivot["snapshot"]]).toEqual(["database", true]);
    expect(pivot).toMatchObject({
      rowKeys: ["state", "account_id"],
      columnKeys: ["currency"],
      marginsComplete: true,
      grandTotal: viaDatabase.json["totals"],
    });
    const rows = pivot["rows"] as { keys: unknown[]; total: Record<string, unknown> }[];
    expect(rows.map((r) => [r.keys[0], r.total["count"]])).toEqual([
      ["draft", { count: 1 }],
      ["sent", { count: 2 }],
      ["sent", { count: 2 }],
    ]);
  });

  it("counts a saved funnel's steps with the report's own total in one snapshot", async () => {
    const { database, memory, seed, store } = await harness({ snapshots: true });
    await seedInvoices(seed);
    const definition = {
      ...BASE,
      aggregates: [{ fn: "count" }],
      kind: "funnel",
      funnel: {
        steps: [
          { name: "open", filters: [{ field: "state", op: "in", value: "sent,draft" }] },
          { name: "sent", filters: [{ field: "state", op: "eq", value: "sent" }] },
        ],
        window: null,
      },
    };
    const before = (store as unknown as { snapshots: number }).snapshots;
    const res = await send(database, "key-acct", { definition });
    expect(res.status).toBe(200);
    expect((store as unknown as { snapshots: number }).snapshots - before).toBe(1);
    expect(res.json["totals"]).toEqual({ count: { count: 5 } });
    expect(res.json["funnel"]).toMatchObject({
      computed: true,
      path: "database",
      snapshot: true,
      window: null,
      steps: [
        { name: "open", count: 5 },
        { name: "sent", count: 4, fromPrevious: 80 },
      ],
    });
    const viaMemory = await send(memory, "key-acct", { definition });
    expect(withoutWhere(viaMemory.json["funnel"])).toEqual(withoutWhere(res.json["funnel"]));
  });

  it("cuts a saved cohort by month, the same on both paths", async () => {
    const { database, memory, seed } = await harness();
    await seedInvoices(seed);
    const definition = {
      ...BASE,
      groupBy: [{ field: "issue_date", bucket: "month" }],
      aggregates: [{ fn: "count" }],
      limit: 5000,
      kind: "cohort",
      cohort: { activityField: "created_at", retentionFilters: [], retentionBuckets: 2 },
    };
    const res = await send(database, "key-acct", { definition });
    expect(res.status).toBe(200);
    const cohort = res.json["cohort"] as Record<string, unknown>;
    const rows = cohort["rows"] as { cohort: string; size: number; cells: { count: number }[] }[];
    expect(rows.map((r) => [r.cohort, r.size, r.cells.map((c) => c.count)])).toEqual([
      ["2025-06", 1, [1, 0]],
      ["2026-11", 1, [1, 0]],
      ["2026-12", 3, [3, 0]],
    ]);
    const viaMemory = await send(memory, "key-acct", { definition });
    expect(withoutWhere(viaMemory.json["cohort"])).toEqual(withoutWhere(cohort));
  });

  it("refuses a definition whose shape is not the one its kind lays out", async () => {
    const { database } = await harness();
    const refusal = async (definition: Record<string, unknown>) => {
      const res = await send(database, "key-acct", { definition: { ...BASE, ...definition } });
      return [res.status, res.json["error"]];
    };
    const count = [{ fn: "count" }];
    // A table groups by two things at most; only a pivot takes more.
    expect(
      await refusal({
        groupBy: [{ field: "state" }, { field: "currency" }, { field: "account_id" }],
        aggregates: count,
      }),
    ).toEqual([400, "report_definition_invalid"]);
    expect(
      await refusal({ groupBy: [{ field: "state" }], aggregates: count, pivot: { rows: 1 } }),
    ).toEqual([400, "report_definition_invalid"]);
    // A pivot of two row fields needs a column field after them.
    expect(
      await refusal({
        groupBy: [{ field: "state" }, { field: "currency" }],
        aggregates: count,
        kind: "pivot",
        pivot: { rows: 2 },
      }),
    ).toEqual([400, "report_definition_invalid"]);
    expect(
      await refusal({
        aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
        kind: "funnel",
        funnel: {
          steps: [
            { name: "a", filters: [{ field: "state", op: "eq", value: "sent" }] },
            { name: "b", filters: [{ field: "state", op: "eq", value: "paid" }] },
          ],
          window: null,
        },
      }),
    ).toEqual([400, "report_definition_invalid"]);
    expect(
      await refusal({
        groupBy: [{ field: "issue_date", bucket: "month" }],
        aggregates: count,
        kind: "cohort",
        cohort: { activityField: "state", retentionFilters: [], retentionBuckets: 3 },
      }),
    ).toEqual([400, "report_field_not_reportable"]);
  });

  it("saves a funnel and runs it as another viewer it is shared with", async () => {
    const { database, seed } = await harness();
    await seedInvoices(seed);
    const saved = await request(database, "POST", "/v1/report-builder/reports", "key-acct", {
      name: "Pipeline",
      sharing: "entity_readers",
      definition: {
        ...BASE,
        aggregates: [{ fn: "count" }],
        kind: "funnel",
        funnel: {
          steps: [
            { name: "open", filters: [{ field: "state", op: "in", value: "sent,draft" }] },
            { name: "sent", filters: [{ field: "state", op: "eq", value: "sent" }] },
          ],
          window: "P30D",
        },
      },
    });
    expect(saved.status).toBe(201);
    expect(saved.json["definition"]).toMatchObject({ kind: "funnel" });
    const id = saved.json["id"] as string;
    const run = await request(database, "GET", `/v1/report-builder/reports/${id}/run`, "key-admin");
    expect(run.status).toBe(200);
    // The window reaches back thirty days from the run, so INV-1 (created 3 November) and the 2025
    // invoice are outside it.
    expect(run.json["funnel"]).toMatchObject({
      computed: true,
      window: { declared: "P30D", field: "created_at" },
      steps: [
        { name: "open", count: 3 },
        { name: "sent", count: 2 },
      ],
    });
    const bad = await request(
      database,
      "GET",
      `/v1/report-builder/reports/${id}/run?cohortsBefore=2026-01`,
      "key-admin",
    );
    expect([bad.status, bad.json["error"]]).toEqual([400, "report_request_invalid"]);
  });

  it("pages back through cohorts past the latest sixty", async () => {
    for (const pushdown of [true, false]) {
      const { database, memory, seed } = await harness();
      const server = pushdown ? database : memory;
      const acme = await seed("Account", {
        name: "Acme",
        billing_email: "ap@acme.example",
        status: "active",
      });
      for (let i = 0; i < 62; i += 1) {
        const day = new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);
        await seed("Invoice", {
          account_id: acme.id,
          invoice_number: `INV-${i.toString()}`,
          state: "sent",
          document_type: "invoice",
          currency: "USD",
          subtotal: "1.000",
          tax_total: "0.000",
          total: "1.000",
          issue_date: day,
          due_date: "2026-12-31",
        });
      }
      const saved = await request(server, "POST", "/v1/report-builder/reports", "key-acct", {
        name: "Daily",
        sharing: "private",
        definition: {
          ...BASE,
          groupBy: [{ field: "issue_date", bucket: "day" }],
          aggregates: [{ fn: "count" }],
          limit: 5000,
          kind: "cohort",
          cohort: { activityField: "issue_date", retentionFilters: [], retentionBuckets: 1 },
        },
      });
      const id = saved.json["id"] as string;
      const latest = await request(
        server,
        "GET",
        `/v1/report-builder/reports/${id}/run`,
        "key-acct",
      );
      const first = latest.json["cohort"] as { rows: { cohort: string }[] } & Record<
        string,
        unknown
      >;
      expect(first).toMatchObject({ cohortsShown: 60, earlier: true, truncated: true });
      expect(first.rows[0]!.cohort).toBe("2026-01-03");
      const older = await request(
        server,
        "GET",
        `/v1/report-builder/reports/${id}/run?cohortsBefore=2026-01-03`,
        "key-acct",
      );
      const page = older.json["cohort"] as { rows: { cohort: string; size: number }[] } & Record<
        string,
        unknown
      >;
      expect(page.rows.map((r) => r.cohort)).toEqual(["2026-01-01", "2026-01-02"]);
      expect(page).toMatchObject({ earlier: false, withoutCohortDate: null });
    }
  });
});

describe("pivot subtotals, margin reads, grid exports, a funnel read at one moment and its window field (ADR-0646)", () => {
  async function get(server: OperateHttpServer, url: string, key = "key-acct") {
    const res = await server.dispatch(
      {
        method: "GET",
        url,
        headers: { "x-api-key": key, host: "api.example.com" },
        remoteAddress: "203.0.113.1",
      },
      null,
    );
    const text = res.body === null ? "" : new TextDecoder().decode(res.body);
    return { status: res.status, text: text.replace(/^\uFEFF/, "") };
  }
  async function save(server: OperateHttpServer, name: string, definition: unknown) {
    const res = await server.dispatch(
      {
        method: "POST",
        url: "/v1/report-builder/reports",
        headers: {
          "x-api-key": "key-acct",
          host: "api.example.com",
          "content-type": "application/json",
        },
        remoteAddress: "203.0.113.1",
      },
      new TextEncoder().encode(JSON.stringify({ name, sharing: "private", definition })),
    );
    const body = JSON.parse(new TextDecoder().decode(res.body!)) as Record<string, unknown>;
    expect(res.status).toBe(201);
    return body["id"] as string;
  }
  const accountant = {
    principalId: ACCOUNTANT,
    tenantId: TENANT,
    principalKind: "user" as const,
    authScheme: "api_key_header" as const,
    grantedScopes: ["erp_accountant"],
    mfaProofAgeSeconds: null,
    resolvedAt: NOW.toISOString(),
  };
  const lines = (csv: string) => csv.trim().split("\r\n");

  const TWO_ROWS = {
    ...BASE,
    groupBy: [{ field: "state" }, { field: "account_id" }, { field: "currency" }],
    aggregates: [{ fn: "count" }, { fn: "avg", field: "total" }],
    limit: 5000,
    kind: "pivot",
    pivot: { rows: 2 },
  };

  it("reads a subtotal per first row field as its own grouping, the same on both paths", async () => {
    const { database, memory, seed } = await harness({ snapshots: true });
    await seedInvoices(seed);
    const viaDatabase = await send(database, "key-acct", { definition: TWO_ROWS });
    const viaMemory = await send(memory, "key-acct", { definition: TWO_ROWS });
    expect(viaDatabase.status).toBe(200);
    const pivot = viaDatabase.json["pivot"] as Record<string, unknown>;
    const memoryPivot = viaMemory.json["pivot"] as Record<string, unknown>;
    const strip = (v: Record<string, unknown>) => ({ ...v, path: null, snapshot: null });
    expect(strip(pivot)).toEqual(strip(memoryPivot));
    expect(pivot["subtotalsComplete"]).toBe(true);
    const subtotals = pivot["subtotals"] as {
      keys: unknown[];
      cells: (Record<string, unknown> | null)[];
      total: Record<string, unknown>;
    }[];
    expect(subtotals.map((s) => s.keys)).toEqual([["draft"], ["sent"]]);
    // The subtotal is the report grouped by state and currency, and by state alone — never the rows
    // added up: the average over every sent USD invoice is not the mean of the two rows' averages.
    const byStateCurrency = await send(database, "key-acct", {
      definition: {
        ...BASE,
        groupBy: [{ field: "state" }, { field: "currency" }],
        aggregates: TWO_ROWS.aggregates,
        limit: 100,
      },
    });
    const byState = await send(database, "key-acct", {
      definition: {
        ...BASE,
        groupBy: [{ field: "state" }],
        aggregates: TWO_ROWS.aggregates,
        limit: 100,
      },
    });
    const groups = byStateCurrency.json["rows"] as {
      keys: Record<string, unknown>;
      values: Record<string, unknown>;
    }[];
    const columns = pivot["columns"] as { keys: unknown[] }[];
    const sent = subtotals[1]!;
    columns.forEach((c, i) => {
      const g = groups.find((x) => x.keys["state"] === "sent" && x.keys["currency"] === c.keys[0]);
      expect(sent.cells[i]).toEqual(g?.values ?? null);
    });
    const stateRows = byState.json["rows"] as {
      keys: Record<string, unknown>;
      values: Record<string, unknown>;
    }[];
    expect(sent.total).toEqual(stateRows.find((x) => x.keys["state"] === "sent")!.values);
    const usd = columns.findIndex((c) => c.keys[0] === "USD");
    expect(sent.cells[usd]).toMatchObject({
      count: { count: 3 },
      "avg:total": { byCurrency: [{ currency: "USD", value: "49.05567" }] },
    });
    // And how far each margin grouping looked, against the raised ceiling.
    expect(pivot["marginReads"]).toEqual({
      ceiling: PIVOT_MARGIN_GROUP_CEILING,
      pageSize: REPORT_GROUP_CEILING,
      rows: { read: 3, total: 3, stopped: "all_groups_read" },
      columns: { read: 3, total: 3, stopped: "all_groups_read" },
      subtotalCells: { read: 3, total: 3, stopped: "all_groups_read" },
      subtotalTotals: { read: 2, total: 2, stopped: "all_groups_read" },
      subtotalLevels: [
        {
          level: 1,
          cells: { read: 3, total: 3, stopped: "all_groups_read" },
          totals: { read: 2, total: 2, stopped: "all_groups_read" },
        },
      ],
    });
  });

  it("shows no subtotals with one row field", async () => {
    const { database, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(database, "key-acct", {
      definition: {
        ...TWO_ROWS,
        groupBy: [{ field: "state" }, { field: "currency" }],
        pivot: { rows: 1 },
      },
    });
    expect(res.json["pivot"]).toMatchObject({ subtotals: null, subtotalsComplete: true });
    expect(res.json["pivot"]).not.toHaveProperty("marginReads.subtotalCells");
  });

  it("reads a subtotal at each level of three row fields, the same on both paths (ADR-0656)", async () => {
    const { database, memory, seed } = await harness({ snapshots: true });
    await seedInvoices(seed);
    const THREE_ROWS = {
      ...BASE,
      groupBy: [
        { field: "state" },
        { field: "document_type" },
        { field: "account_id" },
        { field: "currency" },
      ],
      aggregates: [{ fn: "count" }, { fn: "avg", field: "total" }],
      limit: 5000,
      kind: "pivot",
      pivot: { rows: 3 },
    };
    const viaDatabase = await send(database, "key-acct", { definition: THREE_ROWS });
    const viaMemory = await send(memory, "key-acct", { definition: THREE_ROWS });
    expect(viaDatabase.status).toBe(200);
    const pivot = viaDatabase.json["pivot"] as Record<string, unknown>;
    const strip = (v: Record<string, unknown>) => ({ ...v, path: null, snapshot: null });
    expect(strip(pivot)).toEqual(strip(viaMemory.json["pivot"] as Record<string, unknown>));
    expect(pivot["subtotalsComplete"]).toBe(true);
    const subtotals = pivot["subtotals"] as {
      level: number;
      keys: unknown[];
      total: Record<string, unknown>;
    }[];
    // After each (state, document type) prefix its level-2 subtotal, and after each state its level 1.
    expect(subtotals.map((s) => s.level)).toContain(2);
    expect(subtotals.filter((s) => s.level === 1).map((s) => s.keys)).toEqual([
      ["draft"],
      ["sent"],
    ]);
    const rows = pivot["rows"] as { keys: unknown[] }[];
    const prefixes = [...new Set(rows.map((r) => JSON.stringify(r.keys.slice(0, 2))))];
    expect(subtotals.filter((s) => s.level === 2).map((s) => JSON.stringify(s.keys))).toEqual(
      prefixes,
    );
    // A level-2 total is the report grouped by state and document type, never the rows added up.
    const byPrefix = await send(database, "key-acct", {
      definition: {
        ...BASE,
        groupBy: [{ field: "state" }, { field: "document_type" }],
        aggregates: THREE_ROWS.aggregates,
        limit: 100,
      },
    });
    const groups = byPrefix.json["rows"] as {
      keys: Record<string, unknown>;
      values: Record<string, unknown>;
    }[];
    for (const s of subtotals.filter((x) => x.level === 2)) {
      const g = groups.find(
        (x) => x.keys["state"] === s.keys[0] && x.keys["document_type"] === s.keys[1],
      );
      expect(s.total).toEqual(g!.values);
    }
    const reads = pivot["marginReads"] as { subtotalLevels: { level: number }[] };
    expect(reads.subtotalLevels.map((l) => l.level)).toEqual([1, 2]);
    // And the export lays both levels out, the deeper first.
    const id = await save(database, "Three", { ...THREE_ROWS, aggregates: [{ fn: "count" }] });
    const out = lines((await get(database, `/v1/report-builder/reports/${id}/export`)).text);
    const subtotalLines = out.filter((l) => l.includes(",Subtotal"));
    expect(subtotalLines.length).toBe(subtotals.length);
  });

  it("reads the subtotals of two row fields by two column fields, which a table's limit refused (ADR-0656)", async () => {
    const { database, memory, seed } = await harness({ snapshots: true });
    await seedInvoices(seed);
    const TWO_BY_TWO = {
      ...BASE,
      groupBy: [
        { field: "state" },
        { field: "account_id" },
        { field: "currency" },
        { field: "document_type" },
      ],
      aggregates: [{ fn: "count" }],
      limit: 5000,
      kind: "pivot",
      pivot: { rows: 2 },
    };
    const viaDatabase = await send(database, "key-acct", { definition: TWO_BY_TWO });
    const viaMemory = await send(memory, "key-acct", { definition: TWO_BY_TWO });
    expect([viaDatabase.status, viaMemory.status]).toEqual([200, 200]);
    const pivot = viaDatabase.json["pivot"] as Record<string, unknown>;
    expect(pivot["subtotalsComplete"]).toBe(true);
    expect((pivot["subtotals"] as unknown[]).length).toBeGreaterThan(0);
  });

  it("refuses a pivot of four row fields", async () => {
    const { database, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(database, "key-acct", {
      definition: {
        ...BASE,
        groupBy: [
          { field: "state" },
          { field: "document_type" },
          { field: "account_id" },
          { field: "invoice_number" },
          { field: "currency" },
        ],
        aggregates: [{ fn: "count" }],
        limit: 5000,
        kind: "pivot",
        pivot: { rows: 4 },
      },
    });
    expect(res.status).toBe(400);
  });

  it("exports a saved pivot as its grid, with subtotal and total lines", async () => {
    const { database, seed } = await harness({ snapshots: true });
    await seedInvoices(seed);
    const id = await save(database, "Pivot", {
      ...TWO_ROWS,
      aggregates: [{ fn: "count" }],
    });
    const res = await get(database, `/v1/report-builder/reports/${id}/export`);
    expect(res.status).toBe(200);
    const out = lines(res.text);
    expect(out[0]!.split(",").slice(-4)).toEqual(["EUR", "KWD", "USD", "Total"]);
    const tail = (l: string) => l.split(",").slice(-4);
    // draft·acme, the draft subtotal, sent·acme, sent·zeta, the sent subtotal, the totals line.
    expect(out).toHaveLength(7);
    expect(tail(out[1]!)).toEqual(["1", "", "", "1"]);
    expect(out[2]!.startsWith("draft,Subtotal,")).toBe(true);
    expect(out[5]!.startsWith("sent,Subtotal,")).toBe(true);
    expect(tail(out[5]!)).toEqual(["", "1", "3", "4"]);
    expect(out[6]!.startsWith("Total,,")).toBe(true);
    expect(tail(out[6]!)).toEqual(["1", "1", "3", "5"]);
  });

  it("writes money in a grid one line per currency, never added across currencies", async () => {
    const { database, seed } = await harness();
    await seedInvoices(seed);
    const id = await save(database, "Billed", {
      ...BASE,
      groupBy: [{ field: "state" }, { field: "document_type" }],
      aggregates: [{ fn: "sum", field: "total" }],
      limit: 5000,
      kind: "pivot",
      pivot: { rows: 1 },
    });
    const out = lines((await get(database, `/v1/report-builder/reports/${id}/export`)).text);
    expect(out[0]!.split(",").slice(1)).toEqual(["Totals currency", "invoice", "Total"]);
    expect(out.slice(1)).toEqual([
      "draft,EUR,10.250,10.250",
      "sent,KWD,7.125,7.125",
      "sent,USD,147.167,147.167",
      "Total,EUR,10.250,10.250",
      "Total,KWD,7.125,7.125",
      "Total,USD,147.167,147.167",
    ]);
  });

  it("exports a funnel as its steps and makes a would-be formula in a step name inert", async () => {
    const { database, seed } = await harness({ snapshots: true });
    await seedInvoices(seed);
    const id = await save(database, "Funnel", {
      ...BASE,
      aggregates: [{ fn: "count" }],
      kind: "funnel",
      funnel: {
        steps: [
          { name: '=HYPERLINK("x")', filters: [{ field: "state", op: "in", value: "sent,draft" }] },
          { name: "sent", filters: [{ field: "state", op: "eq", value: "sent" }] },
        ],
        window: null,
      },
    });
    const out = lines((await get(database, `/v1/report-builder/reports/${id}/export`)).text);
    expect(out).toEqual([
      "Step,Count,% of previous step,% of first step",
      `"'=HYPERLINK(""x"")",5,,`,
      "sent,4,80,80",
    ]);
  });

  it("exports a cohort as its grid, in Arabic when asked", async () => {
    const { database, seed } = await harness();
    await seedInvoices(seed);
    const id = await save(database, "Cohort", {
      ...BASE,
      groupBy: [{ field: "issue_date", bucket: "month" }],
      aggregates: [{ fn: "count" }],
      limit: 5000,
      kind: "cohort",
      cohort: { activityField: "created_at", retentionFilters: [], retentionBuckets: 2 },
    });
    const en = lines((await get(database, `/v1/report-builder/reports/${id}/export`)).text);
    expect(en).toEqual([
      "Cohort,Size,Period 0,Period 1,Before the cohort,Beyond the periods shown,Without the activity,Period 0 %,Period 1 %",
      "2025-06,1,1,0,0,0,0,100,0",
      "2026-11,1,1,0,0,0,0,100,0",
      "2026-12,3,3,0,0,0,0,100,0",
    ]);
    const ar = lines(
      (await get(database, `/v1/report-builder/reports/${id}/export?locale=ar`)).text,
    );
    expect(ar[0]!.startsWith("المجموعة,الحجم,الفترة 0")).toBe(true);
    expect(ar[0]!.endsWith("الفترة 0 ٪,الفترة 1 ٪")).toBe(true);
    // A cohort range is taken on the export as on the run, and refused there by the same rule.
    const older = await get(
      database,
      `/v1/report-builder/reports/${id}/export?cohortsBefore=2026-12`,
    );
    expect(
      lines(older.text)
        .slice(1)
        .map((l) => l.split(",")[0]),
    ).toEqual(["2025-06", "2026-11"]);
    const bad = await get(database, `/v1/report-builder/reports/${id}/export?cohortsBefore=2026`);
    expect(bad.status).toBe(400);
  });

  it("delivers a scheduled saved report and a declared one as their grids", async () => {
    const core = await loadBuiltinPack("erp-core");
    const manifest = ManifestSchema.parse({
      ...core,
      reports: {
        invoiceFunnel: {
          kind: "funnel",
          entity: "Invoice",
          steps: [
            { name: "any", filter: { field: "state", operator: "in", values: ["sent", "draft"] } },
            { name: "sent", filter: { field: "state", operator: "eq", value: "sent" } },
          ],
          timeWindow: "P5Y",
        },
      },
    });
    const { database, seed } = await harness({ manifest, snapshots: true });
    await seedInvoices(seed);
    const runner = database.reportBuilderRunner!;
    const id = await save(database, "Pivot", { ...TWO_ROWS, aggregates: [{ fn: "count" }] });
    const saved = (await (
      await database.dispatch(
        {
          method: "GET",
          url: `/v1/report-builder/reports/${id}`,
          headers: { "x-api-key": "key-acct", host: "api.example.com" },
          remoteAddress: "203.0.113.1",
        },
        null,
      )
    ).body)!;
    const report = JSON.parse(new TextDecoder().decode(saved)) as Parameters<
      typeof runner.runForDelivery
    >[1];
    const ran = await runner.runForDelivery(accountant, report, "req_t", null);
    expect(ran.kind).toBe("ran");
    if (ran.kind === "ran") expect(ran.csv).toContain(",Subtotal,");
    const declared = await runner.runDeclaredForDelivery(accountant, "invoiceFunnel", "req_d");
    expect(declared.kind).toBe("ran");
    if (declared.kind !== "ran") return;
    expect(lines(declared.csv(null))[0]).toBe("Step,Count,% of previous step,% of first step");
    expect(declared.body["funnel"]).toMatchObject({ computed: true });
    const machine = declared.machine(null);
    expect(machine.kind).toBe("ok");
    if (machine.kind === "ok") {
      expect(lines(machine.csv)[1]).toBe("any,5,,");
      expect(machine.json["funnel"]).toMatchObject({ computed: true });
    }
    // A stored delivery's CSV is written from the grid the body kept, and a body with no grid as
    // the long form it always was.
    const stored = JSON.parse(JSON.stringify(declared.body)) as unknown;
    expect(runner.declaredDeliveryCsv(stored, null)).toBe(declared.csv(null));
    const { funnel: _f, ...longForm } = declared.body;
    expect(lines(runner.declaredDeliveryCsv(longForm, null)!)[0]).toBe("Count");
  });

  it("refuses a funnel's steps on the record path where the store cannot read them at one moment", async () => {
    const { memory, seed } = await harness();
    await seedInvoices(seed);
    const res = await send(memory, "key-acct", {
      definition: {
        ...BASE,
        aggregates: [{ fn: "count" }],
        kind: "funnel",
        funnel: {
          steps: [
            { name: "open", filters: [{ field: "state", op: "in", value: "sent,draft" }] },
            { name: "sent", filters: [{ field: "state", op: "eq", value: "sent" }] },
          ],
          window: null,
        },
      },
    });
    expect(res.status).toBe(200);
    expect(res.json["funnel"]).toMatchObject({ computed: false, reason: "steps_not_one_moment" });
    // The report's own total is still read; only the steps are not counted at different moments.
    expect(res.json["totals"]).toEqual({ count: { count: 5 } });
  });

  it("bounds a funnel's window by a declared date field other than created_at", async () => {
    const { database, memory, seed } = await harness({ snapshots: true });
    await seedInvoices(seed);
    const definition = {
      ...BASE,
      aggregates: [{ fn: "count" }],
      kind: "funnel",
      funnel: {
        steps: [
          { name: "open", filters: [{ field: "state", op: "in", value: "sent,draft" }] },
          { name: "sent", filters: [{ field: "state", op: "eq", value: "sent" }] },
        ],
        window: "P1M",
        windowField: "issue_date",
      },
    };
    const res = await send(database, "key-acct", { definition });
    expect(res.status).toBe(200);
    // Issued since 2026-11-23: INV-2, INV-3 and INV-5 (INV-1 was issued on the 3rd of November).
    expect(res.json["funnel"]).toMatchObject({
      computed: true,
      window: { declared: "P1M", field: "issue_date", from: "2026-11-23" },
      steps: [
        { name: "open", count: 3 },
        { name: "sent", count: 2 },
      ],
    });
    const viaMemory = await send(memory, "key-acct", { definition });
    expect((viaMemory.json["funnel"] as Record<string, unknown>)["steps"]).toEqual(
      (res.json["funnel"] as Record<string, unknown>)["steps"],
    );
    const refused = async (patch: Record<string, unknown>, key = "key-acct", entity = "Invoice") =>
      send(database, key, {
        definition: { ...definition, entity, funnel: { ...definition.funnel, ...patch } },
      });
    const unknown = await refused({ windowField: "issued_on" });
    expect([unknown.status, unknown.json["error"]]).toEqual([400, "report_field_unknown"]);
    const notDate = await refused({ windowField: "currency" });
    expect([notDate.status, notDate.json["error"]]).toEqual([400, "report_field_not_reportable"]);
    const noWindow = await refused({ window: null });
    expect([noWindow.status, noWindow.json["error"]]).toEqual([400, "report_definition_invalid"]);
    // A field the viewer may not read is refused rather than bounded, as a filter on it would be.
    const employeeSteps = {
      steps: [
        { name: "all", filters: [{ field: "status", op: "eq", value: "active" }] },
        { name: "still", filters: [{ field: "status", op: "eq", value: "active" }] },
      ],
      windowField: "date_of_birth",
    };
    const hidden = await refused(employeeSteps, "key-viewer", "Employee");
    expect([hidden.status, hidden.json["error"]]).toEqual([403, "report_field_not_readable"]);
    const admin = await refused(employeeSteps, "key-admin", "Employee");
    expect(admin.status).toBe(200);
    expect(admin.json["funnel"]).toMatchObject({ window: { field: "date_of_birth" } });
  });
});
