import {
  addCalendarDays,
  addCalendarMonths,
  endOfLocalDay,
  localDayOf,
  type CalendarDay,
} from "@crossengin/tenant-lifecycle";

/**
 * The clock a data subject's access request runs on (ADR-0595).
 *
 * GDPR Article 12(3): the controller answers "without undue delay and in any event within **one
 * month** of receipt of the request. That period may be extended by **two further months** where
 * necessary, taking into account the complexity and number of the requests. The controller shall
 * inform the data subject of any such extension within one month of receipt of the request, together
 * with the reasons for the delay." Article 12(4) puts a refusal under the same clock, and the
 * paragraph governs every request under Articles 15 to 22 — so Article 20 (portability) runs on it
 * exactly as Article 15 (access) does.
 *
 * Two things the contract before this got wrong, and both are why it lives here rather than as a
 * figure in a schema:
 *
 * - **A month is not 30 days.** The old contract stored `gdpr_article_15: 30` and capped the deadline
 *   at `submittedAt + 30 days`, which is a day short for a request received on 10 January (9 February
 *   against 10 February) and past the month for one received on 30 January (1 March against 28
 *   February in a common year). A period expressed in months ends on the day of the last
 *   month that has the same date as the day it runs from, and on the month's last day where that day
 *   does not exist — Regulation (EEC, Euratom) No 1182/71, Article 3(2)(c), which is how the EDPB's
 *   guidelines on the right of access (01/2022) count it ("received on 31 August → 30 September").
 *   The period ends with the *expiry* of that day, so the deadline is its last millisecond — on the
 *   controller's calendar since ADR-0600 (the tenant's `defaults.timezone`, UTC when none is set).
 * - **The extension was unrepresentable.** The schema refused any `deadlineAt` past one period and the
 *   record had no field to say that a deadline had been extended, so a controller exercising a right
 *   Article 12(3) grants it could not record doing so — the only lawful extension read as a breach
 *   of the contract and a deployment that stored it would have been refused its own row on read.
 *
 * What is deliberately not modelled: Regulation 1182/71's Article 3(4), which moves a period ending
 * on a public holiday, Saturday or Sunday to the next working day. Which days are holidays depends on
 * the controller's member state, and an earlier deadline is the safe direction.
 */

export const DEADLINE_UNITS = ["months", "days"] as const;
export type DeadlineUnit = (typeof DEADLINE_UNITS)[number];

export interface DeadlinePeriod {
  readonly unit: DeadlineUnit;
  readonly amount: number;
}

export interface SubjectAccessDeadlineRule {
  /** The period the answer is owed within, counted from receipt. */
  readonly initial: DeadlinePeriod;
  /**
   * The most the deadline may be extended by, once, or `null` where the law grants no extension or
   * this package has not modelled one. Counted from receipt as a continuation of `initial`, so a
   * GDPR deadline extended by two months is receipt + three months.
   */
  readonly extension: DeadlinePeriod | null;
  /** Where the figures come from, so a reader can check them. */
  readonly source: string;
}

/**
 * The same day `n` calendar months on, clamped to the target month's last day (31 Jan + 1 → 28 or 29
 * Feb), keeping the time of day. UTC throughout. Kept for callers that want the instant arithmetic;
 * a deadline is counted on the controller's local calendar instead (`deadlineFor`).
 */
export function addCalendarMonthsUtc(at: Date | string, n: number): Date {
  if (!Number.isInteger(n)) throw new Error(`months must be an integer, got ${String(n)}`);
  const d = typeof at === "string" ? new Date(at) : at;
  const ms = d.getTime();
  if (!Number.isFinite(ms)) throw new Error("addCalendarMonthsUtc: not a readable instant");
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + n;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const day = Math.min(d.getUTCDate(), lastDay);
  return new Date(
    Date.UTC(
      year,
      month,
      day,
      d.getUTCHours(),
      d.getUTCMinutes(),
      d.getUTCSeconds(),
      d.getUTCMilliseconds(),
    ),
  );
}

function addPeriod(day: CalendarDay, period: DeadlinePeriod): CalendarDay {
  return period.unit === "months"
    ? addCalendarMonths(day, period.amount)
    : addCalendarDays(day, period.amount);
}

/**
 * The deadline a request received at `submittedAt` carries, extended by `extendedBy` of the
 * extension's unit (0 when not extended). An extension is counted as a continuation of the initial
 * period from receipt, which is why a rule's two periods share one unit.
 */
export function deadlineFor(
  submittedAt: Date | string,
  rule: SubjectAccessDeadlineRule,
  extendedBy = 0,
  timeZone = "UTC",
): string {
  const at = typeof submittedAt === "string" ? new Date(submittedAt) : submittedAt;
  if (!Number.isFinite(at.getTime()))
    throw new Error("deadlineFor: submittedAt is not a readable instant");
  if (extendedBy !== 0) {
    if (rule.extension === null) throw new Error("this legal basis grants no extension");
    if (!Number.isInteger(extendedBy) || extendedBy < 1 || extendedBy > rule.extension.amount) {
      throw new Error(
        `an extension is 1..${rule.extension.amount.toString()} ${rule.extension.unit}`,
      );
    }
  }
  // Counted on the controller's calendar (ADR-0600): the receipt day is the day in `timeZone`, the
  // period is added to that day, and the deadline is the last millisecond of the closing day there.
  const closing = addPeriod(localDayOf(at, timeZone), {
    unit: rule.initial.unit,
    amount: rule.initial.amount + extendedBy,
  });
  return endOfLocalDay(closing, timeZone).toISOString();
}

/** The latest deadline a request may carry: the initial period, plus the whole extension once extended. */
export function maxDeadlineFor(
  submittedAt: Date | string,
  rule: SubjectAccessDeadlineRule,
  extended: boolean,
  timeZone = "UTC",
): string {
  return deadlineFor(
    submittedAt,
    rule,
    extended && rule.extension !== null ? rule.extension.amount : 0,
    timeZone,
  );
}
