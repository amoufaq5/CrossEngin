import { applyRate, type PayFrequency } from "../contract.js";
import {
  GB_2026_27_QUALIFYING_EARNINGS,
  GB_PENSION_MINIMUM,
  GB_RELIEF_AT_SOURCE_NET_RATE,
} from "./gb-rules.js";

/**
 * Workplace pension contributions. The member's percentage is the gross contribution, as automatic
 * enrolment states it. Under a net pay arrangement it is deducted before tax (it reduces pay for
 * PAYE, not for NICs). Under relief at source the member pays 80 % of it from net pay and the scheme
 * claims the 20 % basic-rate relief from HMRC. No statute fixes the rounding of a contribution; each
 * is rounded to the nearest penny, half up.
 */

export type PensionScheme = "none" | "relief_at_source" | "net_pay";
export type PensionBasis = "qualifying_earnings" | "pensionable_pay";

export interface PensionFacts {
  readonly scheme: PensionScheme;
  /** Percent, as a decimal string: "5" or "4.5". */
  readonly employeePct: string;
  readonly employerPct: string;
  readonly basis: PensionBasis;
}

export interface PensionResult {
  readonly basePence: number;
  /** Gross member contribution. */
  readonly employeeGrossPence: number;
  /** What leaves the member's pay: the gross under net pay, 80 % of it under relief at source. */
  readonly employeeDeductionPence: number;
  /** Relief the scheme claims from HMRC (relief at source only). */
  readonly reliefAtSourcePence: number;
  readonly employerPence: number;
  /** True when, on qualifying earnings, the contributions fall short of the statutory minimum. */
  readonly belowMinimum: boolean;
}

export const PERCENT_PATTERN = /^(\d{1,3})(?:\.(\d{1,4}))?$/;

/** `"5"` → `"0.05"`, `"4.5"` → `"0.045"`, exactly. */
export function percentToRate(pct: string): string {
  const m = PERCENT_PATTERN.exec(pct);
  if (m === null) throw new RangeError(`percentage ${pct} is not a non-negative decimal`);
  const fraction = m[2] ?? "";
  const scale = fraction.length + 2;
  const digits = `${m[1]!}${fraction}`.padStart(scale + 1, "0");
  return `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

/** A percentage string in ten-thousandths of a percent, exactly. */
function scaledPercent(p: string): bigint {
  const m = PERCENT_PATTERN.exec(p);
  if (m === null) throw new RangeError(`percentage ${p} is not a non-negative decimal`);
  return BigInt(m[1]!) * 10_000n + BigInt((m[2] ?? "").padEnd(4, "0"));
}

function percentAtLeast(a: string, b: string): boolean {
  return scaledPercent(a) >= scaledPercent(b);
}

export function sumPercent(a: string, b: string): string {
  const total = scaledPercent(a) + scaledPercent(b);
  const whole = total / 10_000n;
  const frac = (total % 10_000n).toString().padStart(4, "0").replace(/0+$/, "");
  return frac.length === 0 ? whole.toString() : `${whole}.${frac}`;
}

export function pensionBasePence(
  pensionablePence: number,
  basis: PensionBasis,
  frequency: PayFrequency,
): number {
  const pay = Math.max(0, pensionablePence);
  if (basis === "pensionable_pay") return pay;
  const band = GB_2026_27_QUALIFYING_EARNINGS[frequency];
  return Math.max(0, Math.min(pay, band.upper) - band.lower);
}

export function calculatePension(
  pensionablePence: number,
  facts: PensionFacts,
  frequency: PayFrequency,
): PensionResult {
  if (facts.scheme === "none") {
    return {
      basePence: 0,
      employeeGrossPence: 0,
      employeeDeductionPence: 0,
      reliefAtSourcePence: 0,
      employerPence: 0,
      belowMinimum: false,
    };
  }
  const base = pensionBasePence(pensionablePence, facts.basis, frequency);
  const gross = applyRate(base, percentToRate(facts.employeePct));
  const deduction =
    facts.scheme === "relief_at_source" ? applyRate(gross, GB_RELIEF_AT_SOURCE_NET_RATE) : gross;
  const employer = applyRate(base, percentToRate(facts.employerPct));
  const belowMinimum =
    facts.basis === "qualifying_earnings" &&
    (!percentAtLeast(facts.employerPct, GB_PENSION_MINIMUM.employerPct) ||
      !percentAtLeast(
        sumPercent(facts.employeePct, facts.employerPct),
        GB_PENSION_MINIMUM.totalPct,
      ));
  return {
    basePence: base,
    employeeGrossPence: gross,
    employeeDeductionPence: deduction,
    reliefAtSourcePence: gross - deduction,
    employerPence: employer,
    belowMinimum,
  };
}
