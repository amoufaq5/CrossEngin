import { z } from "zod";
import type { PayrollEmployeeFacts } from "../contract.js";

/**
 * What an Egyptian payslip's calculation used, frozen when the payslip is calculated (ADR-0643,
 * ADR-0625's rule for the UK applied here). No Egyptian statutory output exists in this build (no
 * NOSI contribution schedule, no salary-tax form, no payment file), so nothing reads this yet; it is
 * kept so that one written later reports the payment under the facts it was calculated under, and
 * not under facts changed since: whether the worker was insured and their NOSI number, whether salary
 * tax was withheld or why not, and how irregular pay was taxed.
 *
 * The facts hold no national ID or tax registration number, which an ETA salary-tax return would
 * need; those are not frozen here because the module does not read them.
 *
 * Personal data: the snapshot is stored in `Payslip.filing_facts`, classified `pii`.
 */

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const CODE = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

export const EG_FILING_FACTS_VERSION = 1;

export const EgFilingFactsSchema = z
  .object({
    v: z.literal(EG_FILING_FACTS_VERSION),
    nationality: z.string().regex(/^[A-Z]{2}$/),
    /** Covered by social insurance in this period. */
    insurable: z.boolean(),
    /** NOSI insurance number; `null` for a worker not insured. */
    insuranceNumber: z
      .string()
      .regex(/^[0-9A-Za-z-]{1,30}$/)
      .nullable(),
    /** Why no salary tax was withheld; `null` when it was. */
    taxExemptReason: z.string().min(3).max(200).nullable(),
    irregularPayCodes: z.array(CODE).max(50),
    irregularPayMethod: z.enum(["annualise", "difference"]),
    /**
     * How this payslip's irregular pay was actually taxed; `null` when it carried no taxable
     * irregular pay or no tax was withheld.
     */
    irregularPayTaxedBy: z.enum(["annualise", "difference"]).nullable(),
    hireDate: ISO_DATE,
    terminationDate: ISO_DATE.nullable(),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (f.insurable && f.insuranceNumber === null) {
      ctx.addIssue({ code: "custom", path: ["insuranceNumber"], message: "required when insured" });
    }
    if (f.taxExemptReason !== null && f.irregularPayTaxedBy !== null) {
      ctx.addIssue({
        code: "custom",
        path: ["irregularPayTaxedBy"],
        message: "no tax was withheld",
      });
    }
  });
export type EgFilingFacts = z.infer<typeof EgFilingFactsSchema>;

export interface EgFilingFactsInput {
  readonly employee: PayrollEmployeeFacts;
  readonly facts: {
    readonly insurable: boolean;
    readonly insuranceNumber?: string | undefined;
    readonly taxExemptReason: string | null;
    readonly irregularPayCodes: readonly string[];
    readonly irregularPayMethod: "annualise" | "difference";
  };
  /** How the calculation taxed this payslip's irregular pay, as it decided it. */
  readonly irregularPayTaxedBy: "annualise" | "difference" | null;
}

export function egFilingFacts(input: EgFilingFactsInput): EgFilingFacts {
  const { employee, facts } = input;
  return EgFilingFactsSchema.parse({
    v: EG_FILING_FACTS_VERSION,
    nationality: employee.nationality,
    insurable: facts.insurable,
    insuranceNumber: facts.insuranceNumber ?? null,
    taxExemptReason: facts.taxExemptReason,
    irregularPayCodes: [...facts.irregularPayCodes],
    irregularPayMethod: facts.irregularPayMethod,
    irregularPayTaxedBy: input.irregularPayTaxedBy,
    hireDate: employee.hireDate,
    terminationDate: employee.terminationDate,
  });
}
