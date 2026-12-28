import { describe, expect, it } from "vitest";
import {
  PayrollRefusal,
  type PayLineInput,
  type PayrollCalculationInput,
  type PayrollCalculationResult,
  type PayrollFilingEntry,
  type PayrollFilingInput,
} from "../contract.js";
import { aePayroll, AE_GPSSA_SCHEDULE_FORMAT } from "./ae.js";
import { egPayroll, EG_NOSI_SCHEDULE_FORMAT } from "./eg.js";
import { EG_NATIONAL_ID_GOVERNORATES, parseEgNationalId } from "./eg-national-id.js";
import { saPayroll, SA_GOSI_SCHEDULE_FORMAT } from "./sa.js";

/**
 * ADR-0653: the internal GOSI, GPSSA and NOSI contribution schedules read each payslip's frozen
 * snapshot and its statutory lines, and the Egyptian facts carry a layout-checked national ID.
 */

const pay = (code: string, amountMinor: number): PayLineInput => ({
  code,
  label: code,
  kind: "earning",
  amountMinor,
  taxable: true,
  insurable: true,
  pensionable: false,
  basic: code === "basic",
});

const PERIOD = {
  frequency: "monthly" as const,
  periodStart: "2026-03-01",
  periodEnd: "2026-03-31",
  payDate: "2026-03-31",
  taxYear: "2026",
  periodNumber: 3,
};

function input(
  jurisdiction: "SA" | "AE" | "EG",
  id: string,
  nationality: string,
  facts: Record<string, unknown>,
  lines: PayLineInput[],
  birthDate: string | null = null,
): PayrollCalculationInput {
  return {
    employee: {
      employeeId: id,
      jurisdiction,
      nationality,
      birthDate,
      hireDate: "2020-01-01",
      terminationDate: null,
      jurisdictionFacts: facts,
    },
    period: PERIOD,
    currency: { SA: "SAR", AE: "AED", EG: "EGP" }[jurisdiction],
    lines,
    yearToDate: { taxYear: "2026", figures: {} },
  };
}

function entry(
  i: PayrollCalculationInput,
  r: PayrollCalculationResult,
  names: [string, string],
): PayrollFilingEntry {
  return {
    employee: i.employee,
    givenName: names[0],
    familyName: names[1],
    grossMinor: r.grossMinor,
    netMinor: r.netMinor,
    lines: r.lines,
    yearToDate: r.yearToDate.figures,
    filingFacts: r.filingFacts ?? null,
  };
}

function filing(currency: string, entries: PayrollFilingEntry[]): PayrollFilingInput {
  return {
    period: PERIOD,
    currency,
    employerFacts: {},
    entries,
    createdAt: "2026-03-30T08:00:00.000Z",
  };
}

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    if (e instanceof PayrollRefusal) return `${e.code}: ${e.message}`;
    throw e;
  }
  throw new Error("expected a refusal");
}

function rows(content: string): string[][] {
  return content
    .trimEnd()
    .split("\r\n")
    .filter((l) => !l.startsWith("#"))
    .map((l) => l.split(","));
}

describe("the internal GOSI contribution schedule", () => {
  const saudi = {
    gosiNumber: "123456789",
    gosiRegistrationDate: "2020-01-01",
    housingAllowanceInContributoryWage: true,
    iqamaOrNationalId: "1012345678",
  };
  const expat = {
    gosiNumber: "987654321",
    gosiRegistrationDate: null,
    housingAllowanceInContributoryWage: true,
    iqamaOrNationalId: "2012345678",
  };
  const a = input("SA", "e1", "SA", saudi, [
    pay("basic", 1_000_000),
    pay("housing_allowance", 250_000),
  ]);
  const b = input("SA", "e2", "EG", expat, [pay("basic", 800_000)]);
  const ra = saPayroll.calculate(a);
  const rb = saPayroll.calculate(b);
  const schedule = saPayroll.filings?.[SA_GOSI_SCHEDULE_FORMAT];
  if (schedule === undefined) throw new Error("SA module has no GOSI schedule");

  it("lists each worker's base and contributions from the payslip, with a totals row", () => {
    const file = schedule(
      filing("SAR", [entry(a, ra, ["Sara", "Ali"]), entry(b, rb, ["=HYPERLINK(1)", "Omar"])]),
    );
    expect(file.format).toBe(SA_GOSI_SCHEDULE_FORMAT);
    expect(file.fileName).toBe("GOSI-internal-contribution-schedule-2026-03.csv");
    expect(file.mediaType).toBe("text/csv; charset=utf-8");
    const [first] = file.content.split("\r\n");
    expect(first).toMatch(
      /^# Internal GOSI contribution schedule .*NOT a GOSI file or upload format/,
    );
    const [header, saRow, egRow, total] = rows(file.content);
    expect(header).toEqual([
      "employee_id",
      "given_name",
      "family_name",
      "iqama_or_national_id",
      "nationality",
      "gosi_number",
      "gosi_coverage",
      "annuity_scheme",
      "contribution_base",
      "annuities_employee",
      "saned_employee",
      "annuities_employer",
      "saned_employer",
      "occupational_hazards_employer",
      "other_contributions",
      "employee_total",
      "employer_total",
      "total",
    ]);
    const line = (r: PayrollCalculationResult, code: string): number =>
      r.lines.find((l) => l.code === code)?.amountMinor ?? 0;
    const money = (m: number): string =>
      `${Math.floor(m / 100)}.${String(m % 100).padStart(2, "0")}`;
    expect(saRow?.slice(0, 9)).toEqual([
      "e1",
      "Sara",
      "Ali",
      "1012345678",
      "SA",
      "123456789",
      "annuities_saned_hazards",
      "legacy",
      "12500.00",
    ]);
    const employeeA = line(ra, "gosi_annuities_employee") + line(ra, "gosi_saned_employee");
    const employerA =
      line(ra, "gosi_annuities_employer") +
      line(ra, "gosi_saned_employer") +
      line(ra, "gosi_occupational_hazards_employer");
    expect(saRow?.slice(9)).toEqual([
      money(line(ra, "gosi_annuities_employee")),
      money(line(ra, "gosi_saned_employee")),
      money(line(ra, "gosi_annuities_employer")),
      money(line(ra, "gosi_saned_employer")),
      money(line(ra, "gosi_occupational_hazards_employer")),
      "0.00",
      money(employeeA),
      money(employerA),
      money(employeeA + employerA),
    ]);
    // A name a spreadsheet would read as a formula is neutralised.
    expect(egRow?.[1]).toBe("'=HYPERLINK(1)");
    expect(egRow?.slice(6, 9)).toEqual(["occupational_hazards_only", "", "8000.00"]);
    const hazardsB = line(rb, "gosi_occupational_hazards_employer");
    expect(total?.[0]).toBe("TOTAL");
    expect(total?.[8]).toBe("20500.00");
    expect(total?.at(-1)).toBe(money(employeeA + employerA + hazardsB));
  });

  it("reports the frozen identity, not anything the caller changed since", () => {
    const changed = { ...entry(a, ra, ["Sara", "Ali"]) };
    const file = schedule(
      filing("SAR", [
        {
          ...changed,
          employee: {
            ...changed.employee,
            jurisdictionFacts: { ...saudi, iqamaOrNationalId: "1099999999" },
          },
        },
      ]),
    );
    expect(file.content).toContain(",1012345678,");
    expect(file.content).not.toContain("1099999999");
  });

  it("refuses a payslip with no snapshot, or one stored before the base was kept, by name", () => {
    expect(
      refusal(() => schedule(filing("SAR", [{ ...entry(a, ra, ["S", "A"]), filingFacts: null }]))),
    ).toMatch(/^filing_facts_missing: .* calculated before that was kept: e1;/);
    const { contributionBaseMinor: _dropped, ...old } = ra.filingFacts as Record<string, unknown>;
    expect(
      refusal(() => schedule(filing("SAR", [{ ...entry(a, ra, ["S", "A"]), filingFacts: old }]))),
    ).toMatch(/^filing_facts_missing: .* base each contribution was charged on.*: e1;/);
    const unreadable = refusal(() =>
      schedule(
        filing("SAR", [{ ...entry(a, ra, ["S", "A"]), filingFacts: { ...ra.filingFacts, v: 9 } }]),
      ),
    );
    expect(unreadable).toBe(
      "payment_facts_invalid: entry 1: the payslip's filing facts are unreadable at v; calculate the run again",
    );
  });

  it("is a document that needs no employer facts", () => {
    expect(saPayroll.filingsWithoutEmployerFacts).toEqual([SA_GOSI_SCHEDULE_FORMAT]);
  });
});

describe("the internal GPSSA contribution schedule", () => {
  const member = input(
    "AE",
    "u1",
    "AE",
    {
      emirate: "dubai",
      pensionScheme: "gpssa",
      pensionRegistrationDate: "2015-01-01",
      molPersonCode: "00915012345663",
    },
    [pay("basic", 1_500_000), pay("housing_allowance", 1_000_000)],
  );
  const expat = input(
    "AE",
    "u2",
    "IN",
    {
      emirate: "dubai",
      pensionScheme: "none",
      pensionRegistrationDate: null,
      molPersonCode: "00915012345664",
    },
    [pay("basic", 900_000)],
  );
  const schedule = aePayroll.filings?.[AE_GPSSA_SCHEDULE_FORMAT];
  if (schedule === undefined) throw new Error("AE module has no GPSSA schedule");

  it("lists the member, leaves out a worker with no scheme, and says how many it left out", () => {
    const rm = aePayroll.calculate(member);
    const re = aePayroll.calculate(expat);
    const file = schedule(
      filing("AED", [entry(member, rm, ["Mariam", "K"]), entry(expat, re, ["Ravi", "S"])]),
    );
    expect(file.content).toContain("1 employee(s) listed, 1 not covered by GPSSA and not listed");
    const [header, row, total] = rows(file.content);
    expect(header).toContain("government_share_not_paid_by_employer");
    expect(row?.slice(0, 9)).toEqual([
      "u1",
      "Mariam",
      "K",
      "00915012345663",
      "AE",
      "dubai",
      "gpssa",
      "federal_law_7_1999",
      "25000.00",
    ]);
    expect(total?.[0]).toBe("TOTAL");
    expect(rows(file.content)).toHaveLength(3);
    const gov = rm.lines.find((l) => l.code === "gpssa_pension_government")?.amountMinor ?? 0;
    expect(row?.at(-1)).toBe(`${Math.floor(gov / 100)}.${String(gov % 100).padStart(2, "0")}`);
  });
});

describe("the internal NOSI contribution schedule", () => {
  const insured = input(
    "EG",
    "m1",
    "EG",
    {
      insurable: true,
      insuranceNumber: "12345678",
      nationalId: "29001010112345",
      taxRegistrationNumber: "123-456-789",
    },
    [pay("basic", 1_000_000)],
    "1990-01-01",
  );
  const schedule = egPayroll.filings?.[EG_NOSI_SCHEDULE_FORMAT];
  if (schedule === undefined) throw new Error("EG module has no NOSI schedule");

  it("reports the national ID and the insurable wage the payslip froze", () => {
    const r = egPayroll.calculate(insured);
    expect(r.filingFacts).toMatchObject({
      nationalId: "29001010112345",
      taxRegistrationNumber: "123456789",
      contributionBaseMinor: 1_000_000,
    });
    expect(r.warnings.some((w) => w.includes("no national ID"))).toBe(false);
    const file = schedule(filing("EGP", [entry(insured, r, ["Mona", "Hassan"])]));
    const [header, row] = rows(file.content);
    expect(header?.slice(3, 7)).toEqual([
      "national_id",
      "insurance_number",
      "nationality",
      "contribution_base",
    ]);
    const ee = r.lines.find((l) => l.code === "social_insurance_employee")?.amountMinor ?? 0;
    const er = r.lines.find((l) => l.code === "social_insurance_employer")?.amountMinor ?? 0;
    expect(ee).toBe(110_000);
    expect(er).toBe(187_500);
    expect(row).toEqual([
      "m1",
      "Mona",
      "Hassan",
      "29001010112345",
      "12345678",
      "EG",
      "10000.00",
      "1100.00",
      "1875.00",
      "0.00",
      "1100.00",
      "1875.00",
      "2975.00",
    ]);
  });

  it("warns an Egyptian employee has no national ID, and refuses one that disagrees with the birth date", () => {
    const none = egPayroll.calculate(
      input("EG", "m2", "EG", { insurable: false }, [pay("basic", 1_000_000)]),
    );
    expect(none.warnings.some((w) => w.includes("no national ID"))).toBe(true);
    expect(none.filingFacts).toMatchObject({ nationalId: null, contributionBaseMinor: null });
    expect(
      refusal(() =>
        egPayroll.calculate(
          input(
            "EG",
            "m3",
            "EG",
            { insurable: false, nationalId: "29001010112345" },
            [pay("basic", 1_000_000)],
            "1991-01-01",
          ),
        ),
      ),
    ).toBe(
      "facts_invalid: EG facts: nationalId: encodes a date of birth that is not the profile's birth date",
    );
  });

  it("names the field of a malformed national ID and never the number", () => {
    const message = refusal(() =>
      egPayroll.calculate(
        input("EG", "m4", "EG", { insurable: false, nationalId: "29013310112345" }, []),
      ),
    );
    expect(message).toBe(
      "facts_invalid: EG facts: nationalId: digits 2 to 7 are not a calendar date of birth",
    );
    expect(message).not.toContain("29013310112345");
  });
});

describe("the Egyptian national ID layout", () => {
  it("reads the century, the birth date and the governorate", () => {
    expect(parseEgNationalId("29001010112345")).toEqual({
      ok: true,
      parts: { birthDate: "1990-01-01", governorateCode: "01" },
    });
    expect(parseEgNationalId("30402298812345")).toEqual({
      ok: true,
      parts: { birthDate: "2004-02-29", governorateCode: "88" },
    });
  });

  it("refuses each part of the layout it can check", () => {
    expect(parseEgNationalId("2900101011234")).toEqual({ ok: false, reason: "must be 14 digits" });
    expect(parseEgNationalId("19001010112345")).toMatchObject({ ok: false });
    expect(parseEgNationalId("49001010112345")).toEqual({
      ok: false,
      reason: "the first digit (century of birth) must be 2 or 3",
    });
    // 2005 was not a leap year.
    expect(parseEgNationalId("30502290112345")).toMatchObject({ ok: false });
    expect(parseEgNationalId("29001014012345")).toEqual({
      ok: false,
      reason: "digits 8 and 9 are not a published governorate code",
    });
  });

  it("lists 27 governorates and the code for a birth abroad", () => {
    expect(Object.keys(EG_NATIONAL_ID_GOVERNORATES)).toHaveLength(28);
    expect(EG_NATIONAL_ID_GOVERNORATES["88"]).toBe("Born abroad");
  });
});

describe("end-of-service settlements freeze the identity their payment file reports", () => {
  it("returns the Saudi snapshot with the award, without a contribution base", () => {
    const end = saPayroll.endOfService;
    if (end === undefined) throw new Error("SA has no end of service");
    const r = end({
      employee: {
        employeeId: "e1",
        jurisdiction: "SA",
        nationality: "SA",
        birthDate: null,
        hireDate: "2020-01-01",
        terminationDate: "2026-03-31",
        jurisdictionFacts: {
          gosiNumber: "123456789",
          gosiRegistrationDate: "2020-01-01",
          housingAllowanceInContributoryWage: true,
          iqamaOrNationalId: "1012345678",
        },
      },
      terminationDate: "2026-03-31",
      reason: "termination_by_employer",
      lastBasicMonthlyMinor: 1_000_000,
      lastMonthlyWageMinor: 1_250_000,
      unpaidLeaveDays: 0,
      currency: "SAR",
    });
    expect(r.filingFacts).toMatchObject({
      iqamaOrNationalId: "1012345678",
      annuityScheme: "legacy",
    });
    expect(r.filingFacts).not.toHaveProperty("contributionBaseMinor");
  });

  it("refuses a Saudi settlement whose facts do not cohere, naming paths", () => {
    const end = saPayroll.endOfService;
    if (end === undefined) throw new Error("SA has no end of service");
    expect(
      refusal(() =>
        end({
          employee: {
            employeeId: "e1",
            jurisdiction: "SA",
            nationality: "SA",
            birthDate: null,
            hireDate: "2020-01-01",
            terminationDate: "2026-03-31",
            jurisdictionFacts: {
              gosiNumber: "123456789",
              gosiRegistrationDate: null,
              housingAllowanceInContributoryWage: true,
              iqamaOrNationalId: "1012345678",
            },
          },
          terminationDate: "2026-03-31",
          reason: "termination_by_employer",
          lastBasicMonthlyMinor: 1_000_000,
          lastMonthlyWageMinor: 1_250_000,
          unpaidLeaveDays: 0,
          currency: "SAR",
        }),
      ),
    ).toBe("facts_invalid: SA filing facts do not cohere at: annuityScheme");
  });

  it("returns the Emirati snapshot with the award", () => {
    const end = aePayroll.endOfService;
    if (end === undefined) throw new Error("AE has no end of service");
    const r = end({
      employee: {
        employeeId: "u2",
        jurisdiction: "AE",
        nationality: "IN",
        birthDate: null,
        hireDate: "2020-01-01",
        terminationDate: "2026-03-31",
        jurisdictionFacts: {
          emirate: "dubai",
          pensionScheme: "none",
          pensionRegistrationDate: null,
          molPersonCode: "00915012345664",
        },
      },
      terminationDate: "2026-03-31",
      reason: "termination_by_employer",
      lastBasicMonthlyMinor: 900_000,
      lastMonthlyWageMinor: 900_000,
      unpaidLeaveDays: 0,
      currency: "AED",
    });
    expect(r.amountMinor).toBeGreaterThan(0);
    expect(r.filingFacts).toMatchObject({ molPersonCode: "00915012345664", pensionScheme: "none" });
  });
});
