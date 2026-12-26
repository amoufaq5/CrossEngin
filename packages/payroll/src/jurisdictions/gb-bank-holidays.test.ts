import { describe, expect, it } from "vitest";

import {
  GB_BANK_HOLIDAY_FIRST_YEAR,
  GB_BANK_HOLIDAY_LAST_COVERED_DAY,
  GB_BANK_HOLIDAY_LAST_YEAR,
  GB_ENGLAND_WALES_BANK_HOLIDAYS,
  gbBankHoliday,
  gbBankHolidayCoverage,
  gbBankHolidaysCover,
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
