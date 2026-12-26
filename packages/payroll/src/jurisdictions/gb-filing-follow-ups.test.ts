import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PayrollCalculationInputSchema,
  PayrollRefusal,
  type EarlierEmployment,
  type PayLineInput,
  type PayPeriod,
  type PayrollCalculationResult,
  type PayrollEmployeeFacts,
  type PayrollFilingEntry,
  type PreviousPayment,
} from "../contract.js";
import { GbFilingFactsSchema } from "./gb-filing-facts.js";
import { gbRtiFpsDocument } from "./gb-rti-fps.js";
import { gbPayroll } from "./gb.js";

/**
 * ADR-0634: a payroll ID changed within one employment is reported once (`PayIdChgd`); a director
 * whose directorship ends while the employment goes on keeps the director's earnings period, and
 * under the alternative arrangement is reassessed at the last payment of the directorship; an early
 * reassessment stays on the annual basis for the rest of the year.
 */

const basic = (amountMinor: number): PayLineInput => ({
  code: "basic",
  label: "Salary",
  kind: "earning",
  amountMinor,
  taxable: true,
  insurable: true,
  pensionable: false,
  basic: true,
});

const rti = {
  nino: "AB123456C",
  gender: "M" as const,
  hoursWorked: "D" as const,
  address: { lines: ["1 High Street", "Leeds"], postcode: "LS1 1AA" },
};

const pad = (n: number): string => n.toString().padStart(2, "0");
/** Tax month `m` (1..12): 6th of the month to the 5th of the next, paid on the 5th. */
function month(m: number): PayPeriod {
  const startMonth = ((m + 2) % 12) + 1;
  const startYear = m <= 9 ? 2026 : 2027;
  const endMonth = (startMonth % 12) + 1;
  const endYear = startMonth === 12 ? startYear + 1 : startYear;
  return {
    frequency: "monthly",
    periodStart: `${startYear.toString()}-${pad(startMonth)}-06`,
    periodEnd: `${endYear.toString()}-${pad(endMonth)}-05`,
    payDate: `${endYear.toString()}-${pad(endMonth)}-05`,
    taxYear: "2026-27",
    periodNumber: m,
  };
}

function employee(facts: Record<string, unknown>): PayrollEmployeeFacts {
  return {
    employeeId: "e1",
    jurisdiction: "GB",
    nationality: "GB",
    birthDate: "1970-01-01",
    hireDate: "2010-01-01",
    terminationDate: null,
    jurisdictionFacts: { taxCode: "1257L", niCategory: "A", rti, ...facts },
  };
}

function calc(
  emp: PayrollEmployeeFacts,
  m: number,
  amount: number,
  ytd: Record<string, number>,
  previousPayment: PreviousPayment | null = null,
  earlierEmployment: EarlierEmployment | null = null,
): PayrollCalculationResult {
  return gbPayroll.calculate(
    PayrollCalculationInputSchema.parse({
      employee: emp,
      period: month(m),
      currency: "GBP",
      lines: [basic(amount)],
      yearToDate: { taxYear: "2026-27", figures: ytd },
      previousPayment,
      earlierEmployment,
    }),
  );
}

function entry(emp: PayrollEmployeeFacts, r: PayrollCalculationResult): PayrollFilingEntry {
  return {
    employee: emp,
    givenName: "John",
    familyName: "Smith",
    grossMinor: r.grossMinor,
    netMinor: r.netMinor,
    lines: r.lines,
    yearToDate: r.yearToDate.figures,
    filingFacts: r.filingFacts ?? null,
  };
}

function fps(m: number, entries: PayrollFilingEntry[]): string {
  return gbRtiFpsDocument({
    period: month(m),
    currency: "GBP",
    employerFacts: {
      rti: { payeReference: "123/AB456", accountsOfficeReference: "123PA00045678" },
    },
    entries,
    createdAt: "2027-01-01T00:00:00.000Z",
  }).content;
}

function refusal(fn: () => unknown): PayrollRefusal {
  try {
    fn();
  } catch (e) {
    if (e instanceof PayrollRefusal) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

const line = (r: PayrollCalculationResult, code: string): number =>
  r.lines.find((l) => l.code === code)!.amountMinor;
const fig = (r: PayrollCalculationResult, key: string): number | undefined =>
  r.yearToDate.figures[key];
const payrollIdOf = (r: PayrollCalculationResult): string | null =>
  GbFilingFactsSchema.parse(r.filingFacts).payrollId;

describe("a payroll ID changed within one employment (RTI data items 39 and 40)", () => {
  it("reports the change once, with the previous payroll ID, on the first payment under the new one", () => {
    const m3 = calc(employee({ payrollId: "Z41526" }), 3, 123_456, {
      gross_pay: 246_912,
      taxable_pay: 246_912,
      tax_paid: 0,
      employment_payments: 2,
    });
    expect(GbFilingFactsSchema.parse(m3.filingFacts).payrollIdChangedFrom).toBeNull();

    const changed = employee({ payrollId: "B96857" });
    const m4 = calc(changed, 4, 123_456, m3.yearToDate.figures, { payrollId: payrollIdOf(m3) });
    const facts = GbFilingFactsSchema.parse(m4.filingFacts);
    expect(facts).toMatchObject({ payrollId: "B96857", payrollIdChangedFrom: "Z41526" });
    expect(m4.warnings.join(" ")).toContain("payroll ID changed");
    // The figures run on: a payroll ID change is not a new employment.
    expect(fig(m4, "employment_payments")).toBe(4);
    const xml = fps(4, [entry(changed, m4)]);
    expect(xml).toContain(
      "<PayId>B96857</PayId>\n        <PayIdChgd>\n          <PayrollIdChangedIndicator>yes</PayrollIdChangedIndicator>\n          <OldPayrollId>Z41526</OldPayrollId>\n        </PayIdChgd>",
    );
    if (process.env["FPS_FOLLOWUPS_OUT"] !== undefined)
      writeFileSync(`${process.env["FPS_FOLLOWUPS_OUT"]}-payid.xml`, xml);

    // The next payment's previous payment was reported under the new ID: nothing to report.
    const m5 = calc(changed, 5, 123_456, m4.yearToDate.figures, { payrollId: payrollIdOf(m4) });
    expect(GbFilingFactsSchema.parse(m5.filingFacts).payrollIdChangedFrom).toBeNull();
    expect(fps(5, [entry(changed, m5)])).not.toContain("PayIdChgd");
  });

  it("reports nothing when the previous payment carried no payroll ID (item 39: 'if present on last submission')", () => {
    const r = calc(
      employee({ payrollId: "B96857" }),
      2,
      100_000,
      { gross_pay: 100_000, taxable_pay: 100_000, tax_paid: 0, employment_payments: 1 },
      { payrollId: null },
    );
    expect(GbFilingFactsSchema.parse(r.filingFacts).payrollIdChangedFrom).toBeNull();
  });

  it("refuses removing a payroll ID the employment was reported under", () => {
    const e = refusal(() =>
      calc(
        employee({}),
        2,
        100_000,
        { gross_pay: 100_000, taxable_pay: 100_000, tax_paid: 0, employment_payments: 1 },
        { payrollId: "Z41526" },
      ),
    );
    expect(e.code).toBe("facts_invalid");
    expect(e.message).toContain("cannot be removed");
    expect(e.message).not.toContain("Z41526");
  });

  it("refuses a previous payroll ID longer than an FPS carries rather than failing the snapshot", () => {
    const e = refusal(() =>
      calc(
        employee({ payrollId: "B1" }),
        2,
        100_000,
        { gross_pay: 100_000, taxable_pay: 100_000, tax_paid: 0, employment_payments: 1 },
        { payrollId: "X".repeat(36) },
      ),
    );
    expect(e.code).toBe("facts_invalid");
  });

  it("does not report a change on an employment's first payment, nor on a re-hire's", () => {
    const starter = calc(employee({ payrollId: "B96857" }), 1, 100_000, {}, { payrollId: "Z1" });
    expect(GbFilingFactsSchema.parse(starter.filingFacts).payrollIdChangedFrom).toBeNull();
    const earlier: EarlierEmployment = {
      yearToDate: {
        taxYear: "2026-27",
        figures: { gross_pay: 300_000, taxable_pay: 300_000, tax_paid: 0, employment_payments: 3 },
      },
      filingFacts: null,
      payrollId: "Z41526",
    };
    const rehire = calc(
      { ...employee({ payrollId: "B96857" }), hireDate: "2026-09-01" },
      7,
      100_000,
      {},
      null,
      earlier,
    );
    const facts = GbFilingFactsSchema.parse(rehire.filingFacts);
    expect(facts).toMatchObject({ rehire: true, payrollIdChangedFrom: null });
    // The earlier employment's payroll ID named outside its filing facts still refuses a reuse.
    const reused = refusal(() =>
      calc(
        { ...employee({ payrollId: "Z41526" }), hireDate: "2026-09-01" },
        7,
        100_000,
        {},
        null,
        earlier,
      ),
    );
    expect(reused.message).toContain("new payroll ID");
  });

  it("reads the payroll ID a payslip was reported under from its filing facts", () => {
    const r = calc(employee({ payrollId: "Z41526" }), 1, 100_000, {});
    expect(gbPayroll.payrollIdOf?.(r.filingFacts ?? null)).toBe("Z41526");
    expect(gbPayroll.payrollIdOf?.({ payrollId: null })).toBeNull();
    expect(gbPayroll.payrollIdOf?.(null)).toBeUndefined();
    expect(gbPayroll.payrollIdOf?.({ v: 1 })).toBeUndefined();
  });

  it("refuses a snapshot claiming a change with no new payroll ID", () => {
    const r = calc(employee({ payrollId: "Z41526" }), 1, 100_000, {});
    const raw = { ...(r.filingFacts as Record<string, unknown>), payrollIdChangedFrom: "Z41526" };
    expect(GbFilingFactsSchema.safeParse(raw).success).toBe(false);
  });
});

const ALTERNATIVE = { director: true, directorNicMethod: "alternative" };

function year(
  facts: (m: number) => Record<string, unknown>,
  pays: readonly number[],
): PayrollCalculationResult[] {
  const out: PayrollCalculationResult[] = [];
  let ytd: Record<string, number> = {};
  pays.forEach((amount, i) => {
    const r = calc(employee(facts(i + 1)), i + 1, amount, ytd);
    out.push(r);
    ytd = { ...r.yearToDate.figures };
  });
  return out;
}

describe("a directorship that ends while the employment goes on (CA44 2026-27, paragraphs 7, 26 and 34)", () => {
  // HMRC publishes no worked example of an end of directorship. The figures below follow CA44's own
  // rules on Mr Armstrong's pay (paragraph 7's example: category A, £1,615 a month): on account at
  // the monthly thresholds until the directorship ends in month 6, reassessed then on the annual
  // basis, and the annual basis after it, so the year ends on CA44's annual figures for £19,380.
  const ENDS = "2026-09-30"; // in tax month 6 (6 September to 5 October)

  it("reassesses an alternative director at the last payment of the directorship, then stays annual", () => {
    const r = year(() => ({ ...ALTERNATIVE, directorUntil: ENDS }), Array(12).fill(161_500));
    expect([line(r[4]!, "ni_employee"), line(r[4]!, "ni_employer")]).toEqual([4_536, 17_970]);
    expect(fig(r[4]!, "director_al_reassessed")).toBeUndefined();
    // Month 6: due on £9,690 on the annual basis is nothing for the director and £703.50 for the
    // company, less £226.80 and £898.50 paid on account.
    expect([line(r[5]!, "ni_employee"), line(r[5]!, "ni_employer")]).toEqual([-22_680, -19_500]);
    expect(fig(r[5]!, "director_al_reassessed")).toBe(1);
    expect(r[5]!.lines.find((l) => l.code === "ni_employee")!.basis).toContain(
      "reassessed at the last payment of the directorship",
    );
    // Month 7, as an employee: still the annual earnings period (paragraph 34).
    expect([line(r[6]!, "ni_employee"), line(r[6]!, "ni_employer")]).toEqual([0, 24_225]);
    // The year: CA44's annual figures on £19,380 (paragraph 7's month 12 table).
    expect(r[11]!.yearToDate.figures).toMatchObject({
      ni_earnings: 1_938_000,
      ni_employee: 54_480,
      ni_employer: 215_700,
    });
    // The NICs were worked out on the director's earnings period all year, which the FPS says.
    for (const x of [r[5]!, r[6]!, r[11]!]) {
      expect(GbFilingFactsSchema.parse(x.filingFacts).directorsNic).toBe("AL");
    }
  });

  it("changes nothing for a director on the standard method (paragraph 26: the earnings period does not change)", () => {
    const pays = Array(12).fill(161_500);
    const ending = year(() => ({ director: true, directorUntil: ENDS }), pays);
    const going = year(() => ({ director: true }), pays);
    ending.forEach((x, i) => {
      expect(line(x, "ni_employee")).toBe(line(going[i]!, "ni_employee"));
      expect(line(x, "ni_employer")).toBe(line(going[i]!, "ni_employer"));
    });
    expect(GbFilingFactsSchema.parse(ending[11]!.filingFacts).directorsNic).toBe("AN");
  });

  it("refuses dropping the director flag part-way through a year worked out on the director's earnings period", () => {
    const e = refusal(() =>
      year((m) => (m <= 2 ? { director: true } : {}), [161_500, 161_500, 161_500]),
    );
    expect(e.code).toBe("facts_invalid");
    expect(e.message).toContain("directorUntil");
    // Nor by dating the end of the directorship before the year it was paid in.
    const before = refusal(() =>
      year(
        (m) => (m <= 2 ? { director: true } : { director: true, directorUntil: "2026-03-31" }),
        [161_500, 161_500, 161_500],
      ),
    );
    expect(before.code).toBe("facts_invalid");
  });

  it("pays someone whose directorship ended before the tax year as an ordinary employee", () => {
    const r = calc(employee({ director: true, directorUntil: "2026-03-31" }), 1, 161_500, {});
    expect([line(r, "ni_employee"), line(r, "ni_employer")]).toEqual([4_536, 17_970]);
    expect(GbFilingFactsSchema.parse(r.filingFacts).directorsNic).toBeNull();
    expect(r.warnings.join(" ")).toContain("ordinary employee");
  });

  it("validates the end of directorship against the rest of the facts", () => {
    const parse = (f: Record<string, unknown>) =>
      gbPayroll.factsSchema.safeParse({ taxCode: "1257L", niCategory: "A", ...f }).success;
    expect(parse({ director: true, directorUntil: ENDS })).toBe(true);
    expect(parse({ directorUntil: ENDS })).toBe(false);
    expect(parse({ director: true, directorSince: "2026-10-01", directorUntil: ENDS })).toBe(false);
    expect(parse({ director: true, directorUntil: "30/09/2026" })).toBe(false);
  });

  it("builds a valid-shaped FPS for the month the directorship ends", () => {
    const r = year(() => ({ ...ALTERNATIVE, directorUntil: ENDS }), Array(6).fill(161_500));
    const emp = employee({ ...ALTERNATIVE, directorUntil: ENDS });
    const xml = fps(6, [entry(emp, r[5]!)]);
    expect(xml).toContain("<DirectorsNIC>AL</DirectorsNIC>");
    expect(xml).toContain("<EmpeeContribnsInPd>-226.80</EmpeeContribnsInPd>");
    if (process.env["FPS_FOLLOWUPS_OUT"] !== undefined)
      writeFileSync(`${process.env["FPS_FOLLOWUPS_OUT"]}-director.xml`, xml);
  });
});

describe("an early reassessment under the alternative arrangement (CA44 2026-27, paragraph 8)", () => {
  it("stays on the annual basis for the rest of the year even if the facts go back to alternative", () => {
    const pays = Array.from({ length: 12 }, (_, i) => (i === 2 ? 1_116_000 : 116_000));
    const method = (m: number): string =>
      m <= 2 ? "alternative" : m <= 4 ? "standard" : "alternative";
    const r = year((m) => ({ director: true, directorNicMethod: method(m) }), pays);
    const standard = year(() => ({ director: true }), pays);
    // From month 3 on, every payment is the annual basis: the same payments as the standard method.
    for (let m = 3; m <= 12; m += 1) {
      expect(fig(r[m - 1]!, "ni_employee")).toBe(fig(standard[m - 1]!, "ni_employee"));
    }
    expect(GbFilingFactsSchema.parse(r[11]!.filingFacts).directorsNic).toBe("AL");
  });
});
