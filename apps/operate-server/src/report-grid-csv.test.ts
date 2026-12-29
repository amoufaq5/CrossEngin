import { describe, expect, it } from "vitest";

import type { PlannedAggregate, PlannedGroup } from "./report-builder-model.js";
import {
  analysisGridCsv,
  cohortGridCsv,
  pivotGridCsv,
  type GridCsvHeadings,
} from "./report-grid-csv.js";

const H: GridCsvHeadings = {
  group: (g) => g.field,
  aggregate: (a) => a.key,
  currency: "Currency",
  total: "Total",
  subtotal: "Subtotal",
  functionalCurrency: "functional",
  step: "Step",
  count: "Count",
  fromPrevious: "% prev",
  fromFirst: "% first",
  cohort: "Cohort",
  size: "Size",
  period: (n) => `P${n.toString()}`,
  periodPercent: (n) => `P${n.toString()} %`,
  beforeCohort: "Before",
  beyondWindow: "Beyond",
  withoutEvent: "Without",
};

const group = (key: string, via: string | null = null): PlannedGroup => ({
  key,
  field: key,
  via,
  bucket: null,
  kind: "text",
  target: via === null ? null : "Account",
  labelWithheld: null,
});
const agg = (key: string, withheld: PlannedAggregate["withheld"] = null): PlannedAggregate => ({
  key,
  fn: key === "count" ? "count" : "sum",
  field: key === "count" ? null : "total",
  measure: key === "count" ? "count" : "money",
  scale: 3,
  money: key === "count" ? null : "transaction",
  withheld,
});

describe("pivotGridCsv", () => {
  const pivot = {
    computed: true as const,
    rowKeys: ["account_id"],
    columnKeys: ["state"],
    measureKeys: ["count", "sum:total"],
    columns: [{ keys: ["sent"], labels: [null], total: { count: { count: 2 } } }],
    rows: [
      {
        keys: ["acc_1"],
        labels: ["=Acme"],
        cells: [{ count: { count: 2 } }],
        total: { count: { count: 2 } },
      },
    ],
    grandTotal: { count: { count: 2 } },
    subtotals: null,
  };

  it("shows a reference's label rather than its id and makes a formula in it inert", () => {
    const csv = pivotGridCsv(
      { groups: [group("account_id", "name"), group("state")], aggregates: [agg("count")] },
      pivot,
      H,
    );
    expect(csv.split("\r\n")).toEqual(["account_id,sent,Total", "'=Acme,2,2", "Total,2,2"]);
  });

  it("leaves a withheld measure out of every column", () => {
    const csv = pivotGridCsv(
      {
        groups: [group("account_id"), group("state")],
        aggregates: [agg("count"), agg("sum:total", "field_not_readable")],
      },
      pivot,
      H,
    );
    expect(csv.split("\r\n")[0]).toBe("account_id,sent,Total");
  });

  it("names each measure beside its column when there are several", () => {
    const csv = pivotGridCsv(
      {
        groups: [group("account_id"), group("state")],
        aggregates: [agg("count"), agg("sum:total")],
      },
      pivot,
      H,
    );
    expect(csv.split("\r\n")[0]).toBe(
      "account_id,Currency,sent — count,sent — sum:total,Total — count,Total — sum:total",
    );
  });
});

describe("analysisGridCsv", () => {
  it("answers null for a table, an analysis not computed, and a body this binary did not write", () => {
    const plan = { groups: [], aggregates: [agg("count")] };
    expect(analysisGridCsv(plan, {}, H)).toBeNull();
    expect(
      analysisGridCsv(plan, { funnel: { computed: false, reason: "read_ceiling" } }, H),
    ).toBeNull();
    expect(analysisGridCsv(plan, { cohort: { computed: true, rows: "nope" } }, H)).toBeNull();
  });
});

describe("cohortGridCsv (ADR-0656)", () => {
  it("appends each period's percentage of the cohort after every column it wrote before", () => {
    const csv = cohortGridCsv(
      {
        computed: true,
        retentionBuckets: 2,
        rows: [
          {
            cohort: "2026-11",
            size: 3,
            cells: [
              { offset: 0, count: 2 },
              { offset: 1, count: 1 },
            ],
            beforeCohort: 0,
            beyondWindow: 0,
            withoutEvent: 0,
          },
          {
            cohort: "2026-12",
            size: 0,
            cells: [],
            beforeCohort: 0,
            beyondWindow: 0,
            withoutEvent: 0,
          },
        ],
      },
      H,
    );
    expect(csv.split("\r\n")).toEqual([
      "Cohort,Size,P0,P1,Before,Beyond,Without,P0 %,P1 %",
      "2026-11,3,2,1,0,0,0,66.7,33.3",
      // An empty cohort has no share to state.
      "2026-12,0,0,0,0,0,0,,",
    ]);
  });
});

describe("pivotGridCsv at three row fields (ADR-0656)", () => {
  it("writes each level's subtotal after its prefix's last row, deepest first", () => {
    const f = (n: number) => ({ count: { count: n } });
    const csv = pivotGridCsv(
      { groups: [group("a"), group("b"), group("d"), group("c")], aggregates: [agg("count")] },
      {
        computed: true,
        rowKeys: ["a", "b", "d"],
        columnKeys: ["c"],
        measureKeys: ["count"],
        columns: [{ keys: ["p"], labels: [null], total: f(3) }],
        rows: [
          { keys: ["x", "1", "i"], labels: [null, null, null], cells: [f(1)], total: f(1) },
          { keys: ["x", "1", "j"], labels: [null, null, null], cells: [f(2)], total: f(2) },
        ],
        grandTotal: f(3),
        subtotals: [
          { level: 2, keys: ["x", "1"], labels: [null, null], cells: [f(3)], total: f(3) },
          { level: 1, keys: ["x"], labels: [null], cells: [f(3)], total: f(3) },
        ],
      },
      H,
    );
    expect(csv.split("\r\n")).toEqual([
      "a,b,d,p,Total",
      "x,1,i,1,1",
      "x,1,j,2,2",
      "x,1,Subtotal,3,3",
      "x,Subtotal,,3,3",
      "Total,,,3,3",
    ]);
  });

  it("reads a subtotal stored before ADR-0656, which carries no level, as the first field's", () => {
    const f = (n: number) => ({ count: { count: n } });
    const csv = pivotGridCsv(
      { groups: [group("a"), group("b"), group("c")], aggregates: [agg("count")] },
      {
        computed: true,
        rowKeys: ["a", "b"],
        columnKeys: ["c"],
        measureKeys: ["count"],
        columns: [{ keys: ["p"], labels: [null], total: f(1) }],
        rows: [{ keys: ["x", "1"], labels: [null, null], cells: [f(1)], total: f(1) }],
        grandTotal: f(1),
        subtotals: [{ keys: ["x"], labels: [null], cells: [f(1)], total: f(1) }],
      },
      H,
    );
    expect(csv.split("\r\n")).toEqual(["a,b,p,Total", "x,1,1,1", "x,Subtotal,1,1", "Total,,1,1"]);
  });
});
