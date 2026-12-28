import { afterEach, describe, expect, it } from "vitest";

import {
  GB_BANK_HOLIDAY_FIRST_YEAR,
  GB_BANK_HOLIDAY_LAST_COVERED_DAY,
  GB_BANK_HOLIDAY_LAST_YEAR,
  GB_ENGLAND_WALES_BANK_HOLIDAYS,
  GbBankHolidaysInvalid,
  buildGbBankHolidaySupplement,
  gbBankHoliday,
  gbBankHolidayCoverage,
  gbBankHolidayLastYear,
  gbBankHolidaySource,
  gbBankHolidaysCover,
  gregorianEasterSunday,
  installGbBankHolidays,
  parseGovUkBankHolidays,
} from "./gb-bank-holidays.js";

describe("the England and Wales bank holiday table", () => {
  it("covers 2025 to 2029, in date order, every date a weekday inside a covered year", () => {
    expect(GB_BANK_HOLIDAY_FIRST_YEAR).toBe(2025);
    expect(GB_BANK_HOLIDAY_LAST_YEAR).toBe(2029);
    const dates = GB_ENGLAND_WALES_BANK_HOLIDAYS.map((h) => h.date);
    expect([...dates].sort()).toEqual(dates);
    expect(new Set(dates).size).toBe(dates.length);
    for (const d of dates) {
      expect(gbBankHolidaysCover(d)).toBe(true);
      const weekday = new Date(`${d}T00:00:00Z`).getUTCDay();
      expect(weekday === 0 || weekday === 6).toBe(false);
    }
  });

  it("holds eight holidays in each covered year (none proclaimed beyond the usual eight)", () => {
    for (let y = GB_BANK_HOLIDAY_FIRST_YEAR; y <= GB_BANK_HOLIDAY_LAST_YEAR; y += 1) {
      expect(
        GB_ENGLAND_WALES_BANK_HOLIDAYS.filter((h) => h.date.startsWith(`${y.toString()}-`)),
      ).toHaveLength(8);
    }
  });

  it("knows 2029 as GOV.UK lists it (ADR-0635)", () => {
    expect(gbBankHoliday("2029-01-01")).toBe("New Year’s Day");
    expect(gbBankHoliday("2029-03-30")).toBe("Good Friday");
    expect(gbBankHoliday("2029-04-02")).toBe("Easter Monday");
    expect(gbBankHoliday("2029-05-07")).toBe("Early May bank holiday");
    expect(gbBankHoliday("2029-05-28")).toBe("Spring bank holiday");
    expect(gbBankHoliday("2029-08-27")).toBe("Summer bank holiday");
    expect(gbBankHoliday("2029-12-25")).toBe("Christmas Day");
    expect(gbBankHoliday("2029-12-26")).toBe("Boxing Day");
    expect(gbBankHoliday("2029-06-01")).toBeNull();
    expect(gbBankHolidaysCover("2030-01-01")).toBe(false);
  });
});

describe("gbBankHolidayCoverage (ADR-0635)", () => {
  it("does not warn while the last covered day is more than a year away", () => {
    const c = gbBankHolidayCoverage("2026-12-26");
    expect(c).toEqual({
      firstYear: 2025,
      lastYear: 2029,
      lastCoveredDay: "2029-12-31",
      daysLeft: 1101,
      expiresWithinAYear: false,
    });
  });

  it("warns from the day one calendar year before the last covered day, not a day earlier", () => {
    expect(gbBankHolidayCoverage("2028-12-31")?.expiresWithinAYear).toBe(false);
    expect(gbBankHolidayCoverage("2029-01-01")?.expiresWithinAYear).toBe(true);
    expect(gbBankHolidayCoverage("2029-12-31")).toMatchObject({
      daysLeft: 0,
      expiresWithinAYear: true,
    });
  });

  it("keeps warning, with a negative count, once the table has run out", () => {
    expect(gbBankHolidayCoverage("2030-02-01")).toMatchObject({
      daysLeft: -32,
      expiresWithinAYear: true,
    });
    expect(GB_BANK_HOLIDAY_LAST_COVERED_DAY).toBe("2029-12-31");
  });

  it("answers null for a today that is not a date rather than guessing", () => {
    expect(gbBankHolidayCoverage("2026-02-30")).toBeNull();
    expect(gbBankHolidayCoverage("26-12-2026")).toBeNull();
    expect(gbBankHolidayCoverage("")).toBeNull();
  });
});

// ---- a deployment-supplied GOV.UK list (ADR-0645) ---------------------------------------------

/**
 * A **test fixture**, not GOV.UK data: a 2030 shaped as the rules make every year (New Year's Day,
 * Good Friday and Easter Monday from Easter, the three May/August Mondays, Christmas and Boxing Day).
 * GOV.UK had not published 2030 when this was written; the shipped table holds only what it had.
 */
const FIXTURE_2030 = [
  { date: "2030-01-01", title: "New Year’s Day" },
  { date: "2030-04-19", title: "Good Friday" },
  { date: "2030-04-22", title: "Easter Monday" },
  { date: "2030-05-06", title: "Early May bank holiday" },
  { date: "2030-05-27", title: "Spring bank holiday" },
  { date: "2030-08-26", title: "Summer bank holiday" },
  { date: "2030-12-25", title: "Christmas Day" },
  { date: "2030-12-26", title: "Boxing Day" },
];

function govUk(events: readonly { date: string; title: string }[]): unknown {
  return {
    "england-and-wales": {
      division: "england-and-wales",
      events: events.map((e) => ({ ...e, notes: "", bunting: true })),
    },
    scotland: { division: "scotland", events: [{ title: "St Andrew’s Day", date: "2030-12-02" }] },
  };
}

const SHIPPED_EVENTS = GB_ENGLAND_WALES_BANK_HOLIDAYS.map((h) => ({ ...h }));

describe("parseGovUkBankHolidays (ADR-0645)", () => {
  it("reads the England and Wales events and ignores the other divisions and fields", () => {
    const events = parseGovUkBankHolidays(govUk([...SHIPPED_EVENTS, ...FIXTURE_2030]));
    expect(events).toHaveLength(SHIPPED_EVENTS.length + FIXTURE_2030.length);
    expect(events.some((e) => e.date === "2030-12-02")).toBe(false);
    expect(events[0]).toEqual({ date: "2025-01-01", title: "New Year’s Day" });
  });

  it.each([
    ["an array", []],
    ["no division", { scotland: { division: "scotland", events: [] } }],
    ["a misnamed division", { "england-and-wales": { division: "wales", events: [] } }],
    ["no events list", { "england-and-wales": { division: "england-and-wales" } }],
  ])("refuses %s", (_label, doc) => {
    expect(() => parseGovUkBankHolidays(doc)).toThrow(GbBankHolidaysInvalid);
  });

  it("refuses an event with no real date, no title, or a date listed twice", () => {
    const bad = (e: unknown): unknown => ({
      "england-and-wales": { division: "england-and-wales", events: [e] },
    });
    expect(() => parseGovUkBankHolidays(bad({ date: "2030-02-30", title: "x" }))).toThrow(
      /YYYY-MM-DD/,
    );
    expect(() => parseGovUkBankHolidays(bad({ date: "2030-01-01", title: " " }))).toThrow(
      /no usable title/,
    );
    expect(() =>
      parseGovUkBankHolidays(
        govUk([
          { date: "2030-01-01", title: "a" },
          { date: "2030-01-01", title: "b" },
        ]),
      ),
    ).toThrow(/listed twice/);
  });
});

describe("buildGbBankHolidaySupplement (ADR-0645)", () => {
  it("adds the years beyond the shipped table and accepts the shipped years as they are", () => {
    const added = buildGbBankHolidaySupplement([...SHIPPED_EVENTS, ...FIXTURE_2030]);
    expect(added.map((a) => a.date)).toEqual(FIXTURE_2030.map((a) => a.date));
  });

  it("adds nothing, and refuses nothing, for a list that stops where the shipped table does", () => {
    expect(buildGbBankHolidaySupplement(SHIPPED_EVENTS)).toEqual([]);
  });

  it("ignores years before the shipped table (GOV.UK's file starts earlier)", () => {
    expect(
      buildGbBankHolidaySupplement([
        { date: "2021-01-01", title: "New Year’s Day" },
        ...SHIPPED_EVENTS,
      ]),
    ).toEqual([]);
  });

  it("refuses a shipped year listed with different dates", () => {
    const moved = SHIPPED_EVENTS.map((e) =>
      e.date === "2027-08-30" ? { ...e, date: "2027-08-23" } : e,
    );
    expect(() => buildGbBankHolidaySupplement(moved)).toThrow(/2027 dates .* differ/);
  });

  it("refuses a weekend date", () => {
    expect(() =>
      buildGbBankHolidaySupplement([...FIXTURE_2030, { date: "2030-06-01", title: "x" }]),
    ).toThrow(/weekend/);
  });

  it("refuses a gap after the shipped table", () => {
    const later = [{ date: "2031-01-01", title: "New Year’s Day" }];
    expect(() => buildGbBankHolidaySupplement(later)).toThrow(/no holidays listed for 2030/);
  });

  it.each([
    ["seven holidays", FIXTURE_2030.filter((e) => e.date !== "2030-08-26"), /fewer than the 8/],
    [
      "no Good Friday",
      FIXTURE_2030.filter((e) => e.date !== "2030-04-19"),
      /no Good Friday on 2030-04-19/,
    ],
    [
      "a cut December",
      FIXTURE_2030.filter((e) => e.date !== "2030-12-26"),
      /fewer than two December/,
    ],
  ])("refuses a later year with %s", (_label, events, message) => {
    expect(() => buildGbBankHolidaySupplement(events)).toThrow(message);
  });

  it("checks Easter by the Gregorian rule (spot dates)", () => {
    expect(gregorianEasterSunday(2026)).toBe("2026-04-05");
    expect(gregorianEasterSunday(2029)).toBe("2029-04-01");
    expect(gregorianEasterSunday(2030)).toBe("2030-04-21");
    // Every shipped year's Good Friday and Easter Monday agree with the rule.
    for (let y = GB_BANK_HOLIDAY_FIRST_YEAR; y <= GB_BANK_HOLIDAY_LAST_YEAR; y += 1) {
      const sunday = new Date(`${gregorianEasterSunday(y)}T00:00:00Z`).getTime();
      const day = (n: number): string =>
        new Date(sunday + n * 86_400_000).toISOString().slice(0, 10);
      expect(gbBankHoliday(day(-2))).toBe("Good Friday");
      expect(gbBankHoliday(day(1))).toBe("Easter Monday");
    }
  });
});

describe("installGbBankHolidays (ADR-0645)", () => {
  afterEach(() => {
    installGbBankHolidays(null);
  });

  it("extends what the table covers for the whole process, and returns to the shipped table on null", () => {
    expect(gbBankHolidaysCover("2030-06-03")).toBe(false);
    const source = installGbBankHolidays({ added: FIXTURE_2030, location: "/etc/govuk.json" });
    expect(source).toEqual({
      origin: "supplied",
      firstYear: 2025,
      lastYear: 2030,
      addedYears: [2030],
      location: "/etc/govuk.json",
    });
    expect(gbBankHolidayLastYear()).toBe(2030);
    expect(gbBankHolidaysCover("2030-06-03")).toBe(true);
    expect(gbBankHoliday("2030-04-19")).toBe("Good Friday");
    expect(gbBankHoliday("2029-12-25")).toBe("Christmas Day");
    expect(gbBankHolidaySource().addedYears).toEqual([2030]);
    expect(gbBankHolidayCoverage("2029-06-01")?.expiresWithinAYear).toBe(false);
    installGbBankHolidays(null);
    expect(gbBankHolidaysCover("2030-06-03")).toBe(false);
    expect(gbBankHolidaySource().origin).toBe("shipped");
  });

  it("records a supplied list that adds no year as supplied, ending where the shipped table does", () => {
    expect(installGbBankHolidays({ added: [], location: "/x.json" })).toMatchObject({
      origin: "supplied",
      lastYear: 2029,
      addedYears: [],
    });
  });
});
