import { z } from "zod";
import {
  PayrollRefusal,
  sumMinor,
  type PaymentFileInput,
  type PayrollPaymentFile,
} from "../contract.js";
import { AeFilingFactsSchema } from "./ae-filing-facts.js";
import {
  amountText,
  daysInclusive,
  epochDay,
  frozenFactsOf,
  ibanChecksumValid,
  unsafeFieldChar,
} from "./gulf-common.js";

/**
 * The UAE Wage Protection System Salary Information File (SIF), as the CBUAE layout is published
 * in agent banks' guides: comma-separated, one `EDR` (Employee Detail Record) per employee and one
 * `SCR` (Salary Control Record) summarising the file, here last, as the published sample has it.
 *
 *   EDR, Employee Unique ID (MOHRE person code), agent routing code (9 digits), employee account
 *        with the agent (IBAN), pay start date, pay end date (YYYY-MM-DD, same month), days in
 *        period (end − start + 1), fixed income, variable income, days on unpaid leave
 *   SCR, Employer Unique ID, employer's bank routing code (9 digits), file creation date
 *        (YYYY-MM-DD), file creation time (HHMM), salary month (MMYYYY), EDR count, total salary
 *        (sum of fixed and variable over every EDR), currency (AED), employer reference
 *
 * Amounts carry two decimals after a point. The optional `EVP` variable-pay breakdown is not
 * produced. Not verified against the CBUAE specification itself, which is not public: the record
 * layout follows Dubai Islamic Bank's published guide and sample, and some agents expect the SCR
 * first. The file name convention `<employer id><YYMMDDHHMMSS>.SIF` is the one in common use and
 * is not stated in that guide.
 */
export const AE_SIF_FORMAT = "ae_wps_sif";

const UAE_IBAN = /^AE\d{21}$/;

export const AeSifEmployerFactsSchema = z
  .object({
    /** Employer Unique ID assigned by MOHRE (13 to 35 digits). */
    employerUniqueId: z.string().regex(/^\d{13,35}$/, "must be 13 to 35 digits"),
    /** CBUAE routing code of the employer's bank (9 digits). */
    employerBankRoutingCode: z.string().regex(/^\d{9}$/, "must be 9 digits"),
    /** Documentary employer reference, up to 35 characters. */
    employerReference: z.string().min(1).max(35).optional(),
  })
  .strict();

export const AeSifBankFactsSchema = z
  .object({
    /** CBUAE head-office routing code of the employee's agent (bank or exchange house), 9 digits. */
    agentRoutingCode: z.string().regex(/^\d{9}$/, "must be 9 digits"),
    /** Employee's account with the agent: a 23-character UAE IBAN, or the agent's account number. */
    accountWithAgent: z.string().regex(/^[A-Z0-9]{1,23}$/, "must be up to 23 letters or digits"),
    /** Part of the net pay reported as variable income; the rest is fixed. */
    variableIncomeMinor: z.number().int().safe().nonnegative().default(0),
  })
  .strict();

export function aeSifFile(input: PaymentFileInput): PayrollPaymentFile {
  if (input.currency !== "AED") {
    throw new PayrollRefusal(
      "currency_mismatch",
      `the UAE SIF is in AED only, not ${input.currency}`,
    );
  }
  const employerParse = AeSifEmployerFactsSchema.safeParse(input.employerFacts);
  if (!employerParse.success) {
    throw new PayrollRefusal(
      "payment_facts_invalid",
      `employer facts are invalid at: ${employerParse.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}`,
    );
  }
  const employer = employerParse.data;
  if (
    employer.employerReference !== undefined &&
    unsafeFieldChar(employer.employerReference, ",")
  ) {
    throw new PayrollRefusal(
      "payment_facts_invalid",
      "employerReference must not contain a comma or line break",
    );
  }
  const created = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/.exec(input.createdAt);
  if (created === null) {
    throw new PayrollRefusal(
      "payment_facts_invalid",
      "createdAt must be an ISO date-time with seconds",
    );
  }
  const [, cy = "", cmo = "", cd = "", ch = "", cmi = "", cs = ""] = created;
  const { periodStart, periodEnd } = input.period;
  let days: number;
  try {
    epochDay(`${cy}-${cmo}-${cd}`, "createdAt");
    days = daysInclusive(periodStart, periodEnd, "pay period");
  } catch (e) {
    if (e instanceof PayrollRefusal) throw new PayrollRefusal("payment_facts_invalid", e.message);
    throw e;
  }
  if (Number(ch) > 23 || Number(cmi) > 59 || Number(cs) > 59) {
    throw new PayrollRefusal("payment_facts_invalid", "createdAt has an impossible time");
  }
  if (days < 1 || periodStart.slice(0, 7) !== periodEnd.slice(0, 7)) {
    throw new PayrollRefusal(
      "payment_facts_invalid",
      "the SIF pay period must fall inside one calendar month",
    );
  }
  if (input.entries.length === 0) {
    throw new PayrollRefusal("payment_facts_invalid", "a SIF needs at least one employee");
  }

  input.entries.forEach((entry, index) => {
    if (entry.employee.jurisdiction !== "AE") {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `entry ${(index + 1).toString()}: employee is not in AE`,
      );
    }
  });
  // The person code as it was when the pay was calculated (ADR-0643), never the profile's current
  // one: the EDR reports whose wage this was.
  const frozen = frozenFactsOf(input.entries, AeFilingFactsSchema, "UAE SIF");

  const rows: string[] = [];
  const totals: number[] = [];
  const seen = new Set<string>();
  input.entries.forEach((entry, index) => {
    const at = `entry ${index + 1}`;
    const personCode = frozen[index]?.molPersonCode;
    if (personCode === undefined) throw new Error("unreachable: one snapshot per entry");
    if (seen.has(personCode)) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: the same person code appears twice in one file`,
      );
    }
    seen.add(personCode);
    const bankParse = AeSifBankFactsSchema.safeParse(entry.bankFacts);
    if (!bankParse.success) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: bank facts are invalid at: ${bankParse.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}`,
      );
    }
    const bank = bankParse.data;
    if (
      bank.accountWithAgent.startsWith("AE") &&
      !(UAE_IBAN.test(bank.accountWithAgent) && ibanChecksumValid(bank.accountWithAgent))
    ) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: a UAE IBAN is AE, two check digits and 21 digits, and must pass the check`,
      );
    }
    if (!Number.isSafeInteger(entry.netMinor) || entry.netMinor < 0) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: netMinor must be a non-negative whole number of fils`,
      );
    }
    if (bank.variableIncomeMinor > entry.netMinor) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: variableIncomeMinor exceeds the net pay`,
      );
    }
    if (
      !Number.isSafeInteger(entry.daysOnLeave) ||
      entry.daysOnLeave < 0 ||
      entry.daysOnLeave > days
    ) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: daysOnLeave must be a whole number from 0 to the days in the period`,
      );
    }
    totals.push(entry.netMinor);
    rows.push(
      [
        "EDR",
        personCode,
        bank.agentRoutingCode,
        bank.accountWithAgent,
        periodStart,
        periodEnd,
        String(days),
        amountText(entry.netMinor - bank.variableIncomeMinor, "."),
        amountText(bank.variableIncomeMinor, "."),
        String(entry.daysOnLeave),
      ].join(","),
    );
  });

  const scr = [
    "SCR",
    employer.employerUniqueId,
    employer.employerBankRoutingCode,
    `${cy}-${cmo}-${cd}`,
    `${ch}${cmi}`,
    `${periodStart.slice(5, 7)}${periodStart.slice(0, 4)}`,
    String(rows.length),
    amountText(sumMinor(totals), "."),
    "AED",
    employer.employerReference ?? "",
  ].join(",");

  return {
    format: AE_SIF_FORMAT,
    fileName: `${employer.employerUniqueId}${cy.slice(2)}${cmo}${cd}${ch}${cmi}${cs}.SIF`,
    mediaType: "text/csv; charset=us-ascii",
    content: `${[...rows, scr].join("\n")}\n`,
  };
}
