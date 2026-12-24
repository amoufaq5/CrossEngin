import { describe, expect, it } from "vitest";
import { GB_2026_27_STUDENT_LOANS } from "./gb-rules.js";
import { loanDeductionPence, operatedPlan, periodicThresholdPence } from "./gb-student-loan.js";

const t = GB_2026_27_STUDENT_LOANS.thresholdsPounds;

describe("periodic thresholds", () => {
  it("match HMRC's published monthly and weekly figures for 2026-27", () => {
    expect(periodicThresholdPence(t.plan1, "monthly")).toBe(224_166);
    expect(periodicThresholdPence(t.plan2, "monthly")).toBe(244_875);
    expect(periodicThresholdPence(t.plan4, "monthly")).toBe(281_625);
    expect(periodicThresholdPence(t.plan5, "monthly")).toBe(208_333);
    expect(
      periodicThresholdPence(GB_2026_27_STUDENT_LOANS.postgraduateThresholdPounds, "monthly"),
    ).toBe(175_000);
    expect(periodicThresholdPence(t.plan1, "weekly")).toBe(51_730);
    expect(periodicThresholdPence(t.plan2, "weekly")).toBe(56_509);
    expect(periodicThresholdPence(t.plan4, "weekly")).toBe(64_990);
    expect(periodicThresholdPence(t.plan5, "weekly")).toBe(48_076);
    expect(
      periodicThresholdPence(GB_2026_27_STUDENT_LOANS.postgraduateThresholdPounds, "weekly"),
    ).toBe(40_384);
  });
  it("round down to the penny for fortnightly and four-weekly payrolls", () => {
    expect(periodicThresholdPence(t.plan2, "fortnightly")).toBe(113_019); // 29385 / 26 = 1130.1923
    expect(periodicThresholdPence(t.plan2, "four_weekly")).toBe(226_038); // 29385 / 13 = 2260.3846
  });
});

describe("deductions on £3,000 a month", () => {
  const pay = 300_000;
  it("plan 1: 9% of £758.34 = £68.25 → £68", () => {
    expect(loanDeductionPence(pay, periodicThresholdPence(t.plan1, "monthly"), "0.09")).toBe(6_800);
  });
  it("plan 2: 9% of £551.25 = £49.61 → £49", () => {
    expect(loanDeductionPence(pay, periodicThresholdPence(t.plan2, "monthly"), "0.09")).toBe(4_900);
  });
  it("plan 4: 9% of £183.75 = £16.54 → £16", () => {
    expect(loanDeductionPence(pay, periodicThresholdPence(t.plan4, "monthly"), "0.09")).toBe(1_600);
  });
  it("plan 5: 9% of £916.67 = £82.50 → £82", () => {
    expect(loanDeductionPence(pay, periodicThresholdPence(t.plan5, "monthly"), "0.09")).toBe(8_200);
  });
  it("postgraduate: 6% of £1,250 = £75", () => {
    expect(loanDeductionPence(pay, periodicThresholdPence(21_000, "monthly"), "0.06")).toBe(7_500);
  });
  it("nothing at or below the threshold, and nothing under a pound", () => {
    expect(loanDeductionPence(244_875, 244_875, "0.09")).toBe(0);
    expect(loanDeductionPence(245_985, 244_875, "0.09")).toBe(0); // 9% of £11.10 = £0.99
    expect(loanDeductionPence(245_987, 244_875, "0.09")).toBe(100); // 9% of £11.12 = £1.0008
  });
});

describe("operatedPlan", () => {
  it("operates the plan with the lowest threshold", () => {
    expect(operatedPlan([])).toBeNull();
    expect(operatedPlan(["plan2"])).toBe("plan2");
    expect(operatedPlan(["plan4", "plan2", "plan1"])).toBe("plan1");
    expect(operatedPlan(["plan1", "plan5"])).toBe("plan5");
  });
});
