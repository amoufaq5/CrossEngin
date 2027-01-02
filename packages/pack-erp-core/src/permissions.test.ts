import { ERP_CORE_PAYROLL_PERMISSIONS } from "./payroll.js";
import { ERP_CORE_RECRUITING_PERMISSIONS } from "./recruiting.js";
import { EntityPermissionsSchema, fieldWriteGrant, type EntityPermissions } from "@crossengin/auth";
import { isSensitiveDataClass } from "@crossengin/types/meta-schema";
import { describe, expect, it } from "vitest";

import { buildErpCorePack } from "./pack.js";
import { ACCOUNT_PERMISSIONS, ERP_CORE_PERMISSIONS, INVOICE_PERMISSIONS } from "./permissions.js";
import { ERP_EXT_PERMISSIONS } from "./permissions-ext.js";

describe("ACCOUNT_PERMISSIONS", () => {
  it("parses", () => {
    expect(() => EntityPermissionsSchema.parse(ACCOUNT_PERMISSIONS)).not.toThrow();
  });

  it("admin-only delete", () => {
    expect(ACCOUNT_PERMISSIONS.delete?.roles).toEqual(["erp_admin"]);
  });

  it("viewer can list and read", () => {
    expect(ACCOUNT_PERMISSIONS.list?.roles).toContain("erp_viewer");
    expect(ACCOUNT_PERMISSIONS.read?.roles).toContain("erp_viewer");
  });

  it("viewer cannot create / update / delete", () => {
    expect(ACCOUNT_PERMISSIONS.create?.roles).not.toContain("erp_viewer");
    expect(ACCOUNT_PERMISSIONS.update?.roles).not.toContain("erp_viewer");
    expect(ACCOUNT_PERMISSIONS.delete?.roles).not.toContain("erp_viewer");
  });
});

describe("INVOICE_PERMISSIONS", () => {
  it("has transitions for send / mark_paid / mark_overdue / void", () => {
    const t = INVOICE_PERMISSIONS.transitions;
    expect(Object.keys(t ?? {}).sort()).toEqual(["mark_overdue", "mark_paid", "send", "void"]);
  });

  it("void is admin-only", () => {
    expect(INVOICE_PERMISSIONS.transitions?.["void"]?.roles).toEqual(["erp_admin"]);
  });
});

describe("ERP_CORE_PERMISSIONS", () => {
  it("covers all 28 entities", () => {
    expect(Object.keys(ERP_CORE_PERMISSIONS).sort()).toEqual([
      "Account",
      "BankAccount",
      "BankStatementBalance",
      "BankStatementLine",
      "Bill",
      "BillLine",
      "Contact",
      "Department",
      "Employee",
      "Expense",
      "GoodsReceipt",
      "InventoryOpeningBalance",
      "Invoice",
      "InvoiceLine",
      "Item",
      "JournalEntry",
      "JournalLine",
      "LeaveRequest",
      "LedgerAccount",
      "Payment",
      "PaymentBankLine",
      "Position",
      "PurchaseOrder",
      "PurchaseOrderLine",
      "StockLevel",
      "StockMovement",
      "Vendor",
      "Warehouse",
    ]);
  });
});

// ---- per-field grants on sensitive-classified fields -------------------------
//
// Derived rather than restated: the census comes from the manifest's own entities and the rules
// are evaluated against the entity grants they constrain, so a field whose classification
// changes, a role dropped from an entity grant, or a 22nd classified field lands here as a
// failure instead of drifting past a hand-maintained list.
//
// The grants are read from this pack's two permission maps rather than through
// `Manifest["permissions"]`, which is the same declaration one indirection out — asserted below —
// but typed through `@crossengin/kernel`'s build, so reaching the `create` arm through it would
// be green or red depending on whether the workspace had been rebuilt.

const PACK = buildErpCorePack();

const DECLARED_PERMISSIONS: Readonly<Record<string, EntityPermissions>> = {
  ...ERP_CORE_PERMISSIONS,
  ...ERP_EXT_PERMISSIONS,
  ...ERP_CORE_RECRUITING_PERMISSIONS,
  ...ERP_CORE_PAYROLL_PERMISSIONS,
};

/**
 * Entities written by the server alone (ADR-0606): a payslip and its lines are the payroll run's
 * calculation, no role holds an entity create, update or delete on them, and so a field write arm
 * would name a role outside the entity grant. Their classified fields carry a read arm and no write
 * arm, asserted below in place of the read-and-update rule.
 */
const COMPUTED_ONLY_ENTITIES = new Set(["Payslip", "PayslipLine"]);

interface SensitiveField {
  readonly entity: string;
  readonly field: string;
  readonly required: boolean;
  readonly perms: EntityPermissions;
}

function sensitiveFields(): readonly SensitiveField[] {
  const out: SensitiveField[] = [];
  for (const entity of PACK.entities ?? []) {
    const perms = DECLARED_PERMISSIONS[entity.name];
    for (const f of entity.fields) {
      if (f.classification === undefined || !isSensitiveDataClass(f.classification)) continue;
      // A classified field on an entity with no permissions at all would be a different defect;
      // assert it here rather than silently skipping the row.
      expect(perms, `${entity.name} has no entity permissions`).toBeDefined();
      out.push({
        entity: entity.name,
        field: f.name,
        required: f.required === true,
        perms: perms as EntityPermissions,
      });
    }
  }
  return out;
}

const SENSITIVE = sensitiveFields();

function roles(grant: { readonly roles: readonly string[] } | undefined): readonly string[] {
  return grant?.roles ?? [];
}

describe("sensitive-classified field grants", () => {
  it("reads the same declaration the manifest carries", () => {
    // What makes substituting the two maps for `PACK.permissions` sound: the manifest is their
    // spread, so an entity added to one and not served here would be invisible to every rule.
    expect(Object.keys(PACK.permissions ?? {}).sort()).toEqual(
      Object.keys(DECLARED_PERMISSIONS).sort(),
    );
    for (const name of Object.keys(DECLARED_PERMISSIONS)) {
      expect(PACK.permissions?.[name], name).toBe(DECLARED_PERMISSIONS[name]);
    }
  });

  it("finds the pack's classified fields", () => {
    // Vacuity guard: every assertion below iterates this set, so an empty or shrunken census
    // would make them all pass having checked nothing.
    // 31 before ADR-0564; recruiting adds 7 on Candidate, 6 on JobApplication and Interview.notes;
    // ADR-0594 adds InventoryOpeningBalance's standard cost and value, ADR-0599 its
    // pre-revaluation standard cost, and ADR-0606 23 payroll fields (salary figures and an
    // employee's payroll facts), and ADR-0625 the payslip's filing facts snapshot; ADR-0645 a
    // settlement's receivable_outstanding and a repayment's amount; ADR-0653 the settlement's snapshot of the
    // facts it was calculated from; ADR-0661 what a repayment repaid in the settlement's currency.
    expect(SENSITIVE.length).toBe(76);
    expect(
      SENSITIVE.filter((s) => s.required)
        .map((s) => `${s.entity}.${s.field}`)
        .sort(),
    ).toEqual([
      "Account.billing_email",
      "Candidate.family_name",
      "Candidate.given_name",
      "Contact.email",
      "Contact.family_name",
      "Contact.given_name",
      "Employee.family_name",
      "Employee.given_name",
      "Employee.work_email",
      "EmployeePayComponent.amount",
      "FixedAsset.acquisition_cost",
      "GratuityRepayment.amount",
      "GratuitySettlement.last_basic_monthly",
      "GratuitySettlement.last_monthly_wage",
      "Lead.full_name",
      "Opportunity.amount",
      "PayrollProfile.jurisdiction_facts",
      "PayrollProfile.nationality",
      "PayslipLine.amount",
    ]);
  });

  it("declares a grant with both read and update arms for every one of them", () => {
    for (const { entity, field, perms } of SENSITIVE) {
      const fp = perms.fields?.[field];
      if (COMPUTED_ONLY_ENTITIES.has(entity)) {
        expect(roles(fp?.read), `${entity}.${field} read`).not.toEqual([]);
        expect(roles(fp?.update), `${entity}.${field} is written by the calculation alone`).toEqual(
          [],
        );
        expect(
          fp?.create,
          `${entity}.${field} is written by the calculation alone`,
        ).toBeUndefined();
        expect(
          perms.create ?? perms.update ?? perms.delete,
          `${entity} is written by the calculation alone`,
        ).toBeUndefined();
        continue;
      }
      expect(fp, `${entity}.${field} has no field grant`).toBeDefined();
      expect(roles(fp?.read), `${entity}.${field} read`).not.toEqual([]);
      expect(roles(fp?.update), `${entity}.${field} update`).not.toEqual([]);
    }
  });

  it("R2 — update is a subset of read, so nothing is writable but unreadable", () => {
    for (const { entity, field, perms } of SENSITIVE) {
      const fp = perms.fields?.[field];
      const readable = new Set(roles(fp?.read));
      const blind = roles(fp?.update).filter((r) => !readable.has(r));
      expect(blind, `${entity}.${field} can be overwritten blind by`).toEqual([]);
    }
  });

  it("R3 — no field arm names a role outside the matching entity arm", () => {
    for (const { entity, field, perms } of SENSITIVE) {
      const fp = perms.fields?.[field];
      for (const arm of ["read", "update", "create"] as const) {
        const granted = arm === "create" ? roles(fieldWriteGrant(fp, "create")) : roles(fp?.[arm]);
        const entityRoles = new Set(roles(perms[arm]));
        const excess = granted.filter((r) => !entityRoles.has(r));
        expect(excess, `${entity}.${field} ${arm} exceeds the entity grant for`).toEqual([]);
      }
    }
  });

  it("R1 — a required field's effective create grant covers the entity's create roles", () => {
    for (const { entity, field, required, perms } of SENSITIVE) {
      if (!required) continue;
      const creators = new Set(roles(fieldWriteGrant(perms.fields?.[field], "create")));
      const refused = roles(perms.create).filter((r) => !creators.has(r));
      expect(refused, `${entity} is uncreatable via ${field} by`).toEqual([]);
    }
  });

  it("Employee.national_id is set-once: HR creates it, only the admin changes it", () => {
    const fp = DECLARED_PERMISSIONS["Employee"]?.fields?.["national_id"];
    expect(roles(fieldWriteGrant(fp, "create"))).toContain("hr_manager");
    expect(roles(fieldWriteGrant(fp, "update"))).not.toContain("hr_manager");
    // The arm earns its place only if the fallback would have said something different.
    expect(fp?.create).not.toEqual(fp?.update);
  });

  // The fields classified so their values stay out of the retained audit trail (ADR-0428) rather
  // than to narrow who reads them: a customer's contact details and an employee's name are what the
  // read-only role is for, so the observer keeps them. Exact in both directions, so a newly
  // classified field cannot join it by omission and a listed one cannot quietly lose the observer.
  const OBSERVER_READABLE = [
    "Account.billing_email",
    "Contact.email",
    "Contact.family_name",
    "Contact.given_name",
    "Contact.phone",
    "Employee.family_name",
    "Employee.given_name",
  ];

  it("drops the general observer from every classified field it granted, but the declared few", () => {
    const observerReads = SENSITIVE.filter(({ field, perms }) =>
      roles(perms.fields?.[field]?.read).includes("erp_viewer"),
    ).map(({ entity, field }) => `${entity}.${field}`);
    expect(observerReads.sort()).toEqual(OBSERVER_READABLE);
  });
});
