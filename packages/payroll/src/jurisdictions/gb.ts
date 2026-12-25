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
import { gbBacsStandard18File } from "./gb-bacs.js";
import { directorEarningsPeriod } from "./gb-director.js";
import { formatBp, formatGbp } from "./gb-format.js";
import { calculateNic, fpsNicBands, type FpsNicBands } from "./gb-nic.js";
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
import { GbRtiFactsSchema } from "./gb-rti-facts.js";
import { GB_RTI_FPS_FORMAT, gbRtiFpsDocument } from "./gb-rti-fps.js";
import { formatTaxCode, parseTaxCode } from "./gb-tax-code.js";

/**
 * GB payroll for 2026-27: PAYE income tax (cumulative and week 1/month 1, every HMRC code form,
 * Scottish and Welsh bands), Class 1 NICs for every category letter, student and postgraduate
 * loans, workplace pension contributions, and a company director's NICs on an annual or pro-rata
 * annual earnings period. The payment file is a Bacs Standard 18 credit file, and the `rti_fps`
 * filing builds the run's RTI Full Payment Submission as a document to download (ADR-0618);
 * nothing here submits anything to HMRC or a bank.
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
 *
 * The FPS's NI bands to date are carried too: ni_at_lel, ni_lel_to_pt, ni_pt_to_uel. They are
 * written only when the previous figures are known (present, or nothing earned for NI yet this year),
 * so a mid-year start with no opening figures leaves them absent and the FPS refuses rather than
 * reporting bands that count from the first payslip. A director's earnings period also carries
 * director_ni_earnings, director_ni_employee and director_ni_employer.
 *
 * Two information lines show this period's taxable pay and earnings for NI, as a UK payslip does;
 * the FPS reads them for its in-period figures.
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
    /** Company director: Class 1 NICs on an annual (or pro-rata annual) earnings period. */
    director: z.boolean().default(false),
    /** Date of appointment as director; one in the tax year gives a pro-rata earnings period. */
    directorSince: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
    /** Facts the RTI Full Payment Submission carries; see {@link GbRtiFactsSchema}. */
    rti: GbRtiFactsSchema.optional(),
  })
  .strict()
  .refine((f) => f.directorSince === undefined || f.director, {
    message: "directorSince is set but director is not",
    path: ["directorSince"],
  });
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
  const directorPeriod = facts.director
    ? directorEarningsPeriod(facts.directorSince, period.payDate, GB_TAX_YEAR_2026_27.start)
    : null;
  const nicThresholds =
    directorPeriod === null
      ? GB_2026_27_NIC_THRESHOLDS[period.frequency]
      : directorPeriod.thresholds;
  let nic: ReturnType<typeof calculateNic>;
  let nicEmployee: number;
  let nicEmployer: number;
  let directorEarningsBefore = 0;
  let directorEarningsAfter = 0;
  if (directorPeriod === null) {
    nic = calculateNic(niEarnings, nicThresholds, nicRates);
    nicEmployee = nic.employeePence;
    nicEmployer = nic.employerPence;
  } else {
    // A director appointed this tax year starts the earnings period with nothing; anyone else
    // needs the figures to date, since NICs due this period are due to date less paid to date.
    const appointedThisYear = directorPeriod.appointmentWeek !== null;
    const known = ytd["director_ni_earnings"] !== undefined;
    if (!known && !appointedThisYear && prev("ni_earnings") > 0) {
      refuse(
        "period_invalid",
        "a director's NICs need director_ni_earnings, director_ni_employee and director_ni_employer to date after their first payment of the year",
      );
    }
    directorEarningsBefore = prev("director_ni_earnings");
    directorEarningsAfter = sumMinor([directorEarningsBefore, niEarnings]);
    nic = calculateNic(directorEarningsAfter, nicThresholds, nicRates);
    nicEmployee = nic.employeePence - prev("director_ni_employee");
    nicEmployer = nic.employerPence - prev("director_ni_employer");
  }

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
  const bandText =
    `${formatBp(nicRates.employeeMainBp)} on ${formatGbp(nic.bands.ptToFust + nic.bands.fustToUel)} ` +
    `above ${formatGbp(nicThresholds.pt)}, ${formatBp(nicRates.employeeUpperBp)} on ${formatGbp(nic.bands.aboveUel)} above ${formatGbp(nicThresholds.uel)}`;
  const directorText =
    directorPeriod === null
      ? ""
      : `director, ${directorPeriod.kind === "annual" ? "annual" : `pro-rata annual (${directorPeriod.weeks} weeks)`} earnings period: ` +
        `due to date on ${formatGbp(directorEarningsAfter)} is `;
  out.push(
    statutory(
      "ni_employee",
      "National Insurance",
      "deduction",
      nicEmployee,
      directorPeriod === null
        ? `category ${facts.niCategory}: ${bandText}`
        : `category ${facts.niCategory}, ${directorText}${formatGbp(nic.employeePence)} (${bandText}), less ${formatGbp(prev("director_ni_employee"))} paid to date`,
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
      nicEmployer,
      `category ${facts.niCategory}: on ${formatGbp(nic.bands.stToFust + nic.bands.fustToUel + nic.bands.aboveUel)} above ${formatGbp(nicThresholds.st)}` +
        (directorPeriod === null
          ? ""
          : `, ${directorText}${formatGbp(nic.employerPence)}, less ${formatGbp(prev("director_ni_employer"))} paid to date`),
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

  out.push(
    statutory(
      "taxable_pay",
      "Taxable pay this period",
      "information",
      taxablePay,
      facts.pension.scheme === "net_pay"
        ? "pay subject to tax after the net pay arrangement pension contribution"
        : "pay subject to tax",
      null,
    ),
    statutory(
      "ni_earnings",
      "Earnings for National Insurance this period",
      "information",
      niEarnings,
      "pay subject to Class 1 National Insurance",
      null,
    ),
  );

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
  add("ni_employee", nicEmployee);
  add("ni_employer", nicEmployer);
  if (directorPeriod !== null) {
    figures["director_ni_earnings"] = directorEarningsAfter;
    add("director_ni_employee", nicEmployee);
    add("director_ni_employer", nicEmployer);
  }
  // The FPS's NI bands to date: this payment's share, which for a director is the change in the
  // bands of the cumulative earnings at the earnings period's thresholds.
  const bandsKnown = ytd["ni_at_lel"] !== undefined || prev("ni_earnings") === 0;
  if (bandsKnown) {
    const delta: FpsNicBands =
      directorPeriod === null
        ? fpsNicBands(niEarnings, nicThresholds)
        : bandDelta(
            fpsNicBands(directorEarningsBefore, nicThresholds),
            fpsNicBands(directorEarningsAfter, nicThresholds),
          );
    add("ni_at_lel", delta.atLel);
    add("ni_lel_to_pt", delta.lelToPt);
    add("ni_pt_to_uel", delta.ptToUel);
  } else {
    warnings.push(
      "NI earnings bands to date are unknown (earlier pay this year has no ni_at_lel, ni_lel_to_pt or ni_pt_to_uel); set them in the opening year-to-date before an RTI Full Payment Submission can be built",
    );
  }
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

function bandDelta(before: FpsNicBands, after: FpsNicBands): FpsNicBands {
  return {
    atLel: after.atLel - before.atLel,
    lelToPt: after.lelToPt - before.lelToPt,
    ptToUel: after.ptToUel - before.ptToUel,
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
  paymentFile: gbBacsStandard18File,
  filings: { [GB_RTI_FPS_FORMAT]: gbRtiFpsDocument },
};
