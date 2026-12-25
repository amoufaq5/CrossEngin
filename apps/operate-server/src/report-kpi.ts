import type { AggregateValue } from "./report-builder-model.js";

/**
 * The arithmetic of a declared KPI's comparison period, sparkline and threshold (ADR-0620). Pure: the
 * routes compute every figure in the database — each window and each sparkline bucket is the report's
 * own aggregate statement with the time field bounded — and hand this module the totals that came back.
 *
 * Periods are calendar periods in UTC, which is where the wire form of an instant and the database's
 * date buckets already are (ADR-0334, ADR-0591). A comparison is **like for like**: the current period
 * from its start to now, against the previous period from its start over the same elapsed span (cut at
 * the previous period's end, so the last days of a long month compare against the whole of a short
 * one). A sparkline is the last `points` buckets of the time field, the current one included, with a
 * bucket that holds no record shown empty rather than left out.
 */

export const KPI_PERIODS = ["day", "week", "month", "quarter", "year"] as const;
export type KpiPeriod = (typeof KPI_PERIODS)[number];

/** The declaration's `prev_*` names, by the period they compare. */
export const KPI_COMPARISON_PERIOD: Readonly<Record<string, KpiPeriod>> = {
  prev_day: "day",
  prev_week: "week",
  prev_month: "month",
  prev_quarter: "quarter",
  prev_year: "year",
};

/** The sparkline buckets the database cuts a date or an instant by (`day`, `month`, `year`). */
export const KPI_SPARKLINE_BUCKETS = ["day", "month", "year"] as const;
export type KpiSparklineBucket = (typeof KPI_SPARKLINE_BUCKETS)[number];

const DAY_MS = 86_400_000;

/** The first instant, UTC, of the calendar period holding `at`. Weeks begin on Monday (ISO 8601). */
export function periodStart(at: Date, period: KpiPeriod): Date {
  const y = at.getUTCFullYear();
  const m = at.getUTCMonth();
  const d = at.getUTCDate();
  switch (period) {
    case "day":
      return new Date(Date.UTC(y, m, d));
    case "week": {
      const day = new Date(Date.UTC(y, m, d));
      const sinceMonday = (day.getUTCDay() + 6) % 7;
      return new Date(day.getTime() - sinceMonday * DAY_MS);
    }
    case "month":
      return new Date(Date.UTC(y, m, 1));
    case "quarter":
      return new Date(Date.UTC(y, m - (m % 3), 1));
    case "year":
      return new Date(Date.UTC(y, 0, 1));
  }
}

/** A half-open window `[from, to)` on the time field, in its own wire spelling. */
export interface KpiWindow {
  readonly from: string;
  readonly to: string;
}

const isoDate = (d: Date): string => d.toISOString().slice(0, 10);

/**
 * The current and the previous window of a comparison. On a calendar-date field the unit is a whole
 * day — today counts in full, and the previous window covers as many days — since a date carries no
 * time to cut at; on an instant the windows are cut at the millisecond.
 */
export function comparisonWindows(
  now: Date,
  period: KpiPeriod,
  fieldKind: "date" | "datetime",
): { readonly current: KpiWindow; readonly previous: KpiWindow } {
  const start = periodStart(now, period);
  const previousStart = periodStart(new Date(start.getTime() - 1), period);
  if (fieldKind === "datetime") {
    const elapsed = now.getTime() - start.getTime();
    const previousEnd = Math.min(previousStart.getTime() + elapsed, start.getTime());
    return {
      current: { from: start.toISOString(), to: now.toISOString() },
      previous: { from: previousStart.toISOString(), to: new Date(previousEnd).toISOString() },
    };
  }
  const tomorrow = periodStart(now, "day").getTime() + DAY_MS;
  const days = Math.round((tomorrow - start.getTime()) / DAY_MS);
  const previousEnd = Math.min(previousStart.getTime() + days * DAY_MS, start.getTime());
  return {
    current: { from: isoDate(start), to: isoDate(new Date(tomorrow)) },
    previous: { from: isoDate(previousStart), to: isoDate(new Date(previousEnd)) },
  };
}

function bucketStart(at: Date, bucket: KpiSparklineBucket): Date {
  return periodStart(at, bucket);
}

function addBuckets(at: Date, bucket: KpiSparklineBucket, n: number): Date {
  if (bucket === "day") return new Date(at.getTime() + n * DAY_MS);
  if (bucket === "month") return new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + n, 1));
  return new Date(Date.UTC(at.getUTCFullYear() + n, 0, 1));
}

/** The key the database gives a bucket: `YYYY-MM-DD`, `YYYY-MM` or `YYYY`, as the record path cuts. */
export function bucketKey(at: Date, bucket: KpiSparklineBucket): string {
  const iso = at.toISOString();
  return bucket === "day"
    ? iso.slice(0, 10)
    : bucket === "month"
      ? iso.slice(0, 7)
      : iso.slice(0, 4);
}

/**
 * The sparkline's buckets, oldest first, ending with the one holding `now`, and the window that
 * bounds them all.
 */
export function sparklineBuckets(
  now: Date,
  bucket: KpiSparklineBucket,
  points: number,
  fieldKind: "date" | "datetime",
): { readonly keys: readonly string[]; readonly window: KpiWindow } {
  const last = bucketStart(now, bucket);
  const first = addBuckets(last, bucket, -(points - 1));
  const end = addBuckets(last, bucket, 1);
  const keys: string[] = [];
  for (let i = 0; i < points; i += 1) keys.push(bucketKey(addBuckets(first, bucket, i), bucket));
  return {
    keys,
    window:
      fieldKind === "datetime"
        ? { from: first.toISOString(), to: end.toISOString() }
        : { from: isoDate(first), to: isoDate(end) },
  };
}

/** A decimal string as an exact integer at `scale` places, or null when it is not one. */
function units(text: string, scale: number): bigint | null {
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(text);
  if (m === null) return null;
  const frac = (m[3] ?? "").padEnd(scale, "0");
  if (frac.length > scale) return null;
  const n = BigInt(`${m[2]!}${frac}`);
  return m[1] === "-" ? -n : n;
}

function scaleOf(text: string): number {
  const dot = text.indexOf(".");
  return dot < 0 ? 0 : text.length - dot - 1;
}

function render(n: bigint, scale: number): string {
  const neg = n < 0n;
  const digits = (neg ? -n : n).toString().padStart(scale + 1, "0");
  const body =
    scale === 0 ? digits : `${digits.slice(0, digits.length - scale)}.${digits.slice(-scale)}`;
  return neg ? `-${body}` : body;
}

/** One figure's change: exact difference, and the percentage of the previous figure (null over zero). */
export interface KpiChange {
  readonly currency: string | null;
  readonly current: string | number | null;
  readonly previous: string | number | null;
  readonly absolute: string | number | null;
  readonly percent: number | null;
}

function changeOf(currency: string | null, cur: string | null, prev: string | null): KpiChange {
  if (cur === null || prev === null)
    return { currency, current: cur, previous: prev, absolute: null, percent: null };
  const scale = Math.max(scaleOf(cur), scaleOf(prev));
  const a = units(cur, scale);
  const b = units(prev, scale);
  if (a === null || b === null)
    return { currency, current: cur, previous: prev, absolute: null, percent: null };
  const diff = a - b;
  const percent = b === 0n ? null : Math.round((Number(diff) / Math.abs(Number(b))) * 1000) / 10;
  return { currency, current: cur, previous: prev, absolute: render(diff, scale), percent };
}

/**
 * The change from the previous figure to the current one: one entry for a count or a plain number,
 * one per currency present in both periods for transaction money. A currency present in one period
 * only is listed with no change, since there is nothing to compare it with.
 */
export function kpiChanges(
  current: AggregateValue,
  previous: AggregateValue,
): readonly KpiChange[] {
  if ("count" in current && "count" in previous) {
    const diff = current.count - previous.count;
    return [
      {
        currency: null,
        current: current.count,
        previous: previous.count,
        absolute: diff,
        percent:
          previous.count === 0 ? null : Math.round((diff / Math.abs(previous.count)) * 1000) / 10,
      },
    ];
  }
  if ("value" in current && "value" in previous)
    return [changeOf(null, current.value, previous.value)];
  if ("byCurrency" in current && "byCurrency" in previous) {
    const prev = new Map(previous.byCurrency.map((p) => [p.currency, p.value] as const));
    const cur = new Map(current.byCurrency.map((p) => [p.currency, p.value] as const));
    const currencies = [...new Set([...cur.keys(), ...prev.keys()])].sort((x, y) =>
      (x ?? "") < (y ?? "") ? -1 : (x ?? "") > (y ?? "") ? 1 : 0,
    );
    return currencies.map((c) => changeOf(c, cur.get(c) ?? null, prev.get(c) ?? null));
  }
  return [];
}

export type KpiThresholdStatus = "ok" | "warning" | "critical";

/**
 * Where one figure stands against a declared threshold, or why it has no standing: a value of no
 * figure (an empty sum), or several figures (money in more than one currency), which one threshold
 * number cannot be compared with honestly.
 */
export function kpiThresholdStatus(
  value: AggregateValue,
  threshold: {
    readonly warning?: number | undefined;
    readonly critical?: number | undefined;
    readonly direction: "higher_is_better" | "lower_is_better";
  },
):
  | { readonly computed: true; readonly status: KpiThresholdStatus; readonly figure: number }
  | { readonly computed: false; readonly reason: "no_value" | "threshold_needs_one_figure" } {
  let text: string | number | null;
  if ("count" in value) text = value.count;
  else if ("value" in value) text = value.value;
  else if (value.byCurrency.length === 1) text = value.byCurrency[0]!.value;
  else if (value.byCurrency.length === 0) text = null;
  else return { computed: false, reason: "threshold_needs_one_figure" };
  if (text === null) return { computed: false, reason: "no_value" };
  const figure = typeof text === "number" ? text : Number(text);
  if (!Number.isFinite(figure)) return { computed: false, reason: "no_value" };
  const higher = threshold.direction === "higher_is_better";
  const breaches = (limit: number | undefined): boolean =>
    limit !== undefined && (higher ? figure < limit : figure > limit);
  const status: KpiThresholdStatus = breaches(threshold.critical)
    ? "critical"
    : breaches(threshold.warning)
      ? "warning"
      : "ok";
  return { computed: true, status, figure };
}
