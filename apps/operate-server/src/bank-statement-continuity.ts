/**
 * Whether a bank account's recorded statements form an unbroken chain (ADR-0599): each statement's
 * opening balance is the previous one's closing balance, and no days fall between them.
 *
 * A statement's closing balance is the bank's own absolute figure, so the ledger comparison against
 * the latest one never needed the history to be complete. What a hole in the history costs is the
 * *explanation*: the lines of a statement nobody imported are lines no payment records, so the cash
 * the ledger holds for them reads as postings no statement line explains, and a person is sent to
 * look for hand journals that are not there. This module finds the holes so the reconciliation can
 * say so.
 *
 * Two kinds of hole, and the balance is the one that decides:
 *
 * - **`balance_break`**: the next statement opens at a different balance from the one the previous
 *   closed at. Money moved that no imported statement carries, whatever the dates say. The break is
 *   that movement, signed as the reconciliation signs its causes (positive explains a statement
 *   balance above the ledger's).
 * - **`date_gap`**: the balances chain, but whole days fall between the previous closing date and
 *   the next opening date. Banks date the opening balance two ways — CAMT `OPBD` on the statement's
 *   own first day, `PRCD` (and MT940's `:60F:`) on the previous statement's closing date. Where the
 *   import recorded which (`openingBasis`, ADR-0624), each is judged exactly: an `OPBD` opening
 *   leaves uncovered the days strictly between the previous closing and itself, and a `PRCD` one the
 *   days after the previous closing up to and *including* its own date, because the bank says a
 *   statement closed on that date which was never imported. Where it was not recorded (a statement
 *   imported before, an MT940 file, or typed by hand), a difference of up to one day is read as the same chain
 *   either way, and only two or more days leave a day uncovered. A weekend between two daily statements does that too, which is why this module
 *   reports the uncovered days and the reconciliation calls them a cause only when something in the
 *   ledger is dated inside them.
 *
 * Pure: no store, no clock.
 */

export interface StatementLink {
  readonly id: string;
  readonly reference: string | null;
  readonly openingDate: string | null;
  /** How the opening balance is dated, or null when the import did not record it (ADR-0624). */
  readonly openingBasis: "opening_day" | "previous_closing" | null;
  /** Ledger units (thousandths), or null when the file stated no opening balance. */
  readonly openingUnits: bigint | null;
  readonly closingDate: string;
  readonly closingUnits: bigint;
  /** Tiebreaker for two statements closing on one date (an MT940 interim page): import order. */
  readonly createdAt: string | null;
}

export const STATEMENT_CONTINUITIES = [
  /** The earliest recorded statement: nothing before it to chain to. */
  "first",
  /** Opens at the previous statement's closing balance, with no whole day between them. */
  "continuous",
  /** Opens at a different balance from the one the previous statement closed at. */
  "balance_break",
  /** Opens at the previous closing balance, with whole days between the two. */
  "date_gap",
  /** The file stated no opening balance, so the chain cannot be checked here. */
  "opening_unstated",
] as const;
export type StatementContinuity = (typeof STATEMENT_CONTINUITIES)[number];

export interface StatementChainEntry {
  readonly statement: StatementLink;
  readonly previous: StatementLink | null;
  readonly continuity: StatementContinuity;
  /** `next opening − previous closing` for a `balance_break`; null otherwise. */
  readonly breakUnits: bigint | null;
  /** Whole days strictly between the previous closing date and this opening date. */
  readonly uncoveredDays: number;
  /** The first and last uncovered day, when there is one. */
  readonly uncoveredFrom: string | null;
  readonly uncoveredTo: string | null;
}

const DAY_MS = 86_400_000;

function dayNumber(date: string): number {
  return Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
}

function dateOf(day: number): string {
  return new Date(day * DAY_MS).toISOString().slice(0, 10);
}

/** The statements in the order they chain: closing date, then opening date, then import order. */
export function chainOrder(statements: readonly StatementLink[]): StatementLink[] {
  return [...statements].sort((a, b) => {
    const c = a.closingDate.localeCompare(b.closingDate);
    if (c !== 0) return c;
    const o = (a.openingDate ?? "").localeCompare(b.openingDate ?? "");
    if (o !== 0) return o;
    return (a.createdAt ?? "").localeCompare(b.createdAt ?? "");
  });
}

/** Each statement, oldest first, with how it chains to the one before it. */
export function statementChain(statements: readonly StatementLink[]): StatementChainEntry[] {
  const ordered = chainOrder(statements);
  return ordered.map((statement, i): StatementChainEntry => {
    const previous = i === 0 ? null : (ordered[i - 1] ?? null);
    const none = { breakUnits: null, uncoveredDays: 0, uncoveredFrom: null, uncoveredTo: null };
    if (previous === null) return { statement, previous, continuity: "first", ...none };
    if (statement.openingUnits === null || statement.openingDate === null) {
      return { statement, previous, continuity: "opening_unstated", ...none };
    }
    const from = dayNumber(previous.closingDate) + 1;
    // A `previous_closing` opening is the end of its own date, so that date's activity belongs to a
    // statement before this one; any other basis is the start of the date (ADR-0624).
    const to =
      dayNumber(statement.openingDate) - (statement.openingBasis === "previous_closing" ? 0 : 1);
    const uncoveredDays = Math.max(0, to - from + 1);
    const uncovered =
      uncoveredDays > 0
        ? { uncoveredDays, uncoveredFrom: dateOf(from), uncoveredTo: dateOf(to) }
        : { uncoveredDays: 0, uncoveredFrom: null, uncoveredTo: null };
    if (statement.openingUnits !== previous.closingUnits) {
      return {
        statement,
        previous,
        continuity: "balance_break",
        breakUnits: statement.openingUnits - previous.closingUnits,
        ...uncovered,
      };
    }
    return {
      statement,
      previous,
      continuity: uncoveredDays > 0 ? "date_gap" : "continuous",
      breakUnits: null,
      ...uncovered,
    };
  });
}

/** Whether `date` (YYYY-MM-DD) falls on an uncovered day of this link. */
export function inUncoveredDays(entry: StatementChainEntry, date: string): boolean {
  return (
    entry.uncoveredFrom !== null &&
    entry.uncoveredTo !== null &&
    date >= entry.uncoveredFrom &&
    date <= entry.uncoveredTo
  );
}
