import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  PAY_LINE_BASE_FLAGS,
  PAY_LINE_FLAGS,
  PAY_LINE_FLAG_MEANINGS,
  PAYROLL_JURISDICTIONS,
  enteredBase,
  enteredNet,
  type PayLineBaseFlag,
  type PayLineInput,
  type PayrollCalculationInput,
  type PayrollCalculationResult,
  type PayrollJurisdiction,
} from "./contract.js";
import { PAYROLL_FLAG_BASES, payrollModuleFor } from "./registry.js";

/**
 * ADR-0617: every module reads a pay-line flag on a deduction the way `PAY_LINE_FLAG_MEANINGS`
 * says, for the bases `PAYROLL_FLAG_BASES` declares it has. Each check compares two inputs whose
 * gross pay is the same, so a difference in the statutory lines can only come from the base.
 */

interface Fixture {
  readonly employee: Omit<PayrollCalculationInput["employee"], "jurisdiction">;
  readonly period: PayrollCalculationInput["period"];
  readonly currency: string;
  /** Pay large enough that every base sits above any floor and below any ceiling. */
  readonly pay: number;
  readonly sacrifice: number;
}

const FIXTURES: Readonly<Record<PayrollJurisdiction, Fixture>> = {
  GB: {
    employee: {
      employeeId: "emp-gb",
      nationality: "GB",
      birthDate: "1990-01-01",
      hireDate: "2020-01-01",
      terminationDate: null,
      jurisdictionFacts: {
        taxCode: "1257L",
        niCategory: "A",
        pension: {
          scheme: "relief_at_source",
          employeePct: "5",
          employerPct: "3",
          basis: "pensionable_pay",
        },
      },
    },
    period: {
      frequency: "monthly",
      periodStart: "2026-04-06",
      periodEnd: "2026-05-05",
      payDate: "2026-04-30",
      taxYear: "2026-27",
      periodNumber: 1,
    },
    currency: "GBP",
    pay: 300_000,
    sacrifice: 20_000,
  },
  EG: {
    employee: {
      employeeId: "emp-eg",
      nationality: "EG",
      birthDate: null,
      hireDate: "2020-01-01",
      terminationDate: null,
      jurisdictionFacts: { insurable: true, insuranceNumber: "12345678" },
    },
    period: {
      frequency: "monthly",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      payDate: "2026-03-31",
      taxYear: "2026",
      periodNumber: 3,
    },
    currency: "EGP",
    pay: 1_000_000,
    sacrifice: 100_000,
  },
  SA: {
    employee: {
      employeeId: "emp-sa",
      nationality: "SA",
      birthDate: null,
      hireDate: "2020-01-01",
      terminationDate: null,
      jurisdictionFacts: {
        gosiNumber: "123456789",
        gosiRegistrationDate: "2020-01-01",
        housingAllowanceInContributoryWage: true,
        iqamaOrNationalId: "1012345678",
      },
    },
    period: {
      frequency: "monthly",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      payDate: "2026-03-27",
      taxYear: "2026",
      periodNumber: 3,
    },
    currency: "SAR",
    pay: 1_500_000,
    sacrifice: 100_000,
  },
  AE: {
    employee: {
      employeeId: "emp-ae",
      nationality: "AE",
      birthDate: null,
      hireDate: "2015-01-01",
      terminationDate: null,
      jurisdictionFacts: {
        emirate: "dubai",
        pensionScheme: "gpssa",
        pensionRegistrationDate: "2015-01-01",
        molPersonCode: "00915012345663",
      },
    },
    period: {
      frequency: "monthly",
      periodStart: "2026-03-01",
      periodEnd: "2026-03-31",
      payDate: "2026-03-26",
      taxYear: "2026",
      periodNumber: 3,
    },
    currency: "AED",
    pay: 2_500_000,
    sacrifice: 100_000,
  },
};

type Flags = Partial<Record<"taxable" | "insurable" | "pensionable" | "basic", boolean>>;

function payLine(
  code: string,
  kind: "earning" | "deduction",
  amountMinor: number,
  flags: Flags,
): PayLineInput {
  return {
    code,
    label: code,
    kind,
    amountMinor,
    taxable: flags.taxable ?? false,
    insurable: flags.insurable ?? false,
    pensionable: flags.pensionable ?? false,
    basic: flags.basic ?? false,
  };
}

const ALL: Flags = { taxable: true, insurable: true, pensionable: true, basic: true };

function calculate(j: PayrollJurisdiction, lines: PayLineInput[]): PayrollCalculationResult {
  const f = FIXTURES[j];
  return payrollModuleFor(j).calculate({
    employee: { ...f.employee, jurisdiction: j },
    period: f.period,
    currency: f.currency,
    lines,
    yearToDate: { taxYear: f.period.taxYear, figures: {} },
  });
}

/** What the rules computed: the statutory lines and the totals, without the entered lines. */
function charged(r: PayrollCalculationResult): unknown {
  return {
    statutory: r.lines
      .filter((l) => l.statutory)
      .map((l) => ({ code: l.code, kind: l.kind, amountMinor: l.amountMinor })),
    gross: r.grossMinor,
    net: r.netMinor,
    employerCost: r.employerCostMinor,
  };
}

/** A deduction flagged `flag` alone, beside pay carrying every flag. */
function withSacrifice(j: PayrollJurisdiction, flag: keyof Flags): PayrollCalculationResult {
  const f = FIXTURES[j];
  return calculate(j, [
    payLine("basic", "earning", f.pay, ALL),
    payLine("sacrifice", "deduction", f.sacrifice, { [flag]: true }),
  ]);
}

/** The same deduction carrying no flag. */
function plainDeduction(j: PayrollJurisdiction): PayrollCalculationResult {
  const f = FIXTURES[j];
  return calculate(j, [
    payLine("basic", "earning", f.pay, ALL),
    payLine("sacrifice", "deduction", f.sacrifice, {}),
  ]);
}

/**
 * The pay itself lowered in `flag`'s base by the deduction, and the rest of the pay kept in every
 * other base: gross, every other base and the deductions are the same as {@link withSacrifice}'s.
 */
function lowerEarning(j: PayrollJurisdiction, flag: PayLineBaseFlag): PayrollCalculationResult {
  const f = FIXTURES[j];
  return calculate(j, [
    payLine("basic", "earning", f.pay - f.sacrifice, ALL),
    payLine("extra", "earning", f.sacrifice, { ...ALL, basic: false, [flag]: false }),
    payLine("sacrifice", "deduction", f.sacrifice, {}),
  ]);
}

describe("PAY_LINE_FLAG_MEANINGS", () => {
  it("says what every flag means on an earning and on a deduction", () => {
    expect(Object.keys(PAY_LINE_FLAG_MEANINGS).sort()).toEqual([...PAY_LINE_FLAGS].sort());
    for (const flag of PAY_LINE_FLAGS) {
      expect(PAY_LINE_FLAG_MEANINGS[flag].earning.length).toBeGreaterThan(0);
      expect(PAY_LINE_FLAG_MEANINGS[flag].deduction.length).toBeGreaterThan(0);
    }
  });

  it("declares every jurisdiction's bases, over every base flag", () => {
    expect(Object.keys(PAYROLL_FLAG_BASES).sort()).toEqual([...PAYROLL_JURISDICTIONS].sort());
    for (const j of PAYROLL_JURISDICTIONS) {
      expect(Object.keys(PAYROLL_FLAG_BASES[j]).sort()).toEqual([...PAY_LINE_BASE_FLAGS].sort());
      // Every jurisdiction has a social-insurance wage, so `insurable` is never inert.
      expect(PAYROLL_FLAG_BASES[j].insurable).toBe(true);
    }
  });

  it("computes an entered base as flagged earnings less flagged deductions, never below zero", () => {
    const lines = [
      payLine("a", "earning", 1_000, { insurable: true }),
      payLine("b", "earning", 500, { taxable: true }),
      payLine("c", "deduction", 300, { insurable: true }),
    ];
    expect(enteredBase(lines, "insurable")).toBe(700);
    expect(enteredBase(lines, "taxable")).toBe(500);
    expect(enteredBase(lines, "pensionable")).toBe(0);
    expect(enteredBase([payLine("c", "deduction", 300, { insurable: true })], "insurable")).toBe(0);
  });

  it("keeps a negative entered base in enteredNet, which enteredBase floors (ADR-0626)", () => {
    const lines = [
      payLine("a", "earning", 200, { taxable: true }),
      payLine("c", "deduction", 300, { taxable: true }),
    ];
    expect(enteredNet(lines, "taxable")).toBe(-100);
    expect(enteredBase(lines, "taxable")).toBe(0);
  });

  it("has every module compute its flagged bases through the contract, none by its own sum", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const file of ["gb.ts", "eg.ts", "gulf-common.ts"]) {
      const source = readFileSync(join(here, "jurisdictions", file), "utf8");
      expect(source).toMatch(/entered(Base|Net)\(/);
      expect(source).not.toMatch(/filter\(\(l\) => l\[flag\]\)/);
    }
  });
});

describe.each(PAYROLL_JURISDICTIONS)("%s reads a deduction's flags as the contract says", (j) => {
  for (const flag of PAY_LINE_BASE_FLAGS) {
    if (PAYROLL_FLAG_BASES[j][flag]) {
      it(`takes a ${flag} deduction off that base, exactly as lowering the pay would`, () => {
        expect(charged(withSacrifice(j, flag))).toEqual(charged(lowerEarning(j, flag)));
      });
      it(`charges something different for a ${flag} deduction than for a plain one`, () => {
        // Non-vacuity: the base is really used by this module's rules.
        expect(charged(withSacrifice(j, flag))).not.toEqual(charged(plainDeduction(j)));
      });
    } else {
      it(`ignores ${flag} on a deduction, having no such base`, () => {
        expect(charged(withSacrifice(j, flag))).toEqual(charged(plainDeduction(j)));
      });
    }
  }

  it("ignores basic on a deduction", () => {
    expect(charged(withSacrifice(j, "basic"))).toEqual(charged(plainDeduction(j)));
  });
});
