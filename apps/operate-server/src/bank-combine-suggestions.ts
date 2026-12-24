import { renderMoney } from "@crossengin/operate-runtime";

/**
 * Suggested sets of payments already recorded by hand that together make up one bank statement line
 * (ADR-0510): a customer who settled two invoices with one transfer while the clerk recorded a payment
 * per invoice, or a processor's batch deposit of several card payments.
 *
 * A suggestion names two to {@link BANK_COMBINE_MAX_PAYMENTS} payments, each with less unrecorded cash
 * than what is left of the line, whose unrecorded cash adds up to it **exactly**. Exact for the reason
 * ADR-0509 gives: the line is the bank's own figure, so a set that comes to it to the cent is evidence
 * the bank booked those payments as one, and a set that comes close is a coincidence. A payment the
 * line holds whole, or one worth more than the line, is not part of a set — those are offered on
 * their own (ADR-0507, ADR-0508).
 *
 * Payments of different parties are offered together only when no set of one party's payments adds
 * up: a batch deposit spans customers, but beside a set from one customer a mixed set is a
 * coincidence of open payments rather than evidence of how the bank booked this line.
 *
 * As with every suggestion, nothing is recorded here. A person reads it and records it through the
 * combine route, as themselves, and the guards decide.
 */
import { daysApart } from "./bank-spread-suggestions.js";

/** Most payments one suggested set holds. */
export const BANK_COMBINE_MAX_PAYMENTS = 4;
/** How far from the line's booking date a payment may be dated, in days, to be suggested. */
export const BANK_COMBINE_DATE_WINDOW_DAYS = 14;
/** Most payments the search looks at, nearest date first. */
export const BANK_COMBINE_PAYMENT_POOL = 30;
/** Combinations tried before the search stops. */
export const BANK_COMBINE_SEARCH_BUDGET = 50_000;
/** Most combine suggestions one line is answered with. */
export const BANK_COMBINE_SUGGESTION_LIMIT = 5;

/** How far one search reaches: payments looked at and combinations tried (ADR-0515). */
export interface CombineSearchLimits {
  readonly paymentPool: number;
  readonly budget: number;
}

/** What every candidates request searches unless a person asks for more. */
export const BANK_COMBINE_STANDARD_LIMITS: CombineSearchLimits = {
  paymentPool: BANK_COMBINE_PAYMENT_POOL,
  budget: BANK_COMBINE_SEARCH_BUDGET,
};

/** What a person gets by asking for a wider search for one line (ADR-0515). */
export const BANK_COMBINE_WIDE_LIMITS: CombineSearchLimits = {
  paymentPool: 120,
  budget: 1_000_000,
};

export interface CombineLine {
  readonly lineId: string;
  readonly bookingDate: string | null;
  /** What of the line nothing records yet, in 1/100; positive. */
  readonly remainingCents: bigint;
  /** The line's reference and description. */
  readonly narrative: string;
}

export interface CombinePayment {
  readonly paymentId: string;
  readonly paymentNumber: string | null;
  readonly reference: string | null;
  /** When the payment was made, or null for one not yet dated. */
  readonly paidAt: string | null;
  /** The customer or supplier the payment is with, or null when it names neither. */
  readonly partyId: string | null;
  /** Cash of the payment no line records yet, in 1/100. */
  readonly unrecordedCents: bigint;
  /** Lines the payment already records, which this line must not be one of. */
  readonly recordsLines: ReadonlySet<string>;
}

export interface SuggestPaymentCombinationsInput {
  readonly line: CombineLine;
  readonly payments: readonly CombinePayment[];
  /** How far to search; {@link BANK_COMBINE_STANDARD_LIMITS} when absent. */
  readonly limits?: CombineSearchLimits;
}

export interface CombineSuggestionPayment {
  readonly paymentId: string;
  readonly paymentNumber: string | null;
  readonly paidAt: string | null;
  readonly unrecorded: string;
  readonly namedByLine: boolean;
}

export interface PaymentCombineSuggestion {
  /** The payments, earliest first; each records all of its unrecorded cash on this line. */
  readonly payments: readonly CombineSuggestionPayment[];
  readonly total: string;
  /** How many of the payments the line's text names by number or reference. */
  readonly namedCount: number;
  /** Whether every payment is with the same customer or supplier. */
  readonly sameParty: boolean;
  readonly reason: string;
}

/**
 * The search looked at only the first `limits.paymentPool` of the payments that could
 * have been part of a set (ADR-0514), nearest date first. A set using a payment left out was not
 * looked for, so the absence of a suggestion says nothing about those payments.
 */
export interface CombinePoolCut {
  readonly paymentsSearched: number;
  /** Payments small enough and near enough to be part of a set that the search did not look at. */
  readonly paymentsLeftOut: number;
}

export interface SuggestPaymentCombinationsResult {
  readonly suggestions: readonly PaymentCombineSuggestion[];
  /** Whether the search stopped at its budget, so a set it did not reach may exist. */
  readonly searchExhausted: boolean;
  /** Whether the search stopped at its payment pool, and by how much; null when it did not. */
  readonly poolCut: CombinePoolCut | null;
}

function render(c: bigint): string {
  // Ledger units (thousandths, ADR-0528): two places for a whole cent, three for a fils.
  return renderMoney(c);
}

function namedBy(narrative: string, p: CombinePayment): boolean {
  const text = narrative.toUpperCase();
  return [p.reference, p.paymentNumber].some(
    (v) => v !== null && v.length >= 3 && text.includes(v.toUpperCase()),
  );
}

export function suggestPaymentCombinations(
  input: SuggestPaymentCombinationsInput,
): SuggestPaymentCombinationsResult {
  const line = input.line;
  if (line.remainingCents <= 0n) return { suggestions: [], searchExhausted: false, poolCut: null };
  // A payment with no date is a draft somebody is still entering; it may belong to this line, so it
  // is kept, and ranked as though it were at the edge of the window.
  const distance = (p: CombinePayment): number =>
    p.paidAt === null
      ? BANK_COMBINE_DATE_WINDOW_DAYS
      : (daysApart(line.bookingDate, p.paidAt) ?? BANK_COMBINE_DATE_WINDOW_DAYS);
  const eligible = input.payments
    .filter((p) => {
      if (p.recordsLines.has(line.lineId)) return false;
      if (p.unrecordedCents <= 0n || p.unrecordedCents >= line.remainingCents) return false;
      if (p.paidAt === null || line.bookingDate === null) return true;
      const d = daysApart(line.bookingDate, p.paidAt);
      return d === null || d <= BANK_COMBINE_DATE_WINDOW_DAYS;
    })
    .sort((a, b) => distance(a) - distance(b) || a.paymentId.localeCompare(b.paymentId));
  const limits = input.limits ?? BANK_COMBINE_STANDARD_LIMITS;
  const pool = eligible.slice(0, limits.paymentPool);
  // Said rather than silent, so "no set adds up" and "the payments that might were never looked at"
  // read differently (ADR-0514).
  const poolCut: CombinePoolCut | null =
    eligible.length > pool.length
      ? { paymentsSearched: pool.length, paymentsLeftOut: eligible.length - pool.length }
      : null;

  interface Found {
    readonly s: PaymentCombineSuggestion;
    readonly spanDays: number;
  }
  const found: Found[] = [];
  let budget = limits.budget;
  let exhausted = false;
  const chosen: CombinePayment[] = [];
  const walk = (start: number, left: bigint): void => {
    if (exhausted) return;
    if (left === 0n) {
      if (chosen.length < 2) return;
      const ps = [...chosen].sort(
        (a, b) =>
          String(a.paidAt ?? "9999").localeCompare(String(b.paidAt ?? "9999")) ||
          a.paymentId.localeCompare(b.paymentId),
      );
      const named = ps.map((p) => namedBy(line.narrative, p));
      const namedCount = named.filter(Boolean).length;
      const first = ps[0]!.partyId;
      const sameParty = first !== null && ps.every((p) => p.partyId === first);
      found.push({
        spanDays: Math.max(...ps.map(distance)),
        s: {
          payments: ps.map((p, i) => ({
            paymentId: p.paymentId,
            paymentNumber: p.paymentNumber,
            paidAt: p.paidAt,
            unrecorded: render(p.unrecordedCents),
            namedByLine: named[i]!,
          })),
          total: render(line.remainingCents),
          namedCount,
          sameParty,
          reason: `these ${ps.length} payments' unrecorded cash adds up to what is left of the line, ${render(line.remainingCents)}, exactly${
            sameParty ? "" : ", across more than one customer or supplier"
          }`,
        },
      });
      return;
    }
    if (chosen.length >= BANK_COMBINE_MAX_PAYMENTS) return;
    for (let i = start; i < pool.length; i += 1) {
      budget -= 1;
      if (budget <= 0) {
        exhausted = true;
        return;
      }
      const p = pool[i]!;
      if (p.unrecordedCents > left) continue;
      chosen.push(p);
      walk(i + 1, left - p.unrecordedCents);
      chosen.pop();
    }
  };
  walk(0, line.remainingCents);

  // Mixed-party sets are offered only when no one-party set adds up (see the module comment).
  const anySameParty = found.some((f) => f.s.sameParty);
  const ranked = found
    .filter((f) => f.s.sameParty || !anySameParty)
    .sort(
      (a, b) =>
        b.s.namedCount - a.s.namedCount ||
        Number(b.s.sameParty) - Number(a.s.sameParty) ||
        a.s.payments.length - b.s.payments.length ||
        a.spanDays - b.spanDays ||
        a.s.payments
          .map((p) => p.paymentId)
          .join(",")
          .localeCompare(b.s.payments.map((p) => p.paymentId).join(",")),
    )
    .map((f) => f.s);
  return {
    suggestions: ranked.slice(0, BANK_COMBINE_SUGGESTION_LIMIT),
    searchExhausted: exhausted,
    poolCut,
  };
}
