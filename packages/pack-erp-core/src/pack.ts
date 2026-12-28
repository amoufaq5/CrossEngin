import type { Manifest } from "@crossengin/kernel/manifest";

import { ERP_CORE_ENTITIES } from "./entities.js";
import { buildErpCoreI18n } from "./i18n.js";
import { ERP_CORE_JOBS } from "./jobs.js";
import { ERP_EXT_JOBS } from "./jobs-ext.js";
import { ERP_CORE_PERMISSIONS } from "./permissions.js";
import { ERP_EXT_PERMISSIONS } from "./permissions-ext.js";
import {
  ERP_CORE_PAYROLL_PERMISSIONS,
  ERP_CORE_PAYROLL_RELATIONS,
  ERP_CORE_PAYROLL_VIEWS,
  ERP_CORE_PAYROLL_WORKFLOWS,
} from "./payroll.js";
import { ERP_CORE_RELATIONS } from "./relations.js";
import { ERP_EXT_RELATIONS } from "./relations-ext.js";
import {
  ERP_CORE_RECRUITING_JOBS,
  ERP_CORE_RECRUITING_PERMISSIONS,
  ERP_CORE_RECRUITING_RELATIONS,
  ERP_CORE_RECRUITING_VIEWS,
  ERP_CORE_RECRUITING_WORKFLOWS,
} from "./recruiting.js";
import { ERP_CORE_ROLES } from "./roles.js";
import { ERP_CORE_VIEWS } from "./views.js";
import { ERP_CORE_WORKFLOWS } from "./workflows.js";
import { ERP_EXT_WORKFLOWS } from "./workflows-ext.js";

export const ERP_CORE_PACK_SLUG = "operate-erp/core";
export const ERP_CORE_PACK_VERSION = "0.1.0";

export interface BuildErpCorePackOptions {
  readonly description?: string;
  readonly compliancePacks?: readonly string[];
}

export function buildErpCorePack(opts: BuildErpCorePackOptions = {}): Manifest {
  return {
    manifestVersion: "1.0",
    meta: {
      name: "CrossEngin Operate — ERP Core",
      slug: ERP_CORE_PACK_SLUG,
      version: ERP_CORE_PACK_VERSION,
      description:
        opts.description ??
        "Enterprise ERP core: CRM (Account, Contact, Invoice), Sales/O2C (Lead, Opportunity, Quote, SalesOrder, Shipment) with sales activities (Activity), a pipeline board and lead conversion, Inventory (Item, Warehouse, StockLevel, StockMovement), Manufacturing (BillOfMaterials, WorkOrder), Procurement (Vendor, PurchaseOrder, GoodsReceipt), Finance (LedgerAccount, JournalEntry, Payment, Expense, Bill, WhtCertificate), Accounting depth (Currency, ExchangeRate, FiscalYear, FiscalPeriod, AccountingBook for IFRS/US-GAAP/local-GAAP parallel books, CostCenter), country tax (TaxJurisdiction, TaxRule, TaxReturn for VAT/GST/withholding filing), Projects/Services (Project, ProjectTask, Timesheet), Assets (FixedAsset, MaintenanceOrder), Pricing/Tax (TaxCode, PriceList), HR (Department, Position, Employee, LeaveRequest), Recruiting (JobOpening, Candidate, JobApplication, Interview — a careers page, rule-based screening and a talent pool), and Payroll (PayrollProfile, PayComponent, EmployeePayComponent, PayrollRun, Payslip, PayslipLine, GratuitySettlement, GratuityRepayment — UK, Egyptian, Saudi and Emirati rules, four-eyes approval, ledger postings, salary transfer files and the repayment of a reversed end-of-service award) — with 20 lifecycle workflows, RBAC across 15 roles, multi-currency GL postings, fiscal-period close, document auto-numbering, and 14 declared integration/automation jobs (payment-gateway sync, e-invoicing, tax engine, MRP reorder, depreciation, payroll disbursement, carrier tracking). The jobs that call an outside service — e-invoice clearance (Peppol/ZATCA/ETA/UAE FTA), an external tax engine, banking, payment gateways, carriers — ship with no client and run only where a deployment supplies one; tax is determined in-platform from TaxCode and, when the tenant names a default jurisdiction, its TaxRules.",
      ...(opts.compliancePacks !== undefined ? { compliancePacks: [...opts.compliancePacks] } : {}),
    },
    entities: [...ERP_CORE_ENTITIES],
    relations: [
      ...ERP_CORE_RELATIONS,
      ...ERP_EXT_RELATIONS,
      ...ERP_CORE_RECRUITING_RELATIONS,
      ...ERP_CORE_PAYROLL_RELATIONS,
    ],
    roles: { ...ERP_CORE_ROLES },
    permissions: {
      ...ERP_CORE_PERMISSIONS,
      ...ERP_EXT_PERMISSIONS,
      ...ERP_CORE_RECRUITING_PERMISSIONS,
      ...ERP_CORE_PAYROLL_PERMISSIONS,
    },
    workflows: {
      ...ERP_CORE_WORKFLOWS,
      ...ERP_EXT_WORKFLOWS,
      ...ERP_CORE_RECRUITING_WORKFLOWS,
      ...ERP_CORE_PAYROLL_WORKFLOWS,
    },
    jobs: { ...ERP_CORE_JOBS, ...ERP_EXT_JOBS, ...ERP_CORE_RECRUITING_JOBS },
    views: { ...ERP_CORE_VIEWS, ...ERP_CORE_RECRUITING_VIEWS, ...ERP_CORE_PAYROLL_VIEWS },
    i18n: buildErpCoreI18n(),
  };
}
