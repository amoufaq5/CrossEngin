import { describe, expect, it } from "vitest";
import {
  calculatePaye,
  cumulativeAnnualTaxPence,
  isUsableCode,
  periodOnePayAdjustmentPence,
  taxDueToDatePence,
  type PayeInput,
} from "./gb-paye.js";
import { GB_2026_27_PAYE } from "./gb-rules.js";
import { parseTaxCode } from "./gb-tax-code.js";

const rUK = GB_2026_27_PAYE.schedules.rUK;
const scot = GB_2026_27_PAYE.schedules.scotland;

function paye(code: string, payPence: number, over: Partial<PayeInput> = {}) {
  return calculatePaye({
    code: parseTaxCode(code)!,
    rules: GB_2026_27_PAYE,
    unit: "month",
    tableNumber: 1,
    payPence,
    previousPayToDatePence: 0,
    previousTaxPaidPence: 0,
    forceNonCumulative: false,
    ...over,
  });
}

describe("periodOnePayAdjustmentPence (spec 4.3.1)", () => {
  it("matches the spec's constants for a unit of 500", () => {
    // (500 × £10 + £9) / 52 rounded up is £96.33 for code 500 itself; a 500 block in a larger code is £96.16.
    expect(
      periodOnePayAdjustmentPence(1000, "week") - periodOnePayAdjustmentPence(500, "week"),
    ).toBe(9_616);
    expect(
      periodOnePayAdjustmentPence(1000, "month") - periodOnePayAdjustmentPence(500, "month"),
    ).toBe(41_667);
  });
  it("gives 1257 as £241.92 a week and £1,048.26 a month", () => {
    expect(periodOnePayAdjustmentPence(1257, "week")).toBe(24_192);
    expect(periodOnePayAdjustmentPence(1257, "month")).toBe(104_826);
  });
  it("handles code 0, code 1 (£19 a year) and an exact multiple of 500", () => {
    expect(periodOnePayAdjustmentPence(0, "month")).toBe(0);
    expect(periodOnePayAdjustmentPence(1, "month")).toBe(159); // £19 / 12 = £1.5833 → £1.59
    // 1500 = two blocks + remainder 500: 2 × 416.67 + ceil(5009/12 = 417.4166) = 833.34 + 417.42
    expect(periodOnePayAdjustmentPence(1500, "month")).toBe(125_076);
  });
  it("refuses a negative code number", () => {
    expect(() => periodOnePayAdjustmentPence(-1, "week")).toThrow(RangeError);
  });
});

describe("band parameters", () => {
  it("derive the cumulative annual tax HMRC publishes in Appendices A and B", () => {
    expect(cumulativeAnnualTaxPence(rUK)).toEqual([0, 754_000, 4_251_600]);
    expect(cumulativeAnnualTaxPence(scot)).toEqual([
      75_373, 335_153, 632_009, 1_948_205, 4_770_155,
    ]);
  });
});

describe("taxDueToDatePence (spec 4.4)", () => {
  it("charges the basic rate up to the first threshold", () => {
    // Month 1, taxable £1,951.74 → £1,951 at 20%.
    expect(taxDueToDatePence(195_174, rUK, "month", 1)).toBe(39_020);
  });
  it("charges the higher rate above Cvalue 2 using the exact threshold", () => {
    // Taxable £8,951.74 in month 1: k2 = 7540/12 = 628.3333, c2 = 37700/12 = 3141.6666.
    // 628.3333 + (8951 − 3141.6666) × 40% = 628.3333 + 2323.7333 = 2952.0666 → £2,952.06.
    expect(taxDueToDatePence(895_174, rUK, "month", 1)).toBe(295_206);
  });
  it("tests against the threshold rounded up to the pound (Definition 10)", () => {
    // Cvalue 2 for month 1 is £3,142 (3141.6666 rounded up). At exactly £3,142 the basic-rate formula still applies.
    expect(taxDueToDatePence(314_200, rUK, "month", 1)).toBe(62_840);
    // One penny over moves to formula 3: 628.3333 + (3142 − 3141.6666) × 40% = 628.4666 → £628.46.
    expect(taxDueToDatePence(314_201, rUK, "month", 1)).toBe(62_846);
  });
  it("charges the additional rate above £125,140 a year", () => {
    // Month 12, taxable to date £130,000: 42516 + (130000 − 125140) × 45% = 44703.
    expect(taxDueToDatePence(13_000_000, rUK, "month", 12)).toBe(4_470_300);
  });
  it("uses Scottish bands for an S code", () => {
    // Taxable £1,951.74 month 1 falls in the intermediate band:
    // Sk2 = 3351.53/12 = 279.2941 (4dp, no correction), Sc2 = 16956/12 = 1413.0000;
    // 279.2941 + (1951 − 1413) × 21% = 392.2741 → £392.27.
    expect(taxDueToDatePence(195_174, scot, "month", 1)).toBe(39_227);
  });
  it("reaches the Scottish starter, advanced and top rates", () => {
    // £300 taxable in month 1: all at the 19% starter rate.
    expect(taxDueToDatePence(30_000, scot, "month", 1)).toBe(5_700);
    // Month 12, £100,000 to date: 19482.05 + (100000 − 62430) × 45% = 36388.55.
    expect(taxDueToDatePence(10_000_000, scot, "month", 12)).toBe(3_638_855);
    // Month 12, £200,000 to date: 47701.55 + (200000 − 125140) × 48% = 83634.35.
    expect(taxDueToDatePence(20_000_000, scot, "month", 12)).toBe(8_363_435);
  });
  it("owes nothing on nil or negative taxable pay", () => {
    expect(taxDueToDatePence(0, rUK, "month", 1)).toBe(0);
    expect(taxDueToDatePence(-500, rUK, "month", 1)).toBe(0);
  });
});

describe("calculatePaye", () => {
  it("taxes a £3,000 month 1 on 1257L at £390.20", () => {
    const r = paye("1257L", 300_000);
    expect(r.taxThisPeriodPence).toBe(39_020);
    expect(r.cumulative).toBe(true);
    expect(r.taxablePayPence).toBe(195_174);
  });

  it("is cumulative across months", () => {
    // Month 2 with £3,000 again: pay to date £6,000 less free pay 2 × £1,048.26 = £3,903.48 → £780.60 to date.
    const r = paye("1257L", 300_000, {
      tableNumber: 2,
      previousPayToDatePence: 300_000,
      previousTaxPaidPence: 39_020,
    });
    expect(r.taxPaidToDatePence).toBe(78_060);
    expect(r.taxThisPeriodPence).toBe(39_040);
  });

  it("refunds when tax to date falls", () => {
    // Nothing paid in month 2 after £3,000 in month 1: pay to date £3,000 less £2,096.52 → £903 at 20% = £180.60.
    const r = paye("1257L", 0, {
      tableNumber: 2,
      previousPayToDatePence: 300_000,
      previousTaxPaidPence: 39_020,
    });
    expect(r.taxThisPeriodPence).toBe(18_060 - 39_020);
    expect(r.taxPaidToDatePence).toBe(18_060);
  });

  it("ignores the year to date on the week 1 / month 1 basis", () => {
    const r = paye("1257L M1", 300_000, {
      tableNumber: 1,
      previousPayToDatePence: 900_000,
      previousTaxPaidPence: 120_000,
    });
    expect(r.taxThisPeriodPence).toBe(39_020);
    expect(r.cumulative).toBe(false);
    expect(r.taxPaidToDatePence).toBe(159_020);
  });

  it("does not refund on the week 1 basis", () => {
    const r = paye("1257L W1", 0, {
      unit: "week",
      previousPayToDatePence: 900_000,
      previousTaxPaidPence: 120_000,
    });
    expect(r.taxThisPeriodPence).toBe(0);
  });

  it("taxes a weekly 1257L payment of £500 at £51.60", () => {
    // £500 − £241.92 = £258.08 → £258 at 20%.
    expect(paye("1257L", 50_000, { unit: "week" }).taxThisPeriodPence).toBe(5_160);
  });

  it("applies BR, D0 and D1 to the whole of pay rounded down to the pound", () => {
    expect(paye("BR", 300_099).taxThisPeriodPence).toBe(60_000);
    expect(paye("D0", 300_000).taxThisPeriodPence).toBe(120_000);
    expect(paye("D1", 300_000).taxThisPeriodPence).toBe(135_000);
  });

  it("applies the Scottish and Welsh flat-rate codes", () => {
    expect(paye("SBR", 300_000).taxThisPeriodPence).toBe(60_000);
    expect(paye("SD0", 300_000).taxThisPeriodPence).toBe(63_000);
    expect(paye("SD1", 300_000).taxThisPeriodPence).toBe(126_000);
    expect(paye("SD2", 300_000).taxThisPeriodPence).toBe(135_000);
    expect(paye("SD3", 300_000).taxThisPeriodPence).toBe(144_000);
    expect(paye("CD1", 300_000).taxThisPeriodPence).toBe(135_000);
  });

  it("knows which D codes exist", () => {
    expect(isUsableCode(parseTaxCode("D2")!, GB_2026_27_PAYE)).toBe(false);
    expect(isUsableCode(parseTaxCode("SD4")!, GB_2026_27_PAYE)).toBe(false);
    expect(isUsableCode(parseTaxCode("SD3")!, GB_2026_27_PAYE)).toBe(true);
    expect(isUsableCode(parseTaxCode("CD2")!, GB_2026_27_PAYE)).toBe(false);
  });

  it("charges nothing under NT and refunds earlier tax when NT is cumulative", () => {
    expect(paye("NT", 300_000).taxThisPeriodPence).toBe(0);
    const r = paye("NT", 300_000, {
      tableNumber: 3,
      previousPayToDatePence: 600_000,
      previousTaxPaidPence: 78_060,
    });
    expect(r.taxThisPeriodPence).toBe(-78_060);
    expect(paye("NT W1", 300_000, { previousTaxPaidPence: 78_060 }).taxThisPeriodPence).toBe(0);
  });

  it("taxes 0T with no free pay", () => {
    expect(paye("0T", 300_000).taxThisPeriodPence).toBe(60_000);
  });

  it("uses the Welsh bands for a C code, which match rUK in 2026-27", () => {
    expect(paye("C1257L", 300_000).taxThisPeriodPence).toBe(39_020);
  });

  it("adds additional pay for a K code and holds tax to 50% of the period's pay", () => {
    // K1000 month 1: additional pay £834.09; £500 + £834.09 = £1,334.09 → £266.80, limited to £250.00.
    const m1 = paye("K1000", 50_000);
    expect(m1.taxThisPeriodPence).toBe(25_000);
    expect(m1.regulatoryShortfallPence).toBe(1_680);
    // Month 2: liability to date on £1,000 + £1,668.18 is £533.60; £533.60 − £250 = £283.60 is again limited to £250.
    const m2 = paye("K1000", 50_000, {
      tableNumber: 2,
      previousPayToDatePence: 50_000,
      previousTaxPaidPence: m1.taxPaidToDatePence,
    });
    expect(m2.taxThisPeriodPence).toBe(25_000);
    expect(m2.taxPaidToDatePence).toBe(50_000);
    // Month 3 with £2,000 recovers what the limit held back: pay to date £3,000 + 3 × £834.09 = £5,502.27 → £1,100.40
    // to date; £1,100.40 − £500 = £600.40, within the month's limit of £1,000.
    const m3 = paye("K1000", 200_000, {
      tableNumber: 3,
      previousPayToDatePence: 100_000,
      previousTaxPaidPence: 50_000,
    });
    expect(m3.taxThisPeriodPence).toBe(60_040);
    expect(m3.regulatoryShortfallPence).toBe(0);
    expect(m3.taxPaidToDatePence).toBe(110_040);
  });

  it("does not apply the limit to negative pay as a refund", () => {
    // Negative pay under a K code: the regulatory limit is zero, so any deduction is reduced to nil (spec 4.5.4).
    const r = paye("K500", -10_000);
    expect(r.taxThisPeriodPence).toBe(0);
  });

  it("operates a cumulative code non-cumulatively when forced (week 53)", () => {
    const r = paye("1257L", 50_000, {
      unit: "week",
      forceNonCumulative: true,
      previousPayToDatePence: 2_600_000,
      previousTaxPaidPence: 268_000,
    });
    expect(r.cumulative).toBe(false);
    expect(r.taxThisPeriodPence).toBe(5_160);
  });
});
