import type { Manifest } from "@crossengin/kernel/manifest";
import {
  parseListQuery,
  RESERVED_LIST_PARAMS,
  type AggregateDeclineReason,
  type AggregateGroupSpec,
  type AggregateMeasureSpec,
  type EntityAggregateGroup,
  type EntityAggregateQuery,
  type EntityAggregateResult,
  type ListConfig,
} from "@crossengin/operate-runtime";

import {
  FUNCTIONAL_BUCKET,
  finishGroupedReport,
  finishTotalsReport,
  mergeAccBucket,
  newAcc,
  reportFields,
  scaledUnits,
  type ComputedReport,
  type PlannedGroup,
  type ReportAcc,
  type ReportGroup,
  type ReportPlan,
  type Scalar,
} from "./report-builder-model.js";

/**
 * A saved report's groups and totals computed by the database (ADR-0591).
 *
 * The record-by-record path (ADR-0578) drains the entity's list as the viewer and folds the rows
 * here, capped at 20,000 records. This one asks the store for the same groups and totals in one
 * statement, so a report over 200,000 invoices is exact rather than partial. Everything that decides
 * *what the reader may see* is unchanged and is decided before the store is asked: the plan withholds
 * and refuses by the reader's own redaction set, and the route first runs the entity's list handler
 * as the reader for one row, so their entity grant, every gate on the list route and the list's own
 * filter refusals answer exactly as before. What moves to the database is only arithmetic over rows
 * the reader's list would return.
 *
 * It declines — and the route falls back to reading records, saying so in the answer — wherever that
 * last sentence is not certain:
 *
 *  - **a record policy filters the entity's list** (ADR-0345): the list drops, per row, the records an
 *    ABAC obligation refuses, and an aggregate in SQL would count them;
 *  - **a field is ciphertext at rest** (`encryptAtRest` on `--store pg-columns`): nothing can be
 *    grouped or summed over non-deterministic bytes, and the record path decrypts;
 *  - **a group key is a time of day**, whose wire spelling the database does not reproduce;
 *  - **the store does not aggregate** (the in-memory store; a routed store that cannot).
 *
 * The figures come back as `numeric` text and are folded into the same accumulators the record path
 * fills, then finished, sorted and cut by the same code, so the two answers agree by construction
 * past the sums — and a parity test holds the sums to it.
 */

/** Groups one database run returns at most. Beyond it the shown rows are cut and the answer says so. */
export const REPORT_GROUP_CEILING = 20_000;

/** Why a report was computed record by record rather than in the database. */
export const REPORT_MEMORY_REASONS = [
  "detail_report",
  "pushdown_disabled",
  "store_does_not_aggregate",
  "row_policy",
  "group_not_expressible",
  "encrypted_at_rest",
  "not_a_column",
  "unsafe_field_name",
  "filter_not_expressible",
] as const;
export type ReportMemoryReason = (typeof REPORT_MEMORY_REASONS)[number];

const DECLINE_TO_MEMORY: { readonly [K in AggregateDeclineReason]: ReportMemoryReason } = {
  encrypted_at_rest: "encrypted_at_rest",
  not_a_column: "not_a_column",
  unsafe_field_name: "unsafe_field_name",
  store_does_not_aggregate: "store_does_not_aggregate",
  filter_not_expressible: "filter_not_expressible",
};

export function memoryReasonForDecline(reason: AggregateDeclineReason): ReportMemoryReason {
  return DECLINE_TO_MEMORY[reason];
}

/** What a report answer says about where its groups and totals were computed. */
export type ReportAggregation =
  | {
      readonly path: "database";
      readonly groupsRead: number;
      readonly groupCount: number;
      readonly groupCeiling: number;
      readonly groupsComplete: boolean;
    }
  | { readonly path: "memory"; readonly reason: ReportMemoryReason; readonly field: string | null };

/** A group key's field kind read as the record path reads it: a number, a boolean, or text. */
type KeyRead = "number" | "boolean" | "text";

const TEXT_KEY_KINDS = new Set([
  "text",
  "uuid",
  "enum",
  "reference",
  "email",
  "phone",
  "url",
  "country_code",
  "language_code",
  "timezone",
]);

export interface PushdownPlan {
  readonly kind: "query";
  readonly query: EntityAggregateQuery;
  /** The measure each aggregate reads, by field. */
  readonly measureOf: ReadonlyMap<string, number>;
  readonly keyRead: readonly KeyRead[];
}

export type PushdownDecision = PushdownPlan | { readonly kind: "memory"; readonly reason: ReportMemoryReason; readonly field: string | null };

function memory(reason: ReportMemoryReason, field: string | null = null): PushdownDecision {
  return { kind: "memory", reason, field };
}

/**
 * The aggregate query a plan asks the store, or why it is computed record by record. Pure: it
 * decides from the plan and the manifest alone, and the store may still decline when it is asked.
 */
export function pushdownFor(
  plan: ReportPlan,
  manifest: Manifest,
  listConfig: ListConfig,
  groupCeiling = REPORT_GROUP_CEILING,
): PushdownDecision {
  if (plan.mode === "detail") return memory("detail_report");
  // Any obligation on the list grant may be one the list answers per row by dropping records
  // (ADR-0345). Which ones would is the evaluator's to say per request, so every one declines.
  if (manifest.permissions?.[plan.entity]?.list?.abac !== undefined) return memory("row_policy");
  const fields = reportFields(manifest, plan.entity);
  if (fields === null) return memory("not_a_column");
  // A filter on a field named like one of the list's own parameters (`q`, `limit`, `sort`, …) is not
  // a filter to the list: `q` becomes a search and the others are overwritten by the run. Only
  // `filters` reach the aggregate, so such a key would be dropped here while the list reads it
  // otherwise; the record path answers it exactly as the list does.
  const reserved = Object.keys(plan.listQuery).find((k) => (RESERVED_LIST_PARAMS as readonly string[]).includes(k.replace(/\[.*$/, "")));
  if (reserved !== undefined) return memory("filter_not_expressible", reserved.replace(/\[.*$/, ""));

  const groups: AggregateGroupSpec[] = [];
  const keyRead: KeyRead[] = [];
  for (const g of plan.groups) {
    const spec = groupSpec(g);
    if (spec === null) return memory("group_not_expressible", g.field);
    groups.push(spec.spec);
    keyRead.push(spec.read);
  }

  const measures: AggregateMeasureSpec[] = [];
  const measureOf = new Map<string, number>();
  let transactionMoney = false;
  for (const a of plan.aggregates) {
    if (a.fn === "count" || a.field === null || a.withheld !== null) continue;
    if (a.money === "transaction") transactionMoney = true;
    if (measureOf.has(a.field)) continue;
    const info = fields.get(a.field);
    if (info === undefined) return memory("not_a_column", a.field);
    const kind = a.measure === "temporal" ? (info.use === "datetime" ? "datetime" : "date") : "number";
    measureOf.set(a.field, measures.length);
    measures.push({ field: a.field, kind, scale: a.scale });
  }

  return {
    kind: "query",
    query: {
      // The list handler's own parse of the same keys, so a filter carries the list's exact meaning —
      // its operators, its `in` splitting, its first-value rule.
      filters: parseListQuery(plan.listQuery, listConfig).query.filters,
      groups,
      measures,
      // Only when a total that is shown must be kept per currency; a withheld one asks for nothing.
      currencyField: transactionMoney ? plan.currencyField : null,
      groupCeiling,
    },
    measureOf,
    keyRead,
  };
}

function groupSpec(g: PlannedGroup): { readonly spec: AggregateGroupSpec; readonly read: KeyRead } | null {
  if (g.kind === "date") return { spec: { field: g.field, kind: "date", bucket: g.bucket }, read: "text" };
  if (g.kind === "datetime") {
    return g.bucket === null ? null : { spec: { field: g.field, kind: "datetime", bucket: g.bucket }, read: "text" };
  }
  if (g.bucket !== null) return null;
  if (g.kind === "integer") return { spec: { field: g.field, kind: "text", bucket: null }, read: "number" };
  if (g.kind === "boolean") return { spec: { field: g.field, kind: "text", bucket: null }, read: "boolean" };
  if (TEXT_KEY_KINDS.has(g.kind)) return { spec: { field: g.field, kind: "text", bucket: null }, read: "text" };
  // A time of day (`TIME`) and anything not named above: the record path reads them.
  return null;
}

function typedGroupKey(text: string | null, read: KeyRead): Scalar {
  if (text === null) return null;
  if (read === "number" && /^-?\d+$/.test(text)) {
    const n = Number(text);
    if (Number.isSafeInteger(n)) return n;
  }
  if (read === "boolean" && (text === "true" || text === "false")) return text === "true";
  return text;
}

/** One group's parts folded into one accumulator per aggregate, as feeding its records would have. */
function accsOf(plan: ReportPlan, pushed: PushdownPlan, group: EntityAggregateGroup): { readonly accs: Map<string, ReportAcc>; readonly unreadable: number; readonly records: number } {
  const accs = new Map(plan.aggregates.map((a) => [a.key, newAcc()]));
  let unreadable = 0;
  let records = 0;
  for (const part of group.parts) {
    records += part.count;
    for (const b of part.bucketUnreadable) unreadable += b;
    for (const a of plan.aggregates) {
      const acc = accs.get(a.key)!;
      acc.count += part.count;
      if (a.measure === "count" || a.withheld !== null || a.field === null) continue;
      const m = part.measures[pushed.measureOf.get(a.field)!]!;
      unreadable += m.unreadable;
      if (a.measure === "temporal") {
        if (m.min !== null && (acc.minText === null || m.min < acc.minText)) acc.minText = m.min;
        if (m.max !== null && (acc.maxText === null || m.max > acc.maxText)) acc.maxText = m.max;
        continue;
      }
      if (m.n === 0) continue;
      let bucketKey = "";
      if (a.money === "transaction") {
        if (part.currency === null || part.currency.length === 0) {
          // A readable amount on a record with no currency cannot be kept without mixing currencies.
          unreadable += m.n;
          continue;
        }
        bucketKey = part.currency;
      } else if (a.money === "functional") {
        bucketKey = FUNCTIONAL_BUCKET;
      }
      const units = (t: string | null): bigint | null => (t === null ? null : scaledUnits(t, a.scale));
      const sum = units(m.sum);
      if (sum === null) continue;
      mergeAccBucket(acc, bucketKey, { sum, min: units(m.min), max: units(m.max), n: m.n });
    }
  }
  return { accs, unreadable, records };
}

export interface PushedReport {
  readonly computed: ComputedReport;
  readonly recordsRead: number;
  readonly aggregation: ReportAggregation;
}

/**
 * The report from what the store returned. `totals` is the same query asked with no groups, needed
 * only when the group ceiling cut the groups — otherwise the totals are the groups folded together,
 * exactly as the record path computes them.
 */
export function reportFromAggregate(
  plan: ReportPlan,
  pushed: PushdownPlan,
  result: EntityAggregateResult,
  totals: EntityAggregateResult | null,
): PushedReport {
  let unreadable = 0;
  let records = 0;
  const groups: ReportGroup[] = [];
  for (const g of result.groups) {
    const a = accsOf(plan, pushed, g);
    unreadable += a.unreadable;
    records += a.records;
    const keys: Record<string, Scalar> = {};
    plan.groups.forEach((pg, i) => {
      keys[pg.key] = typedGroupKey(g.keys[i] ?? null, pushed.keyRead[i] ?? "text");
    });
    groups.push({ keys, accs: a.accs });
  }
  const groupsComplete = result.groupCount <= result.groups.length;
  let totalAccs: Map<string, ReportAcc> | undefined;
  if (!groupsComplete && totals !== null) {
    const whole = totals.groups[0];
    const folded = whole === undefined ? null : accsOf(plan, pushed, whole);
    totalAccs = folded?.accs ?? new Map(plan.aggregates.map((x) => [x.key, newAcc()]));
    // Over every record rather than the groups read, so the figure says what the totals cover.
    if (folded !== null) {
      records = folded.records;
      unreadable = folded.unreadable;
    }
  }
  const computed =
    plan.mode === "totals"
      ? finishTotalsReport(plan, groups[0]?.accs ?? new Map(plan.aggregates.map((x) => [x.key, newAcc()])), unreadable, records)
      : finishGroupedReport(plan, groups, unreadable, {
          ...(totalAccs !== undefined ? { totals: totalAccs } : {}),
          groupCount: result.groupCount,
        });
  return {
    computed,
    recordsRead: records,
    aggregation: {
      path: "database",
      groupsRead: result.groups.length,
      groupCount: result.groupCount,
      groupCeiling: pushed.query.groupCeiling,
      groupsComplete,
    },
  };
}
