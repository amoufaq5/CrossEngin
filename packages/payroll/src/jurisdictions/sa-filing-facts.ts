import { z } from "zod";
import { PayrollRefusal, type PayrollEmployeeFacts } from "../contract.js";
import type { SaFacts } from "./sa-facts.js";
import { saAnnuityRates, type SaRuleSet } from "./sa-rules.js";

/**
 * What a Saudi payslip's statutory outputs read, frozen when the payslip is calculated (ADR-0643,
 * ADR-0625's rule for the UK applied here): the worker's identity as the WPS wages file reports it
 * (`[MOL-ID]`, checked against the nationality), and the GOSI facts the contributions were worked out
 * under: who is covered for what, under which annuity scheme, and whether housing was part of the
 * contributory wage. A later GOSI wage report or a correction reads these instead of the profile, so
 * a fact changed after calculation cannot rewrite a payment already made.
 *
 * Deliberately not frozen: the bank account (a transfer pays the account the money should reach now,
 * as the UK Bacs file does) and the worker's name.
 *
 * Personal data: the national ID or iqama number travels here, so the stored snapshot is classified
 * `pii` (`Payslip.filing_facts`) and is read by the payroll readers alone.
 */

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const SA_FILING_FACTS_VERSION = 1;

/** What GOSI covered the worker for in this period. */
export const SA_GOSI_COVERAGES = ["annuities_saned_hazards", "occupational_hazards_only"] as const;

export const SaFilingFactsSchema = z
  .object({
    v: z.literal(SA_FILING_FACTS_VERSION),
    nationality: z.string().regex(/^[A-Z]{2}$/),
    /** National ID (starts with 1) or iqama (starts with 2): the WPS file's `[MOL-ID]`. */
    iqamaOrNationalId: z.string().regex(/^[12]\d{9}$/),
    gosiNumber: z.string().regex(/^\d{6,15}$/),
    gosiRegistrationDate: ISO_DATE.nullable(),
    gosiCoverage: z.enum(SA_GOSI_COVERAGES),
    /** The annuity scheme the worker's registration date put them under; `null` without annuities. */
    annuityScheme: z.enum(["legacy", "2024_law"]).nullable(),
    /** A national of another GCC state, whose extension contributions this module does not compute. */
    gccExtension: z.boolean(),
    housingAllowanceInContributoryWage: z.boolean(),
    hireDate: ISO_DATE,
    terminationDate: ISO_DATE.nullable(),
    /**
     * The contributory wage GOSI contributions were charged on, after the floor and ceiling, in
     * halalas; `0` when no insurable earnings were entered (ADR-0653). Absent on a snapshot stored
     * before it was kept, and on an end-of-service settlement's snapshot, which charges no
     * contribution.
     */
    contributionBaseMinor: z.number().int().safe().nonnegative().optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    const saudi = f.nationality === "SA";
    if (saudi !== f.iqamaOrNationalId.startsWith("1")) {
      ctx.addIssue({
        code: "custom",
        path: ["iqamaOrNationalId"],
        message: "disagrees with nationality",
      });
    }
    if ((f.gosiCoverage === "annuities_saned_hazards") !== saudi) {
      ctx.addIssue({
        code: "custom",
        path: ["gosiCoverage"],
        message: "disagrees with nationality",
      });
    }
    if ((f.annuityScheme !== null) !== (f.gosiCoverage === "annuities_saned_hazards")) {
      ctx.addIssue({ code: "custom", path: ["annuityScheme"], message: "disagrees with coverage" });
    }
  });
export type SaFilingFacts = z.infer<typeof SaFilingFactsSchema>;

/** GCC states whose nationals GOSI covers under the GCC extension. */
const GCC_OTHER_THAN_SA: ReadonlySet<string> = new Set(["AE", "BH", "KW", "OM", "QA"]);

/**
 * The snapshot for one calculation, or for an end-of-service settlement (ADR-0653) whose payment file
 * reports the same identity; `asOf` is the date the annuity scheme is decided at (the period end, or
 * the termination date). Called after the facts passed the module's checks; a snapshot that still
 * does not cohere (a Saudi worker with no GOSI registration date, an ID that disagrees with the
 * nationality) is refused as `facts_invalid`, naming the paths and never a value. The annuity scheme
 * comes from the same `saAnnuityRates` the contribution lines were charged at, so the two cannot
 * disagree.
 */
export function saFilingFacts(
  employee: PayrollEmployeeFacts,
  asOf: string,
  facts: SaFacts,
  rules: SaRuleSet,
  contributionBaseMinor?: number,
): SaFilingFacts {
  const saudi = employee.nationality === "SA";
  const registration = facts.gosiRegistrationDate;
  const annuityScheme =
    saudi && registration !== null ? saAnnuityRates(rules, registration, asOf).scheme : null;
  const parsed = SaFilingFactsSchema.safeParse({
    v: SA_FILING_FACTS_VERSION,
    nationality: employee.nationality,
    iqamaOrNationalId: facts.iqamaOrNationalId,
    gosiNumber: facts.gosiNumber,
    gosiRegistrationDate: registration,
    gosiCoverage: saudi ? "annuities_saned_hazards" : "occupational_hazards_only",
    annuityScheme,
    gccExtension: GCC_OTHER_THAN_SA.has(employee.nationality),
    housingAllowanceInContributoryWage: facts.housingAllowanceInContributoryWage,
    hireDate: employee.hireDate,
    terminationDate: employee.terminationDate,
    ...(contributionBaseMinor !== undefined ? { contributionBaseMinor } : {}),
  });
  if (!parsed.success) {
    throw new PayrollRefusal(
      "facts_invalid",
      `SA filing facts do not cohere at: ${parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}`,
    );
  }
  return parsed.data;
}
