/**
 * Where the England and Wales bank holidays beyond the shipped table come from (ADR-0645).
 *
 * The build ships GOV.UK's list to 2029 (ADR-0635). GOV.UK publishes each new year some time ahead,
 * and a Bacs file for a pay date in a year the table does not cover is refused
 * `bank_holidays_unknown`, so waiting for a release to add the year would stop UK payroll on time.
 * `GB_BANK_HOLIDAYS_FILE` names GOV.UK's own `bank-holidays.json`, saved unchanged
 * (https://www.gov.uk/bank-holidays.json). It is read once at boot, checked against the years the
 * build already holds, and the later years it adds are installed for the whole process
 * (`installGbBankHolidays`). Anything that does not read as that file whole refuses the boot by name
 * rather than starting on a calendar nobody can vouch for: a holiday missing from it is a salary that
 * arrives a day late.
 *
 * No date is ever computed or guessed here; the only source of a supplied year is the file a person
 * downloaded from GOV.UK. Not a secret, so a mounted file is the right route for it (ADR-0301 keeps
 * keys in the environment, not reference data). `cli.ts` reads `process.env` nowhere, so a variable
 * needs a module rather than a flag.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";

import {
  GB_BANK_HOLIDAY_SOURCE,
  GbBankHolidaysInvalid,
  buildGbBankHolidaySupplement,
  parseGovUkBankHolidays,
  type GbBankHolidayEntry,
  type GbBankHolidaySource,
} from "@crossengin/operate-runtime";

export const GB_BANK_HOLIDAYS_FILE_VAR = "GB_BANK_HOLIDAYS_FILE";

/** GOV.UK's file is about 20 KB; a megabyte is room for growth and refuses a wrong file. */
export const GB_BANK_HOLIDAYS_FILE_MAX_BYTES = 1_048_576;

export const GB_BANK_HOLIDAYS_REFUSAL_REASONS = [
  "file_not_absolute",
  "file_unreadable",
  "file_too_large",
  "file_not_json",
  "list_invalid",
] as const;
export type GbBankHolidaysRefusalReason = (typeof GB_BANK_HOLIDAYS_REFUSAL_REASONS)[number];

export class GbBankHolidaysRefused extends Error {
  override readonly name = "GbBankHolidaysRefused";
  constructor(
    readonly reason: GbBankHolidaysRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

export type GbBankHolidaysResolution =
  | { readonly kind: "shipped" }
  | {
      readonly kind: "supplied";
      readonly path: string;
      /** The later years' days the file adds; empty when it stops where the shipped table does. */
      readonly added: readonly GbBankHolidayEntry[];
      /** SHA-256 of the file as read, so an operator can tell which download is in use. */
      readonly digest: string;
    };

/** How the file is read; a test substitutes its own. */
export interface GbBankHolidaysFileReader {
  size(path: string): Promise<number>;
  read(path: string): Promise<Uint8Array>;
}

const FS_READER: GbBankHolidaysFileReader = {
  async size(path) {
    const s = await stat(path);
    if (!s.isFile()) throw new Error("not a regular file");
    return s.size;
  },
  read: (path) => readFile(path),
};

/**
 * The shipped table when the variable is unset; otherwise the later years the named file adds, after
 * every check. Throws `GbBankHolidaysRefused` on anything else, which the caller turns into a refused
 * boot.
 */
export async function resolveGbBankHolidays(
  env: Readonly<Record<string, string | undefined>>,
  reader: GbBankHolidaysFileReader = FS_READER,
): Promise<GbBankHolidaysResolution> {
  const raw = env[GB_BANK_HOLIDAYS_FILE_VAR];
  const path = raw === undefined ? "" : raw.trim();
  if (path.length === 0) return { kind: "shipped" };
  if (!isAbsolute(path)) {
    throw new GbBankHolidaysRefused(
      "file_not_absolute",
      `${GB_BANK_HOLIDAYS_FILE_VAR} must be an absolute path, so which file is read does not depend on where the server was started`,
    );
  }
  let bytes: Uint8Array;
  try {
    const size = await reader.size(path);
    if (size > GB_BANK_HOLIDAYS_FILE_MAX_BYTES) {
      throw new GbBankHolidaysRefused(
        "file_too_large",
        `${path} is ${size.toString()} bytes, more than the ${GB_BANK_HOLIDAYS_FILE_MAX_BYTES.toString()} GOV.UK's bank-holidays.json can be; is it the right file?`,
      );
    }
    bytes = await reader.read(path);
  } catch (e) {
    if (e instanceof GbBankHolidaysRefused) throw e;
    throw new GbBankHolidaysRefused(
      "file_unreadable",
      `${path} cannot be read (${e instanceof Error ? e.message : String(e)}); ${GB_BANK_HOLIDAYS_FILE_VAR} must name GOV.UK's bank-holidays.json, saved unchanged from ${GB_BANK_HOLIDAY_SOURCE.url}`,
    );
  }
  if (bytes.byteLength > GB_BANK_HOLIDAYS_FILE_MAX_BYTES) {
    throw new GbBankHolidaysRefused(
      "file_too_large",
      `${path} is more than the ${GB_BANK_HOLIDAYS_FILE_MAX_BYTES.toString()} bytes GOV.UK's bank-holidays.json can be; is it the right file?`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new GbBankHolidaysRefused(
      "file_not_json",
      `${path} is not UTF-8 JSON; supply GOV.UK's bank-holidays.json as downloaded from ${GB_BANK_HOLIDAY_SOURCE.url}`,
    );
  }
  let added: readonly GbBankHolidayEntry[];
  try {
    added = buildGbBankHolidaySupplement(parseGovUkBankHolidays(json));
  } catch (e) {
    if (!(e instanceof GbBankHolidaysInvalid)) throw e;
    throw new GbBankHolidaysRefused(
      "list_invalid",
      `the bank holidays in ${path} are refused whole: ${e.message}`,
    );
  }
  return {
    kind: "supplied",
    path,
    added,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
}

/** The boot line for where the holiday years come from; a warning when a supplied file adds none. */
export function formatGbBankHolidaySource(
  source: GbBankHolidaySource,
  resolution: GbBankHolidaysResolution,
): { readonly level: "info" | "warn"; readonly line: string } {
  if (resolution.kind === "shipped") {
    return {
      level: "info",
      line: `England and Wales bank holidays: the shipped table (GOV.UK, fetched ${GB_BANK_HOLIDAY_SOURCE.fetchedOn}); set ${GB_BANK_HOLIDAYS_FILE_VAR} to GOV.UK's bank-holidays.json to add later years without a release`,
    };
  }
  const digest = resolution.digest.slice(0, 16);
  if (source.addedYears.length === 0) {
    return {
      level: "warn",
      line: `England and Wales bank holidays: ${resolution.path} (sha256 ${digest}) agrees with the shipped table and adds no year after ${source.lastYear.toString()}; replace it with a newer download from ${GB_BANK_HOLIDAY_SOURCE.url} once GOV.UK lists ${(source.lastYear + 1).toString()}`,
    };
  }
  return {
    level: "info",
    line: `England and Wales bank holidays: ${resolution.path} (sha256 ${digest}) adds ${source.addedYears.join(", ")} to the shipped table, which now covers ${source.firstYear.toString()} to ${source.lastYear.toString()}`,
  };
}
