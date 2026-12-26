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
}

export function emptyDefinition(entity: string): ReportDefinition {
  return { entity, columns: [], filters: [], groupBy: [], aggregates: [], sort: [], limit: 500 };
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

export function previewReport(definition: ReportDefinition): Promise<ReportResult> {
  return call<ReportResult>("/preview", { method: "POST", body: JSON.stringify({ definition }) });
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

/** Why a declared pivot, funnel or cohort was not computed, among the reasons the console names. */
export const ANALYTICS_NOT_COMPUTED_REASONS = [
  "pushdown_disabled",
  "row_policy",
  "store_does_not_aggregate",
  "time_field_withheld",
  "encrypted_at_rest",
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

/** A declared pivot (ADR-0627): one row field by one column field, a cell per intersection. */
export interface PivotAnswer {
  readonly computed: true;
  readonly rowKey: string;
  readonly columnKey: string;
  readonly measureKeys: readonly string[];
  readonly columns: readonly { readonly key: Scalar; readonly label: Scalar }[];
  readonly rows: readonly {
    readonly key: Scalar;
    readonly label: Scalar;
    readonly cells: readonly (Readonly<Record<string, AggregateValue>> | null)[];
  }[];
  readonly cellsShown: number;
  readonly cellsTotal: number;
  readonly columnsCut: number;
  readonly truncated: boolean;
}

/** A declared funnel (ADR-0627): each step within every step before it. */
export type FunnelAnswer =
  | {
      readonly computed: true;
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
      readonly snapshot: boolean;
    }
  | AnalyticsNotComputed;

/** A declared cohort (ADR-0627): records by the period of one date, activity by periods after it. */
export type CohortAnswer =
  | {
      readonly computed: true;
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
      readonly cohortsShown: number;
      readonly cohortsTotal: number;
      readonly withoutCohortDate: number;
      readonly truncated: boolean;
      readonly snapshot: boolean;
    }
  | AnalyticsNotComputed;

/** A declared report's run: the report it ran, and the layout its kind adds (absent for other kinds). */
export type DeclaredRunResult = ReportResult & {
  readonly report: DeclaredReport;
  readonly pivot?: PivotAnswer;
  readonly funnel?: FunnelAnswer;
  readonly cohort?: CohortAnswer;
};

export function runDeclaredReport(id: string): Promise<DeclaredRunResult> {
  return call<DeclaredRunResult>(`/declared/${encodeURIComponent(id)}/run`);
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

/**
 * The reader's own earlier deliveries of a declared report, newest first (ADR-0637). The server lists
 * only the caller's own; a report not shown to them answers 404.
 */
export async function listDeclaredDeliveries(id: string): Promise<readonly DeclaredDeliveryView[]> {
  const body = await call<{ deliveries: DeclaredDeliveryView[] }>(
    `/declared/${encodeURIComponent(id)}/deliveries`,
  );
  return body.deliveries;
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
): Promise<ReportResult & { readonly report: SavedReport }> {
  return call<ReportResult & { readonly report: SavedReport }>(
    `/reports/${encodeURIComponent(id)}/run`,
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
  return {
    ...d,
    columns: d.groupBy.length > 0 ? [] : d.columns,
    sort: d.sort.filter((s) => keys.has(s.key)),
  };
}

/** The fields of a referenced entity a column may be read through, the same ones the server allows. */
export function viaFields(target: UiEntitySchema | undefined): readonly UiFieldSchema[] {
  return target === undefined ? [] : target.fields.filter((f) => f.input !== "textarea");
}
