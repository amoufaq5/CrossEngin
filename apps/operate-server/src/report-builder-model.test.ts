import type { ListConfig } from "@crossengin/operate-runtime";
import {
  MAX_SQL_NUMERIC_TEXT_LENGTH,
  SQL_NUMERIC_TEXT_PATTERN,
} from "@crossengin/operate-runtime-pg";
import { describe, expect, it } from "vitest";

import { loadBuiltinPack } from "./manifest-source.js";
import {
  REPORT_PLAN_REFUSALS,
  attachHops,
  averageUnits,
  bucketValue,
  compareGroupKeys,
  computeReport,
  csvCell,
  GROUP_KEY_NUMERAL_MAX_LENGTH,
  GROUP_KEY_NUMERAL_PATTERN,
  planReport,
  renderUnits,
  reportCsv,
  scaledUnits,
  type CsvHeadings,
  type ReportDefinition,
  type ReportPlan,
} from "./report-builder-model.js";

const INVOICE_LIST: ListConfig = {
  defaultLimit: 100,
  maxLimit: 500,
  defaultSort: [{ field: "due_date", direction: "asc" }],
  sortableFields: ["invoice_number", "account_id", "state", "total", "currency", "due_date"],
  filterableFields: ["invoice_number", "account_id", "state", "total", "currency", "due_date"],
  searchableFields: ["invoice_number"],
  fields: [
    "id",
    "invoice_number",
    "account_id",
    "state",
    "total",
    "currency",
    "due_date",
    "subtotal",
    "tax_total",
    "issue_date",
    "created_at",
  ],
};

function def(over: Partial<ReportDefinition>): ReportDefinition {
  return {
    entity: "Invoice",
    columns: [],
    filters: [],
    groupBy: [],
    aggregates: [],
    sort: [],
    limit: 100,
    ...over,
  };
}

async function plan(
  over: Partial<ReportDefinition>,
  withheld: Readonly<Record<string, readonly string[]>> = {},
) {
  const manifest = await loadBuiltinPack("erp-core");
  return planReport({
    definition: def(over),
    manifest,
    listConfig: INVOICE_LIST,
    withheldFor: (entity) => new Set(withheld[entity] ?? []),
  });
}

async function okPlan(
  over: Partial<ReportDefinition>,
  withheld: Readonly<Record<string, readonly string[]>> = {},
): Promise<ReportPlan> {
  const p = await plan(over, withheld);
  if (!p.ok) throw new Error(`${p.code}: ${p.detail}`);
  return p;
}

const INVOICES = [
  {
    id: "i1",
    account_id: "a1",
    currency: "USD",
    total: "100.000",
    state: "sent",
    due_date: "2026-11-02",
  },
  {
    id: "i2",
    account_id: "a1",
    currency: "USD",
    total: "50.500",
    state: "paid",
    due_date: "2026-11-20",
  },
  {
    id: "i3",
    account_id: "a1",
    currency: "EUR",
    total: "10.250",
    state: "sent",
    due_date: "2026-12-01",
  },
  {
    id: "i4",
    account_id: "a2",
    currency: "KWD",
    total: "7.125",
    state: "draft",
    due_date: "2026-12-15",
  },
];

describe("planning a report (ADR-0578)", () => {
  it("plans invoices grouped by customer and currency with sums", async () => {
    const p = await okPlan({
      groupBy: [{ field: "account_id", via: "name" }, { field: "currency" }],
      aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
    });
    expect(p.mode).toBe("grouped");
    expect(p.groups.map((g) => g.key)).toEqual(["account_id.name", "currency"]);
    expect(p.aggregates.map((a) => [a.key, a.measure])).toEqual([
      ["count", "count"],
      ["sum:total", "money"],
    ]);
    expect(p.currencyField).toBe("currency");
  });

  it("refuses a filter the entity's list does not serve, as the list would", async () => {
    const p = await plan({
      columns: [{ field: "invoice_number" }],
      filters: [{ field: "subtotal", op: "gt", value: "1" }],
    });
    expect(p.ok === false && p.code).toBe("report_filter_not_served");
  });

  it("renders a served filter into the list grammar's own key", async () => {
    const p = await okPlan({
      columns: [{ field: "invoice_number" }],
      filters: [
        { field: "total", op: "gte", value: "50" },
        { field: "state", op: "eq", value: "sent" },
      ],
    });
    expect(p.listQuery).toEqual({ "total[gte]": "50", state: "sent" });
  });

  it("withholds and names a column the viewer may not read, and refuses grouping, filtering or sorting by it", async () => {
    const shown = await okPlan(
      { columns: [{ field: "invoice_number" }, { field: "total" }] },
      { Invoice: ["total"] },
    );
    expect(shown.columns.find((c) => c.key === "total")?.withheld).toBe("field_not_readable");
    expect(shown.withheld).toEqual([
      { key: "total", entity: "Invoice", field: "total", reason: "field_not_readable" },
    ]);
    const grouped = await plan(
      { groupBy: [{ field: "state" }], aggregates: [{ fn: "count" }] },
      { Invoice: ["state"] },
    );
    expect(grouped.ok === false && [grouped.status, grouped.code]).toEqual([
      403,
      "report_field_not_readable",
    ]);
    const filtered = await plan(
      {
        columns: [{ field: "invoice_number" }],
        filters: [{ field: "state", op: "eq", value: "sent" }],
      },
      { Invoice: ["state"] },
    );
    expect(filtered.ok === false && filtered.code).toBe("report_field_not_readable");
    const sorted = await plan(
      {
        columns: [{ field: "invoice_number" }, { field: "total" }],
        sort: [{ key: "total", direction: "desc" }],
      },
      { Invoice: ["total"] },
    );
    expect(sorted.ok === false && sorted.code).toBe("report_field_not_readable");
  });

  it("withholds a money total when the currency it is kept by is not readable", async () => {
    const p = await okPlan(
      { aggregates: [{ fn: "sum", field: "total" }] },
      { Invoice: ["currency"] },
    );
    expect(p.aggregates[0]?.withheld).toBe("currency_not_readable");
  });

  it("withholds a column read through a reference whose target field the viewer may not read", async () => {
    const p = await okPlan(
      { columns: [{ field: "account_id", via: "billing_email" }] },
      { Account: ["billing_email"] },
    );
    expect(p.columns[0]?.withheld).toBe("target_field_not_readable");
    expect(p.withheld[0]).toMatchObject({ entity: "Account", field: "billing_email" });
  });

  it("refuses what a field's kind does not allow", async () => {
    const sumText = await plan({ aggregates: [{ fn: "sum", field: "invoice_number" }] });
    expect(sumText.ok === false && sumText.code).toBe("report_field_not_reportable");
    const instant = await plan({
      groupBy: [{ field: "created_at" }],
      aggregates: [{ fn: "count" }],
    });
    expect(instant.ok === false && instant.code).toBe("report_field_not_reportable");
    const viaNonRef = await plan({ columns: [{ field: "currency", via: "name" }] });
    expect(viaNonRef.ok === false && viaNonRef.code).toBe("report_field_not_reportable");
  });

  it("refuses an unknown field, an empty report, a mixed grouped report and a sort it does not show", async () => {
    expect((await plan({ columns: [{ field: "nope" }] })).ok === false).toBe(true);
    const empty = await plan({});
    expect(empty.ok === false && empty.code).toBe("report_definition_invalid");
    const mixed = await plan({
      columns: [{ field: "total" }],
      groupBy: [{ field: "state" }],
      aggregates: [{ fn: "count" }],
    });
    expect(mixed.ok === false && mixed.code).toBe("report_definition_invalid");
    const sort = await plan({
      columns: [{ field: "total" }],
      sort: [{ key: "state", direction: "asc" }],
    });
    expect(sort.ok === false && sort.code).toBe("report_sort_key_unknown");
  });

  it("refuses a transaction money total on an entity with no currency field", async () => {
    const manifest = await loadBuiltinPack("erp-core");
    const line = manifest.entities?.find((e) => e.name === "InvoiceLine");
    const money = line?.fields.find(
      (f) => f.type.kind === "decimal" && (f.type as { money?: string }).money === "transaction",
    );
    expect(money).toBeDefined();
    const p = planReport({
      definition: {
        ...def({ aggregates: [{ fn: "sum", field: money!.name }] }),
        entity: "InvoiceLine",
      },
      manifest,
      listConfig: { ...INVOICE_LIST, filterableFields: [] },
      withheldFor: () => new Set(),
    });
    expect(p.ok === false && p.code).toBe("report_money_currency_unknown");
  });

  it("names a refusal from its own vocabulary, each with a status", async () => {
    expect(REPORT_PLAN_REFUSALS).toContain("report_field_not_readable");
  });
});

describe("computing a report (ADR-0578)", () => {
  it("sums money per currency and never across currencies", async () => {
    const p = await okPlan({
      groupBy: [{ field: "account_id" }],
      aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
    });
    const r = computeReport(p, INVOICES);
    expect(
      r.groupedRows.map((g) => [g.keys["account_id"], g.values["count"], g.values["sum:total"]]),
    ).toEqual([
      [
        "a1",
        { count: 3 },
        {
          byCurrency: [
            { currency: "EUR", value: "10.250" },
            { currency: "USD", value: "150.500" },
          ],
        },
      ],
      ["a2", { count: 1 }, { byCurrency: [{ currency: "KWD", value: "7.125" }] }],
    ]);
    expect(r.totals["sum:total"]).toEqual({
      byCurrency: [
        { currency: "EUR", value: "10.250" },
        { currency: "KWD", value: "7.125" },
        { currency: "USD", value: "150.500" },
      ],
    });
  });

  it("groups by a date bucket and averages at two finer places", async () => {
    const p = await okPlan({
      groupBy: [{ field: "due_date", bucket: "month" }],
      aggregates: [{ fn: "avg", field: "total" }],
    });
    const r = computeReport(p, INVOICES);
    expect(r.groupedRows.map((g) => g.keys["due_date:month"])).toEqual(["2026-11", "2026-12"]);
    expect(r.groupedRows[0]?.values["avg:total"]).toEqual({
      byCurrency: [{ currency: "USD", value: "75.25000" }],
    });
  });

  it("says when the output is cut and how long it was, and keeps the totals over everything", async () => {
    const p = await okPlan({
      columns: [{ field: "invoice_number" }, { field: "currency" }],
      aggregates: [{ fn: "count" }],
      limit: 2,
    });
    const r = computeReport(p, INVOICES);
    expect([r.detailRows.length, r.rowsTotal, r.truncated]).toEqual([2, 4, true]);
    expect(r.totals["count"]).toEqual({ count: 4 });
  });

  it("orders a detail report with no sort by the list's default order, and keeps id order when that field is withheld (ADR-0598)", async () => {
    const p = await okPlan({ columns: [{ field: "invoice_number" }] });
    expect(p.sort).toEqual([{ key: "due_date", direction: "asc" }]);
    const shuffled = [INVOICES[3]!, INVOICES[1]!, INVOICES[0]!, INVOICES[2]!];
    expect(computeReport(p, shuffled).detailRows.map((r) => r.id)).toEqual([
      "i1",
      "i2",
      "i3",
      "i4",
    ]);
    const withheld = await okPlan(
      { columns: [{ field: "invoice_number" }] },
      { Invoice: ["due_date"] },
    );
    expect(withheld.sort).toEqual([]);
  });

  it("puts a row with no value last in a detail report, descending as well as ascending, as the list does (ADR-0598)", async () => {
    const rows = [...INVOICES, { id: "i0", currency: "USD", total: "1.000", state: "sent" }];
    for (const direction of ["asc", "desc"] as const) {
      const p = await okPlan({
        columns: [{ field: "invoice_number" }, { field: "due_date" }],
        sort: [{ key: "due_date", direction }],
      });
      expect(computeReport(p, rows).detailRows.at(-1)?.id).toBe("i0");
    }
  });

  it("counts a value it cannot read rather than guessing it", async () => {
    const p = await okPlan({ aggregates: [{ fn: "sum", field: "total" }] });
    const r = computeReport(p, [...INVOICES, { id: "bad", currency: "USD", total: "n/a" }]);
    expect(r.unreadableValues).toBe(1);
  });

  it("sorts a grouped report by a total, descending", async () => {
    const p = await okPlan({
      groupBy: [{ field: "state" }],
      aggregates: [{ fn: "count" }],
      sort: [{ key: "count", direction: "desc" }],
    });
    const r = computeReport(p, INVOICES);
    expect(r.groupedRows[0]?.keys["state"]).toBe("sent");
  });

  it("fills a hop from the records read through it, and names a target the viewer cannot read", async () => {
    const p = await okPlan({
      groupBy: [{ field: "account_id", via: "name" }],
      aggregates: [{ fn: "count" }],
    });
    const r = computeReport(p, INVOICES);
    expect([...(r.hopIds.get("Account") ?? [])].sort()).toEqual(["a1", "a2"]);
    const done = attachHops(p, r, {
      answers: new Map([
        [
          "Account",
          new Map([
            ["a1", { kind: "found" as const, record: { name: "Acme" } }],
            ["a2", { kind: "absent" as const }],
          ]),
        ],
      ]),
    });
    expect(done.groupedRows.map((g) => g.labels["account_id.name"])).toEqual(["Acme", null]);
    const refused = attachHops(p, r, {
      answers: new Map([["Account", new Map([["a1", { kind: "refused" as const }]])]]),
    });
    expect(refused.targetsRefused).toEqual(["Account"]);
    expect(refused.hopsUnread).toBe(1);
  });
});

describe("arithmetic and CSV", () => {
  it("is exact decimal arithmetic", () => {
    expect(scaledUnits("10.125", 3)).toBe(10125n);
    expect(renderUnits(-5n, 3)).toBe("-0.005");
    expect(averageUnits(10n, 3, 0)).toBe("3.33");
    expect(averageUnits(-10n, 3, 0)).toBe("-3.33");
    expect(bucketValue("2026-12-23T10:00:00.000Z", "year")).toBe("2026");
    expect(bucketValue("not a date", "day")).toBeNull();
  });

  it("makes a would-be formula inert and keeps a negative amount a number", () => {
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("-10.250")).toBe("-10.250");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
  });

  it("writes a money total one line per currency, and leaves a withheld column out", async () => {
    const heads: CsvHeadings = {
      column: (c) => c.key,
      group: (g) => g.key,
      groupLabel: (g) => `${g.key} label`,
      aggregate: (a) => a.key,
      currency: "Currency",
      total: "Total",
      functionalCurrency: "functional",
    };
    const grouped = await okPlan({
      groupBy: [{ field: "account_id" }],
      aggregates: [{ fn: "count" }, { fn: "sum", field: "total" }],
    });
    const r = computeReport(grouped, INVOICES);
    const csv = reportCsv(
      grouped,
      attachHops(grouped, r, { answers: new Map() }),
      r.totals,
      heads,
    ).split("\r\n");
    expect(csv[0]).toBe("account_id,Currency,count,sum:total");
    expect(csv).toContain("a1,EUR,3,10.250");
    expect(csv).toContain("a1,USD,3,150.500");
    expect(csv).toContain("Total,KWD,4,7.125");
    const detail = await okPlan(
      { columns: [{ field: "invoice_number" }, { field: "total" }] },
      { Invoice: ["total"] },
    );
    const d = computeReport(detail, [{ id: "i1", invoice_number: "=1+1", total: "1.000" }]);
    expect(reportCsv(detail, attachHops(detail, d, { answers: new Map() }), d.totals, heads)).toBe(
      "invoice_number\r\n'=1+1",
    );
  });
});

describe("group-key order, one rule on both paths (ADR-0620)", () => {
  it("reads a numeral by the same pattern and length bound as the database", () => {
    expect(GROUP_KEY_NUMERAL_PATTERN).toBe(SQL_NUMERIC_TEXT_PATTERN);
    expect(GROUP_KEY_NUMERAL_MAX_LENGTH).toBe(MAX_SQL_NUMERIC_TEXT_LENGTH);
  });

  it("puts every numeral before every other key, numerals by value, the rest by byte order, none last", () => {
    const keys = ["abc", "10", null, "B", "9", "-2.5", "1e1", "10.0", "Ä", "_x", " 7", "+3"];
    expect([...keys].sort(compareGroupKeys)).toEqual([
      "-2.5",
      "9",
      "10",
      "10.0",
      "1e1",
      " 7",
      "+3",
      "B",
      "_x",
      "abc",
      "Ä",
      null,
    ]);
  });

  it("is a total order: antisymmetric and transitive over a mixed column", () => {
    const keys = ["9", "10", "B", "abc", "1.5", "-1", "1e3", "0.0", "a10", "", null, "zz"];
    for (const a of keys)
      for (const b of keys) {
        expect(Math.sign(compareGroupKeys(a, b)) + Math.sign(compareGroupKeys(b, a))).toBe(0);
        for (const c of keys) {
          if (compareGroupKeys(a, b) <= 0 && compareGroupKeys(b, c) <= 0)
            expect(compareGroupKeys(a, c)).toBeLessThanOrEqual(0);
        }
      }
  });

  it("reads numbers and booleans by their text", () => {
    expect(compareGroupKeys(2, "10")).toBeLessThan(0);
    expect(compareGroupKeys(true, "false")).toBeGreaterThan(0);
  });

  it("orders a grouped report the same way on a column mixing numerals and text", async () => {
    const rows = ["B", "10", "9", "abc", "10", "B"].map((invoice_number, i) => ({
      id: `r${i.toString()}`,
      invoice_number,
    }));
    const desc = await okPlan({
      groupBy: [{ field: "invoice_number" }],
      aggregates: [{ fn: "count" }],
      sort: [{ key: "invoice_number", direction: "desc" }],
    });
    expect(computeReport(desc, rows).groupedRows.map((g) => g.keys["invoice_number"])).toEqual([
      "abc",
      "B",
      "10",
      "9",
    ]);
    // With no group-key sort, the tie-break is every key ascending — the database's order too.
    const byCount = await okPlan({
      groupBy: [{ field: "invoice_number" }],
      aggregates: [{ fn: "count" }],
      sort: [{ key: "count", direction: "desc" }],
    });
    expect(computeReport(byCount, rows).groupedRows.map((g) => g.keys["invoice_number"])).toEqual([
      "10",
      "B",
      "9",
      "abc",
    ]);
  });
});
