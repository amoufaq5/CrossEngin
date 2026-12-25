import {
  KanbanViewSchema,
  ListViewSchema,
  type KanbanView,
  type ListView,
  type ViewDeclaration,
} from "@crossengin/views";

interface Col {
  readonly field: string;
  readonly label: string;
}

function listView(input: {
  entity: string;
  label: string;
  sortField: string;
  sortDir?: "asc" | "desc";
  columns: readonly Col[];
  pageSize?: number;
}): ListView {
  return ListViewSchema.parse({
    kind: "list",
    entity: input.entity,
    label: { en: input.label },
    permissions: "inherit",
    sort: [{ field: input.sortField, direction: input.sortDir ?? "asc" }],
    columns: input.columns.map((c) => ({ field: c.field, label: { en: c.label } })),
    pageSize: input.pageSize ?? 50,
    exportFormats: ["csv", "xlsx"],
  });
}

// ---- CRM (original) ----------------------------------------------------------

export const ACCOUNT_LIST_VIEW: ListView = listView({
  entity: "Account",
  label: "Accounts",
  sortField: "name",
  columns: [
    { field: "name", label: "Name" },
    { field: "status", label: "Status" },
    { field: "industry", label: "Industry" },
    { field: "billing_email", label: "Billing email" },
    { field: "country", label: "Country" },
  ],
});

export const INVOICE_LIST_VIEW: ListView = listView({
  entity: "Invoice",
  label: "Invoices",
  sortField: "due_date",
  columns: [
    { field: "invoice_number", label: "Number" },
    { field: "account_id", label: "Account" },
    { field: "state", label: "State" },
    { field: "total", label: "Total" },
    { field: "currency", label: "Currency" },
    { field: "due_date", label: "Due date" },
  ],
  pageSize: 100,
});

// ---- Inventory ---------------------------------------------------------------

export const ITEM_LIST_VIEW: ListView = listView({
  entity: "Item",
  label: "Items",
  sortField: "name",
  columns: [
    { field: "sku", label: "SKU" },
    { field: "name", label: "Name" },
    { field: "item_type", label: "Type" },
    { field: "category", label: "Category" },
    { field: "list_price", label: "List price" },
    { field: "status", label: "Status" },
  ],
});

export const WAREHOUSE_LIST_VIEW: ListView = listView({
  entity: "Warehouse",
  label: "Warehouses",
  sortField: "name",
  columns: [
    { field: "code", label: "Code" },
    { field: "name", label: "Name" },
    { field: "warehouse_type", label: "Type" },
    { field: "custodian_employee_id", label: "Custodian" },
    { field: "city", label: "City" },
    { field: "country", label: "Country" },
    { field: "status", label: "Status" },
  ],
});

export const STOCK_LEVEL_LIST_VIEW: ListView = listView({
  entity: "StockLevel",
  label: "Stock levels",
  sortField: "item_id",
  columns: [
    { field: "item_id", label: "Item" },
    { field: "warehouse_id", label: "Warehouse" },
    { field: "quantity_on_hand", label: "On hand" },
    { field: "quantity_reserved", label: "Reserved" },
    { field: "quantity_incoming", label: "Incoming" },
    { field: "bin_location", label: "Bin" },
  ],
});

// The movement ledger, oldest first by when the server recorded each one, which is the order a
// client reading it incrementally pages in: `?warehouse_id=<id>&created_at[gte]=<last seen>` with the
// cursor inside one poll (ADR-0522). `occurred_at` is the caller's own date and may be backdated, so
// it is shown and filterable but is not the poll's key.
export const STOCK_MOVEMENT_LIST_VIEW: ListView = listView({
  entity: "StockMovement",
  label: "Stock movements",
  sortField: "created_at",
  columns: [
    { field: "created_at", label: "Recorded" },
    { field: "occurred_at", label: "Occurred" },
    { field: "movement_type", label: "Type" },
    { field: "item_id", label: "Item" },
    { field: "warehouse_id", label: "Warehouse" },
    { field: "quantity", label: "Quantity" },
    { field: "lot_number", label: "Lot" },
    { field: "expiry_date", label: "Expiry" },
    { field: "reference", label: "Reference" },
    { field: "transfer_out_movement_id", label: "Transfer out" },
    { field: "destination_warehouse_id", label: "Destination" },
  ],
  pageSize: 100,
});

// ---- Procurement -------------------------------------------------------------

export const VENDOR_LIST_VIEW: ListView = listView({
  entity: "Vendor",
  label: "Vendors",
  sortField: "name",
  columns: [
    { field: "vendor_code", label: "Code" },
    { field: "name", label: "Name" },
    { field: "status", label: "Status" },
    { field: "payment_terms", label: "Terms" },
    { field: "country", label: "Country" },
  ],
});

export const PURCHASE_ORDER_LIST_VIEW: ListView = listView({
  entity: "PurchaseOrder",
  label: "Purchase orders",
  sortField: "order_date",
  sortDir: "desc",
  columns: [
    { field: "po_number", label: "PO #" },
    { field: "vendor_id", label: "Vendor" },
    { field: "state", label: "State" },
    { field: "order_date", label: "Order date" },
    { field: "total", label: "Total" },
    { field: "currency", label: "Currency" },
  ],
  pageSize: 100,
});

export const GOODS_RECEIPT_LIST_VIEW: ListView = listView({
  entity: "GoodsReceipt",
  label: "Goods receipts",
  sortField: "received_date",
  sortDir: "desc",
  columns: [
    { field: "grn_number", label: "GRN #" },
    { field: "purchase_order_id", label: "PO" },
    { field: "warehouse_id", label: "Warehouse" },
    { field: "received_date", label: "Received" },
    { field: "status", label: "Status" },
  ],
});

// ---- Finance -----------------------------------------------------------------

export const LEDGER_ACCOUNT_LIST_VIEW: ListView = listView({
  entity: "LedgerAccount",
  label: "Chart of accounts",
  sortField: "account_code",
  columns: [
    { field: "account_code", label: "Code" },
    { field: "name", label: "Name" },
    { field: "account_type", label: "Type" },
    { field: "status", label: "Status" },
  ],
});

export const JOURNAL_ENTRY_LIST_VIEW: ListView = listView({
  entity: "JournalEntry",
  label: "Journal entries",
  sortField: "entry_date",
  sortDir: "desc",
  columns: [
    { field: "entry_number", label: "Entry #" },
    { field: "entry_date", label: "Date" },
    { field: "source", label: "Source" },
    { field: "state", label: "State" },
  ],
});

export const PAYMENT_LIST_VIEW: ListView = listView({
  entity: "Payment",
  label: "Payments",
  sortField: "paid_at",
  sortDir: "desc",
  columns: [
    { field: "payment_number", label: "Payment #" },
    { field: "direction", label: "Direction" },
    { field: "method", label: "Method" },
    { field: "amount", label: "Amount" },
    { field: "currency", label: "Currency" },
    { field: "state", label: "State" },
  ],
  pageSize: 100,
});

export const BANK_STATEMENT_LINE_LIST_VIEW: ListView = listView({
  entity: "BankStatementLine",
  label: "Bank statement lines",
  sortField: "booking_date",
  sortDir: "desc",
  columns: [
    { field: "booking_date", label: "Booked" },
    { field: "amount", label: "Amount" },
    { field: "currency", label: "Currency" },
    { field: "description", label: "Description" },
    { field: "reference", label: "Reference" },
  ],
  pageSize: 100,
});

/**
 * A bank account's recorded statements, newest first (ADR-0624). Declared so the statement list can
 * page: an entity with no list view has no sortable field, so its list would come back in import
 * order rather than by closing date, and the route asks for one page and the statement before it.
 * Two sort keys, because two statements can close on one date (an MT940 interim page) and the chain
 * orders those by opening date (`bank-statement-continuity.ts`'s `chainOrder`).
 */
export const BANK_STATEMENT_BALANCE_LIST_VIEW: ListView = ListViewSchema.parse({
  kind: "list",
  entity: "BankStatementBalance",
  label: { en: "Bank statements" },
  permissions: "inherit",
  sort: [
    { field: "closing_date", direction: "desc" },
    { field: "opening_date", direction: "desc" },
  ],
  columns: [
    { field: "statement_reference", label: { en: "Statement" } },
    { field: "bank_account_id", label: { en: "Bank account" } },
    { field: "opening_date", label: { en: "Opened" } },
    { field: "opening_balance", label: { en: "Opening balance" } },
    { field: "closing_date", label: { en: "Closed" } },
    { field: "closing_balance", label: { en: "Closing balance" } },
    { field: "currency", label: { en: "Currency" } },
    { field: "file_format", label: { en: "Format" } },
  ],
  pageSize: 50,
  exportFormats: ["csv", "xlsx"],
});

export const EXPENSE_LIST_VIEW: ListView = listView({
  entity: "Expense",
  label: "Expenses",
  sortField: "incurred_on",
  sortDir: "desc",
  columns: [
    { field: "expense_number", label: "Expense #" },
    { field: "employee_id", label: "Employee" },
    { field: "category", label: "Category" },
    { field: "amount", label: "Amount" },
    { field: "state", label: "State" },
    { field: "incurred_on", label: "Incurred" },
  ],
});

export const BILL_LIST_VIEW: ListView = listView({
  entity: "Bill",
  label: "Bills",
  sortField: "due_date",
  columns: [
    { field: "bill_number", label: "Bill #" },
    { field: "vendor_id", label: "Vendor" },
    { field: "bill_date", label: "Bill date" },
    { field: "due_date", label: "Due date" },
    { field: "state", label: "State" },
    { field: "total", label: "Total" },
  ],
  pageSize: 100,
});

// ---- HR / org ----------------------------------------------------------------

export const DEPARTMENT_LIST_VIEW: ListView = listView({
  entity: "Department",
  label: "Departments",
  sortField: "name",
  columns: [
    { field: "dept_code", label: "Code" },
    { field: "name", label: "Name" },
    { field: "cost_center", label: "Cost center" },
    { field: "status", label: "Status" },
  ],
});

export const POSITION_LIST_VIEW: ListView = listView({
  entity: "Position",
  label: "Positions",
  sortField: "title",
  columns: [
    { field: "code", label: "Code" },
    { field: "title", label: "Title" },
    { field: "department_id", label: "Department" },
    { field: "job_grade", label: "Grade" },
    { field: "status", label: "Status" },
  ],
});

export const EMPLOYEE_LIST_VIEW: ListView = listView({
  entity: "Employee",
  label: "Employees",
  sortField: "family_name",
  columns: [
    { field: "employee_number", label: "Emp #" },
    { field: "given_name", label: "First name" },
    { field: "family_name", label: "Last name" },
    { field: "work_email", label: "Work email" },
    { field: "department_id", label: "Department" },
    { field: "status", label: "Status" },
  ],
  pageSize: 100,
});

export const LEAVE_REQUEST_LIST_VIEW: ListView = listView({
  entity: "LeaveRequest",
  label: "Leave requests",
  sortField: "start_date",
  sortDir: "desc",
  columns: [
    { field: "request_number", label: "Request #" },
    { field: "employee_id", label: "Employee" },
    { field: "leave_type", label: "Type" },
    { field: "start_date", label: "Start" },
    { field: "end_date", label: "End" },
    { field: "state", label: "State" },
  ],
});

// ---- Sales pipeline boards and activities (ADR-0565) -------------------------------------------

function board(input: {
  entity: string;
  label: { en: string; ar: string };
  stateField: string;
  columns: ReadonlyArray<{ state: string; en: string; ar: string }>;
  cardFields: readonly string[];
  allowedTransitions: readonly string[];
}): KanbanView {
  return KanbanViewSchema.parse({
    kind: "kanban",
    entity: input.entity,
    label: input.label,
    permissions: "inherit",
    stateField: input.stateField,
    columns: input.columns.map((c) => ({ state: c.state, label: { en: c.en, ar: c.ar } })),
    cardFields: [...input.cardFields],
    allowedTransitions: [...input.allowedTransitions],
  });
}

/** The opportunity pipeline by stage; a card moves by the stage transitions the person may run. */
export const OPPORTUNITY_PIPELINE_BOARD: KanbanView = board({
  entity: "Opportunity",
  label: { en: "Pipeline", ar: "مسار المبيعات" },
  stateField: "stage",
  columns: [
    { state: "prospecting", en: "Prospecting", ar: "استكشاف" },
    { state: "qualification", en: "Qualification", ar: "تأهيل" },
    { state: "proposal", en: "Proposal", ar: "عرض" },
    { state: "negotiation", en: "Negotiation", ar: "تفاوض" },
    { state: "won", en: "Won", ar: "مكسوبة" },
    { state: "lost", en: "Lost", ar: "خاسرة" },
  ],
  cardFields: [
    "name",
    "account_id",
    "amount",
    "currency",
    "probability_pct",
    "expected_close_date",
  ],
  allowedTransitions: [
    "advance_to_qualification",
    "advance_to_proposal",
    "advance_to_negotiation",
    "win",
    "lose",
  ],
});

/**
 * Leads by status. `convert` is deliberately not offered: dropping a card on Converted would mark it
 * converted without creating the account, contact and opportunity, which is what converting is for —
 * the board links a qualified lead to the conversion on its record page instead.
 */
export const LEAD_STATUS_BOARD: KanbanView = board({
  entity: "Lead",
  label: { en: "Lead board", ar: "لوحة العملاء المحتملين" },
  stateField: "state",
  columns: [
    { state: "new", en: "New", ar: "جديد" },
    { state: "working", en: "Working", ar: "قيد المتابعة" },
    { state: "qualified", en: "Qualified", ar: "مؤهَّل" },
    { state: "converted", en: "Converted", ar: "محوَّل" },
    { state: "disqualified", en: "Disqualified", ar: "مستبعَد" },
  ],
  cardFields: ["full_name", "company", "source", "owner_id"],
  allowedTransitions: ["start_working", "qualify", "disqualify"],
});

export const ACTIVITY_LIST_VIEW: ListView = listView({
  entity: "Activity",
  label: "Activities",
  sortField: "due_at",
  columns: [
    { field: "subject", label: "Subject" },
    { field: "kind", label: "Kind" },
    { field: "state", label: "State" },
    { field: "due_at", label: "Due" },
    { field: "owner_user_id", label: "Owner" },
    { field: "opportunity_id", label: "Opportunity" },
    { field: "account_id", label: "Account" },
  ],
});

export const ERP_CORE_VIEWS: Readonly<Record<string, ViewDeclaration>> = {
  "account.list": ACCOUNT_LIST_VIEW,
  "invoice.list": INVOICE_LIST_VIEW,
  "item.list": ITEM_LIST_VIEW,
  "warehouse.list": WAREHOUSE_LIST_VIEW,
  "stock_level.list": STOCK_LEVEL_LIST_VIEW,
  "stock_movement.list": STOCK_MOVEMENT_LIST_VIEW,
  "vendor.list": VENDOR_LIST_VIEW,
  "purchase_order.list": PURCHASE_ORDER_LIST_VIEW,
  "goods_receipt.list": GOODS_RECEIPT_LIST_VIEW,
  "ledger_account.list": LEDGER_ACCOUNT_LIST_VIEW,
  "journal_entry.list": JOURNAL_ENTRY_LIST_VIEW,
  "payment.list": PAYMENT_LIST_VIEW,
  "bank_statement_line.list": BANK_STATEMENT_LINE_LIST_VIEW,
  "bank_statement_balance.list": BANK_STATEMENT_BALANCE_LIST_VIEW,
  "expense.list": EXPENSE_LIST_VIEW,
  "bill.list": BILL_LIST_VIEW,
  "department.list": DEPARTMENT_LIST_VIEW,
  "position.list": POSITION_LIST_VIEW,
  "employee.list": EMPLOYEE_LIST_VIEW,
  "leave_request.list": LEAVE_REQUEST_LIST_VIEW,
  "activity.list": ACTIVITY_LIST_VIEW,
  "opportunity.pipeline": OPPORTUNITY_PIPELINE_BOARD,
  "lead.board": LEAD_STATUS_BOARD,
};
