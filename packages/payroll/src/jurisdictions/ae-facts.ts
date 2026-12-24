import { z } from "zod";

export const AE_EMIRATES = [
  "abu_dhabi",
  "dubai",
  "sharjah",
  "ajman",
  "umm_al_quwain",
  "ras_al_khaimah",
  "fujairah",
] as const;
export type AeEmirate = (typeof AE_EMIRATES)[number];

/**
 * Which pension law covers the worker. `gpssa` is the federal scheme for UAE nationals outside
 * Abu Dhabi; `adpf` is the Abu Dhabi Pension Fund for UAE nationals in Abu Dhabi;
 * `gcc_extension` is a national of another GCC state, contributing under the GCC
 * insurance-protection extension at the home scheme's rates; `none` is an expatriate.
 */
export const AE_PENSION_SCHEMES = ["gpssa", "adpf", "gcc_extension", "none"] as const;
export type AePensionScheme = (typeof AE_PENSION_SCHEMES)[number];

const RATE = z.string().regex(/^0(\.\d{1,6})?$/, "must be a decimal rate below 1, e.g. 0.075");

/** Facts only the Emirati module reads. `molPersonCode` identifies the worker to MOHRE. */
export const AeFactsSchema = z
  .object({
    /** Emirate of the employing establishment. */
    emirate: z.enum(AE_EMIRATES),
    pensionScheme: z.enum(AE_PENSION_SCHEMES),
    /**
     * Date the worker was first registered with the pension authority. Decides Law 7/1999 versus
     * Decree-Law 57/2023 for a GPSSA member; `null` for a worker with no pension scheme.
     */
    pensionRegistrationDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "must be YYYY-MM-DD")
      .nullable(),
    /**
     * GPSSA fixes the contribution-account salary each January from the salary then in force;
     * when given, it is used for the whole year instead of the period's insurable earnings.
     */
    contributionAccountSalaryMinor: z.number().int().safe().positive().optional(),
    /** MOHRE person code (labour card personal number): the WPS "Employee Unique ID", 14 to 35 digits. */
    molPersonCode: z.string().regex(/^\d{14,35}$/, "must be 14 to 35 digits"),
    /**
     * For `gcc_extension` only: the home scheme's worker and employer rates, which the employer
     * reads from the home authority. This module does not hold the six home schemes' rates.
     */
    gccEmployeeRate: RATE.optional(),
    gccEmployerRate: RATE.optional(),
  })
  .strict();
export type AeFacts = z.infer<typeof AeFactsSchema>;

/** Nationals of GCC states other than the UAE. */
export const GCC_OTHER_THAN_AE: ReadonlySet<string> = new Set(["SA", "BH", "KW", "OM", "QA"]);
