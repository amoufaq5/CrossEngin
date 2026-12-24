import { z } from "zod";
import {
  applyRate,
  PayrollRefusal,
  ruleSetFor,
  sumMinor,
  type CalculatedPayLine,
  type JurisdictionModule,
  type PayrollCalculationInput,
  type PayrollCalculationResult,
} from "../contract.js";
import {
  EG_2026_RULE_SET,
  EG_2026_SOCIAL_INSURANCE,
  EG_MARTYRS_FUND_RATE,
  EG_PERSONAL_EXEMPTION_POUNDS,
  EG_TAX_YEAR_2026,
} from "./eg-rules.js";
import { monthlySalaryTax } from "./eg-tax.js";

/**
 * Egyptian payroll for 2026, monthly: salary tax under Income Tax Law No. 91 of 2005 as amended by
 * Law No. 7 of 2024 (annualised from the month, after the employee's social insurance share and the
 * annual EGP 20,000 exemption), social insurance under Law No. 148 of 2019 on the insurable wage held
 * between the year's minimum and maximum, and the Martyrs' Fund contribution on gross salary. The
 * rule set is not verified against an official source; see its notes.
 *
 * Pay-line flags work as in the GB module: on a deduction, `taxable` / `insurable` mean it comes off
 * that base.
 *
 * Year-to-date keys (piastres), each previous + this month: gross_pay, taxable_pay (after social
 * insurance), tax_paid, social_insurance_employee, social_insurance_employer, martyrs_fund.
 */

export const EgPayrollFactsSchema = z
  .object({
    /** NOSI insurance number; required when the employee is insured. */
    insuranceNumber: z
      .string()
      .regex(/^[0-9A-Za-z-]{1,30}$/)
      .optional(),
    /** Covered by social insurance. False for, e.g., a foreign national with no reciprocity agreement. */
    insurable: z.boolean(),
    /** When set, no salary tax is withheld; the reason is shown on the payslip. */
    taxExemptReason: z.string().min(3).max(200).nullable().default(null),
  })
  .strict()
  .refine((f) => !f.insurable || f.insuranceNumber !== undefined, {
    message: "an insured employee needs an insuranceNumber",
    path: ["insuranceNumber"],
  });
export type EgPayrollFacts = z.infer<typeof EgPayrollFactsSchema>;

function refuse(code: ConstructorParameters<typeof PayrollRefusal>[0], message: string): never {
  throw new PayrollRefusal(code, message);
}

/** `EGP 1,234.56` from piastres. */
export function formatEgp(piastres: number): string {
  const abs = Math.abs(piastres);
  const pounds = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${piastres < 0 ? "-" : ""}EGP ${pounds}.${String(abs % 100).padStart(2, "0")}`;
}

function statutory(
  code: string,
  label: string,
  kind: CalculatedPayLine["kind"],
  amountMinor: number,
  basis: string,
  liability: CalculatedPayLine["liability"],
): CalculatedPayLine {
  return { code, label, kind, amountMinor, statutory: true, basis, liability };
}

function calculate(input: PayrollCalculationInput): PayrollCalculationResult {
  const { employee, period, lines } = input;
  if (employee.jurisdiction !== "EG")
    refuse("facts_invalid", `employee jurisdiction is ${employee.jurisdiction}, not EG`);
  if (input.currency !== "EGP")
    refuse("currency_mismatch", `EG payroll is calculated in EGP, not ${input.currency}`);
  if (period.frequency !== "monthly") refuse("period_invalid", "EG payroll is monthly");
  const ruleSet = ruleSetFor(egPayroll, period.payDate);
  if (period.taxYear !== EG_TAX_YEAR_2026.label) {
    refuse(
      "period_invalid",
      `pay date ${period.payDate} falls in tax year ${EG_TAX_YEAR_2026.label}, not ${period.taxYear}`,
    );
  }
  const payMonth = Number(period.payDate.slice(5, 7));
  if (period.periodNumber !== payMonth) {
    refuse(
      "period_invalid",
      `pay date ${period.payDate} is month ${payMonth}, but the period is numbered ${period.periodNumber}`,
    );
  }
  if (input.yearToDate.taxYear !== period.taxYear) {
    refuse(
      "period_invalid",
      `year-to-date figures are for ${input.yearToDate.taxYear}, not ${period.taxYear}`,
    );
  }
  const parsed = EgPayrollFactsSchema.safeParse(employee.jurisdictionFacts);
  if (!parsed.success) {
    refuse(
      "facts_invalid",
      `EG facts: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
    );
  }
  const facts = parsed.data;

  const earnings = lines.filter((l) => l.kind === "earning");
  const deductions = lines.filter((l) => l.kind === "deduction");
  const base = (flag: "taxable" | "insurable"): number =>
    sumMinor(earnings.filter((l) => l[flag]).map((l) => l.amountMinor)) -
    sumMinor(deductions.filter((l) => l[flag]).map((l) => l.amountMinor));
  const gross = sumMinor(earnings.map((l) => l.amountMinor));
  const warnings: string[] = [];

  const si = EG_2026_SOCIAL_INSURANCE;
  const wage = Math.max(0, base("insurable"));
  let insurableWage = 0;
  if (facts.insurable && wage > 0) {
    insurableWage = Math.min(
      Math.max(wage, si.minimumInsurableWagePiastres),
      si.maximumInsurableWagePiastres,
    );
    if (wage < si.minimumInsurableWagePiastres) {
      warnings.push(
        `insurable wage ${formatEgp(wage)} is below the 2026 minimum; contributions are on ${formatEgp(insurableWage)}`,
      );
    }
  } else if (facts.insurable) {
    warnings.push("no insurable wage this month, so no social insurance was calculated");
  }
  const siEmployee = applyRate(insurableWage, si.employeeRate);
  const siEmployer = applyRate(insurableWage, si.employerRate);
  const martyrs = applyRate(gross, EG_MARTYRS_FUND_RATE);

  const taxable = base("taxable") - siEmployee;
  const tax = facts.taxExemptReason === null ? monthlySalaryTax(taxable) : null;
  if (tax === null) warnings.push(`no salary tax withheld: ${facts.taxExemptReason}`);

  const out: CalculatedPayLine[] = lines.map((l) => ({
    code: l.code,
    label: l.label,
    kind: l.kind,
    amountMinor: l.amountMinor,
    statutory: false,
    basis: "entered",
    liability: l.kind === "deduction" ? "other_deduction" : null,
  }));
  out.push(
    statutory(
      "salary_tax",
      "Salary tax",
      "deduction",
      tax === null ? 0 : tax.monthlyTaxPiastres,
      tax === null
        ? `exempt: ${facts.taxExemptReason}`
        : `month's taxable pay ${formatEgp(Math.max(0, taxable))} × 12 less the ${formatEgp(EG_PERSONAL_EXEMPTION_POUNDS * 100)} exemption, ` +
            `rounded down to ten pounds: annual net ${formatEgp(tax.annualNetPounds * 100)}; annual tax ${formatEgp(tax.annualTaxPiastres)} ÷ 12`,
      "income_tax",
    ),
  );
  if (facts.insurable) {
    out.push(
      statutory(
        "social_insurance_employee",
        "Social insurance",
        "deduction",
        siEmployee,
        `11% of insurable wage ${formatEgp(insurableWage)}`,
        "social_insurance_employee",
      ),
    );
  }
  out.push(
    statutory(
      "martyrs_fund",
      "Martyrs' Fund",
      "deduction",
      martyrs,
      `0.05% of gross salary ${formatEgp(gross)}`,
      "other_statutory",
    ),
  );
  if (facts.insurable) {
    out.push(
      statutory(
        "social_insurance_employer",
        "Employer social insurance",
        "employer_contribution",
        siEmployer,
        `18.75% of insurable wage ${formatEgp(insurableWage)}`,
        "social_insurance_employer",
      ),
    );
  }

  const deductionTotal = sumMinor(
    out.filter((l) => l.kind === "deduction").map((l) => l.amountMinor),
  );
  const employerTotal = sumMinor(
    out.filter((l) => l.kind === "employer_contribution").map((l) => l.amountMinor),
  );
  const net = gross - deductionTotal;
  if (net < 0)
    refuse(
      "negative_net_pay",
      `deductions of ${formatEgp(deductionTotal)} exceed gross pay of ${formatEgp(gross)}`,
    );

  const ytd = input.yearToDate.figures;
  const figures: Record<string, number> = { ...ytd };
  const add = (key: string, value: number): void => {
    figures[key] = sumMinor([ytd[key] ?? 0, value]);
  };
  add("gross_pay", gross);
  add("taxable_pay", Math.max(0, taxable));
  add("tax_paid", tax === null ? 0 : tax.monthlyTaxPiastres);
  add("social_insurance_employee", siEmployee);
  add("social_insurance_employer", siEmployer);
  add("martyrs_fund", martyrs);

  return {
    jurisdiction: "EG",
    currency: "EGP",
    ruleSetId: ruleSet.id,
    lines: out,
    grossMinor: gross,
    netMinor: net,
    employerCostMinor: sumMinor([gross, employerTotal]),
    yearToDate: { taxYear: period.taxYear, figures },
    warnings,
  };
}

/** EG payroll rules for calendar year 2026. */
export const egPayroll: JurisdictionModule = {
  jurisdiction: "EG",
  currency: "EGP",
  implemented: true,
  ruleSets: [EG_2026_RULE_SET],
  factsSchema: EgPayrollFactsSchema,
  calculate,
};
