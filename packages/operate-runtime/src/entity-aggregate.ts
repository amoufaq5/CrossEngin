import type { Manifest } from "@crossengin/kernel/manifest";

import { listValueTypesForManifest } from "./list-value-types.js";
import type { ListFilter, ListValueType } from "./store.js";

/**
 * Grouping and totals computed by the database (ADR-0591), for the report builder.
 *
 * A store that can answer one query of "group these rows and total these fields" implements
 * {@link EntityAggregator}; one that cannot simply does not, and its callers compute record by record
 * as before. The contract is deliberately narrow, and the three things it leaves out are the point:
 *
 *  - **It decides nothing about who may see what.** It answers for a tenant, under that tenant's own
 *    database context and an explicit `tenant_id` predicate, and nothing more: the entity grant, the
 *    gates on the list route and the fields a viewer is not shown are the caller's to have decided
 *    before it asks, exactly as they are before a list page is read.
 *  - **It does no arithmetic a caller has to trust.** Every figure comes back as Postgres's own
 *    `numeric` text — a sum, a minimum and a maximum of the values rounded to the field's scale, and
 *    how many there were — so exact decimals are combined by the caller, never by a float.
 *  - **It never adds across currencies.** When the query names a currency field, rows are split by
 *    that field's value as well as by the groups, and each part comes back on its own.
 */

/**
 * How a group key is read: as the field's own wire text, as a calendar date or an instant to be
 * bucketed, or as a time of day (ADR-0598) — the canonical `HH:mm:ss[.f]` wire spelling, optionally
 * cut to its hour or its hour and minute.
 */
export type AggregateGroupKind = "text" | "date" | "datetime" | "time";

/** A calendar bucket for a date or an instant, or a time-of-day bucket for a time. */
export type AggregateGroupBucket = "day" | "month" | "year" | "hour" | "minute";

export interface AggregateGroupSpec {
  readonly field: string;
  readonly kind: AggregateGroupKind;
  /**
   * `day` `month` `year` for a date or an instant; `hour` `minute` for a time of day; null for a
   * text key, and for a date or a time grouped as it is.
   */
  readonly bucket: AggregateGroupBucket | null;
}

/** What is taken over a field: numbers summed exactly, or the earliest and latest of a date or an instant. */
export type AggregateMeasureKind = "number" | "date" | "datetime";

export interface AggregateMeasureSpec {
  readonly field: string;
  readonly kind: AggregateMeasureKind;
  /** The scale a number is rounded to, half away from zero, before it is summed; ignored for a date. */
  readonly scale: number;
}

/**
 * One term of the order groups come back in (ADR-0598). The ceiling cuts groups in this order, so
 * when there are more groups than it, the groups returned are the first by the **report's** sort and
 * not the first by key — a report sorted by its largest total must not show the largest of whichever
 * 20,000 groups happened to sort first by name.
 *
 * - `key`: a group key, numerals by value and everything else by byte order, nulls last ascending;
 * - `count`: the group's row count;
 * - `measure`: a figure over one measure. `across: "all_parts"` folds every currency part of the
 *   group (a plain number, or functional money); `"first_currency"` is the figure of the group's
 *   lowest currency code that has one, ordered by that code first (transaction money, which is what
 *   the record path compares). `emptySum: "zero"` is a sum with no values reading `0`, as a plain
 *   number's does; `"null"` is one reading no value, as money's does.
 */
export type AggregateOrderSpec =
  | { readonly by: "key"; readonly group: number; readonly direction: "asc" | "desc" }
  | { readonly by: "count"; readonly direction: "asc" | "desc" }
  | {
      readonly by: "measure";
      readonly measure: number;
      readonly fn: "sum" | "min" | "max" | "avg";
      readonly across: "all_parts" | "first_currency";
      readonly emptySum: "zero" | "null";
      /** The scale an average is rendered at (the measure's scale + 2), which it is ordered at. */
      readonly scale: number;
      readonly direction: "asc" | "desc";
    };

export interface EntityAggregateQuery {
  /** The list grammar's filters, with the list's own semantics and refusals. */
  readonly filters: readonly ListFilter[];
  /** The comparison types the list attaches to a query (`withListValueTypes`). */
  readonly valueTypes?: ReadonlyMap<string, ListValueType>;
  readonly groups: readonly AggregateGroupSpec[];
  readonly measures: readonly AggregateMeasureSpec[];
  /** A field each group is split by as well, so money is never added across currencies; null for none. */
  readonly currencyField: string | null;
  /** Groups returned at most, in `order`. The result says when there were more. */
  readonly groupCeiling: number;
  /**
   * Read only the groups after this one in `order` (ADR-0662): the keys of the last group of the
   * previous page, exactly as that page returned them, one per `groups` entry. Absent reads from the
   * first group. A keyset rather than a count of groups to skip (ADR-0656's `groupOffset`), so the
   * store groups only the rows past the cursor instead of grouping every row and discarding the
   * pages already read, and a page can neither repeat a group nor skip one that existed throughout,
   * even across separate reads.
   *
   * Only an order made of group keys can be paged this way, because a group's place in it is fixed
   * by its keys alone; an order by a count or a figure is refused, as is a cursor whose length is not
   * the number of groups or a query with no groups. With a cursor, `groupCount` counts the groups
   * **after** it — the ones this page and the later pages hold — so a caller adds what it has read.
   */
  readonly groupAfter?: readonly (string | null)[];
  /**
   * The order groups are returned and cut in. Absent or empty is every group key ascending; either
   * way the keys follow as the tie-break, so the order is total.
   */
  readonly order?: readonly AggregateOrderSpec[];
  /**
   * Fields the caller will order a list page of these rows by (ADR-0598). The store declines, with
   * the reason, when it cannot order by one in SQL — a ciphertext column, which a list page drops
   * from its `ORDER BY` and reports rather than refusing — so the caller does not show rows in an
   * order it did not get.
   */
  readonly orderableFields?: readonly string[];
}

/** One measure over one part of one group. Every figure is `numeric` text, or null when no value contributed. */
export interface AggregateMeasureResult {
  readonly sum: string | null;
  readonly min: string | null;
  readonly max: string | null;
  /** Values that contributed. */
  readonly n: number;
  /** Values present on a row and not readable as the field's kind — counted, never guessed. */
  readonly unreadable: number;
}

/** One group's rows that share one value of the currency field. */
export interface EntityAggregatePart {
  readonly currency: string | null;
  readonly count: number;
  /** In the order of `query.measures`. */
  readonly measures: readonly AggregateMeasureResult[];
  /** Per bucketed group, rows whose value was present and was no date. */
  readonly bucketUnreadable: readonly number[];
}

export interface EntityAggregateGroup {
  /** The group keys as text, in the order of `query.groups`; null where a row has no value. */
  readonly keys: readonly (string | null)[];
  readonly parts: readonly EntityAggregatePart[];
}

export interface EntityAggregateResult {
  readonly groups: readonly EntityAggregateGroup[];
  /**
   * How many groups there were in all, which is more than `groups.length` when the ceiling cut them;
   * with `groupAfter`, how many there were after the cursor.
   */
  readonly groupCount: number;
}

export interface EntityAggregator {
  aggregateRecords(
    tenantId: string,
    entity: string,
    query: EntityAggregateQuery,
  ): Promise<EntityAggregateResult>;
}

/** Why a store did not answer an aggregate, which sends the caller back to reading records. */
export const AGGREGATE_DECLINE_REASONS = [
  /** The field is held as ciphertext (`encryptAtRest`), so no comparison or sum can be pushed into SQL. */
  "encrypted_at_rest",
  /** This store holds no column for the field. */
  "not_a_column",
  /** The field's name cannot be written into SQL. */
  "unsafe_field_name",
  /** The store this tenant is routed to does not aggregate. */
  "store_does_not_aggregate",
  /** A filter the store cannot express; the list route answers it with its own refusal. */
  "filter_not_expressible",
] as const;
export type AggregateDeclineReason = (typeof AGGREGATE_DECLINE_REASONS)[number];

/**
 * The store declined to aggregate this query. Never a wrong answer and never an error to the reader:
 * the caller computes the same report from the records instead, and says that it did and why.
 */
export class AggregateDeclined extends Error {
  constructor(
    readonly reason: AggregateDeclineReason,
    readonly field: string | null,
  ) {
    super(`aggregate declined: ${reason}${field === null ? "" : ` (${field})`}`);
    this.name = "AggregateDeclined";
  }
}

export function isEntityAggregator(store: unknown): store is EntityAggregator {
  return (
    typeof store === "object" &&
    store !== null &&
    typeof (store as Partial<EntityAggregator>).aggregateRecords === "function"
  );
}

/**
 * The aggregator a gateway's store offers, or null when it offers none.
 *
 * It attaches the manifest's comparison types to every query, exactly as `withListValueTypes` does
 * for a list page, so a filter compares a field on its declared type through either door — the JSONB
 * store has no column type of its own to fall back on. A query that already carries them is left
 * alone.
 */
export function entityAggregatorFor(store: unknown, manifest: Manifest): EntityAggregator | null {
  if (!isEntityAggregator(store)) return null;
  const index = listValueTypesForManifest(manifest);
  return {
    aggregateRecords: (tenantId, entity, query) => {
      const types = query.valueTypes ?? index.get(entity);
      return store.aggregateRecords(
        tenantId,
        entity,
        types === undefined ? query : { ...query, valueTypes: types },
      );
    },
  };
}
