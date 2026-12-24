import { describe, expect, it } from "vitest";
import { PAY_FREQUENCIES } from "../contract.js";
import { calculateNic, derivedNicThresholdPence, nicBands, roundNic } from "./gb-nic.js";
import {
  GB_2026_27_NIC_ANNUAL,
  GB_2026_27_NIC_RATES,
  GB_2026_27_NIC_THRESHOLDS,
  NI_CATEGORIES,
} from "./gb-rules.js";

const weekly = GB_2026_27_NIC_THRESHOLDS.weekly;
const monthly = GB_2026_27_NIC_THRESHOLDS.monthly;
const nic = (pence: number, cat: keyof typeof GB_2026_27_NIC_RATES, t = weekly) =>
  calculateNic(pence, t, GB_2026_27_NIC_RATES[cat]);

describe("thresholds", () => {
  it("are what HMRC's rule derives from the annual figures, for every frequency", () => {
    for (const f of PAY_FREQUENCIES) {
      const t = GB_2026_27_NIC_THRESHOLDS[f];
      expect(t.st, f).toBe(derivedNicThresholdPence(GB_2026_27_NIC_ANNUAL.st, f));
      expect(t.lel, f).toBe(derivedNicThresholdPence(GB_2026_27_NIC_ANNUAL.lel, f));
      expect(t.pt, f).toBe(derivedNicThresholdPence(GB_2026_27_NIC_ANNUAL.pt, f));
      expect(t.fust, f).toBe(derivedNicThresholdPence(GB_2026_27_NIC_ANNUAL.fust, f));
      expect(t.uel, f).toBe(derivedNicThresholdPence(GB_2026_27_NIC_ANNUAL.uel, f));
    }
  });
  it("cover every category letter", () => {
    expect(Object.keys(GB_2026_27_NIC_RATES).sort()).toEqual([...NI_CATEGORIES].sort());
  });
});

describe("roundNic (regulation 12(1)(b) as HMRC applies it)", () => {
  it("rounds on the third decimal place: 5 or less down, 6 or more up", () => {
    expect(roundNic([[675_558, 100]])).toBe(6_755); // £67.5558 → £67.55
    expect(roundNic([[675_568, 100]])).toBe(6_756); // £67.5568 → £67.56
    expect(roundNic([[3_353, 1_500]])).toBe(503); // £5.0295 → £5.03
    expect(roundNic([[2_400, 185]])).toBe(44); // £0.444 → £0.44
  });
});

describe("HMRC worked examples (NI guidance for software developers 2026-27, appendix)", () => {
  it("example 1: £129.53 a week, category A", () => {
    const r = nic(12_953, "A");
    expect(r.employeePence).toBe(0);
    expect(r.employerPence).toBe(503);
    expect(r.reachedLel).toBe(true);
  });
  it("example 2: £1,000 a week, category A", () => {
    const r = nic(100_000, "A");
    expect(r.employeePence).toBe(5_866);
    expect(r.employerPence).toBe(13_560);
  });
  it("example 3: £508 for two weeks, category B", () => {
    const r = nic(50_800, "B", GB_2026_27_NIC_THRESHOLDS.fortnightly);
    expect(r.employeePence).toBe(44);
    expect(r.employerPence).toBe(4_725);
  });
  it("example 4: £1,004 a week, category M", () => {
    const r = nic(100_400, "M");
    expect(r.employeePence).toBe(5_874);
    expect(r.employerPence).toBe(555);
  });
});

describe("boundaries", () => {
  it("charges nothing at or below the ST", () => {
    expect(nic(9_600, "A")).toMatchObject({
      employeePence: 0,
      employerPence: 0,
      reachedLel: false,
    });
  });
  it("charges the employer just above the ST, below the LEL", () => {
    expect(nic(9_700, "A")).toMatchObject({
      employeePence: 0,
      employerPence: 15,
      reachedLel: false,
    });
  });
  it("records the LEL as reached exactly at it", () => {
    expect(nic(12_900, "A").reachedLel).toBe(true);
  });
  it("charges the employee nothing at the PT and 8% just above", () => {
    expect(nic(24_200, "A").employeePence).toBe(0);
    expect(nic(24_300, "A").employeePence).toBe(8);
  });
  it("switches to 2% above the UEL", () => {
    expect(nic(96_700, "A").employeePence).toBe(5_800); // (967 − 242) × 8%
    expect(nic(96_800, "A").employeePence).toBe(5_802);
  });
  it("splits earnings into the four bands", () => {
    expect(nicBands(100_000, weekly)).toEqual({
      stToFust: 38_500,
      ptToFust: 23_900,
      fustToUel: 48_600,
      aboveUel: 3_300,
    });
    expect(nicBands(-5, weekly)).toEqual({ stToFust: 0, ptToFust: 0, fustToUel: 0, aboveUel: 0 });
  });
});

describe("category letters", () => {
  const pay = 500_000; // £5,000 a month, above the UEL
  it("A: 8% / 2% employee, 15% employer", () => {
    // (4189 − 1048) × 8% = 251.28 + (5000 − 4189) × 2% = 16.22; employer (5000 − 417) × 15% = 687.45
    expect(nic(pay, "A", monthly)).toMatchObject({ employeePence: 26_750, employerPence: 68_745 });
  });
  it("B: married women's reduced rate 1.85%", () => {
    // 3141 × 1.85% = 58.1085 → 58.11; + 16.22
    expect(nic(pay, "B", monthly).employeePence).toBe(7_433);
  });
  it("C: nothing from an employee over State Pension age; the employer still pays", () => {
    expect(nic(pay, "C", monthly)).toMatchObject({ employeePence: 0, employerPence: 68_745 });
  });
  it("J and Z: deferment at 2%", () => {
    expect(nic(pay, "J", monthly)).toMatchObject({
      employeePence: 6_282 + 1_622,
      employerPence: 68_745,
    });
    expect(nic(pay, "Z", monthly)).toMatchObject({ employeePence: 7_904, employerPence: 12_165 });
  });
  it("H, M and V: no employer contribution up to the UEL", () => {
    // employer (5000 − 4189) × 15% = 121.65
    for (const cat of ["H", "M", "V"] as const) {
      expect(nic(pay, cat, monthly), cat).toMatchObject({
        employeePence: 26_750,
        employerPence: 12_165,
      });
    }
  });
  it("F: Freeport relief up to the FUST only", () => {
    // employer (5000 − 2083) × 15% = 437.55
    expect(nic(pay, "F", monthly)).toMatchObject({ employeePence: 26_750, employerPence: 43_755 });
  });
  it("X: neither party pays", () => {
    expect(nic(pay, "X", monthly)).toMatchObject({ employeePence: 0, employerPence: 0 });
  });
});
