import { tr } from "@/lib/i18n";

// The finance section of the tenant settings form, as data: which account-code keys the form edits,
// how each is labelled, and how a save keeps every finance key the form does not edit.
//
// One list rather than three spellings. The page used to name each account code three times — a
// picker row, a `FORM_FINANCE_KEYS` entry and a `buildFinance` line — and the six codes the
// depreciation, inventory and receiving postings read (ADR-0430, ADR-0431) were in none of the three,
// so the form could neither show nor set them and its help text sent an operator to `PUT` by hand
// (ADR-0430 Q6 / register P1.6b, closed by ADR-0478).

/** An account-code setting the form edits, in the order it is shown. */
export interface AccountCodeField {
  readonly key: string;
  readonly label: string;
}

export const ACCOUNT_CODE_FIELDS: readonly AccountCodeField[] = Object.freeze([
  { key: "arAccountCode", label: tr("financeSettings.arAccountCode") },
  { key: "revenueAccountCode", label: tr("financeSettings.revenueAccountCode") },
  { key: "apAccountCode", label: tr("financeSettings.apAccountCode") },
  { key: "expenseAccountCode", label: tr("financeSettings.expenseAccountCode") },
  { key: "cashAccountCode", label: tr("financeSettings.cashBankAccountCode") },
  { key: "bankChargesAccountCode", label: tr("financeSettings.bankChargesCode") },
  {
    key: "paymentGatewayClearingAccountCode",
    label: tr("financeSettings.paymentGatewayClearingCode"),
  },
  { key: "taxPayableAccountCode", label: tr("financeSettings.taxPayableOutputCode") },
  { key: "taxInputAccountCode", label: tr("financeSettings.inputTaxCode") },
  { key: "fxGainLossAccountCode", label: tr("financeSettings.fxGainLossCode") },
  { key: "unrealizedFxGainLossAccountCode", label: tr("financeSettings.unrealizedFxCode") },
  { key: "whtReceivableAccountCode", label: tr("financeSettings.whtReceivableCode") },
  { key: "whtPayableAccountCode", label: tr("financeSettings.whtPayableCode") },
  { key: "taxRecoverableAccountCode", label: tr("financeSettings.taxRecoverableCode") },
  { key: "depreciationExpenseAccountCode", label: tr("financeSettings.depreciationExpenseCode") },
  {
    key: "accumulatedDepreciationAccountCode",
    label: tr("financeSettings.accumulatedDepreciationCode"),
  },
  { key: "inventoryAccountCode", label: tr("financeSettings.inventoryCode") },
  { key: "cogsAccountCode", label: tr("financeSettings.costGoodsSoldCode") },
  { key: "grniAccountCode", label: tr("financeSettings.goodsReceivedNotInvoicedGrni") },
  { key: "inventoryVarianceAccountCode", label: tr("financeSettings.inventoryPriceVarianceCode") },
  { key: "inventoryWriteOffAccountCode", label: tr("financeSettings.inventoryWriteOffCodeStock") },
  {
    key: "sampleDisbursementAccountCode",
    label: tr("financeSettings.sampleDisbursementCodeSamplesPrescribers"),
  },
  { key: "openingBalanceEquityAccountCode", label: tr("financeSettings.openingBalanceEquityCode") },
  { key: "payrollSalaryExpenseAccountCode", label: tr("financeSettings.payrollSalaryExpenseCode") },
  { key: "payrollEmployerCostAccountCode", label: tr("financeSettings.payrollEmployerCostCode") },
  { key: "payrollNetPayAccountCode", label: tr("financeSettings.payrollNetPayCode") },
  { key: "payrollIncomeTaxAccountCode", label: tr("financeSettings.payrollIncomeTaxCode") },
  {
    key: "payrollSocialInsuranceEmployeeAccountCode",
    label: tr("financeSettings.payrollSocialInsuranceEmployeeCode"),
  },
  {
    key: "payrollSocialInsuranceEmployerAccountCode",
    label: tr("financeSettings.payrollSocialInsuranceEmployerCode"),
  },
  {
    key: "payrollPensionEmployeeAccountCode",
    label: tr("financeSettings.payrollPensionEmployeeCode"),
  },
  {
    key: "payrollPensionEmployerAccountCode",
    label: tr("financeSettings.payrollPensionEmployerCode"),
  },
  { key: "payrollStudentLoanAccountCode", label: tr("financeSettings.payrollStudentLoanCode") },
  {
    key: "payrollOtherStatutoryAccountCode",
    label: tr("financeSettings.payrollOtherStatutoryCode"),
  },
  {
    key: "payrollOtherDeductionsAccountCode",
    label: tr("financeSettings.payrollOtherDeductionsCode"),
  },
  { key: "payrollEndOfServiceAccountCode", label: tr("financeSettings.payrollEndOfServiceCode") },
  {
    key: "payrollEndOfServiceExpenseAccountCode",
    label: tr("financeSettings.payrollEndOfServiceExpenseCode"),
  },
  {
    key: "payrollEmployeeReceivableAccountCode",
    label: tr("financeSettings.payrollEmployeeReceivableCode"),
  },
]);

/** The finance keys the form edits other than the account codes. */
const OTHER_FORM_FINANCE_KEYS: readonly string[] = [
  "accountingStandard",
  "rounding",
  "defaultTaxJurisdiction",
  "defaultPaymentTermsDays",
  "bankSpreadWindowDays",
  "multiCurrencyEnabled",
  "pricesIncludeTax",
  "taxAccountsByJurisdiction",
  "taxRemittancePosting",
];

/** The finance keys this form edits; every other finance key is carried through a save unchanged. */
export const FORM_FINANCE_KEYS: ReadonlySet<string> = new Set([
  ...OTHER_FORM_FINANCE_KEYS,
  ...ACCOUNT_CODE_FIELDS.map((f) => f.key),
]);

/**
 * The loaded finance keys the form does not edit. `PUT /v1/admin/settings` replaces the whole
 * document, so a key the form does not show would otherwise be erased by the first save.
 */
export function unmanagedFinance(loaded: unknown): Record<string, unknown> {
  if (loaded === null || typeof loaded !== "object") return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(loaded as Record<string, unknown>)) {
    if (!FORM_FINANCE_KEYS.has(k)) out[k] = v;
  }
  return out;
}

/**
 * The finance keys the form edits, from its string state. A blank account code is omitted rather
 * than saved as `""`: the server reads an absent code as "not configured" and refuses a posting that
 * needs it by name, where an empty string would be a code that resolves to no account.
 */
export function buildFinance(f: Readonly<Record<string, string>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (f.accountingStandard) out.accountingStandard = f.accountingStandard;
  if (f.rounding) out.rounding = f.rounding;
  if (f.defaultTaxJurisdiction?.trim())
    out.defaultTaxJurisdiction = f.defaultTaxJurisdiction.trim();
  if (f.defaultPaymentTermsDays?.trim() && Number.isFinite(Number(f.defaultPaymentTermsDays))) {
    out.defaultPaymentTermsDays = Number(f.defaultPaymentTermsDays);
  }
  // Blank is the server's default of 14 days (ADR-0519); a value out of 1..90 is sent and refused by name.
  if (f.bankSpreadWindowDays?.trim() && Number.isFinite(Number(f.bankSpreadWindowDays))) {
    out.bankSpreadWindowDays = Number(f.bankSpreadWindowDays);
  }
  if (f.multiCurrencyEnabled === "true") out.multiCurrencyEnabled = true;
  if (f.pricesIncludeTax === "true") out.pricesIncludeTax = true;
  for (const { key } of ACCOUNT_CODE_FIELDS) {
    const v = f[key]?.trim();
    if (v) out[key] = v;
  }
  if (f.taxRemittancePosting === "manual_journal" || f.taxRemittancePosting === "on_mark_paid") {
    out.taxRemittancePosting = f.taxRemittancePosting;
  }
  return out;
}
