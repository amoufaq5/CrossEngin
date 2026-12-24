import type { PayeBandSchedule, GbPayeRules } from "./gb-rules.js";
import type { ParsedTaxCode } from "./gb-tax-code.js";
import { formatBp, formatGbp } from "./gb-format.js";

/**
 * PAYE income tax by HMRC's "Specification for PAYE Tax Table Routines" (v24.0), exactly: free or
 * additional pay from the code number in units of 500 plus a remainder (4.3.1), thresholds and
 * threshold tax to four decimal places of a pound with no correction (Definitions 9 and 11), the
 * income tests against thresholds rounded up to the pound (Definition 10), taxable pay rounded down
 * to the pound (4.4.4), tax rounded down to the penny, and the 50 % overriding regulatory limit on
 * the period's pay (4.5.2), carried forward when the code is cumulative.
 *
 * Internally amounts below the penny are in "micro" units of 1/10000 of a pound (0.01p), held as
 * BigInt so no binary floating point touches a statutory figure.
 */

export type PayePeriodUnit = "week" | "month";

export interface PayeInput {
  readonly code: ParsedTaxCode;
  readonly rules: GbPayeRules;
  /** Weeks are divided by 52 and months by 12 (spec 1.5). */
  readonly unit: PayePeriodUnit;
  /**
   * The week or month number whose tables apply. For a cumulative code, the tax week/month of the pay
   * date; for a week 1/month 1 code, the number of weeks (or months) in the pay period (13.5).
   */
  readonly tableNumber: number;
  /** Pay for this period, pence, after any net-pay pension deduction. May be negative (4.5.4). */
  readonly payPence: number;
  /** Pay to date before this period, pence (cumulative codes only). */
  readonly previousPayToDatePence: number;
  /** Tax actually deducted to date before this period, pence (cumulative codes only). */
  readonly previousTaxPaidPence: number;
  /** Operate the code non-cumulatively even though it is written cumulatively (weeks 53, 54, 56). */
  readonly forceNonCumulative: boolean;
}

export interface PayeResult {
  /** Positive is a deduction, negative a refund. */
  readonly taxThisPeriodPence: number;
  /** Tax deducted to date after this period. For a non-cumulative code, previous plus this period. */
  readonly taxPaidToDatePence: number;
  /** Pay to date after this period. */
  readonly payToDatePence: number;
  /** Taxable pay used: to date for a cumulative code, for the period otherwise; pence before rounding. */
  readonly taxablePayPence: number;
  /** Tax that the regulatory limit stopped being deducted this period, pence (0 when it did not bite). */
  readonly regulatoryShortfallPence: number;
  readonly cumulative: boolean;
  readonly explanation: string;
}

const MICRO_PER_POUND = 10_000n;
const MICRO_PER_PENNY = 100n;

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return -floorDiv(-a, b);
}

function divisorFor(unit: PayePeriodUnit): bigint {
  return unit === "week" ? 52n : 12n;
}

/**
 * Free Pay (suffix code) or Additional Pay (K code) for week or month 1, pence (spec 4.3.1). Code
 * numbers above 500 are split into units of 500 (each £96.16 a week, £416.67 a month) and a
 * remainder of 1..500 calculated as `ceil((remainder × £10 + £9) / divisor)`.
 */
export function periodOnePayAdjustmentPence(codeNumber: number, unit: PayePeriodUnit): number {
  if (!Number.isSafeInteger(codeNumber) || codeNumber < 0)
    throw new RangeError("code number must be a non-negative integer");
  if (codeNumber === 0) return 0;
  const quotient = Math.floor((codeNumber - 1) / 500);
  const remainder = ((codeNumber - 1) % 500) + 1;
  const annualPence = BigInt(remainder * 10 + 9) * 100n;
  const remainderValue = ceilDiv(annualPence, divisorFor(unit));
  const blockValue = unit === "week" ? 9_616n : 41_667n;
  return Number(remainderValue + BigInt(quotient) * blockValue);
}

/** Cumulative annual tax at the top of each band (Definitions 5, 5.1, 5.2), in micro units. */
function cumulativeAnnualTaxMicro(schedule: PayeBandSchedule): bigint[] {
  const out: bigint[] = [];
  let total = 0n;
  let previousBandTop = 0;
  schedule.cumulativeBandwidthsPounds.forEach((top, i) => {
    const width = BigInt(top - previousBandTop);
    // pounds × basis points = micro units (1/10000 £)
    total += width * BigInt(schedule.ratesBp[i]!);
    out.push(total);
    previousBandTop = top;
  });
  return out;
}

/** The cumulative annual tax figures (pence, exact) the spec's appendices print, for tests and display. */
export function cumulativeAnnualTaxPence(schedule: PayeBandSchedule): number[] {
  return cumulativeAnnualTaxMicro(schedule).map((m) => Number(m / MICRO_PER_PENNY));
}

/** Tax due on taxable pay `un` (pence, before rounding) for table number n (spec 4.4). */
export function taxDueToDatePence(
  unPence: number,
  schedule: PayeBandSchedule,
  unit: PayePeriodUnit,
  n: number,
): number {
  if (unPence <= 0) return 0;
  const un = BigInt(unPence);
  const divisor = divisorFor(unit);
  const nn = BigInt(n);
  const thresholdsMicro = schedule.cumulativeBandwidthsPounds.map((c) =>
    floorDiv(BigInt(c) * MICRO_PER_POUND * nn, divisor),
  );
  const cvaluesPence = thresholdsMicro.map((c) => ceilDiv(c, MICRO_PER_POUND) * 100n);
  const thresholdTaxMicro = cumulativeAnnualTaxMicro(schedule).map((k) =>
    floorDiv(k * nn, divisor),
  );
  // Income tests: the first j (1-based) with Un <= Cvalue j picks Tax Formula j; else the last formula.
  let formula = schedule.ratesBp.length;
  for (let j = 0; j < cvaluesPence.length; j += 1) {
    if (un <= cvaluesPence[j]!) {
      formula = j + 1;
      break;
    }
  }
  const tnMicro = floorDiv(un, 100n) * MICRO_PER_POUND;
  const k = formula === 1 ? 0n : thresholdTaxMicro[formula - 2]!;
  const c = formula === 1 ? 0n : thresholdsMicro[formula - 2]!;
  const rate = BigInt(schedule.ratesBp[formula - 1]!);
  const atRate = floorDiv((tnMicro - c) * rate, 10_000n);
  return Number(floorDiv(k + atRate, MICRO_PER_PENNY));
}

/** Tax on the whole of `payPence`, rounded down to the pound, at one flat rate (codes BR and D). */
function flatRateTaxPence(payPence: number, rateBp: number): number {
  if (payPence <= 0) return 0;
  const wholePoundsPence = floorDiv(BigInt(payPence), 100n) * 100n;
  return Number(floorDiv(wholePoundsPence * BigInt(rateBp), 10_000n));
}

function flatRateFor(code: ParsedTaxCode, rules: GbPayeRules): number | null {
  if (code.kind !== "br" && code.kind !== "d") return null;
  const schedule = rules.schedules[code.regime];
  const index = code.kind === "br" ? schedule.basicIndex : schedule.basicIndex + 1 + code.index;
  return schedule.ratesBp[index] ?? null;
}

/** True when the code's D index names a rate that exists for its regime (D0, D1 for rUK; SD0..SD3 for Scotland). */
export function isUsableCode(code: ParsedTaxCode, rules: GbPayeRules): boolean {
  if (code.kind === "d" || code.kind === "br") return flatRateFor(code, rules) !== null;
  return true;
}

export function calculatePaye(input: PayeInput): PayeResult {
  const { code, rules, unit } = input;
  const cumulative = !code.nonCumulative && !input.forceNonCumulative;
  const n = input.tableNumber;
  const p = input.payPence;
  const payToDate = cumulative ? input.previousPayToDatePence + p : p;
  const previousLiability = cumulative ? input.previousTaxPaidPence : 0;

  let liability: number;
  let taxable: number;
  let how: string;
  if (code.kind === "nt") {
    liability = 0;
    taxable = payToDate;
    how = "code NT: no tax";
  } else if (code.kind === "br" || code.kind === "d") {
    const rate = flatRateFor(code, rules);
    if (rate === null) throw new RangeError("tax code names a rate that does not exist");
    liability = flatRateTaxPence(payToDate, rate);
    taxable = payToDate;
    how = `all pay to date taxed at ${formatBp(rate)}`;
  } else {
    const schedule = rules.schedules[code.regime];
    const adjustment = periodOnePayAdjustmentPence(code.number, unit) * n;
    taxable = code.kind === "k" ? payToDate + adjustment : payToDate - adjustment;
    liability = taxDueToDatePence(taxable, schedule, unit, n);
    how =
      code.kind === "k"
        ? `additional pay of ${formatGbp(adjustment)} added for ${unit} ${n}`
        : `free pay of ${formatGbp(adjustment)} for ${unit} ${n}`;
  }

  let tax = liability - previousLiability;
  let shortfall = 0;
  // Week 1/month 1 NT never refunds (spec 11.1); a cumulative NT may (7.5).
  if (tax > 0) {
    const limit = p > 0 ? Number(floorDiv(BigInt(p) * BigInt(rules.maxRateBp), 10_000n)) : 0;
    if (tax > limit) {
      shortfall = tax - limit;
      tax = limit;
    }
  }
  const taxPaidToDate = cumulative ? previousLiability + tax : input.previousTaxPaidPence + tax;
  return {
    taxThisPeriodPence: tax,
    taxPaidToDatePence: taxPaidToDate,
    payToDatePence: input.previousPayToDatePence + p,
    taxablePayPence: taxable,
    regulatoryShortfallPence: shortfall,
    cumulative,
    explanation: how,
  };
}
