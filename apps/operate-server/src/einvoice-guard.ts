import type { PgConnection } from "@crossengin/kernel-pg";
import type { WriteGuard, WriteGuardBlock } from "@crossengin/operate-runtime";

import { statusAdmitsSending, UAE_DEBIT_NOTE_REMEDY } from "./einvoice-model.js";
import type { PostgresEinvoiceStore } from "./einvoice-store.js";

/**
 * What e-invoicing changes about the ERP's own invoice lifecycle (ADR-0530, ADR-0531), as one write
 * guard over `Invoice` and `InvoiceLine`. A tenant with no active e-invoicing unit is untouched — the
 * guard reads one row and allows — so turning `--einvoicing` on changes nothing until a tenant onboards.
 *
 * For a tenant that has onboarded:
 *
 * - **An invoice is sent only once its e-invoice lets it be.** Entering `sent` needs a live document:
 *   for a Saudi standard invoice a *cleared* one, because ZATCA's clearance model is that the invoice
 *   is not an invoice until ZATCA has cleared it; for a simplified or UAE invoice any document not
 *   rejected, because those are issued and then reported or transmitted. The `send` transition is also
 *   what posts the receivable to the ledger, so this is the ordering of the GL posting too: nothing is
 *   posted for a document the authority has refused.
 * - **An e-invoiced document is frozen.** Once a live document exists, the invoice and its lines may
 *   not be edited or deleted — the document states their figures, signed — and the invoice may not be
 *   voided: an issued tax invoice is corrected by a credit note (ZATCA and the UAE's rules alike), so
 *   the refusal names that remedy. Transitions other than void (`mark_paid`, `mark_overdue`) still move.
 *
 * Reads go through the write's own transaction when there is one (`currentTx`), which carries the
 * tenant's context already and must be the connection used (ADR-0422).
 */
function uaeDebitNoteRefused(invoiceId: string | null): WriteGuardBlock {
  return {
    status: 422,
    error: "einvoice_debit_note_unsupported",
    detail: `a debit note cannot be e-invoiced in the UAE: ${UAE_DEBIT_NOTE_REMEDY}`,
    facts: invoiceId === null ? {} : { invoiceId },
  };
}

export function einvoiceGuard(
  store: Pick<PostgresEinvoiceStore, "guardFacts">,
  currentTx: () => PgConnection | undefined,
  opts: {
    readonly stateField?: string;
    readonly invoiceEntity?: string;
    readonly lineEntity?: string;
  } = {},
): WriteGuard {
  const stateField = opts.stateField ?? "state";
  const invoiceEntity = opts.invoiceEntity ?? "Invoice";
  const lineEntity = opts.lineEntity ?? "InvoiceLine";

  const frozen = (invoiceId: string): WriteGuardBlock => ({
    status: 409,
    error: "einvoice_document_frozen",
    detail:
      `invoice ${invoiceId} has been e-invoiced, and the e-invoice states its figures as they were signed; ` +
      "correct it with a credit note instead of editing it",
    facts: { invoiceId },
  });

  return async (input) => {
    if (input.entity === lineEntity) {
      const parents = new Set<string>();
      for (const r of [input.before, input.after]) {
        const p = r?.["invoice_id"];
        if (typeof p === "string" && p.length > 0) parents.add(p);
      }
      for (const parent of parents) {
        const facts = await store.guardFacts(input.tenantId, parent, currentTx());
        if (facts.live !== null) return frozen(parent);
      }
      return null;
    }
    if (input.entity !== invoiceEntity) return null;
    // ADR-0550. PINT AE 1.0.4 has no debit note: its invoice type codes are 380 and 480 and its credit
    // note type codes 381 and 81 (ibr-cl-01). A UAE debit note would be a draft that can never be issued
    // and so never sent, so it is refused when it is written, before a number or a GL entry depends on it.
    if (
      input.after["document_type"] === "debit_note" &&
      input.before?.["document_type"] !== "debit_note"
    ) {
      const facts = await store.guardFacts(input.tenantId, null, currentTx());
      if (facts.activeJurisdiction === "AE") return uaeDebitNoteRefused(input.id);
    }
    if (input.id === null) return null;
    const before = input.before?.[stateField];
    const after = input.after[stateField];
    const entersSent = after === "sent" && before !== "sent";
    const entersVoid = after === "void" && before !== "void";
    const edits = input.operation === "update" || input.operation === "delete";
    if (!entersSent && !entersVoid && !edits) return null;
    const facts = await store.guardFacts(input.tenantId, input.id, currentTx());
    if (entersVoid && facts.live !== null) {
      return {
        status: 409,
        error: "einvoice_void_refused",
        detail:
          facts.live.documentKind === "eta"
            ? "an e-invoiced Egyptian invoice is voided by cancelling its e-document at ETA first: " +
              `POST /v1/einvoicing/invoices/${input.id}/cancel (inside ETA's cancellation window), or issue a credit note`
            : "an e-invoiced invoice cannot be voided: the tax authority already holds it. Issue a credit note " +
              "(an invoice with document_type credit_note naming it in credit_note_of) and e-invoice that",
        facts: { invoiceId: input.id, documentId: facts.live.documentId },
      };
    }
    if (edits && facts.live !== null && !entersSent) return frozen(input.id);
    if (entersSent && facts.activeUnit) {
      if (facts.live === null) {
        return {
          status: 409,
          error: "einvoice_issue_required",
          detail: `issue the e-invoice first: POST /v1/einvoicing/invoices/${input.id}/issue, which sends the invoice once the e-invoice allows it`,
          facts: { invoiceId: input.id },
        };
      }
      if (!statusAdmitsSending(facts.live.documentKind, facts.live.status)) {
        return {
          status: 409,
          error: "einvoice_clearance_pending",
          detail:
            (facts.live.documentKind === "eta"
              ? "an Egyptian invoice is sent only once ETA has validated its e-document, and this one is not valid yet; "
              : "a Saudi standard tax invoice is sent only once ZATCA has cleared it, and this one is not cleared yet; ") +
            `ask POST /v1/einvoicing/invoices/${input.id}/issue again to retry`,
          facts: {
            invoiceId: input.id,
            documentId: facts.live.documentId,
            status: facts.live.status,
          },
        };
      }
    }
    return null;
  };
}
