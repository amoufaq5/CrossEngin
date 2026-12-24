import type { WriteGuard, WriteGuardBlock } from "./write-guards.js";

/**
 * The invoice an ordinary invoice follows (ADR-0556): `Invoice.preceding_invoice_id`.
 *
 * A credit note names the invoice it credits (`credit_note_of`) and a debit note the invoice it adjusts
 * (`debit_note_of`, ADR-0539), and each e-invoice carries that reference. An ordinary invoice had no
 * such field, and in the UAE that was the gap: PINT AE 1.0.4 has no debit note (ADR-0550), so a further
 * charge on an issued invoice is written as an invoice — and the only way to say which invoice it adds
 * to was free text in its notes. PINT AE does carry a structured link on an invoice, the preceding
 * invoice reference (IBG-03: number IBT-025 and issue date IBT-026), so this field is what fills it.
 *
 * The field is a fact about the ERP document, not about any one e-invoice format, so it is held here on
 * every write — a deployment with no e-invoicing keeps the same record, and a tenant that onboards a UAE
 * unit later finds its history issuable. Four rules, each because an e-invoice would otherwise state a
 * reference no buyer could read as one:
 *
 * - **Only an ordinary invoice carries it.** A credit or debit note already names its original in its
 *   own field; a second field naming a second invoice would leave the document with two answers to one
 *   question.
 * - **It names another invoice of this workspace** — not itself, not a credit or debit note (PINT AE's
 *   IBG-03 on an invoice names a preceding *invoice*).
 * - **The invoice it names was issued** (`sent`, `paid` or `overdue`): a draft has no number the buyer
 *   holds, and a voided one was withdrawn.
 * - **Same customer, same currency.** The reference is printed to *this* buyer: naming another
 *   customer's invoice would disclose its number and date to the wrong party and mean nothing to them,
 *   and a charge in another currency cannot be read against the invoice it claims to follow.
 *
 * Only a value that is new or changed is checked (or a write that changes the customer or currency
 * beside it), so a stored invoice's other fields stay editable after its predecessor has moved on.
 *
 * The named invoice is read **under a `share` row lock** (ADR-0563), so the check and a concurrent
 * void of that invoice are decided one after the other and a further charge cannot commit beside the
 * void that withdrew what it follows.
 */
export interface PrecedingInvoiceGuardConfig {
  readonly entity?: string;
  readonly typeField?: string;
  readonly invoiceType?: string;
  readonly refField?: string;
  readonly stateField?: string;
  /** States of the named invoice that make it a reference a buyer holds: issued and not voided. */
  readonly issuedStates?: readonly string[];
}

export const PRECEDING_INVOICE_REFUSALS = [
  "preceding_invoice_unexpected",
  "preceding_invoice_self",
  "preceding_invoice_unknown",
  "preceding_invoice_not_an_invoice",
  "preceding_invoice_not_issued",
  "preceding_invoice_customer_differs",
  "preceding_invoice_currency_differs",
] as const;
export type PrecedingInvoiceRefusal = (typeof PRECEDING_INVOICE_REFUSALS)[number];

/** Which field of the invoice must match the named one, and the refusal when it does not. */
const SHARED: readonly {
  readonly field: string;
  readonly error: PrecedingInvoiceRefusal;
  readonly what: string;
}[] = [
  { field: "account_id", error: "preceding_invoice_customer_differs", what: "customer" },
  { field: "currency", error: "preceding_invoice_currency_differs", what: "currency" },
];

export function precedingInvoiceGuard(config: PrecedingInvoiceGuardConfig = {}): WriteGuard {
  const entity = config.entity ?? "Invoice";
  const typeField = config.typeField ?? "document_type";
  const invoiceType = config.invoiceType ?? "invoice";
  const refField = config.refField ?? "preceding_invoice_id";
  const stateField = config.stateField ?? "state";
  const issued = new Set(config.issuedStates ?? ["sent", "paid", "overdue"]);
  const text = (v: unknown): string | null =>
    typeof v === "string" && v.trim() !== "" ? v.trim() : null;
  const refuse = (
    error: PrecedingInvoiceRefusal,
    detail: string,
    facts: Readonly<Record<string, unknown>> = {},
  ): WriteGuardBlock => ({
    status: 422,
    error,
    detail,
    facts: { field: refField, ...facts },
  });
  return async (input) => {
    if (input.entity !== entity) return null;
    if (input.operation !== "create" && input.operation !== "update") return null;
    const ref = text(input.after[refField]);
    if (ref === null) return null;
    const type = text(input.after[typeField]) ?? invoiceType;
    if (
      input.operation === "update" &&
      text(input.before?.[refField]) === ref &&
      (text(input.before?.[typeField]) ?? invoiceType) === type &&
      SHARED.every(({ field }) => input.before?.[field] === input.after[field])
    ) {
      return null;
    }
    if (type !== invoiceType) {
      return refuse(
        "preceding_invoice_unexpected",
        `only an ordinary invoice names the invoice it follows in ${refField}; a ${type} names its original in its own field (credit_note_of or debit_note_of)`,
      );
    }
    if (ref === input.id)
      return refuse("preceding_invoice_self", "an invoice cannot follow itself");
    // `share`, held until the write's transaction ends (ADR-0563). A void is a transition, and a
    // transition holds the invoice `exclusive` (`FOR NO KEY UPDATE`) from before it reads the state
    // until it commits, so the two conflict: whichever takes its lock second reads what the first
    // committed. Read unlocked, the check saw `sent` while a void of the same invoice was in flight,
    // and both committed — a further charge naming a withdrawn invoice. `share` and not `exclusive`,
    // because several further charges on one invoice must still be written side by side, and a
    // second `share` holder does not wait for the first.
    const named = await input.store.getLocked(input.tenantId, entity, ref, "share");
    if (named === null)
      return refuse(
        "preceding_invoice_unknown",
        `${refField} names no ${entity} this workspace holds`,
      );
    const namedType = text(named[typeField]) ?? invoiceType;
    if (namedType !== invoiceType) {
      return refuse(
        "preceding_invoice_not_an_invoice",
        `${refField} must name an ordinary invoice, not a ${namedType}`,
        {
          namedDocumentType: namedType,
        },
      );
    }
    const state = text(named[stateField]);
    if (state === null || !issued.has(state)) {
      return refuse(
        "preceding_invoice_not_issued",
        `the invoice named in ${refField} must have been issued (${[...issued].join(", ")}); it is ${state ?? "in no state"}`,
        { namedState: state },
      );
    }
    for (const { field, error, what } of SHARED) {
      if (named[field] !== undefined && input.after[field] !== named[field]) {
        return refuse(error, `an invoice must have the same ${what} as the invoice it follows`);
      }
    }
    return null;
  };
}
