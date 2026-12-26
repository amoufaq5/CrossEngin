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
} from "../contract.js";
import { GbFilingFactsSchema } from "./gb-filing-facts.js";
import { readLetterFigures } from "./gb-ni-letters.js";
import { gbRtiFpsDocument } from "./gb-rti-fps.js";
import { gbPayroll } from "./gb.js";

/**
 * ADR-0625: the FPS reads NI figures per letter, each entered line's tax and NI treatment, and the
 * facts the payslip froze at calculation; a re-hire in the same tax year is a new employment.
 */

const line = (
  code: string,
  kind: "earning" | "deduction",
  amountMinor: number,
  taxable: boolean,
  insurable: boolean,
): PayLineInput => ({
  code,
  label: code,
  kind,
  amountMinor,
  taxable,
  insurable,
  pensionable: taxable,
  basic: code === "basic",
});
const basic = (amount: number) => line("basic", "earning", amount, true, true);

const rti = {
  nino: "AB123456C",
  gender: "F" as const,
  hoursWorked: "D" as const,
  address: { lines: ["1 High Street", "Leeds"], postcode: "LS1 1AA" },
};

const pad = (n: number): string => n.toString().padStart(2, "0");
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

function employee(
  facts: Record<string, unknown>,
  over: Partial<PayrollEmployeeFacts> = {},
): PayrollEmployeeFacts {
  return {
    employeeId: "e1",
    jurisdiction: "GB",
    nationality: "GB",
    birthDate: "1958-03-14",
    hireDate: "2019-09-01",
    terminationDate: null,
    jurisdictionFacts: { taxCode: "1257L", niCategory: "A", rti, ...facts },
    ...over,
  };
}

function calc(
  emp: PayrollEmployeeFacts,
  m: number,
  lines: PayLineInput[],
  ytd: Record<string, number>,
  earlierEmployment: EarlierEmployment | null = null,
): PayrollCalculationResult {
  return gbPayroll.calculate(
    PayrollCalculationInputSchema.parse({
      employee: emp,
      period: month(m),
      currency: "GBP",
      lines,
      yearToDate: { taxYear: "2026-27", figures: ytd },
      earlierEmployment,
    }),
  );
}

function entry(emp: PayrollEmployeeFacts, r: PayrollCalculationResult): PayrollFilingEntry {
  return {
    employee: emp,
    givenName: "Jane",
    familyName: "Doe",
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

/** The `NIlettersAndValues` blocks of a document, as {letter: {element: value}}. */
function niBlocks(xml: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  for (const block of xml.split("<NIlettersAndValues>").slice(1)) {
    const body = block.slice(0, block.indexOf("</NIlettersAndValues>"));
    const values: Record<string, string> = {};
    for (const m of body.matchAll(/<(\w+)>([^<]*)<\/\1>/g)) values[m[1]!] = m[2]!;
    out[values["NIletter"]!] = values;
  }
  return out;
}

describe("NI figures per letter", () => {
  it("files every letter of the year after an employee changes letter", () => {
    // Category A for months 1–4, then C (State Pension age) from month 5.
    let ytd: Record<string, number> = {};
    let last: PayrollCalculationResult | undefined;
    let emp = employee({});
    for (let m = 1; m <= 6; m += 1) {
      emp = employee({ niCategory: m <= 4 ? "A" : "C" });
      last = calc(emp, m, [basic(300_000)], ytd);
      ytd = { ...last.yearToDate.figures };
    }
    const r = last!;
    const a = readLetterFigures(ytd, "ni_letter_", "A");
    const c = readLetterFigures(ytd, "ni_letter_", "C");
    expect(a.earnings).toBe(1_200_000);
    expect(c.earnings).toBe(600_000);
    expect(c.employee).toBe(0);
    expect(a.employee + c.employee).toBe(ytd["ni_employee"]);
    expect(a.atLel + c.atLel).toBe(ytd["ni_at_lel"]);
    const xml = fps(6, [entry(emp, r)]);
    if (process.env["FPS_LETTERS_OUT"] !== undefined)
      writeFileSync(process.env["FPS_LETTERS_OUT"], xml);
    const blocks = niBlocks(xml);
    expect(Object.keys(blocks)).toEqual(["A", "C"]);
    expect(blocks["A"]).toMatchObject({
      GrossEarningsForNICsInPd: "0.00",
      GrossEarningsForNICsYTD: "12000.00",
      EmpeeContribnsInPd: "0.00",
      TotalEmpNICInPd: "0.00",
    });
    expect(blocks["C"]).toMatchObject({
      GrossEarningsForNICsInPd: "3000.00",
      GrossEarningsForNICsYTD: "6000.00",
      EmpeeContribnsInPd: "0.00",
      EmpeeContribnsYTD: "0.00",
    });
  });

  it("stacks a director's letters and files them (CA44's Mr Williams, M then A)", () => {
    // £12,000 under M over months 1–4, then £9,700 under A over months 5–12.
    let ytd: Record<string, number> = {};
    let r: PayrollCalculationResult | undefined;
    let emp = employee({});
    for (let m = 1; m <= 12; m += 1) {
      emp = employee(
        { niCategory: m <= 4 ? "M" : "A", director: true, rti: { ...rti, gender: "M" } },
        { birthDate: "2005-08-13" },
      );
      r = calc(emp, m, [basic(m <= 4 ? 300_000 : 121_250)], ytd);
      ytd = { ...r.yearToDate.figures };
    }
    expect(readLetterFigures(ytd, "ni_letter_", "M")).toEqual({
      earnings: 1_200_000,
      employee: 0,
      employer: 0,
      atLel: 670_800,
      lelToPt: 529_200,
      ptToUel: 0,
    });
    expect(readLetterFigures(ytd, "ni_letter_", "A")).toEqual({
      earnings: 970_000,
      employee: 73_040,
      employer: 145_500,
      atLel: 0,
      lelToPt: 57_000,
      ptToUel: 913_000,
    });
    const blocks = niBlocks(fps(12, [entry(emp, r!)]));
    expect(blocks["M"]).toMatchObject({ AtLELYTD: "6708.00", LELtoPTYTD: "5292.00" });
    expect(blocks["A"]).toMatchObject({ PTtoUELYTD: "9130.00", EmpeeContribnsYTD: "730.40" });
  });

  it("refuses a fifth letter", () => {
    let ytd: Record<string, number> = {};
    let r: PayrollCalculationResult | undefined;
    let emp = employee({});
    const letters = ["A", "J", "M", "Z", "H"];
    for (let m = 1; m <= 5; m += 1) {
      emp = employee({ niCategory: letters[m - 1] });
      r = calc(emp, m, [basic(300_000)], ytd);
      ytd = { ...r.yearToDate.figures };
    }
    const e = refusal(() => fps(5, [entry(emp, r!)]));
    expect(e.message).toContain("at most 4");
  });

  it("keeps the one-block report for figures from before letters were kept", () => {
    const emp = employee({});
    const r = calc(emp, 9, [basic(300_000)], {
      gross_pay: 2_400_000,
      taxable_pay: 2_400_000,
      tax_paid: 312_160,
      ni_earnings: 2_400_000,
      ni_employee: 124_928,
      ni_employer: 309_960,
      ni_at_lel: 447_200,
      ni_lel_to_pt: 391_200,
      ni_pt_to_uel: 1_561_600,
    });
    expect(r.warnings.some((w) => w.includes("no split by category letter"))).toBe(true);
    expect(r.yearToDate.figures["ni_letter_A_earnings"]).toBeUndefined();
    expect(Object.keys(niBlocks(fps(9, [entry(emp, r)])))).toEqual(["A"]);
  });
});

describe("each entered line's tax and NI treatment", () => {
  it("carries the payments neither taxed nor insured, the deductions from net pay, and pay after statutory deductions", () => {
    const emp = employee({
      pension: {
        scheme: "relief_at_source",
        employeePct: "5",
        employerPct: "3",
        basis: "pensionable_pay",
      },
    });
    const r = calc(
      emp,
      1,
      [
        basic(300_000),
        line("season_ticket_advance", "earning", 50_000, false, false),
        line("union_subscription", "deduction", 2_000, false, false),
        line("salary_sacrifice", "deduction", 10_000, true, true),
      ],
      {},
    );
    expect(r.lines.find((l) => l.code === "union_subscription")!.treatment).toEqual({
      taxable: false,
      insurable: false,
    });
    expect(r.lines.find((l) => l.code === "income_tax")!.treatment).toBeUndefined();
    const ras = r.lines.find((l) => l.code === "pension_employee")!.amountMinor;
    const xml = fps(1, [entry(emp, r)]);
    expect(xml).toContain("<NonTaxOrNICPmt>500.00</NonTaxOrNICPmt>");
    const dedns = 2_000 + ras;
    expect(xml).toContain(`<DednsFromNetPay>${(dedns / 100).toFixed(2)}</DednsFromNetPay>`);
    const after = r.netMinor + dedns - 50_000;
    expect(xml).toContain(`<PayAfterStatDedns>${(after / 100).toFixed(2)}</PayAfterStatDedns>`);
    // HMRC's identity: net payment = item 59 + item 58A − item 58B.
    expect(after + 50_000 - dedns).toBe(r.netMinor);
  });

  it("refuses a payslip whose entered lines carry no treatment", () => {
    const emp = employee({});
    const r = calc(emp, 1, [basic(300_000)], {});
    const stripped = {
      ...entry(emp, r),
      lines: r.lines.map(({ treatment: _t, ...rest }) => rest),
    };
    expect(refusal(() => fps(1, [stripped])).message).toContain("no tax and NI treatment");
  });
});

describe("facts frozen at calculation", () => {
  it("files the tax code, letter and RTI facts the payment was made under, not the current ones", () => {
    const emp = employee({ payrollId: "P1" });
    const r = calc(emp, 1, [basic(300_000)], {});
    const now = employee({
      taxCode: "BR",
      niCategory: "M",
      payrollId: "P9",
      rti: { ...rti, nino: "CE654321A" },
    });
    const xml = fps(1, [{ ...entry(now, r) }]);
    expect(xml).toContain("<TaxCode>1257L</TaxCode>");
    expect(xml).toContain("<NIletter>A</NIletter>");
    expect(xml).toContain("<PayId>P1</PayId>");
    expect(xml).toContain("<NINO>AB123456C</NINO>");
    expect(xml).not.toContain("CE654321A");
  });

  it("refuses a payslip calculated before facts were frozen, by name", () => {
    const emp = employee({});
    const r = calc(emp, 1, [basic(300_000)], {});
    const e = refusal(() => fps(1, [{ ...entry(emp, r), filingFacts: null }]));
    expect(e.code).toBe("filing_facts_missing");
    expect(e.message).toContain("e1");
  });

  it("refuses unreadable frozen facts rather than guessing", () => {
    const emp = employee({});
    const r = calc(emp, 1, [basic(300_000)], {});
    const e = refusal(() => fps(1, [{ ...entry(emp, r), filingFacts: { v: 99 } }]));
    expect(e.code).toBe("facts_invalid");
    expect(e.message).toContain("filing facts are unreadable");
  });
});

describe("starters and re-hires", () => {
  const starter = (over: Record<string, unknown> = {}) =>
    employee({ rti: { ...rti, starterDeclaration: "A" }, ...over }, { hireDate: "2026-06-10" });

  it("is a starter on the employment's first payment only", () => {
    const emp = starter();
    const first = calc(emp, 3, [basic(300_000)], { taxable_pay: 0, tax_paid: 0 });
    expect(GbFilingFactsSchema.parse(first.filingFacts).starter).toBe(true);
    expect(fps(3, [entry(emp, first)])).toContain("<StartDate>2026-06-10</StartDate>");
    const second = calc(emp, 4, [basic(300_000)], first.yearToDate.figures);
    expect(GbFilingFactsSchema.parse(second.filingFacts).starter).toBe(false);
    expect(fps(4, [entry(emp, second)])).not.toContain("<Starter>");
  });

  it("is not a starter when the opening figures show pay already made in this employment", () => {
    const emp = starter();
    const r = calc(emp, 5, [basic(300_000)], {
      gross_pay: 600_000,
      taxable_pay: 600_000,
      tax_paid: 0,
      ni_earnings: 0,
    });
    expect(GbFilingFactsSchema.parse(r.filingFacts).starter).toBe(false);
  });

  const earlier = (payrollId: string | null): EarlierEmployment => ({
    yearToDate: {
      taxYear: "2026-27",
      figures: {
        gross_pay: 900_000,
        taxable_pay: 900_000,
        tax_paid: 54_000,
        employment_payments: 3,
      },
    },
    filingFacts: payrollId === null ? null : { payrollId },
  });

  it("refuses a re-hire under the earlier employment's payroll ID, or with none", () => {
    const rehired = (id?: string) =>
      employee(
        {
          rti: { ...rti, starterDeclaration: "A" },
          ...(id === undefined ? {} : { payrollId: id }),
        },
        { hireDate: "2026-10-01" },
      );
    const reused = refusal(() => calc(rehired("P1"), 7, [basic(300_000)], {}, earlier("P1")));
    expect(reused.code).toBe("facts_invalid");
    expect(reused.message).toContain("new payroll ID");
    expect(
      refusal(() => calc(rehired(), 7, [basic(300_000)], {}, earlier("P1"))).message,
    ).toContain("payrollId");
  });

  it("starts a re-hire's figures again and carries the earlier employment as previous pay and tax", () => {
    const emp = employee(
      { payrollId: "P2", rti: { ...rti, starterDeclaration: "A" } },
      { hireDate: "2026-10-01" },
    );
    const r = calc(emp, 7, [basic(300_000)], {}, earlier("P1"));
    const f = r.yearToDate.figures;
    expect(f["taxable_pay"]).toBe(300_000);
    expect(f["previous_employment_taxable_pay"]).toBe(900_000);
    expect(f["previous_employment_tax_paid"]).toBe(54_000);
    expect(f["employment_payments"]).toBe(1);
    // Cumulative month 7 on £12,000 to date: the same tax as a continuing employee with those figures.
    const continuing = calc(employee({}), 7, [basic(300_000)], {
      taxable_pay: 900_000,
      tax_paid: 54_000,
    });
    const tax = (x: PayrollCalculationResult) =>
      x.lines.find((l) => l.code === "income_tax")!.amountMinor;
    expect(tax(r)).toBe(tax(continuing));
    expect(f["tax_paid"]).toBe(tax(r));
    const facts = GbFilingFactsSchema.parse(r.filingFacts);
    expect(facts).toMatchObject({ starter: true, rehire: true, payrollId: "P2" });
    const xml = fps(7, [entry(emp, r)]);
    expect(xml).toContain("<StartDate>2026-10-01</StartDate>");
    expect(xml).toContain("<TaxablePay>3000.00</TaxablePay>");
  });
});
