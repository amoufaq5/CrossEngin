import { z } from "zod";
import {
  enteredBase,
  enteredNet,
  PayrollRefusal,
  ruleSetFor,
  sumMinor,
  type CalculatedPayLine,
  type JurisdictionModule,
  type PayLineInput,
  type PayFrequency,
  type PayrollCalculationInput,
  type PayrollCalculationResult,
} from "../contract.js";
import { GB_RTI_FPS_GOVTALK_FORMAT, gbRtiFpsGovTalkDocument } from "./gb-govtalk.js";
import { gbBacsStandard18File } from "./gb-bacs.js";
import { directorEarningsPeriod, directorshipYear, type DirectorshipSpan } from "./gb-director.js";
import { formatBp, formatGbp } from "./gb-format.js";
import { calculateNic, fpsNicBands, nicBands, type FpsNicBands } from "./gb-nic.js";
import {
  addLetterFigures,
  letterOrderKey,
  lettersPresent,
  letterSplitKnown,
  readLetterFigures,
  stackDirectorNic,
  writeLetterFigures,
  ZERO_LETTER_FIGURES,
  type LetterFigures,
  type StackSegment,
} from "./gb-ni-letters.js";
import { gbFilingFacts } from "./gb-filing-facts.js";
import { calculatePaye, isUsableCode } from "./gb-paye.js";
import { calculatePension, PERCENT_PATTERN } from "./gb-pension.js";
import { payeTableFor, WEEKS_PER_PERIOD } from "./gb-period.js";
import {
  GB_2026_27_NIC_RATES,
  GB_2026_27_NIC_THRESHOLDS,
  GB_2026_27_PAYE,
  GB_2026_27_RULE_SET,
  GB_2026_27_STUDENT_LOANS,
  GB_TAX_YEAR_2026_27,
  NI_CATEGORIES,
  STUDENT_LOAN_PLANS,
  type NiCategory,
  type NicCategoryRates,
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

/**
 * The pay line code that marks earnings for a directorship as such (ADR-0644). Under CA44 2026-27
 * paragraph 34 such earnings paid in the tax year the directorship ended are a director's earnings
 * like any other; paid in a later tax year (paragraph 35) they have NICs of their own on an annual
 * earnings period, which this payroll refuses by name (`former_directorship_earnings_unsupported`)
 * rather than add to the year's other pay.
 */
export const GB_FORMER_DIRECTORSHIP_EARNINGS_CODE = "former_directorship_earnings";

const TAX_CODE_PATTERN = /^[A-Za-z0-9 ]{2,12}$/;
const ISO_DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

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
    directorSince: ISO_DAY.optional(),
    /**
     * The last day of the directorship, when it ends and the person stays an employee (ADR-0634).
     * It is not a leaving date: the employment goes on. HMRC CA44 2026-27: the earnings period does
     * not change when a director resigns (paragraph 26), and earnings paid for the rest of the tax
     * year, as an employee too, are assessed on the director's earnings period (paragraph 34); under
     * the alternative arrangement, the payment in the period the directorship ends is the last
     * payment of the directorship, which is reassessed on the annual basis (paragraph 7). A date
     * before the tax year means the person is not a director in it.
     */
    directorUntil: ISO_DAY.optional(),
    /**
     * How a director's NICs are paid in the year (ADR-0625). `standard`: on the annual (or pro-rata
     * annual) earnings period at every payment. `alternative`: the arrangement of regulation 8(6)
     * (HMRC CA44 2026-27, paragraphs 6 to 9), which the director must agree to — NICs on account at
     * each payment on the ordinary period thresholds, reassessed on the annual basis at the last
     * payment of the tax year or of the directorship. Switching an alternative director to `standard`
     * during the year is the early reassessment CA44 paragraph 8 allows; the other way is refused.
     * HMRC gives an early reassessment no path of its own: after it "you must then continue to use
     * the appropriate annual (or pro rata annual) earnings period rules ... for the rest of that tax
     * year", which is the standard method, and the FPS still reports `AL` for the year (ADR-0634).
     */
    directorNicMethod: z.enum(["standard", "alternative"]).default("standard"),
    /**
     * Every directorship with the company, in order, when there is more than one: a director who
     * resigns and is reappointed (ADR-0644). Each span has the day it began (`since`, absent only on
     * the first, for one that began before anything here records) and its last day (`until`, absent
     * only on the last, while it goes on). It replaces `directorSince` and `directorUntil`, which stay
     * readable as the one-span form and may not be given beside it. The first appointment that
     * reaches a tax year decides that year's earnings period, a reappointment in the same year
     * included (CA44 2026-27, paragraph 27); a directorship ending under the alternative arrangement
     * is reassessed at its last payment (paragraph 7), and the annual (or pro-rata annual) basis then
     * holds for the rest of the year, through a reappointment (paragraph 34).
     */
    directorships: z
      .array(
        z
          .object({ since: ISO_DAY.optional(), until: ISO_DAY.optional() })
          .strict()
          .refine((s) => s.since === undefined || s.until === undefined || s.until >= s.since, {
            message: "a directorship ends before it begins",
            path: ["until"],
          }),
      )
      .min(1)
      .max(8)
      .optional(),
    /**
     * The tax year (as `2026-27`) in which an alternative director's NICs were reassessed early
     * (CA44 2026-27, paragraph 8; ADR-0644). From the next payment of that year to its end the annual
     * (or pro-rata annual) earnings period applies, which is what switching to `standard` did; the
     * method stays `alternative`, so a later tax year goes back to paying on account as the director
     * agreed, unless the officer changes it. A year later than the payment's is refused.
     */
    directorEarlyReassessment: z
      .string()
      .regex(/^\d{4}-\d{2}$/)
      .optional(),
    /** Facts the RTI Full Payment Submission carries; see {@link GbRtiFactsSchema}. */
    rti: GbRtiFactsSchema.optional(),
  })
  .strict()
  .refine((f) => f.directorSince === undefined || f.director, {
    message: "directorSince is set but director is not",
    path: ["directorSince"],
  })
  .refine((f) => f.directorNicMethod === "standard" || f.director, {
    message: "directorNicMethod is alternative but director is not set",
    path: ["directorNicMethod"],
  })
  .refine((f) => f.directorUntil === undefined || f.director, {
    message: "directorUntil is set but director is not",
    path: ["directorUntil"],
  })
  .refine(
    (f) =>
      f.directorUntil === undefined ||
      f.directorSince === undefined ||
      f.directorUntil >= f.directorSince,
    { message: "directorUntil is before directorSince", path: ["directorUntil"] },
  )
  .refine((f) => f.directorships === undefined || f.director, {
    message: "directorships is set but director is not",
    path: ["directorships"],
  })
  .refine(
    (f) =>
      f.directorships === undefined ||
      (f.directorSince === undefined && f.directorUntil === undefined),
    {
      message:
        "give either directorships or directorSince and directorUntil, not both: directorships replaces them",
      path: ["directorships"],
    },
  )
  .refine((f) => f.directorships === undefined || spansInOrder(f.directorships), {
    message:
      "directorships must be in order and not overlap: every one after the first begins (since) after the one before it ended (until)",
    path: ["directorships"],
  })
  .refine(
    (f) =>
      f.directorEarlyReassessment === undefined ||
      (f.director && f.directorNicMethod === "alternative"),
    {
      message:
        "directorEarlyReassessment is for a director on the alternative arrangement (directorNicMethod alternative)",
      path: ["directorEarlyReassessment"],
    },
  );

function spansInOrder(spans: readonly DirectorshipSpan[]): boolean {
  for (let i = 1; i < spans.length; i += 1) {
    const before = spans[i - 1]!.until;
    const since = spans[i]!.since;
    if (before === undefined || since === undefined || since <= before) return false;
  }
  return true;
}

/** A person's directorships as spans: the `directorships` list, or the one span the two dates give. */
export function gbDirectorshipSpans(facts: GbPayrollFacts): readonly DirectorshipSpan[] {
  if (!facts.director) return [];
  return facts.directorships ?? [{ since: facts.directorSince, until: facts.directorUntil }];
}

/**
 * The pay lines that name their directorship (ADR-0655), checked against the facts' spans: a line
 * naming a span the facts do not list is refused `directorship_span_unknown`; a deduction, or a span
 * that has not begun by the payment, is `facts_invalid`; and a span that ended before the tax year
 * makes the earnings paragraph 35's, refused `former_directorship_earnings_unsupported` under the
 * reserved code and `former_directorship_earnings_uncoded` under an ordinary one, so the rule decides
 * them rather than a warning. Returns the lines that named a span reaching the year, which are a
 * director's pay (CA44 2026-27, paragraph 34) whatever their code.
 */
function checkNamedDirectorships(
  lines: readonly PayLineInput[],
  spans: readonly DirectorshipSpan[],
  payDate: string,
): ReadonlySet<PayLineInput> {
  const named = new Set<PayLineInput>();
  for (const line of lines) {
    const position = line.directorship;
    if (position === undefined) continue;
    const span = spans[position - 1];
    if (span === undefined) {
      refuse(
        "directorship_span_unknown",
        spans.length === 0
          ? `the line ${line.code} names directorship ${position.toString()}, and this employee's facts record no directorship`
          : `the line ${line.code} names directorship ${position.toString()}, and this employee's facts list ${spans.length.toString()}: name a directorship by its position in the directorships list (1 for the first), or record it there first`,
      );
    }
    if (line.kind !== "earning") {
      refuse(
        "facts_invalid",
        `the line ${line.code} is a deduction and names a directorship; only earnings are paid for a directorship`,
      );
    }
    if (span.since !== undefined && span.since > payDate) {
      refuse(
        "facts_invalid",
        `the line ${line.code} names directorship ${position.toString()}, which begins on ${span.since}, after this payment's date ${payDate}`,
      );
    }
    if (span.until !== undefined && span.until < GB_TAX_YEAR_2026_27.start) {
      if (line.code === GB_FORMER_DIRECTORSHIP_EARNINGS_CODE) {
        refuse(
          "former_directorship_earnings_unsupported",
          `the line ${line.code} is earnings for directorship ${position.toString()}, which ended on ${span.until}, before this tax year; CA44 2026-27 paragraph 35 says their NICs are worked out on an annual earnings period separately from all other pay, which this payroll does not calculate or report: pay those earnings outside this run and work out their NICs by that rule`,
        );
      }
      refuse(
        "former_directorship_earnings_uncoded",
        `the line ${line.code} names directorship ${position.toString()}, which ended on ${span.until}, before this tax year, and is entered under an ordinary earning code; earnings for a former directorship are not ordinary pay (CA44 2026-27, paragraph 35): pay them outside this run and work out their NICs by that rule, or, if the line is not for that directorship, correct the directorship it names`,
      );
    }
    named.add(line);
  }
  return named;
}

/**
 * The NIC method a director's facts give for one tax year (ADR-0644): `alternative` pays on account
 * until it is reassessed, `standard` (or an alternative reassessed early in that year) uses the
 * annual earnings period. `reassessedEarly` is true only in the year `directorEarlyReassessment`
 * names, so a later year goes back to paying on account.
 */
export function gbDirectorNicMethodFor(
  facts: Pick<GbPayrollFacts, "directorNicMethod" | "directorEarlyReassessment">,
  taxYear: string,
): { readonly method: "standard" | "alternative"; readonly reassessedEarly: boolean } {
  return {
    method: facts.directorNicMethod,
    reassessedEarly:
      facts.directorNicMethod === "alternative" && facts.directorEarlyReassessment === taxYear,
  };
}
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

  const firstOfEmployment = isFirstPaymentOfEmployment(input.yearToDate.figures);
  const earlier = input.earlierEmployment ?? null;
  if (earlier !== null) {
    // A re-hire in the same tax year is a new employment: HMRC wants a payroll ID it has not seen,
    // and this employment's figures start again (RTI data item guide 2026-27, item 38).
    const earlierId =
      earlier.payrollId ?? (earlier.filingFacts as { payrollId?: unknown } | null)?.payrollId;
    if (facts.payrollId === undefined) {
      refuse(
        "facts_invalid",
        "this employee was employed earlier in the tax year: give the new employment a payrollId HMRC has not seen",
      );
    }
    if (earlierId === facts.payrollId) {
      refuse(
        "facts_invalid",
        "payrollId is the earlier employment's in this tax year: a new employment needs a new payroll ID",
      );
    }
    if (earlier.yearToDate.taxYear !== period.taxYear) {
      refuse(
        "period_invalid",
        `the earlier employment's figures are for ${earlier.yearToDate.taxYear}`,
      );
    }
  }
  // A payroll ID changed within one employment is reported once, on the FPS of the first payment
  // under the new one, with the ID the previous payment was reported under (RTI data item guide
  // 2026-27, items 39 and 40; ADR-0634). A first payment of an employment has no previous one.
  const previousPayrollId = firstOfEmployment ? null : (input.previousPayment?.payrollId ?? null);
  let payrollIdChangedFrom: string | null = null;
  if (previousPayrollId !== null) {
    if (facts.payrollId === undefined) {
      refuse(
        "facts_invalid",
        "this employment's previous payment was reported to HMRC under a payroll ID, which cannot be removed within the employment: give the payroll ID (or its replacement)",
      );
    }
    if (previousPayrollId.length > 35) {
      refuse(
        "facts_invalid",
        "the payroll ID this employment's previous payment was reported under is longer than the 35 characters an FPS carries",
      );
    }
    if (facts.payrollId !== previousPayrollId) payrollIdChangedFrom = previousPayrollId;
  }
  const ytd: Record<string, number> = { ...input.yearToDate.figures };
  if (earlier !== null && firstOfEmployment) {
    // The earlier employment's pay and tax to date are this employment's previous pay and tax, as a
    // P45 from it would carry; they count for PAYE and are not this employment's figures to date.
    const e = earlier.yearToDate.figures;
    ytd["previous_employment_taxable_pay"] = sumMinor([
      e["taxable_pay"] ?? 0,
      e["previous_employment_taxable_pay"] ?? 0,
    ]);
    ytd["previous_employment_tax_paid"] = sumMinor([
      e["tax_paid"] ?? 0,
      e["previous_employment_tax_paid"] ?? 0,
    ]);
  }
  const previousEmploymentPay = ytd["previous_employment_taxable_pay"] ?? 0;
  const previousEmploymentTax = ytd["previous_employment_tax_paid"] ?? 0;
  const cumulative = !code.nonCumulative && !table.extraWeek;
  if (
    cumulative &&
    period.periodNumber > 1 &&
    !(earlier !== null && firstOfEmployment) &&
    (ytd["taxable_pay"] === undefined || ytd["tax_paid"] === undefined)
  ) {
    refuse(
      "period_invalid",
      "a cumulative tax code needs taxable_pay and tax_paid to date after the first period",
    );
  }
  const prev = (key: string): number => ytd[key] ?? 0;

  const earnings = lines.filter((l) => l.kind === "earning");
  // The contract's spellings of a flagged base (ADR-0626): NI earnings are floored at zero, while
  // pensionable and taxable pay keep a negative figure, as cumulative PAYE needs.
  const gross = sumMinor(earnings.map((l) => l.amountMinor));
  const niEarnings = enteredBase(lines, "insurable");
  const warnings: string[] = [];

  // Pension first: a net-pay arrangement comes off pay before PAYE.
  const pension = calculatePension(
    enteredNet(lines, "pensionable"),
    facts.pension,
    period.frequency,
  );
  if (pension.belowMinimum) {
    warnings.push(
      "pension contributions on qualifying earnings are below the automatic-enrolment minimum (8% in total, at least 3% from the employer)",
    );
  }
  const netPayRelief = facts.pension.scheme === "net_pay" ? pension.employeeDeductionPence : 0;
  const taxablePay = enteredNet(lines, "taxable") - netPayRelief;

  const paye = calculatePaye({
    code,
    rules: GB_2026_27_PAYE,
    unit: table.unit,
    tableNumber: cumulative ? table.cumulativeNumber : table.nonCumulativeNumber,
    payPence: taxablePay,
    previousPayToDatePence: sumMinor([prev("taxable_pay"), previousEmploymentPay]),
    previousTaxPaidPence: sumMinor([prev("tax_paid"), previousEmploymentTax]),
    forceNonCumulative: table.extraWeek,
  });
  if (table.extraWeek)
    warnings.push(`tax week ${table.taxPeriod} payment taxed on the non-cumulative basis`);
  if (payrollIdChangedFrom !== null) {
    warnings.push(
      "the payroll ID changed since this employment's previous payment; this payment's RTI Full Payment Submission reports the change with the previous payroll ID",
    );
  }
  if (paye.regulatoryShortfallPence > 0) {
    warnings.push(
      `the 50% regulatory limit held tax back by ${formatGbp(paye.regulatoryShortfallPence)}` +
        (paye.cumulative ? "; it is recovered in later periods where the limit allows" : ""),
    );
  }

  const letter = facts.niCategory;
  const nicRates = GB_2026_27_NIC_RATES[letter];
  const ratesOf = (l: NiCategory): NicCategoryRates => GB_2026_27_NIC_RATES[l];
  const periodThresholds = GB_2026_27_NIC_THRESHOLDS[period.frequency];
  const lettersKnown = letterSplitKnown(ytd, "ni_letter_", NI_TOTALS);
  if (!lettersKnown) {
    warnings.push(
      "NI figures to date carry no split by category letter (earlier pay this year was calculated before letters were kept); this year's RTI Full Payment Submission can report them under one letter only",
    );
  }
  // A directorship that ended before this tax year leaves an ordinary employee in it. The first
  // appointment that reaches the year decides its earnings period, a reappointment included (CA44
  // 2026-27, paragraph 27; ADR-0644).
  const spans = gbDirectorshipSpans(facts);
  const dyear = directorshipYear(spans, GB_TAX_YEAR_2026_27.start, GB_TAX_YEAR_2026_27.end);
  const directorshipBeforeYear = dyear.endedBeforeYear;
  const directorPeriod =
    facts.director && dyear.inYear
      ? directorEarningsPeriod(dyear.firstSince, period.payDate, GB_TAX_YEAR_2026_27.start)
      : null;
  if (facts.director && directorshipBeforeYear) {
    warnings.push(
      "the directorship ended before this tax year, so this person is paid as an ordinary employee in it; earnings for that directorship paid in this tax year need their NICs worked out separately on an annual earnings period (CA44 2026-27, paragraph 35), which this payroll does not do: name the directorship on any such pay line (its directorship field), or enter it under the code former_directorship_earnings, so the payment is refused rather than miscalculated",
    );
  }
  // CA44 2026-27, paragraph 35: earnings for a directorship that ended before this tax year are not
  // added to anything else and have NICs of their own on an annual earnings period, worked out
  // separately from any pay as an employee. One payslip cannot carry two NIC calculations here, and
  // the RTI FPS reports one set of NI figures per letter, so such a payment is refused by name
  // (ADR-0644). A line that names its directorship (ADR-0655) is decided by that span: one that ended
  // before the year is paragraph 35 earnings, refused whatever its code; one that reaches the year is
  // a director's pay under paragraph 34, whatever other directorship ended before the year.
  const namedDirectorshipLines = checkNamedDirectorships(lines, spans, period.payDate);
  // An unnamed line under the reserved code cannot say which directorship it is for, so while any
  // directorship ended before the year the earnings may be for it, and the payment is refused too.
  const formerDirectorshipLines = lines.filter(
    (l) =>
      l.kind === "earning" &&
      l.code === GB_FORMER_DIRECTORSHIP_EARNINGS_CODE &&
      !namedDirectorshipLines.has(l),
  );
  if (formerDirectorshipLines.length > 0) {
    if (spans.length === 0) {
      refuse(
        "facts_invalid",
        `a line is entered as earnings for a former directorship (${GB_FORMER_DIRECTORSHIP_EARNINGS_CODE}), but this employee's facts record no directorship`,
      );
    }
    if (directorPeriod === null || dyear.someEndedBeforeYear) {
      refuse(
        "former_directorship_earnings_unsupported",
        "this payment carries earnings for a directorship that may have ended before this tax year; CA44 2026-27 paragraph 35 says their NICs are worked out on an annual earnings period separately from all other pay, which this payroll does not calculate or report: pay those earnings outside this run and work out their NICs by that rule, or, if they are for a directorship that reached this tax year, name that directorship on the line (its directorship field) or enter them under an ordinary earning code",
      );
    }
  }
  if (
    (!facts.director || directorshipBeforeYear) &&
    ((ytd["director_payments"] ?? 0) > 0 || (ytd["director_ni_earnings"] ?? 0) > 0)
  ) {
    // CA44 2026-27, paragraphs 26 and 34: the earnings period does not change when a director
    // resigns, and the rest of the year's earnings, as an employee too, stay on it.
    refuse(
      "facts_invalid",
      "this employment's NICs were worked out as a director's this tax year, and a director who stops being one stays on the director's earnings period for the rest of the tax year: keep director set and give the last day of the directorship, in this tax year, as directorUntil (or as the last directorships entry's until)",
    );
  }
  if (
    facts.directorEarlyReassessment !== undefined &&
    facts.directorEarlyReassessment > period.taxYear
  ) {
    refuse(
      "facts_invalid",
      `directorEarlyReassessment names tax year ${facts.directorEarlyReassessment}, after this payment's ${period.taxYear}: an early reassessment is recorded in the year it is made`,
    );
  }

  // A director on the alternative arrangement pays NICs on account at the ordinary period
  // thresholds until the last payment of the tax year or of the directorship, which reassesses on
  // the annual basis; from then on, and after an early reassessment, the annual earnings period
  // applies (CA44 2026-27, paragraphs 6 to 8). An early reassessment is recorded either as
  // `directorEarlyReassessment` for this year, which keeps the agreed method for later years
  // (ADR-0644), or by switching to `standard` (ADR-0625), which does not.
  const { method: directorNicMethod, reassessedEarly } = gbDirectorNicMethodFor(
    facts,
    period.taxYear,
  );
  const alternativeOnFile = prev("director_nic_alternative") === 1;
  const reassessed = prev("director_al_reassessed") === 1;
  const directorshipEnds = dyear.endsInYear.some((u) => u <= period.periodEnd);
  const leaves = employee.terminationDate !== null && employee.terminationDate <= period.periodEnd;
  const lastPayment =
    isLastRegularPaymentOfYear(period.frequency, period.payDate, table) ||
    leaves ||
    directorshipEnds;
  if (
    directorPeriod !== null &&
    directorNicMethod === "alternative" &&
    !alternativeOnFile &&
    !reassessed &&
    prev("director_ni_earnings") > 0
  ) {
    refuse(
      "period_invalid",
      "this director's NICs have been worked out on the annual earnings period this tax year, so the alternative arrangement cannot start part-way through it",
    );
  }
  const onAccount =
    directorPeriod !== null &&
    directorNicMethod === "alternative" &&
    !reassessed &&
    !reassessedEarly &&
    !lastPayment;
  // A director on the alternative arrangement at any point this year reports it as `AL`; a payment
  // on the annual basis after being on it is the reassessment, after which the annual basis stays.
  const onAlternative = directorNicMethod === "alternative" || alternativeOnFile;
  const reassessingNow = directorPeriod !== null && !onAccount && onAlternative && !reassessed;
  const directorsNic: "AN" | "AL" | null =
    directorPeriod === null ? null : onAlternative ? "AL" : "AN";
  if (directorPeriod !== null && directorNicMethod === "standard" && alternativeOnFile) {
    warnings.push(
      "this director was on the alternative arrangement this tax year and the facts now say standard: that is an early reassessment (CA44 2026-27, paragraph 8), but it also moves next tax year to the standard method; to keep the agreed arrangement for later years, set directorNicMethod back to alternative with directorEarlyReassessment " +
        period.taxYear,
    );
  }

  const nicThresholds =
    directorPeriod === null || onAccount ? periodThresholds : directorPeriod.thresholds;
  // This payment's NI figures under each letter it moved.
  const inPeriod = new Map<NiCategory, LetterFigures>();
  let nicEmployee: number;
  let nicEmployer: number;
  let dueEmployee = 0;
  let dueEmployer = 0;
  let directorEarningsAfter = 0;
  let directorKnown = true;
  let mainSpan: number;
  let aboveUelSpan: number;
  let stSpan: number;
  if (directorPeriod === null || onAccount) {
    const nic = calculateNic(niEarnings, periodThresholds, nicRates);
    nicEmployee = nic.employeePence;
    nicEmployer = nic.employerPence;
    mainSpan = nic.bands.ptToFust + nic.bands.fustToUel;
    aboveUelSpan = nic.bands.aboveUel;
    stSpan = nic.bands.stToFust + nic.bands.fustToUel + nic.bands.aboveUel;
    const bands = fpsNicBands(niEarnings, periodThresholds);
    inPeriod.set(letter, {
      earnings: niEarnings,
      employee: nicEmployee,
      employer: nicEmployer,
      ...bands,
    });
    if (onAccount) {
      directorEarningsAfter = sumMinor([prev("director_ni_earnings"), niEarnings]);
      directorKnown = letterSplitKnown(ytd, "director_ni_letter_", DIRECTOR_TOTALS);
    }
  } else {
    // NICs due to date on the director's earnings in the earnings period, less NICs paid to date.
    // A director appointed this tax year starts the earnings period with nothing; anyone else needs
    // the figures to date.
    const appointedThisYear = directorPeriod.appointmentWeek !== null;
    const known = ytd["director_ni_earnings"] !== undefined;
    if (!known && !appointedThisYear && prev("ni_earnings") > 0) {
      refuse(
        "period_invalid",
        "a director's NICs need director_ni_earnings, director_ni_employee and director_ni_employer to date after their first payment of the year",
      );
    }
    const directorEarningsBefore = prev("director_ni_earnings");
    directorEarningsAfter = sumMinor([directorEarningsBefore, niEarnings]);
    directorKnown = letterSplitKnown(ytd, "director_ni_letter_", DIRECTOR_TOTALS);
    const segments: StackSegment[] = directorKnown
      ? lettersPresent(ytd, "director_ni_letter_").map((l) => ({
          letter: l,
          earnings: readLetterFigures(ytd, "director_ni_letter_", l).earnings,
          order: ytd[letterOrderKey(l)] ?? 0,
        }))
      : [];
    if (directorKnown) {
      const own = segments.find((sg) => sg.letter === letter);
      if (own === undefined) {
        segments.push({ letter, earnings: niEarnings, order: period.periodNumber });
      } else {
        segments.splice(segments.indexOf(own), 1, {
          ...own,
          earnings: sumMinor([own.earnings, niEarnings]),
        });
      }
    } else {
      // Figures from before letters were kept: one letter, as they were worked out.
      segments.push({ letter, earnings: directorEarningsAfter, order: 0 });
    }
    const stacked = stackDirectorNic(segments, directorPeriod.thresholds, ratesOf);
    dueEmployee = sumMinor(stacked.map((x) => x.employee));
    dueEmployer = sumMinor(stacked.map((x) => x.employer));
    nicEmployee = dueEmployee - prev("director_ni_employee");
    nicEmployer = dueEmployer - prev("director_ni_employer");
    const whole = nicBands(directorEarningsAfter, directorPeriod.thresholds);
    mainSpan = whole.ptToFust + whole.fustToUel;
    aboveUelSpan = whole.aboveUel;
    stSpan = whole.stToFust + whole.fustToUel + whole.aboveUel;
    if (directorKnown) {
      for (const x of stacked) {
        const before = readLetterFigures(ytd, "director_ni_letter_", x.letter);
        inPeriod.set(x.letter, {
          earnings: x.letter === letter ? niEarnings : 0,
          employee: x.employee - before.employee,
          employer: x.employer - before.employer,
          atLel: x.bands.atLel - before.atLel,
          lelToPt: x.bands.lelToPt - before.lelToPt,
          ptToUel: x.bands.ptToUel - before.ptToUel,
        });
      }
    } else {
      const delta = bandDelta(
        fpsNicBands(directorEarningsBefore, directorPeriod.thresholds),
        fpsNicBands(directorEarningsAfter, directorPeriod.thresholds),
      );
      inPeriod.set(letter, {
        earnings: niEarnings,
        employee: nicEmployee,
        employer: nicEmployer,
        ...delta,
      });
    }
  }
  if (directorPeriod !== null && !directorKnown) {
    warnings.push(
      "a director's NI figures to date carry no split by category letter; a change of letter this year is worked out as though the current letter applied throughout",
    );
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
    treatment: { taxable: l.taxable, insurable: l.insurable },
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
  const stackedLetters = [...inPeriod.keys()];
  const bandText =
    directorPeriod !== null && !onAccount && stackedLetters.length > 1
      ? `worked out over letters ${stackedLetters.join(", ")} in turn`
      : `${formatBp(nicRates.employeeMainBp)} on ${formatGbp(mainSpan)} ` +
        `above ${formatGbp(nicThresholds.pt)}, ${formatBp(nicRates.employeeUpperBp)} on ${formatGbp(aboveUelSpan)} above ${formatGbp(nicThresholds.uel)}`;
  const directorText =
    directorPeriod === null || onAccount
      ? ""
      : `director, ${directorPeriod.kind === "annual" ? "annual" : `pro-rata annual (${directorPeriod.weeks} weeks)`} earnings period` +
        (reassessingNow
          ? lastPayment
            ? directorshipEnds && !leaves
              ? " (alternative arrangement reassessed at the last payment of the directorship)"
              : " (alternative arrangement reassessed at the last payment)"
            : " (alternative arrangement reassessed early)"
          : "") +
        `: due to date on ${formatGbp(directorEarningsAfter)} is `;
  const onAccountText = onAccount
    ? `, director on the alternative arrangement: on account at the ${period.frequency.replace("_", "-")} thresholds`
    : "";
  out.push(
    statutory(
      "ni_employee",
      "National Insurance",
      "deduction",
      nicEmployee,
      directorPeriod === null || onAccount
        ? `category ${facts.niCategory}${onAccountText}: ${bandText}`
        : `category ${facts.niCategory}, ${directorText}${formatGbp(dueEmployee)} (${bandText}), less ${formatGbp(prev("director_ni_employee"))} paid to date`,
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
      `category ${facts.niCategory}${onAccountText}: on ${formatGbp(stSpan)} above ${formatGbp(nicThresholds.st)}` +
        (directorPeriod === null || onAccount
          ? ""
          : `, ${directorText}${formatGbp(dueEmployer)}, less ${formatGbp(prev("director_ni_employer"))} paid to date`),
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
  figures["taxable_pay"] = paye.payToDatePence - previousEmploymentPay;
  figures["tax_paid"] = paye.taxPaidToDatePence - previousEmploymentTax;
  add("employment_payments", 1);
  add("ni_earnings", niEarnings);
  add("ni_employee", nicEmployee);
  add("ni_employer", nicEmployer);
  if (directorPeriod !== null) {
    figures["director_ni_earnings"] = directorEarningsAfter;
    add("director_ni_employee", nicEmployee);
    add("director_ni_employer", nicEmployer);
    add("director_payments", 1);
    if (directorNicMethod === "alternative" || alternativeOnFile)
      figures["director_nic_alternative"] = 1;
    if (reassessingNow) figures["director_al_reassessed"] = 1;
  }
  const periodTotal = [...inPeriod.values()].reduce(addLetterFigures, ZERO_LETTER_FIGURES);
  if (lettersKnown) {
    for (const [l, f] of inPeriod) {
      writeLetterFigures(
        figures,
        "ni_letter_",
        l,
        addLetterFigures(readLetterFigures(ytd, "ni_letter_", l), f),
      );
    }
  }
  if (directorPeriod !== null && directorKnown) {
    for (const [l, f] of inPeriod) {
      writeLetterFigures(
        figures,
        "director_ni_letter_",
        l,
        addLetterFigures(readLetterFigures(ytd, "director_ni_letter_", l), f),
      );
      if (figures[letterOrderKey(l)] === undefined)
        figures[letterOrderKey(l)] = period.periodNumber;
    }
  }
  // The FPS's NI bands to date: this payment's share under every letter it moved.
  const bandsKnown = ytd["ni_at_lel"] !== undefined || prev("ni_earnings") === 0;
  if (bandsKnown) {
    add("ni_at_lel", periodTotal.atLel);
    add("ni_lel_to_pt", periodTotal.lelToPt);
    add("ni_pt_to_uel", periodTotal.ptToUel);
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
    filingFacts: gbFilingFacts({
      facts,
      employee,
      starter: employee.hireDate >= GB_TAX_YEAR_2026_27.start && firstOfEmployment,
      rehire: earlier !== null,
      payrollIdChangedFrom,
      directorsNic,
      taxWeekOfAppointment:
        directorPeriod !== null &&
        directorPeriod.appointmentWeek !== null &&
        directorPeriod.appointmentWeek > 1 &&
        isFirstDirectorPayment(ytd)
          ? directorPeriod.appointmentWeek
          : null,
      lettersKnown,
      inPeriod,
    }),
  };
}

function bandDelta(before: FpsNicBands, after: FpsNicBands): FpsNicBands {
  return {
    atLel: after.atLel - before.atLel,
    lelToPt: after.lelToPt - before.lelToPt,
    ptToUel: after.ptToUel - before.ptToUel,
  };
}

const NI_TOTALS = { earnings: "ni_earnings", employee: "ni_employee", employer: "ni_employer" };
const DIRECTOR_TOTALS = {
  earnings: "director_ni_earnings",
  employee: "director_ni_employee",
  employer: "director_ni_employer",
};

/**
 * The first payment of this employment: nothing counted yet. Figures from before the count was kept
 * carry gross pay instead, so pay already made means it is not the first.
 */
function isFirstPaymentOfEmployment(ytd: Readonly<Record<string, number>>): boolean {
  const count = ytd["employment_payments"];
  return count === undefined ? (ytd["gross_pay"] ?? 0) === 0 : count === 0;
}

function isFirstDirectorPayment(ytd: Readonly<Record<string, number>>): boolean {
  const count = ytd["director_payments"];
  return count === undefined ? (ytd["director_ni_earnings"] ?? 0) === 0 : count === 0;
}

function addDays(iso: string, days: number): string {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * The last payment of earnings the payroll's own interval puts in this tax year: tax month 12 for a
 * monthly payroll, otherwise a pay date with no regular pay date after it before the year ends.
 */
export function isLastRegularPaymentOfYear(
  frequency: PayFrequency,
  payDate: string,
  table: { readonly unit: "week" | "month"; readonly taxPeriod: number },
): boolean {
  if (frequency === "monthly") return table.taxPeriod === 12;
  return addDays(payDate, 7 * WEEKS_PER_PERIOD[frequency]) > GB_TAX_YEAR_2026_27.end;
}

/** The payroll ID a GB payslip was reported under, from the filing facts it froze (ADR-0634). */
function payrollIdOf(
  filingFacts: Readonly<Record<string, unknown>> | null,
): string | null | undefined {
  if (filingFacts === null) return undefined;
  const id = filingFacts["payrollId"];
  if (id === null) return null;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/** GB payroll rules for tax year 2026-27. */
export const gbPayroll: JurisdictionModule = {
  jurisdiction: "GB",
  currency: "GBP",
  implemented: true,
  yearToDatePerEmployment: true,
  readsLineDirectorship: true,
  payrollIdOf,
  ruleSets: [GB_2026_27_RULE_SET],
  factsSchema: GbPayrollFactsSchema,
  calculate,
  paymentFile: gbBacsStandard18File,
  filings: {
    [GB_RTI_FPS_FORMAT]: gbRtiFpsDocument,
    [GB_RTI_FPS_GOVTALK_FORMAT]: gbRtiFpsGovTalkDocument,
  },
};
