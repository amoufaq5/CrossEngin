import { z } from "zod";
import {
  PayrollRefusal,
  type PayrollFilingEntry,
  type PayrollFilingInput,
  type PayrollPaymentFile,
} from "../contract.js";
import { payeTableFor } from "./gb-period.js";
import { GbFilingFactsSchema, type GbFilingFacts } from "./gb-filing-facts.js";
import { lettersPresent, readLetterFigures } from "./gb-ni-letters.js";
import { GB_TAX_YEAR_2026_27, NI_CATEGORIES, type NiCategory } from "./gb-rules.js";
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
 * from the statutory lines, the year-to-date figures the payslip stored (NI figures per category
 * letter), pension contributions split by arrangement, and from each entered line's stored tax and
 * NI treatment the payments neither taxed nor insured (`NonTaxOrNICPmt`), the deductions from net
 * pay (`DednsFromNetPay`) and the pay after statutory deductions (`PayAfterStatDedns`). What it
 * leaves out: benefits in kind, statutory payments, pensions in payment and secondments, which this
 * build does not model.
 *
 * The tax code, NI letter, RTI facts, starter and director details, and a payroll ID changed within
 * the employment (`PayIdChgd`, ADR-0634), are read from the filing facts the payslip froze at
 * calculation (ADR-0625), never from the employee's current facts; a payslip
 * calculated before those were kept is refused by name (`filing_facts_missing`). The name is read
 * as it is now.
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

interface NiLetterBlock {
  readonly letter: NiCategory;
  readonly earningsInPeriod: number;
  readonly employeeInPeriod: number;
  readonly employerInPeriod: number;
  readonly earnings: number;
  readonly employee: number;
  readonly employer: number;
  readonly atLel: number;
  readonly lelToPt: number;
  readonly ptToUel: number;
}

/** The schema allows four `NIlettersAndValues` blocks in an employment. */
const MAX_NI_LETTER_BLOCKS = 4;

/**
 * One `NIlettersAndValues` block per letter used in the tax year (ADR-0625): the figures to date
 * under each letter, and this payment's figures under each letter it moved (zero under a letter it
 * did not). When the figures to date carry no split by letter (pay calculated before letters were
 * kept), one block under the payment's letter carries the totals, and figures that cannot belong to
 * that letter are refused rather than reported under it.
 */
function niLetterBlocks(
  f: GbFilingFacts,
  ytd: Readonly<Record<string, number>>,
  niEarnings: number,
  entry: PayrollFilingEntry,
  missing: (what: string) => void,
): NiLetterBlock[] {
  if (!f.niLetters.known) {
    const letter = f.niCategory;
    const employeePaysNone = NO_EMPLOYEE_NIC_LETTERS.has(letter);
    if (
      (letter === "X" &&
        ["ni_at_lel", "ni_lel_to_pt", "ni_pt_to_uel", "ni_employer"].some(
          (k) => (ytd[k] ?? 0) !== 0,
        )) ||
      (employeePaysNone && (ytd["ni_employee"] ?? 0) !== 0)
    ) {
      missing(
        `NI category ${letter} with figures to date from another letter, and this year's figures were calculated before they were kept per letter`,
      );
    }
    return [
      {
        letter,
        earningsInPeriod: niEarnings,
        employeeInPeriod: lineAmount(entry, "ni_employee", "deduction") ?? 0,
        employerInPeriod: lineAmount(entry, "ni_employer", "employer_contribution") ?? 0,
        earnings: ytd["ni_earnings"] ?? 0,
        employee: ytd["ni_employee"] ?? 0,
        employer: ytd["ni_employer"] ?? 0,
        atLel: ytd["ni_at_lel"] ?? 0,
        lelToPt: ytd["ni_lel_to_pt"] ?? 0,
        ptToUel: ytd["ni_pt_to_uel"] ?? 0,
      },
    ];
  }
  const letters = new Set<NiCategory>(lettersPresent(ytd, "ni_letter_"));
  for (const p of f.niLetters.inPeriod) letters.add(p.letter);
  letters.add(f.niCategory);
  const ordered = NI_CATEGORIES.filter((l) => letters.has(l));
  if (ordered.length > MAX_NI_LETTER_BLOCKS) {
    missing(
      `NI figures under ${ordered.length.toString()} category letters this year (${ordered.join(", ")}); an FPS carries at most ${MAX_NI_LETTER_BLOCKS.toString()}`,
    );
  }
  const blocks = ordered.map((letter): NiLetterBlock => {
    const y = readLetterFigures(ytd, "ni_letter_", letter);
    const p = f.niLetters.inPeriod.find((x) => x.letter === letter);
    return {
      letter,
      earningsInPeriod: p?.earnings ?? 0,
      employeeInPeriod: p?.employee ?? 0,
      employerInPeriod: p?.employer ?? 0,
      earnings: y.earnings,
      employee: y.employee,
      employer: y.employer,
      atLel: y.atLel,
      lelToPt: y.lelToPt,
      ptToUel: y.ptToUel,
    };
  });
  const sum = (k: "earnings" | "employee" | "employer" | "atLel" | "lelToPt" | "ptToUel"): number =>
    blocks.reduce((a, b) => a + b[k], 0);
  if (
    sum("earnings") !== (ytd["ni_earnings"] ?? 0) ||
    sum("employee") !== (ytd["ni_employee"] ?? 0) ||
    sum("employer") !== (ytd["ni_employer"] ?? 0) ||
    sum("atLel") !== (ytd["ni_at_lel"] ?? 0) ||
    sum("lelToPt") !== (ytd["ni_lel_to_pt"] ?? 0) ||
    sum("ptToUel") !== (ytd["ni_pt_to_uel"] ?? 0)
  ) {
    missing(
      "the NI figures to date under each letter do not add up to the totals the payslip carries",
    );
  }
  for (const b of blocks) {
    if (
      b.earnings < 0 ||
      b.employee < 0 ||
      b.employer < 0 ||
      b.atLel < 0 ||
      b.lelToPt < 0 ||
      b.ptToUel < 0
    ) {
      missing(`negative NI figures to date under letter ${b.letter}`);
    }
    // HMRC's business rules: no employer NICs under X, no employee NICs under X, C, K, S or W.
    if (b.letter === "X" && (b.employer !== 0 || b.employerInPeriod !== 0)) {
      missing("employer NI under letter X");
    }
    if (NO_EMPLOYEE_NIC_LETTERS.has(b.letter) && (b.employee !== 0 || b.employeeInPeriod !== 0)) {
      missing(`employee NI under letter ${b.letter}`);
    }
  }
  return blocks;
}

interface NetPayFigures {
  readonly nonTaxOrNic: number;
  readonly fromNetPay: number;
  readonly payAfterStatutory: number;
}

/**
 * The three net-pay items (RTI data item guide 2026-27, items 58A, 58B and 59), from each entered
 * line's stored tax and NI treatment (ADR-0625):
 * - payments neither taxed nor insured: entered earnings in neither base;
 * - deductions from net pay: entered deductions that came off neither base (a post-tax deduction),
 *   and a relief-at-source pension contribution, which is taken from net pay;
 * - pay after statutory deductions: net pay with the first taken out and the second put back, so
 *   that net pay = item 59 + item 58A − item 58B.
 * A net-pay-arrangement pension and a salary sacrifice come off pay before tax or NI, so they are in
 * neither of the first two.
 */
function netPayFigures(
  entry: PayrollFilingEntry,
  scheme: GbFilingFacts["pensionScheme"],
  missing: (what: string) => void,
): NetPayFigures {
  let nonTaxOrNic = 0;
  let fromNetPay = 0;
  for (const l of entry.lines) {
    if (l.statutory) continue;
    const t = l.treatment;
    if (t === undefined || t === null) {
      missing(`entered line ${l.code} carries no tax and NI treatment; calculate the run again`);
      continue;
    }
    if (t.taxable || t.insurable) continue;
    if (l.kind === "earning") nonTaxOrNic += l.amountMinor;
    else if (l.kind === "deduction") fromNetPay += l.amountMinor;
  }
  if (scheme === "relief_at_source") {
    fromNetPay += lineAmount(entry, "pension_employee", "deduction") ?? 0;
  }
  return {
    nonTaxOrNic,
    fromNetPay,
    payAfterStatutory: entry.netMinor + fromNetPay - nonTaxOrNic,
  };
}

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

  const unfrozen = input.entries
    .filter((e) => e.filingFacts === null)
    .map((e) => e.employee.employeeId);
  if (unfrozen.length > 0) {
    throw new PayrollRefusal(
      "filing_facts_missing",
      `the FPS reads the tax code, NI letter and RTI facts as they were at calculation, and the payslips of these employees were calculated before those were kept: ${unfrozen.slice(0, 20).join(", ")}${unfrozen.length > 20 ? ` and ${(unfrozen.length - 20).toString()} more` : ""}; calculate the run again (a run already posted is reversed and run again)`,
    );
  }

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
    const parsed = GbFilingFactsSchema.safeParse(entry.filingFacts);
    if (!parsed.success) {
      missing(
        `the payslip's filing facts are unreadable at ${parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}; calculate the run again`,
      );
      continue;
    }
    const f = parsed.data;
    const rti = f.rti;
    const code = parseTaxCode(f.taxCode);
    const given = fpsName(entry.givenName);
    const family = fpsName(entry.familyName);
    const before = problems.length;
    if (code === null) missing("taxCode");
    if (given === null) missing("given name (letters, space, hyphen and apostrophe only)");
    if (family === null) missing("family name (letters, space, hyphen and apostrophe only)");
    if (rti.gender === undefined) missing("rti.gender");
    if (rti.hoursWorked === undefined) missing("rti.hoursWorked");
    if (f.birthDate === null) missing("birth date");
    const addressLines = rti.address?.lines.length ?? 0;
    if (rti.nino === undefined && addressLines < 2) {
      missing(
        "rti.nino, or at least two rti.address lines when there is no National Insurance number",
      );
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

    const blocks = niLetterBlocks(f, ytd, niEarnings ?? 0, entry, missing);
    for (const b of blocks) {
      if (WORKPLACE_LETTERS.has(b.letter) && rti.workplacePostcode === undefined) {
        missing(`rti.workplacePostcode (NI category ${b.letter})`);
      }
      if (REDUCED_RATE_LETTERS.has(b.letter)) {
        if (rti.gender === "M") missing(`NI category ${b.letter} with gender M`);
        if (f.birthDate !== null && f.birthDate > "1961-04-05") {
          missing(`NI category ${b.letter} with a birth date after 5 April 1961`);
        }
      }
      // The schema caps the band totals: earnings at the LEL to 9999 pounds, LEL to PT to 9999.99.
      if (b.atLel > 999_900 || b.lelToPt > 999_999 || b.ptToUel > 9_999_999) {
        missing(`year-to-date NI bands under letter ${b.letter} exceed what an FPS can carry`);
      }
    }

    const netPayItems = netPayFigures(entry, f.pensionScheme, missing);
    if (f.starter) {
      if (rti.starterDeclaration === undefined)
        missing("rti.starterDeclaration (a starter's first FPS)");
      if (addressLines < 2) missing("at least two rti.address lines (a starter's first FPS)");
    }
    if (problems.length > before || code === null || given === null || family === null) continue;

    const termination = f.terminationDate;
    const leaving =
      termination !== null &&
      termination >= GB_TAX_YEAR_2026_27.start &&
      termination <= period.periodEnd
        ? termination
        : null;
    const plan = operatedPlan(f.studentLoanPlans);
    const tax = lineAmount(entry, "income_tax", "deduction") ?? 0;
    const studentLoan = lineAmount(entry, "student_loan", "deduction");
    const postgrad = lineAmount(entry, "postgraduate_loan", "deduction");
    const pension = lineAmount(entry, "pension_employee", "deduction");
    const scheme = f.pensionScheme;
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
      x.leaf("BirthDate", f.birthDate ?? "");
      x.leaf("Gender", rti.gender ?? "");
      x.close("EmployeeDetails");

      x.open("Employment");
      if (f.directorsNic !== null) {
        x.leaf("DirectorsNIC", f.directorsNic);
        if (f.taxWeekOfAppointment !== null) {
          x.leaf("TaxWkOfApptOfDirector", f.taxWeekOfAppointment.toString());
        }
      }
      if (f.starter) {
        x.open("Starter")
          .leaf("StartDate", f.hireDate)
          .leaf("StartDec", rti.starterDeclaration ?? "");
        if (f.studentLoanPlans.length > 0) x.leaf("StudentLoan", "yes");
        if (f.postgraduateLoan) x.leaf("PostgradLoan", "yes");
        x.close("Starter");
      }
      if (rti.workplacePostcode !== undefined)
        x.leaf("EmployeeWorkplacePostcode", rti.workplacePostcode);
      if (f.payrollId !== null) x.leaf("PayId", f.payrollId);
      // Items 39 and 40 (ADR-0634): only on the payment the calculation found to be the first under
      // a new payroll ID in this employment, with the ID the previous payment was reported under.
      if (typeof f.payrollIdChangedFrom === "string") {
        x.open("PayIdChgd")
          .leaf("PayrollIdChangedIndicator", "yes")
          .leaf("OldPayrollId", f.payrollIdChangedFrom)
          .close("PayIdChgd");
      }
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
      if (netPayItems.nonTaxOrNic !== 0)
        x.leaf("NonTaxOrNICPmt", fpsMoney(netPayItems.nonTaxOrNic));
      if (netPayItems.fromNetPay !== 0) x.leaf("DednsFromNetPay", fpsMoney(netPayItems.fromNetPay));
      x.leaf("PayAfterStatDedns", fpsMoney(netPayItems.payAfterStatutory));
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

      for (const b of blocks) {
        x.open("NIlettersAndValues")
          .leaf("NIletter", b.letter)
          .leaf("GrossEarningsForNICsInPd", fpsMoney(b.earningsInPeriod))
          .leaf("GrossEarningsForNICsYTD", fpsMoney(b.earnings))
          .leaf("AtLELYTD", fpsMoney(b.atLel))
          .leaf("LELtoPTYTD", fpsMoney(b.lelToPt))
          .leaf("PTtoUELYTD", fpsMoney(b.ptToUel))
          .leaf("TotalEmpNICInPd", fpsMoney(b.employerInPeriod))
          .leaf("TotalEmpNICYTD", fpsMoney(b.employer))
          .leaf("EmpeeContribnsInPd", fpsMoney(b.employeeInPeriod))
          .leaf("EmpeeContribnsYTD", fpsMoney(b.employee))
          .close("NIlettersAndValues");
      }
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
