import { renderMoney } from "@crossengin/operate-runtime";

/**
 * Suggested ways to spread a payment already recorded by hand over several bank statement lines
 * (ADR-0509): one payment the bank booked as two or three credits on different days, or across two
 * accounts.
 *
 * A suggestion names a payment whose unrecorded cash is more than what is left of this line, and
 * other open lines that together with this one add up to that cash **exactly**. Exact and not near:
 * a payment's cash is its own figure, so a set of lines that comes to it to the cent is evidence the
 * bank split one transfer, where a set that comes close is a coincidence with a remainder nobody can
 * explain. A payment worth more than the line with no such set is still offered on its own, to link
 * as part of this line and leave the rest for later (ADR-0508).
 *
 * A spread across bank accounts (allowed, ADR-0508) is offered for a payment only when no spread of
 * it on this line's own account was found.
 *
 * As with every suggestion, nothing is recorded here. A person reads it and records it through the
 * spread route, as themselves, and the guards decide.
 */

/** Most lines one suggested spread covers, this line included. */
export const BANK_SPREAD_MAX_LINES = 4;
/**
 * How far from this line's booking date another line may be booked, in days, to be suggested, when
 * the tenant has not set `finance.bankSpreadWindowDays` (ADR-0519).
 */
export const BANK_SPREAD_LINE_WINDOW_DAYS = 14;
/** Most other lines the search looks at for one payment, nearest booking date first. */
export const BANK_SPREAD_LINE_POOL = 30;
/** Combinations tried across all payments before the search stops, shared evenly between them (ADR-0516). */
export const BANK_SPREAD_SEARCH_BUDGET = 50_000;
/** Most spread suggestions one line is answered with. */
export const BANK_SPREAD_SUGGESTION_LIMIT = 5;

/** How far one search reaches: lines per payment and combinations across all payments (ADR-0515). */
export interface SpreadSearchLimits {
  readonly linePool: number;
  readonly budget: number;
}

/** What every candidates request searches unless a person asks for more. */
export const BANK_SPREAD_STANDARD_LIMITS: SpreadSearchLimits = {
  linePool: BANK_SPREAD_LINE_POOL,
  budget: BANK_SPREAD_SEARCH_BUDGET,
};

/**
 * What a person gets by asking for a wider search for one line (ADR-0515): four times the lines and
 * twenty times the combinations. Measured worst case (no amount prunes anything) in the ADR.
 */
export const BANK_SPREAD_WIDE_LIMITS: SpreadSearchLimits = { linePool: 120, budget: 1_000_000 };

export interface SpreadLine {
  readonly lineId: string;
  readonly reference: string | null;
  readonly bookingDate: string | null;
  readonly bankAccountId: string | null;
  /** What of the line nothing records yet, in 1/100; positive. */
  readonly remainingCents: bigint;
  /** The line's reference and description. */
  readonly narrative: string;
}

export interface SpreadPayment {
  readonly paymentId: string;
  readonly paymentNumber: string | null;
  readonly reference: string | null;
  /** Cash of the payment no line records yet, in 1/100. */
  readonly unrecordedCents: bigint;
  /** Lines the payment already records a share of, which a spread must not name again. */
  readonly recordsLines: ReadonlySet<string>;
}

export interface SuggestPaymentSpreadsInput {
  readonly line: SpreadLine;
  /** Other lines in the same direction and currency, with something left to record. */
  readonly otherLines: readonly SpreadLine[];
  readonly payments: readonly SpreadPayment[];
  /** How far to search; {@link BANK_SPREAD_STANDARD_LIMITS} when absent. */
  readonly limits?: SpreadSearchLimits;
  /** Days either side of this line's date; {@link BANK_SPREAD_LINE_WINDOW_DAYS} when absent (ADR-0519). */
  readonly windowDays?: number;
}

export interface SpreadSuggestionLine {
  readonly lineId: string;
  readonly reference: string | null;
  readonly bookingDate: string | null;
  readonly bankAccountId: string | null;
  readonly remaining: string;
  readonly amount: string;
  readonly thisLine: boolean;
}

export interface PaymentSpreadSuggestion {
  readonly paymentId: string;
  readonly paymentNumber: string | null;
  readonly unrecorded: string;
  /** This line first, then the others by booking date; each records what is left of it. */
  readonly lines: readonly SpreadSuggestionLine[];
  /** Whether the payment's number or reference appears in one of the lines' text. */
  readonly namedByLine: boolean;
  /** Whether every line is on this line's bank account. */
  readonly sameBankAccount: boolean;
  readonly reason: string;
}

/**
 * A payment whose search looked at only the first `limits.linePool` of the lines that
 * could have been part of a spread of it (ADR-0513). A spread using a line left out was not looked
 * for, so the absence of a suggestion for this payment says nothing about those lines.
 */
export interface SpreadPoolCut {
  readonly paymentId: string;
  readonly paymentNumber: string | null;
  /** Lines the search looked at: this line's own account first, then nearest booking date. */
  readonly linesSearched: number;
  /** Lines in the window, small enough to be part of a spread, that the search did not look at. */
  readonly linesLeftOut: number;
}

export interface SuggestPaymentSpreadsResult {
  readonly suggestions: readonly PaymentSpreadSuggestion[];
  /** Whether the search stopped at its budget, so a spread it did not reach may exist. */
  readonly searchExhausted: boolean;
  /** Payments whose search stopped at the line pool, in the order they were searched. */
  readonly poolCuts: readonly SpreadPoolCut[];
}

function render(c: bigint): string {
  // Ledger units (thousandths, ADR-0528): two places for a whole cent, three for a fils.
  return renderMoney(c);
}

const DAY_MS = 86_400_000;

/** Days between two `YYYY-MM-DD` dates, or null when either is missing or unreadable. */
export function daysApart(a: string | null, b: string | null): number | null {
  if (a === null || b === null) return null;
  const pa = Date.parse(`${a.slice(0, 10)}T00:00:00Z`);
  const pb = Date.parse(`${b.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(pa) || Number.isNaN(pb)) return null;
  return Math.round(Math.abs(pa - pb) / DAY_MS);
}

function paymentNamedBy(narrative: string, p: SpreadPayment): boolean {
  const text = narrative.toUpperCase();
  return [p.reference, p.paymentNumber].some(
    (v) => v !== null && v.length >= 3 && text.includes(v.toUpperCase()),
  );
}

export function suggestPaymentSpreads(
  input: SuggestPaymentSpreadsInput,
): SuggestPaymentSpreadsResult {
  const here = input.line;
  if (here.remainingCents <= 0n) return { suggestions: [], searchExhausted: false, poolCuts: [] };
  const windowDays = input.windowDays ?? BANK_SPREAD_LINE_WINDOW_DAYS;
  const near = input.otherLines.filter((l) => {
    if (l.lineId === here.lineId || l.remainingCents <= 0n) return false;
    const d = daysApart(here.bookingDate, l.bookingDate);
    return d !== null && d <= windowDays;
  });

  interface Found {
    readonly s: PaymentSpreadSuggestion;
    readonly spanDays: number;
  }
  const found: Found[] = [];
  const limits = input.limits ?? BANK_SPREAD_STANDARD_LIMITS;
  let budgetLeft = limits.budget;
  let exhausted = false;
  const poolCuts: SpreadPoolCut[] = [];
  // A payment the line can hold whole is a link, not a spread, and is not searched.
  const searched = input.payments.filter(
    (p) => !p.recordsLines.has(here.lineId) && p.unrecordedCents > here.remainingCents,
  );

  for (const [k, p] of searched.entries()) {
    const target = p.unrecordedCents - here.remainingCents;
    // Each payment gets an equal share of what is left of the budget, and what it does not use
    // passes on to the ones after it. With one shared counter the first few payments with full
    // pools spent all of it and the rest were never searched (found live in ADR-0516).
    const allowance = Math.floor(budgetLeft / (searched.length - k));
    let tries = allowance;
    let stopped = false;
    // Lines on this line's own bank account come first, then by date: the pool is cut at
    // BANK_SPREAD_LINE_POOL, and cutting by date alone let open lines on other accounts crowd out
    // the payment's own ones, so the cross-account fallback below offered a coincidence and hid the
    // real spread (found live in ADR-0512).
    const eligible = near
      .filter((l) => !p.recordsLines.has(l.lineId) && l.remainingCents <= target)
      .sort(
        (a, b) =>
          Number(b.bankAccountId === here.bankAccountId) -
            Number(a.bankAccountId === here.bankAccountId) ||
          (daysApart(here.bookingDate, a.bookingDate) ?? 0) -
            (daysApart(here.bookingDate, b.bookingDate) ?? 0) ||
          a.lineId.localeCompare(b.lineId),
      );
    const pool = eligible.slice(0, limits.linePool);
    // The cut is said rather than silent: a person shown no spread for this payment must be able to
    // tell "none adds up" from "the lines that might were never looked at" (ADR-0513).
    if (eligible.length > pool.length) {
      poolCuts.push({
        paymentId: p.paymentId,
        paymentNumber: p.paymentNumber,
        linesSearched: pool.length,
        linesLeftOut: eligible.length - pool.length,
      });
    }
    const chosen: SpreadLine[] = [];
    const walk = (start: number, left: bigint): void => {
      if (stopped) return;
      if (left === 0n && chosen.length > 0) {
        const others = [...chosen].sort(
          (a, b) =>
            String(a.bookingDate).localeCompare(String(b.bookingDate)) ||
            a.lineId.localeCompare(b.lineId),
        );
        const all = [here, ...others];
        const named = all.some((l) => paymentNamedBy(l.narrative, p));
        const sameAccount = all.every((l) => l.bankAccountId === here.bankAccountId);
        const spanDays = Math.max(
          ...others.map((l) => daysApart(here.bookingDate, l.bookingDate) ?? 0),
        );
        found.push({
          spanDays,
          s: {
            paymentId: p.paymentId,
            paymentNumber: p.paymentNumber,
            unrecorded: render(p.unrecordedCents),
            lines: all.map((l) => ({
              lineId: l.lineId,
              reference: l.reference,
              bookingDate: l.bookingDate,
              bankAccountId: l.bankAccountId,
              remaining: render(l.remainingCents),
              amount: render(l.remainingCents),
              thisLine: l.lineId === here.lineId,
            })),
            namedByLine: named,
            sameBankAccount: sameAccount,
            reason: `these ${all.length} lines add up to the payment's unrecorded ${render(p.unrecordedCents)} exactly${
              sameAccount ? "" : ", across more than one bank account"
            }`,
          },
        });
        return;
      }
      if (chosen.length >= BANK_SPREAD_MAX_LINES - 1) return;
      for (let i = start; i < pool.length; i += 1) {
        tries -= 1;
        if (tries <= 0) {
          stopped = true;
          exhausted = true;
          return;
        }
        const l = pool[i]!;
        if (l.remainingCents > left) continue;
        chosen.push(l);
        walk(i + 1, left - l.remainingCents);
        chosen.pop();
      }
    };
    walk(0, target);
    budgetLeft -= allowance - Math.max(tries, 0);
  }

  // A spread across bank accounts is offered for a payment only when none on one account is: a
  // set of lines on other accounts that happens to add up beside a same-account spread is a
  // coincidence of open lines, not evidence of how the bank booked this payment.
  const sameAccountFor = new Set(
    found.filter((f) => f.s.sameBankAccount).map((f) => f.s.paymentId),
  );
  const ranked = found
    .filter((f) => f.s.sameBankAccount || !sameAccountFor.has(f.s.paymentId))
    .sort(
      (a, b) =>
        Number(b.s.namedByLine) - Number(a.s.namedByLine) ||
        Number(b.s.sameBankAccount) - Number(a.s.sameBankAccount) ||
        a.s.lines.length - b.s.lines.length ||
        a.spanDays - b.spanDays ||
        a.s.paymentId.localeCompare(b.s.paymentId),
    )
    .map((f) => f.s);
  return {
    suggestions: ranked.slice(0, BANK_SPREAD_SUGGESTION_LIMIT),
    searchExhausted: exhausted,
    poolCuts,
  };
}
