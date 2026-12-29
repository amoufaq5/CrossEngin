import { describe, expect, it } from "vitest";
import {
  PayLineInputSchema,
  PayrollCalculationInputSchema,
  PayrollRefusal,
  type PayLineInput,
  type PayPeriod,
  type PayrollCalculationResult,
  type PayrollEmployeeFacts,
} from "../contract.js";
import { PAYROLL_MODULES } from "../registry.js";
import { GB_FORMER_DIRECTORSHIP_EARNINGS_CODE, gbPayroll } from "./gb.js";

/**
 * ADR-0655: a pay line names the directorship it is for, so CA44 2026-27 decides earnings for a
 * directorship that ended before the year (paragraph 35) rather than a warning, and earnings for one
 * that reached the year are a director's pay (paragraph 34) whatever else ended before it.
 *
 * The figures are paragraph 7's Mr Armstrong (category A, £1,615 a month), as ADR-0644's tests use.
 */

const earning = (amountMinor: number, code = "basic", directorship?: number): PayLineInput => ({
  code,
  label: "Salary",
  kind: "earning",
  amountMinor,
  taxable: true,
  insurable: true,
  pensionable: false,
  basic: code === "basic",
  ...(directorship === undefined ? {} : { directorship }),
});

const APRIL: PayPeriod = {
  frequency: "monthly",
  periodStart: "2026-04-06",
  periodEnd: "2026-05-05",
  payDate: "2026-05-05",
  taxYear: "2026-27",
  periodNumber: 1,
};

function employee(facts: Record<string, unknown>): PayrollEmployeeFacts {
  return {
    employeeId: "e1",
    jurisdiction: "GB",
    nationality: "GB",
    birthDate: "1970-01-01",
    hireDate: "2010-01-01",
    terminationDate: null,
    jurisdictionFacts: { taxCode: "1257L", niCategory: "A", ...facts },
  };
}

function calc(facts: Record<string, unknown>, lines: PayLineInput[]): PayrollCalculationResult {
  return gbPayroll.calculate(
    PayrollCalculationInputSchema.parse({
      employee: employee(facts),
      period: APRIL,
      currency: "GBP",
      lines,
      yearToDate: { taxYear: "2026-27", figures: {} },
    }),
  );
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

const nic = (r: PayrollCalculationResult): [number, number] => [
  r.lines.find((l) => l.code === "ni_employee")!.amountMinor,
  r.lines.find((l) => l.code === "ni_employer")!.amountMinor,
];

/** Resigned in January, reappointed at the start of the tax year. */
const REAPPOINTED = {
  director: true,
  directorships: [{ until: "2026-01-31" }, { since: "2026-04-06" }],
};
/** Resigned before the tax year and not reappointed. */
const FORMER = { director: true, directorships: [{ until: "2026-03-31" }] };

describe("the pay line's directorship (contract)", () => {
  it("is optional, a whole position from 1 to 8", () => {
    expect(PayLineInputSchema.safeParse(earning(100)).success).toBe(true);
    expect(PayLineInputSchema.safeParse(earning(100, "basic", 1)).success).toBe(true);
    expect(PayLineInputSchema.safeParse(earning(100, "basic", 8)).success).toBe(true);
    for (const bad of [0, 9, 1.5, -1]) {
      expect(PayLineInputSchema.safeParse({ ...earning(100), directorship: bad }).success).toBe(
        false,
      );
    }
  });

  it("is read by the UK module only", () => {
    expect(gbPayroll.readsLineDirectorship).toBe(true);
    for (const j of ["EG", "SA", "AE"] as const) {
      expect(PAYROLL_MODULES[j].readsLineDirectorship).not.toBe(true);
    }
  });
});

describe("a line naming its directorship (CA44 2026-27, paragraphs 34 and 35)", () => {
  it("refuses a position the facts do not list, by name", () => {
    const e = refusal(() => calc(REAPPOINTED, [earning(161_500, "basic", 3)]));
    expect(e.code).toBe("directorship_span_unknown");
    expect(e.message).toContain("list 2");
  });

  it("refuses a directorship named for someone the facts record as never a director", () => {
    expect(refusal(() => calc({}, [earning(161_500, "basic", 1)])).code).toBe(
      "directorship_span_unknown",
    );
  });

  it("refuses former directorship earnings entered under an ordinary code, so paragraph 35 decides them", () => {
    // Without the field these would be added to ordinary pay with only a warning.
    const plain = calc(FORMER, [earning(161_500), earning(500_000, "bonus")]);
    expect(plain.warnings.join(" ")).toContain("paragraph 35");
    const e = refusal(() => calc(FORMER, [earning(161_500), earning(500_000, "bonus", 1)]));
    expect(e.code).toBe("former_directorship_earnings_uncoded");
    expect(e.message).toContain("paragraph 35");
    expect(e.message).toContain("2026-03-31");
  });

  it("refuses them under the reserved code as paragraph 35 earnings, now for certain", () => {
    const e = refusal(() =>
      calc(FORMER, [earning(161_500), earning(500_000, GB_FORMER_DIRECTORSHIP_EARNINGS_CODE, 1)]),
    );
    expect(e.code).toBe("former_directorship_earnings_unsupported");
    expect(e.message).toContain("directorship 1");
  });

  it("decides the earlier directorship of a reappointed director as paragraph 35 earnings", () => {
    const e = refusal(() => calc(REAPPOINTED, [earning(161_500), earning(500_000, "bonus", 1)]));
    expect(e.code).toBe("former_directorship_earnings_uncoded");
  });

  it("pays earnings for the directorship that reaches the year as a director's, whatever ended before it", () => {
    // Unnamed, the reserved code is refused while any directorship ended before the year (ADR-0644).
    expect(
      refusal(() =>
        calc(REAPPOINTED, [
          earning(161_500),
          earning(500_000, GB_FORMER_DIRECTORSHIP_EARNINGS_CODE),
        ]),
      ).code,
    ).toBe("former_directorship_earnings_unsupported");
    const named = calc(REAPPOINTED, [
      earning(161_500),
      earning(500_000, GB_FORMER_DIRECTORSHIP_EARNINGS_CODE, 2),
    ]);
    const plain = calc(REAPPOINTED, [earning(161_500), earning(500_000, "bonus")]);
    expect(nic(named)).toEqual(nic(plain));
    expect(named.yearToDate.figures["director_ni_earnings"]).toBe(661_500);
  });

  it("changes nothing for a line naming the directorship it is already paid under", () => {
    const facts = { director: true, directorships: [{ since: "2020-01-01" }] };
    const named = calc(facts, [earning(161_500, "basic", 1)]);
    const plain = calc(facts, [earning(161_500)]);
    expect(named.lines).toEqual(plain.lines);
    expect(named.yearToDate).toEqual(plain.yearToDate);
  });

  it("refuses a deduction naming a directorship, and a directorship that has not begun by the payment", () => {
    const deduction: PayLineInput = { ...earning(1_000, "union_dues", 1), kind: "deduction" };
    expect(refusal(() => calc(REAPPOINTED, [earning(161_500), deduction])).code).toBe(
      "facts_invalid",
    );
    const later = {
      director: true,
      directorships: [{ until: "2026-01-31" }, { since: "2026-09-01" }],
    };
    const e = refusal(() => calc(later, [earning(161_500, "basic", 2)]));
    expect(e.code).toBe("facts_invalid");
    expect(e.message).toContain("2026-09-01");
  });
});
