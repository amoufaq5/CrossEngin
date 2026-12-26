import { cronExpressionCanEverMatch, isResolvableTimeZone } from "@crossengin/jobs";
import type { Manifest } from "@crossengin/kernel/manifest";

import {
  REPORT_MAX_GROUPS,
  REPORT_ROW_LIMIT_MAX,
  ReportDefinitionSchema,
  aggregateKey,
  columnKey,
  groupKey,
  type ReportAggregateFn,
  type ReportDateBucket,
  type ReportDefinition,
} from "./report-builder-model.js";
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
 *    never approximated.** A pivot, a funnel, a cohort and a custom SQL template have no engine here;
 *    a distinct count, a median or a 95th percentile are not totals the builder takes; a week or a
 *    quarter is not a bucket it cuts; an `nin`, `starts_with`, `ends_with`, `is_null` or
 *    `is_not_null` filter is not one the list serves. A report showing a figure computed some other
 *    way than declared would be a wrong answer under the declaration's name.
 *  - **The report's own grant is enforced, and an obligation on it is not guessed at.** A declared
 *    `permissions` grant names the roles that may run the report, checked over the viewer's effective
 *    roles; one carrying an ABAC policy key is listed as not runnable, because no surface here
 *    discharges an obligation on a report grant (the boot survey says so too) and running it would
 *    serve the grant with its qualifier removed. Every run is still bounded by the entity's own list
 *    grant, so the report grant can only narrow who may run it.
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
  /** The field each window and bucket bounds: the sparkline's time field. */
  readonly timeField: string | null;
  readonly comparison: {
    readonly declared: string;
    readonly period: KpiPeriod;
    readonly showAsPercent: boolean;
  } | null;
  readonly sparkline: {
    readonly bucket: KpiSparklineBucket;
    readonly points: number;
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

/** Whether a `pathTemplate` names only known placeholders and leaves no stray brace. */
export function declaredPathTemplateValid(template: string): boolean {
  const names = [...template.matchAll(PLACEHOLDER)].map((m) => m[1] ?? "");
  if (names.some((n) => !(DECLARED_PATH_PLACEHOLDERS as readonly string[]).includes(n)))
    return false;
  return !/[{}]/.test(template.replace(PLACEHOLDER, ""));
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
): {
  definition: ReportDefinition;
  omitted: string[];
  omittedReasons: Record<string, string>;
  kpi: DeclaredKpi | null;
} {
  const filters = filtersOf(id, r.filters ?? []);
  const omitted: string[] = [];
  const omittedReasons: Record<string, string> = {};
  const omit = (part: string, why: string): void => {
    omitted.push(part);
    omittedReasons[part] = why;
  };
  let kpi: DeclaredKpi | null = null;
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
      // The comparison's windows and the sparkline's buckets bound one time field, and a KPI
      // declares one only on its sparkline (ADR-0620).
      const timeField = r.sparkline?.timeField ?? null;
      const pathless = timeField !== null && !timeField.includes(".");
      let comparison: DeclaredKpi["comparison"] = null;
      if (r.comparison !== undefined) {
        const period = KPI_COMPARISON_PERIOD[r.comparison.period];
        if (timeField === null) {
          omit(
            "comparison",
            "a comparison bounds a time field, and this KPI declares none (a sparkline's timeField is that field)",
          );
        } else if (!pathless) {
          omit("comparison", `the time field ${timeField} is read through a reference`);
        } else if (period === undefined) {
          omit("comparison", `the period ${r.comparison.period} is not one this engine compares`);
        } else {
          comparison = {
            declared: r.comparison.period,
            period,
            showAsPercent: r.comparison.showAsPercent,
          };
        }
      }
      let sparkline: DeclaredKpi["sparkline"] = null;
      if (r.sparkline !== undefined) {
        if (!pathless) {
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
        timeField: comparison !== null || sparkline !== null ? timeField : null,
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
    case "pivot":
    case "funnel":
    case "cohort":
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
  return { definition: parsed.data, omitted, omittedReasons, kpi };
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
  let matches = false;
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
  const isMachine = (f: string): f is DeclaredMachineFormat =>
    (DECLARED_MACHINE_FORMATS as readonly string[]).includes(f);
  for (const d of schedule.deliverTo) {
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
      if (!declaredPathTemplateValid(d.pathTemplate)) {
        channelsNotServed.push({
          kind: "r2",
          reason: "path_template_invalid",
          detail: `${id}'s storage path names a placeholder other than ${DECLARED_PATH_PLACEHOLDERS.map((p) => `{${p}}`).join(", ")}`,
        });
      } else if (formats.length > 0) {
        storage.push({ bucket: d.bucket, pathTemplate: d.pathTemplate, formats });
      }
    } else if (isMachine(d.format)) {
      webhooks.push({ url: d.url, format: d.format });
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
      const { definition, omitted, omittedReasons, kpi } = translate(id, r);
      out.push({
        ...base,
        runnable: true,
        definition,
        omitted,
        omittedReasons,
        kpi,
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
