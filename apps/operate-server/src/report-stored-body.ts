import { z } from "zod";

import {
  REPORT_AGGREGATE_FNS,
  REPORT_BUCKETS,
  REPORT_WITHHELD_REASONS,
  type AggregateValue,
  type FinishedReport,
  type ReportPlan,
} from "./report-builder-model.js";

/**
 * A declared report's stored delivery, read back for its CSV (ADR-0637).
 *
 * A person's delivery keeps the run route's own response body (ADR-0628), and that body already
 * carries everything the report's CSV is written from: the planned columns, groups and aggregates, the
 * rows, and the totals. So a delivery is downloaded as the CSV of what the slot sent, headed in the
 * reader's language now, rather than by running the report again as they are now.
 *
 * The body is read from a row, so it is parsed here and never trusted by its type (ADR-0362): a row
 * that is not a body this binary writes answers `null`, and the route refuses it rather than writing a
 * CSV from guesses.
 */

const scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const withheld = z.enum(REPORT_WITHHELD_REASONS).nullable();

const column = z.object({
  key: z.string(),
  field: z.string(),
  via: z.string().nullable(),
  kind: z.string(),
  target: z.string().nullable(),
  withheld,
});

const group = z.object({
  key: z.string(),
  field: z.string(),
  via: z.string().nullable(),
  bucket: z.enum(REPORT_BUCKETS).nullable(),
  kind: z.string(),
  target: z.string().nullable(),
  labelWithheld: withheld,
});

const aggregate = z.object({
  key: z.string(),
  fn: z.enum(REPORT_AGGREGATE_FNS),
  field: z.string().nullable(),
  measure: z.enum(["count", "number", "money", "temporal"]),
  scale: z.number().int(),
  money: z.enum(["transaction", "functional"]).nullable(),
  withheld,
});

const aggregateValue: z.ZodType<AggregateValue> = z.union([
  z.object({ count: z.number() }),
  z.object({ value: z.string().nullable() }),
  z.object({
    byCurrency: z.array(z.object({ currency: z.string().nullable(), value: z.string() })),
  }),
]);

const detailRow = z.object({ id: z.string().nullable(), cells: z.record(scalar) });
const groupedRow = z.object({
  keys: z.record(scalar),
  labels: z.record(scalar),
  values: z.record(aggregateValue),
});

const StoredBodySchema = z.object({
  entity: z.string().min(1),
  mode: z.enum(["detail", "grouped", "totals"]),
  columns: z.array(column),
  groups: z.array(group),
  aggregates: z.array(aggregate),
  rows: z.array(z.unknown()),
  totals: z.record(aggregateValue),
});

/** What the CSV writer reads of a run, recovered from a stored body. */
export interface StoredReportBody {
  readonly plan: Pick<ReportPlan, "entity" | "mode" | "columns" | "groups" | "aggregates">;
  readonly finished: Pick<FinishedReport, "detailRows" | "groupedRows">;
  readonly totals: Readonly<Record<string, AggregateValue>>;
}

/** The stored body's plan, rows and totals, or null when the stored JSON is not a body written here. */
export function parseStoredReportBody(stored: unknown): StoredReportBody | null {
  const parsed = StoredBodySchema.safeParse(stored);
  if (!parsed.success) return null;
  const b = parsed.data;
  if (b.mode === "detail") {
    const rows = z.array(detailRow).safeParse(b.rows);
    if (!rows.success) return null;
    return {
      plan: b,
      finished: { detailRows: rows.data, groupedRows: [] },
      totals: b.totals,
    };
  }
  const rows = z.array(groupedRow).safeParse(b.rows);
  if (!rows.success) return null;
  return {
    plan: b,
    finished: { detailRows: [], groupedRows: rows.data },
    totals: b.totals,
  };
}
