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
 * A KPI runs as its one total; its comparison period, sparkline and threshold are presentation the
 * engine does not compute, and the entry names each one it leaves out rather than claiming them.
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

export type DeclaredReport =
  | (DeclaredReportBase & {
      readonly runnable: true;
      readonly definition: ReportDefinition;
      /** Parts of the declaration this engine does not compute, named rather than claimed. */
      readonly omitted: readonly string[];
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
): { definition: ReportDefinition; omitted: string[] } {
  const filters = filtersOf(id, r.filters ?? []);
  const omitted: string[] = [];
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
      if (r.comparison !== undefined) omitted.push("comparison");
      if (r.sparkline !== undefined) omitted.push("sparkline");
      if (r.threshold !== undefined) omitted.push("threshold");
      definition = {
        entity: r.entity,
        columns: [],
        filters,
        groupBy: [],
        aggregates: aggregatesOf(id, [r.measure]),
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
  return { definition: parsed.data, omitted };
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
      const { definition, omitted } = translate(id, r);
      out.push({ ...base, runnable: true, definition, omitted });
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
