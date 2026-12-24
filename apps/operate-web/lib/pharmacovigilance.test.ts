import { describe, expect, it } from "vitest";

import {
  addCalendarDays,
  caseActions,
  deadlineCounts,
  deadlineStanding,
  icsrExportPath,
  openCaseRows,
} from "./pharmacovigilance";

describe("deadlineStanding", () => {
  // The same cases `pharmacovigilance.test.ts` pins on the server's copy.
  it.each([
    ["2026-06-14", "2026-06-15", "overdue"],
    ["2026-06-15", "2026-06-15", "due_soon"],
    ["2026-06-17", "2026-06-15", "due_soon"],
    ["2026-06-18", "2026-06-15", "pending"],
  ])("%s on %s is %s", (due, today, standing) => {
    expect(deadlineStanding(due, today)).toBe(standing);
  });

  it("counts calendar days across a month end", () => {
    expect(addCalendarDays("2026-02-27", 2)).toBe("2026-03-01");
  });
});

describe("openCaseRows", () => {
  const today = "2026-06-15";
  const rows = openCaseRows(
    [
      {
        id: "a",
        case_number: "PV-1",
        state: "received",
        day_zero: "2026-06-01",
        case_kind: "adverse_event",
      },
      {
        id: "b",
        case_number: "PV-2",
        state: "triaged",
        day_zero: "2026-06-10",
        hospitalisation: true,
      },
      { id: "c", case_number: "PV-3", state: "reviewed", day_zero: "2026-06-12" },
      { id: "d", case_number: "PV-4", state: "closed", day_zero: "2026-05-01" },
      { id: "e", case_number: "PV-5", state: "received", day_zero: "2026-06-14" },
    ],
    [
      { case_id: "b", state: "due", due_on: "2026-06-25" },
      { case_id: "b", state: "due", due_on: "2026-06-11" },
      { case_id: "c", state: "due", due_on: "2026-06-16" },
      { case_id: "c", state: "submitted", due_on: "2026-06-01" },
    ],
    today,
  );

  it("lists open cases only, most urgent first, with the nearest planned deadline", () => {
    expect(rows.map((r) => r.caseNumber)).toEqual(["PV-2", "PV-3", "PV-1", "PV-5"]);
    expect(rows[0]).toMatchObject({
      nextDueOn: "2026-06-11",
      standing: "overdue",
      serious: true,
      dueSubmissions: 2,
    });
    expect(rows[1]).toMatchObject({
      nextDueOn: "2026-06-16",
      standing: "due_soon",
      dueSubmissions: 1,
    });
    expect(rows[2]).toMatchObject({ nextDueOn: null, standing: null });
  });

  it("counts what needs attention, treating a case with nothing planned as its own count", () => {
    expect(deadlineCounts(rows)).toEqual({ overdue: 1, dueSoon: 1, unplanned: 2 });
  });
});

describe("actions and export", () => {
  it("offers the next lifecycle step by state", () => {
    expect(caseActions("received")).toEqual(["triage"]);
    expect(caseActions("triaged")).toEqual(["approve"]);
    expect(caseActions("reviewed")).toEqual(["record_submission"]);
    expect(caseActions("closed")).toEqual([]);
  });

  it("builds the export path through the proxy, escaping the id", () => {
    expect(icsrExportPath("sub/1")).toBe("/api/v1/pharma/safety-submissions/sub%2F1/icsr");
  });
});
