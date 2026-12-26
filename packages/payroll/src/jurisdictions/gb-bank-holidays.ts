/**
 * Bank holidays in England and Wales, the days Bacs does not process. Taken from GOV.UK's published
 * list, https://www.gov.uk/bank-holidays.json (division `england-and-wales`), fetched on 25 December
 * 2026, for the years 2025 to 2028 inclusive. Substitute days (a holiday falling at a weekend moves
 * to the next weekday) are the dates GOV.UK lists, not computed here.
 *
 * Bacs is one clearing for the whole UK and runs on the England and Wales calendar, so a Scottish or
 * Northern Irish holiday that is not also an English one is still a Bacs processing day.
 *
 * The table says which years it covers, and a date outside them is refused by whoever asks
 * (`bacsProcessingDay`) rather than treated as an ordinary weekday: a holiday nobody wrote down is
 * a payment that arrives a day late. GOV.UK has published 2029 already; extending the table is
 * adding its dates and moving `GB_BANK_HOLIDAY_LAST_YEAR` (ADR-0626).
 */
export const GB_BANK_HOLIDAY_SOURCE = Object.freeze({
  url: "https://www.gov.uk/bank-holidays.json",
  division: "england-and-wales",
  fetchedOn: "2026-12-25",
});

export const GB_BANK_HOLIDAY_FIRST_YEAR = 2025;
export const GB_BANK_HOLIDAY_LAST_YEAR = 2028;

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
