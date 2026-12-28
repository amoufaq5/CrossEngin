import { describe, expect, it } from "vitest";
import type { PayLineInput, PayrollCalculationInput } from "../contract.js";
import { aePayroll } from "./ae.js";
import { AeFilingFactsSchema } from "./ae-filing-facts.js";
import { egPayroll } from "./eg.js";
import { EgFilingFactsSchema } from "./eg-filing-facts.js";
import { saPayroll } from "./sa.js";
import { SaFilingFactsSchema } from "./sa-filing-facts.js";

/**
 * ADR-0643: Saudi, Emirati and Egyptian payslips freeze what their calculation used. The figures are
 * unchanged (each module's own tests hold them); these tests hold the snapshot to the calculation it
 * was taken from.
 */

const pay = (
  code: string,
  amountMinor: number,
  flags: Partial<PayLineInput> = {},
): PayLineInput => ({
  code,
  label: code,
  kind: "earning",
  amountMinor,
  taxable: true,
  insurable: true,
  pensionable: false,
  basic: code === "basic",
  ...flags,
});

function input(
  jurisdiction: "SA" | "AE" | "EG",
  nationality: string,
  facts: Record<string, unknown>,
  lines: PayLineInput[],
  month = "2026-03",
): PayrollCalculationInput {
  const last = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0))
    .toISOString()
    .slice(0, 10);
  return {
    employee: {
      employeeId: "e1",
      jurisdiction,
      nationality,
      birthDate: null,
      hireDate: "2020-01-01",
      terminationDate: null,
      jurisdictionFacts: facts,
    },
    period: {
      frequency: "monthly",
      periodStart: `${month}-01`,
      periodEnd: last,
      payDate: last,
      taxYear: month.slice(0, 4),
      periodNumber: Number(month.slice(5, 7)),
    },
    currency: { SA: "SAR", AE: "AED", EG: "EGP" }[jurisdiction],
    lines,
    yearToDate: { taxYear: month.slice(0, 4), figures: {} },
  };
}

// The GPSSA salary the AE fixture's lines are charged on: basic 15,000 + housing 10,000 AED, inside the bounds.
const AE_BASE = 2_500_000;
const SA_LINES = [pay("basic", 1_000_000), pay("housing_allowance", 250_000)];

describe("Saudi filing facts", () => {
  const saudi = (registration: string) => ({
    gosiNumber: "123456789",
    gosiRegistrationDate: registration,
    housingAllowanceInContributoryWage: true,
    iqamaOrNationalId: "1012345678",
  });

  it("freezes identity and GOSI coverage for a Saudi on the legacy scheme", () => {
    const r = saPayroll.calculate(input("SA", "SA", saudi("2020-01-01"), SA_LINES));
    expect(r.filingFacts).toEqual({
      v: 1,
      nationality: "SA",
      iqamaOrNationalId: "1012345678",
      gosiNumber: "123456789",
      gosiRegistrationDate: "2020-01-01",
      gosiCoverage: "annuities_saned_hazards",
      annuityScheme: "legacy",
      gccExtension: false,
      housingAllowanceInContributoryWage: true,
      hireDate: "2020-01-01",
      terminationDate: null,
      contributionBaseMinor: 1_250_000,
    });
    // The scheme frozen is the one the annuity lines were charged under.
    expect(r.lines.find((l) => l.code === "gosi_annuities_employee")?.basis).toContain(
      "before 3 July 2024",
    );
  });

  it("freezes the 2024-law scheme for a worker first registered after it", () => {
    const r = saPayroll.calculate(input("SA", "SA", saudi("2025-01-01"), SA_LINES, "2026-08"));
    expect(r.filingFacts?.["annuityScheme"]).toBe("2024_law");
    expect(r.lines.find((l) => l.code === "gosi_annuities_employee")?.basis).toContain(
      "on or after 3 July 2024",
    );
  });

  it("freezes hazards-only coverage for a non-Saudi, and the GCC extension for a GCC national", () => {
    const expat = {
      gosiNumber: "123456789",
      gosiRegistrationDate: null,
      housingAllowanceInContributoryWage: true,
      iqamaOrNationalId: "2012345678",
    };
    const eg = saPayroll.calculate(input("SA", "EG", expat, SA_LINES)).filingFacts;
    expect(eg).toMatchObject({
      gosiCoverage: "occupational_hazards_only",
      annuityScheme: null,
      gccExtension: false,
    });
    const kw = saPayroll.calculate(input("SA", "KW", expat, SA_LINES)).filingFacts;
    expect(kw).toMatchObject({ gosiCoverage: "occupational_hazards_only", gccExtension: true });
  });

  it("freezes the facts even when no contribution was due", () => {
    const r = saPayroll.calculate(
      input("SA", "SA", saudi("2020-01-01"), [pay("basic", 0), pay("housing_allowance", 0)]),
    );
    expect(r.lines.filter((l) => l.statutory)).toHaveLength(0);
    expect(r.filingFacts?.["iqamaOrNationalId"]).toBe("1012345678");
  });

  it("refuses a snapshot whose facts disagree with each other", () => {
    const good = saPayroll.calculate(input("SA", "SA", saudi("2020-01-01"), SA_LINES)).filingFacts;
    for (const patch of [
      { iqamaOrNationalId: "2012345678" },
      { gosiCoverage: "occupational_hazards_only" },
      { annuityScheme: null },
      { extra: true },
    ]) {
      expect(SaFilingFactsSchema.safeParse({ ...good, ...patch }).success).toBe(false);
    }
  });
});

describe("Emirati filing facts", () => {
  const lines = [pay("basic", 1_500_000), pay("housing_allowance", 1_000_000)];

  it("freezes the GPSSA law a member's registration put them under", () => {
    const legacy = aePayroll.calculate(
      input(
        "AE",
        "AE",
        {
          emirate: "dubai",
          pensionScheme: "gpssa",
          pensionRegistrationDate: "2015-01-01",
          molPersonCode: "00915012345663",
        },
        lines,
      ),
    );
    expect(legacy.filingFacts).toEqual({
      v: 1,
      nationality: "AE",
      emirate: "dubai",
      pensionScheme: "gpssa",
      pensionRegistrationDate: "2015-01-01",
      pensionLaw: "federal_law_7_1999",
      contributionSalarySource: "period_earnings",
      contributionAccountSalaryMinor: null,
      gccEmployeeRate: null,
      gccEmployerRate: null,
      molPersonCode: "00915012345663",
      hireDate: "2020-01-01",
      terminationDate: null,
      contributionBaseMinor: AE_BASE,
    });
    expect(legacy.lines.find((l) => l.code === "gpssa_pension_employee")?.basis).toContain(
      "Federal Law 7 of 1999",
    );
    const newLaw = aePayroll.calculate(
      input(
        "AE",
        "AE",
        {
          emirate: "sharjah",
          pensionScheme: "gpssa",
          pensionRegistrationDate: "2024-02-01",
          contributionAccountSalaryMinor: 2_000_000,
          molPersonCode: "00915012345663",
        },
        lines,
      ),
    );
    expect(newLaw.filingFacts).toMatchObject({
      pensionLaw: "decree_law_57_2023",
      contributionSalarySource: "declared_annual",
      contributionAccountSalaryMinor: 2_000_000,
    });
    expect(newLaw.lines.find((l) => l.code === "gpssa_pension_employee")?.basis).toContain(
      "Decree-Law 57 of 2023",
    );
  });

  it("freezes the home-scheme rates for a GCC national and nothing for an expatriate", () => {
    const gcc = aePayroll.calculate(
      input(
        "AE",
        "SA",
        {
          emirate: "dubai",
          pensionScheme: "gcc_extension",
          pensionRegistrationDate: "2019-01-01",
          molPersonCode: "00915012345663",
          gccEmployeeRate: "0.1",
          gccEmployerRate: "0.12",
        },
        lines,
      ),
    ).filingFacts;
    expect(gcc).toMatchObject({
      pensionScheme: "gcc_extension",
      pensionLaw: null,
      gccEmployeeRate: "0.1",
      gccEmployerRate: "0.12",
    });
    const expat = aePayroll.calculate(
      input(
        "AE",
        "IN",
        {
          emirate: "dubai",
          pensionScheme: "none",
          pensionRegistrationDate: null,
          molPersonCode: "00915012345664",
        },
        lines,
      ),
    ).filingFacts;
    expect(expat).toMatchObject({
      pensionScheme: "none",
      pensionLaw: null,
      contributionSalarySource: null,
      gccEmployeeRate: null,
    });
  });

  it("refuses a snapshot whose facts disagree with each other", () => {
    const base = {
      v: 1,
      nationality: "AE",
      emirate: "dubai",
      pensionScheme: "gpssa",
      pensionRegistrationDate: "2015-01-01",
      pensionLaw: "federal_law_7_1999",
      contributionSalarySource: "period_earnings",
      contributionAccountSalaryMinor: null,
      gccEmployeeRate: null,
      gccEmployerRate: null,
      molPersonCode: "00915012345663",
      hireDate: "2020-01-01",
      terminationDate: null,
    };
    expect(AeFilingFactsSchema.safeParse(base).success).toBe(true);
    for (const patch of [
      { pensionLaw: null },
      { contributionSalarySource: null },
      { contributionAccountSalaryMinor: 1_000 },
      { gccEmployeeRate: "0.1" },
      { molPersonCode: "123" },
    ]) {
      expect(AeFilingFactsSchema.safeParse({ ...base, ...patch }).success).toBe(false);
    }
  });
});

describe("Egyptian filing facts", () => {
  const insured = { insurable: true, insuranceNumber: "12345678" };

  it("freezes insurance and tax treatment, with no irregular pay", () => {
    const r = egPayroll.calculate(input("EG", "EG", insured, [pay("basic", 1_000_000)]));
    expect(r.filingFacts).toEqual({
      v: 1,
      nationality: "EG",
      insurable: true,
      insuranceNumber: "12345678",
      taxExemptReason: null,
      irregularPayCodes: [],
      irregularPayMethod: "annualise",
      irregularPayTaxedBy: null,
      hireDate: "2020-01-01",
      terminationDate: null,
      nationalId: null,
      taxRegistrationNumber: null,
      contributionBaseMinor: 1_000_000,
    });
  });

  it("freezes how irregular pay was taxed", () => {
    const lines = [pay("basic", 1_000_000), pay("bonus", 500_000)];
    const annualised = egPayroll.calculate(
      input("EG", "EG", { ...insured, irregularPayCodes: ["bonus"] }, lines),
    );
    expect(annualised.filingFacts?.["irregularPayTaxedBy"]).toBe("annualise");
    const difference = egPayroll.calculate(
      input(
        "EG",
        "EG",
        { ...insured, irregularPayCodes: ["bonus"], irregularPayMethod: "difference" },
        lines,
      ),
    );
    expect(difference.filingFacts?.["irregularPayTaxedBy"]).toBe("difference");
    expect(difference.lines.find((l) => l.code === "salary_tax")?.basis).toContain(
      "difference method",
    );
  });

  it("freezes an exemption and an uninsured worker", () => {
    const r = egPayroll.calculate(
      input(
        "EG",
        "US",
        { insurable: false, taxExemptReason: "diplomatic staff", irregularPayCodes: ["bonus"] },
        [pay("basic", 1_000_000), pay("bonus", 500_000)],
      ),
    );
    expect(r.filingFacts).toMatchObject({
      nationality: "US",
      insurable: false,
      insuranceNumber: null,
      taxExemptReason: "diplomatic staff",
      irregularPayTaxedBy: null,
    });
  });

  it("refuses a snapshot whose facts disagree with each other", () => {
    const good = egPayroll.calculate(
      input("EG", "EG", insured, [pay("basic", 1_000_000)]),
    ).filingFacts;
    expect(EgFilingFactsSchema.safeParse({ ...good, insuranceNumber: null }).success).toBe(false);
    expect(
      EgFilingFactsSchema.safeParse({
        ...good,
        taxExemptReason: "diplomatic staff",
        irregularPayTaxedBy: "annualise",
      }).success,
    ).toBe(false);
  });
});
