import type {
  ContentCategory,
  NotificationChannel,
  NotificationDispatch,
} from "@crossengin/notifications";
import { isCategorySuppressible } from "@crossengin/notifications";

import {
  AUTOMATION_NOTICE_TEMPLATES,
  declaredReportNoticeParts,
  declaredReportSlotWhen,
  automationNoticeContent,
  type AutomationNoticeContent,
  DEVICE_TOKEN_PROVIDER_LABEL,
  deviceTokenMovedParts,
  isPackReminderKey,
  type PackReminderKey,
  type PayrollLinkStaleStanding,
} from "./automation-notices.js";
import {
  APPLICANT_NOTICE_TEMPLATES,
  applicantAudienceOf,
  parseAcknowledgement,
  parseDecision,
  parseInterview,
  type ApplicantInterviewMode,
  type InterviewPlace,
} from "./applicant-notices.js";
import type {
  ContentRecipient,
  DispatchContentResolution,
  DispatchContentSource,
} from "./delivery-content.js";
import type { DispatchContent } from "./delivery-senders.js";
import { RECRUITING_NOTICE_TEMPLATES, recruitingNoticeContent } from "./recruiting-notices.js";
import { formatCalendarDay, localDayOf } from "@crossengin/tenant-lifecycle";
import {
  SUBJECT_ACCESS_NOTICE_TEMPLATES,
  parseExtensionNotice,
  requesterAudienceOf,
  type ExtensionNoticeFacts,
} from "./subject-access-notices.js";
import { CHAT_MENTION_TEMPLATE, chatNoticeContent } from "./team-chat-model.js";
import { WEB_PUSH_NOTICE } from "./web-push-notice.js";

/*
 * What an email or a text message says for a notice the platform itself raises (ADR-0568).
 *
 * Every notice this binary originates is an in-app notice whose copy the inbox renders at read time
 * from the dispatch's own fields — its template id and its correlation id — because the ledger stores
 * a digest of the variables and never the variables (`delivery-content.ts`' `variables_not_persisted`).
 * An email copy of such a notice has exactly the same fields, so it is rendered from them too, through
 * the very functions the inbox uses: what a person reads in their mail is what the inbox would show
 * them, and nothing more. No value is added here — no record contents, no amounts, no names a person
 * typed — which is also why no classified value can reach a provider through this module.
 *
 * The map below is **total** over the built-in template ids: a notice kind added to a producer and
 * not here is a compile error at the map, not an email the provider's identifier-only default fills.
 * It is also the one place that says which kinds are copied to which channel, and
 * `notification-channel-copies.ts` and the channel survey read it rather than restating it.
 */

/** The languages a built-in notice is written in. A dispatch in any other locale is sent in English. */
export const BUILTIN_NOTICE_LANGUAGES = ["en", "ar"] as const;
export type BuiltinNoticeLanguage = (typeof BUILTIN_NOTICE_LANGUAGES)[number];

/** The language a locale is read in: its primary subtag when written here, English otherwise. */
export function noticeLanguageOf(locale: string | null | undefined): BuiltinNoticeLanguage | null {
  if (typeof locale !== "string") return null;
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return (BUILTIN_NOTICE_LANGUAGES as readonly string[]).includes(primary)
    ? (primary as BuiltinNoticeLanguage)
    : null;
}

/**
 * Which code path in this binary raises a notice kind. The channel survey derives what each channel
 * carries from this, so a kind's producer is stated once.
 */
export type NoticeProducer =
  | "design_review_decision"
  | "job_failure"
  | "unusual_entries_scan"
  | "team_chat_mention"
  | "billing_band"
  | "einvoice_rejection"
  | "scheduled_job_notice"
  | "careers_application"
  | "careers_applicant"
  | "scheduled_report"
  | "marketplace_tenancy_revisit"
  | "subject_access_deadline"
  | "subject_access_extension"
  | "payroll_paid"
  | "device_token_moved"
  | "subject_erasure_review"
  | "payroll_link_scan";

/*
 * The design-review ids are spelled out because `DESIGN_NOTIFICATION_TEMPLATES` is typed `string`,
 * which would widen this list to every string and the map below to an index signature; a test holds
 * the two spellings equal.
 */
const DESIGN_APPROVED = "design_review.approved";
const DESIGN_REJECTED = "design_review.rejected";

export const BUILTIN_NOTICE_TEMPLATE_IDS = [
  DESIGN_APPROVED,
  DESIGN_REJECTED,
  CHAT_MENTION_TEMPLATE,
  AUTOMATION_NOTICE_TEMPLATES.jobFailed,
  AUTOMATION_NOTICE_TEMPLATES.unusualEntries,
  AUTOMATION_NOTICE_TEMPLATES.billingBand,
  AUTOMATION_NOTICE_TEMPLATES.einvoiceRejected,
  AUTOMATION_NOTICE_TEMPLATES.pvDeadline,
  AUTOMATION_NOTICE_TEMPLATES.lotBalanceDrift,
  AUTOMATION_NOTICE_TEMPLATES.activityDue,
  AUTOMATION_NOTICE_TEMPLATES.reportDelivered,
  AUTOMATION_NOTICE_TEMPLATES.reportRunRefused,
  AUTOMATION_NOTICE_TEMPLATES.declaredReportReady,
  AUTOMATION_NOTICE_TEMPLATES.packTenancyLapsed,
  AUTOMATION_NOTICE_TEMPLATES.packReminder,
  AUTOMATION_NOTICE_TEMPLATES.subjectAccessDeadline,
  SUBJECT_ACCESS_NOTICE_TEMPLATES.extensionNotice,
  AUTOMATION_NOTICE_TEMPLATES.bankFeed,
  AUTOMATION_NOTICE_TEMPLATES.payslipReady,
  AUTOMATION_NOTICE_TEMPLATES.deviceTokenMoved,
  AUTOMATION_NOTICE_TEMPLATES.erasureReview,
  AUTOMATION_NOTICE_TEMPLATES.paymentDispute,
  AUTOMATION_NOTICE_TEMPLATES.payrollLinkStale,
  RECRUITING_NOTICE_TEMPLATES.applicationReceived,
  APPLICANT_NOTICE_TEMPLATES.acknowledgement,
  APPLICANT_NOTICE_TEMPLATES.interview,
  APPLICANT_NOTICE_TEMPLATES.decision,
] as const;
export type BuiltinNoticeTemplateId = (typeof BUILTIN_NOTICE_TEMPLATE_IDS)[number];

export function isBuiltinNoticeTemplate(templateId: string): templateId is BuiltinNoticeTemplateId {
  return (BUILTIN_NOTICE_TEMPLATE_IDS as readonly string[]).includes(templateId);
}

/** A notice's words in one language: a title, a sentence or two, and the console page it is about. */
export interface NoticeText {
  readonly title: string;
  readonly detail: string;
  /** A console path beginning `/`, or null when the remedy is not on a page. */
  readonly href: string | null;
}

export interface NoticeReadContext {
  /** A job's display name from the manifest, as the inbox shows it; null falls back to its id. */
  readonly jobName: (jobId: string) => string | null;
  /**
   * The company's name as its email is sent under (`senderIdentityFrom`), which an applicant's message
   * names it by; null when none is known, and the message then says "the company".
   */
  readonly companyName: string | null;
  /** The company's IANA time zone (`defaults.timezone`), which an interview's time is written in; null is UTC. */
  readonly timeZone: string | null;
  /**
   * Where the interview a message is about happens, read from its record when the message is sent
   * (ADR-0573); absent or null when it is not an interview message or the record holds no place.
   */
  readonly interviewPlace?: InterviewPlace | null;
  /** What an extension notice says, read from the request when it is sent (ADR-0600). */
  readonly extension?: ExtensionNoticeFacts | null;
}

/**
 * Who reads a notice kind (ADR-0571). A **member** of the workspace: the notice is written in-app and
 * copied as its `copies` say, and its email carries a console link and the person's notification
 * settings. An **applicant**: written straight to their email, never in-app (they have no inbox), with
 * no console link (they have no console) — and, where the company still holds their details, the link
 * that withdraws their consent.
 */
export type NoticeReader =
  | { readonly kind: "member" }
  | {
      readonly kind: "applicant";
      /** Whether the message offers the consent-withdrawal link, read from its correlation id. */
      readonly offersWithdrawal: (correlationId: string | null) => boolean;
    }
  /**
   * A data subject who made an access request (ADR-0600): written straight to the contact address on
   * the request, never in-app, with no console link and no consent link — the message is the statutory
   * notice of an extension, read from the request when it is sent.
   */
  | { readonly kind: "requester" };

const MEMBER: NoticeReader = { kind: "member" };

export interface BuiltinNoticeKind {
  readonly producer: NoticeProducer;
  readonly reader: NoticeReader;
  /**
   * Which copies of the in-app notice are recorded. Email for every kind; a text message only where
   * a few hours matter and a person may not be at a screen — a regulatory reporting deadline and a
   * tax authority's rejection of an e-invoice — because a message costs money per segment and an
   * interruption on a phone is a stronger claim on someone's attention than an inbox line.
   *
   * A push notification (ADR-0579) for the kinds that ask something of the person who receives it —
   * a decision on their design, a mention, a stopped job, a rejected e-invoice, a reporting deadline,
   * a batch-balance drift, an activity due — and not for the ones that only report (a billing band,
   * the daily unusual-entries summary) or that wait days (a new application). It costs nothing per
   * message, but every push buzzes a device the person chose to be interrupted on, and a device that
   * buzzes for summaries teaches its owner to switch it off. It reaches only browsers the person
   * turned notifications on in, and it never says what the notice is (`web-push-notice.ts`).
   */
  readonly copies: {
    readonly email: boolean;
    readonly sms: boolean;
    readonly push_mobile: boolean;
  };
  /** The notice in a language, from its correlation id; null when the id does not parse. */
  readonly read: (
    correlationId: string | null,
    language: BuiltinNoticeLanguage,
    ctx: NoticeReadContext,
  ) => NoticeText | null;
}

// ── Reading each kind ─────────────────────────────────────────────────────────────────────────────

/** The English copy, parsed and validated by the same function the inbox calls. */
function automationEnglish(
  templateId: string,
  correlationId: string | null,
  ctx: NoticeReadContext,
): AutomationNoticeContent | null {
  return automationNoticeContent(templateId, correlationId, ctx.jobName);
}

/** The correlation id's fields, read only after the English parser has validated the whole id. */
function parts(correlationId: string | null): readonly string[] {
  return (correlationId ?? "").split(":");
}

function designKind(decision: "approved" | "rejected"): BuiltinNoticeKind {
  return {
    producer: "design_review_decision",
    reader: MEMBER,
    copies: { email: true, sms: false, push_mobile: true },
    read: (correlationId, language) => {
      if (correlationId === null || correlationId.length === 0) return null;
      if (language === "ar") {
        return decision === "approved"
          ? {
              title: "تمت الموافقة على تصميم قدّمته",
              detail:
                "وافق المراجع على تصميم نظام قدّمته. افتح الإشعارات في وحدة التحكم لمعرفة التفاصيل وتفعيله.",
              href: "/notifications",
            }
          : {
              title: "رُفض تصميم قدّمته",
              detail:
                "رفض المراجع تصميم نظام قدّمته. افتح الإشعارات في وحدة التحكم لقراءة ملاحظاته.",
              href: "/notifications",
            };
      }
      return decision === "approved"
        ? {
            title: "A design you submitted was approved",
            detail:
              "A reviewer approved a system design you submitted. Open your notifications in the console to see it and activate it.",
            href: "/notifications",
          }
        : {
            title: "A design you submitted was rejected",
            detail:
              "A reviewer rejected a system design you submitted. Open your notifications in the console to read their notes.",
            href: "/notifications",
          };
    },
  };
}

const CHAT_MENTION_KIND: BuiltinNoticeKind = {
  producer: "team_chat_mention",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: true },
  read: (correlationId, language) => {
    const en = chatNoticeContent(CHAT_MENTION_TEMPLATE, correlationId);
    if (en === null || language === "en") return en;
    const kind = parts(correlationId)[0];
    const where = kind === "direct" ? "رسالة مباشرة" : kind === "record" ? "نقاش على سجل" : "قناة";
    return {
      title: `ورد ذكرك في ${where}`,
      detail: "افتح المحادثة لقراءة الرسالة.",
      href: en.href,
    };
  },
};

const JOB_FAILED_KIND: BuiltinNoticeKind = {
  producer: "job_failure",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: true },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.jobFailed, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [jobId = "", code = ""] = parts(correlationId);
    const name = ctx.jobName(jobId) ?? jobId;
    return {
      title: `تعذّر إكمال مهمة في الخلفية: ${name}`,
      detail: `توقفت المهمة بالرمز «${code}». افتح الإشعار في وحدة التحكم لمعرفة سبب التوقف وما يجب فعله.`,
      href: en.href,
    };
  },
};

const UNUSUAL_ENTRIES_KIND: BuiltinNoticeKind = {
  producer: "unusual_entries_scan",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: false },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.unusualEntries, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [count = ""] = parts(correlationId);
    return {
      title: `قيود غير معتادة تحتاج إلى مراجعة (${count})`,
      detail:
        "رصد الفحص المجدول نتائج قد تشمل كل منها عدة سجلات. افتح صفحة القيود غير المعتادة لمراجعة ما تتيحه لك صلاحياتك.",
      href: en.href,
    };
  },
};

const SUBJECT_ACCESS_DEADLINE_KIND: BuiltinNoticeKind = {
  producer: "subject_access_deadline",
  reader: MEMBER,
  // A statutory clock measured in days: email and push, like a reporting deadline, and no text — the
  // remedy is a person's act in the console, not something a phone at midnight changes.
  copies: { email: true, sms: false, push_mobile: true },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(
      AUTOMATION_NOTICE_TEMPLATES.subjectAccessDeadline,
      correlationId,
      ctx,
    );
    if (en === null || language === "en") return en;
    const [stage = "", requestId = "", dueOn = ""] = parts(correlationId);
    return stage === "breached"
      ? {
          title: "انقضت مهلة الرد على طلب اطلاع لصاحب بيانات",
          detail: `كان يجب الرد على طلب الاطلاع (${requestId}) بحلول ${dueOn} ولم يُرد عليه. أجب عنه الآن بتلبيته أو رفضه مع ذكر السبب. يُسجَّل الرد المتأخر متأخرًا، ولا شيء يمحو تجاوز المهلة.`,
          href: en.href,
        }
      : {
          title: "طلب اطلاع لصاحب بيانات يقترب موعد الرد عليه",
          detail: `يجب الرد على طلب الاطلاع (${requestId}) بحلول ${dueOn}. لبِّه، أو ارفضه مع ذكر السبب، أو مدّد مهلته مرة واحدة قبل انقضائها بما لا يزيد على شهرين مع ذكر السبب.`,
          href: en.href,
        };
  },
};

/** A day on the controller's calendar, written in the reader's language. */
function extensionDeadlineDay(
  facts: ExtensionNoticeFacts,
  language: BuiltinNoticeLanguage,
): string {
  return formatNoticeDay(
    formatCalendarDay(localDayOf(facts.deadlineAt, facts.deadlineTimeZone ?? "UTC")),
    language,
  );
}

/**
 * The Article 12(3) notice of an extension (ADR-0600). Its words come from the request when it is
 * sent — the reason a person typed and the new deadline — so `read` alone answers nothing: the
 * requester path below reads the facts and passes them through `ctx.extension`.
 */
const SUBJECT_ACCESS_EXTENSION_KIND: BuiltinNoticeKind = {
  producer: "subject_access_extension",
  reader: { kind: "requester" },
  copies: { email: false, sms: false, push_mobile: false },
  read: (correlationId, language, ctx) => {
    const requestId = parseExtensionNotice(correlationId);
    const facts = ctx.extension ?? null;
    if (requestId === null || facts === null) return null;
    const company = companyOf(ctx, language);
    const day = extensionDeadlineDay(facts, language);
    const received = formatNoticeDay(
      formatCalendarDay(localDayOf(facts.submittedAt, facts.deadlineTimeZone ?? "UTC")),
      language,
    );
    if (language === "ar") {
      return {
        title: "مُدّدت مهلة الرد على طلب اطلاعك على بياناتك",
        detail:
          `تلقّت ${company} في ${received} طلبك للاطلاع على بياناتك الشخصية. وفق المادة 12(3) من اللائحة العامة لحماية البيانات، مُدّدت مهلة الرد حتى ${day}، والسبب: ${facts.deadlineExtensionReason}` +
          ` (رقم الطلب ${requestId}).`,
        href: null,
      };
    }
    return {
      title: "The deadline for answering your data access request has been extended",
      detail:
        `${capitalise(company)} received your request for access to your personal data on ${received}. Under Article 12(3) of the GDPR it has extended the time to answer until ${day}, for this reason: ${facts.deadlineExtensionReason}` +
        ` (request ${requestId}).`,
      href: null,
    };
  },
};

const BILLING_MODULE_AR: Readonly<Record<string, string>> = {
  erp_core: "نظام تخطيط الموارد الأساسي",
  erp_industry_pack: "حزمة القطاع",
  crm_pharma: "نظام إدارة علاقات العملاء الدوائي",
};

const BILLING_BAND_KIND: BuiltinNoticeKind = {
  producer: "billing_band",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: false },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.billingBand, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [event = "", module = "", , , users = ""] = parts(correlationId);
    const name = BILLING_MODULE_AR[module] ?? module;
    const title =
      event === "moved_up"
        ? `انتقل اشتراك ${name} إلى فئة مستخدمين أعلى`
        : event === "needs_quote"
          ? `${name}: عدد المستخدمين يتجاوز أكبر فئة مدرجة`
          : `الفترة التجريبية لـ${name}: عدد المستخدمين يتجاوز ما تغطيه`;
    return {
      title,
      detail: `عدد المستخدمين النشطين في مساحة العمل: ${users}. لم يُمنع أحد من الدخول. افتح صفحة الفوترة لمعرفة التفاصيل.`,
      href: en.href,
    };
  },
};

const EINVOICE_REJECTED_KIND: BuiltinNoticeKind = {
  producer: "einvoice_rejection",
  reader: MEMBER,
  copies: { email: true, sms: true, push_mobile: true },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.einvoiceRejected, correlationId, ctx);
    if (en === null || language === "en") return en;
    return {
      title: "رفضت الهيئة الضريبية فاتورة إلكترونية",
      detail:
        "افتح الفاتورة لقراءة رسائل الهيئة، ثم صحّحها وأصدرها مجددًا، أو أصدر إشعارًا دائنًا وفاتورة جديدة إن كانت قد أُرسلت.",
      href: en.href,
    };
  },
};

const PV_DEADLINE_KIND: BuiltinNoticeKind = {
  producer: "scheduled_job_notice",
  reader: MEMBER,
  copies: { email: true, sms: true, push_mobile: true },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.pvDeadline, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [stage = "", subject = "", , , dueOn = ""] = parts(correlationId);
    const overdue = stage === "overdue";
    if (subject === "case") {
      return overdue
        ? {
            title: "حالة سلامة تجاوزت موعد الإبلاغ دون تقديم مخطط له",
            detail: `كان يجب الإبلاغ عن حالة سلامة بحلول ${dueOn} ولم يُخطَّط لتقديمها. خطّط للتقديم وسجّله؛ يُقبل البلاغ المتأخر مع ذكر سبب التأخير.`,
            href: en.href,
          }
        : {
            title: "حالة سلامة مستحقة الإبلاغ دون تقديم مخطط له",
            detail: `يجب الإبلاغ عن حالة سلامة بحلول ${dueOn} ولم يُخطَّط لتقديمها بعد. صنّفها وخطّط لتقديمها.`,
            href: en.href,
          };
    }
    return overdue
      ? {
          title: "تأخر تقديم بلاغ السلامة",
          detail: `كان موعد تقديم بلاغ سلامة مخطط له ${dueOn} ولم يُسجَّل تقديمه. قدّمه وسجّل سبب التأخير.`,
          href: en.href,
        }
      : {
          title: "موعد تقديم بلاغ السلامة يقترب",
          detail: `موعد تقديم بلاغ سلامة مخطط له هو ${dueOn}. يجب أن يراجع شخص ثانٍ الحالة قبل تقديمها.`,
          href: en.href,
        };
  },
};

const ERASURE_REVIEW_KIND: BuiltinNoticeKind = {
  producer: "subject_erasure_review",
  reader: MEMBER,
  // A yearly review with no deadline of hours: email, and neither a text nor a push.
  copies: { email: true, sms: false, push_mobile: false },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.erasureReview, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [count = ""] = parts(correlationId);
    return {
      title: `سجلات محتفظ بها حان موعد مراجعتها (${count})`,
      detail:
        "حان موعد مراجعة سجلات احتُفظ بها بعد محو بيانات شخص بموجب التزام لا نهاية محددة له (سجلات اليقظة الدوائية). تحقّق مما إذا كان الالتزام ما زال قائمًا، كأن يكون الدواء ما زال مرخّصًا أو تكون حالة ما زالت مفتوحة. إن كان قائمًا فلا يلزم شيء والمراجعة التالية بعد سنة، وإلا فاحذف السجل. يعرضها جدول المحو في صفحة طلبات الاطلاع.",
      href: en.href,
    };
  },
};

/** The Arabic of each way a payroll sign-in link goes stale (ADR-0645), keyed as the English is. */
const PAYROLL_LINK_STALE_ARABIC: Readonly<Record<PayrollLinkStaleStanding, string>> = Object.freeze(
  {
    sign_in_missing: "حساب الدخول الذي يسمّيه لم يعد موجودًا",
    membership_inactive: "حساب الدخول الذي يسمّيه لم يعد عضوًا نشطًا في هذه الشركة",
    email_mismatch:
      "بريد حساب الدخول لم يعد بريد الموظف في العمل ولا بريده الشخصي (أُعيدت تسمية حساب الدخول أو الموظف)",
  },
);

const PAYROLL_LINK_STALE_KIND: BuiltinNoticeKind = {
  producer: "payroll_link_scan",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: false },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.payrollLinkStale, correlationId, ctx);
    if (en === null || language === "en") return en;
    // The English reading has already refused a malformed id, standing or day count.
    const [, standing = "", days] = parts(correlationId);
    const reason = PAYROLL_LINK_STALE_ARABIC[standing as PayrollLinkStaleStanding];
    const repair =
      " إلى أن يُصلَح الربط لا يستطيع الموظف قراءة قسائم راتبه بوصفها قسائمه. حدّث بريد الموظف أو حساب الدخول في الملف. يسرد تقرير روابط الدخول المنقطعة في صفحة الرواتب كل حالة.";
    if (days !== undefined) {
      return {
        title: "تذكير: ما زال ربط ملف رواتب موظف بحساب دخوله منقطعًا",
        detail: `ملف رواتب مربوط بحساب دخول منقطع منذ ${days} يومًا على الأقل: ${reason}.` + repair,
        href: en.href,
      };
    }
    return {
      title: "انقطع ربط ملف رواتب موظف بحساب دخوله",
      detail: `ملف رواتب مربوط بحساب دخول، لكن ${reason}.` + repair,
      href: en.href,
    };
  },
};

const LOT_DRIFT_KIND: BuiltinNoticeKind = {
  producer: "scheduled_job_notice",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: true },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.lotBalanceDrift, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [count = ""] = parts(correlationId);
    return {
      title: `أرصدة دفعات لا تطابق حركاتها (${count})`,
      detail:
        "وجدت المطابقة اليومية أرصدة دفعات مخزّنة لا تطابق ما تجمعه حركاتها. لم يُغيَّر شيء. افتح صفحة الأدوية لمعرفة التفاصيل.",
      href: en.href,
    };
  },
};

/** The Arabic of each industry-pack reminder (ADR-0604), keyed as `PACK_REMINDERS` is. */
const PACK_REMINDER_ARABIC: Readonly<
  Record<PackReminderKey, { readonly noun: string; readonly detail: string }>
> = Object.freeze({
  construction_schedule: {
    noun: "مشروع أو أمر عمل",
    detail:
      "وجد الفحص اليومي مشاريع نشطة تجاوز موعد إنجازها المستهدف أو يحلّ خلال 14 يومًا، وأوامر عمل ما زالت مجدولة لتاريخ مضى. افتح المشاريع لتعديل مواعيدها أو تسريع أعمالها.",
  },
  education_enrollments_pending: {
    noun: "تسجيل",
    detail:
      "وجد الفحص اليومي تسجيلات ما زالت في حالة «مسجّل» ولم تُفعَّل. فعّلها أو اسحبها. لم يُرسل بريد إلى الطلاب: عنوان الطالب ليس مستلمًا للإشعارات.",
  },
  government_case_sla: {
    noun: "معاملة",
    detail:
      "وجد الفحص كل ساعة معاملات مفتوحة (استلام أو قيد المراجعة) تجاوز موعد إنجازها أو يحلّ خلال 24 ساعة. أنجزها قبل الموعد. لا تحدد المعاملة موظفًا مسؤولًا، فأُبلغ جميع موظفي المعاملات.",
  },
  grocery_expiring_lots: {
    noun: "دفعة قابلة للتلف",
    detail:
      "وجد الفحص اليومي دفعات مستلمة أو معروضة تنتهي صلاحيتها خلال ثلاثة أيام أو انتهت. خفّض سعرها أو اسحبها أو سجّل انتهاءها. لم يُغيَّر شيء.",
  },
  retail_low_stock: {
    noun: "صنف",
    detail:
      "وجد الفحص كل ساعة أصنافًا نشطة يقل مخزونها المتوفر في جميع المستودعات عن نقطة إعادة الطلب. أعد طلبها. منتج التجزئة لا يحمل مخزونًا خاصًا به، فيقرأ الفحص مستويات مخزون أصناف المخزون.",
  },
});

const PACK_REMINDER_KIND: BuiltinNoticeKind = {
  producer: "scheduled_job_notice",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: false },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.packReminder, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [key = "", count = ""] = parts(correlationId);
    if (!isPackReminderKey(key)) return null;
    const ar = PACK_REMINDER_ARABIC[key];
    return { title: `${count} — ${ar.noun}: يحتاج إلى إجراء`, detail: ar.detail, href: en.href };
  },
};

const BANK_FEED_KIND: BuiltinNoticeKind = {
  producer: "scheduled_job_notice",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: true },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.bankFeed, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [provider = "", event = ""] = parts(correlationId);
    if (event === "revocation_failed") {
      return {
        title: "ألغِ إذن الوصول المصرفي لدى مصرفك",
        detail:
          "فُصلت هذه التغذية المصرفية ولا يُقرأ منها شيء بعد الآن، لكن مزوّد الربط لم يؤكد إنهاء إذن الوصول إلى المصرف رغم تكرار الطلب. قد يبقى الإذن ساريًا لدى المصرف حتى تنتهي مدته: ألغِه من الخدمات المصرفية عبر الإنترنت، في قسم التطبيقات المتصلة أو وصول الأطراف الثالثة.",
        href: en.href,
      };
    }
    return event === "file_refused"
      ? {
          title: "رُفض ملف كشف حساب في مجلد SFTP",
          detail:
            "تعذّر استيراد ملف كشف حساب التقطه مصدر SFTP، فلم تُكتب أي من حركاته. لن يُعاد تجربته حتى يتغير الملف. تذكر صفحة الربط المصرفي اسم الملف وسبب الرفض.",
          href: en.href,
        }
      : {
          title: "توقفت تغذية بنكية: أعد ربط البنك",
          detail:
            provider === "sftp"
              ? "توقف مصدر SFTP لأن الخادم رفض بيانات الدخول أو قدّم مفتاح مضيف مختلفًا. لن يُستورد منه شيء حتى يُربط من جديد بإعدادات مصححة."
              : "انتهت موافقة البنك على هذه التغذية أو سُحبت أو تحتاج إلى تسجيل دخول جديد إلى البنك. لن يُستورد منها شيء حتى يعيد شخص ربطها من صفحة الربط المصرفي.",
          href: en.href,
        };
  },
};

/**
 * A dispute on a recorded card payment (ADR-0630). Email and push, because a Stripe dispute has a
 * response deadline days away and the opened notice is what tells someone to answer it; no text.
 */
const PAYMENT_DISPUTE_KIND: BuiltinNoticeKind = {
  producer: "scheduled_job_notice",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: true },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.paymentDispute, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [provider = "", stage = "", ref = ""] = parts(correlationId);
    const name = provider === "stripe" ? "Stripe" : "Adyen";
    if (stage === "opened") {
      return {
        title: `اعتراض على دفعة بطاقة: أجب عنه في ${name}`,
        detail:
          provider === "stripe"
            ? `فتح بنك العميل اعتراضًا (${ref}) على دفعة بطاقة سجّلتها مساحة العمل هذه. لم يتغير شيء في الدفاتر: ما زالت الدفعة تسوّي فاتورتها ما دام الاعتراض مفتوحًا. أجب عنه في لوحة Stripe قبل موعده النهائي. إن خُسر عُكست الدفعة وعادت الفاتورة مفتوحة، وإن رُبح يصلك إشعار.`
            : `يُظهر تقرير التسوية من Adyen استردادًا قسريًا (${ref}) على دفعة بطاقة سجّلتها مساحة العمل هذه. أخذت Adyen المبلغ فعلًا، فعُكست الدفعة وعادت الفاتورة مفتوحة. دافع عنه في بوابة Adyen، وإن ألغت Adyen الاسترداد تُسجَّل الدفعة من جديد.`,
        href: en.href,
      };
    }
    if (stage === "won") {
      return {
        title: "أُغلق اعتراض على دفعة بطاقة لصالحك",
        detail:
          provider === "stripe"
            ? `أغلقت Stripe الاعتراض (${ref}) لصالحك، أو انتهى الاستفسار دون استرداد. تبقى الدفعة كما هي ولا حاجة إلى أي إجراء. أي رسوم اعتراض احتفظت بها Stripe بعملة الدفعة قُيدت على الرسوم البنكية، والرسوم بعملة أخرى متروكة لك.`
            : `ألغت Adyen الاسترداد القسري (${ref}): عاد المبلغ وسُجّلت الدفعة من جديد على فاتورتها. لا حاجة إلى أي إجراء.`,
        href: en.href,
      };
    }
    if (stage === "reinstated") {
      return {
        title: "رُبح اعتراض على دفعة بطاقة بعد خسارته: سُجّلت الدفعة من جديد",
        detail:
          provider === "stripe"
            ? `أبلغت Stripe أن الاعتراض (${ref}) رُبح بعد خسارته، أو أعادت مبلغًا مُعترضًا عليه، وأعادت الأموال. سُجّلت من جديد الدفعة التي عكستها مساحة العمل هذه عند خسارة الاعتراض، فأصبحت الفاتورة مدفوعة. تبقى رسوم الاعتراض المقيدة على الرسوم البنكية كما هي؛ وإن أعادتها Stripe أيضًا فصحّح ذلك يدويًا.`
            : `ألغت Adyen الاسترداد القسري (${ref}) بعد استرداد قسري ثانٍ: عاد المبلغ وسُجّلت الدفعة من جديد على فاتورتها. تبقى الرسوم المقيدة على الرسوم البنكية كما هي.`,
        href: en.href,
      };
    }
    return {
      title: "خُسر اعتراض على دفعة بطاقة: عُكست الدفعة",
      detail: `أبلغت ${name} أن الاعتراض (${ref}) خُسر. عُكست الدفعة المسجلة بانتقال الاسترداد، فعادت الفاتورة مفتوحة. أي رسوم اعتراض بعملة الدفعة قُيدت على الرسوم البنكية، والرسوم بعملة أخرى متروكة لك. قرّر هل تطالب العميل أم تشطب المبلغ؛ لم يُشطب شيء.`,
      href: en.href,
    };
  },
};

const ACTIVITY_DUE_KIND: BuiltinNoticeKind = {
  producer: "scheduled_job_notice",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: true },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.activityDue, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [stage = "", , dueOn = ""] = parts(correlationId);
    return stage === "overdue"
      ? {
          title: "نشاط متأخر",
          detail: `نشاط مسند إليك كان مستحقًا في ${dueOn} وما زال مفتوحًا. أكمله أو أعد جدولته أو ألغه.`,
          href: en.href,
        }
      : {
          title: "نشاط مستحق اليوم",
          detail: `نشاط مسند إليك مستحق اليوم (${dueOn}). افتحه لتسجيل النتيجة عند إنجازه.`,
          href: en.href,
        };
  },
};

/**
 * An installed pack the deployment's tenancy no longer admits (ADR-0601). Pushed: it asks the
 * platform's administrators to decide whether the pack may stay, and nothing else will.
 */
const PACK_TENANCY_LAPSED_KIND: BuiltinNoticeKind = {
  producer: "marketplace_tenancy_revisit",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: true },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.packTenancyLapsed, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [tenantId = "", packId = "", version = "", standing = ""] = parts(correlationId);
    const why =
      standing === "disproven"
        ? "هذا النشر مُعلَن مخصصًا (--marketplace-tenancy dedicated) ويضم الآن شركة أخرى"
        : "هذا النشر مُعلَن الآن مشتركًا (--marketplace-tenancy shared)";
    return {
      title: `حزمة مثبتة تتطلب نشرًا مخصصًا: ${packId}`,
      detail:
        `لدى الشركة ${tenantId} الحزمة ${version === "-" ? packId : `${packId} ${version}`} مثبتة، وهي تتطلب مستأجرًا مخصصًا. ${why}، لذا لن تُقبل الحزمة اليوم.` +
        " لم يُلغَ تثبيت أي شيء. قرّر هل تبقى؛ يمكن لمسؤول الحزم في تلك الشركة إلغاء تثبيتها.",
      href: en.href,
    };
  },
};

/**
 * A payslip ready to read (ADR-0606): in-app, email and push, each a link with the pay date and no
 * figure, so a copy on a lock screen or in a mailbox discloses nothing about pay.
 */
const PAYSLIP_READY_KIND: BuiltinNoticeKind = {
  producer: "payroll_paid",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: true },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.payslipReady, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [, payDate = ""] = parts(correlationId);
    return {
      title: "قسيمة راتبك جاهزة",
      detail: `قسيمة راتبك لتاريخ الدفع ${payDate} جاهزة. افتحها لقراءتها وطباعتها.`,
      href: en.href,
    };
  },
};

/**
 * A phone's push token moved to another person in the company (ADR-0633), in-app and by email
 * (ADR-0641). It is recorded in the registration's own transaction, so the move and the notice commit
 * together; the email copy is planned before that transaction opens (the plan reads the tenant's
 * language on the pool, ADR-0422) and written beside the notice in it. Email because the phone that
 * moved is the one place the previous holder would have seen an in-app notice, and a person who lost
 * a phone may not be signed in anywhere else. No push copy: it would reach only the holder's other
 * phones, and none if the moved one was their only one.
 */
const DEVICE_TOKEN_MOVED_KIND: BuiltinNoticeKind = {
  producer: "device_token_moved",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: false },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.deviceTokenMoved, correlationId, ctx);
    if (en === null || language === "en") return en;
    const moved = deviceTokenMovedParts(correlationId);
    if (moved === null) return null;
    return {
      title: "هاتف توقف عن تلقي إشعاراتك",
      detail:
        `هاتف مسجّل باسمك لتلقي الإشعارات عبر ${DEVICE_TOKEN_PROVIDER_LABEL[moved.provider]} ` +
        `(رمز ينتهي بـ ${moved.ending}) سجّله شخص آخر في هذه الشركة، فصار يتلقى إشعاراته بدلًا من إشعاراتك. ` +
        "إن كان شخص آخر يستخدم ذلك الهاتف الآن فلا حاجة إلى أي إجراء. وإن كان لا يزال هاتفك فسجّل الدخول عليه " +
        "مرة أخرى لاستعادته، وأبلغ المسؤول.",
      href: en.href,
    };
  },
};

/**
 * A scheduled saved report's result (ADR-0582). Email and in-app, no push: a report is something a
 * person reads when they choose to, not something that asks them to act.
 */
const REPORT_DELIVERED_KIND: BuiltinNoticeKind = {
  producer: "scheduled_report",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: false },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.reportDelivered, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [, , state = ""] = parts(correlationId);
    return state === "too_large"
      ? {
          title: "شُغّل تقرير مجدول ونتيجته أكبر من أن تُحفظ",
          detail:
            "شُغّل تقرير محفوظ تتلقاه وفق جدول، وكانت نتيجته أكبر مما يُحفظ. افتح التقرير لتشغيله بنفسك.",
          href: en.href,
        }
      : {
          title: "تقرير مجدول جاهز",
          detail:
            "شُغّل تقرير محفوظ تتلقاه وفق جدول. افتحه لترى النتيجة كما سمحت بها صلاحياتك عند تشغيله؛ تُحفظ النتيجة مدة محدودة.",
          href: en.href,
        };
  },
};

/**
 * A declared report's scheduled run (ADR-0620), told to each recipient it ran as: email and in-app,
 * no push, for `REPORT_DELIVERED_KIND`'s reason. The notice carries a row count, never a row.
 */
const DECLARED_REPORT_READY_KIND: BuiltinNoticeKind = {
  producer: "scheduled_report",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: false },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(
      AUTOMATION_NOTICE_TEMPLATES.declaredReportReady,
      correlationId,
      ctx,
    );
    if (en === null || language === "en") return en;
    const n = declaredReportNoticeParts(correlationId ?? "");
    if (n === null) return null;
    const when = declaredReportSlotWhen(n.slot);
    if (n.kind === null) {
      return {
        title: "تقرير مجدول جاهز",
        detail: `شُغّل تقرير يعرّفه نظام شركتك وفق جدوله (${when}) بصلاحياتك، وفيه ${n.count ?? "0"} صفًا يحق لك رؤيتها. افتحه لتشغيله من جديد بصلاحياتك الحالية.`,
        href: en.href,
      };
    }
    const holds: Readonly<Record<NonNullable<typeof n.kind>, string>> = {
      rows: `وفيه ${n.count ?? "0"} صفًا يحق لك رؤيتها`,
      groups: `وفيه ${n.count ?? "0"} مجموعة يحق لك رؤيتها`,
      summary: "وفيه ملخص للسجلات التي يحق لك رؤيتها",
      empty: "ولم يطابقه أي سجل يحق لك رؤيته",
      too_large: "ونتيجته أكبر مما يُحفظ",
    };
    return {
      title: "تقرير مجدول جاهز",
      detail:
        `شُغّل تقرير يعرّفه نظام شركتك وفق جدوله (${when}) بصلاحياتك، ${holds[n.kind]}. ` +
        (n.kind === "too_large"
          ? "افتح التقرير لتشغيله بنفسك."
          : "افتحه لترى النتيجة كما سمحت بها صلاحياتك عند تشغيله؛ وتُحفظ مدة محدودة."),
      href: en.href,
    };
  },
};

/** A scheduled run that did not deliver, told to its owner (ADR-0582): it asks them to act, so it is pushed. */
const REPORT_RUN_REFUSED_KIND: BuiltinNoticeKind = {
  producer: "scheduled_report",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: true },
  read: (correlationId, language, ctx) => {
    const en = automationEnglish(AUTOMATION_NOTICE_TEMPLATES.reportRunRefused, correlationId, ctx);
    if (en === null || language === "en") return en;
    const [, , code = ""] = parts(correlationId);
    const sentences: Readonly<Record<string, string>> = {
      report_owner_not_active:
        "لم يُشغَّل تقريرك المجدول لأن حسابك غير نشط. لم يُرسَل شيء إلى أحد.",
      report_owner_not_member:
        "لم يُشغَّل تقريرك المجدول لأنك لم تعد عضوًا نشطًا في هذه الشركة. لم يُرسَل شيء إلى أحد.",
      report_entity_not_listable:
        "لم يُشغَّل تقريرك المجدول لأن أدوارك لم تعد تسمح لك بعرض السجلات التي يتناولها. لم يُرسَل شيء إلى أحد.",
      report_gateway_unavailable:
        "لم يُشغَّل تقريرك المجدول لأن الخادم لم يتمكن من خدمة نظام هذه الشركة حينها. سيُشغَّل في موعده التالي.",
      report_run_failed: "لم يُشغَّل تقريرك المجدول بسبب خطأ في الخادم. سيُشغَّل في موعده التالي.",
    };
    return {
      title: "لم يُشغَّل تقريرك المجدول",
      detail:
        sentences[code] ??
        `لم يُشغَّل تقريرك المجدول لأنه لم يعد يعمل لك ("${code}"). افتحه لمعرفة السبب وتعديله. لم يُرسَل شيء إلى أحد.`,
      href: en.href,
    };
  },
};

/**
 * A new application through the public careers page (ADR-0570). Email only: an applicant waits days,
 * not hours, so a text message would interrupt a recruiter for something an inbox carries as well.
 * The copy names the opening and never the applicant, exactly as the inbox does.
 */
const APPLICATION_RECEIVED_KIND: BuiltinNoticeKind = {
  producer: "careers_application",
  reader: MEMBER,
  copies: { email: true, sms: false, push_mobile: false },
  read: (correlationId, language) => {
    const en = recruitingNoticeContent(
      RECRUITING_NOTICE_TEMPLATES.applicationReceived,
      correlationId,
    );
    if (en === null) return null;
    if (language === "en") return { title: en.title, detail: en.detail, href: en.href };
    const prefix = "New application: ";
    const opening = en.title.startsWith(prefix) ? en.title.slice(prefix.length) : null;
    return {
      title: opening === null ? "طلب توظيف جديد عبر صفحة الوظائف" : `طلب توظيف جديد: ${opening}`,
      detail:
        "تقدّم شخص بطلب عبر صفحة الوظائف لديكم. افتح الطلب لقراءة ما أرسله، ولمعرفة نتيجة الفرز وأسبابها حيث تفرز الوظيفة الطلبات.",
      href: en.href,
    };
  },
};

// ── An applicant's own messages (ADR-0571) ──────────────────────────────────────────────────────

const APPLICANT_MODE: Readonly<
  Record<BuiltinNoticeLanguage, Readonly<Record<ApplicantInterviewMode, string>>>
> = {
  en: {
    video: "by video call; the company will send you the link",
    phone_call: "by phone; the company will call you",
    in_person: "in person; the company will send you the address",
  },
  ar: {
    video: "عبر مكالمة فيديو، وسترسل إليك الشركة الرابط",
    phone_call: "عبر الهاتف، وستتصل بك الشركة",
    in_person: "حضوريًا، وسترسل إليك الشركة العنوان",
  },
};

/**
 * How an interview happens, with its place where the record gives one (ADR-0573): the address of an
 * in-person interview and the link of a video call. A place the mode does not use is never written —
 * the write guard refuses one, and a row that holds one anyway is not believed over its mode.
 */
export function interviewHow(
  mode: ApplicantInterviewMode,
  language: BuiltinNoticeLanguage,
  place: InterviewPlace | null | undefined,
): string {
  if (mode === "in_person" && place?.location != null) {
    return language === "ar" ? `حضوريًا في: ${place.location}` : `in person at: ${place.location}`;
  }
  if (mode === "video" && place?.meetingLink != null) {
    return language === "ar"
      ? `عبر مكالمة فيديو على الرابط: ${place.meetingLink}`
      : `by video call, at this link: ${place.meetingLink}`;
  }
  return APPLICANT_MODE[language][mode];
}

/** The Intl locale a time is written in: Arabic with the Western digits the console uses by default. */
const INTL_LOCALE: Readonly<Record<BuiltinNoticeLanguage, string>> = {
  en: "en-GB",
  ar: "ar-u-nu-latn",
};

/**
 * An interview's time in the company's zone, with the zone named so an applicant elsewhere can
 * convert it. A zone this runtime does not know is UTC, named as such — never a guess.
 */
export function formatInterviewTime(
  at: Date,
  language: BuiltinNoticeLanguage,
  timeZone: string | null,
): string {
  const write = (zone: string): string =>
    `${new Intl.DateTimeFormat(INTL_LOCALE[language], { dateStyle: "full", timeStyle: "short", timeZone: zone }).format(at)} (${zone})`;
  if (timeZone !== null && timeZone.trim() !== "") {
    try {
      return write(timeZone.trim());
    } catch {
      // An unknown zone falls through to UTC.
    }
  }
  return write("UTC");
}

/** A calendar day (`YYYY-MM-DD`) written out, with no zone: a day kept until is not an instant. */
export function formatNoticeDay(day: string, language: BuiltinNoticeLanguage): string {
  return new Intl.DateTimeFormat(INTL_LOCALE[language], {
    dateStyle: "long",
    timeZone: "UTC",
  }).format(new Date(`${day}T00:00:00.000Z`));
}

function companyOf(ctx: NoticeReadContext, language: BuiltinNoticeLanguage): string {
  return ctx.companyName ?? (language === "ar" ? "الشركة" : "the company");
}

function openingOf(title: string | null, language: BuiltinNoticeLanguage): string {
  if (title !== null) return language === "ar" ? `«${title}»` : `“${title}”`;
  return language === "ar" ? "الوظيفة التي تقدّمت لها" : "the role you applied for";
}

const ACKNOWLEDGEMENT_KIND: BuiltinNoticeKind = {
  producer: "careers_applicant",
  reader: { kind: "applicant", offersWithdrawal: () => true },
  copies: { email: false, sms: false, push_mobile: false },
  read: (correlationId, language, ctx) => {
    const n = parseAcknowledgement(correlationId);
    if (n === null) return null;
    const company = companyOf(ctx, language);
    const opening = openingOf(n.openingTitle, language);
    if (language === "ar") {
      return {
        title: n.openingTitle === null ? "استلمنا طلبك" : `استلمنا طلبك: ${n.openingTitle}`,
        detail: `شكرًا لتقدّمك لوظيفة ${opening} لدى ${company}. وصل طلبك إلى المسؤولين عن مراجعته، وستتواصل معك ${company} بشأن الخطوات التالية. لا حاجة إلى التقديم مرة أخرى.`,
        href: null,
      };
    }
    return {
      title:
        n.openingTitle === null
          ? "We received your application"
          : `We received your application: ${n.openingTitle}`,
      detail: `Thank you for applying for ${opening} at ${company}. Your application has reached the people who review it, and ${company} will be in touch about what happens next. You do not need to apply again.`,
      href: null,
    };
  },
};

const INTERVIEW_KIND: BuiltinNoticeKind = {
  producer: "careers_applicant",
  reader: { kind: "applicant", offersWithdrawal: () => false },
  copies: { email: false, sms: false, push_mobile: false },
  read: (correlationId, language, ctx) => {
    const n = parseInterview(correlationId);
    if (n === null) return null;
    const company = companyOf(ctx, language);
    const opening = openingOf(n.openingTitle, language);
    const when = formatInterviewTime(n.at, language, ctx.timeZone);
    const how = interviewHow(n.mode, language, ctx.interviewPlace);
    const suffix = n.openingTitle === null ? "" : `: ${n.openingTitle}`;
    if (language === "ar") {
      switch (n.stage) {
        case "invited":
          return {
            title: `دعوة إلى مقابلة${suffix}`,
            detail: `تودّ ${company} إجراء مقابلة معك بخصوص وظيفة ${opening}. الموعد: ${when}. الطريقة: ${how}. إن لم يناسبك الموعد، تواصل مع ${company} لترتيب موعد آخر.`,
            href: null,
          };
        case "moved":
          return {
            title: `تغيّر موعد مقابلتك${suffix}`,
            detail: `غيّرت ${company} موعد مقابلتك بخصوص وظيفة ${opening} إلى ${when}، ${how}.`,
            href: null,
          };
        case "cancelled":
          return {
            title: `أُلغيت مقابلتك${suffix}`,
            detail: `ألغت ${company} مقابلتك بخصوص وظيفة ${opening} التي كانت مقررة في ${when}. ستتواصل معك ${company} إن أعادت ترتيبها.`,
            href: null,
          };
        case "updated":
          return {
            title: `تفاصيل مقابلتك${suffix}`,
            detail: `حدّثت ${company} تفاصيل مقابلتك بخصوص وظيفة ${opening}. الموعد كما هو: ${when}. الطريقة: ${how}.`,
            href: null,
          };
      }
    }
    switch (n.stage) {
      case "invited":
        return {
          title: `Interview invitation${suffix}`,
          detail: `${capitalise(company)} would like to interview you for ${opening}. When: ${when}. How: ${how}. If the time does not suit you, contact ${company} to arrange another.`,
          href: null,
        };
      case "moved":
        return {
          title: `Your interview has moved${suffix}`,
          detail: `${capitalise(company)} has moved your interview for ${opening} to ${when}, ${how}.`,
          href: null,
        };
      case "cancelled":
        return {
          title: `Your interview has been cancelled${suffix}`,
          detail: `${capitalise(company)} has cancelled your interview for ${opening} that was planned for ${when}. ${capitalise(company)} will contact you if it is rearranged.`,
          href: null,
        };
      case "updated":
        return {
          title: `Details of your interview${suffix}`,
          detail: `${capitalise(company)} has updated the details of your interview for ${opening}. The time is unchanged: ${when}. How: ${how}.`,
          href: null,
        };
    }
  },
};

const DECISION_KIND: BuiltinNoticeKind = {
  producer: "careers_applicant",
  // An offer is the one decision after which the company is about to employ them; a link that removes
  // their details then would be an odd thing to hand them, and the hire keeps the record regardless.
  reader: {
    kind: "applicant",
    offersWithdrawal: (correlationId) => parseDecision(correlationId)?.decision !== "offer",
  },
  copies: { email: false, sms: false, push_mobile: false },
  read: (correlationId, language, ctx) => {
    const n = parseDecision(correlationId);
    if (n === null) return null;
    const text = decisionText(n, language, ctx);
    if (text === null || n.interviewsCancelled === 0) return text;
    // The interviews the decision cancelled, said here rather than in a cancellation each (ADR-0573).
    return {
      ...text,
      detail: `${text.detail} ${interviewsCancelledSentence(n.interviewsCancelled, language, ctx)}`,
    };
  },
};

/** The sentence a decision adds when it cancelled the interviews still booked for the application. */
function interviewsCancelledSentence(
  count: number,
  language: BuiltinNoticeLanguage,
  ctx: NoticeReadContext,
): string {
  const company = companyOf(ctx, language);
  if (language === "ar") {
    return count === 1
      ? `كما ألغت ${company} المقابلة التي كانت محجوزة معك لهذه الوظيفة.`
      : `كما ألغت ${company} المقابلات التي كانت محجوزة معك لهذه الوظيفة.`;
  }
  return count === 1
    ? `The interview that was booked with you for this role is cancelled.`
    : `The ${count.toString()} interviews that were booked with you for this role are cancelled.`;
}

function decisionText(
  n: NonNullable<ReturnType<typeof parseDecision>>,
  language: BuiltinNoticeLanguage,
  ctx: NoticeReadContext,
): NoticeText | null {
  const company = companyOf(ctx, language);
  const opening = openingOf(n.openingTitle, language);
  const suffix = n.openingTitle === null ? "" : `: ${n.openingTitle}`;
  if (language === "ar") {
    switch (n.decision) {
      case "not_selected":
        return {
          title: `بخصوص طلبك${suffix}`,
          detail: `شكرًا لاهتمامك بوظيفة ${opening} لدى ${company}. بعد مراجعة طلبك، لن تمضي ${company} فيه لهذه الوظيفة.`,
          href: null,
        };
      case "pooled":
        return {
          title: "سنحتفظ بطلبك لوظائف أخرى",
          detail: `لن تمضي ${company} في طلبك لوظيفة ${opening} في الوقت الحالي، وكما وافقت، ستحتفظ ببياناتك للنظر فيها لوظائف أخرى حتى ${formatNoticeDay(n.keptUntil ?? "", language)}، ثم تُحذف.`,
          href: null,
        };
      case "offer":
        return {
          title: `أخبار سارة بخصوص طلبك${suffix}`,
          detail: `تودّ ${company} أن تقدّم لك عرضًا لوظيفة ${opening}. ستتواصل معك ${company} بالتفاصيل.`,
          href: null,
        };
    }
  }
  switch (n.decision) {
    case "not_selected":
      return {
        title: `About your application${suffix}`,
        detail: `Thank you for your interest in ${opening} at ${company}. After reviewing your application, ${company} will not be taking it further for this role.`,
        href: null,
      };
    case "pooled":
      return {
        title: "Your application is being kept for other roles",
        detail: `${capitalise(company)} will not be taking your application for ${opening} further for now and, as you agreed, will keep your details for other openings until ${formatNoticeDay(n.keptUntil ?? "", language)}. After that they are removed.`,
        href: null,
      };
    case "offer":
      return {
        title: `Good news about your application${suffix}`,
        detail: `${capitalise(company)} would like to make you an offer for ${opening}. ${capitalise(company)} will contact you with the details.`,
        href: null,
      };
  }
}

function capitalise(s: string): string {
  return s.length === 0 ? s : `${s.charAt(0).toUpperCase()}${s.slice(1)}`;
}

/**
 * Total over the built-in template ids — the extension point. A producer adding a notice kind adds
 * its id to `BUILTIN_NOTICE_TEMPLATE_IDS` and its entry here, and the compiler refuses the one
 * without the other.
 */
export const BUILTIN_NOTICE_KINDS: Readonly<Record<BuiltinNoticeTemplateId, BuiltinNoticeKind>> = {
  [DESIGN_APPROVED]: designKind("approved"),
  [DESIGN_REJECTED]: designKind("rejected"),
  [CHAT_MENTION_TEMPLATE]: CHAT_MENTION_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.jobFailed]: JOB_FAILED_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.unusualEntries]: UNUSUAL_ENTRIES_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.billingBand]: BILLING_BAND_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.einvoiceRejected]: EINVOICE_REJECTED_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.pvDeadline]: PV_DEADLINE_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.lotBalanceDrift]: LOT_DRIFT_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.activityDue]: ACTIVITY_DUE_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.reportDelivered]: REPORT_DELIVERED_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.reportRunRefused]: REPORT_RUN_REFUSED_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.declaredReportReady]: DECLARED_REPORT_READY_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.packTenancyLapsed]: PACK_TENANCY_LAPSED_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.packReminder]: PACK_REMINDER_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.subjectAccessDeadline]: SUBJECT_ACCESS_DEADLINE_KIND,
  [SUBJECT_ACCESS_NOTICE_TEMPLATES.extensionNotice]: SUBJECT_ACCESS_EXTENSION_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.bankFeed]: BANK_FEED_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.payslipReady]: PAYSLIP_READY_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.deviceTokenMoved]: DEVICE_TOKEN_MOVED_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.erasureReview]: ERASURE_REVIEW_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.paymentDispute]: PAYMENT_DISPUTE_KIND,
  [AUTOMATION_NOTICE_TEMPLATES.payrollLinkStale]: PAYROLL_LINK_STALE_KIND,
  [RECRUITING_NOTICE_TEMPLATES.applicationReceived]: APPLICATION_RECEIVED_KIND,
  [APPLICANT_NOTICE_TEMPLATES.acknowledgement]: ACKNOWLEDGEMENT_KIND,
  [APPLICANT_NOTICE_TEMPLATES.interview]: INTERVIEW_KIND,
  [APPLICANT_NOTICE_TEMPLATES.decision]: DECISION_KIND,
};

// ── Composing a message ───────────────────────────────────────────────────────────────────────────

/** Where a person changes which notices reach them by email and text (built by a sibling slice). */
export const NOTIFICATION_SETTINGS_PATH = "/account/notifications";
/** Where a notice with no page of its own is read. */
export const NOTIFICATIONS_PATH = "/notifications";

export interface SenderIdentity {
  /** The display name before the platform's sending address, or null for the sender's own. */
  readonly fromName: string | null;
  readonly replyTo: string | null;
}

export const NO_SENDER_IDENTITY: SenderIdentity = { fromName: null, replyTo: null };

export interface NoticeMessageInput {
  readonly text: NoticeText;
  readonly language: BuiltinNoticeLanguage;
  readonly category: ContentCategory;
  /** `--console-url`, without a trailing slash; null leaves every link out rather than broken. */
  readonly consoleUrl: string | null;
  readonly sender: SenderIdentity;
  /**
   * The recipient's RFC 8058 one-click unsubscribe link for this category and channel (ADR-0572), or
   * null when none can be made — no `--console-url`, no credential pepper, or a recipient who is not
   * a person. Absent and null mean the same: the header then points at the settings page, as before.
   */
  readonly unsubscribeUrl?: string | null;
}

const FRAME: Readonly<
  Record<
    BuiltinNoticeLanguage,
    {
      readonly open: string;
      readonly noLink: string;
      readonly manage: string;
      readonly always: string;
      readonly sentBy: (name: string) => string;
    }
  >
> = {
  en: {
    open: "Open it in the console:",
    noLink: "Open the console to read it.",
    manage: "Change which notices you receive by email or text:",
    always: "This kind of notice is always sent, because it concerns work you are responsible for.",
    sentBy: (name) => `Sent for ${name}.`,
  },
  ar: {
    open: "افتحه في وحدة التحكم:",
    noLink: "افتح وحدة التحكم لقراءته.",
    manage: "غيّر الإشعارات التي تصلك بالبريد الإلكتروني أو الرسائل النصية:",
    always: "يُرسل هذا النوع من الإشعارات دائمًا لأنه يتعلق بعمل أنت مسؤول عنه.",
    sentBy: (name) => `أُرسل نيابةً عن ${name}.`,
  },
};

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** An absolute console link, or null when no console URL is configured. */
export function consoleLink(consoleUrl: string | null, path: string | null): string | null {
  if (consoleUrl === null || path === null || !path.startsWith("/") || path.startsWith("//"))
    return null;
  return `${consoleUrl.replace(/\/+$/, "")}${path}`;
}

/** An email: a subject, a plain body, an escaped HTML body, and the tenant's sender identity. */
export function composeNoticeEmail(input: NoticeMessageInput): DispatchContent {
  const frame = FRAME[input.language];
  const link = consoleLink(input.consoleUrl, input.text.href ?? NOTIFICATIONS_PATH);
  const settings = consoleLink(input.consoleUrl, NOTIFICATION_SETTINGS_PATH);
  // A notice in a category nobody may opt out of offers no way to opt out: pointing at a settings
  // page that cannot turn it off would be a remedy that does not work (ADR-0334).
  const suppressible = isCategorySuppressible(input.category);
  const footer = suppressible
    ? settings !== null
      ? `${frame.manage} ${settings}`
      : null
    : frame.always;
  const sentBy = input.sender.fromName !== null ? frame.sentBy(input.sender.fromName) : null;

  const plain = [
    input.text.title,
    "",
    input.text.detail,
    "",
    link !== null ? `${frame.open} ${link}` : frame.noLink,
    "",
    "--",
    ...(sentBy !== null ? [sentBy] : []),
    ...(footer !== null ? [footer] : []),
  ].join("\n");

  const dir = input.language === "ar" ? "rtl" : "ltr";
  const para = (s: string): string => `<p>${escapeHtml(s)}</p>`;
  const anchor = (href: string, label: string): string =>
    `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
  const html =
    `<!doctype html><html lang="${input.language}" dir="${dir}"><body>` +
    `<h1 style="font-size:18px">${escapeHtml(input.text.title)}</h1>` +
    para(input.text.detail) +
    (link !== null ? `<p>${anchor(link, frame.open.replace(/:$/, ""))}</p>` : para(frame.noLink)) +
    `<hr><p style="font-size:12px;color:#666">` +
    (sentBy !== null ? `${escapeHtml(sentBy)}<br>` : "") +
    (suppressible
      ? settings !== null
        ? anchor(settings, frame.manage.replace(/:$/, ""))
        : ""
      : escapeHtml(frame.always)) +
    `</p></body></html>`;

  return {
    subject: input.text.title,
    body: plain,
    htmlBody: html,
    sender: input.sender,
    ...(suppressible ? unsubscribeHeaders(input.unsubscribeUrl ?? null, settings) : {}),
  };
}

/**
 * The unsubscribe headers for a suppressible notice. With a one-click link (ADR-0572), RFC 8058's
 * pair: `List-Unsubscribe` names **only** that HTTPS link — the RFC allows exactly one HTTPS URI in
 * the header, and a provider would POST to whichever it found, so the settings page stays in the
 * footer and not beside it — and `List-Unsubscribe-Post` says the link takes a one-click POST.
 * Without one, ADR-0568's header pointing at the settings page, which a person can follow and a
 * provider cannot act on; with neither, no header.
 */
export function unsubscribeHeaders(
  oneClickUrl: string | null,
  settingsUrl: string | null,
): { readonly headers?: readonly { readonly name: string; readonly value: string }[] } {
  if (oneClickUrl !== null && oneClickUrl.startsWith("https://")) {
    return {
      headers: [
        { name: "List-Unsubscribe", value: `<${oneClickUrl}>` },
        { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
      ],
    };
  }
  return settingsUrl !== null
    ? { headers: [{ name: "List-Unsubscribe", value: `<${settingsUrl}>` }] }
    : {};
}

/**
 * A text message: the company's name, the title and one link. The detail is left out on purpose — a
 * message past one segment costs more, and the console page says the rest.
 */
export function composeNoticeSms(input: NoticeMessageInput): DispatchContent {
  const link = consoleLink(input.consoleUrl, input.text.href ?? NOTIFICATIONS_PATH);
  const prefix = input.sender.fromName !== null ? `${input.sender.fromName}: ` : "";
  return {
    subject: "",
    body: `${prefix}${input.text.title}${link !== null ? ` ${link}` : ""}`,
    htmlBody: null,
  };
}

export interface ApplicantMessageInput {
  readonly text: NoticeText;
  readonly language: BuiltinNoticeLanguage;
  readonly sender: SenderIdentity;
  /**
   * Whether this message offers the applicant a way to withdraw their consent, and the signed link
   * when one could be built (`--console-url` and a credential pepper). `null` link with the offer on:
   * the message tells them to write to the company instead, which is still a way to withdraw.
   */
  readonly withdrawal: { readonly link: string | null } | null;
  /** Why the message came, for the footer: an application (the default) or an access request (ADR-0600). */
  readonly footer?: "application" | "access_request";
}

const APPLICANT_FRAME: Readonly<
  Record<
    BuiltinNoticeLanguage,
    {
      readonly withdrawLink: (company: string, link: string) => string;
      readonly withdrawWrite: (company: string) => string;
      readonly replies: (company: string) => string;
      readonly noReplies: (company: string) => string;
      readonly why: (company: string) => string;
      readonly whyAccess: (company: string) => string;
      readonly theCompany: string;
    }
  >
> = {
  en: {
    withdrawLink: (c, link) =>
      `If you would rather ${c} did not keep your details, you can withdraw your consent here and they will be removed: ${link}`,
    withdrawWrite: (c) =>
      `If you would rather ${c} did not keep your details, write to ${c} and ask for them to be removed.`,
    replies: (c) => `You can reply to this message to reach ${c}.`,
    noReplies: (c) => `Replies to this message are not read; contact ${c} directly.`,
    why: (c) => `You are receiving this because you applied to ${c} through its careers page.`,
    whyAccess: (c) =>
      `You are receiving this because you asked ${c} for access to your personal data.`,
    theCompany: "the company",
  },
  ar: {
    withdrawLink: (c, link) =>
      `إن كنت تفضّل ألّا تحتفظ ${c} ببياناتك، يمكنك سحب موافقتك من هنا وستُحذف بياناتك: ${link}`,
    withdrawWrite: (c) => `إن كنت تفضّل ألّا تحتفظ ${c} ببياناتك، راسل ${c} واطلب حذفها.`,
    replies: (c) => `يمكنك الرد على هذه الرسالة للتواصل مع ${c}.`,
    noReplies: (c) => `لا تُقرأ الردود على هذه الرسالة؛ تواصل مع ${c} مباشرةً.`,
    why: (c) => `تصلك هذه الرسالة لأنك تقدّمت إلى ${c} عبر صفحة الوظائف لديها.`,
    whyAccess: (c) => `تصلك هذه الرسالة لأنك طلبت من ${c} الاطلاع على بياناتك الشخصية.`,
    theCompany: "الشركة",
  },
};

/**
 * An applicant's email (ADR-0571): the message, the withdrawal offer where it applies, and a footer
 * that says why it came and whether a reply reaches anyone. No console link — an applicant has no
 * console — and no `List-Unsubscribe`: the message is about their own application, and the remedy for
 * not wanting the company to hold their details is the withdrawal, which the body offers.
 */
export function composeApplicantEmail(input: ApplicantMessageInput): DispatchContent {
  const frame = APPLICANT_FRAME[input.language];
  const company = input.sender.fromName ?? frame.theCompany;
  const withdrawal =
    input.withdrawal === null
      ? null
      : input.withdrawal.link !== null
        ? frame.withdrawLink(company, input.withdrawal.link)
        : frame.withdrawWrite(company);
  const replies = input.sender.replyTo !== null ? frame.replies(company) : frame.noReplies(company);
  const why = input.footer === "access_request" ? frame.whyAccess(company) : frame.why(company);
  const plain = [
    input.text.title,
    "",
    input.text.detail,
    ...(withdrawal !== null ? ["", withdrawal] : []),
    "",
    "--",
    why,
    replies,
  ].join("\n");

  const dir = input.language === "ar" ? "rtl" : "ltr";
  const para = (t: string): string => `<p>${escapeHtml(t)}</p>`;
  let withdrawalHtml = "";
  if (input.withdrawal !== null) {
    withdrawalHtml =
      input.withdrawal.link !== null
        ? `<p>${escapeHtml(frame.withdrawLink(company, "").replace(/:\s*$/, ""))}: <a href="${escapeHtml(input.withdrawal.link)}">${escapeHtml(input.withdrawal.link)}</a></p>`
        : para(frame.withdrawWrite(company));
  }
  const html =
    `<!doctype html><html lang="${input.language}" dir="${dir}"><body>` +
    `<h1 style="font-size:18px">${escapeHtml(input.text.title)}</h1>` +
    para(input.text.detail) +
    withdrawalHtml +
    `<hr><p style="font-size:12px;color:#666">${escapeHtml(why)}<br>${escapeHtml(replies)}</p>` +
    `</body></html>`;
  return { subject: input.text.title, body: plain, htmlBody: html, sender: input.sender };
}

// ── The drain's content source ────────────────────────────────────────────────────────────────────

export interface BuiltinNoticeContentOptions {
  readonly consoleUrl: string | null;
  readonly jobName: (jobId: string) => string | null;
  /**
   * The tenant's sender identity. A lookup that fails costs the identity, never the message: the
   * notice is sent under the sender's configured name.
   */
  readonly senderIdentity?: (tenantId: string) => Promise<SenderIdentity>;
  /**
   * The one-click unsubscribe link for one recipient, category and channel (ADR-0572), signed here at
   * send time so the token never enters the ledger; null when none can be made. Absent, every email
   * keeps ADR-0568's settings-page header.
   */
  readonly unsubscribeLink?: (target: {
    readonly tenantId: string;
    readonly userId: string;
    readonly category: ContentCategory;
    readonly channel: NotificationChannel;
  }) => string | null;
  /**
   * What an applicant's message needs at send time (ADR-0571). Absent, an applicant's message is not
   * rendered — and the drain records it dropped rather than sending a provider's identifier-only
   * notice to someone outside the company.
   */
  readonly applicant?: ApplicantContentOptions;
  /**
   * What a data subject's extension notice needs at send time (ADR-0600): the reason and the new
   * deadline, read from the request. Absent, the notice is not rendered and the drain records it dropped.
   */
  readonly requester?: RequesterContentOptions;
}

export interface RequesterContentOptions {
  /** The extension's facts from the request, or null when it carries none any more. */
  readonly extensionFacts: (
    tenantId: string,
    requestId: string,
  ) => Promise<ExtensionNoticeFacts | null>;
}

export interface ApplicantContentOptions {
  /**
   * The signed consent-withdrawal link for one candidate, or null when none can be built (no
   * `--console-url`, no credential pepper, no slug). Computed here, at send time, so the token is
   * never written into the ledger.
   */
  readonly withdrawalLink: (tenantId: string, candidateId: string) => Promise<string | null>;
  /** The company's time zone (`defaults.timezone`), or null. */
  readonly timeZone: (tenantId: string) => Promise<string | null>;
  /**
   * Where one interview happens, read from its record at send time (ADR-0573). Absent, or a read that
   * fails, costs the place and never the message: the email then says the company will send it.
   */
  readonly interviewPlace?: (
    tenantId: string,
    interviewId: string,
  ) => Promise<InterviewPlace | null>;
}

/**
 * Renders a built-in notice for email and text; answers `null` for any other template, so a caller
 * falls through to the tenant-template source (`delivery-content.ts`) unchanged.
 */
export function builtinNoticeContent(
  opts: BuiltinNoticeContentOptions,
): (
  dispatch: NotificationDispatch,
  recipient?: ContentRecipient,
) => Promise<DispatchContentResolution | null> {
  // The sender identity is a settings read, and a dispatch is now rendered once per recipient (the
  // language and the unsubscribe link are theirs): one read per dispatch object, not per recipient.
  const senders = new WeakMap<NotificationDispatch, Promise<SenderIdentity>>();
  const senderFor = (dispatch: NotificationDispatch): Promise<SenderIdentity> => {
    const known = senders.get(dispatch);
    if (known !== undefined) return known;
    const lookup = opts.senderIdentity;
    const pending =
      lookup === undefined
        ? Promise.resolve(NO_SENDER_IDENTITY)
        : lookup(dispatch.tenantId).catch((): SenderIdentity => NO_SENDER_IDENTITY);
    senders.set(dispatch, pending);
    return pending;
  };
  return async (dispatch, recipient) => {
    if (!isBuiltinNoticeTemplate(dispatch.templateId)) return null;
    if (dispatch.channel === "push_mobile") return pushContent(dispatch, opts.jobName);
    if (dispatch.channel !== "email" && dispatch.channel !== "sms") {
      return { kind: "not_rendered", reason: "channel_not_rendered_here" };
    }
    const kind = BUILTIN_NOTICE_KINDS[dispatch.templateId];
    // The recipient's own language first (ADR-0572), then the tenant's the dispatch was recorded in,
    // then English: a person who chose a language reads it whichever company the notice is from.
    const language = recipientLanguage(recipient, dispatch.locale);
    const sender = await senderFor(dispatch);
    if (kind.reader.kind === "applicant") {
      return applicantContent(opts.applicant, dispatch, kind.reader, kind, language, sender);
    }
    if (kind.reader.kind === "requester") {
      return requesterContent(opts.requester, dispatch, kind, language, sender);
    }
    const text = kind.read(dispatch.correlationId, language, {
      jobName: opts.jobName,
      companyName: sender.fromName,
      timeZone: null,
    });
    // A correlation id this build cannot read is sent as the provider's identifier-only notice, as
    // the inbox shows such a notice by its template name rather than guessing at it.
    if (text === null) return { kind: "not_rendered", reason: "template_unreadable" };
    const unsubscribeUrl =
      dispatch.channel === "email" &&
      recipient?.userId !== undefined &&
      recipient.userId !== null &&
      opts.unsubscribeLink !== undefined
        ? safeLink(
            () =>
              opts.unsubscribeLink?.({
                tenantId: dispatch.tenantId,
                userId: recipient.userId ?? "",
                category: dispatch.category,
                channel: dispatch.channel,
              }) ?? null,
          )
        : null;
    const input: NoticeMessageInput = {
      text,
      language,
      category: dispatch.category,
      consoleUrl: opts.consoleUrl,
      sender,
      unsubscribeUrl,
    };
    return {
      kind: "rendered",
      content: dispatch.channel === "email" ? composeNoticeEmail(input) : composeNoticeSms(input),
    };
  };
}

/** A link that cannot be built costs the link, never the message. */
function safeLink(build: () => string | null): string | null {
  try {
    return build();
  } catch {
    return null;
  }
}

/** The language a notice is written in for one recipient: theirs, then the dispatch's, then English. */
export function recipientLanguage(
  recipient: ContentRecipient | undefined,
  dispatchLocale: string,
): BuiltinNoticeLanguage {
  return noticeLanguageOf(recipient?.locale) ?? noticeLanguageOf(dispatchLocale) ?? "en";
}

/**
 * An applicant's message: email only, and only to the candidate its audience names. Every way of not
 * rendering it answers `not_rendered`, which the drain turns into a recorded drop for an applicant —
 * never the provider's identifier-only notice, which to someone outside the company is a message
 * from nobody about nothing.
 */
async function applicantContent(
  opts: ApplicantContentOptions | undefined,
  dispatch: NotificationDispatch,
  reader: Extract<NoticeReader, { kind: "applicant" }>,
  kind: BuiltinNoticeKind,
  language: BuiltinNoticeLanguage,
  sender: SenderIdentity,
): Promise<DispatchContentResolution> {
  const audience = applicantAudienceOf(dispatch.audienceJson);
  if (dispatch.channel !== "email" || audience === null || opts === undefined) {
    return { kind: "not_rendered", reason: "channel_not_rendered_here" };
  }
  // A zone that cannot be read costs the zone, never the message: the time is then written in UTC.
  const timeZone = await opts.timeZone(dispatch.tenantId).catch((): string | null => null);
  const interviewId =
    dispatch.templateId === APPLICANT_NOTICE_TEMPLATES.interview
      ? (parseInterview(dispatch.correlationId)?.interviewId ?? null)
      : null;
  const interviewPlace =
    interviewId !== null && opts.interviewPlace !== undefined
      ? await opts
          .interviewPlace(dispatch.tenantId, interviewId)
          .catch((): InterviewPlace | null => null)
      : null;
  const text = kind.read(dispatch.correlationId, language, {
    jobName: () => null,
    companyName: sender.fromName,
    timeZone,
    interviewPlace,
  });
  if (text === null) return { kind: "not_rendered", reason: "template_unreadable" };
  let withdrawal: { readonly link: string | null } | null = null;
  if (reader.offersWithdrawal(dispatch.correlationId)) {
    // No link costs the link, never the message: the body then says to write to the company.
    const link = await opts
      .withdrawalLink(dispatch.tenantId, audience.candidateId)
      .catch((): string | null => null);
    withdrawal = { link };
  }
  return {
    kind: "rendered",
    content: composeApplicantEmail({ text, language, sender, withdrawal }),
  };
}

/**
 * A data subject's extension notice (ADR-0600): email only, to the request its audience names. Every way
 * of not rendering it answers `not_rendered`, which the drain records dropped — the facts cannot be
 * read, or the request no longer carries an extension.
 */
async function requesterContent(
  opts: RequesterContentOptions | undefined,
  dispatch: NotificationDispatch,
  kind: BuiltinNoticeKind,
  language: BuiltinNoticeLanguage,
  sender: SenderIdentity,
): Promise<DispatchContentResolution> {
  const audience = requesterAudienceOf(dispatch.audienceJson);
  if (dispatch.channel !== "email" || audience === null || opts === undefined) {
    return { kind: "not_rendered", reason: "channel_not_rendered_here" };
  }
  const extension = await opts
    .extensionFacts(dispatch.tenantId, audience.requestId)
    .catch((): ExtensionNoticeFacts | null => null);
  const text = kind.read(dispatch.correlationId, language, {
    jobName: () => null,
    companyName: sender.fromName,
    timeZone: null,
    extension,
  });
  if (text === null) return { kind: "not_rendered", reason: "template_unreadable" };
  return {
    kind: "rendered",
    content: composeApplicantEmail({
      text,
      language,
      sender,
      withdrawal: null,
      footer: "access_request",
    }),
  };
}

/**
 * A push copy (ADR-0579): never the notice's words. The content carries the fixed notice in the
 * dispatch's language (`web-push-notice.ts`, which the sender writes again itself) and the console
 * page the notice is about as the path the notification opens — read through the same parser the
 * inbox uses, so a correlation id this build cannot read opens the inbox rather than a guessed page.
 * Urgency is `high` for the kinds a text message is sent for, whose clock is measured in hours.
 * An applicant has no console and no browser subscribed to it, so their kinds are never rendered here.
 */
function pushContent(
  dispatch: NotificationDispatch,
  jobName: (jobId: string) => string | null,
): DispatchContentResolution {
  if (!isBuiltinNoticeTemplate(dispatch.templateId))
    return { kind: "not_rendered", reason: "channel_not_rendered_here" };
  const kind = BUILTIN_NOTICE_KINDS[dispatch.templateId];
  if (kind.reader.kind !== "member")
    return { kind: "not_rendered", reason: "channel_not_rendered_here" };
  const text = kind.read(dispatch.correlationId, "en", {
    jobName,
    companyName: null,
    timeZone: null,
  });
  const notice = WEB_PUSH_NOTICE[noticeLanguageOf(dispatch.locale) ?? "en"];
  return {
    kind: "rendered",
    content: {
      subject: notice.title,
      body: notice.body,
      htmlBody: null,
      push: { openPath: text?.href ?? null, urgency: kind.copies.sms ? "high" : "normal" },
    },
  };
}

/** The built-in notices first, then whatever source rendered everything else before. */
export function builtinFirst(
  builtin: (
    dispatch: NotificationDispatch,
    recipient?: ContentRecipient,
  ) => Promise<DispatchContentResolution | null>,
  fallback: DispatchContentSource,
): DispatchContentSource {
  return async (dispatch, recipient) =>
    (await builtin(dispatch, recipient)) ?? fallback(dispatch, recipient);
}

/**
 * The tenant's sender identity from its settings and its name: a configured display name wins, then
 * the company profile's name, then the tenant's registered name. A reply-to is only ever the one an
 * administrator set.
 */
export function senderIdentityFrom(input: {
  readonly emailFromName?: string | null;
  readonly emailReplyTo?: string | null;
  readonly companyName?: string | null;
  readonly tenantName?: string | null;
}): SenderIdentity {
  const pick = (...values: readonly (string | null | undefined)[]): string | null => {
    for (const v of values) {
      const t = typeof v === "string" ? v.trim() : "";
      if (t.length > 0) return t;
    }
    return null;
  };
  return {
    fromName: pick(input.emailFromName, input.companyName, input.tenantName),
    replyTo: pick(input.emailReplyTo),
  };
}
