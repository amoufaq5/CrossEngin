import { describe, expect, it } from "vitest";

import {
  ReportScheduleBodySchema,
  ReportScheduleRuleSchema,
  distinctRecipients,
  isReportRunRetentionDaysInRange,
  nextRunAfter,
  scheduleCron,
  type ReportScheduleRule,
} from "./report-schedule-model.js";

const rule = (
  r: Partial<ReportScheduleRule> & Pick<ReportScheduleRule, "frequency">,
): ReportScheduleRule =>
  ReportScheduleRuleSchema.parse({ localTime: "08:00", timeZone: "UTC", ...r });

describe("the schedule rule", () => {
  it("is written as the five-field cron expression the repository's evaluator reads", () => {
    expect(scheduleCron(rule({ frequency: "daily", localTime: "07:05" }))).toBe("5 7 * * *");
    expect(scheduleCron(rule({ frequency: "weekly", weekday: 1, localTime: "08:30" }))).toBe(
      "30 8 * * 1",
    );
    expect(scheduleCron(rule({ frequency: "monthly", dayOfMonth: 28, localTime: "23:59" }))).toBe(
      "59 23 28 * *",
    );
  });

  it("is due at the local time in its own zone", () => {
    // 08:00 in Dubai (UTC+4, no daylight saving) is 04:00 UTC.
    const next = nextRunAfter(
      rule({ frequency: "daily", timeZone: "Asia/Dubai" }),
      new Date("2026-12-23T05:00:00Z"),
    );
    expect(next?.toISOString()).toBe("2026-12-24T04:00:00.000Z");
  });

  it("is due on the named weekday and the named day of the month", () => {
    // 2026-12-23 is a Wednesday; the next Monday is the 28th.
    expect(
      nextRunAfter(
        rule({ frequency: "weekly", weekday: 1 }),
        new Date("2026-12-23T12:00:00Z"),
      )?.toISOString(),
    ).toBe("2026-12-28T08:00:00.000Z");
    expect(
      nextRunAfter(
        rule({ frequency: "monthly", dayOfMonth: 5 }),
        new Date("2026-12-23T12:00:00Z"),
      )?.toISOString(),
    ).toBe("2027-01-05T08:00:00.000Z");
  });

  it("is strictly after the instant it is asked from, so a slot that just ran is not due again", () => {
    const r = rule({ frequency: "daily" });
    expect(nextRunAfter(r, new Date("2026-12-23T08:00:00Z"))?.toISOString()).toBe(
      "2026-12-24T08:00:00.000Z",
    );
  });

  it("refuses a weekday or a day of the month the frequency does not take, and an unknown zone", () => {
    expect(
      ReportScheduleRuleSchema.safeParse({
        frequency: "weekly",
        localTime: "08:00",
        timeZone: "UTC",
      }).success,
    ).toBe(false);
    expect(
      ReportScheduleRuleSchema.safeParse({
        frequency: "daily",
        weekday: 2,
        localTime: "08:00",
        timeZone: "UTC",
      }).success,
    ).toBe(false);
    expect(
      ReportScheduleRuleSchema.safeParse({
        frequency: "monthly",
        dayOfMonth: 31,
        localTime: "08:00",
        timeZone: "UTC",
      }).success,
    ).toBe(false);
    expect(
      ReportScheduleRuleSchema.safeParse({
        frequency: "daily",
        localTime: "24:00",
        timeZone: "UTC",
      }).success,
    ).toBe(false);
    expect(
      ReportScheduleRuleSchema.safeParse({
        frequency: "daily",
        localTime: "08:00",
        timeZone: "Mars/Olympus",
      }).success,
    ).toBe(false);
  });

  it("takes at most the bounded number of recipients, each a person's id", () => {
    const base = {
      rule: { frequency: "daily", localTime: "08:00", timeZone: "UTC" },
      enabled: true,
    };
    expect(ReportScheduleBodySchema.safeParse({ ...base, recipients: ["not-an-id"] }).success).toBe(
      false,
    );
    const many = Array.from(
      { length: 26 },
      (_, i) => `00000000-0000-4000-8000-${i.toString().padStart(12, "0")}`,
    );
    expect(ReportScheduleBodySchema.safeParse({ ...base, recipients: many }).success).toBe(false);
    expect(
      ReportScheduleBodySchema.safeParse({ ...base, recipients: many.slice(0, 25) }).success,
    ).toBe(true);
  });
});

describe("recipients and retention", () => {
  it("names each recipient once and never the owner, who always receives their own", () => {
    const owner = "aaaaaaaa-0000-4000-8000-000000000001";
    const b = "aaaaaaaa-0000-4000-8000-000000000002";
    expect(distinctRecipients([b, owner.toUpperCase(), b], owner)).toEqual([b]);
  });

  it("keeps a delivery between one day and a year", () => {
    expect(isReportRunRetentionDaysInRange(0)).toBe(false);
    expect(isReportRunRetentionDaysInRange(1)).toBe(true);
    expect(isReportRunRetentionDaysInRange(365)).toBe(true);
    expect(isReportRunRetentionDaysInRange(366)).toBe(false);
    expect(isReportRunRetentionDaysInRange(1.5)).toBe(false);
  });
});
