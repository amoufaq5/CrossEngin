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
 * a payment that arrives a day late. A release extends the shipped table by adding GOV.UK's dates for
 * the next year and moving `GB_BANK_HOLIDAY_LAST_YEAR`. A deployment can extend it without a release
 * (ADR-0645): it supplies GOV.UK's own `bank-holidays.json` download, which `parseGovUkBankHolidays`
 * reads and `buildGbBankHolidaySupplement` checks strictly, and `installGbBankHolidays` makes the
 * later years it adds part of the table for the whole process. Nothing here ever computes or guesses
 * a holiday: a supplied year is accepted only as the list a person downloaded from GOV.UK.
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

const SHIPPED = new Map(GB_ENGLAND_WALES_BANK_HOLIDAYS.map((h) => [h.date, h.title]));

/** A day the table names: its date and the title GOV.UK gives it. */
export interface GbBankHolidayEntry {
  readonly date: string;
  readonly title: string;
}

/** Where the table's years come from (ADR-0645): the build alone, or the build plus a supplied list. */
export interface GbBankHolidaySource {
  readonly origin: "shipped" | "supplied";
  readonly firstYear: number;
  readonly lastYear: number;
  /** The years the supplied list adds beyond the shipped table, in order; empty when it adds none. */
  readonly addedYears: readonly number[];
  /** Where the supplied list was read from, as the operator named it; null for the shipped table. */
  readonly location: string | null;
}

let installed: {
  readonly holidays: ReadonlyMap<string, string>;
  readonly source: GbBankHolidaySource;
} | null = null;

/** The last year the table covers: the shipped `GB_BANK_HOLIDAY_LAST_YEAR`, or later once a list is installed. */
export function gbBankHolidayLastYear(): number {
  return installed?.source.lastYear ?? GB_BANK_HOLIDAY_LAST_YEAR;
}

/** Whether the table covers `isoDate`'s year at all. */
export function gbBankHolidaysCover(isoDate: string): boolean {
  const year = Number(isoDate.slice(0, 4));
  return year >= GB_BANK_HOLIDAY_FIRST_YEAR && year <= gbBankHolidayLastYear();
}

/** The holiday's name on `isoDate`, or null. Asks nothing about years the table does not cover. */
export function gbBankHoliday(isoDate: string): string | null {
  return (installed?.holidays ?? SHIPPED).get(isoDate) ?? null;
}

/** The last day the shipped table can answer for: 31 December of `GB_BANK_HOLIDAY_LAST_YEAR`. */
export const GB_BANK_HOLIDAY_LAST_COVERED_DAY = `${GB_BANK_HOLIDAY_LAST_YEAR.toString()}-12-31`;

/** The last day the table in use can answer for (ADR-0645). */
export function gbBankHolidayLastCoveredDay(): string {
  return `${gbBankHolidayLastYear().toString()}-12-31`;
}

/** Where the table in use comes from. */
export function gbBankHolidaySource(): GbBankHolidaySource {
  return (
    installed?.source ?? {
      origin: "shipped",
      firstYear: GB_BANK_HOLIDAY_FIRST_YEAR,
      lastYear: GB_BANK_HOLIDAY_LAST_YEAR,
      addedYears: [],
      location: null,
    }
  );
}

/** A supplied bank holiday list that cannot be trusted whole; the message names what is wrong. */
export class GbBankHolidaysInvalid extends Error {
  override readonly name = "GbBankHolidaysInvalid";
}

/** GOV.UK's division key for England and Wales, the calendar Bacs runs on. */
export const GB_BANK_HOLIDAY_DIVISION = "england-and-wales";

/** More events than GOV.UK's file has ever held for one division: a larger one is not that file. */
export const GB_BANK_HOLIDAY_MAX_EVENTS = 1_000;

/** Every England and Wales year has at least these eight (ADR-0626); a one-off proclamation adds to them. */
export const GB_BANK_HOLIDAYS_PER_YEAR_MIN = 8;

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
// Printable text only: a control character in a title is not something GOV.UK writes.
const TITLE_CONTROL = /[\u0000-\u001f\u007f]/;

function utcDay(iso: string): Date | null {
  const m = ISO_DAY.exec(iso);
  if (m === null) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? d : null;
}

/**
 * Easter Sunday of `year` in the Gregorian calendar (the anonymous Gregorian algorithm). Used only to
 * **check** that a supplied year carries Good Friday and Easter Monday — never to make a holiday up.
 */
export function gregorianEasterSunday(year: number): string {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year.toString()}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function plusDays(iso: string, days: number): string {
  const d = utcDay(iso)!;
  return new Date(d.getTime() + days * 86_400_000).toISOString().slice(0, 10);
}

/**
 * The England and Wales events of GOV.UK's `bank-holidays.json`, read strictly: the division must be
 * there and named, every event must carry a real calendar date and a title, and no date may appear
 * twice. Other divisions and other fields (`notes`, `bunting`) are ignored. Throws
 * `GbBankHolidaysInvalid` naming the first thing that is wrong; never returns part of the list.
 */
export function parseGovUkBankHolidays(json: unknown): readonly GbBankHolidayEntry[] {
  const root = json as Record<string, unknown> | null;
  if (root === null || typeof root !== "object" || Array.isArray(root)) {
    throw new GbBankHolidaysInvalid(
      "the list is not a JSON object; supply GOV.UK's bank-holidays.json as downloaded",
    );
  }
  const division = root[GB_BANK_HOLIDAY_DIVISION] as Record<string, unknown> | undefined;
  if (division === undefined || division === null || typeof division !== "object") {
    throw new GbBankHolidaysInvalid(
      `the list has no "${GB_BANK_HOLIDAY_DIVISION}" division; supply GOV.UK's bank-holidays.json as downloaded`,
    );
  }
  if (division["division"] !== GB_BANK_HOLIDAY_DIVISION) {
    throw new GbBankHolidaysInvalid(
      `the "${GB_BANK_HOLIDAY_DIVISION}" entry does not name itself as that division`,
    );
  }
  const events = division["events"];
  if (!Array.isArray(events)) {
    throw new GbBankHolidaysInvalid(
      `the "${GB_BANK_HOLIDAY_DIVISION}" division has no events list`,
    );
  }
  if (events.length > GB_BANK_HOLIDAY_MAX_EVENTS) {
    throw new GbBankHolidaysInvalid(
      `the "${GB_BANK_HOLIDAY_DIVISION}" division lists ${events.length.toString()} events, more than the ${GB_BANK_HOLIDAY_MAX_EVENTS.toString()} GOV.UK's file has ever held; is it the right file?`,
    );
  }
  const seen = new Set<string>();
  const out: GbBankHolidayEntry[] = [];
  events.forEach((raw: unknown, index: number) => {
    const ev = raw as Record<string, unknown> | null;
    const where = `event ${(index + 1).toString()}`;
    if (ev === null || typeof ev !== "object" || Array.isArray(ev)) {
      throw new GbBankHolidaysInvalid(`${where} is not an object`);
    }
    const date = ev["date"];
    if (typeof date !== "string" || utcDay(date) === null) {
      throw new GbBankHolidaysInvalid(`${where} has no date written as YYYY-MM-DD`);
    }
    const title = typeof ev["title"] === "string" ? ev["title"].trim() : "";
    if (title.length === 0 || title.length > 200 || TITLE_CONTROL.test(title)) {
      throw new GbBankHolidaysInvalid(`${where} (${date}) has no usable title`);
    }
    if (seen.has(date)) throw new GbBankHolidaysInvalid(`${date} is listed twice`);
    seen.add(date);
    out.push({ date, title });
  });
  return out.sort((x, y) => (x.date < y.date ? -1 : x.date > y.date ? 1 : 0));
}

/**
 * The later years a supplied list adds to the shipped table, after checking the list against what
 * the build already knows (ADR-0645). Refused whole, by name, when:
 *
 * - any listed day falls at a weekend (England and Wales holidays move to a weekday);
 * - a year the shipped table covers is listed with different dates than the shipped table holds —
 *   the shipped years were compared with GOV.UK's file by hand, so a disagreement means the supplied
 *   file is not that file, or GOV.UK changed a past year, and either way somebody should look;
 * - the years beyond the shipped table do not follow on from it without a gap;
 * - a year beyond the shipped table does not look complete: fewer than eight holidays, none in
 *   January, fewer than two in December, or no Good Friday and Easter Monday on the days Easter puts
 *   them (a file cut short ends inside a year, and a cut year would make its missing holidays
 *   ordinary banking days).
 *
 * Years before the shipped table's first are ignored: no Bacs file is made for them. A list that adds
 * no year is not refused; it changes nothing, and the boot line says so.
 */
export function buildGbBankHolidaySupplement(
  events: readonly GbBankHolidayEntry[],
): readonly GbBankHolidayEntry[] {
  const byYear = new Map<number, GbBankHolidayEntry[]>();
  for (const ev of events) {
    const day = utcDay(ev.date);
    if (day === null) throw new GbBankHolidaysInvalid(`${ev.date} is not a date`);
    const weekday = day.getUTCDay();
    if (weekday === 0 || weekday === 6) {
      throw new GbBankHolidaysInvalid(
        `${ev.date} (${ev.title}) falls at a weekend; England and Wales bank holidays are weekdays, so this is not GOV.UK's list`,
      );
    }
    const year = day.getUTCFullYear();
    if (year < GB_BANK_HOLIDAY_FIRST_YEAR) continue;
    byYear.set(year, [...(byYear.get(year) ?? []), ev]);
  }
  for (let y = GB_BANK_HOLIDAY_FIRST_YEAR; y <= GB_BANK_HOLIDAY_LAST_YEAR; y += 1) {
    const listed = byYear.get(y);
    if (listed === undefined) continue;
    const shipped = GB_ENGLAND_WALES_BANK_HOLIDAYS.filter((h) =>
      h.date.startsWith(`${y.toString()}-`),
    ).map((h) => h.date);
    const supplied = listed.map((h) => h.date).sort();
    if (supplied.join(",") !== shipped.join(",")) {
      throw new GbBankHolidaysInvalid(
        `the list's ${y.toString()} dates (${supplied.join(", ")}) differ from the ${y.toString()} dates this build holds (${shipped.join(", ")}); check the file is GOV.UK's bank-holidays.json, and if GOV.UK changed a past year, a release must take the change`,
      );
    }
  }
  const later = [...byYear.keys()]
    .filter((y) => y > GB_BANK_HOLIDAY_LAST_YEAR)
    .sort((a, b) => a - b);
  const added: GbBankHolidayEntry[] = [];
  let expected = GB_BANK_HOLIDAY_LAST_YEAR + 1;
  for (const y of later) {
    if (y !== expected) {
      throw new GbBankHolidaysInvalid(
        `the list jumps to ${y.toString()} with no holidays listed for ${expected.toString()}; the years it adds must follow on from ${GB_BANK_HOLIDAY_LAST_YEAR.toString()} without a gap`,
      );
    }
    const days = byYear.get(y)!;
    const dates = new Set(days.map((d) => d.date));
    const easter = gregorianEasterSunday(y);
    const problems: string[] = [];
    if (days.length < GB_BANK_HOLIDAYS_PER_YEAR_MIN) {
      problems.push(
        `${days.length.toString()} holiday(s), fewer than the ${GB_BANK_HOLIDAYS_PER_YEAR_MIN.toString()} every year has`,
      );
    }
    if (!days.some((d) => d.date.slice(5, 7) === "01")) problems.push("no January holiday");
    if (days.filter((d) => d.date.slice(5, 7) === "12").length < 2) {
      problems.push("fewer than two December holidays");
    }
    if (!dates.has(plusDays(easter, -2)))
      problems.push(`no Good Friday on ${plusDays(easter, -2)}`);
    if (!dates.has(plusDays(easter, 1)))
      problems.push(`no Easter Monday on ${plusDays(easter, 1)}`);
    if (problems.length > 0) {
      throw new GbBankHolidaysInvalid(
        `the list's ${y.toString()} is incomplete (${problems.join("; ")}); a cut-short year would make its missing holidays banking days, so the list is refused`,
      );
    }
    added.push(...days);
    expected = y + 1;
  }
  return added;
}

/**
 * Makes the later years of a checked supplement part of the table for the whole process, recording
 * where they came from; `null` returns to the shipped table. Process-wide for the modulus table's
 * reason (ADR-0635): the calendar is the same for every company a deployment serves, chosen once at
 * boot. The caller builds `added` with `buildGbBankHolidaySupplement`, so nothing unchecked is
 * installed.
 */
export function installGbBankHolidays(
  supplied: { readonly added: readonly GbBankHolidayEntry[]; readonly location: string } | null,
): GbBankHolidaySource {
  if (supplied === null) {
    installed = null;
    return gbBankHolidaySource();
  }
  const holidays = new Map(SHIPPED);
  for (const h of supplied.added) holidays.set(h.date, h.title);
  const addedYears = [...new Set(supplied.added.map((h) => Number(h.date.slice(0, 4))))].sort(
    (a, b) => a - b,
  );
  installed = {
    holidays,
    source: {
      origin: "supplied",
      firstYear: GB_BANK_HOLIDAY_FIRST_YEAR,
      lastYear:
        addedYears.length > 0 ? addedYears[addedYears.length - 1]! : GB_BANK_HOLIDAY_LAST_YEAR,
      addedYears,
      location: supplied.location,
    },
  };
  return installed.source;
}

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
  const lastYear = gbBankHolidayLastYear();
  const last = Date.UTC(lastYear, 11, 31);
  // The day one calendar year after `today`; 29 February rolls to 1 March, which Date does itself.
  const yearOn = Date.UTC(Number(m[1]) + 1, Number(m[2]) - 1, Number(m[3]));
  return {
    firstYear: GB_BANK_HOLIDAY_FIRST_YEAR,
    lastYear,
    lastCoveredDay: gbBankHolidayLastCoveredDay(),
    daysLeft: Math.round((last - t) / 86_400_000),
    expiresWithinAYear: last < yearOn,
  };
}
