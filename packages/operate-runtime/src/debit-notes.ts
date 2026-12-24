import type { WriteGuard } from "./write-guards.js";

/**
 * A debit note on an invoice (ADR-0539): an additional charge against an invoice already issued.
 *
 * It posts as a sale, because that is what it is — the recognition effect keys on the `sent`
 * transition and treats every document that is not a credit note as one — so the ledger needs nothing
 * new. What it needs is the one fact an invoice does not carry: **which invoice it adjusts**. A Saudi
 * debit note (ZATCA type 383) must state the original's number in its `BillingReference`
 * (BR-KSA-56), and a debit note naming nothing, or naming another debit note, or a draft, or another
 * customer's invoice, is a document no tax authority would read as an adjustment of anything. So the
 * reference is held here, on every write, and not only when an e-invoice is issued: a deployment
 * without e-invoicing keeps the same records, and a tenant that onboards later must not find its
 * history unissuable.
 *
 * Only a value that is new or changed is checked, so a stored row can still be edited in its other
 * fields after its original has moved on (paid, say).
 */
export interface DebitNoteGuardConfig {
  readonly entity?: string;
  readonly typeField?: string;
  readonly debitNoteType?: string;
  readonly invoiceType?: string;
  readonly refField?: string;
  readonly stateField?: string;
  /** States of the original a debit note may adjust: issued and not voided. */
  readonly adjustableStates?: readonly string[];
  /** Fields the debit note must share with the invoice it adjusts. */
  readonly sharedFields?: readonly string[];
}

export const DEBIT_NOTE_REFUSALS = [
  "debit_note_reference_required",
  "debit_note_reference_unexpected",
  "debit_note_reference_invalid",
] as const;
export type DebitNoteRefusal = (typeof DEBIT_NOTE_REFUSALS)[number];

export function debitNoteReferenceGuard(config: DebitNoteGuardConfig = {}): WriteGuard {
  const entity = config.entity ?? "Invoice";
  const typeField = config.typeField ?? "document_type";
  const debitNoteType = config.debitNoteType ?? "debit_note";
  const invoiceType = config.invoiceType ?? "invoice";
  const refField = config.refField ?? "debit_note_of";
  const stateField = config.stateField ?? "state";
  const adjustable = new Set(config.adjustableStates ?? ["sent", "paid", "overdue"]);
  const shared = config.sharedFields ?? ["account_id", "currency"];
  const text = (v: unknown): string | null =>
    typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  return async (input) => {
    if (input.entity !== entity) return null;
    if (input.operation !== "create" && input.operation !== "update") return null;
    const type = text(input.after[typeField]);
    const ref = text(input.after[refField]);
    if (
      input.operation === "update" &&
      text(input.before?.[typeField]) === type &&
      text(input.before?.[refField]) === ref &&
      shared.every((f) => input.before?.[f] === input.after[f])
    ) {
      return null;
    }
    if (type !== debitNoteType) {
      if (ref === null) return null;
      return {
        status: 422,
        error: "debit_note_reference_unexpected",
        detail: `only a ${debitNoteType} names the invoice it adjusts in ${refField}; this document is a ${type ?? "document of no type"}`,
      };
    }
    if (ref === null) {
      return {
        status: 422,
        error: "debit_note_reference_required",
        detail: `a debit note must name the invoice it adjusts in ${refField}`,
      };
    }
    if (ref === input.id) {
      return {
        status: 422,
        error: "debit_note_reference_invalid",
        detail: "a debit note cannot adjust itself",
      };
    }
    // Locked `share` until the write commits, for `precedingInvoiceGuard`'s reason (ADR-0563): the
    // void of the original holds it `exclusive`, so the two are decided in turn and a debit note
    // cannot commit beside the void of the invoice it adjusts.
    const original = await input.store.getLocked(input.tenantId, entity, ref, "share");
    if (original === null) {
      return {
        status: 422,
        error: "debit_note_reference_invalid",
        detail: `${refField} names no ${entity} this workspace holds`,
      };
    }
    if (text(original[typeField]) !== invoiceType) {
      return {
        status: 422,
        error: "debit_note_reference_invalid",
        detail: `${refField} must name an ${invoiceType}, not a ${text(original[typeField]) ?? "document of no type"}`,
      };
    }
    const state = text(original[stateField]);
    if (state === null || !adjustable.has(state)) {
      return {
        status: 422,
        error: "debit_note_reference_invalid",
        detail: `the invoice a debit note adjusts must have been issued (${[...adjustable].join(", ")}); it is ${state ?? "in no state"}`,
      };
    }
    for (const field of shared) {
      if (original[field] !== undefined && input.after[field] !== original[field]) {
        return {
          status: 422,
          error: "debit_note_reference_invalid",
          detail: `a debit note must have the same ${field} as the invoice it adjusts`,
        };
      }
    }
    return null;
  };
}
