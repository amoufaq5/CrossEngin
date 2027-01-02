import { createHash } from "node:crypto";

import { z } from "zod";

import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";
import {
  PAY_LINE_DIRECTORSHIP_MAX,
  PAYROLL_JURISDICTIONS,
  PAYROLL_LIABILITIES,
  PAYROLL_MODULES,
  PayrollRefusal,
  YearToDateSchema,
  type CalculatedPayLine,
  type JurisdictionModule,
  type PayFrequency,
  type PayLineInput,
  type PayrollCalculationResult,
  type PayrollEmployeeFacts,
  type PayrollJurisdiction,
  type PayrollLiability,
  type YearToDate,
  type EarlierEmployment,
  type PreviousPayment,
} from "@crossengin/payroll";

/**
 * The UK reference tables a deployment's boot reads and reports on (ADR-0635): re-exported so the
 * server, which depends on this package and not on `@crossengin/payroll`, can supply a newer Vocalink
 * modulus table and warn when the bank holiday table is running out.
 */
export {
  GB_BANK_HOLIDAY_SOURCE,
  GB_ENGLAND_WALES_BANK_HOLIDAYS,
  GB_MODULUS_TABLE_SOURCE,
  GbBankHolidaysInvalid,
  MODULUS_TABLE_VERSION_PATTERN,
  ModulusTableInvalid,
  buildGbBankHolidaySupplement,
  buildModulusTable,
  compareModulusTableVersions,
  gbBankHolidayCoverage,
  gbBankHolidaySource,
  installGbBankHolidays,
  parseGovUkBankHolidays,
  type GbBankHolidayEntry,
  type GbBankHolidaySource,
  gbModulusTableSource,
  gbShippedModulusTable,
  installGbModulusTable,
  type GbBankHolidayCoverage,
  type ModulusTable,
  type ModulusTableSource,
} from "@crossengin/payroll";

import { readSettlementFacts, SETTLEMENT_FACTS_VERSION } from "./end-of-service-facts.js";
import { drainList } from "./list-drain.js";
import {
  convertBalanced,
  convertUnits,
  LEDGER_MONEY_SCALE,
  quantumOfCurrency,
  rateWire,
} from "./money.js";
import type { ExactDecimal } from "./decimal.js";
import { PostingRefused, type PostingPeriodConfig } from "./posting-period.js";
import type { EntityRecord, EntityStore, ListFilter } from "./store.js";
import {
  createPostedEntry,
  postingFunctionalQuantum,
  resolveAccountId,
  resolvePostingConversion,
  type PostingFxConfig,
  type WriteEffect,
  type WriteEffectInput,
} from "./write-effects.js";
import type { WriteGuard, WriteGuardBlock, WriteGuardInput } from "./write-guards.js";
import type { EffectStamp } from "./write-surface.js";

/**
 * Payroll (ADR-0606): calculating a pay run with the jurisdiction modules of `@crossengin/payroll`,
 * approving it with a second person, posting it to the ledger and paying it.
 *
 * **The calculation is an effect of the run's `calculate` transition**, in the transaction of the
 * transition: every active payroll profile of the run's jurisdiction and pay frequency employed in the
 * period gets one payslip, from the amounts its employee pay components give for the period and the
 * year to date its previous posted payslip in the tax year carried. A module's refusal is stored on
 * that employee's payslip as a named refusal (`status: refused`), and a run holding one cannot be
 * approved. Recalculating replaces every payslip of the run, which is why it is allowed only before
 * approval.
 *
 * **Payslips are written by these effects alone.** Effects write through the store and pass no
 * guard, so the guard below that refuses every create, update and delete of a payslip or its lines
 * from the request path is the whole fence — beside the pack granting no role a write on them.
 *
 * **Approval is four-eyes, always.** The person who calculated the run (`calculated_by`, stamped
 * from the actor the transition recorded) may not approve it, and an approval with no person on
 * either side is refused rather than admitted: "a different person checked this" cannot be shown.
 *
 * **Posting** (`post`) writes one journal entry: Dr salary expense with the earnings, Dr employer
 * contribution expense with the employer contributions, Cr net pay payable with the net, and Cr each
 * liability account with what is owed to it (income tax, social insurance, pension, student loan,
 * other statutory, other deductions, end of service), each account named by a finance setting and
 * refused by name when unset. **Paying** (`pay`) writes Dr net pay payable / Cr cash and marks the
 * payslips paid; **reversing** a posted run writes the mirror of its entry.
 */

export const PAYROLL_ENTITY = Object.freeze({
  profile: "PayrollProfile",
  component: "PayComponent",
  employeeComponent: "EmployeePayComponent",
  run: "PayrollRun",
  payslip: "Payslip",
  line: "PayslipLine",
  endOfService: "GratuitySettlement",
  /** A repayment of an award reversed to the employee receivable (ADR-0645). */
  repayment: "GratuityRepayment",
  employee: "Employee",
} as const);

/** The fields the rules read; a manifest lacking one is not wired over it. */
export const PAYROLL_REQUIREMENTS = Object.freeze({
  PayrollProfile: [
    "employee_id",
    "jurisdiction",
    "nationality",
    "pay_frequency",
    "birth_date",
    "hire_date",
    "termination_date",
    "jurisdiction_facts",
    "bank_facts",
    "opening_year_to_date",
    "user_id",
    "status",
  ],
  PayComponent: [
    "code",
    "label",
    "kind",
    "taxable",
    "insurable",
    "pensionable",
    "basic",
    "jurisdiction",
    "status",
  ],
  EmployeePayComponent: [
    "profile_id",
    "component_id",
    "amount",
    "currency",
    "effective_from",
    "effective_to",
  ],
  PayrollRun: [
    "run_number",
    "jurisdiction",
    "pay_frequency",
    "period_start",
    "period_end",
    "pay_date",
    "status",
    "tax_year",
    "period_number",
    "currency",
    "payslip_count",
    "refused_count",
    "gross_total",
    "deductions_total",
    "net_total",
    "employer_cost_total",
    "calculated_by",
    "calculated_at",
    "approved_by",
    "approved_at",
    "journal_entry_id",
    "payment_entry_id",
    "reversal_entry_id",
    "paid_at",
  ],
  Payslip: [
    "run_id",
    "profile_id",
    "employee_id",
    "status",
    "refusal_code",
    "refusal_detail",
    "rule_set_id",
    "rule_set_verified",
    "currency",
    "gross",
    "deductions_total",
    "net",
    "employer_cost",
    "tax_year",
    "period_start",
    "period_end",
    "pay_date",
    "year_to_date",
    "warnings",
    "paid_at",
    "filing_facts",
  ],
  PayslipLine: [
    "payslip_id",
    "line_number",
    "code",
    "label",
    "kind",
    "amount",
    "currency",
    "statutory",
    "basic",
    "liability",
    "basis",
    "taxable",
    "insurable",
  ],
  GratuitySettlement: [
    "profile_id",
    "termination_date",
    "reason",
    "last_basic_monthly",
    "last_monthly_wage",
    "unpaid_leave_days",
    "currency",
    "status",
    "amount",
    "basis",
    "rule_set_id",
    "rule_set_verified",
    "calculated_by",
    "calculated_at",
    "approved_by",
    "approved_at",
    "journal_entry_id",
    "payment_entry_id",
    "reversal_entry_id",
    "paid_at",
    "reversal_requested_by",
    "reversal_requested_at",
    "payment_reversal_entry_id",
    "reversal_recovery",
    "calculation_facts",
    "receivable_outstanding",
  ],
  GratuityRepayment: [
    "settlement_id",
    "amount",
    "currency",
    "settlement_amount",
    "repaid_on",
    "method",
    "status",
    "posted_by",
    "posted_at",
    "journal_entry_id",
    "reversed_by",
    "reversed_at",
    "reversal_entry_id",
  ],
  Employee: ["given_name", "family_name", "employee_number", "work_email", "personal_email"],
} satisfies Record<string, readonly string[]>);

export function payrollWired(manifest: Pick<Manifest, "entities" | "traits">): boolean {
  const fieldsOf = new Map<string, Set<string>>();
  for (const e of manifest.entities ?? []) {
    fieldsOf.set(e.name, new Set(resolvedFields(e, manifest.traits ?? []).map((f) => f.name)));
  }
  const ledger = ["JournalEntry", "JournalLine", "LedgerAccount"].every((n) => fieldsOf.has(n));
  return (
    ledger &&
    Object.entries(PAYROLL_REQUIREMENTS).every(([entity, fields]) => {
      const present = fieldsOf.get(entity);
      return present !== undefined && (fields as readonly string[]).every((f) => present.has(f));
    })
  );
}

const RUN_STAMPS = [
  "tax_year",
  "period_number",
  "currency",
  "payslip_count",
  "refused_count",
  "gross_total",
  "deductions_total",
  "net_total",
  "employer_cost_total",
  "calculated_by",
  "calculated_at",
  "approved_by",
  "approved_at",
  "journal_entry_id",
  "payment_entry_id",
  "reversal_entry_id",
  "paid_at",
] as const;
const END_OF_SERVICE_STAMPS = [
  "amount",
  "basis",
  "rule_set_id",
  "rule_set_verified",
  "calculated_by",
  "calculated_at",
  "approved_by",
  "approved_at",
  "journal_entry_id",
  "payment_entry_id",
  "reversal_entry_id",
  "paid_at",
  "reversal_requested_by",
  "reversal_requested_at",
  "payment_reversal_entry_id",
  "calculation_facts",
  "receivable_outstanding",
] as const;
const REPAYMENT_STAMPS = [
  "settlement_amount",
  "posted_by",
  "posted_at",
  "journal_entry_id",
  "reversed_by",
  "reversed_at",
  "reversal_entry_id",
] as const;

/** What the effects below stamp: server-owned, refused from a client body (ADR-0421). */
export const PAYROLL_EFFECT_STAMPS: readonly EffectStamp[] = Object.freeze([
  ...RUN_STAMPS.map((field) => ({ entity: PAYROLL_ENTITY.run, field })),
  ...END_OF_SERVICE_STAMPS.map((field) => ({ entity: PAYROLL_ENTITY.endOfService, field })),
  ...REPAYMENT_STAMPS.map((field) => ({ entity: PAYROLL_ENTITY.repayment, field })),
]);

/** The most employees one run calculates; a larger run is refused rather than calculated in part. */
export const PAYROLL_RUN_MAX_EMPLOYEES = 5_000;
const COMPONENT_CEILING = 2_000;
const PER_EMPLOYEE_CEILING = 500;

// ---- accounts ---------------------------------------------------------------------------------

/** The finance setting naming each account a payroll posting needs. */
export const PAYROLL_ACCOUNT_SETTINGS = Object.freeze({
  salaryExpense: "payrollSalaryExpenseAccountCode",
  employerCostExpense: "payrollEmployerCostAccountCode",
  netPay: "payrollNetPayAccountCode",
  cash: "cashAccountCode",
  /** Debited with an end of service award when its settlement is posted (ADR-0617). */
  endOfServiceExpense: "payrollEndOfServiceExpenseAccountCode",
  /**
   * Debited when a paid award is reversed and the leaver has not repaid it (ADR-0635): what the
   * leaver owes back, instead of cash the company does not have.
   */
  employeeReceivable: "payrollEmployeeReceivableAccountCode",
  /**
   * Realized exchange gain or loss (ADR-0655): a repayment in a currency other than the functional
   * one clears the receivable at the rate it was booked at while the cash arrives at the day's, and
   * the difference goes here, as a payment's settlement books its own.
   */
  fxGainLoss: "fxGainLossAccountCode",
} as const);

/** The finance setting naming the account each liability is credited to. Total over the liabilities. */
export const PAYROLL_LIABILITY_SETTINGS: Readonly<Record<PayrollLiability, string>> = Object.freeze(
  {
    income_tax: "payrollIncomeTaxAccountCode",
    social_insurance_employee: "payrollSocialInsuranceEmployeeAccountCode",
    social_insurance_employer: "payrollSocialInsuranceEmployerAccountCode",
    pension_employee: "payrollPensionEmployeeAccountCode",
    pension_employer: "payrollPensionEmployerAccountCode",
    student_loan: "payrollStudentLoanAccountCode",
    other_statutory: "payrollOtherStatutoryAccountCode",
    other_deduction: "payrollOtherDeductionsAccountCode",
    end_of_service: "payrollEndOfServiceAccountCode",
  },
);

/** The tenant's account codes, keyed by finance setting name. */
export type PayrollAccountCodes = Readonly<Record<string, string | undefined>>;

/**
 * What the platform knows about a sign-in, for checking a payroll profile's `user_id` (ADR-0617).
 * `email` is the sign-in's own address; `membership` is its standing in **this** tenant.
 */
export interface PayrollSignIn {
  readonly email: string;
  readonly membership: "active" | "inactive" | "none";
}

/**
 * Looks a sign-in up by id: `null` when no such sign-in exists. **Throws** when it cannot be read,
 * which the guard answers with a 503 rather than reading an outage as "no such person".
 */
export type PayrollSignInDirectory = (
  tenantId: string,
  userId: string,
) => Promise<PayrollSignIn | null>;

export interface PayrollGuardOptions {
  /**
   * Where a profile's `user_id` is checked. Absent — a deployment with no user store, such as
   * `--store memory` — a profile cannot name a sign-in at all (`payroll_user_unverifiable`), because
   * the sign-in decides who reads the payslip as its employee and an unchecked one would let an
   * officer hand anybody somebody else's pay.
   */
  readonly signIns?: PayrollSignInDirectory;
}

export interface PayrollConfig {
  readonly clock?: { now(): Date };
  readonly periods?: PostingPeriodConfig;
  readonly fx?: PostingFxConfig;
  /** The tenant's finance settings that name accounts, keyed by setting name. */
  readonly resolveAccountCodes?: (tenantId: string) => Promise<PayrollAccountCodes>;
  readonly maxEmployees?: number;
}

const LEDGER = { ledgerAccountEntity: "LedgerAccount", accountCodeField: "account_code" } as const;

// ---- small readers ----------------------------------------------------------------------------

function str(r: EntityRecord | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.length > 0 ? v : null;
}

function bool(r: EntityRecord | null | undefined, field: string): boolean {
  return r?.[field] === true;
}

function day(r: EntityRecord | null | undefined, field: string): string | null {
  const v = str(r, field);
  return v !== null && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null;
}

function nowIso(config: PayrollConfig): string {
  return (config.clock?.now() ?? new Date()).toISOString();
}

function isJurisdiction(v: unknown): v is PayrollJurisdiction {
  return typeof v === "string" && (PAYROLL_JURISDICTIONS as readonly string[]).includes(v);
}

const LEDGER_SCALE = 10n ** BigInt(LEDGER_MONEY_SCALE);

/** A stored decimal as ledger units (thousandths), or null when it is not a decimal. */
export function ledgerUnits(value: unknown): bigint | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    value = value.toFixed(LEDGER_MONEY_SCALE);
  }
  if (typeof value !== "string") return null;
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(value.trim());
  if (m === null) return null;
  const frac = (m[3] ?? "").padEnd(LEDGER_MONEY_SCALE, "0");
  if (frac.length > LEDGER_MONEY_SCALE && /[1-9]/.test(frac.slice(LEDGER_MONEY_SCALE))) return null;
  const units = BigInt(m[2]!) * LEDGER_SCALE + BigInt(frac.slice(0, LEDGER_MONEY_SCALE) || "0");
  return m[1] === "-" ? -units : units;
}

/** Ledger units as the decimal string a money field stores. */
export function renderLedgerUnits(units: bigint): string {
  const negative = units < 0n;
  const abs = negative ? -units : units;
  const whole = abs / LEDGER_SCALE;
  const frac = (abs % LEDGER_SCALE).toString().padStart(LEDGER_MONEY_SCALE, "0");
  return `${negative ? "-" : ""}${whole.toString()}.${frac}`;
}

/** A stored amount as minor units of `currency`, or null when it is not a whole number of them. */
export function minorUnitsOf(value: unknown, currency: string): number | null {
  const units = ledgerUnits(value);
  if (units === null) return null;
  const q = quantumOfCurrency(currency);
  if (units % q !== 0n) return null;
  const minor = units / q;
  const n = Number(minor);
  return Number.isSafeInteger(n) ? n : null;
}

/** Minor units of `currency` as the decimal string a money field stores. */
export function renderMinor(minor: number, currency: string): string {
  return renderLedgerUnits(BigInt(minor) * quantumOfCurrency(currency));
}

async function drainAll(
  store: EntityStore,
  tenantId: string,
  entity: string,
  filters: readonly ListFilter[],
  ceiling: number,
  noun: string,
): Promise<EntityRecord[]> {
  const out: EntityRecord[] = [];
  const outcome = await drainList(
    store,
    tenantId,
    entity,
    { sort: [], filters: [...filters] },
    { ceiling },
    (rows) => {
      out.push(...rows);
    },
  );
  if (!outcome.complete) {
    throw new PostingRefused(
      409,
      "payroll_read_ceiling",
      `${noun} exceed the ${ceiling.toString()} this calculation reads in full`,
    );
  }
  return out;
}

// ---- periods ----------------------------------------------------------------------------------

function epochDay(iso: string): number {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return Math.floor(Date.UTC(y, m - 1, d) / 86_400_000);
}

/**
 * The tax year label and period number a run's dates fall in, as each jurisdiction's module expects
 * them: the UK tax year starts on 6 April and numbers tax months and weeks from it (by pay date);
 * Egypt's is the calendar year numbered by pay month; Saudi Arabia's and the UAE's the calendar year
 * numbered by the month the period is in. Derived here so nobody types a tax year a module refuses.
 */
export function payrollPeriodFor(
  jurisdiction: PayrollJurisdiction,
  frequency: PayFrequency,
  periodStart: string,
  payDate: string,
): { readonly taxYear: string; readonly periodNumber: number } {
  if (jurisdiction === "GB") {
    const y = Number(payDate.slice(0, 4));
    const startYear = payDate.slice(5) >= "04-06" ? y : y - 1;
    const taxYear = `${startYear.toString()}-${String((startYear + 1) % 100).padStart(2, "0")}`;
    if (frequency === "monthly") {
      const [, m, d] = payDate.split("-").map(Number) as [number, number, number];
      const shifted = d >= 6 ? m - 4 : m - 5;
      return { taxYear, periodNumber: (((shifted % 12) + 12) % 12) + 1 };
    }
    const week =
      Math.floor((epochDay(payDate) - epochDay(`${startYear.toString()}-04-06`)) / 7) + 1;
    const per = frequency === "weekly" ? 1 : frequency === "fortnightly" ? 2 : 4;
    return { taxYear, periodNumber: Math.min(53, Math.ceil(week / per)) };
  }
  if (jurisdiction === "EG")
    return { taxYear: payDate.slice(0, 4), periodNumber: Number(payDate.slice(5, 7)) };
  return { taxYear: periodStart.slice(0, 4), periodNumber: Number(periodStart.slice(5, 7)) };
}

// ---- guards -----------------------------------------------------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const COMPONENT_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const CURRENCY = /^[A-Z]{3}$/;

function refusal(
  status: number,
  error: string,
  detail: string,
  facts?: Readonly<Record<string, unknown>>,
): WriteGuardBlock {
  return { status, error, detail, ...(facts !== undefined ? { facts } : {}) };
}

function asObject(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/**
 * A profile's opening year to date per employment (ADR-0634), for a module whose figures run per
 * employment (GB): one entry per employment in the tax year, identified by the date it began. Each
 * carries that employment's own opening figures (keyed as the module keys them, previous-employment
 * figures included, as a P45 would carry them) and the payroll ID it was last reported under before
 * these figures were entered, when there is one (the previous payroll software's, say). Keyed by
 * hire date rather than payroll ID because the payroll ID is the one thing that can change inside an
 * employment. The single `{taxYear, figures}` form still means the opening figures of the profile's
 * current employment.
 */
export const OpeningYearToDatePerEmploymentSchema = z
  .object({
    taxYear: z.string().min(1).max(16),
    employments: z
      .array(
        z
          .object({
            hireDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            figures: YearToDateSchema.shape.figures,
            payrollId: z.string().min(1).max(35).optional(),
          })
          .strict(),
      )
      .min(1)
      .max(8)
      .refine((es) => new Set(es.map((e) => e.hireDate)).size === es.length, {
        message: "two employments begin on the same date",
      }),
  })
  .strict();
export type OpeningYearToDatePerEmployment = z.infer<typeof OpeningYearToDatePerEmploymentSchema>;

/**
 * The per-employment form of a single-form opening year to date (ADR-0644): one entry for the
 * profile's current employment, keyed by its hire date, carrying the same figures, so it opens the
 * same employment the single form did. `payrollId` is the ID that employment was last reported
 * under before these figures were entered, when the officer knows it.
 *
 * The two forms read the same in every case but one: when a payslip of an earlier employment in the
 * same tax year is posted here, the single form is not read at all, while an entry for the current
 * hire date is. Converting there would start reading figures nothing read before, so the caller
 * must refuse that case ({@link earlierEmploymentPostedHere}) rather than convert.
 */
export function openingYearToDatePerEmploymentFrom(
  single: YearToDate,
  hireDate: string,
  payrollId?: string,
): OpeningYearToDatePerEmployment {
  return OpeningYearToDatePerEmploymentSchema.parse({
    taxYear: single.taxYear,
    employments: [
      {
        hireDate,
        figures: single.figures,
        ...(payrollId !== undefined ? { payrollId } : {}),
      },
    ],
  });
}

/**
 * Whether a payslip of an earlier employment of this profile, in `taxYear`, is posted (or paid) here:
 * one whose period ended before the profile's current hire date. That is the re-hire the single-form
 * opening figures are not read for (ADR-0634).
 */
export async function earlierEmploymentPostedHere(
  store: EntityStore,
  tenantId: string,
  profileId: string,
  taxYear: string,
  hireDate: string,
): Promise<boolean> {
  const slips = await drainAll(
    store,
    tenantId,
    PAYROLL_ENTITY.payslip,
    [
      { field: "profile_id", op: "eq", value: profileId },
      { field: "tax_year", op: "eq", value: taxYear },
    ],
    PER_EMPLOYEE_CEILING,
    "one employee's payslips in a tax year",
  );
  return slips.some(
    (p) =>
      str(p, "profile_id") === profileId &&
      str(p, "tax_year") === taxYear &&
      (str(p, "status") === "posted" || str(p, "status") === "paid") &&
      (day(p, "period_end") ?? "9999") < hireDate,
  );
}

/**
 * The calculation warning for a re-hire whose profile still has the single-form opening figures
 * (ADR-0644): that form is not read once a payslip of the earlier employment is posted here.
 */
export const SINGLE_FORM_OPENING_NOT_READ_WARNING =
  "this employee was employed earlier in the tax year and paid here, so the profile's opening year to date, in the single {taxYear, figures} form, is not read for this employment; if those figures belong to this employment, give them per employment (an entry for this employment's hire date), since the single form cannot say which employment they are for";

/** The paths of a failed parse, never its values: facts carry identity numbers. */
function issuePaths(issues: readonly { path: readonly (string | number)[] }[]): string[] {
  return [...new Set(issues.map((i) => i.path.join(".") || "(root)"))];
}

async function profileGuard(
  input: WriteGuardInput,
  options: PayrollGuardOptions,
): Promise<WriteGuardBlock | null> {
  if (input.operation !== "create" && input.operation !== "update") return null;
  const r = input.after;
  const jurisdiction = r["jurisdiction"];
  if (!isJurisdiction(jurisdiction)) return null; // the enum check refuses it
  const module = PAYROLL_MODULES[jurisdiction];
  const nationality = r["nationality"];
  if (typeof nationality !== "string" || !/^[A-Z]{2}$/.test(nationality)) {
    return refusal(
      422,
      "payroll_profile_invalid",
      "nationality must be an ISO 3166 two-letter country code in capitals, e.g. GB or SA",
      {
        field: "nationality",
      },
    );
  }
  const facts = asObject(r["jurisdiction_facts"]);
  if (facts === null) {
    return refusal(
      422,
      "payroll_facts_invalid",
      `jurisdiction_facts must be an object of the facts ${jurisdiction} payroll reads`,
      {
        field: "jurisdiction_facts",
        paths: ["(root)"],
      },
    );
  }
  const parsed = module.factsSchema.safeParse(facts);
  if (!parsed.success) {
    const paths = issuePaths(parsed.error.issues);
    return refusal(
      422,
      "payroll_facts_invalid",
      `jurisdiction_facts are not what ${jurisdiction} payroll reads, at: ${paths.map((p) => `jurisdiction_facts.${p}`).join(", ")}`,
      { field: "jurisdiction_facts", paths },
    );
  }
  const bank = r["bank_facts"];
  if (bank !== undefined && bank !== null && asObject(bank) === null) {
    return refusal(422, "payroll_profile_invalid", "bank_facts must be an object", {
      field: "bank_facts",
    });
  }
  const opening = r["opening_year_to_date"];
  if (opening !== undefined && opening !== null && !YearToDateSchema.safeParse(opening).success) {
    const perEmployment = OpeningYearToDatePerEmploymentSchema.safeParse(opening);
    if (!perEmployment.success) {
      return refusal(
        422,
        "payroll_profile_invalid",
        'opening_year_to_date must be {"taxYear": "<label>", "figures": {"<key>": <whole minor units>}}, or per employment {"taxYear": "<label>", "employments": [{"hireDate": "<YYYY-MM-DD>", "figures": {...}, "payrollId": "<optional>"}]}',
        { field: "opening_year_to_date", paths: issuePaths(perEmployment.error.issues) },
      );
    }
    if (module.yearToDatePerEmployment !== true) {
      return refusal(
        422,
        "payroll_profile_invalid",
        `${jurisdiction} payroll carries one set of figures through the tax year, so its opening figures are one set: {"taxYear": "<label>", "figures": {...}}`,
        { field: "opening_year_to_date" },
      );
    }
  }
  const userId = r["user_id"];
  if (
    userId !== undefined &&
    userId !== null &&
    (typeof userId !== "string" || !UUID.test(userId))
  ) {
    return refusal(422, "payroll_profile_invalid", "user_id must be the id of a sign-in (a UUID)", {
      field: "user_id",
    });
  }
  const hire = day(r, "hire_date");
  const leave = day(r, "termination_date");
  if (hire !== null && leave !== null && leave < hire) {
    return refusal(422, "payroll_profile_invalid", "termination_date is before hire_date", {
      field: "termination_date",
    });
  }
  return typeof userId === "string" ? signInGuard(input, userId, options) : null;
}

/** An address compared as a sign-in compares it: trimmed and case-folded. */
function foldEmail(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim().toLowerCase() : null;
}

/**
 * A profile's `user_id` decides who reads its payslips as their employee and who is told when they
 * are paid (ADR-0606), so it must be **that employee's own sign-in** (ADR-0617): an active member of
 * this company whose sign-in email is the employee's work or personal email, and named by no other
 * profile. Checked when the sign-in or the employee changes; a profile whose sign-in already stood is
 * not re-asked on every unrelated edit.
 */
async function signInGuard(
  input: WriteGuardInput,
  rawUserId: string,
  options: PayrollGuardOptions,
): Promise<WriteGuardBlock | null> {
  const userId = rawUserId.toLowerCase();
  const before = input.before;
  const unchanged =
    before !== null &&
    typeof before["user_id"] === "string" &&
    before["user_id"].toLowerCase() === userId &&
    str(before, "employee_id") === str(input.after, "employee_id");
  if (unchanged) return null;
  if (options.signIns === undefined) {
    return refusal(
      503,
      "payroll_user_unverifiable",
      "this deployment has no directory of sign-ins to check user_id against, so a payroll profile cannot name one here",
      { field: "user_id" },
    );
  }
  let signIn: PayrollSignIn | null;
  try {
    signIn = await options.signIns(input.tenantId, userId);
  } catch {
    return refusal(
      503,
      "payroll_user_unverifiable",
      "the sign-in named by user_id could not be looked up just now; try again",
      { field: "user_id" },
    );
  }
  if (signIn === null) {
    return refusal(422, "payroll_user_unknown", "user_id names no sign-in", { field: "user_id" });
  }
  if (signIn.membership !== "active") {
    return refusal(
      422,
      "payroll_user_not_member",
      "user_id names a sign-in that is not an active member of this company",
      { field: "user_id" },
    );
  }
  const employeeId = str(input.after, "employee_id");
  // The employee's emails are read under the lock an email change takes (`employeeEmailGuard`), so a
  // concurrent change cannot slip between this read and the profile write (ADR-0626).
  if (employeeId !== null) {
    if (typeof input.store.lockKey !== "function") return LOCK_UNAVAILABLE;
    await input.store.lockKey(input.tenantId, employeeSignInLockKey(employeeId));
  }
  const employee =
    employeeId === null
      ? null
      : await input.store.get(input.tenantId, PAYROLL_ENTITY.employee, employeeId);
  const signInEmail = foldEmail(signIn.email);
  const employeeEmails = [
    foldEmail(employee?.["work_email"]),
    foldEmail(employee?.["personal_email"]),
  ];
  if (signInEmail === null || !employeeEmails.includes(signInEmail)) {
    return refusal(
      422,
      "payroll_user_not_employee",
      "user_id names a sign-in whose email is neither the employee's work email nor their personal email; link the employee's own sign-in",
      { field: "user_id" },
    );
  }
  // One profile per sign-in, decided under a lock on the sign-in so two profiles cannot both take it.
  if (typeof input.store.lockKey !== "function") return LOCK_UNAVAILABLE;
  await input.store.lockKey(input.tenantId, `payroll_profile_user:${userId}`);
  const values = [...new Set([userId, rawUserId])];
  for (const value of values) {
    const page = await input.store.listPage(input.tenantId, PAYROLL_ENTITY.profile, {
      filters: [{ field: "user_id", op: "eq", value }],
      sort: [],
      cursor: null,
      limit: 2,
    });
    const other = page.records.find((p) => input.id === null || String(p["id"]) !== input.id);
    if (other !== undefined) {
      return refusal(
        409,
        "payroll_user_linked",
        "this sign-in is already the employee sign-in of another payroll profile",
        { field: "user_id", payrollProfileId: String(other["id"]) },
      );
    }
  }
  return null;
}

/** The key both a profile's sign-in check and an employee's email change lock (ADR-0626). */
function employeeSignInLockKey(employeeId: string): string {
  return `payroll_employee_sign_in:${employeeId}`;
}

/** The employee's two addresses, folded as a sign-in compares them. */
function employeeEmails(r: Record<string, unknown> | null): readonly (string | null)[] {
  return [foldEmail(r?.["work_email"]), foldEmail(r?.["personal_email"])];
}

/**
 * An employee's work or personal email changing can break the rule `signInGuard` checked when a
 * payroll profile was linked: the linked sign-in's email must be one of the employee's. ADR-0626
 * refuses such a change rather than unlinking the profile behind the officer's back, because the
 * link decides who reads payslips as their own, and a silent unlink is a change to that nobody made.
 * The remedy is explicit and named: change or clear the profile's sign-in first. Only a change that
 * *breaks* a link is refused; a link already broken (the sign-in's own email moved, or the user is
 * gone) is not this write's doing.
 */
async function employeeEmailGuard(
  input: WriteGuardInput,
  options: PayrollGuardOptions,
): Promise<WriteGuardBlock | null> {
  if (input.operation !== "update" || input.id === null || input.before === null) return null;
  const before = employeeEmails(input.before);
  const after = employeeEmails(input.after);
  if (before[0] === after[0] && before[1] === after[1]) return null;
  if (typeof input.store.lockKey !== "function") return LOCK_UNAVAILABLE;
  await input.store.lockKey(input.tenantId, employeeSignInLockKey(input.id));
  const profiles = await drainAll(
    input.store,
    input.tenantId,
    PAYROLL_ENTITY.profile,
    [{ field: "employee_id", op: "eq", value: input.id }],
    100,
    "the employee's payroll profiles",
  );
  const linked = profiles.filter(
    (p) => str(p, "employee_id") === input.id && typeof p["user_id"] === "string",
  );
  if (linked.length === 0) return null;
  if (options.signIns === undefined) {
    return refusal(
      503,
      "payroll_user_unverifiable",
      "this employee has a payroll profile linked to a sign-in, and this deployment has no directory of sign-ins to check the new email against",
      { payrollProfileId: String(linked[0]!["id"]) },
    );
  }
  for (const profile of linked) {
    let signIn: PayrollSignIn | null;
    try {
      signIn = await options.signIns(input.tenantId, String(profile["user_id"]).toLowerCase());
    } catch {
      return refusal(
        503,
        "payroll_user_unverifiable",
        "the sign-in linked to this employee's payroll profile could not be looked up just now; try again",
        { payrollProfileId: String(profile["id"]) },
      );
    }
    const email = foldEmail(signIn?.email);
    if (email === null) continue;
    if (before.includes(email) && !after.includes(email)) {
      return refusal(
        409,
        "payroll_user_link_broken",
        "this change takes away the email that links the employee's payroll profile to their sign-in; change or clear the profile's sign-in (user_id) first, then change the email",
        { payrollProfileId: String(profile["id"]) },
      );
    }
  }
  return null;
}

/** A store with no key lock: refused rather than run unlocked (`EntityStore.lockKey`'s rule). */
const LOCK_UNAVAILABLE: WriteGuardBlock = {
  status: 503,
  error: "payroll_lock_unavailable",
  detail:
    "this store cannot lock a payroll rule's key, so the check that only one record may hold it cannot be made safely",
};

function componentGuard(input: WriteGuardInput): WriteGuardBlock | null {
  if (input.operation !== "create" && input.operation !== "update") return null;
  const code = input.after["code"];
  if (typeof code !== "string" || !COMPONENT_CODE.test(code)) {
    return refusal(
      422,
      "payroll_component_code_invalid",
      "a pay component code is lower-case letters, digits and _ , starting with a letter (e.g. basic, housing_allowance)",
      {
        field: "code",
      },
    );
  }
  // `PAY_LINE_FLAG_MEANINGS.basic`: basic wage is a sum of earnings, so a deduction is never part of it.
  if (input.after["kind"] === "deduction" && input.after["basic"] === true) {
    return refusal(
      422,
      "payroll_component_flags_invalid",
      "a deduction is never part of basic wage; set basic only on an earning",
      { field: "basic" },
    );
  }
  return null;
}

async function employeeComponentGuard(input: WriteGuardInput): Promise<WriteGuardBlock | null> {
  if (input.operation !== "create" && input.operation !== "update") return null;
  const r = input.after;
  const currency = r["currency"];
  if (typeof currency !== "string" || !CURRENCY.test(currency)) {
    return refusal(
      422,
      "payroll_currency_invalid",
      "currency is a three-letter ISO 4217 code in capitals",
      { field: "currency" },
    );
  }
  const from = day(r, "effective_from");
  const to = day(r, "effective_to");
  if (from !== null && to !== null && to < from) {
    return refusal(
      422,
      "payroll_component_dates_invalid",
      "effective_to is before effective_from",
      { field: "effective_to" },
    );
  }
  const profileId = str(r, "profile_id");
  const profile =
    profileId === null
      ? null
      : await input.store.get(input.tenantId, PAYROLL_ENTITY.profile, profileId);
  const jurisdiction = profile?.["jurisdiction"];
  if (isJurisdiction(jurisdiction)) {
    const expected = PAYROLL_MODULES[jurisdiction].currency;
    if (currency !== expected) {
      return refusal(
        422,
        "payroll_currency_mismatch",
        `${jurisdiction} payroll is paid in ${expected}, not ${currency}`,
        {
          field: "currency",
          expected,
        },
      );
    }
    const componentId = str(r, "component_id");
    const component =
      componentId === null
        ? null
        : await input.store.get(input.tenantId, PAYROLL_ENTITY.component, componentId);
    const scoped = component?.["jurisdiction"];
    if (isJurisdiction(scoped) && scoped !== jurisdiction) {
      return refusal(
        422,
        "payroll_component_jurisdiction_mismatch",
        `this component is for ${scoped} payroll and the profile is in ${jurisdiction}`,
        {
          field: "component_id",
        },
      );
    }
    // The directorship a line is for (ADR-0655) is read by a module whose facts list directorships;
    // anywhere else it would be ignored in silence, so it is refused where it is written.
    const directorship = lineDirectorshipOf(r["directorship"]);
    if (directorship === "unreadable") {
      return refusal(
        422,
        "payroll_component_directorship_invalid",
        `directorship is the position of the directorship in the payroll profile's directorships, a whole number from 1 to ${PAY_LINE_DIRECTORSHIP_MAX.toString()}`,
        { field: "directorship" },
      );
    }
    if (directorship !== null && PAYROLL_MODULES[jurisdiction].readsLineDirectorship !== true) {
      return refusal(
        422,
        "payroll_component_directorship_invalid",
        `${jurisdiction} payroll reads no directorships, so a pay component cannot name one; clear directorship`,
        { field: "directorship" },
      );
    }
    if (directorship !== null && component?.["kind"] === "deduction") {
      return refusal(
        422,
        "payroll_component_directorship_invalid",
        "only earnings are paid for a directorship; clear directorship on a deduction",
        { field: "directorship" },
      );
    }
  }
  return null;
}

/** Runs of one jurisdiction and frequency whose periods overlap `[start, end]`, other than `id`. */
async function overlappingRuns(
  input: WriteGuardInput,
  jurisdiction: string,
  frequency: string,
  start: string,
  end: string,
): Promise<EntityRecord[]> {
  const runs = await drainAll(
    input.store,
    input.tenantId,
    PAYROLL_ENTITY.run,
    [{ field: "jurisdiction", op: "eq", value: jurisdiction }],
    100_000,
    "the company's payroll runs",
  );
  return runs.filter((r) => {
    if (input.id !== null && String(r["id"]) === input.id) return false;
    if (str(r, "status") === "reversed") return false;
    if ((str(r, "pay_frequency") ?? "monthly") !== frequency) return false;
    const s = day(r, "period_start");
    const e = day(r, "period_end");
    return s !== null && e !== null && s <= end && start <= e;
  });
}

const RUN_EDITABLE_AFTER_DRAFT = new Set(["notes", "updated_at", "updated_by"]);

async function runGuard(input: WriteGuardInput): Promise<WriteGuardBlock | null> {
  const status = str(input.before, "status") ?? "draft";
  if (input.operation === "delete") {
    return status === "draft" || status === "calculated"
      ? null
      : refusal(
          409,
          "payroll_run_fixed",
          `a ${status} payroll run cannot be deleted; reverse a posted run instead`,
        );
  }
  if (input.operation === "update" && status !== "draft") {
    const changed = Object.keys(input.after).filter(
      (k) =>
        !RUN_EDITABLE_AFTER_DRAFT.has(k) &&
        JSON.stringify(input.after[k]) !== JSON.stringify(input.before?.[k]),
    );
    if (changed.length > 0) {
      return refusal(
        409,
        "payroll_run_fixed",
        `a ${status} payroll run is changed only by its transitions; reopen it to draft first`,
        {
          fields: changed,
        },
      );
    }
    return null;
  }
  if (input.operation === "transition") return runTransitionGuard(input);
  // create, or an update in draft: the period.
  const r = input.after;
  const jurisdiction = r["jurisdiction"];
  if (!isJurisdiction(jurisdiction)) return null;
  if (!PAYROLL_MODULES[jurisdiction].implemented) {
    return refusal(
      422,
      "payroll_jurisdiction_not_implemented",
      `${jurisdiction} payroll rules are not implemented`,
    );
  }
  const start = day(r, "period_start");
  const end = day(r, "period_end");
  const pay = day(r, "pay_date");
  if (start === null || end === null || pay === null) return null;
  if (end < start)
    return refusal(422, "payroll_period_invalid", "period_end is before period_start", {
      field: "period_end",
    });
  const frequency = str(r, "pay_frequency") ?? "monthly";
  // Serialised per jurisdiction and frequency (ADR-0617): without the lock, two concurrent creates
  // each read no overlapping run and both committed. The key is not the period, because overlap is
  // over arbitrary boundaries; a later writer waits, then reads what the earlier one committed.
  if (typeof input.store.lockKey !== "function") return LOCK_UNAVAILABLE;
  await input.store.lockKey(input.tenantId, `payroll_run:${jurisdiction}:${frequency}`);
  const clash = await overlappingRuns(input, jurisdiction, frequency, start, end);
  if (clash.length > 0) {
    return refusal(
      409,
      "payroll_run_exists",
      `a ${jurisdiction} ${frequency} payroll run already covers part of ${start} – ${end}; reverse it before running the period again`,
      { payrollRunId: String(clash[0]!["id"]) },
    );
  }
  return null;
}

/** Whether `actor` may approve what `maker` calculated: two distinct, recorded people. */
function fourEyesRefusal(
  maker: string | null,
  actor: string | null,
  noun: string,
): WriteGuardBlock | null {
  if (maker === null || actor === null) {
    return refusal(
      422,
      "payroll_four_eyes_unverifiable",
      `approving this ${noun} needs a person who did not calculate it, and the calculation or this approval names no person`,
    );
  }
  if (maker === actor) {
    return refusal(
      422,
      "payroll_four_eyes",
      `the person who calculated this ${noun} may not approve it; another person must`,
    );
  }
  return null;
}

async function runTransitionGuard(input: WriteGuardInput): Promise<WriteGuardBlock | null> {
  const to = str(input.after, "status");
  if (to !== "approved" || input.id === null) return null;
  const payslips = await drainAll(
    input.store,
    input.tenantId,
    PAYROLL_ENTITY.payslip,
    [{ field: "run_id", op: "eq", value: input.id }],
    PAYROLL_RUN_MAX_EMPLOYEES + 1,
    "the run's payslips",
  );
  const mine = payslips.filter((p) => str(p, "run_id") === input.id);
  if (mine.length === 0) {
    return refusal(
      409,
      "payroll_run_empty",
      "this run has no payslips: no active payroll profile of its jurisdiction and pay frequency was employed in the period",
    );
  }
  const refused = mine.filter((p) => str(p, "status") === "refused");
  if (refused.length > 0) {
    return refusal(
      409,
      "payroll_run_has_refused_payslips",
      `${refused.length.toString()} payslip(s) of this run could not be calculated; correct each employee's payroll profile or pay components and calculate again`,
      { refusedPayslipIds: refused.slice(0, 50).map((p) => String(p["id"])) },
    );
  }
  return fourEyesRefusal(
    str(input.before, "calculated_by"),
    str(input.after, "updated_by"),
    "payroll run",
  );
}

/** A settlement still standing for its profile: anything not reversed (ADR-0626). */
function settlementIsLive(r: EntityRecord): boolean {
  return str(r, "status") !== "reversed";
}

/**
 * A profile holds one settlement that is not reversed at a time (ADR-0626): two would award one
 * leaver's end of service twice. Decided under a lock on the profile, so two concurrent creates
 * queue and the second reads what the first committed, as the run guard does for a period.
 */
async function liveSettlementRefusal(input: WriteGuardInput): Promise<WriteGuardBlock | null> {
  const profileId = str(input.after, "profile_id");
  if (profileId === null) return null;
  if (input.operation === "update" && str(input.before, "profile_id") === profileId) return null;
  if (typeof input.store.lockKey !== "function") return LOCK_UNAVAILABLE;
  await input.store.lockKey(input.tenantId, `payroll_end_of_service:${profileId}`);
  const settlements = await drainAll(
    input.store,
    input.tenantId,
    PAYROLL_ENTITY.endOfService,
    [{ field: "profile_id", op: "eq", value: profileId }],
    1_000,
    "the profile's end of service settlements",
  );
  const other = settlements.find(
    (r) =>
      str(r, "profile_id") === profileId &&
      settlementIsLive(r) &&
      (input.id === null || String(r["id"]) !== input.id),
  );
  if (other === undefined) return null;
  return refusal(
    409,
    "payroll_end_of_service_exists",
    `this payroll profile already has a ${str(other, "status") ?? "draft"} end of service settlement; reverse it (or delete it while it is a draft) before settling again`,
    { endOfServiceId: String(other["id"]) },
  );
}

/**
 * How a paid award that is being reversed was recovered (ADR-0635): `receivable`, the leaver has not
 * paid it back and now owes it (Dr employee receivable); `repaid`, the money is already back in the
 * account it was paid from (Dr cash). Declared on the paid settlement by whoever asks for the
 * reversal, frozen once asked, and carried out by the second person who reverses it, so which
 * account the reversal debits is a decision two people made rather than a default.
 */
export const END_OF_SERVICE_REVERSAL_RECOVERIES = ["receivable", "repaid"] as const;
export type EndOfServiceReversalRecovery = (typeof END_OF_SERVICE_REVERSAL_RECOVERIES)[number];

function reversalRecoveryOf(r: EntityRecord | null): EndOfServiceReversalRecovery | null {
  const v = r?.["reversal_recovery"];
  return (END_OF_SERVICE_REVERSAL_RECOVERIES as readonly unknown[]).includes(v)
    ? (v as EndOfServiceReversalRecovery)
    : null;
}

/** What a paid settlement's update may touch: the recovery and the server's own stamps. */
const PAID_SETTLEMENT_EDITABLE = new Set(["reversal_recovery", "updated_at", "updated_by"]);

function changedKeys(input: WriteGuardInput): string[] {
  const before = input.before ?? {};
  return Object.keys(input.after).filter(
    (k) => JSON.stringify(input.after[k]) !== JSON.stringify(before[k]),
  );
}

const RECOVERY_UNSET_DETAIL =
  "say how the paid award is recovered before reversing it: set reversal_recovery to receivable (the leaver has not paid it back) or repaid (it is back in the account it was paid from) on the paid settlement, then ask for the reversal";

function recoveryUnset(): WriteGuardBlock {
  return refusal(422, "payroll_reversal_recovery_unset", RECOVERY_UNSET_DETAIL, {
    field: "reversal_recovery",
  });
}

async function endOfServiceGuard(input: WriteGuardInput): Promise<WriteGuardBlock | null> {
  const status = str(input.before, "status") ?? "draft";
  if (
    input.operation === "update" &&
    status === "paid" &&
    changedKeys(input).every((k) => PAID_SETTLEMENT_EDITABLE.has(k))
  ) {
    return null;
  }
  if ((input.operation === "update" || input.operation === "delete") && status !== "draft") {
    return refusal(
      409,
      "payroll_end_of_service_fixed",
      `a ${status} end of service settlement is changed only by its transitions; reopen a calculated one first`,
    );
  }
  if (input.operation === "create" || input.operation === "update") {
    const currency = input.after["currency"];
    if (typeof currency !== "string" || !CURRENCY.test(currency)) {
      return refusal(
        422,
        "payroll_currency_invalid",
        "currency is a three-letter ISO 4217 code in capitals",
        { field: "currency" },
      );
    }
  }
  if (input.operation === "create" || input.operation === "update") {
    const live = await liveSettlementRefusal(input);
    if (live !== null) return live;
  }
  if (input.operation === "transition" && str(input.after, "status") === "approved") {
    return fourEyesRefusal(
      str(input.before, "calculated_by"),
      str(input.after, "updated_by"),
      "end of service settlement",
    );
  }
  if (
    input.operation === "transition" &&
    status === "paid" &&
    str(input.after, "status") === "reversal_requested" &&
    reversalRecoveryOf(input.after) === null
  ) {
    return recoveryUnset();
  }
  if (
    input.operation === "transition" &&
    status === "reversal_requested" &&
    str(input.after, "status") === "reversed"
  ) {
    // A request made before the recovery was declared (an upgraded deployment's) is withdrawn,
    // declared and asked again rather than reversed to an account nobody chose.
    if (reversalRecoveryOf(input.after) === null) return recoveryUnset();
    return reversalFourEyesRefusal(
      str(input.before, "reversal_requested_by"),
      str(input.after, "updated_by"),
    );
  }
  return null;
}

/**
 * Reversing a paid award moves money the leaver was paid, so it takes two people as approving the
 * award did (ADR-0626): whoever asked for the reversal may not carry it out.
 */
function reversalFourEyesRefusal(
  requester: string | null,
  actor: string | null,
): WriteGuardBlock | null {
  if (requester === null || actor === null) {
    return refusal(
      422,
      "payroll_four_eyes_unverifiable",
      "reversing a paid end of service settlement needs a person who did not ask for the reversal, and the request or this reversal names no person",
    );
  }
  if (requester === actor) {
    return refusal(
      422,
      "payroll_four_eyes",
      "the person who asked to reverse this paid end of service settlement may not reverse it; another person must",
    );
  }
  return null;
}

// ---- end of service repayments (ADR-0645) ---------------------------------------------------------

/** The most repayments one settlement's outstanding balance is summed over; more is refused, not summed in part. */
export const END_OF_SERVICE_REPAYMENT_CEILING = 1_000;

/**
 * The key every posting or reversal of one settlement's repayments takes, so they decide in turn.
 * Exported so ADR-0655's backfill stamps a settlement's outstanding balance under the same key.
 */
export function endOfServiceRepaymentLockKey(settlementId: string): string {
  return `payroll_end_of_service_repayment:${settlementId}`;
}

/**
 * Whether a settlement is one a repayment can be recorded against: reversed after it was paid, with
 * the award recorded as owed back by the leaver (`reversal_recovery: receivable`, ADR-0635). Null
 * when it is; the refusal otherwise.
 */
function receivableSettlementRefusal(settlement: EntityRecord | null): WriteGuardBlock | null {
  if (settlement === null) {
    return refusal(
      422,
      "payroll_repayment_settlement_missing",
      "the repayment names no end of service settlement",
      { field: "settlement_id" },
    );
  }
  if (
    str(settlement, "status") !== "reversed" ||
    reversalRecoveryOf(settlement) !== "receivable" ||
    str(settlement, "payment_reversal_entry_id") === null
  ) {
    return refusal(
      409,
      "payroll_repayment_not_receivable",
      "a repayment is recorded only against a paid end of service settlement that was reversed with reversal_recovery receivable, the award then being owed back by the leaver; this settlement is not one",
      { settlementId: String(settlement["id"]) },
    );
  }
  return null;
}

/**
 * What the leaver still owes on a receivable settlement, in ledger units: the award, less every
 * posted repayment except `excluding` (the repayment being decided, whose own status may already
 * read posted inside this write). Read in full or refused, never summed over part of the list.
 */
async function receivableOutstanding(
  store: EntityStore,
  tenantId: string,
  settlement: EntityRecord,
  excluding: string | null,
): Promise<bigint> {
  const award = ledgerUnits(settlement["amount"]);
  if (award === null) {
    throw new PostingRefused(
      409,
      "payroll_end_of_service_not_calculated",
      "this settlement carries no award amount to measure a repayment against",
    );
  }
  const settlementId = String(settlement["id"]);
  const settlementCurrency = str(settlement, "currency") ?? "";
  const repayments = await drainAll(
    store,
    tenantId,
    PAYROLL_ENTITY.repayment,
    [{ field: "settlement_id", op: "eq", value: settlementId }],
    END_OF_SERVICE_REPAYMENT_CEILING,
    "the settlement's repayments",
  );
  let repaid = 0n;
  for (const r of repayments) {
    if (str(r, "settlement_id") !== settlementId || str(r, "status") !== "posted") continue;
    if (excluding !== null && String(r["id"]) === excluding) continue;
    const cleared = repaymentSettlementUnits(r, settlementCurrency);
    // Counted in full or refused: a posted repayment counted as nothing would let the next one repay
    // more than is owed. It used to be counted as nothing (`?? 0n`).
    if (cleared === null) {
      throw new PostingRefused(
        409,
        "payroll_repayment_receivable_unreadable",
        `posted repayment ${String(r["id"])} carries no readable amount of the award it repaid in ${settlementCurrency}, or one that disagrees with its settlement_amount; ${RECEIVABLE_UNREADABLE_HINT}`,
      );
    }
    repaid += cleared;
  }
  return award - repaid;
}

/**
 * What a posted repayment repaid of the award, in the settlement's currency (ADR-0661), in ledger
 * units; `null` when that cannot be read. A repayment in the settlement's own currency repaid its
 * amount, and if it carries the `settlement_amount` stamp the two must agree. A repayment in another
 * currency repaid only what its posting stamped, converted at the repayment day's rates: it carries
 * no other figure in the settlement's currency, so without the stamp it is unreadable rather than
 * guessed. Repayments posted before ADR-0661 carry no stamp and were all in the settlement's currency.
 */
export function repaymentSettlementUnits(
  repayment: EntityRecord,
  settlementCurrency: string,
): bigint | null {
  const stampedRaw = repayment["settlement_amount"];
  const stamped =
    stampedRaw === undefined || stampedRaw === null ? undefined : ledgerUnits(stampedRaw);
  if (stamped === null || (stamped !== undefined && stamped <= 0n)) return null;
  if (str(repayment, "currency") === settlementCurrency) {
    const amount = ledgerUnits(repayment["amount"]);
    if (amount === null || amount <= 0n) return null;
    if (stamped !== undefined && stamped !== amount) return null;
    return amount;
  }
  return stamped ?? null;
}

/**
 * A repayment made in one currency, as an amount of another (ADR-0661): `units` at the cash
 * currency's rate into the functional currency, divided by the settlement currency's rate into it,
 * rounded half away from zero to a whole `quantum` — the settlement currency's minor unit, in ledger
 * units. Exact: both rates are decimals and the arithmetic is on integers. Pure.
 */
export function crossCurrencyRepaymentUnits(input: {
  readonly units: bigint;
  readonly cashRate: ExactDecimal;
  readonly settlementRate: ExactDecimal;
  readonly quantum: bigint;
}): bigint {
  const { units, cashRate, settlementRate, quantum } = input;
  if (units <= 0n || cashRate.negative || settlementRate.negative || settlementRate.units === 0n) {
    throw new RangeError("a cross-currency repayment needs a positive amount and positive rates");
  }
  const numerator = units * cashRate.units * 10n ** BigInt(settlementRate.scale);
  const divisor = 10n ** BigInt(cashRate.scale) * settlementRate.units * quantum;
  const q = numerator / divisor;
  return ((numerator % divisor) * 2n >= divisor ? q + 1n : q) * quantum;
}

/** Why a settlement's outstanding receivable cannot be filled in (ADR-0655's backfill). */
export const RECEIVABLE_BACKFILL_REFUSALS = [
  "not_receivable",
  "award_unreadable",
  "repayment_unreadable",
  "repayment_currency_mismatch",
  "repaid_exceeds_award",
  "receivable_entry_unreadable",
  "stamp_disagrees",
] as const;
export type ReceivableBackfillRefusal = (typeof RECEIVABLE_BACKFILL_REFUSALS)[number];

/** The backfill's answer for one settlement. */
export type ReceivableOutstandingDerivation =
  | {
      readonly kind: "derived";
      readonly award: bigint;
      readonly repaid: bigint;
      readonly outstanding: bigint;
      readonly postedRepayments: number;
    }
  | {
      readonly kind: "refused";
      readonly reason: ReceivableBackfillRefusal;
      readonly detail: string;
    };

/**
 * What a reversed settlement owed back by the leaver still owes (ADR-0655): the award, read as the
 * reversal stamped it (`paidAmount`), less every posted repayment of it. Pure. Nothing is guessed: a
 * settlement that is not a receivable, an award that does not read, a posted repayment whose amount
 * does not read or is in another currency, and repayments that add up to more than the award are
 * each refused by name rather than filled in. The repayments are this settlement's, in any status;
 * only posted ones count, as `receivableOutstanding` counts them.
 */
export function deriveReceivableOutstanding(
  settlement: EntityRecord,
  repayments: readonly EntityRecord[],
): ReceivableOutstandingDerivation {
  const refused = (
    reason: ReceivableBackfillRefusal,
    detail: string,
  ): ReceivableOutstandingDerivation => ({ kind: "refused", reason, detail });
  if (receivableSettlementRefusal(settlement) !== null) {
    return refused(
      "not_receivable",
      "the settlement is not one reversed after it was paid with reversal_recovery receivable",
    );
  }
  let award: { currency: string; units: bigint };
  try {
    award = paidAmount(settlement);
  } catch (err) {
    return refused(
      "award_unreadable",
      err instanceof PostingRefused ? err.error : "the award could not be read",
    );
  }
  const settlementId = String(settlement["id"]);
  let repaid = 0n;
  let posted = 0;
  for (const r of repayments) {
    if (str(r, "settlement_id") !== settlementId || str(r, "status") !== "posted") continue;
    const units = repaymentSettlementUnits(r, award.currency);
    if (units === null) {
      // A repayment in another currency repaid what its posting stamped (ADR-0661); without the
      // stamp nothing says how much of the award it repaid.
      return str(r, "currency") === award.currency
        ? refused(
            "repayment_unreadable",
            `posted repayment ${String(r["id"])} carries no readable positive amount, or one that disagrees with its settlement_amount`,
          )
        : refused(
            "repayment_currency_mismatch",
            `posted repayment ${String(r["id"])} is in ${str(r, "currency") ?? "no currency"}, the award in ${award.currency}, and it carries no readable settlement_amount saying what it repaid in ${award.currency}`,
          );
    }
    repaid += units;
    posted += 1;
  }
  if (repaid > award.units) {
    return refused(
      "repaid_exceeds_award",
      `posted repayments of ${renderLedgerUnits(repaid)} exceed the award of ${renderLedgerUnits(award.units)}`,
    );
  }
  return {
    kind: "derived",
    award: award.units,
    repaid,
    outstanding: award.units - repaid,
    postedRepayments: posted,
  };
}

const REPAYMENT_FIXED: WriteGuardBlock = {
  status: 409,
  error: "payroll_repayment_fixed",
  detail:
    "a posted or reversed repayment changes only by its transitions: reverse a posted one to correct it",
};

async function repaymentGuard(input: WriteGuardInput): Promise<WriteGuardBlock | null> {
  const status = str(input.before, "status") ?? "draft";
  if ((input.operation === "update" || input.operation === "delete") && status !== "draft") {
    return REPAYMENT_FIXED;
  }
  if (input.operation === "delete") return null;
  const posting = input.operation === "transition" && str(input.after, "status") === "posted";
  const reversing = input.operation === "transition" && str(input.after, "status") === "reversed";
  if (input.operation === "transition" && !posting && !reversing) return null;
  const settlementId = str(input.after, "settlement_id");
  if (settlementId === null) {
    return refusal(
      422,
      "payroll_repayment_settlement_missing",
      "the repayment names no end of service settlement",
      {
        field: "settlement_id",
      },
    );
  }
  if (posting || reversing) {
    // Two repayments of one settlement decide against the same outstanding balance in turn: the
    // second reads what the first committed, so together they never repay more than was owed.
    if (typeof input.store.lockKey !== "function") return LOCK_UNAVAILABLE;
    await input.store.lockKey(input.tenantId, endOfServiceRepaymentLockKey(settlementId));
  }
  if (reversing) {
    return fourEyes(
      str(input.before, "posted_by"),
      str(input.after, "updated_by"),
      "posted",
      "reverse",
    );
  }
  const currency = input.after["currency"];
  if (typeof currency !== "string" || !CURRENCY.test(currency)) {
    return refusal(
      422,
      "payroll_currency_invalid",
      "currency is a three-letter ISO 4217 code in capitals",
      {
        field: "currency",
      },
    );
  }
  const units = ledgerUnits(input.after["amount"]);
  if (units === null || units <= 0n || units % quantumOfCurrency(currency) !== 0n) {
    return refusal(
      422,
      "payroll_repayment_amount_invalid",
      `amount is a positive whole number of ${currency}'s smallest unit`,
      { field: "amount" },
    );
  }
  const settlement = await input.store.get(
    input.tenantId,
    PAYROLL_ENTITY.endOfService,
    settlementId,
  );
  const notReceivable = receivableSettlementRefusal(settlement);
  if (notReceivable !== null) return notReceivable;
  const settlementCurrency = str(settlement, "currency");
  if (settlementCurrency === null) {
    return refusal(
      422,
      "payroll_currency_mismatch",
      "the settlement carries no currency, so nothing says what this repayment repays",
      { field: "currency" },
    );
  }
  if (settlementCurrency !== currency) {
    // A repayment in another currency (ADR-0661) repays what its amount is worth in the settlement's
    // currency at the repayment day's rates, and only posting converts it: a rate recorded between
    // recording and posting would make a check here answer for a different figure. Posting converts,
    // checks it against what is owed under the lock taken above, and refuses by name.
    return posting
      ? fourEyes(
          str(input.before, "created_by"),
          str(input.after, "updated_by"),
          "recorded",
          "post",
        )
      : null;
  }
  // At recording this is a courtesy; at posting, under the lock, it is the rule. Drafts owe nothing.
  const outstanding = await receivableOutstanding(
    input.store,
    input.tenantId,
    settlement!,
    input.id,
  );
  if (units > outstanding) {
    return refusal(
      409,
      "payroll_repayment_exceeds_outstanding",
      `the leaver owes ${renderLedgerUnits(outstanding)} ${currency} on this settlement, less than this repayment of ${renderLedgerUnits(units)}; record what was actually repaid`,
      { outstanding: renderLedgerUnits(outstanding), currency },
    );
  }
  if (posting) {
    return fourEyes(
      str(input.before, "created_by"),
      str(input.after, "updated_by"),
      "recorded",
      "post",
    );
  }
  return null;
}

/** A repayment is posted by somebody other than whoever recorded it, and reversed by somebody other than whoever posted it. */
function fourEyes(
  maker: string | null,
  actor: string | null,
  made: "recorded" | "posted",
  act: "post" | "reverse",
): WriteGuardBlock | null {
  if (maker === null || actor === null) {
    return refusal(
      422,
      "payroll_four_eyes_unverifiable",
      `to ${act} this repayment needs a person who has not ${made} it, and the record or this request names no person`,
    );
  }
  if (maker === actor) {
    return refusal(
      422,
      "payroll_four_eyes",
      `the person who ${made} this repayment may not ${act} it; another person must`,
    );
  }
  return null;
}

const PAYSLIP_READ_ONLY: WriteGuardBlock = {
  status: 409,
  error: "payroll_payslip_read_only",
  detail:
    "payslips and their lines are written by calculating the payroll run; recalculate the run to change them",
};

export function payrollGuards(options: PayrollGuardOptions = {}): readonly WriteGuard[] {
  return [
    async (input) => {
      switch (input.entity) {
        case PAYROLL_ENTITY.profile:
          return profileGuard(input, options);
        case PAYROLL_ENTITY.component:
          return componentGuard(input);
        case PAYROLL_ENTITY.employeeComponent:
          return employeeComponentGuard(input);
        case PAYROLL_ENTITY.run:
          return runGuard(input);
        case PAYROLL_ENTITY.payslip:
        case PAYROLL_ENTITY.line:
          return PAYSLIP_READ_ONLY;
        case PAYROLL_ENTITY.endOfService:
          return endOfServiceGuard(input);
        case PAYROLL_ENTITY.repayment:
          return repaymentGuard(input);
        case PAYROLL_ENTITY.employee:
          return employeeEmailGuard(input, options);
        default:
          return null;
      }
    },
  ];
}

// ---- calculation ------------------------------------------------------------------------------

/** A named refusal a payslip stores: a module's own code, or one this calculation adds. */
interface PayslipRefusal {
  readonly code: string;
  readonly detail: string;
}

function refused(code: string, detail: string): PayslipRefusal {
  return { code, detail };
}

function employeeFactsOf(
  profile: EntityRecord,
  jurisdiction: PayrollJurisdiction,
): PayrollEmployeeFacts | PayslipRefusal {
  const hire = day(profile, "hire_date");
  const nationality = str(profile, "nationality");
  const facts = asObject(profile["jurisdiction_facts"]);
  if (hire === null || nationality === null || facts === null) {
    return refused(
      "facts_invalid",
      "the payroll profile is missing its hire date, nationality or jurisdiction facts",
    );
  }
  return {
    employeeId: String(profile["employee_id"] ?? profile["id"]),
    jurisdiction,
    nationality,
    birthDate: day(profile, "birth_date"),
    hireDate: hire,
    terminationDate: day(profile, "termination_date"),
    jurisdictionFacts: facts,
  };
}

function isRefusal(v: unknown): v is PayslipRefusal {
  return (
    typeof v === "object" && v !== null && "code" in v && "detail" in v && !("jurisdiction" in v)
  );
}

function componentInPeriod(c: EntityRecord, start: string, end: string): boolean {
  const from = day(c, "effective_from");
  const to = day(c, "effective_to");
  return from !== null && from <= end && (to === null || to >= start);
}

async function lineInputsFor(
  input: WriteEffectInput,
  profileId: string,
  start: string,
  end: string,
  currency: string,
  components: ReadonlyMap<string, EntityRecord>,
  readsDirectorship: boolean,
): Promise<PayLineInput[] | PayslipRefusal> {
  const rows = await drainAll(
    input.store,
    input.tenantId,
    PAYROLL_ENTITY.employeeComponent,
    [{ field: "profile_id", op: "eq", value: profileId }],
    PER_EMPLOYEE_CEILING,
    "one employee's pay components",
  );
  const lines: PayLineInput[] = [];
  for (const row of rows) {
    if (str(row, "profile_id") !== profileId || !componentInPeriod(row, start, end)) continue;
    const component = components.get(str(row, "component_id") ?? "");
    if (component === undefined)
      return refused(
        "facts_invalid",
        "a pay component of this employee names a component that does not exist",
      );
    if (str(component, "status") === "inactive") continue;
    const rowCurrency = str(row, "currency");
    if (rowCurrency !== currency) {
      return refused(
        "currency_mismatch",
        `a pay component of this employee is in ${rowCurrency ?? "no currency"}, and this payroll is paid in ${currency}`,
      );
    }
    const amount = minorUnitsOf(row["amount"], currency);
    if (amount === null || amount < 0) {
      return refused(
        "facts_invalid",
        `a pay component amount is not a whole number of ${currency}'s smallest unit`,
      );
    }
    const code = str(component, "code") ?? "";
    if (!COMPONENT_CODE.test(code))
      return refused("facts_invalid", "a pay component's code is not a valid payslip line code");
    // The directorship the line is for (ADR-0655). Read only where the module reads it: elsewhere a
    // line naming one would be calculated as though it named nothing, so it is refused instead.
    const directorship = lineDirectorshipOf(row["directorship"]);
    if (directorship === "unreadable") {
      return refused(
        "facts_invalid",
        `a pay component's directorship is not a whole number from 1 to ${PAY_LINE_DIRECTORSHIP_MAX.toString()}`,
      );
    }
    if (directorship !== null && !readsDirectorship) {
      return refused(
        "facts_invalid",
        "a pay component names a directorship, and this payroll country's rules read no directorships; clear it",
      );
    }
    lines.push({
      code,
      label: (str(component, "label") ?? code).slice(0, 200),
      kind: str(component, "kind") === "deduction" ? "deduction" : "earning",
      amountMinor: amount,
      taxable: bool(component, "taxable"),
      insurable: bool(component, "insurable"),
      pensionable: bool(component, "pensionable"),
      basic: bool(component, "basic"),
      ...(directorship === null ? {} : { directorship }),
    });
  }
  return lines;
}

/** A stored directorship position: null when absent, the position when it is one, else unreadable. */
function lineDirectorshipOf(value: unknown): number | null | "unreadable" {
  if (value === undefined || value === null) return null;
  const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= PAY_LINE_DIRECTORSHIP_MAX
    ? n
    : "unreadable";
}

/**
 * The year to date this payslip starts from: the figures the employee's latest posted payslip of the
 * same tax year carried, else the opening figures on the profile for that tax year, else none. A
 * payslip of an earlier period of the tax year that is calculated and not yet posted is a refusal:
 * this period's cumulative tax would be computed without it.
 *
 * For a module whose figures run per employment (GB, ADR-0625), a payslip for a period that ended
 * before the profile's current hire date belongs to an earlier employment — the employee left and
 * was re-hired in the same tax year. Its figures are not carried into this one: they are handed to
 * the module as the earlier employment, and the profile's single-form opening figures (which were
 * the first employment's) are not read.
 *
 * Opening figures per employment (ADR-0634) are read by hire date: the entry for the current hire
 * date opens this employment (with the payroll ID it was last reported under, as its previous
 * payment), and when no payslip of an earlier employment is posted here, the latest entry before it
 * is the earlier employment. The previous payment of this employment is the payslip the figures came
 * from, read through the module's {@link JurisdictionModule.payrollIdOf}.
 */
interface StartingYearToDate {
  readonly yearToDate: YearToDate;
  readonly earlierEmployment: EarlierEmployment | null;
  readonly previousPayment: PreviousPayment | null;
  /** Warnings about how the figures were read, added to the payslip's own (ADR-0644). */
  readonly notes: readonly string[];
}

async function yearToDateFor(
  input: WriteEffectInput,
  profile: EntityRecord,
  runId: string,
  taxYear: string,
  start: string,
  module: Pick<JurisdictionModule, "yearToDatePerEmployment" | "payrollIdOf">,
): Promise<StartingYearToDate | PayslipRefusal> {
  const perEmployment = module.yearToDatePerEmployment === true;
  const payrollIdOf = (p: EntityRecord): string | null | undefined =>
    module.payrollIdOf?.(asObject(p["filing_facts"]));
  const profileId = String(profile["id"]);
  const earlier = (
    await drainAll(
      input.store,
      input.tenantId,
      PAYROLL_ENTITY.payslip,
      [
        { field: "profile_id", op: "eq", value: profileId },
        { field: "tax_year", op: "eq", value: taxYear },
      ],
      PER_EMPLOYEE_CEILING,
      "one employee's payslips in a tax year",
    )
  ).filter(
    (p) =>
      str(p, "profile_id") === profileId &&
      str(p, "run_id") !== runId &&
      (day(p, "period_end") ?? "9999") < start,
  );
  if (earlier.some((p) => str(p, "status") === "calculated")) {
    return refused(
      "previous_period_not_posted",
      "an earlier payslip of this employee in the same tax year is calculated and not posted; post or reverse that run first",
    );
  }
  const posted = earlier
    .filter((p) => str(p, "status") === "posted" || str(p, "status") === "paid")
    .sort((a, b) => (day(b, "period_end") ?? "").localeCompare(day(a, "period_end") ?? ""));
  const hire = day(profile, "hire_date");
  const split = perEmployment && hire !== null;
  const ofEarlierEmployment = (p: EntityRecord): boolean =>
    split && (day(p, "period_end") ?? "9999") < hire;
  const readYtd = (p: EntityRecord): YearToDate | PayslipRefusal => {
    const parsed = YearToDateSchema.safeParse(p["year_to_date"]);
    if (!parsed.success || parsed.data.taxYear !== taxYear) {
      return refused(
        "facts_invalid",
        "the employee's previous payslip of this tax year carries no year-to-date figures this calculation can read",
      );
    }
    return parsed.data;
  };
  // Opening figures per employment, for this tax year (ADR-0634).
  const perEmploymentOpening = OpeningYearToDatePerEmploymentSchema.safeParse(
    profile["opening_year_to_date"],
  );
  const openings =
    perEmployment && perEmploymentOpening.success && perEmploymentOpening.data.taxYear === taxYear
      ? perEmploymentOpening.data.employments
      : [];
  const previousEmployment = posted.find(ofEarlierEmployment);
  const singleOpening = YearToDateSchema.safeParse(profile["opening_year_to_date"]);
  const notes: string[] =
    previousEmployment !== undefined &&
    singleOpening.success &&
    singleOpening.data.taxYear === taxYear
      ? [SINGLE_FORM_OPENING_NOT_READ_WARNING]
      : [];
  let earlierEmployment: EarlierEmployment | null = null;
  if (previousEmployment !== undefined) {
    const ytd = readYtd(previousEmployment);
    if (isRefusal(ytd)) return ytd;
    const id = payrollIdOf(previousEmployment);
    earlierEmployment = {
      yearToDate: ytd,
      filingFacts: asObject(previousEmployment["filing_facts"]),
      ...(id !== undefined ? { payrollId: id } : {}),
    };
  } else if (hire !== null) {
    // No payslip of an earlier employment here: the latest opening entry before this employment.
    const earlierOpening = openings
      .filter((e) => e.hireDate < hire)
      .sort((a, b) => b.hireDate.localeCompare(a.hireDate))[0];
    if (earlierOpening !== undefined) {
      earlierEmployment = {
        yearToDate: { taxYear, figures: earlierOpening.figures },
        filingFacts: null,
        payrollId: earlierOpening.payrollId ?? null,
      };
    }
  }
  const latest = posted.find((p) => !ofEarlierEmployment(p));
  if (latest !== undefined) {
    const ytd = readYtd(latest);
    if (isRefusal(ytd)) return ytd;
    const id = payrollIdOf(latest);
    return {
      yearToDate: ytd,
      earlierEmployment,
      previousPayment: id === undefined ? null : { payrollId: id },
      notes,
    };
  }
  const ownOpening = hire === null ? undefined : openings.find((e) => e.hireDate === hire);
  if (ownOpening !== undefined) {
    return {
      yearToDate: { taxYear, figures: ownOpening.figures },
      earlierEmployment,
      previousPayment:
        ownOpening.payrollId === undefined ? null : { payrollId: ownOpening.payrollId },
      notes,
    };
  }
  if (earlierEmployment === null && singleOpening.success && singleOpening.data.taxYear === taxYear)
    return { yearToDate: singleOpening.data, earlierEmployment, previousPayment: null, notes };
  return { yearToDate: { taxYear, figures: {} }, earlierEmployment, previousPayment: null, notes };
}

function ruleSetVerified(module: JurisdictionModule, ruleSetId: string | null): boolean | null {
  if (ruleSetId === null) return null;
  return module.ruleSets.find((r) => r.id === ruleSetId)?.verified ?? null;
}

function ruleSetIdFor(module: JurisdictionModule, date: string): string | null {
  return (
    module.ruleSets.find(
      (r) => r.effectiveFrom <= date && (r.effectiveTo === null || date <= r.effectiveTo),
    )?.id ?? null
  );
}

async function clearRunPayslips(input: WriteEffectInput, runId: string): Promise<void> {
  const payslips = await drainAll(
    input.store,
    input.tenantId,
    PAYROLL_ENTITY.payslip,
    [{ field: "run_id", op: "eq", value: runId }],
    PAYROLL_RUN_MAX_EMPLOYEES + 1,
    "the run's payslips",
  );
  for (const p of payslips) {
    if (str(p, "run_id") !== runId) continue;
    const id = String(p["id"]);
    const lines = await drainAll(
      input.store,
      input.tenantId,
      PAYROLL_ENTITY.line,
      [{ field: "payslip_id", op: "eq", value: id }],
      PER_EMPLOYEE_CEILING,
      "a payslip's lines",
    );
    for (const l of lines)
      if (str(l, "payslip_id") === id)
        await input.store.remove(input.tenantId, PAYROLL_ENTITY.line, String(l["id"]));
    await input.store.remove(input.tenantId, PAYROLL_ENTITY.payslip, id);
  }
}

async function calculateRun(input: WriteEffectInput, config: PayrollConfig): Promise<void> {
  const runId = input.id!;
  const run = input.after;
  const jurisdiction = run["jurisdiction"];
  if (!isJurisdiction(jurisdiction))
    throw new PostingRefused(
      422,
      "payroll_jurisdiction_invalid",
      "the run names no payroll jurisdiction",
    );
  const module = PAYROLL_MODULES[jurisdiction];
  if (!module.implemented) {
    throw new PostingRefused(
      422,
      "payroll_jurisdiction_not_implemented",
      `${jurisdiction} payroll rules are not implemented`,
    );
  }
  const frequency = (str(run, "pay_frequency") ?? "monthly") as PayFrequency;
  const start = day(run, "period_start");
  const end = day(run, "period_end");
  const payDate = day(run, "pay_date");
  if (start === null || end === null || payDate === null) {
    throw new PostingRefused(
      422,
      "payroll_period_invalid",
      "a payroll run needs its period start, period end and pay date",
    );
  }
  const { taxYear, periodNumber } = payrollPeriodFor(jurisdiction, frequency, start, payDate);
  const currency = module.currency;
  const now = nowIso(config);
  const actor = str(run, "updated_by");

  await clearRunPayslips(input, runId);

  const profiles = (
    await drainAll(
      input.store,
      input.tenantId,
      PAYROLL_ENTITY.profile,
      [{ field: "jurisdiction", op: "eq", value: jurisdiction }],
      config.maxEmployees ?? PAYROLL_RUN_MAX_EMPLOYEES,
      "the company's payroll profiles in this jurisdiction",
    )
  ).filter((p) => {
    if (str(p, "jurisdiction") !== jurisdiction || str(p, "status") === "inactive") return false;
    if ((str(p, "pay_frequency") ?? "monthly") !== frequency) return false;
    const hire = day(p, "hire_date");
    const leave = day(p, "termination_date");
    return hire !== null && hire <= end && (leave === null || leave >= start);
  });

  const components = new Map<string, EntityRecord>();
  for (const c of await drainAll(
    input.store,
    input.tenantId,
    PAYROLL_ENTITY.component,
    [],
    COMPONENT_CEILING,
    "the company's pay components",
  )) {
    components.set(String(c["id"]), c);
  }

  let gross = 0n;
  let deductions = 0n;
  let net = 0n;
  let employerCost = 0n;
  let refusedCount = 0;
  const auditStamp = actor === null ? {} : { created_by: actor, updated_by: actor };
  const period = { frequency, periodStart: start, periodEnd: end, payDate, taxYear, periodNumber };

  for (const profile of profiles) {
    const profileId = String(profile["id"]);
    const employeeId = str(profile, "employee_id") ?? "";
    let outcome: PayrollCalculationResult | PayslipRefusal;
    let notes: readonly string[] = [];
    const facts = employeeFactsOf(profile, jurisdiction);
    if (isRefusal(facts)) {
      outcome = facts;
    } else {
      const lines = await lineInputsFor(
        input,
        profileId,
        start,
        end,
        currency,
        components,
        module.readsLineDirectorship === true,
      );
      const ytd = isRefusal(lines)
        ? lines
        : await yearToDateFor(input, profile, runId, taxYear, start, module);
      if (isRefusal(lines)) outcome = lines;
      else if (isRefusal(ytd)) outcome = ytd;
      else {
        notes = ytd.notes;
        try {
          outcome = module.calculate({
            employee: facts,
            period,
            currency,
            lines,
            yearToDate: ytd.yearToDate,
            ...(ytd.earlierEmployment !== null ? { earlierEmployment: ytd.earlierEmployment } : {}),
            ...(ytd.previousPayment !== null ? { previousPayment: ytd.previousPayment } : {}),
          });
        } catch (e) {
          if (!(e instanceof PayrollRefusal)) throw e;
          outcome = refused(e.code, e.message.slice(0, 2_000));
        }
      }
    }
    const base = {
      run_id: runId,
      profile_id: profileId,
      employee_id: employeeId,
      currency,
      tax_year: taxYear,
      period_start: start,
      period_end: end,
      pay_date: payDate,
      created_at: now,
      updated_at: now,
      ...auditStamp,
    };
    if (isRefusal(outcome)) {
      refusedCount += 1;
      const ruleSetId = ruleSetIdFor(module, payDate);
      await input.store.create(input.tenantId, PAYROLL_ENTITY.payslip, {
        ...base,
        status: "refused",
        refusal_code: outcome.code.slice(0, 64),
        refusal_detail: outcome.detail,
        ...(ruleSetId !== null
          ? { rule_set_id: ruleSetId, rule_set_verified: ruleSetVerified(module, ruleSetId) }
          : {}),
      });
      continue;
    }
    const result = outcome;
    const deductionMinor = result.grossMinor - result.netMinor;
    const slip = await input.store.create(input.tenantId, PAYROLL_ENTITY.payslip, {
      ...base,
      status: "calculated",
      rule_set_id: result.ruleSetId,
      rule_set_verified: ruleSetVerified(module, result.ruleSetId) ?? false,
      gross: renderMinor(result.grossMinor, currency),
      deductions_total: renderMinor(deductionMinor, currency),
      net: renderMinor(result.netMinor, currency),
      employer_cost: renderMinor(result.employerCostMinor, currency),
      year_to_date: result.yearToDate,
      warnings: [...result.warnings, ...notes],
      // What a statutory filing reads, as it was at this calculation (ADR-0625).
      ...(result.filingFacts !== undefined ? { filing_facts: result.filingFacts } : {}),
    });
    const enteredBasic = new Map<string, boolean>();
    for (const l of result.lines)
      if (!l.statutory) enteredBasic.set(l.code, enteredBasic.get(l.code) ?? false);
    let lineNumber = 0;
    for (const l of result.lines) {
      lineNumber += 1;
      await input.store.create(input.tenantId, PAYROLL_ENTITY.line, {
        payslip_id: String(slip["id"]),
        line_number: lineNumber,
        code: l.code,
        label: l.label.slice(0, 200),
        kind: l.kind,
        amount: renderMinor(l.amountMinor, currency),
        currency,
        statutory: l.statutory,
        basic: basicOf(l, facts as PayrollEmployeeFacts, components),
        ...(l.liability !== null ? { liability: l.liability } : {}),
        ...(l.treatment !== undefined && l.treatment !== null
          ? { taxable: l.treatment.taxable, insurable: l.treatment.insurable }
          : {}),
        basis: l.basis,
        created_at: now,
        updated_at: now,
        ...auditStamp,
      });
    }
    gross += BigInt(result.grossMinor);
    deductions += BigInt(deductionMinor);
    net += BigInt(result.netMinor);
    employerCost += BigInt(result.employerCostMinor);
  }

  const q = quantumOfCurrency(currency);
  await input.store.update(input.tenantId, PAYROLL_ENTITY.run, runId, {
    tax_year: taxYear,
    period_number: periodNumber,
    currency,
    payslip_count: profiles.length,
    refused_count: refusedCount,
    gross_total: renderLedgerUnits(gross * q),
    deductions_total: renderLedgerUnits(deductions * q),
    net_total: renderLedgerUnits(net * q),
    employer_cost_total: renderLedgerUnits(employerCost * q),
    calculated_by: actor,
    calculated_at: now,
    approved_by: null,
    approved_at: null,
    updated_at: now,
  });
}

/** Whether an entered line is part of basic wage: read from its component, by code. */
function basicOf(
  line: CalculatedPayLine,
  _facts: PayrollEmployeeFacts,
  components: ReadonlyMap<string, EntityRecord>,
): boolean {
  if (line.statutory || line.kind !== "earning") return false;
  for (const c of components.values()) if (str(c, "code") === line.code) return bool(c, "basic");
  return false;
}

// ---- posting ----------------------------------------------------------------------------------

interface SignedLine {
  readonly account: string;
  readonly description: string;
  /** Positive on the line's natural side (debit for an expense, credit for a liability). */
  readonly units: bigint;
  readonly natural: "debit" | "credit";
}

const LIABILITY_DESCRIPTIONS: Readonly<Record<PayrollLiability, string>> = {
  income_tax: "Payroll — income tax withheld",
  social_insurance_employee: "Payroll — social insurance, employee share",
  social_insurance_employer: "Payroll — social insurance, employer share",
  pension_employee: "Payroll — pension, employee contribution",
  pension_employer: "Payroll — pension, employer contribution",
  student_loan: "Payroll — student loan deductions",
  other_statutory: "Payroll — other statutory deductions",
  other_deduction: "Payroll — other deductions",
  end_of_service: "Payroll — end of service",
};

async function accountFor(
  input: WriteEffectInput,
  codes: PayrollAccountCodes,
  setting: string,
): Promise<string> {
  const code = codes[setting];
  if (code === undefined || code.trim().length === 0) {
    throw new PostingRefused(
      422,
      "payroll_account_unset",
      `set finance.${setting} to the ledger account this payroll posting uses`,
      {
        setting: `finance.${setting}`,
      },
    );
  }
  const id = await resolveAccountId(input, LEDGER, code);
  if (id === null) {
    throw new PostingRefused(
      422,
      "payroll_account_unresolved",
      `finance.${setting} is ${code}, and no ledger account has that code`,
      {
        setting: `finance.${setting}`,
      },
    );
  }
  return id;
}

async function runPayslips(input: WriteEffectInput, runId: string): Promise<EntityRecord[]> {
  return (
    await drainAll(
      input.store,
      input.tenantId,
      PAYROLL_ENTITY.payslip,
      [{ field: "run_id", op: "eq", value: runId }],
      PAYROLL_RUN_MAX_EMPLOYEES + 1,
      "the run's payslips",
    )
  ).filter((p) => str(p, "run_id") === runId);
}

async function postSignedEntry(
  input: WriteEffectInput,
  config: PayrollConfig,
  header: { number: string; memo: string; date: string; currency: string },
  lines: readonly SignedLine[],
  actor: string | null,
): Promise<string> {
  const planned = lines
    .filter((l) => l.units !== 0n)
    .map((l) => {
      const debitSide = (l.natural === "debit") === l.units > 0n;
      const a = l.units < 0n ? -l.units : l.units;
      return {
        account: l.account,
        description: l.description,
        debit: debitSide ? a : 0n,
        credit: debitSide ? 0n : a,
      };
    });
  let balance = 0n;
  for (const l of planned) balance += l.debit - l.credit;
  if (balance !== 0n) throw new Error(`payroll posting ${header.number} does not balance`);
  if (planned.length === 0) {
    throw new PostingRefused(
      409,
      "payroll_nothing_to_post",
      "this payroll run carries no amount to post",
    );
  }
  const conversion = await resolvePostingConversion(
    input,
    config.fx,
    {},
    header.currency,
    header.date,
    `the payroll posting ${header.number}`,
  );
  const converted = convertBalanced(
    planned.map((l) => ({ d: l.debit, c: l.credit })),
    conversion.rate,
    conversion.quantum,
  );
  const now = nowIso(config);
  const stamp = actor === null ? {} : { created_by: actor, updated_by: actor };
  const entry = await createPostedEntry(
    input,
    "JournalEntry",
    {
      entry_number: header.number,
      entry_date: header.date,
      source: "payroll",
      state: "posted",
      memo: header.memo,
      posted_at: now,
      created_at: now,
      updated_at: now,
      ...stamp,
    },
    config.periods,
  );
  for (let i = 0; i < planned.length; i++) {
    const l = planned[i]!;
    const f = converted[i]!;
    await input.store.create(input.tenantId, "JournalLine", {
      journal_entry_id: String(entry["id"]),
      ledger_account_id: l.account,
      description: l.description,
      debit: renderLedgerUnits(l.debit),
      credit: renderLedgerUnits(l.credit),
      currency: header.currency,
      fx_rate: rateWire(conversion.rate),
      functional_debit: renderLedgerUnits(f.d),
      functional_credit: renderLedgerUnits(f.c),
      created_at: now,
      updated_at: now,
      ...stamp,
    });
  }
  return String(entry["id"]);
}

/**
 * The journal lines a run posts, aggregated over its payslips' lines. Earnings are salary expense
 * and employer contributions employer cost expense, each credited to the liability it is owed to;
 * deductions are credited to their liability; net pay to net pay payable. Information lines post
 * nothing. Signed throughout: a tax refund is a negative deduction and debits the tax account.
 */
async function postingLinesFor(
  input: WriteEffectInput,
  payslips: readonly EntityRecord[],
  currency: string,
  codes: PayrollAccountCodes,
): Promise<SignedLine[]> {
  let earnings = 0n;
  let employer = 0n;
  let netTotal = 0n;
  const liabilities = new Map<PayrollLiability, bigint>();
  for (const slip of payslips) {
    const id = String(slip["id"]);
    const slipNet = ledgerUnits(slip["net"]);
    if (slipNet === null)
      throw new PostingRefused(
        409,
        "payroll_payslip_unreadable",
        "a payslip of this run carries no readable net pay",
      );
    netTotal += slipNet;
    const lines = await drainAll(
      input.store,
      input.tenantId,
      PAYROLL_ENTITY.line,
      [{ field: "payslip_id", op: "eq", value: id }],
      PER_EMPLOYEE_CEILING,
      "a payslip's lines",
    );
    for (const line of lines) {
      if (str(line, "payslip_id") !== id) continue;
      const amount = ledgerUnits(line["amount"]);
      if (amount === null)
        throw new PostingRefused(
          409,
          "payroll_payslip_unreadable",
          "a payslip line of this run carries no readable amount",
        );
      const kind = str(line, "kind");
      if (kind === "information") continue;
      if (kind === "earning") {
        earnings += amount;
        continue;
      }
      const raw = str(line, "liability");
      const liability: PayrollLiability = (PAYROLL_LIABILITIES as readonly string[]).includes(
        raw ?? "",
      )
        ? (raw as PayrollLiability)
        : "other_deduction";
      if (kind === "employer_contribution") employer += amount;
      liabilities.set(liability, (liabilities.get(liability) ?? 0n) + amount);
    }
  }
  const out: SignedLine[] = [];
  if (earnings !== 0n) {
    out.push({
      account: await accountFor(input, codes, PAYROLL_ACCOUNT_SETTINGS.salaryExpense),
      description: "Payroll — salaries and wages",
      units: earnings,
      natural: "debit",
    });
  }
  if (employer !== 0n) {
    out.push({
      account: await accountFor(input, codes, PAYROLL_ACCOUNT_SETTINGS.employerCostExpense),
      description: "Payroll — employer contributions",
      units: employer,
      natural: "debit",
    });
  }
  if (netTotal !== 0n) {
    out.push({
      account: await accountFor(input, codes, PAYROLL_ACCOUNT_SETTINGS.netPay),
      description: "Payroll — net pay payable",
      units: netTotal,
      natural: "credit",
    });
  }
  for (const liability of PAYROLL_LIABILITIES) {
    const units = liabilities.get(liability) ?? 0n;
    if (units === 0n) continue;
    out.push({
      account: await accountFor(input, codes, PAYROLL_LIABILITY_SETTINGS[liability]),
      description: LIABILITY_DESCRIPTIONS[liability],
      units,
      natural: "credit",
    });
  }
  void currency;
  return out;
}

async function setPayslipStatus(
  input: WriteEffectInput,
  payslips: readonly EntityRecord[],
  status: string,
  extra: EntityRecord,
): Promise<void> {
  for (const p of payslips) {
    await input.store.update(input.tenantId, PAYROLL_ENTITY.payslip, String(p["id"]), {
      status,
      ...extra,
    });
  }
}

async function postRun(input: WriteEffectInput, config: PayrollConfig): Promise<void> {
  const runId = input.id!;
  const run = input.after;
  const payslips = await runPayslips(input, runId);
  if (payslips.length === 0)
    throw new PostingRefused(409, "payroll_run_empty", "this run has no payslips to post");
  if (payslips.some((p) => str(p, "status") !== "calculated")) {
    throw new PostingRefused(
      409,
      "payroll_run_has_refused_payslips",
      "every payslip of a run must be calculated before it is posted",
    );
  }
  const currency = str(run, "currency");
  if (currency === null)
    throw new PostingRefused(409, "payroll_run_not_calculated", "this run was never calculated");
  const codes =
    config.resolveAccountCodes !== undefined
      ? await config.resolveAccountCodes(input.tenantId)
      : {};
  const lines = await postingLinesFor(input, payslips, currency, codes);
  const number = `PAY-${str(run, "run_number") ?? runId}`;
  const date = day(run, "pay_date") ?? nowIso(config).slice(0, 10);
  const entryId = await postSignedEntry(
    input,
    config,
    {
      number,
      memo: `Payroll ${str(run, "run_number") ?? ""} for ${day(run, "period_start") ?? ""} – ${day(run, "period_end") ?? ""}`,
      date,
      currency,
    },
    lines,
    str(run, "updated_by"),
  );
  const now = nowIso(config);
  await setPayslipStatus(input, payslips, "posted", { updated_at: now });
  await input.store.update(input.tenantId, PAYROLL_ENTITY.run, runId, {
    journal_entry_id: entryId,
    updated_at: now,
  });
}

async function payRun(input: WriteEffectInput, config: PayrollConfig): Promise<void> {
  const runId = input.id!;
  const run = input.after;
  const currency = str(run, "currency");
  const netUnits = ledgerUnits(run["net_total"]);
  if (currency === null || netUnits === null)
    throw new PostingRefused(
      409,
      "payroll_run_not_calculated",
      "this run carries no net total to pay",
    );
  const codes =
    config.resolveAccountCodes !== undefined
      ? await config.resolveAccountCodes(input.tenantId)
      : {};
  const netPay = await accountFor(input, codes, PAYROLL_ACCOUNT_SETTINGS.netPay);
  const cash = await accountFor(input, codes, PAYROLL_ACCOUNT_SETTINGS.cash);
  const now = nowIso(config);
  const entryId = await postSignedEntry(
    input,
    config,
    {
      number: `PAY-${str(run, "run_number") ?? runId}-PAID`,
      memo: `Net pay of payroll ${str(run, "run_number") ?? ""} paid`,
      date: now.slice(0, 10),
      currency,
    },
    [
      { account: netPay, description: "Payroll — net pay paid", units: netUnits, natural: "debit" },
      {
        account: cash,
        description: "Payroll — net pay paid from bank",
        units: netUnits,
        natural: "credit",
      },
    ],
    str(run, "updated_by"),
  );
  const payslips = await runPayslips(input, runId);
  await setPayslipStatus(input, payslips, "paid", { paid_at: now, updated_at: now });
  await input.store.update(input.tenantId, PAYROLL_ENTITY.run, runId, {
    payment_entry_id: entryId,
    paid_at: now,
    updated_at: now,
  });
}

async function reverseRun(input: WriteEffectInput, config: PayrollConfig): Promise<void> {
  const runId = input.id!;
  const run = input.after;
  const entryId = str(run, "journal_entry_id");
  if (entryId === null)
    throw new PostingRefused(
      409,
      "payroll_run_not_posted",
      "this run has no posted entry to reverse",
    );
  const original = await input.store.get(input.tenantId, "JournalEntry", entryId);
  if (original === null)
    throw new PostingRefused(
      409,
      "payroll_run_not_posted",
      "the run's journal entry no longer exists",
    );
  const lines = (
    await drainAll(
      input.store,
      input.tenantId,
      "JournalLine",
      [{ field: "journal_entry_id", op: "eq", value: entryId }],
      10_000,
      "the run's journal lines",
    )
  ).filter((l) => str(l, "journal_entry_id") === entryId);
  const now = nowIso(config);
  const mirrorId = await postMirror(
    input,
    config,
    { original, lines, fallbackNumber: `PAY-${runId}` },
    `Reversal of payroll ${str(run, "run_number") ?? ""}`,
    str(run, "updated_by"),
  );
  const payslips = await runPayslips(input, runId);
  await setPayslipStatus(input, payslips, "reversed", { updated_at: now });
  await input.store.update(input.tenantId, PAYROLL_ENTITY.run, runId, {
    reversal_entry_id: mirrorId,
    updated_at: now,
  });
}

/**
 * Posts the mirror of a posted payroll entry, dated today, and marks the original reversed: every
 * line's debit and credit swapped in both currencies, so the two entries cancel exactly. The one
 * spelling for a run and an end of service settlement.
 */
async function postMirror(
  input: WriteEffectInput,
  config: PayrollConfig,
  source: {
    readonly original: EntityRecord;
    readonly lines: readonly EntityRecord[];
    readonly fallbackNumber: string;
  },
  memo: string,
  actor: string | null,
): Promise<string> {
  const { original, lines } = source;
  const entryId = String(original["id"]);
  const now = nowIso(config);
  const stamp = actor === null ? {} : { created_by: actor, updated_by: actor };
  const mirror = await createPostedEntry(
    input,
    "JournalEntry",
    {
      entry_number: `${str(original, "entry_number") ?? source.fallbackNumber}-REV`,
      entry_date: now.slice(0, 10),
      source: "payroll",
      state: "posted",
      memo,
      posted_at: now,
      created_at: now,
      updated_at: now,
      ...stamp,
    },
    config.periods,
  );
  for (const l of lines) {
    await input.store.create(input.tenantId, "JournalLine", {
      journal_entry_id: String(mirror["id"]),
      ledger_account_id: l["ledger_account_id"],
      description: `Reversal — ${str(l, "description") ?? "payroll"}`.slice(0, 500),
      debit: l["credit"],
      credit: l["debit"],
      currency: l["currency"],
      fx_rate: l["fx_rate"],
      functional_debit: l["functional_credit"],
      functional_credit: l["functional_debit"],
      created_at: now,
      updated_at: now,
      ...stamp,
    });
  }
  await input.store.update(input.tenantId, "JournalEntry", entryId, {
    state: "reversed",
    updated_at: now,
  });
  return String(mirror["id"]);
}

async function calculateEndOfService(
  input: WriteEffectInput,
  config: PayrollConfig,
): Promise<void> {
  const id = input.id!;
  const r = input.after;
  const profile = await input.store.get(
    input.tenantId,
    PAYROLL_ENTITY.profile,
    str(r, "profile_id") ?? "",
  );
  if (profile === null)
    throw new PostingRefused(
      422,
      "payroll_end_of_service_profile_missing",
      "the settlement names no payroll profile",
    );
  const jurisdiction = profile["jurisdiction"];
  if (!isJurisdiction(jurisdiction))
    throw new PostingRefused(
      422,
      "payroll_jurisdiction_invalid",
      "the payroll profile names no jurisdiction",
    );
  const module = PAYROLL_MODULES[jurisdiction];
  if (module.endOfService === undefined) {
    throw new PostingRefused(
      422,
      "payroll_end_of_service_not_supported",
      `${jurisdiction} payroll has no statutory end of service award in this build`,
    );
  }
  const currency = str(r, "currency") ?? "";
  if (currency !== module.currency) {
    throw new PostingRefused(
      422,
      "payroll_currency_mismatch",
      `${jurisdiction} end of service is paid in ${module.currency}, not ${currency}`,
    );
  }
  const facts = employeeFactsOf(profile, jurisdiction);
  if (isRefusal(facts)) throw new PostingRefused(422, "payroll_facts_invalid", facts.detail);
  const basic = minorUnitsOf(r["last_basic_monthly"], currency);
  const wage = minorUnitsOf(r["last_monthly_wage"], currency);
  const termination = day(r, "termination_date");
  if (basic === null || wage === null || termination === null) {
    throw new PostingRefused(
      422,
      "payroll_end_of_service_input_invalid",
      "the settlement needs a termination date and whole amounts for the last basic and monthly wage",
    );
  }
  const unpaid =
    typeof r["unpaid_leave_days"] === "number"
      ? r["unpaid_leave_days"]
      : Number(r["unpaid_leave_days"] ?? 0);
  let result;
  try {
    result = module.endOfService({
      employee: facts,
      terminationDate: termination,
      reason: str(r, "reason") as Parameters<
        NonNullable<JurisdictionModule["endOfService"]>
      >[0]["reason"],
      lastBasicMonthlyMinor: basic,
      lastMonthlyWageMinor: wage,
      unpaidLeaveDays: Number.isFinite(unpaid) ? unpaid : 0,
      currency,
    });
  } catch (e) {
    if (!(e instanceof PayrollRefusal)) throw e;
    throw new PostingRefused(422, `payroll_${e.code}`, e.message.slice(0, 2_000));
  }
  const now = nowIso(config);
  const reason = str(r, "reason") ?? "";
  // What the award was calculated from, frozen with it (ADR-0653): its postings and payment file read
  // this, never the profile, which may change after the award is approved.
  const frozen = {
    v: SETTLEMENT_FACTS_VERSION,
    jurisdiction,
    currency,
    ruleSetId: result.ruleSetId,
    calculatedAt: now,
    employee: {
      employeeId: facts.employeeId,
      nationality: facts.nationality,
      birthDate: facts.birthDate,
      hireDate: facts.hireDate,
      terminationDate: facts.terminationDate,
      jurisdictionFacts: facts.jurisdictionFacts,
    },
    award: {
      terminationDate: termination,
      reason,
      lastBasicMonthlyMinor: basic,
      lastMonthlyWageMinor: wage,
      unpaidLeaveDays: Number.isFinite(unpaid) ? unpaid : 0,
      amountMinor: result.amountMinor,
    },
    filingFacts: result.filingFacts ?? null,
  };
  const check = readSettlementFacts(frozen);
  if (!check.ok) {
    throw new PostingRefused(
      422,
      "payroll_end_of_service_input_invalid",
      `the settlement cannot be recorded as calculated: its facts are invalid at ${check.paths.join(", ")}`,
    );
  }
  await input.store.update(input.tenantId, PAYROLL_ENTITY.endOfService, id, {
    calculation_facts: check.facts,
    amount: renderMinor(result.amountMinor, currency),
    basis: result.basis,
    rule_set_id: result.ruleSetId,
    rule_set_verified: ruleSetVerified(module, result.ruleSetId) ?? false,
    calculated_by: str(r, "updated_by"),
    calculated_at: now,
    approved_by: null,
    approved_at: null,
    updated_at: now,
  });
}

// ---- end of service posting (ADR-0617) -----------------------------------------------------------

/**
 * A settlement's entry number: `EOS-` and its id, unique because the id is. An id too long for the
 * 50-character entry number (a caller may supply its own) is replaced by a digest of it, which is
 * still one number per settlement.
 */
export function endOfServiceEntryNumber(id: string, suffix: "" | "-PAID"): string {
  const plain = `EOS-${id}${suffix}`;
  // Room for the reversal's `-REV` too, and for the receivable entry's `-RCV` (ADR-0635).
  if (plain.length + 4 <= 50) return plain;
  return `EOS-${createHash("sha256").update(id).digest("hex").slice(0, 24)}${suffix}`;
}

/**
 * A repayment's entry number (ADR-0645): `EOS-RPY-` and its id, with room for the reversal's `-REV`,
 * or a digest of an id too long for the 50-character entry number.
 */
export function endOfServiceRepaymentEntryNumber(id: string): string {
  const plain = `EOS-RPY-${id}`;
  if (plain.length + 4 <= 50) return plain;
  return `EOS-RPY-${createHash("sha256").update(id).digest("hex").slice(0, 24)}`;
}

/**
 * The award a posting books, read from the facts the calculation froze (ADR-0653), and checked
 * against the settlement's stamped amount and currency: a settlement calculated before the facts were
 * kept is refused by name (calculate it again), and one whose stamped figures no longer agree with
 * its snapshot is refused rather than posted, because one of the two has been changed since.
 */
function settlementAmount(r: EntityRecord): {
  currency: string;
  units: bigint;
  terminationDate: string;
  reason: string;
} {
  const currency = str(r, "currency");
  const units = ledgerUnits(r["amount"]);
  if (currency === null || units === null || str(r, "calculated_at") === null) {
    throw new PostingRefused(
      409,
      "payroll_end_of_service_not_calculated",
      "this settlement carries no calculated award to post; calculate and approve it first",
    );
  }
  const frozen = readSettlementFacts(r["calculation_facts"]);
  if (!frozen.ok) {
    throw new PostingRefused(
      409,
      "payroll_end_of_service_facts_missing",
      frozen.why === "absent"
        ? "this settlement was calculated before its facts were kept; reopen it, calculate it again and have it approved"
        : `this settlement's calculation facts are unreadable at ${frozen.paths.slice(0, 10).join(", ")}; reopen it, calculate it again and have it approved`,
    );
  }
  const { award } = frozen.facts;
  if (
    frozen.facts.currency !== currency ||
    minorUnitsOf(r["amount"], currency) !== award.amountMinor
  ) {
    throw new PostingRefused(
      409,
      "payroll_end_of_service_facts_disagree",
      "this settlement's amount or currency no longer agrees with what its calculation recorded; reopen it and calculate it again",
    );
  }
  return {
    currency,
    units: BigInt(award.amountMinor) * quantumOfCurrency(currency),
    terminationDate: award.terminationDate,
    reason: award.reason,
  };
}

/**
 * The award a payment settles. A settlement posted before its facts were kept (an upgraded
 * deployment) is paid from the stamped amount its posted entry was booked from: a posted settlement
 * cannot be reopened, so refusing would strand an award that is owed. An unreadable or disagreeing
 * snapshot is refused as for a posting.
 */
function paidAmount(r: EntityRecord): { currency: string; units: bigint } {
  const currency = str(r, "currency");
  const units = ledgerUnits(r["amount"]);
  const frozen = readSettlementFacts(r["calculation_facts"]);
  if (!frozen.ok && frozen.why === "absent" && currency !== null && units !== null) {
    return { currency, units };
  }
  return settlementAmount(r);
}

/**
 * Posting a settlement (`post`, from `approved`) recognises the award: Dr end of service expense,
 * Cr the end of service provision it is now owed from, dated the termination date, through the same
 * posting helpers as a run (period lock, currency conversion, minor units).
 */
async function postEndOfService(input: WriteEffectInput, config: PayrollConfig): Promise<void> {
  const id = input.id!;
  const r = input.after;
  const { currency, units, terminationDate, reason } = settlementAmount(r);
  const codes =
    config.resolveAccountCodes !== undefined
      ? await config.resolveAccountCodes(input.tenantId)
      : {};
  const expense = await accountFor(input, codes, PAYROLL_ACCOUNT_SETTINGS.endOfServiceExpense);
  const provision = await accountFor(input, codes, PAYROLL_LIABILITY_SETTINGS.end_of_service);
  const now = nowIso(config);
  const entryId = await postSignedEntry(
    input,
    config,
    {
      number: endOfServiceEntryNumber(id, ""),
      memo: `End of service settlement ${id} (${reason})`,
      date: terminationDate,
      currency,
    },
    [
      { account: expense, description: "End of service award", units, natural: "debit" },
      {
        account: provision,
        description: "End of service award owed",
        units,
        natural: "credit",
      },
    ],
    str(r, "updated_by"),
  );
  await input.store.update(input.tenantId, PAYROLL_ENTITY.endOfService, id, {
    journal_entry_id: entryId,
    updated_at: now,
  });
}

/** Paying it (`pay`, from `posted`): Dr the provision, Cr cash, dated today. */
async function payEndOfService(input: WriteEffectInput, config: PayrollConfig): Promise<void> {
  const id = input.id!;
  const r = input.after;
  if (str(r, "journal_entry_id") === null) {
    throw new PostingRefused(
      409,
      "payroll_end_of_service_not_posted",
      "this settlement has no posted entry, so there is no award owed to pay",
    );
  }
  const { currency, units } = paidAmount(r);
  const codes =
    config.resolveAccountCodes !== undefined
      ? await config.resolveAccountCodes(input.tenantId)
      : {};
  const provision = await accountFor(input, codes, PAYROLL_LIABILITY_SETTINGS.end_of_service);
  const cash = await accountFor(input, codes, PAYROLL_ACCOUNT_SETTINGS.cash);
  const now = nowIso(config);
  const entryId = await postSignedEntry(
    input,
    config,
    {
      number: endOfServiceEntryNumber(id, "-PAID"),
      memo: `End of service settlement ${id} paid`,
      date: now.slice(0, 10),
      currency,
    },
    [
      { account: provision, description: "End of service award paid", units, natural: "debit" },
      {
        account: cash,
        description: "End of service award paid from bank",
        units,
        natural: "credit",
      },
    ],
    str(r, "updated_by"),
  );
  await input.store.update(input.tenantId, PAYROLL_ENTITY.endOfService, id, {
    payment_entry_id: entryId,
    paid_at: now,
    updated_at: now,
  });
}

/** Reversing a posted, unpaid settlement (`reverse`): the mirror of its entry. */
async function reverseEndOfService(input: WriteEffectInput, config: PayrollConfig): Promise<void> {
  const id = input.id!;
  const r = input.after;
  const entryId = str(r, "journal_entry_id");
  const original =
    entryId === null ? null : await input.store.get(input.tenantId, "JournalEntry", entryId);
  if (entryId === null || original === null) {
    throw new PostingRefused(
      409,
      "payroll_end_of_service_not_posted",
      "this settlement has no posted entry to reverse",
    );
  }
  const lines = (
    await drainAll(
      input.store,
      input.tenantId,
      "JournalLine",
      [{ field: "journal_entry_id", op: "eq", value: entryId }],
      100,
      "the settlement's journal lines",
    )
  ).filter((l) => str(l, "journal_entry_id") === entryId);
  const mirrorId = await postMirror(
    input,
    config,
    { original, lines, fallbackNumber: endOfServiceEntryNumber(id, "") },
    `Reversal of end of service settlement ${id}`,
    str(r, "updated_by"),
  );
  await input.store.update(input.tenantId, PAYROLL_ENTITY.endOfService, id, {
    reversal_entry_id: mirrorId,
    updated_at: nowIso(config),
  });
}

/**
 * The award a leaver was paid, recorded as owed back (ADR-0635): the payment's own lines with each
 * side swapped, the provision line kept and the cash line moved to the employee receivable — so the
 * entry is Dr employee receivable, Cr the provision, at the payment's own currency and rate, through
 * the same guarded posting a mirror takes (period lock, minor units). The payment entry is **not**
 * marked reversed: the money did leave the bank, and that entry stays the true record of it. Which
 * line is cash is read from the entry itself (the payment credits cash and debits the provision,
 * `payEndOfService`), not from today's settings, so a changed cash setting cannot move the wrong line.
 */
async function postPaymentAsReceivable(
  input: WriteEffectInput,
  config: PayrollConfig,
  payment: EntityRecord,
  lines: readonly EntityRecord[],
  receivable: string,
  fallbackNumber: string,
  memo: string,
  actor: string | null,
): Promise<string> {
  const credited = (l: EntityRecord): boolean => Number(l["credit"] ?? 0) !== 0;
  if (lines.length === 0 || !lines.some(credited)) {
    throw new PostingRefused(
      409,
      "payroll_end_of_service_not_posted",
      "this settlement's payment entry has no cash line to record as owed back",
    );
  }
  const now = nowIso(config);
  const stamp = actor === null ? {} : { created_by: actor, updated_by: actor };
  const entry = await createPostedEntry(
    input,
    "JournalEntry",
    {
      entry_number: `${str(payment, "entry_number") ?? fallbackNumber}-RCV`,
      entry_date: now.slice(0, 10),
      source: "payroll",
      state: "posted",
      memo,
      posted_at: now,
      created_at: now,
      updated_at: now,
      ...stamp,
    },
    config.periods,
  );
  for (const l of lines) {
    const cash = credited(l);
    await input.store.create(input.tenantId, "JournalLine", {
      journal_entry_id: String(entry["id"]),
      ledger_account_id: cash ? receivable : l["ledger_account_id"],
      description: cash
        ? "End of service award owed back by the leaver"
        : `Reversal — ${str(l, "description") ?? "payroll"}`.slice(0, 500),
      debit: l["credit"],
      credit: l["debit"],
      currency: l["currency"],
      fx_rate: l["fx_rate"],
      functional_debit: l["functional_credit"],
      functional_credit: l["functional_debit"],
      created_at: now,
      updated_at: now,
      ...stamp,
    });
  }
  return String(entry["id"]);
}

/**
 * Reversing a paid settlement (`reverse`, from `reversal_requested`, ADR-0626). Its payment is undone
 * as the settlement's `reversal_recovery` says (ADR-0635):
 * - `repaid`: the mirror of the payment (Dr cash, Cr the provision), the money back in the account it
 *   was paid from, and the payment entry marked reversed;
 * - `receivable`: Dr the employee receivable, Cr the provision (`postPaymentAsReceivable`), the
 *   leaver owing it back, and the payment entry left posted, since the cash really went out.
 *
 * Then the mirror of its award (Dr the provision, Cr end of service expense). Every entry goes
 * through the same guarded posting a run's reversal takes. The provision and the expense net to
 * nothing and the profile may be settled again; an unset receivable account is refused by name
 * (`payroll_account_unset`) before anything is written, as every payroll posting's account is.
 */
async function reversePaidEndOfService(
  input: WriteEffectInput,
  config: PayrollConfig,
): Promise<void> {
  const id = input.id!;
  const r = input.after;
  const linesOf = async (entryId: string): Promise<readonly EntityRecord[]> =>
    (
      await drainAll(
        input.store,
        input.tenantId,
        "JournalLine",
        [{ field: "journal_entry_id", op: "eq", value: entryId }],
        100,
        "the settlement's journal lines",
      )
    ).filter((l) => str(l, "journal_entry_id") === entryId);
  const paymentId = str(r, "payment_entry_id");
  const awardId = str(r, "journal_entry_id");
  const payment =
    paymentId === null ? null : await input.store.get(input.tenantId, "JournalEntry", paymentId);
  const award =
    awardId === null ? null : await input.store.get(input.tenantId, "JournalEntry", awardId);
  if (paymentId === null || awardId === null || payment === null || award === null) {
    throw new PostingRefused(
      409,
      "payroll_end_of_service_not_posted",
      "this settlement has no posted award and payment entry to reverse",
    );
  }
  const actor = str(r, "updated_by");
  const recovery = reversalRecoveryOf(r);
  if (recovery === null) {
    // The guard refuses this first; kept so the effect never picks an account on its own.
    throw new PostingRefused(422, "payroll_reversal_recovery_unset", RECOVERY_UNSET_DETAIL, {
      field: "reversal_recovery",
    });
  }
  let paymentMirror: string;
  if (recovery === "receivable") {
    const codes =
      config.resolveAccountCodes !== undefined
        ? await config.resolveAccountCodes(input.tenantId)
        : {};
    const receivable = await accountFor(input, codes, PAYROLL_ACCOUNT_SETTINGS.employeeReceivable);
    paymentMirror = await postPaymentAsReceivable(
      input,
      config,
      payment,
      await linesOf(paymentId),
      receivable,
      endOfServiceEntryNumber(id, "-PAID"),
      `End of service settlement ${id} reversed: the award paid is owed back by the leaver`,
      actor,
    );
  } else {
    paymentMirror = await postMirror(
      input,
      config,
      {
        original: payment,
        lines: await linesOf(paymentId),
        fallbackNumber: endOfServiceEntryNumber(id, "-PAID"),
      },
      `Reversal of the payment of end of service settlement ${id}`,
      actor,
    );
  }
  const awardMirror = await postMirror(
    input,
    config,
    {
      original: award,
      lines: await linesOf(awardId),
      fallbackNumber: endOfServiceEntryNumber(id, ""),
    },
    `Reversal of end of service settlement ${id}`,
    actor,
  );
  await input.store.update(input.tenantId, PAYROLL_ENTITY.endOfService, id, {
    payment_reversal_entry_id: paymentMirror,
    reversal_entry_id: awardMirror,
    // What the leaver owes back (ADR-0645): the whole award, until a repayment is posted. Read as
    // the payment read it (ADR-0653), so a settlement paid before snapshots existed still reverses.
    ...(recovery === "receivable"
      ? { receivable_outstanding: renderLedgerUnits(paidAmount(r).units) }
      : {}),
    updated_at: nowIso(config),
  });
}

/** Stamps what a receivable settlement is still owed, recomputed from its posted repayments. */
async function restampOutstanding(
  input: WriteEffectInput,
  config: PayrollConfig,
  settlement: EntityRecord,
  outstanding: bigint,
): Promise<void> {
  await input.store.update(input.tenantId, PAYROLL_ENTITY.endOfService, String(settlement["id"]), {
    receivable_outstanding: renderLedgerUnits(outstanding),
    updated_at: nowIso(config),
  });
}

async function receivableSettlementOf(input: WriteEffectInput): Promise<EntityRecord> {
  const settlement = await input.store.get(
    input.tenantId,
    PAYROLL_ENTITY.endOfService,
    str(input.after, "settlement_id") ?? "",
  );
  // The guard has refused both cases already; re-checked here because the effect runs after it,
  // with each code written out (the refusal census reads a literal code at every site).
  if (settlement === null) {
    throw new PostingRefused(
      422,
      "payroll_repayment_settlement_missing",
      "the repayment names no end of service settlement",
    );
  }
  if (receivableSettlementRefusal(settlement) !== null) {
    throw new PostingRefused(
      409,
      "payroll_repayment_not_receivable",
      "the settlement this repayment names is not a reversed settlement owed back by the leaver",
    );
  }
  return settlement;
}

/** What a settlement's receivable carries, read from the entry that recorded it (ADR-0655). */
export interface BookedReceivable {
  /** The ledger account the award was debited to when it was recorded as owed back. */
  readonly account: string;
  /** The award owed back, in the settlement's currency. */
  readonly units: bigint;
  /** The same award in the functional currency, at the rate the payment was made at. */
  readonly functional: bigint;
}

/** What one entry moves on one account: the transaction and functional amounts it credits. */
function creditedTo(
  lines: readonly EntityRecord[],
  account: string,
): { readonly units: bigint; readonly functional: bigint } | null {
  let units = 0n;
  let functional = 0n;
  for (const l of lines) {
    if (String(l["ledger_account_id"] ?? "") !== account) continue;
    const d = ledgerUnits(l["debit"] ?? 0);
    const c = ledgerUnits(l["credit"] ?? 0);
    const fd = ledgerUnits(l["functional_debit"] ?? 0);
    const fc = ledgerUnits(l["functional_credit"] ?? 0);
    if (d === null || c === null || fd === null || fc === null) return null;
    units += c - d;
    functional += fc - fd;
  }
  return { units, functional };
}

const RECEIVABLE_UNREADABLE_HINT =
  "check the settlement's receivable entry and its posted repayments' entries by hand; nothing was posted";

/**
 * The receivable a settlement recorded when it was reversed (`postPaymentAsReceivable`), from that
 * entry's lines: its account and the award in both currencies, or why it cannot be read. Pure, and
 * read from the entry itself, never from today's settings, so a changed receivable setting cannot
 * move the account a repayment clears. Refused when the entry debits no account or more than one, or
 * does not carry the award.
 */
export function bookedReceivableFrom(
  settlement: EntityRecord,
  lines: readonly EntityRecord[],
): BookedReceivable | { readonly refused: string } {
  const entryId = str(settlement, "payment_reversal_entry_id");
  const own = lines.filter((l) => entryId !== null && str(l, "journal_entry_id") === entryId);
  const debited = own.filter((l) => (ledgerUnits(l["debit"] ?? 0) ?? 0n) > 0n);
  const accounts = new Set(debited.map((l) => String(l["ledger_account_id"] ?? "")));
  const award = ledgerUnits(settlement["amount"]);
  const account = [...accounts][0];
  if (award === null) return { refused: "the settlement carries no readable award amount" };
  if (accounts.size !== 1 || account === undefined || account === "") {
    return {
      refused: `the entry that recorded the award as owed back debits ${accounts.size.toString()} accounts, where it debits one`,
    };
  }
  const moved = creditedTo(own, account);
  if (moved === null || -moved.units !== award) {
    return {
      refused: `the entry that recorded the award as owed back does not debit the award of ${renderLedgerUnits(award)} to one account`,
    };
  }
  return { account, units: award, functional: -moved.functional };
}

async function bookedReceivable(
  input: WriteEffectInput,
  settlement: EntityRecord,
): Promise<BookedReceivable> {
  const entryId = str(settlement, "payment_reversal_entry_id") ?? "";
  const lines = await drainAll(
    input.store,
    input.tenantId,
    "JournalLine",
    [{ field: "journal_entry_id", op: "eq", value: entryId }],
    100,
    "the settlement's receivable entry lines",
  );
  const booked = bookedReceivableFrom(settlement, lines);
  if ("refused" in booked) {
    throw new PostingRefused(
      409,
      "payroll_repayment_receivable_unreadable",
      `${booked.refused}; ${RECEIVABLE_UNREADABLE_HINT}`,
    );
  }
  return booked;
}

/**
 * How much of the receivable's functional amount one repayment clears (ADR-0655): the part of what
 * is still carried in proportion to the part of what is still owed that it repays, rounded half away
 * from zero to the functional currency's minor unit — and, for the repayment that settles the rest,
 * exactly what is left. So however the repayments fall, and whatever rates they arrive at, a fully
 * repaid receivable carries nothing in either currency. Pure.
 */
export function repaymentReceivableClearing(input: {
  /** The functional amount the receivable still carries before this repayment. */
  readonly remainingFunctional: bigint;
  /** What the leaver still owes before this repayment, in the settlement's currency. */
  readonly outstanding: bigint;
  /** This repayment, in the settlement's currency. */
  readonly units: bigint;
  /** The functional currency's minor unit, in ledger units. */
  readonly quantum: bigint;
}): bigint {
  const { remainingFunctional, outstanding, units, quantum } = input;
  if (units >= outstanding) return remainingFunctional;
  const numerator = remainingFunctional * units;
  const divisor = outstanding * quantum;
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const q = abs / divisor;
  const rounded = ((abs % divisor) * 2n >= divisor ? q + 1n : q) * quantum;
  return negative ? -rounded : rounded;
}

/**
 * The functional amount the receivable still carries: what it was booked at, less what every other
 * posted repayment's entry cleared from its account. The repayments' transaction amounts must add up
 * to what those entries cleared, or the figure would be a guess, and it is refused by name.
 */
async function remainingReceivableFunctional(
  input: WriteEffectInput,
  settlement: EntityRecord,
  booked: BookedReceivable,
  excluding: string,
): Promise<bigint> {
  const settlementId = String(settlement["id"]);
  const repayments = (
    await drainAll(
      input.store,
      input.tenantId,
      PAYROLL_ENTITY.repayment,
      [{ field: "settlement_id", op: "eq", value: settlementId }],
      END_OF_SERVICE_REPAYMENT_CEILING,
      "the settlement's repayments",
    )
  ).filter(
    (r) =>
      str(r, "settlement_id") === settlementId &&
      str(r, "status") === "posted" &&
      String(r["id"]) !== excluding,
  );
  let repaid = 0n;
  let clearedUnits = 0n;
  let clearedFunctional = 0n;
  const settlementCurrency = str(settlement, "currency") ?? "";
  for (const r of repayments) {
    const entryId = str(r, "journal_entry_id");
    // What it repaid in the settlement's currency: a cross-currency repayment's entry credits the
    // receivable with that, not with its own amount (ADR-0661).
    const amount = repaymentSettlementUnits(r, settlementCurrency);
    const lines =
      entryId === null
        ? []
        : (
            await drainAll(
              input.store,
              input.tenantId,
              "JournalLine",
              [{ field: "journal_entry_id", op: "eq", value: entryId }],
              100,
              "a repayment's journal lines",
            )
          ).filter((l) => str(l, "journal_entry_id") === entryId);
    const moved = creditedTo(lines, booked.account);
    if (entryId === null || amount === null || moved === null) {
      throw new PostingRefused(
        409,
        "payroll_repayment_receivable_unreadable",
        `a posted repayment of this settlement has no readable entry or amount; ${RECEIVABLE_UNREADABLE_HINT}`,
      );
    }
    repaid += amount;
    clearedUnits += moved.units;
    clearedFunctional += moved.functional;
  }
  if (clearedUnits !== repaid) {
    throw new PostingRefused(
      409,
      "payroll_repayment_receivable_unreadable",
      `this settlement's posted repayments repay ${renderLedgerUnits(repaid)}, and their entries clear ${renderLedgerUnits(clearedUnits)} from the receivable account; ${RECEIVABLE_UNREADABLE_HINT}`,
    );
  }
  return booked.functional - clearedFunctional;
}

/**
 * Posting a repayment (`post`, ADR-0645): Dr cash, Cr the employee receivable, dated the day it was
 * repaid, through the same guarded posting every payroll entry takes (period lock, currency
 * conversion, minor units). The guard has already checked, under the settlement's repayment lock,
 * that it is no more than the leaver owes; this re-checks under the same lock rather than trust it,
 * then stamps the repayment and the settlement's outstanding balance.
 *
 * In a currency other than the functional one (ADR-0655) the cash arrives at the repayment day's
 * rate while the receivable was booked at the payment's, so the two lines carry the cash's functional
 * amount and a functional-only line on the receivable moves it to what the repayment clears
 * ({@link repaymentReceivableClearing}), against realized foreign exchange gain or loss
 * (`fxGainLossAccountCode`, the account a payment's settlement books its difference to). Every entry
 * balances in both currencies, and a receivable repaid in full is zero in both.
 */
async function postRepayment(input: WriteEffectInput, config: PayrollConfig): Promise<void> {
  const id = input.id!;
  const r = input.after;
  const settlement = await receivableSettlementOf(input);
  const currency = str(r, "currency") ?? "";
  const settlementCurrency = str(settlement, "currency") ?? "";
  const units = ledgerUnits(r["amount"]) ?? 0n;
  const now = nowIso(config);
  const date = day(r, "repaid_on") ?? now.slice(0, 10);
  const noun = `the repayment ${endOfServiceRepaymentEntryNumber(id)}`;
  const conversion = await resolvePostingConversion(input, config.fx, {}, currency, date, noun);
  // What this repayment repays of the award, in the settlement's currency. In its own currency, its
  // amount; in another (ADR-0661), its amount at the repayment day's rate into the functional
  // currency, divided by the settlement currency's rate that day.
  const cross = currency !== settlementCurrency;
  const settlementConversion = cross
    ? await crossCurrencyConversion(input, config, settlementCurrency, date, id)
    : conversion;
  const cleared = cross
    ? crossCurrencyRepaymentUnits({
        units,
        cashRate: conversion.rate,
        settlementRate: settlementConversion.rate,
        quantum: quantumOfCurrency(settlementCurrency),
      })
    : units;
  if (cross && cleared <= 0n) {
    throw new PostingRefused(
      422,
      "payroll_repayment_amount_invalid",
      `this repayment of ${renderLedgerUnits(units)} ${currency} is worth less than one minor unit of ${settlementCurrency} at ${date}'s rates`,
    );
  }
  const before = await receivableOutstanding(input.store, input.tenantId, settlement, id);
  if (cleared <= 0n || cleared > before) {
    throw new PostingRefused(
      409,
      "payroll_repayment_exceeds_outstanding",
      cross
        ? `the leaver owes ${renderLedgerUnits(before)} ${settlementCurrency} on this settlement, and this repayment of ${renderLedgerUnits(units)} ${currency} is worth ${renderLedgerUnits(cleared)} ${settlementCurrency} at ${date}'s rates`
        : `the leaver owes ${renderLedgerUnits(before)} ${currency} on this settlement, less than this repayment`,
      {
        outstanding: renderLedgerUnits(before),
        currency: settlementCurrency,
        ...(cross ? { repaysInSettlementCurrency: renderLedgerUnits(cleared) } : {}),
      },
    );
  }
  const booked = await bookedReceivable(input, settlement);
  const remaining = await remainingReceivableFunctional(input, settlement, booked, id);
  const codes =
    config.resolveAccountCodes !== undefined
      ? await config.resolveAccountCodes(input.tenantId)
      : {};
  const cash = await accountFor(input, codes, PAYROLL_ACCOUNT_SETTINGS.cash);
  const cashFunctional = convertUnits(units, conversion.rate, conversion.quantum);
  // The receivable is credited in its own currency; in the cross case at that currency's rate today.
  const creditFunctional = cross
    ? convertUnits(cleared, settlementConversion.rate, settlementConversion.quantum)
    : cashFunctional;
  const clearedFunctional = repaymentReceivableClearing({
    remainingFunctional: remaining,
    outstanding: before,
    units: cleared,
    quantum: await postingFunctionalQuantum(input, config.fx, settlementCurrency),
  });
  // Positive when the receivable carried more than its credit today: a loss.
  const difference = clearedFunctional - creditFunctional;
  // The cross case always needs the account: the two currencies meet on it (see below).
  const fx =
    difference === 0n && !cross
      ? null
      : await accountFor(input, codes, PAYROLL_ACCOUNT_SETTINGS.fxGainLoss);
  const actor = str(r, "updated_by");
  const stamp = actor === null ? {} : { created_by: actor, updated_by: actor };
  const entry = await createPostedEntry(
    input,
    "JournalEntry",
    {
      entry_number: endOfServiceRepaymentEntryNumber(id),
      entry_date: date,
      source: "payroll",
      state: "posted",
      memo:
        `Repayment ${id} of end of service settlement ${String(settlement["id"])} (${str(r, "method") ?? ""})` +
        (cross
          ? `: ${renderLedgerUnits(units)} ${currency} repaying ${renderLedgerUnits(cleared)} ${settlementCurrency}`
          : ""),
      posted_at: now,
      created_at: now,
      updated_at: now,
      ...stamp,
    },
    config.periods,
  );
  const entryId = String(entry["id"]);
  type Leg = { readonly debit: bigint; readonly credit: bigint };
  const line = (
    account: string,
    description: string,
    side: { readonly currency: string; readonly rate: ExactDecimal },
    amount: Leg,
    functional: Leg,
  ): Promise<EntityRecord> =>
    input.store.create(input.tenantId, "JournalLine", {
      journal_entry_id: entryId,
      ledger_account_id: account,
      description,
      debit: renderLedgerUnits(amount.debit),
      credit: renderLedgerUnits(amount.credit),
      currency: side.currency,
      fx_rate: rateWire(side.rate),
      functional_debit: renderLedgerUnits(functional.debit),
      functional_credit: renderLedgerUnits(functional.credit),
      created_at: now,
      updated_at: now,
      ...stamp,
    });
  const cashSide = { currency, rate: conversion.rate };
  const settlementSide = { currency: settlementCurrency, rate: settlementConversion.rate };
  await line(
    cash,
    "End of service award repaid by the leaver",
    cashSide,
    { debit: units, credit: 0n },
    { debit: cashFunctional, credit: 0n },
  );
  if (cross && fx !== null) {
    // Two currencies cannot meet on one line, and each currency's lines must balance on their own
    // (the journal guard checks each), so they meet on the realized FX account: the cash currency
    // leaves it at the cash's value and the settlement currency enters it at its own value today.
    // Its functional net is then the exchange result, and the pair below adds the booked difference.
    await line(
      fx,
      "End of service repayment — currency received",
      cashSide,
      { debit: 0n, credit: units },
      { debit: 0n, credit: cashFunctional },
    );
    await line(
      fx,
      "End of service repayment — currency repaid",
      settlementSide,
      { debit: cleared, credit: 0n },
      { debit: creditFunctional, credit: 0n },
    );
  }
  await line(
    booked.account,
    "End of service award owed back by the leaver, repaid",
    settlementSide,
    { debit: 0n, credit: cleared },
    { debit: 0n, credit: creditFunctional },
  );
  if (fx !== null && difference !== 0n) {
    const loss = difference > 0n;
    const abs = loss ? difference : -difference;
    // Functional-only lines: an exchange difference has no transaction amount for a rate to multiply.
    await line(
      booked.account,
      "End of service award owed back — exchange difference on repayment",
      settlementSide,
      { debit: 0n, credit: 0n },
      loss ? { debit: 0n, credit: abs } : { debit: abs, credit: 0n },
    );
    await line(
      fx,
      "Realized FX gain/loss on end of service repayment",
      settlementSide,
      { debit: 0n, credit: 0n },
      loss ? { debit: abs, credit: 0n } : { debit: 0n, credit: abs },
    );
  }
  await input.store.update(input.tenantId, PAYROLL_ENTITY.repayment, id, {
    settlement_amount: renderLedgerUnits(cleared),
    posted_by: actor,
    posted_at: now,
    journal_entry_id: entryId,
    updated_at: now,
  });
  await restampOutstanding(input, config, settlement, before - cleared);
}

/**
 * The settlement currency's rate into the functional currency on the repayment day, for a repayment
 * made in another currency (ADR-0661). Refused by name — `functional_currency_undeclared` — when the
 * tenant has not said what its functional currency is, because the posting rate lookup then answers
 * rate 1 for a pair it cannot find, and a cross-currency repayment converted at 1 would clear the
 * award one-for-one in two different currencies. With the currency declared, a missing rate is the
 * lookup's own `exchange_rate_unresolved`.
 */
async function crossCurrencyConversion(
  input: WriteEffectInput,
  config: PayrollConfig,
  settlementCurrency: string,
  date: string,
  id: string,
): Promise<{ readonly rate: ExactDecimal; readonly quantum: bigint }> {
  const fx = config.fx;
  // Only a declared currency counts: the lookup falls back to rate 1 whenever it has none, even
  // beside a configured default, and that fallback is exactly what must not happen here.
  const declared =
    fx?.resolveFunctionalCurrency !== undefined
      ? await fx.resolveFunctionalCurrency(input.tenantId)
      : undefined;
  if (fx === undefined || declared === undefined || declared.trim().length === 0) {
    throw new PostingRefused(
      409,
      "functional_currency_undeclared",
      "this repayment is in another currency than the settlement, and converting it needs the company's functional currency (defaults.currency), which is not set; set it, or record the repayment in the settlement's currency",
    );
  }
  return resolvePostingConversion(
    input,
    fx,
    {},
    settlementCurrency,
    date,
    `the settlement repaid by ${endOfServiceRepaymentEntryNumber(id)}`,
  );
}

/**
 * Reversing a posted repayment (`reverse`, ADR-0645): the mirror of its entry (Dr the receivable,
 * Cr cash), the original marked reversed, and the amount back on what the leaver owes.
 */
async function reverseRepayment(input: WriteEffectInput, config: PayrollConfig): Promise<void> {
  const id = input.id!;
  const r = input.after;
  const entryId = str(r, "journal_entry_id");
  const original =
    entryId === null ? null : await input.store.get(input.tenantId, "JournalEntry", entryId);
  if (entryId === null || original === null) {
    throw new PostingRefused(
      409,
      "payroll_repayment_not_posted",
      "this repayment has no posted entry to reverse",
    );
  }
  const settlement = await receivableSettlementOf(input);
  const lines = (
    await drainAll(
      input.store,
      input.tenantId,
      "JournalLine",
      [{ field: "journal_entry_id", op: "eq", value: entryId }],
      100,
      "the repayment's journal lines",
    )
  ).filter((l) => str(l, "journal_entry_id") === entryId);
  const actor = str(r, "updated_by");
  const mirrorId = await postMirror(
    input,
    config,
    { original, lines, fallbackNumber: endOfServiceRepaymentEntryNumber(id) },
    `Reversal of repayment ${id} of end of service settlement ${String(settlement["id"])}`,
    actor,
  );
  const now = nowIso(config);
  await input.store.update(input.tenantId, PAYROLL_ENTITY.repayment, id, {
    reversed_by: actor,
    reversed_at: now,
    reversal_entry_id: mirrorId,
    updated_at: now,
  });
  await restampOutstanding(
    input,
    config,
    settlement,
    await receivableOutstanding(input.store, input.tenantId, settlement, id),
  );
}

function entered(input: WriteEffectInput, state: string): boolean {
  return input.operation === "transition" && input.transitionTo === state && input.id !== null;
}

export function payrollEffects(config: PayrollConfig = {}): readonly WriteEffect[] {
  return [
    async (input) => {
      if (input.entity === PAYROLL_ENTITY.run) {
        if (entered(input, "calculated")) return calculateRun(input, config);
        if (entered(input, "approved")) {
          const now = nowIso(config);
          await input.store.update(input.tenantId, PAYROLL_ENTITY.run, input.id!, {
            approved_by: str(input.after, "updated_by"),
            approved_at: now,
            updated_at: now,
          });
          return;
        }
        if (entered(input, "draft")) {
          await input.store.update(input.tenantId, PAYROLL_ENTITY.run, input.id!, {
            approved_by: null,
            approved_at: null,
          });
          return;
        }
        if (entered(input, "posted")) return postRun(input, config);
        if (entered(input, "paid")) return payRun(input, config);
        if (entered(input, "reversed")) return reverseRun(input, config);
        return;
      }
      if (input.entity === PAYROLL_ENTITY.endOfService) {
        if (entered(input, "calculated")) return calculateEndOfService(input, config);
        if (entered(input, "approved")) {
          const now = nowIso(config);
          await input.store.update(input.tenantId, PAYROLL_ENTITY.endOfService, input.id!, {
            approved_by: str(input.after, "updated_by"),
            approved_at: now,
            updated_at: now,
          });
          return;
        }
        const from = str(input.before, "status");
        if (entered(input, "posted")) return postEndOfService(input, config);
        if (entered(input, "reversal_requested")) {
          const now = nowIso(config);
          await input.store.update(input.tenantId, PAYROLL_ENTITY.endOfService, input.id!, {
            reversal_requested_by: str(input.after, "updated_by"),
            reversal_requested_at: now,
            updated_at: now,
          });
          return;
        }
        if (entered(input, "paid")) {
          // Withdrawing a reversal request returns to `paid` without paying again.
          if (from === "reversal_requested") {
            await input.store.update(input.tenantId, PAYROLL_ENTITY.endOfService, input.id!, {
              reversal_requested_by: null,
              reversal_requested_at: null,
              updated_at: nowIso(config),
            });
            return;
          }
          return payEndOfService(input, config);
        }
        if (entered(input, "reversed")) {
          return from === "reversal_requested"
            ? reversePaidEndOfService(input, config)
            : reverseEndOfService(input, config);
        }
      }
      if (input.entity === PAYROLL_ENTITY.repayment) {
        if (entered(input, "posted")) return postRepayment(input, config);
        if (entered(input, "reversed")) return reverseRepayment(input, config);
      }
    },
  ];
}
