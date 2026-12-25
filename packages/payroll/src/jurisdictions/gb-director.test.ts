import { describe, expect, it } from "vitest";
import {
  PayrollCalculationInputSchema,
  PayrollRefusal,
  type PayLineInput,
  type PayrollCalculationInput,
} from "../contract.js";
import {
  directorEarningsPeriod,
  GB_2026_27_DIRECTOR_ANNUAL_THRESHOLDS,
  proRataDirectorThresholds,
  proRataWeeks,
} from "./gb-director.js";
import { calculateNic } from "./gb-nic.js";
import { GB_2026_27_NIC_RATES, GB_2026_27_NIC_THRESHOLDS } from "./gb-rules.js";
import { gbPayroll } from "./gb.js";

const pay = (amountMinor: number): PayLineInput => ({
  code: "basic",
  label: "Basic salary",
  kind: "earning",
  amountMinor,
  taxable: true,
  insurable: true,
  pensionable: true,
  basic: true,
});

function input(
  facts: Record<string, unknown>,
  amountMinor: number,
  period: { payDate: string; periodNumber: number; start: string; end: string },
  ytd: Record<string, number> = {},
): PayrollCalculationInput {
  return PayrollCalculationInputSchema.parse({
    employee: {
      employeeId: "dir-1",
      jurisdiction: "GB",
      nationality: "GB",
      birthDate: "1975-01-01",
      hireDate: "2015-01-01",
      terminationDate: null,
      jurisdictionFacts: facts,
    },
    period: {
      frequency: "monthly",
      periodStart: period.start,
      periodEnd: period.end,
      payDate: period.payDate,
      taxYear: "2026-27",
      periodNumber: period.periodNumber,
    },
    currency: "GBP",
    lines: [pay(amountMinor)],
    yearToDate: { taxYear: "2026-27", figures: ytd },
  });
}

const line = (r: ReturnType<typeof gbPayroll.calculate>, code: string) =>
  r.lines.find((l) => l.code === code)!.amountMinor;

describe("pro-rata thresholds (NI guidance for software developers 2026-27, 6.8)", () => {
  it("reproduces HMRC's 18-week example", () => {
    const t = proRataDirectorThresholds(18);
    expect(t).toEqual({ st: 173_100, lel: 232_200, pt: 435_200, fust: 865_400, uel: 1_740_200 });
  });

  it("rounds to the nearest pound for a one-week period, giving the weekly figures", () => {
    const t = proRataDirectorThresholds(1);
    const w = GB_2026_27_NIC_THRESHOLDS.weekly;
    expect(t).toEqual({ st: w.st, lel: w.lel, pt: w.pt, fust: w.fust, uel: w.uel });
  });

  it("counts the weeks from and including the week of appointment, week 53 as 52", () => {
    expect(proRataWeeks(35)).toBe(18);
    expect(proRataWeeks(52)).toBe(1);
    expect(proRataWeeks(53)).toBe(1);
    expect(proRataWeeks(2)).toBe(51);
  });

  it("chooses the earnings period from the appointment date", () => {
    expect(directorEarningsPeriod(undefined, "2026-06-30", "2026-04-06")!.kind).toBe("annual");
    expect(directorEarningsPeriod("2019-01-01", "2026-06-30", "2026-04-06")!.kind).toBe("annual");
    const p = directorEarningsPeriod("2026-12-01", "2026-12-31", "2026-04-06")!;
    expect(p).toMatchObject({ kind: "pro_rata", appointmentWeek: 35, weeks: 18 });
    expect(directorEarningsPeriod("2027-01-10", "2026-12-31", "2026-04-06")).toBeNull();
    expect(directorEarningsPeriod("2026-04-08", "2026-06-30", "2026-04-06")!.kind).toBe("annual");
  });
});

describe("director NICs through the GB module", () => {
  it("HMRC example 6: category M director, annual period, £52,000, nothing paid to date", () => {
    // Employee: (12,570→25,000 + 25,000→50,270) × 8% + 1,730 × 2% = £3,050.60; employer 1,730 × 15% = £259.50.
    const r = gbPayroll.calculate(
      input({ taxCode: "1257L", niCategory: "M", director: true }, 5_200_000, {
        payDate: "2026-04-30",
        periodNumber: 1,
        start: "2026-04-06",
        end: "2026-05-05",
      }),
    );
    expect(line(r, "ni_employee")).toBe(305_060);
    expect(line(r, "ni_employer")).toBe(25_950);
    expect(r.yearToDate.figures["director_ni_earnings"]).toBe(5_200_000);
  });

  it("HMRC example 5: category A director from 1 December 2026 (18 weeks), £37,643", () => {
    const r = gbPayroll.calculate(
      input(
        { taxCode: "1257L", niCategory: "A", director: true, directorSince: "2026-12-01" },
        3_764_300,
        { payDate: "2026-12-31", periodNumber: 9, start: "2026-12-06", end: "2027-01-05" },
        { taxable_pay: 0, tax_paid: 0, ni_earnings: 0 },
      ),
    );
    expect(line(r, "ni_employee")).toBe(144_882);
    expect(line(r, "ni_employer")).toBe(538_680);
  });

  it("charges each payment NICs due to date less NICs paid to date", () => {
    const facts = { taxCode: "1257L", niCategory: "A", director: true };
    const m1 = gbPayroll.calculate(
      input(facts, 400_000, {
        payDate: "2026-04-30",
        periodNumber: 1,
        start: "2026-04-06",
        end: "2026-05-05",
      }),
    );
    // £4,000 to date is below the annual PT: no employee NICs, employer on £4,000 − £5,000 = nothing.
    expect(line(m1, "ni_employee")).toBe(0);
    expect(line(m1, "ni_employer")).toBe(0);
    const months: ReturnType<typeof gbPayroll.calculate>[] = [m1];
    for (let n = 2; n <= 12; n += 1) {
      const prev = months[months.length - 1]!;
      months.push(
        gbPayroll.calculate(
          input(
            facts,
            400_000,
            {
              payDate:
                n <= 9
                  ? `2026-${String(n + 3).padStart(2, "0")}-28`
                  : `2027-0${(n - 9).toString()}-28`,
              periodNumber: n,
              start: "2026-04-06",
              end: "2027-04-05",
            },
            prev.yearToDate.figures,
          ),
        ),
      );
    }
    const total = (code: string) => months.reduce((a, r) => a + line(r, code), 0);
    const annual = calculateNic(
      4_800_000,
      GB_2026_27_DIRECTOR_ANNUAL_THRESHOLDS,
      GB_2026_27_NIC_RATES.A,
    );
    expect(total("ni_employee")).toBe(annual.employeePence);
    expect(total("ni_employer")).toBe(annual.employerPence);
    // The FPS bands to date are the annual earnings period's.
    const last = months[11]!.yearToDate.figures;
    expect(last["ni_at_lel"]).toBe(670_800);
    expect(last["ni_lel_to_pt"]).toBe(1_257_000 - 670_800);
    expect(last["ni_pt_to_uel"]).toBe(4_800_000 - 1_257_000);
  });

  it("refuses a later payment with no director figures to date", () => {
    try {
      gbPayroll.calculate(
        input(
          { taxCode: "1257L", niCategory: "A", director: true },
          400_000,
          { payDate: "2026-05-28", periodNumber: 2, start: "2026-05-06", end: "2026-06-05" },
          { taxable_pay: 400_000, tax_paid: 0, ni_earnings: 400_000 },
        ),
      );
      expect.unreachable();
    } catch (e) {
      expect((e as PayrollRefusal).code).toBe("period_invalid");
    }
  });

  it("treats pay before the appointment date as an ordinary employee's", () => {
    const r = gbPayroll.calculate(
      input(
        { taxCode: "1257L", niCategory: "A", director: true, directorSince: "2026-12-01" },
        300_000,
        { payDate: "2026-04-30", periodNumber: 1, start: "2026-04-06", end: "2026-05-05" },
      ),
    );
    expect(line(r, "ni_employee")).toBe(15_616);
    expect(r.yearToDate.figures["director_ni_earnings"]).toBeUndefined();
  });
});
