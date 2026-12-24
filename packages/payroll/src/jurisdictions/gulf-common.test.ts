import { describe, expect, it } from "vitest";
import { PayrollRefusal } from "../contract.js";
import {
  addRates,
  amountText,
  countedServiceDays,
  daysInclusive,
  divideHalfUp,
  epochDay,
  ibanChecksumValid,
  money,
  percent,
} from "./gulf-common.js";

describe("dates", () => {
  it("counts both ends of a range", () => {
    expect(daysInclusive("2026-03-01", "2026-03-31", "x")).toBe(31);
    expect(daysInclusive("2024-02-01", "2024-02-29", "x")).toBe(29);
  });
  it("refuses an impossible date", () => {
    expect(() => epochDay("2026-02-30", "d")).toThrow(PayrollRefusal);
    expect(() => epochDay("2026-2-3", "d")).toThrow(PayrollRefusal);
  });
  it("counts service less unpaid leave and refuses nonsense", () => {
    expect(countedServiceDays("2026-01-01", "2026-12-31", 10)).toBe(355);
    expect(() => countedServiceDays("2026-02-01", "2026-01-01", 0)).toThrow(PayrollRefusal);
    expect(() => countedServiceDays("2026-01-01", "2026-01-10", 11)).toThrow(PayrollRefusal);
    expect(() => countedServiceDays("2026-01-01", "2026-01-10", -1)).toThrow(PayrollRefusal);
    expect(() => countedServiceDays("2026-01-01", "2026-01-10", 1.5)).toThrow(PayrollRefusal);
  });
});

describe("arithmetic", () => {
  it("divides half up exactly", () => {
    expect(divideHalfUp(5n, 2n)).toBe(3);
    expect(divideHalfUp(7n, 3n)).toBe(2);
    expect(divideHalfUp(0n, 7n)).toBe(0);
  });
  it("adds decimal rates exactly", () => {
    expect(addRates("0.125", "0.025")).toBe("0.150");
    expect(addRates("0.1", "0.02")).toBe("0.12");
    expect(addRates("1", "2")).toBe("3");
  });
  it("renders amounts and rates", () => {
    expect(amountText(1_678_125, ",")).toBe("16781,25");
    expect(amountText(5, ".")).toBe("0.05");
    expect(amountText(0, ".")).toBe("0.00");
    expect(money("SAR", 4_500_000)).toBe("SAR 45,000.00");
    expect(percent("0.0975")).toBe("9.75%");
    expect(percent("0.0075")).toBe("0.75%");
    expect(percent("0.150")).toBe("15%");
    expect(percent("0.105")).toBe("10.5%");
  });
});

describe("IBAN check digits", () => {
  it("accepts valid and refuses altered IBANs", () => {
    expect(ibanChecksumValid("SA0380000000608010167519")).toBe(true);
    expect(ibanChecksumValid("AE250260001015023456701")).toBe(true);
    expect(ibanChecksumValid("SA0480000000608010167519")).toBe(false);
    expect(ibanChecksumValid("not an iban")).toBe(false);
  });
});
