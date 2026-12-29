import type { NotificationDispatch } from "@crossengin/notifications";
import { describe, expect, it } from "vitest";

import {
  AUTOMATION_NOTICE_TEMPLATES,
  buildActivityDueDispatch,
  buildPayslipReadyDispatch,
  buildDeviceTokenMovedDispatch,
  buildErasureReviewDispatches,
  buildBillingBandDispatch,
  buildEinvoiceRejectionDispatch,
  buildJobFailureDispatch,
  buildLotBalanceDriftDispatches,
  buildPackTenancyLapsedDispatch,
  buildPackReminderDispatches,
  buildBankFeedDispatches,
  buildPaymentDisputeDispatches,
  buildPayrollLinkStaleDispatch,
  buildDeclaredReportReadyDispatch,
  buildPvDeadlineDispatches,
  buildReportDeliveredDispatch,
  buildReportRunRefusedDispatch,
  buildSubjectAccessDeadlineDispatch,
  buildUnusualEntriesDispatch,
} from "./automation-notices.js";
import {
  SUBJECT_ACCESS_NOTICE_TEMPLATES,
  buildExtensionNoticeDispatch,
} from "./subject-access-notices.js";
import {
  BUILTIN_NOTICE_KINDS,
  BUILTIN_NOTICE_LANGUAGES,
  BUILTIN_NOTICE_TEMPLATE_IDS,
  NO_SENDER_IDENTITY,
  builtinFirst,
  builtinNoticeContent,
  composeNoticeEmail,
  composeNoticeSms,
  consoleLink,
  escapeHtml,
  isBuiltinNoticeTemplate,
  noticeLanguageOf,
  recipientLanguage,
  senderIdentityFrom,
  unsubscribeHeaders,
  type BuiltinNoticeLanguage,
} from "./builtin-notice-content.js";
import type { DispatchInput } from "./notification-store.js";
import {
  DESIGN_NOTIFICATION_TEMPLATES,
  buildDesignDecisionDispatch,
} from "./design-notifications.js";
import {
  RECRUITING_NOTICE_TEMPLATES,
  buildApplicationReceivedDispatches,
} from "./recruiting-notices.js";
import {
  APPLICANT_NOTICE_TEMPLATES,
  acknowledgementCorrelation,
  applicantNoticeKey,
  buildApplicantDispatch,
  decisionCorrelation,
  interviewCorrelation,
} from "./applicant-notices.js";
import { CHAT_MENTION_TEMPLATE, buildMentionDispatch } from "./team-chat-model.js";

const REPORT = "33333333-3333-4333-8333-333333333333";
const DELIVERY = "44444444-4444-4444-8444-444444444444";
const TENANT = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const CHANNEL = "44444444-4444-4444-8444-444444444444";
const MESSAGE = "55555555-5555-4555-8555-555555555555";
const NOW = "2026-12-21T09:00:00.000Z";
const CONSOLE = "https://cloud.example.test";

/** One real dispatch per built-in kind, from the producers' own builders. */
function samples(): Record<string, DispatchInput> {
  return {
    [DESIGN_NOTIFICATION_TEMPLATES.approved]: buildDesignDecisionDispatch({
      tenantId: TENANT,
      proposalId: "prop_1",
      proposalName: "Workshop",
      decision: "approved",
      reviewedBy: null,
      notes: null,
      decidedAt: NOW,
    }),
    [DESIGN_NOTIFICATION_TEMPLATES.rejected]: buildDesignDecisionDispatch({
      tenantId: TENANT,
      proposalId: "prop_2",
      proposalName: "Workshop",
      decision: "rejected",
      reviewedBy: null,
      notes: "secret note the email must not carry",
      decidedAt: NOW,
    }),
    [CHAT_MENTION_TEMPLATE]: buildMentionDispatch({
      tenantId: TENANT,
      channelId: CHANNEL,
      channelKind: "direct",
      messageId: MESSAGE,
      mentionedUserId: USER,
      now: NOW,
    }),
    [AUTOMATION_NOTICE_TEMPLATES.jobFailed]: buildJobFailureDispatch(
      TENANT,
      {
        runId: RUN,
        jobId: "erp-core-sales-order-invoice",
        status: "failed",
        code: "payment_terms_unconfigured",
        completedAt: NOW,
      },
      NOW,
    ),
    [AUTOMATION_NOTICE_TEMPLATES.unusualEntries]: buildUnusualEntriesDispatch(
      TENANT,
      USER,
      {
        findings: [
          {
            detector: "duplicate_bills",
            summary: "s",
            records: [{ entity: "Bill", id: "bill_1" }],
            facts: [],
          },
        ] as unknown as Parameters<typeof buildUnusualEntriesDispatch>[2]["findings"],
      },
      NOW,
    ),
    [AUTOMATION_NOTICE_TEMPLATES.billingBand]: buildBillingBandDispatch(
      TENANT,
      {
        event: "moved_up",
        module: "erp_core",
        itemId: "si_1",
        fromBand: "u10",
        toBand: "u25",
        users: 12,
      },
      NOW,
    ),
    [AUTOMATION_NOTICE_TEMPLATES.einvoiceRejected]: buildEinvoiceRejectionDispatch(
      TENANT,
      { documentId: `edoc_${"a".repeat(32)}`, sourceId: "inv_1" },
      NOW,
    ),
    [AUTOMATION_NOTICE_TEMPLATES.pvDeadline]: buildPvDeadlineDispatches(
      TENANT,
      {
        stage: "overdue",
        subject: "submission",
        subjectId: "sub_1",
        caseId: "case_1",
        dueOn: "2026-12-20",
      },
      NOW,
    )[0] as DispatchInput,
    [AUTOMATION_NOTICE_TEMPLATES.lotBalanceDrift]: buildLotBalanceDriftDispatches(
      TENANT,
      [
        {
          lotId: "lot_1",
          warehouseId: "wh_1",
          stored: null,
          derived: { onHand: "1", allocated: "0" },
        },
      ],
      NOW,
    )[0] as DispatchInput,
    [AUTOMATION_NOTICE_TEMPLATES.packReminder]: buildPackReminderDispatches(
      TENANT,
      "government_case_sla",
      [{ id: "case_1", stage: "overdue" }],
      NOW,
    )[0] as DispatchInput,
    [AUTOMATION_NOTICE_TEMPLATES.bankFeed]: buildBankFeedDispatches(
      TENANT,
      {
        provider: "truelayer",
        event: "consent_ended",
        connectionId: "bfc_0123456789abcdef0123456789abcdef",
        discriminator: NOW,
      },
      ["erp_admin"],
      NOW,
    )[0] as DispatchInput,
    [AUTOMATION_NOTICE_TEMPLATES.activityDue]: buildActivityDueDispatch(
      TENANT,
      {
        stage: "overdue",
        activityId: "act_1",
        dueAt: "2026-12-20T10:00:00.000Z",
        ownerUserId: USER,
      },
      NOW,
    ),
    [AUTOMATION_NOTICE_TEMPLATES.reportDelivered]: buildReportDeliveredDispatch(
      TENANT,
      { reportId: REPORT, deliveryId: DELIVERY, recipientId: USER, state: "delivered" },
      NOW,
    ),
    [AUTOMATION_NOTICE_TEMPLATES.declaredReportReady]: buildDeclaredReportReadyDispatch(
      TENANT,
      {
        reportId: "monthly_sales",
        slot: new Date("2026-12-21T06:00:00.000Z"),
        recipientId: USER,
        deliveryId: DELIVERY,
        kind: "rows",
        rowsTotal: 42,
      },
      NOW,
    ),
    [AUTOMATION_NOTICE_TEMPLATES.reportRunRefused]: buildReportRunRefusedDispatch(
      TENANT,
      { reportId: REPORT, runId: DELIVERY, ownerId: USER, code: "report_owner_not_member" },
      NOW,
    ),
    [AUTOMATION_NOTICE_TEMPLATES.packTenancyLapsed]: buildPackTenancyLapsedDispatch(
      { tenantId: TENANT, roleSlug: "platform_admin" },
      {
        affectedTenantId: "00000000-0000-4000-8000-0000000000aa",
        installationId: "inst_1",
        packId: "acme.dedicated-pack",
        version: "1.0.0",
        installedAt: NOW,
        standing: "disproven",
      },
      NOW,
    ),
    [AUTOMATION_NOTICE_TEMPLATES.payslipReady]: buildPayslipReadyDispatch(
      TENANT,
      { payslipId: "slip_1", payDate: "2026-12-28", userId: USER },
      NOW,
    ),
    [AUTOMATION_NOTICE_TEMPLATES.deviceTokenMoved]: buildDeviceTokenMovedDispatch(
      TENANT,
      {
        deviceId: "00000000-0000-4000-8000-00000000d00a",
        provider: "fcm",
        tokenEnding: "ab:c-_",
        previousUserId: USER,
      },
      NOW,
    ),
    [AUTOMATION_NOTICE_TEMPLATES.erasureReview]: buildErasureReviewDispatches(
      TENANT,
      [{ scheduleId: "11111111-1111-4111-8111-111111111111", dueAt: "2026-12-20T00:00:00.000Z" }],
      NOW,
    )[0] as DispatchInput,
    [AUTOMATION_NOTICE_TEMPLATES.paymentDispute]: buildPaymentDisputeDispatches(
      TENANT,
      { provider: "stripe", stage: "opened", disputeRef: "dp_1AbC", invoiceId: "inv_1" },
      NOW,
    )[0] as DispatchInput,
    [AUTOMATION_NOTICE_TEMPLATES.payrollLinkStale]: buildPayrollLinkStaleDispatch(
      TENANT,
      "33333333-3333-4333-8333-333333333333",
      {
        profileId: "rec_prof1",
        userId: "22222222-2222-4222-8222-222222222222",
        standing: "membership_inactive",
        profileUpdatedAt: "2026-12-01T00:00:00.000Z",
        employeeUpdatedAt: null,
      },
      NOW,
    ),
    [RECRUITING_NOTICE_TEMPLATES.applicationReceived]: buildApplicationReceivedDispatches(
      TENANT,
      { applicationId: "app_1", openingId: "open_1", openingTitle: "Warehouse supervisor" },
      NOW,
    )[0] as DispatchInput,
    [APPLICANT_NOTICE_TEMPLATES.acknowledgement]: applicantSample(
      APPLICANT_NOTICE_TEMPLATES.acknowledgement,
      acknowledgementCorrelation({ applicationId: "app_1", openingTitle: "Warehouse supervisor" }),
    ),
    [APPLICANT_NOTICE_TEMPLATES.interview]: applicantSample(
      APPLICANT_NOTICE_TEMPLATES.interview,
      interviewCorrelation({
        interviewId: "int_1",
        stage: "invited",
        mode: "video",
        at: "2026-12-24T10:00:00.000Z",
        openingTitle: null,
      }),
    ),
    [APPLICANT_NOTICE_TEMPLATES.decision]: applicantSample(
      APPLICANT_NOTICE_TEMPLATES.decision,
      decisionCorrelation({
        applicationId: "app_1",
        decision: "pooled",
        keptUntil: "2027-12-21",
        openingTitle: "Driver",
      }),
    ),
    [AUTOMATION_NOTICE_TEMPLATES.subjectAccessDeadline]: buildSubjectAccessDeadlineDispatch(
      TENANT,
      {
        stage: "approaching",
        requestId: "sar_test00000001",
        deadlineAt: "2027-01-20T19:59:59.999Z",
        deadlineTimeZone: "Asia/Dubai",
        userId: USER,
      },
      NOW,
    ),
    [SUBJECT_ACCESS_NOTICE_TEMPLATES.extensionNotice]: buildExtensionNoticeDispatch({
      tenantId: TENANT,
      requestId: "sar_test00000001",
      locale: "en",
      queuedAt: NOW,
    }),
  };
}

function applicantSample(
  templateId: (typeof APPLICANT_NOTICE_TEMPLATES)[keyof typeof APPLICANT_NOTICE_TEMPLATES],
  correlationId: string,
  locale = "en",
): DispatchInput {
  return buildApplicantDispatch({
    tenantId: TENANT,
    candidateId: "cand_1",
    templateId,
    correlationId,
    idempotencyKey: applicantNoticeKey(templateId, "x", correlationId.slice(0, 8)),
    locale,
    now: NOW,
  });
}

function asDispatch(
  input: DispatchInput,
  overrides: Partial<NotificationDispatch> = {},
): NotificationDispatch {
  return { ...(input as unknown as NotificationDispatch), ...overrides };
}

const ctx = {
  jobName: (id: string): string | null =>
    id === "erp-core-sales-order-invoice" ? "Invoice fulfilled orders" : null,
  companyName: "Acme Trading",
  timeZone: "Asia/Dubai",
  extension: {
    deadlineExtensionReason: "the records span three systems",
    deadlineAt: "2027-03-20T19:59:59.999Z",
    deadlineTimeZone: "Asia/Dubai",
    submittedAt: "2026-12-20T21:00:00.000Z",
  },
};

describe("the built-in notice kinds", () => {
  it("covers every template a producer in this binary writes, with a real sample for each", () => {
    expect(Object.keys(samples()).sort()).toEqual([...BUILTIN_NOTICE_TEMPLATE_IDS].sort());
    expect(Object.keys(BUILTIN_NOTICE_KINDS).sort()).toEqual(
      [...BUILTIN_NOTICE_TEMPLATE_IDS].sort(),
    );
    // The spelled-out design ids agree with the producer's constants.
    expect(isBuiltinNoticeTemplate(DESIGN_NOTIFICATION_TEMPLATES.approved)).toBe(true);
    expect(isBuiltinNoticeTemplate(DESIGN_NOTIFICATION_TEMPLATES.rejected)).toBe(true);
    expect(isBuiltinNoticeTemplate("tenant.authored")).toBe(false);
  });

  it("reads every sample in every language, with a title, a detail and a console path", () => {
    for (const [templateId, d] of Object.entries(samples())) {
      if (!isBuiltinNoticeTemplate(templateId)) throw new Error(templateId);
      for (const language of BUILTIN_NOTICE_LANGUAGES) {
        const text = BUILTIN_NOTICE_KINDS[templateId].read(d.correlationId, language, ctx);
        expect(text, `${templateId} ${language}`).not.toBeNull();
        expect(text?.title.length).toBeGreaterThan(0);
        expect(text?.detail.length).toBeGreaterThan(0);
        if (text?.href !== null) expect(text?.href.startsWith("/")).toBe(true);
        if (language === "ar") expect(/[\u0600-\u06ff]/.test(text?.title ?? "")).toBe(true);
      }
    }
  });

  it("answers null for a correlation id it cannot read, in both languages", () => {
    for (const id of BUILTIN_NOTICE_TEMPLATE_IDS) {
      for (const language of BUILTIN_NOTICE_LANGUAGES) {
        expect(
          BUILTIN_NOTICE_KINDS[id].read(id.startsWith("design") ? null : "garbage", language, ctx),
        ).toBeNull();
      }
    }
  });

  it("copies every member kind to email and only the time-critical ones to sms", () => {
    const sms = BUILTIN_NOTICE_TEMPLATE_IDS.filter(
      (id) => BUILTIN_NOTICE_KINDS[id].copies.sms,
    ).sort();
    expect(sms).toEqual(
      [AUTOMATION_NOTICE_TEMPLATES.einvoiceRejected, AUTOMATION_NOTICE_TEMPLATES.pvDeadline].sort(),
    );
    const members = BUILTIN_NOTICE_TEMPLATE_IDS.filter(
      (id) => BUILTIN_NOTICE_KINDS[id].reader.kind === "member",
    );
    // No exception since ADR-0641: a device-moved notice is written in the registration's own
    // transaction, and its email copy is planned before that transaction opens.
    expect(members.filter((id) => !BUILTIN_NOTICE_KINDS[id].copies.email)).toEqual([]);
  });

  it("tells the previous holder of a phone in both languages, with the token ending and no other person (ADR-0633)", () => {
    const d = samples()[AUTOMATION_NOTICE_TEMPLATES.deviceTokenMoved] as DispatchInput;
    expect(d.category).toBe("security_alert");
    expect(d.audienceJson).toEqual({ kind: "specific_user", userId: USER });
    const kind = BUILTIN_NOTICE_KINDS[AUTOMATION_NOTICE_TEMPLATES.deviceTokenMoved];
    const en = kind.read(d.correlationId, "en", ctx);
    const ar = kind.read(d.correlationId, "ar", ctx);
    expect(en?.detail).toContain("ab:c-_");
    expect(en?.detail).toContain("Firebase (FCM)");
    expect(en?.href).toBe("/account");
    expect(ar?.detail).toContain("ab:c-_");
    expect(ar?.title).toMatch(/[\u0600-\u06FF]/);
    expect(kind.read("fcm:zz", "en", ctx)).toBeNull();
    expect(kind.read("sms:6162", "en", ctx)).toBeNull();
  });

  it("writes an applicant's kinds straight to them and copies none: an applicant has no inbox", () => {
    const applicant = BUILTIN_NOTICE_TEMPLATE_IDS.filter(
      (id) => BUILTIN_NOTICE_KINDS[id].reader.kind === "applicant",
    ).sort();
    expect(applicant).toEqual(Object.values(APPLICANT_NOTICE_TEMPLATES).sort());
    for (const id of applicant) {
      expect(BUILTIN_NOTICE_KINDS[id].copies).toEqual({
        email: false,
        sms: false,
        push_mobile: false,
      });
      expect(BUILTIN_NOTICE_KINDS[id].producer).toBe("careers_applicant");
    }
  });

  it("says no more than the in-app notice: no reviewer notes, no proposal name", () => {
    const d = samples()[DESIGN_NOTIFICATION_TEMPLATES.rejected] as DispatchInput;
    const text = BUILTIN_NOTICE_KINDS["design_review.rejected"].read(d.correlationId, "en", ctx);
    expect(JSON.stringify(text)).not.toContain("secret note");
    expect(JSON.stringify(text)).not.toContain("Workshop");
  });
});

describe("noticeLanguageOf", () => {
  it("reads the primary subtag, and nothing it has no notices in", () => {
    expect(noticeLanguageOf("ar-AE")).toBe("ar");
    expect(noticeLanguageOf("ar")).toBe("ar");
    expect(noticeLanguageOf("en-US")).toBe("en");
    expect(noticeLanguageOf("fr-FR")).toBeNull();
    expect(noticeLanguageOf(null)).toBeNull();
  });
});

describe("composing", () => {
  const text = {
    title: "Title <b>&",
    detail: 'Detail "quoted" <script>',
    href: "/e/invoices/inv_1",
  };
  const sender = { fromName: "Acme <Trading>", replyTo: null };

  it("escapes every value in the HTML body and leaves the plain body raw", () => {
    const email = composeNoticeEmail({
      text,
      language: "en",
      category: "system_notice",
      consoleUrl: CONSOLE,
      sender,
    });
    expect(email.subject).toBe("Title <b>&");
    expect(email.body).toContain('Detail "quoted" <script>');
    expect(email.htmlBody).not.toContain("<script>");
    expect(email.htmlBody).toContain("&lt;script&gt;");
    expect(email.htmlBody).toContain("Acme &lt;Trading&gt;");
    expect(email.htmlBody).toContain('href="https://cloud.example.test/e/invoices/inv_1"');
    expect(email.body).toContain("https://cloud.example.test/account/notifications");
    expect(email.headers).toEqual([
      { name: "List-Unsubscribe", value: "<https://cloud.example.test/account/notifications>" },
    ]);
    expect(email.sender).toEqual(sender);
  });

  it("offers no way out of a category nobody may opt out of", () => {
    const email = composeNoticeEmail({
      text,
      language: "en",
      category: "transactional",
      consoleUrl: CONSOLE,
      sender,
    });
    expect(email.headers).toBeUndefined();
    expect(email.body).not.toContain("/account/notifications");
    expect(email.body).toContain("always sent");
  });

  it("leaves links out, rather than broken, with no console URL", () => {
    const email = composeNoticeEmail({
      text,
      language: "en",
      category: "system_notice",
      consoleUrl: null,
      sender: NO_SENDER_IDENTITY,
    });
    expect(email.body).not.toMatch(/https?:/);
    expect(email.htmlBody).not.toContain("href=");
    expect(email.headers).toBeUndefined();
    expect(email.body).toContain("Open the console to read it.");
    expect(
      composeNoticeSms({
        text,
        language: "en",
        category: "system_notice",
        consoleUrl: null,
        sender: NO_SENDER_IDENTITY,
      }).body,
    ).toBe("Title <b>&");
  });

  it("writes an Arabic email right to left", () => {
    const email = composeNoticeEmail({
      text,
      language: "ar",
      category: "system_notice",
      consoleUrl: CONSOLE,
      sender,
    });
    expect(email.htmlBody).toContain('lang="ar" dir="rtl"');
    expect(email.body).toContain("افتحه في وحدة التحكم");
  });

  it("keeps a text message to the company, the title and one link", () => {
    expect(
      composeNoticeSms({
        text,
        language: "en",
        category: "system_notice",
        consoleUrl: CONSOLE,
        sender,
      }).body,
    ).toBe("Acme <Trading>: Title <b>& https://cloud.example.test/e/invoices/inv_1");
  });

  it("refuses a link that is not a console path", () => {
    expect(consoleLink(CONSOLE, "//evil.test/x")).toBeNull();
    expect(consoleLink(CONSOLE, "https://evil.test")).toBeNull();
    expect(consoleLink(`${CONSOLE}/`, "/x")).toBe(`${CONSOLE}/x`);
    expect(escapeHtml(`'"<>&`)).toBe("&#39;&quot;&lt;&gt;&amp;");
  });
});

describe("builtinNoticeContent", () => {
  const source = builtinNoticeContent({
    consoleUrl: CONSOLE,
    jobName: ctx.jobName,
    senderIdentity: async () => ({ fromName: "Acme Trading", replyTo: "ops@acme.test" }),
  });

  it("renders a job failure email from the dispatch fields, with the remedy the inbox shows", async () => {
    const d = asDispatch(samples()[AUTOMATION_NOTICE_TEMPLATES.jobFailed] as DispatchInput, {
      channel: "email",
    });
    const r = await source(d);
    expect(r?.kind).toBe("rendered");
    if (r?.kind !== "rendered") return;
    expect(r.content.subject).toBe("Background job failed: Invoice fulfilled orders");
    expect(r.content.body).toContain("no default payment terms are set");
    expect(r.content.body).toContain(`${CONSOLE}/admin/settings`);
    expect(r.content.sender).toEqual({ fromName: "Acme Trading", replyTo: "ops@acme.test" });
  });

  it("renders in the dispatch's locale", async () => {
    const d = asDispatch(samples()[CHAT_MENTION_TEMPLATE] as DispatchInput, {
      channel: "sms",
      locale: "ar",
    });
    const r = await source(d);
    expect(r?.kind === "rendered" ? r.content.body : "").toContain("ورد ذكرك في رسالة مباشرة");
  });

  it("falls through for a template it does not know, and declines a channel it does not render", async () => {
    const tenant = asDispatch(samples()[CHAT_MENTION_TEMPLATE] as DispatchInput, {
      templateId: "tenant.welcome",
      channel: "email",
    });
    expect(await source(tenant)).toBeNull();
    const voice = asDispatch(samples()[CHAT_MENTION_TEMPLATE] as DispatchInput, {
      channel: "voice_call",
    });
    expect(await source(voice)).toEqual({
      kind: "not_rendered",
      reason: "channel_not_rendered_here",
    });
    // A push copy renders as the fixed notice (ADR-0579), never the mention's own text.
    const push = asDispatch(samples()[CHAT_MENTION_TEMPLATE] as DispatchInput, {
      channel: "push_mobile",
    });
    const pushed = await source(push);
    expect(pushed?.kind).toBe("rendered");
    expect(pushed?.kind === "rendered" ? pushed.content.body : "").toBe(
      "You have a new notification in CrossEngin.",
    );
    expect(pushed?.kind === "rendered" ? pushed.content.push?.openPath : null).toMatch(/^\/chat/);
    const combined = builtinFirst(source, async () => ({
      kind: "not_rendered",
      reason: "no_approved_template",
    }));
    expect(await combined(tenant)).toEqual({
      kind: "not_rendered",
      reason: "no_approved_template",
    });
  });

  it("sends under the sender's own name when the identity lookup fails", async () => {
    const failing = builtinNoticeContent({
      consoleUrl: CONSOLE,
      jobName: ctx.jobName,
      senderIdentity: async () => {
        throw new Error("settings down");
      },
    });
    const d = asDispatch(samples()[CHAT_MENTION_TEMPLATE] as DispatchInput, { channel: "email" });
    const r = await failing(d);
    expect(r?.kind === "rendered" ? r.content.sender : undefined).toEqual(NO_SENDER_IDENTITY);
  });
});

describe("per recipient (ADR-0572)", () => {
  const links: Array<{ userId: string; category: string }> = [];
  const source = builtinNoticeContent({
    consoleUrl: CONSOLE,
    jobName: ctx.jobName,
    unsubscribeLink: (t) => {
      links.push({ userId: t.userId, category: t.category });
      return `${CONSOLE}/api/unsubscribe?t=1.token-for-${t.userId}`;
    },
  });

  it("writes in the recipient's own language before the dispatch's", async () => {
    const d = asDispatch(samples()[CHAT_MENTION_TEMPLATE] as DispatchInput, {
      channel: "sms",
      locale: "en",
    });
    const ar = await source(d, { userId: USER, locale: "ar" });
    expect(ar?.kind === "rendered" ? ar.content.body : "").toContain("ورد ذكرك في رسالة مباشرة");
    const none = await source(d, { userId: USER, locale: null });
    expect(none?.kind === "rendered" ? none.content.body : "").not.toMatch(/[\u0600-\u06FF]/);
    expect(recipientLanguage({ userId: USER, locale: "fr" }, "ar")).toBe("ar");
    expect(recipientLanguage(undefined, "xx")).toBe("en");
  });

  it("carries the recipient's own RFC 8058 one-click link, and the settings page only in the body", async () => {
    const d = asDispatch(samples()[CHAT_MENTION_TEMPLATE] as DispatchInput, { channel: "email" });
    const r = await source(d, { userId: USER, locale: null });
    if (r?.kind !== "rendered") throw new Error("not rendered");
    expect(r.content.headers).toEqual([
      { name: "List-Unsubscribe", value: `<${CONSOLE}/api/unsubscribe?t=1.token-for-${USER}>` },
      { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
    ]);
    expect(r.content.body).toContain(`${CONSOLE}/account/notifications`);
    expect(links.at(-1)).toEqual({ userId: USER, category: d.category });
  });

  it("keeps the settings-page header for a recipient who is not a person, and makes no link for a text", async () => {
    const before = links.length;
    const d = asDispatch(samples()[CHAT_MENTION_TEMPLATE] as DispatchInput, { channel: "email" });
    const r = await source(d, { userId: null, locale: null });
    expect(r?.kind === "rendered" ? r.content.headers : undefined).toEqual([
      { name: "List-Unsubscribe", value: `<${CONSOLE}/account/notifications>` },
    ]);
    await source(
      asDispatch(samples()[CHAT_MENTION_TEMPLATE] as DispatchInput, { channel: "sms" }),
      { userId: USER, locale: null },
    );
    expect(links.length).toBe(before);
  });

  it("names only an https link in the header, never a plain-http one", () => {
    expect(
      unsubscribeHeaders("http://insecure.test/x", `${CONSOLE}/account/notifications`),
    ).toEqual({
      headers: [{ name: "List-Unsubscribe", value: `<${CONSOLE}/account/notifications>` }],
    });
    expect(unsubscribeHeaders(null, null)).toEqual({});
  });
});

describe("senderIdentityFrom", () => {
  it("prefers the configured name, then the company profile, then the tenant's name", () => {
    expect(
      senderIdentityFrom({ emailFromName: " Ops ", companyName: "Acme", tenantName: "acme" }),
    ).toEqual({
      fromName: "Ops",
      replyTo: null,
    });
    expect(
      senderIdentityFrom({ companyName: "Acme", tenantName: "acme", emailReplyTo: "r@a.test" }),
    ).toEqual({
      fromName: "Acme",
      replyTo: "r@a.test",
    });
    expect(senderIdentityFrom({ companyName: "  ", tenantName: "acme" }).fromName).toBe("acme");
    expect(senderIdentityFrom({}).fromName).toBeNull();
  });
});

describe("type", () => {
  it("names two languages", () => {
    const l: BuiltinNoticeLanguage[] = ["en", "ar"];
    expect(l).toEqual([...BUILTIN_NOTICE_LANGUAGES]);
  });
});

describe("a data subject's extension notice (ADR-0600)", () => {
  const sample = (): NotificationDispatch =>
    asDispatch(samples()[SUBJECT_ACCESS_NOTICE_TEMPLATES.extensionNotice] as DispatchInput);
  const facts = ctx.extension;

  it("tells the requester the reason and the new deadline, on the controller's calendar, with no console link", async () => {
    const source = builtinNoticeContent({
      consoleUrl: CONSOLE,
      jobName: ctx.jobName,
      senderIdentity: async () => ({ fromName: "Acme Trading", replyTo: "privacy@acme.test" }),
      requester: { extensionFacts: async () => facts },
    });
    const r = await source(sample());
    expect(r?.kind).toBe("rendered");
    if (r?.kind !== "rendered") return;
    expect(r.content.body).toContain("the records span three systems");
    // Received at 21:00 UTC on 20 December is the 21st in Dubai.
    expect(r.content.body).toContain("21 December 2026");
    expect(r.content.body).toContain("20 March 2027");
    expect(r.content.body).toContain("sar_test00000001");
    expect(r.content.body).not.toContain(CONSOLE);
    expect(r.content.headers).toBeUndefined();
  });

  it("sends nothing when the request no longer carries an extension or its facts cannot be read", async () => {
    for (const read of [async () => null, async () => Promise.reject(new Error("down"))]) {
      const source = builtinNoticeContent({
        consoleUrl: CONSOLE,
        jobName: ctx.jobName,
        senderIdentity: async () => NO_SENDER_IDENTITY,
        requester: { extensionFacts: read },
      });
      const r = await source(sample());
      expect(r?.kind).not.toBe("rendered");
    }
  });
});

describe("an applicant's email (ADR-0571)", () => {
  const LINK = "https://cloud.example.test/careers/acme/withdraw/cand_1?t=signed";
  const withdrawalCalls: string[] = [];
  const source = builtinNoticeContent({
    consoleUrl: CONSOLE,
    jobName: ctx.jobName,
    senderIdentity: async () => ({ fromName: "Acme Trading", replyTo: "hr@acme.test" }),
    applicant: {
      withdrawalLink: async (tenantId, candidateId) => {
        withdrawalCalls.push(`${tenantId}:${candidateId}`);
        return LINK;
      },
      timeZone: async () => "Asia/Dubai",
    },
  });

  it("acknowledges an application in the company's name, with the withdrawal link and no console link", async () => {
    const r = await source(
      asDispatch(samples()[APPLICANT_NOTICE_TEMPLATES.acknowledgement] as DispatchInput),
    );
    expect(r?.kind).toBe("rendered");
    if (r?.kind !== "rendered") return;
    expect(r.content.subject).toBe("We received your application: Warehouse supervisor");
    expect(r.content.body).toContain("at Acme Trading");
    expect(r.content.body).toContain(LINK);
    expect(r.content.body).toContain("You can reply to this message to reach Acme Trading.");
    // The only link is the withdrawal: no console page, no notification settings.
    expect(r.content.body.split(CONSOLE).length - 1).toBe(1);
    expect(r.content.htmlBody).toContain(`href="${LINK}"`);
    expect(r.content.headers).toBeUndefined();
    expect(withdrawalCalls).toContain(`${TENANT}:cand_1`);
  });

  it("writes an interview's time in the company's zone, naming the zone, and offers no withdrawal", async () => {
    withdrawalCalls.length = 0;
    const r = await source(
      asDispatch(samples()[APPLICANT_NOTICE_TEMPLATES.interview] as DispatchInput),
    );
    if (r?.kind !== "rendered") throw new Error("not rendered");
    expect(r.content.body).toContain("14:00");
    expect(r.content.body).toContain("(Asia/Dubai)");
    expect(r.content.body).toContain("video call");
    expect(withdrawalCalls).toEqual([]);
  });

  it("writes Arabic right to left when the company writes in Arabic", async () => {
    const d = applicantSample(
      APPLICANT_NOTICE_TEMPLATES.decision,
      samples()[APPLICANT_NOTICE_TEMPLATES.decision]?.correlationId ?? "",
      "ar",
    );
    const r = await source(asDispatch(d));
    if (r?.kind !== "rendered") throw new Error("not rendered");
    expect(/[\u0600-\u06ff]/.test(r.content.subject)).toBe(true);
    expect(r.content.htmlBody).toContain('dir="rtl"');
  });

  it("says to write to the company when no link can be built, and offers no withdrawal with an offer", async () => {
    const noLink = builtinNoticeContent({
      consoleUrl: null,
      jobName: ctx.jobName,
      applicant: { withdrawalLink: async () => null, timeZone: async () => null },
    });
    const r = await noLink(
      asDispatch(samples()[APPLICANT_NOTICE_TEMPLATES.acknowledgement] as DispatchInput),
    );
    if (r?.kind !== "rendered") throw new Error("not rendered");
    expect(r.content.body).toContain("write to the company and ask for them to be removed");
    const offer = applicantSample(
      APPLICANT_NOTICE_TEMPLATES.decision,
      decisionCorrelation({
        applicationId: "app_1",
        decision: "offer",
        keptUntil: null,
        openingTitle: null,
      }),
    );
    const o = await source(asDispatch(offer));
    if (o?.kind !== "rendered") throw new Error("not rendered");
    expect(o.content.body).not.toContain(LINK);
  });

  it("renders nothing without the applicant options, off email, or for an audience that is not an applicant", async () => {
    const without = builtinNoticeContent({ consoleUrl: CONSOLE, jobName: ctx.jobName });
    const d = samples()[APPLICANT_NOTICE_TEMPLATES.acknowledgement] as DispatchInput;
    expect((await without(asDispatch(d)))?.kind).toBe("not_rendered");
    expect((await source(asDispatch(d, { channel: "sms" })))?.kind).toBe("not_rendered");
    expect(
      (await source(asDispatch(d, { audienceJson: { kind: "tenant_admins", tenantId: TENANT } })))
        ?.kind,
    ).toBe("not_rendered");
  });

  it("writes where the interview is, read from its record when sent, and the link only for a video call (ADR-0573)", async () => {
    const places: string[] = [];
    const withPlace = builtinNoticeContent({
      consoleUrl: CONSOLE,
      jobName: ctx.jobName,
      senderIdentity: async () => ({ fromName: "Acme Trading", replyTo: null }),
      applicant: {
        withdrawalLink: async () => LINK,
        timeZone: async () => "Asia/Dubai",
        interviewPlace: async (tenantId, interviewId) => {
          places.push(`${tenantId}:${interviewId}`);
          return { location: "Tower 2, Floor 3", meetingLink: "https://meet.example.com/abc" };
        },
      },
    });
    const video = applicantSample(
      APPLICANT_NOTICE_TEMPLATES.interview,
      interviewCorrelation({
        interviewId: "int_1",
        stage: "invited",
        mode: "video",
        at: "2026-12-24T10:00:00.000Z",
        openingTitle: null,
      }),
    );
    const v = await withPlace(asDispatch(video));
    if (v?.kind !== "rendered") throw new Error("not rendered");
    expect(v.content.body).toContain("https://meet.example.com/abc");
    expect(v.content.body).not.toContain("will send you the link");
    expect(v.content.body).not.toContain("Tower 2");
    expect(places).toEqual([`${TENANT}:int_1`]);
    const inPerson = applicantSample(
      APPLICANT_NOTICE_TEMPLATES.interview,
      interviewCorrelation({
        interviewId: "int_1",
        stage: "updated",
        mode: "in_person",
        at: "2026-12-24T10:00:00.000Z",
        openingTitle: "Clerk",
      }),
    );
    const i = await withPlace(asDispatch(inPerson));
    if (i?.kind !== "rendered") throw new Error("not rendered");
    expect(i.content.subject).toBe("Details of your interview: Clerk");
    expect(i.content.body).toContain("in person at: Tower 2, Floor 3");
    expect(i.content.body).not.toContain("meet.example.com");
    // A place that cannot be read costs the place, never the message.
    const failing = builtinNoticeContent({
      consoleUrl: CONSOLE,
      jobName: ctx.jobName,
      applicant: {
        withdrawalLink: async () => null,
        timeZone: async () => null,
        interviewPlace: async () => {
          throw new Error("down");
        },
      },
    });
    const f = await failing(asDispatch(video));
    if (f?.kind !== "rendered") throw new Error("not rendered");
    expect(f.content.body).toContain("will send you the link");
  });

  it("folds the interviews a decision cancelled into the decision, in both languages (ADR-0573)", async () => {
    const one = applicantSample(
      APPLICANT_NOTICE_TEMPLATES.decision,
      decisionCorrelation({
        applicationId: "app_1",
        decision: "not_selected",
        keptUntil: null,
        openingTitle: "Clerk",
        interviewsCancelled: 1,
      }),
    );
    const r = await source(asDispatch(one));
    if (r?.kind !== "rendered") throw new Error("not rendered");
    expect(r.content.body).toContain(
      "The interview that was booked with you for this role is cancelled.",
    );
    const two = applicantSample(
      APPLICANT_NOTICE_TEMPLATES.decision,
      decisionCorrelation({
        applicationId: "app_1",
        decision: "not_selected",
        keptUntil: null,
        openingTitle: "Clerk",
        interviewsCancelled: 2,
      }),
      "ar",
    );
    const a = await source(asDispatch(two));
    if (a?.kind !== "rendered") throw new Error("not rendered");
    expect(a.content.body).toContain("المقابلات التي كانت محجوزة");
    const none = applicantSample(
      APPLICANT_NOTICE_TEMPLATES.decision,
      decisionCorrelation({
        applicationId: "app_1",
        decision: "not_selected",
        keptUntil: null,
        openingTitle: "Clerk",
      }),
    );
    const n = await source(asDispatch(none));
    if (n?.kind !== "rendered") throw new Error("not rendered");
    expect(n.content.body).not.toContain("interview");
  });
});
