import { z } from "zod";
import {
  PayrollRefusal,
  ruleSetFor,
  sumMinor,
  type CalculatedPayLine,
  type JurisdictionModule,
  type PayrollCalculationInput,
  type PayrollCalculationResult,
} from "../contract.js";
import { formatBp, formatGbp } from "./gb-format.js";
import { calculateNic } from "./gb-nic.js";
import { calculatePaye, isUsableCode } from "./gb-paye.js";
import { calculatePension, PERCENT_PATTERN } from "./gb-pension.js";
import { payeTableFor } from "./gb-period.js";
import {
  GB_2026_27_NIC_RATES,
  GB_2026_27_NIC_THRESHOLDS,
  GB_2026_27_PAYE,
  GB_2026_27_RULE_SET,
  GB_2026_27_STUDENT_LOANS,
  GB_TAX_YEAR_2026_27,
  NI_CATEGORIES,
  STUDENT_LOAN_PLANS,
} from "./gb-rules.js";
import { loanDeductionPence, operatedPlan, periodicThresholdPence } from "./gb-student-loan.js";
import { formatTaxCode, parseTaxCode } from "./gb-tax-code.js";

/**
 * GB payroll for 2026-27: PAYE income tax (cumulative and week 1/month 1, every HMRC code form,
 * Scottish and Welsh bands), Class 1 NICs for every category letter, student and postgraduate
 * loans, and workplace pension contributions. RTI submission (FPS/EPS) and BACS files are out of
 * scope; a caller asking for a payment file is refused `payment_file_not_supported`.
 *
 * Pay lines: an earning's `taxable` / `insurable` / `pensionable` flags put it in the PAYE, NIC and
 * pension bases. On a deduction the same flags mean the deduction comes off that base before it is
 * charged (salary sacrifice, a pre-tax deduction); a plain post-tax deduction sets them all false.
 *
 * Year-to-date keys (pence), each carried forward as previous + this period:
 *   gross_pay, taxable_pay (pay for PAYE after net-pay pension), tax_paid (tax actually deducted),
 *   ni_earnings, ni_employee, ni_employer, student_loan, postgraduate_loan,
 *   pension_employee, pension_employer.
 * A cumulative code in any period numbered after the first needs `taxable_pay` and `tax_paid` present.
 */

const TAX_CODE_PATTERN = /^[A-Za-z0-9 ]{2,12}$/;

export const GbPayrollFactsSchema = z
  .object({
    taxCode: z.string().regex(TAX_CODE_PATTERN),
    niCategory: z.enum(NI_CATEGORIES),
    studentLoanPlans: z
      .array(z.enum(STUDENT_LOAN_PLANS))
      .max(STUDENT_LOAN_PLANS.length)
      .refine((plans) => new Set(plans).size === plans.length, {
        message: "a student loan plan is listed twice",
      })
      .default([]),
    postgraduateLoan: z.boolean().default(false),
    pension: z
      .object({
        scheme: z.enum(["none", "relief_at_source", "net_pay"]),
        employeePct: z.string().regex(PERCENT_PATTERN),
        employerPct: z.string().regex(PERCENT_PATTERN),
        basis: z.enum(["qualifying_earnings", "pensionable_pay"]),
      })
      .strict()
      .refine((p) => Number(p.employeePct) <= 100 && Number(p.employerPct) <= 100, {
        message: "a pension percentage exceeds 100",
      })
      .default({
        scheme: "none",
        employeePct: "0",
        employerPct: "0",
        basis: "qualifying_earnings",
      }),
    /** RTI payroll ID; up to 35 characters. */
    payrollId: z.string().min(1).max(35).optional(),
    /** Company director: NICs on an annual earnings period, which this module does not implement. */
    director: z.boolean().default(false),
  })
  .strict();
export type GbPayrollFacts = z.infer<typeof GbPayrollFactsSchema>;

function refuse(code: ConstructorParameters<typeof PayrollRefusal>[0], message: string): never {
  throw new PayrollRefusal(code, message);
}

function issuePaths(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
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
  if (employee.jurisdiction !== "GB")
    refuse("facts_invalid", `employee jurisdiction is ${employee.jurisdiction}, not GB`);
  if (input.currency !== "GBP")
    refuse("currency_mismatch", `GB payroll is calculated in GBP, not ${input.currency}`);
  const ruleSet = ruleSetFor(gbPayroll, period.payDate);
  if (period.taxYear !== GB_TAX_YEAR_2026_27.label) {
    refuse(
      "period_invalid",
      `pay date ${period.payDate} falls in tax year ${GB_TAX_YEAR_2026_27.label}, not ${period.taxYear}`,
    );
  }
  if (input.yearToDate.taxYear !== period.taxYear) {
    refuse(
      "period_invalid",
      `year-to-date figures are for ${input.yearToDate.taxYear}, not ${period.taxYear}`,
    );
  }

  const parsedFacts = GbPayrollFactsSchema.safeParse(employee.jurisdictionFacts);
  if (!parsedFacts.success) refuse("facts_invalid", `GB facts: ${issuePaths(parsedFacts.error)}`);
  const facts = parsedFacts.data;
  if (facts.director) {
    refuse(
      "facts_invalid",
      "directors' NICs use an annual earnings period, which the GB module does not implement",
    );
  }
  const code = parseTaxCode(facts.taxCode);
  if (code === null || !isUsableCode(code, GB_2026_27_PAYE))
    refuse("facts_invalid", "taxCode is not a code HMRC issues");

  const table = payeTableFor(period.frequency, period.payDate, GB_TAX_YEAR_2026_27.start);
  if (
    (period.frequency === "weekly" || period.frequency === "monthly") &&
    period.periodNumber !== table.taxPeriod
  ) {
    refuse(
      "period_invalid",
      `pay date ${period.payDate} is tax ${table.unit} ${table.taxPeriod}, but the period is numbered ${period.periodNumber}`,
    );
  }

  const ytd = input.yearToDate.figures;
  const cumulative = !code.nonCumulative && !table.extraWeek;
  if (
    cumulative &&
    period.periodNumber > 1 &&
    (ytd["taxable_pay"] === undefined || ytd["tax_paid"] === undefined)
  ) {
    refuse(
      "period_invalid",
      "a cumulative tax code needs taxable_pay and tax_paid to date after the first period",
    );
  }
  const prev = (key: string): number => ytd[key] ?? 0;

  const earnings = lines.filter((l) => l.kind === "earning");
  const deductions = lines.filter((l) => l.kind === "deduction");
  const base = (flag: "taxable" | "insurable" | "pensionable"): number =>
    sumMinor(earnings.filter((l) => l[flag]).map((l) => l.amountMinor)) -
    sumMinor(deductions.filter((l) => l[flag]).map((l) => l.amountMinor));
  const gross = sumMinor(earnings.map((l) => l.amountMinor));
  const niEarnings = Math.max(0, base("insurable"));
  const warnings: string[] = [];

  // Pension first: a net-pay arrangement comes off pay before PAYE.
  const pension = calculatePension(base("pensionable"), facts.pension, period.frequency);
  if (pension.belowMinimum) {
    warnings.push(
      "pension contributions on qualifying earnings are below the automatic-enrolment minimum (8% in total, at least 3% from the employer)",
    );
  }
  const netPayRelief = facts.pension.scheme === "net_pay" ? pension.employeeDeductionPence : 0;
  const taxablePay = base("taxable") - netPayRelief;

  const paye = calculatePaye({
    code,
    rules: GB_2026_27_PAYE,
    unit: table.unit,
    tableNumber: cumulative ? table.cumulativeNumber : table.nonCumulativeNumber,
    payPence: taxablePay,
    previousPayToDatePence: prev("taxable_pay"),
    previousTaxPaidPence: prev("tax_paid"),
    forceNonCumulative: table.extraWeek,
  });
  if (table.extraWeek)
    warnings.push(`tax week ${table.taxPeriod} payment taxed on the non-cumulative basis`);
  if (paye.regulatoryShortfallPence > 0) {
    warnings.push(
      `the 50% regulatory limit held tax back by ${formatGbp(paye.regulatoryShortfallPence)}` +
        (paye.cumulative ? "; it is recovered in later periods where the limit allows" : ""),
    );
  }

  const nicRates = GB_2026_27_NIC_RATES[facts.niCategory];
  const nicThresholds = GB_2026_27_NIC_THRESHOLDS[period.frequency];
  const nic = calculateNic(niEarnings, nicThresholds, nicRates);

  const plan = operatedPlan(facts.studentLoanPlans);
  if (facts.studentLoanPlans.length > 1) {
    warnings.push(
      `several student loan plans held; ${plan} (the lowest threshold) is operated until an SL1 says otherwise`,
    );
  }
  const planThreshold =
    plan === null
      ? 0
      : periodicThresholdPence(GB_2026_27_STUDENT_LOANS.thresholdsPounds[plan], period.frequency);
  const studentLoan =
    plan === null
      ? 0
      : loanDeductionPence(niEarnings, planThreshold, GB_2026_27_STUDENT_LOANS.planRate);
  const pglThreshold = periodicThresholdPence(
    GB_2026_27_STUDENT_LOANS.postgraduateThresholdPounds,
    period.frequency,
  );
  const postgraduate = facts.postgraduateLoan
    ? loanDeductionPence(niEarnings, pglThreshold, GB_2026_27_STUDENT_LOANS.postgraduateRate)
    : 0;

  const out: CalculatedPayLine[] = lines.map((l) => ({
    code: l.code,
    label: l.label,
    kind: l.kind,
    amountMinor: l.amountMinor,
    statutory: false,
    basis: "entered",
    liability: l.kind === "deduction" ? "other_deduction" : null,
  }));

  const taxBasis =
    `code ${formatTaxCode(code)}, ${paye.cumulative ? `cumulative ${table.unit} ${table.cumulativeNumber}` : "non-cumulative"}: ` +
    `${paye.explanation}; taxable pay ${paye.cumulative ? "to date " : ""}${formatGbp(paye.taxablePayPence)}` +
    (paye.taxThisPeriodPence < 0 ? `; refund of ${formatGbp(-paye.taxThisPeriodPence)}` : "");
  out.push(
    statutory(
      "income_tax",
      "Income tax (PAYE)",
      "deduction",
      paye.taxThisPeriodPence,
      taxBasis,
      "income_tax",
    ),
  );
  out.push(
    statutory(
      "ni_employee",
      "National Insurance",
      "deduction",
      nic.employeePence,
      `category ${facts.niCategory}: ${formatBp(nicRates.employeeMainBp)} on ${formatGbp(nic.bands.ptToFust + nic.bands.fustToUel)} ` +
        `above ${formatGbp(nicThresholds.pt)}, ${formatBp(nicRates.employeeUpperBp)} on ${formatGbp(nic.bands.aboveUel)} above ${formatGbp(nicThresholds.uel)}`,
      "social_insurance_employee",
    ),
  );
  if (plan !== null) {
    out.push(
      statutory(
        "student_loan",
        `Student loan (${plan.replace("plan", "Plan ")})`,
        "deduction",
        studentLoan,
        `9% of earnings above ${formatGbp(planThreshold)}, rounded down to the pound`,
        "student_loan",
      ),
    );
  }
  if (facts.postgraduateLoan) {
    out.push(
      statutory(
        "postgraduate_loan",
        "Postgraduate loan",
        "deduction",
        postgraduate,
        `6% of earnings above ${formatGbp(pglThreshold)}, rounded down to the pound`,
        "student_loan",
      ),
    );
  }
  if (facts.pension.scheme !== "none") {
    const where =
      facts.pension.basis === "qualifying_earnings" ? "qualifying earnings" : "pensionable pay";
    out.push(
      statutory(
        "pension_employee",
        "Pension",
        "deduction",
        pension.employeeDeductionPence,
        facts.pension.scheme === "net_pay"
          ? `${facts.pension.employeePct}% of ${where} ${formatGbp(pension.basePence)}, deducted before tax (net pay arrangement)`
          : `${facts.pension.employeePct}% of ${where} ${formatGbp(pension.basePence)} is ${formatGbp(pension.employeeGrossPence)}; 80% deducted from net pay (relief at source)`,
        "pension_employee",
      ),
    );
  }
  out.push(
    statutory(
      "ni_employer",
      "Employer National Insurance",
      "employer_contribution",
      nic.employerPence,
      `category ${facts.niCategory}: on ${formatGbp(nic.bands.stToFust + nic.bands.fustToUel + nic.bands.aboveUel)} above ${formatGbp(nicThresholds.st)}`,
      "social_insurance_employer",
    ),
  );
  if (facts.pension.scheme !== "none") {
    out.push(
      statutory(
        "pension_employer",
        "Employer pension",
        "employer_contribution",
        pension.employerPence,
        `${facts.pension.employerPct}% of ${formatGbp(pension.basePence)}`,
        "pension_employer",
      ),
    );
    if (pension.reliefAtSourcePence > 0) {
      out.push(
        statutory(
          "pension_tax_relief",
          "Pension tax relief claimed by the scheme",
          "information",
          pension.reliefAtSourcePence,
          "basic-rate relief the scheme claims from HMRC under relief at source",
          null,
        ),
      );
    }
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
      `deductions of ${formatGbp(deductionTotal)} exceed gross pay of ${formatGbp(gross)}`,
    );

  const figures: Record<string, number> = { ...ytd };
  const add = (key: string, value: number): void => {
    figures[key] = sumMinor([prev(key), value]);
  };
  add("gross_pay", gross);
  figures["taxable_pay"] = paye.payToDatePence;
  figures["tax_paid"] = paye.taxPaidToDatePence;
  add("ni_earnings", niEarnings);
  add("ni_employee", nic.employeePence);
  add("ni_employer", nic.employerPence);
  add("student_loan", studentLoan);
  add("postgraduate_loan", postgraduate);
  add("pension_employee", pension.employeeDeductionPence);
  add("pension_employer", pension.employerPence);

  return {
    jurisdiction: "GB",
    currency: "GBP",
    ruleSetId: ruleSet.id,
    lines: out,
    grossMinor: gross,
    netMinor: net,
    employerCostMinor: sumMinor([gross, employerTotal]),
    yearToDate: { taxYear: period.taxYear, figures },
    warnings,
  };
}

/** GB payroll rules for tax year 2026-27. */
export const gbPayroll: JurisdictionModule = {
  jurisdiction: "GB",
  currency: "GBP",
  implemented: true,
  ruleSets: [GB_2026_27_RULE_SET],
  factsSchema: GbPayrollFactsSchema,
  calculate,
};
