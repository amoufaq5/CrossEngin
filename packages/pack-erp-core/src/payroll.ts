import type { EntityPermissions, RoleDefinition } from "@crossengin/auth";
import type { EntityLifecycleWorkflow, Workflow } from "@crossengin/kernel/workflow";
import type { Entity, Relation } from "@crossengin/types/meta-schema";
import { ListViewSchema, type ListView, type ViewDeclaration } from "@crossengin/views";

/**
 * Payroll (ADR-0606): the records a company runs its payroll on, calculated by the jurisdiction
 * modules of `@crossengin/payroll` (GB, EG, SA, AE).
 *
 * A **PayrollProfile** is one employee's payroll facts — which jurisdiction pays them, their
 * nationality, how often they are paid, and the facts only that jurisdiction reads (a UK tax code, a
 * GOSI number), validated by the module on every write. A **PayComponent** is a line the company pays
 * or deducts (basic salary, housing allowance, a loan repayment) with the flags that put it into the
 * tax, social-insurance and pension bases; an **EmployeePayComponent** is the amount one employee
 * gets of one component, from a date. A **PayrollRun** is one jurisdiction's pay period for the
 * company; calculating it writes one **Payslip** per employee with its **PayslipLine**s, which nobody
 * may write by hand. A **GratuitySettlement** is a leaver's statutory end-of-service award.
 *
 * The rules — the calculation, the four-eyes approval, the ledger postings, the read-only payslips —
 * are guards and effects in `@crossengin/operate-runtime`'s `payroll.ts`, keyed on the names below.
 *
 * Salary figures are `commercial_sensitive` and personal facts `pii`, each with an explicit grant
 * (an ungranted classified field is readable by nobody, ADR-0339): payroll staff read and write them,
 * HR managers read them.
 */

const AUDITABLE = ["auditable"] as const;
export const PAYROLL_MODULE = "payroll";
export const PAYROLL_MODULE_ENGLISH = "Payroll";

export const PAYROLL_JURISDICTION_VALUES = ["GB", "EG", "SA", "AE"] as const;
export const PAY_FREQUENCY_VALUES = ["monthly", "weekly", "fortnightly", "four_weekly"] as const;
export const PAYROLL_RUN_STATES = [
  "draft",
  "calculated",
  "approved",
  "posted",
  "paid",
  "reversed",
] as const;
export const PAYSLIP_STATES = ["calculated", "refused", "posted", "paid", "reversed"] as const;
export const PAYSLIP_LINE_KINDS = [
  "earning",
  "deduction",
  "employer_contribution",
  "information",
] as const;
export const PAYSLIP_LIABILITIES = [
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
export const END_OF_SERVICE_REASON_VALUES = [
  "resignation",
  "termination_by_employer",
  "end_of_fixed_term",
  "retirement",
  "death_or_disability",
  "dismissal_for_cause",
] as const;
export const END_OF_SERVICE_STATES = [
  "draft",
  "calculated",
  "approved",
  "posted",
  "paid",
  "reversal_requested",
  "reversed",
] as const;

/**
 * A repayment of an award reversed to the employee receivable (ADR-0645): recorded as a draft, posted
 * by somebody other than whoever recorded it (Dr cash, Cr the receivable), and reversed — by somebody
 * other than whoever posted it — by mirroring that entry.
 */
export const END_OF_SERVICE_REPAYMENT_STATES = ["draft", "posted", "reversed"] as const;
/** How the leaver paid it back. Every method lands in the company's cash account. */
export const END_OF_SERVICE_REPAYMENT_METHODS = ["bank_transfer", "cheque", "cash"] as const;

const MONEY = { kind: "decimal", precision: 16, scale: 3, money: "transaction" } as const;
const SALARY = "commercial_sensitive" as const;

export const PAYROLL_PROFILE_ENTITY: Entity = {
  name: "PayrollProfile",
  module: PAYROLL_MODULE,
  traits: [...AUDITABLE],
  fields: [
    {
      name: "employee_id",
      type: { kind: "reference", target: "Employee" },
      required: true,
      unique: true,
    },
    {
      name: "jurisdiction",
      type: { kind: "enum", values: [...PAYROLL_JURISDICTION_VALUES] },
      required: true,
      indexed: true,
    },
    // ISO 3166-1 alpha-2, upper case: decides GOSI/GPSSA treatment and the Saudi/Emirati national rules.
    {
      name: "nationality",
      type: { kind: "text", maxLength: 2 },
      required: true,
      classification: "pii",
    },
    {
      name: "pay_frequency",
      type: { kind: "enum", values: [...PAY_FREQUENCY_VALUES] },
      required: true,
      default: { kind: "literal", value: "monthly" },
    },
    { name: "birth_date", type: { kind: "date" }, classification: "pii" },
    { name: "hire_date", type: { kind: "date" }, required: true },
    { name: "termination_date", type: { kind: "date" } },
    // What only this jurisdiction reads (a tax code, an insurance number), checked by its module on write.
    { name: "jurisdiction_facts", type: { kind: "json" }, required: true, classification: "pii" },
    // The employee's account (IBAN, agent routing code): what the salary transfer file carries.
    { name: "bank_facts", type: { kind: "json" }, classification: "pii" },
    // The year-to-date figures this employment starts the tax year from. A UK starter's P45 pay and
    // tax from a previous employer go under previous_employment_taxable_pay / _tax_paid: they count
    // for PAYE and are not this employment's figures to date on the FPS (ADR-0625).
    { name: "opening_year_to_date", type: { kind: "json" }, classification: SALARY },
    // The employee's own sign-in, which may open their payslips and is told when they are paid.
    // Checked on every write (ADR-0617): an active member of the company whose sign-in email is the
    // employee's work or personal email, and named by no other profile.
    { name: "user_id", type: { kind: "text", maxLength: 36 }, indexed: true },
    {
      name: "status",
      type: { kind: "enum", values: ["active", "inactive"] },
      required: true,
      default: { kind: "literal", value: "active" },
      indexed: true,
    },
  ],
  indexes: [{ fields: ["jurisdiction", "status"] }],
};

export const PAY_COMPONENT_ENTITY: Entity = {
  name: "PayComponent",
  module: PAYROLL_MODULE,
  traits: [...AUDITABLE],
  fields: [
    // Lower-case snake case, the code a payslip line carries (`basic`, `housing_allowance`).
    { name: "code", type: { kind: "text", maxLength: 64 }, required: true, unique: true },
    { name: "label", type: { kind: "text", maxLength: 200 }, required: true },
    { name: "kind", type: { kind: "enum", values: ["earning", "deduction"] }, required: true },
    // On an earning these put it into a base; on a deduction they take it off that base (salary sacrifice).
    {
      name: "taxable",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "insurable",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "pensionable",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "basic",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    { name: "jurisdiction", type: { kind: "enum", values: [...PAYROLL_JURISDICTION_VALUES] } },
    {
      name: "status",
      type: { kind: "enum", values: ["active", "inactive"] },
      required: true,
      default: { kind: "literal", value: "active" },
    },
  ],
  indexes: [{ fields: ["status"] }],
};

export const EMPLOYEE_PAY_COMPONENT_ENTITY: Entity = {
  name: "EmployeePayComponent",
  module: PAYROLL_MODULE,
  traits: [...AUDITABLE],
  fields: [
    {
      name: "profile_id",
      type: { kind: "reference", target: "PayrollProfile" },
      required: true,
      indexed: true,
    },
    {
      name: "component_id",
      type: { kind: "reference", target: "PayComponent" },
      required: true,
      indexed: true,
    },
    { name: "amount", type: { ...MONEY, min: 0 }, required: true, classification: SALARY },
    { name: "currency", type: { kind: "text", maxLength: 3 }, required: true },
    { name: "effective_from", type: { kind: "date" }, required: true },
    { name: "effective_to", type: { kind: "date" } },
    // The directorship these earnings are for (ADR-0655): its position (1 for the first) in the UK
    // profile's directorships. Read by the UK rules only, which decide earnings for a directorship
    // that ended before the tax year by CA44 paragraph 35 rather than paying them as ordinary pay.
    { name: "directorship", type: { kind: "integer", min: 1, max: 8 } },
  ],
  indexes: [{ fields: ["profile_id"] }],
};

export const PAYROLL_RUN_ENTITY: Entity = {
  name: "PayrollRun",
  module: PAYROLL_MODULE,
  traits: [...AUDITABLE],
  fields: [
    {
      name: "run_number",
      type: { kind: "text", maxLength: 50 },
      required: true,
      unique: true,
      default: {
        kind: "sequence",
        sequence: "erp.payroll_run",
        format: "PR-{YYYY}-{SEQ:5}",
        resetPeriod: "yearly",
      },
    },
    {
      name: "jurisdiction",
      type: { kind: "enum", values: [...PAYROLL_JURISDICTION_VALUES] },
      required: true,
      indexed: true,
    },
    {
      name: "pay_frequency",
      type: { kind: "enum", values: [...PAY_FREQUENCY_VALUES] },
      required: true,
      default: { kind: "literal", value: "monthly" },
    },
    { name: "period_start", type: { kind: "date" }, required: true, indexed: true },
    { name: "period_end", type: { kind: "date" }, required: true },
    { name: "pay_date", type: { kind: "date" }, required: true },
    {
      name: "status",
      type: { kind: "enum", values: [...PAYROLL_RUN_STATES] },
      required: true,
      default: { kind: "literal", value: "draft" },
      indexed: true,
    },
    // Stamped by the calculation: the jurisdiction's tax year and period, and its currency.
    { name: "tax_year", type: { kind: "text", maxLength: 16 } },
    { name: "period_number", type: { kind: "integer", min: 1, max: 53 } },
    { name: "currency", type: { kind: "text", maxLength: 3 } },
    { name: "payslip_count", type: { kind: "integer", min: 0 } },
    { name: "refused_count", type: { kind: "integer", min: 0 } },
    { name: "gross_total", type: MONEY, classification: SALARY },
    { name: "deductions_total", type: MONEY, classification: SALARY },
    { name: "net_total", type: MONEY, classification: SALARY },
    { name: "employer_cost_total", type: MONEY, classification: SALARY },
    { name: "calculated_by", type: { kind: "text", maxLength: 64 } },
    { name: "calculated_at", type: { kind: "datetime" } },
    { name: "approved_by", type: { kind: "text", maxLength: 64 } },
    { name: "approved_at", type: { kind: "datetime" } },
    { name: "journal_entry_id", type: { kind: "reference", target: "JournalEntry" } },
    { name: "payment_entry_id", type: { kind: "reference", target: "JournalEntry" } },
    { name: "reversal_entry_id", type: { kind: "reference", target: "JournalEntry" } },
    { name: "paid_at", type: { kind: "datetime" } },
    { name: "notes", type: { kind: "long_text" } },
  ],
  indexes: [{ fields: ["jurisdiction", "period_start"] }, { fields: ["status"] }],
};

export const PAYSLIP_ENTITY: Entity = {
  name: "Payslip",
  module: PAYROLL_MODULE,
  traits: [...AUDITABLE],
  fields: [
    {
      name: "run_id",
      type: { kind: "reference", target: "PayrollRun" },
      required: true,
      indexed: true,
    },
    {
      name: "profile_id",
      type: { kind: "reference", target: "PayrollProfile" },
      required: true,
      indexed: true,
    },
    {
      name: "employee_id",
      type: { kind: "reference", target: "Employee" },
      required: true,
      indexed: true,
    },
    {
      name: "status",
      type: { kind: "enum", values: [...PAYSLIP_STATES] },
      required: true,
      indexed: true,
    },
    // A module's named refusal: why this employee could not be calculated, which blocks approval.
    { name: "refusal_code", type: { kind: "text", maxLength: 64 } },
    { name: "refusal_detail", type: { kind: "long_text" }, classification: SALARY },
    { name: "rule_set_id", type: { kind: "text", maxLength: 64 } },
    { name: "rule_set_verified", type: { kind: "boolean" } },
    { name: "currency", type: { kind: "text", maxLength: 3 }, required: true },
    { name: "gross", type: MONEY, classification: SALARY },
    { name: "deductions_total", type: MONEY, classification: SALARY },
    { name: "net", type: MONEY, classification: SALARY },
    { name: "employer_cost", type: MONEY, classification: SALARY },
    { name: "tax_year", type: { kind: "text", maxLength: 16 } },
    { name: "period_start", type: { kind: "date" }, required: true },
    { name: "period_end", type: { kind: "date" }, required: true, indexed: true },
    { name: "pay_date", type: { kind: "date" }, required: true },
    // The year-to-date figures after this period, carried into the next payslip of the tax year.
    { name: "year_to_date", type: { kind: "json" }, classification: SALARY },
    { name: "warnings", type: { kind: "json" }, classification: SALARY },
    { name: "paid_at", type: { kind: "datetime" } },
    // What a statutory filing reports the payment under, frozen at calculation (ADR-0625): the UK
    // tax code, NI letter and RTI facts, starter and director details, NI figures per letter; the
    // Saudi worker ID and GOSI coverage, the Emirati person code and pension law, the Egyptian
    // insurance and tax treatment (ADR-0643).
    { name: "filing_facts", type: { kind: "json" }, classification: "pii" },
  ],
  indexes: [{ fields: ["run_id"] }, { fields: ["profile_id", "period_end"] }],
};

export const PAYSLIP_LINE_ENTITY: Entity = {
  name: "PayslipLine",
  module: PAYROLL_MODULE,
  traits: [...AUDITABLE],
  fields: [
    {
      name: "payslip_id",
      type: { kind: "reference", target: "Payslip" },
      required: true,
      indexed: true,
    },
    { name: "line_number", type: { kind: "integer", min: 1 }, required: true },
    { name: "code", type: { kind: "text", maxLength: 64 }, required: true },
    { name: "label", type: { kind: "text", maxLength: 200 }, required: true },
    { name: "kind", type: { kind: "enum", values: [...PAYSLIP_LINE_KINDS] }, required: true },
    // Signed: a tax refund is a negative deduction.
    { name: "amount", type: MONEY, required: true, classification: SALARY },
    { name: "currency", type: { kind: "text", maxLength: 3 }, required: true },
    {
      name: "statutory",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "basic",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    { name: "liability", type: { kind: "enum", values: [...PAYSLIP_LIABILITIES] } },
    { name: "basis", type: { kind: "long_text" }, classification: SALARY },
    // An entered line's income-tax and social-insurance treatment as calculated (ADR-0625), which a
    // filing reads to tell untaxed payments and deductions from net pay; empty on a statutory line.
    { name: "taxable", type: { kind: "boolean" } },
    { name: "insurable", type: { kind: "boolean" } },
  ],
  indexes: [{ fields: ["payslip_id"] }],
};

export const END_OF_SERVICE_SETTLEMENT_ENTITY: Entity = {
  name: "GratuitySettlement",
  module: PAYROLL_MODULE,
  traits: [...AUDITABLE],
  fields: [
    {
      name: "profile_id",
      type: { kind: "reference", target: "PayrollProfile" },
      required: true,
      indexed: true,
    },
    { name: "termination_date", type: { kind: "date" }, required: true },
    {
      name: "reason",
      type: { kind: "enum", values: [...END_OF_SERVICE_REASON_VALUES] },
      required: true,
    },
    {
      name: "last_basic_monthly",
      type: { ...MONEY, min: 0 },
      required: true,
      classification: SALARY,
    },
    {
      name: "last_monthly_wage",
      type: { ...MONEY, min: 0 },
      required: true,
      classification: SALARY,
    },
    {
      name: "unpaid_leave_days",
      type: { kind: "integer", min: 0 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    { name: "currency", type: { kind: "text", maxLength: 3 }, required: true },
    {
      name: "status",
      type: { kind: "enum", values: [...END_OF_SERVICE_STATES] },
      required: true,
      default: { kind: "literal", value: "draft" },
      indexed: true,
    },
    // Stamped by the calculation.
    { name: "amount", type: MONEY, classification: SALARY },
    { name: "basis", type: { kind: "long_text" }, classification: SALARY },
    { name: "rule_set_id", type: { kind: "text", maxLength: 64 } },
    { name: "rule_set_verified", type: { kind: "boolean" } },
    { name: "calculated_by", type: { kind: "text", maxLength: 64 } },
    { name: "calculated_at", type: { kind: "datetime" } },
    { name: "approved_by", type: { kind: "text", maxLength: 64 } },
    { name: "approved_at", type: { kind: "datetime" } },
    // Stamped by posting, paying and reversing the award (ADR-0617).
    { name: "journal_entry_id", type: { kind: "reference", target: "JournalEntry" } },
    { name: "payment_entry_id", type: { kind: "reference", target: "JournalEntry" } },
    { name: "reversal_entry_id", type: { kind: "reference", target: "JournalEntry" } },
    { name: "paid_at", type: { kind: "datetime" } },
    // Stamped by asking to reverse a paid award and by reversing it (ADR-0626).
    { name: "reversal_requested_by", type: { kind: "text", maxLength: 64 } },
    { name: "reversal_requested_at", type: { kind: "datetime" } },
    { name: "payment_reversal_entry_id", type: { kind: "reference", target: "JournalEntry" } },
    // How a paid award being reversed was recovered (ADR-0635): `receivable` debits the employee
    // receivable (the leaver owes it back), `repaid` debits cash (it is back in the bank). Set on the
    // paid settlement before `request_reversal`, which refuses without it; frozen once asked.
    {
      name: "reversal_recovery",
      type: { kind: "enum", values: ["receivable", "repaid"] },
    },
    // What the leaver still owes of an award reversed to the receivable (ADR-0645): the award, less
    // every posted repayment. Stamped by the server when the reversal posts and whenever a repayment
    // is posted or reversed; empty for any other settlement.
    { name: "receivable_outstanding", type: MONEY, classification: SALARY },
    // What the calculation read and decided, frozen with the award (ADR-0653): the profile's facts,
    // the award's inputs and the identity the payment file reports. Its postings and payment file read
    // this, never the profile. Holds the national ID or iqama, so it is `pii`.
    { name: "calculation_facts", type: { kind: "json" }, classification: "pii" },
  ],
  indexes: [{ fields: ["profile_id"] }],
};

export const END_OF_SERVICE_REPAYMENT_ENTITY: Entity = {
  name: "GratuityRepayment",
  module: PAYROLL_MODULE,
  traits: [...AUDITABLE],
  fields: [
    {
      name: "settlement_id",
      type: { kind: "reference", target: "GratuitySettlement" },
      required: true,
      indexed: true,
    },
    { name: "amount", type: { ...MONEY, min: 0 }, required: true, classification: SALARY },
    { name: "currency", type: { kind: "text", maxLength: 3 }, required: true },
    // What the repayment repaid of the award, in the settlement's currency: its amount when it is in
    // that currency, else its amount at the repayment day's rates (ADR-0661). Stamped by posting.
    // Not money-marked: a "transaction" marker means the record's own `currency`, and this figure
    // is in the settlement's, which a repayment made in another currency does not share.
    {
      name: "settlement_amount",
      type: { kind: "decimal", precision: 16, scale: 3 },
      classification: SALARY,
    },
    { name: "repaid_on", type: { kind: "date" }, required: true },
    {
      name: "method",
      type: { kind: "enum", values: [...END_OF_SERVICE_REPAYMENT_METHODS] },
      required: true,
    },
    { name: "reference", type: { kind: "text", maxLength: 140 } },
    {
      name: "status",
      type: { kind: "enum", values: [...END_OF_SERVICE_REPAYMENT_STATES] },
      required: true,
      default: { kind: "literal", value: "draft" },
      indexed: true,
    },
    // Stamped by posting and reversing the repayment.
    { name: "posted_by", type: { kind: "text", maxLength: 64 } },
    { name: "posted_at", type: { kind: "datetime" } },
    { name: "journal_entry_id", type: { kind: "reference", target: "JournalEntry" } },
    { name: "reversed_by", type: { kind: "text", maxLength: 64 } },
    { name: "reversed_at", type: { kind: "datetime" } },
    { name: "reversal_entry_id", type: { kind: "reference", target: "JournalEntry" } },
  ],
  indexes: [{ fields: ["settlement_id"] }],
};

export const ERP_CORE_PAYROLL_ENTITIES: readonly Entity[] = [
  PAYROLL_PROFILE_ENTITY,
  PAY_COMPONENT_ENTITY,
  EMPLOYEE_PAY_COMPONENT_ENTITY,
  PAYROLL_RUN_ENTITY,
  PAYSLIP_ENTITY,
  PAYSLIP_LINE_ENTITY,
  END_OF_SERVICE_SETTLEMENT_ENTITY,
  END_OF_SERVICE_REPAYMENT_ENTITY,
];

function m2o(
  from: string,
  field: string,
  to: string,
  onDelete: "restrict" | "cascade" | "set_null",
): Relation {
  return { kind: "many_to_one", from, field, to, onDelete };
}

export const ERP_CORE_PAYROLL_RELATIONS: readonly Relation[] = [
  m2o("PayrollProfile", "employee_id", "Employee", "restrict"),
  m2o("EmployeePayComponent", "profile_id", "PayrollProfile", "cascade"),
  m2o("EmployeePayComponent", "component_id", "PayComponent", "restrict"),
  m2o("PayrollRun", "journal_entry_id", "JournalEntry", "restrict"),
  m2o("PayrollRun", "payment_entry_id", "JournalEntry", "restrict"),
  m2o("PayrollRun", "reversal_entry_id", "JournalEntry", "restrict"),
  m2o("Payslip", "run_id", "PayrollRun", "cascade"),
  m2o("Payslip", "profile_id", "PayrollProfile", "restrict"),
  m2o("Payslip", "employee_id", "Employee", "restrict"),
  m2o("PayslipLine", "payslip_id", "Payslip", "cascade"),
  m2o("GratuitySettlement", "profile_id", "PayrollProfile", "restrict"),
  m2o("GratuitySettlement", "journal_entry_id", "JournalEntry", "restrict"),
  m2o("GratuitySettlement", "payment_entry_id", "JournalEntry", "restrict"),
  m2o("GratuitySettlement", "reversal_entry_id", "JournalEntry", "restrict"),
  m2o("GratuitySettlement", "payment_reversal_entry_id", "JournalEntry", "restrict"),
  m2o("GratuityRepayment", "settlement_id", "GratuitySettlement", "restrict"),
  m2o("GratuityRepayment", "journal_entry_id", "JournalEntry", "restrict"),
  m2o("GratuityRepayment", "reversal_entry_id", "JournalEntry", "restrict"),
];

export const ROLE_PAYROLL_OFFICER: RoleDefinition = {
  name: "payroll_officer",
  label: { en: "Payroll Officer", ar: "مسؤول الرواتب" },
  description:
    "Keeps employees' payroll profiles and pay components, calculates, approves, posts and pays payroll runs, and settles end of service.",
};

// ---- permissions ------------------------------------------------------------------------------

/** Who runs payroll. */
export const PAYROLL_WRITERS = ["erp_admin", "payroll_officer"];
/** Who may read pay: payroll staff, and HR managers. */
export const PAYROLL_READERS = ["erp_admin", "payroll_officer", "hr_manager"];

const PAY_FIELD = { read: { roles: PAYROLL_READERS }, update: { roles: PAYROLL_WRITERS } };
// An explicit empty write grant, not an absent one: with no classified write mask, a field with no
// `update` arm is writable by anyone who may update the entity, and the boot survey says so.
const PAY_FIELD_READ_ONLY = { read: { roles: PAYROLL_READERS }, update: { roles: [] as string[] } };

export const PAYROLL_PROFILE_PERMISSIONS: EntityPermissions = {
  list: { roles: PAYROLL_READERS },
  read: { roles: PAYROLL_READERS },
  create: { roles: PAYROLL_WRITERS },
  update: { roles: PAYROLL_WRITERS },
  delete: { roles: ["erp_admin"] },
  fields: {
    nationality: PAY_FIELD,
    birth_date: PAY_FIELD,
    jurisdiction_facts: PAY_FIELD,
    bank_facts: PAY_FIELD,
    opening_year_to_date: PAY_FIELD,
  },
};

export const PAY_COMPONENT_PERMISSIONS: EntityPermissions = {
  list: { roles: PAYROLL_READERS },
  read: { roles: PAYROLL_READERS },
  create: { roles: PAYROLL_WRITERS },
  update: { roles: PAYROLL_WRITERS },
  delete: { roles: PAYROLL_WRITERS },
};

export const EMPLOYEE_PAY_COMPONENT_PERMISSIONS: EntityPermissions = {
  list: { roles: PAYROLL_READERS },
  read: { roles: PAYROLL_READERS },
  create: { roles: PAYROLL_WRITERS },
  update: { roles: PAYROLL_WRITERS },
  delete: { roles: PAYROLL_WRITERS },
  fields: { amount: PAY_FIELD },
};

export const PAYROLL_RUN_PERMISSIONS: EntityPermissions = {
  list: { roles: PAYROLL_READERS },
  read: { roles: PAYROLL_READERS },
  create: { roles: PAYROLL_WRITERS },
  update: { roles: PAYROLL_WRITERS },
  delete: { roles: PAYROLL_WRITERS },
  transitions: {
    calculate: { roles: PAYROLL_WRITERS },
    approve: { roles: PAYROLL_WRITERS },
    reopen: { roles: PAYROLL_WRITERS },
    post: { roles: PAYROLL_WRITERS },
    pay: { roles: PAYROLL_WRITERS },
    reverse: { roles: PAYROLL_WRITERS },
  },
  // Stamped by the calculation (a client body naming one is refused, ADR-0421); the update arm is
  // the entity's writers, as for every stamped figure in the pack.
  fields: {
    gross_total: PAY_FIELD,
    deductions_total: PAY_FIELD,
    net_total: PAY_FIELD,
    employer_cost_total: PAY_FIELD,
  },
};

/** Payslips are written by the calculation alone: no role may create, change or remove one. */
export const PAYSLIP_PERMISSIONS: EntityPermissions = {
  list: { roles: PAYROLL_READERS },
  read: { roles: PAYROLL_READERS },
  fields: {
    refusal_detail: PAY_FIELD_READ_ONLY,
    gross: PAY_FIELD_READ_ONLY,
    deductions_total: PAY_FIELD_READ_ONLY,
    net: PAY_FIELD_READ_ONLY,
    employer_cost: PAY_FIELD_READ_ONLY,
    year_to_date: PAY_FIELD_READ_ONLY,
    warnings: PAY_FIELD_READ_ONLY,
    filing_facts: PAY_FIELD_READ_ONLY,
  },
};

export const PAYSLIP_LINE_PERMISSIONS: EntityPermissions = {
  list: { roles: PAYROLL_READERS },
  read: { roles: PAYROLL_READERS },
  fields: { amount: PAY_FIELD_READ_ONLY, basis: PAY_FIELD_READ_ONLY },
};

export const END_OF_SERVICE_SETTLEMENT_PERMISSIONS: EntityPermissions = {
  list: { roles: PAYROLL_READERS },
  read: { roles: PAYROLL_READERS },
  create: { roles: PAYROLL_WRITERS },
  update: { roles: PAYROLL_WRITERS },
  delete: { roles: PAYROLL_WRITERS },
  transitions: {
    calculate: { roles: PAYROLL_WRITERS },
    approve: { roles: PAYROLL_WRITERS },
    reopen: { roles: PAYROLL_WRITERS },
    post: { roles: PAYROLL_WRITERS },
    pay: { roles: PAYROLL_WRITERS },
    request_reversal: { roles: PAYROLL_WRITERS },
    withdraw_reversal: { roles: PAYROLL_WRITERS },
    reverse: { roles: PAYROLL_WRITERS },
  },
  fields: {
    last_basic_monthly: PAY_FIELD,
    last_monthly_wage: PAY_FIELD,
    amount: PAY_FIELD,
    basis: PAY_FIELD,
    // Stamped by the server alone (an effect stamp, refused on any client write as `amount` and
    // `basis` are); the grant is the same, so the readers and writers of the settlement see it.
    receivable_outstanding: PAY_FIELD,
    calculation_facts: PAY_FIELD,
  },
};

export const END_OF_SERVICE_REPAYMENT_PERMISSIONS: EntityPermissions = {
  list: { roles: PAYROLL_READERS },
  read: { roles: PAYROLL_READERS },
  create: { roles: PAYROLL_WRITERS },
  update: { roles: PAYROLL_WRITERS },
  delete: { roles: PAYROLL_WRITERS },
  transitions: {
    post: { roles: PAYROLL_WRITERS },
    reverse: { roles: PAYROLL_WRITERS },
  },
  // `settlement_amount` is stamped by posting alone (an effect stamp, refused on any client write);
  // the grant matches `amount`'s, so whoever reads the repayment reads what it repaid.
  fields: { amount: PAY_FIELD, settlement_amount: PAY_FIELD },
};

export const ERP_CORE_PAYROLL_PERMISSIONS: Readonly<Record<string, EntityPermissions>> = {
  PayrollProfile: PAYROLL_PROFILE_PERMISSIONS,
  PayComponent: PAY_COMPONENT_PERMISSIONS,
  EmployeePayComponent: EMPLOYEE_PAY_COMPONENT_PERMISSIONS,
  PayrollRun: PAYROLL_RUN_PERMISSIONS,
  Payslip: PAYSLIP_PERMISSIONS,
  PayslipLine: PAYSLIP_LINE_PERMISSIONS,
  GratuitySettlement: END_OF_SERVICE_SETTLEMENT_PERMISSIONS,
  GratuityRepayment: END_OF_SERVICE_REPAYMENT_PERMISSIONS,
};

// ---- lifecycles -------------------------------------------------------------------------------

const permit = (entity: string, transition: string) => [
  { kind: "permission" as const, permission: `${entity}.transition.${transition}` },
];

/**
 * A run is calculated (again, while nothing is approved), approved by somebody other than whoever
 * calculated it, posted to the ledger, and paid. Reopening it sends it back to draft before it is
 * posted; a posted run is undone by reversing it, which posts the mirrored entry.
 */
export const PAYROLL_RUN_LIFECYCLE_WORKFLOW: EntityLifecycleWorkflow = {
  kind: "entityLifecycle",
  entity: "PayrollRun",
  stateField: "status",
  initialState: "draft",
  states: [
    { name: "draft", label: { en: "Draft" }, category: "active" },
    { name: "calculated", label: { en: "Calculated" }, category: "active" },
    { name: "approved", label: { en: "Approved" }, category: "active" },
    { name: "posted", label: { en: "Posted" }, category: "active" },
    { name: "paid", label: { en: "Paid" }, category: "terminal" },
    { name: "reversed", label: { en: "Reversed" }, category: "terminal" },
  ],
  transitions: [
    {
      name: "calculate",
      from: ["draft", "calculated"],
      to: "calculated",
      trigger: { kind: "userAction" },
      guards: permit("PayrollRun", "calculate"),
    },
    {
      name: "approve",
      from: "calculated",
      to: "approved",
      trigger: { kind: "userAction" },
      guards: permit("PayrollRun", "approve"),
    },
    {
      name: "reopen",
      from: ["calculated", "approved"],
      to: "draft",
      trigger: { kind: "userAction" },
      guards: permit("PayrollRun", "reopen"),
    },
    {
      name: "post",
      from: "approved",
      to: "posted",
      trigger: { kind: "userAction" },
      guards: permit("PayrollRun", "post"),
    },
    {
      name: "pay",
      from: "posted",
      to: "paid",
      trigger: { kind: "userAction" },
      guards: permit("PayrollRun", "pay"),
    },
    {
      name: "reverse",
      from: "posted",
      to: "reversed",
      trigger: { kind: "userAction" },
      guards: permit("PayrollRun", "reverse"),
    },
  ],
};

/**
 * A settlement is calculated, approved by somebody other than whoever calculated it, posted to the
 * ledger (Dr end of service expense, Cr the end of service provision, ADR-0617) and paid from the
 * bank. A posted settlement that was wrong is reversed, which posts the mirrored entry; it is then
 * settled again as a new record. A paid one is reversed in two steps by two people (ADR-0626): one
 * asks (`request_reversal`), having said on the paid settlement whether the leaver has repaid it
 * (`reversal_recovery`, ADR-0635), and another reverses, which undoes the payment (to cash if repaid,
 * to the employee receivable if not) and then mirrors the award; the request can be withdrawn. A profile holds one settlement that is not reversed at a time.
 */
export const END_OF_SERVICE_LIFECYCLE_WORKFLOW: EntityLifecycleWorkflow = {
  kind: "entityLifecycle",
  entity: "GratuitySettlement",
  stateField: "status",
  initialState: "draft",
  states: [
    { name: "draft", label: { en: "Draft" }, category: "active" },
    { name: "calculated", label: { en: "Calculated" }, category: "active" },
    { name: "approved", label: { en: "Approved" }, category: "active" },
    { name: "posted", label: { en: "Posted" }, category: "active" },
    { name: "paid", label: { en: "Paid" }, category: "active" },
    { name: "reversal_requested", label: { en: "Reversal requested" }, category: "active" },
    { name: "reversed", label: { en: "Reversed" }, category: "terminal" },
  ],
  transitions: [
    {
      name: "calculate",
      from: ["draft", "calculated"],
      to: "calculated",
      trigger: { kind: "userAction" },
      guards: permit("GratuitySettlement", "calculate"),
    },
    {
      name: "approve",
      from: "calculated",
      to: "approved",
      trigger: { kind: "userAction" },
      guards: permit("GratuitySettlement", "approve"),
    },
    {
      name: "reopen",
      from: "calculated",
      to: "draft",
      trigger: { kind: "userAction" },
      guards: permit("GratuitySettlement", "reopen"),
    },
    {
      name: "post",
      from: "approved",
      to: "posted",
      trigger: { kind: "userAction" },
      guards: permit("GratuitySettlement", "post"),
    },
    {
      name: "pay",
      from: "posted",
      to: "paid",
      trigger: { kind: "userAction" },
      guards: permit("GratuitySettlement", "pay"),
    },
    {
      name: "request_reversal",
      from: "paid",
      to: "reversal_requested",
      trigger: { kind: "userAction" },
      guards: permit("GratuitySettlement", "request_reversal"),
    },
    {
      name: "withdraw_reversal",
      from: "reversal_requested",
      to: "paid",
      trigger: { kind: "userAction" },
      guards: permit("GratuitySettlement", "withdraw_reversal"),
    },
    {
      name: "reverse",
      from: ["posted", "reversal_requested"],
      to: "reversed",
      trigger: { kind: "userAction" },
      guards: permit("GratuitySettlement", "reverse"),
    },
  ],
};

/**
 * A repayment of an award reversed to the employee receivable (ADR-0645) is recorded as a draft,
 * posted by somebody other than whoever recorded it (Dr cash, Cr the employee receivable, never more
 * than the leaver still owes), and reversed — by somebody other than whoever posted it — by
 * mirroring that entry, which puts the amount back on what is owed.
 */
export const END_OF_SERVICE_REPAYMENT_LIFECYCLE_WORKFLOW: EntityLifecycleWorkflow = {
  kind: "entityLifecycle",
  entity: "GratuityRepayment",
  stateField: "status",
  initialState: "draft",
  states: [
    { name: "draft", label: { en: "Draft" }, category: "active" },
    { name: "posted", label: { en: "Posted" }, category: "active" },
    { name: "reversed", label: { en: "Reversed" }, category: "terminal" },
  ],
  transitions: [
    {
      name: "post",
      from: "draft",
      to: "posted",
      trigger: { kind: "userAction" },
      guards: permit("GratuityRepayment", "post"),
    },
    {
      name: "reverse",
      from: "posted",
      to: "reversed",
      trigger: { kind: "userAction" },
      guards: permit("GratuityRepayment", "reverse"),
    },
  ],
};

export const ERP_CORE_PAYROLL_WORKFLOWS: Readonly<Record<string, Workflow>> = {
  payroll_run_lifecycle: PAYROLL_RUN_LIFECYCLE_WORKFLOW,
  end_of_service_lifecycle: END_OF_SERVICE_LIFECYCLE_WORKFLOW,
  end_of_service_repayment_lifecycle: END_OF_SERVICE_REPAYMENT_LIFECYCLE_WORKFLOW,
};

// ---- views ------------------------------------------------------------------------------------

function listView(input: {
  entity: string;
  label: string;
  sortField: string;
  sortDir?: "asc" | "desc";
  columns: readonly { readonly field: string; readonly label: string }[];
}): ListView {
  return ListViewSchema.parse({
    kind: "list",
    entity: input.entity,
    label: { en: input.label },
    permissions: "inherit",
    sort: [{ field: input.sortField, direction: input.sortDir ?? "asc" }],
    columns: input.columns.map((c) => ({ field: c.field, label: { en: c.label } })),
    pageSize: 50,
    exportFormats: ["csv", "xlsx"],
  });
}

// A view's columns are what a list may be filtered and sorted by, so they carry the references the
// payroll pages filter on (a run's payslips, a payslip's lines, a profile's components) and no salary
// figure: a sortable classified field would put its value into the page cursor (ADR-0357).
export const ERP_CORE_PAYROLL_VIEWS: Readonly<Record<string, ViewDeclaration>> = {
  "payroll_profile.list": listView({
    entity: "PayrollProfile",
    label: "Payroll profiles",
    sortField: "created_at",
    sortDir: "desc",
    columns: [
      { field: "employee_id", label: "Employee" },
      { field: "jurisdiction", label: "Jurisdiction" },
      { field: "pay_frequency", label: "Pay frequency" },
      { field: "hire_date", label: "Hire date" },
      { field: "user_id", label: "Sign-in" },
      { field: "status", label: "Status" },
    ],
  }),
  "pay_component.list": listView({
    entity: "PayComponent",
    label: "Pay components",
    sortField: "code",
    columns: [
      { field: "code", label: "Code" },
      { field: "label", label: "Label" },
      { field: "kind", label: "Kind" },
      { field: "jurisdiction", label: "Jurisdiction" },
      { field: "status", label: "Status" },
    ],
  }),
  "employee_pay_component.list": listView({
    entity: "EmployeePayComponent",
    label: "Employee pay components",
    sortField: "effective_from",
    columns: [
      { field: "profile_id", label: "Payroll profile" },
      { field: "component_id", label: "Component" },
      { field: "currency", label: "Currency" },
      { field: "effective_from", label: "Effective from" },
      { field: "effective_to", label: "Effective to" },
    ],
  }),
  "payroll_run.list": listView({
    entity: "PayrollRun",
    label: "Payroll runs",
    sortField: "period_start",
    sortDir: "desc",
    columns: [
      { field: "run_number", label: "Run" },
      { field: "jurisdiction", label: "Jurisdiction" },
      { field: "pay_frequency", label: "Pay frequency" },
      { field: "period_start", label: "Period start" },
      { field: "period_end", label: "Period end" },
      { field: "pay_date", label: "Pay date" },
      { field: "status", label: "Status" },
    ],
  }),
  "payslip.list": listView({
    entity: "Payslip",
    label: "Payslips",
    sortField: "period_end",
    sortDir: "desc",
    columns: [
      { field: "run_id", label: "Run" },
      { field: "employee_id", label: "Employee" },
      { field: "profile_id", label: "Payroll profile" },
      { field: "status", label: "Status" },
      { field: "refusal_code", label: "Refusal" },
      { field: "rule_set_id", label: "Rule set" },
      { field: "period_end", label: "Period end" },
    ],
  }),
  "payslip_line.list": listView({
    entity: "PayslipLine",
    label: "Payslip lines",
    sortField: "line_number",
    columns: [
      { field: "payslip_id", label: "Payslip" },
      { field: "line_number", label: "Line" },
      { field: "code", label: "Code" },
      { field: "label", label: "Label" },
      { field: "kind", label: "Kind" },
      { field: "liability", label: "Liability" },
    ],
  }),
  "end_of_service_settlement.list": listView({
    entity: "GratuitySettlement",
    label: "End of service settlements",
    sortField: "termination_date",
    sortDir: "desc",
    columns: [
      { field: "profile_id", label: "Payroll profile" },
      { field: "termination_date", label: "Termination date" },
      { field: "reason", label: "Reason" },
      { field: "status", label: "Status" },
      { field: "rule_set_id", label: "Rule set" },
    ],
  }),
  "end_of_service_repayment.list": listView({
    entity: "GratuityRepayment",
    label: "End of service repayments",
    sortField: "repaid_on",
    sortDir: "desc",
    columns: [
      { field: "settlement_id", label: "Settlement" },
      { field: "repaid_on", label: "Repaid on" },
      { field: "method", label: "Method" },
      { field: "currency", label: "Currency" },
      { field: "status", label: "Status" },
    ],
  }),
};

// ---- labels -----------------------------------------------------------------------------------

/** The entities that carry a payroll jurisdiction. */
const JURISDICTION_ENTITIES = ["PayrollProfile", "PayComponent", "PayrollRun"] as const;

/**
 * A jurisdiction's labels, scoped to each entity carrying one: the generic `value.AE` already means
 * a reverse-charge tax category and `field.jurisdiction` a tax jurisdiction, so payroll says its own
 * on its own entities.
 */
function jurisdictionLabels(
  names: Readonly<Record<string, string>>,
  field: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entity of JURISDICTION_ENTITIES) {
    out[`entity.${entity}.field.jurisdiction`] = field;
    for (const [code, name] of Object.entries(names))
      out[`entity.${entity}.field.jurisdiction.value.${code}`] = name;
  }
  return out;
}

const JURISDICTION_LABELS_AR = jurisdictionLabels(
  {
    GB: "المملكة المتحدة",
    EG: "مصر",
    SA: "المملكة العربية السعودية",
    AE: "الإمارات العربية المتحدة",
  },
  "دولة الرواتب",
);

/**
 * English for the keys a key alone derives badly: a jurisdiction value is a country code, which
 * `derivedEnglishLabel` would title-case into "Gb", and the field is a payroll country rather than
 * the tax jurisdiction `field.jurisdiction` means elsewhere.
 */
export const PAYROLL_ENGLISH_LABELS: Readonly<Record<string, string>> = {
  "module.payroll": PAYROLL_MODULE_ENGLISH,
  ...jurisdictionLabels(
    { GB: "United Kingdom", EG: "Egypt", SA: "Saudi Arabia", AE: "United Arab Emirates" },
    "Payroll country",
  ),
  // The generic keys no other entity uses; `value.AE` is a tax category's and keeps its own English.
  "value.GB": "United Kingdom",
  "value.EG": "Egypt",
  "value.SA": "Saudi Arabia",
  // The entity is named for the Gulf award it computes; a person reads it by the statute's own words.
  "entity.GratuitySettlement": "End-of-service settlements",
  "entity.GratuitySettlement.singular": "End-of-service settlement",
  "field.reversal_recovery": "Recovery of the amount paid",
  "field.calculation_facts": "Facts at calculation",
  "value.receivable": "Owed back by the leaver",
  "value.repaid": "Already repaid",
  "entity.GratuityRepayment": "End-of-service repayments",
  "entity.GratuityRepayment.singular": "End-of-service repayment",
  "field.receivable_outstanding": "Still owed by the leaver",
  "field.settlement_amount": "Repaid in the settlement's currency",
  "field.directorship": "For directorship (number)",
};

/**
 * The Arabic for every label key payroll adds that ERP Core did not already carry. Keys core already
 * labels (`field.status`, `value.draft`, `transition.approve`, …) are absent, so this bundle relabels
 * nothing; where a generic word does not agree with a payroll noun the key is entity-scoped.
 */
export const PAYROLL_ARABIC_LABELS: Readonly<Record<string, string>> = {
  "module.payroll": "الرواتب",
  "entity.PayrollProfile": "ملفات الرواتب",
  "entity.PayrollProfile.singular": "ملف رواتب",
  "entity.PayComponent": "عناصر الراتب",
  "entity.PayComponent.singular": "عنصر راتب",
  "entity.EmployeePayComponent": "عناصر رواتب الموظفين",
  "entity.EmployeePayComponent.singular": "عنصر راتب موظف",
  "entity.PayrollRun": "مسيرات الرواتب",
  "entity.PayrollRun.singular": "مسير رواتب",
  "entity.Payslip": "قسائم الرواتب",
  "entity.Payslip.singular": "قسيمة راتب",
  "entity.PayslipLine": "بنود قسائم الرواتب",
  "entity.PayslipLine.singular": "بند قسيمة راتب",
  "entity.GratuitySettlement": "تسويات نهاية الخدمة",
  "entity.GratuitySettlement.singular": "تسوية نهاية خدمة",
  "role.payroll_officer.description":
    "يحتفظ بملفات رواتب الموظفين وعناصر رواتبهم، ويحتسب مسيرات الرواتب ويعتمدها ويرحّلها ويدفعها، ويسوّي مكافآت نهاية الخدمة.",
  // fields
  "field.nationality": "الجنسية",
  "field.pay_frequency": "دورية الدفع",
  "field.birth_date": "تاريخ الميلاد",
  "field.termination_date": "تاريخ انتهاء الخدمة",
  "field.jurisdiction_facts": "بيانات الدولة",
  "field.bank_facts": "بيانات الحساب البنكي",
  "field.opening_year_to_date": "أرصدة بداية السنة الضريبية",
  "field.user_id": "حساب الدخول",
  "field.taxable": "خاضع لضريبة الدخل",
  "field.insurable": "خاضع للتأمينات الاجتماعية",
  "field.pensionable": "داخل في الأجر التقاعدي",
  "field.basic": "من الأجر الأساسي",
  "field.profile_id": "ملف الرواتب",
  "field.component_id": "عنصر الراتب",
  "field.run_number": "رقم المسير",
  "field.pay_date": "تاريخ الدفع",
  "field.tax_year": "السنة الضريبية",
  "field.payslip_count": "عدد القسائم",
  "field.refused_count": "القسائم المرفوضة",
  "field.gross_total": "إجمالي الرواتب",
  "field.deductions_total": "إجمالي الاستقطاعات",
  "field.net_total": "صافي الرواتب",
  "field.employer_cost_total": "إجمالي تكلفة صاحب العمل",
  "field.calculated_by": "احتسبه",
  "field.calculated_at": "تاريخ الاحتساب",
  "field.approved_by": "اعتمده",
  "field.approved_at": "تاريخ الاعتماد",
  "field.payment_entry_id": "قيد الدفع",
  "field.reversal_entry_id": "قيد العكس",
  "field.run_id": "مسير الرواتب",
  "field.refusal_code": "رمز الرفض",
  "field.refusal_detail": "سبب الرفض",
  "field.rule_set_id": "مجموعة القواعد",
  "field.rule_set_verified": "مجموعة قواعد موثّقة",
  "field.gross": "الإجمالي",
  "field.net": "الصافي",
  "field.employer_cost": "تكلفة صاحب العمل",
  "field.year_to_date": "المجاميع منذ بداية السنة",
  "field.filing_facts": "بيانات الإقرار وقت الاحتساب",
  "field.warnings": "التنبيهات",
  "field.payslip_id": "قسيمة الراتب",
  "field.line_number": "رقم البند",
  "field.label": "التسمية",
  "field.statutory": "نظامي",
  "field.liability": "الالتزام",
  "field.last_basic_monthly": "آخر أجر أساسي شهري",
  "field.last_monthly_wage": "آخر أجر شهري",
  "field.unpaid_leave_days": "أيام الإجازة بدون أجر",
  "field.reversal_requested_by": "طلب العكس",
  "field.reversal_requested_at": "تاريخ طلب العكس",
  "field.payment_reversal_entry_id": "قيد عكس الدفع",
  "field.reversal_recovery": "استرداد المبلغ المدفوع",
  "field.calculation_facts": "البيانات وقت الاحتساب",
  // values
  ...JURISDICTION_LABELS_AR,
  "value.GB": "المملكة المتحدة",
  "value.EG": "مصر",
  "value.SA": "المملكة العربية السعودية",
  "value.monthly": "شهري",
  "value.weekly": "أسبوعي",
  "value.fortnightly": "كل أسبوعين",
  "value.four_weekly": "كل أربعة أسابيع",
  "value.calculated": "محتسب",
  "value.refused": "مرفوض",
  "value.earning": "استحقاق",
  "value.deduction": "استقطاع",
  "value.employer_contribution": "مساهمة صاحب العمل",
  "value.information": "للعلم",
  "value.income_tax": "ضريبة الدخل",
  "value.social_insurance_employee": "تأمينات اجتماعية — حصة الموظف",
  "value.social_insurance_employer": "تأمينات اجتماعية — حصة صاحب العمل",
  "value.pension_employee": "معاش تقاعدي — حصة الموظف",
  "value.pension_employer": "معاش تقاعدي — حصة صاحب العمل",
  "value.student_loan": "قرض دراسي",
  "value.other_statutory": "استقطاع نظامي آخر",
  "value.other_deduction": "استقطاع آخر",
  "value.end_of_service": "نهاية الخدمة",
  "value.resignation": "استقالة",
  "value.termination_by_employer": "إنهاء من صاحب العمل",
  "value.end_of_fixed_term": "انتهاء العقد محدد المدة",
  "value.retirement": "تقاعد",
  "value.death_or_disability": "وفاة أو عجز",
  "value.dismissal_for_cause": "فصل لسبب مشروع",
  "value.receivable": "مستحق على الموظف المنتهية خدمته",
  "value.repaid": "تم رده",
  // A run (مسير) is masculine, where the generic labels agree with a feminine noun.
  "entity.PayrollRun.field.status.value.paid": "مدفوع",
  "entity.PayrollRun.field.status.value.reversed": "معكوس",
  "entity.Payslip.field.status.value.paid": "مدفوعة",
  // transitions
  "transition.calculate": "احتساب",
  "transition.pay": "دفع",
  "entity.PayrollRun.transition.reverse": "عكس المسير",
  "value.reversal_requested": "طُلب عكسها",
  "transition.request_reversal": "طلب العكس",
  "transition.withdraw_reversal": "سحب طلب العكس",
  "entity.GratuitySettlement.transition.reverse": "عكس التسوية",
  // End-of-service repayments (ADR-0645).
  "entity.GratuityRepayment": "مبالغ نهاية الخدمة المستردة",
  "entity.GratuityRepayment.singular": "مبلغ نهاية خدمة مسترد",
  "field.receivable_outstanding": "المتبقي على الموظف المنتهية خدمته",
  "field.settlement_amount": "المبلغ المردود بعملة التسوية",
  "field.directorship": "عن منصب المدير (رقمه)",
  "field.settlement_id": "التسوية",
  "field.repaid_on": "تاريخ الرد",
  "field.posted_by": "رحّله",
  "field.reversed_by": "عكسه",
  "field.reversed_at": "تاريخ العكس",
  "entity.GratuityRepayment.transition.reverse": "عكس الاسترداد",
};
