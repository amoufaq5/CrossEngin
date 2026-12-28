import { z } from "zod";
import {
  END_OF_SERVICE_REASONS,
  PAYROLL_JURISDICTIONS,
  type PayrollEmployeeFacts,
} from "@crossengin/payroll";

/**
 * What an end-of-service settlement's calculation read and decided, frozen on the settlement when it
 * is calculated (ADR-0653, the payslip snapshot rule of ADR-0625 and ADR-0643 applied to the award):
 * the payroll profile's facts as they were then, the award's inputs and amount, and the identity the
 * jurisdiction's payment file reports (the Saudi WPS file's ID, the UAE SIF's person code).
 *
 * The settlement's postings and its payment file read this, never the profile: a nationality, ID or
 * hire date corrected on the profile after the award was calculated and approved must not change
 * whose award the file reports, and the posting books the award that was approved. Deliberately not
 * frozen, as for a payslip: the bank account the award is paid into, which a transfer reads as it is
 * now.
 *
 * Stored in `GratuitySettlement.calculation_facts`, classified `pii` (the national ID or iqama and
 * the person code travel in it), written only by the calculation.
 */

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const SETTLEMENT_FACTS_VERSION = 1;

export const SettlementCalculationFactsSchema = z
  .object({
    v: z.literal(SETTLEMENT_FACTS_VERSION),
    jurisdiction: z.enum(PAYROLL_JURISDICTIONS),
    currency: z.string().regex(/^[A-Z]{3}$/),
    ruleSetId: z.string().min(1).max(64),
    calculatedAt: z.string().datetime({ offset: true }),
    employee: z
      .object({
        employeeId: z.string().min(1).max(200),
        nationality: z.string().regex(/^[A-Z]{2}$/),
        birthDate: ISO_DATE.nullable(),
        hireDate: ISO_DATE,
        terminationDate: ISO_DATE.nullable(),
        jurisdictionFacts: z.record(z.unknown()),
      })
      .strict(),
    award: z
      .object({
        terminationDate: ISO_DATE,
        reason: z.enum(END_OF_SERVICE_REASONS),
        lastBasicMonthlyMinor: z.number().int().safe().nonnegative(),
        lastMonthlyWageMinor: z.number().int().safe().nonnegative(),
        unpaidLeaveDays: z.number().int().safe().nonnegative(),
        amountMinor: z.number().int().safe().nonnegative(),
      })
      .strict(),
    /** The module's payment-file identity, in its payslip snapshot's shape; `null` for none. */
    filingFacts: z.record(z.unknown()).nullable(),
  })
  .strict();
export type SettlementCalculationFacts = z.infer<typeof SettlementCalculationFactsSchema>;

/** The employee facts the snapshot froze, as the payroll contract carries them. */
export function frozenEmployee(facts: SettlementCalculationFacts): PayrollEmployeeFacts {
  return { ...facts.employee, jurisdiction: facts.jurisdiction };
}

/**
 * The stored snapshot, or why it cannot be read: `absent` for a settlement calculated before it was
 * kept (or not calculated), `unreadable` with the paths that failed (never a value).
 */
export function readSettlementFacts(value: unknown):
  | { readonly ok: true; readonly facts: SettlementCalculationFacts }
  | {
      readonly ok: false;
      readonly why: "absent" | "unreadable";
      readonly paths: readonly string[];
    } {
  if (value === null || value === undefined) return { ok: false, why: "absent", paths: [] };
  const r = SettlementCalculationFactsSchema.safeParse(value);
  if (!r.success) {
    return {
      ok: false,
      why: "unreadable",
      paths: r.error.issues.map((i) => i.path.join(".") || "(root)"),
    };
  }
  return { ok: true, facts: r.data };
}
