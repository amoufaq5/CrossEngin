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

/** Annual tax on an annual taxable amount (after social insurance), piastres. */
export function annualSalaryTax(annualTaxablePiastres: number): {
  readonly annualNetPounds: number;
  readonly annualTaxPiastres: number;
} {
  const net = Math.max(0, annualTaxablePiastres) - EG_PERSONAL_EXEMPTION_POUNDS * PIASTRES;
  const annualPounds = Math.max(0, Math.floor(net / PIASTRES));
  const rounded = Math.floor(annualPounds / EG_TAX_ROUNDING_POUNDS) * EG_TAX_ROUNDING_POUNDS;
  return { annualNetPounds: rounded, annualTaxPiastres: annualTaxPiastres(rounded) };
}

/** Tax for one month from the month's taxable pay after social insurance, piastres. */
export function monthlySalaryTax(monthlyTaxablePiastres: number): EgSalaryTax {
  const annual = annualSalaryTax(Math.max(0, monthlyTaxablePiastres) * 12);
  return {
    annualNetPounds: annual.annualNetPounds,
    annualTaxPiastres: annual.annualTaxPiastres,
    monthlyTaxPiastres: Math.floor((annual.annualTaxPiastres * 2 + 12) / 24),
  };
}

export interface EgIrregularPayTax {
  /** Tax on the month's regular pay, annualised as {@link monthlySalaryTax} does. */
  readonly regular: EgSalaryTax;
  /** Annual tax on the regular pay annualised plus the irregular pay once. */
  readonly annualWithIrregular: {
    readonly annualNetPounds: number;
    readonly annualTaxPiastres: number;
  };
  /** The irregular pay's tax, charged in full this month: the difference of the two annual taxes. */
  readonly irregularTaxPiastres: number;
}

/**
 * The difference method for irregular pay (a one-off bonus): the month's regular pay is annualised
 * as usual and taxed by twelfths; the irregular pay is added to the annualised regular pay once,
 * not twelve times, and its tax is the annual tax with it less the annual tax without it, withheld
 * in full in the month it is paid. Annualising a one-off amount with the month instead charges it
 * as if it recurred every month, which overstates the month's tax until the year-end settlement
 * (Income Tax Law No. 91 of 2005, art. 14) gives it back. See ADR-0618 for the source and its limits.
 */
export function irregularPayTax(
  regularMonthlyPiastres: number,
  irregularPiastres: number,
): EgIrregularPayTax {
  const regular = monthlySalaryTax(regularMonthlyPiastres);
  const annualWithIrregular = annualSalaryTax(
    Math.max(0, regularMonthlyPiastres) * 12 + Math.max(0, irregularPiastres),
  );
  return {
    regular,
    annualWithIrregular,
    irregularTaxPiastres: annualWithIrregular.annualTaxPiastres - regular.annualTaxPiastres,
  };
}
