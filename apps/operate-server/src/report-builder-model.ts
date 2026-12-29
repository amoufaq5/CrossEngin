import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";
import {
  FILTER_OPS,
  parseDecimal,
  parseListQuery,
  quantizeDecimal,
  type ListConfig,
} from "@crossengin/operate-runtime";
import type { PrimitiveFieldType } from "@crossengin/types/meta-schema";
import { z } from "zod";

/**
 * A saved, tabular report over one entity (ADR-0578): the definition a person builds, the checks it
 * must pass before it runs, and the arithmetic over the records it read. Pure — the routes beside it
 * do the reading, as the viewer, and hand this module the records that came back.
 *
 * Three rules carry it, and each is a rule the platform already holds elsewhere:
 *
 *  - **A filter is the list grammar's filter, refused where the list would refuse it** (ADR-0359):
 *    the definition's filters are rendered into the query keys `GET /v1/<entity>` reads and checked
 *    with the same `parseListQuery` the list handler runs, so a field the entity does not filter by is
 *    a named refusal rather than a report that silently answers for every row.
 *  - **Money is summed per currency and never across currencies** (ADR-0528, ADR-0565): a transaction
 *    money field is bucketed by the record's own `currency`, a functional one into the tenant's single
 *    functional currency, and no figure here is converted.
 *  - **A report says how far it looked** (ADR-0367): the read stops at a declared ceiling and the
 *    result carries whether it reached the end, and an output longer than the row limit says it was
 *    cut and how long it was.
 *
 * And one rule of its own, which is the reason a report is run as the viewer rather than as its owner:
 * **a field the viewer may not read is withheld and named** when it is only shown (a column, an
 * aggregate, a label), and **refused** when the report would address rows by it (a filter, a group, a
 * sort) — because grouping or filtering by a value you cannot read discloses it through the shape of
 * the answer, which is ADR-0345's withheld-addressing rule applied to a report.
 */

export const REPORT_AGGREGATE_FNS = ["count", "sum", "min", "max", "avg"] as const;
export type ReportAggregateFn = (typeof REPORT_AGGREGATE_FNS)[number];

export const REPORT_DATE_BUCKETS = ["day", "month", "year"] as const;
/** A time of day cut to its hour (`09`) or its hour and minute (`09:30`) (ADR-0598). */
export const REPORT_TIME_BUCKETS = ["hour", "minute"] as const;
export const REPORT_BUCKETS = [...REPORT_DATE_BUCKETS, ...REPORT_TIME_BUCKETS] as const;
/** Every bucket a group may name; which ones a field takes is decided by its kind in `planReport`. */
export type ReportDateBucket = (typeof REPORT_BUCKETS)[number];

/** Who besides its owner may open a saved report. Every viewer runs it under their own grants. */
export const SAVED_REPORT_SHARINGS = ["private", "entity_readers", "roles"] as const;
export type SavedReportSharing = (typeof SAVED_REPORT_SHARINGS)[number];

export const REPORT_ROW_LIMIT_MAX = 5_000;
/** Records one run reads before it stops and says so — the report arm of ADR-0367's read ceiling. */
export const REPORT_READ_CEILING = 20_000;
/** Distinct referenced records one run reads to label a hop column or a grouped reference. */
export const REPORT_HOP_READ_CEILING = 500;
export const REPORT_MAX_COLUMNS = 30;
export const REPORT_MAX_FILTERS = 20;
export const REPORT_MAX_AGGREGATES = 10;
/** Groups a table report takes; a pivot takes up to three row fields and two column fields (ADR-0656). */
export const REPORT_MAX_GROUPS = 2;
/**
 * Row fields a pivot takes at most (ADR-0656; two before it, ADR-0636). Each row field past the first
 * adds a subtotal level, and each level is two more margin groupings, so three row fields is six
 * margin statements beside the cells.
 */
export const PIVOT_MAX_ROW_FIELDS = 3;
/** Column fields a pivot takes at most (ADR-0636). */
export const PIVOT_MAX_COLUMN_FIELDS = 2;
/** Groups any definition carries at most: a pivot's two sides. Only a pivot reaches past `REPORT_MAX_GROUPS`. */
export const REPORT_MAX_GROUPS_ANY_KIND = PIVOT_MAX_ROW_FIELDS + PIVOT_MAX_COLUMN_FIELDS;
export const REPORT_MAX_SORTS = 3;
/** Steps one funnel may declare; past it the report is not runnable. */
export const FUNNEL_MAX_STEPS = 10;
/** Periods one cohort report counts activity across at most (the reporting contract's own bound). */
export const COHORT_MAX_RETENTION_BUCKETS = 36;

/**
 * What a saved definition lays its figures out as (ADR-0636). `table` is the report builder's own
 * detail, grouped or totals report; the other three are the analyses ADR-0627 gave declared reports.
 * A definition that names none is a table, so every definition stored before ADR-0636 reads back as
 * it was.
 */
export const REPORT_KINDS = ["table", "pivot", "funnel", "cohort"] as const;
export type ReportKind = (typeof REPORT_KINDS)[number];

const FIELD_NAME = /^[a-z][a-z0-9_]{0,99}$/;
const ENTITY_NAME = /^[A-Z][A-Za-z0-9]{0,99}$/;

const FieldName = z.string().regex(FIELD_NAME, "a field name is snake_case");

const FilterSchema = z
  .object({ field: FieldName, op: z.enum(FILTER_OPS), value: z.string().min(1).max(500) })
  .strict();

export const ReportDefinitionSchema = z
  .object({
    entity: z.string().regex(ENTITY_NAME, "an entity name is PascalCase"),
    columns: z
      .array(z.object({ field: FieldName, via: FieldName.optional() }).strict())
      .max(REPORT_MAX_COLUMNS),
    filters: z.array(FilterSchema).max(REPORT_MAX_FILTERS),
    groupBy: z
      .array(
        z
          .object({
            field: FieldName,
            via: FieldName.optional(),
            bucket: z.enum(REPORT_BUCKETS).optional(),
          })
          .strict(),
      )
      .max(REPORT_MAX_GROUPS_ANY_KIND),
    aggregates: z
      .array(z.object({ fn: z.enum(REPORT_AGGREGATE_FNS), field: FieldName.optional() }).strict())
      .max(REPORT_MAX_AGGREGATES),
    sort: z
      .array(
        z.object({ key: z.string().min(1).max(220), direction: z.enum(["asc", "desc"]) }).strict(),
      )
      .max(REPORT_MAX_SORTS),
    limit: z.number().int().min(1).max(REPORT_ROW_LIMIT_MAX),
    /** Absent is `table`, so a definition stored before ADR-0636 parses to what it was. */
    kind: z.enum(REPORT_KINDS).optional(),
    /** A pivot's split of `groupBy`: the first `rows` groups are its row fields, the rest its columns. */
    pivot: z
      .object({ rows: z.number().int().min(1).max(PIVOT_MAX_ROW_FIELDS) })
      .strict()
      .optional(),
    /**
     * A funnel's steps: step `n` counts the records meeting the report's filters and every step's
     * filters up to `n`. `window` bounds `windowField` (default `created_at`) back from the run
     * (`P30D`), or is null for none.
     */
    funnel: z
      .object({
        steps: z
          .array(
            z
              .object({
                name: z.string().trim().min(1).max(100),
                filters: z.array(FilterSchema).min(1).max(REPORT_MAX_FILTERS),
              })
              .strict(),
          )
          .min(2)
          .max(FUNNEL_MAX_STEPS),
        window: z
          .string()
          .regex(/^P\d{1,4}[DWMY]$/)
          .nullable(),
        /**
         * The date or instant the window bounds (ADR-0646): absent is `created_at`, so a funnel saved
         * before this reads back as it was. It must be the entity's own date or instant, and one the
         * viewer may read, since figures bounded by a value disclose it.
         */
        windowField: FieldName.optional(),
      })
      .strict()
      .optional(),
    /**
     * A cohort: `groupBy` is its one cohort field cut by day, month or year, and each cohort's records
     * are counted by the period their `activityField` fell in, up to `retentionBuckets` periods on.
     * `retentionFilters` narrow which records' activity counts, beyond the activity date being present.
     */
    cohort: z
      .object({
        activityField: FieldName,
        retentionFilters: z.array(FilterSchema).max(REPORT_MAX_FILTERS),
        retentionBuckets: z.number().int().min(1).max(COHORT_MAX_RETENTION_BUCKETS),
      })
      .strict()
      .optional(),
  })
  .strict();
export type ReportDefinition = z.infer<typeof ReportDefinitionSchema>;

/** The kind a definition is laid out as: `table` when it names none. */
export function reportKindOf(d: ReportDefinition): ReportKind {
  return d.kind ?? "table";
}

/**
 * The definition with its kind and its kind's parameters taken off: the table report a pivot, funnel
 * or cohort runs underneath, and the base its derived readings (a pivot's margins, a funnel's steps, a
 * cohort's activity reading) are planned from.
 */
export function tableDefinitionOf(d: ReportDefinition): ReportDefinition {
  return {
    entity: d.entity,
    columns: d.columns,
    filters: d.filters,
    groupBy: d.groupBy,
    aggregates: d.aggregates,
    sort: d.sort,
    limit: d.limit,
  };
}

/** Why a definition cannot run for this viewer. */
export const REPORT_PLAN_REFUSALS = [
  "report_definition_invalid",
  "report_entity_unknown",
  "report_field_unknown",
  "report_field_not_reportable",
  "report_filter_not_served",
  "report_field_not_readable",
  "report_money_currency_unknown",
  "report_sort_key_unknown",
] as const;
export type ReportPlanRefusal = (typeof REPORT_PLAN_REFUSALS)[number];

const REFUSAL_STATUS: { readonly [K in ReportPlanRefusal]: number } = {
  report_definition_invalid: 400,
  report_entity_unknown: 400,
  report_field_unknown: 400,
  report_field_not_reportable: 400,
  report_filter_not_served: 400,
  report_field_not_readable: 403,
  report_money_currency_unknown: 400,
  report_sort_key_unknown: 400,
};

export interface ReportPlanRefused {
  readonly ok: false;
  readonly status: number;
  readonly code: ReportPlanRefusal;
  readonly detail: string;
}

function refused(code: ReportPlanRefusal, detail: string): ReportPlanRefused {
  return { ok: false, status: REFUSAL_STATUS[code], code, detail };
}

/** Why a shown column, aggregate or label carries no value for this viewer. */
export const REPORT_WITHHELD_REASONS = [
  "field_not_readable",
  "target_field_not_readable",
  "target_not_readable",
  "currency_not_readable",
] as const;
export type ReportWithheldReason = (typeof REPORT_WITHHELD_REASONS)[number];

export interface ReportWithheld {
  readonly key: string;
  readonly entity: string;
  readonly field: string;
  readonly reason: ReportWithheldReason;
}

/** What a field is, for deciding what a report may do with it. A total map over the field kinds. */
type FieldUse =
  | "text"
  | "integer"
  | "decimal"
  | "boolean"
  | "date"
  | "datetime"
  | "time"
  | "reference"
  | "opaque";

const FIELD_USE: { readonly [K in PrimitiveFieldType["kind"] | "array"]: FieldUse } = {
  text: "text",
  long_text: "opaque",
  integer: "integer",
  decimal: "decimal",
  boolean: "boolean",
  date: "date",
  time: "time",
  datetime: "datetime",
  duration: "opaque",
  uuid: "text",
  enum: "text",
  reference: "reference",
  json: "opaque",
  file: "opaque",
  email: "text",
  phone: "text",
  url: "text",
  currency_amount: "opaque",
  geo_point: "opaque",
  geo_polygon: "opaque",
  country_code: "text",
  language_code: "text",
  timezone: "text",
  array: "opaque",
};

export interface ReportFieldInfo {
  readonly name: string;
  readonly kind: string;
  readonly use: FieldUse;
  readonly scale: number;
  readonly money: "transaction" | "functional" | null;
  readonly target: string | null;
}

/** The fields an entity resolves to, as a report sees them, plus the implicit `id`. */
export function reportFields(
  manifest: Manifest,
  entity: string,
): ReadonlyMap<string, ReportFieldInfo> | null {
  const declared = (manifest.entities ?? []).find((e) => e.name === entity);
  if (declared === undefined) return null;
  const out = new Map<string, ReportFieldInfo>();
  out.set("id", { name: "id", kind: "text", use: "text", scale: 0, money: null, target: null });
  for (const f of resolvedFields(declared, manifest.traits ?? [])) {
    const t = f.type as {
      kind: string;
      scale?: number;
      money?: "transaction" | "functional";
      target?: string;
    };
    out.set(f.name, {
      name: f.name,
      kind: t.kind,
      use: (FIELD_USE as Readonly<Record<string, FieldUse>>)[t.kind] ?? "opaque",
      scale: t.kind === "decimal" ? (t.scale ?? 0) : 0,
      money: t.kind === "decimal" && t.money !== undefined ? t.money : null,
      target: t.kind === "reference" && typeof t.target === "string" ? t.target : null,
    });
  }
  return out;
}

export interface PlannedColumn {
  readonly key: string;
  readonly field: string;
  readonly via: string | null;
  readonly kind: string;
  /** For a hop, the entity the value is read from. */
  readonly target: string | null;
  readonly withheld: ReportWithheldReason | null;
}

export interface PlannedGroup {
  readonly key: string;
  readonly field: string;
  readonly via: string | null;
  readonly bucket: ReportDateBucket | null;
  readonly kind: string;
  readonly target: string | null;
  /** Whether the label read through `via` is withheld; the group's own value never is. */
  readonly labelWithheld: ReportWithheldReason | null;
}

export type AggregateMeasure = "count" | "number" | "money" | "temporal";

export interface PlannedAggregate {
  readonly key: string;
  readonly fn: ReportAggregateFn;
  readonly field: string | null;
  readonly measure: AggregateMeasure;
  /** The scale a number or money value is summed at; an average renders two places finer. */
  readonly scale: number;
  readonly money: "transaction" | "functional" | null;
  readonly withheld: ReportWithheldReason | null;
}

export type ReportMode = "detail" | "grouped" | "totals";

export interface ReportPlan {
  readonly ok: true;
  readonly entity: string;
  readonly mode: ReportMode;
  readonly columns: readonly PlannedColumn[];
  readonly groups: readonly PlannedGroup[];
  readonly aggregates: readonly PlannedAggregate[];
  /** The query keys the list read carries, exactly as the list handler parses them. */
  readonly listQuery: Readonly<Record<string, string>>;
  readonly sort: readonly { readonly key: string; readonly direction: "asc" | "desc" }[];
  readonly limit: number;
  /** The field a transaction money aggregate is bucketed by, or null when none is planned. */
  readonly currencyField: string | null;
  readonly withheld: readonly ReportWithheld[];
}

export interface ReportPlanInput {
  readonly definition: ReportDefinition;
  readonly manifest: Manifest;
  /** The list route's own configuration for the entity, or null when the entity has no list route. */
  readonly listConfig: ListConfig | null;
  /** The fields of an entity this viewer is not shown, as the gateway would redact them from a list or a read. */
  readonly withheldFor: (entity: string) => ReadonlySet<string>;
  /**
   * A pivot's margin or subtotal grouping (ADR-0656), planned as a table report beside the pivot's
   * cells. Such a grouping groups by a prefix of the row fields and the column fields together — up to
   * four fields with three row fields — which a table report a person saves may not, so the table's
   * group limit is the pivot's here. Every other check is the table report's own.
   */
  readonly pivotMargin?: boolean;
}

export function columnKey(field: string, via: string | null | undefined): string {
  return via === undefined || via === null ? field : `${field}.${via}`;
}

export function groupKey(
  field: string,
  via: string | null | undefined,
  bucket: ReportDateBucket | null | undefined,
): string {
  return `${columnKey(field, via)}${bucket === undefined || bucket === null ? "" : `:${bucket}`}`;
}

export function aggregateKey(fn: ReportAggregateFn, field: string | null | undefined): string {
  return fn === "count" ? "count" : `${fn}:${field ?? ""}`;
}

/** The query key a filter is rendered into, which is the list grammar's own spelling. */
export function filterQueryKey(field: string, op: string): string {
  return op === "eq" ? field : `${field}[${op}]`;
}

/**
 * Checks a definition against the entity as this viewer is served it, and plans the run. Every
 * refusal names the field and why, because the person fixing it is looking at a form, not a log.
 */
export function planReport(input: ReportPlanInput): ReportPlan | ReportPlanRefused {
  const { definition: d, manifest } = input;
  const fields = reportFields(manifest, d.entity);
  if (fields === null || input.listConfig === null) {
    return refused("report_entity_unknown", `this deployment serves no list of ${d.entity}`);
  }
  const listConfig = input.listConfig;
  const withheld = input.withheldFor(d.entity);
  const shownWithheld: ReportWithheld[] = [];
  const field = (name: string): ReportFieldInfo | ReportPlanRefused => {
    const f = fields.get(name);
    return f ?? refused("report_field_unknown", `${d.entity} has no field ${name}`);
  };

  // A hop is one step through a reference: the field must be one, and the target must declare `via`.
  const hop = (
    own: ReportFieldInfo,
    via: string,
  ): { readonly target: string; readonly info: ReportFieldInfo } | ReportPlanRefused => {
    if (own.target === null) {
      return refused(
        "report_field_not_reportable",
        `${d.entity}.${own.name} is not a reference, so nothing is read through it`,
      );
    }
    const targetFields = reportFields(manifest, own.target);
    const info = targetFields?.get(via);
    if (targetFields === null || info === undefined) {
      return refused("report_field_unknown", `${own.target} has no field ${via}`);
    }
    if (info.use === "opaque") {
      return refused(
        "report_field_not_reportable",
        `${own.target}.${via} is a ${info.kind} field, which a report cannot show`,
      );
    }
    return { target: own.target, info };
  };

  // ---- mode ----
  const mode: ReportMode =
    d.groupBy.length > 0 ? "grouped" : d.columns.length > 0 ? "detail" : "totals";
  if (mode === "grouped" && d.columns.length > 0) {
    return refused(
      "report_definition_invalid",
      "a grouped report shows its groups and totals, not columns; remove the columns or the grouping",
    );
  }
  if (mode !== "detail" && d.aggregates.length === 0) {
    return refused(
      "report_definition_invalid",
      "a report needs at least one column, or at least one total",
    );
  }

  // ---- kind (ADR-0636) ----
  const kindRefusal = kindShapeRefusal(d, fields, withheld, input.pivotMargin === true);
  if (kindRefusal !== null) return kindRefusal;

  // ---- filters ----
  const listQuery: Record<string, string> = {};
  for (const f of d.filters) {
    const info = field(f.field);
    if ("ok" in info) return info;
    const key = filterQueryKey(f.field, f.op);
    if (key in listQuery)
      return refused("report_definition_invalid", `${f.field} is filtered twice with ${f.op}`);
    if (withheld.has(f.field)) {
      return refused(
        "report_field_not_readable",
        `you may not read ${d.entity}.${f.field}, so a report cannot filter by it for you`,
      );
    }
    listQuery[key] = f.value;
  }
  if (Object.keys(listQuery).length > 0) {
    const parsed = parseListQuery(listQuery, listConfig);
    const unserved = parsed.unserved[0];
    if (unserved !== undefined) {
      return refused(
        "report_filter_not_served",
        unserved.reason === "operator_not_served"
          ? `the list of ${d.entity} does not filter ${unserved.field ?? "this field"} with that operator`
          : `the list of ${d.entity} does not filter by ${unserved.field ?? "this field"}`,
      );
    }
  }

  // ---- columns ----
  const columns: PlannedColumn[] = [];
  const columnKeys = new Set<string>();
  for (const c of d.columns) {
    const own = field(c.field);
    if ("ok" in own) return own;
    const key = columnKey(c.field, c.via);
    if (columnKeys.has(key))
      return refused("report_definition_invalid", `the column ${key} is listed twice`);
    columnKeys.add(key);
    if (c.via === undefined) {
      if (own.use === "opaque") {
        return refused(
          "report_field_not_reportable",
          `${d.entity}.${c.field} is a ${own.kind} field, which a report cannot show`,
        );
      }
      const w: ReportWithheldReason | null = withheld.has(c.field) ? "field_not_readable" : null;
      if (w !== null) shownWithheld.push({ key, entity: d.entity, field: c.field, reason: w });
      columns.push({ key, field: c.field, via: null, kind: own.kind, target: null, withheld: w });
    } else {
      const h = hop(own, c.via);
      if ("ok" in h) return h;
      const w: ReportWithheldReason | null = withheld.has(c.field)
        ? "field_not_readable"
        : input.withheldFor(h.target).has(c.via)
          ? "target_field_not_readable"
          : null;
      if (w !== null) {
        shownWithheld.push({
          key,
          entity: w === "field_not_readable" ? d.entity : h.target,
          field: w === "field_not_readable" ? c.field : c.via,
          reason: w,
        });
      }
      columns.push({
        key,
        field: c.field,
        via: c.via,
        kind: h.info.kind,
        target: h.target,
        withheld: w,
      });
    }
  }

  // ---- groups ----
  const groups: PlannedGroup[] = [];
  const groupKeys = new Set<string>();
  for (const g of d.groupBy) {
    const own = field(g.field);
    if ("ok" in own) return own;
    if (own.use === "opaque" || own.use === "decimal") {
      return refused(
        "report_field_not_reportable",
        `a report does not group by ${d.entity}.${g.field}, a ${own.kind} field`,
      );
    }
    const timeBucket = g.bucket === "hour" || g.bucket === "minute";
    if (g.bucket !== undefined && !timeBucket && own.use !== "date" && own.use !== "datetime") {
      return refused(
        "report_field_not_reportable",
        `${d.entity}.${g.field} is not a date, so it is not grouped by ${g.bucket}`,
      );
    }
    if (timeBucket && own.use !== "time") {
      return refused(
        "report_field_not_reportable",
        `${d.entity}.${g.field} is not a time of day, so it is not grouped by ${g.bucket}`,
      );
    }
    if (own.use === "datetime" && g.bucket === undefined) {
      return refused(
        "report_field_not_reportable",
        `group ${d.entity}.${g.field} by day, month or year: an instant is not a group`,
      );
    }
    if (withheld.has(g.field)) {
      return refused(
        "report_field_not_readable",
        `you may not read ${d.entity}.${g.field}, so a report cannot group by it for you`,
      );
    }
    const key = groupKey(g.field, g.via, g.bucket);
    if (groupKeys.has(key))
      return refused("report_definition_invalid", `the group ${key} is listed twice`);
    groupKeys.add(key);
    let target: string | null = null;
    let labelWithheld: ReportWithheldReason | null = null;
    if (g.via !== undefined) {
      const h = hop(own, g.via);
      if ("ok" in h) return h;
      target = h.target;
      if (input.withheldFor(h.target).has(g.via)) {
        labelWithheld = "target_field_not_readable";
        shownWithheld.push({ key, entity: h.target, field: g.via, reason: labelWithheld });
      }
    }
    groups.push({
      key,
      field: g.field,
      via: g.via ?? null,
      bucket: g.bucket ?? null,
      kind: own.kind,
      target,
      labelWithheld,
    });
  }

  // ---- aggregates ----
  const aggregates: PlannedAggregate[] = [];
  const aggregateKeys = new Set<string>();
  let currencyField: string | null = null;
  for (const a of d.aggregates) {
    const key = aggregateKey(a.fn, a.field);
    if (aggregateKeys.has(key))
      return refused("report_definition_invalid", `the total ${key} is listed twice`);
    aggregateKeys.add(key);
    if (a.fn === "count") {
      if (a.field !== undefined)
        return refused("report_definition_invalid", "a count counts records and names no field");
      aggregates.push({
        key,
        fn: "count",
        field: null,
        measure: "count",
        scale: 0,
        money: null,
        withheld: null,
      });
      continue;
    }
    if (a.field === undefined)
      return refused("report_definition_invalid", `${a.fn} names the field it is taken over`);
    const own = field(a.field);
    if ("ok" in own) return own;
    const numeric = own.use === "integer" || own.use === "decimal";
    const temporal = own.use === "date" || own.use === "datetime";
    if (!numeric && !(temporal && (a.fn === "min" || a.fn === "max"))) {
      return refused(
        "report_field_not_reportable",
        `${a.fn} is not taken over ${d.entity}.${a.field}, a ${own.kind} field`,
      );
    }
    let w: ReportWithheldReason | null = withheld.has(a.field) ? "field_not_readable" : null;
    if (own.money === "transaction") {
      if (!fields.has("currency")) {
        return refused(
          "report_money_currency_unknown",
          `${d.entity}.${a.field} is money in its document's currency and ${d.entity} carries no currency field, so it cannot be totalled without mixing currencies`,
        );
      }
      currencyField = "currency";
      if (w === null && withheld.has("currency")) w = "currency_not_readable";
    }
    if (w !== null) {
      shownWithheld.push({
        key,
        entity: d.entity,
        field: w === "currency_not_readable" ? "currency" : a.field,
        reason: w,
      });
    }
    aggregates.push({
      key,
      fn: a.fn,
      field: a.field,
      measure: temporal ? "temporal" : own.money !== null ? "money" : "number",
      scale: own.scale,
      money: own.money,
      withheld: w,
    });
  }

  // ---- sort ----
  const sortable = new Set<string>(
    mode === "detail"
      ? columns.filter((c) => c.via === null).map((c) => c.key)
      : mode === "grouped"
        ? [...groups.map((g) => g.key), ...aggregates.map((a) => a.key)]
        : [],
  );
  const sort: { key: string; direction: "asc" | "desc" }[] = [];
  for (const s of d.sort) {
    if (!sortable.has(s.key)) {
      return refused(
        "report_sort_key_unknown",
        mode === "totals"
          ? "a report of totals alone has one row and is not sorted"
          : `${s.key} is not one of this report's ${mode === "detail" ? "own columns" : "groups or totals"}; a column read through a reference is not sorted`,
      );
    }
    const blocked =
      mode === "detail"
        ? columns.find((c) => c.key === s.key)?.withheld
        : aggregates.find((a) => a.key === s.key)?.withheld;
    if (blocked !== null && blocked !== undefined) {
      return refused(
        "report_field_not_readable",
        `you may not read what ${s.key} is taken from, so a report cannot be sorted by it for you`,
      );
    }
    if (sort.some((x) => x.key === s.key))
      return refused("report_definition_invalid", `${s.key} is sorted twice`);
    sort.push({ key: s.key, direction: s.direction });
  }
  // A detail report that names no order shows its rows in the entity list's own default order, on
  // both paths, so the database path can read them as the list's own page (ADR-0598). Only when the
  // viewer may read every field of that order: a row order taken from a value withheld from the
  // reader would disclose it, so such a report keeps the id order it had.
  if (mode === "detail" && sort.length === 0 && listConfig.defaultSort.length > 0) {
    if (listConfig.defaultSort.every((s) => fields.has(s.field) && !withheld.has(s.field))) {
      for (const s of listConfig.defaultSort) sort.push({ key: s.field, direction: s.direction });
    }
  }

  return {
    ok: true,
    entity: d.entity,
    mode,
    columns,
    groups,
    aggregates,
    listQuery,
    sort,
    limit: d.limit,
    currencyField,
    withheld: shownWithheld,
  };
}

/** Whether a definition is only `count`, which a funnel and a cohort count by. */
function countOnly(d: ReportDefinition): boolean {
  return d.aggregates.length === 1 && d.aggregates[0]!.fn === "count";
}

/**
 * Whether a definition's shape is the one its kind lays out (ADR-0636), or the refusal naming what is
 * not. Field kinds are checked here too, against the entity as declared; whether the viewer may read a
 * field is the plan's own question, asked of each group and filter as for any report.
 */
function kindShapeRefusal(
  d: ReportDefinition,
  fields: ReadonlyMap<string, ReportFieldInfo>,
  withheld: ReadonlySet<string>,
  pivotMargin: boolean,
): ReportPlanRefused | null {
  const kind = reportKindOf(d);
  for (const k of ["pivot", "funnel", "cohort"] as const) {
    if (d[k] !== undefined && kind !== k)
      return refused(
        "report_definition_invalid",
        `a ${kind} report names no ${k}; set its kind to ${k} or remove the ${k} part`,
      );
    if (d[k] === undefined && kind === k)
      return refused("report_definition_invalid", `a ${k} report names its ${k} part`);
  }
  if (kind === "table") {
    if (d.groupBy.length > (pivotMargin ? REPORT_MAX_GROUPS_ANY_KIND : REPORT_MAX_GROUPS))
      return refused(
        "report_definition_invalid",
        `a table groups by at most ${REPORT_MAX_GROUPS.toString()} things; a pivot takes up to ${PIVOT_MAX_ROW_FIELDS.toString()} row and ${PIVOT_MAX_COLUMN_FIELDS.toString()} column fields`,
      );
    return null;
  }
  if (d.sort.length > 0)
    return refused(
      "report_definition_invalid",
      `a ${kind} is laid out by its own keys and names no sort`,
    );
  if (kind === "pivot") {
    const rows = d.pivot!.rows;
    const cols = d.groupBy.length - rows;
    if (cols < 1 || cols > PIVOT_MAX_COLUMN_FIELDS)
      return refused(
        "report_definition_invalid",
        `a pivot of ${rows.toString()} row field(s) takes 1 to ${PIVOT_MAX_COLUMN_FIELDS.toString()} column fields after them in its groups; it has ${Math.max(0, cols).toString()}`,
      );
    return null;
  }
  if (!countOnly(d))
    return refused(
      "report_definition_invalid",
      `a ${kind} counts records; its only total is the count`,
    );
  if (kind === "funnel") {
    if (d.groupBy.length > 0 || d.columns.length > 0)
      return refused(
        "report_definition_invalid",
        "a funnel counts records step by step and shows no columns or groups",
      );
    const w = d.funnel!.window;
    const named = d.funnel!.windowField;
    if (w === null) {
      if (named !== undefined)
        return refused(
          "report_definition_invalid",
          `a funnel with no window names no window field; remove ${named} or give the window`,
        );
      return null;
    }
    if (Number(w.slice(1, -1)) < 1)
      return refused(
        "report_definition_invalid",
        `the window ${w} is not a window of at least one day, week, month or year`,
      );
    // The window bounds a date or an instant of the entity (ADR-0646), `created_at` unless another is
    // named. A field the viewer may not read is refused rather than bounded, as a filter on it would be.
    const windowField = named ?? "created_at";
    const info = fields.get(windowField);
    if (info === undefined)
      return named === undefined
        ? refused(
            "report_field_not_reportable",
            `${d.entity} records no created_at instant, so a window bounds nothing; name a date field or remove the window`,
          )
        : refused("report_field_unknown", `${d.entity} has no field ${windowField}`);
    if (info.use !== "date" && info.use !== "datetime")
      return refused(
        "report_field_not_reportable",
        `a funnel's window bounds a date or an instant of ${d.entity}, and ${windowField} is a ${info.kind} field`,
      );
    if (withheld.has(windowField))
      return refused(
        "report_field_not_readable",
        `you may not read ${d.entity}.${windowField}, so a funnel's window cannot bound it for you`,
      );
    return null;
  }
  // cohort
  const g = d.groupBy[0];
  if (d.groupBy.length !== 1 || g === undefined)
    return refused(
      "report_definition_invalid",
      "a cohort groups by its one cohort field and nothing else",
    );
  const temporal = (name: string, role: string): ReportPlanRefused | null => {
    const use = fields.get(name)?.use;
    if (use === undefined)
      return refused("report_field_unknown", `${d.entity} has no field ${name}`);
    return use === "date" || use === "datetime"
      ? null
      : refused(
          "report_field_not_reportable",
          `a cohort's ${role} is a date or an instant of ${d.entity}, and ${name} is a ${fields.get(name)!.kind} field`,
        );
  };
  if (g.via !== undefined)
    return refused(
      "report_field_not_reportable",
      `a cohort is cut by ${d.entity}'s own date, not one read through ${g.field}`,
    );
  const cohortField = temporal(g.field, "cohort field");
  if (cohortField !== null) return cohortField;
  if (g.bucket !== "day" && g.bucket !== "month" && g.bucket !== "year")
    return refused("report_definition_invalid", "a cohort's field is cut by day, month or year");
  return temporal(d.cohort!.activityField, "activity field");
}

// ---- arithmetic ------------------------------------------------------------------------------------

type Rec = Readonly<Record<string, unknown>>;

/** A value at `scale` as signed units, or null when it is no decimal. */
export function scaledUnits(value: unknown, scale: number): bigint | null {
  if (value === null || value === undefined || value === "") return null;
  const d = parseDecimal(value);
  if (d === null) return null;
  const q = quantizeDecimal(d, scale);
  return q.negative ? -q.units : q.units;
}

/** Signed units at `scale`, rendered as Postgres prints a numeric of that scale. */
export function renderUnits(units: bigint, scale: number): string {
  const negative = units < 0n;
  const text = (negative ? -units : units).toString().padStart(scale + 1, "0");
  const body =
    scale === 0 ? text : `${text.slice(0, text.length - scale)}.${text.slice(text.length - scale)}`;
  return `${negative ? "-" : ""}${body}`;
}

/** `sum / count` at `scale + 2`, rounded half away from zero. */
export function averageUnits(sum: bigint, count: number, scale: number): string {
  const extra = 100n;
  const numerator = sum * extra;
  const denominator = BigInt(count);
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const q = (abs * 2n + denominator) / (2n * denominator);
  return renderUnits(negative ? -q : q, scale + 2);
}

export type AggregateValue =
  | { readonly count: number }
  | { readonly value: string | null }
  | {
      readonly byCurrency: readonly { readonly currency: string | null; readonly value: string }[];
    };

/**
 * An accumulator for one aggregate over one group. Exported so the database path (ADR-0591) fills the
 * same structure from the figures Postgres returned and is finished by the same code as the
 * record-by-record path — one rendering, one sort, one cut, so the two cannot differ past the sums.
 */
export interface ReportAcc {
  count: number;
  /** Per currency key (`""` for one bucket): running sum, min, max and contributing count. */
  readonly buckets: Map<string, ReportAccBucket>;
  minText: string | null;
  maxText: string | null;
}

export interface ReportAccBucket {
  sum: bigint;
  min: bigint | null;
  max: bigint | null;
  n: number;
}

type Acc = ReportAcc;

export function newAcc(): ReportAcc {
  return { count: 0, buckets: new Map(), minText: null, maxText: null };
}

/** Folds one bucket's figures into an accumulator's bucket of the same key. */
export function mergeAccBucket(acc: ReportAcc, key: string, from: ReportAccBucket): void {
  const b = acc.buckets.get(key);
  if (b === undefined) {
    acc.buckets.set(key, { ...from });
    return;
  }
  b.sum += from.sum;
  b.n += from.n;
  if (from.min !== null && (b.min === null || from.min < b.min)) b.min = from.min;
  if (from.max !== null && (b.max === null || from.max > b.max)) b.max = from.max;
}

/** `from` folded into `into`: what feeding `into` every record `from` was fed would have left. */
export function mergeAcc(into: ReportAcc, from: ReportAcc): void {
  into.count += from.count;
  for (const [key, b] of from.buckets) mergeAccBucket(into, key, b);
  if (from.minText !== null && (into.minText === null || from.minText < into.minText))
    into.minText = from.minText;
  if (from.maxText !== null && (into.maxText === null || from.maxText > into.maxText))
    into.maxText = from.maxText;
}

/** The bucket a functional-currency money total is kept in; it carries no currency code. */
export const FUNCTIONAL_BUCKET = "\u0000functional";

function feed(acc: Acc, a: PlannedAggregate, record: Rec, currencyField: string | null): boolean {
  acc.count += 1;
  if (a.measure === "count" || a.withheld !== null || a.field === null) return true;
  const raw = record[a.field];
  if (raw === null || raw === undefined || raw === "") return true;
  if (a.measure === "temporal") {
    if (typeof raw !== "string") return false;
    if (acc.minText === null || raw < acc.minText) acc.minText = raw;
    if (acc.maxText === null || raw > acc.maxText) acc.maxText = raw;
    return true;
  }
  const units = scaledUnits(raw, a.scale);
  if (units === null) return false;
  let bucketKey = "";
  if (a.money === "transaction") {
    const c = currencyField === null ? null : record[currencyField];
    if (typeof c !== "string" || c.length === 0) return false;
    bucketKey = c;
  } else if (a.money === "functional") {
    bucketKey = FUNCTIONAL_BUCKET;
  }
  const b = acc.buckets.get(bucketKey) ?? { sum: 0n, min: null, max: null, n: 0 };
  b.sum += units;
  b.n += 1;
  if (b.min === null || units < b.min) b.min = units;
  if (b.max === null || units > b.max) b.max = units;
  acc.buckets.set(bucketKey, b);
  return true;
}

function finish(acc: Acc, a: PlannedAggregate): AggregateValue {
  if (a.measure === "count") return { count: acc.count };
  if (a.withheld !== null) return { value: null };
  if (a.measure === "temporal") return { value: a.fn === "min" ? acc.minText : acc.maxText };
  const pick = (b: {
    sum: bigint;
    min: bigint | null;
    max: bigint | null;
    n: number;
  }): string | null => {
    if (a.fn === "sum") return renderUnits(b.sum, a.scale);
    if (a.fn === "avg") return b.n === 0 ? null : averageUnits(b.sum, b.n, a.scale);
    if (a.fn === "min") return b.min === null ? null : renderUnits(b.min, a.scale);
    return b.max === null ? null : renderUnits(b.max, a.scale);
  };
  if (a.measure === "money") {
    const rows: { currency: string | null; value: string }[] = [];
    for (const key of [...acc.buckets.keys()].sort()) {
      const v = pick(acc.buckets.get(key)!);
      if (v !== null) rows.push({ currency: key === FUNCTIONAL_BUCKET ? null : key, value: v });
    }
    return { byCurrency: rows };
  }
  const only = acc.buckets.get("");
  if (only === undefined) return { value: a.fn === "sum" ? renderUnits(0n, a.scale) : null };
  return { value: pick(only) };
}

/**
 * A group value as a bucket cuts it; null when the value is no date (a calendar bucket) or no time of
 * day (`hour`, `minute`). A time arrives in its canonical wire form `HH:mm:ss[.f]` (ADR-0334), so the
 * hour is its first two characters and the hour and minute its first five.
 */
export function bucketValue(raw: unknown, bucket: ReportDateBucket): string | null {
  if (bucket === "hour" || bucket === "minute") {
    if (typeof raw !== "string" || !/^\d{2}:\d{2}:\d{2}/.test(raw)) return null;
    return raw.slice(0, bucket === "hour" ? 2 : 5);
  }
  if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(raw)) return null;
  return bucket === "day"
    ? raw.slice(0, 10)
    : bucket === "month"
      ? raw.slice(0, 7)
      : raw.slice(0, 4);
}

export type Scalar = string | number | boolean | null;

function scalar(v: unknown): Scalar {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean" ? v : null;
}

export interface DetailRow {
  readonly id: string | null;
  readonly cells: Readonly<Record<string, Scalar>>;
}

export interface GroupedRow {
  readonly keys: Readonly<Record<string, Scalar>>;
  /** A group read through a reference: the referenced record's value, null when not shown. */
  readonly labels: Readonly<Record<string, Scalar>>;
  readonly values: Readonly<Record<string, AggregateValue>>;
}

export interface ComputedReport {
  readonly mode: ReportMode;
  readonly detailRows: readonly DetailRow[];
  readonly groupedRows: readonly GroupedRow[];
  readonly totals: Readonly<Record<string, AggregateValue>>;
  readonly rowsTotal: number;
  readonly truncated: boolean;
  /** Values present on a record and not readable as the field's kind — counted, never guessed. */
  readonly unreadableValues: number;
  /**
   * The references a shown row names through a hop, per target entity, for the caller to read. A
   * detail row's hop cell and a group's label are filled from what the caller hands back.
   */
  readonly hopIds: ReadonlyMap<string, ReadonlySet<string>>;
}

function compareScalar(a: Scalar, b: Scalar): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return a === b ? 0 : a ? 1 : -1;
  const sa = String(a);
  const sb = String(b);
  // Two decimals compare as numbers, so `-10.5` is below `2` whatever their text says.
  const da = parseDecimal(sa);
  const db = parseDecimal(sb);
  if (da !== null && db !== null && /^-?\d/.test(sa) && /^-?\d/.test(sb)) {
    const scale = Math.max(da.scale, db.scale);
    const ua = scaledUnits(sa, scale)!;
    const ub = scaledUnits(sb, scale)!;
    return ua < ub ? -1 : ua > ub ? 1 : 0;
  }
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/**
 * The pattern the database's group-key order reads a numeral by — `SQL_NUMERIC_TEXT_PATTERN` in
 * `@crossengin/operate-runtime-pg`'s list SQL, spelled here as the same regular expression so this
 * module stays pure. `report-builder-model.test.ts` holds the two equal.
 */
export const GROUP_KEY_NUMERAL_PATTERN =
  "^ *[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]{1,4})? *$";
const GROUP_KEY_NUMERAL_RE = new RegExp(GROUP_KEY_NUMERAL_PATTERN);
/** `MAX_SQL_NUMERIC_TEXT_LENGTH`: a longer key is never read as a numeral, on either path. */
export const GROUP_KEY_NUMERAL_MAX_LENGTH = 1000;

/** A numeral's exact value as a mantissa and a power of ten, or null when the text is not one. */
function groupKeyNumeral(text: string): { readonly m: bigint; readonly e: number } | null {
  if (
    !/^-?[0-9]/.test(text) ||
    text.length > GROUP_KEY_NUMERAL_MAX_LENGTH ||
    !GROUP_KEY_NUMERAL_RE.test(text)
  )
    return null;
  const t = text.trim();
  const neg = t.startsWith("-");
  const body = t.replace(/^[+-]/, "");
  const [mant, expPart] = body.split(/[eE]/) as [string, string | undefined];
  const [whole, frac = ""] = mant.split(".") as [string, string | undefined];
  const digits = `${whole}${frac}`.replace(/^0+(?=\d)/, "");
  const m = BigInt(digits.length === 0 ? "0" : digits);
  const e = (expPart === undefined ? 0 : Number.parseInt(expPart, 10)) - frac.length;
  return { m: neg ? -m : m, e };
}

function compareNumerals(
  a: { readonly m: bigint; readonly e: number },
  b: { readonly m: bigint; readonly e: number },
): number {
  // Align the powers of ten exactly; exponents are at most four digits, so the shift is bounded.
  const shift = a.e - b.e;
  const ua = shift > 0 ? a.m * 10n ** BigInt(shift) : a.m;
  const ub = shift < 0 ? b.m * 10n ** BigInt(-shift) : b.m;
  return ua < ub ? -1 : ua > ub ? 1 : 0;
}

/** Byte order of the UTF-8 text, which is Postgres's `COLLATE "C"` (code-point order, not UTF-16's). */
function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function groupKeyText(v: Exclude<Scalar, null>): string {
  return typeof v === "string" ? v : typeof v === "boolean" ? (v ? "true" : "false") : String(v);
}

/**
 * The order of two group keys, ascending, as the database orders them (ADR-0620): every numeral
 * before every other key, numerals by exact value, everything else by byte order, a tie in value
 * broken by byte order, and no value last. One total order on both paths, so a column mixing numerals
 * and text (`9`, `10`, `B`, `abc`) is shown in one order whichever path computed the report — where
 * the record path used to compare pairs (numbers if both read as numbers, text otherwise), which is
 * not even transitive on such a column. Descending is the exact reverse, as SQL's `DESC` is.
 */
export function compareGroupKeys(a: Scalar, b: Scalar): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  const ta = groupKeyText(a);
  const tb = groupKeyText(b);
  const na = groupKeyNumeral(ta);
  const nb = groupKeyNumeral(tb);
  if (na !== null && nb === null) return -1;
  if (na === null && nb !== null) return 1;
  if (na !== null && nb !== null) {
    const c = compareNumerals(na, nb);
    if (c !== 0) return c;
  }
  return compareBytes(ta, tb);
}

function compareAggregate(a: AggregateValue | undefined, b: AggregateValue | undefined): number {
  if (a === undefined || b === undefined) return 0;
  if ("count" in a && "count" in b) return a.count - b.count;
  if ("value" in a && "value" in b) return compareScalar(a.value, b.value);
  if ("byCurrency" in a && "byCurrency" in b) {
    const fa = a.byCurrency[0];
    const fb = b.byCurrency[0];
    if (fa === undefined || fb === undefined)
      return fa === undefined ? (fb === undefined ? 0 : 1) : -1;
    const byCurrency = compareScalar(fa.currency, fb.currency);
    return byCurrency !== 0 ? byCurrency : compareScalar(fa.value, fb.value);
  }
  return 0;
}

/** One group as either path builds it: its keys and an accumulator per aggregate. */
export interface ReportGroup {
  readonly keys: Readonly<Record<string, Scalar>>;
  readonly accs: Map<string, ReportAcc>;
}

export interface GroupedFinish {
  /**
   * Accumulators over every record, when the groups handed in are not all of them (the database
   * path's group ceiling). Absent, the totals are the groups folded together, which is exactly what
   * feeding every record a second time would have left.
   */
  readonly totals?: Map<string, ReportAcc>;
  /** How many groups there were in all, when more than were handed in. */
  readonly groupCount?: number;
}

/**
 * A grouped report from its groups: finished, sorted, cut at the limit. Shared by both paths
 * (ADR-0591), so the sort, the cut and the references a shown row needs read cannot differ.
 */
export function finishGroupedReport(
  plan: ReportPlan,
  groups: Iterable<ReportGroup>,
  unreadable: number,
  extra: GroupedFinish = {},
): ComputedReport {
  const all = [...groups];
  let totals = extra.totals;
  if (totals === undefined) {
    totals = new Map(plan.aggregates.map((a) => [a.key, newAcc()]));
    for (const g of all)
      for (const a of plan.aggregates) mergeAcc(totals.get(a.key)!, g.accs.get(a.key)!);
  }
  const hopIds = new Map<string, Set<string>>();
  const wantHop = (target: string | null, id: Scalar): void => {
    if (target === null || typeof id !== "string" || id.length === 0) return;
    const set = hopIds.get(target) ?? new Set<string>();
    set.add(id);
    hopIds.set(target, set);
  };
  const rows = all.map((g) => ({
    keys: g.keys,
    values: Object.fromEntries(plan.aggregates.map((a) => [a.key, finish(g.accs.get(a.key)!, a)])),
  }));
  const order =
    plan.sort.length > 0
      ? plan.sort
      : plan.groups.map((g) => ({ key: g.key, direction: "asc" as const }));
  rows.sort((x, y) => {
    for (const s of order) {
      const isGroup = plan.groups.some((g) => g.key === s.key);
      const c = isGroup
        ? compareGroupKeys(x.keys[s.key] ?? null, y.keys[s.key] ?? null)
        : compareAggregate(x.values[s.key], y.values[s.key]);
      if (c !== 0) return s.direction === "asc" ? c : -c;
    }
    // Every key ascending, as the database breaks the same tie (ADR-0620), so the order is total.
    for (const g of plan.groups) {
      const c = compareGroupKeys(x.keys[g.key] ?? null, y.keys[g.key] ?? null);
      if (c !== 0) return c;
    }
    return 0;
  });
  const shown = rows.slice(0, plan.limit);
  for (const row of shown) {
    for (const g of plan.groups)
      if (g.via !== null && g.labelWithheld === null) wantHop(g.target, row.keys[g.key] ?? null);
  }
  const rowsTotal = Math.max(extra.groupCount ?? rows.length, rows.length);
  return {
    mode: plan.mode,
    detailRows: [],
    groupedRows: shown.map((r) => ({ keys: r.keys, labels: {}, values: r.values })),
    totals: Object.fromEntries(plan.aggregates.map((a) => [a.key, finish(totals.get(a.key)!, a)])),
    rowsTotal,
    truncated: rowsTotal > shown.length,
    unreadableValues: unreadable,
    hopIds,
  };
}

/** A report of totals alone, from accumulators over every record. */
export function finishTotalsReport(
  plan: ReportPlan,
  totals: Map<string, ReportAcc>,
  unreadable: number,
  recordCount: number,
): ComputedReport {
  return {
    mode: plan.mode,
    detailRows: [],
    groupedRows: [],
    totals: Object.fromEntries(plan.aggregates.map((a) => [a.key, finish(totals.get(a.key)!, a)])),
    rowsTotal: recordCount === 0 ? 0 : 1,
    truncated: false,
    unreadableValues: unreadable,
    hopIds: new Map(),
  };
}

/**
 * The report over the records the viewer's own list read returned. Every record counts toward the
 * totals; only the first `limit` rows after sorting are shown, and the result says how many there
 * were.
 *
 * A value that cannot be read is counted once per record and total it was asked of. The totals of a
 * grouped report are its groups folded together rather than a second feed of every record, which
 * until ADR-0591 counted each unreadable value twice — once for its group and once for the totals.
 */
export function computeReport(plan: ReportPlan, records: readonly Rec[]): ComputedReport {
  let unreadable = 0;
  const feedAll = (accs: Map<string, Acc>, r: Rec): void => {
    for (const a of plan.aggregates) {
      if (!feed(accs.get(a.key)!, a, r, plan.currencyField)) unreadable += 1;
    }
  };

  if (plan.mode === "grouped") {
    const groups = new Map<string, ReportGroup>();
    for (const r of records) {
      const keys: Record<string, Scalar> = {};
      for (const g of plan.groups) {
        const raw = r[g.field];
        if (g.bucket !== null) {
          const b = bucketValue(raw, g.bucket);
          if (b === null && raw !== null && raw !== undefined && raw !== "") unreadable += 1;
          keys[g.key] = b;
        } else {
          keys[g.key] = scalar(raw);
        }
      }
      const id = JSON.stringify(plan.groups.map((g) => keys[g.key]));
      let entry = groups.get(id);
      if (entry === undefined) {
        entry = { keys, accs: new Map(plan.aggregates.map((a) => [a.key, newAcc()])) };
        groups.set(id, entry);
      }
      feedAll(entry.accs, r);
    }
    return finishGroupedReport(plan, groups.values(), unreadable);
  }

  const totals = new Map<string, Acc>(plan.aggregates.map((a) => [a.key, newAcc()]));
  for (const r of records) feedAll(totals, r);
  if (plan.mode === "totals") return finishTotalsReport(plan, totals, unreadable, records.length);

  // The entity list's own row order (ADR-0598), which the database path reads its rows in: a row with
  // no value sorts last in either direction, as all three stores order a list page (ADR-0333).
  const sorted = [...records];
  sorted.sort((x, y) => {
    for (const s of plan.sort) {
      const a = scalar(x[s.key]);
      const b = scalar(y[s.key]);
      if (a === null || b === null) {
        if (a === b) continue;
        return a === null ? 1 : -1;
      }
      const c = compareScalar(a, b);
      if (c !== 0) return s.direction === "asc" ? c : -c;
    }
    return compareScalar(scalar(x["id"]), scalar(y["id"]));
  });
  return finishDetailReport(plan, sorted.slice(0, plan.limit), totals, unreadable, records.length);
}

/**
 * A detail report from its shown rows, already ordered and cut, and accumulators over every
 * matching record. Shared by both paths (ADR-0598): the record path sorts and cuts here, the
 * database path is handed the rows the entity's own list returned in the list's order, and the
 * cells, the hops a row needs read and the truncation are built by this one function.
 */
export function finishDetailReport(
  plan: ReportPlan,
  shown: readonly Rec[],
  totals: Map<string, ReportAcc>,
  unreadable: number,
  recordCount: number,
): ComputedReport {
  const finishedTotals = Object.fromEntries(
    plan.aggregates.map((a) => [a.key, finish(totals.get(a.key)!, a)]),
  );
  const hopIds = new Map<string, Set<string>>();
  const wantHop = (target: string | null, id: Scalar): void => {
    if (target === null || typeof id !== "string" || id.length === 0) return;
    const set = hopIds.get(target) ?? new Set<string>();
    set.add(id);
    hopIds.set(target, set);
  };
  const detailRows = shown.map((r) => {
    const cells: Record<string, Scalar> = {};
    for (const c of plan.columns) {
      if (c.withheld !== null) continue;
      if (c.via === null) {
        cells[c.key] = scalar(r[c.field]);
      } else {
        // Filled from the hop read; until then the cell holds the reference it will be read through.
        cells[c.key] = scalar(r[c.field]);
        wantHop(c.target, scalar(r[c.field]));
      }
    }
    return { id: typeof r["id"] === "string" ? r["id"] : null, cells };
  });
  return {
    mode: plan.mode,
    detailRows,
    groupedRows: [],
    totals: finishedTotals,
    rowsTotal: recordCount,
    truncated: recordCount > detailRows.length,
    unreadableValues: unreadable,
    hopIds,
  };
}

/** What a hop read answered for one referenced record: its row, absent, or not readable by the viewer at all. */
export type HopAnswer =
  | { readonly kind: "found"; readonly record: Rec }
  | { readonly kind: "absent" }
  | { readonly kind: "refused" };

export interface HopLabels {
  /** Per target entity, per referenced id. An id outside the map was not read (the hop ceiling). */
  readonly answers: ReadonlyMap<string, ReadonlyMap<string, HopAnswer>>;
}

export interface FinishedReport {
  readonly detailRows: readonly DetailRow[];
  readonly groupedRows: readonly GroupedRow[];
  /** Targets the viewer could not read at all, named once each. */
  readonly targetsRefused: readonly string[];
  /** References shown with no label because the hop ceiling stopped the reads. */
  readonly hopsUnread: number;
}

/** Puts the read-through values into the rows; a value that could not be read is left null. */
export function attachHops(
  plan: ReportPlan,
  computed: ComputedReport,
  labels: HopLabels,
): FinishedReport {
  const refusedTargets = new Set<string>();
  let unread = 0;
  const look = (target: string | null, via: string | null, id: Scalar): Scalar => {
    if (target === null || via === null || typeof id !== "string") return null;
    const answer = labels.answers.get(target)?.get(id);
    if (answer === undefined) {
      unread += 1;
      return null;
    }
    if (answer.kind === "refused") {
      refusedTargets.add(target);
      return null;
    }
    return answer.kind === "found" ? scalar(answer.record[via]) : null;
  };
  const detailRows = computed.detailRows.map((row) => {
    const cells: Record<string, Scalar> = { ...row.cells };
    for (const c of plan.columns) {
      if (c.via !== null && c.withheld === null)
        cells[c.key] = look(c.target, c.via, row.cells[c.key] ?? null);
    }
    return { id: row.id, cells };
  });
  const groupedRows = computed.groupedRows.map((row) => {
    const out: Record<string, Scalar> = {};
    for (const g of plan.groups) {
      if (g.via !== null && g.labelWithheld === null)
        out[g.key] = look(g.target, g.via, row.keys[g.key] ?? null);
    }
    return { keys: row.keys, labels: out, values: row.values };
  });
  return {
    detailRows,
    groupedRows,
    targetsRefused: [...refusedTargets].sort(),
    hopsUnread: unread,
  };
}

// ---- CSV -------------------------------------------------------------------------------------------

/** The first characters a spreadsheet reads as a formula (ADR-0447's list). */
const FORMULA_LEAD = /^[=+\-@\t\r]/;
/** A plain decimal, kept verbatim so a negative amount stays a number. */
const PLAIN_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** One RFC 4180 cell, a would-be formula made inert by a leading apostrophe — the console's own rule. */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const raw =
    typeof value === "boolean"
      ? value
        ? "true"
        : "false"
      : typeof value === "string" || typeof value === "number"
        ? String(value)
        : JSON.stringify(value);
  const s = FORMULA_LEAD.test(raw) && !PLAIN_NUMBER.test(raw) ? `'${raw}` : raw;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export interface CsvHeadings {
  readonly column: (c: PlannedColumn) => string;
  readonly group: (g: PlannedGroup) => string;
  readonly groupLabel: (g: PlannedGroup) => string;
  readonly aggregate: (a: PlannedAggregate) => string;
  readonly currency: string;
  readonly total: string;
  /** What the currency column says for a total of functional-currency money, which carries no code. */
  readonly functionalCurrency: string;
}

/**
 * The report as CSV. A withheld column or total is left out of the file entirely — the JSON names it
 * — and a money total is written one line per currency, with a currency column, so a spreadsheet can
 * filter or sum one currency without parsing a cell.
 */
export function reportCsv(
  plan: Pick<ReportPlan, "mode" | "columns" | "groups" | "aggregates">,
  finished: Pick<FinishedReport, "detailRows" | "groupedRows">,
  totals: Readonly<Record<string, AggregateValue>>,
  h: CsvHeadings,
): string {
  const lines: string[][] = [];
  const aggs = plan.aggregates.filter((a) => a.withheld === null);
  const hasMoney = aggs.some((a) => a.measure === "money");
  const aggCells = (
    values: Readonly<Record<string, AggregateValue>>,
    currency: string | null,
  ): string[] =>
    aggs.map((a) => {
      const v = values[a.key];
      if (v === undefined) return "";
      if ("count" in v) return String(v.count);
      if ("value" in v) return v.value ?? "";
      return v.byCurrency.find((x) => x.currency === currency)?.value ?? "";
    });
  const currenciesOf = (values: Readonly<Record<string, AggregateValue>>): (string | null)[] => {
    const set = new Set<string | null>();
    for (const a of aggs) {
      const v = values[a.key];
      if (v !== undefined && "byCurrency" in v) for (const x of v.byCurrency) set.add(x.currency);
    }
    return set.size === 0 ? [null] : [...set];
  };
  const moneyLines = (prefix: string[], values: Readonly<Record<string, AggregateValue>>): void => {
    for (const currency of hasMoney ? currenciesOf(values) : [null]) {
      lines.push([
        ...prefix,
        ...(hasMoney ? [currency ?? h.functionalCurrency] : []),
        ...aggCells(values, currency),
      ]);
    }
  };
  if (plan.mode === "detail") {
    const cols = plan.columns.filter((c) => c.withheld === null);
    lines.push(cols.map(h.column));
    for (const row of finished.detailRows)
      lines.push(cols.map((c) => String(row.cells[c.key] ?? "")));
    if (aggs.length > 0) {
      lines.push([]);
      lines.push([h.total, ...(hasMoney ? [h.currency] : []), ...aggs.map(h.aggregate)]);
      moneyLines([""], totals);
    }
  } else {
    const groupHeads: string[] = [];
    for (const g of plan.groups) {
      groupHeads.push(h.group(g));
      if (g.via !== null && g.labelWithheld === null) groupHeads.push(h.groupLabel(g));
    }
    lines.push([...groupHeads, ...(hasMoney ? [h.currency] : []), ...aggs.map(h.aggregate)]);
    const prefixOf = (row: GroupedRow): string[] => {
      const out: string[] = [];
      for (const g of plan.groups) {
        out.push(String(row.keys[g.key] ?? ""));
        if (g.via !== null && g.labelWithheld === null) out.push(String(row.labels[g.key] ?? ""));
      }
      return out;
    };
    for (const row of finished.groupedRows) moneyLines(prefixOf(row), row.values);
    if (plan.mode === "totals") {
      moneyLines([], totals);
    } else {
      const blank = groupHeads.map((_, i) => (i === 0 ? h.total : ""));
      moneyLines(blank, totals);
    }
  }
  return lines.map((l) => l.map(csvCell).join(",")).join("\r\n");
}
