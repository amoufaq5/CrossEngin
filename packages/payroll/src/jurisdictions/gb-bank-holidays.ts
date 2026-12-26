/**
 * Bank holidays in England and Wales, the days Bacs does not process. Taken from GOV.UK's published
 * list, https://www.gov.uk/bank-holidays.json (division `england-and-wales`): 2025 to 2028 fetched on
 * 25 December 2026 (ADR-0626), 2029 fetched on 26 December 2026 (ADR-0635), when the same download
 * still listed 2025 to 2028 with the dates below. Substitute days (a holiday falling at a weekend
 * moves to the next weekday) are the dates GOV.UK lists, not computed here.
 *
 * Bacs is one clearing for the whole UK and runs on the England and Wales calendar, so a Scottish or
 * Northern Irish holiday that is not also an English one is still a Bacs processing day.
 *
 * The table says which years it covers, and a date outside them is refused by whoever asks
 * (`bacsProcessingDay`) rather than treated as an ordinary weekday: a holiday nobody wrote down is
 * a payment that arrives a day late. Extending the table is adding GOV.UK's dates for the next year
 * and moving `GB_BANK_HOLIDAY_LAST_YEAR`; `gbBankHolidayCoverageWarning` is what the server says at
 * boot when the last covered day is less than twelve months away (ADR-0635).
 */
export const GB_BANK_HOLIDAY_SOURCE = Object.freeze({
  url: "https://www.gov.uk/bank-holidays.json",
  division: "england-and-wales",
  fetchedOn: "2026-12-26",
});

export const GB_BANK_HOLIDAY_FIRST_YEAR = 2025;
export const GB_BANK_HOLIDAY_LAST_YEAR = 2029;

export const GB_ENGLAND_WALES_BANK_HOLIDAYS: readonly {
  readonly date: string;
  readonly title: string;
}[] = Object.freeze([
  { date: "2025-01-01", title: "New Year’s Day" },
  { date: "2025-04-18", title: "Good Friday" },
  { date: "2025-04-21", title: "Easter Monday" },
  { date: "2025-05-05", title: "Early May bank holiday" },
  { date: "2025-05-26", title: "Spring bank holiday" },
  { date: "2025-08-25", title: "Summer bank holiday" },
  { date: "2025-12-25", title: "Christmas Day" },
  { date: "2025-12-26", title: "Boxing Day" },
  { date: "2026-01-01", title: "New Year’s Day" },
  { date: "2026-04-03", title: "Good Friday" },
  { date: "2026-04-06", title: "Easter Monday" },
  { date: "2026-05-04", title: "Early May bank holiday" },
  { date: "2026-05-25", title: "Spring bank holiday" },
  { date: "2026-08-31", title: "Summer bank holiday" },
  { date: "2026-12-25", title: "Christmas Day" },
  { date: "2026-12-28", title: "Boxing Day (substitute day)" },
  { date: "2027-01-01", title: "New Year’s Day" },
  { date: "2027-03-26", title: "Good Friday" },
  { date: "2027-03-29", title: "Easter Monday" },
  { date: "2027-05-03", title: "Early May bank holiday" },
  { date: "2027-05-31", title: "Spring bank holiday" },
  { date: "2027-08-30", title: "Summer bank holiday" },
  { date: "2027-12-27", title: "Christmas Day (substitute day)" },
  { date: "2027-12-28", title: "Boxing Day (substitute day)" },
  { date: "2028-01-03", title: "New Year’s Day (substitute day)" },
  { date: "2028-04-14", title: "Good Friday" },
  { date: "2028-04-17", title: "Easter Monday" },
  { date: "2028-05-01", title: "Early May bank holiday" },
  { date: "2028-05-29", title: "Spring bank holiday" },
  { date: "2028-08-28", title: "Summer bank holiday" },
  { date: "2028-12-25", title: "Christmas Day" },
  { date: "2028-12-26", title: "Boxing Day" },
  { date: "2029-01-01", title: "New Year’s Day" },
  { date: "2029-03-30", title: "Good Friday" },
  { date: "2029-04-02", title: "Easter Monday" },
  { date: "2029-05-07", title: "Early May bank holiday" },
  { date: "2029-05-28", title: "Spring bank holiday" },
  { date: "2029-08-27", title: "Summer bank holiday" },
  { date: "2029-12-25", title: "Christmas Day" },
  { date: "2029-12-26", title: "Boxing Day" },
]);

const HOLIDAYS = new Map(GB_ENGLAND_WALES_BANK_HOLIDAYS.map((h) => [h.date, h.title]));

/** Whether the table covers `isoDate`'s year at all. */
export function gbBankHolidaysCover(isoDate: string): boolean {
  const year = Number(isoDate.slice(0, 4));
  return year >= GB_BANK_HOLIDAY_FIRST_YEAR && year <= GB_BANK_HOLIDAY_LAST_YEAR;
}

/** The holiday's name on `isoDate`, or null. Asks nothing about years the table does not cover. */
export function gbBankHoliday(isoDate: string): string | null {
  return HOLIDAYS.get(isoDate) ?? null;
}

/** The last day the table can answer for: 31 December of `GB_BANK_HOLIDAY_LAST_YEAR`. */
export const GB_BANK_HOLIDAY_LAST_COVERED_DAY = `${GB_BANK_HOLIDAY_LAST_YEAR.toString()}-12-31`;

/** What the server says at boot about the table's reach (ADR-0635). */
export interface GbBankHolidayCoverage {
  readonly firstYear: number;
  readonly lastYear: number;
  readonly lastCoveredDay: string;
  /** Whole days from `today` to the last covered day; negative once it has passed. */
  readonly daysLeft: number;
  /**
   * Whether the last covered day is less than twelve months after `today`: a monthly payroll then
   * has at most a year of pay dates before its Bacs file is refused `bank_holidays_unknown`.
   */
  readonly expiresWithinAYear: boolean;
}

/**
 * The table's reach as of `today` (an ISO date). Twelve months is measured on the calendar: the
 * warning starts on the day one year before the last covered day, so a release cadence of a year
 * leaves a year to ship the next year's dates. A `today` that is not a date answers null rather than
 * a guess, and the caller says so.
 */
export function gbBankHolidayCoverage(today: string): GbBankHolidayCoverage | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(today);
  if (m === null) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(t);
  if (d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) return null;
  const last = Date.UTC(GB_BANK_HOLIDAY_LAST_YEAR, 11, 31);
  // The day one calendar year after `today`; 29 February rolls to 1 March, which Date does itself.
  const yearOn = Date.UTC(Number(m[1]) + 1, Number(m[2]) - 1, Number(m[3]));
  return {
    firstYear: GB_BANK_HOLIDAY_FIRST_YEAR,
    lastYear: GB_BANK_HOLIDAY_LAST_YEAR,
    lastCoveredDay: GB_BANK_HOLIDAY_LAST_COVERED_DAY,
    daysLeft: Math.round((last - t) / 86_400_000),
    expiresWithinAYear: last < yearOn,
  };
}
