import { describe, expect, it } from "vitest";
import {
  PayrollRefusal,
  type PayLineInput,
  type PayrollCalculationInput,
  type PayrollCalculationResult,
} from "../contract.js";
import { PAYROLL_MODULES } from "../registry.js";
import { saPayroll } from "./sa.js";
import { SA_2026, saAnnuityRates } from "./sa-rules.js";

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

const STANDARD_LINES = [
  line("basic", 1_000_000, true),
  line("housing_allowance", 250_000, true),
  line("transport", 50_000, false),
];

function input(
  overrides: {
    nationality?: string;
    facts?: Record<string, unknown>;
    lines?: PayLineInput[];
    month?: string;
    currency?: string;
  } = {},
): PayrollCalculationInput {
  const month = overrides.month ?? "2026-03";
  const nationality = overrides.nationality ?? "SA";
  return {
    employee: {
      employeeId: "e1",
      jurisdiction: "SA",
      nationality,
      birthDate: null,
      hireDate: "2020-01-01",
      terminationDate: null,
      jurisdictionFacts: overrides.facts ?? {
        gosiNumber: "123456789",
        gosiRegistrationDate: nationality === "SA" ? "2020-01-01" : null,
        housingAllowanceInContributoryWage: true,
        iqamaOrNationalId: nationality === "SA" ? "1012345678" : "2012345678",
      },
    },
    period: {
      frequency: "monthly",
      periodStart: `${month}-01`,
      periodEnd: `${month}-${month.endsWith("02") ? "28" : month.endsWith("04") || month.endsWith("06") || month.endsWith("09") || month.endsWith("11") ? "30" : "31"}`,
      payDate: `${month}-27`,
      taxYear: month.slice(0, 4),
      periodNumber: Number(month.slice(5, 7)),
    },
    currency: overrides.currency ?? "SAR",
    lines: overrides.lines ?? STANDARD_LINES,
    yearToDate: { taxYear: month.slice(0, 4), figures: {} },
  };
}

function amount(result: PayrollCalculationResult, code: string): number | undefined {
  return result.lines.find((l) => l.code === code)?.amountMinor;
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

describe("SA module", () => {
  it("is registered and implemented", () => {
    expect(PAYROLL_MODULES.SA).toBe(saPayroll);
    expect(saPayroll.implemented).toBe(true);
    expect(saPayroll.ruleSets.map((r) => r.id)).toEqual(["SA-2026"]);
    expect(SA_2026.verified).toBe(false);
    expect(SA_2026.sources.length).toBeGreaterThan(0);
  });
});

describe("GOSI for a Saudi registered before 3 July 2024", () => {
  const r = saPayroll.calculate(input());
  it("computes every contribution on basic plus housing", () => {
    expect(amount(r, "gosi_contributory_wage")).toBe(1_250_000);
    expect(amount(r, "gosi_annuities_employee")).toBe(112_500);
    expect(amount(r, "gosi_saned_employee")).toBe(9_375);
    expect(amount(r, "gosi_annuities_employer")).toBe(112_500);
    expect(amount(r, "gosi_saned_employer")).toBe(9_375);
    expect(amount(r, "gosi_occupational_hazards_employer")).toBe(25_000);
  });
  it("totals gross, net and employer cost", () => {
    expect(r.grossMinor).toBe(1_300_000);
    expect(r.netMinor).toBe(1_178_125);
    expect(r.employerCostMinor).toBe(1_446_875);
    expect(r.ruleSetId).toBe("SA-2026");
    expect(r.yearToDate.figures).toMatchObject({
      gross: 1_300_000,
      net: 1_178_125,
      gosi_annuities_employee: 112_500,
    });
  });
  it("names liabilities for the GL", () => {
    const liability = (code: string) => r.lines.find((l) => l.code === code)?.liability;
    expect(liability("gosi_annuities_employee")).toBe("pension_employee");
    expect(liability("gosi_saned_employee")).toBe("social_insurance_employee");
    expect(liability("gosi_annuities_employer")).toBe("pension_employer");
    expect(liability("gosi_occupational_hazards_employer")).toBe("social_insurance_employer");
  });
  it("carries year-to-date forward", () => {
    const prior = { ...input(), yearToDate: { taxYear: "2026", figures: { gross: 2_600_000 } } };
    expect(saPayroll.calculate(prior).yearToDate.figures.gross).toBe(3_900_000);
  });
});

describe("GOSI under the 2024 Social Insurance Law", () => {
  const facts = (date: string) => ({
    gosiNumber: "123456789",
    gosiRegistrationDate: date,
    housingAllowanceInContributoryWage: true,
    iqamaOrNationalId: "1012345678",
  });
  it("applies 9.5% before July 2026 and 10% from July 2026", () => {
    const march = saPayroll.calculate(input({ facts: facts("2025-01-15") }));
    expect(amount(march, "gosi_annuities_employee")).toBe(118_750);
    expect(amount(march, "gosi_annuities_employer")).toBe(118_750);
    const june = saPayroll.calculate(input({ facts: facts("2025-01-15"), month: "2026-06" }));
    expect(amount(june, "gosi_annuities_employee")).toBe(118_750);
    const august = saPayroll.calculate(input({ facts: facts("2025-01-15"), month: "2026-08" }));
    expect(amount(august, "gosi_annuities_employee")).toBe(125_000);
    expect(amount(august, "gosi_saned_employee")).toBe(9_375);
  });
  it("treats 3 July 2024 itself as the new scheme and 2 July as the old", () => {
    expect(saAnnuityRates(SA_2026, "2024-07-03", "2026-03-31").scheme).toBe("2024_law");
    expect(saAnnuityRates(SA_2026, "2024-07-02", "2026-08-31")).toEqual({
      employee: "0.09",
      employer: "0.09",
      scheme: "legacy",
    });
  });
  it("walks the whole step schedule", () => {
    const rate = (end: string) => saAnnuityRates(SA_2026, "2025-01-01", end).employee;
    expect(rate("2025-06-30")).toBe("0.09");
    expect(rate("2025-07-31")).toBe("0.095");
    expect(rate("2027-07-31")).toBe("0.105");
    expect(rate("2028-07-31")).toBe("0.11");
    expect(rate("2030-01-31")).toBe("0.11");
  });
});

describe("GOSI for a non-Saudi", () => {
  it("charges occupational hazards to the employer and nothing to the worker", () => {
    const r = saPayroll.calculate(input({ nationality: "EG" }));
    expect(amount(r, "gosi_occupational_hazards_employer")).toBe(25_000);
    expect(amount(r, "gosi_annuities_employee")).toBeUndefined();
    expect(amount(r, "gosi_saned_employer")).toBeUndefined();
    expect(r.netMinor).toBe(1_300_000);
    expect(r.employerCostMinor).toBe(1_325_000);
    expect(r.warnings).toEqual([]);
  });
  it("warns that a GCC national's extension contributions are not computed", () => {
    const r = saPayroll.calculate(input({ nationality: "KW" }));
    expect(r.warnings.some((w) => w.includes("GCC"))).toBe(true);
  });
});

describe("floor and ceiling", () => {
  it("raises a Saudi wage to SR 1,500", () => {
    const r = saPayroll.calculate(
      input({ lines: [line("basic", 80_000, true), line("housing_allowance", 20_000, true)] }),
    );
    expect(amount(r, "gosi_contributory_wage")).toBe(150_000);
    expect(amount(r, "gosi_annuities_employee")).toBe(13_500);
    expect(r.warnings.some((w) => w.includes("floor"))).toBe(true);
  });
  it("raises a hazards-only wage to SR 400", () => {
    const r = saPayroll.calculate(
      input({
        nationality: "IN",
        lines: [line("basic", 25_000, true), line("housing_allowance", 5_000, true)],
      }),
    );
    expect(amount(r, "gosi_occupational_hazards_employer")).toBe(800);
  });
  it("cuts the wage at SR 45,000", () => {
    const r = saPayroll.calculate(
      input({
        lines: [line("basic", 5_000_000, true), line("housing_allowance", 1_000_000, true)],
      }),
    );
    expect(amount(r, "gosi_contributory_wage")).toBe(4_500_000);
    expect(amount(r, "gosi_annuities_employee")).toBe(405_000);
    expect(amount(r, "gosi_occupational_hazards_employer")).toBe(90_000);
  });
  it("computes nothing when no insurable earning is entered", () => {
    const r = saPayroll.calculate(input({ lines: [line("bonus", 100_000, false)] }));
    expect(r.lines.filter((l) => l.statutory)).toEqual([]);
    expect(r.warnings.some((w) => w.includes("No insurable earnings"))).toBe(true);
  });
});

describe("refusals", () => {
  const base = {
    gosiNumber: "123456789",
    gosiRegistrationDate: "2020-01-01",
    housingAllowanceInContributoryWage: true,
    iqamaOrNationalId: "1012345678",
  };
  it("refuses each malformed fact by name", () => {
    for (const facts of [
      { ...base, gosiNumber: "12" },
      { ...base, gosiRegistrationDate: "2020/01/01" },
      { ...base, gosiRegistrationDate: "2020-02-30" },
      { ...base, iqamaOrNationalId: "3012345678" },
      { ...base, housingAllowanceInContributoryWage: "yes" },
      { ...base, resignationCircumstance: "bored" },
      { ...base, unexpected: 1 },
      { gosiNumber: "123456789" },
    ]) {
      expect(refusal(() => saPayroll.calculate(input({ facts }))).code).toBe("facts_invalid");
    }
  });
  it("refuses an ID that disagrees with nationality", () => {
    expect(
      refusal(() =>
        saPayroll.calculate(input({ facts: { ...base, iqamaOrNationalId: "2012345678" } })),
      ).code,
    ).toBe("facts_invalid");
    expect(
      refusal(() =>
        saPayroll.calculate(
          input({ nationality: "EG", facts: { ...base, gosiRegistrationDate: null } }),
        ),
      ).code,
    ).toBe("facts_invalid");
  });
  it("refuses a Saudi with no registration date, or one after the period", () => {
    expect(
      refusal(() => saPayroll.calculate(input({ facts: { ...base, gosiRegistrationDate: null } })))
        .code,
    ).toBe("facts_invalid");
    expect(
      refusal(() =>
        saPayroll.calculate(input({ facts: { ...base, gosiRegistrationDate: "2026-04-01" } })),
      ).code,
    ).toBe("facts_invalid");
  });
  it("refuses a housing line that disagrees with the housing declaration", () => {
    const r = refusal(() =>
      saPayroll.calculate(input({ facts: { ...base, housingAllowanceInContributoryWage: false } })),
    );
    expect(r.code).toBe("facts_invalid");
    expect(r.message).toContain("housing_allowance");
  });
  it("refuses a facts message that would echo an ID", () => {
    const r = refusal(() =>
      saPayroll.calculate(input({ facts: { ...base, iqamaOrNationalId: "9999999999" } })),
    );
    expect(r.message).not.toContain("9999999999");
  });
  it("refuses the wrong currency, jurisdiction, frequency and period", () => {
    expect(refusal(() => saPayroll.calculate(input({ currency: "AED" }))).code).toBe(
      "currency_mismatch",
    );
    const wrongJurisdiction = input();
    expect(
      refusal(() =>
        saPayroll.calculate({
          ...wrongJurisdiction,
          employee: { ...wrongJurisdiction.employee, jurisdiction: "AE" },
        }),
      ).code,
    ).toBe("facts_invalid");
    const weekly = input();
    expect(
      refusal(() =>
        saPayroll.calculate({ ...weekly, period: { ...weekly.period, frequency: "weekly" } }),
      ).code,
    ).toBe("period_invalid");
    const spanning = input();
    expect(
      refusal(() =>
        saPayroll.calculate({
          ...spanning,
          period: { ...spanning.period, periodEnd: "2026-04-05" },
        }),
      ).code,
    ).toBe("period_invalid");
    const wrongNumber = input();
    expect(
      refusal(() =>
        saPayroll.calculate({ ...wrongNumber, period: { ...wrongNumber.period, periodNumber: 4 } }),
      ).code,
    ).toBe("period_invalid");
    const ytd = input();
    expect(
      refusal(() => saPayroll.calculate({ ...ytd, yearToDate: { taxYear: "2025", figures: {} } }))
        .code,
    ).toBe("period_invalid");
  });
  it("refuses a period no rule set covers", () => {
    expect(refusal(() => saPayroll.calculate(input({ month: "2027-01" }))).code).toBe(
      "rule_set_not_found",
    );
  });
  it("refuses an entered line that takes a statutory code", () => {
    const lines = [...STANDARD_LINES, line("gosi_annuities_employee", 1_000, false, "deduction")];
    expect(refusal(() => saPayroll.calculate(input({ lines }))).code).toBe("facts_invalid");
  });
  it("refuses negative net pay", () => {
    const lines = [...STANDARD_LINES, line("loan", 2_000_000, false, "deduction")];
    expect(refusal(() => saPayroll.calculate(input({ lines }))).code).toBe("negative_net_pay");
  });
});
