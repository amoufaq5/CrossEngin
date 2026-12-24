import { applyRate, type PayFrequency } from "../contract.js";
import { GB_2026_27_STUDENT_LOANS, type StudentLoanPlan } from "./gb-rules.js";

/**
 * Student and postgraduate loan deductions by HMRC's payroll technical specification (collection of
 * student loans from 6 April 2026): periodic threshold = annual threshold ÷ pay periods in the year,
 * rounded down to the penny; deduction = (earnings − threshold) × rate, rounded down to the pound.
 * Non-cumulative. Earnings are the gross pay used for secondary Class 1 NICs. Only one student loan
 * plan is operated even when several are held; with no SL1 saying which, the plan with the lowest
 * threshold is used (special rules for student loans). A postgraduate loan is deducted alongside.
 */

const PERIODS_PER_YEAR: Readonly<Record<PayFrequency, number>> = {
  weekly: 52,
  fortnightly: 26,
  four_weekly: 13,
  monthly: 12,
};

export function periodicThresholdPence(annualPounds: number, frequency: PayFrequency): number {
  return Math.floor((annualPounds * 100) / PERIODS_PER_YEAR[frequency]);
}

export function loanDeductionPence(
  earningsPence: number,
  thresholdPence: number,
  rate: string,
): number {
  if (earningsPence <= thresholdPence) return 0;
  const raw = applyRate(earningsPence - thresholdPence, rate, "down");
  return Math.floor(raw / 100) * 100;
}

/** The plan operated: the one with the lowest threshold among those held. */
export function operatedPlan(plans: readonly StudentLoanPlan[]): StudentLoanPlan | null {
  let best: StudentLoanPlan | null = null;
  for (const p of plans) {
    if (
      best === null ||
      GB_2026_27_STUDENT_LOANS.thresholdsPounds[p] < GB_2026_27_STUDENT_LOANS.thresholdsPounds[best]
    )
      best = p;
  }
  return best;
}
