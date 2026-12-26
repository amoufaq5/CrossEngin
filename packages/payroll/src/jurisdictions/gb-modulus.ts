import { GB_MODULUS_TABLE_SOURCE, GB_SCSUBTAB_TEXT, GB_VALACDOS_TEXT } from "./gb-modulus-table.js";

/**
 * UK sort code and account number modulus checking, as Vocalink's specification "Validating account
 * numbers — UK modulus checking" (version 9.20, 4 November 2026) defines it: the standard modulus
 * 10 and 11 checks and the double alternate check, with exceptions 1 to 14 and the sorting code
 * substitution table, read from the published `valacdos.txt` and `scsubtab.txt` (ADR-0626).
 *
 * What a result means is the specification's own warning: a valid number is *possible* at that
 * sorting code, not known to exist there. A sorting code that no row covers cannot be checked and is
 * presumed valid (section 2.2.1, step 1). The specification also says to check the sorting code
 * against the EISCD first; this build has no EISCD, so a sorting code in a covered range that is not
 * in use is checked against its range's rule as though it were.
 *
 * Only the standard eight-digit account number is checked; the conversions of section 2.1.2 (ten,
 * nine, seven and six digit numbers) are the caller's, and the Bacs file already insists on eight.
 */

export type ModulusAlgorithm = "MOD10" | "MOD11" | "DBLAL";

export interface ModulusWeightRow {
  readonly start: string;
  readonly end: string;
  readonly algorithm: ModulusAlgorithm;
  /** Fourteen weights, u v w x y z a b c d e f g h. */
  readonly weights: readonly number[];
  readonly exception: number | null;
}

export interface ModulusTable {
  readonly rows: readonly ModulusWeightRow[];
  readonly substitutions: ReadonlyMap<string, string>;
}

export type ModulusCheckOutcome =
  /** Every check the table requires passed. */
  | "valid"
  /** A required check failed: the number cannot be an account at that sorting code. */
  | "invalid"
  /** No row covers the sorting code, so nothing can be checked (presumed valid). */
  | "not_checkable"
  /** Exception 6: a foreign currency account, which the checks cannot be used for (presumed valid). */
  | "foreign_currency";

/** Whether an outcome lets a payment go: only a failed check stops one. */
export const MODULUS_OUTCOME_ADMITS: Readonly<Record<ModulusCheckOutcome, boolean>> = Object.freeze(
  {
    valid: true,
    invalid: false,
    not_checkable: true,
    foreign_currency: true,
  },
);

export class ModulusTableInvalid extends Error {
  override readonly name = "ModulusTableInvalid";
}

const SORT_CODE = /^\d{6}$/;
const ACCOUNT = /^\d{8}$/;
const ALGORITHMS = new Set<ModulusAlgorithm>(["MOD10", "MOD11", "DBLAL"]);

/**
 * `valacdos.txt`: start and end sorting code, the algorithm, fourteen signed weights and an optional
 * exception, separated by spaces. A line that does not have that shape refuses the whole table
 * rather than being skipped, because a skipped row is a range whose accounts silently go unchecked.
 *
 * The rows must also have the table's published arrangement (ADR-0635), because `checkUkAccount`
 * reads the first two rows covering a sorting code as the first and second check: rows in ascending
 * order of their start, a range covered by at most two rows, and a row overlapping the one before it
 * covering exactly the same range. Every Vocalink table has that shape (version 9.20: 1,172 rows,
 * none out of order, none overlapping a different range); a file that does not was edited or
 * mangled, and reading it would pair rows into checks the specification never wrote.
 */
export function parseModulusWeightTable(text: string): readonly ModulusWeightRow[] {
  const rows: ModulusWeightRow[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (line.length === 0) return;
    const parts = line.split(/\s+/);
    const where = `valacdos line ${(index + 1).toString()}`;
    if (parts.length !== 17 && parts.length !== 18) {
      throw new ModulusTableInvalid(`${where} has ${parts.length.toString()} fields, not 17 or 18`);
    }
    const [start, end, algorithm, ...rest] = parts as [string, string, string, ...string[]];
    if (!SORT_CODE.test(start) || !SORT_CODE.test(end) || start > end) {
      throw new ModulusTableInvalid(`${where} does not name a sorting code range`);
    }
    if (!ALGORITHMS.has(algorithm as ModulusAlgorithm)) {
      throw new ModulusTableInvalid(`${where} names no known algorithm`);
    }
    const numbers = rest.map((v) => {
      if (!/^-?\d{1,3}$/.test(v))
        throw new ModulusTableInvalid(`${where} has a field that is not a number`);
      return Number(v);
    });
    const weights = numbers.slice(0, 14);
    const exception = numbers.length === 15 ? numbers[14]! : null;
    if (exception !== null && (exception < 1 || exception > 14)) {
      throw new ModulusTableInvalid(
        `${where} names exception ${exception.toString()}, not 1 to 14`,
      );
    }
    const previous = rows[rows.length - 1];
    if (previous !== undefined) {
      if (start < previous.start) {
        throw new ModulusTableInvalid(
          `${where} starts before the row above it; the table's rows are in ascending order`,
        );
      }
      if (start <= previous.end) {
        if (start !== previous.start || end !== previous.end) {
          throw new ModulusTableInvalid(
            `${where} overlaps the row above it without covering exactly the same range`,
          );
        }
        const beforeThat = rows[rows.length - 2];
        if (beforeThat !== undefined && beforeThat.start === start && beforeThat.end === end) {
          throw new ModulusTableInvalid(
            `${where} is a third row for one range; a range has at most two checks`,
          );
        }
      }
    }
    rows.push({
      start,
      end,
      algorithm: algorithm as ModulusAlgorithm,
      weights: Object.freeze(weights),
      exception,
    });
  });
  if (rows.length === 0) throw new ModulusTableInvalid("the modulus weight table has no rows");
  return Object.freeze(rows);
}

/** `scsubtab.txt`: an original sorting code and its substitute on each line. */
export function parseSortCodeSubstitutions(text: string): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line.length === 0) return;
    const parts = line.split(/\s+/);
    if (parts.length !== 2 || !SORT_CODE.test(parts[0]!) || !SORT_CODE.test(parts[1]!)) {
      throw new ModulusTableInvalid(
        `scsubtab line ${(index + 1).toString()} is not two sorting codes`,
      );
    }
    if (out.has(parts[0]!)) {
      throw new ModulusTableInvalid(`scsubtab names ${parts[0]!} twice`);
    }
    out.set(parts[0]!, parts[1]!);
  });
  return out;
}

export function buildModulusTable(valacdos: string, scsubtab: string): ModulusTable {
  return Object.freeze({
    rows: parseModulusWeightTable(valacdos),
    substitutions: parseSortCodeSubstitutions(scsubtab),
  });
}

let shippedTable: ModulusTable | null = null;

/** The table this build ships (Vocalink version 9.20), parsed once. */
export function gbShippedModulusTable(): ModulusTable {
  shippedTable ??= buildModulusTable(GB_VALACDOS_TEXT, GB_SCSUBTAB_TEXT);
  return shippedTable;
}

/** Where the table in use came from, for the boot line (ADR-0635). */
export interface ModulusTableSource {
  /** `shipped`: the copy in this build. `supplied`: files a deployment named at boot. */
  readonly origin: "shipped" | "supplied";
  /** Vocalink's version: the shipped one's, or the one the deployment declared for its files. */
  readonly version: string;
  /** The directory the supplied files were read from; null for the shipped table. */
  readonly location: string | null;
  readonly rows: number;
  readonly substitutions: number;
}

let active: { readonly table: ModulusTable; readonly source: ModulusTableSource } | null = null;

/**
 * The table every UK modulus check uses: a supplied one once `installGbModulusTable` has been
 * called, otherwise the shipped one (ADR-0635).
 *
 * Process-wide on purpose. The table is reference data about UK sorting codes, the same for every
 * company a deployment serves, and it is chosen once at boot from the deployment's own
 * configuration — the shipped bank holiday table is a module constant for the same reason. Threading
 * it through each payment file's input instead would put a UK-only field on the jurisdiction-neutral
 * payroll contract and through every layer between the CLI and the handler, for a value no request
 * may choose.
 */
export function gbModulusTable(): ModulusTable {
  return active?.table ?? gbShippedModulusTable();
}

export function gbModulusTableSource(): ModulusTableSource {
  if (active !== null) return active.source;
  const shipped = gbShippedModulusTable();
  return {
    origin: "shipped",
    version: GB_MODULUS_TABLE_SOURCE.version,
    location: null,
    rows: shipped.rows.length,
    substitutions: shipped.substitutions.size,
  };
}

/**
 * Makes `table` the one every check uses, recording where it came from; `null` returns to the
 * shipped table. The caller parses the files first (`buildModulusTable`, which refuses a malformed
 * table whole), so nothing half-read can be installed.
 */
export function installGbModulusTable(
  supplied: {
    readonly table: ModulusTable;
    readonly version: string;
    readonly location: string;
  } | null,
): ModulusTableSource {
  active =
    supplied === null
      ? null
      : {
          table: supplied.table,
          source: {
            origin: "supplied",
            version: supplied.version,
            location: supplied.location,
            rows: supplied.table.rows.length,
            substitutions: supplied.table.substitutions.size,
          },
        };
  return gbModulusTableSource();
}

/**
 * A Vocalink version as Vocalink writes it (`9.20`, `8.10`): a major number, a point and exactly two
 * digits. Two digits because `9.3` would be ambiguous between "after 9.20" and "9.30".
 */
export const MODULUS_TABLE_VERSION_PATTERN = /^\d{1,2}\.\d{2}$/;

/** Compares two versions of that shape: negative when `a` is older than `b`. */
export function compareModulusTableVersions(a: string, b: string): number {
  const [aMajor, aMinor] = a.split(".").map(Number) as [number, number];
  const [bMajor, bMinor] = b.split(".").map(Number) as [number, number];
  return aMajor !== bMajor ? aMajor - bMajor : aMinor - bMinor;
}

/** Exception 2: the weights that replace the table's when a ≠ 0 (g ≠ 9, then g = 9). */
const EX2_WEIGHTS_G_NOT_9 = [0, 0, 1, 2, 5, 3, 6, 4, 8, 7, 10, 9, 3, 1] as const;
const EX2_WEIGHTS_G_9 = [0, 0, 0, 0, 0, 0, 0, 0, 8, 7, 10, 9, 3, 1] as const;

/** Positions in the fourteen digits: u..z are 0..5, a..h are 6..13. */
const B = 7;
const G = 12;
const H = 13;
/** Positions in the eight-digit account number alone. */
const ACC_A = 0;
const ACC_C = 2;
const ACC_G = 6;
const ACC_H = 7;

function digitsOf(sortCode: string, account: string): number[] {
  return [...sortCode, ...account].map(Number);
}

/** The sum of a number's decimal digits, for the double alternate check (14 counts as 1 + 4). */
function digitSum(n: number): number {
  let total = 0;
  for (const ch of String(Math.abs(n))) total += Number(ch);
  return total;
}

/** One row's check over a sorting code and account number, exceptions applied. */
function passes(row: ModulusWeightRow, sortCode: string, account: string): boolean {
  let weights = [...row.weights];
  let code = sortCode;
  const acc = account;
  const ex = row.exception;
  if (ex === 2 && acc[ACC_A] !== "0") {
    weights = [...(acc[ACC_G] === "9" ? EX2_WEIGHTS_G_9 : EX2_WEIGHTS_G_NOT_9)];
  }
  // Exceptions 7 and 10: zeroise u to b.
  if (
    (ex === 7 && acc[ACC_G] === "9") ||
    (ex === 10 && (acc.startsWith("09") || acc.startsWith("99")) && acc[ACC_G] === "9")
  ) {
    for (let i = 0; i <= B; i += 1) weights[i] = 0;
  }
  if (ex === 8) code = "090126";
  if (ex === 9) code = "309634";
  const digits = digitsOf(code, acc);
  if (row.algorithm === "DBLAL") {
    let total = 0;
    for (let i = 0; i < 14; i += 1) total += digitSum(digits[i]! * weights[i]!);
    if (ex === 1) total += 27;
    if (ex === 5) {
      const r = total % 10;
      const h = digits[H]!;
      return r === 0 ? h === 0 : 10 - r === h;
    }
    return total % 10 === 0;
  }
  let total = 0;
  for (let i = 0; i < 14; i += 1) total += digits[i]! * weights[i]!;
  const modulus = row.algorithm === "MOD10" ? 10 : 11;
  if (ex === 4) return total % 11 === digits[G]! * 10 + digits[H]!;
  if (ex === 5 && row.algorithm === "MOD11") {
    const r = total % 11;
    const g = digits[G]!;
    if (r === 0) return g === 0;
    if (r === 1) return false;
    return 11 - r === g;
  }
  return total % modulus === 0;
}

/** Exception 14's second check: drop h (when it is 0, 1 or 9) and shift a zero in at a. */
function exception14Second(row: ModulusWeightRow, sortCode: string, account: string): boolean {
  const h = account[ACC_H];
  if (h !== "0" && h !== "1" && h !== "9") return false;
  return passes({ ...row, exception: null }, sortCode, `0${account.slice(0, 7)}`);
}

/** Exception pairs where either check passing is enough (2/9, 10/11, 12/13). */
const EITHER_PASSES = new Set([2, 10, 12]);

export function checkUkAccount(
  sortCode: string,
  accountNumber: string,
  table: ModulusTable = gbModulusTable(),
): ModulusCheckOutcome {
  if (!SORT_CODE.test(sortCode) || !ACCOUNT.test(accountNumber)) return "invalid";
  const rows = table.rows.filter((r) => r.start <= sortCode && sortCode <= r.end).slice(0, 2);
  if (rows.length === 0) return "not_checkable";
  // Exception 6: a = 4..8 and g = h is a foreign currency account the checks cannot be used for.
  if (rows.some((r) => r.exception === 6)) {
    const a = Number(accountNumber[ACC_A]);
    if (a >= 4 && a <= 8 && accountNumber[ACC_G] === accountNumber[ACC_H]) {
      return "foreign_currency";
    }
  }
  const code = table.substitutions.get(sortCode) ?? sortCode;
  const [first, second] = rows as [ModulusWeightRow, ModulusWeightRow | undefined];
  const firstPasses = passes(first, code, accountNumber);
  if (second === undefined) {
    if (firstPasses) return "valid";
    if (first.exception === 14 && exception14Second(first, code, accountNumber)) return "valid";
    return "invalid";
  }
  if (first.exception !== null && EITHER_PASSES.has(first.exception)) {
    if (firstPasses) return "valid";
    return passes(second, code, accountNumber) ? "valid" : "invalid";
  }
  if (!firstPasses) return "invalid";
  // Exception 3: when c is 6 or 9 the double alternate check is not carried out.
  if (second.exception === 3 && (accountNumber[ACC_C] === "6" || accountNumber[ACC_C] === "9")) {
    return "valid";
  }
  return passes(second, code, accountNumber) ? "valid" : "invalid";
}
