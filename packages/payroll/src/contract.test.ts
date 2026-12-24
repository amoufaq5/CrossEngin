import { describe, expect, it } from "vitest";
import {
  applyRate,
  PayrollRefusal,
  PAYROLL_JURISDICTIONS,
  PayLineInputSchema,
  PayPeriodSchema,
  ruleSetFor,
  sumMinor,
  notImplementedModule,
} from "./contract.js";
import { PAYROLL_MODULES } from "./registry.js";

describe("applyRate", () => {
  it("rounds half up by default", () => {
    expect(applyRate(1000, "0.0975")).toBe(98); // 97.5 → 98
    expect(applyRate(1000, "0.0974")).toBe(97);
  });
  it("rounds down and up on request", () => {
    expect(applyRate(1000, "0.0975", "down")).toBe(97);
    expect(applyRate(1001, "0.2", "up")).toBe(201); // 200.2 → 201
  });
  it("is exact on large salaries", () => {
    expect(applyRate(9_999_999_999, "0.2")).toBe(2_000_000_000);
  });
  it("refuses a malformed rate", () => {
    expect(() => applyRate(100, "9.75%")).toThrow(RangeError);
    expect(() => applyRate(100, "-0.1")).toThrow(RangeError);
  });
});

describe("contract schemas", () => {
  it("refuses a period that ends before it starts", () => {
    const r = PayPeriodSchema.safeParse({
      frequency: "monthly",
      periodStart: "2026-02-01",
      periodEnd: "2026-01-31",
      payDate: "2026-02-28",
      taxYear: "2026",
      periodNumber: 2,
    });
    expect(r.success).toBe(false);
  });
  it("refuses a negative pay line", () => {
    const r = PayLineInputSchema.safeParse({
      code: "basic",
      label: "Basic",
      kind: "earning",
      amountMinor: -1,
      taxable: true,
      insurable: true,
      pensionable: true,
      basic: true,
    });
    expect(r.success).toBe(false);
  });
  it("sums exactly and refuses overflow", () => {
    expect(sumMinor([1, 2, 3])).toBe(6);
    expect(() => sumMinor([Number.MAX_SAFE_INTEGER, 1])).toThrow(RangeError);
  });
});

describe("registry", () => {
  it("has a module for every jurisdiction, keyed by its own code", () => {
    for (const j of PAYROLL_JURISDICTIONS) expect(PAYROLL_MODULES[j].jurisdiction).toBe(j);
  });
  it("a module with no rule set refuses by name", () => {
    const m = notImplementedModule("GB", "GBP");
    expect(() => ruleSetFor(m, "2026-04-06")).toThrow(PayrollRefusal);
    try {
      m.calculate({} as never);
    } catch (e) {
      expect((e as PayrollRefusal).code).toBe("jurisdiction_not_implemented");
    }
  });
});
