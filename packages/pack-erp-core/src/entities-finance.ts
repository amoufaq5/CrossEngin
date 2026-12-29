import type { Entity } from "@crossengin/types/meta-schema";

const AUDITABLE = ["auditable"] as const;

export const LEDGER_ACCOUNT_ENTITY: Entity = {
  name: "LedgerAccount",
  traits: [...AUDITABLE],
  fields: [
    { name: "account_code", type: { kind: "text", maxLength: 32 }, required: true, unique: true },
    { name: "name", type: { kind: "text", maxLength: 200 }, required: true, indexed: true },
    {
      name: "account_type",
      type: { kind: "enum", values: ["asset", "liability", "equity", "revenue", "expense"] },
      required: true,
      indexed: true,
    },
    {
      name: "currency",
      type: { kind: "text", maxLength: 3 },
      required: true,
      default: { kind: "literal", value: "USD" },
    },
    {
      name: "is_postable",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: true },
    },
    {
      name: "status",
      type: { kind: "enum", values: ["active", "archived"] },
      required: true,
      default: { kind: "literal", value: "active" },
    },
  ],
  indexes: [{ fields: ["account_type", "status"] }],
};

export const JOURNAL_ENTRY_ENTITY: Entity = {
  name: "JournalEntry",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "entry_number",
      type: { kind: "text", maxLength: 50 },
      required: true,
      unique: true,
      default: {
        kind: "sequence",
        sequence: "erp.journal_entry",
        format: "JE-{YYYY}-{SEQ:5}",
        resetPeriod: "yearly",
      },
    },
    { name: "entry_date", type: { kind: "date" }, required: true, indexed: true },
    { name: "book_id", type: { kind: "reference", target: "AccountingBook" }, indexed: true },
    {
      name: "fiscal_period_id",
      type: { kind: "reference", target: "FiscalPeriod" },
      indexed: true,
    },
    {
      name: "source",
      type: {
        kind: "enum",
        values: [
          "manual",
          "invoice",
          "bill",
          "payment",
          "payroll",
          "fx_revaluation",
          "depreciation",
          "system",
        ],
      },
      required: true,
      default: { kind: "literal", value: "manual" },
    },
    {
      name: "state",
      type: { kind: "enum", values: ["draft", "posted", "reversed"] },
      required: true,
      default: { kind: "literal", value: "draft" },
      indexed: true,
    },
    { name: "memo", type: { kind: "long_text" } },
    { name: "posted_at", type: { kind: "datetime" } },
  ],
  indexes: [{ fields: ["state", "entry_date"] }],
};

export const JOURNAL_LINE_ENTITY: Entity = {
  name: "JournalLine",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "journal_entry_id",
      type: { kind: "reference", target: "JournalEntry" },
      required: true,
      indexed: true,
    },
    {
      name: "ledger_account_id",
      type: { kind: "reference", target: "LedgerAccount" },
      required: true,
      indexed: true,
    },
    { name: "cost_center_id", type: { kind: "reference", target: "CostCenter" }, indexed: true },
    { name: "description", type: { kind: "text", maxLength: 300 } },
    {
      name: "debit",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction", min: 0 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    {
      name: "credit",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction", min: 0 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    {
      name: "currency",
      type: { kind: "text", maxLength: 3 },
      required: true,
      default: { kind: "literal", value: "USD" },
    },
    {
      name: "fx_rate",
      type: { kind: "decimal", precision: 20, scale: 10, min: 0 },
      required: true,
      default: { kind: "literal", value: 1 },
    },
    {
      name: "functional_debit",
      type: { kind: "decimal", precision: 17, scale: 3, money: "functional", min: 0 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    {
      name: "functional_credit",
      type: { kind: "decimal", precision: 17, scale: 3, money: "functional", min: 0 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
  ],
  indexes: [{ fields: ["journal_entry_id"] }, { fields: ["cost_center_id"] }],
};

// ---- Bank accounts and their statements (ADR-0504) --------------------------------------------

/** A bank account the business holds, whose statements are imported as `BankStatementLine`s. */
export const BANK_ACCOUNT_ENTITY: Entity = {
  name: "BankAccount",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "name",
      type: { kind: "text", maxLength: 80 },
      required: true,
      unique: true,
      indexed: true,
    },
    { name: "currency", type: { kind: "text", maxLength: 3 }, required: true },
    // The IBAN or account number a statement file names, compared on import so a statement for one
    // account cannot be loaded into another. A bank handle, not a person's data.
    {
      name: "account_identifier",
      type: { kind: "text", maxLength: 34 },
      classification: "commercial_sensitive",
    },
    // The asset account this bank's cash is posted to when a payment records one of its lines
    // (ADR-0506); unset, it goes to the tenant's cash account. `bankAccountLedgerGuard` refuses an
    // account that is not an active, postable asset.
    {
      name: "ledger_account_id",
      type: { kind: "reference", target: "LedgerAccount" },
      indexed: true,
    },
    {
      name: "is_active",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: true },
    },
  ],
};

/**
 * One booked line from a bank statement, as the bank reported it: positive is money in, negative is
 * money out. Imported, never typed: `external_id` is the bank's own id for the line (or a fingerprint
 * of it), unique within its account, which is what makes importing one file twice write nothing the
 * second time. A line is matched by the `Payment`s that name it (ADR-0505: one or several), and by the
 * `PaymentBankLine` shares of payments spread over several lines (ADR-0508).
 */
export const BANK_STATEMENT_LINE_ENTITY: Entity = {
  name: "BankStatementLine",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "bank_account_id",
      type: { kind: "reference", target: "BankAccount" },
      required: true,
      indexed: true,
    },
    {
      name: "external_id",
      type: { kind: "text", maxLength: 120 },
      required: true,
      unique: { scope: ["bank_account_id"] },
    },
    { name: "booking_date", type: { kind: "date" }, required: true, indexed: true },
    { name: "value_date", type: { kind: "date" } },
    {
      name: "amount",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction" },
      required: true,
    },
    { name: "currency", type: { kind: "text", maxLength: 3 }, required: true },
    { name: "description", type: { kind: "text", maxLength: 500 } },
    // Who paid or was paid. Often a company, and sometimes a person, so it is read by the roles
    // that reconcile and not by every viewer.
    { name: "counterparty", type: { kind: "text", maxLength: 200 }, classification: "pii" },
    { name: "reference", type: { kind: "text", maxLength: 140 }, indexed: true },
  ],
  indexes: [{ fields: ["bank_account_id", "booking_date"] }],
};

/**
 * One bank statement's booked balances (ADR-0594): what the account held when the statement opened
 * and when it closed, as the bank stated them in the file the lines were imported from (CAMT.053
 * `OPBD`/`PRCD` and `CLBD`, MT940 `:60F:` and `:62F:`). It is what the ledger reconciliation compares
 * the bank account's ledger balance with. Imported with the lines, or typed from a statement the bank
 * sent only on paper (`file_format: manual`); fixed once written, as the lines are.
 */
export const BANK_STATEMENT_BALANCE_ENTITY: Entity = {
  name: "BankStatementBalance",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "bank_account_id",
      type: { kind: "reference", target: "BankAccount" },
      required: true,
      indexed: true,
    },
    {
      name: "statement_reference",
      type: { kind: "text", maxLength: 120 },
      required: true,
      unique: { scope: ["bank_account_id"] },
    },
    {
      name: "file_format",
      type: { kind: "enum", values: ["camt053", "mt940", "manual", "open_banking"] },
      required: true,
      default: { kind: "literal", value: "manual" },
    },
    { name: "opening_date", type: { kind: "date" } },
    // How the bank dated the opening balance (ADR-0624, closing ADR-0599's open question): CAMT
    // `OPBD` on the statement's own first day (`opening_day`), CAMT `PRCD` and MT940 `:60F:`/`:60M:`
    // on the previous statement's closing date (`previous_closing`). Unset when no opening balance
    // was stated, or on a statement imported before the import recorded it — read then with the
    // one-day tolerance the continuity check always had.
    {
      name: "opening_balance_basis",
      type: { kind: "enum", values: ["opening_day", "previous_closing"] },
    },
    {
      name: "opening_balance",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction" },
    },
    { name: "closing_date", type: { kind: "date" }, required: true, indexed: true },
    {
      name: "closing_balance",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction" },
      required: true,
    },
    { name: "currency", type: { kind: "text", maxLength: 3 }, required: true },
    // Whether the statement's own booked lines carried its opening balance to its closing one, as
    // the import read them; unset when no opening balance was stated.
    { name: "lines_add_up", type: { kind: "boolean" } },
    // What the balance is (ADR-0619): a statement's closing booked balance, or a reading a bank
    // feed took during the day — booked (pending items excluded) or available (pending items and
    // any overdraft included). Only a closing balance starts or ends a statement in the chain.
    {
      name: "balance_type",
      type: {
        kind: "enum",
        values: ["closing_booked", "interim_booked", "interim_available"],
      },
      // Not required: a row written before this field read back with none, and absent means a
      // closing balance, so an upgrade adds a nullable column and moves no row.
      default: { kind: "literal", value: "closing_booked" },
    },
  ],
  indexes: [{ fields: ["bank_account_id", "closing_date"] }],
};

export const PAYMENT_ENTITY: Entity = {
  name: "Payment",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "payment_number",
      type: { kind: "text", maxLength: 50 },
      required: true,
      unique: true,
      default: {
        kind: "sequence",
        sequence: "erp.payment",
        format: "PAY-{YYYY}-{SEQ:5}",
        resetPeriod: "yearly",
      },
    },
    {
      name: "direction",
      type: { kind: "enum", values: ["inbound", "outbound"] },
      required: true,
      indexed: true,
    },
    {
      name: "method",
      type: { kind: "enum", values: ["bank_transfer", "card", "cash", "cheque", "ach", "wire"] },
      required: true,
      default: { kind: "literal", value: "bank_transfer" },
    },
    { name: "account_id", type: { kind: "reference", target: "Account" }, indexed: true },
    // The document this payment applies to (one of, by direction: an inbound payment may name
    // only an invoice, an outbound one only a bill). Lets partial payments accumulate against a
    // specific invoice/bill and auto-settle it. Enforced by operate-runtime's
    // `paymentAllocationGuard` (ADR-0468), which also refuses a negative `amount`.
    { name: "invoice_id", type: { kind: "reference", target: "Invoice" }, indexed: true },
    { name: "bill_id", type: { kind: "reference", target: "Bill" }, indexed: true },
    {
      name: "amount",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction", min: 0 },
      required: true,
    },
    // Cash actually moved (reporting currency). When it differs from `amount`, the
    // gap is booked as realized FX gain/loss on settlement.
    {
      name: "cash_amount",
      type: { kind: "decimal", precision: 17, scale: 3, money: "functional", min: 0 },
    },
    // What the bank took (ADR-0505): kept from a receipt, or charged on top of a transfer out. The
    // `amount` still settles the document; the settlement posts the fee to bank charges and the net
    // to cash, so a fee-netted transfer clears its whole invoice and cash moves by what the bank says.
    {
      name: "fee_amount",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction", min: 0 },
    },
    {
      name: "currency",
      type: { kind: "text", maxLength: 3 },
      required: true,
      default: { kind: "literal", value: "USD" },
    },
    {
      name: "state",
      type: { kind: "enum", values: ["draft", "pending", "completed", "failed", "refunded"] },
      required: true,
      default: { kind: "literal", value: "draft" },
      indexed: true,
    },
    { name: "paid_at", type: { kind: "datetime" } },
    { name: "reference", type: { kind: "text", maxLength: 120 } },
    {
      name: "bank_reference",
      type: { kind: "text", maxLength: 120 },
      classification: "commercial_sensitive",
    },
    // The bank statement line this payment records (ADR-0504). Several payments may record one line
    // when one transfer settled several documents (ADR-0505); `bankLineMatchGuard` holds them to the
    // line's currency and direction, and their net cash between them to no more than its amount.
    {
      name: "bank_statement_line_id",
      type: { kind: "reference", target: "BankStatementLine" },
      indexed: true,
    },
    // The card gateway's payout that paid this payment's money out to the bank (ADR-0649): a Stripe
    // payout id, or an Adyen settlement batch. Filled once by the payment-gateway sync, only for a
    // company that books card money through a gateway clearing account; filling it moves the
    // payment's cash from that account to cash, and a refund reverses the move.
    { name: "payout_reference", type: { kind: "text", maxLength: 120 }, indexed: true },
    // The gateway's payout that deducted this payment's refund (ADR-0658): a card payment refunded
    // after its money was paid out is refunded out of the gateway's balance, not the bank, so its
    // refund waits in the clearing account until the payout that carried it is recorded here, which
    // moves it out of cash. Filled once while refunded, by the sync or a person; cleared if that
    // payout failed.
    { name: "refund_payout_reference", type: { kind: "text", maxLength: 120 }, indexed: true },
  ],
  indexes: [{ fields: ["direction", "state"] }, { fields: ["account_id"] }],
};

/**
 * One payment's share of one bank statement line (ADR-0508): what a payment spread over several
 * lines — one transfer the bank booked as two, a customer who paid one invoice in instalments the
 * person recorded as one payment — says each line holds of its cash. `amount` is cash, like the
 * line's own amount, so a line's payments and shares add up against it directly. A payment's
 * `bank_statement_line_id`, when set, holds whatever cash its shares leave over.
 */
export const PAYMENT_BANK_LINE_ENTITY: Entity = {
  name: "PaymentBankLine",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "payment_id",
      type: { kind: "reference", target: "Payment" },
      required: true,
      indexed: true,
    },
    {
      name: "bank_statement_line_id",
      type: { kind: "reference", target: "BankStatementLine" },
      required: true,
      indexed: true,
      unique: { scope: ["payment_id"] },
    },
    {
      name: "amount",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction", min: 0 },
      required: true,
    },
  ],
};

export const EXPENSE_ENTITY: Entity = {
  name: "Expense",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "expense_number",
      type: { kind: "text", maxLength: 50 },
      required: true,
      unique: true,
      default: {
        kind: "sequence",
        sequence: "erp.expense",
        format: "EXP-{YYYY}-{SEQ:5}",
        resetPeriod: "yearly",
      },
    },
    {
      name: "employee_id",
      type: { kind: "reference", target: "Employee" },
      required: true,
      indexed: true,
    },
    {
      name: "category",
      type: {
        kind: "enum",
        values: ["travel", "meals", "lodging", "supplies", "software", "training", "other"],
      },
      required: true,
      default: { kind: "literal", value: "other" },
    },
    {
      name: "amount",
      type: { kind: "decimal", precision: 15, scale: 3, money: "transaction", min: 0 },
      required: true,
    },
    {
      name: "currency",
      type: { kind: "text", maxLength: 3 },
      required: true,
      default: { kind: "literal", value: "USD" },
    },
    {
      name: "state",
      type: { kind: "enum", values: ["draft", "submitted", "approved", "reimbursed", "rejected"] },
      required: true,
      default: { kind: "literal", value: "draft" },
      indexed: true,
    },
    { name: "incurred_on", type: { kind: "date" }, required: true, indexed: true },
    { name: "description", type: { kind: "long_text" } },
    { name: "receipt", type: { kind: "file" } },
  ],
  indexes: [{ fields: ["employee_id", "state"] }],
};

export const BILL_ENTITY: Entity = {
  name: "Bill",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "bill_number",
      type: { kind: "text", maxLength: 50 },
      required: true,
      unique: true,
      default: {
        kind: "sequence",
        sequence: "erp.bill",
        format: "BILL-{YYYY}-{SEQ:5}",
        resetPeriod: "yearly",
      },
    },
    {
      name: "vendor_id",
      type: { kind: "reference", target: "Vendor" },
      required: true,
      indexed: true,
    },
    {
      name: "purchase_order_id",
      type: { kind: "reference", target: "PurchaseOrder" },
      indexed: true,
    },
    { name: "bill_date", type: { kind: "date" }, required: true, indexed: true },
    { name: "due_date", type: { kind: "date" }, required: true, indexed: true },
    {
      name: "state",
      type: { kind: "enum", values: ["draft", "approved", "paid", "overdue", "void"] },
      required: true,
      default: { kind: "literal", value: "draft" },
      indexed: true,
    },
    {
      name: "subtotal",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction", min: 0 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    {
      name: "tax_total",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction", min: 0 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    {
      name: "total",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction", min: 0 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    {
      name: "currency",
      type: { kind: "text", maxLength: 3 },
      required: true,
      default: { kind: "literal", value: "USD" },
    },
    // Tax this business withholds from the vendor at recognition (credited to the
    // withholding-payable account; not part of `total`). Stamped by the recognition effect
    // from the lines' withholding TaxCodes; settlement and AP aging subtract it from `total`.
    // The same precision as `total`, because the stamp is written without validation.
    {
      name: "withholding_total",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction", min: 0 },
    },
    // Stamped by payment application when payments first cover the bill.
    { name: "paid_at", type: { kind: "datetime" } },
    // Foreign→functional rate captured at approval; period-close revaluation compares the
    // period-end rate against this (absent → treated as 1).
    { name: "booking_rate", type: { kind: "decimal", precision: 20, scale: 10, min: 0 } },
  ],
  indexes: [{ fields: ["state", "due_date"] }, { fields: ["vendor_id", "state"] }],
};

export const BILL_LINE_ENTITY: Entity = {
  name: "BillLine",
  traits: [...AUDITABLE],
  fields: [
    { name: "bill_id", type: { kind: "reference", target: "Bill" }, required: true, indexed: true },
    { name: "item_id", type: { kind: "reference", target: "Item" }, indexed: true },
    { name: "description", type: { kind: "text", maxLength: 300 }, required: true },
    {
      name: "quantity",
      type: { kind: "decimal", precision: 16, scale: 3, min: 0 },
      required: true,
      default: { kind: "literal", value: 1 },
    },
    {
      name: "unit_price",
      type: { kind: "decimal", precision: 14, scale: 4, min: 0 },
      required: true,
    },
    {
      name: "amount",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction", min: 0 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    // Optional per-line TaxCode: drives a per-code input-tax line in the bill's
    // recognition GL posting (VAT/GST breakdown).
    { name: "tax_code_id", type: { kind: "reference", target: "TaxCode" }, indexed: true },
    // Optional: the purchase order line this bill line invoices. When set, approving the bill
    // matches the line against the order's price and its received quantity (three-way match), and
    // clears the receipt's received-not-invoiced credit.
    {
      name: "purchase_order_line_id",
      type: { kind: "reference", target: "PurchaseOrderLine" },
      indexed: true,
    },
  ],
  indexes: [{ fields: ["bill_id"] }],
};

export const WHT_CERTIFICATE_ENTITY: Entity = {
  name: "WhtCertificate",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "certificate_number",
      type: { kind: "text", maxLength: 50 },
      required: true,
      unique: true,
      default: {
        kind: "sequence",
        sequence: "erp.wht_certificate",
        format: "WHT-{YYYY}-{SEQ:5}",
        resetPeriod: "yearly",
      },
    },
    // The sale the tax was withheld on, and the customer who withheld it.
    { name: "invoice_id", type: { kind: "reference", target: "Invoice" }, indexed: true },
    { name: "account_id", type: { kind: "reference", target: "Account" }, indexed: true },
    // The authority/customer's certificate reference proving remittance.
    { name: "certificate_ref", type: { kind: "text", maxLength: 120 } },
    {
      name: "amount",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction", min: 0 },
      required: true,
    },
    {
      name: "currency",
      type: { kind: "text", maxLength: 3 },
      required: true,
      default: { kind: "literal", value: "USD" },
    },
    { name: "issue_date", type: { kind: "date" }, required: true, indexed: true },
    {
      name: "state",
      type: { kind: "enum", values: ["draft", "confirmed", "void"] },
      required: true,
      default: { kind: "literal", value: "draft" },
      indexed: true,
    },
    { name: "confirmed_at", type: { kind: "datetime" } },
  ],
  indexes: [{ fields: ["state", "issue_date"] }, { fields: ["invoice_id"] }],
};

export const ERP_CORE_FINANCE_ENTITIES: readonly Entity[] = [
  LEDGER_ACCOUNT_ENTITY,
  JOURNAL_ENTRY_ENTITY,
  JOURNAL_LINE_ENTITY,
  BANK_ACCOUNT_ENTITY,
  BANK_STATEMENT_LINE_ENTITY,
  BANK_STATEMENT_BALANCE_ENTITY,
  PAYMENT_ENTITY,
  PAYMENT_BANK_LINE_ENTITY,
  EXPENSE_ENTITY,
  BILL_ENTITY,
  BILL_LINE_ENTITY,
  WHT_CERTIFICATE_ENTITY,
];
