// The report builder's client (ADR-0578): the definition a person builds, the saved-report catalog,
// and the result a run returns. Every run is answered by the server under the viewer's own grants,
// so this module never decides what a person may see — it renders what the server says, including
// what it withheld and why.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";
import type { UiEntitySchema, UiFieldSchema } from "@/lib/schema";

export const AGGREGATE_FNS = ["count", "sum", "min", "max", "avg"] as const;
export type AggregateFn = (typeof AGGREGATE_FNS)[number];
export const DATE_BUCKETS = ["day", "month", "year"] as const;
/** A time of day cut to its hour or its hour and minute (ADR-0598). */
export const TIME_BUCKETS = ["hour", "minute"] as const;
/** Any bucket a group may be cut by; which ones a field takes depends on its kind. */
export type DateBucket = (typeof DATE_BUCKETS)[number] | (typeof TIME_BUCKETS)[number];
export const FILTER_OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "in", "contains"] as const;
export type FilterOp = (typeof FILTER_OPS)[number];
export const SHARINGS = ["private", "entity_readers", "roles"] as const;
export type Sharing = (typeof SHARINGS)[number];
export const ROW_LIMIT_MAX = 5000;

/** What a saved report lays its figures out as (ADR-0636); a definition naming none is a table. */
export const REPORT_KINDS = ["table", "pivot", "funnel", "cohort"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];
/** Row fields a pivot takes at most (ADR-0656), mirroring the server's `PIVOT_MAX_ROW_FIELDS`. */
export const PIVOT_MAX_ROW_FIELDS = 3;
/** Column fields a pivot takes at most (ADR-0636), mirroring the server's `PIVOT_MAX_COLUMN_FIELDS`. */
export const PIVOT_MAX_COLUMN_FIELDS = 2;
export const FUNNEL_MAX_STEPS = 10;
export const COHORT_MAX_RETENTION_BUCKETS = 36;
/** The buckets a cohort is cut by. */
export const COHORT_BUCKETS = ["day", "month", "year"] as const;

export interface ReportFilter {
  readonly field: string;
  readonly op: FilterOp;
  readonly value: string;
}

export interface ReportDefinition {
  readonly entity: string;
  readonly columns: readonly { readonly field: string; readonly via?: string }[];
  readonly filters: readonly {
    readonly field: string;
    readonly op: FilterOp;
    readonly value: string;
  }[];
  readonly groupBy: readonly {
    readonly field: string;
    readonly via?: string;
    readonly bucket?: DateBucket;
  }[];
  readonly aggregates: readonly { readonly fn: AggregateFn; readonly field?: string }[];
  readonly sort: readonly { readonly key: string; readonly direction: "asc" | "desc" }[];
  readonly limit: number;
  /** Absent on a table, and on every definition saved before ADR-0636. */
  readonly kind?: ReportKind;
  /** A pivot: the first `rows` groups are its row fields, the rest its column fields. */
  readonly pivot?: { readonly rows: number };
  /**
   * A funnel: each step within every step before it; `window` bounds `windowField` (`created_at` when
   * absent, ADR-0646) back from the run (`P30D`), or null.
   */
  readonly funnel?: {
    readonly steps: readonly { readonly name: string; readonly filters: readonly ReportFilter[] }[];
    readonly window: string | null;
    readonly windowField?: string;
  };
  /** A cohort: the one group is its cohort field; activity is counted by the period it fell in. */
  readonly cohort?: {
    readonly activityField: string;
    readonly retentionFilters: readonly ReportFilter[];
    readonly retentionBuckets: number;
  };
}

export function emptyDefinition(entity: string): ReportDefinition {
  return { entity, columns: [], filters: [], groupBy: [], aggregates: [], sort: [], limit: 500 };
}

export function kindOf(d: ReportDefinition): ReportKind {
  return d.kind ?? "table";
}

/**
 * A definition moved to another kind, keeping what the new kind can use and setting what it needs
 * (ADR-0636). The server checks the result again and refuses what does not fit, by name.
 */
export function withKind(d: ReportDefinition, kind: ReportKind): ReportDefinition {
  const table: ReportDefinition = {
    entity: d.entity,
    columns: d.columns,
    filters: d.filters,
    groupBy: d.groupBy,
    aggregates: d.aggregates,
    sort: d.sort,
    limit: d.limit,
  };
  const count = [{ fn: "count" as const }];
  switch (kind) {
    case "table":
      return { ...table, groupBy: table.groupBy.slice(0, 2) };
    case "pivot":
      return {
        ...table,
        columns: [],
        sort: [],
        limit: ROW_LIMIT_MAX,
        aggregates: table.aggregates.length === 0 ? count : table.aggregates,
        groupBy: table.groupBy.slice(0, PIVOT_MAX_ROW_FIELDS + PIVOT_MAX_COLUMN_FIELDS),
        kind,
        pivot: { rows: Math.min(PIVOT_MAX_ROW_FIELDS, Math.max(1, table.groupBy.length - 1)) },
      };
    case "funnel":
      return {
        ...table,
        columns: [],
        groupBy: [],
        sort: [],
        aggregates: count,
        limit: 1,
        kind,
        funnel: d.funnel ?? { steps: [], window: null },
      };
    case "cohort":
      return {
        ...table,
        columns: [],
        sort: [],
        aggregates: count,
        limit: ROW_LIMIT_MAX,
        groupBy: [],
        kind,
        cohort: d.cohort ?? { activityField: "", retentionFilters: [], retentionBuckets: 12 },
      };
  }
}

export type Scalar = string | number | boolean | null;

export type AggregateValue =
  | { readonly count: number }
  | { readonly value: string | null }
  | {
      readonly byCurrency: readonly { readonly currency: string | null; readonly value: string }[];
    };

export type WithheldReason =
  | "field_not_readable"
  | "target_field_not_readable"
  | "target_not_readable"
  | "currency_not_readable";

export interface ReportResult {
  readonly entity: string;
  readonly mode: "detail" | "grouped" | "totals";
  readonly columns: readonly {
    readonly key: string;
    readonly field: string;
    readonly via: string | null;
    readonly kind: string;
    readonly target: string | null;
    readonly withheld: WithheldReason | null;
  }[];
  readonly groups: readonly {
    readonly key: string;
    readonly field: string;
    readonly via: string | null;
    readonly bucket: DateBucket | null;
    readonly kind: string;
    readonly target: string | null;
    readonly labelWithheld: WithheldReason | null;
  }[];
  readonly aggregates: readonly {
    readonly key: string;
    readonly fn: AggregateFn;
    readonly field: string | null;
    readonly measure: "count" | "number" | "money" | "temporal";
    readonly withheld: WithheldReason | null;
  }[];
  readonly rows: readonly (
    | { readonly id: string | null; readonly cells: Readonly<Record<string, Scalar>> }
    | {
        readonly keys: Readonly<Record<string, Scalar>>;
        readonly labels: Readonly<Record<string, Scalar>>;
        readonly values: Readonly<Record<string, AggregateValue>>;
      }
  )[];
  readonly totals: Readonly<Record<string, AggregateValue>>;
  readonly rowsShown: number;
  readonly rowsTotal: number;
  readonly truncated: boolean;
  readonly scan: {
    readonly recordsRead: number;
    readonly complete: boolean;
    readonly ceiling: number;
  };
  /** Where the groups and totals were computed (ADR-0591); absent from a server that predates it. */
  readonly aggregation?:
    | {
        readonly path: "database";
        readonly groupsRead: number;
        readonly groupCount: number;
        readonly groupCeiling: number;
        readonly groupsComplete: boolean;
        /** Whether the rows, the row count and the totals were read in one snapshot (ADR-0620). */
        readonly snapshot?: boolean;
      }
    | { readonly path: "memory"; readonly reason: string; readonly field: string | null };
  readonly hops: { readonly unread: number; readonly ceiling: number };
  readonly withheld: readonly {
    readonly key: string;
    readonly entity: string;
    readonly field: string;
    readonly reason: WithheldReason;
  }[];
  readonly unreadableValues: number;
  readonly runAt: string;
}

export interface SavedReport {
  readonly id: string;
  readonly name: string;
  readonly description: string | null;
  readonly entity: string;
  readonly ownerId: string;
  readonly sharing: Sharing;
  readonly sharedRoles: readonly string[];
  readonly definition: ReportDefinition;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly canEdit: boolean;
}

export interface SavedReportInput {
  readonly name: string;
  readonly description: string | null;
  readonly sharing: Sharing;
  readonly sharedRoles: readonly string[];
  readonly definition: ReportDefinition;
}

async function failure(res: Response): Promise<never> {
  handleUnauthorized(res);
  let text: string;
  try {
    text = await res.text();
  } catch {
    text = res.statusText;
  }
  throw new ApiError(res.status, text);
}

const BASE = "/api/v1/report-builder";

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      accept: "application/json",
      ...(init?.body !== undefined ? { "content-type": "application/json" } : {}),
    },
  });
  if (!res.ok) return failure(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export function previewReport(definition: ReportDefinition): Promise<AnalysedResult> {
  return call<AnalysedResult>("/preview", {
    method: "POST",
    body: JSON.stringify({ definition }),
  });
}

export function getSavedReport(id: string): Promise<SavedReport> {
  return call<SavedReport>(`/reports/${encodeURIComponent(id)}`);
}

export function saveReport(input: SavedReportInput): Promise<SavedReport> {
  return call<SavedReport>("/reports", { method: "POST", body: JSON.stringify(input) });
}

export function editReport(
  id: string,
  expectedVersion: number,
  input: SavedReportInput,
): Promise<SavedReport> {
  return call<SavedReport>(`/reports/${encodeURIComponent(id)}`, {
    method: "PUT",
    body: JSON.stringify({ ...input, expectedVersion }),
  });
}

export function deleteReport(id: string): Promise<void> {
  return call<void>(`/reports/${encodeURIComponent(id)}`, { method: "DELETE" });
}

/** A report this system's design declares (ADR-0598): read-only, run under the viewer's own grants. */
export const DECLARED_NOT_RUNNABLE_REASONS = [
  "kind_not_runnable",
  "filter_not_runnable",
  "aggregation_not_runnable",
  "bucket_not_runnable",
  "field_path_not_runnable",
  "shape_not_runnable",
  "limit_not_runnable",
  "obligation_not_discharged",
  "definition_invalid",
] as const;
export type DeclaredNotRunnableReason = (typeof DECLARED_NOT_RUNNABLE_REASONS)[number];

export const DECLARED_OMITTED_PARTS = [
  "comparison",
  "sparkline",
  "threshold",
  "timeWindow",
] as const;
export type DeclaredOmittedPart = (typeof DECLARED_OMITTED_PARTS)[number];

interface DeclaredReportBase {
  readonly id: string;
  readonly kind: string;
  readonly entity: string;
  readonly label: Readonly<Record<string, string>> | null;
  readonly description: string | null;
  readonly builtIn: true;
  readonly canEdit: false;
}

export type DeclaredReport =
  | (DeclaredReportBase & {
      readonly runnable: true;
      readonly definition: ReportDefinition;
      readonly omitted: readonly string[];
    })
  | (DeclaredReportBase & {
      readonly runnable: false;
      readonly reason: string;
      readonly detail: string;
    });

export interface ReportCatalog {
  readonly saved: readonly SavedReport[];
  /** Absent from a server that predates ADR-0598, which serves no declared report. */
  readonly declared: readonly DeclaredReport[];
}

export async function listReports(): Promise<ReportCatalog> {
  const body = await call<{ data: SavedReport[]; declared?: DeclaredReport[] }>("/reports");
  return { saved: body.data, declared: body.declared ?? [] };
}

/** Why a pivot, funnel or cohort was not computed, among the reasons the console names. */
export const ANALYTICS_NOT_COMPUTED_REASONS = [
  "pushdown_disabled",
  "row_policy",
  "store_does_not_aggregate",
  "time_field_withheld",
  "encrypted_at_rest",
  "read_ceiling",
  "filter_not_served",
  "steps_not_one_moment",
] as const;
export type AnalyticsNotComputedReason = (typeof ANALYTICS_NOT_COMPUTED_REASONS)[number];

export function isAnalyticsNotComputedReason(v: string): v is AnalyticsNotComputedReason {
  return (ANALYTICS_NOT_COMPUTED_REASONS as readonly string[]).includes(v);
}

export interface AnalyticsNotComputed {
  readonly computed: false;
  readonly reason: string;
  readonly detail: string;
}

/** Where an analysis was computed (ADR-0636): in the database, or record by record from the list. */
export type AnalyticsPath = "database" | "memory";

type Figures = Readonly<Record<string, AggregateValue>>;

/**
 * A pivot (ADR-0627, ADR-0636, ADR-0656): up to three row fields by up to two column fields, a cell per
 * intersection, and each row's and column's own margin beside it. Absent margins (`total: null`) are
 * said by `marginsComplete`.
 */
export interface PivotAnswer {
  readonly computed: true;
  readonly path?: AnalyticsPath;
  readonly snapshot?: boolean;
  readonly rowKeys: readonly string[];
  readonly columnKeys: readonly string[];
  readonly measureKeys: readonly string[];
  readonly columns: readonly {
    readonly keys: readonly Scalar[];
    readonly labels: readonly Scalar[];
    readonly total: Figures | null;
  }[];
  readonly rows: readonly {
    readonly keys: readonly Scalar[];
    readonly labels: readonly Scalar[];
    readonly cells: readonly (Figures | null)[];
    readonly total: Figures | null;
  }[];
  readonly grandTotal: Figures;
  readonly marginsComplete: boolean;
  /**
   * With two or more row fields, one subtotal per value of each leading prefix of the row fields
   * (ADR-0646, ADR-0656), each its own grouping's figure, in the order shown; null with one row
   * field, absent from a server before ADR-0646. `level` is how many leading row fields it fixes,
   * absent from a server before ADR-0656, where every subtotal is the first field's.
   */
  readonly subtotals?:
    | readonly {
        readonly level?: number;
        readonly keys: readonly Scalar[];
        readonly labels: readonly Scalar[];
        readonly cells: readonly (Figures | null)[];
        readonly total: Figures | null;
      }[]
    | null;
  readonly subtotalsComplete?: boolean;
  readonly cellsShown: number;
  readonly cellsTotal: number;
  readonly columnsCut: number;
  readonly truncated: boolean;
}

/**
 * The subtotals a pivot shows after row `ri` (ADR-0646, ADR-0656): one per leading prefix of the row
 * fields whose last row this is, deepest first, as the server answered them. The server's grid writer
 * (`pivotSubtotalsAfterRow`) places them by the same rule, so the screen and the export agree.
 */
export function pivotSubtotalsAfterRow(
  pivot: PivotAnswer,
  ri: number,
): NonNullable<PivotAnswer["subtotals"]> {
  const subtotals = pivot.subtotals ?? null;
  const row = pivot.rows[ri];
  if (subtotals === null || row === undefined || pivot.rowKeys.length < 2) return [];
  const next = pivot.rows[ri + 1];
  const prefix = (keys: readonly Scalar[], level: number) => JSON.stringify(keys.slice(0, level));
  const out: NonNullable<PivotAnswer["subtotals"]>[number][] = [];
  for (let level = pivot.rowKeys.length - 1; level >= 1; level -= 1) {
    const id = prefix(row.keys, level);
    if (next !== undefined && prefix(next.keys, level) === id) continue;
    const s = subtotals.find((x) => (x.level ?? 1) === level && prefix(x.keys, level) === id);
    if (s !== undefined) out.push(s);
  }
  return out;
}

/** A funnel (ADR-0627): each step within every step before it. */
export type FunnelAnswer =
  | {
      readonly computed: true;
      readonly path?: AnalyticsPath;
      readonly window: {
        readonly declared: string;
        readonly field: string;
        readonly from: string;
        readonly to: string;
      } | null;
      readonly steps: readonly {
        readonly name: string;
        readonly count: number;
        readonly fromPrevious: number | null;
        readonly fromFirst: number | null;
      }[];
      /** On the database path, whether the steps and the report's own total read one snapshot. */
      readonly snapshot: boolean;
    }
  | AnalyticsNotComputed;

/** A cohort (ADR-0627): records by the period of one date, activity by periods after it. */
export type CohortAnswer =
  | {
      readonly computed: true;
      readonly path?: AnalyticsPath;
      readonly cohortField: string;
      readonly activityField: string;
      readonly bucket: "day" | "month" | "year";
      readonly retentionBuckets: number;
      readonly rows: readonly {
        readonly cohort: string;
        readonly size: number;
        readonly cells: readonly {
          readonly offset: number;
          readonly count: number;
          readonly percent: number | null;
        }[];
        readonly beforeCohort: number;
        readonly beyondWindow: number;
        readonly withoutEvent: number;
      }[];
      /** The range shown: only cohorts before `before` (ADR-0636), or the latest when null. */
      readonly range?: { readonly before: string | null };
      /** Whether cohorts exist before the oldest one shown. */
      readonly earlier?: boolean;
      readonly cohortsShown: number;
      readonly cohortsTotal: number;
      /** Null on an earlier range, which does not count the records with no cohort date. */
      readonly withoutCohortDate: number | null;
      readonly truncated: boolean;
      readonly snapshot: boolean;
    }
  | AnalyticsNotComputed;

/** The layout a report's kind adds beside its run (absent for a table). */
export interface ReportAnalytics {
  readonly pivot?: PivotAnswer;
  readonly funnel?: FunnelAnswer;
  readonly cohort?: CohortAnswer;
}

/** A run with the layout its kind adds. */
export type AnalysedResult = ReportResult & ReportAnalytics;

/** A declared report's run: the report it ran, and the layout its kind adds (absent for other kinds). */
export type DeclaredRunResult = AnalysedResult & {
  readonly report: DeclaredReport;
};

/** The query a run asks for an earlier range of cohorts with, or none (ADR-0636). */
function rangeQuery(cohortsBefore: string | null | undefined): string {
  return cohortsBefore === undefined || cohortsBefore === null
    ? ""
    : `?cohortsBefore=${encodeURIComponent(cohortsBefore)}`;
}

export function runDeclaredReport(
  id: string,
  cohortsBefore?: string | null,
): Promise<DeclaredRunResult> {
  return call<DeclaredRunResult>(
    `/declared/${encodeURIComponent(id)}/run${rangeQuery(cohortsBefore)}`,
  );
}

/** What a declared report's scheduled slot left for the reader (ADR-0628). */
export interface DeclaredDeliveryView {
  readonly id: string;
  readonly reportId: string;
  readonly slot: string;
  readonly status: "delivered" | "too_large" | "suppressed" | "skipped" | "refused";
  readonly reason: string | null;
  readonly rowsTotal: number | null;
  readonly truncated: boolean;
  readonly columnsShown: readonly string[];
  readonly columnsWithheld: readonly string[];
  readonly locale: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface OpenedDeclaredDelivery {
  readonly delivery: DeclaredDeliveryView;
  /** The report as it ran for the reader at the slot; null when nothing was kept. */
  readonly result: (ReportResult & { readonly report: DeclaredReport }) | null;
}

/** Opens the reader's own delivery of a declared report; the server refuses anyone else's. */
export function openDeclaredDelivery(deliveryId: string): Promise<OpenedDeclaredDelivery> {
  return call<OpenedDeclaredDelivery>(`/declared-deliveries/${encodeURIComponent(deliveryId)}`);
}

/** One page of the reader's own earlier deliveries of a declared report (ADR-0647). */
export interface DeclaredDeliveryPage {
  readonly deliveries: readonly DeclaredDeliveryView[];
  /** The cursor for the next, older page; null on the last page. */
  readonly nextCursor: string | null;
}

/**
 * The reader's own earlier deliveries of a declared report, newest first, one page at a time
 * (ADR-0637, ADR-0647). The server lists only the caller's own; a report not shown to them answers
 * 404. Pass the previous page's `nextCursor` to read the next.
 */
export async function listDeclaredDeliveries(
  id: string,
  cursor: string | null = null,
): Promise<DeclaredDeliveryPage> {
  const query = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  const body = await call<{ deliveries: DeclaredDeliveryView[]; nextCursor?: string | null }>(
    `/declared/${encodeURIComponent(id)}/deliveries${query}`,
  );
  // A server from before paging answers no cursor: its one page is the whole list.
  return { deliveries: body.deliveries, nextCursor: body.nextCursor ?? null };
}

/** Where the browser downloads what one delivery sent, as CSV headed in `locale` (ADR-0637). */
export function declaredDeliveryCsvHref(deliveryId: string, locale: string): string {
  return `${BASE}/declared-deliveries/${encodeURIComponent(deliveryId)}/csv?locale=${encodeURIComponent(locale)}`;
}

/** Where the browser downloads a declared report's CSV. */
export function declaredExportHref(id: string, locale: string): string {
  return `${BASE}/declared/${encodeURIComponent(id)}/export?locale=${encodeURIComponent(locale)}`;
}

/** A declared report's name in the reader's language: its label, else its id. */
export function declaredReportName(r: DeclaredReport, locale: string): string {
  return r.label?.[locale] ?? r.label?.["en"] ?? r.id;
}

export function isDeclaredNotRunnableReason(v: string): v is DeclaredNotRunnableReason {
  return (DECLARED_NOT_RUNNABLE_REASONS as readonly string[]).includes(v);
}

export function isDeclaredOmittedPart(v: string): v is DeclaredOmittedPart {
  return (DECLARED_OMITTED_PARTS as readonly string[]).includes(v);
}

export function runSavedReport(
  id: string,
  cohortsBefore?: string | null,
): Promise<AnalysedResult & { readonly report: SavedReport }> {
  return call<AnalysedResult & { readonly report: SavedReport }>(
    `/reports/${encodeURIComponent(id)}/run${rangeQuery(cohortsBefore)}`,
  );
}

/** Where the browser downloads a saved report's CSV, with headings in the page's language. */
export function exportHref(id: string, locale: string): string {
  return `${BASE}/reports/${encodeURIComponent(id)}/export?locale=${encodeURIComponent(locale)}`;
}

// ---- what a field may be used for, as the console offers it ---------------------------------------
// The server is the authority and refuses anything else by name; these only decide what is offered.

export function isNumericField(f: UiFieldSchema): boolean {
  return f.input === "number";
}

export function isDateField(f: UiFieldSchema): boolean {
  return f.input === "date" || f.input === "datetime";
}

/** A time of day, which a group cuts by hour or minute (ADR-0598). */
export function isTimeField(f: UiFieldSchema): boolean {
  return f.input === "time";
}

export function isGroupableField(f: UiFieldSchema): boolean {
  return f.decimal === undefined && f.input !== "textarea";
}

/**
 * The row-field counts a pivot's picker offers (ADR-0662): a pivot of `n` row fields needs at least
 * one column field after them, and a field is grouped once, so `n` is offered only when the entity
 * has `n + 1` groupable fields. The server refuses the others; the picker does not offer them. An
 * entity with fewer than two groupable fields still gets `1`, so the select is never empty — the
 * pivot then cannot be completed, which the server says when it is run.
 */
export function pivotRowCountChoices(groupableFields: number): readonly number[] {
  const most = Math.max(1, Math.min(PIVOT_MAX_ROW_FIELDS, groupableFields - 1));
  return Array.from({ length: most }, (_, k) => k + 1);
}

/** The functions offered for a field: numbers take all four, dates only the lowest and highest. */
export function aggregateFnsFor(f: UiFieldSchema): readonly AggregateFn[] {
  if (isNumericField(f)) return ["sum", "avg", "min", "max"];
  if (isDateField(f)) return ["min", "max"];
  return [];
}

export function columnKey(field: string, via: string | undefined): string {
  return via === undefined ? field : `${field}.${via}`;
}

export function groupKey(
  field: string,
  via: string | undefined,
  bucket: DateBucket | undefined,
): string {
  return `${columnKey(field, via)}${bucket === undefined ? "" : `:${bucket}`}`;
}

export function aggregateKey(fn: AggregateFn, field: string | undefined): string {
  return fn === "count" ? "count" : `${fn}:${field ?? ""}`;
}

/** The keys a definition may be sorted by, as the server will accept them. */
export function sortKeys(d: ReportDefinition): readonly string[] {
  // A pivot, a funnel and a cohort are laid out by their own keys and take no sort.
  if (kindOf(d) !== "table") return [];
  if (d.groupBy.length > 0) {
    return [
      ...d.groupBy.map((g) => groupKey(g.field, g.via, g.bucket)),
      ...d.aggregates.map((a) => aggregateKey(a.fn, a.field)),
    ];
  }
  return d.columns.filter((c) => c.via === undefined).map((c) => c.field);
}

/** Drops parts of a definition that no longer apply after its shape changed (a sort on a removed column). */
export function tidyDefinition(d: ReportDefinition): ReportDefinition {
  const keys = new Set(sortKeys(d));
  const kind = kindOf(d);
  const pivot =
    kind === "pivot" && d.pivot !== undefined
      ? {
          rows: Math.max(1, Math.min(d.pivot.rows, PIVOT_MAX_ROW_FIELDS, d.groupBy.length)),
        }
      : d.pivot;
  return {
    ...d,
    columns: d.groupBy.length > 0 || kind !== "table" ? [] : d.columns,
    sort: d.sort.filter((s) => keys.has(s.key)),
    ...(pivot !== undefined ? { pivot } : {}),
  };
}

/** The fields of a referenced entity a column may be read through, the same ones the server allows. */
export function viaFields(target: UiEntitySchema | undefined): readonly UiFieldSchema[] {
  return target === undefined ? [] : target.fields.filter((f) => f.input !== "textarea");
}
