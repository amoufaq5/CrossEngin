import { describe, expect, it } from "vitest";
import {
  PayrollRefusal,
  type PayLineInput,
  type PayrollCalculationInput,
  type PayrollCalculationResult,
} from "../contract.js";
import { PAYROLL_MODULES } from "../registry.js";
import { aePayroll } from "./ae.js";
import { AE_2026 } from "./ae-rules.js";

function line(
  code: string,
  amountMinor: number,
  insurable: boolean,
  kind: "earning" | "deduction" = "earning",
): PayLineInput {
  return {
    code,
    label: code,
    kind,
    amountMinor,
    taxable: false,
    insurable,
    pensionable: insurable,
    basic: code === "basic",
  };
}

const EMIRATI = {
  emirate: "dubai",
  pensionScheme: "gpssa",
  pensionRegistrationDate: "2015-01-01",
  molPersonCode: "00915012345663",
};
const EXPAT = {
  emirate: "dubai",
  pensionScheme: "none",
  pensionRegistrationDate: null,
  molPersonCode: "00915012345664",
};

function input(
  facts: Record<string, unknown>,
  opts: { nationality?: string; lines?: PayLineInput[]; currency?: string } = {},
): PayrollCalculationInput {
  return {
    employee: {
      employeeId: "e1",
      jurisdiction: "AE",
      nationality: opts.nationality ?? "AE",
      birthDate: null,
      hireDate: "2015-01-01",
      terminationDate: null,
      jurisdictionFacts: facts,
    },
    period: {
      frequency: "monthly",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      payDate: "2026-03-26",
      taxYear: "2026",
      periodNumber: 3,
    },
    currency: opts.currency ?? "AED",
    lines: opts.lines ?? [
      line("basic", 1_500_000, true),
      line("housing_allowance", 1_000_000, true),
      line("bonus", 100_000, false),
    ],
    yearToDate: { taxYear: "2026", figures: {} },
  };
}

const amount = (r: PayrollCalculationResult, code: string): number | undefined =>
  r.lines.find((l) => l.code === code)?.amountMinor;

function refusal(fn: () => unknown): PayrollRefusal {
  try {
    fn();
  } catch (e) {
    if (e instanceof PayrollRefusal) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

describe("AE module", () => {
  it("is registered and implemented", () => {
    expect(PAYROLL_MODULES.AE).toBe(aePayroll);
    expect(aePayroll.implemented).toBe(true);
    expect(AE_2026.verified).toBe(false);
    expect(AE_2026.notes).toContain("ILOE");
  });
});

describe("GPSSA under Federal Law 7 of 1999", () => {
  const r = aePayroll.calculate(input(EMIRATI));
  it("charges 5% to the worker and 12.5% to the employer, the government paying 2.5%", () => {
    expect(amount(r, "gpssa_contribution_salary")).toBe(2_500_000);
    expect(amount(r, "gpssa_pension_employee")).toBe(125_000);
    expect(amount(r, "gpssa_pension_employer")).toBe(312_500);
    expect(amount(r, "gpssa_pension_government")).toBe(62_500);
  });
  it("leaves the government share out of employer cost", () => {
    expect(r.grossMinor).toBe(2_600_000);
    expect(r.netMinor).toBe(2_475_000);
    expect(r.employerCostMinor).toBe(2_912_500);
    expect(r.lines.find((l) => l.code === "gpssa_pension_government")?.kind).toBe("information");
  });
  it("warns that the contribution salary came from this period", () => {
    expect(r.warnings.some((w) => w.includes("January"))).toBe(true);
  });
});

describe("GPSSA under Federal Decree-Law 57 of 2023", () => {
  const newLaw = { ...EMIRATI, pensionRegistrationDate: "2024-03-01" };
  it("charges 11% and 12.5% below AED 20,000, the government paying 2.5%", () => {
    const r = aePayroll.calculate(
      input(newLaw, {
        lines: [line("basic", 1_000_000, true), line("housing_allowance", 500_000, true)],
      }),
    );
    expect(amount(r, "gpssa_pension_employee")).toBe(165_000);
    expect(amount(r, "gpssa_pension_employer")).toBe(187_500);
    expect(amount(r, "gpssa_pension_government")).toBe(37_500);
  });
  it("charges the employer 15% at or above AED 20,000", () => {
    const r = aePayroll.calculate(input(newLaw));
    expect(amount(r, "gpssa_pension_employee")).toBe(275_000);
    expect(amount(r, "gpssa_pension_employer")).toBe(375_000);
    expect(amount(r, "gpssa_pension_government")).toBeUndefined();
    const exactly = aePayroll.calculate(
      input({ ...newLaw, contributionAccountSalaryMinor: 2_000_000 }),
    );
    expect(amount(exactly, "gpssa_pension_employer")).toBe(300_000);
  });
  it("treats 31 October 2023 as the new law and 30 October as the old", () => {
    const on = aePayroll.calculate(input({ ...EMIRATI, pensionRegistrationDate: "2023-10-31" }));
    expect(amount(on, "gpssa_pension_employee")).toBe(275_000);
    const before = aePayroll.calculate(
      input({ ...EMIRATI, pensionRegistrationDate: "2023-10-30" }),
    );
    expect(amount(before, "gpssa_pension_employee")).toBe(125_000);
  });
  it("uses the declared annual contribution salary over this period's earnings", () => {
    const r = aePayroll.calculate(input({ ...EMIRATI, contributionAccountSalaryMinor: 2_000_000 }));
    expect(amount(r, "gpssa_pension_employee")).toBe(100_000);
    expect(r.warnings.some((w) => w.includes("January"))).toBe(false);
  });
});

describe("GPSSA floor and ceiling", () => {
  it("raises the salary to AED 3,000", () => {
    const r = aePayroll.calculate(input(EMIRATI, { lines: [line("basic", 200_000, true)] }));
    expect(amount(r, "gpssa_contribution_salary")).toBe(300_000);
    expect(amount(r, "gpssa_pension_employee")).toBe(15_000);
  });
  it("cuts the salary at AED 70,000", () => {
    const r = aePayroll.calculate(input(EMIRATI, { lines: [line("basic", 9_000_000, true)] }));
    expect(amount(r, "gpssa_contribution_salary")).toBe(7_000_000);
    expect(amount(r, "gpssa_pension_employee")).toBe(350_000);
  });
  it("computes nothing with no insurable earning", () => {
    const r = aePayroll.calculate(input(EMIRATI, { lines: [line("bonus", 100_000, false)] }));
    expect(r.lines.filter((l) => l.statutory)).toEqual([]);
  });
});

describe("other nationalities", () => {
  it("computes no pension for an expatriate", () => {
    const r = aePayroll.calculate(input(EXPAT, { nationality: "IN" }));
    expect(r.lines.filter((l) => l.statutory)).toEqual([]);
    expect(r.netMinor).toBe(2_600_000);
    expect(r.employerCostMinor).toBe(2_600_000);
  });
  it("applies employer-supplied home rates under the GCC extension", () => {
    const r = aePayroll.calculate(
      input(
        {
          ...EXPAT,
          pensionScheme: "gcc_extension",
          pensionRegistrationDate: "2020-05-01",
          gccEmployeeRate: "0.09",
          gccEmployerRate: "0.12",
        },
        { nationality: "SA", lines: [line("basic", 1_000_000, true)] },
      ),
    );
    expect(amount(r, "gcc_pension_employee")).toBe(90_000);
    expect(amount(r, "gcc_pension_employer")).toBe(120_000);
    expect(r.warnings.some((w) => w.includes("home-scheme"))).toBe(true);
  });
  it("refuses ADPF by name", () => {
    const r = refusal(() =>
      aePayroll.calculate(input({ ...EMIRATI, emirate: "abu_dhabi", pensionScheme: "adpf" })),
    );
    expect(r.code).toBe("jurisdiction_not_implemented");
    expect(r.message).toContain("ADPF");
  });
});

describe("AE refusals", () => {
  it("refuses a pension scheme that the nationality and emirate do not put the worker in", () => {
    for (const [facts, nationality] of [
      [{ ...EMIRATI, emirate: "abu_dhabi" }, "AE"],
      [{ ...EMIRATI, pensionScheme: "adpf" }, "AE"],
      [{ ...EMIRATI, pensionScheme: "none", pensionRegistrationDate: null }, "AE"],
      [{ ...EMIRATI }, "IN"],
      [{ ...EXPAT }, "QA"],
      [{ ...EXPAT, pensionScheme: "gcc_extension", pensionRegistrationDate: "2020-01-01" }, "OM"],
      [{ ...EXPAT, gccEmployeeRate: "0.05" }, "IN"],
      [{ ...EXPAT, pensionRegistrationDate: "2020-01-01" }, "IN"],
      [{ ...EXPAT, contributionAccountSalaryMinor: 100_000 }, "IN"],
    ] as const) {
      expect(refusal(() => aePayroll.calculate(input(facts, { nationality }))).code).toBe(
        "facts_invalid",
      );
    }
  });
  it("refuses each malformed fact", () => {
    for (const facts of [
      { ...EMIRATI, emirate: "dubayy" },
      { ...EMIRATI, pensionScheme: "gosi" },
      { ...EMIRATI, pensionRegistrationDate: "2015-13-01" },
      { ...EMIRATI, pensionRegistrationDate: null },
      { ...EMIRATI, pensionRegistrationDate: "2026-04-01" },
      { ...EMIRATI, molPersonCode: "12345" },
      { ...EMIRATI, contributionAccountSalaryMinor: 0 },
      { ...EMIRATI, contributionAccountSalaryMinor: 1.5 },
      { ...EXPAT, pensionScheme: "gcc_extension", gccEmployeeRate: "9%" },
      { ...EMIRATI, extra: 1 },
    ]) {
      expect(refusal(() => aePayroll.calculate(input(facts))).code).toBe("facts_invalid");
    }
  });
  it("refuses the wrong currency and a negative net", () => {
    expect(refusal(() => aePayroll.calculate(input(EMIRATI, { currency: "SAR" }))).code).toBe(
      "currency_mismatch",
    );
    const lines = [line("basic", 300_000, true), line("advance", 300_000, false, "deduction")];
    expect(refusal(() => aePayroll.calculate(input(EMIRATI, { lines }))).code).toBe(
      "negative_net_pay",
    );
  });
});
