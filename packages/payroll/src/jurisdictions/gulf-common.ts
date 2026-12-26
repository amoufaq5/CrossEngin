import type { z } from "zod";
import {
  PayrollCalculationInputSchema,
  PayrollRefusal,
  enteredBase,
  sumMinor,
  type CalculatedPayLine,
  type PaymentFileEntry,
  type PayPeriod,
  type PayrollCalculationInput,
  type PayrollCalculationResult,
  type PayrollJurisdiction,
} from "../contract.js";

/**
 * Helpers shared by the Saudi and Emirati modules, which have the same shape: monthly pay, no
 * income tax, social-insurance or pension contributions on a declared wage, an end-of-service
 * award computed from service length, and a tab- or comma-separated salary-transfer file.
 */

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Days since 1970-01-01 for a real calendar date; a malformed or impossible date is refused. */
export function epochDay(iso: string, what: string): number {
  const m = ISO_DATE.exec(iso);
  if (m === null)
    throw new PayrollRefusal("facts_invalid", `${what} ${iso} is not a YYYY-MM-DD date`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const t = Date.UTC(y, mo - 1, d);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) {
    throw new PayrollRefusal("facts_invalid", `${what} ${iso} is not a calendar date`);
  }
  return t / 86_400_000;
}

/** Calendar days from `from` to `to`, counting both ends. */
export function daysInclusive(from: string, to: string, what: string): number {
  return epochDay(to, what) - epochDay(from, what) + 1;
}

/**
 * Service counted for an end-of-service award: calendar days from hire to termination, both
 * ends included, less unpaid leave, which neither the Saudi nor the Emirati law counts as
 * service. Refuses a termination before hire and more unpaid leave than service.
 */
export function countedServiceDays(
  hireDate: string,
  terminationDate: string,
  unpaidLeaveDays: number,
): number {
  if (!Number.isSafeInteger(unpaidLeaveDays) || unpaidLeaveDays < 0) {
    throw new PayrollRefusal(
      "facts_invalid",
      "unpaidLeaveDays must be a non-negative whole number",
    );
  }
  const total = daysInclusive(hireDate, terminationDate, "service date");
  if (total < 1) {
    throw new PayrollRefusal(
      "facts_invalid",
      `terminationDate ${terminationDate} is before hireDate ${hireDate}`,
    );
  }
  if (unpaidLeaveDays > total) {
    throw new PayrollRefusal("facts_invalid", "unpaidLeaveDays exceeds the days of service");
  }
  return total - unpaidLeaveDays;
}

/** `numerator / denominator` rounded half up to a whole number, exactly. Both non-negative. */
export function divideHalfUp(numerator: bigint, denominator: bigint): number {
  if (numerator < 0n || denominator <= 0n)
    throw new RangeError("divideHalfUp takes non-negative operands");
  let q = numerator / denominator;
  if ((numerator % denominator) * 2n >= denominator) q += 1n;
  const out = Number(q);
  if (!Number.isSafeInteger(out))
    throw new RangeError("payroll figure exceeds the safe integer range");
  return out;
}

/** A minor amount (two decimal places) as text, `1234.50`; the separator is the file format's. */
export function amountText(minor: number, separator: "." | ","): string {
  if (!Number.isSafeInteger(minor) || minor < 0)
    throw new RangeError("amountText takes a non-negative safe integer");
  const whole = Math.trunc(minor / 100);
  const cents = String(minor % 100).padStart(2, "0");
  return `${whole}${separator}${cents}`;
}

/** Major units for a `basis` sentence, `SAR 1,500.00`. */
export function money(currency: string, minor: number): string {
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(minor);
  const whole = Math.trunc(abs / 100).toLocaleString("en-US");
  return `${currency} ${sign}${whole}.${String(abs % 100).padStart(2, "0")}`;
}

/** A decimal rate string as a percentage, `"0.0975"` → `9.75%`. */
export function percent(rate: string): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(rate);
  if (m === null) throw new RangeError(`rate ${rate} is not a decimal`);
  const fraction = (m[2] ?? "").padEnd(2, "0");
  const intPart = String(Number(m[1] + fraction.slice(0, 2)));
  const rest = fraction.slice(2).replace(/0+$/, "");
  return `${intPart}${rest === "" ? "" : `.${rest}`}%`;
}

/** The exact sum of two decimal rate strings, `"0.125" + "0.025"` → `"0.150"`. */
export function addRates(a: string, b: string): string {
  const parse = (r: string): [bigint, number] => {
    const m = /^(\d+)(?:\.(\d+))?$/.exec(r);
    if (m === null) throw new RangeError(`rate ${r} is not a decimal`);
    const f = m[2] ?? "";
    return [BigInt(m[1] + f), f.length];
  };
  const [av, ad] = parse(a);
  const [bv, bd] = parse(b);
  const d = Math.max(ad, bd);
  const sum = av * 10n ** BigInt(d - ad) + bv * 10n ** BigInt(d - bd);
  if (d === 0) return sum.toString();
  const s = sum.toString().padStart(d + 1, "0");
  return `${s.slice(0, s.length - d)}.${s.slice(s.length - d)}`;
}

/** Parses the module's own facts, refusing what it cannot read. Issues name paths, never values. */
export function parseFacts<T>(
  schema: z.ZodType<T>,
  facts: unknown,
  jurisdiction: PayrollJurisdiction,
): T {
  const r = schema.safeParse(facts);
  if (!r.success) {
    const issues = r.error.issues
      .map((i) => `${i.path.length === 0 ? "(root)" : i.path.join(".")}: ${i.message}`)
      .join("; ");
    throw new PayrollRefusal(
      "facts_invalid",
      `${jurisdiction} jurisdiction facts are invalid: ${issues}`,
    );
  }
  return r.data;
}

/**
 * The common gates every Gulf calculation passes before any figure is computed: the contract
 * shape, the jurisdiction, the currency, a monthly period inside one calendar month, and a
 * year-to-date carried for the same tax year (the calendar year of the period).
 */
export function checkGulfInput(
  raw: PayrollCalculationInput,
  jurisdiction: PayrollJurisdiction,
  currency: string,
): PayrollCalculationInput {
  const parsed = PayrollCalculationInputSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ");
    const code = issues.startsWith("period") ? "period_invalid" : "facts_invalid";
    throw new PayrollRefusal(code, `payroll input is invalid at: ${issues}`);
  }
  const input = parsed.data;
  if (input.employee.jurisdiction !== jurisdiction) {
    throw new PayrollRefusal(
      "facts_invalid",
      `employee is in ${input.employee.jurisdiction}, not ${jurisdiction}`,
    );
  }
  if (input.currency !== currency) {
    throw new PayrollRefusal(
      "currency_mismatch",
      `${jurisdiction} payroll is paid in ${currency}, not ${input.currency}`,
    );
  }
  checkMonthlyPeriod(input.period, jurisdiction);
  if (input.yearToDate.taxYear !== input.period.taxYear) {
    throw new PayrollRefusal(
      "period_invalid",
      `year-to-date figures are for ${input.yearToDate.taxYear} and the period is in ${input.period.taxYear}`,
    );
  }
  epochDay(input.employee.hireDate, "hireDate");
  return input;
}

export function checkMonthlyPeriod(period: PayPeriod, jurisdiction: PayrollJurisdiction): void {
  if (period.frequency !== "monthly") {
    throw new PayrollRefusal(
      "period_invalid",
      `${jurisdiction} payroll is monthly, not ${period.frequency}`,
    );
  }
  let start: number;
  let end: number;
  try {
    start = epochDay(period.periodStart, "periodStart");
    end = epochDay(period.periodEnd, "periodEnd");
    epochDay(period.payDate, "payDate");
  } catch (e) {
    if (e instanceof PayrollRefusal) throw new PayrollRefusal("period_invalid", e.message);
    throw e;
  }
  if (end < start) throw new PayrollRefusal("period_invalid", "periodEnd is before periodStart");
  if (period.periodStart.slice(0, 7) !== period.periodEnd.slice(0, 7)) {
    throw new PayrollRefusal(
      "period_invalid",
      `${jurisdiction} pay period must fall inside one calendar month`,
    );
  }
  const year = period.periodStart.slice(0, 4);
  if (period.taxYear !== year) {
    throw new PayrollRefusal(
      "period_invalid",
      `${jurisdiction} tax year is the calendar year: expected ${year}`,
    );
  }
  if (period.periodNumber > 12 || period.periodNumber !== Number(period.periodStart.slice(5, 7))) {
    throw new PayrollRefusal(
      "period_invalid",
      `${jurisdiction} period number is the calendar month: expected ${Number(period.periodStart.slice(5, 7))}`,
    );
  }
}

/**
 * Assembles a result from the entered lines and the module's statutory lines. Entered earnings
 * and deductions are copied as entered; statutory lines are the module's. A negative net is
 * refused rather than paid.
 */
export function assembleResult(
  input: PayrollCalculationInput,
  ruleSetId: string,
  statutory: readonly CalculatedPayLine[],
  warnings: readonly string[],
): PayrollCalculationResult {
  const entered: CalculatedPayLine[] = input.lines.map((l) => ({
    code: l.code,
    label: l.label,
    kind: l.kind,
    amountMinor: l.amountMinor,
    statutory: false,
    basis: "Entered on the payslip.",
    liability: l.kind === "deduction" ? "other_deduction" : null,
  }));
  const statutoryCodes = new Set(statutory.map((l) => l.code));
  const clash = entered.find((l) => statutoryCodes.has(l.code));
  if (clash !== undefined) {
    throw new PayrollRefusal(
      "facts_invalid",
      `pay line code ${clash.code} is reserved for a statutory line`,
    );
  }
  const lines = [...entered, ...statutory];
  const of = (kind: CalculatedPayLine["kind"]): number[] =>
    lines.filter((l) => l.kind === kind).map((l) => l.amountMinor);
  const grossMinor = sumMinor(of("earning"));
  const deductions = sumMinor(of("deduction"));
  const employer = sumMinor(of("employer_contribution"));
  const netMinor = grossMinor - deductions;
  if (netMinor < 0) {
    throw new PayrollRefusal(
      "negative_net_pay",
      `deductions of ${deductions} exceed gross pay of ${grossMinor} minor units`,
    );
  }
  const figures: Record<string, number> = { ...input.yearToDate.figures };
  const add = (key: string, v: number): void => {
    figures[key] = sumMinor([figures[key] ?? 0, v]);
  };
  add("gross", grossMinor);
  add("net", netMinor);
  for (const l of statutory) {
    if (l.kind === "deduction" || l.kind === "employer_contribution") add(l.code, l.amountMinor);
  }
  return {
    jurisdiction: input.employee.jurisdiction,
    currency: input.currency,
    ruleSetId,
    lines,
    grossMinor,
    netMinor,
    employerCostMinor: sumMinor([grossMinor, employer]),
    yearToDate: { taxYear: input.yearToDate.taxYear, figures },
    warnings,
  };
}

/**
 * The entered insurable wage social insurance is computed on: insurable earnings less insurable
 * deductions, never below zero (`PAY_LINE_FLAG_MEANINGS.insurable`). Until ADR-0617 a deduction's
 * `insurable` flag was ignored here, while the UK and Egyptian modules took it off the wage, so one
 * salary sacrifice entered once was charged differently by country.
 */
export function insurableEarnings(input: PayrollCalculationInput): number {
  return enteredBase(input.lines, "insurable");
}

/** ISO 13616 check: the IBAN's mod-97 remainder is 1. Shape is the caller's to check. */
export function ibanChecksumValid(iban: string): boolean {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(iban)) return false;
  const rearranged = iban.slice(4) + iban.slice(0, 4);
  let remainder = 0;
  for (const ch of rearranged) {
    const digits = /\d/.test(ch) ? ch : String(ch.charCodeAt(0) - 55);
    for (const d of digits) remainder = (remainder * 10 + Number(d)) % 97;
  }
  return remainder === 1;
}

/** A field value a delimited file cannot carry: the delimiter, a line break or a control character. */
export function unsafeFieldChar(value: string, delimiter: string): boolean {
  // eslint-disable-next-line no-control-regex
  return value.includes(delimiter) || /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * The frozen facts of every entry in a salary-transfer file, in entry order, or a refusal. A payslip
 * with no snapshot (calculated before snapshots were kept) is refused by name, naming the employees,
 * rather than read from the employee's current facts, which is the defect the snapshot closes. A
 * snapshot that does not parse is refused as unreadable.
 */
export function frozenFactsOf<T>(
  entries: readonly PaymentFileEntry[],
  schema: z.ZodType<T>,
  what: string,
): T[] {
  const unfrozen = entries
    .filter((e) => e.filingFacts === undefined || e.filingFacts === null)
    .map((e) => e.employee.employeeId);
  if (unfrozen.length > 0) {
    throw new PayrollRefusal(
      "filing_facts_missing",
      `the ${what} reads each worker's identity as it was when the pay was calculated, and the payslips of these employees were calculated before that was kept: ${unfrozen.slice(0, 20).join(", ")}${unfrozen.length > 20 ? ` and ${(unfrozen.length - 20).toString()} more` : ""}; calculate the run again (a run already posted is reversed and run again)`,
    );
  }
  return entries.map((entry, index) => {
    const parsed = schema.safeParse(entry.filingFacts);
    if (!parsed.success) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `entry ${(index + 1).toString()}: the payslip's filing facts are unreadable at ${parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}; calculate the run again`,
      );
    }
    return parsed.data;
  });
}
