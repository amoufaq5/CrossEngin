import { z } from "zod";
import type { PayrollCalculationInput } from "../contract.js";
import { AE_EMIRATES, AE_PENSION_SCHEMES, type AeFacts } from "./ae-facts.js";
import type { AeRuleSet } from "./ae-rules.js";

/**
 * What an Emirati payslip's statutory outputs read, frozen when the payslip is calculated (ADR-0643,
 * ADR-0625's rule for the UK applied here): the worker's MOHRE person code as the WPS Salary
 * Information File reports it, and the pension facts the contributions were worked out under:
 * nationality and emirate (which decide the scheme), the scheme, the registration date and the law it
 * put the worker under, and where the contribution-account salary came from. A later GPSSA
 * contribution report or a correction reads these instead of the profile, so a fact changed after
 * calculation cannot rewrite a payment already made.
 *
 * Deliberately not frozen: the agent routing code and account (a transfer pays the account the money
 * should reach now, as the UK Bacs file does), the employer's own WPS facts (company settings, not the
 * employee's), and the worker's name.
 *
 * Personal data: the snapshot is stored in `Payslip.filing_facts`, classified `pii`.
 */

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const RATE = z.string().regex(/^0(\.\d{1,6})?$/);

export const AE_FILING_FACTS_VERSION = 1;

/** The GPSSA law a member's first registration date put them under. */
export const AE_PENSION_LAWS = ["federal_law_7_1999", "decree_law_57_2023"] as const;

export const AeFilingFactsSchema = z
  .object({
    v: z.literal(AE_FILING_FACTS_VERSION),
    nationality: z.string().regex(/^[A-Z]{2}$/),
    emirate: z.enum(AE_EMIRATES),
    pensionScheme: z.enum(AE_PENSION_SCHEMES),
    pensionRegistrationDate: ISO_DATE.nullable(),
    /** For a GPSSA member only; `null` for the GCC extension and for no scheme. */
    pensionLaw: z.enum(AE_PENSION_LAWS).nullable(),
    /** Where the contribution salary came from; `null` without a pension scheme. */
    contributionSalarySource: z.enum(["declared_annual", "period_earnings"]).nullable(),
    /** The declared annual contribution-account salary, when it was the source. */
    contributionAccountSalaryMinor: z.number().int().safe().positive().nullable(),
    gccEmployeeRate: RATE.nullable(),
    gccEmployerRate: RATE.nullable(),
    /** MOHRE person code: the SIF's Employee Unique ID. */
    molPersonCode: z.string().regex(/^\d{14,35}$/),
    hireDate: ISO_DATE,
    terminationDate: ISO_DATE.nullable(),
  })
  .strict()
  .superRefine((f, ctx) => {
    if ((f.pensionLaw !== null) !== (f.pensionScheme === "gpssa")) {
      ctx.addIssue({ code: "custom", path: ["pensionLaw"], message: "disagrees with the scheme" });
    }
    if ((f.contributionSalarySource === null) !== (f.pensionScheme === "none")) {
      ctx.addIssue({
        code: "custom",
        path: ["contributionSalarySource"],
        message: "disagrees with the scheme",
      });
    }
    if (
      (f.contributionAccountSalaryMinor !== null) !==
      (f.contributionSalarySource === "declared_annual")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["contributionAccountSalaryMinor"],
        message: "disagrees with its source",
      });
    }
    const gcc = f.pensionScheme === "gcc_extension";
    if ((f.gccEmployeeRate !== null) !== gcc || (f.gccEmployerRate !== null) !== gcc) {
      ctx.addIssue({
        code: "custom",
        path: ["gccEmployeeRate"],
        message: "disagrees with the scheme",
      });
    }
  });
export type AeFilingFacts = z.infer<typeof AeFilingFactsSchema>;

/**
 * The snapshot for one calculation. Called after the pension contributions were worked out, so the
 * facts it reads have passed the same scheme checks (`checkAeScheme`), and the law is decided by the
 * same comparison the contribution lines were charged under.
 */
export function aeFilingFacts(
  input: PayrollCalculationInput,
  facts: AeFacts,
  rules: AeRuleSet,
): AeFilingFacts {
  const scheme = facts.pensionScheme;
  const registration = facts.pensionRegistrationDate;
  const pensionLaw =
    scheme === "gpssa" && registration !== null
      ? registration >= rules.gpssaNewLawRegisteredFrom
        ? "decree_law_57_2023"
        : "federal_law_7_1999"
      : null;
  const declared = facts.contributionAccountSalaryMinor;
  return AeFilingFactsSchema.parse({
    v: AE_FILING_FACTS_VERSION,
    nationality: input.employee.nationality,
    emirate: facts.emirate,
    pensionScheme: scheme,
    pensionRegistrationDate: registration,
    pensionLaw,
    contributionSalarySource:
      scheme === "none" ? null : declared !== undefined ? "declared_annual" : "period_earnings",
    contributionAccountSalaryMinor: scheme !== "none" && declared !== undefined ? declared : null,
    gccEmployeeRate: scheme === "gcc_extension" ? (facts.gccEmployeeRate ?? null) : null,
    gccEmployerRate: scheme === "gcc_extension" ? (facts.gccEmployerRate ?? null) : null,
    molPersonCode: facts.molPersonCode,
    hireDate: input.employee.hireDate,
    terminationDate: input.employee.terminationDate,
  });
}
