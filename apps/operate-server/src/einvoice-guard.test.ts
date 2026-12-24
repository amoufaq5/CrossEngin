import { describe, expect, it } from "vitest";

import type { EntityStore, WriteGuardInput } from "@crossengin/operate-runtime";

import { einvoiceGuard } from "./einvoice-guard.js";
import type {
  EinvoiceDocumentKind,
  EinvoiceDocumentStatus,
  EinvoiceJurisdiction,
} from "./einvoice-model.js";
import type { EinvoiceGuardFacts } from "./einvoice-store.js";

const T = "11111111-1111-4111-8111-111111111111";

function facts(
  activeUnit: boolean,
  live: { kind: EinvoiceDocumentKind; status: EinvoiceDocumentStatus } | null,
  activeJurisdiction: EinvoiceJurisdiction | null = activeUnit ? "SA" : null,
) {
  const calls: (string | null)[] = [];
  return {
    calls,
    store: {
      guardFacts: async (_t: string, sourceId: string | null): Promise<EinvoiceGuardFacts> => {
        calls.push(sourceId);
        return {
          activeUnit,
          activeJurisdiction,
          live:
            live === null
              ? null
              : { documentId: "edoc_x", documentKind: live.kind, status: live.status },
        };
      },
    },
  };
}

function input(over: Partial<WriteGuardInput>): WriteGuardInput {
  return {
    operation: "transition",
    entity: "Invoice",
    tenantId: T,
    id: "inv1",
    before: { state: "draft" },
    after: { state: "sent" },
    store: {} as EntityStore,
    ...over,
  };
}

describe("einvoiceGuard (ADR-0530)", () => {
  it("leaves a tenant with no active unit alone", async () => {
    const f = facts(false, null);
    expect(await einvoiceGuard(f.store, () => undefined)(input({}))).toBeNull();
  });

  it("refuses sending with no e-invoice once the tenant has a unit", async () => {
    const f = facts(true, null);
    expect(await einvoiceGuard(f.store, () => undefined)(input({}))).toMatchObject({
      status: 409,
      error: "einvoice_issue_required",
    });
  });

  it("refuses sending a standard invoice until it is cleared", async () => {
    const f = facts(true, { kind: "zatca_standard", status: "pending" });
    expect(await einvoiceGuard(f.store, () => undefined)(input({}))).toMatchObject({
      error: "einvoice_clearance_pending",
    });
    const g = facts(true, { kind: "zatca_standard", status: "cleared" });
    expect(await einvoiceGuard(g.store, () => undefined)(input({}))).toBeNull();
  });

  it("lets a simplified or UAE invoice be sent while its document is still pending", async () => {
    for (const kind of ["zatca_simplified", "pint_ae"] as const) {
      const f = facts(true, { kind, status: "pending" });
      expect(await einvoiceGuard(f.store, () => undefined)(input({}))).toBeNull();
    }
  });

  it("refuses voiding an e-invoiced invoice and names the credit note remedy", async () => {
    const f = facts(true, { kind: "zatca_simplified", status: "reported" });
    const r = await einvoiceGuard(
      f.store,
      () => undefined,
    )(input({ before: { state: "sent" }, after: { state: "void" } }));
    expect(r).toMatchObject({ error: "einvoice_void_refused" });
    expect(r?.detail).toContain("credit note");
  });

  it("freezes an e-invoiced invoice and its lines against edits, and lets a payment mark it paid", async () => {
    const f = facts(true, { kind: "zatca_standard", status: "cleared" });
    const guard = einvoiceGuard(f.store, () => undefined);
    expect(
      await guard(
        input({
          operation: "update",
          before: { state: "draft" },
          after: { state: "draft", notes: "x" },
        }),
      ),
    ).toMatchObject({ error: "einvoice_document_frozen" });
    expect(
      await guard(
        input({ operation: "delete", before: { state: "draft" }, after: { state: "draft" } }),
      ),
    ).toMatchObject({ error: "einvoice_document_frozen" });
    expect(
      await guard(
        input({
          entity: "InvoiceLine",
          id: "l1",
          operation: "create",
          before: null,
          after: { invoice_id: "inv1" },
        }),
      ),
    ).toMatchObject({ error: "einvoice_document_frozen" });
    expect(await guard(input({ before: { state: "sent" }, after: { state: "paid" } }))).toBeNull();
  });

  it("reads nothing for a write that cannot be affected", async () => {
    const f = facts(true, null);
    const guard = einvoiceGuard(f.store, () => undefined);
    expect(await guard(input({ entity: "Account", id: "a1", operation: "update" }))).toBeNull();
    expect(
      await guard(input({ before: { state: "sent" }, after: { state: "overdue" } })),
    ).toBeNull();
    expect(f.calls).toEqual([]);
  });

  it("refuses a UAE debit note when it is written, naming the invoice remedy (ADR-0550)", async () => {
    const ae = facts(true, null, "AE");
    const guard = einvoiceGuard(ae.store, () => undefined);
    const create = input({
      operation: "create",
      id: null,
      before: null,
      after: { state: "draft", document_type: "debit_note", debit_note_of: "inv0" },
    });
    const r = await guard(create);
    expect(r).toMatchObject({ status: 422, error: "einvoice_debit_note_unsupported" });
    expect(r?.detail).toContain("ibr-cl-01");
    expect(r?.detail).toContain("document_type invoice");
    // ADR-0556: the remedy names the field the original goes in, not the notes.
    expect(r?.detail).toContain("preceding_invoice_id");
    expect(r?.detail).not.toContain("in its notes");
    // Turning an existing draft into a debit note is the same write.
    expect(
      await guard(
        input({
          operation: "update",
          before: { state: "draft", document_type: "invoice" },
          after: { state: "draft", document_type: "debit_note" },
        }),
      ),
    ).toMatchObject({ error: "einvoice_debit_note_unsupported" });
    // An invoice and a credit note are untouched.
    expect(
      await guard(
        input({
          operation: "create",
          id: null,
          before: null,
          after: { state: "draft", document_type: "credit_note" },
        }),
      ),
    ).toBeNull();
  });

  it("lets a Saudi debit note and one on a tenant with no unit be written (ADR-0550)", async () => {
    const write = input({
      operation: "create",
      id: null,
      before: null,
      after: { state: "draft", document_type: "debit_note" },
    });
    expect(await einvoiceGuard(facts(true, null, "SA").store, () => undefined)(write)).toBeNull();
    expect(await einvoiceGuard(facts(true, null, "EG").store, () => undefined)(write)).toBeNull();
    expect(await einvoiceGuard(facts(false, null).store, () => undefined)(write)).toBeNull();
  });
});
