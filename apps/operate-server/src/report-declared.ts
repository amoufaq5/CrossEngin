import { cronExpressionCanEverMatch, isResolvableTimeZone } from "@crossengin/jobs";
import type { Manifest } from "@crossengin/kernel/manifest";

import {
  PIVOT_MAX_COLUMN_FIELDS,
  PIVOT_MAX_ROW_FIELDS,
  REPORT_MAX_GROUPS,
  REPORT_ROW_LIMIT_MAX,
  ReportDefinitionSchema,
  reportFields,
  reportKindOf,
  tableDefinitionOf,
  aggregateKey,
  columnKey,
  groupKey,
  type ReportAggregateFn,
  type ReportDateBucket,
  type ReportDefinition,
} from "./report-builder-model.js";
import {
  COHORT_BUCKETS,
  FUNNEL_MAX_STEPS,
  parseFunnelWindow,
  type CohortBucket,
  type FunnelWindow,
} from "./report-analytics.js";
import {
  KPI_COMPARISON_PERIOD,
  KPI_SPARKLINE_BUCKETS,
  type KpiPeriod,
  type KpiSparklineBucket,
} from "./report-kpi.js";

/**
 * A manifest's own `reports` section, run by the report builder's engine (ADR-0598, register P1.12).
 *
 * Until this, `manifest.reports` was validated and hashed and read by no request path, so a report a
 * pack or a design declared was a promise nothing kept. A declared report now becomes a read-only
 * built-in report: translated once into the report builder's own definition, then planned and run
 * **as the viewer** exactly as a saved report is — the entity grant, field withholding, row policy,
 * the list's filter refusals and the database path all apply unchanged — and listed beside the
 * company's saved reports. It cannot be edited or deleted; a company changes it by changing its
 * design.
 *
 * Two rules decide what is runnable, and both are the report builder's own:
 *
 *  - **What the engine cannot compute is listed as not runnable, with the reason, never hidden and
 *    never approximated.** A custom SQL template has no engine here; a distinct count, a median or
 *    a 95th percentile are not totals the builder takes; a week or a quarter is not a bucket it
 *    cuts; an `nin`, `starts_with`, `ends_with`, `is_null` or `is_not_null` filter is not one the
 *    list serves. A report showing a figure computed some other way than declared would be a wrong
 *    answer under the declaration's name. Since ADR-0627 a pivot, a funnel and a cohort have engines
 *    (a pivot of one row field by one column field, a funnel of up to ten steps, a cohort cut by
 *    day, month or year); only a custom SQL template is still a kind the engine does not run.
 *  - **The report's own grant is enforced, and an obligation on it is not guessed at.** A declared
 *    `permissions` grant names the roles that may run the report, checked over the viewer's effective
 *    roles; one carrying an ABAC policy key is listed as not runnable, because no surface here
 *    discharges an obligation on a report grant (the boot survey says so too) and running it would
 *    serve the grant with its qualifier removed. Every run is still bounded by the entity's own list
 *    grant, so the report grant can only narrow who may run it.
 *
 * A pivot runs as the builder's grouped report and is laid out as a table, on either path. A funnel's
 * steps and a cohort's periods are computed in the database only, as a KPI's periods are, and say why
 * when they are not (ADR-0627).
 *
 * A KPI runs as its one total, and since ADR-0620 its comparison period and sparkline are computed in
 * the database over the sparkline's time field and its threshold is judged on the total; a part this
 * engine cannot compute (a comparison with no time field, a sparkline cut by week or quarter) is named
 * in `omitted` with its reason rather than claimed.
 */

type ReportDeclaration = NonNullable<Manifest["reports"]>[string];
type DeclaredFilter = ReportDeclaration["filters"][number];
type DeclaredAggregation = Extract<ReportDeclaration, { kind: "tabular" }>["aggregations"][number];

/** Why a declared report does not run here. */
export const DECLARED_REPORT_NOT_RUNNABLE_REASONS = [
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
export type DeclaredReportNotRunnableReason = (typeof DECLARED_REPORT_NOT_RUNNABLE_REASONS)[number];

export interface DeclaredReportBase {
  readonly id: string;
  readonly kind: ReportDeclaration["kind"];
  readonly entity: string;
  readonly label: Readonly<Record<string, string>> | null;
  readonly description: string | null;
  /** The roles a declared grant names, or null when the report declares none (every lister may run it). */
  readonly roles: readonly string[] | null;
}

/**
 * What a runnable KPI computes beside its one total (ADR-0620), each part present only when the
 * declaration has it and this engine computes it. A part it cannot compute is named in `omitted` with
 * the reason in `omittedReasons`, never approximated.
 */
export interface DeclaredKpi {
  /** The total's key in the report's answer. */
  readonly measureKey: string;
  /**
   * The field the comparison bounds, or else the sparkline's; null when neither part is computed.
   * Each part carries its own field too, since ADR-0627 lets a comparison name one of its own.
   */
  readonly timeField: string | null;
  readonly comparison: {
    readonly declared: string;
    readonly period: KpiPeriod;
    readonly showAsPercent: boolean;
    /** The KPI's own `timeField`, or the sparkline's when it declares none (ADR-0627). */
    readonly timeField: string;
  } | null;
  readonly sparkline: {
    readonly bucket: KpiSparklineBucket;
    readonly points: number;
    readonly timeField: string;
  } | null;
  readonly threshold: {
    readonly warning?: number;
    readonly critical?: number;
    readonly direction: "higher_is_better" | "lower_is_better";
  } | null;
}

/** The formats a scheduled report is written in for storage or a webhook; `pdf` and `xlsx` are not. */
export const DECLARED_MACHINE_FORMATS = ["csv", "json"] as const;
export type DeclaredMachineFormat = (typeof DECLARED_MACHINE_FORMATS)[number];

/**
 * A pivot (ADR-0627): the report's grouped run by its row fields then its column fields, laid out as
 * a table. The keys are the grouped run's own group keys; since ADR-0636 a side takes up to two fields,
 * and a saved report of kind `pivot` is laid out by the same structure.
 */
export interface DeclaredPivot {
  readonly rowKeys: readonly string[];
  readonly columnKeys: readonly string[];
  readonly measureKeys: readonly string[];
}

/**
 * A declared funnel (ADR-0627). Each step counts the records that meet its own condition and every
 * condition before it, read at one moment (ADR-0646). The window bounds `windowField` — `created_at`
 * unless the report names another date: a record enters the funnel when it is created, so a funnel
 * over the last thirty days counts the records created in them.
 */
export interface DeclaredFunnel {
  readonly steps: readonly {
    readonly name: string;
    readonly filters: ReportDefinition["filters"];
  }[];
  readonly window: FunnelWindow | null;
  /** The instant the window bounds, when there is a window. */
  readonly windowField: string | null;
}

/**
 * A declared cohort (ADR-0627): records grouped by the period of one date (`cohortField`), and for
 * each cohort how many had their activity date (the retention condition's field) in the same period,
 * the next, and so on. Computed in the database in one snapshot.
 */
export interface DeclaredCohort {
  readonly cohortField: string;
  readonly cohortKind: "date" | "datetime";
  readonly activityField: string;
  readonly activityKind: "date" | "datetime";
  readonly bucket: CohortBucket;
  readonly retentionBuckets: number;
  /** The retention condition as list filters, beyond the activity date being present. */
  readonly retentionFilters: ReportDefinition["filters"];
  /** The definition that reads (cohort period, activity period) pairs. */
  readonly activityDefinition: ReportDefinition;
}

/**
 * An `r2` delivery as this engine serves it (ADR-0628): each recipient's own result — run as them,
 * exactly what their notice links to — is also written to the deployment's object storage under the
 * company's own prefix. It is storage, like the database, and not a reader: it holds a copy of what a
 * person was already sent, so it needs a person recipient and widens nothing.
 */
export interface DeclaredStorageDelivery {
  readonly bucket: string;
  readonly pathTemplate: string;
  readonly formats: readonly DeclaredMachineFormat[];
}

/**
 * A `webhook` delivery as this engine serves it (ADR-0628): sent through the outbound webhook layer
 * (ADR-0567), signed with the endpoint's own secret, only to an endpoint the company registered for
 * this URL and subscribed to `report.delivered`, and run as the person who registered it.
 */
export interface DeclaredWebhookDelivery {
  readonly url: string;
  readonly format: DeclaredMachineFormat;
}

export const DECLARED_CHANNEL_NOT_SERVED_REASONS = [
  "format_not_served",
  "r2_needs_person_recipient",
  "path_template_invalid",
  "webhook_duplicate",
] as const;
export type DeclaredChannelNotServedReason = (typeof DECLARED_CHANNEL_NOT_SERVED_REASONS)[number];

/** A declared delivery (or part of one) the manifest alone rules out. */
export interface DeclaredChannelNotServed {
  readonly kind: "r2" | "webhook";
  readonly reason: DeclaredChannelNotServedReason;
  readonly detail: string;
}

/**
 * A declared report's schedule as this engine runs it (ADR-0620, ADR-0628). A declared report has no
 * owner, so there is no person whose authority a run carries; the rule is that **every run is some
 * person's own**:
 *
 *  - an `email` address that belongs to an active person of the company is a recipient, whose report is
 *    run as them with their roles at the moment it runs; they get a notice and a stored delivery;
 *  - an `r2` delivery stores each such recipient's own result in the deployment's object storage;
 *  - a `webhook` delivery is run as the person who registered the receiving endpoint, and carries no
 *    sensitive-classified value.
 */
export interface DeclaredSchedule {
  readonly cron: string;
  readonly timezone: string;
  readonly suppressIfEmpty: boolean;
  /** Every address an `email` delivery names, lower-cased and de-duplicated. */
  readonly recipients: readonly string[];
  readonly storage: readonly DeclaredStorageDelivery[];
  readonly webhooks: readonly DeclaredWebhookDelivery[];
  /** What the manifest alone rules out of this schedule, each with its reason. */
  readonly channelsNotServed: readonly DeclaredChannelNotServed[];
}

/** Why a declared report's schedule does not run. */
export const DECLARED_SCHEDULE_NOT_RUN_REASONS = [
  "schedule_disabled",
  "cron_never_matches",
  "timezone_unresolvable",
  "no_served_delivery",
  "too_many_recipients",
  "report_id_not_addressable",
] as const;

/** The placeholders an `r2` delivery's `pathTemplate` may name. */
export const DECLARED_PATH_PLACEHOLDERS = ["reportId", "date", "slot"] as const;
const PLACEHOLDER = /\{([^{}]*)\}/g;
const ANGLE_TOKEN = /<([^<>]*)>/g;

/**
 * What an angle-bracket name means here, for the names the reporting contract's own example writes
 * (`reports/<tenant>/<yyyy-mm>/<report>.pdf`, ADR-0637). The contract gives those names no meaning of
 * its own, so this engine does not invent one: it refuses them by name and says what to write instead.
 * A name with no equivalent here is told the three placeholders there are.
 */
const ANGLE_ADVICE: Readonly<Record<string, string>> = {
  tenant: "leave it out: every key already starts with the company's own prefix",
  report: "write {reportId}",
  reportid: "write {reportId}",
  date: "write {date}",
  "yyyy-mm-dd": "write {date}",
  slot: "write {slot}",
};

function placeholderList(): string {
  return DECLARED_PATH_PLACEHOLDERS.map((p) => `{${p}}`).join(", ");
}

/**
 * Every part of a `pathTemplate` this engine would not honour, each named with what to write instead;
 * empty when the template names only known placeholders. Without this, an unknown name would be written
 * into the key literally — so every slot wrote the same object, overwriting the one before (ADR-0637).
 */
export function declaredPathTemplateProblems(template: string): readonly string[] {
  const problems: string[] = [];
  for (const m of template.matchAll(PLACEHOLDER)) {
    const name = m[1] ?? "";
    if (!(DECLARED_PATH_PLACEHOLDERS as readonly string[]).includes(name))
      problems.push(`{${name}} is not a placeholder here (they are ${placeholderList()})`);
  }
  for (const m of template.matchAll(ANGLE_TOKEN)) {
    const name = (m[1] ?? "").trim();
    const advice =
      ANGLE_ADVICE[name.toLowerCase()] ?? `a placeholder is written ${placeholderList()}`;
    problems.push(`<${name}> is not a placeholder here; ${advice}`);
  }
  if (/[{}]/.test(template.replace(PLACEHOLDER, "")))
    problems.push("it holds a brace that opens or closes no placeholder");
  if (/[<>]/.test(template.replace(ANGLE_TOKEN, "")))
    problems.push("it holds an angle bracket that opens or closes no name");
  return problems;
}

/** Whether a `pathTemplate` names only known placeholders and leaves no stray brace or angle bracket. */
export function declaredPathTemplateValid(template: string): boolean {
  return declaredPathTemplateProblems(template).length === 0;
}

/**
 * A webhook URL as the outbound webhook layer stores an endpoint's, so two spellings of one address
 * (`HTTPS://Hooks.example.com:443/r` and `https://hooks.example.com/r`) compare equal. Null for a URL
 * that does not parse, which the contract already refuses.
 */
export function declaredWebhookUrlKey(url: string): string | null {
  try {
    return new URL(url).toString();
  } catch {
    return null;
  }
}
export type DeclaredScheduleNotRunReason = (typeof DECLARED_SCHEDULE_NOT_RUN_REASONS)[number];

export interface DeclaredScheduleNotRun {
  readonly reason: DeclaredScheduleNotRunReason;
  readonly detail: string;
}

/** Recipients one declared schedule may name; past it the schedule is not run. */
export const DECLARED_SCHEDULE_MAX_RECIPIENTS = 25;

/** The ids a notice can carry and the console can address. */
const ADDRESSABLE_REPORT_ID = /^[A-Za-z0-9_-]{1,100}$/;

export type DeclaredReport =
  | (DeclaredReportBase & {
      readonly runnable: true;
      /** The schedule this engine runs, or null when the report declares none or it does not run. */
      readonly schedule: DeclaredSchedule | null;
      /** Why a declared schedule does not run, when one is declared and does not. */
      readonly scheduleNotRun: DeclaredScheduleNotRun | null;
      readonly definition: ReportDefinition;
      /** Parts of the declaration this engine does not compute, named rather than claimed. */
      readonly omitted: readonly string[];
      /** Why each omitted part is not computed, by part (ADR-0620). */
      readonly omittedReasons: Readonly<Record<string, string>>;
      /** A KPI's comparison, sparkline and threshold (ADR-0620); null for every other kind. */
      readonly kpi: DeclaredKpi | null;
      /** A pivot's layout (ADR-0627); null for every other kind. */
      readonly pivot: DeclaredPivot | null;
      /** A funnel's steps (ADR-0627); null for every other kind. */
      readonly funnel: DeclaredFunnel | null;
      /** A cohort's fields and periods (ADR-0627); null for every other kind. */
      readonly cohort: DeclaredCohort | null;
    })
  | (DeclaredReportBase & {
      readonly runnable: false;
      readonly reason: DeclaredReportNotRunnableReason;
      readonly detail: string;
    });

class NotRunnable extends Error {
  constructor(
    readonly reason: DeclaredReportNotRunnableReason,
    readonly detail: string,
  ) {
    super(detail);
  }
}

const FILTER_OP: Readonly<Record<string, string | null>> = {
  eq: "eq",
  neq: "ne",
  gt: "gt",
  gte: "gte",
  lt: "lt",
  lte: "lte",
  in: "in",
  contains: "contains",
  between: "between",
  nin: null,
  starts_with: null,
  ends_with: null,
  is_null: null,
  is_not_null: null,
};

function scalarText(v: unknown, report: string, field: string): string {
  if (typeof v === "string") {
    if (v.length === 0)
      throw new NotRunnable(
        "filter_not_runnable",
        `${report} filters ${field} by an empty value, which the list does not take`,
      );
    return v;
  }
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  throw new NotRunnable(
    "filter_not_runnable",
    `${report} filters ${field} by a null value; filter with is_null, which the list does not serve`,
  );
}

function filtersOf(id: string, filters: readonly DeclaredFilter[]): ReportDefinition["filters"] {
  const out: { field: string; op: ReportDefinition["filters"][number]["op"]; value: string }[] = [];
  for (const f of filters) {
    if (f.field.includes(".")) {
      throw new NotRunnable(
        "field_path_not_runnable",
        `${id} filters through a reference (${f.field}); the list filters an entity's own fields only`,
      );
    }
    const op = FILTER_OP[f.operator] ?? null;
    if (op === null)
      throw new NotRunnable(
        "filter_not_runnable",
        `${id} filters ${f.field} with ${f.operator}, which the list does not serve`,
      );
    if (op === "between") {
      const [from, to] = f.range ?? [];
      out.push({ field: f.field, op: "gte", value: scalarText(from, id, f.field) });
      out.push({ field: f.field, op: "lte", value: scalarText(to, id, f.field) });
    } else if (op === "in") {
      const values = (f.values ?? []).map((v) => scalarText(v, id, f.field));
      // The list splits `in` on commas, so a value carrying one would be read as two.
      if (values.some((v) => v.includes(","))) {
        throw new NotRunnable(
          "filter_not_runnable",
          `${id} filters ${f.field} by a value holding a comma, which the list's \`in\` reads as two values`,
        );
      }
      out.push({ field: f.field, op: "in", value: values.join(",") });
    } else {
      out.push({
        field: f.field,
        op: op as ReportDefinition["filters"][number]["op"],
        value: scalarText(f.value, id, f.field),
      });
    }
  }
  return out;
}

/** A field path of at most one hop, as the builder's `field` and `via`. */
function pathOf(id: string, path: string): { readonly field: string; readonly via?: string } {
  const parts = path.split(".");
  if (parts.length > 2)
    throw new NotRunnable(
      "field_path_not_runnable",
      `${id} reads ${path}, more than one step through references`,
    );
  return parts.length === 2 ? { field: parts[0]!, via: parts[1]! } : { field: parts[0]! };
}

const RUNNABLE_AGGREGATIONS = new Set<string>(["count", "sum", "avg", "min", "max"]);

function aggregatesOf(
  id: string,
  aggregations: readonly DeclaredAggregation[],
): ReportDefinition["aggregates"] {
  return aggregations.map((a) => {
    if (!RUNNABLE_AGGREGATIONS.has(a.kind)) {
      throw new NotRunnable(
        "aggregation_not_runnable",
        `${id} takes ${a.kind}${a.field === undefined ? "" : ` of ${a.field}`}, which the report builder does not compute`,
      );
    }
    if (a.kind === "count") return { fn: "count" as const };
    if (a.field === undefined || a.field.includes(".")) {
      throw new NotRunnable(
        "field_path_not_runnable",
        `${id} takes ${a.kind} of ${a.field ?? "nothing"}; a total is taken over an entity's own field`,
      );
    }
    return { fn: a.kind as ReportAggregateFn, field: a.field };
  });
}

const RUNNABLE_BUCKETS = new Set<string>(["day", "month", "year", "hour", "minute"]);

/** Translates one declaration, or says why it does not run. Pure. */
function translate(
  id: string,
  r: ReportDeclaration,
  manifest: Manifest,
): {
  definition: ReportDefinition;
  omitted: string[];
  omittedReasons: Record<string, string>;
  kpi: DeclaredKpi | null;
  pivot: DeclaredPivot | null;
  funnel: DeclaredFunnel | null;
  cohort: DeclaredCohort | null;
} {
  const filters = filtersOf(id, r.filters ?? []);
  const omitted: string[] = [];
  const omittedReasons: Record<string, string> = {};
  const omit = (part: string, why: string): void => {
    omitted.push(part);
    omittedReasons[part] = why;
  };
  let kpi: DeclaredKpi | null = null;
  const fields = reportFields(manifest, r.entity);
  /** A date or an instant of the entity's own, or why it is not one. */
  const temporal = (path: string, role: string): "date" | "datetime" => {
    if (path.includes(".")) {
      throw new NotRunnable(
        "field_path_not_runnable",
        `${id} takes its ${role} ${path} through a reference; it must be ${r.entity}'s own date`,
      );
    }
    const use = fields?.get(path)?.use;
    if (use !== "date" && use !== "datetime") {
      throw new NotRunnable(
        "shape_not_runnable",
        `${id}'s ${role} ${path} is not a date or an instant of ${r.entity}`,
      );
    }
    return use;
  };
  let definition: ReportDefinition;
  switch (r.kind) {
    case "tabular": {
      if (r.limit > REPORT_ROW_LIMIT_MAX) {
        throw new NotRunnable(
          "limit_not_runnable",
          `${id} shows up to ${r.limit.toString()} rows; a report shows at most ${REPORT_ROW_LIMIT_MAX.toString()}`,
        );
      }
      const groupBy = r.groupBy.map((g) => pathOf(id, g));
      const aggregates = aggregatesOf(id, r.aggregations);
      const groupKeys = new Set(groupBy.map((g) => groupKey(g.field, g.via, undefined)));
      // A column that is also a group is what a grouped report shows anyway; any other column beside
      // a grouping has no one value per group.
      const columns = r.columns.map((c) => pathOf(id, c));
      if (groupBy.length > 0 && columns.some((c) => !groupKeys.has(columnKey(c.field, c.via)))) {
        throw new NotRunnable(
          "shape_not_runnable",
          `${id} shows columns that are not its groups beside a grouping; a grouped report shows its groups and totals`,
        );
      }
      const aggregateByName = new Map(
        r.aggregations.map((a, i) => [a.name, aggregates[i]!] as const),
      );
      const sort = r.sort.map((s) => {
        const agg = aggregateByName.get(s.field);
        if (agg !== undefined)
          return { key: aggregateKey(agg.fn, agg.field), direction: s.direction };
        const p = pathOf(id, s.field);
        return {
          key: groupBy.length > 0 ? groupKey(p.field, p.via, undefined) : columnKey(p.field, p.via),
          direction: s.direction,
        };
      });
      definition = {
        entity: r.entity,
        columns: groupBy.length > 0 ? [] : columns,
        filters,
        groupBy,
        aggregates,
        sort,
        limit: r.limit,
      };
      break;
    }
    case "timeseries": {
      if (!RUNNABLE_BUCKETS.has(r.bucket)) {
        throw new NotRunnable(
          "bucket_not_runnable",
          `${id} cuts ${r.timeField} by ${r.bucket}; the report builder cuts by day, month or year (and a time of day by hour or minute)`,
        );
      }
      if (r.timeField.includes("."))
        throw new NotRunnable(
          "field_path_not_runnable",
          `${id} buckets ${r.timeField}, a field read through a reference`,
        );
      const extra = r.groupBy.map((g) => pathOf(id, g));
      if (1 + extra.length > REPORT_MAX_GROUPS) {
        throw new NotRunnable(
          "shape_not_runnable",
          `${id} groups by ${(1 + extra.length).toString()} things; a report groups by at most ${REPORT_MAX_GROUPS.toString()}`,
        );
      }
      definition = {
        entity: r.entity,
        columns: [],
        filters,
        groupBy: [{ field: r.timeField, bucket: r.bucket as ReportDateBucket }, ...extra],
        aggregates: aggregatesOf(id, r.series),
        sort: [],
        limit: REPORT_ROW_LIMIT_MAX,
      };
      break;
    }
    case "kpi": {
      const aggregates = aggregatesOf(id, [r.measure]);
      const measure = aggregates[0]!;
      // A comparison bounds its two periods by the KPI's own `timeField` (ADR-0627), or by the
      // sparkline's when it declares none (ADR-0620); a sparkline buckets its own field.
      const comparisonField = r.timeField ?? r.sparkline?.timeField ?? null;
      let comparison: DeclaredKpi["comparison"] = null;
      if (r.comparison !== undefined) {
        const period = KPI_COMPARISON_PERIOD[r.comparison.period];
        if (comparisonField === null) {
          omit(
            "comparison",
            "a comparison bounds a time field, and this KPI declares none (its timeField, or else its sparkline's)",
          );
        } else if (comparisonField.includes(".")) {
          omit("comparison", `the time field ${comparisonField} is read through a reference`);
        } else if (period === undefined) {
          omit("comparison", `the period ${r.comparison.period} is not one this engine compares`);
        } else {
          comparison = {
            declared: r.comparison.period,
            period,
            showAsPercent: r.comparison.showAsPercent,
            timeField: comparisonField,
          };
        }
      }
      let sparkline: DeclaredKpi["sparkline"] = null;
      if (r.sparkline !== undefined) {
        if (r.sparkline.timeField.includes(".")) {
          omit("sparkline", `the time field ${r.sparkline.timeField} is read through a reference`);
        } else if (!(KPI_SPARKLINE_BUCKETS as readonly string[]).includes(r.sparkline.bucket)) {
          omit(
            "sparkline",
            `a sparkline is cut by day, month or year, and this one by ${r.sparkline.bucket}`,
          );
        } else {
          sparkline = {
            bucket: r.sparkline.bucket as KpiSparklineBucket,
            points: r.sparkline.points,
            timeField: r.sparkline.timeField,
          };
        }
      }
      const threshold: DeclaredKpi["threshold"] =
        r.threshold === undefined
          ? null
          : {
              ...(r.threshold.warning !== undefined ? { warning: r.threshold.warning } : {}),
              ...(r.threshold.critical !== undefined ? { critical: r.threshold.critical } : {}),
              direction: r.threshold.direction,
            };
      kpi = {
        measureKey: aggregateKey(measure.fn, measure.field),
        timeField: comparison?.timeField ?? sparkline?.timeField ?? null,
        comparison,
        sparkline,
        threshold,
      };
      definition = {
        entity: r.entity,
        columns: [],
        filters,
        groupBy: [],
        aggregates,
        sort: [],
        limit: 1,
      };
      break;
    }
    case "pivot": {
      // Up to three row fields by up to two column fields (ADR-0636, ADR-0656): the grouped run groups
      // by all of them, which only a pivot may.
      if (r.rows.length > PIVOT_MAX_ROW_FIELDS || r.columns.length > PIVOT_MAX_COLUMN_FIELDS) {
        throw new NotRunnable(
          "shape_not_runnable",
          `${id} pivots ${r.rows.length.toString()} row field(s) by ${r.columns.length.toString()} column field(s); a pivot here takes at most ${PIVOT_MAX_ROW_FIELDS.toString()} row and ${PIVOT_MAX_COLUMN_FIELDS.toString()} column fields`,
        );
      }
      const sides = [...r.rows, ...r.columns].map((f) => pathOf(id, f));
      for (const g of sides) {
        if (fields?.get(g.field)?.use === "datetime") {
          throw new NotRunnable(
            "shape_not_runnable",
            `${id} pivots by ${g.field}, an instant; an instant is not a row or a column, and a pivot names no bucket`,
          );
        }
      }
      const measures = aggregatesOf(id, r.measures);
      const keys = measures.map((m) => aggregateKey(m.fn, m.field));
      if (new Set(keys).size !== keys.length) {
        throw new NotRunnable("shape_not_runnable", `${id} takes the same measure twice`);
      }
      const sideKeys = sides.map((g) => groupKey(g.field, g.via, undefined));
      if (new Set(sideKeys).size !== sideKeys.length) {
        throw new NotRunnable(
          "shape_not_runnable",
          `${id} pivots by one field twice; its row and column fields must all differ`,
        );
      }
      definition = {
        entity: r.entity,
        columns: [],
        filters,
        groupBy: sides,
        aggregates: measures,
        sort: [],
        limit: REPORT_ROW_LIMIT_MAX,
        kind: "pivot",
        pivot: { rows: r.rows.length },
      };
      break;
    }
    case "funnel": {
      if (r.steps.length > FUNNEL_MAX_STEPS) {
        throw new NotRunnable(
          "shape_not_runnable",
          `${id} has ${r.steps.length.toString()} steps; a funnel has at most ${FUNNEL_MAX_STEPS.toString()}`,
        );
      }
      const steps = r.steps.map((st) => ({ name: st.name, filters: filtersOf(id, [st.filter]) }));
      const window = parseFunnelWindow(r.timeWindow);
      if (window === null) {
        throw new NotRunnable(
          "shape_not_runnable",
          `${id}'s time window ${r.timeWindow} is not a window of at least one day, week, month or year`,
        );
      }
      // The window bounds the declaration's `timeField` (ADR-0646), or `created_at` when it names none:
      // a record enters the funnel when it is created. A named field that is not a date or an instant
      // of the entity makes the report not runnable; an entity with no creation instant and no named
      // field has no window to bound, which is said rather than ignored.
      if (r.timeField !== undefined) temporal(r.timeField, "funnel's time field");
      const created = r.timeField !== undefined || fields?.get("created_at")?.use === "datetime";
      if (!created) {
        omit(
          "timeWindow",
          `${r.entity} records no created_at instant, so the window ${r.timeWindow} bounds nothing and every record is counted`,
        );
      }
      definition = {
        entity: r.entity,
        columns: [],
        filters,
        groupBy: [],
        aggregates: [{ fn: "count" }],
        sort: [],
        limit: 1,
        kind: "funnel",
        funnel: {
          steps,
          window: created ? window.declared : null,
          ...(r.timeField !== undefined ? { windowField: r.timeField } : {}),
        },
      };
      break;
    }
    case "cohort": {
      if (!(COHORT_BUCKETS as readonly string[]).includes(r.cohortBucket)) {
        throw new NotRunnable(
          "bucket_not_runnable",
          `${id} cuts its cohorts by ${r.cohortBucket}; a cohort is cut by day, month or year`,
        );
      }
      const bucket = r.cohortBucket as CohortBucket;
      temporal(r.cohortField, "cohort field");
      const activityField = r.retentionEvent.field;
      temporal(activityField, "retention event's field");
      // The activity's period is read from its field, so "the event happened" is the field holding a
      // date. An `is_not_null` condition says exactly that and adds nothing; `is_null` asks for the
      // records with no activity, which have no period to place.
      let retentionFilters: ReportDefinition["filters"] = [];
      if (r.retentionEvent.operator === "is_null") {
        throw new NotRunnable(
          "filter_not_runnable",
          `${id}'s retention event asks for ${activityField} to be empty, and a record with no activity date has no period to count it in`,
        );
      } else if (r.retentionEvent.operator !== "is_not_null") {
        retentionFilters = filtersOf(id, [r.retentionEvent]);
      }
      definition = {
        entity: r.entity,
        columns: [],
        filters,
        groupBy: [{ field: r.cohortField, bucket }],
        aggregates: [{ fn: "count" }],
        sort: [],
        limit: REPORT_ROW_LIMIT_MAX,
        kind: "cohort",
        cohort: {
          activityField,
          retentionFilters,
          retentionBuckets: r.retentionBuckets,
        },
      };
      break;
    }
    case "custom":
      throw new NotRunnable(
        "kind_not_runnable",
        `${id} is a ${r.kind} report, which the report builder does not compute`,
      );
  }
  const parsed = ReportDefinitionSchema.safeParse(definition);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new NotRunnable(
      "definition_invalid",
      `${id} does not translate into a report: ${issue?.path.join(".") ?? "definition"}: ${issue?.message ?? "invalid"}`,
    );
  }
  const { pivot, funnel, cohort } = analysisOfDefinition(parsed.data, manifest);
  if (funnel !== null) {
    for (const st of funnel.steps) {
      const step = ReportDefinitionSchema.safeParse({
        ...tableDefinitionOf(parsed.data),
        filters: st.filters,
      });
      if (!step.success) {
        const issue = step.error.issues[0];
        throw new NotRunnable(
          "definition_invalid",
          `${id}'s step ${st.name} does not translate into a report: ${issue?.path.join(".") ?? "definition"}: ${issue?.message ?? "invalid"}`,
        );
      }
    }
  }
  if (cohort !== null) {
    const activity = ReportDefinitionSchema.safeParse(cohort.activityDefinition);
    if (!activity.success) {
      const issue = activity.error.issues[0];
      throw new NotRunnable(
        "definition_invalid",
        `${id}'s retention reading does not translate into a report: ${issue?.path.join(".") ?? "definition"}: ${issue?.message ?? "invalid"}`,
      );
    }
  }
  return { definition: parsed.data, omitted, omittedReasons, kpi, pivot, funnel, cohort };
}

/**
 * The layout a definition's kind adds (ADR-0636): a pivot's row and column keys, a funnel's steps and
 * window, a cohort's fields and its activity reading. One function for a declared report and a saved
 * one, so the two are laid out by the same structure. Pure, and it trusts the definition: the plan
 * checks a definition's kind and its fields (`planReport`) before anything is run.
 */
export function analysisOfDefinition(
  d: ReportDefinition,
  manifest: Manifest,
): {
  readonly pivot: DeclaredPivot | null;
  readonly funnel: DeclaredFunnel | null;
  readonly cohort: DeclaredCohort | null;
} {
  const kind = reportKindOf(d);
  const none = { pivot: null, funnel: null, cohort: null };
  if (kind === "pivot" && d.pivot !== undefined) {
    const keys = d.groupBy.map((g) => groupKey(g.field, g.via, g.bucket));
    return {
      ...none,
      pivot: {
        rowKeys: keys.slice(0, d.pivot.rows),
        columnKeys: keys.slice(d.pivot.rows),
        measureKeys: d.aggregates.map((a) => aggregateKey(a.fn, a.field)),
      },
    };
  }
  if (kind === "funnel" && d.funnel !== undefined) {
    const window = d.funnel.window === null ? null : parseFunnelWindow(d.funnel.window);
    return {
      ...none,
      funnel: {
        steps: d.funnel.steps,
        window,
        windowField: window === null ? null : (d.funnel.windowField ?? "created_at"),
      },
    };
  }
  if (kind === "cohort" && d.cohort !== undefined && d.groupBy[0] !== undefined) {
    const g = d.groupBy[0];
    const fields = reportFields(manifest, d.entity);
    const kindOf = (f: string): "date" | "datetime" =>
      fields?.get(f)?.use === "datetime" ? "datetime" : "date";
    const bucket = (g.bucket ?? "month") as CohortBucket;
    const cohortGroup = { field: g.field, bucket };
    const activityField = d.cohort.activityField;
    return {
      ...none,
      cohort: {
        cohortField: g.field,
        cohortKind: kindOf(g.field),
        activityField,
        activityKind: kindOf(activityField),
        bucket,
        retentionBuckets: d.cohort.retentionBuckets,
        retentionFilters: d.cohort.retentionFilters,
        activityDefinition: {
          entity: d.entity,
          columns: [],
          filters: [...d.filters, ...d.cohort.retentionFilters],
          groupBy:
            activityField === g.field
              ? [cohortGroup]
              : [cohortGroup, { field: activityField, bucket }],
          aggregates: [{ fn: "count" }],
          sort: [],
          limit: REPORT_ROW_LIMIT_MAX,
        },
      },
    };
  }
  return none;
}

/** A declared schedule as this engine runs it, or why it does not. Pure. */
export function declaredScheduleOf(
  id: string,
  schedule: ReportDeclaration["schedule"],
): {
  readonly schedule: DeclaredSchedule | null;
  readonly scheduleNotRun: DeclaredScheduleNotRun | null;
} {
  if (schedule === undefined) return { schedule: null, scheduleNotRun: null };
  const notRun = (reason: DeclaredScheduleNotRunReason, detail: string) => ({
    schedule: null,
    scheduleNotRun: { reason, detail },
  });
  if (!schedule.enabled) return notRun("schedule_disabled", `${id}'s schedule is disabled`);
  if (!ADDRESSABLE_REPORT_ID.test(id)) {
    return notRun(
      "report_id_not_addressable",
      `${id} holds characters a notice cannot carry; a scheduled report's id is letters, digits, _ and -`,
    );
  }
  if (!isResolvableTimeZone(schedule.timezone)) {
    return notRun(
      "timezone_unresolvable",
      `${id}'s schedule names the time zone ${schedule.timezone}, which this runtime cannot resolve`,
    );
  }
  let matches: boolean;
  try {
    matches = cronExpressionCanEverMatch(schedule.cron);
  } catch {
    matches = false;
  }
  if (!matches) {
    return notRun(
      "cron_never_matches",
      `${id}'s schedule ${schedule.cron} is not one this runtime can ever fire`,
    );
  }
  const recipients: string[] = [];
  const storage: DeclaredStorageDelivery[] = [];
  const webhooks: DeclaredWebhookDelivery[] = [];
  const channelsNotServed: DeclaredChannelNotServed[] = [];
  const webhookUrls = new Map<string, number>();
  const isMachine = (f: string): f is DeclaredMachineFormat =>
    (DECLARED_MACHINE_FORMATS as readonly string[]).includes(f);
  for (const [position, d] of schedule.deliverTo.entries()) {
    if (d.kind === "email") {
      for (const r of d.recipients) {
        const email = r.trim().toLowerCase();
        if (!recipients.includes(email)) recipients.push(email);
      }
    } else if (d.kind === "r2") {
      const formats = [...new Set(d.formats)].filter(isMachine);
      const unserved = [...new Set(d.formats)].filter((f) => !isMachine(f));
      if (unserved.length > 0) {
        channelsNotServed.push({
          kind: "r2",
          reason: "format_not_served",
          detail: `${id}'s storage delivery asks for ${unserved.join(", ")}; a scheduled report is written as csv or json`,
        });
      }
      const problems = declaredPathTemplateProblems(d.pathTemplate);
      if (problems.length > 0) {
        channelsNotServed.push({
          kind: "r2",
          reason: "path_template_invalid",
          detail: `${id}'s storage path ${JSON.stringify(d.pathTemplate)} is not served: ${problems.join("; ")}`,
        });
      } else if (formats.length > 0) {
        storage.push({ bucket: d.bucket, pathTemplate: d.pathTemplate, formats });
      }
    } else if (isMachine(d.format)) {
      // The contract refuses one URL named twice in a schedule ("duplicate delivery channel"), as the
      // string is spelled. The same rule is applied here to the address the endpoint layer resolves,
      // whatever the format: two spellings of one URL reach one endpoint, and one event per report and
      // slot is what a receiver can tell apart (ADR-0637). The first is served, the second named.
      // The detail names positions, never the URL, which may carry a token in its query.
      const key = declaredWebhookUrlKey(d.url);
      const first = key === null ? undefined : webhookUrls.get(key);
      if (first !== undefined) {
        channelsNotServed.push({
          kind: "webhook",
          reason: "webhook_duplicate",
          detail: `${id}'s delivery ${(position + 1).toString()} names the same webhook address as delivery ${(first + 1).toString()}; only the first is sent`,
        });
      } else {
        if (key !== null) webhookUrls.set(key, position);
        webhooks.push({ url: d.url, format: d.format });
      }
    } else {
      channelsNotServed.push({
        kind: "webhook",
        reason: "format_not_served",
        detail: `${id}'s webhook asks for ${d.format}; a scheduled report is sent as csv or json`,
      });
    }
  }
  if (storage.length > 0 && recipients.length === 0) {
    // Storage keeps a copy of what a person was sent; with no person there is nothing to keep.
    channelsNotServed.push({
      kind: "r2",
      reason: "r2_needs_person_recipient",
      detail: `${id}'s storage delivery keeps each recipient's own result, and the schedule names no email recipient`,
    });
    storage.length = 0;
  }
  if (recipients.length === 0 && webhooks.length === 0) {
    return notRun(
      "no_served_delivery",
      `${id}'s schedule names no email recipient and no webhook it can serve; a scheduled report is run as a person of the company`,
    );
  }
  if (recipients.length > DECLARED_SCHEDULE_MAX_RECIPIENTS) {
    return notRun(
      "too_many_recipients",
      `${id}'s schedule names ${recipients.length.toString()} addresses; a schedule sends to at most ${DECLARED_SCHEDULE_MAX_RECIPIENTS.toString()}`,
    );
  }
  return {
    schedule: {
      cron: schedule.cron,
      timezone: schedule.timezone,
      suppressIfEmpty: schedule.suppressIfEmpty,
      recipients,
      storage,
      webhooks,
      channelsNotServed,
    },
    scheduleNotRun: null,
  };
}

/** Every report the manifest declares, in id order, each runnable with its definition or not with its reason. */
export function declaredReports(manifest: Manifest): readonly DeclaredReport[] {
  const out: DeclaredReport[] = [];
  for (const [id, r] of Object.entries(manifest.reports ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const base: DeclaredReportBase = {
      id,
      kind: r.kind,
      entity: r.entity,
      label: r.label ?? null,
      description: r.description ?? null,
      roles: r.permissions === undefined ? null : [...r.permissions.roles],
    };
    if (r.permissions?.abac !== undefined) {
      out.push({
        ...base,
        runnable: false,
        reason: "obligation_not_discharged",
        detail: `${id}'s grant carries the policy ${r.permissions.abac}, and no surface here discharges an obligation on a report's grant`,
      });
      continue;
    }
    try {
      const { definition, omitted, omittedReasons, kpi, pivot, funnel, cohort } = translate(
        id,
        r,
        manifest,
      );
      out.push({
        ...base,
        runnable: true,
        definition,
        omitted,
        omittedReasons,
        kpi,
        pivot,
        funnel,
        cohort,
        ...declaredScheduleOf(id, r.schedule),
      });
    } catch (err) {
      if (!(err instanceof NotRunnable)) throw err;
      out.push({ ...base, runnable: false, reason: err.reason, detail: err.detail });
    }
  }
  return out;
}

/**
 * Whether these roles satisfy a declared report's grant: no grant admits every role, and a grant
 * admits a viewer whose **effective** roles — inheritance followed, as `resolveEffectiveRoles` follows
 * it — include one it names. A role the manifest does not declare contributes nothing, as there.
 */
export function declaredReportAdmits(
  manifest: Manifest,
  report: DeclaredReport,
  roles: ReadonlySet<string>,
): boolean {
  if (report.roles === null) return true;
  const declared = manifest.roles ?? {};
  const effective = new Set<string>();
  const pending = [...roles];
  while (pending.length > 0) {
    const role = pending.pop()!;
    const def = declared[role];
    if (def === undefined || effective.has(role)) continue;
    effective.add(role);
    pending.push(...(def.inherits ?? []));
  }
  return report.roles.some((r) => effective.has(r));
}
