import { describe, expect, it } from "vitest";
import {
  END_OF_SERVICE_REASONS,
  PayrollRefusal,
  type EndOfServiceInput,
  type EndOfServiceReason,
} from "../contract.js";
import { aePayroll } from "./ae.js";

const TERMINATION = "2026-09-30";

function hireFor(days: number): string {
  return new Date(Date.UTC(2026, 8, 30) - (days - 1) * 86_400_000).toISOString().slice(0, 10);
}

function eos(
  days: number,
  opts: {
    reason?: EndOfServiceReason;
    unpaid?: number;
    basic?: number;
    wage?: number;
    facts?: Record<string, unknown>;
    nationality?: string;
  } = {},
): EndOfServiceInput {
  return {
    employee: {
      employeeId: "e1",
      jurisdiction: "AE",
      nationality: opts.nationality ?? "IN",
      birthDate: null,
      hireDate: hireFor(days + (opts.unpaid ?? 0)),
      terminationDate: TERMINATION,
      jurisdictionFacts: opts.facts ?? {
        emirate: "dubai",
        pensionScheme: "none",
        pensionRegistrationDate: null,
        molPersonCode: "00915012345663",
      },
    },
    terminationDate: TERMINATION,
    reason: opts.reason ?? "termination_by_employer",
    lastBasicMonthlyMinor: opts.basic ?? 1_000_000,
    lastMonthlyWageMinor: opts.wage ?? 1_500_000,
    unpaidLeaveDays: opts.unpaid ?? 0,
    currency: "AED",
  };
}

function gratuity(input: EndOfServiceInput): number {
  const end = aePayroll.endOfService;
  if (end === undefined) throw new Error("AE module has no endOfService");
  return end(input).amountMinor;
}

function refusalCode(input: EndOfServiceInput): string {
  try {
    gratuity(input);
  } catch (e) {
    if (e instanceof PayrollRefusal) return e.code;
    throw e;
  }
  return "none";
}

describe("UAE gratuity (Article 51)", () => {
  it("pays nothing under one year", () => {
    expect(gratuity(eos(364))).toBe(0);
  });
  it("pays 21 days' basic wage a year for the first five years", () => {
    // 10,000 × 12 / 365 × 21 = 6,904.11
    expect(gratuity(eos(365))).toBe(690_411);
    // 63 days = 20,712.33
    expect(gratuity(eos(3 * 365))).toBe(2_071_233);
  });
  it("pays 30 days a year after five years", () => {
    // 105 + 60 = 165 days = 54,246.58
    expect(gratuity(eos(7 * 365))).toBe(5_424_658);
  });
  it("pro-rates a part year", () => {
    // 400 days → 400 × 21 / 365 = 23.0137 days; × 10,000 × 12 / 365 = 7,566.1475, half up
    expect(gratuity(eos(400))).toBe(756_615);
  });
  it("does not count unpaid leave", () => {
    expect(gratuity(eos(3 * 365, { unpaid: 45 }))).toBe(2_071_233);
    expect(gratuity(eos(340, { unpaid: 30 }))).toBe(0);
  });
  it("caps the gratuity at two years' wage", () => {
    // 30 years would be 855 days = 281,095.89; the cap is 24 × 10,000
    const end = aePayroll.endOfService;
    if (end === undefined) throw new Error("no endOfService");
    const r = end(eos(30 * 365, { wage: 1_000_000 }));
    expect(r.amountMinor).toBe(24_000_000);
    expect(r.basis).toContain("capped");
    expect(gratuity(eos(30 * 365, { wage: 1_500_000 }))).toBe(28_109_589);
  });
  it("does not depend on the reason", () => {
    for (const reason of END_OF_SERVICE_REASONS)
      expect(gratuity(eos(3 * 365, { reason }))).toBe(2_071_233);
  });
});

describe("UAE gratuity refusals", () => {
  it("refuses a pension member by name", () => {
    expect(
      refusalCode(
        eos(3 * 365, {
          nationality: "AE",
          facts: {
            emirate: "dubai",
            pensionScheme: "gpssa",
            pensionRegistrationDate: "2015-01-01",
            molPersonCode: "00915012345663",
          },
        }),
      ),
    ).toBe("end_of_service_not_supported");
  });
  it("refuses bad amounts, currency, facts and dates", () => {
    expect(refusalCode(eos(400, { basic: 2_000_000, wage: 1_500_000 }))).toBe("facts_invalid");
    expect(refusalCode(eos(400, { basic: -1 }))).toBe("facts_invalid");
    expect(refusalCode({ ...eos(400), currency: "SAR" })).toBe("currency_mismatch");
    expect(refusalCode(eos(400, { facts: { emirate: "dubai" } }))).toBe("facts_invalid");
    expect(refusalCode({ ...eos(400), unpaidLeaveDays: 5_000 })).toBe("facts_invalid");
    expect(refusalCode({ ...eos(400), terminationDate: "2025-12-31" })).toBe("rule_set_not_found");
  });
});
