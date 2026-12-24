import { describe, expect, it } from "vitest";
import { calculatePension, pensionBasePence, percentToRate, sumPercent } from "./gb-pension.js";

describe("percentToRate", () => {
  it("converts percentages exactly", () => {
    expect(percentToRate("5")).toBe("0.05");
    expect(percentToRate("4.5")).toBe("0.045");
    expect(percentToRate("0.25")).toBe("0.0025");
    expect(percentToRate("100")).toBe("1.00");
    expect(() => percentToRate("5%")).toThrow(RangeError);
  });
  it("adds percentages exactly", () => {
    expect(sumPercent("5", "3")).toBe("8");
    expect(sumPercent("4.75", "3.25")).toBe("8");
    expect(sumPercent("0.1", "0.2")).toBe("0.3");
  });
});

describe("qualifying earnings", () => {
  it("are pay between the lower and upper limits for the period", () => {
    expect(pensionBasePence(300_000, "qualifying_earnings", "monthly")).toBe(248_000); // £3,000 − £520
    expect(pensionBasePence(50_000, "qualifying_earnings", "monthly")).toBe(0);
    expect(pensionBasePence(52_000, "qualifying_earnings", "monthly")).toBe(0);
    expect(pensionBasePence(500_000, "qualifying_earnings", "monthly")).toBe(366_900); // £4,189 − £520
    expect(pensionBasePence(100_000, "qualifying_earnings", "weekly")).toBe(84_700); // £967 − £120
    expect(pensionBasePence(300_000, "pensionable_pay", "monthly")).toBe(300_000);
  });
});

describe("calculatePension", () => {
  const facts = { employeePct: "5", employerPct: "3", basis: "qualifying_earnings" } as const;
  it("deducts the gross contribution before tax under a net pay arrangement", () => {
    expect(calculatePension(300_000, { ...facts, scheme: "net_pay" }, "monthly")).toEqual({
      basePence: 248_000,
      employeeGrossPence: 12_400,
      employeeDeductionPence: 12_400,
      reliefAtSourcePence: 0,
      employerPence: 7_440,
      belowMinimum: false,
    });
  });
  it("deducts 80% under relief at source and reports the relief the scheme claims", () => {
    expect(
      calculatePension(300_000, { ...facts, scheme: "relief_at_source" }, "monthly"),
    ).toMatchObject({
      employeeDeductionPence: 9_920,
      reliefAtSourcePence: 2_480,
      employerPence: 7_440,
    });
  });
  it("flags contributions below the automatic-enrolment minimum", () => {
    expect(
      calculatePension(
        300_000,
        { scheme: "net_pay", employeePct: "6", employerPct: "2", basis: "qualifying_earnings" },
        "monthly",
      ).belowMinimum,
    ).toBe(true);
    expect(
      calculatePension(
        300_000,
        { scheme: "net_pay", employeePct: "4", employerPct: "3", basis: "qualifying_earnings" },
        "monthly",
      ).belowMinimum,
    ).toBe(true);
    expect(
      calculatePension(
        300_000,
        { scheme: "net_pay", employeePct: "2", employerPct: "1", basis: "pensionable_pay" },
        "monthly",
      ).belowMinimum,
    ).toBe(false);
  });
  it("contributes nothing with no scheme", () => {
    expect(
      calculatePension(300_000, { ...facts, scheme: "none" }, "monthly").employeeDeductionPence,
    ).toBe(0);
  });
});
