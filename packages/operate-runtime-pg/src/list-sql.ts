import {
  decodeKeyset,
  type KeysetCursor,
  type ListFilter,
  type ListQuery,
  type ListSort,
  type ListValueType,
} from "@crossengin/operate-runtime";

import { isDatetimeComparable } from "./temporal-sql.js";

/**
 * Adapts a field name to the SQL needed to read + compare it, so one query
 * builder serves both the JSONB store (`document ->> 'field'`, guarded numeric casts) and the
 * column store (`"col"`, typed compares + casts). `columnExpr` returns
 * `null` to drop a field (unknown / unsupported, e.g. an encrypted column).
 */
/**
 * Why a store cannot express a field as SQL.
 *
 * It exists because the answer used to be `null` and `null` had **two** meanings on one store and a
 * third on the other, all of which were handled identically: the predicate was dropped and the
 * response carried every row under a 200. A reason makes the three separable, and `COLUMN_STORE`'s
 * member is the one that is live.
 */
export const COLUMN_UNAVAILABLE_REASONS = [
  /** The column is pgcrypto ciphertext at rest, so no comparison can be pushed into SQL. */
  "encrypted_at_rest",
  /** The entity has no such field, so there is no column and no JSON key to compare. */
  "not_a_column",
  /** The name cannot be interpolated into a JSON path safely. */
  "unsafe_field_name",
] as const;
export type ColumnUnavailableReason = (typeof COLUMN_UNAVAILABLE_REASONS)[number];

/** A field resolved to SQL, or the reason it could not be. */
export type ColumnExpr =
  | { readonly kind: "sql"; readonly sql: string }
  | { readonly kind: "unavailable"; readonly reason: ColumnUnavailableReason };

export function sqlColumn(sql: string): ColumnExpr {
  return { kind: "sql", sql };
}

export function columnUnavailable(reason: ColumnUnavailableReason): ColumnExpr {
  return { kind: "unavailable", reason };
}

/** A surface of the query this store could not express, and which field made it so. */
export interface UnserveableListSurface {
  readonly surface: "filter" | "sort" | "search";
  readonly field: string;
  readonly reason: ColumnUnavailableReason;
}

/**
 * Whether dropping each surface is a **refusal** or a reported degradation, as a total map so a
 * fourth surface is a compile error rather than inheriting whichever answer a condition gave it.
 *
 * One rule decides all three, and it is the rule this whole increment turns on: **a surface whose
 * drop changes WHICH rows come back is refused; one whose drop changes only their ORDER is
 * reported.** A dropped filter puts rows in the page that are not answers to the caller's question.
 * A dropped sort returns exactly the right rows under the remaining keys and the id tiebreaker:
 * correct data in an order the caller did not choose, which they can see by looking at it.
 *
 * `search` is `true` and that is not an exception to the rule — `buildListSql` only records a
 * search surface when the OR group collapsed **entirely**, which matches every row. A *partial*
 * collapse narrows, so it is recorded nowhere here and named per pair by the boot survey instead.
 *
 * The same split is made one layer up for the same reason: `parseListQuery` refuses a filter on a
 * non-filterable field and leaves an unsortable `?sort` falling back to the view's default. Two
 * layers, two mechanisms, one rule.
 */
export const UNSERVEABLE_SURFACE_REFUSES: Readonly<
  Record<UnserveableListSurface["surface"], boolean>
> = {
  filter: true,
  search: true,
  sort: false,
};

/** The subset of `unserveable` a store must refuse rather than serve degraded. */
export function refusableSurfaces(
  unserveable: readonly UnserveableListSurface[],
): readonly UnserveableListSurface[] {
  return unserveable.filter((u) => UNSERVEABLE_SURFACE_REFUSES[u.surface]);
}

/**
 * Blanks the cursor components of sort keys whose ORDER BY this store had to drop (ADR-0376).
 *
 * A cursor may carry a position the ordering actually describes, and nothing else. A dropped key
 * contributes no clause to `seekPredicate` — which builds from `usable` alone and pushes the id
 * tiebreaker unconditionally — so its component is read by nothing and rendering the record's value
 * into it is pure disclosure. On the column store the dropped keys are exactly the
 * `encryptAtRest` ones, so the value in question is decrypted PHI, in a token handed to a caller
 * whose response body the gateway redacted on their own grants.
 *
 * **Nulled in place and never removed**, which is the one thing to get right here: `seekPredicate`
 * indexes `cursor.k` by the key's **declared** position, and that indexing is ADR-0359's own fix
 * for the `?sort=mrn,family_name` mis-comparison — shifting the array re-opens it. `null` is also
 * already a legal component (`keysetOf` renders a missing value that way), so no format moves.
 *
 * Applied by the store and not by `keysetOf`, because `keysetOf` knows neither the store nor which
 * keys it dropped — and the JSONB store drops none, since `document ->> '<field>'` expresses every
 * field, so doing this in the shared helper would blank nothing there and be wrong if it did.
 */
export function nullDroppedSortComponents(
  cursor: KeysetCursor,
  sort: readonly ListSort[],
  unserveable: readonly UnserveableListSurface[],
): KeysetCursor {
  const dropped = new Set(unserveable.filter((u) => u.surface === "sort").map((u) => u.field));
  if (dropped.size === 0) return cursor;
  return {
    k: cursor.k.map((component, i) => {
      const field = sort[i]?.field;
      return field !== undefined && dropped.has(field) ? null : component;
    }),
    id: cursor.id,
  };
}

export interface ListSqlAdapter {
  /**
   * SQL expression yielding the field's value, or the reason this store cannot express it.
   *
   * It used to answer `string | null` with the doc comment *"or null to skip it"*, and skipping is
   * precisely what made it dangerous: `buildListSql` dropped the predicate and nothing recorded
   * that it had, so a filter the caller asked for silently became no filter and the page came back
   * holding the rows they asked to exclude.
   */
  columnExpr(field: string): ColumnExpr;
  /** Cast suffix for a bound comparison value (e.g. `"::numeric(12,2)"`), or `""`. */
  castSuffix(field: string): string;
  /**
   * How the field's values order and compare. Required rather than optional: a store that
   * forgot to answer would silently order its numbers as text, which is the defect this exists
   * to end, so a new adapter is a compile error until it says.
   */
  valueType(field: string): ListValueType;
  /**
   * Whether `text` is a value this key can be **bound and compared against** in SQL.
   *
   * Optional, and absent means "ask the value type" ({@link VALUE_TYPE_COMPARABLE}). A store
   * overrides it when its columns carry a type the value type does not name: a `DATE` or `TIME`
   * column's `ListValueType` is `text` — fixed-width canonical spellings order correctly as bytes,
   * which is why Lane A left them text — but `castSuffix` still appends `::DATE`, and
   * `''::DATE` **raises** (measured, as do `''::TIME`, `''::TIMESTAMPTZ` and `''::NUMERIC`). So a
   * store whose answer is "text" for *ordering* can still have to say "not that spelling" for
   * *binding*, and the two questions are genuinely different.
   *
   * Everything a store answers false for is read as the NULL tail rather than bound, which is what
   * makes a **forged** cursor a page rather than a 500: `decodeKeyset` is base64 JSON a client
   * holds, so `{"k":["DROP"],"id":"x"}` would otherwise reach `'DROP'::TIMESTAMPTZ`.
   */
  comparableValue?(field: string, text: string): boolean;
  /** SQL expression for the stable id tiebreaker column. */
  readonly idExpr: string;
  /**
   * How this store folds accents in the substring predicate -- which decides whether a trigram
   * index can serve it, and so is a property of the store rather than of the query.
   *
   * **Required** since ADR-0474 (ADR-0383 Q4), where it was optional with `searchFunctionCall`
   * as the default. The default erred toward *correct and slower*, which is the right direction for
   * a default to err, and it was still a default: a third store that forgot to declare would have
   * paid the per-row wrapper call against a table with no index to repay it — exactly the 4.2x the
   * document store measured — with nothing to say it had chosen to. Both stores now say which fold
   * they want, so the choice is visible at the one place it is made: the column store names
   * `searchFunctionCall` (its entity DDL builds trigram indexes over that call) and the document
   * store names `rawFoldCall` (it has none).
   *
   * A store declares the raw fold only when it has **no trigram index to match**, and the override's cost
   * and its return are both measured on PG 16.13 over a 200,000-row partition. The wrapper cannot
   * be inlined -- index matching requires the query to present the wrapper call that the index
   * stores, so inlining and index matching are mutually exclusive by construction -- so it costs a
   * SQL-function call per row, about 0.77 microseconds. Where the index applies that is paid back
   * many times over (a 4-field `?q=` matching nothing: **153.6 ms -> 0.2 ms**). Where no index
   * exists it is pure cost: on `meta.operate_entity_records`, which declares one btree on
   * `(tenant_id, entity)` and no GIN index of any kind, the same query goes **170.1 ms -> 715.5
   * ms**. So the document store declares `rawFoldCall`, the raw pinned form, which is itself
   * faster than the one-argument `unaccent` it replaces (42.4 ms against 58.0 ms single-field,
   * because the dictionary OID is resolved once rather than looked up by name per call).
   *
   * **Whatever gives that store an index must change this in the same increment**, because the
   * override is what makes its predicate unindexable -- and that is the one thing a reader of this
   * field has to know.
   */
  foldText(exprSql: string): string;
}

/**
 * The fold this store declared.
 *
 * One reader, so the `contains` predicate and the `?q=` OR group cannot fold differently within one
 * query -- which would make a row match through one surface and not the other.
 */
function foldOf(adapter: ListSqlAdapter): (exprSql: string) => string {
  return (sql) => adapter.foldText(sql);
}

const SQL_OP: Record<string, string> = {
  eq: "=",
  ne: "<>",
  gt: ">",
  gte: ">=",
  lt: "<",
  lte: "<=",
};

/**
 * The set of texts this module will hand to Postgres as a `numeric`.
 *
 * One string, two consumers — `new RegExp` here and a literal inside the SQL guard — because two
 * spellings of one set is exactly the shape of ADR-0332's `FEATURE_FLAG_COLUMN_NAMES` defect,
 * where a list maintained beside the thing it described drifted from it.
 *
 * It is **wider** than the canonical wire form (`-?\d+(\.\d+)?`) on purpose: it admits very nearly
 * what `parseDecimal` admits — surrounding space, a leading `+`, an exponent, a bare `.5` or `5.`
 * — because `withDecimalWireType` *serves* every one of those as a figure, and a row shown as a
 * figure must not be ordered as unknown. Rows predating ADR-0332 can hold any of them:
 * `validateBody` tests a decimal with `Number(value)`, which accepts `" 10.25 "`, `"+10.25"` and
 * `"1e5"` alike.
 *
 * The surrounding space is written **into the pattern** rather than trimmed before matching, which
 * is what lets one pattern serve both sides literally. Trimming first does not: JS `.trim()`
 * strips every Unicode space while Postgres `btrim(x)` strips only `' '`, so a tab-padded numeral
 * was admitted by one side and refused by the other — measured, and the only disagreement in a
 * 55-case cross-check. A tab is therefore *outside* the set on both sides, which is the safe
 * direction (such a row sorts in the NULL tail; it never raises) and is the narrower of the two
 * readings, so nothing rests on which whitespace `numeric_in` happens to tolerate.
 *
 * It is **narrower** than `numeric` itself, also on purpose, and each exclusion is a measured
 * refusal rather than an oversight (PostgreSQL 16.13, verified live):
 *
 * - `NaN`, `nan`, `Infinity`, `-inf` all cast fine but are not figures, and ordering a ledger by
 *   one would put it at an extreme of every page.
 * - `0x10` → 16 and `1_0` → 10 on **16**, measured — non-decimal integer literals and digit
 *   separators are a PostgreSQL 16 addition, so a server at the declared floor refuses them.
 *   Admitting a text whose *meaning* depends on the server version would make two deployments of
 *   one platform order the same rows differently, which is the disagreement this seam exists to
 *   end. (Only 16 is installed here, so the refusal on 14 is read from the feature's release
 *   rather than measured; nothing depends on it either way, because the pattern excludes both
 *   spellings on every version.)
 * - the exponent is bounded to four digits and the whole text to
 *   {@link MAX_SQL_NUMERIC_TEXT_LENGTH}, which is what makes the guard **total**: `numeric` holds
 *   at most 131072 integer and 16383 fraction digits, so `'1e-100000'::numeric` and a
 *   131073-digit numeral *raise*, and an unbounded regex would re-open the very hole the guard
 *   exists to close. 999 digits plus an exponent of 9999 reaches neither limit, and 1000
 *   characters covers Postgres's maximum declarable `NUMERIC` precision.
 */
export const SQL_NUMERIC_TEXT_PATTERN =
  "^ *[+-]?([0-9]+(\\.[0-9]*)?|\\.[0-9]+)([eE][+-]?[0-9]{1,4})? *$";

/**
 * Longest text the guard will cast. Postgres's own regex `{m,n}` bound tops out at 255, so the
 * digit count cannot be stated in the pattern and is stated as a length instead.
 */
export const MAX_SQL_NUMERIC_TEXT_LENGTH = 1000;

const SQL_NUMERIC_TEXT_RE = new RegExp(SQL_NUMERIC_TEXT_PATTERN);

/** Whether `value` is one of the texts {@link SQL_NUMERIC_TEXT_PATTERN} admits. */
export function isSqlSafeNumericText(value: string): boolean {
  return value.length <= MAX_SQL_NUMERIC_TEXT_LENGTH && SQL_NUMERIC_TEXT_RE.test(value);
}

/**
 * Which cursor components and filter literals each comparison type can be bound as — a **total**
 * map over `ListValueType`, so a fourth member is a compile error here rather than a new type
 * silently inheriting `text`'s "everything is comparable" and binding a word to a typed column.
 *
 * `text` admits everything because a text key genuinely compares any string, including `""`.
 */
export const VALUE_TYPE_COMPARABLE: {
  readonly [K in ListValueType]: (text: string) => boolean;
} = {
  text: () => true,
  numeric: isSqlSafeNumericText,
  timestamptz: isDatetimeComparable,
};

/**
 * Wraps a text-valued expression in a cast to `numeric` that **cannot raise**.
 *
 * The guard is not decoration. A JSONB document table has no column type enforcing that
 * `document ->> 'amount'` is a numeral, so one row holding `'n/a'` — written before a validation
 * rule existed, or by a path that bypassed it — makes an unguarded `ORDER BY
 * (document ->> 'amount')::numeric` raise `invalid input syntax for type numeric` for **every**
 * page of that entity, including the pages that do not contain the row, because the sort
 * evaluates the cast on every candidate before `LIMIT` applies. With the guard the blast radius is
 * one page: the malformed value sorts into the NULL tail, and `withDecimalWireType` then refuses
 * the record it is on by name (`DecimalWireError … (stored)`), which is the cost ADR-0332 took
 * deliberately. So the guard does not hide a data defect — it keeps the defect attributable to the
 * row that has it.
 *
 * `pg_input_is_valid(text, 'numeric')` would be this question asked of Postgres rather than
 * imitated, which is ADR-0330's rule and would be the right answer — but it was added in
 * **PostgreSQL 16** and `MIN_POSTGRES_MAJOR` is **14**, so a store that emitted it would simply
 * fail on a supported server. A version probe is worse than either: the store would emit
 * different SQL on different deployments, and two deployments of one platform ordering the same
 * rows differently is the disagreement this whole seam exists to end.
 */
export function guardedNumericCast(expr: string): string {
  return (
    `CASE WHEN length(${expr}) <= ${MAX_SQL_NUMERIC_TEXT_LENGTH.toString()}` +
    ` AND ${expr} ~ '${SQL_NUMERIC_TEXT_PATTERN}'` +
    ` THEN (${expr})::numeric ELSE NULL END`
  );
}

export interface ListSqlParts {
  readonly where: string;
  readonly orderBy: string;
  readonly params: unknown[];
  /**
   * Every surface of the query this store could not express. Empty in the normal case.
   *
   * It is returned rather than thrown because this module is the SQL *builder* and the status and
   * the sentence belong to the handler — but a caller that ignores it is back to the defect, so
   * both stores check it before issuing the statement. The `where` and `params` it is returned
   * beside are **not** safe to run: they are the query minus whatever could not be expressed.
   */
  readonly unserveable: readonly UnserveableListSurface[];
  /**
   * The searchable fields a `?q=` that **ran** left out because this store cannot express them, in
   * the order the query named them. Empty unless the search was partially narrowed: a search left
   * with nothing to match against is in `unserveable` instead, because that one widens.
   */
  readonly searchNarrowedBy: readonly string[];
}

/** Builds a `$n` placeholder for a value, appending it to `params`. */
function bind(params: unknown[], value: unknown): string {
  params.push(value);
  return `$${params.length.toString()}`;
}

/**
 * The SQL for one filter, or the reason this store cannot express it.
 *
 * Note which way the two outcomes point. An **unavailable column** is reported, because dropping
 * the predicate widens the answer to every row. An **uncomparable value** on an available column
 * still returns SQL — the constant `FALSE` (or `TRUE` for `ne`) — because no typed value compares
 * to a word, so `?amount[gt]=n/a` matching nothing is the right answer and not a refusal.
 */
function filterPredicate(
  filter: ListFilter,
  adapter: ListSqlAdapter,
  params: unknown[],
): { readonly sql: string } | { readonly reason: ColumnUnavailableReason } {
  const resolved = adapter.columnExpr(filter.field);
  if (resolved.kind === "unavailable") return { reason: resolved.reason };
  const expr = resolved.sql;
  const op = filter.op ?? "eq";
  const typed = adapter.valueType(filter.field) !== "text";
  if (op === "in") {
    const arr = Array.isArray(filter.value) ? filter.value : [filter.value as string];
    if (typed) {
      // Compare on the declared type, so `?amount[in]=9` matches a scale-2 field's canonical
      // `"9.00"` and `?occurred[in]=2026-01-31T19:00:00%2B09:00` matches the row stored as
      // `…T10:00:00.000Z` — which is what the in-memory store's comparator already does.
      // Uncomparable members are dropped rather than bound: `'n/a'::numeric[]` raises, and a typed
      // field holds no row equal to a word, so dropping narrows the set rather than widening it.
      const members = arr
        .map((v) => String(v))
        .filter((v) => comparableValue(adapter, filter.field, v));
      if (members.length === 0) return { sql: "FALSE" };
      return {
        sql: `${expr} = ANY(${bind(params, members)}${adapter.castSuffix(filter.field)}[])`,
      };
    }
    // membership compares as text (always valid); cast the column to text
    return { sql: `${expr}::text = ANY(${bind(params, [...arr])}::text[])` };
  }
  const value = Array.isArray(filter.value) ? (filter.value[0] ?? "") : (filter.value as string);
  if (op === "contains") {
    // Case- and accent-insensitive substring (typeahead). Both sides are folded, so "jose" matches
    // "José"; ILIKE handles case. The value is bound (never interpolated); its LIKE metacharacters
    // act as wildcards (fine for search).
    //
    // Through `searchFunctionCall` rather than `unaccent(...)` directly, and the comment this
    // replaces is why: it claimed "A plain-column pg_trgm GIN index still accelerates this", which
    // was **false**. A bare-column index cannot serve an accent-folded predicate, and
    // `entity-ddl.ts` emitted exactly that -- so the 272 trigram indexes resolved `erp-core`
    // creates were read by nothing: measured on PG 16.13, `idx_scan = 0` on every one of them after
    // running this exact shape fifteen times. On the real `employee` table at 200,000 rows a
    // one-field typeahead goes from a `Seq Scan` with `Rows Removed by Filter: 199800` at 79.7 ms
    // to a `Bitmap Index Scan` at 3.42 ms, as the table owner.
    //
    // `foldOf` and not `searchFunctionCall` directly, because a store with no trigram index to
    // match declares the raw fold instead -- see `ListSqlAdapter.foldText` for the figure that
    // forced that, and `search-function.ts` for why an IMMUTABLE declaration needs a fence.
    const fold = foldOf(adapter);
    const folded = fold(`${expr}::text`);
    const needle = fold(bind(params, value));
    return { sql: `${folded} ILIKE ('%' || ${needle} || '%')` };
  }
  if (!comparableValue(adapter, filter.field, String(value))) {
    // A constant, because no typed value compares to a word: `?amount[gt]=n/a` and
    // `?occurred[lt]=soon` match nothing, and the `ne` forms match everything. Binding it would
    // raise, which on the column store — whose `castSuffix` is the column's own SQL type — it
    // already does today: a garbage query parameter returns a 500 where it should return a page.
    // Keyed on `comparableValue` rather than on the value type, so a `DATE`/`TIME` column (whose
    // value type is `text`) is covered too — `'soon'::DATE` raises just as `'n/a'::numeric` does.
    return { sql: op === "ne" ? "TRUE" : "FALSE" };
  }
  return { sql: `${expr} ${SQL_OP[op]} ${bind(params, value)}${adapter.castSuffix(filter.field)}` };
}

/** Whether `text` can be bound and compared against this key — the adapter's say, or its type's. */
function comparableValue(adapter: ListSqlAdapter, field: string, text: string): boolean {
  return adapter.comparableValue !== undefined
    ? adapter.comparableValue(field, text)
    : VALUE_TYPE_COMPARABLE[adapter.valueType(field)](text);
}

/**
 * Whether a cursor component names the NULL tail — that the row it came from had no ordering value
 * for this key.
 *
 * Two ways a component says so, and the first is new. `keysetOf` now renders a missing, `null` or
 * `undefined` sort value as **`null`** rather than as `""`, so the cursor can finally *say* "no
 * value" for a key of any type — which is what lets `NULLS LAST` be written for a `text` key and
 * closes the hole the old comment here described as needing "a cursor format that can hold a null".
 * The second is a component the key cannot compare at all: a numeral guard's `'n/a'`, an instant
 * guard's `'not-a-date'`, or a forged `'DROP'`. Reading that as the NULL tail is exact rather than
 * approximate, because the ordering expression's guard and this test admit the same set by
 * construction — so a component is comparable iff the row it came from has a non-NULL ordering
 * value.
 */
function namesNullTail(
  adapter: ListSqlAdapter,
  field: string,
  component: string | null | undefined,
): boolean {
  if (component === null || component === undefined) return true;
  return !comparableValue(adapter, field, component);
}

/** `expr` equals the cursor component, under the key's comparison type. */
function equalToCursor(
  expr: string,
  field: string,
  component: string | null | undefined,
  adapter: ListSqlAdapter,
  params: unknown[],
): string {
  if (namesNullTail(adapter, field, component)) return `${expr} IS NULL`;
  return `${expr} = ${bind(params, component)}${adapter.castSuffix(field)}`;
}

/**
 * Whether no row can sort after this cursor component on this key — a cursor already in the NULL
 * tail, since `NULLS LAST` makes NULL the greatest value in both directions. Asked *before* any
 * parameter is bound, so skipping the disjunct cannot leave an orphan placeholder.
 */
function nothingSortsAfter(
  adapter: ListSqlAdapter,
  field: string,
  component: string | null | undefined,
): boolean {
  return namesNullTail(adapter, field, component);
}

/**
 * `expr` sorts strictly after the cursor component.
 *
 * NULL is the greatest value in both directions for **every** key now, because every key is
 * ordered `NULLS LAST`, so a non-NULL cursor is passed by every NULL row too. That disjunct is the
 * half of the agreement with `NULLS LAST` that keeps a page boundary from skipping the rows whose
 * ordering value is unknown — measured live before it was written for temporal keys: an ascending
 * walk of eight rows returned seven, dropping the one with no value, on **both** stores.
 */
function strictlyAfterCursor(
  expr: string,
  sort: ListSort,
  component: string,
  adapter: ListSqlAdapter,
  params: unknown[],
): string {
  const cmp = sort.direction === "desc" ? "<" : ">";
  const bound = `${expr} ${cmp} ${bind(params, component)}${adapter.castSuffix(sort.field)}`;
  return `(${bound} OR ${expr} IS NULL)`;
}

/**
 * Builds the WHERE seek predicate for keyset pagination: a row is "after" the
 * cursor when its `(s1, s2, …, id)` tuple is greater (per each sort direction,
 * id ascending). Expands to the standard OR-of-AND form so mixed sort
 * directions are handled. Returns null when there's no cursor.
 *
 * NULL is part of that total order, not an exception to it. Before this was so, a row whose sort
 * field was absent was **dropped from every page after the first**: the predicate
 * `document ->> 'f' > $cursor` evaluates to NULL for it, which is not true, so it never qualified
 * — verified live, 7 of 8 rows returned on both stores, and where the column store bound the `""`
 * component instead it raised (`''::NUMERIC(16, 2)`, `''::TIMESTAMPTZ`, `''::DATE` and `''::TIME`
 * all do), so page 2 of such a list was a 500. The hole is closed for **every** key now: the
 * cursor carries `null` for a missing value, so `""` is no longer overloaded and
 * `NULLS LAST` is written unconditionally.
 */
function seekPredicate(
  sort: readonly ListSort[],
  cursor: KeysetCursor,
  adapter: ListSqlAdapter,
  params: unknown[],
): string | null {
  // A cursor component belongs to its key by **declared** position, because that is what
  // `keysetOf` renders: one component per key of `query.sort`, in order, whether or not this store
  // can express the key. So a usable key keeps the index it was declared at, and a key this store
  // cannot express is dropped *with* its component rather than shifting the ones after it.
  //
  // It used to filter first and then index the filtered list, which read a *different* key's value
  // for every position after a dropped one — so with `?sort=mrn,family_name` on the column store,
  // where `mrn` is ciphertext, the seek compared the cursor's mrn value against `family_name` and
  // page two returned rows from an arbitrary position. Unreachable through a route today (`?sort`
  // takes one key and no shipped view declares a multi-key default) and wrong independently of who
  // calls it, which is why it is fixed here rather than fenced at the caller.
  const usable: ReadonlyArray<{
    readonly sort: ListSort;
    readonly sql: string;
    readonly at: number;
  }> = sort.flatMap((s, at) => {
    const resolved = adapter.columnExpr(s.field);
    return resolved.kind === "sql" ? [{ sort: s, sql: resolved.sql, at }] : [];
  });
  const clauses: string[] = [];
  for (let i = 0; i < usable.length; i += 1) {
    const key = usable[i]!;
    const component = cursor.k[key.at];
    if (nothingSortsAfter(adapter, key.sort.field, component)) continue;
    const eqs: string[] = [];
    for (let j = 0; j < i; j += 1) {
      const prior = usable[j]!;
      eqs.push(equalToCursor(prior.sql, prior.sort.field, cursor.k[prior.at], adapter, params));
    }
    // Safe: `nothingSortsAfter` already returned false, which for a null or uncomparable component
    // it never does, so this is a comparable string.
    eqs.push(strictlyAfterCursor(key.sql, key.sort, component!, adapter, params));
    clauses.push(`(${eqs.join(" AND ")})`);
  }
  // tiebreaker: all sort keys equal, id strictly greater
  const tie: string[] = [];
  for (const key of usable) {
    tie.push(equalToCursor(key.sql, key.sort.field, cursor.k[key.at], adapter, params));
  }
  tie.push(`${adapter.idExpr} > ${bind(params, cursor.id)}`);
  clauses.push(`(${tie.join(" AND ")})`);
  return clauses.length > 0 ? `(${clauses.join(" OR ")})` : null;
}

/**
 * Builds the WHERE (filters + keyset seek) and ORDER BY (sort + id tiebreaker)
 * for a list query, accumulating bound params after those already in `params`
 * (e.g. tenant/entity). The caller appends `LIMIT`.
 */
export function buildListSql(
  query: ListQuery,
  adapter: ListSqlAdapter,
  baseWhere: readonly string[],
  params: unknown[],
): ListSqlParts {
  const where = [...baseWhere];
  const unserveable: UnserveableListSurface[] = [];
  const searchNarrowedBy: string[] = [];
  for (const filter of query.filters) {
    const pred = filterPredicate(filter, adapter, params);
    if ("sql" in pred) {
      where.push(pred.sql);
    } else {
      unserveable.push({ surface: "filter", field: filter.field, reason: pred.reason });
    }
  }
  // Cross-field free-text search: an OR group of accent-insensitive ILIKE, one bound value shared
  // across every searchable column.
  //
  // The two drops here point **opposite ways**, which is why only one of them is reported. Dropping
  // *some* disjuncts from an OR narrows the answer: every row that comes back genuinely matches,
  // the caller is shown nothing they asked to exclude, and the cost is a missed match on a field
  // that is ciphertext at rest — ADR-0091's documented limitation, named per pair by the boot
  // survey. Dropping the group *entirely* widens it to every row, which is the defect, so that one
  // is reported and the store refuses.
  if (query.search !== undefined && query.search.term.trim() !== "") {
    const resolved = query.search.fields.map((f) => ({ field: f, expr: adapter.columnExpr(f) }));
    const exprs = resolved.flatMap((r) => (r.expr.kind === "sql" ? [r.expr.sql] : []));
    if (exprs.length > 0) {
      const p = bind(params, query.search.term);
      // One fold with the `contains` predicate above and with the index `entity-ddl.ts` emits,
      // which is what lets this group be served by a `BitmapOr` over them rather than by the
      // sequential scan it was: on the real `employee` table at 200,000 rows, a 4-field group goes
      // from 156.2 ms to 4.81 ms, and from 153.6 ms to 0.2 ms when the needle matches nothing.
      const fold = foldOf(adapter);
      const needle = fold(p);
      const ors = exprs.map((expr) => `${fold(`${expr}::text`)} ILIKE ('%' || ${needle} || '%')`);
      where.push(`(${ors.join(" OR ")})`);
      for (const r of resolved) if (r.expr.kind === "unavailable") searchNarrowedBy.push(r.field);
    } else {
      for (const r of resolved) {
        if (r.expr.kind === "unavailable") {
          unserveable.push({ surface: "search", field: r.field, reason: r.expr.reason });
        }
      }
    }
  }
  const cursor = decodeKeyset(query.cursor);
  if (cursor !== null) {
    const seek = seekPredicate(query.sort, cursor, adapter, params);
    if (seek !== null) where.push(seek);
  }
  const orderParts: string[] = [];
  for (const s of query.sort) {
    const resolved = adapter.columnExpr(s.field);
    if (resolved.kind === "unavailable") {
      // A dropped sort key is reported for a different reason than a dropped filter: the rows are
      // right and the *order* is not, so the page comes back in whatever order the remaining keys
      // and the id tiebreaker give while the caller believes it is ordered by what they asked for.
      // `keysetOf` then rendered that key's value into the cursor from the record regardless, which
      // is the disclosure ADR-0357 measured — and ADR-0376 established what it costs to withhold
      // it, which is nothing: the component was **dead payload**. `seekPredicate` builds its
      // clauses from `usable` only, and the id tiebreaker is pushed unconditionally, so with the
      // key dropped the plan is `ORDER BY "id"` with seek `("id" > $n)` — a complete, terminating,
      // once-per-row walk that never reads the dropped component. ADR-0357's own write-up called
      // it "a soundness bug in the keyset beside the disclosure"; measured, it is only the
      // disclosure. The store nulls it (see `nullDroppedSortComponents`), which is why it is
      // reported here rather than silently skipped.
      unserveable.push({ surface: "sort", field: s.field, reason: resolved.reason });
      continue;
    }
    const expr = resolved.sql;
    // `NULLS LAST` in *both* directions, for every key, and that is the decision the keyset
    // depends on: Postgres's default places them last ascending and first descending, so the tail
    // would move with the direction while one cursor component has to mean one thing. One
    // placement, stated, and `strictlyAfterCursor` encodes the same one. It is unconditional now
    // because the cursor can name the tail for a `text` key too — a `null` component — where
    // before only a numeral guard could tell `""`-the-value from `""`-the-absence.
    orderParts.push(`${expr} ${s.direction === "desc" ? "DESC" : "ASC"} NULLS LAST`);
  }
  orderParts.push(`${adapter.idExpr} ASC`);
  return {
    where: where.join(" AND "),
    orderBy: orderParts.join(", "),
    params,
    unserveable,
    searchNarrowedBy,
  };
}
