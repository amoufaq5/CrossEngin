import type { UiEntitySchema } from "./schema";

/**
 * "Add a further charge" on an issued invoice (ADR-0563, ADR-0556 Q5): a link to the invoice create
 * form pre-filled with `preceding_invoice_id`, the customer and the currency, so a further charge on
 * an issued invoice — which in the UAE has to be an invoice, PINT AE having no debit note (ADR-0550)
 * — names what it follows without anyone typing an id.
 *
 * Offered only where the server would accept what it pre-fills, so the form never opens on a value
 * `precedingInvoiceGuard` is bound to refuse:
 *
 * - the entity is `Invoice` and its schema carries a writable `preceding_invoice_id` (a manifest
 *   without the field gets no action, not one whose field the form would drop);
 * - the record is an ordinary invoice — a credit or debit note names its original in its own field,
 *   and the guard refuses this one on it (`preceding_invoice_unexpected`);
 * - it is issued: `sent`, `paid` or `overdue`, the guard's own set (`preceding_invoice_not_issued`
 *   otherwise), mirrored here because the schema does not carry it;
 * - the viewer may create an invoice at all.
 *
 * The customer and currency are pre-filled because the guard holds them to the original's
 * (`preceding_invoice_customer_differs`, `..._currency_differs`); each only when the schema has the
 * field and the record holds a value. Nothing else is copied: lines and amounts are the new charge's.
 */

export const FURTHER_CHARGE_FIELD = "preceding_invoice_id";

/** The states `precedingInvoiceGuard` reads as issued (`issuedStates`' default). */
export const FURTHER_CHARGE_ISSUED_STATES: readonly string[] = ["sent", "paid", "overdue"];

export function furtherChargeHref(
  entity: UiEntitySchema,
  record: Readonly<Record<string, unknown>> | null,
  id: string,
  canCreate: boolean,
): string | null {
  if (record === null || !canCreate || entity.name !== "Invoice") return null;
  const fields = new Map(entity.fields.map((f) => [f.name, f] as const));
  const ref = fields.get(FURTHER_CHARGE_FIELD);
  if (ref === undefined || ref.readOnly === true) return null;
  const type = record["document_type"];
  if (type !== undefined && type !== null && type !== "" && type !== "invoice") return null;
  const stateField = entity.stateField ?? "state";
  const state = record[stateField];
  if (typeof state !== "string" || !FURTHER_CHARGE_ISSUED_STATES.includes(state)) return null;
  const params = new URLSearchParams();
  params.set("new", "1");
  params.set(FURTHER_CHARGE_FIELD, id);
  if (fields.has("document_type")) params.set("document_type", "invoice");
  for (const name of ["account_id", "currency"]) {
    const v = record[name];
    if (fields.has(name) && typeof v === "string" && v !== "") params.set(name, v);
  }
  return `/e/${entity.slug}?${params.toString()}`;
}
