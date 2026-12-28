/**
 * Where the UK modulus checking table comes from, and what the server says at boot about it and about
 * the bank holiday table (ADR-0635).
 *
 * The build ships Vocalink's table (version 9.20, ADR-0626). Vocalink revises it several times a
 * year, and a stale table can refuse a valid account at a sorting code whose rule changed, so a
 * deployment may supply a newer download without a release: `GB_MODULUS_TABLE_DIR` names a directory
 * holding Vocalink's two files under their published names, `valacdos.txt` and `scsubtab.txt`, and
 * `GB_MODULUS_TABLE_VERSION` states which version they are (the files do not say). Both are read once
 * at boot and parsed with the same strict parser the shipped copy goes through; one unreadable line,
 * a file that is not plain ASCII text, a weight table with fewer than half the shipped rows or an
 * empty substitution table refuses the boot by name rather than starting on a partial table, because
 * a range dropped from the table is a range whose accounts go unchecked and are then let through
 * (`not_checkable` admits, as the specification says).
 *
 * Neither file is a secret, so a mounted directory is the right route for them, unlike the keys
 * ADR-0301 keeps in the environment. `cli.ts` reads `process.env` nowhere by design, so a variable
 * needs a module rather than a flag. This module reads files and formats lines; the table itself is
 * installed process-wide by `installGbModulusTable` (see its comment for why process-wide).
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import {
  GB_BANK_HOLIDAY_SOURCE,
  GB_MODULUS_TABLE_SOURCE,
  MODULUS_TABLE_VERSION_PATTERN,
  ModulusTableInvalid,
  buildModulusTable,
  compareModulusTableVersions,
  gbBankHolidayCoverage,
  gbShippedModulusTable,
  type ModulusTable,
  type ModulusTableSource,
} from "@crossengin/operate-runtime";

export const GB_MODULUS_TABLE_DIR_VAR = "GB_MODULUS_TABLE_DIR";
export const GB_MODULUS_TABLE_VERSION_VAR = "GB_MODULUS_TABLE_VERSION";

/** Vocalink's published file names, read under exactly these names. */
export const GB_MODULUS_FILES = Object.freeze({
  weights: "valacdos.txt",
  substitutions: "scsubtab.txt",
});

/** The shipped weight table is about 94 KB; a megabyte is room for growth and refuses a wrong file. */
export const GB_MODULUS_FILE_MAX_BYTES = 1_048_576;

export const GB_MODULUS_TABLE_REFUSAL_REASONS = [
  "version_absent",
  "directory_absent",
  "version_malformed",
  "directory_not_absolute",
  "file_unreadable",
  "file_too_large",
  "file_not_text",
  "table_invalid",
  "table_incomplete",
] as const;
export type GbModulusTableRefusalReason = (typeof GB_MODULUS_TABLE_REFUSAL_REASONS)[number];

export class GbModulusTableRefused extends Error {
  override readonly name = "GbModulusTableRefused";
  constructor(
    readonly reason: GbModulusTableRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

export type GbModulusTableResolution =
  | { readonly kind: "shipped" }
  | {
      readonly kind: "supplied";
      readonly table: ModulusTable;
      readonly version: string;
      readonly directory: string;
      /** SHA-256 of each file as read, so an operator can tell which download is in use. */
      readonly digests: { readonly weights: string; readonly substitutions: string };
    };

/** How the two files are read; a test substitutes its own. */
export interface GbModulusFileReader {
  /** The file's size in bytes, or throws when it cannot be read. */
  size(path: string): Promise<number>;
  read(path: string): Promise<Uint8Array>;
}

const FS_READER: GbModulusFileReader = {
  async size(path) {
    const s = await stat(path);
    if (!s.isFile()) throw new Error("not a regular file");
    return s.size;
  },
  read: (path) => readFile(path),
};

function set(env: Readonly<Record<string, string | undefined>>, name: string): string | null {
  const v = env[name];
  return v === undefined || v.trim().length === 0 ? null : v.trim();
}

async function readTableFile(
  reader: GbModulusFileReader,
  directory: string,
  name: string,
): Promise<{ readonly text: string; readonly digest: string }> {
  const path = join(directory, name);
  let size: number;
  let bytes: Uint8Array;
  try {
    size = await reader.size(path);
    if (size > GB_MODULUS_FILE_MAX_BYTES) {
      throw new GbModulusTableRefused(
        "file_too_large",
        `${path} is ${size.toString()} bytes, more than the ${GB_MODULUS_FILE_MAX_BYTES.toString()} a Vocalink table can be; is it the right file?`,
      );
    }
    bytes = await reader.read(path);
  } catch (e) {
    if (e instanceof GbModulusTableRefused) throw e;
    throw new GbModulusTableRefused(
      "file_unreadable",
      `${path} cannot be read (${e instanceof Error ? e.message : String(e)}); ${GB_MODULUS_TABLE_DIR_VAR} must name a directory holding ${GB_MODULUS_FILES.weights} and ${GB_MODULUS_FILES.substitutions}`,
    );
  }
  if (bytes.byteLength > GB_MODULUS_FILE_MAX_BYTES) {
    throw new GbModulusTableRefused(
      "file_too_large",
      `${path} is more than the ${GB_MODULUS_FILE_MAX_BYTES.toString()} bytes a Vocalink table can be; is it the right file?`,
    );
  }
  // Vocalink's files are plain ASCII: digits, letters, spaces and line ends. Anything else (a byte
  // order mark, a word processor's export, a binary download) is refused here with the byte's
  // place, rather than surfacing as a puzzling "not a number" on line 1.
  for (let i = 0; i < bytes.byteLength; i += 1) {
    const b = bytes[i]!;
    const allowed = b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e);
    if (!allowed) {
      throw new GbModulusTableRefused(
        "file_not_text",
        `${path} is not plain ASCII text (byte ${i.toString()} is 0x${b.toString(16).padStart(2, "0")}); supply the file as Vocalink publishes it`,
      );
    }
  }
  return {
    text: Buffer.from(bytes).toString("latin1"),
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
}

/**
 * The table this deployment checks UK accounts against: the shipped one when neither variable is
 * set, otherwise the files the directory holds. Throws `GbModulusTableRefused` on anything else; the
 * caller turns that into a refused boot, since a payroll Bacs file must never be checked against a
 * table nobody can vouch for.
 */
export async function resolveGbModulusTable(
  env: Readonly<Record<string, string | undefined>>,
  reader: GbModulusFileReader = FS_READER,
): Promise<GbModulusTableResolution> {
  const directory = set(env, GB_MODULUS_TABLE_DIR_VAR);
  const version = set(env, GB_MODULUS_TABLE_VERSION_VAR);
  if (directory === null && version === null) return { kind: "shipped" };
  if (directory === null) {
    throw new GbModulusTableRefused(
      "directory_absent",
      `${GB_MODULUS_TABLE_VERSION_VAR} is set and ${GB_MODULUS_TABLE_DIR_VAR} is not; name the directory holding the table, or unset both to use the shipped Vocalink ${GB_MODULUS_TABLE_SOURCE.version}`,
    );
  }
  if (version === null) {
    throw new GbModulusTableRefused(
      "version_absent",
      `${GB_MODULUS_TABLE_DIR_VAR} is set and ${GB_MODULUS_TABLE_VERSION_VAR} is not; say which Vocalink version the files are (for example ${GB_MODULUS_TABLE_SOURCE.version}), since the files do not`,
    );
  }
  if (!MODULUS_TABLE_VERSION_PATTERN.test(version)) {
    throw new GbModulusTableRefused(
      "version_malformed",
      `${GB_MODULUS_TABLE_VERSION_VAR} must be a Vocalink version as Vocalink writes it, a number, a point and two digits (for example ${GB_MODULUS_TABLE_SOURCE.version})`,
    );
  }
  if (!isAbsolute(directory)) {
    throw new GbModulusTableRefused(
      "directory_not_absolute",
      `${GB_MODULUS_TABLE_DIR_VAR} must be an absolute path, so which directory is read does not depend on where the server was started`,
    );
  }
  const weights = await readTableFile(reader, directory, GB_MODULUS_FILES.weights);
  const substitutions = await readTableFile(reader, directory, GB_MODULUS_FILES.substitutions);
  let table: ModulusTable;
  try {
    table = buildModulusTable(weights.text, substitutions.text);
  } catch (e) {
    if (!(e instanceof ModulusTableInvalid)) throw e;
    throw new GbModulusTableRefused(
      "table_invalid",
      `the modulus table in ${directory} is refused whole: ${e.message}`,
    );
  }
  const shipped = gbShippedModulusTable();
  if (table.rows.length * 2 < shipped.rows.length) {
    throw new GbModulusTableRefused(
      "table_incomplete",
      `${join(directory, GB_MODULUS_FILES.weights)} has ${table.rows.length.toString()} rows, fewer than half the ${shipped.rows.length.toString()} of the shipped Vocalink ${GB_MODULUS_TABLE_SOURCE.version}; a cut-short file leaves sorting codes unchecked, so it is refused`,
    );
  }
  if (table.substitutions.size === 0) {
    throw new GbModulusTableRefused(
      "table_incomplete",
      `${join(directory, GB_MODULUS_FILES.substitutions)} is empty; Vocalink's substitution table has never been empty, so the file is taken to be cut short`,
    );
  }
  return {
    kind: "supplied",
    table,
    version,
    directory,
    digests: { weights: weights.digest, substitutions: substitutions.digest },
  };
}

/** The boot line for the table in use; a warning when a supplied table is not the newer one. */
export function formatGbModulusTable(
  source: ModulusTableSource,
  resolution: GbModulusTableResolution,
): { readonly level: "info" | "warn"; readonly line: string } {
  if (source.origin === "shipped" || resolution.kind === "shipped") {
    return {
      level: "info",
      line:
        `UK modulus table: Vocalink ${source.version} (published ${GB_MODULUS_TABLE_SOURCE.publishedOn}), shipped with this build` +
        ` — ${source.rows.toString()} rows, ${source.substitutions.toString()} substitutions;` +
        ` set ${GB_MODULUS_TABLE_DIR_VAR} and ${GB_MODULUS_TABLE_VERSION_VAR} to use a newer download`,
    };
  }
  const shipped = gbShippedModulusTable();
  const notNewer =
    compareModulusTableVersions(source.version, GB_MODULUS_TABLE_SOURCE.version) <= 0;
  const fewer = source.rows < shipped.rows.length;
  const notes: string[] = [];
  if (notNewer) {
    notes.push(
      `version ${source.version} is not newer than the shipped ${GB_MODULUS_TABLE_SOURCE.version}`,
    );
  }
  if (fewer) {
    notes.push(
      `it has fewer rows than the shipped table's ${shipped.rows.length.toString()}, so some sorting codes the shipped table checks go unchecked`,
    );
  }
  return {
    level: notes.length > 0 ? "warn" : "info",
    line:
      `UK modulus table: Vocalink ${source.version} as declared, supplied from ${source.location ?? resolution.directory}` +
      ` — ${source.rows.toString()} rows, ${source.substitutions.toString()} substitutions;` +
      ` sha256 ${GB_MODULUS_FILES.weights} ${resolution.digests.weights.slice(0, 16)},` +
      ` ${GB_MODULUS_FILES.substitutions} ${resolution.digests.substitutions.slice(0, 16)}` +
      (notes.length > 0 ? `; ${notes.join("; ")}` : ""),
  };
}

/**
 * The boot line for the bank holiday table: a warning once its last covered day is less than twelve
 * months away, because from then a monthly payroll has under a year of pay dates before its Bacs
 * file is refused `bank_holidays_unknown`. The warning names exactly what to supply (ADR-0645): GOV.UK's
 * `bank-holidays.json` once it lists the next year, named in `GB_BANK_HOLIDAYS_FILE` — no release.
 */
export function formatGbBankHolidayCoverage(today: string): {
  readonly level: "info" | "warn";
  readonly line: string;
} {
  const c = gbBankHolidayCoverage(today);
  if (c === null) {
    return {
      level: "warn",
      line: `England and Wales bank holidays: today (${today}) could not be read as a date, so whether the table is running out was not checked`,
    };
  }
  const known = `England and Wales bank holidays known for ${c.firstYear.toString()} to ${c.lastYear.toString()} (GOV.UK's list: the shipped years, fetched ${GB_BANK_HOLIDAY_SOURCE.fetchedOn}, and any a supplied file adds)`;
  if (!c.expiresWithinAYear) {
    return {
      level: "info",
      line: `${known}; a Bacs file can be made for pay dates to ${c.lastCoveredDay}`,
    };
  }
  const when =
    c.daysLeft >= 0
      ? `runs out in ${c.daysLeft.toString()} day(s), on ${c.lastCoveredDay}`
      : `ran out on ${c.lastCoveredDay}`;
  return {
    level: "warn",
    line: `${known}; the table ${when}: a UK Bacs file for a later pay date is refused bank_holidays_unknown until the next year is known — once GOV.UK lists ${(c.lastYear + 1).toString()} at ${GB_BANK_HOLIDAY_SOURCE.url}, save that file unchanged, name it in GB_BANK_HOLIDAYS_FILE and restart (or take a release that adds it)`,
  };
}
