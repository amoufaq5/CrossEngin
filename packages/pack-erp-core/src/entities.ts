import type { Entity } from "@crossengin/types/meta-schema";

import { ERP_CORE_ACCOUNTING_ENTITIES } from "./entities-accounting.js";
import { ERP_CORE_ASSET_ENTITIES } from "./entities-assets.js";
import { ERP_CORE_CRM_ACTIVITY_ENTITIES } from "./entities-crm.js";
import { ERP_CORE_FINANCE_ENTITIES } from "./entities-finance.js";
import { ERP_CORE_HR_ENTITIES } from "./entities-hr.js";
import { ERP_CORE_INVENTORY_ENTITIES } from "./entities-inventory.js";
import { ERP_CORE_MANUFACTURING_ENTITIES } from "./entities-manufacturing.js";
import { ERP_CORE_PRICING_ENTITIES } from "./entities-pricing.js";
import { ERP_CORE_PROCUREMENT_ENTITIES } from "./entities-procurement.js";
import { ERP_CORE_PROJECT_ENTITIES } from "./entities-projects.js";
import { ERP_CORE_SALES_ENTITIES } from "./entities-sales.js";
import { ERP_CORE_PAYROLL_ENTITIES } from "./payroll.js";
import { ERP_CORE_RECRUITING_ENTITIES } from "./recruiting.js";

const AUDITABLE = ["auditable"] as const;

export const ACCOUNT_ENTITY: Entity = {
  name: "Account",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "name",
      type: { kind: "text", maxLength: 200 },
      required: true,
      indexed: true,
    },
    { name: "legal_name", type: { kind: "text", maxLength: 200 } },
    {
      name: "status",
      type: {
        kind: "enum",
        values: ["prospect", "active", "suspended", "churned"],
      },
      required: true,
      default: { kind: "literal", value: "prospect" },
      indexed: true,
    },
    { name: "industry", type: { kind: "text", maxLength: 100 } },
    { name: "website", type: { kind: "url" } },
    { name: "billing_email", type: { kind: "email" }, required: true, classification: "pii" },
    { name: "country", type: { kind: "country_code" } },
    // What an e-invoice states about the buyer (ADR-0530, ADR-0531): a Saudi buyer with a VAT number
    // is given a standard (cleared) tax invoice and one without a simplified one; a UAE buyer's TRN is
    // their Peppol endpoint. The address is the national address a standard invoice must carry.
    { name: "vat_number", type: { kind: "text", maxLength: 15 } },
    {
      name: "registration_scheme",
      type: {
        kind: "enum",
        values: ["CRN", "MOM", "MLS", "700", "SAG", "NAT", "GCC", "IQA", "PAS", "OTH", "TL"],
      },
    },
    { name: "registration_id", type: { kind: "text", maxLength: 50 } },
    { name: "street", type: { kind: "text", maxLength: 200 } },
    { name: "building_number", type: { kind: "text", maxLength: 10 } },
    { name: "district", type: { kind: "text", maxLength: 127 } },
    { name: "city", type: { kind: "text", maxLength: 127 } },
    { name: "postal_code", type: { kind: "text", maxLength: 10 } },
    {
      name: "emirate",
      type: { kind: "enum", values: ["AUH", "DXB", "SHJ", "AJM", "UAQ", "RAK", "FUJ"] },
    },
    // An Egyptian e-document states the receiver's governorate beside the region/city (ADR-0545).
    { name: "governorate", type: { kind: "text", maxLength: 100 } },
  ],
  indexes: [{ fields: ["status"] }, { fields: ["name"] }],
};

export const CONTACT_ENTITY: Entity = {
  name: "Contact",
  erasure: {
    action: "delete",
    reason:
      "A customer contact is held for the relationship alone; no law keeps it, and activities and leads that named it are detached.",
  },
  traits: [...AUDITABLE],
  fields: [
    {
      name: "account_id",
      type: { kind: "reference", target: "Account" },
      required: true,
      indexed: true,
    },
    {
      name: "given_name",
      type: { kind: "text", maxLength: 100 },
      required: true,
      classification: "pii",
    },
    {
      name: "family_name",
      type: { kind: "text", maxLength: 100 },
      required: true,
      classification: "pii",
    },
    { name: "title", type: { kind: "text", maxLength: 100 } },
    {
      name: "email",
      type: { kind: "email" },
      required: true,
      indexed: true,
      classification: "pii",
      dataSubject: true,
    },
    { name: "phone", type: { kind: "phone" }, classification: "pii" },
    {
      name: "is_primary",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
  ],
  indexes: [{ fields: ["account_id", "is_primary"] }],
};

export const INVOICE_ENTITY: Entity = {
  name: "Invoice",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "account_id",
      type: { kind: "reference", target: "Account" },
      required: true,
      indexed: true,
    },
    {
      name: "invoice_number",
      type: { kind: "text", maxLength: 50 },
      required: true,
      unique: true,
      default: {
        kind: "sequence",
        sequence: "erp.invoice",
        format: "INV-{YYYY}-{SEQ:5}",
        resetPeriod: "yearly",
      },
    },
    {
      name: "state",
      type: {
        kind: "enum",
        values: ["draft", "sent", "paid", "overdue", "void"],
      },
      required: true,
      default: { kind: "literal", value: "draft" },
      indexed: true,
    },
    {
      name: "document_type",
      // `debit_note` (ADR-0539): an additional charge against an invoice already issued — a ZATCA
      // tax document of its own (type 383) that must name the invoice it adjusts. It posts as a sale,
      // which is what it is; only the e-invoice states it differently.
      type: { kind: "enum", values: ["invoice", "credit_note", "debit_note"] },
      required: true,
      default: { kind: "literal", value: "invoice" },
      indexed: true,
    },
    { name: "credit_note_of", type: { kind: "reference", target: "Invoice" }, indexed: true },
    { name: "debit_note_of", type: { kind: "reference", target: "Invoice" }, indexed: true },
    // The invoice an ordinary invoice follows (ADR-0556): a further charge on an issued invoice. PINT AE
    // has no debit note (ADR-0550), so in the UAE this is how a further charge names its original, and
    // the e-invoice states it as the preceding invoice reference (IBG-03).
    { name: "preceding_invoice_id", type: { kind: "reference", target: "Invoice" }, indexed: true },
    { name: "currency", type: { kind: "text", maxLength: 3 }, required: true },
    // Foreign→functional rate captured at issue; period-close revaluation compares the
    // period-end rate against this (absent → treated as 1).
    { name: "booking_rate", type: { kind: "decimal", precision: 20, scale: 10, min: 0 } },
    {
      name: "subtotal",
      type: { kind: "decimal", precision: 15, scale: 3, money: "transaction", min: 0 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    {
      name: "tax_total",
      type: { kind: "decimal", precision: 15, scale: 3, money: "transaction", min: 0 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    {
      name: "total",
      type: { kind: "decimal", precision: 15, scale: 3, money: "transaction", min: 0 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    // Tax withheld by the customer at recognition (a contra to AR; not part of `total`).
    // Stamped by the recognition effect from the lines' withholding TaxCodes; used to
    // prefill a WHT certificate's amount.
    {
      name: "withholding_total",
      type: { kind: "decimal", precision: 15, scale: 3, money: "transaction", min: 0 },
    },
    { name: "issue_date", type: { kind: "date" }, required: true },
    { name: "due_date", type: { kind: "date" }, required: true, indexed: true },
    { name: "sent_at", type: { kind: "datetime" } },
    { name: "paid_at", type: { kind: "datetime" } },
    // Optional partial-credit amount: when set below `total` and the invoice is
    // voided, the auto credit note (and its GL posting) are for this amount.
    {
      name: "credit_amount",
      type: { kind: "decimal", precision: 15, scale: 3, money: "transaction", min: 0 },
    },
    { name: "notes", type: { kind: "long_text" } },
  ],
  indexes: [{ fields: ["state", "due_date"] }],
};

export const INVOICE_LINE_ENTITY: Entity = {
  name: "InvoiceLine",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "invoice_id",
      type: { kind: "reference", target: "Invoice" },
      required: true,
      indexed: true,
    },
    { name: "position", type: { kind: "integer", min: 0 }, required: true },
    {
      name: "description",
      type: { kind: "text", maxLength: 500 },
      required: true,
    },
    {
      name: "quantity",
      type: { kind: "decimal", precision: 12, scale: 4, min: 0 },
      required: true,
    },
    {
      name: "unit_price",
      type: { kind: "decimal", precision: 14, scale: 4, min: 0 },
      required: true,
    },
    {
      name: "tax_rate_pct",
      type: { kind: "decimal", precision: 5, scale: 2, min: 0, max: 100 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    // Optional per-line TaxCode: when set, drives a per-code tax line in the
    // recognition GL posting (VAT/GST breakdown), overriding the flat tax_rate_pct.
    { name: "tax_code_id", type: { kind: "reference", target: "TaxCode" }, indexed: true },
    // A UAE e-invoice classifies every line (ADR-0531): goods by HS code, services by service
    // accounting code (PINT AE ibr-184-ae / ibr-185-ae).
    { name: "item_type", type: { kind: "enum", values: ["goods", "services"] } },
    { name: "classification_code", type: { kind: "text", maxLength: 20 } },
    // An Egyptian e-document codes every line (ADR-0545): GS1 (a GTIN/GPC brick) or EGS (the
    // taxpayer's own code registered with ETA, `EG-<RIN>-<code>`), and ETA's unit-of-measure code.
    { name: "item_code_type", type: { kind: "enum", values: ["GS1", "EGS"] } },
    { name: "item_code", type: { kind: "text", maxLength: 100 } },
    { name: "unit_type", type: { kind: "text", maxLength: 10 } },
    {
      name: "line_total",
      type: { kind: "decimal", precision: 15, scale: 3, money: "transaction", min: 0 },
      required: true,
    },
  ],
};

export const ERP_CORE_CRM_ENTITIES: readonly Entity[] = [
  ACCOUNT_ENTITY,
  CONTACT_ENTITY,
  INVOICE_ENTITY,
  INVOICE_LINE_ENTITY,
];

/** Department/module each core entity belongs to (drives the grouped console UI). */
export const ERP_CORE_MODULE_BY_ENTITY: Readonly<Record<string, string>> = {
  // Sales & CRM
  Account: "Sales & CRM",
  Contact: "Sales & CRM",
  Lead: "Sales & CRM",
  Opportunity: "Sales & CRM",
  Quote: "Sales & CRM",
  QuoteLine: "Sales & CRM",
  SalesOrder: "Sales & CRM",
  SalesOrderLine: "Sales & CRM",
  Shipment: "Sales & CRM",
  // Finance (AR/AP/Treasury)
  Invoice: "Finance",
  InvoiceLine: "Finance",
  Payment: "Finance",
  PaymentBankLine: "Finance",
  BankAccount: "Finance",
  BankStatementLine: "Finance",
  BankStatementBalance: "Finance",
  Bill: "Finance",
  BillLine: "Finance",
  Expense: "Finance",
  WhtCertificate: "Finance",
  // Accounting & GL
  LedgerAccount: "Accounting & GL",
  JournalEntry: "Accounting & GL",
  JournalLine: "Accounting & GL",
  // Procurement
  Vendor: "Procurement",
  PurchaseOrder: "Procurement",
  PurchaseOrderLine: "Procurement",
  GoodsReceipt: "Procurement",
  // Supply Chain & Inventory
  Item: "Supply Chain & Inventory",
  Warehouse: "Supply Chain & Inventory",
  StockLevel: "Supply Chain & Inventory",
  StockMovement: "Supply Chain & Inventory",
  InventoryOpeningBalance: "Supply Chain & Inventory",
  // Manufacturing
  BillOfMaterials: "Manufacturing",
  BomLine: "Manufacturing",
  WorkOrder: "Manufacturing",
  // Projects & Services
  Project: "Projects & Services",
  ProjectTask: "Projects & Services",
  Timesheet: "Projects & Services",
  // Assets & Maintenance
  FixedAsset: "Assets & Maintenance",
  MaintenanceOrder: "Assets & Maintenance",
  // Pricing & Tax
  TaxCode: "Pricing & Tax",
  PriceList: "Pricing & Tax",
  PriceListItem: "Pricing & Tax",
  // Human Resources
  Department: "Human Resources",
  Position: "Human Resources",
  Employee: "Human Resources",
  LeaveRequest: "Human Resources",
  // Accounting depth — multi-currency, fiscal calendar, parallel books, dimensions
  Currency: "Accounting & GL",
  ExchangeRate: "Accounting & GL",
  FiscalYear: "Accounting & GL",
  FiscalPeriod: "Accounting & GL",
  AccountingBook: "Accounting & GL",
  CostCenter: "Accounting & GL",
  // Country tax rules + filing
  TaxJurisdiction: "Pricing & Tax",
  TaxRule: "Pricing & Tax",
  TaxReturn: "Pricing & Tax",
};

/** Tags an entity with its `module` from a name→department map (UI grouping only). */
export function withModules(
  entities: readonly Entity[],
  moduleByEntity: Readonly<Record<string, string>>,
): readonly Entity[] {
  return entities.map((e) => {
    const module = moduleByEntity[e.name] ?? e.module;
    return module !== undefined ? { ...e, module } : e;
  });
}

const ERP_CORE_ENTITIES_RAW: readonly Entity[] = [
  ...ERP_CORE_CRM_ENTITIES,
  ...ERP_CORE_INVENTORY_ENTITIES,
  ...ERP_CORE_PROCUREMENT_ENTITIES,
  ...ERP_CORE_FINANCE_ENTITIES,
  ...ERP_CORE_HR_ENTITIES,
  ...ERP_CORE_SALES_ENTITIES,
  ...ERP_CORE_CRM_ACTIVITY_ENTITIES,
  ...ERP_CORE_MANUFACTURING_ENTITIES,
  ...ERP_CORE_PROJECT_ENTITIES,
  ...ERP_CORE_ASSET_ENTITIES,
  ...ERP_CORE_PRICING_ENTITIES,
  ...ERP_CORE_ACCOUNTING_ENTITIES,
  // Recruiting (ADR-0564): each entity carries its own `module`, so the map above names none of them.
  ...ERP_CORE_RECRUITING_ENTITIES,
  // Payroll (ADR-0606): each entity carries its own `module` too.
  ...ERP_CORE_PAYROLL_ENTITIES,
];

export const ERP_CORE_ENTITIES: readonly Entity[] = withModules(
  ERP_CORE_ENTITIES_RAW,
  ERP_CORE_MODULE_BY_ENTITY,
);
