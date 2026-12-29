import { z } from "zod";

import { percentOf } from "./report-analytics.js";
import {
  csvCell,
  type AggregateValue,
  type PlannedAggregate,
  type PlannedGroup,
  type Scalar,
} from "./report-builder-model.js";

/**
 * A pivot, funnel or cohort report as the grid a reader sees (ADR-0646), written as CSV. The export
 * route and both schedule paths (ADR-0582, ADR-0628) wrote the long form of the run underneath — a
 * pivot's cells one group per line, a funnel's one count, a cohort's sizes — which is not the report a
 * person built. Pure: it lays out what the run already computed as the viewer, and every cell goes
 * through the long form's own `csvCell`, so a would-be formula is made inert by the same rule.
 *
 * Two rules carry over from the long form. A measure withheld from the reader is left out of the file
 * entirely (the JSON names it), and money is written one line per currency with a currency column,
 * never added across currencies.
 */

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const aggregateValue: z.ZodType<AggregateValue> = z.union([
  z.object({ count: z.number() }),
  z.object({ value: z.string().nullable() }),
  z.object({
    byCurrency: z.array(z.object({ currency: z.string().nullable(), value: z.string() })),
  }),
]);
const figures = z.record(aggregateValue);
const pivotLine = z.object({
  /** A subtotal's level (ADR-0656); absent on a row, and on a subtotal stored before it, which is level 1. */
  level: z.number().int().min(1).optional(),
  keys: z.array(scalar),
  labels: z.array(scalar),
  cells: z.array(figures.nullable()),
  total: figures.nullable(),
});

/**
 * What the grid writer reads of a pivot answer (the run route's `pivot`). Parsed, never trusted by
 * its type (ADR-0362): the same schema reads a run in hand and a stored delivery's body.
 */
export const GridPivotSchema = z.object({
  computed: z.literal(true),
  rowKeys: z.array(z.string()),
  columnKeys: z.array(z.string()),
  measureKeys: z.array(z.string()),
  columns: z.array(
    z.object({ keys: z.array(scalar), labels: z.array(scalar), total: figures.nullable() }),
  ),
  rows: z.array(pivotLine),
  grandTotal: figures,
  subtotals: z.array(pivotLine).nullable().optional(),
});
export type GridPivot = z.infer<typeof GridPivotSchema>;

export const GridFunnelSchema = z.object({
  computed: z.literal(true),
  steps: z.array(
    z.object({
      name: z.string(),
      count: z.number(),
      fromPrevious: z.number().nullable(),
      fromFirst: z.number().nullable(),
    }),
  ),
});
export type GridFunnel = z.infer<typeof GridFunnelSchema>;

export const GridCohortSchema = z.object({
  computed: z.literal(true),
  retentionBuckets: z.number().int().min(0),
  rows: z.array(
    z.object({
      cohort: z.string(),
      size: z.number(),
      cells: z.array(z.object({ offset: z.number().int(), count: z.number() })),
      beforeCohort: z.number(),
      beyondWindow: z.number(),
      withoutEvent: z.number(),
    }),
  ),
});
export type GridCohort = z.infer<typeof GridCohortSchema>;

type Figures = Readonly<Record<string, AggregateValue>>;

export interface GridCsvHeadings {
  readonly group: (g: PlannedGroup) => string;
  readonly aggregate: (a: PlannedAggregate) => string;
  readonly currency: string;
  readonly total: string;
  readonly subtotal: string;
  readonly functionalCurrency: string;
  readonly step: string;
  readonly count: string;
  readonly fromPrevious: string;
  readonly fromFirst: string;
  readonly cohort: string;
  readonly size: string;
  readonly period: (offset: number) => string;
  /** A period's percentage of the cohort's size (ADR-0656). */
  readonly periodPercent: (offset: number) => string;
  readonly beforeCohort: string;
  readonly beyondWindow: string;
  readonly withoutEvent: string;
}

function text(v: Scalar | undefined): string {
  return v === null || v === undefined ? "" : String(v);
}

/** A group's value as a heading or a row cell: the label read through a reference when shown, else the key. */
function shownValue(key: Scalar | undefined, label: Scalar | undefined): string {
  return label !== null && label !== undefined ? String(label) : text(key);
}

/**
 * The subtotals a pivot shows after row `ri` (ADR-0646, ADR-0656): one per leading prefix of the row
 * fields whose last row this is, deepest first, as the run answered them. A subtotal with no `level`
 * was stored before ADR-0656 and is the first row field's. Nothing is recomputed: a prefix whose
 * subtotal the run did not answer has no line.
 */
export function pivotSubtotalsAfterRow(pv: GridPivot, ri: number): GridPivot["rows"] {
  const subtotals = pv.subtotals ?? null;
  const row = pv.rows[ri];
  if (subtotals === null || row === undefined || pv.rowKeys.length < 2) return [];
  const next = pv.rows[ri + 1];
  const prefix = (keys: readonly Scalar[], level: number) => JSON.stringify(keys.slice(0, level));
  const out: GridPivot["rows"][number][] = [];
  for (let level = pv.rowKeys.length - 1; level >= 1; level -= 1) {
    const id = prefix(row.keys, level);
    if (next !== undefined && prefix(next.keys, level) === id) continue;
    const s = subtotals.find((x) => (x.level ?? 1) === level && prefix(x.keys, level) === id);
    if (s !== undefined) out.push(s);
  }
  return out;
}

/**
 * A pivot as a grid: one line per row (and per currency in it when a measure is money), a subtotal
 * line after each first row field's rows when there are two row fields, and a total line with each
 * column's margin and the grand total. A cell, a margin and a subtotal are written as read, never
 * recomputed here.
 */
export function pivotGridCsv(
  plan: {
    readonly groups: readonly PlannedGroup[];
    readonly aggregates: readonly PlannedAggregate[];
  },
  pv: GridPivot,
  h: GridCsvHeadings,
): string {
  const groupOf = (key: string): PlannedGroup | undefined => plan.groups.find((g) => g.key === key);
  const aggs = plan.aggregates.filter((a) => a.withheld === null && pv.measureKeys.includes(a.key));
  const hasMoney = aggs.some((a) => a.measure === "money");
  const rowHeads = pv.rowKeys.map((k) => {
    const g = groupOf(k);
    return g === undefined ? k : h.group(g);
  });
  const columnTitle = (c: GridPivot["columns"][number]): string =>
    c.keys.map((k, i) => shownValue(k, c.labels[i])).join(" / ");
  const measureTitle = (title: string, a: PlannedAggregate): string =>
    aggs.length === 1 ? title : `${title} — ${h.aggregate(a)}`;
  const lines: string[][] = [
    [
      ...rowHeads,
      ...(hasMoney ? [h.currency] : []),
      ...pv.columns.flatMap((c) => aggs.map((a) => measureTitle(columnTitle(c), a))),
      ...aggs.map((a) => measureTitle(h.total, a)),
    ],
  ];
  const cellOf = (values: Figures | null, a: PlannedAggregate, currency: string | null): string => {
    const v = values?.[a.key];
    if (v === undefined) return "";
    if ("count" in v) return String(v.count);
    if ("value" in v) return v.value ?? "";
    return v.byCurrency.find((x) => x.currency === currency)?.value ?? "";
  };
  const currenciesOf = (figures: readonly (Figures | null)[]): (string | null)[] => {
    const set = new Set<string | null>();
    for (const f of figures) {
      for (const a of aggs) {
        const v = f?.[a.key];
        if (v !== undefined && "byCurrency" in v) for (const x of v.byCurrency) set.add(x.currency);
      }
    }
    return set.size === 0 ? [null] : [...set];
  };
  const emit = (prefix: string[], cells: readonly (Figures | null)[], total: Figures | null) => {
    for (const currency of hasMoney ? currenciesOf([...cells, total]) : [null]) {
      lines.push([
        ...prefix,
        ...(hasMoney ? [currency ?? h.functionalCurrency] : []),
        ...cells.flatMap((cell) => aggs.map((a) => cellOf(cell, a, currency))),
        ...aggs.map((a) => cellOf(total, a, currency)),
      ]);
    }
  };
  pv.rows.forEach((row, i) => {
    emit(
      row.keys.map((k, j) => shownValue(k, row.labels[j])),
      row.cells,
      row.total,
    );
    // Each subtotal ending at this row (ADR-0646, ADR-0656), deepest first: its prefix's values, the
    // word in the column after them, and blanks for the row fields it does not fix.
    for (const s of pivotSubtotalsAfterRow(pv, i)) {
      const level = s.level ?? 1;
      emit(
        [
          ...s.keys.slice(0, level).map((k, j) => shownValue(k, s.labels[j])),
          h.subtotal,
          ...pv.rowKeys.slice(level + 1).map(() => ""),
        ],
        s.cells,
        s.total,
      );
    }
  });
  emit(
    pv.rowKeys.map((_, i) => (i === 0 ? h.total : "")),
    pv.columns.map((c) => c.total),
    pv.grandTotal,
  );
  return lines.map((l) => l.map(csvCell).join(",")).join("\r\n");
}

/** A funnel as a grid: one line per step, its count and its conversions. */
export function funnelGridCsv(f: GridFunnel, h: GridCsvHeadings): string {
  const lines: string[][] = [[h.step, h.count, h.fromPrevious, h.fromFirst]];
  for (const s of f.steps) {
    lines.push([
      s.name,
      String(s.count),
      s.fromPrevious === null ? "" : String(s.fromPrevious),
      s.fromFirst === null ? "" : String(s.fromFirst),
    ]);
  }
  return lines.map((l) => l.map(csvCell).join(",")).join("\r\n");
}

/**
 * A cohort as a grid: one line per cohort, its size, how many of its records had their activity in
 * each period after it, the records placed outside those periods, and then each period's count as a
 * percentage of the cohort's size (ADR-0656). The percentages are appended after every column the
 * grid wrote before, so a reader of the earlier columns by position or by heading reads what it read.
 */
export function cohortGridCsv(c: GridCohort, h: GridCsvHeadings): string {
  const periods = Array.from({ length: c.retentionBuckets }, (_, i) => i);
  const lines: string[][] = [
    [
      h.cohort,
      h.size,
      ...periods.map((p) => h.period(p)),
      h.beforeCohort,
      h.beyondWindow,
      h.withoutEvent,
      ...periods.map((p) => h.periodPercent(p)),
    ],
  ];
  c.rows.forEach((r) => {
    const counts = periods.map((p) => r.cells.find((x) => x.offset === p)?.count ?? 0);
    lines.push([
      r.cohort,
      String(r.size),
      ...counts.map(String),
      String(r.beforeCohort),
      String(r.beyondWindow),
      String(r.withoutEvent),
      // Of the cohort's size, as the run route and the console show it (`percentOf`), from the counts
      // in this line; blank for an empty cohort, which has no share to state.
      ...counts.map((n) => {
        const pct = percentOf(n, r.size);
        return pct === null ? "" : String(pct);
      }),
    ]);
  });
  return lines.map((l) => l.map(csvCell).join(",")).join("\r\n");
}

/**
 * The grid of a run's analysis when its kind has one and it was computed, or null — a table report,
 * or an analysis the run could not compute (`computed: false`), whose long form is what the file
 * holds instead, as it did before. Each analysis is parsed rather than trusted, so a stored body this
 * binary did not write falls back the same way.
 */
export function analysisGridCsv(
  plan: {
    readonly groups: readonly PlannedGroup[];
    readonly aggregates: readonly PlannedAggregate[];
  },
  analysed: {
    readonly pivot?: unknown;
    readonly funnel?: unknown;
    readonly cohort?: unknown;
  },
  h: GridCsvHeadings,
): string | null {
  const pivot = GridPivotSchema.safeParse(analysed.pivot);
  if (pivot.success) return pivotGridCsv(plan, pivot.data, h);
  const funnel = GridFunnelSchema.safeParse(analysed.funnel);
  if (funnel.success) return funnelGridCsv(funnel.data, h);
  const cohort = GridCohortSchema.safeParse(analysed.cohort);
  if (cohort.success) return cohortGridCsv(cohort.data, h);
  return null;
}
