import { describe, expect, it } from "vitest";
import {
  PayrollCalculationInputSchema,
  PayrollRefusal,
  type PayLineInput,
  type PayrollCalculationInput,
  type PayrollRefusalCode,
} from "../contract.js";
import { payrollModuleFor } from "../registry.js";
import { formatGbp } from "./gb-format.js";
import { gbPayroll } from "./gb.js";

const basic = (amountMinor: number, over: Partial<PayLineInput> = {}): PayLineInput => ({
  code: "basic",
  label: "Basic salary",
  kind: "earning",
  amountMinor,
  taxable: true,
  insurable: true,
  pensionable: true,
  basic: true,
  ...over,
});

function input(
  over: {
    facts?: Record<string, unknown>;
    lines?: PayLineInput[];
    period?: Partial<PayrollCalculationInput["period"]>;
    ytd?: Record<string, number>;
    currency?: string;
    jurisdiction?: "GB" | "EG";
  } = {},
): PayrollCalculationInput {
  const value: PayrollCalculationInput = {
    employee: {
      employeeId: "emp-1",
      jurisdiction: over.jurisdiction ?? "GB",
      nationality: "GB",
      birthDate: "1990-01-01",
      hireDate: "2020-01-01",
      terminationDate: null,
      jurisdictionFacts: over.facts ?? { taxCode: "1257L", niCategory: "A" },
    },
    period: {
      frequency: "monthly",
      periodStart: "2026-04-06",
      periodEnd: "2026-05-05",
      payDate: "2026-04-30",
      taxYear: "2026-27",
      periodNumber: 1,
      ...over.period,
    },
    currency: over.currency ?? "GBP",
    lines: over.lines ?? [basic(300_000)],
    yearToDate: { taxYear: "2026-27", figures: over.ytd ?? {} },
  };
  return PayrollCalculationInputSchema.parse(value);
}

function line(r: ReturnType<typeof gbPayroll.calculate>, code: string) {
  return r.lines.find((l) => l.code === code);
}

function refusal(fn: () => unknown): PayrollRefusalCode {
  try {
    fn();
  } catch (e) {
    if (e instanceof PayrollRefusal) return e.code;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("gbPayroll module", () => {
  it("is registered, implemented and names its rule set", () => {
    expect(payrollModuleFor("GB")).toBe(gbPayroll);
    expect(gbPayroll.implemented).toBe(true);
    expect(gbPayroll.ruleSets.map((r) => r.id)).toEqual(["GB-2026-27"]);
    expect(gbPayroll.ruleSets[0]!.sources.every((s) => s.url.startsWith("https://"))).toBe(true);
    expect(gbPayroll.paymentFile).toBeDefined();
    expect(Object.keys(gbPayroll.filings ?? {})).toEqual(["rti_fps", "rti_fps_govtalk"]);
  });

  it("pays a £3,000 month on 1257L, category A", () => {
    const r = gbPayroll.calculate(input());
    expect(line(r, "income_tax")!.amountMinor).toBe(39_020);
    expect(line(r, "ni_employee")!.amountMinor).toBe(15_616); // (3000 − 1048) × 8%
    expect(line(r, "ni_employer")!.amountMinor).toBe(38_745); // (3000 − 417) × 15%
    expect(r.grossMinor).toBe(300_000);
    expect(r.netMinor).toBe(300_000 - 39_020 - 15_616);
    expect(r.employerCostMinor).toBe(300_000 + 38_745);
    expect(r.ruleSetId).toBe("GB-2026-27");
    expect(r.yearToDate.figures).toMatchObject({
      gross_pay: 300_000,
      taxable_pay: 300_000,
      tax_paid: 39_020,
      ni_earnings: 300_000,
      ni_employee: 15_616,
      ni_employer: 38_745,
    });
    expect(line(r, "income_tax")!.liability).toBe("income_tax");
    expect(line(r, "ni_employer")!.kind).toBe("employer_contribution");
    expect(line(r, "income_tax")!.basis).toContain("free pay of £1,048.26");
  });

  it("carries year-to-date figures into the next month", () => {
    const m1 = gbPayroll.calculate(input());
    const m2 = gbPayroll.calculate(
      input({ period: { payDate: "2026-05-29", periodNumber: 2 }, ytd: m1.yearToDate.figures }),
    );
    expect(line(m2, "income_tax")!.amountMinor).toBe(39_040);
    expect(m2.yearToDate.figures["tax_paid"]).toBe(78_060);
    expect(m2.yearToDate.figures["gross_pay"]).toBe(600_000);
  });

  it("shows a refund as a negative tax deduction and adds it to net pay", () => {
    const r = gbPayroll.calculate(
      input({
        period: { payDate: "2026-05-29", periodNumber: 2 },
        ytd: { taxable_pay: 300_000, tax_paid: 39_020 },
        lines: [basic(100)],
      }),
    );
    const tax = line(r, "income_tax")!;
    expect(tax.amountMinor).toBeLessThan(0);
    expect(tax.basis).toContain("refund");
    expect(r.netMinor).toBe(100 - tax.amountMinor);
  });

  it("applies Scottish bands", () => {
    const r = gbPayroll.calculate(input({ facts: { taxCode: "S1257L", niCategory: "A" } }));
    expect(line(r, "income_tax")!.amountMinor).toBe(39_227);
  });

  it("deducts student and postgraduate loans and a relief-at-source pension", () => {
    const r = gbPayroll.calculate(
      input({
        facts: {
          taxCode: "1257L",
          niCategory: "A",
          studentLoanPlans: ["plan2"],
          postgraduateLoan: true,
          pension: {
            scheme: "relief_at_source",
            employeePct: "5",
            employerPct: "3",
            basis: "qualifying_earnings",
          },
        },
      }),
    );
    expect(line(r, "student_loan")!.amountMinor).toBe(4_900);
    expect(line(r, "postgraduate_loan")!.amountMinor).toBe(7_500);
    expect(line(r, "pension_employee")!.amountMinor).toBe(9_920);
    expect(line(r, "pension_employer")!.amountMinor).toBe(7_440);
    expect(line(r, "pension_tax_relief")!.kind).toBe("information");
    expect(line(r, "income_tax")!.amountMinor).toBe(39_020); // relief at source does not change PAYE
    expect(r.netMinor).toBe(300_000 - 39_020 - 15_616 - 4_900 - 7_500 - 9_920);
    expect(r.employerCostMinor).toBe(300_000 + 38_745 + 7_440);
  });

  it("takes a net-pay pension off pay before tax but not before NICs", () => {
    const r = gbPayroll.calculate(
      input({
        facts: {
          taxCode: "1257L",
          niCategory: "A",
          pension: {
            scheme: "net_pay",
            employeePct: "5",
            employerPct: "3",
            basis: "qualifying_earnings",
          },
        },
      }),
    );
    // Taxable £3,000 − £124 = £2,876 less £1,048.26 → £1,827.74 → £1,827 at 20% = £365.40
    expect(line(r, "income_tax")!.amountMinor).toBe(36_540);
    expect(line(r, "ni_employee")!.amountMinor).toBe(15_616);
    expect(r.yearToDate.figures["taxable_pay"]).toBe(287_600);
  });

  it("treats a flagged deduction as salary sacrifice off the tax and NIC bases", () => {
    const r = gbPayroll.calculate(
      input({
        lines: [
          basic(300_000),
          basic(20_000, {
            code: "cycle_scheme",
            label: "Cycle to work",
            kind: "deduction",
            pensionable: false,
            basic: false,
          }),
        ],
      }),
    );
    // Tax and NIC on £2,800: £2,800 − £1,048.26 = £1,751.74 → £350.20; NIC (2800 − 1048) × 8% = £140.16
    expect(line(r, "income_tax")!.amountMinor).toBe(35_020);
    expect(line(r, "ni_employee")!.amountMinor).toBe(14_016);
    expect(line(r, "cycle_scheme")!.liability).toBe("other_deduction");
  });

  it("warns when several student loan plans are held and operates one", () => {
    const r = gbPayroll.calculate(
      input({ facts: { taxCode: "1257L", niCategory: "A", studentLoanPlans: ["plan2", "plan1"] } }),
    );
    expect(line(r, "student_loan")!.amountMinor).toBe(6_800);
    expect(r.warnings.join(" ")).toContain("plan1");
  });

  it("warns when the regulatory limit holds a K-code deduction back", () => {
    const r = gbPayroll.calculate(
      input({ facts: { taxCode: "K1000", niCategory: "A" }, lines: [basic(50_000)] }),
    );
    expect(line(r, "income_tax")!.amountMinor).toBe(25_000);
    expect(r.warnings.join(" ")).toContain("regulatory limit");
  });

  it("taxes a week 53 payment non-cumulatively", () => {
    const r = gbPayroll.calculate(
      input({
        period: {
          frequency: "weekly",
          periodStart: "2027-04-05",
          periodEnd: "2027-04-05",
          payDate: "2027-04-05",
          periodNumber: 53,
        },
        lines: [basic(50_000)],
        ytd: { taxable_pay: 2_600_000, tax_paid: 268_000 },
      }),
    );
    expect(line(r, "income_tax")!.amountMinor).toBe(5_160);
    expect(r.warnings.join(" ")).toContain("non-cumulative");
  });

  it("calculates a fortnightly payroll on the pay date's tax week", () => {
    const r = gbPayroll.calculate(
      input({
        period: {
          frequency: "fortnightly",
          periodStart: "2026-04-06",
          periodEnd: "2026-04-19",
          payDate: "2026-04-17",
          periodNumber: 1,
        },
        lines: [basic(100_000)],
      }),
    );
    // Week 2: £1,000 − 2 × £241.92 = £516.16 → £516 at 20%
    expect(line(r, "income_tax")!.amountMinor).toBe(10_320);
    // NIC (1000 − 484) × 8% = £41.28
    expect(line(r, "ni_employee")!.amountMinor).toBe(4_128);
  });

  it("formats money for the basis lines", () => {
    expect(formatGbp(123_456_789)).toBe("£1,234,567.89");
    expect(formatGbp(-5)).toBe("-£0.05");
  });
});

describe("refusals", () => {
  it("refuses another jurisdiction, another currency and a date outside 2026-27", () => {
    expect(refusal(() => gbPayroll.calculate(input({ jurisdiction: "EG" })))).toBe("facts_invalid");
    expect(refusal(() => gbPayroll.calculate(input({ currency: "EUR" })))).toBe(
      "currency_mismatch",
    );
    expect(refusal(() => gbPayroll.calculate(input({ period: { payDate: "2027-04-06" } })))).toBe(
      "rule_set_not_found",
    );
    expect(refusal(() => gbPayroll.calculate(input({ period: { taxYear: "2025-26" } })))).toBe(
      "period_invalid",
    );
  });

  it("refuses a period number that disagrees with the pay date", () => {
    expect(refusal(() => gbPayroll.calculate(input({ period: { periodNumber: 2 } })))).toBe(
      "period_invalid",
    );
  });

  it("refuses a cumulative later period without year-to-date tax figures", () => {
    expect(
      refusal(() =>
        gbPayroll.calculate(input({ period: { payDate: "2026-06-30", periodNumber: 3 } })),
      ),
    ).toBe("period_invalid");
  });

  it("refuses year-to-date figures from another tax year", () => {
    const value = input();
    expect(
      refusal(() =>
        gbPayroll.calculate({ ...value, yearToDate: { taxYear: "2025-26", figures: {} } }),
      ),
    ).toBe("period_invalid");
  });

  it("refuses net pay below zero", () => {
    const lines = [
      basic(10_000),
      basic(20_000, {
        code: "loan",
        label: "Loan repayment",
        kind: "deduction",
        taxable: false,
        insurable: false,
        pensionable: false,
        basic: false,
      }),
    ];
    expect(refusal(() => gbPayroll.calculate(input({ lines })))).toBe("negative_net_pay");
  });

  const malformed: [string, Record<string, unknown>][] = [
    ["missing tax code", { niCategory: "A" }],
    ["tax code HMRC does not issue", { taxCode: "1257Q", niCategory: "A" }],
    ["D code with no rate", { taxCode: "D2", niCategory: "A" }],
    ["tax code with punctuation", { taxCode: "1257-L", niCategory: "A" }],
    ["unknown NI category", { taxCode: "1257L", niCategory: "G" }],
    [
      "unknown student loan plan",
      { taxCode: "1257L", niCategory: "A", studentLoanPlans: ["plan3"] },
    ],
    [
      "duplicated student loan plan",
      { taxCode: "1257L", niCategory: "A", studentLoanPlans: ["plan2", "plan2"] },
    ],
    [
      "postgraduate loan not a boolean",
      { taxCode: "1257L", niCategory: "A", postgraduateLoan: "yes" },
    ],
    [
      "unknown pension scheme",
      {
        taxCode: "1257L",
        niCategory: "A",
        pension: {
          scheme: "salary_sacrifice",
          employeePct: "5",
          employerPct: "3",
          basis: "qualifying_earnings",
        },
      },
    ],
    [
      "pension percentage with a sign",
      {
        taxCode: "1257L",
        niCategory: "A",
        pension: {
          scheme: "net_pay",
          employeePct: "5%",
          employerPct: "3",
          basis: "qualifying_earnings",
        },
      },
    ],
    [
      "pension percentage over 100",
      {
        taxCode: "1257L",
        niCategory: "A",
        pension: {
          scheme: "net_pay",
          employeePct: "101",
          employerPct: "3",
          basis: "qualifying_earnings",
        },
      },
    ],
    [
      "unknown pension basis",
      {
        taxCode: "1257L",
        niCategory: "A",
        pension: { scheme: "net_pay", employeePct: "5", employerPct: "3", basis: "band" },
      },
    ],
    ["empty payroll ID", { taxCode: "1257L", niCategory: "A", payrollId: "" }],
    ["unknown fact", { taxCode: "1257L", niCategory: "A", niNumber: "QQ123456C" }],
    [
      "director appointment without director",
      { taxCode: "1257L", niCategory: "A", directorSince: "2026-06-01" },
    ],
    ["unknown RTI fact", { taxCode: "1257L", niCategory: "A", rti: { niNumber: "x" } }],
    ["malformed NINO", { taxCode: "1257L", niCategory: "A", rti: { nino: "QQ123456C" } }],
  ];
  for (const [name, facts] of malformed) {
    it(`refuses facts: ${name}`, () => {
      expect(refusal(() => gbPayroll.calculate(input({ facts })))).toBe("facts_invalid");
    });
  }

  it("never puts a fact's value in a refusal message", () => {
    try {
      gbPayroll.calculate(input({ facts: { taxCode: "ZZ99", niCategory: "A" } }));
    } catch (e) {
      expect((e as Error).message).not.toContain("ZZ99");
    }
  });
});
