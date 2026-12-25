import { describe, expect, it } from "vitest";
import { annualTaxPiastres, monthlySalaryTax } from "./eg-tax.js";

const egp = (pounds: number): number => pounds * 100;

describe("annualTaxPiastres (Law 7 of 2024)", () => {
  it("charges nothing up to 40,000", () => {
    expect(annualTaxPiastres(0)).toBe(0);
    expect(annualTaxPiastres(40_000)).toBe(0);
  });
  it("charges each band in turn below 600,000", () => {
    expect(annualTaxPiastres(55_000)).toBe(egp(1_500));
    expect(annualTaxPiastres(70_000)).toBe(egp(3_750));
    expect(annualTaxPiastres(200_000)).toBe(egp(29_750));
    expect(annualTaxPiastres(400_000)).toBe(egp(74_750));
    // 74,750 + 200,000 × 25%
    expect(annualTaxPiastres(600_000)).toBe(egp(124_750));
  });
  it("matches the published worked example: 146,800 → 19,110", () => {
    expect(annualTaxPiastres(146_800)).toBe(egp(19_110));
  });
  it("withdraws the zero band just above 600,000", () => {
    // 55,000 × 10% + 15,000 × 15% + 130,000 × 20% + 200,000 × 22.5% + 200,010 × 25%
    expect(annualTaxPiastres(600_010)).toBe(egp(5_500 + 2_250 + 26_000 + 45_000) + 5_000_250);
  });
  it("charges the first 70,000 at 15% between 700,000 and 800,000", () => {
    // 70,000 × 15% + 130,000 × 20% + 200,000 × 22.5% + 350,000 × 25%
    expect(annualTaxPiastres(750_000)).toBe(egp(10_500 + 26_000 + 45_000 + 87_500));
  });
  it("charges the first 200,000 at 20% between 800,000 and 900,000", () => {
    expect(annualTaxPiastres(850_000)).toBe(egp(40_000 + 45_000 + 112_500));
  });
  it("matches the published example for 1,000,000: 240,000", () => {
    expect(annualTaxPiastres(1_000_000)).toBe(egp(240_000));
  });
  it("charges 25% on the first 1,200,000 and 27.5% above", () => {
    expect(annualTaxPiastres(1_200_000)).toBe(egp(90_000 + 200_000)); // still the 900k–1.2m column
    expect(annualTaxPiastres(1_300_000)).toBe(egp(300_000 + 27_500));
  });
});

describe("monthlySalaryTax", () => {
  it("annualises, takes the exemption off, rounds down to ten pounds and divides by twelve", () => {
    // 13,900.42 × 12 = 166,805.04 − 20,000 = 146,805 → 146,800
    const r = monthlySalaryTax(1_390_042);
    expect(r.annualNetPounds).toBe(146_800);
    expect(r.annualTaxPiastres).toBe(egp(19_110));
    expect(r.monthlyTaxPiastres).toBe(159_250);
  });
  it("rounds the month's share half up to the piastre", () => {
    // annual net 55,000 → 1,500 / 12 = 125.00; annual net 40,010 → 1.00 / 12 = 0.0833 → 0.08
    expect(monthlySalaryTax(egp(75_000 / 12)).monthlyTaxPiastres).toBe(egp(125));
    expect(monthlySalaryTax(500_084).monthlyTaxPiastres).toBe(8); // 5,000.84 × 12 − 20,000 = 40,010.08
  });
  it("owes nothing within the exemption", () => {
    expect(monthlySalaryTax(egp(1_000))).toMatchObject({
      annualNetPounds: 0,
      monthlyTaxPiastres: 0,
    });
    expect(monthlySalaryTax(-500).monthlyTaxPiastres).toBe(0);
  });
});

describe("irregularPayTax (difference method)", () => {
  it("charges the bonus the annual tax it adds, once", async () => {
    const { irregularPayTax } = await import("./eg-tax.js");
    const t = irregularPayTax(egp(10_000), egp(30_000));
    expect(t.regular.monthlyTaxPiastres).toBe(egp(812.5));
    expect(t.annualWithIrregular.annualTaxPiastres).toBe(egp(15_750));
    expect(t.irregularTaxPiastres).toBe(egp(6_000));
  });
});
