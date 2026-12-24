import { describe, expect, it } from "vitest";
import { PayrollRefusal, type EndOfServiceInput, type EndOfServiceReason } from "../contract.js";
import { saPayroll } from "./sa.js";

const TERMINATION = "2026-06-30";

/** The hire date that gives `days` calendar days of service ending on TERMINATION, both ends counted. */
function hireFor(days: number): string {
  const t = Date.UTC(2026, 5, 30) - (days - 1) * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

function eos(
  days: number,
  reason: EndOfServiceReason,
  opts: { circumstance?: string; unpaid?: number; wage?: number; currency?: string } = {},
): EndOfServiceInput {
  return {
    employee: {
      employeeId: "e1",
      jurisdiction: "SA",
      nationality: "EG",
      birthDate: null,
      hireDate: hireFor(days + (opts.unpaid ?? 0)),
      terminationDate: TERMINATION,
      jurisdictionFacts: {
        gosiNumber: "123456789",
        gosiRegistrationDate: null,
        housingAllowanceInContributoryWage: true,
        iqamaOrNationalId: "2012345678",
        ...(opts.circumstance === undefined ? {} : { resignationCircumstance: opts.circumstance }),
      },
    },
    terminationDate: TERMINATION,
    reason,
    lastBasicMonthlyMinor: 800_000,
    lastMonthlyWageMinor: opts.wage ?? 1_000_000,
    unpaidLeaveDays: opts.unpaid ?? 0,
    currency: opts.currency ?? "SAR",
  };
}

const award = (input: EndOfServiceInput): number => {
  const end = saPayroll.endOfService;
  if (end === undefined) throw new Error("SA module has no endOfService");
  return end(input).amountMinor;
};

describe("SA end-of-service award (Article 84)", () => {
  it("pays half a month a year for the first five years", () => {
    expect(award(eos(3 * 365, "termination_by_employer"))).toBe(1_500_000);
    expect(award(eos(5 * 365, "end_of_fixed_term"))).toBe(2_500_000);
  });
  it("pays a full month a year after five years", () => {
    expect(award(eos(7 * 365, "termination_by_employer"))).toBe(4_500_000);
    expect(award(eos(12 * 365, "retirement"))).toBe(9_500_000);
  });
  it("pro-rates a part year to the halala", () => {
    // 10,000 × 400 / 730 = 5,479.452 SAR
    expect(award(eos(400, "death_or_disability"))).toBe(547_945);
    // 5 years + 100 days: 2.5 months + 100/365 of a month = 27,739.73 SAR
    expect(award(eos(5 * 365 + 100, "termination_by_employer"))).toBe(2_773_973);
  });
  it("does not count unpaid leave", () => {
    expect(award(eos(3 * 365, "termination_by_employer", { unpaid: 30 }))).toBe(1_500_000);
  });
  it("explains the figure", () => {
    const end = saPayroll.endOfService;
    if (end === undefined) throw new Error("no endOfService");
    const r = end(eos(3 * 365, "termination_by_employer"));
    expect(r.ruleSetId).toBe("SA-2026");
    expect(r.basis).toContain("1095 counted day(s)");
    expect(r.basis).toContain("the full award");
  });
});

describe("SA resignation (Articles 85, 87, 81)", () => {
  it("pays nothing under two years", () => {
    expect(award(eos(365, "resignation"))).toBe(0);
    expect(award(eos(2 * 365 - 1, "resignation"))).toBe(0);
  });
  it("pays one third from two to five years", () => {
    expect(award(eos(3 * 365, "resignation"))).toBe(500_000);
    // exactly two years: 10,000 × 730/730 / 3
    expect(award(eos(2 * 365, "resignation"))).toBe(333_333);
  });
  it("pays two thirds from five to ten years", () => {
    expect(award(eos(7 * 365, "resignation"))).toBe(3_000_000);
  });
  it("pays the whole award from ten years", () => {
    expect(award(eos(12 * 365, "resignation"))).toBe(9_500_000);
    expect(award(eos(10 * 365, "resignation"))).toBe(7_500_000);
  });
  it("pays the whole award for the Article 87 and 81 circumstances", () => {
    for (const circumstance of [
      "force_majeure",
      "marriage_within_six_months",
      "childbirth_within_three_months",
      "employer_breach_article_81",
    ]) {
      expect(award(eos(365, "resignation", { circumstance }))).toBe(500_000);
    }
    expect(award(eos(365, "resignation", { circumstance: "none" }))).toBe(0);
  });
  it("forfeits the award on dismissal under Article 80", () => {
    expect(award(eos(12 * 365, "dismissal_for_cause"))).toBe(0);
  });
});

describe("SA end-of-service refusals", () => {
  const refusalCode = (input: EndOfServiceInput): string => {
    try {
      award(input);
    } catch (e) {
      if (e instanceof PayrollRefusal) return e.code;
      throw e;
    }
    return "none";
  };
  it("refuses a bad currency, wage, date or unpaid leave", () => {
    expect(refusalCode(eos(400, "resignation", { currency: "AED" }))).toBe("currency_mismatch");
    expect(refusalCode(eos(400, "resignation", { wage: -1 }))).toBe("facts_invalid");
    expect(refusalCode({ ...eos(400, "resignation"), unpaidLeaveDays: 1_000 })).toBe(
      "facts_invalid",
    );
    expect(refusalCode({ ...eos(400, "resignation"), terminationDate: "2026-13-01" })).toBe(
      "facts_invalid",
    );
    expect(refusalCode({ ...eos(400, "resignation"), terminationDate: "2026-07-01" })).toBe("none");
    expect(refusalCode({ ...eos(400, "resignation"), terminationDate: "2027-01-01" })).toBe(
      "rule_set_not_found",
    );
  });
  it("refuses a termination before the hire date", () => {
    const input = eos(400, "resignation");
    expect(refusalCode({ ...input, employee: { ...input.employee, hireDate: "2026-07-05" } })).toBe(
      "facts_invalid",
    );
  });
  it("refuses malformed facts", () => {
    expect(refusalCode(eos(400, "resignation", { circumstance: "bored" }))).toBe("facts_invalid");
  });
});
