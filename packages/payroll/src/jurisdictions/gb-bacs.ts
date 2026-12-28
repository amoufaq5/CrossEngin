import { z } from "zod";
import {
  PayrollRefusal,
  sumMinor,
  type PaymentFileInput,
  type PayrollPaymentFile,
} from "../contract.js";
import {
  GB_BANK_HOLIDAY_FIRST_YEAR,
  GB_BANK_HOLIDAY_SOURCE,
  gbBankHoliday,
  gbBankHolidayLastYear,
  gbBankHolidaysCover,
} from "./gb-bank-holidays.js";
import {
  MODULUS_OUTCOME_ADMITS,
  checkUkAccount,
  gbModulusTable,
  type ModulusTable,
} from "./gb-modulus.js";

/**
 * A Bacs Standard 18 direct credit file for a UK payroll run: one single-processing-day submission
 * of 80-character labels and 100-character records,
 *
 *   VOL1, HDR1, HDR2, UHL1, one credit record (transaction code 99) per employee paid,
 *   one contra record (transaction code 17) debiting the employer's account, EOF1, EOF2, UTL1,
 *
 * separated by CRLF. The layouts are those of the published bank implementation guides, since Bacs
 * itself publishes the Standard 18 specification only to approved software suppliers: HSBC's
 * "Bacs Standard 18 Message Implementation Guide" (February 2022), checked against ING's
 * "Domestic UK payments file format description" (v1.5, August 2025). Where the two differ, HSBC's
 * is followed (it covers the full label set). No bank or bureau has accepted a file built here.
 *
 * Choices this builder makes, each stated where a bank's own rules may differ:
 * - The Bacs processing day is the banking day before the pay date (the value day). Weekends and
 *   England and Wales bank holidays are skipped (`gb-bank-holidays.ts`, GOV.UK's list for the years
 *   `GB_BANK_HOLIDAY_FIRST_YEAR` to `gbBankHolidayLastYear()`, which is the shipped last year unless
 *   the operator supplied GOV.UK's later list at boot, ADR-0645); a pay date, processing day or day
 *   between them outside the years that list covers is refused `bank_holidays_unknown` rather than
 *   guessed (ADR-0626). `bacs.processingDay` still overrides the computed day, and must itself be a
 *   banking day.
 * - Every sorting code and account number, the employer's and each employee's, is modulus checked
 *   against Vocalink's tables (`gb-modulus.ts`); one that fails is refused `bank_account_invalid`,
 *   naming the employee, before any file is produced. A sorting code the tables do not cover cannot
 *   be checked and is let through, as the specification says.
 * - Text fields use the Bacs character set (A–Z, 0–9, space, `.`, `&`, `/`, `-`). An employee's
 *   name is upper-cased, accents dropped and anything else replaced by a space, as banks do; the
 *   employer's own fields are refused rather than rewritten.
 * - The 4-character free-format field is left blank: HSBC allows a `/` and three random characters
 *   for PAYE payments, which this file does not need to carry.
 * - An employee whose net pay is zero has no record; a file with nobody to pay is refused.
 */
export const GB_BACS_STANDARD18_FORMAT = "bacs_standard18";

const BACS_TEXT = /^[A-Z0-9 .&/-]+$/;
/** The largest single Bacs credit, £20,000,000.00. */
const MAX_PAYMENT_PENCE = 2_000_000_000;

const bacsText = (max: number) =>
  z
    .string()
    .transform((v) => v.toUpperCase())
    .pipe(z.string().min(1).max(max).regex(BACS_TEXT, "must use only A-Z, 0-9, space, . & / -"));

export const GbBacsEmployerFactsSchema = z
  .object({
    /** The Service User Number Bacs assigned to the employer (6 digits). */
    serviceUserNumber: z.string().regex(/^\d{6}$/, "must be the 6-digit Service User Number"),
    originatingSortCode: z.string().regex(/^\d{6}$/, "must be a 6-digit sort code"),
    originatingAccountNumber: z.string().regex(/^\d{8}$/, "must be an 8-digit account number"),
    /** The debited account's name as the bank holds it, up to 18 characters. */
    originatingAccountName: bacsText(18),
    /** The reference the employees' statements show; defaults to SALARY. */
    paymentReference: bacsText(18).optional(),
    /** The narrative on the employer's own statement for the contra; defaults to the period. */
    contraNarrative: bacsText(18).optional(),
    /** Overrides the computed processing day, e.g. around a bank holiday. */
    processingDay: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .strict();

/**
 * `payroll.employerFacts.GB`: the Bacs facts for the payment file, the RTI facts for the FPS, and
 * the GovTalk facts for the FPS envelope (ADR-0653), each judged by the document that reads it.
 */
export const GbEmployerFactsSchema = z
  .object({
    bacs: GbBacsEmployerFactsSchema.optional(),
    rti: z.record(z.unknown()).optional(),
    govTalk: z.record(z.unknown()).optional(),
  })
  .strict();

export const GbBacsBankFactsSchema = z
  .object({
    sortCode: z.string().regex(/^\d{6}$/, "must be a 6-digit sort code"),
    accountNumber: z.string().regex(/^\d{8}$/, "must be an 8-digit account number"),
    /** The account name, when it differs from the employee's name; up to 18 characters are sent. */
    accountName: z.string().min(1).max(70).optional(),
    /** A building society roll number, which goes in the reference field. */
    rollNumber: bacsText(18).optional(),
  })
  .strict();

function refuse(message: string): never {
  throw new PayrollRefusal("payment_facts_invalid", message);
}

function paths(error: z.ZodError): string {
  return error.issues.map((i) => i.path.join(".") || "(root)").join(", ");
}

function dayNumber(iso: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (m === null) refuse(`${iso} is not a date`);
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(t);
  if (d.getUTCMonth() !== Number(m[2]) - 1 || d.getUTCDate() !== Number(m[3])) {
    refuse(`${iso} is not a date`);
  }
  return Math.floor(t / 86_400_000);
}

const weekday = (day: number): number => new Date(day * 86_400_000).getUTCDay();
const isWeekend = (day: number): boolean => weekday(day) === 0 || weekday(day) === 6;
const isoOf = (day: number): string => new Date(day * 86_400_000).toISOString().slice(0, 10);

/** Refuses a day the bank holiday table does not cover: a missing holiday is a late payment. */
function requireCovered(day: number, what: string): void {
  const iso = isoOf(day);
  if (!gbBankHolidaysCover(iso)) {
    const year = Number(iso.slice(0, 4));
    const known = `${GB_BANK_HOLIDAY_FIRST_YEAR.toString()} to ${gbBankHolidayLastYear().toString()}`;
    // Names exactly what would let the file be made (ADR-0645): GOV.UK's list for the missing year,
    // supplied to the server as downloaded. A year before the table is one no Bacs file is made for.
    const remedy =
      year < GB_BANK_HOLIDAY_FIRST_YEAR
        ? "no Bacs file is made for a year before the table starts; correct the date"
        : `once GOV.UK publishes ${year.toString()} at ${GB_BANK_HOLIDAY_SOURCE.url}, the operator saves that file unchanged and names it in GB_BANK_HOLIDAYS_FILE, then restarts the server (or a release adds the year); until then pay this run another way`;
    throw new PayrollRefusal(
      "bank_holidays_unknown",
      `${what} ${iso} is outside the England and Wales bank holidays this deployment knows (${known}), so whether it is a banking day cannot be told; ${remedy}`,
    );
  }
}

/** A day Bacs processes on: not a weekend and not an England and Wales bank holiday. */
function isBankingDay(day: number): boolean {
  return !isWeekend(day) && gbBankHoliday(isoOf(day)) === null;
}

/** ` YYDDD`: a space, the year's last two digits and the day of the year. */
export function bacsJulian(day: number): string {
  const d = new Date(day * 86_400_000);
  const start = Date.UTC(d.getUTCFullYear(), 0, 1) / 86_400_000;
  const yy = String(d.getUTCFullYear() % 100).padStart(2, "0");
  return ` ${yy}${String(day - start + 1).padStart(3, "0")}`;
}

/**
 * The banking day before `payDay`, skipping weekends and England and Wales bank holidays. Every day
 * it steps over must be one the holiday table covers, or it refuses `bank_holidays_unknown`.
 */
export function bacsProcessingDay(payDay: number): number {
  let d = payDay - 1;
  requireCovered(d, "the Bacs processing day");
  while (!isBankingDay(d)) {
    d -= 1;
    requireCovered(d, "the Bacs processing day");
  }
  return d;
}

/** Upper case, accents dropped, anything outside the Bacs set a space, collapsed and cut to `max`. */
export function bacsName(raw: string, max = 18): string {
  const folded = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9 .&/-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return folded.slice(0, max).trimEnd();
}

const pad = (v: string, n: number): string => {
  if (v.length > n) throw new RangeError(`${v} is longer than ${n.toString()}`);
  return v.padEnd(n, " ");
};
const num = (v: number, n: number): string => {
  const s = String(v);
  if (!Number.isSafeInteger(v) || v < 0 || s.length > n)
    throw new RangeError(`${s} does not fit ${n.toString()} digits`);
  return s.padStart(n, "0");
};

/** Six base-36 characters from the minute the file was made: unique per employer per minute. */
function serialFrom(createdAt: string): string {
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms)) refuse("createdAt must be an ISO date-time");
  const v = Math.floor(ms / 60_000) % 36 ** 6;
  const s = v.toString(36).toUpperCase().padStart(6, "0");
  return s === "000000" ? "000001" : s;
}

function line(parts: readonly string[], width: number): string {
  const out = parts.join("");
  if (out.length !== width) {
    throw new RangeError(
      `a Standard 18 line is ${out.length.toString()} long, not ${width.toString()}`,
    );
  }
  return out;
}

/** Refuses an account that fails its modulus check, naming whose it is and never the digits. */
function accountRefusal(who: string): never {
  throw new PayrollRefusal(
    "bank_account_invalid",
    `${who}: the sort code and account number fail the UK modulus check, so they cannot be an account at that sort code; correct them before the file is made`,
  );
}

export function gbBacsStandard18File(
  input: PaymentFileInput,
  modulusTable: ModulusTable = gbModulusTable(),
): PayrollPaymentFile {
  if (input.currency !== "GBP") {
    throw new PayrollRefusal(
      "currency_mismatch",
      `a Bacs file is in GBP only, not ${input.currency}`,
    );
  }
  const outer = GbEmployerFactsSchema.safeParse(input.employerFacts);
  if (!outer.success) refuse(`GB employer facts are invalid at: ${paths(outer.error)}`);
  if (outer.data.bacs === undefined) {
    refuse("set payroll.employerFacts.GB.bacs: the Service User Number and the account debited");
  }
  const parsed = GbBacsEmployerFactsSchema.safeParse(outer.data.bacs);
  if (!parsed.success) refuse(`GB Bacs employer facts are invalid at: bacs.${paths(parsed.error)}`);
  const employer = parsed.data;

  const payDay = dayNumber(input.period.payDate);
  requireCovered(payDay, "the pay date");
  if (isWeekend(payDay)) {
    refuse(
      `the pay date ${input.period.payDate} is a weekend day; a Bacs credit arrives on a banking day`,
    );
  }
  const holiday = gbBankHoliday(input.period.payDate);
  if (holiday !== null) {
    refuse(
      `the pay date ${input.period.payDate} is a bank holiday (${holiday}); a Bacs credit arrives on a banking day`,
    );
  }
  const processingDay =
    employer.processingDay === undefined
      ? bacsProcessingDay(payDay)
      : dayNumber(employer.processingDay);
  if (employer.processingDay !== undefined)
    requireCovered(processingDay, "the Bacs processing day");
  if (processingDay >= payDay || !isBankingDay(processingDay)) {
    refuse(
      "the Bacs processing day must be a banking day (not a weekend or bank holiday) before the pay date",
    );
  }
  if (
    !MODULUS_OUTCOME_ADMITS[
      checkUkAccount(employer.originatingSortCode, employer.originatingAccountNumber, modulusTable)
    ]
  ) {
    accountRefusal("the employer's originating account (payroll.employerFacts.GB.bacs)");
  }
  const created = /^(\d{4}-\d{2}-\d{2})T/.exec(input.createdAt)?.[1];
  if (created === undefined) refuse("createdAt must be an ISO date-time");
  const creationDay = dayNumber(created);
  if (creationDay > processingDay) {
    refuse(
      `the Bacs processing day for a ${input.period.payDate} pay date has passed; pay this run another way or set bacs.processingDay`,
    );
  }

  const sun = employer.serviceUserNumber;
  const serial = serialFrom(input.createdAt);
  const reference = employer.paymentReference ?? "SALARY";
  const unit = input.period.frequency === "monthly" ? "M" : "W";
  const contraNarrative =
    employer.contraNarrative ??
    `PAYROLL ${input.period.taxYear.slice(2)} ${unit}${input.period.periodNumber.toString()}`.slice(
      0,
      18,
    );

  const records: string[] = [];
  const invalid: string[] = [];
  const failing: string[] = [];
  let total = 0;
  for (const entry of input.entries) {
    if (entry.netMinor === 0) continue;
    if (entry.netMinor < 0 || entry.netMinor > MAX_PAYMENT_PENCE) {
      refuse(
        `employee ${entry.employee.employeeId}: a Bacs credit must be between £0.01 and £20,000,000.00`,
      );
    }
    const bank = GbBacsBankFactsSchema.safeParse(entry.bankFacts);
    if (!bank.success) {
      invalid.push(`${entry.employee.employeeId} (${paths(bank.error)})`);
      continue;
    }
    if (
      !MODULUS_OUTCOME_ADMITS[
        checkUkAccount(bank.data.sortCode, bank.data.accountNumber, modulusTable)
      ]
    ) {
      failing.push(entry.employee.employeeId);
      continue;
    }
    const name = bacsName(bank.data.accountName ?? entry.displayName);
    if (name.length === 0) {
      invalid.push(`${entry.employee.employeeId} (account name)`);
      continue;
    }
    records.push(
      line(
        [
          bank.data.sortCode,
          bank.data.accountNumber,
          "0",
          "99",
          employer.originatingSortCode,
          employer.originatingAccountNumber,
          pad("", 4),
          num(entry.netMinor, 11),
          pad(employer.originatingAccountName, 18),
          pad(bank.data.rollNumber ?? reference, 18),
          pad(name, 18),
        ],
        100,
      ),
    );
    total = sumMinor([total, entry.netMinor]);
  }
  if (invalid.length > 0) {
    refuse(`bank facts are invalid for employee(s): ${invalid.slice(0, 20).join(", ")}`);
  }
  if (failing.length > 0) {
    accountRefusal(`employee(s) ${failing.slice(0, 20).join(", ")}`);
  }
  if (records.length === 0) refuse("no employee in this run has net pay to send");

  const contra = line(
    [
      employer.originatingSortCode,
      employer.originatingAccountNumber,
      "0",
      "17",
      employer.originatingSortCode,
      employer.originatingAccountNumber,
      pad("", 4),
      num(total, 11),
      pad(contraNarrative, 18),
      pad("CONTRA", 18),
      pad(employer.originatingAccountName, 18),
    ],
    100,
  );

  const creation = bacsJulian(creationDay);
  const expiration = bacsJulian(processingDay + 30);
  const vol1 = line(
    ["VOL1", serial, " ", pad("", 20), pad("", 10), sun, pad("", 4), pad("", 28), "1"],
    80,
  );
  const hdr1Body = [
    "A",
    sun,
    "S",
    "  ",
    "1",
    sun,
    serial,
    "0001",
    "0001",
    pad("", 4),
    pad("", 2),
    creation,
    expiration,
    " ",
  ].join("");
  const hdr1 = line(["HDR1", hdr1Body, "000000", pad("", 13), pad("", 7)], 80);
  const hdr2Body = ["F", "02000", "00100", pad("", 35), "00", pad("", 28)].join("");
  const hdr2 = line(["HDR2", hdr2Body], 80);
  const uhl1 = line(
    [
      "UHL1",
      bacsJulian(processingDay),
      pad("999999", 10),
      "00",
      "000000",
      "1 DAILY  ",
      "001",
      pad("", 7),
      pad("", 7),
      pad("", 26),
    ],
    80,
  );
  const eof1 = line(["EOF1", hdr1Body, "000000", pad("", 13), pad("", 7)], 80);
  const eof2 = line(["EOF2", hdr2Body], 80);
  const utl1 = line(
    [
      "UTL1",
      num(total, 13),
      num(total, 13),
      num(1, 7),
      num(records.length, 7),
      pad("", 10),
      pad("", 26),
    ],
    80,
  );

  const content =
    [vol1, hdr1, hdr2, uhl1, ...records, contra, eof1, eof2, utl1].join("\r\n") + "\r\n";
  return {
    format: GB_BACS_STANDARD18_FORMAT,
    fileName: `BACS18-${input.period.taxYear}-${unit}${input.period.periodNumber.toString()}.txt`,
    mediaType: "text/plain; charset=us-ascii",
    content,
  };
}
