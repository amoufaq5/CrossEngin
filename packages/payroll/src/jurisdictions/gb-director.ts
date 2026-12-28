import {
  GB_2026_27_NIC_ANNUAL,
  GB_2026_27_NIC_THRESHOLDS,
  type NicThresholds,
} from "./gb-rules.js";
import { taxWeekOf } from "./gb-period.js";

/**
 * A company director's Class 1 NICs are worked out on an annual earnings period, or a pro-rata
 * annual one from the week of appointment, whatever the interval between payments (HMRC, National
 * Insurance guidance for software developers 2026-27, section 6). Each payment: NICs due on the
 * cumulative earnings in the director's earnings period, at the annual (or pro-rata) thresholds,
 * less NICs already paid in it.
 *
 * Pro-rata thresholds (6.7, 6.8): annual ST, PT, FUST and UEL × weeks remaining ÷ 52, rounded up to
 * the next whole pound (to the nearest pound when one week remains); LEL is the weekly LEL × weeks.
 * The weeks run from and including the tax week of appointment to the end of the tax year, with an
 * appointment in week 53 treated as week 52.
 *
 * This module gives the earnings period. The "alternative arrangements" (regulation 8(6): NICs on
 * account per pay period, reassessed on the annual basis at the last payment of the tax year or of
 * the directorship) are worked out by the GB calculation over it (ADR-0625, ADR-0634). A directorship
 * that ends part-way through the year keeps this earnings period for the rest of the year (CA44
 * 2026-27, paragraphs 26 and 34), and a director reappointed in the same tax year keeps the one that
 * applied before the resignation (paragraph 27): the first appointment that reaches the year
 * decides it ({@link directorshipYear}, ADR-0644).
 */

const pounds = (n: number): number => n * 100;

export const GB_2026_27_DIRECTOR_ANNUAL_THRESHOLDS: NicThresholds = {
  st: pounds(GB_2026_27_NIC_ANNUAL.st),
  lel: pounds(GB_2026_27_NIC_ANNUAL.lel),
  pt: pounds(GB_2026_27_NIC_ANNUAL.pt),
  fust: pounds(GB_2026_27_NIC_ANNUAL.fust),
  uel: pounds(GB_2026_27_NIC_ANNUAL.uel),
};

/** Weeks in a pro-rata earnings period from the tax week of appointment (1..52). */
export function proRataWeeks(appointmentWeek: number): number {
  return 53 - Math.min(Math.max(appointmentWeek, 1), 52);
}

function proRataPounds(annualPounds: number, weeks: number): number {
  const numerator = annualPounds * weeks;
  const whole = Math.floor(numerator / 52);
  const rem = numerator % 52;
  if (rem === 0) return whole;
  if (weeks === 1) return rem * 2 >= 52 ? whole + 1 : whole;
  return whole + 1;
}

export function proRataDirectorThresholds(weeks: number): NicThresholds {
  const a = GB_2026_27_NIC_ANNUAL;
  return {
    st: pounds(proRataPounds(a.st, weeks)),
    lel: GB_2026_27_NIC_THRESHOLDS.weekly.lel * weeks,
    pt: pounds(proRataPounds(a.pt, weeks)),
    fust: pounds(proRataPounds(a.fust, weeks)),
    uel: pounds(proRataPounds(a.uel, weeks)),
  };
}

export interface DirectorEarningsPeriod {
  readonly kind: "annual" | "pro_rata";
  readonly thresholds: NicThresholds;
  /** Tax week of appointment when the appointment falls in this tax year, else `null`. */
  readonly appointmentWeek: number | null;
  readonly weeks: number;
}

/**
 * The earnings period for a director paid on `payDate`, or `null` when they are not yet a director
 * on that date (their pay is then an ordinary employee's).
 */
export function directorEarningsPeriod(
  directorSince: string | undefined,
  payDate: string,
  taxYearStart: string,
): DirectorEarningsPeriod | null {
  if (directorSince === undefined || directorSince < taxYearStart) {
    return {
      kind: "annual",
      thresholds: GB_2026_27_DIRECTOR_ANNUAL_THRESHOLDS,
      appointmentWeek: null,
      weeks: 52,
    };
  }
  if (directorSince > payDate) return null;
  const week = taxWeekOf(directorSince, taxYearStart);
  if (week <= 1) {
    return {
      kind: "annual",
      thresholds: GB_2026_27_DIRECTOR_ANNUAL_THRESHOLDS,
      appointmentWeek: week,
      weeks: 52,
    };
  }
  const weeks = proRataWeeks(week);
  return {
    kind: "pro_rata",
    thresholds: proRataDirectorThresholds(weeks),
    appointmentWeek: week,
    weeks,
  };
}

/**
 * One directorship with the company: the day it began (absent for one that began before anything
 * here records, which is read as before the tax year) and its last day (absent while it goes on).
 * A director who resigns and is reappointed has one span per appointment (ADR-0644).
 */
export interface DirectorshipSpan {
  readonly since?: string | undefined;
  readonly until?: string | undefined;
}

/** How a person's directorships fall in one tax year. */
export interface DirectorshipYear {
  /**
   * The first appointment that reaches the tax year: absent when the person was a director at its
   * start (or from a date nothing records). It decides the earnings period for the whole year, a
   * reappointment included (CA44 2026-27, paragraph 27: "in the same tax year, the earnings period
   * is the one which applied before resignation").
   */
  readonly firstSince: string | undefined;
  /** Some directorship reaches the tax year. */
  readonly inYear: boolean;
  /** Every directorship ended before the tax year began (paragraph 35's former director). */
  readonly endedBeforeYear: boolean;
  /** Some directorship ended before the tax year began, whatever happened after it. */
  readonly someEndedBeforeYear: boolean;
  /** The last day of each directorship that ended in the tax year, earliest first. */
  readonly endsInYear: readonly string[];
}

/** How `spans` (in order, as the facts give them) fall in the tax year `[start, end]`. */
export function directorshipYear(
  spans: readonly DirectorshipSpan[],
  start: string,
  end: string,
): DirectorshipYear {
  const reaching = spans.filter(
    (s) => (s.until === undefined || s.until >= start) && (s.since === undefined || s.since <= end),
  );
  const ended = spans.filter((s) => s.until !== undefined && s.until < start);
  return {
    firstSince: reaching[0]?.since,
    inYear: reaching.length > 0,
    endedBeforeYear: spans.length > 0 && ended.length === spans.length,
    someEndedBeforeYear: ended.length > 0,
    endsInYear: reaching
      .map((s) => s.until)
      .filter((u): u is string => u !== undefined && u <= end),
  };
}
