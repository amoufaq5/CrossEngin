import {
  AggregateDeclined,
  type AggregateDeclineReason,
  type AggregateOrderSpec,
  type AggregateMeasureResult,
  type EntityAggregateGroup,
  type EntityAggregatePart,
  type EntityAggregateQuery,
  type EntityAggregateResult,
} from "@crossengin/operate-runtime";
import type { PgConnection } from "@crossengin/kernel-pg";

import {
  buildListSql,
  MAX_SQL_NUMERIC_TEXT_LENGTH,
  refusableSurfaces,
  SQL_NUMERIC_TEXT_PATTERN,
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
  /**
   * A time of day as its canonical wire text — `HH:mm:ss`, a fraction with trailing zeros stripped
   * when one is present, Postgres's own `TIME` output (ADR-0334) — NULL where the stored value is
   * no time of day (ADR-0598).
   */
  timeText(field: string): ColumnExpr;
}

/**
 * The canonical calendar-date text of a text expression, or NULL (ADR-0598): `YYYY-MM-DD` naming a
 * real day, which is the only spelling `toDateWire` accepts. Before this the document store read a
 * date's text as it was stored, so a stored word was a group of its own and the earliest of a
 * column, where the record path — reading through the store's date decorator — counts it as a value
 * it cannot read. The calendar check is nested for `guardedTimestamptzCast`'s reason: the integer
 * casts would raise on a text the pattern is there to exclude, and only `CASE` guarantees order.
 * Year `0000` reads as no date, because `make_date` refuses it.
 */
export function guardedDateText(expr: string): string {
  const t = `btrim(${expr})`;
  const y = `substring(${t}, 1, 4)::int`;
  const m = `substring(${t}, 6, 2)::int`;
  const d = `substring(${t}, 9, 2)::int`;
  return (
    `CASE WHEN ${t} ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' AND substring(${t}, 1, 4) <> '0000'` +
    ` THEN CASE WHEN EXTRACT(MONTH FROM make_date(${y}, ${m}, 1) + (${d} - 1)) = ${m} THEN ${t} END END`
  );
}

/**
 * What `toTimeWire` accepts, as a pattern Postgres can test before a cast that would otherwise
 * raise: an hour of one or two digits up to 23, two-digit minutes and optional two-digit seconds,
 * and a fraction of any length.
 *
 * The fraction was held to six digits here until ADR-0633, so a longer one read as no time on the
 * database path while the record path kept its string — two answers to one row. It is unbounded
 * now and {@link guardedTimeText} truncates it to six before the cast, which is exactly what
 * `toTimeWire` does to the same value: both paths read a seven-digit stored fraction as its first
 * six digits. Truncating before the cast matters because `::time` itself **rounds** a seventh digit.
 */
export const SQL_TIME_TEXT_PATTERN = "^([01]?[0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9](\\.[0-9]+)?)?$";

/** Drops every fraction digit past the sixth, the `TIME` type's precision (`TIME_WIRE_FRACTION_DIGITS`). */
const SQL_TIME_FRACTION_TRUNCATE = "(\\.[0-9]{6})[0-9]+$";

/**
 * The canonical time-of-day text of a text expression, or NULL. `::time::text` is Postgres's `TIME`
 * output, which is the wire spelling `toTimeWire` produces (a fraction with its trailing zeros
 * stripped); the pattern guards the cast so a stored word reads as no time rather than raising, and
 * the `regexp_replace` truncates a fraction past six digits so the cast never rounds it.
 */
export function guardedTimeText(expr: string): string {
  const t = `btrim(${expr})`;
  return (
    `CASE WHEN ${t} ~ '${SQL_TIME_TEXT_PATTERN}'` +
    ` THEN (regexp_replace(${t}, '${SQL_TIME_FRACTION_TRUNCATE}', '\\1'))::time::text END`
  );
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
/** How much of `HH:mm:ss…` a time-of-day bucket keeps. */
const TIME_BUCKET_LENGTH = { hour: 2, minute: 5 } as const;

/**
 * A group key's order expressions (ADR-0598): a numeral by its value, then everything by byte
 * order. The record path compares two keys as numbers when both read as decimals and as text
 * otherwise; this is the same order wherever a column's keys are all numerals or none are, which is
 * every key a typed column or a date bucket produces. A mixed column is ordered numerals first.
 */
function keyOrder(key: string, direction: "asc" | "desc"): string[] {
  const dir = direction === "asc" ? "ASC" : "DESC";
  return keyOrderExprs(key).map((e) => `${e} ${dir}`);
}

/**
 * The two expressions a key is ordered by, without a direction: its value when it reads as a
 * numeral (NULL otherwise, and for no key), then its bytes. One definition, so the `ORDER BY` and the
 * keyset predicate that pages it (ADR-0662) cannot order a key two ways.
 */
function keyOrderExprs(key: string): readonly [string, string] {
  return [
    `(CASE WHEN ${key} ~ '^-?[0-9]' AND length(${key}) <= ${MAX_SQL_NUMERIC_TEXT_LENGTH.toString()} AND ${key} ~ '${SQL_NUMERIC_TEXT_PATTERN}' THEN (${key})::numeric END)`,
    `${key} COLLATE "C"`,
  ];
}

/**
 * True on a row whose group comes strictly after the cursor `after` (ADR-0662), in exactly the order
 * the statement's `ORDER BY` uses: the query's key terms, then every key ascending. Each key is
 * compared by {@link keyOrderExprs}, with Postgres's default null placement — last ascending, first
 * descending — spelled out, because a row-value comparison (`(a, b) > (x, y)`) answers NULL whenever
 * either side holds one and a group with no key is an ordinary group here.
 *
 * Each key is compared once, at its first place in the order: once a key is known equal to the
 * cursor's, a later term over the same key is equal too and decides nothing. The cursor is bound,
 * never written into the statement, and its numeral reading is the same `CASE` over the parameter.
 */
function keysetAfter(
  order: readonly AggregateOrderSpec[],
  keys: readonly string[],
  after: readonly (string | null)[],
  params: unknown[],
): string {
  const seen = new Set<number>();
  const terms: { group: number; direction: "asc" | "desc" }[] = [];
  for (const t of order) {
    if (t.by !== "key") {
      throw new Error(
        `aggregate keyset: an order by ${t.by} cannot be paged by key, because a group's place in it is not fixed by its keys`,
      );
    }
    if (keys[t.group] === undefined) {
      throw new Error(
        `aggregate order names group ${t.group.toString()}, which the query does not group by`,
      );
    }
    if (!seen.has(t.group)) {
      seen.add(t.group);
      terms.push({ group: t.group, direction: t.direction });
    }
  }
  keys.forEach((_, i) => {
    if (!seen.has(i)) {
      seen.add(i);
      terms.push({ group: i, direction: "asc" });
    }
  });
  const parts: { row: string; cursor: string; direction: "asc" | "desc" }[] = [];
  for (const t of terms) {
    const value = after[t.group] ?? null;
    const bound = `$${(params.push(value), params.length).toString()}::text`;
    const rowExprs = keyOrderExprs(keys[t.group]!);
    const cursorExprs = keyOrderExprs(bound);
    parts.push({ row: rowExprs[0], cursor: cursorExprs[0], direction: t.direction });
    parts.push({ row: rowExprs[1], cursor: cursorExprs[1], direction: t.direction });
  }
  const comesAfter = (row: string, cursor: string, direction: "asc" | "desc"): string => {
    const a = `(${row})`;
    const b = `(${cursor})`;
    return direction === "asc"
      ? `(${b} IS NOT NULL AND (${a} > ${b} OR ${a} IS NULL))`
      : `(${a} IS NOT NULL AND (${b} IS NULL OR ${a} < ${b}))`;
  };
  const disjuncts = parts.map((p, i) =>
    [
      ...parts.slice(0, i).map((q) => `(${q.row}) IS NOT DISTINCT FROM (${q.cursor})`),
      comesAfter(p.row, p.cursor, p.direction),
    ].join(" AND "),
  );
  return `(${disjuncts.map((d) => `(${d})`).join(" OR ")})`;
}

/** The order expressions of one term, over the `parts` rows of one group. */
function orderTerm(
  term: AggregateOrderSpec,
  keys: readonly string[],
  measureKinds: readonly string[],
): string[] {
  const dir = term.direction === "asc" ? "ASC" : "DESC";
  if (term.by === "key") {
    const key = keys[term.group];
    if (key === undefined)
      throw new Error(
        `aggregate order names group ${term.group.toString()}, which the query does not group by`,
      );
    return keyOrder(key, term.direction);
  }
  if (term.by === "count") return [`sum(n) ${dir}`];
  const kind = measureKinds[term.measure];
  if (kind === undefined)
    throw new Error(
      `aggregate order names measure ${term.measure.toString()}, which the query does not take`,
    );
  if (!Number.isInteger(term.scale) || term.scale < 0 || term.scale > 1000) {
    throw new Error(
      `aggregate order: scale ${term.scale.toString()} is not one a numeric can round to`,
    );
  }
  const p = `m${term.measure.toString()}`;
  if (kind !== "number") {
    // The earliest or latest of a date or an instant, compared as the fixed-width text it is.
    if (term.fn !== "min" && term.fn !== "max")
      throw new Error(`aggregate order: ${term.fn} is not taken over a ${kind}`);
    return [`${term.fn}(${p}_${term.fn} COLLATE "C") ${dir}`];
  }
  const scale = term.scale.toString();
  if (term.across === "all_parts") {
    const contributing = `FILTER (WHERE ${p}_n > 0)`;
    const figure =
      term.fn === "sum"
        ? term.emptySum === "zero"
          ? `coalesce(sum(${p}_sum::numeric) ${contributing}, 0)`
          : `sum(${p}_sum::numeric) ${contributing}`
        : term.fn === "min"
          ? `min(${p}_min::numeric)`
          : term.fn === "max"
            ? `max(${p}_max::numeric)`
            : `round(sum(${p}_sum::numeric) ${contributing} / nullif(sum(${p}_n), 0), ${scale})`;
    return [`${figure} ${dir}`];
  }
  // Transaction money: the record path orders a group by its lowest currency code that carries a
  // figure, then by that currency's figure. A part with no currency is no currency's money.
  const has = `FILTER (WHERE cur IS NOT NULL AND cur <> '' AND ${p}_n > 0)`;
  const perPart =
    term.fn === "sum"
      ? `${p}_sum::numeric`
      : term.fn === "min"
        ? `${p}_min::numeric`
        : term.fn === "max"
          ? `${p}_max::numeric`
          : `round(${p}_sum::numeric / ${p}_n, ${scale})`;
  return [
    `min(cur COLLATE "C") ${has} ${dir}`,
    `(array_agg(${perPart} ORDER BY cur COLLATE "C") ${has})[1] ${dir}`,
  ];
}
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
  if (refusable.length > 0)
    throw new AggregateDeclined("filter_not_expressible", refusable[0]!.field);
  // Asked of the list's own adapter, so "can a page be ordered by this" has one answer (ADR-0598).
  for (const field of query.orderableFields ?? []) {
    if (field === "id") continue;
    const expr = list.columnExpr(field);
    if (expr.kind === "unavailable") throw new AggregateDeclined(DECLINE_FOR[expr.reason], field);
  }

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
      if (g.bucket === "hour" || g.bucket === "minute") {
        throw new Error(`aggregate group ${g.field}: a calendar date is not cut by ${g.bucket}`);
      }
      key =
        g.bucket === null
          ? dt
          : `CASE WHEN ${dt} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' THEN substr(${dt}, 1, ${BUCKET_LENGTH[g.bucket].toString()}) END`;
    } else if (g.kind === "time") {
      const tt = need(fields.timeText(g.field), g.field);
      if (g.bucket !== null && g.bucket !== "hour" && g.bucket !== "minute") {
        throw new Error(`aggregate group ${g.field}: a time of day is not cut by ${g.bucket}`);
      }
      key = g.bucket === null ? tt : `substr(${tt}, 1, ${TIME_BUCKET_LENGTH[g.bucket].toString()})`;
    } else {
      // An instant is only ever grouped through a bucket, cut in UTC — where the wire form is.
      const at = need(fields.instant(g.field), g.field);
      if (g.bucket === "hour" || g.bucket === "minute") {
        throw new Error(`aggregate group ${g.field}: an instant is not cut by ${g.bucket}`);
      }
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
  const currency =
    query.currencyField === null
      ? "NULL::text"
      : need(fields.text(query.currencyField), query.currencyField);
  srcCols.push(`${currency} AS cur`);

  const measureCols: string[] = [];
  const measureJson: string[] = [];
  query.measures.forEach((m, i) => {
    const p = `m${i.toString()}`;
    srcCols.push(`${need(fields.present(m.field), m.field)} AS ${p}p`);
    if (m.kind === "number") {
      const num = need(fields.numeric(m.field), m.field);
      if (!Number.isInteger(m.scale) || m.scale < 0 || m.scale > 1000) {
        throw new Error(
          `aggregate measure ${m.field}: scale ${m.scale.toString()} is not one a numeric can round to`,
        );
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
        // A present value that is no calendar date, counted as the record path counts it (ADR-0598).
        `count(*) FILTER (WHERE ${p}p AND ${p}v IS NULL) AS ${p}_u`,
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
  // The order the ceiling cuts in: the query's terms, then every key ascending as the tie-break, so
  // the order is total and a cut is the same on every run (ADR-0598).
  const measureKinds = query.measures.map((m) => m.kind);
  const orderBy = [
    ...(query.order ?? []).flatMap((t) => orderTerm(t, keys, measureKinds)),
    ...keys.flatMap((k) => keyOrder(k, "asc")),
  ];
  // A page past the first (ADR-0662): only the rows whose group comes after the cursor are grouped,
  // so a later page does less work than the first rather than the same work and a larger discard. A
  // group is defined by its keys, so a row filter keeps or drops whole groups and every figure of a
  // group it keeps is the figure the unpaged statement would have given. Refused rather than coerced,
  // because a cursor that does not fit the query is a caller's bug and a coerced one reads the wrong
  // page.
  let keyset = "";
  if (query.groupAfter !== undefined) {
    const after = query.groupAfter;
    if (keys.length === 0) {
      throw new Error("aggregate keyset: a query with no groups has one row and no page after it");
    }
    if (
      after.length !== keys.length ||
      !after.every((v) => v === null || typeof v === "string")
    ) {
      throw new Error(
        `aggregate keyset: the cursor must hold one key (text or null) for each of the ${keys.length.toString()} groups`,
      );
    }
    keyset = ` WHERE ${keysetAfter(query.order ?? [], keys, after, params)}`;
  }
  const sql =
    `WITH src AS MATERIALIZED (SELECT ${srcCols.join(", ")} FROM ${from} WHERE ${listed.where}), ` +
    `parts AS (SELECT ${partSelect.join(", ")} FROM src${keyset} GROUP BY ${[...keys, "cur"].join(", ")}) ` +
    `SELECT ${outerKeys}jsonb_agg(${part} ORDER BY cur) AS parts, count(*) OVER () AS group_count FROM parts` +
    (keys.length > 0 ? ` GROUP BY ${keys.join(", ")} ORDER BY ${orderBy.join(", ")}` : "") +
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
        return {
          sum: text(cell[0]),
          min: text(cell[1]),
          max: text(cell[2]),
          n: count(cell[3]),
          unreadable: count(cell[4]),
        };
      });
      const bs = Array.isArray(p.b) ? (p.b as unknown[]) : [];
      parts.push({
        currency: text(p.c),
        count: n,
        measures,
        bucketUnreadable: query.groups.map((_, i) => count(bs[i])),
      });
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
