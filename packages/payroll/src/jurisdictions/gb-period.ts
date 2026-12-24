import type { PayFrequency } from "../contract.js";

/**
 * Which PAYE table a pay date uses. The UK tax year starts on 6 April; tax week 1 is 6–12 April and
 * tax month 1 is 6 April – 5 May. A cumulative code uses the tables for the tax week (or month) in
 * which the pay date falls, whatever the pay interval (CWG2). A pay date in week 53 — or, for a
 * fortnightly or four-weekly payroll, the period that runs into it (weeks 54 and 56) — is taxed
 * non-cumulatively on the week 1, 2 or 4 tables (spec 14.1).
 */

function dayNumber(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

export function taxWeekOf(payDate: string, taxYearStart: string): number {
  return Math.floor((dayNumber(payDate) - dayNumber(taxYearStart)) / 7) + 1;
}

export function taxMonthOf(payDate: string): number {
  const [, m, d] = payDate.split("-").map(Number) as [number, number, number];
  const shifted = d >= 6 ? m - 4 : m - 5;
  return (((shifted % 12) + 12) % 12) + 1;
}

export const WEEKS_PER_PERIOD: Readonly<Record<Exclude<PayFrequency, "monthly">, number>> = {
  weekly: 1,
  fortnightly: 2,
  four_weekly: 4,
};

export interface PayeTable {
  readonly unit: "week" | "month";
  /** Table number: tax week/month for a cumulative code, weeks/months in the period for week 1/month 1. */
  readonly cumulativeNumber: number;
  readonly nonCumulativeNumber: number;
  /** A week 53/54/56 payment: operate non-cumulatively whatever the code says. */
  readonly extraWeek: boolean;
  /** The tax week or month the pay date falls in. */
  readonly taxPeriod: number;
}

export function payeTableFor(
  frequency: PayFrequency,
  payDate: string,
  taxYearStart: string,
): PayeTable {
  if (frequency === "monthly") {
    const month = taxMonthOf(payDate);
    return {
      unit: "month",
      cumulativeNumber: month,
      nonCumulativeNumber: 1,
      extraWeek: false,
      taxPeriod: month,
    };
  }
  const week = taxWeekOf(payDate, taxYearStart);
  const k = WEEKS_PER_PERIOD[frequency];
  return {
    unit: "week",
    cumulativeNumber: Math.min(week, 52),
    nonCumulativeNumber: k,
    extraWeek: week > 52,
    taxPeriod: week,
  };
}
