import { sha256 } from "@crossengin/crypto";

import type { DispatchInput } from "./notification-store.js";
import { EVERY_PERSON } from "./preference-routes.js";

/*
 * The notice a recruiter gets when somebody applies through a company's public careers page
 * (ADR-0570), in the shape ADR-0500 gave every notice background work raises: one row in the
 * ordinary ledger (`meta.notification_dispatches`), delivered by the drain, counted unread and
 * marked read like any other, with what its reader sees carried in the correlation id and turned
 * into a sentence at read time — the ledger stores no message text.
 *
 * Who is told: the holders of `recruiter`, the role the pack declares for the people who work the
 * pipeline. Not the opening's hiring manager, because `JobOpening.hiring_manager_id` names an
 * `Employee` and an employee carries no link to a login — finding one by matching a work email to
 * a `meta.users` address would be an inference, and a notice sent on an inference goes to whoever
 * happens to hold the address. Not `erp_admin` or `hr_manager` either, although both hold the
 * pipeline: they hold everything, and an administrator told of every applicant stops reading the
 * inbox. A company that wants its HR people told grants them `recruiter` as a secondary role
 * (ADR-0369 makes a secondary role count), which is a choice the company makes and can see.
 *
 * Only an application the **public intake** wrote is announced. One a recruiter types into the
 * console needs no notice — the person who would be told is the person who did it.
 *
 * What the notice carries: the application's id, the opening's id and the opening's title. Never the
 * applicant's name or contact details — those are behind the application's own field grants, and a
 * notice is read by everyone holding the role. The title is the one piece of text, and it is safe to
 * carry for a reason particular to this notice: it is raised only for an opening the careers page
 * listed, so its title was already published to anyone on the internet. It is base64url-encoded so a
 * colon in a title cannot break the grammar, and cut to fit: the ledger's reader parses a dispatch
 * through `NotificationDispatchSchema`, whose `correlationId` is at most 128 characters, so a longer
 * id would be stored and then make the row unreadable to the drain and the inbox alike.
 */

export const RECRUITING_NOTICE_TEMPLATES = Object.freeze({
  applicationReceived: "recruiting.application_received",
} as const);

export const RECRUITING_NOTICE_TEMPLATE_VERSION = "1.0.0";

/** The roles told of a new public application. See the module comment for why only this one. */
export const RECRUITING_NOTICE_ROLES: readonly string[] = Object.freeze(["recruiter"]);

/** The most characters of an opening's title a notice carries; the opening page has the rest. */
export const RECRUITING_NOTICE_TITLE_CHARS = 120;

/**
 * The longest correlation id the ledger can read back: `NotificationDispatchSchema.correlationId` is
 * `max(128)`, and that parse runs on every read of the row. Restated rather than imported because the
 * schema does not export the bound; the test pins the two together.
 */
export const DISPATCH_CORRELATION_ID_MAX = 128;

const REQUESTING_SYSTEM = "operate-server.careers";
const DISPATCH_ID_HEX = 32;
/** A record id as the ledger carries one: what the intake and the stores mint, and what a caller may supply. */
export const NOTICE_RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const RECORD_ID = NOTICE_RECORD_ID;
const BASE64URL = /^[A-Za-z0-9_-]{0,1000}$/;

export interface ApplicationReceivedNotice {
  readonly applicationId: string;
  readonly openingId: string;
  /** The opening's title as the careers page listed it, or null when it had none. */
  readonly openingTitle: string | null;
}

/**
 * The title, cut by whole characters until its encoding fits `budget`; empty when nothing fits.
 * Exported for the applicant's own notices (ADR-0571), which carry the same published title the same
 * way, so the two cannot come to encode one title differently.
 */
export function encodeNoticeTitle(title: string | null, budget: number): string {
  if (title === null || budget <= 0) return "";
  const chars = [...title.trim()].slice(0, RECRUITING_NOTICE_TITLE_CHARS);
  for (let n = chars.length; n > 0; n -= 1) {
    const encoded = Buffer.from(chars.slice(0, n).join("").trim(), "utf8").toString("base64url");
    if (encoded.length <= budget) return encoded;
  }
  return "";
}

/** The title a correlation id carries, or null for none or for one this build will not show. */
export function decodeNoticeTitle(encoded: string): string | null {
  if (encoded === "") return null;
  if (!BASE64URL.test(encoded)) return null;
  const text = Buffer.from(encoded, "base64url").toString("utf8").trim();
  // A control character in a title is not something a reader should be shown verbatim.
  if (text === "" || /[\u0000-\u001f\u007f]/.test(text)) return null;
  return text;
}

/** The ledger key: one notice per application per role, so a retry or a second call is a no-op. */
export function applicationReceivedIdempotencyKey(applicationId: string, roleSlug: string): string {
  return `${RECRUITING_NOTICE_TEMPLATES.applicationReceived}:${roleSlug}:${applicationId}`;
}

/**
 * One notice per notified role, addressed to the role in this tenant: the drain resolves the role to
 * its active members when it delivers, so somebody granted `recruiter` before the drain runs is told
 * and somebody whose membership was revoked is not.
 */
export function buildApplicationReceivedDispatches(
  tenantId: string,
  notice: ApplicationReceivedNotice,
  now: string,
  roles: readonly string[] = RECRUITING_NOTICE_ROLES,
): readonly DispatchInput[] {
  if (!RECORD_ID.test(notice.applicationId) || !RECORD_ID.test(notice.openingId)) {
    throw new Error("an application notice needs the application's and the opening's record ids");
  }
  const prefix = `${notice.applicationId}:${notice.openingId}:`;
  if (prefix.length > DISPATCH_CORRELATION_ID_MAX) {
    throw new Error(
      "an application notice's record ids are too long for the ledger's correlation id",
    );
  }
  const correlationId =
    prefix + encodeNoticeTitle(notice.openingTitle, DISPATCH_CORRELATION_ID_MAX - prefix.length);
  return [...new Set(roles)].map((roleSlug) => {
    const idempotencyKey = applicationReceivedIdempotencyKey(notice.applicationId, roleSlug);
    return {
      // Deterministic, like every other notice's: the id follows the key, and the ledger's
      // UNIQUE (tenant_id, idempotency_key) is what makes a second recording a no-op.
      id: `disp_${sha256(idempotencyKey).slice(0, DISPATCH_ID_HEX)}`,
      tenantId,
      templateId: RECRUITING_NOTICE_TEMPLATES.applicationReceived,
      templateVersion: RECRUITING_NOTICE_TEMPLATE_VERSION,
      locale: "en",
      channel: "in_app",
      category: "system_notice",
      priority: "normal",
      audienceJson: { kind: "role_in_tenant", tenantId, roleSlug },
      variablesSha256: sha256(
        JSON.stringify([RECRUITING_NOTICE_TEMPLATES.applicationReceived, correlationId]),
      ),
      correlationId,
      idempotencyKey,
      status: "queued",
      queuedAt: now,
      startedAt: null,
      completedAt: null,
      recipientCount: 1,
      deliveredCount: 0,
      failedCount: 0,
      suppressedCount: 0,
      cancelledReason: null,
      // A visitor submitted the application; `requested_by` references meta.users and they are no one there.
      requestedBy: null,
      requestingSystem: REQUESTING_SYSTEM,
    };
  });
}

export interface RecruitingNoticeContent {
  readonly title: string;
  readonly detail: string;
  readonly href: string | null;
}

/**
 * What a reader is shown for a recruiting notice, from its template and correlation id alone — the
 * one place this copy is written, so an inbox and any other channel that carries the notice say the
 * same thing. `null` for a notice that is not a recruiting one, or whose id does not parse: a notice
 * this build cannot read is shown by its template name rather than guessed at.
 */
export function recruitingNoticeContent(
  templateId: string,
  correlationId: string | null,
): RecruitingNoticeContent | null {
  if (templateId !== RECRUITING_NOTICE_TEMPLATES.applicationReceived || correlationId === null)
    return null;
  const parts = correlationId.split(":");
  if (parts.length !== 3) return null;
  const [applicationId, openingId, encodedTitle] = parts as [string, string, string];
  if (!RECORD_ID.test(applicationId) || !RECORD_ID.test(openingId)) return null;
  if (encodedTitle !== "" && !BASE64URL.test(encodedTitle)) return null;
  const title = decodeNoticeTitle(encodedTitle);
  return {
    title:
      title === null ? "New application through the careers page" : `New application: ${title}`,
    detail:
      "Somebody applied through your careers page. Open the application to read what they sent and, where the opening screens applications, the screening's reasons and where it was placed.",
    href: `/recruiting/applications/${applicationId}`,
  };
}

const APPLICANT_EMAIL_ABSENCE: Readonly<
  Record<Exclude<CareersFollowUpSurvey["applicantEmails"], "mounted">, string>
> = {
  no_store: "there is no notification store (--store memory)",
  no_email_sender: "no email sender is configured (set the SES variables)",
  no_drain: "no --notification-drain-ms is mounted, so nothing would be delivered",
};

export interface CareersFollowUpSurvey {
  /** Whether a notification store exists to record the recruiters' notice in. */
  readonly noticeStore: boolean;
  /** Whether `--notification-drain-ms` delivers what is recorded. */
  readonly drained: boolean;
  /** The roles granted their own inbox (`--read-state-role`, or the AI design grant when none is set). */
  readonly inboxRoles: readonly string[] | typeof EVERY_PERSON;
  /** Whether consent-withdrawal links can be signed and verified (the credential pepper is set). */
  readonly withdrawalLinks: boolean;
  /** The per-company and process-wide submission limits a minute. */
  readonly perCompany: number;
  readonly ceiling: number;
  /**
   * Whether an applicant can be written to (ADR-0571): `mounted` when an email sender, a drain and a
   * notification store exist, or the first of them that is missing.
   */
  readonly applicantEmails: "mounted" | "no_store" | "no_email_sender" | "no_drain";
  /** Whether `--console-url` is set: an applicant's withdrawal link is built on the console's origin. */
  readonly consoleUrl: boolean;
}

/**
 * The `[careers]` lines that say what follows an application (ADR-0570): whether recruiters hear of
 * it and can open what they hear, whether an applicant can take their consent back, and the limits
 * one company's flood meets. Said either way, because each absence is otherwise silent — a notice
 * recorded for a role refused its inbox is read by no one, and a withdrawal route that cannot check
 * a link answers 503 to every applicant who follows one.
 */
export function formatCareersFollowUp(
  survey: CareersFollowUpSurvey,
): readonly { readonly level: "info" | "warn"; readonly line: string }[] {
  const out: { level: "info" | "warn"; line: string }[] = [];
  const roles = RECRUITING_NOTICE_ROLES.join(", ");
  if (!survey.noticeStore) {
    out.push({
      level: "warn",
      line: `[careers] no notification store, so holders of ${roles} are not told of new applications`,
    });
  } else {
    const granted = survey.inboxRoles;
    const unreadable =
      granted === EVERY_PERSON ? [] : RECRUITING_NOTICE_ROLES.filter((r) => !granted.includes(r));
    if (unreadable.length > 0) {
      out.push({
        level: "warn",
        line:
          `[careers] a new application notifies ${roles}, and ${unreadable.join(", ")} ${unreadable.length === 1 ? "is" : "are"} not granted the inbox` +
          ` (${granted === EVERY_PERSON || granted.length === 0 ? "nobody" : granted.join(", ")}); add a --read-state-role for each`,
      });
    } else if (!survey.drained) {
      out.push({
        level: "warn",
        line: `[careers] a new application notifies ${roles}, but no --notification-drain-ms is mounted, so the notice is recorded and never delivered`,
      });
    } else {
      out.push({
        level: "info",
        line: `[careers] a new application through the public page notifies holders of ${roles}`,
      });
    }
  }
  out.push(
    survey.withdrawalLinks
      ? {
          level: "info",
          line: "[careers] applicants can withdraw their consent through a signed link (signed under the credential pepper); following it anonymises their details",
        }
      : {
          level: "warn",
          line: "[careers] no credential pepper (--credential-login), so no consent-withdrawal link can be signed or checked: the withdrawal route answers 503",
        },
  );
  out.push(
    survey.applicantEmails === "mounted"
      ? {
          level: "info",
          line:
            "[careers] applicants are emailed — an acknowledgement, an interview's time, a decision a person makes — by each company that" +
            " turns on recruiting.applicantEmails (off unless it does); " +
            (survey.withdrawalLinks && survey.consoleUrl
              ? "the acknowledgement and a decision carry the signed consent-withdrawal link"
              : `the consent-withdrawal link cannot be built (${survey.withdrawalLinks ? "no --console-url" : "no credential pepper"}), so a message tells the applicant to write to the company instead`),
        }
      : {
          level: "info",
          line: `[careers] applicants are never emailed, even by a company that turns on recruiting.applicantEmails: ${APPLICANT_EMAIL_ABSENCE[survey.applicantEmails]}`,
        },
  );
  out.push({
    level: "info",
    line: `[careers] public submissions: at most ${survey.perCompany.toString()} a minute per company, ${survey.ceiling.toString()} a minute in all`,
  });
  return out;
}
