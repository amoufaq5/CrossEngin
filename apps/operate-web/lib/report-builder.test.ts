import { describe, expect, it } from "vitest";

import {
  PIVOT_MAX_ROW_FIELDS,
  pivotRowCountChoices,
  pivotSubtotalsAfterRow,
  tidyDefinition,
  type PivotAnswer,
  type ReportDefinition,
} from "./report-builder";

const f = (n: number) => ({ count: { count: n } });

const pivot = (subtotals: PivotAnswer["subtotals"]): PivotAnswer => ({
  computed: true,
  rowKeys: ["a", "b", "d"],
  columnKeys: ["c"],
  measureKeys: ["count"],
  columns: [{ keys: ["p"], labels: [null], total: f(4) }],
  rows: [
    { keys: ["x", "1", "i"], labels: [null, null, null], cells: [f(1)], total: f(1) },
    { keys: ["x", "1", "j"], labels: [null, null, null], cells: [f(2)], total: f(2) },
    { keys: ["x", "2", "i"], labels: [null, null, null], cells: [f(1)], total: f(1) },
  ],
  grandTotal: f(4),
  marginsComplete: true,
  subtotals,
  subtotalsComplete: true,
  cellsShown: 3,
  cellsTotal: 3,
  columnsCut: 0,
  truncated: false,
});

describe("pivotSubtotalsAfterRow (ADR-0656)", () => {
  const subtotals = [
    { level: 2, keys: ["x", "1"], labels: [null, null], cells: [f(3)], total: f(3) },
    { level: 2, keys: ["x", "2"], labels: [null, null], cells: [f(1)], total: f(1) },
    { level: 1, keys: ["x"], labels: [null], cells: [f(4)], total: f(4) },
  ];

  it("places each prefix's subtotal after its last row, the deeper level first", () => {
    const p = pivot(subtotals);
    expect(pivotSubtotalsAfterRow(p, 0)).toEqual([]);
    expect(pivotSubtotalsAfterRow(p, 1).map((s) => s.keys)).toEqual([["x", "1"]]);
    expect(pivotSubtotalsAfterRow(p, 2).map((s) => s.keys)).toEqual([["x", "2"], ["x"]]);
  });

  it("reads a subtotal from a server before ADR-0656, which names no level, as the first field's", () => {
    const p = { ...pivot([{ keys: ["x"], labels: [null], cells: [f(4)], total: f(4) }]) };
    expect(pivotSubtotalsAfterRow(p, 2).map((s) => s.keys)).toEqual([["x"]]);
  });
});

describe("a pivot's row fields (ADR-0656)", () => {
  it("keeps up to three row fields", () => {
    const d: ReportDefinition = {
      entity: "Invoice",
      columns: [],
      filters: [],
      groupBy: [{ field: "a" }, { field: "b" }, { field: "d" }, { field: "c" }],
      aggregates: [{ fn: "count" }],
      sort: [],
      limit: 5000,
      kind: "pivot",
      pivot: { rows: 3 },
    };
    expect(PIVOT_MAX_ROW_FIELDS).toBe(3);
    expect(tidyDefinition(d).pivot).toEqual({ rows: 3 });
  });
});

describe("pivotRowCountChoices (ADR-0662)", () => {
  it("offers a row-field count only when a column field can still follow it", () => {
    expect(pivotRowCountChoices(2)).toEqual([1]);
    expect(pivotRowCountChoices(3)).toEqual([1, 2]);
    expect(pivotRowCountChoices(4)).toEqual([1, 2, 3]);
    expect(pivotRowCountChoices(40)).toEqual([1, 2, 3]);
    expect(pivotRowCountChoices(40)).toHaveLength(PIVOT_MAX_ROW_FIELDS);
  });

  it("never leaves the select empty", () => {
    expect(pivotRowCountChoices(1)).toEqual([1]);
    expect(pivotRowCountChoices(0)).toEqual([1]);
  });
});
