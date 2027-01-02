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
  pivotMarginNeeds,
  pivotOf,
  pivotShownColumnIds,
  PIVOT_MAX_COLUMNS,
  readMarginPages,
  type MarginPage,
} from "./report-analytics.js";
import type { GroupedRow } from "./report-builder-model.js";

const row = (state: string | null, currency: string | null, n: number): GroupedRow => ({
  keys: { state, currency },
  labels: {},
  values: { count: { count: n } },
});

const noMargins = { rows: [], columns: [], grand: { count: { count: 0 } } };

describe("pivotOf", () => {
  it("lays grouped rows out as a table in group-key order, an empty intersection left empty", () => {
    const t = pivotOf({
      rowKeys: ["state"],
      columnKeys: ["currency"],
      measureKeys: ["count"],
      groups: [row("sent", "USD", 3), row("draft", "EUR", 1), row("sent", "KWD", 1)],
      groupsTotal: 3,
      margins: noMargins,
    });
    expect(t.columns.map((c) => c.keys)).toEqual([["EUR"], ["KWD"], ["USD"]]);
    expect(t.rows.map((r) => r.keys)).toEqual([["draft"], ["sent"]]);
    expect(t.rows[0]!.cells).toEqual([{ count: { count: 1 } }, null, null]);
    expect(t.rows[1]!.cells).toEqual([null, { count: { count: 1 } }, { count: { count: 3 } }]);
    expect([t.cellsShown, t.cellsTotal, t.columnsCut, t.truncated]).toEqual([3, 3, 0, false]);
  });

  it("orders numerals before text by value, and a missing value last, as the group order does", () => {
    const t = pivotOf({
      rowKeys: ["state"],
      columnKeys: ["currency"],
      measureKeys: ["count"],
      groups: [row("10", "A", 1), row(null, "A", 1), row("9", "A", 1), row("B", "A", 1)],
      groupsTotal: 4,
      margins: noMargins,
    });
    expect(t.rows.map((r) => r.keys[0])).toEqual(["9", "10", "B", null]);
  });

  it("cuts columns past the ceiling and says how many cells it did not show", () => {
    const rows = Array.from({ length: PIVOT_MAX_COLUMNS + 3 }, (_, i) =>
      row("sent", `C${String(i).padStart(3, "0")}`, 1),
    );
    const t = pivotOf({
      rowKeys: ["state"],
      columnKeys: ["currency"],
      measureKeys: ["count"],
      groups: rows,
      groupsTotal: rows.length,
      margins: noMargins,
    });
    expect(t.columns).toHaveLength(PIVOT_MAX_COLUMNS);
    expect(t.columnsCut).toBe(3);
    expect(t.truncated).toBe(true);
    expect(t.cellsShown).toBe(PIVOT_MAX_COLUMNS);
  });

  it("says it is truncated when the run cut the groups, whatever the columns", () => {
    const t = pivotOf({
      rowKeys: ["state"],
      columnKeys: ["currency"],
      measureKeys: ["count"],
      groups: [row("sent", "USD", 1)],
      groupsTotal: 9,
      margins: noMargins,
    });
    expect([t.cellsShown, t.cellsTotal, t.truncated]).toEqual([1, 9, true]);
  });

  it("keeps labels read through a reference, and only the measures it was asked for", () => {
    const t = pivotOf({
      rowKeys: ["account_id.name"],
      columnKeys: ["currency"],
      measureKeys: ["count"],
      groups: [
        {
          keys: { "account_id.name": "acc-1", currency: "USD" },
          labels: { "account_id.name": "Acme" },
          values: { count: { count: 2 }, "sum:total": { value: "1.000" } },
        },
      ],
      groupsTotal: 1,
      margins: noMargins,
    });
    expect(t.rows[0]).toEqual({
      keys: ["acc-1"],
      labels: ["Acme"],
      cells: [{ count: { count: 2 } }],
      total: null,
    });
    expect(t.marginsComplete).toBe(false);
  });

  it("puts each grouping's own margin beside its row and column, never a sum of the cells", () => {
    const avg = (v: string) => ({ count: { count: 1 }, "avg:total": { value: v } });
    const t = pivotOf({
      rowKeys: ["state"],
      columnKeys: ["currency"],
      measureKeys: ["count", "avg:total"],
      groups: [
        { keys: { state: "paid", currency: "USD" }, labels: {}, values: avg("10.00") },
        { keys: { state: "paid", currency: "EUR" }, labels: {}, values: avg("30.00") },
        { keys: { state: "sent", currency: "USD" }, labels: {}, values: avg("50.00") },
      ],
      groupsTotal: 3,
      margins: {
        // An average over a row is the row grouping's own: it is not the mean of its cells' averages.
        rows: [
          {
            keys: { state: "paid" },
            labels: {},
            values: { count: { count: 2 }, "avg:total": { value: "25.00" } },
          },
          {
            keys: { state: "sent" },
            labels: {},
            values: { count: { count: 1 }, "avg:total": { value: "50.00" } },
          },
        ],
        columns: [
          {
            keys: { currency: "EUR" },
            labels: {},
            values: { count: { count: 1 }, "avg:total": { value: "30.00" } },
          },
          {
            keys: { currency: "USD" },
            labels: {},
            values: { count: { count: 2 }, "avg:total": { value: "30.00" } },
          },
        ],
        grand: {
          count: { count: 3 },
          "avg:total": { value: "30.00" },
          "sum:other": { value: "9" },
        },
      },
    });
    expect(t.rows.map((r) => r.total)).toEqual([
      { count: { count: 2 }, "avg:total": { value: "25.00" } },
      { count: { count: 1 }, "avg:total": { value: "50.00" } },
    ]);
    expect(t.columns.map((c) => c.total?.["count"])).toEqual([{ count: 1 }, { count: 2 }]);
    expect(t.grandTotal).toEqual({ count: { count: 3 }, "avg:total": { value: "30.00" } });
    expect(t.marginsComplete).toBe(true);
  });

  it("takes two fields a side, ordered field by field, with a margin per tuple", () => {
    const g = (a: string, b: string, c: string, d: string, n: number): GroupedRow => ({
      keys: { a, b, c, d },
      labels: {},
      values: { count: { count: n } },
    });
    const t = pivotOf({
      rowKeys: ["a", "b"],
      columnKeys: ["c", "d"],
      measureKeys: ["count"],
      groups: [g("x", "2", "p", "1", 1), g("x", "10", "p", "1", 2), g("w", "2", "q", "1", 3)],
      groupsTotal: 3,
      margins: {
        rows: [
          { keys: { a: "w", b: "2" }, labels: {}, values: { count: { count: 3 } } },
          { keys: { a: "x", b: "2" }, labels: {}, values: { count: { count: 1 } } },
          { keys: { a: "x", b: "10" }, labels: {}, values: { count: { count: 2 } } },
        ],
        columns: [{ keys: { c: "p", d: "1" }, labels: {}, values: { count: { count: 3 } } }],
        grand: { count: { count: 6 } },
      },
    });
    expect(t.rows.map((r) => r.keys)).toEqual([
      ["w", "2"],
      ["x", "2"],
      ["x", "10"],
    ]);
    expect(t.columns.map((c) => c.keys)).toEqual([
      ["p", "1"],
      ["q", "1"],
    ]);
    expect(t.rows.map((r) => r.total)).toEqual([
      { count: { count: 3 } },
      { count: { count: 1 } },
      { count: { count: 2 } },
    ]);
    // The (q, 1) column has no margin read for it, which is said.
    expect(t.columns[1]!.total).toBeNull();
    expect(t.marginsComplete).toBe(false);
  });
});

describe("pivot subtotals (ADR-0646)", () => {
  const g = (a: string, b: string, c: string, n: number): GroupedRow => ({
    keys: { a, b, c },
    labels: {},
    values: { count: { count: n } },
  });
  const sub = (a: string, c: string | null, n: number): GroupedRow => ({
    keys: c === null ? { a } : { a, c },
    labels: {},
    values: { count: { count: n } },
  });
  const base = {
    rowKeys: ["a", "b"],
    columnKeys: ["c"],
    measureKeys: ["count"],
    groups: [g("x", "1", "p", 1), g("x", "2", "p", 2), g("x", "2", "q", 4), g("y", "1", "q", 8)],
    groupsTotal: 4,
  };

  it("places each first row field's own figures, matched by key, with one entry per shown column", () => {
    const t = pivotOf({
      ...base,
      margins: {
        ...noMargins,
        subtotals: [
          {
            level: 1,
            cells: [sub("x", "p", 3), sub("x", "q", 4), sub("y", "q", 8)],
            // Its own figure, which a test can tell from a sum of the rows: 9 is not 1 + 2 + 4.
            totals: [sub("x", null, 9), sub("y", null, 8)],
          },
        ],
      },
    });
    expect(t.subtotals).toEqual([
      {
        level: 1,
        keys: ["x"],
        labels: [null],
        cells: [{ count: { count: 3 } }, { count: { count: 4 } }],
        total: { count: { count: 9 } },
      },
      {
        level: 1,
        keys: ["y"],
        labels: [null],
        cells: [null, { count: { count: 8 } }],
        total: { count: { count: 8 } },
      },
    ]);
    expect(t.subtotalsComplete).toBe(true);
  });

  it("says a subtotal grouping was cut rather than leaving a blank that reads as empty", () => {
    const t = pivotOf({
      ...base,
      margins: {
        ...noMargins,
        subtotals: [{ level: 1, cells: [sub("x", "p", 3)], totals: [sub("x", null, 7)] }],
      },
    });
    expect(t.subtotals![0]!.cells).toEqual([{ count: { count: 3 } }, null]);
    expect(t.subtotals![1]!.total).toBeNull();
    expect(t.subtotalsComplete).toBe(false);
  });

  it("has no subtotals with one row field", () => {
    const t = pivotOf({
      rowKeys: ["state"],
      columnKeys: ["currency"],
      measureKeys: ["count"],
      groups: [row("sent", "USD", 3)],
      groupsTotal: 1,
      margins: noMargins,
    });
    expect([t.subtotals, t.subtotalsComplete]).toEqual([null, true]);
  });
});

describe("pivot subtotals at three row fields (ADR-0656)", () => {
  const g = (a: string, b: string, d: string, c: string, n: number): GroupedRow => ({
    keys: { a, b, d, c },
    labels: {},
    values: { count: { count: n } },
  });
  const m = (keys: Record<string, string>, n: number): GroupedRow => ({
    keys,
    labels: {},
    values: { count: { count: n } },
  });
  const groups = [
    g("x", "1", "i", "p", 1),
    g("x", "1", "j", "p", 2),
    g("x", "2", "i", "q", 4),
    g("y", "1", "i", "q", 8),
  ];

  it("shows each prefix's subtotal after its last row, the deeper level first", () => {
    const t = pivotOf({
      rowKeys: ["a", "b", "d"],
      columnKeys: ["c"],
      measureKeys: ["count"],
      groups,
      groupsTotal: 4,
      margins: {
        ...noMargins,
        subtotals: [
          {
            level: 1,
            cells: [m({ a: "x", c: "p" }, 3), m({ a: "x", c: "q" }, 4), m({ a: "y", c: "q" }, 8)],
            totals: [m({ a: "x" }, 7), m({ a: "y" }, 8)],
          },
          {
            level: 2,
            cells: [
              m({ a: "x", b: "1", c: "p" }, 3),
              m({ a: "x", b: "2", c: "q" }, 4),
              m({ a: "y", b: "1", c: "q" }, 8),
            ],
            totals: [m({ a: "x", b: "1" }, 3), m({ a: "x", b: "2" }, 4), m({ a: "y", b: "1" }, 8)],
          },
        ],
      },
    });
    expect(t.subtotals!.map((s) => [s.level, s.keys])).toEqual([
      [2, ["x", "1"]],
      [2, ["x", "2"]],
      [1, ["x"]],
      [2, ["y", "1"]],
      [1, ["y"]],
    ]);
    expect(t.subtotals![0]!.cells).toEqual([{ count: { count: 3 } }, null]);
    expect(t.subtotals![2]!.total).toEqual({ count: { count: 7 } });
    expect(t.subtotalsComplete).toBe(true);
  });

  it("says a missing second-level subtotal is cut, not empty", () => {
    const t = pivotOf({
      rowKeys: ["a", "b", "d"],
      columnKeys: ["c"],
      measureKeys: ["count"],
      groups,
      groupsTotal: 4,
      margins: {
        ...noMargins,
        subtotals: [
          { level: 1, cells: [], totals: [m({ a: "x" }, 7), m({ a: "y" }, 8)] },
          { level: 2, cells: [], totals: [] },
        ],
      },
    });
    expect(t.subtotalsComplete).toBe(false);
  });
});

describe("pivot margin needs (ADR-0656)", () => {
  it("names the shown columns and each level's ids, one definition with pivotOf's columns", () => {
    const groups: GroupedRow[] = [
      { keys: { a: "x", b: "1", c: "p" }, labels: {}, values: {} },
      { keys: { a: "x", b: "2", c: "q" }, labels: {}, values: {} },
      { keys: { a: "y", b: "1", c: "r" }, labels: {}, values: {} },
    ];
    expect(pivotShownColumnIds(groups, ["c"], 2)).toEqual(['["p"]', '["q"]']);
    const needs = pivotMarginNeeds({
      rowKeys: ["a", "b"],
      columnKeys: ["c"],
      groups,
      maxColumns: 2,
    });
    expect([...needs.columns]).toEqual(['["p"]', '["q"]']);
    expect([...needs.rows]).toEqual(['["x","1"]', '["x","2"]', '["y","1"]']);
    // The (y, r) cell is in no shown column, so its subtotal cell is not needed.
    expect([...needs.subtotalCells.get(1)!]).toEqual(['["x","p"]', '["x","q"]']);
    expect([...needs.subtotalTotals.get(1)!]).toEqual(['["x"]', '["y"]']);
    expect(needs.subtotalCells.has(2)).toBe(false);
  });
});

describe("readMarginPages (ADR-0656, ADR-0662)", () => {
  const all: GroupedRow[] = Array.from({ length: 25 }, (_, i) => ({
    keys: { c: `k${String(i).padStart(2, "0")}` },
    labels: {},
    values: {},
  }));
  // A keyset store: a page starts after the cursor and counts only the groups from there on.
  const fetcher = (source: () => readonly GroupedRow[] = () => all) => {
    const asked: [string | null, number][] = [];
    const fetch = async (after: string | null, limit: number): Promise<MarginPage<string>> => {
      asked.push([after, limit]);
      const rest = source().filter((g) => after === null || String(g.keys["c"]) > after);
      const groups = rest.slice(0, limit);
      const last = groups[groups.length - 1];
      return {
        groups,
        returned: groups.length,
        groupCount: rest.length,
        after: last === undefined ? null : String(last.keys["c"]),
      };
    };
    return { asked, fetch };
  };
  const idOf = (g: GroupedRow) => JSON.stringify([g.keys["c"] ?? null]);

  it("pages past the first page, each from the last group of the one before, until it has every margin a shown cell needs", async () => {
    const f = fetcher();
    const out = await readMarginPages({
      fetch: f.fetch,
      needed: new Set(['["k22"]']),
      idOf,
      pageSize: 10,
      ceiling: 100,
    });
    expect(f.asked).toEqual([
      [null, 10],
      ["k09", 10],
      ["k19", 10],
    ]);
    // A later page counts only what lies past its cursor; what was read before it is added back.
    expect([out!.read, out!.total, out!.pages, out!.stopped]).toEqual([25, 25, 3, "all_groups_read"]);
    expect(out!.groups.map((g) => g.keys["c"])).toEqual(all.map((g) => g.keys["c"]));
  });

  it("stops after the first page when nothing further is needed, still counts every group, and says why", async () => {
    const f = fetcher();
    const out = await readMarginPages({
      fetch: f.fetch,
      needed: new Set(['["k03"]']),
      idOf,
      pageSize: 10,
      ceiling: 100,
    });
    expect(f.asked).toEqual([[null, 10]]);
    expect([out!.read, out!.total, out!.stopped]).toEqual([10, 25, "every_needed_margin_read"]);
  });

  it("stops at the ceiling, leaving a needed margin unread, and says it was cut", async () => {
    const f = fetcher();
    const out = await readMarginPages({
      fetch: f.fetch,
      needed: new Set(['["k24"]']),
      idOf,
      pageSize: 10,
      ceiling: 15,
    });
    expect(f.asked).toEqual([
      [null, 10],
      ["k09", 5],
    ]);
    expect([out!.read, out!.total, out!.stopped]).toEqual([15, 25, "ceiling"]);
    expect(out!.groups.some((g) => idOf(g) === '["k24"]')).toBe(false);
  });

  it("neither repeats nor skips a group when one is added before the cursor between two pages", async () => {
    // Outside a snapshot, a group written before the cursor after the first page. An offset would
    // shift every later group by one and read `k09` twice; a keyset starts after `k09` whatever moved.
    let rows: readonly GroupedRow[] = all;
    const f = fetcher(() => rows);
    const out = await readMarginPages({
      fetch: async (after: string | null, limit: number) => {
        const page = await f.fetch(after, limit);
        rows = [{ keys: { c: "k00a" }, labels: {}, values: {} }, ...all];
        return page;
      },
      needed: new Set(['["k24"]']),
      idOf,
      pageSize: 10,
      ceiling: 100,
    });
    const ids = out!.groups.map((g) => String(g.keys["c"]));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(all.map((g) => String(g.keys["c"])));
    expect(out!.stopped).toBe("all_groups_read");
  });

  it("answers null when a page cannot be read in the database", async () => {
    expect(
      await readMarginPages<string>({
        fetch: async () => null,
        needed: new Set(),
        idOf,
        pageSize: 10,
        ceiling: 100,
      }),
    ).toBeNull();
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
