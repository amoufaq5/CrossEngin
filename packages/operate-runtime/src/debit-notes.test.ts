import { describe, expect, it } from "vitest";

import { DEBIT_NOTE_REFUSALS, debitNoteReferenceGuard } from "./debit-notes.js";
import { InMemoryEntityStore } from "./store.js";
import type { WriteGuardInput } from "./write-guards.js";

const T = "3f2a1b4c-5d6e-4f70-8192-a3b4c5d6e7f8";

async function storeWith(...records: Record<string, unknown>[]): Promise<InMemoryEntityStore> {
  const store = new InMemoryEntityStore();
  for (const r of records) await store.create(T, "Invoice", r);
  return store;
}

const ORIGINAL = {
  id: "inv-1",
  document_type: "invoice",
  state: "sent",
  account_id: "acct-1",
  currency: "SAR",
};

function create(store: InMemoryEntityStore, after: Record<string, unknown>): WriteGuardInput {
  return {
    operation: "create",
    entity: "Invoice",
    tenantId: T,
    id: null,
    before: null,
    after,
    store,
  };
}

describe("debitNoteReferenceGuard", () => {
  const guard = debitNoteReferenceGuard();

  it("admits a debit note naming an issued invoice of the same customer and currency", async () => {
    const store = await storeWith(ORIGINAL);
    const r = await guard(
      create(store, {
        document_type: "debit_note",
        debit_note_of: "inv-1",
        account_id: "acct-1",
        currency: "SAR",
      }),
    );
    expect(r).toBeNull();
  });

  it("refuses a debit note naming nothing", async () => {
    const store = await storeWith(ORIGINAL);
    const r = await guard(
      create(store, { document_type: "debit_note", account_id: "acct-1", currency: "SAR" }),
    );
    expect(r?.error).toBe("debit_note_reference_required");
    expect(r?.status).toBe(422);
  });

  it("refuses the reference on a document that is not a debit note", async () => {
    const store = await storeWith(ORIGINAL);
    const r = await guard(create(store, { document_type: "invoice", debit_note_of: "inv-1" }));
    expect(r?.error).toBe("debit_note_reference_unexpected");
  });

  it("refuses an original that does not exist, is not an invoice, is a draft, or is another customer's", async () => {
    const store = await storeWith(
      ORIGINAL,
      {
        id: "cn-1",
        document_type: "credit_note",
        state: "sent",
        account_id: "acct-1",
        currency: "SAR",
      },
      {
        id: "draft-1",
        document_type: "invoice",
        state: "draft",
        account_id: "acct-1",
        currency: "SAR",
      },
      {
        id: "void-1",
        document_type: "invoice",
        state: "void",
        account_id: "acct-1",
        currency: "SAR",
      },
    );
    for (const [ref, extra] of [
      ["nope", {}],
      ["cn-1", {}],
      ["draft-1", {}],
      ["void-1", {}],
      ["inv-1", { account_id: "acct-2" }],
      ["inv-1", { currency: "AED" }],
    ] as const) {
      const r = await guard(
        create(store, {
          document_type: "debit_note",
          debit_note_of: ref,
          account_id: "acct-1",
          currency: "SAR",
          ...extra,
        }),
      );
      expect(r?.error, `${ref} ${JSON.stringify(extra)}`).toBe("debit_note_reference_invalid");
    }
  });

  it("refuses a debit note adjusting itself", async () => {
    const store = await storeWith(ORIGINAL);
    const r = await guard({
      operation: "update",
      entity: "Invoice",
      tenantId: T,
      id: "dn-1",
      before: { id: "dn-1", document_type: "invoice" },
      after: {
        id: "dn-1",
        document_type: "debit_note",
        debit_note_of: "dn-1",
        account_id: "acct-1",
        currency: "SAR",
      },
      store,
    });
    expect(r?.error).toBe("debit_note_reference_invalid");
  });

  it("leaves an update that changes neither the type, the reference nor the shared fields alone", async () => {
    // The original has since moved on (voided, say): a stored debit note's notes are still editable.
    const store = await storeWith({ ...ORIGINAL, state: "void" });
    const before = {
      id: "dn-1",
      document_type: "debit_note",
      debit_note_of: "inv-1",
      account_id: "acct-1",
      currency: "SAR",
      notes: "a",
    };
    const r = await guard({
      operation: "update",
      entity: "Invoice",
      tenantId: T,
      id: "dn-1",
      before,
      after: { ...before, notes: "b" },
      store,
    });
    expect(r).toBeNull();
  });

  it("ignores other entities, transitions and deletes", async () => {
    const store = await storeWith(ORIGINAL);
    expect(
      await guard({ ...create(store, { document_type: "debit_note" }), entity: "Bill" }),
    ).toBeNull();
    expect(
      await guard({ ...create(store, { document_type: "debit_note" }), operation: "transition" }),
    ).toBeNull();
  });

  it("names its refusals", () => {
    expect([...DEBIT_NOTE_REFUSALS]).toEqual([
      "debit_note_reference_required",
      "debit_note_reference_unexpected",
      "debit_note_reference_invalid",
    ]);
  });
});

describe("debitNoteReferenceGuard under a concurrent void (ADR-0563)", () => {
  it("waits for a void of the original in flight and then refuses the debit note", async () => {
    const guard = debitNoteReferenceGuard();
    const store = await storeWith(ORIGINAL);
    let open!: () => void;
    const release = new Promise<void>((r) => (open = r));
    let lockTaken!: () => void;
    const locked = new Promise<void>((r) => (lockTaken = r));
    const voiding = store.withTransaction(T, async (tx) => {
      await tx.getLocked(T, "Invoice", "inv-1", "exclusive");
      lockTaken();
      await release;
      await tx.update(T, "Invoice", "inv-1", { state: "void" });
    });
    await locked;
    const noting = store.withTransaction(T, async (tx) =>
      guard(
        create(tx as InMemoryEntityStore, {
          document_type: "debit_note",
          debit_note_of: "inv-1",
          account_id: ORIGINAL.account_id,
          currency: ORIGINAL.currency,
        }),
      ),
    );
    open();
    await voiding;
    expect((await noting)?.error).toBe("debit_note_reference_invalid");
  });
});
