/**
 * The controller's local day, which a data subject's deadline is counted from (ADR-0600).
 *
 * GDPR Article 12(3) runs from "receipt of the request", and a period counted in days or months runs
 * from the day of receipt and ends with the expiry of its last day (Regulation 1182/71, Article 3).
 * Which day a request was received on is a question about the **controller's** calendar: a request a
 * Dubai company receives at 23:30 local time on 10 January was received on 10 January there, although
 * it was 19:30 UTC. Counting in UTC, as ADR-0595 did, gave a controller east of UTC a deadline a day
 * later than its own calendar for any request received after its local midnight and before UTC's — the
 * wrong direction for a statutory clock.
 *
 * So both request kinds (an Article 15/20 access request and an Article 17 deletion request) count
 * their deadline from the receipt day in the tenant's configured IANA time zone (`defaults.timezone`)
 * and end it at the last millisecond of the closing day **in that zone**. A tenant with no zone set,
 * or one this process cannot resolve, is counted in UTC, and the caller says which (`zoneSource`).
 *
 * Pure: `Intl.DateTimeFormat` is the only zone database consulted, so the answer is this process's
 * tzdata — the same caveat `@crossengin/jobs`' `isResolvableTimeZone` states for cron.
 */

/** IANA zone names: letters, digits and `/ _ + -`, which is what `Intl` accepts and nothing more. */
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+/-]{0,63}$/;

const formatters = new Map<string, Intl.DateTimeFormat | null>();

function formatterFor(timeZone: string): Intl.DateTimeFormat | null {
  if (formatters.has(timeZone)) return formatters.get(timeZone) ?? null;
  let fmt: Intl.DateTimeFormat | null = null;
  if (ZONE_NAME.test(timeZone)) {
    try {
      fmt = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      });
    } catch {
      fmt = null;
    }
  }
  // Bounded so a stream of distinct bad names cannot grow the map without limit.
  if (formatters.size < 512) formatters.set(timeZone, fmt);
  return fmt;
}

/** Whether this process can count days in `timeZone`. `"UTC"` always resolves. */
export function isResolvableTimeZone(timeZone: string): boolean {
  return formatterFor(timeZone) !== null;
}

/** Where the zone a deadline was counted in came from, said on every answer that carries one. */
export const DEADLINE_ZONE_SOURCES = [
  /** `defaults.timezone`, resolvable here. */
  "tenant_settings",
  /** No zone is set for the tenant, so the deadline is counted in UTC. */
  "utc_unset",
  /** A zone is set and this process cannot resolve it, so the deadline is counted in UTC. */
  "utc_unresolvable",
  /** The tenant's settings could not be read, so the deadline is counted in UTC. */
  "utc_unreadable",
] as const;
export type DeadlineZoneSource = (typeof DEADLINE_ZONE_SOURCES)[number];

export interface DeadlineZone {
  readonly timeZone: string;
  readonly source: DeadlineZoneSource;
}

/**
 * The zone a tenant's deadlines are counted in, from its configured value (or the absence of one).
 * Never throws: an unusable value is counted in UTC and the source says why.
 */
export function deadlineZoneOf(configured: string | null | undefined): DeadlineZone {
  if (configured === null || configured === undefined || configured.trim().length === 0) {
    return { timeZone: "UTC", source: "utc_unset" };
  }
  return isResolvableTimeZone(configured)
    ? { timeZone: configured, source: "tenant_settings" }
    : { timeZone: "UTC", source: "utc_unresolvable" };
}

interface LocalParts {
  readonly year: number;
  /** 0-based, as `Date.UTC` takes it. */
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function partsIn(ms: number, timeZone: string): LocalParts {
  const fmt = formatterFor(timeZone);
  if (fmt === null)
    throw new Error(`time zone ${JSON.stringify(timeZone)} cannot be resolved here`);
  const out: Record<string, number> = {};
  for (const p of fmt.formatToParts(new Date(ms))) {
    if (p.type !== "literal") out[p.type] = Number(p.value);
  }
  return {
    year: out["year"] ?? 0,
    month: (out["month"] ?? 1) - 1,
    day: out["day"] ?? 1,
    hour: (out["hour"] ?? 0) % 24,
    minute: out["minute"] ?? 0,
    second: out["second"] ?? 0,
  };
}

/** The zone's offset from UTC at `ms`, in milliseconds (positive east of UTC). */
function offsetAt(ms: number, timeZone: string): number {
  const p = partsIn(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second);
  return asUtc - (ms - (((ms % 1000) + 1000) % 1000));
}

/** A calendar day: year, 0-based month and day of month. */
export interface CalendarDay {
  readonly year: number;
  readonly month: number;
  readonly day: number;
}

/** The calendar day an instant falls on in `timeZone`. */
export function localDayOf(at: Date | string, timeZone: string): CalendarDay {
  const ms = typeof at === "string" ? Date.parse(at) : at.getTime();
  if (!Number.isFinite(ms)) throw new Error("localDayOf: not a readable instant");
  const p = partsIn(ms, timeZone);
  return { year: p.year, month: p.month, day: p.day };
}

/** `day` moved by `n` calendar months, clamped to the target month's last day (31 Jan + 1 → 28/29 Feb). */
export function addCalendarMonths(day: CalendarDay, n: number): CalendarDay {
  if (!Number.isInteger(n)) throw new Error(`months must be an integer, got ${String(n)}`);
  const month = day.month + n;
  const lastDay = new Date(Date.UTC(day.year, month + 1, 0)).getUTCDate();
  const target = new Date(Date.UTC(day.year, month, Math.min(day.day, lastDay)));
  return { year: target.getUTCFullYear(), month: target.getUTCMonth(), day: target.getUTCDate() };
}

/** `day` moved by `n` days. */
export function addCalendarDays(day: CalendarDay, n: number): CalendarDay {
  if (!Number.isInteger(n)) throw new Error(`days must be an integer, got ${String(n)}`);
  const target = new Date(Date.UTC(day.year, day.month, day.day + n));
  return { year: target.getUTCFullYear(), month: target.getUTCMonth(), day: target.getUTCDate() };
}

/**
 * The last millisecond of `day` in `timeZone`, as an instant. Found by asking the zone its offset at
 * a first guess and correcting once, which is exact except across a transition inside that very
 * millisecond — none of which ends a day at 23:59:59.999.
 */
export function endOfLocalDay(day: CalendarDay, timeZone: string): Date {
  const wall = Date.UTC(day.year, day.month, day.day, 23, 59, 59, 999);
  let guess = wall - offsetAt(wall, timeZone);
  const corrected = wall - offsetAt(guess, timeZone);
  if (corrected !== guess) guess = corrected;
  return new Date(guess);
}

/** `YYYY-MM-DD` for a calendar day. */
export function formatCalendarDay(day: CalendarDay): string {
  const mm = String(day.month + 1).padStart(2, "0");
  const dd = String(day.day).padStart(2, "0");
  return `${String(day.year).padStart(4, "0")}-${mm}-${dd}`;
}

/**
 * The deadline for a request received at `receivedAt` and owed within `days` days, counted in
 * `timeZone`: the last millisecond of the local day `days` days after the local day of receipt.
 */
export function localDayDeadline(
  receivedAt: Date | string,
  days: number,
  timeZone: string,
): string {
  return endOfLocalDay(
    addCalendarDays(localDayOf(receivedAt, timeZone), days),
    timeZone,
  ).toISOString();
}
