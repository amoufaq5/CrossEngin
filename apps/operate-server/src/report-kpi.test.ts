import { describe, expect, it } from "vitest";

import {
  KPI_COMPARISON_PERIOD,
  bucketKey,
  comparisonWindows,
  kpiChanges,
  kpiThresholdStatus,
  periodStart,
  sparklineBuckets,
} from "./report-kpi.js";

const NOW = new Date("2026-03-31T15:30:00.000Z"); // a Tuesday

describe("periodStart (ADR-0620)", () => {
  it("starts each calendar period in UTC, weeks on Monday", () => {
    expect(periodStart(NOW, "day").toISOString()).toBe("2026-03-31T00:00:00.000Z");
    expect(periodStart(NOW, "week").toISOString()).toBe("2026-03-30T00:00:00.000Z");
    expect(periodStart(NOW, "month").toISOString()).toBe("2026-03-01T00:00:00.000Z");
    expect(periodStart(NOW, "quarter").toISOString()).toBe("2026-01-01T00:00:00.000Z");
    expect(periodStart(NOW, "year").toISOString()).toBe("2026-01-01T00:00:00.000Z");
    // A Sunday belongs to the week that began six days earlier.
    expect(periodStart(new Date("2026-04-05T23:00:00.000Z"), "week").toISOString()).toBe(
      "2026-03-30T00:00:00.000Z",
    );
  });

  it("names every declared comparison period", () => {
    expect(KPI_COMPARISON_PERIOD).toEqual({
      prev_day: "day",
      prev_week: "week",
      prev_month: "month",
      prev_quarter: "quarter",
      prev_year: "year",
    });
  });
});

describe("comparisonWindows (ADR-0620)", () => {
  it("compares like for like on an instant, cut at the previous period's end", () => {
    // 30 days and 15.5 hours into March; February has 28 days, so its window is the whole month.
    expect(comparisonWindows(NOW, "month", "datetime")).toEqual({
      current: { from: "2026-03-01T00:00:00.000Z", to: "2026-03-31T15:30:00.000Z" },
      previous: { from: "2026-02-01T00:00:00.000Z", to: "2026-03-01T00:00:00.000Z" },
    });
    expect(comparisonWindows(new Date("2026-03-10T06:00:00.000Z"), "month", "datetime")).toEqual({
      current: { from: "2026-03-01T00:00:00.000Z", to: "2026-03-10T06:00:00.000Z" },
      previous: { from: "2026-02-01T00:00:00.000Z", to: "2026-02-10T06:00:00.000Z" },
    });
  });

  it("counts whole days on a calendar date, today included", () => {
    expect(comparisonWindows(new Date("2026-03-10T06:00:00.000Z"), "month", "date")).toEqual({
      current: { from: "2026-03-01", to: "2026-03-11" },
      previous: { from: "2026-02-01", to: "2026-02-11" },
    });
    expect(comparisonWindows(NOW, "day", "date")).toEqual({
      current: { from: "2026-03-31", to: "2026-04-01" },
      previous: { from: "2026-03-30", to: "2026-03-31" },
    });
    // The previous window never runs into the current period.
    expect(comparisonWindows(NOW, "month", "date").previous).toEqual({
      from: "2026-02-01",
      to: "2026-03-01",
    });
  });
});

describe("sparklineBuckets (ADR-0620)", () => {
  it("lists the last N buckets oldest first, ending with the one holding now", () => {
    expect(sparklineBuckets(NOW, "month", 3, "datetime")).toEqual({
      keys: ["2026-01", "2026-02", "2026-03"],
      window: { from: "2026-01-01T00:00:00.000Z", to: "2026-04-01T00:00:00.000Z" },
    });
    expect(sparklineBuckets(NOW, "day", 2, "date")).toEqual({
      keys: ["2026-03-30", "2026-03-31"],
      window: { from: "2026-03-30", to: "2026-04-01" },
    });
    expect(sparklineBuckets(NOW, "year", 2, "date").keys).toEqual(["2025", "2026"]);
  });

  it("spells a bucket's key as the database cuts it", () => {
    expect(bucketKey(NOW, "day")).toBe("2026-03-31");
    expect(bucketKey(NOW, "month")).toBe("2026-03");
    expect(bucketKey(NOW, "year")).toBe("2026");
  });
});

describe("kpiChanges (ADR-0620)", () => {
  it("changes a count", () => {
    expect(kpiChanges({ count: 12 }, { count: 8 })).toEqual([
      { currency: null, current: 12, previous: 8, absolute: 4, percent: 50 },
    ]);
    expect(kpiChanges({ count: 3 }, { count: 0 })[0]?.percent).toBeNull();
  });

  it("changes a value exactly, at the wider scale", () => {
    expect(kpiChanges({ value: "10.125" }, { value: "10.1" })).toEqual([
      { currency: null, current: "10.125", previous: "10.1", absolute: "0.025", percent: 0.2 },
    ]);
    expect(kpiChanges({ value: "5" }, { value: "7.5" })[0]?.absolute).toBe("-2.5");
    expect(kpiChanges({ value: null }, { value: "1" })[0]?.absolute).toBeNull();
  });

  it("changes money per currency and never across currencies", () => {
    expect(
      kpiChanges(
        {
          byCurrency: [
            { currency: "USD", value: "150.000" },
            { currency: "EUR", value: "10.000" },
          ],
        },
        {
          byCurrency: [
            { currency: "USD", value: "100.000" },
            { currency: "KWD", value: "1.500" },
          ],
        },
      ),
    ).toEqual([
      { currency: "EUR", current: "10.000", previous: null, absolute: null, percent: null },
      { currency: "KWD", current: null, previous: "1.500", absolute: null, percent: null },
      {
        currency: "USD",
        current: "150.000",
        previous: "100.000",
        absolute: "50.000",
        percent: 50,
      },
    ]);
  });
});

describe("kpiThresholdStatus (ADR-0620)", () => {
  it("reads higher-is-better and lower-is-better", () => {
    const higher = { warning: 10, critical: 5, direction: "higher_is_better" as const };
    expect(kpiThresholdStatus({ count: 12 }, higher)).toEqual({
      computed: true,
      status: "ok",
      figure: 12,
    });
    expect(kpiThresholdStatus({ count: 7 }, higher)).toMatchObject({ status: "warning" });
    expect(kpiThresholdStatus({ count: 2 }, higher)).toMatchObject({ status: "critical" });
    const lower = { warning: 100, direction: "lower_is_better" as const };
    expect(kpiThresholdStatus({ value: "150.5" }, lower)).toMatchObject({ status: "warning" });
    expect(kpiThresholdStatus({ value: "99" }, lower)).toMatchObject({ status: "ok" });
  });

  it("gives no standing to an empty value or to money in several currencies", () => {
    const t = { warning: 1, direction: "higher_is_better" as const };
    expect(kpiThresholdStatus({ value: null }, t)).toEqual({ computed: false, reason: "no_value" });
    expect(kpiThresholdStatus({ byCurrency: [] }, t)).toEqual({
      computed: false,
      reason: "no_value",
    });
    expect(
      kpiThresholdStatus(
        {
          byCurrency: [
            { currency: "USD", value: "1" },
            { currency: "EUR", value: "1" },
          ],
        },
        t,
      ),
    ).toEqual({ computed: false, reason: "threshold_needs_one_figure" });
    expect(
      kpiThresholdStatus({ byCurrency: [{ currency: "USD", value: "0.5" }] }, t),
    ).toMatchObject({ computed: true, status: "warning" });
  });
});
