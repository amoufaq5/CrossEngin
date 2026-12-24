import { z } from "zod";

/**
 * The circumstance in which a Saudi worker resigned, which decides whether the Article 85
 * reductions apply. `none` is an ordinary resignation. The others take the full award: force
 * majeure, and a woman leaving within six months of marriage or three months of giving birth
 * (Article 87), and a worker leaving because the employer breached the contract (Article 81).
 */
export const SA_RESIGNATION_CIRCUMSTANCES = [
  "none",
  "force_majeure",
  "marriage_within_six_months",
  "childbirth_within_three_months",
  "employer_breach_article_81",
] as const;
export type SaResignationCircumstance = (typeof SA_RESIGNATION_CIRCUMSTANCES)[number];

/**
 * Facts only the Saudi module reads. `iqamaOrNationalId` is a national identity or residence
 * number and is personal data: it travels to the WPS file and to no log line or `basis`.
 */
export const SaFactsSchema = z
  .object({
    /** GOSI subscriber number. */
    gosiNumber: z.string().regex(/^\d{6,15}$/, "must be 6 to 15 digits"),
    /**
     * Date the worker was first registered with GOSI (any employer). Decides the annuity scheme
     * for a Saudi; `null` only for a worker GOSI covers for occupational hazards alone.
     */
    gosiRegistrationDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
      .nullable(),
    /**
     * The employer's declaration that the housing allowance is part of the contributory wage.
     * GOSI computes contributions on basic wage plus housing allowance; a payslip housing line
     * (code starting `housing`) must carry `insurable` equal to this flag, or the run is refused.
     */
    housingAllowanceInContributoryWage: z.boolean(),
    /** National ID (starts with 1) or iqama (starts with 2): ten digits. Personal data. */
    iqamaOrNationalId: z.string().regex(/^[12]\d{9}$/, "must be ten digits starting 1 or 2"),
    /** Only read when the reason for end of service is a resignation. */
    resignationCircumstance: z.enum(SA_RESIGNATION_CIRCUMSTANCES).optional(),
  })
  .strict();
export type SaFacts = z.infer<typeof SaFactsSchema>;
