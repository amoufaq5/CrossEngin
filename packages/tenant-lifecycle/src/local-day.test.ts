import { describe, expect, it } from "vitest";

import {
  DEADLINE_ZONE_SOURCES,
  addCalendarDays,
  addCalendarMonths,
  deadlineZoneOf,
  endOfLocalDay,
  formatCalendarDay,
  isResolvableTimeZone,
  localDayDeadline,
  localDayOf,
} from "./local-day.js";

describe("the controller's local day (ADR-0600)", () => {
  it("resolves IANA zones and refuses everything else", () => {
    expect(isResolvableTimeZone("UTC")).toBe(true);
    expect(isResolvableTimeZone("Asia/Dubai")).toBe(true);
    expect(isResolvableTimeZone("America/Los_Angeles")).toBe(true);
    for (const bad of ["", "Mars/Olympus", "Z", "../etc", "Asia/Dubai; DROP", "x".repeat(70)]) {
      expect(isResolvableTimeZone(bad), bad).toBe(false);
    }
  });

  it("says where the zone came from, and counts an unusable one in UTC", () => {
    expect(deadlineZoneOf("Asia/Dubai")).toEqual({
      timeZone: "Asia/Dubai",
      source: "tenant_settings",
    });
    expect(deadlineZoneOf(undefined)).toEqual({ timeZone: "UTC", source: "utc_unset" });
    expect(deadlineZoneOf("   ")).toEqual({ timeZone: "UTC", source: "utc_unset" });
    expect(deadlineZoneOf("Mars/Olympus")).toEqual({ timeZone: "UTC", source: "utc_unresolvable" });
    expect(DEADLINE_ZONE_SOURCES).toContain("utc_unreadable");
  });

  it("reads the receipt day in the controller's zone, not UTC's", () => {
    // 21:00 UTC on 10 January is already 11 January in Dubai (UTC+4) and still 10 January in LA.
    expect(formatCalendarDay(localDayOf("2027-01-10T21:00:00Z", "Asia/Dubai"))).toBe("2027-01-11");
    expect(formatCalendarDay(localDayOf("2027-01-10T21:00:00Z", "UTC"))).toBe("2027-01-10");
    expect(formatCalendarDay(localDayOf("2027-01-11T03:00:00Z", "America/Los_Angeles"))).toBe(
      "2027-01-10",
    );
  });

  it("ends a day at its last millisecond in the zone", () => {
    expect(endOfLocalDay({ year: 2027, month: 1, day: 11 }, "Asia/Dubai").toISOString()).toBe(
      "2027-02-11T19:59:59.999Z",
    );
    expect(endOfLocalDay({ year: 2027, month: 1, day: 11 }, "UTC").toISOString()).toBe(
      "2027-02-11T23:59:59.999Z",
    );
    // Across a DST change: LA is UTC-7 on 15 July and UTC-8 on 15 January.
    expect(
      endOfLocalDay({ year: 2027, month: 6, day: 15 }, "America/Los_Angeles").toISOString(),
    ).toBe("2027-07-16T06:59:59.999Z");
    expect(
      endOfLocalDay({ year: 2027, month: 0, day: 15 }, "America/Los_Angeles").toISOString(),
    ).toBe("2027-01-16T07:59:59.999Z");
    // A zone with a half-hour offset.
    expect(endOfLocalDay({ year: 2027, month: 0, day: 15 }, "Asia/Kolkata").toISOString()).toBe(
      "2027-01-15T18:29:59.999Z",
    );
  });

  it("clamps a month to its last day and counts days across month ends", () => {
    expect(addCalendarMonths({ year: 2027, month: 0, day: 31 }, 1)).toEqual({
      year: 2027,
      month: 1,
      day: 28,
    });
    expect(addCalendarMonths({ year: 2028, month: 0, day: 31 }, 1)).toEqual({
      year: 2028,
      month: 1,
      day: 29,
    });
    expect(addCalendarMonths({ year: 2027, month: 11, day: 15 }, 1)).toEqual({
      year: 2028,
      month: 0,
      day: 15,
    });
    expect(addCalendarDays({ year: 2027, month: 0, day: 31 }, 30)).toEqual({
      year: 2027,
      month: 2,
      day: 2,
    });
  });

  it("gives a deletion request's day-counted deadline in the zone", () => {
    // Received 23:30 local on 10 January in Dubai (19:30 UTC): 30 days later is 9 February, ending
    // at 19:59:59.999 UTC. The same instant counted in UTC ends a day later in neither direction
    // that matters here, but the receipt day differs for a request received after Dubai's midnight.
    expect(localDayDeadline("2027-01-10T19:30:00Z", 30, "Asia/Dubai")).toBe(
      "2027-02-09T19:59:59.999Z",
    );
    expect(localDayDeadline("2027-01-10T21:00:00Z", 30, "Asia/Dubai")).toBe(
      "2027-02-10T19:59:59.999Z",
    );
    expect(localDayDeadline("2027-01-10T21:00:00Z", 30, "UTC")).toBe("2027-02-09T23:59:59.999Z");
  });
});
