import { z } from "zod";
import { sha256 } from "@crossengin/crypto";
import { SEQUENCE_RESET_PERIODS, type SequenceDefault } from "@crossengin/types/meta-schema";

/** A per-sequence override an admin can set without redeploying the manifest. */
export const NumberingOverrideSchema = z
  .object({
    format: z.string().min(1).max(120).optional(),
    start: z.number().int().min(0).optional(),
    resetPeriod: z.enum(SEQUENCE_RESET_PERIODS).optional(),
  })
  .strict();

export type NumberingOverride = z.infer<typeof NumberingOverrideSchema>;

export const CompanyProfileSchema = z
  .object({
    name: z.string().max(200).optional(),
    legalName: z.string().max(200).optional(),
    taxId: z.string().max(60).optional(),
    email: z.string().email().optional(),
    phone: z.string().max(40).optional(),
    addressLine1: z.string().max(200).optional(),
    addressLine2: z.string().max(200).optional(),
    city: z.string().max(120).optional(),
    region: z.string().max(120).optional(),
    postalCode: z.string().max(40).optional(),
    country: z.string().max(2).optional(),
  })
  .strict();

export type CompanyProfile = z.infer<typeof CompanyProfileSchema>;

export const OperationalDefaultsSchema = z
  .object({
    currency: z.string().length(3).optional(),
    locale: z.string().max(35).optional(),
    timezone: z.string().max(60).optional(),
    fiscalYearStartMonth: z.number().int().min(1).max(12).optional(),
    dateFormat: z.enum(["YYYY-MM-DD", "DD/MM/YYYY", "MM/DD/YYYY", "DD.MM.YYYY"]).optional(),
    numberFormat: z.enum(["1,234.56", "1.234,56", "1 234,56", "1234.56"]).optional(),
    weekStartDay: z.number().int().min(0).max(6).optional(),
  })
  .strict();

export type OperationalDefaults = z.infer<typeof OperationalDefaultsSchema>;

export const ACCOUNTING_STANDARDS = ["ifrs", "us_gaap", "local_gaap"] as const;
export const ROUNDING_MODES = ["half_up", "half_even", "down", "up"] as const;

/**
 * What `TaxReturn.mark_paid` does to the ledger (ADR-0467). `manual_journal` posts nothing — the
 * remittance is a journal entry the tenant writes by hand, which is what ADR-0466 told operators to
 * do — and `on_mark_paid` posts it. Per tenant and opt-in, because switching an existing tenant on
 * silently would post every remittance it had already journalled a second time.
 */
export const TAX_REMITTANCE_POSTING_MODES = ["manual_journal", "on_mark_paid"] as const;
export type TaxRemittancePostingMode = (typeof TAX_REMITTANCE_POSTING_MODES)[number];

/**
 * How far from a bank statement line's booking date another line may be booked and still be offered
 * as part of a spread of one recorded payment (ADR-0509, ADR-0519). The bounds are about what a bank
 * does: one transfer split over two business days at the least, and three months at the outside —
 * past that a set of lines adding up to a payment is a coincidence, not one transfer.
 */
export const BANK_SPREAD_WINDOW_DAYS_MIN = 1;
export const BANK_SPREAD_WINDOW_DAYS_MAX = 90;

/** Finance & tax posture an admin sets per tenant (drives accounting + tax behavior). */
export const FinanceSettingsSchema = z
  .object({
    accountingStandard: z.enum(ACCOUNTING_STANDARDS).optional(),
    multiCurrencyEnabled: z.boolean().optional(),
    pricesIncludeTax: z.boolean().optional(),
    /**
     * A `TaxJurisdiction.code`. When set, invoice and bill recognition determine each line's tax from
     * that jurisdiction's `TaxRule`s on the document's date, and refuse a posting they cannot
     * determine (`tax-determination.ts`). Unset, codes are taken at face value.
     */
    defaultTaxJurisdiction: z.string().max(32).optional(),
    defaultPaymentTermsDays: z.number().int().min(0).max(365).optional(),
    rounding: z.enum(ROUNDING_MODES).optional(),
    /** LedgerAccount.account_code mapped to accounts-receivable (drives the AR↔GL bridge). */
    arAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code mapped to sales revenue (drives the AR↔GL bridge). */
    revenueAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code mapped to accounts-payable (drives the AP↔GL bridge). */
    apAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code mapped to expense (drives the AP↔GL bridge). */
    expenseAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code mapped to cash/bank (drives payment-time GL postings). */
    cashAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code for output (sales) tax payable — the tax line on invoice recognition. */
    taxPayableAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code for input (purchase) tax — the tax line on bill recognition. */
    taxInputAccountCode: z.string().max(32).optional(),
    /**
     * LedgerAccount.account_code debited with a bank's fee on a payment (`Payment.fee_amount`, ADR-0505):
     * what the bank kept from a receipt or charged on top of a transfer out. Unset, the fee is posted to
     * `expenseAccountCode`, since a bank charge is an operating expense and a fee posted to an account
     * nobody named would be a charge nobody can find.
     */
    bankChargesAccountCode: z.string().max(32).optional(),
    /**
     * LedgerAccount.account_code of the card gateway's clearing account (ADR-0639): where a company
     * that books its card money through a clearing account holds what Stripe or Adyen owes it. A
     * dispute fee the payment-gateway sync books is credited here. Unset, it is credited to
     * `cashAccountCode`, as before. The starter chart creates the account (1050) and deliberately
     * leaves this setting unset, because the sync's card payments themselves still settle to cash, and
     * a default sending only the fees to clearing would split one gateway's money across two accounts.
     */
    paymentGatewayClearingAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code for realized FX gain/loss on payment settlement. */
    fxGainLossAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code for unrealized FX gain/loss booked at period close (revaluation). */
    unrealizedFxGainLossAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code for the WHT receivable cleared when a WHT certificate is confirmed. */
    whtReceivableAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code for income tax recoverable — debited when a WHT certificate clears. */
    taxRecoverableAccountCode: z.string().max(32).optional(),
    /**
     * LedgerAccount.account_code for tax this tenant withheld from a supplier and owes the authority —
     * the credit a withholding line on a bill posts when its code names no account of its own. A
     * liability: crediting input tax instead (the old fallback) made it read as tax the tenant could
     * recover (ADR-0465).
     */
    whtPayableAccountCode: z.string().max(32).optional(),
    /**
     * LedgerAccount.account_code debited by the monthly depreciation run. Unlike the codes above it
     * has no literal fallback: a depreciation entry posted to a code that names no account is a
     * charge nobody can find, so the run refuses until both of these are set.
     */
    depreciationExpenseAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code (a contra-asset) credited by the monthly depreciation run. */
    accumulatedDepreciationAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code for stock on hand, valued at standard cost (goods receipt, shipment, adjustment). */
    inventoryAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code debited with the standard cost of goods shipped. */
    cogsAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code credited at goods receipt and cleared when the matched bill is approved. */
    grniAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code for purchase price variance, stock adjustments and standard-cost revaluation. */
    inventoryVarianceAccountCode: z.string().max(32).optional(),
    /**
     * LedgerAccount.account_code debited at standard cost when a sample is handed to a prescriber (a
     * `sample_disbursement` movement); absent, the operating expense code (ADR-0522).
     */
    sampleDisbursementAccountCode: z.string().max(32).optional(),
    /**
     * LedgerAccount.account_code debited at standard cost when stock is destroyed (a `destruction`
     * movement); absent, the inventory variance code (ADR-0522).
     */
    inventoryWriteOffAccountCode: z.string().max(32).optional(),
    /**
     * LedgerAccount.account_code (equity) credited when stock that predates inventory posting is given
     * its opening value (ADR-0594). No fallback: an opening balance posted to a code that names no
     * account is equity nobody can find, so the opening entry refuses until this is set.
     */
    openingBalanceEquityAccountCode: z.string().max(32).optional(),
    /**
     * Per-jurisdiction default tax GL accounts: maps a TaxCode's `jurisdiction` to a
     * LedgerAccount.account_code. Sits between the per-code `gl_account_code` (most
     * specific) and the document default tax account (least specific) in recognition.
     */
    taxAccountsByJurisdiction: z.record(z.string().max(120), z.string().max(32)).optional(),
    /**
     * Days either side of a bank statement line's booking date within which other lines are searched
     * for a spread of one recorded payment (ADR-0519). Absent is 14, the window ADR-0509 fixed.
     */
    bankSpreadWindowDays: z
      .number()
      .int()
      .min(BANK_SPREAD_WINDOW_DAYS_MIN)
      .max(BANK_SPREAD_WINDOW_DAYS_MAX)
      .optional(),
    /** Whether marking a tax return paid posts its remittance; absent is `manual_journal`. */
    taxRemittancePosting: z.enum(TAX_REMITTANCE_POSTING_MODES).optional(),
    /*
     * Payroll's accounts (ADR-0606). No fallback for any of them: a payroll posting to an account
     * nobody named would be wages or a liability nobody can find, so posting a run refuses by name
     * until each account it needs is set. Paying a run credits `cashAccountCode`.
     */
    /** LedgerAccount.account_code debited with a run's earnings (salaries and wages). */
    payrollSalaryExpenseAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code debited with the employer's own contributions. */
    payrollEmployerCostAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code credited with net pay at posting and debited when the run is paid. */
    payrollNetPayAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code credited with income tax withheld (PAYE, Egyptian salary tax). */
    payrollIncomeTaxAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code credited with the employee's social insurance (NIC, GOSI, GPSSA). */
    payrollSocialInsuranceEmployeeAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code credited with the employer's social insurance. */
    payrollSocialInsuranceEmployerAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code credited with the employee's pension contributions. */
    payrollPensionEmployeeAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code credited with the employer's pension contributions. */
    payrollPensionEmployerAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code credited with student and postgraduate loan deductions. */
    payrollStudentLoanAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code credited with any other statutory deduction. */
    payrollOtherStatutoryAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code credited with entered deductions (a loan repayment, a union fee). */
    payrollOtherDeductionsAccountCode: z.string().max(32).optional(),
    /**
     * LedgerAccount.account_code credited with an end of service provision: the award a posted
     * settlement owes the leaver, debited again when it is paid (ADR-0617).
     */
    payrollEndOfServiceAccountCode: z.string().max(32).optional(),
    /** LedgerAccount.account_code debited with an end of service award when it is posted. */
    payrollEndOfServiceExpenseAccountCode: z.string().max(32).optional(),
    /**
     * LedgerAccount.account_code debited when a paid end of service award is reversed and the
     * leaver has not repaid it: the amount the leaver now owes back (ADR-0635).
     */
    payrollEmployeeReceivableAccountCode: z.string().max(32).optional(),
  })
  .strict();

export type FinanceSettings = z.infer<typeof FinanceSettingsSchema>;

/** The tenant's remittance posting mode: absent is `manual_journal`, today's behaviour. */
export function taxRemittancePostingMode(
  finance: FinanceSettings | undefined,
): TaxRemittancePostingMode {
  return finance?.taxRemittancePosting ?? "manual_journal";
}

/**
 * Per-tenant audit-chain sampling/filter policy an admin can set without a redeploy — read live and
 * overlaid over the static serving-edge `--audit-chain-config`. Structurally the serving layer's
 * `TenantAuditPolicy`, but defined here so `operate-runtime` stays independent of the `operate-server`
 * app. `outcomes` is left as free `string[]` (operate-runtime doesn't own the gateway's stage-outcome
 * enum); the serving layer validates/maps it against its `STAGE_OUTCOMES`.
 */
export const AuditSamplingSettingsSchema = z
  .object({
    outcomes: z.array(z.string().min(1)).optional(),
    operations: z.array(z.string().min(1)).optional(),
    sampleRate: z.number().min(0).max(1).optional(),
  })
  .strict();

export type AuditSamplingSettings = z.infer<typeof AuditSamplingSettingsSchema>;

/**
 * Per-tenant quiet-hours and digest policy an admin can set without a redeploy. Structurally the
 * `QuietHoursConfig` / digest halves of `@crossengin/notifications`, but declared here so
 * `operate-runtime` stays independent of that package; the serving layer validates it against the
 * real `QuietHoursConfigSchema` (whose superRefine rejects an empty window and a marketing bypass)
 * and degrades an invalid policy to "no quiet hours" rather than failing the drain.
 */
export const NotificationSettingsSchema = z
  .object({
    quietHours: z
      .object({
        startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
        timezone: z.string().min(1).max(64),
        behavior: z.enum([
          "deliver_anyway",
          "defer_to_morning",
          "batch_until_morning",
          "drop_silently",
        ]),
        bypassCategories: z.array(z.string().min(1).max(40)).optional(),
      })
      .strict()
      .optional(),
    digest: z
      .object({
        frequency: z
          .enum(["immediate", "every_15_minutes", "hourly", "daily", "weekly", "never"])
          .optional(),
        maxItems: z.number().int().min(1).max(1000).optional(),
      })
      .strict()
      .optional(),
    /**
     * The display name an email notice is sent under (ADR-0568). The address stays the platform's
     * (`SES_FROM_ADDRESS`): only the name before it is the company's. Unset, the company profile's
     * name is used. Characters that would let a name read as an address or break the header are
     * refused here rather than stripped, so what an administrator saves is what recipients see.
     */
    emailFromName: z
      .string()
      .min(1)
      .max(100)
      // eslint-disable-next-line no-control-regex -- refusing control characters is the point
      .regex(
        /^[^<>"@\\\u0000-\u001f\u007f]+$/,
        'a display name may not contain < > " @ \\ or control characters',
      )
      .optional(),
    /** Where a reply to an email notice goes. Unset, replies go to the platform's sending address. */
    emailReplyTo: z.string().email().max(254).optional(),
  })
  .strict();

export type NotificationSettings = z.infer<typeof NotificationSettingsSchema>;

/**
 * Per-tenant stock policy. Every field is optional and absent means the strict answer: no negative
 * on-hand stock, and a bill line matched to an order line must agree with it exactly.
 */
export const InventorySettingsSchema = z
  .object({
    /** Lets a shipment or an issue take on-hand quantity below zero instead of refusing it. */
    allowNegativeStock: z.boolean().optional(),
    /** Percent by which billed quantity may exceed received quantity on a matched bill line. */
    matchQuantityTolerancePct: z.number().min(0).max(100).optional(),
    /** Percent by which a matched bill line's unit price may differ from its order line's. */
    matchPriceTolerancePct: z.number().min(0).max(100).optional(),
  })
  .strict();

export type InventorySettings = z.infer<typeof InventorySettingsSchema>;

/**
 * Recruiting (ADR-0564). `careersPage` publishes the company's open jobs at `/careers/<slug>`; unset
 * is unpublished, so a workspace is never a public directory entry it did not choose. A pooled
 * applicant is kept for `talentPoolMonths` (12 when unset) and then anonymised.
 */
export const RecruitingSettingsSchema = z
  .object({
    careersPage: z.boolean().optional(),
    /** The paragraph shown above the job list, in the company's own words. */
    careersIntro: z.string().trim().min(1).max(1000).optional(),
    talentPoolMonths: z.number().int().min(1).max(36).optional(),
    /**
     * Whether the platform writes to an applicant who applied through the careers page — an
     * acknowledgement, an interview's time, a decision (ADR-0571). **Unset is off**: a company that
     * already published its page must choose to have its recruiters' clicks emailed to outsiders under
     * its name, because a rejection sent the moment a recruiter tidies the pipeline cannot be recalled.
     */
    applicantEmails: z.boolean().optional(),
  })
  .strict();

/** Whether a company has turned on the applicant's own emails (ADR-0571); unset is off. */
export function applicantEmailsOn(settings: TenantSettings): boolean {
  return settings.recruiting?.applicantEmails === true;
}

export type RecruitingSettings = z.infer<typeof RecruitingSettingsSchema>;

/**
 * The seller's e-invoicing identity (ADR-0530, ADR-0531): what a Saudi tax invoice states about the
 * seller (BR-KSA-08 / 09 / 37 / 39 / 40) and what a UAE PINT AE invoice states (IBT-031, BTAE-15,
 * IBT-035..040). Read only when the tenant holds an active e-invoicing unit, which is what turns
 * e-invoicing on; the jurisdiction comes from that unit, never from here, so a setting cannot claim
 * a registration the tenant does not hold.
 */
/**
 * An Egyptian issuer (ADR-0545): the nine-digit tax registration number (RIN) ETA knows the taxpayer
 * by, the activity code its documents are issued under, and the branch and address of the issuing
 * branch as registered with ETA. Kept apart from the Saudi/UAE fields because none of them fits: a RIN
 * is nine digits where `vatNumber` is fifteen, and an Egyptian address has a governorate, not a district
 * or an emirate.
 */
export const EtaIssuerSettingsSchema = z
  .object({
    registrationNumber: z.string().regex(/^[0-9]{9}$/),
    activityCode: z.string().regex(/^[0-9]{4}$/),
    branchId: z.string().min(1).max(20),
    governorate: z.string().min(1).max(100),
    regionCity: z.string().min(1).max(100),
    street: z.string().min(1).max(200),
    buildingNumber: z.string().min(1).max(100),
    postalCode: z.string().min(1).max(30).optional(),
    floor: z.string().min(1).max(100).optional(),
    room: z.string().min(1).max(100).optional(),
  })
  .strict();

export type EtaIssuerSettings = z.infer<typeof EtaIssuerSettingsSchema>;

export const EinvoicingSettingsSchema = z
  .object({
    /** The registered name (IBT-027). Defaults to `company.legalName`, then `company.name`. */
    sellerName: z.string().min(1).max(200).optional(),
    /** Saudi VAT number (15 digits, first and last `3`) or UAE TRN (15 digits). */
    vatNumber: z
      .string()
      .regex(/^[0-9]{15}$/)
      .optional(),
    /** Saudi seller id scheme (CRN, MOM, MLS, 700, SAG, OTH). */
    registrationScheme: z.enum(["CRN", "MOM", "MLS", "700", "SAG", "OTH"]).optional(),
    registrationId: z
      .string()
      .regex(/^[A-Za-z0-9]{1,50}$/)
      .optional(),
    /** UAE trade licence number (BTAE-15) and its issuing authority. */
    tradeLicence: z.string().min(1).max(100).optional(),
    tradeLicenceAuthority: z.string().min(1).max(100).optional(),
    street: z.string().min(1).max(200).optional(),
    buildingNumber: z
      .string()
      .regex(/^[0-9]{4}$/)
      .optional(),
    district: z.string().min(1).max(127).optional(),
    city: z.string().min(1).max(127).optional(),
    postalCode: z
      .string()
      .regex(/^[0-9]{5}$/)
      .optional(),
    emirate: z.enum(["AUH", "DXB", "SHJ", "AJM", "UAQ", "RAK", "FUJ"]).optional(),
    /** The seller's IBAN, stated on a UAE invoice paid by credit transfer (IBT-084). */
    iban: z
      .string()
      .regex(/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/)
      .optional(),
    /** The issuer an Egyptian e-document states (ADR-0545). */
    eta: EtaIssuerSettingsSchema.optional(),
  })
  .strict();

export type EinvoicingSettings = z.infer<typeof EinvoicingSettingsSchema>;

/**
 * The employer's facts a salary transfer file carries, per payroll jurisdiction (ADR-0606): the
 * Saudi WPS establishment ids and debit IBAN, the Emirati MOHRE employer id and routing code. Each
 * jurisdiction's module validates its own on every download, so this schema only bounds the shape.
 */
export const PayrollSettingsSchema = z
  .object({
    employerFacts: z
      .record(z.enum(["GB", "EG", "SA", "AE"]), z.record(z.string().max(64), z.unknown()))
      .optional(),
  })
  .strict();

export type PayrollSettings = z.infer<typeof PayrollSettingsSchema>;

export const TenantSettingsSchema = z
  .object({
    company: CompanyProfileSchema.optional(),
    defaults: OperationalDefaultsSchema.optional(),
    finance: FinanceSettingsSchema.optional(),
    /** Keyed by sequence name (matches a field's `default.sequence`). */
    numbering: z.record(z.string().min(1), NumberingOverrideSchema).optional(),
    /** Per-tenant feature toggles, keyed by a stable feature id. */
    features: z.record(z.string().min(1).max(80), z.boolean()).optional(),
    /** Live audit-chain sampling/filter policy, overlaid over the serving-edge config. */
    auditSampling: AuditSamplingSettingsSchema.optional(),
    /** Quiet hours + digest batching, consulted by the notification delivery drain. */
    notifications: NotificationSettingsSchema.optional(),
    /** Stock policy read by the inventory postings and the three-way match. */
    inventory: InventorySettingsSchema.optional(),
    /** The seller's e-invoicing identity (ADR-0530, ADR-0531). */
    einvoicing: EinvoicingSettingsSchema.optional(),
    /** The careers page and the talent pool (ADR-0564). */
    recruiting: RecruitingSettingsSchema.optional(),
    /** The employer facts payroll's salary transfer files carry (ADR-0606). */
    payroll: PayrollSettingsSchema.optional(),
  })
  .strict();

export type TenantSettings = z.infer<typeof TenantSettingsSchema>;

export const EMPTY_TENANT_SETTINGS: TenantSettings = {};

/**
 * The finance settings that name a `LedgerAccount` by its `account_code`. A type derived from the
 * schema rather than a list, so a map keyed on it (the starter chart's) is a compile error the day a
 * posting effect gains a new account to resolve.
 */
export type FinanceAccountCodeKey = {
  [K in keyof FinanceSettings]-?: K extends `${string}AccountCode` ? K : never;
}[keyof FinanceSettings];

/** The same set at runtime, read off the schema's own shape. */
export const FINANCE_ACCOUNT_CODE_KEYS: readonly FinanceAccountCodeKey[] = Object.keys(
  FinanceSettingsSchema.shape,
).filter((k): k is FinanceAccountCodeKey => k.endsWith("AccountCode"));

/**
 * What a provisioning asks to fill: account codes, and optionally the remittance posting mode. One
 * request, so both land in the one locked read-modify-write the settings store already performs.
 */
export type FinanceSettingsFillRequest = Readonly<
  Partial<Record<FinanceAccountCodeKey, string>>
> & {
  readonly taxRemittancePosting?: TaxRemittancePostingMode;
};

/** A finance key a fill can write. */
export type FinanceSettingFillKey = FinanceAccountCodeKey | "taxRemittancePosting";

/**
 * `settings` with each given account code written into `finance` **only where that key is unset**,
 * and which keys that filled. An account code an admin already chose is never replaced: the
 * provisioning that calls this is filling a gap, not deciding the tenant's books for it.
 *
 * A requested `taxRemittancePosting` is written only where it is unset **and** the tenant declares
 * `defaults.currency` — decided here, under the store's lock, because a remittance posted for a
 * tenant with no functional currency would be refused on every return anyway, and a mode the store
 * read as unset a moment before must not overwrite one an admin chose since.
 */
export function mergeUnsetFinanceAccountCodes(
  settings: TenantSettings,
  codes: FinanceSettingsFillRequest,
): FinanceAccountCodeFill & { readonly settings: TenantSettings } {
  const finance: Record<string, unknown> = { ...(settings.finance ?? {}) };
  const filled: FinanceSettingFillKey[] = [];
  for (const key of FINANCE_ACCOUNT_CODE_KEYS) {
    const code = codes[key];
    if (code === undefined || financeAccountCodeIsSet(finance[key])) continue;
    finance[key] = code;
    filled.push(key);
  }
  const mode = codes.taxRemittancePosting;
  if (
    mode !== undefined &&
    finance["taxRemittancePosting"] === undefined &&
    functionalCurrencyOf(settings) !== null
  ) {
    finance["taxRemittancePosting"] = mode;
    filled.push("taxRemittancePosting");
  }
  const merged =
    filled.length === 0 ? settings : TenantSettingsSchema.parse({ ...settings, finance });
  return { settings: merged, filled, inEffect: financeAccountCodesOf(merged) };
}

/**
 * A blank code is unset: the schema admits `""`, and `resolveAccountId` resolves nothing for it, so a
 * fill that treated it as chosen would leave the tenant refused while reporting the setting as kept.
 */
export function financeAccountCodeIsSet(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** The tenant's functional currency, or null when `defaults.currency` is unset or blank. */
export function functionalCurrencyOf(settings: TenantSettings): string | null {
  const currency = settings.defaults?.currency;
  return typeof currency === "string" && currency.trim().length > 0
    ? currency.trim().toUpperCase()
    : null;
}

/** The finance account codes a settings document sets, blank ones omitted. */
export function financeAccountCodesOf(
  settings: TenantSettings,
): Readonly<Partial<Record<FinanceAccountCodeKey, string>>> {
  const finance: Record<string, unknown> = { ...(settings.finance ?? {}) };
  const out: Partial<Record<FinanceAccountCodeKey, string>> = {};
  for (const key of FINANCE_ACCOUNT_CODE_KEYS) {
    const value = finance[key];
    if (financeAccountCodeIsSet(value)) out[key] = value;
  }
  return out;
}

/** What a fill did, and every finance account code in effect once it had. */
export interface FinanceAccountCodeFill {
  /** Includes `taxRemittancePosting` when a requested mode was written, so a store writes the row for it alone. */
  readonly filled: readonly FinanceSettingFillKey[];
  /**
   * Every set account code after the fill, including ones an admin chose. The caller checks these
   * name an account: a code chosen by hand for an account nobody created leaves the first invoice
   * refused, and a report saying "complete" over it would be false.
   */
  readonly inEffect: Readonly<Partial<Record<FinanceAccountCodeKey, string>>>;
}

/**
 * The revision of a settings document (ADR-0546): a digest of the document itself, as `get` answers
 * it, over its keys in sorted order. A content digest rather than a counter or `updated_at`, so it
 * needs no column and two stores cannot disagree about it — and because what a conditional save has
 * to know is exactly "is the document still the one you read". The one case a digest cannot tell
 * apart (the document changed and changed back) is harmless for that question: replacing a document
 * identical to the one the caller read loses nothing.
 */
export function settingsRevision(settings: TenantSettings): string {
  return sha256(JSON.stringify(sortedKeys(settings))).slice(0, 32);
}

function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortedKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

/** What a conditional replacement did: wrote the document, or found it changed and wrote nothing. */
export type SettingsReplaceOutcome =
  | { readonly written: true; readonly settings: TenantSettings; readonly revision: string }
  | { readonly written: false; readonly currentRevision: string };

/** Persists per-tenant operational settings (singleton document per tenant). */
export interface SettingsStore {
  get(tenantId: string): Promise<TenantSettings>;
  put(
    tenantId: string,
    settings: TenantSettings,
    updatedBy?: string | null,
  ): Promise<TenantSettings>;
  /**
   * Replaces the document only if its current revision ({@link settingsRevision} of what `get` would
   * answer) is `expectedRevision`, deciding and writing in one step the store makes atomic. Required,
   * not optional: a store that ignored the condition would turn a save an administrator was told is
   * safe into the silent last-writer-wins this exists to end (ADR-0546).
   */
  replaceIfRevision(
    tenantId: string,
    settings: TenantSettings,
    expectedRevision: string,
    updatedBy?: string | null,
  ): Promise<SettingsReplaceOutcome>;
}

/**
 * Writes finance account codes — and a requested remittance posting mode, under the rule
 * {@link mergeUnsetFinanceAccountCodes} applies — into keys that are unset, as one
 * read-modify-write the store makes atomic, and answers which keys it filled. A get-then-put by the caller would replace a code an
 * admin set between the two.
 */
export interface FinanceAccountCodeFiller {
  fillUnsetFinanceAccountCodes(
    tenantId: string,
    codes: FinanceSettingsFillRequest,
    updatedBy: string | null,
  ): Promise<FinanceAccountCodeFill>;
}

export class InMemorySettingsStore implements SettingsStore, FinanceAccountCodeFiller {
  private readonly byTenant = new Map<string, TenantSettings>();

  get(tenantId: string): Promise<TenantSettings> {
    return Promise.resolve(this.byTenant.get(tenantId) ?? EMPTY_TENANT_SETTINGS);
  }

  put(tenantId: string, settings: TenantSettings): Promise<TenantSettings> {
    const parsed = TenantSettingsSchema.parse(settings);
    this.byTenant.set(tenantId, parsed);
    return Promise.resolve(parsed);
  }

  replaceIfRevision(
    tenantId: string,
    settings: TenantSettings,
    expectedRevision: string,
  ): Promise<SettingsReplaceOutcome> {
    const parsed = TenantSettingsSchema.parse(settings);
    const currentRevision = settingsRevision(this.byTenant.get(tenantId) ?? EMPTY_TENANT_SETTINGS);
    if (currentRevision !== expectedRevision)
      return Promise.resolve({ written: false, currentRevision });
    this.byTenant.set(tenantId, parsed);
    return Promise.resolve({ written: true, settings: parsed, revision: settingsRevision(parsed) });
  }

  fillUnsetFinanceAccountCodes(
    tenantId: string,
    codes: FinanceSettingsFillRequest,
  ): Promise<FinanceAccountCodeFill> {
    const merged = mergeUnsetFinanceAccountCodes(
      this.byTenant.get(tenantId) ?? EMPTY_TENANT_SETTINGS,
      codes,
    );
    if (merged.filled.length > 0) this.byTenant.set(tenantId, merged.settings);
    return Promise.resolve({ filled: merged.filled, inEffect: merged.inEffect });
  }
}

/**
 * Builds the `resolveSpec` callback `applySequenceDefaults` consumes: a sequence's
 * manifest spec, overlaid by any matching `numbering` override from tenant settings.
 */
export function sequenceSpecResolver(
  settings: TenantSettings,
): (spec: SequenceDefault) => SequenceDefault {
  const numbering = settings.numbering ?? {};
  return (spec) => {
    const override = numbering[spec.sequence];
    if (override === undefined) return spec;
    return {
      ...spec,
      ...(override.format !== undefined ? { format: override.format } : {}),
      ...(override.start !== undefined ? { start: override.start } : {}),
      ...(override.resetPeriod !== undefined ? { resetPeriod: override.resetPeriod } : {}),
    };
  };
}
