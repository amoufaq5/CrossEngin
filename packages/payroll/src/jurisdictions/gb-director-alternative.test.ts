import { describe, expect, it } from "vitest";
import {
  PayrollCalculationInputSchema,
  PayrollRefusal,
  type PayLineInput,
  type PayrollCalculationResult,
  type PayrollEmployeeFacts,
} from "../contract.js";
import { GbFilingFactsSchema } from "./gb-filing-facts.js";
import { readLetterFigures } from "./gb-ni-letters.js";
import { gbPayroll, isLastRegularPaymentOfYear } from "./gb.js";

/**
 * A director's NICs under the alternative arrangement (regulation 8(6); HMRC CA44 2026-27,
 * paragraphs 6 to 8): on account at the monthly thresholds, reassessed on the annual basis at the
 * last payment of the year. HMRC's four worked examples are reproduced to the penny, payment by
 * payment, through the GB module.
 */

const pay = (amountMinor: number): PayLineInput => ({
  code: "basic",
  label: "Salary",
  kind: "earning",
  amountMinor,
  taxable: true,
  insurable: true,
  pensionable: false,
  basic: true,
});

const pad = (n: number): string => n.toString().padStart(2, "0");

/** Tax month `m` (1..12): 6th of the month to the 5th of the next, paid on the 5th. */
function month(m: number) {
  const startMonth = ((m + 2) % 12) + 1; // tax month 1 starts in April
  const startYear = m <= 9 ? 2026 : 2027;
  const endMonth = (startMonth % 12) + 1;
  const endYear = startMonth === 12 ? startYear + 1 : startYear;
  return {
    frequency: "monthly" as const,
    periodStart: `${startYear.toString()}-${pad(startMonth)}-06`,
    periodEnd: `${endYear.toString()}-${pad(endMonth)}-05`,
    payDate: `${endYear.toString()}-${pad(endMonth)}-05`,
    taxYear: "2026-27",
    periodNumber: m,
  };
}

function employee(
  facts: Record<string, unknown>,
  over: Partial<PayrollEmployeeFacts> = {},
): PayrollEmployeeFacts {
  return {
    employeeId: "dir",
    jurisdiction: "GB",
    nationality: "GB",
    birthDate: "1970-01-01",
    hireDate: "2010-01-01",
    terminationDate: null,
    jurisdictionFacts: { taxCode: "1257L", director: true, ...facts },
    ...over,
  };
}

function year(
  facts: Record<string, unknown>,
  pays: readonly number[],
  factsByMonth: (m: number) => Record<string, unknown> = () => ({}),
): PayrollCalculationResult[] {
  const out: PayrollCalculationResult[] = [];
  let ytd: Record<string, number> = {};
  pays.forEach((amount, i) => {
    const m = i + 1;
    const r = gbPayroll.calculate(
      PayrollCalculationInputSchema.parse({
        employee: employee({ ...facts, ...factsByMonth(m) }),
        period: month(m),
        currency: "GBP",
        lines: [pay(amount)],
        yearToDate: { taxYear: "2026-27", figures: ytd },
      }),
    );
    out.push(r);
    ytd = { ...r.yearToDate.figures };
  });
  return out;
}

const line = (r: PayrollCalculationResult, code: string) =>
  r.lines.find((l) => l.code === code)!.amountMinor;
const fig = (r: PayrollCalculationResult, key: string) => r.yearToDate.figures[key];

const ALTERNATIVE = { directorNicMethod: "alternative" };

describe("the director's alternative NIC arrangement (CA44 2026-27, paragraph 7)", () => {
  it("Mr Armstrong, category A, £1,615 a month", () => {
    const r = year({ ...ALTERNATIVE, niCategory: "A" }, Array(12).fill(161_500));
    expect([line(r[0]!, "ni_employee"), line(r[0]!, "ni_employer")]).toEqual([4_536, 17_970]);
    expect([fig(r[10]!, "ni_employee"), fig(r[10]!, "ni_employer")]).toEqual([49_896, 197_670]);
    const m12 = r[11]!;
    expect([line(m12, "ni_employee"), line(m12, "ni_employer")]).toEqual([4_584, 18_030]);
    expect(m12.yearToDate.figures).toMatchObject({
      ni_earnings: 1_938_000,
      ni_employee: 54_480,
      ni_employer: 215_700,
      ni_at_lel: 670_800,
      ni_lel_to_pt: 586_200,
      ni_pt_to_uel: 681_000,
      director_al_reassessed: 1,
    });
    expect(GbFilingFactsSchema.parse(m12.filingFacts).directorsNic).toBe("AL");
    expect(GbFilingFactsSchema.parse(r[0]!.filingFacts).directorsNic).toBe("AL");
    expect(m12.lines.find((l) => l.code === "ni_employee")!.basis).toContain(
      "reassessed at the last payment",
    );
  });

  it("Mr Taylor, category M, £1,615 a month", () => {
    const r = year({ ...ALTERNATIVE, niCategory: "M" }, Array(12).fill(161_500));
    expect([line(r[0]!, "ni_employee"), line(r[0]!, "ni_employer")]).toEqual([4_536, 0]);
    expect(fig(r[10]!, "ni_employee")).toBe(49_896);
    expect([line(r[11]!, "ni_employee"), line(r[11]!, "ni_employer")]).toEqual([4_584, 0]);
    expect(r[11]!.yearToDate.figures).toMatchObject({
      ni_employee: 54_480,
      ni_employer: 0,
      ni_pt_to_uel: 681_000,
    });
  });

  it("Mr Morris, category A, £1,160 a month and a £10,000 bonus in June", () => {
    const pays = Array.from({ length: 12 }, (_, i) => (i === 2 ? 1_116_000 : 116_000));
    const r = year({ ...ALTERNATIVE, niCategory: "A" }, pays);
    expect([line(r[0]!, "ni_employee"), line(r[0]!, "ni_employer")]).toEqual([896, 11_145]);
    expect([line(r[2]!, "ni_employee"), line(r[2]!, "ni_employer")]).toEqual([39_070, 161_145]);
    expect([fig(r[10]!, "ni_employee"), fig(r[10]!, "ni_employer")]).toEqual([48_030, 272_595]);
    expect([line(r[11]!, "ni_employee"), line(r[11]!, "ni_employer")]).toEqual([42_770, 11_205]);
    expect(r[11]!.yearToDate.figures).toMatchObject({
      ni_earnings: 2_392_000,
      ni_employee: 90_800,
      ni_employer: 283_800,
      ni_at_lel: 670_800,
      ni_lel_to_pt: 586_200,
      ni_pt_to_uel: 1_135_000,
    });
  });

  it("Mr Johnson, category F (freeport), £2,000 a month and a £10,000 bonus: the employer is refunded", () => {
    const pays = Array.from({ length: 12 }, (_, i) => (i === 2 ? 1_200_000 : 200_000));
    const r = year({ ...ALTERNATIVE, niCategory: "F" }, pays);
    expect([line(r[0]!, "ni_employee"), line(r[0]!, "ni_employer")]).toEqual([7_616, 0]);
    expect([line(r[2]!, "ni_employee"), line(r[2]!, "ni_employer")]).toEqual([40_750, 148_755]);
    expect([fig(r[10]!, "ni_employee"), fig(r[10]!, "ni_employer")]).toEqual([116_910, 148_755]);
    expect([line(r[11]!, "ni_employee"), line(r[11]!, "ni_employer")]).toEqual([54_530, -13_755]);
    expect(r[11]!.yearToDate.figures).toMatchObject({
      ni_earnings: 3_400_000,
      ni_employee: 171_440,
      ni_employer: 135_000,
      ni_pt_to_uel: 2_143_000,
    });
    const letters = readLetterFigures(r[11]!.yearToDate.figures, "ni_letter_", "F");
    expect(letters).toMatchObject({ employee: 171_440, employer: 135_000, ptToUel: 2_143_000 });
  });

  it("reassesses at a leaver's last payment, and the annual basis applies after", () => {
    let ytd: Record<string, number> = {};
    const results: PayrollCalculationResult[] = [];
    for (const m of [1, 2, 3, 4]) {
      const r = gbPayroll.calculate(
        PayrollCalculationInputSchema.parse({
          employee: employee(
            { ...ALTERNATIVE, niCategory: "A" },
            { terminationDate: m >= 3 ? "2026-07-01" : null },
          ),
          period: month(m),
          currency: "GBP",
          lines: [pay(161_500)],
          yearToDate: { taxYear: "2026-27", figures: ytd },
        }),
      );
      results.push(r);
      ytd = { ...r.yearToDate.figures };
    }
    // Months 1 and 2 on account; month 3 is the last payment of the directorship: the annual basis
    // on £4,845 gives nothing, so the £90.72 paid on account comes back.
    expect(line(results[0]!, "ni_employee")).toBe(4_536);
    expect(line(results[2]!, "ni_employee")).toBe(-9_072);
    expect(fig(results[2]!, "director_al_reassessed")).toBe(1);
    // A payment after that is on the annual basis.
    expect(line(results[3]!, "ni_employee")).toBe(0);
  });

  it("allows an early reassessment by switching to the standard method (paragraph 8)", () => {
    const pays = Array.from({ length: 12 }, (_, i) => (i === 2 ? 1_116_000 : 116_000));
    const r = year({ niCategory: "A" }, pays, (m) => ({
      directorNicMethod: m <= 2 ? "alternative" : "standard",
    }));
    // Month 3 reassesses on the annual basis: due to date on £13,480 less £17.92 paid on account.
    expect(line(r[2]!, "ni_employee")).toBe(Math.round((1_348_000 - 1_257_000) * 0.08) - 1_792);
    expect(fig(r[2]!, "director_al_reassessed")).toBe(1);
    expect(GbFilingFactsSchema.parse(r[2]!.filingFacts).directorsNic).toBe("AL");
    // The annual basis gives the same year as the standard method from month 1.
    const standard = year({ niCategory: "A" }, pays);
    expect(fig(r[11]!, "ni_employee")).toBe(fig(standard[11]!, "ni_employee"));
    expect(fig(r[11]!, "ni_employer")).toBe(fig(standard[11]!, "ni_employer"));
  });

  it("refuses starting the alternative arrangement part-way through a year on the annual basis", () => {
    try {
      year({ niCategory: "A" }, [161_500, 161_500], (m) => ({
        directorNicMethod: m === 1 ? "standard" : "alternative",
      }));
      throw new Error("expected a refusal");
    } catch (e) {
      expect(e).toBeInstanceOf(PayrollRefusal);
      expect((e as PayrollRefusal).code).toBe("period_invalid");
      expect((e as PayrollRefusal).message).toContain("alternative arrangement cannot start");
    }
  });

  it("refuses the alternative arrangement for someone who is not a director", () => {
    expect(
      gbPayroll.factsSchema.safeParse({
        taxCode: "1257L",
        niCategory: "A",
        directorNicMethod: "alternative",
      }).success,
    ).toBe(false);
  });
});

describe("the last regular payment of the year", () => {
  const week = (taxPeriod: number) => ({ unit: "week" as const, taxPeriod });
  it("is tax month 12 for a monthly payroll", () => {
    expect(
      isLastRegularPaymentOfYear("monthly", "2027-03-31", { unit: "month", taxPeriod: 12 }),
    ).toBe(true);
    expect(
      isLastRegularPaymentOfYear("monthly", "2027-02-28", { unit: "month", taxPeriod: 11 }),
    ).toBe(false);
  });
  it("is the pay date with no regular pay date after it in the year otherwise", () => {
    expect(isLastRegularPaymentOfYear("weekly", "2027-04-02", week(52))).toBe(true);
    expect(isLastRegularPaymentOfYear("weekly", "2027-03-29", week(52))).toBe(false);
    expect(isLastRegularPaymentOfYear("weekly", "2027-04-05", week(53))).toBe(true);
    expect(isLastRegularPaymentOfYear("fortnightly", "2027-03-26", week(51))).toBe(true);
    expect(isLastRegularPaymentOfYear("four_weekly", "2027-03-08", week(48))).toBe(false);
  });
});
