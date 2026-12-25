import type { Manifest } from "@crossengin/kernel/manifest";
import {
  MAX_LIST_SORT_KEYS,
  parseListQuery,
  RESERVED_LIST_PARAMS,
  type AggregateDeclineReason,
  type AggregateGroupSpec,
  type AggregateMeasureSpec,
  type AggregateOrderSpec,
  type EntityAggregateGroup,
  type EntityAggregateQuery,
  type EntityAggregateResult,
  type ListConfig,
} from "@crossengin/operate-runtime";

import {
  FUNCTIONAL_BUCKET,
  finishDetailReport,
  finishGroupedReport,
  finishTotalsReport,
  mergeAccBucket,
  newAcc,
  reportFields,
  scaledUnits,
  type AggregateValue,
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
  "pushdown_disabled",
  "sort_not_expressible",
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
      /**
       * True when every statement of the run read one snapshot (ADR-0620) — a run of one statement,
       * or several inside the store's read-only snapshot — so the rows, the row count and the totals
       * describe one moment. False when they were separate reads and a write between them can show.
       */
      readonly snapshot: boolean;
    }
  | { readonly path: "memory"; readonly reason: ReportMemoryReason; readonly field: string | null };

/** One key of a detail report's order as the list is asked for it. */
export interface ListSortKey {
  readonly field: string;
  readonly direction: "asc" | "desc";
}

/** The list's own `?sort=` and `?order=` for a detail report's order (ADR-0620). */
export function listSortParams(sort: readonly ListSortKey[]): Record<string, string> {
  return {
    sort: sort.map((s) => s.field).join(","),
    order: sort.map((s) => s.direction).join(","),
  };
}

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
  /**
   * For a grouped report, its groups and totals; for a report of totals, its totals; for a detail
   * report, the totals and the row count over every matching record — its rows are read through the
   * entity's own list, in `listSort`'s order.
   */
  readonly query: EntityAggregateQuery;
  /**
   * A detail report's order as the list's own `?sort=&order=` (ADR-0598) — one key or several, which
   * the list honours together since ADR-0620 — or null for a report with no sort on an entity whose
   * list orders by id alone. Null on every other mode.
   */
  readonly listSort: readonly ListSortKey[] | null;
  /** The measure each aggregate reads, by field. */
  readonly measureOf: ReadonlyMap<string, number>;
  readonly keyRead: readonly KeyRead[];
}

export type PushdownDecision =
  | PushdownPlan
  | { readonly kind: "memory"; readonly reason: ReportMemoryReason; readonly field: string | null };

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
  // Whether the list drops rows per record (ADR-0345) is the evaluator's answer for this request,
  // so the route asks it (`listDropsRowsFor`, ADR-0598) rather than this function guessing from
  // whether the grant names an obligation at all.
  const fields = reportFields(manifest, plan.entity);
  if (fields === null) return memory("not_a_column");
  // A filter on a field named like one of the list's own parameters (`q`, `limit`, `sort`, …) is not
  // a filter to the list: `q` becomes a search and the others are overwritten by the run. Only
  // `filters` reach the aggregate, so such a key would be dropped here while the list reads it
  // otherwise; the record path answers it exactly as the list does.
  const reserved = Object.keys(plan.listQuery).find((k) =>
    (RESERVED_LIST_PARAMS as readonly string[]).includes(k.replace(/\[.*$/, "")),
  );
  if (reserved !== undefined)
    return memory("filter_not_expressible", reserved.replace(/\[.*$/, ""));

  // A detail report's rows are the list's own page, so its order must be one the list serves: every
  // key one of its sortable fields (the list appends the id tie-break the record path also uses, and
  // honours several keys together since ADR-0620), or none on a list whose default order is that
  // tie-break alone. Anything else is ordered by the record path.
  let listSort: readonly ListSortKey[] | null = null;
  if (plan.mode === "detail") {
    if (plan.sort.length === 0) {
      if (listConfig.defaultSort.length > 0)
        return memory("sort_not_expressible", listConfig.defaultSort[0]!.field);
    } else {
      if (plan.sort.length > MAX_LIST_SORT_KEYS)
        return memory("sort_not_expressible", plan.sort[MAX_LIST_SORT_KEYS]!.key);
      const unsortable = plan.sort.find((s) => !listConfig.sortableFields.includes(s.key));
      if (unsortable !== undefined) return memory("sort_not_expressible", unsortable.key);
      if (new Set(plan.sort.map((s) => s.key)).size !== plan.sort.length)
        return memory("sort_not_expressible", plan.sort[plan.sort.length - 1]!.key);
      listSort = plan.sort.map((s) => ({ field: s.key, direction: s.direction }));
    }
  }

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
    const kind =
      a.measure === "temporal" ? (info.use === "datetime" ? "datetime" : "date") : "number";
    measureOf.set(a.field, measures.length);
    measures.push({ field: a.field, kind, scale: a.scale });
  }

  // The report's own sort, in SQL, so a ceiling that cuts the groups keeps the first by that sort
  // rather than the first by key (ADR-0598). With no sort the store's default is the keys ascending,
  // which is what the record path does.
  const order: AggregateOrderSpec[] = [];
  for (const s of plan.mode === "grouped" ? plan.sort : []) {
    const gi = plan.groups.findIndex((g) => g.key === s.key);
    if (gi >= 0) {
      order.push({ by: "key", group: gi, direction: s.direction });
      continue;
    }
    const a = plan.aggregates.find((x) => x.key === s.key);
    if (a === undefined) return memory("not_a_column", s.key);
    if (a.measure === "count" || a.field === null) {
      order.push({ by: "count", direction: s.direction });
      continue;
    }
    const measure = measureOf.get(a.field);
    // A withheld total is refused as a sort key by the plan; one that reaches here is computed.
    if (measure === undefined) return memory("not_a_column", a.field);
    order.push({
      by: "measure",
      measure,
      fn: a.fn === "count" ? "sum" : a.fn,
      across: a.money === "transaction" ? "first_currency" : "all_parts",
      // A plain number's empty sum reads `0`; money's reads no value, so it sorts as one.
      emptySum: a.measure === "number" ? "zero" : "null",
      scale: a.fn === "avg" ? a.scale + 2 : a.scale,
      direction: s.direction,
    });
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
      ...(order.length > 0 ? { order } : {}),
      // The store declines when it cannot order a list page by the field — a ciphertext column —
      // so a detail report never shows rows in an order the list silently dropped (ADR-0598).
      ...(listSort !== null ? { orderableFields: listSort.map((s) => s.field) } : {}),
    },
    listSort,
    measureOf,
    keyRead,
  };
}

function groupSpec(
  g: PlannedGroup,
): { readonly spec: AggregateGroupSpec; readonly read: KeyRead } | null {
  const timeBucket = g.bucket === "hour" || g.bucket === "minute";
  if (g.kind === "date")
    return timeBucket
      ? null
      : { spec: { field: g.field, kind: "date", bucket: g.bucket }, read: "text" };
  if (g.kind === "datetime") {
    return g.bucket === null || timeBucket
      ? null
      : { spec: { field: g.field, kind: "datetime", bucket: g.bucket }, read: "text" };
  }
  // A time of day, as it is or cut to its hour or minute, in the wire's canonical spelling (ADR-0598).
  if (g.kind === "time") {
    return g.bucket === null || timeBucket
      ? { spec: { field: g.field, kind: "time", bucket: g.bucket }, read: "text" }
      : null;
  }
  if (g.bucket !== null) return null;
  if (g.kind === "integer")
    return { spec: { field: g.field, kind: "text", bucket: null }, read: "number" };
  if (g.kind === "boolean")
    return { spec: { field: g.field, kind: "text", bucket: null }, read: "boolean" };
  if (TEXT_KEY_KINDS.has(g.kind))
    return { spec: { field: g.field, kind: "text", bucket: null }, read: "text" };
  // Anything not named above: the record path reads it.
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
function accsOf(
  plan: ReportPlan,
  pushed: PushdownPlan,
  group: EntityAggregateGroup,
): {
  readonly accs: Map<string, ReportAcc>;
  readonly unreadable: number;
  readonly records: number;
} {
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
      const units = (t: string | null): bigint | null =>
        t === null ? null : scaledUnits(t, a.scale);
      const sum = units(m.sum);
      if (sum === null) continue;
      mergeAccBucket(acc, bucketKey, { sum, min: units(m.min), max: units(m.max), n: m.n });
    }
  }
  return { accs, unreadable, records };
}

/**
 * The finished totals of one group of an aggregate result — or of no group, for a window or a bucket
 * that held no record — computed exactly as a report of totals finishes them (ADR-0620).
 */
export function totalsOfGroup(
  plan: ReportPlan,
  pushed: PushdownPlan,
  group: EntityAggregateGroup | undefined,
): Readonly<Record<string, AggregateValue>> {
  if (group === undefined) {
    return finishTotalsReport(plan, new Map(plan.aggregates.map((x) => [x.key, newAcc()])), 0, 0)
      .totals;
  }
  const a = accsOf(plan, pushed, group);
  return finishTotalsReport(plan, a.accs, a.unreadable, a.records).totals;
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
  snapshot = false,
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
      ? finishTotalsReport(
          plan,
          groups[0]?.accs ?? new Map(plan.aggregates.map((x) => [x.key, newAcc()])),
          unreadable,
          records,
        )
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
      // One statement is one snapshot; a cut that needed the totals separately is two.
      snapshot: snapshot || totals === null,
    },
  };
}

/**
 * A detail report from its totals, computed by the database over every matching record, and the
 * rows the entity's own list returned in the list's order and cut at the report's limit (ADR-0598).
 * `totals` is the same query with no groups; an empty result is no matching record.
 */
export function detailFromAggregate(
  plan: ReportPlan,
  pushed: PushdownPlan,
  totals: EntityAggregateResult,
  rows: readonly Readonly<Record<string, unknown>>[],
  snapshot = false,
): PushedReport {
  const whole = totals.groups[0];
  const folded = whole === undefined ? null : accsOf(plan, pushed, whole);
  const accs = folded?.accs ?? new Map(plan.aggregates.map((x) => [x.key, newAcc()]));
  const records = folded?.records ?? 0;
  return {
    computed: finishDetailReport(plan, rows, accs, folded?.unreadable ?? 0, records),
    recordsRead: records,
    aggregation: {
      path: "database",
      groupsRead: 0,
      groupCount: 0,
      groupCeiling: pushed.query.groupCeiling,
      groupsComplete: true,
      snapshot,
    },
  };
}
