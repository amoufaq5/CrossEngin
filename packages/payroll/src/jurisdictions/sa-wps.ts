import { z } from "zod";
import {
  PayrollRefusal,
  sumMinor,
  type PaymentFileInput,
  type PayrollPaymentFile,
} from "../contract.js";
import {
  amountText,
  epochDay,
  frozenFactsOf,
  ibanChecksumValid,
  unsafeFieldChar,
} from "./gulf-common.js";
import { SaFilingFactsSchema } from "./sa-filing-facts.js";

/**
 * The Saudi Wages Protection System wages file, as the Ministry's "WPS Wages File Specification"
 * lays it out: a tab-separated UTF-8 text file with one header group line and one content line
 * per employee, in the field order of the specification's figures 3 and 4. Amounts carry two
 * decimals after a **comma** (`1234567890123,12`), dates are `YYYYMMDD` (Gregorian here).
 *
 * Fields the bank fills after processing (`FILE-REJCDE`, `RET-CODE`, `TRN-REF`, `TRN-STATUS`,
 * `TRN-DATE`) are emitted empty. Not verified against a bank or against Mudad: the
 * specification is the Ministry's 2012-era bank file, the figures show the field order but not
 * whether a line of field tags precedes the values (this file carries values only), and banks
 * agree the exact upload layout with each establishment.
 */
export const SA_WPS_FORMAT = "sa_wps_wages_file";

const IBAN_SA = /^SA\d{22}$/;
const IBAN_ANY = /^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/;
const PREPAID = /^\d{20}$/;

export const SaWpsEmployerFactsSchema = z
  .object({
    /** SARIE ID of the establishment's bank, `[DEST-ID]` (4 letters). */
    destinationBankId: z.string().regex(/^[A-Z]{4}$/, "must be the four-letter SARIE bank ID"),
    /** Establishment ID registered with the bank, `[ESTB-ID]` (up to 10 digits). */
    establishmentBankId: z.string().regex(/^\d{1,10}$/, "must be up to 10 digits"),
    /** Establishment's account to debit, `[BANK-ACC]`: a Saudi IBAN (24 characters). */
    establishmentIban: z
      .string()
      .regex(IBAN_SA, "must be a 24-character Saudi IBAN")
      .refine(ibanChecksumValid, "fails the IBAN check digits"),
    /** Establishment's unique file reference, `[FILE-REF]` (up to 16 characters). */
    fileReference: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,16}$/, "must be 1 to 16 letters, digits, - or _"),
    /** Labour office and sequence, `[MOL-ESTBID]`, e.g. `1-123456`. */
    molEstablishmentId: z
      .string()
      .regex(/^\d{1,2}-\d{1,15}$/, "must be labour office and sequence, e.g. 1-123456"),
    /** Optional debit date, `[D-DATE]`; not later than the value date (the pay date). */
    debitDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional(),
  })
  .strict();

export const SaWpsBankFactsSchema = z
  .object({
    /** Employee's IBAN (Saudi, or a foreign IBAN up to 34) or a 20-digit prepaid record number. */
    account: z
      .string()
      .refine(
        (v) => PREPAID.test(v) || ((IBAN_SA.test(v) || IBAN_ANY.test(v)) && ibanChecksumValid(v)),
        "must be a valid IBAN or a 20-digit prepaid record number",
      ),
    /** SARIE ID of the employee's bank when it is not the establishment's, `[57-BANK]`. */
    beneficiaryBankId: z
      .string()
      .regex(/^[A-Z0-9]{4,11}$/, "must be a SARIE ID or SWIFT BIC")
      .optional(),
    /** Housing allowance included in `allowancesMinor`, reported as `[MOL-HAL]`. */
    housingAllowanceMinor: z.number().int().safe().nonnegative(),
    /** `[70-DET]`, e.g. `Salary`. */
    paymentDescription: z.string().min(1).max(140).optional(),
  })
  .strict();

function ymd(iso: string): string {
  return iso.replace(/-/g, "");
}

export function saWpsFile(input: PaymentFileInput): PayrollPaymentFile {
  if (input.currency !== "SAR") {
    throw new PayrollRefusal(
      "currency_mismatch",
      `the Saudi WPS file is in SAR only, not ${input.currency}`,
    );
  }
  const employerParse = SaWpsEmployerFactsSchema.safeParse(input.employerFacts);
  if (!employerParse.success) {
    throw new PayrollRefusal(
      "payment_facts_invalid",
      `employer facts are invalid at: ${employerParse.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}`,
    );
  }
  const employer = employerParse.data;
  try {
    epochDay(input.period.payDate, "payDate");
    if (employer.debitDate !== undefined) epochDay(employer.debitDate, "debitDate");
  } catch (e) {
    if (e instanceof PayrollRefusal) throw new PayrollRefusal("payment_facts_invalid", e.message);
    throw e;
  }
  const sent = /^(\d{4}-\d{2}-\d{2})T/.exec(input.createdAt)?.[1];
  if (sent === undefined) {
    throw new PayrollRefusal("payment_facts_invalid", "createdAt must be an ISO date-time");
  }
  if (input.period.payDate < sent) {
    throw new PayrollRefusal(
      "payment_facts_invalid",
      "the value date (payDate) must not be earlier than the sending date",
    );
  }
  if (
    employer.debitDate !== undefined &&
    (employer.debitDate > input.period.payDate || employer.debitDate < sent)
  ) {
    throw new PayrollRefusal(
      "payment_facts_invalid",
      "debitDate must be on or after the sending date and not later than the value date (payDate)",
    );
  }
  if (input.entries.length === 0) {
    throw new PayrollRefusal("payment_facts_invalid", "a WPS file needs at least one employee");
  }

  input.entries.forEach((entry, index) => {
    if (entry.employee.jurisdiction !== "SA") {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `entry ${(index + 1).toString()}: employee is not in SA`,
      );
    }
  });
  // The worker's ID and nationality as they were when the pay was calculated (ADR-0643), never the
  // profile's current ones: `[MOL-ID]` reports whose wage this was.
  const frozen = frozenFactsOf(input.entries, SaFilingFactsSchema, "Saudi WPS file");

  const rows: string[] = [];
  const nets: number[] = [];
  const seenIds = new Set<string>();
  input.entries.forEach((entry, index) => {
    const at = `entry ${index + 1}`;
    const facts = frozen[index];
    if (facts === undefined) throw new Error("unreachable: one snapshot per entry");
    if (seenIds.has(facts.iqamaOrNationalId)) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: the same worker ID appears twice in one file`,
      );
    }
    seenIds.add(facts.iqamaOrNationalId);
    const saudi = facts.nationality === "SA";
    if (saudi !== facts.iqamaOrNationalId.startsWith("1")) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: a ${saudi ? "Saudi" : "non-Saudi"} worker's ID must start with ${saudi ? "1 (national ID)" : "2 (iqama)"}`,
      );
    }
    const bankParse = SaWpsBankFactsSchema.safeParse(entry.bankFacts);
    if (!bankParse.success) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: bank facts are invalid at: ${bankParse.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}`,
      );
    }
    const bank = bankParse.data;
    for (const [name, v] of [
      ["netMinor", entry.netMinor],
      ["basicMinor", entry.basicMinor],
      ["allowancesMinor", entry.allowancesMinor],
      ["deductionsMinor", entry.deductionsMinor],
    ] as const) {
      if (!Number.isSafeInteger(v) || v < 0) {
        throw new PayrollRefusal(
          "payment_facts_invalid",
          `${at}: ${name} must be a non-negative whole number of halalas`,
        );
      }
    }
    if (bank.housingAllowanceMinor > entry.allowancesMinor) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: housingAllowanceMinor exceeds allowancesMinor`,
      );
    }
    if (entry.basicMinor + entry.allowancesMinor - entry.deductionsMinor !== entry.netMinor) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: net pay must equal basic + housing + other earnings − deductions, as [32B-AMT] is defined`,
      );
    }
    const name = entry.displayName.trim();
    if (name.length === 0 || name.length > 140 || unsafeFieldChar(name, "\t")) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: displayName must be 1 to 140 characters with no tab or line break`,
      );
    }
    const description = bank.paymentDescription ?? "Salary";
    if (unsafeFieldChar(description, "\t")) {
      throw new PayrollRefusal(
        "payment_facts_invalid",
        `${at}: paymentDescription must not contain a tab or line break`,
      );
    }
    nets.push(entry.netMinor);
    rows.push(
      [
        amountText(entry.netMinor, ","), // [32B-AMT]
        bank.account, // [59-ACC]
        name, // [59-NAME]
        bank.beneficiaryBankId ?? "", // [57-BANK]
        description, // [70-DET]
        "", // [RET-CODE] bank only
        amountText(entry.basicMinor, ","), // [MOL-BAS]
        amountText(bank.housingAllowanceMinor, ","), // [MOL-HAL]
        amountText(entry.allowancesMinor - bank.housingAllowanceMinor, ","), // [MOL-OEA]
        amountText(entry.deductionsMinor, ","), // [MOL-DED]
        facts.iqamaOrNationalId, // [MOL-ID]
        "", // [TRN-REF] bank only
        "", // [TRN-STATUS] bank only
        "", // [TRN-DATE] bank only
      ].join("\t"),
    );
  });

  const header = [
    employer.destinationBankId, // [DEST-ID]
    employer.establishmentBankId, // [ESTB-ID]
    employer.establishmentIban, // [BANK-ACC]
    "SAR", // [32A-CCY]
    ymd(input.period.payDate), // [32A-VAL]
    amountText(sumMinor(nets), ","), // [32A-AMT]
    employer.debitDate === undefined ? "" : ymd(employer.debitDate), // [D-DATE]
    employer.fileReference, // [FILE-REF]
    "", // [FILE-REJCDE] bank only
    employer.molEstablishmentId, // [MOL-ESTBID]
  ].join("\t");

  return {
    format: SA_WPS_FORMAT,
    fileName: `${employer.fileReference}.txt`,
    mediaType: "text/plain; charset=utf-8",
    content: `${[header, ...rows].join("\n")}\n`,
  };
}
