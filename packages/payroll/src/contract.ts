import { z } from "zod";

/**
 * The payroll contract every jurisdiction module implements. Pure: no clock, no I/O, no database.
 *
 * Money is an integer count of the jurisdiction currency's **minor unit** (pence, piastres,
 * halalas, fils), carried as a JavaScript number. A payroll figure never needs more than
 * `Number.MAX_SAFE_INTEGER` minor units, and integers keep every sum exact.
 *
 * Rates change every tax year, so a module carries **effective-dated rule sets**, each naming the
 * sources its figures were taken from and whether every figure was checked against an official
 * source. A calculation names the rule set it used.
 */

export const PAYROLL_JURISDICTIONS = ["GB", "EG", "SA", "AE"] as const;
export type PayrollJurisdiction = (typeof PAYROLL_JURISDICTIONS)[number];

export const PAY_FREQUENCIES = ["monthly", "weekly", "fortnightly", "four_weekly"] as const;
export type PayFrequency = (typeof PAY_FREQUENCIES)[number];

export const MinorAmountSchema = z.number().int().safe();

const ISO_DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/**
 * A line a person enters on a payslip: basic salary, an allowance, a bonus, a voluntary deduction.
 *
 * What each flag means is {@link PAY_LINE_FLAG_MEANINGS}: on an **earning** a flag puts the amount
 * into that base, and on a **deduction** the same flag takes it **off** that base before anything is
 * charged on it (salary sacrifice, a pre-tax deduction). A plain post-tax deduction sets them all
 * false. `basic` is the exception: it means something on an earning only, and is false on a
 * deduction.
 *
 * A base a jurisdiction does not have makes its flag inert there (Saudi Arabia and the UAE charge no
 * income tax, so `taxable` changes nothing; only the UK has a pensionable-pay base of its own).
 * Which bases each module reads is declared in `PAYROLL_FLAG_BASES` (`registry.ts`), and a test holds
 * every module to it.
 */
export const PayLineInputSchema = z
  .object({
    code: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    label: z.string().min(1).max(200),
    kind: z.enum(["earning", "deduction"]),
    amountMinor: MinorAmountSchema.nonnegative(),
    /** Subject to income tax where the jurisdiction has one. */
    taxable: z.boolean(),
    /** Counts toward the social-insurance wage (NIC, GOSI, Egyptian social insurance, GPSSA). */
    insurable: z.boolean(),
    /** Counts toward pensionable pay. */
    pensionable: z.boolean(),
    /** Part of basic wage, which end-of-service and some contributions are computed from. */
    basic: z.boolean(),
    /**
     * The directorship these earnings are for (ADR-0655): the 1-based position of the span in the
     * employee's directorships, as the facts list them. Read by the UK module only, where it lets
     * CA44's rules decide earnings for a directorship that ended before the tax year (paragraph 35)
     * instead of a warning; a module that reads no directorships refuses a line naming one
     * ({@link JurisdictionModule.readsLineDirectorship}).
     */
    directorship: z.number().int().min(1).max(8).optional(),
  })
  .strict();
export type PayLineInput = z.infer<typeof PayLineInputSchema>;

/** The largest directorship position a pay line may name: the UK facts list at most eight. */
export const PAY_LINE_DIRECTORSHIP_MAX = 8;

/** The four flags a pay line carries. */
export const PAY_LINE_FLAGS = ["taxable", "insurable", "pensionable", "basic"] as const;
export type PayLineFlag = (typeof PAY_LINE_FLAGS)[number];

/** The flags that name a base a deduction can come off. */
export const PAY_LINE_BASE_FLAGS = ["taxable", "insurable", "pensionable"] as const;
export type PayLineBaseFlag = (typeof PAY_LINE_BASE_FLAGS)[number];

/**
 * What a flag means on each kind of entered line (ADR-0607's open question, answered in ADR-0617).
 * A total map, so a fifth flag is a compile error here until it says what it means on a deduction.
 */
export const PAY_LINE_FLAG_MEANINGS: Readonly<
  Record<PayLineFlag, { readonly earning: string; readonly deduction: string }>
> = Object.freeze({
  taxable: {
    earning: "added to the pay income tax is charged on",
    deduction:
      "taken off the pay income tax is charged on before it is charged (a pre-tax deduction); inert where there is no income tax",
  },
  insurable: {
    earning:
      "added to the social-insurance wage (NIC earnings, Egyptian insurable wage, GOSI or GPSSA wage)",
    deduction:
      "taken off the social-insurance wage before contributions are charged (a salary sacrifice); the wage never goes below zero",
  },
  pensionable: {
    earning: "added to pensionable pay",
    deduction:
      "taken off pensionable pay before pension is charged; inert where the jurisdiction has no pensionable-pay base of its own",
  },
  basic: {
    earning: "part of basic wage, which end of service and the salary transfer file read",
    deduction: "nothing: basic wage is a sum of earnings, so a deduction carries basic false",
  },
});

/**
 * An entered base before any floor: the flagged earnings less the flagged deductions, which may be
 * negative. The one spelling of {@link PAY_LINE_FLAG_MEANINGS} for a module whose base carries a
 * negative figure on (the UK's cumulative taxable pay, which a negative period reduces to date, and
 * pensionable pay as `calculatePension` reads it; Egypt's taxable pay before social insurance).
 * ADR-0626 routed those modules through it, which moved no figure: each had spelled this sum itself.
 */
export function enteredNet(lines: readonly PayLineInput[], flag: PayLineBaseFlag): number {
  const earned = sumMinor(
    lines.filter((l) => l.kind === "earning" && l[flag]).map((l) => l.amountMinor),
  );
  const taken = sumMinor(
    lines.filter((l) => l.kind === "deduction" && l[flag]).map((l) => l.amountMinor),
  );
  return earned - taken;
}

/**
 * An entered base: the flagged earnings less the flagged deductions, never below zero. The one
 * spelling of {@link PAY_LINE_FLAG_MEANINGS} for a module that does not clamp the base itself.
 */
export function enteredBase(lines: readonly PayLineInput[], flag: PayLineBaseFlag): number {
  return Math.max(0, enteredNet(lines, flag));
}

export const PayPeriodSchema = z
  .object({
    frequency: z.enum(PAY_FREQUENCIES),
    periodStart: ISO_DATE,
    periodEnd: ISO_DATE,
    payDate: ISO_DATE,
    /** The jurisdiction's own label for the tax year, e.g. `2026-27` (GB) or `2026` (EG). */
    taxYear: z.string().min(1).max(16),
    /** 1-based period within the tax year (month 1..12, week 1..53). */
    periodNumber: z.number().int().min(1).max(53),
  })
  .strict()
  .refine((p) => p.periodStart <= p.periodEnd, { message: "periodStart is after periodEnd" });
export type PayPeriod = z.infer<typeof PayPeriodSchema>;

export const PayrollEmployeeFactsSchema = z
  .object({
    employeeId: z.string().min(1).max(200),
    jurisdiction: z.enum(PAYROLL_JURISDICTIONS),
    /** ISO 3166-1 alpha-2. Decides GOSI/GPSSA treatment and Saudi/Emirati national rules. */
    nationality: z.string().regex(/^[A-Z]{2}$/),
    birthDate: ISO_DATE.nullable(),
    hireDate: ISO_DATE,
    terminationDate: ISO_DATE.nullable(),
    /**
     * Facts only one jurisdiction reads (a UK tax code and NI category, a Saudi GOSI registration
     * date, an Emirati pension scheme, an Egyptian insurance number). Each module validates them
     * with its own `factsSchema` and refuses what it cannot read rather than guessing.
     */
    jurisdictionFacts: z.record(z.unknown()),
  })
  .strict();
export type PayrollEmployeeFacts = z.infer<typeof PayrollEmployeeFactsSchema>;

/** Year-to-date figures a cumulative calculation needs. Keys are module-defined. */
export const YearToDateSchema = z
  .object({
    taxYear: z.string().min(1).max(16),
    figures: z.record(MinorAmountSchema),
  })
  .strict();
export type YearToDate = z.infer<typeof YearToDateSchema>;

/**
 * The employee's earlier employment with this employer in the same tax year, for a module whose
 * year-to-date figures run per employment ({@link JurisdictionModule.yearToDatePerEmployment}): the
 * figures and filing facts its last posted payslip carried. A re-hire starts its own figures again
 * (ADR-0625), and the module reads these to carry the earlier employment's pay and tax forward as a
 * previous employment's and to refuse a reused identifier.
 */
export const EarlierEmploymentSchema = z
  .object({
    yearToDate: YearToDateSchema,
    filingFacts: z.record(z.unknown()).nullable(),
    /**
     * The payroll ID the earlier employment was reported under, when the caller knows it (read from
     * its last payslip's filing facts, or named with its opening figures; ADR-0634). A module that
     * refuses a reused payroll ID reads this first.
     */
    payrollId: z.string().min(1).max(64).nullable().optional(),
  })
  .strict();
export type EarlierEmployment = z.infer<typeof EarlierEmploymentSchema>;

/**
 * The previous payment of this same employment, for a module that reports a change between two
 * payments (the UK FPS's payroll ID changed indicator, ADR-0634): the payroll ID that payment was
 * reported under, `null` when it carried none. The caller passes nothing when there is no previous
 * payment of this employment, or when it cannot tell what that payment was reported under.
 */
export const PreviousPaymentSchema = z
  .object({
    payrollId: z.string().min(1).max(64).nullable(),
  })
  .strict();
export type PreviousPayment = z.infer<typeof PreviousPaymentSchema>;

export const PayrollCalculationInputSchema = z
  .object({
    employee: PayrollEmployeeFactsSchema,
    period: PayPeriodSchema,
    currency: z.string().regex(/^[A-Z]{3}$/),
    lines: z.array(PayLineInputSchema).max(200),
    yearToDate: YearToDateSchema,
    earlierEmployment: EarlierEmploymentSchema.nullable().optional(),
    previousPayment: PreviousPaymentSchema.nullable().optional(),
  })
  .strict();
export type PayrollCalculationInput = z.infer<typeof PayrollCalculationInputSchema>;

export const PAY_LINE_KINDS = [
  "earning",
  "deduction",
  "employer_contribution",
  "information",
] as const;
export type PayLineKind = (typeof PAY_LINE_KINDS)[number];

/** The liability a deduction or employer contribution is owed to, which decides its GL account. */
export const PAYROLL_LIABILITIES = [
  "income_tax",
  "social_insurance_employee",
  "social_insurance_employer",
  "pension_employee",
  "pension_employer",
  "student_loan",
  "other_statutory",
  "other_deduction",
  "end_of_service",
] as const;
export type PayrollLiability = (typeof PAYROLL_LIABILITIES)[number];

export interface CalculatedPayLine {
  readonly code: string;
  readonly label: string;
  readonly kind: PayLineKind;
  readonly amountMinor: number;
  /** Computed by the jurisdiction's rules rather than entered by a person. */
  readonly statutory: boolean;
  /** Plain-English account of how the figure was reached (base, band, rate). Amounts only. */
  readonly basis: string;
  /** For a deduction or employer contribution; `null` for earnings and information lines. */
  readonly liability: PayrollLiability | null;
  /**
   * For an entered line, the income-tax and social-insurance bases it was in (an earning) or came
   * off (a deduction), as the person entered them. Kept on the stored payslip line so a filing can
   * tell pay that is neither taxed nor insured, and a deduction from net pay, after the fact
   * (ADR-0625). Absent on a statutory line.
   */
  readonly treatment?: { readonly taxable: boolean; readonly insurable: boolean } | null;
}

export interface PayrollCalculationResult {
  readonly jurisdiction: PayrollJurisdiction;
  readonly currency: string;
  readonly ruleSetId: string;
  readonly lines: readonly CalculatedPayLine[];
  readonly grossMinor: number;
  readonly netMinor: number;
  /** Gross plus employer contributions. */
  readonly employerCostMinor: number;
  readonly yearToDate: YearToDate;
  readonly warnings: readonly string[];
  /**
   * The facts a statutory filing reads, frozen as they were at calculation (the UK FPS's tax code,
   * NI letter and RTI facts, ADR-0625). Module-defined; stored on the payslip and handed back to the
   * module's filings, which read it instead of the employee's current facts.
   */
  readonly filingFacts?: Readonly<Record<string, unknown>>;
}

export interface RuleSetSource {
  readonly title: string;
  readonly url: string;
}

export interface RuleSetDescriptor {
  /** e.g. `GB-2026-27`. */
  readonly id: string;
  readonly jurisdiction: PayrollJurisdiction;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly sources: readonly RuleSetSource[];
  /** True only when every figure was checked against the official source named. */
  readonly verified: boolean;
  readonly notes: string;
}

export const END_OF_SERVICE_REASONS = [
  "resignation",
  "termination_by_employer",
  "end_of_fixed_term",
  "retirement",
  "death_or_disability",
  "dismissal_for_cause",
] as const;
export type EndOfServiceReason = (typeof END_OF_SERVICE_REASONS)[number];

export interface EndOfServiceInput {
  readonly employee: PayrollEmployeeFacts;
  readonly terminationDate: string;
  readonly reason: EndOfServiceReason;
  /** Last monthly basic wage, which UAE gratuity is computed from. */
  readonly lastBasicMonthlyMinor: number;
  /** Last full monthly wage, which Saudi end-of-service is computed from. */
  readonly lastMonthlyWageMinor: number;
  /** Days of unpaid leave, which do not count as service. */
  readonly unpaidLeaveDays: number;
  readonly currency: string;
}

export interface EndOfServiceResult {
  readonly amountMinor: number;
  readonly basis: string;
  readonly ruleSetId: string;
  /**
   * The identity the award's payment file reports, frozen with the award (ADR-0653), in the same
   * shape the module's payslip snapshot has, so the module's payment file reads it unchanged. Absent
   * for a module with no payment file.
   */
  readonly filingFacts?: Readonly<Record<string, unknown>>;
}

/** One employee's payment in a salary-transfer file (UAE WPS SIF, Saudi WPS/Mudad, UK BACS). */
export interface PaymentFileEntry {
  readonly employee: PayrollEmployeeFacts;
  readonly displayName: string;
  readonly netMinor: number;
  readonly basicMinor: number;
  readonly allowancesMinor: number;
  readonly deductionsMinor: number;
  readonly daysOnLeave: number;
  /** IBAN, routing code, agent id, labour-card number: validated by the module. */
  readonly bankFacts: Readonly<Record<string, unknown>>;
  /**
   * The filing facts the payslip stored at calculation (ADR-0643); `null` or absent for a payslip
   * calculated before them. A module whose file reports the worker's identity to an authority (the
   * Saudi WPS file's `[MOL-ID]`, the UAE SIF's person code) reads it from here and refuses an entry
   * without one (`filing_facts_missing`) rather than reading the employee's current facts. The UK
   * Bacs file does not read it.
   */
  readonly filingFacts?: Readonly<Record<string, unknown>> | null;
}

export interface PaymentFileInput {
  readonly period: PayPeriod;
  readonly currency: string;
  /** Employer registration, establishment id, bank routing: validated by the module. */
  readonly employerFacts: Readonly<Record<string, unknown>>;
  readonly entries: readonly PaymentFileEntry[];
  /** Supplied by the caller so the module stays free of a clock. */
  readonly createdAt: string;
}

export interface PayrollPaymentFile {
  readonly format: string;
  readonly fileName: string;
  readonly mediaType: string;
  readonly content: string;
  /**
   * The HMRC IRmark of a document that carries one (the UK FPS in its GovTalk envelope, ADR-0653):
   * the base 64 form inside the document and the base 32 form a person reads.
   */
  readonly irmark?: { readonly base64: string; readonly base32: string };
}

/**
 * One employee's payslip as a statutory filing reads it (the UK RTI Full Payment Submission): the
 * calculated lines and year-to-date figures the payslip stored, plus the name the filing carries.
 * Unlike a {@link PaymentFileEntry} it carries every statutory figure, so a caller serves a filing
 * only to someone who may read all of them.
 */
export interface PayrollFilingEntry {
  readonly employee: PayrollEmployeeFacts;
  readonly givenName: string;
  readonly familyName: string;
  readonly grossMinor: number;
  readonly netMinor: number;
  readonly lines: readonly Pick<
    CalculatedPayLine,
    "code" | "kind" | "amountMinor" | "statutory" | "liability" | "treatment"
  >[];
  /** The payslip's year-to-date figures after this payment, keyed as the module wrote them. */
  readonly yearToDate: Readonly<Record<string, number>>;
  /** The filing facts the payslip stored at calculation; `null` for a payslip calculated before them. */
  readonly filingFacts: Readonly<Record<string, unknown>> | null;
}

export interface PayrollFilingInput {
  readonly period: PayPeriod;
  readonly currency: string;
  /** The same employer facts a payment file reads; each filing validates the part it needs. */
  readonly employerFacts: Readonly<Record<string, unknown>>;
  readonly entries: readonly PayrollFilingEntry[];
  /** Supplied by the caller so the module stays free of a clock. */
  readonly createdAt: string;
}

export interface JurisdictionModule {
  readonly jurisdiction: PayrollJurisdiction;
  readonly currency: string;
  /** False until the module's rules exist; a caller refuses a run for it by name. */
  readonly implemented: boolean;
  readonly ruleSets: readonly RuleSetDescriptor[];
  /** Validates `PayrollEmployeeFacts.jurisdictionFacts` for this jurisdiction. */
  readonly factsSchema: z.ZodType<Record<string, unknown>>;
  /** Throws {@link PayrollRefusal} for an input it cannot calculate. */
  calculate(input: PayrollCalculationInput): PayrollCalculationResult;
  /**
   * The module's year-to-date figures run per employment, so a payslip of an employment that ended
   * before the employee's current hire date is not carried into the next (a UK re-hire, ADR-0625);
   * the caller hands its figures over as {@link EarlierEmployment} instead.
   */
  readonly yearToDatePerEmployment?: boolean;
  /**
   * The module reads {@link PayLineInput.directorship} (ADR-0655): the UK module, whose facts list a
   * person's directorships. A caller refuses a line naming a directorship for any other module, which
   * would otherwise ignore it in silence.
   */
  readonly readsLineDirectorship?: boolean;
  /**
   * The payroll ID a payslip was reported under, read from the filing facts it stored (ADR-0634):
   * the ID, `null` when it carried none, `undefined` when the filing facts are absent or unreadable
   * (nothing can be said, which is not the same as "none"). The caller uses it to fill
   * {@link EarlierEmployment.payrollId} and {@link PreviousPayment}. A module with no payroll ID in
   * its filings leaves it out.
   */
  payrollIdOf?(filingFacts: Readonly<Record<string, unknown>> | null): string | null | undefined;
  endOfService?(input: EndOfServiceInput): EndOfServiceResult;
  paymentFile?(input: PaymentFileInput): PayrollPaymentFile;
  /**
   * Documents a run produces besides the payment file, by format name (the UK `rti_fps`). Each is
   * a document to download, never a submission: no module sends anything anywhere.
   */
  readonly filings?: Readonly<Record<string, (input: PayrollFilingInput) => PayrollPaymentFile>>;
  /**
   * Formats among {@link filings} that read no employer facts (an internal contribution schedule,
   * ADR-0653), so a caller serves them to a company that has not set any; every other document is
   * refused until the company's employer facts are set.
   */
  readonly filingsWithoutEmployerFacts?: readonly string[];
}

export const PAYROLL_REFUSAL_CODES = [
  "jurisdiction_not_implemented",
  "rule_set_not_found",
  "facts_invalid",
  "period_invalid",
  "currency_mismatch",
  "negative_net_pay",
  "end_of_service_not_supported",
  "payment_file_not_supported",
  "payment_facts_invalid",
  "bank_holidays_unknown",
  "bank_account_invalid",
  "filing_facts_missing",
  "former_directorship_earnings_unsupported",
  "directorship_span_unknown",
  "former_directorship_earnings_uncoded",
] as const;
export type PayrollRefusalCode = (typeof PAYROLL_REFUSAL_CODES)[number];

export class PayrollRefusal extends Error {
  override readonly name = "PayrollRefusal";
  constructor(
    readonly code: PayrollRefusalCode,
    message: string,
  ) {
    super(message);
  }
}

/** The rule set in force on `date`, or a named refusal. */
export function ruleSetFor(module: JurisdictionModule, date: string): RuleSetDescriptor {
  const found = module.ruleSets.find(
    (r) => r.effectiveFrom <= date && (r.effectiveTo === null || date <= r.effectiveTo),
  );
  if (found === undefined) {
    throw new PayrollRefusal(
      "rule_set_not_found",
      `no ${module.jurisdiction} payroll rule set covers ${date}`,
    );
  }
  return found;
}

export const ROUNDING_MODES = ["half_up", "down", "up"] as const;
export type RoundingMode = (typeof ROUNDING_MODES)[number];

/**
 * `amountMinor × rate` rounded to a whole minor unit, exactly. `rate` is a decimal string such as
 * `"0.0975"` (9.75 %) or `"0.2"`, so no binary floating point touches a statutory figure.
 */
export function applyRate(
  amountMinor: number,
  rate: string,
  mode: RoundingMode = "half_up",
): number {
  if (!Number.isSafeInteger(amountMinor))
    throw new RangeError("amountMinor must be a safe integer");
  const m = /^(\d+)(?:\.(\d+))?$/.exec(rate);
  if (m === null) throw new RangeError(`rate ${rate} is not a non-negative decimal`);
  const fraction = m[2] ?? "";
  const scale = 10n ** BigInt(fraction.length);
  const numerator = BigInt(amountMinor) * BigInt(m[1] + fraction);
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  let q = abs / scale;
  const r = abs % scale;
  if (r !== 0n) {
    if (mode === "up") q += 1n;
    else if (mode === "half_up" && r * 2n >= scale) q += 1n;
  }
  const out = Number(negative ? -q : q);
  return out;
}

/** Sum of minor amounts, refusing an unsafe result rather than losing precision. */
export function sumMinor(values: readonly number[]): number {
  let total = 0;
  for (const v of values) {
    total += v;
    if (!Number.isSafeInteger(total))
      throw new RangeError("payroll sum exceeds the safe integer range");
  }
  return total;
}

/** A module for a jurisdiction whose rules are not written yet. */
export function notImplementedModule(
  jurisdiction: PayrollJurisdiction,
  currency: string,
): JurisdictionModule {
  return {
    jurisdiction,
    currency,
    implemented: false,
    ruleSets: [],
    factsSchema: z.record(z.unknown()),
    calculate(): PayrollCalculationResult {
      throw new PayrollRefusal(
        "jurisdiction_not_implemented",
        `${jurisdiction} payroll rules are not implemented`,
      );
    },
  };
}
