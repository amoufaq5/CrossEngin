import { describe, expect, it } from "vitest";

import {
  bucketBound,
  bucketKeyStart,
  cohortOf,
  funnelSteps,
  funnelWindowStart,
  parseFunnelWindow,
  percentOf,
  periodOffset,
  pivotOf,
  PIVOT_MAX_COLUMNS,
} from "./report-analytics.js";
import type { GroupedRow } from "./report-builder-model.js";

const row = (state: string | null, currency: string | null, n: number): GroupedRow => ({
  keys: { state, currency },
  labels: {},
  values: { count: { count: n } },
});

describe("pivotOf", () => {
  it("lays grouped rows out as a table in group-key order, an empty intersection left empty", () => {
    const t = pivotOf({
      rowKey: "state",
      columnKey: "currency",
      measureKeys: ["count"],
      groups: [row("sent", "USD", 3), row("draft", "EUR", 1), row("sent", "KWD", 1)],
      groupsTotal: 3,
    });
    expect(t.columns.map((c) => c.key)).toEqual(["EUR", "KWD", "USD"]);
    expect(t.rows.map((r) => r.key)).toEqual(["draft", "sent"]);
    expect(t.rows[0]!.cells).toEqual([{ count: { count: 1 } }, null, null]);
    expect(t.rows[1]!.cells).toEqual([null, { count: { count: 1 } }, { count: { count: 3 } }]);
    expect([t.cellsShown, t.cellsTotal, t.columnsCut, t.truncated]).toEqual([3, 3, 0, false]);
  });

  it("orders numerals before text by value, and a missing value last, as the group order does", () => {
    const t = pivotOf({
      rowKey: "state",
      columnKey: "currency",
      measureKeys: ["count"],
      groups: [row("10", "A", 1), row(null, "A", 1), row("9", "A", 1), row("B", "A", 1)],
      groupsTotal: 4,
    });
    expect(t.rows.map((r) => r.key)).toEqual(["9", "10", "B", null]);
  });

  it("cuts columns past the ceiling and says how many cells it did not show", () => {
    const rows = Array.from({ length: PIVOT_MAX_COLUMNS + 3 }, (_, i) =>
      row("sent", `C${String(i).padStart(3, "0")}`, 1),
    );
    const t = pivotOf({
      rowKey: "state",
      columnKey: "currency",
      measureKeys: ["count"],
      groups: rows,
      groupsTotal: rows.length,
    });
    expect(t.columns).toHaveLength(PIVOT_MAX_COLUMNS);
    expect(t.columnsCut).toBe(3);
    expect(t.truncated).toBe(true);
    expect(t.cellsShown).toBe(PIVOT_MAX_COLUMNS);
  });

  it("says it is truncated when the run cut the groups, whatever the columns", () => {
    const t = pivotOf({
      rowKey: "state",
      columnKey: "currency",
      measureKeys: ["count"],
      groups: [row("sent", "USD", 1)],
      groupsTotal: 9,
    });
    expect([t.cellsShown, t.cellsTotal, t.truncated]).toEqual([1, 9, true]);
  });

  it("keeps labels read through a reference, and only the measures it was asked for", () => {
    const t = pivotOf({
      rowKey: "account_id.name",
      columnKey: "currency",
      measureKeys: ["count"],
      groups: [
        {
          keys: { "account_id.name": "acc-1", currency: "USD" },
          labels: { "account_id.name": "Acme" },
          values: { count: { count: 2 }, "sum:total": { value: "1.000" } },
        },
      ],
      groupsTotal: 1,
    });
    expect(t.rows[0]).toEqual({
      key: "acc-1",
      label: "Acme",
      cells: [{ count: { count: 2 } }],
    });
  });
});

describe("funnel arithmetic", () => {
  it("reads an ISO window and refuses one with no length", () => {
    expect(parseFunnelWindow("P30D")).toEqual({ declared: "P30D", amount: 30, unit: "D" });
    expect(parseFunnelWindow("P2W")).toEqual({ declared: "P2W", amount: 2, unit: "W" });
    expect(parseFunnelWindow("P0D")).toBeNull();
    expect(parseFunnelWindow("PT1H")).toBeNull();
  });

  it("starts a window whole days back, or calendar months back clamped to the month's end", () => {
    const now = new Date("2026-03-31T10:00:00.000Z");
    expect(funnelWindowStart(now, parseFunnelWindow("P30D")!).toISOString()).toBe(
      "2026-03-01T10:00:00.000Z",
    );
    expect(funnelWindowStart(now, parseFunnelWindow("P1W")!).toISOString()).toBe(
      "2026-03-24T10:00:00.000Z",
    );
    expect(funnelWindowStart(now, parseFunnelWindow("P1M")!).toISOString()).toBe(
      "2026-02-28T10:00:00.000Z",
    );
    expect(funnelWindowStart(now, parseFunnelWindow("P1Y")!).toISOString()).toBe(
      "2025-03-31T10:00:00.000Z",
    );
  });

  it("gives each step its share of the step before and of the first, none after an empty step", () => {
    expect(
      funnelSteps([
        { name: "issued", count: 8 },
        { name: "sent", count: 6 },
        { name: "paid", count: 0 },
        { name: "archived", count: 0 },
      ]),
    ).toEqual([
      { name: "issued", count: 8, fromPrevious: null, fromFirst: null },
      { name: "sent", count: 6, fromPrevious: 75, fromFirst: 75 },
      { name: "paid", count: 0, fromPrevious: 0, fromFirst: 0 },
      { name: "archived", count: 0, fromPrevious: null, fromFirst: 0 },
    ]);
    expect(percentOf(1, 3)).toBe(33.3);
    expect(percentOf(1, 0)).toBeNull();
  });
});

describe("cohort arithmetic", () => {
  it("reads a period key and refuses one that names no day", () => {
    expect(bucketKeyStart("2026-02", "month")?.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    expect(bucketKeyStart("2026-02-30", "day")).toBeNull();
    expect(bucketKeyStart("2026", "month")).toBeNull();
    expect(bucketBound("2026-02", "month", "date")).toBe("2026-02-01");
    expect(bucketBound("2026", "year", "datetime")).toBe("2026-01-01T00:00:00.000Z");
  });

  it("counts whole periods between two keys", () => {
    expect(periodOffset("2025-11", "2026-02", "month")).toBe(3);
    expect(periodOffset("2026-02", "2025-11", "month")).toBe(-3);
    expect(periodOffset("2026-02-27", "2026-03-02", "day")).toBe(3);
    expect(periodOffset("2024", "2026", "year")).toBe(2);
    expect(periodOffset("2024", "x", "year")).toBeNull();
  });

  it("places each record once, so a row's parts add up to its size", () => {
    const t = cohortOf({
      bucket: "month",
      retentionBuckets: 3,
      sizes: [
        { cohort: "2026-10", size: 5 },
        { cohort: "2026-11", size: 2 },
      ],
      pairs: [
        { cohort: "2026-10", activity: "2026-10", count: 1 },
        { cohort: "2026-10", activity: "2026-12", count: 2 },
        { cohort: "2026-10", activity: "2027-02", count: 1 },
        { cohort: "2026-11", activity: "2026-10", count: 1 },
        { cohort: "2026-11", activity: null, count: 9 },
        { cohort: "2026-09", activity: "2026-09", count: 4 },
      ],
    });
    expect(t.rows[0]).toEqual({
      cohort: "2026-10",
      size: 5,
      cells: [
        { offset: 0, count: 1, percent: 20 },
        { offset: 1, count: 0, percent: 0 },
        { offset: 2, count: 2, percent: 40 },
      ],
      beforeCohort: 0,
      beyondWindow: 1,
      withoutEvent: 1,
    });
    expect(t.rows[1]).toMatchObject({ beforeCohort: 1, withoutEvent: 1 });
    for (const r of t.rows) {
      const placed =
        r.cells.reduce((n, c) => n + c.count, 0) + r.beforeCohort + r.beyondWindow + r.withoutEvent;
      expect(placed).toBe(r.size);
    }
  });

  it("counts an activity period it cannot read rather than placing it", () => {
    const t = cohortOf({
      bucket: "month",
      retentionBuckets: 2,
      sizes: [{ cohort: "2026-10", size: 2 }],
      pairs: [{ cohort: "2026-10", activity: "garbage", count: 1 }],
    });
    expect(t.unreadableKeys).toBe(1);
    expect(t.rows[0]).toMatchObject({ withoutEvent: 1 });
  });
});
