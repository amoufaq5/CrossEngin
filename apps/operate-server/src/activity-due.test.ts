import { describe, expect, it } from "vitest";

import {
  ACTIVITY_DUE_STAGES,
  AUTOMATION_NOTICE_TEMPLATES,
  automationNoticeContent,
  buildActivityDueDispatch,
} from "./automation-notices.js";
import { activityDueStage } from "./erp-job-handlers.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const OWNER = "00000000-0000-4000-8000-0000000000c1";
const AT = new Date("2026-12-13T10:23:00.000Z");

describe("activityDueStage (ADR-0565)", () => {
  it("reads a due time before today as overdue, any time today as due today, and later as nothing", () => {
    expect(activityDueStage("2026-12-12T23:59:59.000Z", AT)).toBe("overdue");
    expect(activityDueStage("2026-12-13T00:00:00.000Z", AT)).toBe("due_today");
    expect(activityDueStage("2026-12-13T23:00:00.000Z", AT)).toBe("due_today");
    expect(activityDueStage("2026-12-14T00:00:00.000Z", AT)).toBeNull();
    expect(activityDueStage("not a time", AT)).toBeNull();
  });
});

describe("the activity due notice", () => {
  const notice = {
    stage: "due_today" as const,
    activityId: "rec_abc",
    dueAt: "2026-12-13T15:00:00.000Z",
    ownerUserId: OWNER,
  };

  it("is addressed to the owner alone, once per activity and due time", () => {
    const d = buildActivityDueDispatch(TENANT, notice, AT.toISOString());
    expect(d.templateId).toBe(AUTOMATION_NOTICE_TEMPLATES.activityDue);
    expect(d.audienceJson).toEqual({ kind: "specific_user", userId: OWNER });
    expect(d.idempotencyKey).toBe("automation.activity_due:rec_abc:2026-12-13T15:00:00.000Z");
    // The overdue stage of the same due time is the same notice, so it is not raised twice.
    expect(
      buildActivityDueDispatch(TENANT, { ...notice, stage: "overdue" }, AT.toISOString())
        .idempotencyKey,
    ).toBe(d.idempotencyKey);
    // A rescheduled activity is a new reminder.
    expect(
      buildActivityDueDispatch(
        TENANT,
        { ...notice, dueAt: "2026-12-14T09:00:00.000Z" },
        AT.toISOString(),
      ).idempotencyKey,
    ).not.toBe(d.idempotencyKey);
  });

  it("carries no subject, only the stage, the id and the day", () => {
    expect(buildActivityDueDispatch(TENANT, notice, AT.toISOString()).correlationId).toBe(
      "due_today:rec_abc:2026-12-13",
    );
  });

  it("refuses an owner that is not a user id, rather than addressing nobody", () => {
    expect(() =>
      buildActivityDueDispatch(TENANT, { ...notice, ownerUserId: "emp_1" }, AT.toISOString()),
    ).toThrow();
  });

  it("reads back as a sentence linking to the activity, for both stages", () => {
    for (const stage of ACTIVITY_DUE_STAGES) {
      const d = buildActivityDueDispatch(TENANT, { ...notice, stage }, AT.toISOString());
      const content = automationNoticeContent(d.templateId, d.correlationId, () => null);
      expect(content?.href).toBe("/e/activities/rec_abc");
      expect(content?.title).toBe(stage === "overdue" ? "Activity overdue" : "Activity due today");
    }
    expect(
      automationNoticeContent(
        AUTOMATION_NOTICE_TEMPLATES.activityDue,
        "due_today:rec:abc:x",
        () => null,
      ),
    ).toBeNull();
  });
});
