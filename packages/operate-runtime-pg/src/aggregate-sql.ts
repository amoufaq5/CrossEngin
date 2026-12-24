import {
  AggregateDeclined,
  type AggregateDeclineReason,
  type AggregateMeasureResult,
  type EntityAggregateGroup,
  type EntityAggregatePart,
  type EntityAggregateQuery,
  type EntityAggregateResult,
} from "@crossengin/operate-runtime";
import type { PgConnection } from "@crossengin/kernel-pg";

import {
  buildListSql,
  refusableSurfaces,
  type ColumnExpr,
  type ColumnUnavailableReason,
  type ListSqlAdapter,
} from "./list-sql.js";

/**
 * The SQL for one `EntityAggregateQuery` (ADR-0591), shared by both Postgres entity stores.
 *
 * The WHERE clause is `buildListSql`'s, built from the same filters with the same adapter the list
 * page uses, so a filter means one thing through either door and a filter the store cannot express
 * is refused here as it is there — never dropped, which would total rows the reader asked to
 * exclude (ADR-0359). What differs per store is only how a field is read, which is
 * {@link AggregateFieldSqlAdapter}'s whole job.
 *
 * The statement is one `SELECT` over one snapshot: every per-row expression evaluated once (`src`),
 * a `GROUP BY` of the group keys and the currency, then an outer one that folds each group's currency parts into a JSON array, so the
 * group ceiling (`LIMIT`) and the group count (`count(*) OVER ()`) count **groups** and not
 * group-by-currency rows. Every figure leaves Postgres as `numeric` text.
 */

/** How one store reads a field for aggregation. Each answer is an expression or why there is none. */
export interface AggregateFieldSqlAdapter {
  /** True on a row that holds a value for the field: not NULL and not the empty string. */
  present(field: string): ColumnExpr;
  /** The field's value as the text the serving contract hands a client. */
  text(field: string): ColumnExpr;
  /** A calendar date as `YYYY-MM-DD` text, whatever the session's `DateStyle`. */
  dateText(field: string): ColumnExpr;
  /** An instant as `timestamptz`, NULL where the stored value is no instant. */
  instant(field: string): ColumnExpr;
  /** A number as `numeric`, NULL where the stored value is no numeral. */
  numeric(field: string): ColumnExpr;
}

const DECLINE_FOR: { readonly [K in ColumnUnavailableReason]: AggregateDeclineReason } = {
  encrypted_at_rest: "encrypted_at_rest",
  not_a_column: "not_a_column",
  unsafe_field_name: "unsafe_field_name",
};

function need(expr: ColumnExpr, field: string): string {
  if (expr.kind === "unavailable") throw new AggregateDeclined(DECLINE_FOR[expr.reason], field);
  return expr.sql;
}

const BUCKET_LENGTH = { day: 10, month: 7, year: 4 } as const;
const BUCKET_FORMAT = { day: "YYYY-MM-DD", month: "YYYY-MM", year: "YYYY" } as const;
/** `Date.prototype.toISOString`'s spelling, which is the wire form of an instant (ADR-0334). */
const ISO_INSTANT_FORMAT = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

export interface AggregateSql {
  readonly sql: string;
  readonly params: unknown[];
}

/**
 * Builds the statement. `params` already holds whatever `baseWhere` binds (the tenant, the entity).
 * Throws {@link AggregateDeclined} when a field, or a filter, cannot be expressed on this store.
 */
export function buildAggregateSql(
  query: EntityAggregateQuery,
  list: ListSqlAdapter,
  fields: AggregateFieldSqlAdapter,
  from: string,
  baseWhere: readonly string[],
  params: unknown[],
): AggregateSql {
  const listed = buildListSql(
    {
      limit: 1,
      cursor: null,
      sort: [],
      filters: query.filters,
      ...(query.valueTypes !== undefined ? { valueTypes: query.valueTypes } : {}),
    },
    list,
    baseWhere,
    params,
  );
  const refusable = refusableSurfaces(listed.unserveable);
  if (refusable.length > 0) throw new AggregateDeclined("filter_not_expressible", refusable[0]!.field);

  // Every per-row expression is evaluated once, in `src`, and the aggregates read its columns: the
  // JSONB store's guarded casts are three regular expressions and a date check per value, and
  // repeating one per figure (a sum, a minimum, a maximum, a count) multiplied the statement's cost.
  // `MATERIALIZED` is what makes "once" true: a CTE referenced once is otherwise inlined, and the
  // planner then evaluates each column expression again in every aggregate that reads it. Measured on
  // 6,000 JSONB invoices, 300-360 ms inlined against 95-150 ms materialized, under one load.
  const srcCols: string[] = [];
  const keys: string[] = [];
  const bucketCounts: string[] = [];
  query.groups.forEach((g, i) => {
    const k = `g${i.toString()}`;
    let key: string;
    if (g.kind === "text") {
      key = need(fields.text(g.field), g.field);
    } else if (g.kind === "date") {
      const dt = need(fields.dateText(g.field), g.field);
      key =
        g.bucket === null
          ? dt
          : `CASE WHEN ${dt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN substr(${dt}, 1, ${BUCKET_LENGTH[g.bucket].toString()}) END`;
    } else {
      // An instant is only ever grouped through a bucket, cut in UTC — where the wire form is.
      const at = need(fields.instant(g.field), g.field);
      key = `to_char((${at}) AT TIME ZONE 'UTC', '${BUCKET_FORMAT[g.bucket ?? "day"]}')`;
    }
    srcCols.push(`${key} AS ${k}`);
    keys.push(k);
    if (g.kind !== "text" && g.bucket !== null) {
      srcCols.push(`${need(fields.present(g.field), g.field)} AS ${k}p`);
      bucketCounts.push(`count(*) FILTER (WHERE ${k}p AND ${k} IS NULL)`);
    } else {
      bucketCounts.push("0");
    }
  });
  const currency = query.currencyField === null ? "NULL::text" : need(fields.text(query.currencyField), query.currencyField);
  srcCols.push(`${currency} AS cur`);

  const measureCols: string[] = [];
  const measureJson: string[] = [];
  query.measures.forEach((m, i) => {
    const p = `m${i.toString()}`;
    srcCols.push(`${need(fields.present(m.field), m.field)} AS ${p}p`);
    if (m.kind === "number") {
      const num = need(fields.numeric(m.field), m.field);
      if (!Number.isInteger(m.scale) || m.scale < 0 || m.scale > 1000) {
        throw new Error(`aggregate measure ${m.field}: scale ${m.scale.toString()} is not one a numeric can round to`);
      }
      // Rounded per value, half away from zero, before summing: exactly what the record-by-record
      // path does with `quantizeDecimal`, so the two cannot differ by a rounding.
      srcCols.push(`round((${num}), ${m.scale.toString()}) AS ${p}v`);
      measureCols.push(
        `sum(${p}v)::text AS ${p}_sum`,
        `min(${p}v)::text AS ${p}_min`,
        `max(${p}v)::text AS ${p}_max`,
        `count(${p}v) AS ${p}_n`,
        `count(*) FILTER (WHERE ${p}p AND ${p}v IS NULL) AS ${p}_u`,
      );
    } else if (m.kind === "date") {
      const dt = need(fields.dateText(m.field), m.field);
      srcCols.push(`CASE WHEN ${need(fields.present(m.field), m.field)} THEN ${dt} END AS ${p}v`);
      // Byte order, which is chronological order for the fixed-width `YYYY-MM-DD` spelling.
      measureCols.push(
        `NULL::text AS ${p}_sum`,
        `min(${p}v COLLATE "C") AS ${p}_min`,
        `max(${p}v COLLATE "C") AS ${p}_max`,
        `count(${p}v) AS ${p}_n`,
        `0::bigint AS ${p}_u`,
      );
    } else {
      srcCols.push(`${need(fields.instant(m.field), m.field)} AS ${p}v`);
      measureCols.push(
        `NULL::text AS ${p}_sum`,
        `to_char(min(${p}v) AT TIME ZONE 'UTC', ${ISO_INSTANT_FORMAT}) AS ${p}_min`,
        `to_char(max(${p}v) AT TIME ZONE 'UTC', ${ISO_INSTANT_FORMAT}) AS ${p}_max`,
        `count(${p}v) AS ${p}_n`,
        `count(*) FILTER (WHERE ${p}p AND ${p}v IS NULL) AS ${p}_u`,
      );
    }
    measureJson.push(`jsonb_build_array(${p}_sum, ${p}_min, ${p}_max, ${p}_n, ${p}_u)`);
  });

  const partSelect = [
    ...keys,
    "cur",
    "count(*) AS n",
    ...measureCols,
    ...bucketCounts.map((b, i) => `${b} AS b${i.toString()}`),
  ];
  const part =
    `jsonb_build_object('c', cur, 'n', n, ` +
    `'m', jsonb_build_array(${measureJson.join(", ")}), ` +
    `'b', jsonb_build_array(${bucketCounts.map((_, i) => `b${i.toString()}`).join(", ")}))`;
  const ceiling = `$${(params.push(query.groupCeiling), params.length).toString()}`;
  const outerKeys = keys.length > 0 ? `${keys.join(", ")}, ` : "";
  const sql =
    `WITH src AS MATERIALIZED (SELECT ${srcCols.join(", ")} FROM ${from} WHERE ${listed.where}), ` +
    `parts AS (SELECT ${partSelect.join(", ")} FROM src GROUP BY ${[...keys, "cur"].join(", ")}) ` +
    `SELECT ${outerKeys}jsonb_agg(${part} ORDER BY cur) AS parts, count(*) OVER () AS group_count FROM parts` +
    (keys.length > 0 ? ` GROUP BY ${keys.join(", ")} ORDER BY ${keys.join(", ")}` : "") +
    ` LIMIT ${ceiling}`;
  return { sql, params };
}

type JsonCell = string | number | null;

function count(v: unknown): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  return 0;
}

function text(v: unknown): string | null {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : null;
}

/** The rows `buildAggregateSql`'s statement returned, in the contract's shape. */
export function readAggregateRows(
  query: EntityAggregateQuery,
  rows: readonly Readonly<Record<string, unknown>>[],
): EntityAggregateResult {
  const groups: EntityAggregateGroup[] = [];
  let groupCount = 0;
  for (const row of rows) {
    groupCount = count(row["group_count"]);
    const keys = query.groups.map((_, i) => text(row[`g${i.toString()}`]));
    const rawParts = Array.isArray(row["parts"]) ? (row["parts"] as unknown[]) : [];
    const parts: EntityAggregatePart[] = [];
    for (const raw of rawParts) {
      const p = raw as { c?: unknown; n?: unknown; m?: unknown; b?: unknown };
      const n = count(p.n);
      if (n === 0) continue;
      const ms = Array.isArray(p.m) ? (p.m as JsonCell[][]) : [];
      const measures: AggregateMeasureResult[] = query.measures.map((_, i) => {
        const cell = ms[i] ?? [];
        return { sum: text(cell[0]), min: text(cell[1]), max: text(cell[2]), n: count(cell[3]), unreadable: count(cell[4]) };
      });
      const bs = Array.isArray(p.b) ? (p.b as unknown[]) : [];
      parts.push({ currency: text(p.c), count: n, measures, bucketUnreadable: query.groups.map((_, i) => count(bs[i])) });
    }
    // Without groups the one row is the whole set, and a set with no rows is no group at all.
    if (query.groups.length === 0 && parts.length === 0) continue;
    groups.push({ keys, parts });
  }
  return { groups, groupCount: query.groups.length === 0 ? groups.length : groupCount };
}

/** Runs the statement on a connection the caller has already put under the tenant's context. */
export async function runAggregateSql(
  tx: PgConnection,
  query: EntityAggregateQuery,
  built: AggregateSql,
): Promise<EntityAggregateResult> {
  const res = await tx.query<Record<string, unknown>>(built.sql, built.params);
  return readAggregateRows(query, res.rows);
}
