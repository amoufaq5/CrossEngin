import { z } from "zod";
import type { PayrollEmployeeFacts } from "../contract.js";

/**
 * What an Egyptian payslip's calculation used, frozen when the payslip is calculated (ADR-0643,
 * ADR-0625's rule for the UK applied here), so an output reports the payment under the facts it was
 * calculated under and not under facts changed since: whether the worker was insured and their NOSI
 * number, the insurable wage contributions were charged on, the national ID and tax registration
 * number, whether salary tax was withheld or why not, and how irregular pay was taxed. The internal
 * NOSI contribution schedule reads it (ADR-0653); no authority file format is produced.
 *
 * Three fields were added after the first snapshots were stored (ADR-0653), so each is optional and
 * nullable with two meanings kept apart (ADR-0331): **absent** says the payslip was calculated before
 * the field was kept, **`null`** says the calculation had none (no national ID recorded, not insured).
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
    /** The 14-digit national ID as the calculation read it (layout-checked in the facts). */
    nationalId: z
      .string()
      .regex(/^[23]\d{13}$/)
      .nullable()
      .optional(),
    /** The nine-digit ETA tax registration number. */
    taxRegistrationNumber: z
      .string()
      .regex(/^\d{9}$/)
      .nullable()
      .optional(),
    /** The insurable wage social insurance was charged on, in piastres; `null` when not insured. */
    contributionBaseMinor: z.number().int().safe().nonnegative().nullable().optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    if (f.insurable && f.insuranceNumber === null) {
      ctx.addIssue({ code: "custom", path: ["insuranceNumber"], message: "required when insured" });
    }
    if (
      f.contributionBaseMinor !== undefined &&
      (f.contributionBaseMinor !== null) !== f.insurable
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["contributionBaseMinor"],
        message: "disagrees with whether the worker was insured",
      });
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
    readonly nationalId?: string | undefined;
    readonly taxRegistrationNumber?: string | undefined;
  };
  /** How the calculation taxed this payslip's irregular pay, as it decided it. */
  readonly irregularPayTaxedBy: "annualise" | "difference" | null;
  /** The insurable wage the contributions were charged on; `null` when not insured. */
  readonly contributionBaseMinor: number | null;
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
    nationalId: facts.nationalId ?? null,
    taxRegistrationNumber: facts.taxRegistrationNumber ?? null,
    contributionBaseMinor: input.contributionBaseMinor,
  });
}
