import { z } from "zod";
import type { PayrollEmployeeFacts } from "../contract.js";
import type { LetterFigures } from "./gb-ni-letters.js";
import { NI_CATEGORIES, STUDENT_LOAN_PLANS, type NiCategory } from "./gb-rules.js";
import { GbRtiFactsSchema, type GbRtiFacts } from "./gb-rti-facts.js";

/**
 * What a GB payslip's RTI Full Payment Submission reads, frozen when the payslip is calculated
 * (ADR-0625). The FPS reports a payment as it was made: the tax code and NI letter it was made under,
 * the RTI facts held then, whether it was a starter's first payment, and each letter's NI figures in
 * the period. Reading the employee's facts when the document is built instead would let a change
 * between calculation and download rewrite a payment already made.
 *
 * The one thing deliberately not frozen is the employee's name, which a correction should reach.
 */

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const PENCE = z.number().int().safe();

export const GB_FILING_FACTS_VERSION = 1;

export const GbNiLetterInPeriodSchema = z
  .object({
    letter: z.enum(NI_CATEGORIES),
    earnings: PENCE,
    employee: PENCE,
    employer: PENCE,
  })
  .strict();

export const GbFilingFactsSchema = z
  .object({
    v: z.literal(GB_FILING_FACTS_VERSION),
    taxCode: z.string().min(1).max(12),
    niCategory: z.enum(NI_CATEGORIES),
    studentLoanPlans: z.array(z.enum(STUDENT_LOAN_PLANS)),
    postgraduateLoan: z.boolean(),
    pensionScheme: z.enum(["none", "relief_at_source", "net_pay"]),
    payrollId: z.string().min(1).max(35).nullable(),
    /**
     * The payroll ID the previous payment of this employment was reported under, when this payment
     * is the first under a new one (ADR-0634): the FPS then carries `PayIdChgd` with it as
     * `OldPayrollId` (RTI data items 39 and 40). `null` when the ID did not change; absent on a
     * snapshot taken before this was kept, which the FPS reads as no change.
     */
    payrollIdChangedFrom: z.string().min(1).max(35).nullable().optional(),
    /** `AN` annual earnings period, `AL` alternative arrangement; `null` when not a director. */
    directorsNic: z.enum(["AN", "AL"]).nullable(),
    /** Reported once, on the first payment after an appointment after tax week 1. */
    taxWeekOfAppointment: z.number().int().min(2).max(52).nullable(),
    /** The first payment of an employment that began in this tax year. */
    starter: z.boolean(),
    /** That employment follows an earlier one with this employer in the same tax year. */
    rehire: z.boolean(),
    birthDate: ISO_DATE.nullable(),
    hireDate: ISO_DATE,
    terminationDate: ISO_DATE.nullable(),
    rti: GbRtiFactsSchema,
    niLetters: z
      .object({
        /** The year-to-date figures are kept per letter (false for figures from before they were). */
        known: z.boolean(),
        /** Each letter this payment moved, with its figures in the period. */
        inPeriod: z.array(GbNiLetterInPeriodSchema).max(NI_CATEGORIES.length),
      })
      .strict(),
  })
  .strict()
  .refine(
    (f) =>
      f.payrollIdChangedFrom === undefined ||
      f.payrollIdChangedFrom === null ||
      (f.payrollId !== null && f.payrollId !== f.payrollIdChangedFrom),
    {
      message: "payrollIdChangedFrom needs a different payrollId",
      path: ["payrollIdChangedFrom"],
    },
  );
export type GbFilingFacts = z.infer<typeof GbFilingFactsSchema>;

export interface GbFilingFactsInput {
  readonly facts: {
    readonly taxCode: string;
    readonly niCategory: NiCategory;
    readonly studentLoanPlans: readonly (typeof STUDENT_LOAN_PLANS)[number][];
    readonly postgraduateLoan: boolean;
    readonly pension: { readonly scheme: GbFilingFacts["pensionScheme"] };
    readonly payrollId?: string | undefined;
    readonly rti?: GbRtiFacts | undefined;
  };
  readonly employee: PayrollEmployeeFacts;
  readonly starter: boolean;
  readonly rehire: boolean;
  readonly payrollIdChangedFrom: string | null;
  readonly directorsNic: "AN" | "AL" | null;
  readonly taxWeekOfAppointment: number | null;
  readonly lettersKnown: boolean;
  readonly inPeriod: ReadonlyMap<NiCategory, LetterFigures>;
}

export function gbFilingFacts(input: GbFilingFactsInput): GbFilingFacts {
  const { facts, employee } = input;
  return GbFilingFactsSchema.parse({
    v: GB_FILING_FACTS_VERSION,
    taxCode: facts.taxCode,
    niCategory: facts.niCategory,
    studentLoanPlans: [...facts.studentLoanPlans],
    postgraduateLoan: facts.postgraduateLoan,
    pensionScheme: facts.pension.scheme,
    payrollId: facts.payrollId ?? null,
    payrollIdChangedFrom: input.payrollIdChangedFrom,
    directorsNic: input.directorsNic,
    // HMRC: an appointment in week 53 is treated as week 52, and the schema has no week 53 here.
    taxWeekOfAppointment:
      input.taxWeekOfAppointment === null ? null : Math.min(input.taxWeekOfAppointment, 52),
    starter: input.starter,
    rehire: input.rehire,
    birthDate: employee.birthDate,
    hireDate: employee.hireDate,
    terminationDate: employee.terminationDate,
    rti: facts.rti ?? {},
    niLetters: {
      known: input.lettersKnown,
      inPeriod: [...input.inPeriod].map(([letter, f]) => ({
        letter,
        earnings: f.earnings,
        employee: f.employee,
        employer: f.employer,
      })),
    },
  });
}
