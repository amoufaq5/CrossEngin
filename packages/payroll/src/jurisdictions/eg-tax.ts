import {
  EG_PERSONAL_EXEMPTION_POUNDS,
  EG_TAX_BANDS,
  EG_TAX_COLUMNS,
  EG_TAX_ROUNDING_POUNDS,
} from "./eg-rules.js";

/**
 * Egyptian salary tax. The month's taxable pay, after the employee's social insurance share, is
 * annualised (× 12); the annual personal exemption comes off; the result is rounded down to the
 * nearest ten pounds; the Law 7/2024 schedule — with the falling-bracket rule above 600,000 —
 * gives the annual tax; the month's tax is one twelfth of it, rounded half up to the piastre.
 */

const PIASTRES = 100;

/** Annual tax, piastres, on annual net income given in whole pounds (already rounded). */
export function annualTaxPiastres(annualNetPounds: number): number {
  if (annualNetPounds <= 0) return 0;
  const column = EG_TAX_COLUMNS.find(
    (c) => c.upToPounds === null || annualNetPounds <= c.upToPounds,
  )!;
  let tax = 0n; // pounds × basis points, i.e. units of 1/10000 of a pound
  let floor = 0;
  for (let i = 0; i < EG_TAX_BANDS.length; i += 1) {
    const band = EG_TAX_BANDS[i]!;
    if (i < column.mergedThrough) continue; // charged with the merged band
    const rateBp = band.rateBp;
    const top =
      band.upToPounds === null ? annualNetPounds : Math.min(band.upToPounds, annualNetPounds);
    const from = i === column.mergedThrough ? 0 : floor;
    if (top > from) tax += BigInt(top - from) * BigInt(rateBp);
    floor = band.upToPounds ?? floor;
    if (band.upToPounds === null || annualNetPounds <= band.upToPounds) break;
  }
  // 1/10000 of a pound → piastres is ÷ 100. Exact for income in multiples of ten pounds (every rate is a
  // multiple of 25 bp); rounded half up all the same.
  return Number((tax + 50n) / 100n);
}

export interface EgSalaryTax {
  readonly annualNetPounds: number;
  readonly annualTaxPiastres: number;
  readonly monthlyTaxPiastres: number;
}

/** Tax for one month from the month's taxable pay after social insurance, piastres. */
export function monthlySalaryTax(monthlyTaxablePiastres: number): EgSalaryTax {
  const annualPiastres =
    Math.max(0, monthlyTaxablePiastres) * 12 - EG_PERSONAL_EXEMPTION_POUNDS * PIASTRES;
  const annualPounds = Math.max(0, Math.floor(annualPiastres / PIASTRES));
  const rounded = Math.floor(annualPounds / EG_TAX_ROUNDING_POUNDS) * EG_TAX_ROUNDING_POUNDS;
  const annual = annualTaxPiastres(rounded);
  return {
    annualNetPounds: rounded,
    annualTaxPiastres: annual,
    monthlyTaxPiastres: Math.floor((annual * 2 + 12) / 24),
  };
}
