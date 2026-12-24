import type { EntityPermissions } from "@crossengin/auth";

/*
 * Who may do what. Four-eyes is enforced by the runtime guards, not by these lists: a qualified
 * person may release a batch, but not one they received; may approve a controlled-drug order, but
 * not one they raised (ADR-0533).
 */

const ADMIN = "erp_admin";
const QP = "qualified_person";
const RA = "regulatory_affairs";
const WAREHOUSE = ["warehouse_clerk", "inventory_manager"];
const SALES = ["sales_rep", "sales_manager"];

/** Everyone who reads the distributor's records. */
export const PHARMA_READERS = [
  ADMIN,
  "erp_viewer",
  QP,
  RA,
  ...WAREHOUSE,
  ...SALES,
  "controller",
  "erp_accountant",
];

const read = { list: { roles: PHARMA_READERS }, read: { roles: PHARMA_READERS } };
const roles = (...r: readonly string[]): { roles: string[] } => ({ roles: [...new Set(r)] });

export const ERP_PHARMA_PERMISSIONS: Readonly<Record<string, EntityPermissions>> = {
  PharmaProduct: {
    ...read,
    create: roles(RA, ADMIN, "inventory_manager"),
    update: roles(RA, ADMIN, "inventory_manager"),
    delete: roles(ADMIN),
  },
  ProductRegistration: {
    ...read,
    create: roles(RA, ADMIN),
    update: roles(RA, ADMIN),
    delete: roles(ADMIN),
  },
  PharmaLot: {
    ...read,
    create: roles(...WAREHOUSE, QP, ADMIN),
    update: roles(QP, ADMIN),
    delete: roles(ADMIN),
    transitions: {
      release: roles(QP),
      reject: roles(QP),
      hold: roles(QP),
      recall: roles(QP),
      expire: roles(QP, "inventory_manager", ADMIN),
    },
  },
  PharmaCustomer: {
    ...read,
    create: roles(RA, "sales_manager", ADMIN),
    update: roles(RA, "sales_manager", ADMIN),
    delete: roles(ADMIN),
  },
  CustomerLicence: {
    ...read,
    create: roles(RA, ADMIN),
    update: roles(RA, ADMIN),
    delete: roles(ADMIN),
  },
  PharmaStorageProfile: {
    ...read,
    create: roles(QP, "inventory_manager", ADMIN),
    update: roles(QP, "inventory_manager", ADMIN),
    delete: roles(ADMIN),
  },
  ShipmentLot: {
    ...read,
    create: roles(...WAREHOUSE, ADMIN),
    update: roles(...WAREHOUSE, ADMIN),
    delete: roles(...WAREHOUSE, ADMIN),
  },
  ReceiptLot: {
    ...read,
    create: roles(...WAREHOUSE, ADMIN),
    update: roles(...WAREHOUSE, ADMIN),
    delete: roles(...WAREHOUSE, ADMIN),
  },
  ControlledDrugApproval: {
    ...read,
    create: roles(...SALES, ADMIN),
    update: roles(...SALES, ADMIN),
    delete: roles(ADMIN),
    transitions: { approve: roles(QP), reject: roles(QP) },
  },
  PriceException: {
    ...read,
    create: roles(...SALES, ADMIN),
    update: roles(...SALES, ADMIN),
    delete: roles(ADMIN),
    transitions: {
      approve: roles(RA, "controller"),
      reject: roles(RA, "controller"),
      withdraw: roles(...SALES, RA, ADMIN),
    },
  },
  Recall: {
    ...read,
    create: roles(QP, RA, ADMIN),
    update: roles(QP, RA, ADMIN),
    delete: roles(ADMIN),
    transitions: { initiate: roles(QP), close: roles(QP) },
  },
  RecallLot: {
    ...read,
    create: roles(QP, RA, ADMIN),
    update: roles(QP, RA, ADMIN),
    delete: roles(QP, RA, ADMIN),
  },
  RecallImpact: {
    ...read,
    create: roles(ADMIN),
    update: roles(QP, "sales_manager", ADMIN),
    delete: roles(ADMIN),
  },
  PharmaReturn: {
    ...read,
    create: roles(...WAREHOUSE, "sales_manager", ADMIN),
    update: roles(...WAREHOUSE, "sales_manager", ADMIN),
    delete: roles(ADMIN),
    transitions: { restock: roles(QP), destroy: roles(QP), return_to_supplier: roles(QP) },
  },
  TemperatureExcursion: {
    ...read,
    create: roles(...WAREHOUSE, QP, ADMIN),
    update: roles(...WAREHOUSE, QP, ADMIN),
    delete: roles(ADMIN),
    transitions: { assess: roles(QP) },
  },
  ExcursionLot: {
    ...read,
    create: roles(...WAREHOUSE, QP, ADMIN),
    update: roles(...WAREHOUSE, QP, ADMIN),
    delete: roles(QP, ADMIN),
  },
};
