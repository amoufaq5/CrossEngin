import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Reading on past a stored value the serving contract cannot render, for one caller that counts
 * what it could not read rather than refusing the page (ADR-0598).
 *
 * The wire-type decorators (`withDecimalWireType`, `withDatetimeWireType`) refuse a stored value
 * they cannot render — a `"n/a"` in a decimal field on the document store — and the list handler
 * turns that into `500 page_unreadable`. That is right for a list page: a page that silently lost a
 * row, or carried an invented value, would be a wrong answer to the person reading it.
 *
 * A report is a different reader. Its database path (ADR-0591) totals the matching rows in SQL and
 * **counts** a value it cannot read as its field's kind in `unreadableValues`, naming the count
 * rather than refusing the report; the record path refused instead, so the two paths answered one
 * question two ways. Inside {@link keepingUnreadableStoredValues} the decorators' **read** methods
 * put {@link UnreadableStoredValue} where the value was, the record path's arithmetic reads that as
 * a present value it cannot read, and the two paths count the same thing.
 *
 * Three properties keep it from widening into a disclosure or a wrong figure:
 *
 *  - **it is scoped, never ambient**: an `AsyncLocalStorage` run around one report's reads, so no
 *    HTTP request outside that call ever sees the marker, and nothing that serialises a record
 *    reaches it (the report shows no cell for it and counts it);
 *  - **only reads keep the marker**: a value crossing a decorator *inbound*, or a write's echo, is
 *    refused exactly as before, so a marker can never be written back to a store;
 *  - **the marker carries no stored text**: only the entity and field, so a value the server could
 *    not read is not handed onward in some other spelling.
 */
export interface UnreadableStoredValue {
  readonly unreadableStoredValue: true;
  readonly entity: string;
  readonly field: string;
}

const scope = new AsyncLocalStorage<true>();

/** Runs `fn` with the decorators' read methods keeping an unreadable stored value as a marker. */
export function keepingUnreadableStoredValues<T>(fn: () => Promise<T>): Promise<T> {
  return scope.run(true, fn);
}

/** Whether the current call is inside {@link keepingUnreadableStoredValues}. */
export function unreadableStoredValuesKept(): boolean {
  return scope.getStore() === true;
}

export function unreadableStoredValue(entity: string, field: string): UnreadableStoredValue {
  return Object.freeze({ unreadableStoredValue: true, entity, field });
}

export function isUnreadableStoredValue(value: unknown): value is UnreadableStoredValue {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as Partial<UnreadableStoredValue>).unreadableStoredValue === true
  );
}
