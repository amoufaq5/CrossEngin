import { describe, expect, it } from "vitest";
import {
  PayrollCalculationInputSchema,
  PayrollRefusal,
  type PayLineInput,
  type PayrollCalculationInput,
  type PayrollRefusalCode,
} from "../contract.js";
import { payrollModuleFor } from "../registry.js";
import { egPayroll, formatEgp } from "./eg.js";

const earning = (code: string, amountMinor: number, insurable = true): PayLineInput => ({
  code,
  label: code,
  kind: "earning",
  amountMinor,
  taxable: true,
  insurable,
  pensionable: false,
  basic: code === "basic",
});

function input(
  over: {
    facts?: Record<string, unknown>;
    lines?: PayLineInput[];
    period?: Partial<PayrollCalculationInput["period"]>;
    ytd?: Record<string, number>;
    currency?: string;
  } = {},
): PayrollCalculationInput {
  return PayrollCalculationInputSchema.parse({
    employee: {
      employeeId: "emp-1",
      jurisdiction: "EG",
      nationality: "EG",
      birthDate: null,
      hireDate: "2020-01-01",
      terminationDate: null,
      jurisdictionFacts: over.facts ?? { insurable: true, insuranceNumber: "12345678" },
    },
    period: {
      frequency: "monthly",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      payDate: "2026-03-31",
      taxYear: "2026",
      periodNumber: 3,
      ...over.period,
    },
    currency: over.currency ?? "EGP",
    lines: over.lines ?? [earning("basic", 1_000_000), earning("allowance", 500_000, false)],
    yearToDate: { taxYear: "2026", figures: over.ytd ?? {} },
  });
}

const line = (r: ReturnType<typeof egPayroll.calculate>, code: string) =>
  r.lines.find((l) => l.code === code);

function refusal(fn: () => unknown): PayrollRefusalCode {
  try {
    fn();
  } catch (e) {
    if (e instanceof PayrollRefusal) return e.code;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("egPayroll module", () => {
  it("is registered, implemented and says its rule set is not verified", () => {
    expect(payrollModuleFor("EG")).toBe(egPayroll);
    expect(egPayroll.implemented).toBe(true);
    expect(egPayroll.ruleSets.map((r) => r.id)).toEqual(["EG-2026"]);
    expect(egPayroll.ruleSets[0]!.verified).toBe(false);
    expect(egPayroll.ruleSets[0]!.notes).toContain("Not confirmed");
  });

  it("reproduces the published worked example: gross 15,000, insurable 10,000", () => {
    const r = egPayroll.calculate(input());
    expect(line(r, "social_insurance_employee")!.amountMinor).toBe(110_000);
    expect(line(r, "salary_tax")!.amountMinor).toBe(159_250);
    expect(line(r, "martyrs_fund")!.amountMinor).toBe(750); // 0.05% of 15,000
    expect(line(r, "social_insurance_employer")!.amountMinor).toBe(187_500);
    expect(r.grossMinor).toBe(1_500_000);
    expect(r.netMinor).toBe(1_500_000 - 110_000 - 159_250 - 750);
    expect(r.employerCostMinor).toBe(1_500_000 + 187_500);
    expect(r.yearToDate.figures).toEqual({
      gross_pay: 1_500_000,
      taxable_pay: 1_390_000,
      tax_paid: 159_250,
      social_insurance_employee: 110_000,
      social_insurance_employer: 187_500,
      martyrs_fund: 750,
    });
    expect(line(r, "salary_tax")!.basis).toContain("annual net EGP 146,800.00");
  });

  it("adds to year-to-date figures", () => {
    const r = egPayroll.calculate(
      input({ ytd: { gross_pay: 3_000_000, tax_paid: 318_500, other: 7 } }),
    );
    expect(r.yearToDate.figures["gross_pay"]).toBe(4_500_000);
    expect(r.yearToDate.figures["tax_paid"]).toBe(477_750);
    expect(r.yearToDate.figures["other"]).toBe(7);
  });

  it("raises an insurable wage below the 2026 minimum to EGP 2,700", () => {
    const r = egPayroll.calculate(input({ lines: [earning("basic", 200_000)] }));
    expect(line(r, "social_insurance_employee")!.amountMinor).toBe(29_700);
    expect(line(r, "social_insurance_employer")!.amountMinor).toBe(50_625);
    expect(r.warnings.join(" ")).toContain("below the 2026 minimum");
  });

  it("holds an insurable wage above the 2026 maximum to EGP 16,700", () => {
    const r = egPayroll.calculate(input({ lines: [earning("basic", 2_000_000)] }));
    expect(line(r, "social_insurance_employee")!.amountMinor).toBe(183_700);
    expect(line(r, "social_insurance_employer")!.amountMinor).toBe(313_125);
  });

  it("uses the bounds exactly at the floor and the ceiling", () => {
    expect(
      line(
        egPayroll.calculate(input({ lines: [earning("basic", 270_000)] })),
        "social_insurance_employee",
      )!.amountMinor,
    ).toBe(29_700);
    expect(
      line(
        egPayroll.calculate(input({ lines: [earning("basic", 1_670_000)] })),
        "social_insurance_employee",
      )!.amountMinor,
    ).toBe(183_700);
  });

  it("calculates no social insurance for an uninsured employee, and taxes the whole of pay", () => {
    const r = egPayroll.calculate(
      input({ facts: { insurable: false }, lines: [earning("basic", 8_500_000)] }),
    );
    expect(line(r, "social_insurance_employee")).toBeUndefined();
    expect(line(r, "social_insurance_employer")).toBeUndefined();
    // 85,000 × 12 − 20,000 = 1,000,000 → 240,000 a year → 20,000 a month
    expect(line(r, "salary_tax")!.amountMinor).toBe(2_000_000);
  });

  it("applies the falling-bracket rule to a high salary", () => {
    const r = egPayroll.calculate(
      input({ facts: { insurable: false }, lines: [earning("basic", 11_000_000)] }),
    );
    // 110,000 × 12 − 20,000 = 1,300,000 → 327,500 a year → 27,291.67 a month
    expect(line(r, "salary_tax")!.amountMinor).toBe(2_729_167);
  });

  it("withholds no salary tax for a recorded exemption", () => {
    const r = egPayroll.calculate(
      input({
        facts: { insurable: true, insuranceNumber: "1", taxExemptReason: "diplomatic agent" },
      }),
    );
    expect(line(r, "salary_tax")!.amountMinor).toBe(0);
    expect(line(r, "salary_tax")!.basis).toContain("diplomatic agent");
    expect(r.warnings.join(" ")).toContain("no salary tax withheld");
  });

  it("owes no tax within the personal exemption", () => {
    const r = egPayroll.calculate(input({ lines: [earning("basic", 150_000)] }));
    expect(line(r, "salary_tax")!.amountMinor).toBe(0);
  });

  it("formats money for the basis lines", () => {
    expect(formatEgp(146_800_00)).toBe("EGP 146,800.00");
    expect(formatEgp(-1)).toBe("-EGP 0.01");
  });
});

describe("refusals", () => {
  it("refuses another currency, a weekly payroll and a date outside 2026", () => {
    expect(refusal(() => egPayroll.calculate(input({ currency: "USD" })))).toBe(
      "currency_mismatch",
    );
    expect(refusal(() => egPayroll.calculate(input({ period: { frequency: "weekly" } })))).toBe(
      "period_invalid",
    );
    expect(
      refusal(() =>
        egPayroll.calculate(input({ period: { payDate: "2027-01-31", periodNumber: 1 } })),
      ),
    ).toBe("rule_set_not_found");
    expect(refusal(() => egPayroll.calculate(input({ period: { taxYear: "2025" } })))).toBe(
      "period_invalid",
    );
  });

  it("refuses a period number that is not the pay date's month", () => {
    expect(refusal(() => egPayroll.calculate(input({ period: { periodNumber: 4 } })))).toBe(
      "period_invalid",
    );
  });

  it("refuses year-to-date figures from another year", () => {
    expect(
      refusal(() =>
        egPayroll.calculate({ ...input(), yearToDate: { taxYear: "2025", figures: {} } }),
      ),
    ).toBe("period_invalid");
  });

  it("refuses a GB employee", () => {
    const value = input();
    expect(
      refusal(() =>
        egPayroll.calculate({ ...value, employee: { ...value.employee, jurisdiction: "GB" } }),
      ),
    ).toBe("facts_invalid");
  });

  const malformed: [string, Record<string, unknown>][] = [
    ["insured with no insurance number", { insurable: true }],
    ["insurable missing", { insuranceNumber: "123" }],
    ["insurable not a boolean", { insurable: "yes", insuranceNumber: "123" }],
    ["insurance number with spaces", { insurable: true, insuranceNumber: "12 34" }],
    ["exemption reason too short", { insurable: false, taxExemptReason: "x" }],
    ["unknown fact", { insurable: false, passportNumber: "A1234567" }],
    ["national ID of the wrong length", { insurable: false, nationalId: "2900101123456" }],
    [
      "national ID with an impossible birth date",
      { insurable: false, nationalId: "29002301234567" },
    ],
    ["national ID with an unknown governorate", { insurable: false, nationalId: "29001014034567" }],
    ["national ID with a century digit of 1", { insurable: false, nationalId: "19001010134567" }],
    [
      "tax registration number of eight digits",
      { insurable: false, taxRegistrationNumber: "12345678" },
    ],
  ];
  for (const [name, facts] of malformed) {
    it(`refuses facts: ${name}`, () => {
      expect(refusal(() => egPayroll.calculate(input({ facts })))).toBe("facts_invalid");
    });
  }
});

describe("irregular pay (ADR-0618)", () => {
  const lines = [earning("basic", 1_000_000, false), earning("bonus", 3_000_000, false)];
  const facts = (method?: string) => ({
    insurable: false,
    irregularPayCodes: ["bonus"],
    ...(method !== undefined ? { irregularPayMethod: method } : {}),
  });

  it("by default annualises a bonus with the month, and warns that it overstates the tax", () => {
    // (10,000 + 30,000) × 12 − 20,000 = 460,000 → 89,750 a year → 7,479.17 this month.
    const r = egPayroll.calculate(input({ facts: facts(), lines }));
    expect(line(r, "salary_tax")!.amountMinor).toBe(747_917);
    expect(r.warnings.some((w) => w.includes("overstates"))).toBe(true);
  });

  it("taxes a listed bonus by the difference method when chosen", () => {
    // Regular: 10,000 × 12 − 20,000 = 100,000 → 9,750 a year → 812.50 a month.
    // With the bonus once: 130,000 → 15,750; the bonus's tax is 15,750 − 9,750 = 6,000.
    const r = egPayroll.calculate(input({ facts: facts("difference"), lines }));
    expect(line(r, "salary_tax")!.amountMinor).toBe(81_250 + 600_000);
    expect(line(r, "salary_tax")!.basis).toContain("difference method");
    expect(r.yearToDate.figures["tax_paid"]).toBe(681_250);
    expect(r.warnings.some((w) => w.includes("overstates"))).toBe(false);
  });

  it("leaves a month with no listed pay exactly as before", () => {
    const plain = egPayroll.calculate(input({ facts: { insurable: false }, lines: [lines[0]!] }));
    const listed = egPayroll.calculate(input({ facts: facts("difference"), lines: [lines[0]!] }));
    expect(line(listed, "salary_tax")!.amountMinor).toBe(line(plain, "salary_tax")!.amountMinor);
  });

  it("takes social insurance off the regular pay first", () => {
    const insured = {
      insurable: true,
      insuranceNumber: "1",
      irregularPayCodes: ["bonus"],
      irregularPayMethod: "difference",
    };
    // Insurable wage 10,000: employee share 1,100 comes off the regular 10,000.
    const r = egPayroll.calculate(
      input({
        facts: insured,
        lines: [earning("basic", 1_000_000), earning("bonus", 3_000_000, false)],
      }),
    );
    expect(line(r, "salary_tax")!.basis).toContain("regular pay EGP 8,900.00");
  });

  it("refuses a malformed irregular pay code or method", () => {
    expect(
      refusal(() =>
        egPayroll.calculate(input({ facts: { insurable: false, irregularPayCodes: ["Bonus!"] } })),
      ),
    ).toBe("facts_invalid");
    expect(
      refusal(() =>
        egPayroll.calculate(
          input({ facts: { insurable: false, irregularPayMethod: "cumulative" } }),
        ),
      ),
    ).toBe("facts_invalid");
  });
});
