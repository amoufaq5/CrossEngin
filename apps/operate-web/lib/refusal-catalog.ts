// What every refusal the API can answer means, in plain words, and what the person who met it can
// do about it (ADR-0495).
//
// Keyed by the refusal's code — the `error` of an `{error, detail}` body, or a gateway problem's
// `extensions.error` — and, for a problem that carries no code, by its `type` URI. The census of
// what the server emits is `packages/testing/src/strategy/refusal-codes.ts`, which reads this file
// as text and fails in both directions: a code the server can answer with no entry here, and an
// entry here the server no longer answers. So a new refusal cannot reach a person as a bare token.
//
// An entry that depends on which field or which setting reads the **structured** fields the body
// already carries (`field`, `target`, `referencedBy`, …) and never the prose `detail`, which is
// written for a developer and may be reworded.

export type RefusalFields = Readonly<Record<string, unknown>>;
export type RefusalText = string | ((fields: RefusalFields) => string);
type Text = RefusalText;

export interface RefusalEntry {
  /** What happened, for the person who met it. */
  readonly what: Text;
  /** What they can do about it, naming the page or the role who can. */
  readonly fix: Text;
}

const ADMIN = "a workspace administrator";
const OPERATOR = "a platform operator";
const SETTINGS_FINANCE = "Administration → Settings → Finance & tax";
const RETRY = "Wait a moment and try again. If it keeps happening, tell a platform operator.";
const RELOAD = "Reload the page to see the current version, then make your change again.";
const REPAIR = `Tell ${OPERATOR}: stored data needs repairing. Retrying will not help.`;
const FIX_INPUT = "Check what you entered against the message below and submit it again.";
const ASK_ROLE = `Ask ${ADMIN} for a role that allows it.`;
const DEPLOYMENT = `This is decided by how the deployment is configured; tell ${OPERATOR}.`;

export function str(fields: RefusalFields, key: string): string | null {
  const v = fields[key];
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

/** The `reference` object a `server_reference_unresolved` body carries: which record, field and target. */
export function referenceTarget(fields: RefusalFields): string | null {
  const ref = fields["reference"];
  if (typeof ref !== "object" || ref === null || !("target" in ref)) return null;
  const target = (ref as { readonly target: unknown }).target;
  return typeof target === "string" && target !== "" ? target : null;
}

/** The `shortfall` a `stock_insufficient` body carries (ADR-0522), worded for a person. */
function shortfall(fields: RefusalFields): {
  item: string;
  warehouse: string;
  available: string;
  requested: string;
  lot: string | null;
} | null {
  const s = fields["shortfall"];
  if (typeof s !== "object" || s === null) return null;
  const f = s as RefusalFields;
  const available = str(f, "available");
  const requested = str(f, "requested");
  if (available === null || requested === null) return null;
  const sku = str(f, "sku");
  const code = str(f, "warehouseCode");
  return {
    item: sku !== null ? `Item ${sku}` : "This item",
    warehouse: code !== null ? `warehouse ${code}` : "that warehouse",
    available,
    requested,
    lot: str(f, "lotNumber"),
  };
}

function fieldName(fields: RefusalFields, fallback = "a field"): string {
  const f = str(fields, "field");
  return f === null ? fallback : `“${f}”`;
}

function e(what: Text, fix: Text): RefusalEntry {
  return { what, fix };
}

const unreadable = (thing: string): RefusalEntry =>
  e(
    `A stored ${thing} could not be read, so nothing was shown rather than an incomplete answer.`,
    REPAIR,
  );
const unavailable = (thing: string): RefusalEntry =>
  e(`${thing} could not be reached just now; nothing was changed.`, RETRY);
const notFound = (thing: string): RefusalEntry =>
  e(
    `That ${thing} does not exist, or it is not visible to you.`,
    "Check the link, then go back to the list and open it from there.",
  );
const unrecorded = (act: string): RefusalEntry =>
  e(
    `${act} could not be written to the audit trail, so it was not done — every such action must leave a record.`,
    RETRY,
  );
const locked = (noun: string, correction: string): RefusalEntry =>
  e(
    `This ${noun} can no longer be edited or deleted: it has already been recorded in the books.`,
    correction,
  );
const lockedLines = (noun: string, correction: string): RefusalEntry =>
  e(
    `The lines of this ${noun} can no longer be added, changed or removed: the ${noun} has already been recorded.`,
    correction,
  );
const operatorOnly = (what: string, fix = `Tell ${OPERATOR}.`): RefusalEntry => e(what, fix);
const notServed = (what: string): RefusalEntry => e(what, DEPLOYMENT);
const conflict = (what: string): RefusalEntry => e(what, RELOAD);
const fourEyes = (what: string): RefusalEntry =>
  e(what, "A second person has to do this step. Ask a colleague with the same role to do it.");
const badInput = (what: string): RefusalEntry => e(what, FIX_INPUT);
const aiRefusal = (what: string, fix: string): RefusalEntry => e(what, fix);
const askAgain = (what: string): RefusalEntry =>
  e(
    `${what} Nothing was fetched.`,
    "Ask again in different words, or filter the list yourself with the column filters.",
  );
const taxReturn = (what: string, fix: string): RefusalEntry => e(what, fix);

export const REFUSAL_CATALOG: Readonly<Record<string, RefusalEntry>> = {
  // ---- records: reading, writing, lifecycle --------------------------------------------------
  not_found: notFound("record"),
  conflict: conflict(
    "Someone else changed this record after you opened it, so your change was not saved.",
  ),
  state_changed: conflict(
    "Someone else moved this record to a different status while you were saving it; nothing was saved.",
  ),
  transition_conflict: conflict(
    "Someone else moved this record on while your action was running; nothing was saved.",
  ),
  invalid_transition: e((f) => {
    const from = Array.isArray(f["allowedFrom"])
      ? (f["allowedFrom"] as unknown[]).filter((s) => typeof s === "string")
      : [];
    return from.length > 0
      ? `That action is not available from the record's current status. It can be taken from: ${from.join(", ")}.`
      : "That action is not available from the record's current status.";
  }, "Reload the record to see its current status and the actions it offers now."),
  missing_transition_spec: operatorOnly(
    "This action is declared but the server has no definition for it; it is a configuration fault.",
  ),
  lifecycle_state_not_initial: e(
    "A new record always starts in its first status; you cannot create one directly in a later status.",
    "Create the record without choosing a status, then use its actions (for example Submit or Approve) to move it on.",
  ),
  lifecycle_state_not_writable: e(
    "A record's status cannot be edited directly; it only moves through its actions, which apply the checks and postings that go with each step.",
    "Use the action buttons on the record (for example Send, Approve or Void) instead of editing the status.",
  ),
  validation_failed: e(
    "Some fields are missing or not in the expected form, so nothing was saved.",
    "Correct the highlighted fields and save again.",
  ),
  field_not_declared: e(
    (f) => `${fieldName(f)} is not a field of this kind of record, so the change was refused.`,
    "Remove that field from what you are saving. If it should exist, a workspace designer has to add it to the system.",
  ),
  field_server_owned: e(
    (f) => `${fieldName(f)} is filled in by the system and cannot be set by hand.`,
    "Leave that field out; it is set automatically when the record is saved or moves on.",
  ),
  id_conflict: e(
    "A record with that id already exists, and creating a new one cannot replace it.",
    "Leave the id empty so one is assigned, or open the existing record and edit it instead.",
  ),
  record_id_malformed: badInput(
    "The record id you supplied is not in the allowed form (1–200 letters, digits, '_' or '-').",
  ),
  unique_violation: e(
    (f) => `${fieldName(f, "A value")} must be unique, and another record already uses that value.`,
    (f) =>
      `Choose a different value for ${fieldName(f, "that field")}, or open the record that already has it.`,
  ),
  reference_not_found: e(
    (f) => `${fieldName(f)} points to a record that does not exist in this workspace.`,
    "Pick an existing record for that field, or create the record it should point to first.",
  ),
  server_reference_unresolved: e(
    (f) => {
      const target = referenceTarget(f);
      return target === "LedgerAccount"
        ? "This action posts to the general ledger, and one of the ledger accounts it needs is not set up in your settings, or names an account that does not exist."
        : `This action creates a record that must point to an existing ${target ?? "record"}, and none was found; nothing was saved.`;
    },
    (f) =>
      referenceTarget(f) === "LedgerAccount"
        ? `Ask ${ADMIN} to set the account codes in ${SETTINGS_FINANCE} to accounts in your chart of accounts. A workspace with no chart can ask ${OPERATOR} for the starter chart of accounts.`
        : `Ask ${ADMIN} to check the related settings, or create the ${referenceTarget(f) ?? "missing record"} first.`,
  ),
  record_referenced: e((f) => {
    const by = str(f, "referencedBy");
    return `This record cannot be deleted because ${by === null ? "other records" : `${by} records`} still refer to it.`;
  }, "Remove or change those records first, then delete this one."),
  write_failed: e(
    "The change could not be saved because of a server error; nothing was saved.",
    RETRY,
  ),
  page_unreadable: unreadable("record on this page"),
  read_ceiling_exceeded: e(
    "This action needs to read more records than the system reads at once, so it was refused rather than computed from part of them.",
    `Tell ${OPERATOR}; the action cannot be completed for a set this large yet.`,
  ),
  method_not_allowed: operatorOnly("That kind of request is not accepted here."),
  operation_not_served: notServed("This deployment does not offer that action."),
  not_implemented: notServed("This action is listed but not implemented on this deployment."),
  associations_unsupported: notServed("This deployment's storage does not support linked records."),
  credential_required: e("You need to be signed in to do this.", "Sign in again and retry."),
  tenant_required: e(
    "This request was not made on behalf of a workspace.",
    "Sign in again and retry.",
  ),
  forbidden: e("Your role does not allow this action.", ASK_ROLE),
  authentication_required: e("You need to be signed in to do this.", "Sign in again and retry."),
  unauthenticated: e("Your session has ended.", "Sign in again."),
  unauthorized: e("The request did not carry valid credentials.", "Sign in again and retry."),
  invalid_signature: e("The request's signature did not verify.", "Sign in again and retry."),
  timestamp_outside_tolerance: e(
    "The request was signed too long ago to be accepted.",
    "Check the clock on the sending system and retry.",
  ),
  maker_cannot_approve: fourEyes(
    "You prepared or last changed this record, so you cannot also approve it.",
  ),
  maker_checker_unverifiable: e(
    "Who prepared this record cannot be established, so it cannot be shown that the approver is a different person.",
    "Sign in as a person (not a shared key) and retry, or ask a colleague to approve it.",
  ),

  // ---- list queries ---------------------------------------------------------------------------
  filter_not_served: e(
    (f) => `This list cannot be filtered on ${fieldName(f, "that field")}.`,
    "Remove that filter, or ask a workspace designer to make the field filterable.",
  ),
  filter_operator_not_served: badInput("That kind of filter comparison is not supported."),
  id_in_too_many_values: e(
    "That request names more records by id than one list request takes.",
    "Split the ids into requests of at most 200 each.",
  ),
  filter_not_served_by_store: notServed(
    "This deployment's storage cannot filter on that field, so the filter was refused rather than ignored.",
  ),
  search_not_served: e(
    "This list has no text fields to search.",
    "Use a filter on a specific field instead of the search box.",
  ),
  search_not_served_by_store: notServed(
    "This deployment's storage cannot search that field, so the search was refused rather than ignored.",
  ),
  query_not_served: notServed("This deployment's storage cannot answer that query."),
  filter_addresses_withheld_field: e(
    (f) =>
      `You cannot filter on ${fieldName(f, "that field")} because some of the rows in this list are hidden from you, and the filter would reveal their contents.`,
    "Remove that filter.",
  ),
  search_addresses_withheld_field: e(
    "Searching this list would reveal the contents of rows hidden from you, so search is unavailable here.",
    "Use a filter on a field you can read instead.",
  ),
  sort_addresses_withheld_field: e(
    (f) =>
      `You cannot sort on ${fieldName(f, "that field")} because some of the rows in this list are hidden from you.`,
    "Sort on a different column.",
  ),
  cursor_not_for_this_request: e(
    "The list's page position no longer matches the list you are viewing.",
    "Go back to the first page of the list.",
  ),
  cursor_key_retired: e(
    "The list's page position was made with a key this system has since replaced.",
    "Go back to the first page of the list.",
  ),
  cursor_plaintext_refused: e(
    "The list's page position is in an old format this system no longer accepts.",
    "Go back to the first page of the list.",
  ),
  cursor_unreadable: e(
    "The list's page position could not be read.",
    "Go back to the first page of the list.",
  ),
  limit_not_an_integer: badInput("The page size must be a whole number."),
  status_not_a_declared_value: badInput("That status filter is not one of the allowed values."),
  severity_not_a_declared_value: badInput("That severity filter is not one of the allowed values."),
  invalid_query: badInput("The list's filter options are not valid."),

  // ---- money and the general ledger ------------------------------------------------------------
  period_locked: e(
    "The date of this entry falls in an accounting period that is closed or locked, so nothing can be posted into it.",
    `Use a date in an open period, or ask your finance lead to reopen the period (Reports → Period close).`,
  ),
  period_unresolvable: e(
    "More accounting periods cover this date than the system could check, so it could not tell whether the period is open.",
    `Ask your finance lead to check the fiscal periods for overlaps (Reports → Period close).`,
  ),
  exchange_rate_unresolved: e(
    "This document is in a foreign currency and there is no exchange rate to your home currency dated on or before it.",
    "Add an exchange rate for that currency pair (the Exchange Rates list), dated on or before the document, then retry.",
  ),
  exchange_rate_ambiguous: e(
    "Too many exchange rates for this currency pair share one date, so the system could not tell which one applies.",
    "Remove the duplicate rates for that date from the Exchange Rates list, keeping the one you mean, then retry.",
  ),
  currency_invalid: badInput("A currency must be a three-letter code such as USD or EUR."),
  currency_precision_unsupported: e(
    "That currency cannot be booked here: it has more than three decimal places, or no minor unit at all.",
    "Use a circulating currency. The ledger holds up to three decimal places (such as KWD, BHD or OMR).",
  ),
  currency_precision_mismatch: e(
    "The decimal places you set do not match the currency's standard (ISO 4217) minor unit.",
    "Set the decimal places to the currency's own: 3 for KWD, BHD, OMR and JOD, 0 for JPY, 2 for most others.",
  ),
  amount_finer_than_currency: e(
    "An amount has more decimal places than its currency has.",
    "Enter it in the currency's own unit: whole cents for USD, whole fils for KWD, whole yen for JPY. It is refused rather than rounded.",
  ),
  functional_amount_mismatch: badInput(
    "A line's home-currency amount does not match its amount at its exchange rate.",
  ),
  functional_currency_undeclared: e(
    "Your workspace's home currency is not set.",
    `Ask ${ADMIN} to set it in ${SETTINGS_FINANCE}.`,
  ),
  unbalanced_journal_entry: e(
    "The debits and credits of this journal entry do not add up to the same total.",
    "Correct the line amounts so the entry balances, then post it.",
  ),
  empty_journal_entry: e(
    "A journal entry needs at least two lines before it can be posted.",
    "Add the lines, then post it.",
  ),
  single_line_journal_entry: e(
    "A journal entry needs at least two lines before it can be posted.",
    "Add the balancing line, then post it.",
  ),
  unverifiable_journal_entry: e(
    "This journal entry has more lines than the system can check at once, so its balance could not be confirmed.",
    "Split it into smaller entries.",
  ),
  entry_number_reserved: badInput(
    "That entry number pattern is reserved for entries the system creates.",
  ),
  posted_entry_immutable: locked(
    "journal entry",
    "To correct it, reverse it and post a new entry.",
  ),
  posted_entry_locked_lines: lockedLines(
    "journal entry",
    "To correct it, reverse it and post a new entry.",
  ),
  reversal_source_already_reversed: e(
    "The entry this one reverses has already been reversed.",
    "Nothing more to undo; if the figures are still wrong, post a correcting entry.",
  ),
  invoice_locked: locked("invoice", "To correct it, void it or issue a credit note."),
  invoice_locked_lines: lockedLines("invoice", "To correct it, void it or issue a credit note."),
  bill_locked: locked("bill", "To correct it, void it, which reverses its posting."),
  bill_locked_lines: lockedLines("bill", "To correct it, void it, which reverses its posting."),
  payment_locked: locked(
    "payment",
    "If the money was returned, refund the payment, which reverses its settlement.",
  ),
  tax_return_locked: locked("tax return", "Amend it instead, or reverse its payment."),
  sales_order_locked: locked("sales order", "Cancel it instead."),
  sales_order_locked_lines: lockedLines("sales order", "Cancel it instead and create a new order."),
  purchase_order_locked: locked("purchase order", "Cancel it instead and raise a new order."),
  purchase_order_locked_lines: lockedLines(
    "purchase order",
    "Cancel it instead and raise a new order.",
  ),
  goods_receipt_locked: locked(
    "goods receipt",
    "Cancel it instead, which takes back what it received.",
  ),
  wht_certificate_locked: locked(
    "withholding tax certificate",
    "Void it instead, which reverses its clearing.",
  ),
  fiscal_period_locked: e(
    "This accounting period is closed or locked, so it cannot be edited.",
    "Reopen it first if a change is really needed.",
  ),
  document_locked: locked(
    "document",
    "Use its actions (for example Void or Cancel) to correct it.",
  ),
  document_locked_lines: lockedLines(
    "document",
    "Use its actions (for example Void or Cancel) to correct it.",
  ),
  document_partly_settled: e(
    "Payments have already been applied to this document, so it cannot be moved back without undoing them.",
    "Refund the payments first, then retry.",
  ),
  credit_note_issued_by_void: e(
    "This credit note was created by voiding an invoice, and voiding it would leave that invoice in an impossible state.",
    "Issue a new invoice for the amount instead.",
  ),
  uncovered_settlement: e(
    "This document cannot be marked paid while part of it is still owed.",
    "Record the remaining payment, or issue a credit note or write-off for the balance.",
  ),
  settlement_coverage_unverifiable: e(
    "This document's total is not a readable number, so what is owed on it could not be worked out.",
    "Correct the document's total, then retry.",
  ),
  posting_ambiguous: e(
    "More than one tax return names this journal entry as its payment, so the system cannot tell which return it pays.",
    "Correct the tax returns so only one names it.",
  ),
  payment_names_several_documents: e(
    "A payment can settle one invoice or one bill, not both.",
    "Record a separate payment for each document.",
  ),
  payment_direction_mismatch: e(
    "This payment's direction does not match the document: money received settles an invoice and money paid out settles a bill.",
    "Change the payment's direction, or point it at the right kind of document.",
  ),
  payment_amount_negative: badInput(
    "A payment amount cannot be negative; refund a payment to return money.",
  ),
  payment_currency_mismatch: e(
    "This payment is in a different currency from the document it settles.",
    "Record the payment in the document's currency.",
  ),
  withholding_unrecorded: notServed(
    "This document carries withholding tax, but this system has nowhere to record it on the document.",
  ),
  tax_total_disagrees: e(
    "The document's total is not its lines' net amount plus the tax worked out for them.",
    "Correct the total, or the lines or tax codes, so they agree.",
  ),
  tax_code_not_applicable: e(
    "A tax code on this document has no rule in your tax jurisdiction for the document's date.",
    `Pick a different tax code, or ask ${ADMIN} to add a tax rule for it.`,
  ),
  tax_jurisdiction_unresolved: e(
    "Your default tax jurisdiction does not match exactly one active jurisdiction, so the tax could not be worked out.",
    `Ask ${ADMIN} to correct the default tax jurisdiction in ${SETTINGS_FINANCE}.`,
  ),
  timezone_unresolvable: e(
    "The time zone you entered is not one the server recognises, so the settings were not saved.",
    "Enter an IANA time zone name, such as Asia/Dubai or Europe/Berlin, and save again.",
  ),
  tax_rule_ambiguous: e(
    "A line names no tax code, and more than one standard tax rule could apply to it.",
    "Choose a tax code on each line.",
  ),
  tax_rule_reverse_charge_withholding: e(
    "A withholding tax code is set up as reverse-charge, which is not a valid combination.",
    `Ask ${ADMIN} to correct that tax rule.`,
  ),
  tax_rule_unreadable: e(
    "Some tax rules for your jurisdiction are incomplete, and one of them might be the rule that applies.",
    `Ask ${ADMIN} to complete or remove those tax rules.`,
  ),
  tax_reverse_charge_unposted: e(
    "A line carries reverse-charge tax and there is no account to post it to.",
    `Ask ${ADMIN} to set the tax accounts in ${SETTINGS_FINANCE}.`,
  ),
  tax_ledger_unconverted: taxReturn(
    "Part of the tax account's balance is in another currency and was never converted, so the remittance cannot be worked out.",
    "Ask your finance lead to review the tax account's entries.",
  ),
  tax_remittance_account_unresolved: taxReturn(
    "A tax account this tax return pays from is not set up.",
    `Ask ${ADMIN} to set the tax and cash accounts in ${SETTINGS_FINANCE}.`,
  ),
  tax_remittance_already_reversed: taxReturn(
    "This tax payment has already been reversed.",
    "Nothing more to undo.",
  ),
  tax_remittance_exceeds_ledger: taxReturn(
    "This tax return pays more than the tax account holds.",
    "Check the return's figures against the tax account.",
  ),
  tax_remittance_number_taken: taxReturn(
    "The entry number for this tax payment is already used.",
    "Ask your finance lead to check for a duplicate entry.",
  ),
  tax_remittance_paid_outside_posting: taxReturn(
    "This tax return was marked paid without posting the payment, so there is no posting to reverse.",
    "Record the correction with a manual journal entry.",
  ),
  tax_remittance_reinstate_via_return: taxReturn(
    "A tax payment is reinstated from its tax return, not from the journal entry.",
    "Open the tax return and use its actions.",
  ),
  tax_remittance_reverse_via_return: taxReturn(
    "A tax payment is reversed from its tax return, not from the journal entry.",
    "Open the tax return and use Reverse payment.",
  ),
  tax_remittance_routing_unsupported: taxReturn(
    "This kind of tax cannot be paid through automatic posting.",
    "Record the payment with a manual journal entry.",
  ),
  tax_return_credit_disposition_required: taxReturn(
    "This tax return ends in a credit, so you must say whether the credit is refunded or carried forward.",
    "Choose how the credit is handled on the return.",
  ),
  tax_return_credit_disposition_unexpected: taxReturn(
    "A credit choice was given for a return that does not end in a credit.",
    "Clear the credit choice on the return.",
  ),
  tax_return_currency_not_functional: taxReturn(
    "A tax return is filed in your home currency.",
    "Change the return's currency to your home currency.",
  ),
  tax_return_figures_disagree: taxReturn(
    "The tax return's figures do not add up.",
    "Correct the return's figures so the totals agree.",
  ),
  tax_return_figures_invalid: taxReturn(
    "Some of the tax return's figures are missing or not numbers.",
    "Fill in every figure on the return.",
  ),
  tax_return_period_invalid: taxReturn(
    "The tax return's period is not valid (its end is before its start, or a date is missing).",
    "Correct the period dates.",
  ),
  tax_return_period_overlaps: taxReturn(
    "Another tax return of the same kind already covers part of this period.",
    "Correct the period so returns do not overlap.",
  ),
  tax_return_type_unsupported: taxReturn(
    "This kind of tax return cannot be paid through automatic posting.",
    "Record the payment with a manual journal entry.",
  ),
  tax_return_withholding_negative: taxReturn(
    "Withholding on a tax return cannot be negative.",
    "Correct the withholding figure.",
  ),

  // ---- inventory and purchasing -------------------------------------------------------------------
  stock_insufficient: e((f) => {
    const s = shortfall(f);
    if (s === null)
      return "There is not enough stock in that warehouse to ship or issue this quantity.";
    const lot = s.lot !== null ? ` (lot ${s.lot})` : "";
    return `${s.item}${lot} has ${s.available} on hand in ${s.warehouse}, and this needs ${s.requested}.`;
  }, "Receive or transfer more stock into that warehouse first, or move a smaller quantity."),
  stock_lot_required: badInput(
    "This item is tracked by lot, so every stock movement of it names the lot.",
  ),
  stock_expiry_required: badInput(
    "This item tracks expiry, so every stock movement of it names the expiry date.",
  ),
  stock_tracking_not_declared: e(
    (f) =>
      `This item does not track ${fieldName(f, "that detail")}, so a movement of it cannot record one.`,
    `Leave it empty, or ask ${ADMIN} to change the item's tracking first.`,
  ),
  stock_serials_required: badInput(
    "This item is tracked by serial number, so a movement lists one serial number per unit.",
  ),
  stock_serials_count_mismatch: badInput(
    "A serial-tracked movement lists exactly one serial number per unit, so the quantity must be a whole number equal to how many are listed.",
  ),
  stock_serials_duplicated: badInput("The same serial number is listed more than once."),
  stock_serials_too_many: e(
    "One movement can list at most 10,000 serial numbers.",
    "Record the rest as one or more further movements.",
  ),
  stock_lot_expiry_conflict: e((f) => {
    const lot = str(f, "lotNumber");
    const exp = str(f, "recordedExpiry");
    return lot !== null && exp !== null
      ? `Lot ${lot} of this item is already recorded with expiry ${exp}; one lot has one expiry.`
      : "That lot of this item is already recorded with a different expiry date; one lot has one expiry.";
  }, "Check the expiry printed on the packs. If the earlier record is wrong, correct it with an adjustment."),
  stock_movement_field_not_applicable: e(
    (f) => `${fieldName(f)} does not apply to this type of stock movement.`,
    "Leave that field empty, or choose the movement type it belongs to.",
  ),
  stock_movement_field_required: e(
    (f) => `This type of stock movement needs ${fieldName(f)}.`,
    "Fill it in and save again.",
  ),
  stock_movement_person_not_active: e(
    (f) => `The employee named in ${fieldName(f)} is not active.`,
    "Name an active employee.",
  ),
  stock_destruction_witness_is_responsible: fourEyes(
    "A destruction must be witnessed by someone other than the employee responsible for it.",
  ),
  stock_transfer_pair_mismatch: e((f) => {
    const what = str(f, "mismatch");
    return what !== null
      ? `This transfer-in does not match the transfer-out it names: they differ in ${what}.`
      : "This transfer-in does not match the transfer-out it names.";
  }, "Receive exactly what was sent — the same item, quantity, lot, expiry and serial numbers — into another warehouse."),
  stock_transfer_already_received: e(
    "That transfer-out has already been received.",
    "Open the existing transfer-in instead of recording another.",
  ),
  warehouse_custodian_required: badInput(
    "A field custody location belongs to a person, so it names its custodian.",
  ),
  warehouse_custodian_not_custody: badInput("Only a field custody location has a custodian."),
  warehouse_custodian_not_active: e(
    "A custody location's custodian must be an active employee.",
    "Choose an active employee, or close the location.",
  ),
  custody_location_exists: e(
    "This employee already holds an active custody location.",
    "Close or deactivate that location first, or keep using it.",
  ),
  stock_item_missing: e(
    "A line names an item that does not exist.",
    "Pick an existing item on each line.",
  ),
  stock_level_ambiguous: e(
    "More than one stock level exists for this item in this warehouse, so the stock cannot be updated safely.",
    `Tell ${ADMIN}: the duplicate stock levels need merging.`,
  ),
  stock_level_contended: e(
    "Other changes to this item's stock kept arriving while this one was saving.",
    "Try again.",
  ),
  stock_level_exists: e(
    "This item already has a stock level in this warehouse.",
    "Open that stock level and adjust it instead of creating another.",
  ),
  stock_level_key_immutable: e(
    "A stock level's item and warehouse cannot be changed after it is created.",
    "Record a stock transfer or adjustment instead.",
  ),
  stock_movement_immutable: e(
    "A recorded stock movement cannot be edited or deleted.",
    "Record a compensating adjustment instead.",
  ),
  stock_movement_quantity_invalid: badInput(
    "A receipt, issue, transfer or return needs a positive quantity; only an adjustment may be negative.",
  ),
  inventory_state_changed: e("A line changed while this action was running.", "Try again."),
  order_line_unpriced: e(
    "A purchase order line being received has no unit price.",
    "Set the line's unit price, then receive it.",
  ),
  standard_cost_unset: e(
    "A stocked item being received has no standard cost.",
    "Set the item's standard cost, then retry.",
  ),
  receipt_currency_mismatch: e(
    "A stocked item's standard cost is in a different currency from the purchase order.",
    "Set the item's standard cost in the order's currency, or order in the item's currency.",
  ),
  shipment_warehouse_unset: e(
    "A shipment of stocked items must say which warehouse it ships from.",
    "Choose a warehouse on the shipment.",
  ),
  goods_receipt_order_not_open: e(
    "Goods can only be received against a purchase order that is approved or already receiving.",
    "Approve the purchase order first.",
  ),
  goods_receipt_billed: e(
    "A line this receipt received has already been billed, so the receipt cannot be reduced.",
    "Void the bill first.",
  ),
  match_order_line_unset: e(
    "A bill line bills goods that were received, but does not name the purchase order line it pays for.",
    "Choose the purchase order line on each bill line.",
  ),
  match_order_line_missing: e(
    "A bill line names a purchase order line that does not exist.",
    "Choose an existing purchase order line.",
  ),
  match_order_mismatch: e(
    "A bill line names a line from a different purchase order than the bill's.",
    "Choose a line from the bill's own purchase order.",
  ),
  match_currency_mismatch: e(
    "A bill line is matched to a purchase order in another currency.",
    "Bill in the order's currency.",
  ),
  match_item_mismatch: e(
    "A bill line names a different item from its purchase order line.",
    "Correct the item on the bill line.",
  ),
  match_price_variance: e(
    "A bill line's unit price differs from the purchase order's by more than your price tolerance.",
    "Correct the price, or ask your finance lead to approve the difference.",
  ),
  match_quantity_exceeds_received: e(
    "This bill charges for more than has been received so far.",
    "Receive the goods first, or bill a smaller quantity.",
  ),
  match_quantity_exceeds_ordered: e(
    "This bill charges for more of a service than was ordered.",
    "Bill a smaller quantity, or amend the order.",
  ),

  // ---- reports and settings ---------------------------------------------------------------------
  as_of_malformed: badInput("The report date must be in the form YYYY-MM-DD."),
  as_of_not_served: e(
    "This report can only show today or later; it cannot reconstruct what was open on a past date.",
    "Clear the date to see today's report.",
  ),
  invalid_settings: badInput("Some settings are not valid, so none were saved."),
  settings_changed: e(
    "These settings were changed after you opened this page (by another administrator, or by the starter chart filling account codes), so nothing was saved.",
    "Reload the page, make your changes again and save.",
  ),
  invalid_if_match: badInput(
    "The save named the settings version it was based on in a form the server does not accept.",
  ),
  if_match_required: e(
    "The save did not say which version of the settings it replaces, so nothing was saved — saving the whole document blindly could erase a change someone else made.",
    "Load the settings first and send the ETag you were given in If-Match, or send If-Match: * to replace whatever is stored now.",
  ),
  invalid_request: badInput("The request was not in the expected form."),
  billing_portal_unavailable: unavailable("The billing provider"),
  no_billing_customer: e(
    "This workspace has no billing account yet.",
    `Ask ${OPERATOR} to set up billing.`,
  ),
  billing_unavailable: e(
    "This workspace's subscription or user count could not be read just now, so nothing is shown rather than a guess.",
    "Try again in a minute; if it persists, ask the operator to check the server log.",
  ),

  // ---- files ----------------------------------------------------------------------------------------
  file_storage_unavailable: notServed(
    "This deployment has no file storage, so files cannot be attached.",
  ),
  file_reference_invalid: e(
    "A file field can only hold a file uploaded to this record's field and finished uploading.",
    "Upload the file again from this field.",
  ),
  file_referenced: e(
    "A record still uses this file.",
    "Clear that record's file field first, then delete the file.",
  ),
  file_too_large: e("That file is larger than this deployment accepts.", "Upload a smaller file."),
  file_classification_unsupported: e(
    "This field holds sensitive data that is encrypted, and uploaded files cannot be encrypted the same way, so it takes no uploads.",
    "Store the information in the record's fields instead.",
  ),
  content_type_not_allowed: e(
    "This deployment does not accept files of that type.",
    "Upload a file in an accepted format.",
  ),
  not_a_file_field: badInput("That field does not hold files."),
  not_available: e(
    "The file is not available yet, or has been removed.",
    "Wait for the upload to finish, or upload it again.",
  ),
  not_uploading: e("That upload has already finished or was abandoned.", "Start a new upload."),
  object_missing: e("The upload did not arrive in storage.", "Upload the file again."),
  object_store_unavailable: unavailable("File storage"),
  size_mismatch: e(
    "The uploaded file's size is not the size that was announced.",
    "Upload the file again.",
  ),
  checksum_mismatch: e(
    "The uploaded file was changed or corrupted on the way.",
    "Upload the file again.",
  ),
  reference_scan_incomplete: e(
    "There are too many records to check whether this file is still in use, so it was not deleted.",
    `Tell ${OPERATOR}.`,
  ),
  unrecordable: unrecorded("This action"),

  // ---- jobs ------------------------------------------------------------------------------------------
  no_job_for_action: notServed("No background job runs for that action."),
  job_not_served: notServed(
    "That background job is declared but nothing on this deployment runs it, so it was not started.",
  ),
  job_queue_unavailable: unavailable("The background job queue"),
  job_invoke_role_required: e(
    "That background job may only be started by certain roles, and yours is not one of them, so nothing was started.",
    ASK_ROLE,
  ),

  // ---- audit, deletion, erasure, integrity -------------------------------------------------------
  audit_unavailable: e(
    "The change could not be written to the audit trail, so it was not made.",
    RETRY,
  ),
  audit_unrecordable: unrecorded("This read"),
  audit_entry_not_found: notFound("audit entry"),
  audit_entry_unreadable: unreadable("audit entry"),
  audit_page_unreadable: unreadable("audit entry on this page"),
  verdict_not_found: notFound("integrity verdict"),
  stored_verdict_invalid: unreadable("integrity verdict"),
  evidence_unreadable: unreadable("deletion evidence record"),
  deletion_request_not_found: notFound("deletion request"),
  deletion_request_for_another_tenant: badInput(
    "That deletion request is for a different workspace.",
  ),
  deletion_request_not_verified: e(
    "Only a verified deletion request can be carried out.",
    "Verify the request first.",
  ),
  deletion_request_unreadable: unreadable("deletion request"),
  request_unreadable: unreadable("deletion request"),
  requests_unreadable: unreadable("deletion request"),
  tombstones_unreadable: unreadable("deletion record"),
  deletion_refused: e(
    "The deletion was refused and nothing was deleted.",
    `Tell ${OPERATOR}; the reasons are listed below.`,
  ),
  deletion_rolled_back: e(
    "The deletion was refused and undone; the workspace is unchanged.",
    `Tell ${OPERATOR}; the reasons are listed below.`,
  ),
  deletion_outcome_unknown: operatorOnly(
    "The deletion failed and it is not known whether it took effect.",
    `Do not retry. Tell ${OPERATOR}, who will reconcile it.`,
  ),
  concurrent_modification: conflict(
    "The deletion request changed while this was running; nothing was deleted.",
  ),
  four_eyes_required: fourEyes(
    "This step needs a second person: whoever took the earlier step cannot also take this one.",
  ),
  approver_is_the_verifier: badInput(
    "The approver is recorded automatically as the person who verified the request.",
  ),
  submitter_is_the_credential: badInput(
    "The submitter is recorded automatically as you; describe how the request arrived in the notes.",
  ),
  invalid_verification_method: badInput(
    "That verification method is not one of the allowed options.",
  ),
  grace_period_running: e(
    "The waiting period after verification has not ended yet.",
    "Wait until the period ends, or reject the request to cancel it.",
  ),
  extension_refused: e("The deadline extension was refused.", "See the reason below."),
  illegal_transition: e(
    "That status change is not allowed from the current status.",
    "Reload to see the current status and the moves it allows.",
  ),
  pending_list_unavailable: notServed("This deployment cannot list pending deletion requests."),
  reconciliation_unavailable: notServed("This deployment cannot reconcile deletion requests."),
  erasure_failed: e("The workspace's data was not erased; nothing changed.", RETRY),
  erasure_refused: e(
    "The erasure was refused; nothing changed.",
    `Tell ${OPERATOR}; the reasons are listed below.`,
  ),
  erasure_unrecorded: operatorOnly(
    "The data was erased but the erasure could not be recorded.",
    `Tell ${OPERATOR}, and do not issue a deletion certificate from this response.`,
  ),
  schema_not_droppable: notServed("The deletion account cannot remove this workspace's tables."),
  survey_unavailable: unavailable("The workspace's data survey"),

  // ---- people, access and sessions ---------------------------------------------------------------
  user_not_found: notFound("user"),
  user_unknown: notFound("user"),
  user_exists: e(
    "A user with that email address already exists.",
    "Use the existing user, or a different address.",
  ),
  user_not_active: e("That user is suspended or retired.", "Reactivate the user first."),
  user_page_unreadable: unreadable("user on this page"),
  membership_exists: e(
    "That user already belongs to this workspace.",
    "Edit their existing membership instead.",
  ),
  membership_not_found: notFound("membership"),
  membership_page_unreadable: unreadable("membership on this page"),
  not_a_person: e(
    "Passwords, sessions and contact details belong to people, not to shared service credentials or agents.",
    "Sign in as yourself to do this.",
  ),
  // ADR-0569: a person's own phone number for text messages.
  phone_number_invalid: e(
    "That is not a phone number in international form.",
    "Type + then the country code and the number, for example +971 50 123 4567.",
  ),
  phone_number_changed: conflict(
    "Your phone number was changed somewhere else after this page loaded, so this change was not saved.",
  ),
  // ADR-0572: confirming the number by a code, the language of your emails, one-click unsubscribe.
  phone_number_absent: e(
    "There is no phone number on record to confirm.",
    "Save your number first; a code is sent to it.",
  ),
  phone_already_confirmed: e(
    "This number is already confirmed.",
    "Nothing to do: text messages go to it.",
  ),
  phone_code_malformed: badInput("A confirmation code is the six digits the text message carried."),
  phone_code_absent: e(
    "There is no live code for this number: it expired, every try was used, or a newer code replaced it.",
    "Ask for a new code and type in the newest one.",
  ),
  phone_code_wrong: e((f) => {
    const left = typeof f["attemptsLeft"] === "number" ? f["attemptsLeft"] : null;
    return left === null || left > 0
      ? `That is not the code that was sent${left === null ? "" : `; ${left.toString()} ${left === 1 ? "try" : "tries"} left`}.`
      : "That is not the code that was sent, and no tries are left.";
  }, "Check the newest text message, or ask for a new code."),
  phone_code_rate_limited: e(
    (f) =>
      typeof f["retryAfterSeconds"] === "number"
        ? `A code was sent recently or too many were sent today; the next one can be sent in ${Math.ceil(f["retryAfterSeconds"] / 60).toString()} minute(s).`
        : "A code was sent recently or too many were sent today.",
    "Use the code you were already sent, or wait and ask again.",
  ),
  phone_code_not_sent: e("The text message provider did not accept the code.", RETRY),
  phone_sms_not_configured: notServed(
    "This server cannot send text messages, so a code cannot be texted. If a call is offered, ask for one instead.",
  ),
  phone_voice_not_configured: notServed(
    "This server cannot place voice calls, so a code cannot be read out to you. If a text is offered, ask for one instead.",
  ),
  phone_verification_unavailable: notServed(
    "This server has no key to confirm phone numbers with, so nothing is texted to any number.",
  ),
  language_unsupported: badInput("Emails and texts are written in English and Arabic only."),
  unsubscribe_unavailable: e(
    "The unsubscribe link could not be acted on just now; nothing was changed.",
    "Try again later, or turn the notice off yourself under Account → Notification settings.",
  ),
  account_unavailable: unavailable("Your account"),
  // Push notifications on a device (ADR-0579).
  web_push_not_configured: e(
    "Push notifications are not set up on this server.",
    "An operator sets WEB_PUSH_VAPID_PRIVATE_KEY and WEB_PUSH_VAPID_SUBJECT and restarts the server.",
  ),
  push_subscription_invalid: e(
    "Your browser handed over a push subscription this server cannot use.",
    "Turn notifications off and on again for this device; if it keeps happening, try another browser.",
  ),
  push_endpoint_refused: e(
    "Your browser's push service is not one this server sends to.",
    "Use a recent Chrome, Edge, Firefox or Safari, which use their vendors' push services.",
  ),
  push_test_too_soon: e(
    "A test notification was sent a moment ago.",
    "Wait half a minute and send another.",
  ),
  // Push notifications to a phone app (ADR-0624).
  push_provider_not_served: e(
    "This server does not send notifications to that kind of phone app.",
    "An operator sets NOTIFICATION_PUSH_PROVIDER to the push service your app uses (APNs, Expo or FCM).",
  ),
  device_token_invalid: e(
    "Your app handed over a device token this server cannot use.",
    "Sign out of the app and sign in again; if it keeps happening, reinstall the app.",
  ),
  device_token_contended: e(
    "This phone's token was being removed at the moment it was registered.",
    "Open the app again so it registers the phone once more.",
  ),
  self_not_permitted: e(
    "You cannot reset your own password from the administration page.",
    "Use Account → Change password instead.",
  ),
  confirm_mismatch: badInput("The confirmation does not match the user you are changing."),
  current_password_wrong: e(
    "Your current password was not correct.",
    "Enter your current password again.",
  ),
  no_current_credential: e(
    "You have no password set yet.",
    `Ask ${ADMIN} to set your first password.`,
  ),
  account_locked: e(
    "This account is temporarily locked after too many wrong passwords.",
    "Wait a few minutes and try again.",
  ),
  account_busy: e(
    "Too many sign-in attempts for this account are running at once.",
    "Wait a moment and try again.",
  ),
  saturated: unavailable("Sign-in"),
  password_too_short: badInput("That password is too short."),
  password_invalid: badInput(
    "A new user's first password is required and must be within the allowed length.",
  ),
  password_not_applicable: badInput(
    "An existing user's password is never replaced by an approval.",
  ),
  password_work_unavailable: e(
    "Too many passwords are being checked right now.",
    "Wait a moment and try again.",
  ),
  role_escalation: e(
    "You cannot grant a platform role you do not hold yourself.",
    `Ask ${OPERATOR} who holds that role to do it.`,
  ),
  role_not_declared: badInput("That role is not one this workspace's system declares."),
  subject_roles_unresolved: unavailable("That user's current roles"),
  principal_required: e(
    "This needs a signed-in person, not a shared key.",
    "Sign in as yourself and retry.",
  ),
  principal_names_no_person: e(
    "This needs a signed-in person, not a shared key.",
    "Sign in as yourself and retry.",
  ),
  principal_not_recordable: e(
    "Your sign-in does not identify a person this action can be recorded against.",
    "Sign in as yourself and retry.",
  ),
  principal_directory_unavailable: unavailable("Whether your account may act"),
  context_from_credential: badInput("That value comes from your sign-in and cannot be supplied."),
  unknown_principal: notFound("user"),

  // ---- access requests --------------------------------------------------------------------------
  access_request_not_found: notFound("access request"),
  not_pending: e("This access request has already been decided.", "Reload the list."),
  expired: e("This access request has expired.", "Ask the requester to submit a new request."),
  existing_owner_unconfirmed: e(
    "Attaching an existing user needs you to confirm that the requester controls that account.",
    "Confirm it with the requester, tick the confirmation, and approve again.",
  ),
  slug_required: badInput("The workspace needs a short name (slug)."),
  slug_reserved: badInput("That short name is reserved; choose another."),
  tenant_exists: e(
    "A workspace with that short name already exists.",
    "Choose a different short name.",
  ),
  intake_closed: notServed("Requests for access are not being accepted on this deployment."),
  intake_unavailable: unavailable("The access request form"),
  queue_full: e("Too many access requests are waiting to be reviewed.", "Try again later."),
  terms_changed: e(
    "The terms changed while you were filling in the form.",
    "Reload the page, read the current terms and submit again.",
  ),
  too_many_requests: e(
    "Too many requests were sent in a short time.",
    "Wait a little and try again.",
  ),
  starter_chart_failed: e(
    "The starter chart of accounts was only partly created.",
    "Run it again once the cause is fixed; accounts already created are kept.",
  ),
  tenant_not_active: e("That workspace is not active.", "Reactivate it first."),
  tenant_not_found: notFound("workspace"),
  tenant_page_unreadable: unreadable("workspace on this page"),
  tenant_unknown: notFound("workspace"),
  concurrent_transition: conflict(
    "The workspace changed status while this was running; nothing was changed.",
  ),
  status_changed: conflict("This review was decided by someone else while you were looking at it."),

  // ---- the platform console: design reviews, AI, marketplace, flags, incidents -------------------
  proposal_not_found: notFound("design proposal"),
  review_not_found: notFound("design review"),
  review_required: e(
    "This design has to be approved by a reviewer before it can be activated.",
    "Wait for the review, or ask a reviewer.",
  ),
  designer_cannot_approve: fourEyes("You created this design, so you cannot also approve it."),
  four_eyes_unverifiable: e(
    "Who created this design cannot be established, so it cannot be shown that you are a different person.",
    "Ask a reviewer who signs in as themselves to decide it.",
  ),
  manifest_active: e(
    "This design is already live, so it cannot be rejected.",
    "Activate a different design instead.",
  ),
  manifest_page_unreadable: unreadable("design proposal on this page"),
  design_review_page_unreadable: unreadable("design review on this page"),
  activation_unservable: e(
    "This design cannot be served by this deployment, so it was not activated.",
    "Ask the designer to revise it; the reasons are listed below.",
  ),
  activation_check_unavailable: unavailable("The check that a design can be served"),
  design_failed: e(
    "The AI could not produce a valid design.",
    "Rephrase the description and try again.",
  ),
  job_not_found: notFound("design job"),
  async_unavailable: notServed("Background design jobs are not available on this deployment."),
  ai_unavailable: notServed("No AI service is configured on this deployment."),
  ai_budget_exceeded: aiRefusal(
    "This workspace's monthly AI budget is used up.",
    `Wait for next month, or ask ${OPERATOR} to raise the budget.`,
  ),
  ai_budget_unavailable: unavailable("The AI budget record"),
  ai_provider_residency_forbidden: aiRefusal(
    "Your workspace's data-residency rules do not allow this AI service to receive your data.",
    `Ask ${OPERATOR} about an AI service in an allowed region.`,
  ),
  ai_provider_residency_undeclared: aiRefusal(
    "Where this AI service runs is not declared, so your data-residency rules cannot allow it.",
    `Ask ${OPERATOR} to declare where the AI service runs.`,
  ),
  ai_residency_unresolved: unavailable("Your workspace's data-residency rules"),
  residency_refused: aiRefusal(
    "Your workspace's data-residency rules do not allow this AI service to receive your data.",
    `Ask ${OPERATOR} about an AI service in an allowed region.`,
  ),
  provider_unpriced: notServed(
    "The AI service has no published price, so no spending limit can be enforced and it was not used.",
  ),
  request_cost_ceiling: aiRefusal(
    "This AI request would cost more than the limit for one request.",
    "Shorten what you are asking about.",
  ),
  monthly_budget_exhausted: aiRefusal(
    "This workspace's monthly AI budget is used up.",
    `Wait for next month, or ask ${OPERATOR} to raise the budget.`,
  ),
  provider_error: unavailable("The AI service"),
  explanation_unusable: aiRefusal(
    "The AI service answered with nothing that could be shown.",
    "Try again, or show the error code to your administrator.",
  ),
  response_too_long: aiRefusal("The AI's answer was too long and was discarded.", "Try again."),
  response_cost_ceiling: aiRefusal(
    "The AI's answer was stopped because it went over the cost limit for one request.",
    "Try again with a shorter request.",
  ),
  pack_not_found: notFound("extension pack"),
  installation_not_found: notFound("installation"),
  version_not_found: notFound("pack version"),
  submission_rejected: e("The pack submission was refused.", "See the reason below."),
  transition_rejected: e("The pack could not be moved to that status.", "See the reason below."),
  flag_not_found: notFound("feature flag"),
  flag_unreadable: unreadable("feature flag"),
  flags_unavailable: unavailable("Feature flags"),
  flag_archived: e("An archived feature flag cannot be edited.", "Create a new flag instead."),
  flag_conflict: conflict("The feature flag was changed by someone else."),
  flag_key_taken: badInput("A feature flag with that key already exists."),
  invalid_flag: badInput("The feature flag's settings are not valid."),
  four_eyes_ratchet: e(
    "Once a flag needs two people to toggle, that cannot be switched off.",
    "Create a new flag if the rule must change.",
  ),
  four_eyes_same_principal: fourEyes("You armed this switch, so you cannot also confirm it."),
  transition_not_allowed: e(
    "The flag cannot move to that status from its current one.",
    "Reload to see which moves are allowed.",
  ),
  condition_unevaluable: notServed(
    "That kind of targeting condition cannot be evaluated on this deployment.",
  ),
  rule_not_attached: notFound("targeting rule on this flag"),
  invalid_kill_switch: badInput("The kill switch's settings are not valid."),
  kill_switch_not_found: notFound("kill switch"),
  kill_switch_not_armed: e("The kill switch is not armed.", "Arm it first."),
  kill_switch_not_active: e("The kill switch is not active.", "Nothing to release."),
  incident_not_found: notFound("incident"),
  incident_unreadable: unreadable("incident"),
  revision_conflict: conflict("The incident was changed by someone else."),
  transition_blocked: e(
    "The incident cannot move to that status yet.",
    "Clear each listed blocker, then retry.",
  ),
  role_not_assigned: e("That incident role is not assigned.", "Assign the role first."),
  already_attested: e(
    "Customer communication is already attested for this incident.",
    "Add a note for later updates instead.",
  ),
  contract_refused: badInput("The change would leave the incident in an invalid state."),
  postmortem_not_found: notFound("postmortem"),
  postmortem_not_drafting: e(
    "This postmortem is not a draft, so it cannot be edited.",
    "Move it back to drafting first.",
  ),
  postmortem_not_in_review: e("This postmortem is not in review.", "Submit it for review first."),
  postmortem_of_another_incident: badInput("That postmortem belongs to a different incident."),
  postmortem_unpublished: e(
    "This incident can only close once its postmortem is published.",
    "Publish the postmortem first.",
  ),
  author_cannot_review: fourEyes("You wrote this postmortem, so you cannot also review it."),
  already_reviewed: e("You have already reviewed this postmortem.", "Nothing more to do."),
  openapi_declared_refusal_conflict: operatorOnly(
    "The API description could not be built because of a configuration fault.",
  ),
  openapi_method_not_describable: operatorOnly(
    "The API description could not be built because of a configuration fault.",
  ),
  openapi_path_collision: operatorOnly(
    "The API description could not be built because of a configuration fault.",
  ),
  openapi_route_description_conflict: operatorOnly(
    "The API description could not be built because of a configuration fault.",
  ),
  openapi_route_description_invalid: operatorOnly(
    "The API description could not be built because of a configuration fault.",
  ),
  openapi_wildcard_path: operatorOnly(
    "The API description could not be built because of a configuration fault.",
  ),
  openapi_write_surface_absent: operatorOnly(
    "The API description could not be built because of a configuration fault.",
  ),

  // ---- notifications ----------------------------------------------------------------------------
  inbox_unavailable: unavailable("Your notifications"),
  inbox_page_unreadable: unreadable("notification on this page"),
  read_state_unavailable: unavailable("Saving that the notice was read"),
  self_scope_unavailable: notServed("Your own notifications cannot be listed on this deployment."),
  preferences_unavailable: unavailable("Your notification preferences"),
  preferences_unreadable: unreadable("notification preference"),
  template_not_found: notFound("notification template"),
  template_page_unreadable: unreadable("notification template on this page"),
  template_version_exists: badInput("That template version already exists."),
  template_content_rejected: badInput("The template's content was refused; see the reasons below."),
  template_changed: conflict("The template was changed by someone else."),
  four_eyes_violation: fourEyes("You wrote this template, so you cannot also approve it."),
  body_unparseable: operatorOnly("A delivery provider's message could not be read."),
  payload_unrecognized: operatorOnly("A delivery provider's message was not recognised."),
  signature_malformed: operatorOnly("A delivery provider's message carried a malformed signature."),
  signature_invalid: operatorOnly(
    "A delivery provider's message carried a signature that did not verify.",
  ),
  webhook_stale: operatorOnly(
    "A bank feed provider's webhook was dated outside the window this server accepts, so it was not acted on.",
  ),
  event_not_suppressible: operatorOnly(
    "A delivery provider reported an event that does not stop delivery.",
  ),
  recipient_missing: operatorOnly("A delivery provider's message named no recipient."),
  invalid_suppression: operatorOnly(
    "A delivery provider's message could not be turned into a delivery block.",
  ),
  fax_observation_write_failed: unavailable("Recording the delivery outcome"),
  suppression_write_conflict: unavailable("Recording the delivery block"),
  suppression_write_failed: unavailable("Recording the delivery block"),

  // ---- data subject access, workflow, single sign-on --------------------------------------------
  subject_access_role_required: e(
    "Exporting a person's data needs a dedicated role.",
    `Ask ${OPERATOR} for the subject-access role.`,
  ),
  subject_access_request_invalid: badInput("The export request is not valid."),
  subject_identifier_unknown: badInput("That field is not part of this workspace's system."),
  field_not_a_subject_identifier: badInput(
    "That field is not marked as identifying a person, so it cannot be used to find their data.",
  ),
  subject_access_grant_insufficient: e(
    "The export would include records or fields your roles cannot read, and an export never hides parts.",
    ASK_ROLE,
  ),
  subject_access_unrecordable: unrecorded("The export"),
  subject_access_request_needs_person: e(
    "Each step of a data subject's request is recorded against a person, and this sign-in names none.",
    "Sign in with your own account, not a shared key or an agent, and try again.",
  ),
  subject_access_request_not_found: notFound("data subject's request"),
  subject_access_request_unreadable: unreadable("data subject's request"),
  subject_access_request_transition_refused: e(
    "That step is not allowed for the request's current status.",
    "Reload the request to see its status and the steps it allows.",
  ),
  subject_access_request_concurrently_changed: conflict(
    "Someone else changed this request at the same moment; your step was not applied.",
  ),
  subject_access_verifier_is_submitter: fourEyes(
    "The person who confirms the requester's identity cannot be the person who took the request down.",
  ),
  subject_identifier_mismatch: badInput(
    "The value you entered is not the one this request was made for, so nothing was looked up.",
  ),
  subject_identifier_unverifiable: operatorOnly(
    "The key that protects this request's identifier is no longer configured, so the identifier cannot be checked.",
    `Tell ${OPERATOR}: the credential pepper the request was made under has been removed.`,
  ),
  subject_access_extension_refused: e(
    "The deadline cannot be extended: it was already extended once, the deadline has passed, the request is already answered, or the length is outside one to two months.",
    "Read the message below for which one, and answer the request within the deadline you have.",
  ),
  subject_erasure_not_served: operatorOnly(
    "This deployment does not erase a person's records on request.",
    `Ask ${OPERATOR} to turn on erasure (it needs --subject-erasure and an audit chain key).`,
  ),
  subject_access_request_right_mismatch: e(
    "That step answers a different kind of request: an access request is answered with an export, an erasure request by planning and erasing.",
    "Use the step the request's right shows.",
  ),
  subject_erasure_executor_not_verifier: e(
    "Only the person who verified this request can plan and carry out the erasure.",
    "Ask the colleague who verified it to erase.",
  ),
  subject_erasure_incomplete: operatorOnly(
    "The person has more records than one erasure may read, and erasing only some of them would not be a complete erasure.",
    `Ask ${OPERATOR} to raise --subject-access-ceiling, then plan again.`,
  ),
  subject_erasure_grant_insufficient: e(
    "The erasure would read or change records your roles cannot, and an erasure never skips records.",
    ASK_ROLE,
  ),
  subject_erasure_undeclared: e(
    "Some of the person's records are of a type whose design does not say what erasing a person does to it.",
    "Ask whoever maintains this workspace's design to declare erasure for the record types named below, then plan again.",
  ),
  subject_erasure_delete_restricted: e(
    "Other records point at records this erasure would delete, and they must not be left pointing at nothing.",
    "Deal with the records named below first, or have the record type anonymised instead of deleted, then plan again.",
  ),
  subject_erasure_schedule_unreadable: unavailable("The erasure schedule"),
  subject_erasure_retention_periods_unreadable: unavailable("The company's retention periods"),
  subject_erasure_retention_period_refused: e(
    "That period is not allowed: a company may lengthen a retention period, never shorten it below the statutory one, and an obligation with no fixed end has no period to set.",
    "Enter a whole number of years at least the statutory period and at most the limit shown.",
  ),
  subject_erasure_schedule_row_not_found: notFound("scheduled deletion or review"),
  subject_erasure_schedule_transition_refused: e(
    "That step is not allowed for this row now: only a failed row can be retried, a deletion can be closed only once it has failed, and a review can be closed while it waits or after it failed.",
    "Reload the schedule to see the row's current state.",
  ),
  subject_erasure_schedule_row_changed: conflict(
    "Someone else, or the scheduled sweep, changed this row at the same moment; your step was not applied.",
  ),
  subject_erasure_schedule_row_busy: e(
    "The scheduled sweep is working on this row right now, so nothing was changed.",
    "Wait a few minutes, reload the schedule, and try again.",
  ),
  subject_erasure_redate_not_lengthening: e(
    "Moving the deletions already scheduled is only possible when the period gets longer, and this change does not lengthen it. Nothing was changed.",
    "Enter a longer period to move the scheduled deletions, or save without moving them.",
  ),
  subject_erasure_review_interval_refused: e(
    "That review interval is not allowed: it must be a whole number of months within the limits shown, and only an obligation with no fixed end is reviewed.",
    "Enter a whole number of months within the limits shown.",
  ),
  subject_erasure_plan_changed: conflict(
    "The person's records changed after you planned, so nothing was erased.",
  ),
  subject_erasure_write_refused: e(
    "One of the erasure's changes was refused, so the whole erasure was undone and nothing was erased.",
    "Read the reason below, fix it, then plan again.",
  ),
  cancellation_unavailable: unavailable("The workflow"),
  cancellation_incomplete: operatorOnly(
    "The cancellation may be only partly applied.",
    `Do not retry; tell ${OPERATOR}, who will check the workflow's history.`,
  ),
  provider_absent: notFound("sign-in provider for this workspace"),
  issuer_not_acceptable: badInput(
    "That sign-in provider address is not acceptable (it must be an https address).",
  ),
  discovery_failed: badInput(
    "The sign-in provider's settings could not be fetched from that address.",
  ),
  client_secret_required: badInput(
    "Changing the provider or client needs the client secret again.",
  ),
  metadata_unreadable: badInput(
    "That identity provider metadata could not be read; check it is the provider's SAML metadata XML.",
  ),
  certificate_unusable: badInput(
    "A signing certificate is expired, not RSA of at least 2048 bits, or not a certificate.",
  ),
  sso_url_not_acceptable: badInput(
    "That single sign-on address is not acceptable (it must be an https address).",
  ),
  slo_url_not_acceptable: badInput(
    "That logout address is not acceptable (it must be an https address).",
  ),
  encryption_key_absent: e(
    "Encrypted assertions cannot be required before this workspace has service-provider keys.",
    "Generate the keys first, give the identity provider the new metadata, then require encryption.",
  ),
  keys_unavailable: operatorOnly(
    "This deployment cannot keep service-provider keys (SAML_SSO_SECRET is not set).",
  ),
  previous_key_absent: e(
    "There is no previous encryption key to retire.",
    "Reload the page; nothing needs doing.",
  ),

  // ---- the console's own proxy ----------------------------------------------------------------
  upstream_unreachable: unavailable("The server"),
  upstream_timeout: e("The server took too long to answer.", RETRY),
  request_body_too_large: e("What you are sending is too large.", "Send less at once."),
  cross_site_request: e(
    "The request did not come from this site, so it was refused.",
    "Reload the page and try again from it.",
  ),
  origin_absent: e(
    "The request did not say which site it came from, so it was refused.",
    "Reload the page and try again from it.",
  ),
  origin_mismatch: e(
    "The request came from a different site, so it was refused.",
    "Reload the page and try again from it.",
  ),

  // ---- gateway problems with no code of their own, by type ----------------------------------------
  "https://crossengin.io/errors/authentication-required": e(
    "You need to be signed in to do this.",
    "Sign in again and retry.",
  ),
  "https://crossengin.io/errors/insufficient-scope": e(
    "Your sign-in does not cover this action.",
    ASK_ROLE,
  ),
  "https://crossengin.io/errors/forbidden": e("Your role does not allow this action.", ASK_ROLE),
  "https://crossengin.io/errors/not-found": e(
    "That page or record does not exist here.",
    "Check the link.",
  ),
  "https://crossengin.io/errors/method-not-allowed": operatorOnly(
    "That kind of request is not accepted here.",
  ),
  "https://crossengin.io/errors/idempotency-mismatch": conflict(
    "This request repeats an earlier one that is still running or was different.",
  ),
  "https://crossengin.io/errors/unsupported-media-type": operatorOnly(
    "The request was sent in a format this server does not accept.",
  ),
  "https://crossengin.io/errors/unprocessable-entity": badInput(
    "The request could not be processed as sent.",
  ),
  "https://crossengin.io/errors/too-many-requests": e(
    "Too many requests were sent in a short time.",
    "Wait a little and try again.",
  ),
  "https://crossengin.io/errors/quota-exceeded": e(
    "This workspace has used its allowance for this action.",
    `Ask ${ADMIN} about the plan's limits.`,
  ),
  "https://crossengin.io/errors/internal-server-error": e(
    "The server failed while handling this request.",
    RETRY,
  ),
  "https://crossengin.io/errors/service-unavailable": unavailable("The service"),
  "https://crossengin.io/errors/gateway-timeout": e("The server took too long to answer.", RETRY),
  "https://crossengin.io/errors/sunset-endpoint": operatorOnly(
    "This part of the API has been retired.",
  ),
  "https://crossengin.io/errors/weak-tls-rejected": operatorOnly(
    "The connection used an encryption setting that is too weak.",
  ),
  "https://crossengin.io/errors/residency-misdirected": e(
    "Your workspace is served from a different region than this address.",
    "Use your workspace's own address.",
  ),
  "https://crossengin.io/errors/residency-violation": e(
    "Your workspace's data-residency rules do not allow it to be served here.",
    `Tell ${OPERATOR}.`,
  ),
  "https://crossengin.io/errors/residency-unresolved": unavailable(
    "Your workspace's data-residency rules",
  ),
  "https://crossengin.io/errors/ai-provider-residency-forbidden": aiRefusal(
    "Your workspace's data-residency rules do not allow this AI service to receive your data.",
    `Ask ${OPERATOR} about an AI service in an allowed region.`,
  ),
  "https://crossengin.io/errors/ai-provider-residency-undeclared": aiRefusal(
    "Where this AI service runs is not declared, so your data-residency rules cannot allow it.",
    `Ask ${OPERATOR} to declare where the AI service runs.`,
  ),
  "https://crossengin.io/errors/ai-provider-residency-unresolved": unavailable(
    "Your workspace's data-residency rules",
  ),
  "https://crossengin.io/errors/invalid-credentials": e(
    "The email or password was not correct.",
    "Check them and sign in again.",
  ),
  "https://crossengin.io/errors/login-unavailable": unavailable("Sign-in"),
  "https://crossengin.io/errors/too-many-sign-ins": e(
    "Too many sign-in attempts were made.",
    "Wait a few minutes and try again.",
  ),
  "https://crossengin.io/errors/malformed-request": badInput(
    "The sign-in request was not in the expected form.",
  ),
  "https://crossengin.io/errors/sso-unavailable": unavailable("Single sign-on"),
  "https://crossengin.io/errors/sso-busy": e(
    "Too many single sign-on attempts are running.",
    "Wait a moment and try again.",
  ),
  "https://crossengin.io/errors/sso-refused": e(
    "Your identity provider's sign-in was not accepted.",
    `Ask ${ADMIN} to check your account is a member of this workspace.`,
  ),
  "https://crossengin.io/errors/sso-not-available": notServed(
    "Single sign-on is not set up for this workspace.",
  ),
  "https://crossengin.io/problems/handler-error": e(
    "The server failed while handling this request.",
    RETRY,
  ),
  "https://crossengin.io/problems/pre-auth-rate-limited": e(
    "Too many requests were sent before signing in.",
    "Wait a little and try again.",
  ),
  "https://crossengin.io/problems/tenant-gateway-unavailable": e(
    "Your workspace's own system could not be loaded, so nothing was served.",
    `Tell ${OPERATOR}; the workspace's design may need to be corrected.`,
  ),
  "https://crossengin.dev/problems/tenant-lifecycle-state": e(
    "This workspace is suspended, archived or being deleted, so it cannot be changed (and may not be readable).",
    `Ask ${OPERATOR} about the workspace's status.`,
  ),
  "https://crossengin.dev/problems/tenant-status-unavailable":
    unavailable("The workspace's status"),
  "https://crossengin.dev/problems/subscription-required": e(
    "This workspace's subscription is not active.",
    "Open Administration → Billing to renew it.",
  ),
  "https://crossengin.dev/problems/plan-limit-reached": e(
    "This workspace has reached its plan's limit for this.",
    "Open Administration → Billing to change the plan.",
  ),
  // ---- record questions (ADR-0496) ------------------------------------------------------------
  // Each of these refuses the AI's reading of a plain-English question before anything is fetched,
  // so the person has lost nothing; the remedy is the same for all of them.
  question_invalid: e(
    "The question was empty or too long to read.",
    "Type a shorter question and ask again.",
  ),
  no_listable_entity: e(
    "You cannot list any kind of record in this workspace, so there is nothing a question could search.",
    ASK_ROLE,
  ),
  answer_malformed: askAgain(
    "The AI's answer to your question was not something the system could read.",
  ),
  question_not_expressible: askAgain(
    "Your question asks for something a list filter cannot express.",
  ),
  entity_not_offered: askAgain("The AI tried to search a kind of record you cannot list."),
  too_many_params: askAgain(
    "The AI's reading of your question had more conditions than a list accepts.",
  ),
  param_not_allowed: askAgain(
    "The AI's reading of your question tried to set something a question may not set.",
  ),
  field_unknown: askAgain("The AI's reading of your question named a field that does not exist."),
  operator_not_for_field: askAgain("The AI compared a field in a way that field does not support."),
  filter_too_many_values: askAgain(
    "The AI's reading of your question named more values in one condition than a list accepts.",
  ),
  value_invalid: askAgain("The AI's reading of your question used a value the field cannot hold."),
  value_not_in_question: askAgain(
    "The AI used a record id you did not mention, so its reading was not trusted.",
  ),
  sort_not_served: askAgain("The AI asked to sort by a field this list cannot be sorted by."),
  order_invalid: askAgain("The AI asked for a sort direction that does not exist."),
  parse_disagreement: askAgain(
    "The AI's reading of your question did not survive the list's own check, so it was not used.",
  ),
  settings_unavailable: unavailable("This workspace's settings"),
  tenant_manifest_unavailable: e(
    "This workspace's own system could not be loaded, so the question could not be answered.",
    `Tell ${OPERATOR}; the workspace's design may need to be corrected.`,
  ),
  // ---- unusual entries (ADR-0499) -------------------------------------------------------------
  unusual_entries_role_required: e(
    "Reviewing unusual entries needs a role this deployment grants for it.",
    ASK_ROLE,
  ),
  unusual_entries_needs_person: e(
    "Unusual entries can be reviewed by a signed-in person only, not by a shared API key.",
    "Sign in as yourself and open the page again.",
  ),
  unusual_entries_request_invalid: e(
    "The request for unusual entries was not in the expected form.",
    FIX_INPUT,
  ),
  unusual_entries_ai_unavailable: notServed(
    "No AI service is configured on this deployment, so no summary can be written.",
  ),
  unusual_entries_narrative_unrecordable: e(
    "The AI summary could not be recorded in the audit trail, so it was not shown.",
    RETRY,
  ),
  // ---- design revision (ADR-0493) -------------------------------------------------------------
  revision_base_archived: e(
    "That design has been archived, so it cannot be revised.",
    "Revise the active design or a draft instead.",
  ),
  revision_base_unreadable: e(
    "That design is stored in a form this version of the system can no longer read, so it cannot be revised.",
    "Start a new design from a description instead, or tell a platform operator.",
  ),

  // ---- spreadsheet import (ADR-0497) -----------------------------------------------------------
  import_request_invalid: e("The import request was not in the expected form.", FIX_INPUT),
  csv_unreadable: e(
    "The file could not be read as CSV (it may be a spreadsheet file, too large, or have too many rows).",
    "Check it is comma-separated, under 1 MB and 2,000 rows; an Excel workbook can be uploaded as .xlsx as it is.",
  ),
  // ---- JSON Lines and Excel import (ADR-0585) --------------------------------------------------
  import_file_unreadable: e(
    "The file could not be read whole: a JSON Lines file needs one object on every line, and an Excel workbook needs every value calculated and under its limits.",
    "Fix the line, cell or sheet named after this sentence, save the file, and read it again.",
  ),
  import_entity_unknown: e(
    "That kind of record does not exist in this workspace, or you cannot create it.",
    ASK_ROLE,
  ),
  import_mapping_invalid: e(
    "The column mapping names a column or a field that is not there.",
    "Reload the import page and map the columns again.",
  ),
  import_mapping_empty: e(
    "No column is mapped to a field, so there is nothing to import.",
    "Map at least one column to a field, then preview again.",
  ),
  field_not_importable: e(
    (f) =>
      `${fieldName(f)} is filled in by the system or is not yours to set, so a file cannot supply it.`,
    "Leave that column unmapped.",
  ),
  field_mapped_twice: e(
    (f) => `Two columns are mapped to ${fieldName(f)}.`,
    "Map that field from one column only.",
  ),
  import_suggestion_unusable: aiRefusal(
    "The AI's suggested mapping could not be read, so nothing was suggested.",
    "Map the remaining columns yourself; the columns matched by name are kept.",
  ),
  ai_action_unrecorded: e(
    "The AI's answer could not be recorded in the audit trail, so it was not shown.",
    RETRY,
  ),

  // ---- reading a supplier bill (ADR-0498) ------------------------------------------------------
  bill_extraction_request_invalid: e(
    "The request to read a bill was not in the expected form.",
    FIX_INPUT,
  ),
  document_type_unsupported: e(
    "That kind of file cannot be read here.",
    "Upload a photo or scan of the bill as a PNG or JPEG image.",
  ),
  document_too_large: e(
    "The file is larger than one read accepts.",
    "Upload a smaller image of the bill (under 3 MB).",
  ),
  document_invalid: e(
    "The file's contents do not match its type, so it was not read.",
    "Save the bill again as a PNG or JPEG image and upload that.",
  ),
  attachment_unsupported: notServed(
    "The AI model this deployment uses cannot read that kind of file.",
  ),
  document_extraction_vendor_not_acknowledged: notServed(
    "Reading documents with an outside AI service is turned off here, because the whole document would be sent to it.",
  ),
  extraction_unreadable: aiRefusal(
    "The AI's reading of the bill could not be understood, so nothing was filled in.",
    "Try a clearer image of the bill, or enter the bill by hand.",
  ),

  // ---- design summary (ADR-0494) ----------------------------------------------------------------
  ai_audit_unavailable: notServed(
    "This deployment keeps no audit trail, so AI calls, which must be recorded, are not made.",
  ),
  narrative_empty: aiRefusal(
    "The AI returned no paragraph, so only the plain-language facts are shown.",
    "The facts above are complete without it; ask again later if you want the paragraph.",
  ),

  // ---- agents and the autonomy rule (ADR-0501) -------------------------------------------------
  agent_approval_required: e(
    "An agent asked to do something that needs a person's approval, so it was not done.",
    "The agent can file it under Agent requests for a person to approve, or you can grant this agent that write under Settings → Agents.",
  ),
  proposal_not_needed: e(
    "This agent may already do that on its own, so there is nothing to approve.",
    "The agent should make the request directly.",
  ),
  proposal_not_permitted: e(
    "This agent's roles do not allow that action, so it may not ask a person to do it either.",
    "Give the agent a role that allows it under Settings → Agents, or have a person do it.",
  ),
  proposal_operation_unknown: e(
    "The action the agent asked for does not exist on this deployment.",
    "Check the operation name against the API description at /v1/meta/openapi.",
  ),
  proposal_params_mismatch: e(
    "The request names the wrong record parameters for that action.",
    "Send exactly the path parameters the action takes, such as the record's id.",
  ),
  // Payment gateway re-sync (ADR-0622).
  payment_gateway_not_connected: e(
    "This workspace has no connection to that payment gateway.",
    "A platform operator connects it from the command line (operate-server payment-gateway connect).",
  ),
  payment_gateway_disabled: e(
    "The connection to that payment gateway is switched off.",
    "Ask a platform operator to connect it again, then re-sync.",
  ),
  payment_gateway_resync_forward: e(
    "A re-sync reads a window again, so it must start at or before where the sync stands.",
    "Choose an earlier date, or an earlier settlement batch.",
  ),
  payment_gateway_resync_too_old: e(
    "A re-sync reaches back at most a year.",
    "Choose a date within the last year.",
  ),
  payment_gateway_sync_not_running: e(
    "Nothing would read the re-synced window: no job worker runs the payment gateway sync for this company.",
    "Ask an administrator to run a job worker (--workflow-workers) for this deployment, then re-sync again.",
  ),
  payment_reference_taken: e(
    "A live card payment already carries this reference, so recording it again would count the same money twice.",
    "Open the payment that already carries it, or fail that payment first if it is wrong.",
  ),
  payment_reference_refunded: e(
    "A card payment carrying this reference was refunded: the card processor gave that charge's money back.",
    "If the customer paid again, use the new charge's own reference. If the refund here was a mistake, record the money under a reference of your own.",
  ),
  payment_reference_lock_unavailable: e(
    "This server cannot check that a card payment's reference is recorded once.",
    "Ask an administrator: this store cannot lock a payment reference.",
  ),
  // Bank feeds (ADR-0616).
  bank_feeds_unavailable: e("Bank feeds are not switched on for this deployment.", DEPLOYMENT),
  bank_feed_provider_unknown: e(
    "That bank feed provider is not configured on this deployment.",
    "Choose one of the providers listed, or tell a platform operator.",
  ),
  bank_feed_source_invalid: badInput("The bank connection details were not complete or not valid."),
  bank_feed_connection_unknown: e(
    "That bank connection does not exist or you cannot see it.",
    "Reload Bank feeds.",
  ),
  bank_feed_connection_not_pending: e(
    "That bank connection is not waiting to be finished.",
    "Reload Bank feeds to see its current state.",
  ),
  bank_feed_connection_not_active: e(
    "That bank connection is not connected right now.",
    "Reconnect the bank from Bank feeds, then try again.",
  ),
  bank_feed_consent_not_readable: e(
    "This provider does not state its consent dates on request.",
    "The date shown is the one the provider gave when the bank was connected.",
  ),
  bank_feed_consent_failed: e(
    "The bank or provider did not accept the connection.",
    "Connect the bank again and complete every step the bank asks for.",
  ),
  bank_feed_provider_unavailable: e(
    "The bank feed provider could not be reached or has not confirmed yet.",
    RETRY,
  ),
  bank_feed_account_unknown: e(
    "The bank no longer offers that account on this connection.",
    "Reload the connection's accounts and choose again.",
  ),
  bank_feed_currency_mismatch: e(
    "The bank's account and your bank account are in different currencies.",
    "Link it to a bank account in the same currency.",
  ),
  bank_feed_account_mismatch: e(
    "The bank's account number does not match the account identifier on your bank account.",
    "Link the right account, or correct the bank account's account identifier.",
  ),
  bank_feed_account_identifier_unset: e(
    "Your bank account has no account identifier (IBAN or account number) to check the bank's account against.",
    "Set the account identifier on the bank account, then link again.",
  ),
  bank_feed_bank_account_linked: e(
    "That bank account already receives lines from a bank feed.",
    "Unlink the other feed first, or choose a different bank account.",
  ),
  bank_feed_account_linked: e(
    "That account at the bank is already linked to one of your bank accounts.",
    "Unlink it first if you want to move it.",
  ),
  bank_feed_link_unknown: e(
    "That linked account does not exist or you cannot see it.",
    "Reload Bank feeds.",
  ),
  bank_feed_sync_in_progress: e(
    "That account is already being synced.",
    "Wait a minute, then reload Bank feeds.",
  ),
  // Bank statements (ADR-0504).
  bank_statements_unavailable: e(
    "Bank statements are not available on this server right now.",
    "Try again in a minute; if it continues, ask your administrator.",
  ),
  bank_statement_unreadable: e(
    "The statement file could not be read, so nothing was imported.",
    "Check the format you chose. For CSV, dates must be YYYY-MM-DD and amounts use a dot for decimals.",
  ),
  bank_account_unknown: e(
    "That bank account does not exist or you cannot see it.",
    "Choose a bank account from the list.",
  ),
  bank_account_mismatch: e(
    "The statement is for a different bank account from the one you chose.",
    "Choose the account the statement belongs to.",
  ),
  bank_statement_currency_mismatch: e(
    "The statement has lines in a different currency from the bank account.",
    "Import it into the account held in that currency.",
  ),
  bank_line_not_found: e(
    "That bank statement line does not exist or you cannot see it.",
    "Reload the bank page.",
  ),
  bank_line_already_matched: e(
    "This bank line is already recorded by a payment.",
    "Open that payment if it is wrong; refund it to undo the match.",
  ),
  bank_match_document_unknown: e(
    "That invoice or bill does not exist or you cannot see it.",
    "Pick one of the suggestions.",
  ),
  bank_match_amount_differs: e(
    "That document does not owe exactly what is left of this line in its currency, or the line's direction does not fit it.",
    "Pick one of the suggestions, or split the line by hand.",
  ),
  bank_line_mismatch: e(
    "A payment recording a bank line must be in the line's currency and direction, and move some cash.",
    "Correct the payment so it fits the bank line, or remove the line from it.",
  ),
  bank_line_overallocated: e(
    "The payments recording this bank line would add up to more cash than the line.",
    "Lower this payment's amount, or record its fee, so the line's payments add up to no more than the line.",
  ),
  bank_allocation_invalid: e(
    "The split cannot be recorded as given: a document is the wrong kind, appears twice, or is given more than it owes.",
    "Check each document and amount, and keep a fee below the largest amount on money in.",
  ),
  bank_allocation_exceeds_line: e(
    "The split records more cash than is left of the bank line.",
    "Lower the amounts, or add the bank's fee if the transfer arrived short.",
  ),
  settlement_cash_unidentified: e(
    "The payment's settlement entry does not have exactly one cash line, so its cash could not be moved to the bank account's ledger account.",
    "Check the payment's settlement journal entry; if it was edited or posted by hand, correct it, then link the payment again.",
  ),
  payment_bank_line_invalid: e(
    "That share of a payment cannot be recorded as given.",
    "A share names a draft, pending or completed payment, a different bank line from the one the payment names itself, and a positive amount.",
  ),
  payment_bank_line_fixed: e(
    "The payment is completed or refunded, so the bank lines recording it cannot be changed or removed.",
    "If the money was returned, refund the payment. Otherwise record the rest of it on another line.",
  ),
  payment_bank_lines_exceed_payment: e(
    "The bank lines recording this payment would add up to more cash than the payment moved.",
    "Record a smaller share on this line, or correct the payment's amount or fee first.",
  ),
  bank_shares_not_served: e(
    "This payment does not fit the line whole, and this workspace has no way to record part of a payment on a line.",
    "Ask an administrator to update the workspace's design, or record the payment on a line it fits.",
  ),
  bank_link_payment_unknown: e(
    "No payment with that id is visible to you.",
    "Pick a payment from the list offered for this bank line, or check that you may read payments.",
  ),
  bank_payment_already_linked: e(
    "That payment already records this line, or all of its cash is already on other lines.",
    "Pick a payment with cash not yet on a line. If a draft or pending payment is on the wrong line, remove that share or clear the line on the payment first; a completed payment's lines cannot be changed.",
  ),
  bank_spread_invalid: e(
    "That spread cannot be recorded as given.",
    "Name each line once, each in the payment's currency and direction (money in for a received payment, money out for a sent one), with a positive amount.",
  ),
  bank_spread_exceeds_payment: e(
    "The lines in the spread add up to more than the payment's cash not yet on a line.",
    "Record smaller amounts, or leave a line out and match it separately.",
  ),
  // ── E-invoicing (ADR-0530, ADR-0531) ── begin
  einvoicing_unavailable: unavailable("E-invoicing"),
  einvoice_unit_absent: e(
    "This workspace has no active e-invoicing unit, so no e-invoice can be issued.",
    "Ask your operator to onboard a ZATCA unit or register your UAE service provider with 'operate-server einvoice'.",
  ),
  einvoice_unit_not_ready: e(
    "The e-invoicing unit is not ready to sign: it holds no production certificate yet.",
    "Ask your operator to finish onboarding the unit.",
  ),
  einvoice_rejected: e(
    "The tax authority rejected this e-invoice; its messages are on the invoice.",
    "Correct the invoice as the messages say and issue it again. If it was already sent, issue a credit note and a new invoice.",
  ),
  einvoice_state_unsupported: e(
    "An invoice in this state is not e-invoiced.",
    "Issue a draft, sent, overdue or paid invoice.",
  ),
  einvoice_invoice_incomplete: e(
    "The invoice has no number or no issue date.",
    "Set both, then issue it again.",
  ),
  einvoice_currency_unsupported: e(
    "An e-invoice here is issued in the local currency only (SAR in Saudi Arabia, AED in the UAE).",
    "Raise the invoice in the local currency.",
  ),
  einvoice_no_lines: e(
    "The invoice has no lines, so there is nothing to state.",
    "Add its lines, then issue it.",
  ),
  einvoice_too_many_lines: e(
    "The invoice has more lines than one e-invoice states.",
    "Split it into several invoices.",
  ),
  einvoice_credit_reference_required: e(
    "A credit note must name the invoice it credits.",
    "Set 'credit note of' to the original invoice.",
  ),
  einvoice_credit_reason_required: e(
    "A credit note must state why it is issued.",
    "Write the reason in the credit note's notes.",
  ),
  einvoice_debit_reference_required: e(
    "A debit note must name the invoice it adds a charge to.",
    "Choose that invoice in the debit note's Debit note of field, then issue it again.",
  ),
  einvoice_debit_reason_required: e(
    "A debit note must state why it is issued.",
    "Write the reason in the debit note's notes.",
  ),
  einvoice_debit_note_unsupported: e(
    "A debit note cannot be e-invoiced in the UAE: the UAE format (PINT AE) has invoices and credit notes, and no debit note.",
    "Record the further charge as an ordinary invoice and choose the original in its Preceding invoice field; the e-invoice states it as the invoice it follows.",
  ),
  einvoice_preceding_invoice_not_issued: e(
    "The invoice this one follows has not been issued, or its e-invoice was rejected, so it cannot be stated as the preceding invoice.",
    "Issue that invoice (and its e-invoice) first, or clear the Preceding invoice field.",
  ),
  debit_note_reference_required: e(
    "A debit note must name the invoice it adds a charge to.",
    "Choose that invoice in the Debit note of field.",
  ),
  debit_note_reference_unexpected: e(
    "Only a debit note names an invoice in the Debit note of field.",
    "Clear the field, or set the document type to debit note.",
  ),
  debit_note_reference_invalid: e(
    "The invoice this debit note names cannot be adjusted by it: the response says why.",
    "Name an issued invoice (not a draft, void, credit note or debit note) of the same customer and currency.",
  ),
  preceding_invoice_unexpected: e(
    "Only an ordinary invoice names the invoice it follows; a credit or debit note names its original in its own field.",
    "Clear the Preceding invoice field, or use the Credit note of or Debit note of field.",
  ),
  preceding_invoice_self: e(
    "An invoice cannot follow itself.",
    "Choose the earlier invoice this one follows in the Preceding invoice field.",
  ),
  preceding_invoice_unknown: e(
    "The invoice named as the preceding invoice does not exist in this workspace.",
    "Choose an existing invoice in the Preceding invoice field.",
  ),
  preceding_invoice_not_an_invoice: e(
    "The preceding invoice must be an ordinary invoice, not a credit note or debit note.",
    "Choose the original invoice in the Preceding invoice field.",
  ),
  preceding_invoice_not_issued: e(
    "The preceding invoice has not been issued (it is a draft) or has been voided.",
    "Send that invoice first, or choose an issued invoice in the Preceding invoice field.",
  ),
  preceding_invoice_customer_differs: e(
    "The preceding invoice belongs to a different customer.",
    "Choose an invoice of this customer, or change the customer to match.",
  ),
  preceding_invoice_currency_differs: e(
    "The preceding invoice is in a different currency.",
    "Use the preceding invoice's currency, or choose an invoice in this currency.",
  ),
  einvoice_seller_incomplete: e(
    "Your company's e-invoicing details are incomplete: the response names the missing fields.",
    "Fill them in under Settings (VAT number, registration and national address).",
  ),
  einvoice_buyer_incomplete: e(
    "The customer's account is missing details an e-invoice must state: the response names them.",
    "Complete the customer's address (and, in the UAE, its emirate) on the account.",
  ),
  einvoice_amount_unreadable: e(
    "An amount on the invoice or a line could not be read as a number.",
    "Correct the figure.",
  ),
  einvoice_tax_code_unreadable: e(
    "A line names a tax code that could not be read.",
    "Check the line's tax code.",
  ),
  einvoice_vat_category_required: e(
    "A zero-rated, exempt or out-of-scope line must say which, with its exemption reason.",
    "Name a tax code with its VAT category (Z, E or O) and exemption code on the line.",
  ),
  einvoice_vat_category_unsupported: e(
    "A line's VAT category is one this country's e-invoice cannot state (a UAE reverse charge on a Saudi invoice).",
    "Use a tax code meant for this country.",
  ),
  einvoice_line_classification_required: e(
    "A UAE e-invoice classifies every line as goods or services, with its code.",
    "Set each line's item type and its HS code (goods) or service accounting code (services).",
  ),
  einvoice_totals_mismatch: e(
    "The invoice's totals differ from what its lines add up to, and the e-invoice must state what the ledger posts.",
    "Correct the lines or the totals so they agree, then issue it again.",
  ),
  einvoice_invalid: e(
    "The e-invoice would break the authority's rules; the response lists each one.",
    "Correct the invoice as the rules say, then issue it again.",
  ),
  einvoice_issue_in_progress: e("This invoice is being issued by another request.", RETRY),
  einvoice_document_not_found: e(
    "No such e-invoice document.",
    "Open the invoice and download it from its e-invoice panel.",
  ),
  einvoice_issue_required: e(
    "This workspace e-invoices its invoices, so an invoice is sent by issuing its e-invoice.",
    "Use 'Issue e-invoice and send' on the invoice instead of the send action.",
  ),
  einvoice_clearance_pending: e(
    "This invoice is sent only once the tax authority has accepted its e-invoice (ZATCA clearance for a Saudi standard invoice, ETA validation for an Egyptian document), and it has not yet.",
    "Use 'Retry' on the invoice's e-invoice panel.",
  ),
  einvoice_void_refused: e(
    "An e-invoiced invoice cannot be voided: the tax authority already holds it.",
    "Issue a credit note naming it, and e-invoice the credit note.",
  ),
  einvoice_document_frozen: e(
    "This invoice has been e-invoiced, and its e-invoice states its figures as they were signed.",
    "Correct it with a credit note instead of editing it.",
  ),
  // ── E-invoicing ── end
  // ── E-invoicing, Egypt (ADR-0545) ──
  einvoice_eta_tax_type_required: e(
    "A line's tax code does not say which ETA tax type and subtype it is, so the Egyptian e-invoice cannot state the tax.",
    "Set 'ETA tax type' and 'ETA tax subtype' on the tax code (T1 with a V subtype for VAT, T4 with a W subtype for withholding), then issue again.",
  ),
  einvoice_eta_tax_type_unsupported: e(
    "This workspace computes only ETA's VAT (T1) and withholding (T4) taxes, and a line's tax code names another.",
    "Use a tax code mapped to T1 or T4 for this invoice; the other ETA taxes are not computed yet.",
  ),
  einvoice_line_item_code_required: e(
    "Every line of an Egyptian e-invoice must carry its registered item code (GS1 or EGS), code type and unit type.",
    "Fill in the item code type, item code and unit type on each line, then issue again.",
  ),
  einvoice_issue_date_in_future: e(
    "ETA refuses a document dated in the future, and this invoice's issue date is after today in Cairo.",
    "Correct the issue date, or issue it on that day.",
  ),
  einvoice_reference_not_valid: e(
    "A credit or debit note must reference an invoice ETA has validated, and the original invoice's e-invoice is not valid yet.",
    "Wait until the original invoice's e-invoice is valid at ETA, then issue the note.",
  ),
  einvoice_signature_invalid: e(
    "The document's signature did not verify, or it was made with another taxpayer's certificate, so it was not issued.",
    "Check the e-invoicing unit's signing certificate and signing service; an administrator can re-run onboarding.",
  ),
  einvoice_signer_unreachable: e(
    "The signing service holding the e-invoice seal could not be reached.",
    RETRY,
  ),
  einvoice_cancel_refused: e(
    "ETA refused to cancel the document; the response names ETA's reason (for example the cancellation window has passed, or a note still references it).",
    "If a credit note references it, cancel that first; past the window, correct it with a credit note instead.",
  ),
  einvoice_authority_unreachable: e(
    "ETA could not be reached to cancel the document, so nothing was cancelled.",
    RETRY,
  ),
  einvoice_cancel_reason_required: e(
    "ETA needs a reason to cancel a document.",
    "Write the reason for cancelling, then cancel again.",
  ),
  // ── Received supplier e-invoices (ADR-0577) ── begin
  received_einvoice_request_invalid: e(
    "The upload is not one e-invoice file, or the submission named something that cannot be chosen.",
    "Choose the supplier's XML or JSON file again. Only the vendor, a missing due date, and each line's item and tax code can be chosen; the figures come from the document.",
  ),
  received_einvoice_unreadable: e(
    "The file is not an XML or JSON document this system reads. Files with a DTD, entity declarations, CDATA or processing instructions are refused for safety.",
    "Ask the supplier for the e-invoice file exactly as it was issued (not a PDF or a re-saved copy).",
  ),
  received_einvoice_too_large: e(
    "The file is larger than the 2 MB that is read.",
    "Ask the supplier for the e-invoice file itself; an e-invoice is much smaller than that.",
  ),
  received_einvoice_format_unknown: e(
    "The file is not a Saudi (ZATCA), UAE (PINT AE) or Egyptian (ETA) e-invoice.",
    "Check that you chose the e-invoice file. For any other kind of bill, use Read a bill or enter it by hand.",
  ),
  received_einvoice_incomplete: e(
    (fields) =>
      `The e-invoice does not state something a bill needs${Array.isArray(fields["missing"]) ? `: ${(fields["missing"] as unknown[]).join(", ")}` : ""}.`,
    "Ask the supplier for a complete e-invoice, or enter the bill by hand.",
  ),
  received_einvoice_too_many_lines: e(
    "The e-invoice has more than 500 lines.",
    "Enter the bill by hand, or ask the supplier to split the invoice.",
  ),
  received_einvoice_buyer_unknown: e(
    "This workspace's own VAT number (or Egyptian registration number) is not set, so the e-invoice's buyer cannot be checked.",
    `Ask ${ADMIN} to set it under Administration → Settings → E-invoicing.`,
  ),
  received_einvoice_buyer_mismatch: e(
    "The e-invoice is not addressed to this company: the buyer's tax number on it is not this workspace's, or it names no buyer.",
    "Check that the supplier invoiced the right company. If they did not, ask them for a corrected e-invoice.",
  ),
  received_einvoice_integrity_failed: e(
    "A check that proves the e-invoice is the one the supplier issued failed: its content was changed after signing, its signature or QR code does not match, or its totals do not add up.",
    "Do not record it. Ask the supplier to send the e-invoice again; the checks on the page say which one failed.",
  ),
  received_einvoice_credit_note_unsupported: e(
    "The document is a supplier credit note, which a bill cannot hold.",
    "Record the credit by hand against the supplier's original bill.",
  ),
  received_einvoice_finer_than_currency: e(
    "The e-invoice states amounts finer than its currency is paid in (an Egyptian e-invoice carries five decimal places), so it cannot be recorded as a bill without changing its figures.",
    "Record this bill by hand at the amounts the company pays, and keep the supplier's file with it.",
  ),
  received_einvoice_duplicate: e(
    "This supplier's document with this number has already been recorded as a bill.",
    "Open the existing bill instead of recording it again.",
  ),
  received_einvoice_not_found: e(
    "No e-invoice was recorded for this bill.",
    "This bill was entered another way; there is no original e-invoice to show.",
  ),
  received_einvoice_unavailable: e("The e-invoice could not be read or recorded just now.", RETRY),
  // ── Received supplier e-invoices ── end
  // ── Drug track-and-trace and pack serialisation (ADR-0543) ── begin
  pharma_serial_not_serialised: e(
    "This product is not tracked by pack serial, so packs of it are not recorded one by one.",
    "Record the batch only, or ask regulatory affairs to set the product's tracking to serial.",
  ),
  pharma_serial_malformed: e(
    "That serial number is not a valid GS1 serial (up to 20 letters, digits or GS1 symbols).",
    "Scan the pack's DataMatrix again, or type the serial exactly as printed.",
  ),
  pharma_serial_lot_mismatch: e(
    "That pack's batch is not the batch of the receipt, shipment or return line it is being recorded on.",
    "Record it on the line for its own batch.",
  ),
  pharma_serial_receipt_required: e(
    "A pack serial is first recorded when it is received, on a receipt line of a draft goods receipt.",
    "Scan it on the receipt it arrived with.",
  ),
  pharma_serial_identity_fixed: e(
    "A pack's product, serial number, batch and receipt cannot be changed once it is recorded.",
    "If it was recorded wrongly, remove it from the draft receipt and scan it again.",
  ),
  pharma_serial_not_removable: e(
    "Only a pack still expected on a draft receipt can be removed; this one has moved since.",
    "Leave it, and correct the stock with a return or a destruction if it is wrong.",
  ),
  pharma_serial_unknown: e(
    "That pack serial is not recorded in this workspace.",
    "Check the serial, or receive the pack first.",
  ),
  pharma_serial_not_available: e(
    "That pack is not in stock in this warehouse, so it cannot be picked, issued or destroyed here.",
    "Scan a pack that is in stock here, or check where this one is.",
  ),
  pharma_serial_already_registered: e(
    "That pack serial is already recorded for this product.",
    "Check whether the pack was scanned twice; each pack is recorded once.",
  ),
  pharma_serial_return_mismatch: e(
    "That pack was not shipped to this customer from this batch, so it cannot come back on this return.",
    "Scan only packs this customer received.",
  ),
  pharma_serial_movement_unsupported: e(
    "This kind of stock movement cannot carry serialised packs.",
    "Use a goods receipt, a shipment, a return or a destruction for serialised packs.",
  ),
  pharma_serial_document_locked: e(
    "Packs cannot be added to or removed from a document that is already posted, shipped or decided.",
    "Correct it with a return, a destruction or a new document.",
  ),
  pharma_serials_exceed_allocation: e(
    "More packs are recorded than the line's quantity.",
    "Remove the extra scans, or raise the line's quantity.",
  ),
  pharma_serials_attached: e(
    "Packs are recorded on this line, so its batch, quantity or existence cannot change.",
    "Remove the packs from the line first.",
  ),
  pharma_serials_not_captured: e(
    "This product's market requires every pack to be scanned, and the number of packs recorded does not equal the quantity.",
    "Scan every pack on the line before posting or shipping.",
  ),
  pharma_serialisation_tracking_required: e(
    "A market that requires pack serialisation needs the product tracked by serial, with its GS1 company-prefix length on record.",
    "Set the product's tracking to serial and enter its GS1 company-prefix length.",
  ),
  pharma_trace_location_required: e(
    "This warehouse has no GLN on record, which the track-and-trace authority needs to identify where packs are.",
    "Ask regulatory affairs to add the warehouse's GLN under track-and-trace locations.",
  ),
  pharma_trace_party_required: e(
    "This customer or supplier has no GLN on record, which the track-and-trace authority needs for a transfer.",
    "Ask regulatory affairs to add their GLN under track-and-trace parties.",
  ),
  pharma_gln_invalid: e(
    "That GLN is not a valid 13-digit Global Location Number (its check digit does not match).",
    "Copy the GLN exactly from the GS1 registration.",
  ),
  pharma_trace_party_ambiguous: e(
    "A track-and-trace party names either a customer or a supplier, never both and never neither.",
    "Check what you entered against the message below and submit it again.",
  ),
  pharma_receipt_not_reversible: e(
    "Something this goods receipt received has moved since — a pack picked, shipped, returned, destroyed or transferred, or a case or pallet loaded or repacked — so the receipt cannot be cancelled.",
    "Undo the move the message names first (unpick, unload, unpack or transfer back), then cancel the receipt.",
  ),
  integration_body_invalid: e(
    "The connection details could not be read.",
    "Fill in the form again and save.",
  ),
  integration_kind_invalid: e(
    "That is not a kind of connection this workspace offers.",
    "Choose a webhook, Slack or Microsoft Teams.",
  ),
  integration_events_invalid: e(
    "One of the chosen events is not one this workspace sends.",
    "Choose events from the list; a connection needs at least one.",
  ),
  integration_unknown: e(
    "There is no such connection in this workspace.",
    "Reload the list; it may have been removed.",
  ),
  integration_not_webhook: e(
    "Only a webhook has a signing secret.",
    "To change a Slack or Teams address, remove the connection and add it again.",
  ),
  integration_delivery_not_requeueable: e(
    "Only a delivery that failed or was dropped can be sent again.",
    "Wait for it to finish; a pending delivery is still being retried.",
  ),
  integration_limit_reached: e(
    "This workspace already has the most connections it can hold.",
    "Remove a connection you no longer use, then add the new one.",
  ),
  url_malformed: e(
    "The address could not be read as a web address.",
    "Paste the full address, starting with https://.",
  ),
  url_not_https: e(
    "Only secure (https) addresses are accepted.",
    "Use the receiver's https address.",
  ),
  url_has_credentials: e(
    "An address carrying a user name or password is refused.",
    "Remove the user name and password from the address; the receiver checks the signature instead.",
  ),
  url_host_forbidden: e(
    "The address names a machine on a private network, not a public one.",
    "Use the receiver's public address.",
  ),
  url_address_forbidden: e(
    "The address points at a private, local or reserved network address.",
    "Use the receiver's public address.",
  ),
  url_not_slack_webhook: e(
    "That is not a Slack incoming-webhook address.",
    "In Slack, create an incoming webhook for the channel and paste its https://hooks.slack.com/services/… address.",
  ),
  url_not_teams_webhook: e(
    "That is not a Microsoft Teams workflow webhook address.",
    "In Teams, create a Workflows flow that posts to the channel when a webhook request is received, and paste its address.",
  ),
  message_sender_body_invalid: e(
    "The sender details could not be read.",
    "Fill in every required field and try again.",
  ),
  sender_mode_invalid: e(
    "That is not a sender choice this page offers.",
    "Choose one of the options shown.",
  ),
  sender_domain_invalid: e(
    "That is not a domain name.",
    "Enter a domain such as mail.example.com, without http:// or a path.",
  ),
  sender_address_invalid: e(
    "The address is not a plain email address at the domain you entered.",
    "Use an address such as notices@ followed by your domain.",
  ),
  sender_domain_reserved: e(
    "This is the platform's own sending domain, which no company may use.",
    "Enter a domain your company owns.",
  ),
  sender_domain_claimed: e(
    "Another company on this platform has already claimed this domain.",
    "If the domain is yours, ask the platform operator to release it.",
  ),
  sender_domain_identity_exists: e(
    "The platform's email account already holds this domain, and this company did not add it.",
    "Ask the platform operator to remove it from the email account, then claim it again.",
  ),
  sender_domain_change_requires_release: e(
    "This company has already claimed a different domain.",
    "Release the current domain first, then claim the new one.",
  ),
  sender_domain_unknown: e("This company has not claimed a domain.", "Claim your domain first."),
  sender_domain_unverified: e(
    "The domain is not verified yet.",
    "Add the DNS records shown on this page, wait for them to be published, then check again.",
  ),
  platform_email_not_configured: e(
    "This platform does not send email, so there is no email account to send from.",
    "Ask the platform operator to set up email sending.",
  ),
  platform_sms_not_configured: e(
    "This platform does not send text messages.",
    "Ask the platform operator to set up text messaging.",
  ),
  email_provider_unavailable: e(
    "The email provider did not complete the request.",
    "Try again in a few minutes.",
  ),
  sms_provider_unavailable: e("Twilio did not answer.", "Try again in a few minutes."),
  message_sender_secret_unset: e(
    "This platform cannot store a Twilio token safely yet.",
    "Ask the platform operator to set MESSAGE_SENDER_SECRET.",
  ),
  sender_phone_invalid: e(
    "The phone number is not in international form.",
    "Enter it with + and the country code, such as +971501234567.",
  ),
  sender_account_sid_invalid: e(
    "That is not a Twilio account SID.",
    "Copy the Account SID from the Twilio console; it starts with AC.",
  ),
  sender_auth_token_invalid: e(
    "That is not a Twilio auth token.",
    "Copy the account's auth token from the Twilio console; an API key secret is not accepted here.",
  ),
  sender_subaccount_refused: e(
    "Twilio did not accept that account SID and token, or the account is not active.",
    "Check both values in the Twilio console and try again.",
  ),
  sender_number_not_owned: e(
    "That Twilio account does not own the number.",
    "Enter a number the account owns, as listed under its phone numbers.",
  ),
  sender_number_unassigned: e(
    "No number has been assigned to this company.",
    "Ask the platform operator to assign one, or use your own Twilio account.",
  ),
  sender_subaccount_unknown: e(
    "This company has no Twilio account configured.",
    "Add your Twilio account details first.",
  ),
  sender_number_assigned_elsewhere: e(
    "That number is already assigned to another company.",
    "Choose a different number.",
  ),
  sender_tenant_unknown: e(
    "No company has that id.",
    "Check the company in the tenant list and try again.",
  ),
  track_trace_event_unknown: e(
    "There is no such track-and-trace report in this workspace.",
    "Reload the list.",
  ),
  track_trace_event_not_requeueable: e(
    "Only a report the authority rejected, or one that ran out of retries, can be sent again.",
    "Wait for it to finish; a pending report is still being retried.",
  ),
  track_trace_event_unencodable: e(
    "This report could not be written in the authority's format, so sending it again would send nothing the authority reads.",
    "Correct the missing GLN or company-prefix length, then report these packs to the authority by hand.",
  ),
  track_trace_filter_invalid: e(
    "That filter is not one the report list understands.",
    "Choose a status or an authority from the list.",
  ),
  // ── Drug track-and-trace ── end
  bank_combine_invalid: e(
    "Those payments cannot be recorded together on this line as given.",
    "Name each payment once, each in the line's currency and direction (received payments for money in, sent ones for money out).",
  ),
  bank_link_payment_released: e(
    "That payment failed or was refunded, so no money moved for a bank line to record.",
    "Link a draft, pending or completed payment, or record a new one from this line.",
  ),
  bank_account_ledger_unusable: e(
    "This bank account's cash goes to its own ledger account, and that account cannot hold cash: it must be an active, postable asset account.",
    "Point the bank account at another asset account, or reactivate the one it names; clearing it posts the cash to the default cash account.",
  ),
  payment_gateway_clearing_account_unusable: e(
    "Card payments are set to wait in the gateway clearing account until they are paid out, and that account cannot hold cash: the code matches no account, or the account is not an active, postable asset account.",
    "Correct the gateway clearing account in Settings, or clear it to post card payments straight to cash.",
  ),
  payment_fee_invalid: e(
    "A payment's bank fee must be zero or more, and on money in less than the amount.",
    "Correct the fee.",
  ),
  payment_refund_payout_not_refunded: e(
    "The refund payout names the gateway payout that took a refund out of what it paid the company, so only a refunded payment can carry one.",
    "Leave the refund payout empty on this payment, or refund the payment first.",
  ),
  bank_line_unknown: e(
    "The bank line this payment names does not exist.",
    "Choose the line again from the bank page.",
  ),
  bank_line_fixed: e(
    "The date, amount, currency and bank id of an imported line are what the bank reported and cannot be edited.",
    "Delete the line and import the statement again if the import was wrong.",
  ),
  bank_statement_unknown: e(
    "That statement is not one recorded for this bank account, or you cannot see it.",
    "Choose a statement from the list on the bank page.",
  ),
  bank_statement_fixed: e(
    "A recorded statement's dates, balances and currency are what the bank reported and cannot be edited.",
    "Delete the statement balance and import the statement again if the import was wrong.",
  ),
  bank_statement_dates_invalid: e(
    "A statement cannot open after it closes.",
    "Correct the opening or closing date.",
  ),
  inventory_opening_balance_exists: e(
    "This item already has an opening stock value in this warehouse, so posting it again would count the stock twice.",
    "Nothing to do: the opening stock is already in the ledger. To correct it, post a journal entry.",
  ),
  inventory_opening_balance_fixed: e(
    "A posted opening stock value cannot be changed or deleted; its journal entry is already in the ledger.",
    "Reverse the journal entry it names and post a correcting one.",
  ),
  inventory_opening_unavailable: e(
    "Opening stock cannot be valued here right now.",
    "Try again in a moment; if it persists, ask your administrator whether this deployment serves opening stock.",
  ),
  proposal_queue_full: e(
    "This agent already has the maximum number of requests waiting for a person.",
    "Approve, reject or withdraw some of its waiting requests under Agent requests.",
  ),
  agent_proposal_not_found: e("That agent request no longer exists.", "Reload Agent requests."),
  proposal_already_decided: e(
    "Someone already decided this request, or it expired.",
    "Reload Agent requests to see its outcome.",
  ),
  proposal_agent_inactive: e(
    "The agent that asked for this has been suspended or revoked, so its request is not run.",
    "Reject it, or do the work yourself if it is still needed.",
  ),
  proposal_operation_not_served: e(
    "This deployment no longer offers the action the agent asked for.",
    "Reject the request.",
  ),
  proposal_not_yours: e(
    "An agent may withdraw only its own requests.",
    "Use the agent that filed it, or have a person reject it.",
  ),
  proposals_unavailable: e(
    "Agent requests are not ready on this server yet.",
    "Try again in a moment.",
  ),
  agent_has_no_task: e(
    "This agent has no task for the server to run.",
    "Write its task under Settings → Agents first.",
  ),
  agent_runs_unavailable: e(
    "This deployment has no AI model configured, so an agent's task cannot run.",
    "An operator has to configure an AI provider for the server.",
  ),
  agent_run_in_progress: e("This agent is already running.", "Wait for the current run to finish."),
  agent_run_daily_limit: e(
    "This agent has reached its limit of runs for the last day.",
    "Wait, or lengthen its schedule.",
  ),
  agent_budget_exhausted: e(
    "This agent has spent its monthly AI budget.",
    "Raise its monthly budget under Settings → Agents, or wait for next month.",
  ),
  agent_person_only: e(
    "An agent asked to do something only a person may do, so it was not done.",
    "A person has to do this; no setting lets an agent do it.",
  ),
  agent_inactive: e(
    "This agent is suspended or revoked, or no longer exists.",
    "Reactivate it under Settings → Agents, or use another agent.",
  ),
  not_an_agent: e(
    "This address answers only for an agent's own token.",
    "Call it with the agent's token, not a person's session.",
  ),
  agent_not_found: notFound("agent"),
  agent_name_taken: badInput("Another agent in this workspace already has that name."),
  agent_revoked: conflict("That agent has been revoked, so it can no longer be changed."),
  agent_status_conflict: conflict(
    "That agent's status changed, or cannot move to the status you chose.",
  ),
  agent_role_escalation: e(
    "You cannot give an agent a role you do not hold yourself.",
    "Choose roles you hold, or ask someone who holds that role to set the agent up.",
  ),
  // SCIM provisioning (ADR-0575): Settings → SCIM.
  scim_not_configured: e(
    "SCIM is not set up for this workspace yet, so no token can be issued.",
    "Choose and save the role provisioned people are granted, then generate the token.",
  ),
  scim_token_absent: conflict("There is no active SCIM token to revoke."),
  scim_roles_unavailable: unavailable("This workspace's roles"),
  scim_role_not_declared: badInput("This workspace has no role by that name."),
  scim_role_platform: e(
    "That is a platform role, which no workspace's directory may grant.",
    "Choose one of this workspace's own roles.",
  ),
  scim_role_escalation: e(
    "You cannot let the directory grant a role you do not hold yourself.",
    "Choose a role you hold, or ask someone who holds that role to set SCIM up.",
  ),
  // SCIM group mappings (ADR-0580): Settings → SCIM.
  scim_group_mapping_absent: e(
    "No mapping names that group, so there was nothing to remove.",
    "Reload the page to see the mappings as they are now.",
  ),
  scim_group_mapping_too_wide: e(
    "The groups this mapping names have too many people below them for one change.",
    "Map a narrower group, one with fewer people in it and in the groups inside it.",
  ),
  scim_group_mapping_removal_incomplete: e(
    "The mapping is being removed, but not everyone has been recalculated yet. It already grants nothing to anyone recalculated.",
    "Remove the mapping again to finish.",
  ),
  scim_group_mappings_full: e(
    "This workspace already maps as many groups as it may.",
    "Remove a mapping you no longer need, then add this one.",
  ),
  automatic_write_invalid: badInput(
    "One of the writes is not a create or update on a record type this workspace has.",
  ),
  automatic_write_not_permitted: badInput(
    "The agent's roles do not allow one of the writes you granted, so that grant would never apply.",
  ),

  // ---- industry packs (ADR-0523) -----------------------------------------------------------------
  industry_pack_lapsed: e(
    (f) =>
      `${str(f, "entity") ?? "This record type"} belongs to the ${str(f, "pack") ?? "industry"} pack, which this workspace no longer has. Its records are kept and can be read, but not changed.`,
    `Ask ${OPERATOR} to assign the pack again, which makes these records editable.`,
  ),
  industry_pack_unknown: e(
    "This deployment does not sell an industry pack by that name.",
    "Choose one of the packs listed on this page.",
  ),
  industry_pack_not_assignable: e(
    "That industry pack does not build on what this deployment serves, so a workspace given it would lose features it has.",
    "Choose a pack listed as available here.",
  ),
  tenant_not_assignable: conflict(
    "This workspace is being deleted or has been, so its pack cannot be changed.",
  ),
  industry_pack_already_assigned: conflict("This workspace already has a different industry pack."),
  active_design_extends_other_parent: e(
    "This workspace's own activated design builds on a different base, and would stop working with this pack.",
    "Activate a design built on this pack, or archive the current design, then assign the pack.",
  ),
  industry_pack_replaces_held_records: e(
    "This pack replaces record types this workspace already has records of, and those records would no longer fit.",
    "Delete or export those records first, or keep the workspace without this pack.",
  ),
  industry_pack_records_not_relocatable: e(
    "This workspace's records could not move with the change, so nothing was changed.",
    `Tell ${OPERATOR}: the server log names the tables involved.`,
  ),
  industry_pack_storage_unavailable: unavailable("Preparing the workspace's records for this pack"),
  tenant_schema_owner_unset: e(
    "A workspace with a pack keeps its records in its own database schema, and this deployment has no role allowed to create one. Nothing was changed.",
    DEPLOYMENT,
  ),
  industry_pack_storage_not_permitted: e(
    "The database refused a permission this change needs. Nothing was changed.",
    `Tell ${OPERATOR}: the server log names what was refused under this request's id.`,
  ),
  concurrent_change: conflict(
    "Someone else changed this workspace's pack while you were making your change.",
  ),
  // ── pack-erp-pharma (ADR-0533) ──
  pharma_item_tracking_mismatch: e(
    "A pharmaceutical product's item must be tracked by lot (or serial) with expiry tracked, and stay that way.",
    "Set the item's tracking and expiry tracking first, then record the product.",
  ),
  pharma_gtin_invalid: badInput(
    "The GTIN must be 14 digits with a valid GS1 check digit (pad a 13-digit GTIN with a leading zero).",
  ),
  pharma_lot_product_mismatch: badInput(
    "A batch belongs to its product's item; the item named is a different one.",
  ),
  pharma_lot_identity_fixed: e(
    "A batch's number, product and dates are what its stock, shipments and recalls were recorded against, so they never change.",
    "Register the correct batch as a new one.",
  ),
  pharma_lot_dates_invalid: badInput("A batch must expire after it was manufactured."),
  pharma_lot_required: badInput(
    "Every stock movement of a pharmaceutical product names its batch number.",
  ),
  pharma_lot_unknown: e(
    "That batch of this product is not registered.",
    "Register the batch with its expiry date first, then record the movement.",
  ),
  pharma_lot_expiry_mismatch: badInput(
    "The expiry date does not match the one registered for that batch.",
  ),
  pharma_lot_not_released: e((f) => {
    const status = str(f, "qaStatus");
    return status !== null
      ? `That batch is ${status}. Only a batch a qualified person has released can be sold, issued or shipped.`
      : "That batch is not released. Only released stock can be sold, issued or shipped.";
  }, "Ask the qualified person to release the batch, or choose a released batch."),
  pharma_lot_expired: e(
    "That batch has expired.",
    "Choose another batch. An expired batch can only be destroyed or returned.",
  ),
  pharma_lot_under_excursion: e(
    "That batch is named by a temperature excursion that has not been assessed yet.",
    "Ask the qualified person to assess the excursion, or choose another batch.",
  ),
  pharma_lot_insufficient: e((f) => {
    const available = str(f, "available");
    return available !== null
      ? `That batch has only ${available} free in this warehouse.`
      : "That batch does not have enough free stock in this warehouse.";
  }, "Use a smaller quantity, or take the rest from another batch."),
  pharma_fefo_violation: e((f) => {
    const lot = str(f, "earlierLotNumber");
    const expires = str(f, "earlierExpiresOn");
    return lot !== null
      ? `Batch ${lot} expires earlier${expires !== null ? ` (${expires})` : ""} and still has free stock here. Stock goes first expiry, first out.`
      : "An earlier-expiring batch still has free stock here. Stock goes first expiry, first out.";
  }, "Pick the earlier batch first."),
  pharma_shelf_life_insufficient: e((f) => {
    const min = str(f, "minimumExpiry");
    return min !== null
      ? `This customer only takes stock expiring on or after ${min}, and that batch expires sooner.`
      : "That batch has less shelf life left than this customer accepts.";
  }, "Choose a later-expiring batch."),
  pharma_storage_class_unsupported: e(
    "This warehouse is not equipped to store this product at its required temperature.",
    "Receive it into a warehouse whose storage profile supports that storage class.",
  ),
  pharma_controlled_storage_required: e(
    "This is a controlled drug, and this warehouse is not a controlled-drug store.",
    "Receive it into a warehouse whose storage profile is a controlled-drug vault.",
  ),
  pharma_return_not_quarantined: e(
    "A customer return must go into a quarantine area, never straight back into saleable stock.",
    "Record the return into a warehouse whose storage profile is a quarantine area.",
  ),
  pharma_quarantine_location: e(
    "Nothing is issued from a quarantine area.",
    "Once the qualified person has decided, move the stock to a saleable location first.",
  ),
  pharma_licence_missing: e(
    "This customer has no pharmacy, hospital, clinic or wholesale licence valid today, so medicines cannot be sold to them.",
    "Record the customer's current licence (Regulatory affairs), then try again.",
  ),
  pharma_controlled_not_authorised: e(
    "This is a controlled drug, and none of the customer's valid licences authorises its schedule.",
    "Record a licence authorising that schedule, or remove the line.",
  ),
  pharma_controlled_approval_required: e(
    "This order carries a controlled drug, so a qualified person must approve it before it is confirmed.",
    "Request a controlled-drug approval for this order and have a qualified person approve it.",
  ),
  pharma_registration_missing: e(
    "This product has no active marketing authorisation for the customer's market, so it cannot be sold there.",
    "Ask Regulatory affairs to record the registration, or remove the line.",
  ),
  pharma_customer_market_unknown: e(
    "The customer's market is not known, so the product's registration and regulated price cannot be checked.",
    "Set the market on the customer's pharma profile, or the account's country.",
  ),
  pharma_price_above_registered: e((f) => {
    const price = str(f, "registeredPrice");
    const currency = str(f, "currency");
    return price !== null
      ? `The price is above the regulated public price${currency !== null ? ` of ${price} ${currency}` : ` of ${price}`}.`
      : "The price is above the regulated public price for this market.";
  }, "Lower the price, or have an approved price exception for this customer and product."),
  pharma_price_currency_mismatch: e(
    "The regulated price is in a different currency from the order, so the price cannot be checked.",
    "Use the regulated price's currency for this order.",
  ),
  pharma_shipment_warehouse_unset: badInput(
    "Set the shipment's warehouse before picking batches onto it.",
  ),
  pharma_shipment_not_allocated: e(
    "Some pharmaceutical lines on this shipment are not fully picked by batch.",
    "Pick the batches for every line, then ship.",
  ),
  pharma_receipt_not_allocated: e(
    "Some pharmaceutical lines on this goods receipt do not say which batches were received.",
    "Record the received batches for every line, then post the receipt.",
  ),
  pharma_receipt_lot_not_quarantined: e(
    "Goods are received into quarantine, and that batch is no longer in quarantine.",
    "Register the delivery as a new batch in quarantine.",
  ),
  pharma_allocation_mismatch: badInput(
    "The batch is not of the order line's item, or the line is not on this document's order.",
  ),
  pharma_allocation_exceeds_line: e(
    "That is more than the order line has left to ship.",
    "Pick a smaller quantity.",
  ),
  pharma_allocation_locked: locked(
    "shipped or posted document",
    "Its batches are a record now. Record a return or a new document instead.",
  ),
  pharma_four_eyes: fourEyes(
    "This decision must be made by a different person from the one who raised or received it.",
  ),
  pharma_actor_unattributed: e(
    "This decision must be made by a named person, so it can be shown to be someone other than the requester.",
    "Sign in as yourself and make the decision.",
  ),
  pharma_recall_has_no_lots: badInput("Name the recalled batches before initiating the recall."),
  pharma_recall_locked: e(
    "The batches of a recall are fixed once it is initiated.",
    "Open a further recall for more batches.",
  ),
  pharma_excursion_disposition_required: badInput(
    "Set the excursion's disposition before assessing it.",
  ),
  gs1_empty: badInput("Nothing was scanned."),
  gs1_unknown_ai: badInput(
    "The code carries a field this reader does not know, so it cannot be read.",
  ),
  gs1_ai_repeated: badInput(
    "The code carries the same field twice, which a valid GS1 code never does.",
  ),
  gs1_value_malformed: badInput("A field in the code is not in the format GS1 requires."),
  gs1_gtin_check_digit: e(
    "The product code's check digit is wrong: it was misread, or the pack is not genuine.",
    "Scan it again; if it fails again, quarantine the pack and tell the qualified person.",
  ),
  gs1_expiry_invalid: badInput("The expiry date in the code is not a real date."),
  gs1_sscc_check_digit: e(
    "The shipping label's SSCC check digit is wrong: it was misread, or the label is not genuine.",
    "Scan the label again; if it fails again, check the case or pallet by hand.",
  ),
  // SSCC cases and pallets (ADR-0549).
  pharma_sscc_invalid: e(
    "An SSCC is 18 digits ending in a GS1 check digit, and this one is not.",
    "Scan the case or pallet label again, or type the SSCC exactly as printed.",
  ),
  pharma_logistic_unit_identity_fixed: e(
    "A case or pallet keeps its SSCC, level and company prefix once it is labelled.",
    "Label a new case or pallet instead.",
  ),
  pharma_logistic_unit_shipped: e(
    "That case or pallet has shipped, or its shipment is no longer open, so what it holds is a record and does not change.",
    "Work with a case or pallet that has not shipped.",
  ),
  pharma_logistic_unit_loaded: e(
    "That case or pallet is loaded on a shipment, so its contents do not change.",
    "Unload it from the shipment first, then change it.",
  ),
  pharma_logistic_unit_not_empty: e(
    "That case or pallet still holds packs or cases.",
    "Unpack it first.",
  ),
  pharma_logistic_unit_empty: e(
    "That case or pallet holds no packs, so there is nothing to close, load or receive.",
    "Pack it (or, on a receipt, scan the packs it holds) first, or delete a label that holds nothing.",
  ),
  pharma_logistic_unit_nesting: e(
    "Only a case goes on a pallet, and a case on a pallet ships with its pallet.",
    "Stack cases on a pallet, and load the pallet rather than the case.",
  ),
  pharma_logistic_unit_warehouse_mismatch: e(
    "The pack, case, pallet or shipment are in different warehouses.",
    "Pack, stack and load within one warehouse.",
  ),
  pharma_logistic_unit_contents_unavailable: e(
    "A pack in that case or pallet is no longer in stock here, so it cannot be loaded.",
    "Unpack that pack, then load the case or pallet again.",
  ),
  pharma_logistic_unit_exceeds_allocation: e(
    "The shipment has not picked enough of a batch for every pack in that case or pallet.",
    "Pick the batch onto the shipment for at least that many packs first.",
  ),
  pharma_pack_not_packable: e(
    "Only a pack in stock is packed into a case or pallet.",
    "Receive the pack first, or choose a pack that is in stock.",
  ),
  pharma_pack_aggregated: e(
    "That pack is packed in a case or pallet, so it moves with it.",
    "Load the case or pallet onto the shipment, or unpack the pack first.",
  ),
  // ADR-0555: closing a case or pallet, and units received on a goods receipt.
  pharma_logistic_unit_open: e(
    "A case or pallet in this is still open, so its packing has not been reported.",
    "Close every case, then the pallet, before closing the pallet or loading it.",
  ),
  pharma_logistic_unit_closed: e(
    "That case or pallet is closed: what it holds, and the pallet it is on, are fixed.",
    "Reopen it (and its pallet first, if it is on one) before changing what it holds.",
  ),
  pharma_logistic_unit_origin_invalid: e(
    "A unit received from a supplier names the goods receipt it arrived on, and a unit packed here names none.",
    "Set the origin to received with its goods receipt, or leave both unset for a unit packed here.",
  ),
  pharma_logistic_unit_receipt_locked: e(
    "That goods receipt is no longer a draft, so a received case or pallet cannot be added to it.",
    "Record a supplier's units on a receipt that is still being received.",
  ),
  pharma_logistic_unit_receipt_mismatch: e(
    "A case or pallet arriving on a goods receipt holds only that receipt's packs and cases until the receipt is posted.",
    "Scan packs and cases into units of their own receipt, or post the receipt first.",
  ),
  pharma_logistic_unit_inbound_pending: e(
    "That case or pallet is still arriving on a goods receipt that is not posted.",
    "Post the goods receipt: posting it closes the units it received.",
  ),
  pharma_logistic_unit_receipt_cancelled: e(
    "That case or pallet arrived on a goods receipt that has since been cancelled; it stays a record of what arrived and does not change.",
    "Receive the goods again on a new goods receipt.",
  ),
  // ── end pack-erp-pharma ──
  // ── pack-erp-pharma pharmacovigilance (ADR-0544) ──
  // ── payroll (ADR-0606) ──
  payroll_bank_account_invalid: e(
    "A sort code and account number fail the UK modulus check, so they cannot be a real account.",
    "Correct the employer's account in the settings or the employee's bank details named below, then make the file again.",
  ),
  payroll_bank_holidays_unknown: e(
    "This pay date is outside the years of England and Wales bank holidays this system knows, so the Bacs processing day cannot be worked out.",
    "Pay this run another way. Once GOV.UK publishes that year, the operator can supply its bank-holiday list (GB_BANK_HOLIDAYS_FILE) and restart, with no release needed.",
  ),
  payroll_account_unresolved: e(
    "A payroll account code in the finance settings names no usable ledger account.",
    `Point the payroll account codes in ${SETTINGS_FINANCE} at active, postable accounts.`,
  ),
  payroll_account_unset: e(
    "A payroll account the posting needs has no code in the finance settings.",
    `Set the payroll account codes in ${SETTINGS_FINANCE}; the starter chart has an account for each.`,
  ),
  payroll_component_code_invalid: e(
    "A pay component code is lower-case letters, digits and underscores, starting with a letter.",
    FIX_INPUT,
  ),
  payroll_component_dates_invalid: e(
    "The component's end date is before its start date.",
    FIX_INPUT,
  ),
  payroll_component_directorship_invalid: e(
    "This pay component names a directorship it cannot name.",
    "Give the directorship's position (1 for the first) in a UK payroll profile's directorships, on an earning only, or clear it.",
  ),
  payroll_component_flags_invalid: e(
    "A deduction cannot be part of basic wage.",
    "Untick basic on this deduction; basic is set only on an earning.",
  ),
  payroll_component_jurisdiction_mismatch: e(
    "This pay component belongs to another payroll country than the employee's.",
    "Choose a component for the employee's payroll country, or one with no country.",
  ),
  payroll_currency_invalid: e("The currency is not a three-letter ISO code.", FIX_INPUT),
  payroll_currency_mismatch: e(
    "The amount is not in the currency this payroll country pays in.",
    "Enter the amount in the payroll country's currency (GBP, EGP, SAR or AED).",
  ),
  payroll_employer_facts_unset: e(
    "The company's details for this salary transfer file are not set.",
    `Ask ${ADMIN} to add the employer details for this country under payroll.employerFacts in the settings.`,
  ),
  payroll_end_of_service_exists: e(
    "This payroll profile already has an end-of-service settlement that is not reversed.",
    "Reverse the existing settlement, or delete it while it is a draft, before settling again.",
  ),
  payroll_end_of_service_fixed: e(
    "This settlement is calculated or approved and can no longer be edited.",
    "Reopen it first, or record a new settlement.",
  ),
  payroll_end_of_service_facts_disagree: e(
    "The settlement's stored award no longer matches the facts it was calculated from.",
    "Reopen the settlement, calculate it again and have it approved.",
  ),
  payroll_end_of_service_facts_missing: e(
    "This settlement was calculated before its facts were kept, so it cannot be posted from them.",
    "Reopen the settlement, calculate it again and have it approved.",
  ),
  payroll_end_of_service_input_invalid: e(
    "The settlement is missing a figure the calculation needs.",
    FIX_INPUT,
  ),
  payroll_end_of_service_not_calculated: e(
    "This settlement has no calculated award to post.",
    "Calculate and approve the settlement first.",
  ),
  payroll_end_of_service_not_payable: e(
    "A payment file is built only for a posted or paid settlement.",
    "Post the settlement first.",
  ),
  payroll_end_of_service_not_posted: e(
    "This settlement has no posted entry.",
    "Post the settlement first.",
  ),
  payroll_directorship_span_unknown: e(
    "A pay line names a directorship the employee's payroll details do not list.",
    "Name the directorship by its position in the profile's directorships (1 for the first), or record it there first, then calculate again.",
  ),
  payroll_end_of_service_not_supported: e(
    "This payroll country's rules define no end-of-service award.",
    "Nothing to calculate: an end-of-service award applies in Saudi Arabia and the UAE.",
  ),
  payroll_end_of_service_profile_missing: e("The settlement names no payroll profile.", FIX_INPUT),
  payroll_facts_invalid: e(
    "The employee's payroll details are not valid for this country's rules.",
    "Correct the payroll profile's country details named below, then calculate again.",
  ),
  payroll_filing_facts_missing: e(
    "A payslip in this run was calculated without the details the filing or transfer file reads.",
    "Calculate the run again (reverse a posted run first), then ask for the file again.",
  ),
  payroll_former_directorship_earnings_uncoded: e(
    "A pay line names a directorship that ended before this tax year, under an ordinary earning code; such earnings are not ordinary pay.",
    "Pay those earnings outside this run and work out their National Insurance by CA44 paragraph 35, or, if the line is not for that directorship, correct the directorship it names.",
  ),
  payroll_former_directorship_earnings_unsupported: e(
    "This payment carries earnings for a directorship that ended before this tax year, whose National Insurance is worked out separately on an annual basis, which this payroll does not do.",
    "Pay those earnings outside this run and work out their National Insurance by CA44 paragraph 35, then calculate the run again without them.",
  ),
  payroll_opening_absent: e(
    "This payroll profile has no single-form opening figures to convert.",
    "Nothing to convert: enter the opening figures per employment if the employee has any.",
  ),
  payroll_opening_already_per_employment: e(
    "This payroll profile's opening figures are already given per employment.",
    "Nothing to convert: edit the per-employment entries directly.",
  ),
  payroll_opening_conversion_ambiguous: e(
    "An earlier employment of this employee in that tax year is already paid here, so the single-form opening figures cannot say which employment they belong to.",
    "Enter the opening figures per employment by hand, under the start date of the employment they belong to.",
  ),
  payroll_opening_hire_date_missing: e(
    "This payroll profile has no hire date, which the per-employment form keys each employment by.",
    "Set the profile's hire date, then convert again.",
  ),
  payroll_opening_single_set: e(
    "This payroll country carries one set of figures through the tax year, so its opening figures stay in one set.",
    "Nothing to convert for this country.",
  ),
  payroll_profile_needs_full_read: e(
    "Converting opening figures moves pay figures, and your role may not read all of this profile's.",
    ASK_ROLE,
  ),
  payroll_profile_update_unavailable: e(
    "This deployment serves no payroll profile update to write the conversion through.",
    "Ask your administrator to check the deployment's payroll configuration.",
  ),
  payroll_file_format_unknown: e(
    "This payroll country has no document by that name.",
    "Choose one of the documents the response lists, or ask for the payment file without a format.",
  ),
  payroll_file_needs_full_read: e(
    "Producing the salary transfer file needs read access to every salary figure.",
    ASK_ROLE,
  ),
  payroll_four_eyes: e(
    "The person who calculated this may not approve it.",
    "Ask another payroll officer to approve it.",
  ),
  payroll_four_eyes_unverifiable: e(
    "Who calculated this cannot be established, so a second person's approval cannot be confirmed.",
    "Reopen the run and calculate it again, then ask another person to approve it.",
  ),
  payroll_jurisdiction_invalid: e(
    "The payroll country is not one this deployment pays in.",
    FIX_INPUT,
  ),
  payroll_jurisdiction_not_implemented: e(
    "This payroll country's rules are not built yet.",
    DEPLOYMENT,
  ),
  payroll_lock_unavailable: e(
    "This store cannot lock the payroll check, so the write was refused rather than made unsafely.",
    DEPLOYMENT,
  ),
  payroll_negative_net_pay: e(
    "The deductions are larger than the gross pay.",
    "Lower the deductions for this employee, then calculate again.",
  ),
  payroll_nothing_to_post: e(
    "This run has nothing to post.",
    "Calculate the run with at least one employee first.",
  ),
  payroll_payment_facts_invalid: e(
    "The bank details for the salary transfer file are not valid.",
    "Correct the employer details in the settings or the employee's bank details named below.",
  ),
  payroll_payment_file_not_supported: e(
    "This payroll country has no salary transfer file format.",
    "Pay the employees through your bank's usual channel and record the payment.",
  ),
  payroll_payslip_needs_full_read: e(
    "Reading this payslip needs read access to every salary figure.",
    ASK_ROLE,
  ),
  payroll_payslip_read_only: e(
    "Payslips are written by the calculation and cannot be edited.",
    "Change the run's inputs, reopen it and calculate again.",
  ),
  payroll_payslip_unreadable: e("A stored payslip could not be read.", REPAIR),
  payroll_period_invalid: e(
    "The pay period or pay date is not valid for this country's rules.",
    "Check the period dates and the pay date, then calculate again.",
  ),
  payroll_profile_invalid: e("The payroll profile is not valid.", FIX_INPUT),
  payroll_profile_missing: e("The payslip's payroll profile no longer exists.", REPAIR),
  payroll_read_ceiling: e("There are more records here than one calculation reads.", DEPLOYMENT),
  payroll_repayment_amount_invalid: e(
    "A repayment must be a positive amount in whole units of its currency.",
    "Enter the amount the leaver paid back, for example 250.00.",
  ),
  payroll_repayment_exceeds_outstanding: e(
    "This repayment is more than the leaver still owes on the settlement.",
    "Check the amount against what is still owed, shown on the settlement, and record no more than that.",
  ),
  payroll_repayment_fixed: e(
    "A posted or reversed repayment cannot be changed or deleted.",
    "To correct it, reverse the repayment and record the right one.",
  ),
  payroll_repayment_not_posted: e(
    "Only a posted repayment can be reversed.",
    "Post the repayment first, or delete it while it is still a draft.",
  ),
  payroll_repayment_not_receivable: e(
    "This settlement was not reversed with the award left owed back by the leaver, so there is nothing to repay against it.",
    'Record a repayment only against a reversed settlement whose recovery is "owed back".',
  ),
  payroll_repayment_receivable_unreadable: e(
    "The entries recording what the leaver owes back do not agree with the settlement, so this repayment cannot be posted without guessing.",
    "Check the settlement's receivable entry and its posted repayments' entries; nothing was posted.",
  ),
  payroll_repayment_settlement_missing: e(
    "The settlement this repayment names cannot be found.",
    "Choose the reversed settlement the leaver is repaying.",
  ),
  payroll_reversal_recovery_unset: e(
    "The settlement does not say whether the leaver has repaid the award, so it cannot be reversed.",
    "Set the recovery on the paid settlement (owed back, or already repaid), then ask for the reversal again.",
  ),
  payroll_rule_set_not_found: e(
    "No payroll rules cover this pay date.",
    "Choose a pay date the platform's payroll rules cover.",
  ),
  payroll_run_empty: e("This run has no payslips.", "Calculate the run first."),
  payroll_run_exists: e(
    "A payroll run for this country already covers part of this period.",
    "Open the existing run, or reverse it before running the period again.",
  ),
  payroll_run_fixed: e(
    "This run is past draft, so only its notes can change.",
    "Reopen the run to change it.",
  ),
  payroll_run_has_refused_payslips: e(
    "Some payslips in this run were refused.",
    "Fix each refused employee's details, then calculate the run again.",
  ),
  payroll_run_not_approved: e(
    "The salary transfer file is produced only for an approved run.",
    "Approve the run first.",
  ),
  payroll_run_not_calculated: e("This run has not been calculated.", "Calculate the run first."),
  payroll_run_not_posted: e("This run has no posted entry.", "Post the run first."),
  payroll_run_too_large: e("This run has more payslips than one file holds.", DEPLOYMENT),
  payroll_user_link_broken: e(
    "This email change would break the link between the employee's payroll profile and their sign-in.",
    "Change or clear the sign-in on the payroll profile first, then change the email.",
  ),
  payroll_user_link_stale: e(
    "Your sign-in's email is no longer the employee's email, so this payslip is not shown as yours.",
    "Ask payroll to update the employee's email or the sign-in on the payroll profile.",
  ),
  payroll_user_linked: e(
    "This sign-in is already linked to another payroll profile.",
    "Link each employee's own sign-in once; remove it from the other profile first if it was wrong.",
  ),
  payroll_user_not_employee: e(
    "This sign-in's email is not the employee's work or personal email.",
    "Link the employee's own sign-in, or correct the employee's email.",
  ),
  payroll_user_not_member: e(
    "This sign-in is not an active member of this workspace.",
    "Invite the employee to the workspace, or restore their membership, then link the sign-in.",
  ),
  payroll_user_unknown: e("No sign-in has this id.", FIX_INPUT),
  payroll_user_unverifiable: e("The sign-in could not be checked, so it was not linked.", RETRY),
  // ── end payroll ──
  pv_actor_unattributed: e(
    "The server could not tell which person made this change, so it cannot check that two different people handled the case.",
    "Sign in as a person (not an API key) and try again.",
  ),
  pv_cancel_reason_required: e(
    "A planned safety report submission is cancelled only with a reason.",
    "Write why it is no longer needed, then cancel it.",
  ),
  pv_case_invalid: e(
    "This safety case was marked invalid, so it can no longer be changed or reported.",
    "Record a new case if the report turns out to be valid.",
  ),
  pv_case_locked: e(
    "This safety case has been reviewed, so its contents are frozen.",
    "Add what is new as a follow-up; a significant follow-up reopens the case.",
  ),
  pv_case_not_reviewed: e(
    "A safety report is submitted only after a second person has reviewed the case.",
    "Ask a qualified person or another pharmacovigilance officer to approve the case first.",
  ),
  pv_date_invalid: e(
    "A date on this safety record is not a valid calendar date.",
    "Enter the date as year, month and day.",
  ),
  pv_day_zero_in_future: e(
    "Day zero, or the date the reaction began, is later than today.",
    "Enter the day the information reached your company and when the reaction began, neither in the future.",
  ),
  pv_exchange_days_exceed_authority: e(
    "The days agreed with the marketing authorisation holder are longer than the authority's own deadline for this case, so the holder could not report it in time.",
    "Shorten the agreed days to no more than the authority's deadline.",
  ),
  pv_export_needs_full_read: e(
    "Exporting a safety report needs every field of the case, and some are hidden from your role.",
    "Ask a pharmacovigilance officer or qualified person to export it.",
  ),
  pv_export_too_many_follow_ups: e(
    "This case has more follow-ups than one export carries, and the export does not leave any out.",
    "Ask your administrator; the case needs to be reported in parts.",
  ),
  pv_follow_up_locked: e(
    "A follow-up already recorded is not changed.",
    "Record a new follow-up with the corrected information.",
  ),
  pv_follow_up_mismatch: e(
    "This follow-up belongs to a different safety case.",
    "Choose a follow-up of the same case.",
  ),
  pv_four_eyes: e(
    "The person who recorded, triaged or last changed this case cannot also approve it.",
    "Ask a different qualified person or pharmacovigilance officer to approve it.",
  ),
  pv_late_reason_required: e(
    "This submission is past its deadline, so it is recorded with the reason it was late.",
    "Write why the report was late (at least ten characters) and record it again.",
  ),
  pv_lot_product_mismatch: e(
    "The batch chosen is not a batch of the product on this case.",
    "Choose a batch of the same product, or correct the product.",
  ),
  pv_minimum_criteria_unmet: e(
    "A safety case is valid only with a reporter, a patient, a product and a reaction.",
    "Fill in the missing information before triage, or mark the case invalid.",
  ),
  pv_no_submission_planned: e(
    "A case is approved only once at least one submission is planned for it.",
    "Plan its submission to the authority or the marketing authorisation holder, then approve.",
  ),
  pv_patient_identity_not_recorded: e(
    "When the reporter is the patient, no name or contact is stored, because the case must not identify the patient.",
    "Leave the reporter's name and contact empty; sex and age group are enough.",
  ),
  pv_recall_already_raised: e(
    "A recall has already been raised for this quality complaint.",
    "Open the recall linked from the case.",
  ),
  pv_recall_class_required: e(
    "A recall is raised only with its proposed class.",
    "Choose class I, II or III, then mark the complaint as requiring a recall.",
  ),
  pv_recall_needs_lot: e(
    "A recall needs the batch the complaint is about.",
    "Choose the batch on the case first.",
  ),
  pv_recall_needs_quality_complaint: e(
    "Only a product quality complaint can raise a recall from a safety case.",
    "Change the case kind if this is a quality defect, or raise the recall from the recall page.",
  ),
  pv_recipient_incomplete: e(
    "The submission does not say fully who receives it.",
    "For an authority choose which one; for a marketing authorisation holder give its name and the agreed days.",
  ),
  pv_reopen_needs_follow_up: e(
    "A reported case is reopened only by significant new information that no submission has carried yet.",
    "Record a significant follow-up first.",
  ),
  pv_submission_cancelled: e(
    "This submission was cancelled, so it is not exported.",
    "Export the submission that replaced it.",
  ),
  pv_submission_duplicate: e(
    "A submission to this recipient for this report is already planned.",
    "Use the existing submission.",
  ),
  pv_submission_locked: e(
    "A submission already made is not changed, except to record the recipient's acknowledgement.",
    "Record the acknowledgement, or plan a new submission for new information.",
  ),
  pv_submissions_outstanding: e(
    "The case is marked submitted only once every planned submission is submitted or cancelled.",
    "Submit or cancel the remaining submissions first.",
  ),
  pv_submitted_on_required: e(
    "A submission is recorded with the day it was sent, no earlier than its clock started and no later than today.",
    "Enter the day it was sent.",
  ),
  // ── end pharmacovigilance ──
  // ── Team chat (ADR-0566) ──
  chat_channel_name_taken: e(
    "A channel by that name already exists in this workspace.",
    "Choose another name, or join the existing channel.",
  ),
  chat_channel_not_found: e(
    "That conversation does not exist, or it is private and you are not in it.",
    "Ask someone in the conversation to add you.",
  ),
  chat_channel_not_invitable: e(
    "People are added to a public or private channel; a direct conversation's people are fixed.",
    "Start a new direct conversation with the people you want, or create a private channel.",
  ),
  chat_channel_not_renameable: e(
    "Only a public or private channel has a name and a topic.",
    "Nothing to change here.",
  ),
  chat_member_required: e(
    "You are not in this channel, so you cannot add people to it.",
    "Join the channel first.",
  ),
  chat_mention_cannot_read: e(
    "A person you mentioned may not read this record, so they may not read its discussion.",
    "Remove the mention, or ask an administrator to give them access to the record.",
  ),
  chat_mention_not_member: e(
    "A person you mentioned is not in this conversation and would not be able to read the message.",
    "Add them to the conversation first, or remove the mention.",
  ),
  chat_mention_unknown: e(
    "A person you mentioned is not an active person in this workspace.",
    "Remove the mention.",
  ),
  chat_message_deleted: e(
    "That message was deleted and cannot be changed.",
    "Post a new message instead.",
  ),
  chat_message_not_found: e(
    "That message does not exist, or you can no longer see its conversation.",
    "Reload the conversation.",
  ),
  chat_not_author: e(
    "Only the person who wrote a message may change or delete it.",
    "Reply to it instead.",
  ),
  chat_owner_required: e(
    "Only the channel's owner may change its name or topic.",
    "Ask the channel's owner.",
  ),
  chat_person_required: e(
    "Chat is for people: this sign-in names no person (an API key, a service account or an agent).",
    "Sign in with your own account.",
  ),
  chat_person_unknown: e(
    "A person you named is not an active person in this workspace.",
    "Choose someone from the list.",
  ),
  chat_record_not_found: e("That record does not exist.", "Reload the page."),
  chat_record_not_readable: e(
    "You may not read this record, so you may not read or join its discussion.",
    "Ask an administrator for a role that may read it.",
  ),
  chat_record_not_served: e(
    "This workspace has no such record type, so it has no discussion.",
    "Reload the page.",
  ),
  chat_tenant_required: e("No workspace goes with this sign-in.", "Sign in again."),
  chat_thread_parent_invalid: e(
    "A reply must answer a message at the top of this conversation, not another reply.",
    "Reply in the thread of the original message.",
  ),
  chat_unavailable: e(
    "Chat could not be reached just now.",
    "Wait a moment and try again. If it keeps happening, tell a platform operator.",
  ),
  // ── end team chat ──
  // ── sales CRM (ADR-0565) ──
  crm_unavailable: e(
    "Converting the lead or building the forecast could not be done here.",
    "This server is not ready, does not serve the records it needs, or cannot write them in one go. Wait a moment and try again; if it keeps happening, tell a platform operator.",
  ),
  crm_convert_invalid: e(
    "The conversion was not asked for in a way the server understands.",
    "Choose either an existing customer account or a new one, and either an existing contact or a new one, then convert again.",
  ),
  crm_lead_not_found: e(
    "This lead is not there, or you may not see it.",
    "Reload the lead list and open it again.",
  ),
  crm_lead_not_qualified: e(
    "Only a qualified lead can be converted.",
    "Qualify the lead first, then convert it.",
  ),
  crm_lead_already_converted: e(
    "This lead was converted already.",
    "Open the customer account, contact or opportunity it was converted to, from the lead's record.",
  ),
  crm_account_not_found: e(
    "The customer account you chose is not there, or you may not see it.",
    "Choose another account, or create a new one.",
  ),
  crm_contact_not_found: e(
    "The contact you chose is not there, or you may not see it.",
    "Choose another contact, or create a new one.",
  ),
  crm_contact_other_account: e(
    "The contact you chose belongs to a different customer account.",
    "Choose a contact of the account the lead converts to, or create a new contact.",
  ),
  crm_forecast_invalid: e(
    "The forecast was asked for with a month or owner it cannot read.",
    "Choose the months again (year and month) and try again.",
  ),
  crm_forecast_amount_not_readable: e(
    "Your role may not see opportunity amounts, so the forecast built from them is not shown.",
    ASK_ROLE,
  ),
  // ── report builder (ADR-0578) ──
  report_builder_unavailable: e(
    "The report builder could not answer just now.",
    "Try again in a moment.",
  ),
  report_request_invalid: e(
    "The report could not be read as it was sent.",
    "Reload the page and build the report again.",
  ),
  report_definition_invalid: e(
    "The report is not complete: it needs a column or a total, and nothing listed twice.",
    "Add a column or a total, and remove anything repeated.",
  ),
  report_entity_unknown: e(
    "This system has no list of the records the report is over.",
    "Choose another kind of record.",
  ),
  report_entity_not_listable: e(
    "Your role may not list the records this report is over, so it does not run for you.",
    ASK_ROLE,
  ),
  report_field_unknown: e(
    "The report names a field these records do not have — it may have been removed.",
    "Remove that field from the report and save it again.",
  ),
  report_field_not_reportable: e(
    "The report uses a field in a way its kind does not allow (for example, totalling text).",
    "Choose a number field for a total, a date for a date group, or remove that field.",
  ),
  report_filter_not_served: e(
    "These records cannot be filtered by that field or in that way.",
    "Choose another field or condition to filter by.",
  ),
  report_field_not_readable: e(
    "The report filters, groups or sorts by a field your role may not read.",
    "Remove that filter, group or sort, or ask an administrator for a role that may read it.",
  ),
  report_money_currency_unknown: e(
    "An amount cannot be totalled here without mixing currencies, because these records carry no currency.",
    "Total the amount on the document that carries the currency instead.",
  ),
  report_sort_key_unknown: e(
    "The report is sorted by something it does not show.",
    "Sort by one of the report's own columns, groups or totals.",
  ),
  report_not_found: e(
    "That saved report is not there, or it is not shared with you.",
    "Ask its owner to share it with you.",
  ),
  report_not_owner: e(
    "Only the person who saved this report can change or delete it.",
    "Save a copy of your own instead.",
  ),
  report_not_runnable: e(
    "This built-in report is declared in a way the report builder does not compute, so it is listed and not run.",
    "Ask whoever maintains this system's design to change the report, or build one like it in the report builder.",
  ),
  report_version_conflict: e(
    "Someone changed this report after you opened it.",
    "Reload the report, then make your change again.",
  ),
  report_catalog_full: e(
    "Your company keeps as many saved reports as it may.",
    "Delete a report nobody uses, then save again.",
  ),
  report_sharing_invalid: e(
    "The report's sharing is not complete: choose at least one role, and only roles this system has.",
    "Choose the roles again, or share it another way.",
  ),
  report_person_required: e(
    "Only a signed-in person can keep a saved report.",
    "Sign in as yourself and save it again.",
  ),
  // ── scheduled reports (ADR-0582) ──
  report_schedule_not_found: e("This report has no schedule.", "Set a schedule first."),
  report_schedule_version_conflict: e(
    "Someone changed this report's schedule after you opened it.",
    "Reload the page, then make your change again.",
  ),
  report_schedule_recipient_ineligible: e(
    "A person you chose cannot receive this report: they are not active here, or the report's sharing does not let them see it.",
    "Remove them, or share the report with them first.",
  ),
  report_run_already_running: e(
    "This report is already running.",
    "Wait a moment, then look at its run history.",
  ),
  report_delivery_not_found: e(
    "There is no such scheduled result for you. It may have expired or the report was deleted.",
    "Open the report and run it yourself.",
  ),
  report_delivery_access_narrowed: e(
    "Your access has narrowed since this result was produced, so it shows something you may no longer read.",
    "Run the report yourself to see what you may read now.",
  ),
  report_audit_unavailable: e(
    "The change could not be recorded in the audit trail, so it was not made.",
    "Try again in a moment. If it keeps happening, tell your administrator.",
  ),
  // ── recruiting (ADR-0564) ──
  careers_application_too_large: e(
    "The application is larger than the careers page accepts.",
    "Send a shorter CV (2 MB at most) or leave the file out and paste the text instead.",
  ),
  careers_cv_upload_unavailable: e(
    "This careers page cannot take a CV file.",
    "Leave the file out and paste your CV's text into the form instead.",
  ),
  careers_not_found: e(
    "There is no published careers page or open job at this address.",
    "Check the link with the company that shared it.",
  ),
  careers_unavailable: e("The application could not be taken just now.", RETRY),
  careers_withdrawal_unavailable: e(
    "This server cannot check consent-withdrawal links, so the withdrawal was not taken.",
    "Write to the company and ask them to withdraw your consent and remove your details.",
  ),
  recruiting_application_fixed: e(
    "An application stays with the opening and the candidate it was made for.",
    "Create a new application for the other opening instead, for example from the talent pool.",
  ),
  recruiting_candidate_anonymised: e(
    "This candidate was anonymised — their consent ran out or they withdrew it — so nothing more is recorded about them.",
    "Ask the person to apply again if they are still interested.",
  ),
  recruiting_candidate_unknown: e(
    "The application names a candidate that does not exist.",
    FIX_INPUT,
  ),
  recruiting_duplicate_application: e(
    "This candidate already has an application for this opening.",
    "Open the existing application instead.",
  ),
  recruiting_hire_needs_offer: e(
    "Only an application at the offer stage can be hired.",
    "Make the offer first, then hire.",
  ),
  recruiting_opening_not_open: e(
    "This opening is not taking applications.",
    "Publish or resume the opening, or choose an open one.",
  ),
  recruiting_opening_unknown: e("The application names an opening that does not exist.", FIX_INPUT),
  recruiting_override_not_possible: e(
    "An application at this stage cannot be moved by a screening override.",
    "Move it with the stage buttons instead.",
  ),
  recruiting_pool_consent_required: e(
    "This candidate did not agree to be kept in the talent pool.",
    "Ask the candidate for their consent and record it on their profile first.",
  ),
  recruiting_refused: e("The recruiting change was refused and nothing was recorded.", RETRY),
  recruiting_interview_link_invalid: e(
    "The interview's meeting link is not one an applicant can be sent.",
    "Enter the full https:// link of the video call, with no spaces and no user name or password in it.",
  ),
  recruiting_interview_place_mismatch: e(
    "The interview's place does not match how it happens: an address is for an in-person interview, a link for a video call, and a phone call has neither.",
    "Clear the field the interview's mode does not use, or change the mode, and save again.",
  ),
  recruiting_screening_rules_invalid: e(
    "The opening's screening questions are not valid.",
    "Check each question has a key, a kind and, for a choice, its options, then save again.",
  ),
  recruiting_unavailable: e("This deployment does not serve this part of recruiting.", DEPLOYMENT),
  // ── end recruiting ──
  // ── record search (ADR-0642) ──
  search_query_too_short: e(
    "The search term is too short to search with.",
    "Type at least two characters and search again.",
  ),
  search_query_too_long: e(
    "The search term is longer than a search takes.",
    "Shorten it to at most 100 characters and search again.",
  ),
  search_request_invalid: e("The search was not asked in a form the server takes.", FIX_INPUT),
  search_entity_unknown: e(
    "The search named a kind of record this workspace does not have.",
    "Search again without naming it, or reload the page to see the current list.",
  ),
  search_cursor_stale: e(
    "The list of records to search changed since this search began, or the term did.",
    "Search again from the start.",
  ),
  search_rate_limited: e(
    "You have started more searches than are allowed in a short time, or too many at once.",
    "Wait the number of seconds the message gives, then search again.",
  ),
  search_unavailable: e("Search could not answer just now.", RETRY),
  // ── end record search ──
};
