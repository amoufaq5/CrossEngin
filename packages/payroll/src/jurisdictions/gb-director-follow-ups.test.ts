import { describe, expect, it } from "vitest";
import {
  PayrollCalculationInputSchema,
  PayrollRefusal,
  type PayLineInput,
  type PayPeriod,
  type PayrollCalculationResult,
  type PayrollEmployeeFacts,
} from "../contract.js";
import { directorshipYear } from "./gb-director.js";
import { GbFilingFactsSchema } from "./gb-filing-facts.js";
import {
  GB_FORMER_DIRECTORSHIP_EARNINGS_CODE,
  gbDirectorNicMethodFor,
  gbDirectorshipSpans,
  GbPayrollFactsSchema,
  gbPayroll,
} from "./gb.js";

/**
 * ADR-0644: a director who resigns and is reappointed in the same tax year (CA44 2026-27,
 * paragraph 27), earnings for a directorship paid in a later tax year (paragraph 35), and an early
 * reassessment that keeps the agreed method for later years (paragraph 8).
 *
 * HMRC publishes no worked example for any of these. The figures follow CA44's own rules on
 * paragraph 7's Mr Armstrong (category A, £1,615 a month), whose year on the annual basis ends on
 * CA44's own figures for £19,380: £544.80 for the director and £2,157.00 for the company.
 */

const basic = (amountMinor: number, code = "basic"): PayLineInput => ({
  code,
  label: "Salary",
  kind: "earning",
  amountMinor,
  taxable: true,
  insurable: true,
  pensionable: false,
  basic: true,
});

const pad = (n: number): string => n.toString().padStart(2, "0");
function month(m: number): PayPeriod {
  const startMonth = ((m + 2) % 12) + 1;
  const startYear = m <= 9 ? 2026 : 2027;
  const endMonth = (startMonth % 12) + 1;
  const endYear = startMonth === 12 ? startYear + 1 : startYear;
  return {
    frequency: "monthly",
    periodStart: `${startYear.toString()}-${pad(startMonth)}-06`,
    periodEnd: `${endYear.toString()}-${pad(endMonth)}-05`,
    payDate: `${endYear.toString()}-${pad(endMonth)}-05`,
    taxYear: "2026-27",
    periodNumber: m,
  };
}

function employee(facts: Record<string, unknown>): PayrollEmployeeFacts {
  return {
    employeeId: "e1",
    jurisdiction: "GB",
    nationality: "GB",
    birthDate: "1970-01-01",
    hireDate: "2010-01-01",
    terminationDate: null,
    jurisdictionFacts: {
      taxCode: "1257L",
      niCategory: "A",
      rti: {
        nino: "AB123456C",
        gender: "M",
        hoursWorked: "D",
        address: { lines: ["1 High Street", "Leeds"], postcode: "LS1 1AA" },
      },
      ...facts,
    },
  };
}

function calc(
  facts: Record<string, unknown>,
  m: number,
  lines: PayLineInput[],
  ytd: Record<string, number>,
): PayrollCalculationResult {
  return gbPayroll.calculate(
    PayrollCalculationInputSchema.parse({
      employee: employee(facts),
      period: month(m),
      currency: "GBP",
      lines,
      yearToDate: { taxYear: "2026-27", figures: ytd },
    }),
  );
}

function year(
  facts: (m: number) => Record<string, unknown>,
  pays: readonly number[],
): PayrollCalculationResult[] {
  const out: PayrollCalculationResult[] = [];
  let ytd: Record<string, number> = {};
  pays.forEach((amount, i) => {
    const r = calc(facts(i + 1), i + 1, [basic(amount)], ytd);
    out.push(r);
    ytd = { ...r.yearToDate.figures };
  });
  return out;
}

function refusal(fn: () => unknown): PayrollRefusal {
  try {
    fn();
  } catch (e) {
    if (e instanceof PayrollRefusal) return e;
    throw e;
  }
  throw new Error("expected a refusal");
}

const line = (r: PayrollCalculationResult, code: string): number =>
  r.lines.find((l) => l.code === code)!.amountMinor;
const basis = (r: PayrollCalculationResult, code: string): string =>
  r.lines.find((l) => l.code === code)!.basis;
const nics = (rs: readonly PayrollCalculationResult[]): [number, number][] =>
  rs.map((r) => [line(r, "ni_employee"), line(r, "ni_employer")]);
const directorsNic = (r: PayrollCalculationResult): string | null =>
  GbFilingFactsSchema.parse(r.filingFacts).directorsNic;

const ARMSTRONG = Array<number>(12).fill(161_500);

describe("a director who resigns and is reappointed in the same tax year (CA44 2026-27, paragraph 27)", () => {
  // Resigns on 30 June (tax month 3) and is reappointed on 15 October (tax month 7).
  const RESIGN_REAPPOINT = [{ until: "2026-06-30" }, { since: "2026-10-15" }];

  it("keeps the earnings period that applied before resignation: every payment as a director throughout", () => {
    const reappointed = year(
      () => ({ director: true, directorships: RESIGN_REAPPOINT }),
      ARMSTRONG,
    );
    const throughout = year(() => ({ director: true }), ARMSTRONG);
    expect(nics(reappointed)).toEqual(nics(throughout));
    expect(reappointed[11]!.yearToDate.figures).toMatchObject({
      ni_employee: 54_480,
      ni_employer: 215_700,
    });
    // Between the two directorships the person is paid as an employee, on the director's earnings
    // period (paragraph 34); the FPS reports the method used.
    expect(basis(reappointed[4]!, "ni_employee")).toContain("annual earnings period");
    expect(reappointed.map(directorsNic)).toEqual(Array(12).fill("AN"));
  });

  it("keeps a pro-rata earnings period from the first appointment, not from the reappointment", () => {
    // First appointed 1 May (tax week 4), resigns 31 July, reappointed 1 November.
    const spans = [{ since: "2026-05-01", until: "2026-07-31" }, { since: "2026-11-01" }];
    const pays = Array<number>(12).fill(400_000);
    const reappointed = year(() => ({ director: true, directorships: spans }), pays);
    const firstOnly = year(() => ({ director: true, directorSince: "2026-05-01" }), pays);
    expect(nics(reappointed)).toEqual(nics(firstOnly));
    expect(basis(reappointed[0]!, "ni_employee")).toContain("pro-rata annual (49 weeks)");
    expect(GbFilingFactsSchema.parse(reappointed[0]!.filingFacts).taxWeekOfAppointment).toBe(4);
    // The one date the facts could hold before (the reappointment) gave a different year: ordinary
    // monthly NICs until November and a pro-rata period of 22 weeks from it.
    const lastOnly = year(() => ({ director: true, directorSince: "2026-11-01" }), pays);
    expect(nics(lastOnly)).not.toEqual(nics(reappointed));
    expect(directorsNic(lastOnly[5]!)).toBeNull();
  });

  it("reassesses an alternative director at the end of the first directorship and stays annual through the reappointment", () => {
    const spans = [{ until: "2026-06-30" }, { since: "2026-09-01" }];
    const r = year(
      () => ({ director: true, directorNicMethod: "alternative", directorships: spans }),
      ARMSTRONG,
    );
    // Months 1 and 2 on account at the monthly thresholds (paragraph 7's month 1 figures).
    expect(nics(r.slice(0, 2))).toEqual([
      [4_536, 17_970],
      [4_536, 17_970],
    ]);
    // Month 3, the last payment of the directorship: due on £4,845 on the annual basis is nothing
    // for either, less £90.72 and £359.40 paid on account.
    expect(nics([r[2]!])).toEqual([[-9_072, -35_940]]);
    expect(basis(r[2]!, "ni_employee")).toContain(
      "reassessed at the last payment of the directorship",
    );
    // Months 4 to 12 stay on the annual basis, through the reappointment in month 6 (paragraph 34:
    // the rest of the year's earnings use the director's earnings period).
    for (const x of r.slice(3)) {
      expect(basis(x, "ni_employee")).toContain("annual earnings period");
      expect(basis(x, "ni_employee")).not.toContain("on account");
    }
    expect(r[11]!.yearToDate.figures).toMatchObject({
      ni_earnings: 1_938_000,
      ni_employee: 54_480,
      ni_employer: 215_700,
    });
    expect(r.map(directorsNic)).toEqual(Array(12).fill("AL"));
    // A reappointment that ends again in the year changes nothing: the first end reassessed.
    const twice = year(
      () => ({
        director: true,
        directorNicMethod: "alternative",
        directorships: [...spans.slice(0, 1), { since: "2026-09-01", until: "2027-01-31" }],
      }),
      ARMSTRONG,
    );
    expect(nics(twice)).toEqual(nics(r));
  });

  it("pays a director appointed in a later tax year on a pro-rata period from that appointment", () => {
    // Paragraph 27, third bullet: an earlier directorship ended last year, reappointed in this one.
    const spans = [{ until: "2026-01-31" }, { since: "2026-11-01" }];
    const reappointed = year(() => ({ director: true, directorships: spans }), ARMSTRONG);
    const appointed = year(() => ({ director: true, directorSince: "2026-11-01" }), ARMSTRONG);
    expect(nics(reappointed)).toEqual(nics(appointed));
    expect(directorsNic(reappointed[5]!)).toBeNull();
    expect(basis(reappointed[7]!, "ni_employee")).toContain("pro-rata annual");
  });

  it("reads the two dates as the one-span form", () => {
    const facts = GbPayrollFactsSchema.parse({
      taxCode: "1257L",
      niCategory: "A",
      director: true,
      directorSince: "2026-05-01",
      directorUntil: "2026-08-31",
    });
    expect(gbDirectorshipSpans(facts)).toEqual([{ since: "2026-05-01", until: "2026-08-31" }]);
    const none = GbPayrollFactsSchema.parse({ taxCode: "1257L", niCategory: "A" });
    expect(gbDirectorshipSpans(none)).toEqual([]);
  });

  it("places spans in the tax year", () => {
    const y = (spans: Parameters<typeof directorshipYear>[0]) =>
      directorshipYear(spans, "2026-04-06", "2027-04-05");
    expect(y([{ until: "2026-06-30" }, { since: "2026-10-15" }])).toEqual({
      firstSince: undefined,
      inYear: true,
      endedBeforeYear: false,
      someEndedBeforeYear: false,
      endsInYear: ["2026-06-30"],
    });
    expect(y([{ until: "2026-01-31" }, { since: "2026-11-01" }])).toMatchObject({
      firstSince: "2026-11-01",
      endedBeforeYear: false,
      someEndedBeforeYear: true,
    });
    expect(y([{ until: "2026-03-31" }])).toMatchObject({ inYear: false, endedBeforeYear: true });
    expect(y([{ since: "2027-05-01" }])).toMatchObject({ inYear: false, endedBeforeYear: false });
  });

  it("validates the list of directorships", () => {
    const parse = (f: Record<string, unknown>) =>
      GbPayrollFactsSchema.safeParse({ taxCode: "1257L", niCategory: "A", ...f }).success;
    expect(parse({ director: true, directorships: RESIGN_REAPPOINT })).toBe(true);
    expect(parse({ directorships: RESIGN_REAPPOINT })).toBe(false);
    expect(parse({ director: true, directorships: [] })).toBe(false);
    // Not beside the two-date form it replaces.
    expect(
      parse({ director: true, directorSince: "2026-01-01", directorships: RESIGN_REAPPOINT }),
    ).toBe(false);
    // In order and not overlapping: a reappointment begins after the resignation.
    expect(
      parse({ director: true, directorships: [{ until: "2026-06-30" }, { since: "2026-06-30" }] }),
    ).toBe(false);
    expect(
      parse({ director: true, directorships: [{ until: "2026-06-30" }, { since: "2026-07-01" }] }),
    ).toBe(true);
    expect(
      parse({ director: true, directorships: [{ since: "2026-10-15" }, { until: "2026-06-30" }] }),
    ).toBe(false);
    // Only the last may go on, only the first may have no recorded start.
    expect(parse({ director: true, directorships: [{}, { since: "2026-10-15" }] })).toBe(false);
    expect(parse({ director: true, directorships: [{ until: "2026-06-30" }, {}] })).toBe(false);
    expect(
      parse({ director: true, directorships: [{ since: "2026-07-01", until: "2026-06-30" }] }),
    ).toBe(false);
    expect(parse({ director: true, directorships: Array(9).fill({}) })).toBe(false);
  });

  it("still refuses dropping a directorship history part-way through the year", () => {
    const e = refusal(() =>
      year(
        (m) =>
          m <= 2
            ? { director: true, directorships: [{ since: "2025-01-01" }] }
            : { director: true, directorships: [{ since: "2025-01-01", until: "2026-03-31" }] },
        [161_500, 161_500, 161_500],
      ),
    );
    expect(e.code).toBe("facts_invalid");
    expect(e.message).toContain("directorships");
  });
});

describe("earnings for a directorship paid in a later tax year (CA44 2026-27, paragraph 35)", () => {
  const FORMER = { director: true, directorUntil: "2026-03-31" };
  const bonus = basic(500_000, GB_FORMER_DIRECTORSHIP_EARNINGS_CODE);

  it("refuses the payment by name: its NICs are a separate annual calculation this payroll does not make", () => {
    const e = refusal(() => calc(FORMER, 1, [basic(161_500), bonus], {}));
    expect(e.code).toBe("former_directorship_earnings_unsupported");
    expect(e.message).toContain("paragraph 35");
  });

  it("refuses it while any directorship ended before the year, since a line cannot say which it is for", () => {
    const e = refusal(() =>
      calc(
        { director: true, directorships: [{ until: "2026-01-31" }, { since: "2026-04-06" }] },
        1,
        [bonus],
        {},
      ),
    );
    expect(e.code).toBe("former_directorship_earnings_unsupported");
  });

  it("refuses the code for someone the facts record as never a director", () => {
    expect(refusal(() => calc({}, 1, [bonus], {})).code).toBe("facts_invalid");
  });

  it("adds such earnings to the director's earnings period in the year the directorship ended (paragraph 34)", () => {
    const facts = { director: true, directorUntil: "2026-04-30" };
    const marked = calc(facts, 1, [basic(161_500), bonus], {});
    const plain = calc(facts, 1, [basic(161_500), basic(500_000, "bonus")], {});
    expect(nics([marked])).toEqual(nics([plain]));
    expect(marked.yearToDate.figures["director_ni_earnings"]).toBe(661_500);
  });

  it("names the rule and the code when a former director is paid as an ordinary employee", () => {
    const r = calc(FORMER, 1, [basic(161_500)], {});
    expect(directorsNic(r)).toBeNull();
    const warning = r.warnings.join(" ");
    expect(warning).toContain("paragraph 35");
    expect(warning).toContain(GB_FORMER_DIRECTORSHIP_EARNINGS_CODE);
  });
});

describe("an early reassessment that keeps the agreed method for later years (CA44 2026-27, paragraph 8)", () => {
  // A bonus in month 3 makes the annual basis differ from paying on account.
  const pays = Array.from({ length: 12 }, (_, i) => (i === 2 ? 1_116_000 : 116_000));

  it("moves no figure in the year of the reassessment against switching to the standard method", () => {
    const recorded = year(
      (m) => ({
        director: true,
        directorNicMethod: "alternative",
        ...(m >= 4 ? { directorEarlyReassessment: "2026-27" } : {}),
      }),
      pays,
    );
    const switched = year(
      (m) => ({ director: true, directorNicMethod: m >= 4 ? "standard" : "alternative" }),
      pays,
    );
    expect(nics(recorded)).toEqual(nics(switched));
    recorded.forEach((r, i) => {
      expect(r.yearToDate.figures).toEqual(switched[i]!.yearToDate.figures);
    });
    expect(basis(recorded[3]!, "ni_employee")).toContain("reassessed early");
    expect(recorded.map(directorsNic)).toEqual(Array(12).fill("AL"));
    // The standard switch says what it costs next year; the recorded reassessment does not need to.
    expect(switched[3]!.warnings.join(" ")).toContain("directorEarlyReassessment 2026-27");
    expect(recorded[3]!.warnings.join(" ")).not.toContain("directorEarlyReassessment");
  });

  it("pays on account again in a later tax year, as the director agreed", () => {
    // The facts a director reassessed early in 2025-26 still carry, in 2026-27.
    const later = year(
      () => ({
        director: true,
        directorNicMethod: "alternative",
        directorEarlyReassessment: "2025-26",
      }),
      ARMSTRONG,
    );
    const alternative = year(
      () => ({ director: true, directorNicMethod: "alternative" }),
      ARMSTRONG,
    );
    expect(nics(later)).toEqual(nics(alternative));
    expect(nics([later[0]!])).toEqual([[4_536, 17_970]]);
    expect(basis(later[0]!, "ni_employee")).toContain("on account");
    expect(later[11]!.yearToDate.figures).toMatchObject({
      ni_employee: 54_480,
      ni_employer: 215_700,
    });
    expect(
      gbDirectorNicMethodFor(
        { directorNicMethod: "alternative", directorEarlyReassessment: "2026-27" },
        "2027-28",
      ),
    ).toEqual({
      method: "alternative",
      reassessedEarly: false,
    });
    expect(
      gbDirectorNicMethodFor(
        { directorNicMethod: "alternative", directorEarlyReassessment: "2026-27" },
        "2026-27",
      ),
    ).toEqual({
      method: "alternative",
      reassessedEarly: true,
    });
  });

  it("refuses an early reassessment recorded for a later tax year than the payment's", () => {
    const e = refusal(() =>
      calc(
        { director: true, directorNicMethod: "alternative", directorEarlyReassessment: "2027-28" },
        1,
        [basic(161_500)],
        {},
      ),
    );
    expect(e.code).toBe("facts_invalid");
    expect(e.message).toContain("2027-28");
  });

  it("is for a director on the alternative arrangement", () => {
    const parse = (f: Record<string, unknown>) =>
      GbPayrollFactsSchema.safeParse({ taxCode: "1257L", niCategory: "A", ...f }).success;
    expect(
      parse({
        director: true,
        directorNicMethod: "alternative",
        directorEarlyReassessment: "2026-27",
      }),
    ).toBe(true);
    expect(parse({ director: true, directorEarlyReassessment: "2026-27" })).toBe(false);
    expect(parse({ directorEarlyReassessment: "2026-27" })).toBe(false);
    expect(
      parse({
        director: true,
        directorNicMethod: "alternative",
        directorEarlyReassessment: "2026",
      }),
    ).toBe(false);
  });
});
