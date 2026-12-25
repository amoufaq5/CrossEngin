import { z } from "zod";
import {
  PayrollRefusal,
  type PayrollFilingEntry,
  type PayrollFilingInput,
  type PayrollPaymentFile,
} from "../contract.js";
import { directorEarningsPeriod } from "./gb-director.js";
import { payeTableFor } from "./gb-period.js";
import { GB_TAX_YEAR_2026_27, NI_CATEGORIES, STUDENT_LOAN_PLANS } from "./gb-rules.js";
import { GbRtiFactsSchema } from "./gb-rti-facts.js";
import { operatedPlan } from "./gb-student-loan.js";
import { parseTaxCode, type ParsedTaxCode } from "./gb-tax-code.js";

/**
 * The run's RTI Full Payment Submission (FPS) for 2026-27, as the `IRenvelope` the schema
 * `FullPaymentSubmission-2027-v1-0.xsd` defines (namespace
 * `http://www.govtalk.gov.uk/taxation/PAYE/RTI/FullPaymentSubmission/26-27/1`), from HMRC's
 * "Real Time Information internet submissions 2026 to 2027 technical specifications" (RIM 2027
 * v1.0) and the RTI data item guide 2026-27.
 *
 * A document to download, never a submission. It is the body of a GovTalk message, without the
 * GovTalk envelope and without an `IRmark`: the envelope carries the sender's Government Gateway
 * credentials and the IRmark is a digest computed over the envelope's `Body` in place, so both
 * belong to whatever software submits it. This build submits nothing to HMRC.
 *
 * What the FPS carries from the payslip: taxable pay and earnings for NI this period (the two
 * information lines the GB calculation writes), tax, NI, student and postgraduate loan figures
 * from the statutory lines, the year-to-date figures the payslip stored, and pension contributions
 * split by arrangement. What it leaves out: `PayAfterStatDedns`, `DednsFromNetPay` and
 * `NonTaxOrNICPmt`, which are "if applicable" items that need each entered line's tax and NI
 * treatment, which a stored payslip line does not keep; benefits in kind, statutory payments,
 * pensions in payment and secondments, which this build does not model.
 *
 * The employee's tax code, NI letter and RTI facts are read when the document is built, not as
 * they were when the run was calculated.
 */
export const GB_RTI_FPS_FORMAT = "rti_fps";
export const GB_RTI_FPS_NAMESPACE =
  "http://www.govtalk.gov.uk/taxation/PAYE/RTI/FullPaymentSubmission/26-27/1";

export const GbRtiEmployerFactsSchema = z
  .object({
    /** Employer PAYE reference as HMRC writes it: the 3-digit office number, a slash, the reference. */
    payeReference: z
      .string()
      .regex(/^\d{3}\/[A-Za-z0-9]{1,10}$/, "must be the employer PAYE reference, e.g. 123/AB456"),
    /** Accounts Office reference: 3 digits, P, a letter, 7 digits and a check character. */
    accountsOfficeReference: z
      .string()
      .regex(/^\d{3}P[A-Z]\d{7}[0-9X]$/, "must be the 13-character Accounts Office reference"),
  })
  .strict();

const PAY_FREQUENCY_CODE = {
  weekly: "W1",
  fortnightly: "W2",
  four_weekly: "W4",
  monthly: "M1",
} as const;

const PLAN_TYPE = { plan1: "01", plan2: "02", plan4: "04", plan5: "05" } as const;

/** Letters the schema's rule NILETTER.2 needs a workplace postcode for (freeport, investment zone). */
const WORKPLACE_LETTERS = new Set(["D", "E", "F", "I", "K", "L", "N", "S"]);
/** Reduced-rate letters for married women; rules NILETTER.0 and NILETTER.3 restrict them. */
const REDUCED_RATE_LETTERS = new Set(["B", "E", "I"]);

/** Letters on which the employee pays no Class 1 NICs; business rule EMPLOYEESCONTRIBUTIONS…1. */
const NO_EMPLOYEE_NIC_LETTERS = new Set(["C", "K", "S", "X"]);

/** The schema's name character set (`CharsetD`): letters, space, hyphen and apostrophe. */
const NAME_CHARS = /^[A-Za-z][A-Za-z '-]*$/;

function refuse(code: "facts_invalid" | "payment_facts_invalid", message: string): never {
  throw new PayrollRefusal(code, message);
}

const escapeXml = (v: string): string =>
  v
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");

/** Pence as the schema's `IRdecimalType`: `-?digits.dd`. */
export function fpsMoney(pence: number): string {
  if (!Number.isSafeInteger(pence)) throw new RangeError("not a whole number of pence");
  const abs = Math.abs(pence);
  return `${pence < 0 ? "-" : ""}${Math.floor(abs / 100).toString()}.${String(abs % 100).padStart(2, "0")}`;
}

/** Accents dropped; `null` when what is left is not a name the schema accepts. */
function fpsName(raw: string): string | null {
  const folded = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 35)
    .trimEnd();
  return NAME_CHARS.test(folded) ? folded : null;
}

class Xml {
  private readonly out: string[] = [];
  private depth = 0;
  open(tag: string, attrs = ""): this {
    this.out.push(`${"  ".repeat(this.depth)}<${tag}${attrs}>`);
    this.depth += 1;
    return this;
  }
  close(tag: string): this {
    this.depth -= 1;
    this.out.push(`${"  ".repeat(this.depth)}</${tag}>`);
    return this;
  }
  leaf(tag: string, value: string, attrs = ""): this {
    this.out.push(`${"  ".repeat(this.depth)}<${tag}${attrs}>${escapeXml(value)}</${tag}>`);
    return this;
  }
  toString(): string {
    return this.out.join("\n") + "\n";
  }
}

function lineAmount(entry: PayrollFilingEntry, code: string, kind: string): number | null {
  const found = entry.lines.find((l) => l.statutory && l.code === code && l.kind === kind);
  return found === undefined ? null : found.amountMinor;
}

/** The tax code as the FPS writes it: the code body, with the regime and basis as attributes. */
function taxCodeElement(code: ParsedTaxCode): { body: string; attrs: string } {
  const body =
    code.kind === "nt"
      ? "NT"
      : code.kind === "br"
        ? "BR"
        : code.kind === "d"
          ? `D${code.index.toString()}`
          : code.kind === "k"
            ? `K${code.number.toString()}`
            : `${code.number.toString()}${code.suffix}`;
  let attrs = "";
  if (code.nonCumulative) attrs += ' BasisNonCumulative="yes"';
  if (code.kind !== "nt" && code.regime !== "rUK") {
    attrs += ` TaxRegime="${code.regime === "scotland" ? "S" : "C"}"`;
  }
  return { body, attrs };
}

const FactsForFps = z
  .object({
    taxCode: z.string(),
    niCategory: z.enum(NI_CATEGORIES),
    studentLoanPlans: z.array(z.enum(STUDENT_LOAN_PLANS)).default([]),
    postgraduateLoan: z.boolean().default(false),
    pension: z
      .object({ scheme: z.enum(["none", "relief_at_source", "net_pay"]) })
      .passthrough()
      .default({ scheme: "none" }),
    payrollId: z.string().optional(),
    director: z.boolean().default(false),
    directorSince: z.string().optional(),
    rti: GbRtiFactsSchema.optional(),
  })
  .passthrough();

export function gbRtiFpsDocument(input: PayrollFilingInput): PayrollPaymentFile {
  if (input.currency !== "GBP") {
    throw new PayrollRefusal("currency_mismatch", `an FPS is in GBP, not ${input.currency}`);
  }
  const { period } = input;
  if (period.taxYear !== GB_TAX_YEAR_2026_27.label) {
    refuse(
      "payment_facts_invalid",
      `this build's FPS is for tax year ${GB_TAX_YEAR_2026_27.label}, not ${period.taxYear}`,
    );
  }
  if (period.payDate < GB_TAX_YEAR_2026_27.start || period.payDate > GB_TAX_YEAR_2026_27.end) {
    refuse(
      "payment_facts_invalid",
      `pay date ${period.payDate} is outside tax year ${GB_TAX_YEAR_2026_27.label}`,
    );
  }
  const rtiRaw = (input.employerFacts as { rti?: unknown }).rti;
  if (rtiRaw === undefined) {
    refuse(
      "payment_facts_invalid",
      "set payroll.employerFacts.GB.rti: the employer PAYE reference and Accounts Office reference",
    );
  }
  const employerParse = GbRtiEmployerFactsSchema.safeParse(rtiRaw);
  if (!employerParse.success) {
    refuse(
      "payment_facts_invalid",
      `GB RTI employer facts are invalid at: ${employerParse.error.issues.map((i) => `rti.${i.path.join(".")}`).join(", ")}`,
    );
  }
  if (input.entries.length === 0)
    refuse("payment_facts_invalid", "this run has no payslip to report");
  const [officeNo, payeRef] = employerParse.data.payeReference.split("/") as [string, string];
  const table = payeTableFor(period.frequency, period.payDate, GB_TAX_YEAR_2026_27.start);

  const problems: string[] = [];
  const employees: ((x: Xml) => void)[] = [];
  for (const entry of input.entries) {
    const id = entry.employee.employeeId;
    const missing = (what: string): void => {
      problems.push(`${id}: ${what}`);
    };
    if (entry.employee.jurisdiction !== "GB") {
      missing("not a GB employee");
      continue;
    }
    const parsed = FactsForFps.safeParse(entry.employee.jurisdictionFacts);
    if (!parsed.success) {
      missing(`facts invalid at ${parsed.error.issues.map((i) => i.path.join(".")).join(", ")}`);
      continue;
    }
    const f = parsed.data;
    const rti = f.rti ?? {};
    const code = parseTaxCode(f.taxCode);
    const given = fpsName(entry.givenName);
    const family = fpsName(entry.familyName);
    const before = problems.length;
    if (code === null) missing("taxCode");
    if (given === null) missing("given name (letters, space, hyphen and apostrophe only)");
    if (family === null) missing("family name (letters, space, hyphen and apostrophe only)");
    if (rti.gender === undefined) missing("rti.gender");
    if (rti.hoursWorked === undefined) missing("rti.hoursWorked");
    if (entry.employee.birthDate === null) missing("birth date");
    const addressLines = rti.address?.lines.length ?? 0;
    if (rti.nino === undefined && addressLines < 2) {
      missing(
        "rti.nino, or at least two rti.address lines when there is no National Insurance number",
      );
    }
    if (WORKPLACE_LETTERS.has(f.niCategory) && rti.workplacePostcode === undefined) {
      missing(`rti.workplacePostcode (NI category ${f.niCategory})`);
    }
    if (REDUCED_RATE_LETTERS.has(f.niCategory)) {
      if (rti.gender === "M") missing(`NI category ${f.niCategory} with gender M`);
      if (entry.employee.birthDate !== null && entry.employee.birthDate > "1961-04-05") {
        missing(`NI category ${f.niCategory} with a birth date after 5 April 1961`);
      }
    }
    const taxablePay = lineAmount(entry, "taxable_pay", "information");
    const niEarnings = lineAmount(entry, "ni_earnings", "information");
    if (taxablePay === null || niEarnings === null) {
      missing("the payslip has no taxable pay and NI earnings lines; calculate the run again");
    }
    const ytd = entry.yearToDate;
    const ytdNeeded = ["taxable_pay", "tax_paid", "ni_earnings", "ni_employee", "ni_employer"];
    for (const key of ytdNeeded) if (ytd[key] === undefined) missing(`year-to-date ${key}`);
    if (
      ytd["ni_at_lel"] === undefined ||
      ytd["ni_lel_to_pt"] === undefined ||
      ytd["ni_pt_to_uel"] === undefined
    ) {
      missing("year-to-date NI bands (ni_at_lel, ni_lel_to_pt, ni_pt_to_uel)");
    }
    if ((ytd["taxable_pay"] ?? 0) < 0) missing("year-to-date taxable pay is negative");
    // The FPS reports year-to-date NI figures per category letter, and the business rules want
    // them zero for a letter that pays none. Figures carried from another letter mean the letter
    // changed this year, and per-letter figures are not kept.
    const employeePaysNone = NO_EMPLOYEE_NIC_LETTERS.has(f.niCategory);
    if (
      (f.niCategory === "X" &&
        ["ni_at_lel", "ni_lel_to_pt", "ni_pt_to_uel", "ni_employer"].some(
          (k) => (ytd[k] ?? 0) !== 0,
        )) ||
      (employeePaysNone && (ytd["ni_employee"] ?? 0) !== 0)
    ) {
      missing(
        `NI category ${f.niCategory} with figures to date from another letter; an FPS needs year-to-date NI figures per letter, which this build does not keep`,
      );
    }
    // The schema caps the band totals: earnings at the LEL to 9999 pounds, LEL to PT to 9999.99.
    if ((ytd["ni_at_lel"] ?? 0) > 999_900 || (ytd["ni_lel_to_pt"] ?? 0) > 999_999) {
      missing("year-to-date NI bands exceed what an FPS can carry");
    }
    const hireInYear = entry.employee.hireDate >= GB_TAX_YEAR_2026_27.start;
    const firstPayment = (ytd["gross_pay"] ?? 0) === entry.grossMinor;
    const starter = hireInYear && firstPayment;
    if (starter) {
      if (rti.starterDeclaration === undefined)
        missing("rti.starterDeclaration (a starter's first FPS)");
      if (addressLines < 2) missing("at least two rti.address lines (a starter's first FPS)");
    }
    if (problems.length > before || code === null || given === null || family === null) continue;

    const director = f.director
      ? directorEarningsPeriod(f.directorSince, period.payDate, GB_TAX_YEAR_2026_27.start)
      : null;
    const directorFirstPayment =
      director !== null && (ytd["director_ni_earnings"] ?? 0) === (niEarnings ?? 0);
    const termination = entry.employee.terminationDate;
    const leaving =
      termination !== null &&
      termination >= GB_TAX_YEAR_2026_27.start &&
      termination <= period.periodEnd
        ? termination
        : null;
    const plan = operatedPlan(f.studentLoanPlans);
    const tax = lineAmount(entry, "income_tax", "deduction") ?? 0;
    const niEe = lineAmount(entry, "ni_employee", "deduction") ?? 0;
    const niEr = lineAmount(entry, "ni_employer", "employer_contribution") ?? 0;
    const studentLoan = lineAmount(entry, "student_loan", "deduction");
    const postgrad = lineAmount(entry, "postgraduate_loan", "deduction");
    const pension = lineAmount(entry, "pension_employee", "deduction");
    const scheme = f.pension.scheme;
    const tc = taxCodeElement(code);

    employees.push((x) => {
      x.open("Employee").open("EmployeeDetails");
      if (rti.nino !== undefined) x.leaf("NINO", rti.nino);
      x.open("Name");
      if (rti.title !== undefined) x.leaf("Ttl", rti.title);
      x.leaf("Fore", given).leaf("Sur", family).close("Name");
      if (rti.address !== undefined) {
        x.open("Address");
        for (const l of rti.address.lines) x.leaf("Line", l);
        if (rti.address.postcode !== undefined) x.leaf("UKPostcode", rti.address.postcode);
        x.close("Address");
      }
      x.leaf("BirthDate", entry.employee.birthDate ?? "");
      x.leaf("Gender", rti.gender ?? "");
      x.close("EmployeeDetails");

      x.open("Employment");
      if (director !== null) {
        x.leaf("DirectorsNIC", "AN");
        if (
          director.appointmentWeek !== null &&
          director.appointmentWeek > 1 &&
          directorFirstPayment
        ) {
          x.leaf("TaxWkOfApptOfDirector", director.appointmentWeek.toString());
        }
      }
      if (starter) {
        x.open("Starter")
          .leaf("StartDate", entry.employee.hireDate)
          .leaf("StartDec", rti.starterDeclaration ?? "");
        if (f.studentLoanPlans.length > 0) x.leaf("StudentLoan", "yes");
        if (f.postgraduateLoan) x.leaf("PostgradLoan", "yes");
        x.close("Starter");
      }
      if (rti.workplacePostcode !== undefined)
        x.leaf("EmployeeWorkplacePostcode", rti.workplacePostcode);
      if (f.payrollId !== undefined) x.leaf("PayId", f.payrollId);
      if (leaving !== null) x.leaf("LeavingDate", leaving);

      x.open("FiguresToDate")
        .leaf("TaxablePay", fpsMoney(ytd["taxable_pay"] ?? 0))
        .leaf("TotalTax", fpsMoney(ytd["tax_paid"] ?? 0));
      if (plan !== null || (ytd["student_loan"] ?? 0) > 0) {
        x.leaf("StudentLoansTD", fpsMoney(ytd["student_loan"] ?? 0));
      }
      if (f.postgraduateLoan || (ytd["postgraduate_loan"] ?? 0) > 0) {
        x.leaf("PostgradLoansTD", fpsMoney(ytd["postgraduate_loan"] ?? 0));
      }
      if (scheme === "net_pay")
        x.leaf("EmpeePenContribnsPaidYTD", fpsMoney(ytd["pension_employee"] ?? 0));
      if (scheme === "relief_at_source") {
        x.leaf("EmpeePenContribnsNotPaidYTD", fpsMoney(ytd["pension_employee"] ?? 0));
      }
      x.close("FiguresToDate");

      x.open("Payment")
        .leaf("PayFreq", PAY_FREQUENCY_CODE[period.frequency])
        .leaf("PmtDate", period.payDate)
        .leaf(table.unit === "month" ? "MonthNo" : "WeekNo", table.taxPeriod.toString())
        .leaf("PeriodsCovered", "1");
      if (leaving !== null && period.payDate > leaving) x.leaf("PmtAfterLeaving", "yes");
      x.leaf("HoursWorked", rti.hoursWorked ?? "")
        .leaf("TaxCode", tc.body, tc.attrs)
        .leaf("TaxablePay", fpsMoney(taxablePay ?? 0));
      if (pension !== null && scheme === "net_pay")
        x.leaf("EmpeePenContribnsPaid", fpsMoney(pension));
      if (pension !== null && scheme === "relief_at_source") {
        x.leaf("EmpeePenContribnsNotPaid", fpsMoney(pension));
      }
      if (studentLoan !== null && plan !== null) {
        x.leaf("StudentLoanRecovered", fpsMoney(studentLoan), ` PlanType="${PLAN_TYPE[plan]}"`);
      }
      if (postgrad !== null) x.leaf("PostgradLoanRecovered", fpsMoney(postgrad));
      x.leaf("TaxDeductedOrRefunded", fpsMoney(tax));
      x.close("Payment");

      x.open("NIlettersAndValues")
        .leaf("NIletter", f.niCategory)
        .leaf("GrossEarningsForNICsInPd", fpsMoney(niEarnings ?? 0))
        .leaf("GrossEarningsForNICsYTD", fpsMoney(ytd["ni_earnings"] ?? 0))
        .leaf("AtLELYTD", fpsMoney(ytd["ni_at_lel"] ?? 0))
        .leaf("LELtoPTYTD", fpsMoney(ytd["ni_lel_to_pt"] ?? 0))
        .leaf("PTtoUELYTD", fpsMoney(ytd["ni_pt_to_uel"] ?? 0))
        .leaf("TotalEmpNICInPd", fpsMoney(niEr))
        .leaf("TotalEmpNICYTD", fpsMoney(ytd["ni_employer"] ?? 0))
        .leaf("EmpeeContribnsInPd", fpsMoney(niEe))
        .leaf("EmpeeContribnsYTD", fpsMoney(ytd["ni_employee"] ?? 0))
        .close("NIlettersAndValues");
      x.close("Employment").close("Employee");
    });
  }
  if (problems.length > 0) {
    refuse(
      "facts_invalid",
      `the FPS cannot be built: ${problems.slice(0, 20).join("; ")}${problems.length > 20 ? `; and ${(problems.length - 20).toString()} more` : ""}`,
    );
  }

  const x = new Xml();
  x.open("IRenvelope", ` xmlns="${GB_RTI_FPS_NAMESPACE}"`);
  x.open("IRheader")
    .open("Keys")
    .leaf("Key", officeNo, ' Type="TaxOfficeNumber"')
    .leaf("Key", payeRef, ' Type="TaxOfficeReference"')
    .close("Keys")
    .leaf("PeriodEnd", GB_TAX_YEAR_2026_27.end)
    .leaf("DefaultCurrency", "GBP")
    .leaf("Sender", "Employer")
    .close("IRheader");
  x.open("FullPaymentSubmission")
    .open("EmpRefs")
    .leaf("OfficeNo", officeNo)
    .leaf("PayeRef", payeRef)
    .leaf("AORef", employerParse.data.accountsOfficeReference)
    .close("EmpRefs")
    .leaf("RelatedTaxYear", "26-27");
  for (const write of employees) write(x);
  x.close("FullPaymentSubmission").close("IRenvelope");

  const unit = table.unit === "month" ? "M" : "W";
  return {
    format: GB_RTI_FPS_FORMAT,
    fileName: `FPS-${period.taxYear}-${unit}${table.taxPeriod.toString()}.xml`,
    mediaType: "application/xml",
    content: `<?xml version="1.0" encoding="UTF-8"?>\n${x.toString()}`,
  };
}
