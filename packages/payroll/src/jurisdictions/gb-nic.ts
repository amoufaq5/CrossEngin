import type { PayFrequency } from "../contract.js";
import type { NicCategoryRates, NicThresholds } from "./gb-rules.js";

/**
 * Class 1 National Insurance by HMRC's exact percentage method (NI guidance for software
 * developers 2026-27, section 5). Earnings are not rounded. The rounding is regulation 12(1)(b)
 * of the Social Security (Contributions) Regulations 2001 as HMRC applies it (4.2): look only at
 * the third decimal place of a pound — 5 or less rounds down, 6 or more rounds up. The employee's
 * main and upper bands are rounded separately; the employer's two lower bands are summed and
 * rounded together, and the band above the UEL rounded on its own (Steps 7 and 8).
 */

export interface NicBands {
  /** Earnings above ST up to and including FUST (Steps 2–4), pence. */
  readonly stToFust: number;
  /** Earnings above PT up to and including FUST (Step 4), pence. */
  readonly ptToFust: number;
  /** Earnings above FUST up to and including UEL (Step 5), pence. */
  readonly fustToUel: number;
  /** Earnings above UEL (Step 6), pence. */
  readonly aboveUel: number;
}

export interface NicResult {
  readonly employeePence: number;
  readonly employerPence: number;
  readonly bands: NicBands;
  /** Earnings reached the LEL, so the period counts for the employee's National Insurance record. */
  readonly reachedLel: boolean;
}

const clampSpan = (e: number, from: number, to: number): number =>
  Math.max(0, Math.min(e, to) - from);

export function nicBands(earningsPence: number, t: NicThresholds): NicBands {
  const e = Math.max(0, earningsPence);
  if (e <= t.st) return { stToFust: 0, ptToFust: 0, fustToUel: 0, aboveUel: 0 };
  return {
    stToFust: clampSpan(e, t.st, t.fust),
    ptToFust: clampSpan(e, t.pt, t.fust),
    fustToUel: clampSpan(e, t.fust, t.uel),
    aboveUel: Math.max(0, e - t.uel),
  };
}

/**
 * Round a sum of `pence × basis points` terms to a whole penny by HMRC's rule: truncate to tenths
 * of a penny (the third decimal place of a pound), then round up only if that digit is 6 or more.
 */
export function roundNic(terms: readonly (readonly [number, number])[]): number {
  let numerator = 0n; // pence × bp; divide by 10000 for pence
  for (const [pence, bp] of terms) numerator += BigInt(pence) * BigInt(bp);
  const tenths = numerator / 1_000n; // truncated: tenths of a penny (inputs are non-negative)
  const pence = tenths / 10n;
  return Number(tenths % 10n >= 6n ? pence + 1n : pence);
}

export function calculateNic(
  earningsPence: number,
  t: NicThresholds,
  r: NicCategoryRates,
): NicResult {
  const b = nicBands(earningsPence, t);
  const employee =
    roundNic([[b.ptToFust + b.fustToUel, r.employeeMainBp]]) +
    roundNic([[b.aboveUel, r.employeeUpperBp]]);
  const employer =
    roundNic([
      [b.stToFust, r.employerToFustBp],
      [b.fustToUel, r.employerToUelBp],
    ]) + roundNic([[b.aboveUel, r.employerAboveUelBp]]);
  return {
    employeePence: employee,
    employerPence: employer,
    bands: b,
    reachedLel: earningsPence >= t.lel,
  };
}

const WEEKS_IN_PERIOD: Readonly<Record<PayFrequency, number>> = {
  weekly: 1,
  fortnightly: 2,
  four_weekly: 4,
  monthly: 1,
};

/**
 * A period threshold from an annual one (pounds), by the rule HMRC's guidance states: annual ×
 * weeks (or months) in the period ÷ 52 (or 12), rounded to the nearest pound for a one-week or
 * one-month period and up to the next pound otherwise. Used to check the published table.
 */
export function derivedNicThresholdPence(annualPounds: number, frequency: PayFrequency): number {
  const k = WEEKS_IN_PERIOD[frequency];
  const divisor = frequency === "monthly" ? 12 : 52;
  const numerator = annualPounds * k;
  const whole = Math.floor(numerator / divisor);
  const rem = numerator % divisor;
  let pounds = whole;
  if (rem !== 0) pounds = k === 1 ? (rem * 2 >= divisor ? whole + 1 : whole) : whole + 1;
  return pounds * 100;
}

/**
 * The earnings bands an RTI Full Payment Submission reports (RTI data item guide 2026-27, items
 * 82, 82A and 169), pence: earnings **at** the LEL (the LEL itself when earnings reach it, else
 * nothing), above the LEL up to and including the PT, and above the PT up to and including the UEL.
 */
export interface FpsNicBands {
  readonly atLel: number;
  readonly lelToPt: number;
  readonly ptToUel: number;
}

export function fpsNicBands(earningsPence: number, t: NicThresholds): FpsNicBands {
  const e = Math.max(0, earningsPence);
  if (e < t.lel) return { atLel: 0, lelToPt: 0, ptToUel: 0 };
  return {
    atLel: t.lel,
    lelToPt: Math.max(0, Math.min(e, t.pt) - t.lel),
    ptToUel: Math.max(0, Math.min(e, t.uel) - t.pt),
  };
}
