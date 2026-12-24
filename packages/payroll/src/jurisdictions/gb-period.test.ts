import { describe, expect, it } from "vitest";
import { payeTableFor, taxMonthOf, taxWeekOf } from "./gb-period.js";

const START = "2026-04-06";

describe("tax weeks and months", () => {
  it("number weeks from 6 April", () => {
    expect(taxWeekOf("2026-04-06", START)).toBe(1);
    expect(taxWeekOf("2026-04-12", START)).toBe(1);
    expect(taxWeekOf("2026-04-13", START)).toBe(2);
    expect(taxWeekOf("2027-04-04", START)).toBe(52);
    expect(taxWeekOf("2027-04-05", START)).toBe(53);
  });
  it("number months from the 6th", () => {
    expect(taxMonthOf("2026-04-06")).toBe(1);
    expect(taxMonthOf("2026-05-05")).toBe(1);
    expect(taxMonthOf("2026-05-06")).toBe(2);
    expect(taxMonthOf("2026-12-31")).toBe(9);
    expect(taxMonthOf("2027-01-05")).toBe(9);
    expect(taxMonthOf("2027-01-31")).toBe(10);
    expect(taxMonthOf("2027-04-05")).toBe(12);
  });
});

describe("payeTableFor", () => {
  it("uses the tax week of the pay date for a cumulative weekly code", () => {
    expect(payeTableFor("weekly", "2026-04-17", START)).toEqual({
      unit: "week",
      cumulativeNumber: 2,
      nonCumulativeNumber: 1,
      extraWeek: false,
      taxPeriod: 2,
    });
  });
  it("uses week 2 and week 4 tables for a non-cumulative fortnightly or four-weekly code", () => {
    expect(payeTableFor("fortnightly", "2026-04-17", START).nonCumulativeNumber).toBe(2);
    expect(payeTableFor("four_weekly", "2026-05-01", START)).toMatchObject({
      cumulativeNumber: 4,
      nonCumulativeNumber: 4,
    });
  });
  it("marks a week 53 pay date as an extra week", () => {
    expect(payeTableFor("weekly", "2027-04-05", START)).toMatchObject({
      extraWeek: true,
      taxPeriod: 53,
    });
    expect(payeTableFor("fortnightly", "2027-04-05", START).extraWeek).toBe(true);
  });
  it("uses the tax month for a monthly payroll", () => {
    expect(payeTableFor("monthly", "2026-06-30", START)).toMatchObject({
      unit: "month",
      cumulativeNumber: 3,
      nonCumulativeNumber: 1,
    });
  });
});
