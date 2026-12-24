import type { Relation } from "@crossengin/types/meta-schema";

// ---- CRM (original) ----------------------------------------------------------

export const ACCOUNT_CONTACTS_RELATION: Relation = {
  kind: "one_to_many",
  from: "Account",
  field: "contacts",
  to: "Contact",
  onDelete: "cascade",
};

export const INVOICE_ACCOUNT_RELATION: Relation = {
  kind: "many_to_one",
  from: "Invoice",
  field: "account_id",
  to: "Account",
  onDelete: "restrict",
};

export const INVOICE_LINES_RELATION: Relation = {
  kind: "one_to_many",
  from: "Invoice",
  field: "lines",
  to: "InvoiceLine",
  onDelete: "cascade",
};

// ---- Inventory ---------------------------------------------------------------

export const STOCK_LEVEL_ITEM_RELATION: Relation = {
  kind: "many_to_one",
  from: "StockLevel",
  field: "item_id",
  to: "Item",
  onDelete: "cascade",
};

export const STOCK_LEVEL_WAREHOUSE_RELATION: Relation = {
  kind: "many_to_one",
  from: "StockLevel",
  field: "warehouse_id",
  to: "Warehouse",
  onDelete: "cascade",
};

export const STOCK_MOVEMENT_ITEM_RELATION: Relation = {
  kind: "many_to_one",
  from: "StockMovement",
  field: "item_id",
  to: "Item",
  onDelete: "restrict",
};

export const STOCK_MOVEMENT_WAREHOUSE_RELATION: Relation = {
  kind: "many_to_one",
  from: "StockMovement",
  field: "warehouse_id",
  to: "Warehouse",
  onDelete: "restrict",
};

// A transfer-in names the transfer-out it receives (ADR-0522); a movement is never deleted, so
// `restrict` only says what a delete would have to do first.
export const STOCK_MOVEMENT_TRANSFER_PAIR_RELATION: Relation = {
  kind: "many_to_one",
  from: "StockMovement",
  field: "transfer_out_movement_id",
  to: "StockMovement",
  onDelete: "restrict",
};

export const STOCK_MOVEMENT_DESTINATION_RELATION: Relation = {
  kind: "many_to_one",
  from: "StockMovement",
  field: "destination_warehouse_id",
  to: "Warehouse",
  onDelete: "restrict",
};

export const STOCK_MOVEMENT_RESPONSIBLE_RELATION: Relation = {
  kind: "many_to_one",
  from: "StockMovement",
  field: "responsible_employee_id",
  to: "Employee",
  onDelete: "restrict",
};

export const STOCK_MOVEMENT_WITNESS_RELATION: Relation = {
  kind: "many_to_one",
  from: "StockMovement",
  field: "witness_employee_id",
  to: "Employee",
  onDelete: "restrict",
};

// An employee holding a custody location cannot be deleted out from under it: close or reassign the
// location first.
export const WAREHOUSE_CUSTODIAN_RELATION: Relation = {
  kind: "many_to_one",
  from: "Warehouse",
  field: "custodian_employee_id",
  to: "Employee",
  onDelete: "restrict",
};

// ---- Procurement -------------------------------------------------------------

export const PURCHASE_ORDER_VENDOR_RELATION: Relation = {
  kind: "many_to_one",
  from: "PurchaseOrder",
  field: "vendor_id",
  to: "Vendor",
  onDelete: "restrict",
};

export const PURCHASE_ORDER_WAREHOUSE_RELATION: Relation = {
  kind: "many_to_one",
  from: "PurchaseOrder",
  field: "warehouse_id",
  to: "Warehouse",
  onDelete: "set_null",
};

export const PURCHASE_ORDER_LINES_RELATION: Relation = {
  kind: "many_to_one",
  from: "PurchaseOrderLine",
  field: "purchase_order_id",
  to: "PurchaseOrder",
  onDelete: "cascade",
};

export const PURCHASE_ORDER_LINE_ITEM_RELATION: Relation = {
  kind: "many_to_one",
  from: "PurchaseOrderLine",
  field: "item_id",
  to: "Item",
  onDelete: "restrict",
};

export const GOODS_RECEIPT_PO_RELATION: Relation = {
  kind: "many_to_one",
  from: "GoodsReceipt",
  field: "purchase_order_id",
  to: "PurchaseOrder",
  onDelete: "restrict",
};

// ---- Finance -----------------------------------------------------------------

export const JOURNAL_LINE_ENTRY_RELATION: Relation = {
  kind: "many_to_one",
  from: "JournalLine",
  field: "journal_entry_id",
  to: "JournalEntry",
  onDelete: "cascade",
};

export const JOURNAL_LINE_ACCOUNT_RELATION: Relation = {
  kind: "many_to_one",
  from: "JournalLine",
  field: "ledger_account_id",
  to: "LedgerAccount",
  onDelete: "restrict",
};

export const PAYMENT_ACCOUNT_RELATION: Relation = {
  kind: "many_to_one",
  from: "Payment",
  field: "account_id",
  to: "Account",
  onDelete: "set_null",
};

export const BANK_ACCOUNT_LEDGER_RELATION: Relation = {
  kind: "many_to_one",
  from: "BankAccount",
  field: "ledger_account_id",
  to: "LedgerAccount",
  onDelete: "restrict",
};

export const BANK_STATEMENT_LINE_ACCOUNT_RELATION: Relation = {
  kind: "many_to_one",
  from: "BankStatementLine",
  field: "bank_account_id",
  to: "BankAccount",
  onDelete: "restrict",
};

/** A line a payment records cannot be deleted out from under it. */
export const PAYMENT_BANK_LINE_RELATION: Relation = {
  kind: "many_to_one",
  from: "Payment",
  field: "bank_statement_line_id",
  to: "BankStatementLine",
  onDelete: "restrict",
};

/** A share goes with its payment, and a line a share records cannot be deleted out from under it. */
export const PAYMENT_BANK_LINE_PAYMENT_RELATION: Relation = {
  kind: "many_to_one",
  from: "PaymentBankLine",
  field: "payment_id",
  to: "Payment",
  onDelete: "cascade",
};

export const PAYMENT_BANK_LINE_LINE_RELATION: Relation = {
  kind: "many_to_one",
  from: "PaymentBankLine",
  field: "bank_statement_line_id",
  to: "BankStatementLine",
  onDelete: "restrict",
};

export const BILL_VENDOR_RELATION: Relation = {
  kind: "many_to_one",
  from: "Bill",
  field: "vendor_id",
  to: "Vendor",
  onDelete: "restrict",
};

export const BILL_PO_RELATION: Relation = {
  kind: "many_to_one",
  from: "Bill",
  field: "purchase_order_id",
  to: "PurchaseOrder",
  onDelete: "set_null",
};

export const BILL_LINES_RELATION: Relation = {
  kind: "many_to_one",
  from: "BillLine",
  field: "bill_id",
  to: "Bill",
  onDelete: "cascade",
};

export const EXPENSE_EMPLOYEE_RELATION: Relation = {
  kind: "many_to_one",
  from: "Expense",
  field: "employee_id",
  to: "Employee",
  onDelete: "restrict",
};

// ---- HR / org ----------------------------------------------------------------

export const POSITION_DEPARTMENT_RELATION: Relation = {
  kind: "many_to_one",
  from: "Position",
  field: "department_id",
  to: "Department",
  onDelete: "restrict",
};

export const EMPLOYEE_DEPARTMENT_RELATION: Relation = {
  kind: "many_to_one",
  from: "Employee",
  field: "department_id",
  to: "Department",
  onDelete: "set_null",
};

export const EMPLOYEE_POSITION_RELATION: Relation = {
  kind: "many_to_one",
  from: "Employee",
  field: "position_id",
  to: "Position",
  onDelete: "set_null",
};

export const LEAVE_REQUEST_EMPLOYEE_RELATION: Relation = {
  kind: "many_to_one",
  from: "LeaveRequest",
  field: "employee_id",
  to: "Employee",
  onDelete: "cascade",
};

/** A statement's balances belong to the account they were imported into (ADR-0594). */
export const BANK_STATEMENT_BALANCE_ACCOUNT_RELATION: Relation = {
  kind: "many_to_one",
  from: "BankStatementBalance",
  field: "bank_account_id",
  to: "BankAccount",
  onDelete: "restrict",
};

/** An opening stock value names the item, the warehouse and the entry it posted (ADR-0594). */
export const INVENTORY_OPENING_ITEM_RELATION: Relation = {
  kind: "many_to_one",
  from: "InventoryOpeningBalance",
  field: "item_id",
  to: "Item",
  onDelete: "restrict",
};

export const INVENTORY_OPENING_WAREHOUSE_RELATION: Relation = {
  kind: "many_to_one",
  from: "InventoryOpeningBalance",
  field: "warehouse_id",
  to: "Warehouse",
  onDelete: "restrict",
};

export const INVENTORY_OPENING_ENTRY_RELATION: Relation = {
  kind: "many_to_one",
  from: "InventoryOpeningBalance",
  field: "journal_entry_id",
  to: "JournalEntry",
  onDelete: "restrict",
};

export const ERP_CORE_RELATIONS: readonly Relation[] = [
  // CRM
  ACCOUNT_CONTACTS_RELATION,
  INVOICE_ACCOUNT_RELATION,
  INVOICE_LINES_RELATION,
  // Inventory
  STOCK_LEVEL_ITEM_RELATION,
  STOCK_LEVEL_WAREHOUSE_RELATION,
  STOCK_MOVEMENT_ITEM_RELATION,
  STOCK_MOVEMENT_WAREHOUSE_RELATION,
  STOCK_MOVEMENT_TRANSFER_PAIR_RELATION,
  STOCK_MOVEMENT_DESTINATION_RELATION,
  STOCK_MOVEMENT_RESPONSIBLE_RELATION,
  STOCK_MOVEMENT_WITNESS_RELATION,
  WAREHOUSE_CUSTODIAN_RELATION,
  INVENTORY_OPENING_ITEM_RELATION,
  INVENTORY_OPENING_WAREHOUSE_RELATION,
  INVENTORY_OPENING_ENTRY_RELATION,
  // Procurement
  PURCHASE_ORDER_VENDOR_RELATION,
  PURCHASE_ORDER_WAREHOUSE_RELATION,
  PURCHASE_ORDER_LINES_RELATION,
  PURCHASE_ORDER_LINE_ITEM_RELATION,
  GOODS_RECEIPT_PO_RELATION,
  // Finance
  JOURNAL_LINE_ENTRY_RELATION,
  JOURNAL_LINE_ACCOUNT_RELATION,
  PAYMENT_ACCOUNT_RELATION,
  BANK_ACCOUNT_LEDGER_RELATION,
  BANK_STATEMENT_LINE_ACCOUNT_RELATION,
  BANK_STATEMENT_BALANCE_ACCOUNT_RELATION,
  PAYMENT_BANK_LINE_RELATION,
  PAYMENT_BANK_LINE_PAYMENT_RELATION,
  PAYMENT_BANK_LINE_LINE_RELATION,
  BILL_VENDOR_RELATION,
  BILL_PO_RELATION,
  BILL_LINES_RELATION,
  EXPENSE_EMPLOYEE_RELATION,
  // HR / org
  POSITION_DEPARTMENT_RELATION,
  EMPLOYEE_DEPARTMENT_RELATION,
  EMPLOYEE_POSITION_RELATION,
  LEAVE_REQUEST_EMPLOYEE_RELATION,
];
