import { NotificationDispatchSchema } from "@crossengin/notifications";
import { describe, expect, it } from "vitest";

import {
  buildApplicationReceivedDispatches,
  DISPATCH_CORRELATION_ID_MAX,
  formatCareersFollowUp,
  RECRUITING_NOTICE_ROLES,
  RECRUITING_NOTICE_TEMPLATES,
  recruitingNoticeContent,
} from "./recruiting-notices.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const NOW = "2026-12-21T10:00:00.000Z";

describe("the new-application notice (ADR-0570)", () => {
  it("is one in-app notice per notified role, keyed so a second recording is a no-op", () => {
    const [d, ...rest] = buildApplicationReceivedDispatches(
      TENANT,
      { applicationId: "rec_a1", openingId: "rec_o1", openingTitle: "Warehouse supervisor" },
      NOW,
    );
    expect(rest).toEqual([]);
    expect(d).toMatchObject({
      templateId: RECRUITING_NOTICE_TEMPLATES.applicationReceived,
      channel: "in_app",
      audienceJson: { kind: "role_in_tenant", tenantId: TENANT, roleSlug: "recruiter" },
      idempotencyKey: "recruiting.application_received:recruiter:rec_a1",
      requestedBy: null,
    });
    expect(d?.id).toMatch(/^disp_[0-9a-f]{32}$/);
    const again = buildApplicationReceivedDispatches(
      TENANT,
      { applicationId: "rec_a1", openingId: "rec_o1", openingTitle: "Warehouse supervisor" },
      NOW,
    );
    expect(again[0]?.id).toBe(d?.id);
    expect(RECRUITING_NOTICE_ROLES).toEqual(["recruiter"]);
  });

  it("reads back as a sentence naming the opening and linking to the application", () => {
    const [d] = buildApplicationReceivedDispatches(
      TENANT,
      { applicationId: "rec_a1", openingId: "rec_o1", openingTitle: "Chef: pastry & bakery" },
      NOW,
    );
    expect(recruitingNoticeContent(d!.templateId, d!.correlationId)).toEqual({
      title: "New application: Chef: pastry & bakery",
      detail: expect.stringContaining("careers page") as unknown as string,
      href: "/recruiting/applications/rec_a1",
    });
  });

  it("carries an Arabic title intact, caps a long one, and reads an untitled opening", () => {
    const [ar] = buildApplicationReceivedDispatches(
      TENANT,
      { applicationId: "rec_a1", openingId: "rec_o1", openingTitle: "مشرف مستودع" },
      NOW,
    );
    expect(recruitingNoticeContent(ar!.templateId, ar!.correlationId)?.title).toBe(
      "New application: مشرف مستودع",
    );
    const [long] = buildApplicationReceivedDispatches(
      TENANT,
      { applicationId: "rec_a1", openingId: "rec_o1", openingTitle: "x".repeat(500) },
      NOW,
    );
    const longTitle = recruitingNoticeContent(long!.templateId, long!.correlationId)?.title ?? "";
    expect(longTitle).toMatch(/^New application: x{60,120}$/);
    const [none] = buildApplicationReceivedDispatches(
      TENANT,
      { applicationId: "rec_a1", openingId: "rec_o1", openingTitle: null },
      NOW,
    );
    expect(recruitingNoticeContent(none!.templateId, none!.correlationId)?.title).toBe(
      "New application through the careers page",
    );
  });

  it("answers null for another template or an id that does not parse", () => {
    expect(recruitingNoticeContent("chat.mention", "rec_a1:rec_o1:")).toBeNull();
    expect(
      recruitingNoticeContent(RECRUITING_NOTICE_TEMPLATES.applicationReceived, null),
    ).toBeNull();
    expect(
      recruitingNoticeContent(RECRUITING_NOTICE_TEMPLATES.applicationReceived, "rec_a1:rec_o1"),
    ).toBeNull();
    expect(
      recruitingNoticeContent(RECRUITING_NOTICE_TEMPLATES.applicationReceived, "rec a1:rec_o1:"),
    ).toBeNull();
    expect(
      recruitingNoticeContent(RECRUITING_NOTICE_TEMPLATES.applicationReceived, "rec_a1:rec_o1:!!"),
    ).toBeNull();
  });

  it("keeps the correlation id within what the ledger's reader parses, cutting a title by whole characters", () => {
    // The row is read back through NotificationDispatchSchema; a longer id would be stored and then
    // unreadable to the drain and the inbox. Pinned against the schema, not the restated constant.
    const cases: readonly [string, string, string][] = [
      ["rec_mxxmbdxf0004", "rec_mxxmbbgn0001", "ب".repeat(500)],
      ["rec_mxxmbdxf0004", "rec_mxxmbbgn0001", "😀".repeat(200)],
      ["a".repeat(60), "o".repeat(60), "Night shift supervisor"],
    ];
    for (const [applicationId, openingId, openingTitle] of cases) {
      const [d] = buildApplicationReceivedDispatches(
        TENANT,
        { applicationId, openingId, openingTitle },
        NOW,
      );
      expect(d!.correlationId!.length).toBeLessThanOrEqual(DISPATCH_CORRELATION_ID_MAX);
      expect(NotificationDispatchSchema.safeParse(d).success).toBe(true);
      expect(
        NotificationDispatchSchema.safeParse({
          ...d,
          correlationId: "x".repeat(DISPATCH_CORRELATION_ID_MAX + 1),
        }).success,
      ).toBe(false);
      const title = recruitingNoticeContent(d!.templateId, d!.correlationId)?.title ?? "";
      // Never a half character: an emoji or Arabic letter is kept whole or dropped.
      expect(title).not.toContain("\uFFFD");
    }
    const [arabic] = buildApplicationReceivedDispatches(
      TENANT,
      { applicationId: "rec_a1", openingId: "rec_o1", openingTitle: "ب".repeat(500) },
      NOW,
    );
    expect(recruitingNoticeContent(arabic!.templateId, arabic!.correlationId)?.title).toMatch(
      /^New application: ب+$/,
    );
    expect(() =>
      buildApplicationReceivedDispatches(
        TENANT,
        { applicationId: "a".repeat(64), openingId: "o".repeat(64), openingTitle: null },
        NOW,
      ),
    ).toThrow(/too long/);
  });

  it("refuses ids that are not record ids", () => {
    expect(() =>
      buildApplicationReceivedDispatches(
        TENANT,
        { applicationId: "a:b", openingId: "rec_o1", openingTitle: null },
        NOW,
      ),
    ).toThrow();
  });
});

describe("formatCareersFollowUp", () => {
  const base = {
    noticeStore: true,
    drained: true,
    inboxRoles: ["recruiter"],
    withdrawalLinks: true,
    perCompany: 20,
    ceiling: 60,
    applicantEmails: "mounted" as const,
    consoleUrl: true,
  };
  it("says each half either way", () => {
    expect(formatCareersFollowUp(base).map((l) => l.level)).toEqual([
      "info",
      "info",
      "info",
      "info",
    ]);
    const warned = formatCareersFollowUp({
      ...base,
      inboxRoles: ["erp_admin"],
      withdrawalLinks: false,
    });
    expect(warned.map((l) => l.level)).toEqual(["warn", "warn", "info", "info"]);
    expect(warned[0]?.line).toContain("add a --read-state-role");
    expect(formatCareersFollowUp({ ...base, drained: false })[0]?.line).toContain(
      "--notification-drain-ms",
    );
    expect(formatCareersFollowUp({ ...base, noticeStore: false })[0]?.level).toBe("warn");
  });

  it("says whether applicants can be emailed, and why not (ADR-0571)", () => {
    const line = (s: typeof base | Record<string, unknown>) =>
      formatCareersFollowUp(s as typeof base)[2]?.line ?? "";
    expect(line(base)).toContain("recruiting.applicantEmails (off unless it does)");
    expect(line(base)).toContain("carry the signed consent-withdrawal link");
    expect(line({ ...base, consoleUrl: false })).toContain("no --console-url");
    expect(line({ ...base, applicantEmails: "no_email_sender" })).toContain("never emailed");
    expect(line({ ...base, applicantEmails: "no_drain" })).toContain("--notification-drain-ms");
  });
});
