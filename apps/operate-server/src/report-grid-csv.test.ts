import { describe, expect, it } from "vitest";

import type { PlannedAggregate, PlannedGroup } from "./report-builder-model.js";
import { analysisGridCsv, pivotGridCsv, type GridCsvHeadings } from "./report-grid-csv.js";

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
