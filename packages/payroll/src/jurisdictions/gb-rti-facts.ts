import { z } from "zod";

/**
 * Employee facts the RTI Full Payment Submission carries and a payslip does not need, kept in the
 * GB facts under `rti`. Every one is optional to the calculation; the FPS builder refuses, naming
 * the employee and the path, when one it needs is missing.
 *
 * Patterns are the 2026-27 FPS schema's own (`FullPaymentSubmission-2027-v1-0.xsd`), so a value
 * stored here cannot later produce a document HMRC's schema refuses.
 */

/** `FullPaymentSubmission_PAYENINOtype`. */
export const GB_NINO_PATTERN =
  /^(?:[ACEHJLMOPRSWXY][A-CEGHJ-NPR-TW-Z]|B[A-CEHJ-NPR-TW-Z]|G[ACEGHJ-NPR-TW-Z]|[KT][A-CEGHJ-MPR-TW-Z]|N[A-CEGHJL-NPR-SW-Z]|Z[A-CEGHJ-NPR-TW-Y])[0-9]{6}[A-D ]$/;

/** `FullPaymentSubmission_CharsetG` with the address line's leading-character rule. */
const ADDRESS_LINE = /^[A-Za-z0-9][A-Za-z0-9 .,\-()/=!"%&*;<>'+:?]{0,34}$/;

/** UK postcode as the FPS's `UKPostcode` accepts it (`CharsetB`, up to 10). */
const UK_POSTCODE = /^[A-Za-z0-9][A-Za-z0-9 ]{0,9}$/;

/** `EmployeeWorkplacePostcode`, a full UK postcode in upper case. */
export const GB_WORKPLACE_POSTCODE_PATTERN =
  /^[A-Z](?:[0-9]|[0-9]{2}|[A-HJ-Y][0-9]{1,2}|[0-9][A-Z]|[A-HJ-Y][0-9]?[A-Z]) [0-9][ABD-HJLNP-UW-Z]{2}$/;

export const GbRtiFactsSchema = z
  .object({
    /** National Insurance number. When absent the FPS needs at least two address lines. */
    nino: z.string().regex(GB_NINO_PATTERN, "must be a National Insurance number").optional(),
    /** The FPS's `Gender`: the legal gender HMRC records. */
    gender: z.enum(["M", "F"]).optional(),
    /** Normal weekly hours band: A up to 15.99, B 16–23.99, C 24–29.99, D 30 or more, E other. */
    hoursWorked: z.enum(["A", "B", "C", "D", "E"]).optional(),
    title: z
      .string()
      .regex(/^[A-Za-z][A-Za-z\- .']{0,34}$/)
      .optional(),
    address: z
      .object({
        lines: z.array(z.string().regex(ADDRESS_LINE)).min(1).max(4),
        postcode: z.string().regex(UK_POSTCODE).optional(),
      })
      .strict()
      .optional(),
    /** The starter declaration (A, B or C) the employee gave, sent with their first FPS. */
    starterDeclaration: z.enum(["A", "B", "C"]).optional(),
    /** Workplace postcode; the FPS needs it for the freeport and investment zone letters. */
    workplacePostcode: z.string().regex(GB_WORKPLACE_POSTCODE_PATTERN).optional(),
  })
  .strict();
export type GbRtiFacts = z.infer<typeof GbRtiFactsSchema>;
