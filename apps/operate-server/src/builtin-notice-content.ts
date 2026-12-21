import type { ContentCategory, NotificationDispatch } from "@crossengin/notifications";
import { isCategorySuppressible } from "@crossengin/notifications";

import {
  AUTOMATION_NOTICE_TEMPLATES,
  automationNoticeContent,
  type AutomationNoticeContent,
} from "./automation-notices.js";
import type { DispatchContentResolution, DispatchContentSource } from "./delivery-content.js";
import type { DispatchContent } from "./delivery-senders.js";
import { RECRUITING_NOTICE_TEMPLATES, recruitingNoticeContent } from "./recruiting-notices.js";
import { CHAT_MENTION_TEMPLATE, chatNoticeContent } from "./team-chat-model.js";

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
  | "careers_application";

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
  RECRUITING_NOTICE_TEMPLATES.applicationReceived,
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
}

export interface BuiltinNoticeKind {
  readonly producer: NoticeProducer;
  /**
   * Which copies of the in-app notice are recorded. Email for every kind; a text message only where
   * a few hours matter and a person may not be at a screen — a regulatory reporting deadline and a
   * tax authority's rejection of an e-invoice — because a message costs money per segment and an
   * interruption on a phone is a stronger claim on someone's attention than an inbox line.
   */
  readonly copies: { readonly email: boolean; readonly sms: boolean };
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
    copies: { email: true, sms: false },
    read: (correlationId, language) => {
      if (correlationId === null || correlationId.length === 0) return null;
      if (language === "ar") {
        return decision === "approved"
          ? {
              title: "تمت الموافقة على تصميم قدّمته",
              detail: "وافق المراجع على تصميم نظام قدّمته. افتح الإشعارات في وحدة التحكم لمعرفة التفاصيل وتفعيله.",
              href: "/notifications",
            }
          : {
              title: "رُفض تصميم قدّمته",
              detail: "رفض المراجع تصميم نظام قدّمته. افتح الإشعارات في وحدة التحكم لقراءة ملاحظاته.",
              href: "/notifications",
            };
      }
      return decision === "approved"
        ? {
            title: "A design you submitted was approved",
            detail: "A reviewer approved a system design you submitted. Open your notifications in the console to see it and activate it.",
            href: "/notifications",
          }
        : {
            title: "A design you submitted was rejected",
            detail: "A reviewer rejected a system design you submitted. Open your notifications in the console to read their notes.",
            href: "/notifications",
          };
    },
  };
}

const CHAT_MENTION_KIND: BuiltinNoticeKind = {
  producer: "team_chat_mention",
  copies: { email: true, sms: false },
  read: (correlationId, language) => {
    const en = chatNoticeContent(CHAT_MENTION_TEMPLATE, correlationId);
    if (en === null || language === "en") return en;
    const kind = parts(correlationId)[0];
    const where = kind === "direct" ? "رسالة مباشرة" : kind === "record" ? "نقاش على سجل" : "قناة";
    return { title: `ورد ذكرك في ${where}`, detail: "افتح المحادثة لقراءة الرسالة.", href: en.href };
  },
};

const JOB_FAILED_KIND: BuiltinNoticeKind = {
  producer: "job_failure",
  copies: { email: true, sms: false },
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
  copies: { email: true, sms: false },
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

const BILLING_MODULE_AR: Readonly<Record<string, string>> = {
  erp_core: "نظام تخطيط الموارد الأساسي",
  erp_industry_pack: "حزمة القطاع",
  crm_pharma: "نظام إدارة علاقات العملاء الدوائي",
};

const BILLING_BAND_KIND: BuiltinNoticeKind = {
  producer: "billing_band",
  copies: { email: true, sms: false },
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
  copies: { email: true, sms: true },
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
  copies: { email: true, sms: true },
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

const LOT_DRIFT_KIND: BuiltinNoticeKind = {
  producer: "scheduled_job_notice",
  copies: { email: true, sms: false },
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

const ACTIVITY_DUE_KIND: BuiltinNoticeKind = {
  producer: "scheduled_job_notice",
  copies: { email: true, sms: false },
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
 * A new application through the public careers page (ADR-0570). Email only: an applicant waits days,
 * not hours, so a text message would interrupt a recruiter for something an inbox carries as well.
 * The copy names the opening and never the applicant, exactly as the inbox does.
 */
const APPLICATION_RECEIVED_KIND: BuiltinNoticeKind = {
  producer: "careers_application",
  copies: { email: true, sms: false },
  read: (correlationId, language) => {
    const en = recruitingNoticeContent(RECRUITING_NOTICE_TEMPLATES.applicationReceived, correlationId);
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
  [RECRUITING_NOTICE_TEMPLATES.applicationReceived]: APPLICATION_RECEIVED_KIND,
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
  if (consoleUrl === null || path === null || !path.startsWith("/") || path.startsWith("//")) return null;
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
  const footer = suppressible ? (settings !== null ? `${frame.manage} ${settings}` : null) : frame.always;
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
    ...(suppressible && settings !== null
      ? { headers: [{ name: "List-Unsubscribe", value: `<${settings}>` }] }
      : {}),
  };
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

// ── The drain's content source ────────────────────────────────────────────────────────────────────

export interface BuiltinNoticeContentOptions {
  readonly consoleUrl: string | null;
  readonly jobName: (jobId: string) => string | null;
  /**
   * The tenant's sender identity. A lookup that fails costs the identity, never the message: the
   * notice is sent under the sender's configured name.
   */
  readonly senderIdentity?: (tenantId: string) => Promise<SenderIdentity>;
}

/**
 * Renders a built-in notice for email and text; answers `null` for any other template, so a caller
 * falls through to the tenant-template source (`delivery-content.ts`) unchanged.
 */
export function builtinNoticeContent(
  opts: BuiltinNoticeContentOptions,
): (dispatch: NotificationDispatch) => Promise<DispatchContentResolution | null> {
  return async (dispatch) => {
    if (!isBuiltinNoticeTemplate(dispatch.templateId)) return null;
    if (dispatch.channel !== "email" && dispatch.channel !== "sms") {
      return { kind: "not_rendered", reason: "channel_not_rendered_here" };
    }
    const language = noticeLanguageOf(dispatch.locale) ?? "en";
    const text = BUILTIN_NOTICE_KINDS[dispatch.templateId].read(dispatch.correlationId, language, {
      jobName: opts.jobName,
    });
    // A correlation id this build cannot read is sent as the provider's identifier-only notice, as
    // the inbox shows such a notice by its template name rather than guessing at it.
    if (text === null) return { kind: "not_rendered", reason: "template_unreadable" };
    let sender = NO_SENDER_IDENTITY;
    if (opts.senderIdentity !== undefined) {
      try {
        sender = await opts.senderIdentity(dispatch.tenantId);
      } catch {
        sender = NO_SENDER_IDENTITY;
      }
    }
    const input: NoticeMessageInput = {
      text,
      language,
      category: dispatch.category,
      consoleUrl: opts.consoleUrl,
      sender,
    };
    return {
      kind: "rendered",
      content: dispatch.channel === "email" ? composeNoticeEmail(input) : composeNoticeSms(input),
    };
  };
}

/** The built-in notices first, then whatever source rendered everything else before. */
export function builtinFirst(
  builtin: (dispatch: NotificationDispatch) => Promise<DispatchContentResolution | null>,
  fallback: DispatchContentSource,
): DispatchContentSource {
  return async (dispatch) => (await builtin(dispatch)) ?? fallback(dispatch);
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
