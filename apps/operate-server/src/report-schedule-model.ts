import { cronNextAfter, isResolvableTimeZone } from "@crossengin/jobs";
import { z } from "zod";

/**
 * A saved report's schedule (ADR-0582), as a pure model: the rule, when it is next due, and the
 * vocabularies the store, the runner and the routes share.
 *
 * A schedule is one of three rules — every day, one weekday each week, or one day each month — at a
 * local wall-clock time in an IANA time zone, which is what a person means by "every Monday at 8".
 * It is turned into a five-field cron expression and evaluated by the repository's own cron
 * evaluator (`@crossengin/jobs`), so a daylight-saving change is answered exactly as a scheduled
 * job's is: a local time that does not exist that day is skipped, and one that happens twice runs
 * once at its first occurrence (the evaluator steps forward from the last due instant). A day of the
 * month is 1..28, because a monthly report that silently skips February is a defect a person would
 * not notice until March.
 */

export const REPORT_SCHEDULE_FREQUENCIES = ["daily", "weekly", "monthly"] as const;
export type ReportScheduleFrequency = (typeof REPORT_SCHEDULE_FREQUENCIES)[number];

export const REPORT_RUN_TRIGGERS = ["schedule", "manual"] as const;
export type ReportRunTrigger = (typeof REPORT_RUN_TRIGGERS)[number];

export const REPORT_RUN_STATUSES = ["running", "delivered", "refused", "failed"] as const;
export type ReportRunStatus = (typeof REPORT_RUN_STATUSES)[number];

export const REPORT_DELIVERY_STATUSES = ["delivered", "too_large", "skipped"] as const;
export type ReportDeliveryStatus = (typeof REPORT_DELIVERY_STATUSES)[number];

/** Most people a schedule sends to besides its owner; each is a full run under their own access. */
export const REPORT_SCHEDULE_MAX_RECIPIENTS = 25;

/** The largest result a delivery keeps, in bytes of CSV. A larger one is recorded `too_large`. */
export const REPORT_DELIVERY_MAX_BYTES = 4 * 1024 * 1024;

/** How long a delivery is kept by default, and the bounds a deployment may set. */
export const DEFAULT_REPORT_RUN_RETENTION_DAYS = 30;
export const MIN_REPORT_RUN_RETENTION_DAYS = 1;
export const MAX_REPORT_RUN_RETENTION_DAYS = 365;

/** A run still `running` this long after it started died with its process. */
export const REPORT_RUN_ABANDONED_AFTER_MS = 60 * 60 * 1000;

/**
 * Why a run did not deliver, or why one person was skipped. A run refused for one of the `owner`
 * codes sends nothing to anyone: the owner's authority is what the whole run rests on.
 */
export const REPORT_RUN_REFUSAL_CODES = [
  /** The owner's user is suspended or retired. */
  "report_owner_not_active",
  /** The owner no longer holds an active membership in this company. */
  "report_owner_not_member",
  /** The owner's current roles may not list the entity the report is over. */
  "report_entity_not_listable",
  /** This deployment cannot serve the company's gateway right now. */
  "report_gateway_unavailable",
  /** The run threw; its record says where. */
  "report_run_failed",
] as const;
export type ReportRunRefusalCode = (typeof REPORT_RUN_REFUSAL_CODES)[number];

export const REPORT_DELIVERY_SKIP_REASONS = [
  /** The recipient's user is suspended or retired, or holds no active membership here. */
  "recipient_not_active",
  /** The recipient's current roles do not let them see the report under its sharing. */
  "recipient_cannot_view",
  /** The report does not run for the recipient (it filters, groups or sorts by a field they may not read). */
  "recipient_plan_refused",
] as const;
export type ReportDeliverySkipReason = (typeof REPORT_DELIVERY_SKIP_REASONS)[number];

const LOCAL_TIME = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a person sets: the rule, the time, the zone, the recipients and whether it runs. */
export const ReportScheduleRuleSchema = z
  .object({
    frequency: z.enum(REPORT_SCHEDULE_FREQUENCIES),
    /** 0 is Sunday, as cron counts. Only for `weekly`. */
    weekday: z.number().int().min(0).max(6).nullable().optional(),
    /** Only for `monthly`. */
    dayOfMonth: z.number().int().min(1).max(28).nullable().optional(),
    localTime: z.string().regex(LOCAL_TIME, "a time is HH:MM on a 24-hour clock"),
    timeZone: z.string().min(1).max(64),
  })
  .strict()
  .superRefine((v, ctx) => {
    if ((v.frequency === "weekly") !== (v.weekday !== undefined && v.weekday !== null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["weekday"],
        message: "a weekday is named for a weekly schedule and only for one",
      });
    }
    if ((v.frequency === "monthly") !== (v.dayOfMonth !== undefined && v.dayOfMonth !== null)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dayOfMonth"],
        message: "a day of the month is named for a monthly schedule and only for one",
      });
    }
    if (!isResolvableTimeZone(v.timeZone)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["timeZone"],
        message: "not a time zone this server knows (an IANA name such as Asia/Dubai)",
      });
    }
  });
export type ReportScheduleRule = z.infer<typeof ReportScheduleRuleSchema>;

export const ReportScheduleBodySchema = z
  .object({
    rule: ReportScheduleRuleSchema,
    recipients: z
      .array(z.string().regex(UUID, "a recipient is a person's id"))
      .max(REPORT_SCHEDULE_MAX_RECIPIENTS),
    enabled: z.boolean(),
    /** The schedule's version the editor loaded; absent when there is none yet. */
    expectedVersion: z.number().int().min(1).optional(),
  })
  .strict();
export type ReportScheduleBody = z.infer<typeof ReportScheduleBodySchema>;

/** The rule as the five-field cron expression the evaluator reads. */
export function scheduleCron(rule: ReportScheduleRule): string {
  const [hh, mm] = rule.localTime.split(":") as [string, string];
  const minute = String(Number(mm));
  const hour = String(Number(hh));
  if (rule.frequency === "weekly") return `${minute} ${hour} * * ${String(rule.weekday ?? 0)}`;
  if (rule.frequency === "monthly") return `${minute} ${hour} ${String(rule.dayOfMonth ?? 1)} * *`;
  return `${minute} ${hour} * * *`;
}

/**
 * The first instant strictly after `after` the rule is due, in its own zone; null only for a rule the
 * evaluator finds no instant for within its horizon, which none of these three shapes can produce.
 */
export function nextRunAfter(rule: ReportScheduleRule, after: Date): Date | null {
  return cronNextAfter(scheduleCron(rule), after, rule.timeZone);
}

/** The recipients a schedule sends to besides its owner: each once, never the owner, in the order given. */
export function distinctRecipients(
  recipients: readonly string[],
  ownerId: string,
): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>([ownerId.toLowerCase()]);
  for (const r of recipients) {
    const key = r.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

export function isReportRunRetentionDaysInRange(n: number): boolean {
  return (
    Number.isInteger(n) && n >= MIN_REPORT_RUN_RETENTION_DAYS && n <= MAX_REPORT_RUN_RETENTION_DAYS
  );
}

/** A plain-text summary of a refusal's detail, bounded to what the run record stores. */
export function boundedDetail(detail: string): string {
  const trimmed = detail.trim();
  return trimmed.length === 0 ? "no detail" : trimmed.slice(0, 500);
}
