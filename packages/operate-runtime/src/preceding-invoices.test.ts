import { describe, expect, it } from "vitest";

import { PRECEDING_INVOICE_REFUSALS, precedingInvoiceGuard } from "./preceding-invoices.js";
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
  currency: "AED",
};
const FOLLOWER = {
  document_type: "invoice",
  preceding_invoice_id: "inv-1",
  account_id: "acct-1",
  currency: "AED",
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

describe("precedingInvoiceGuard", () => {
  const guard = precedingInvoiceGuard();

  it("admits an invoice following an issued invoice of the same customer and currency", async () => {
    const store = await storeWith(ORIGINAL);
    expect(await guard(create(store, FOLLOWER))).toBeNull();
    for (const state of ["paid", "overdue"]) {
      const s = await storeWith({ ...ORIGINAL, state });
      expect(await guard(create(s, FOLLOWER)), state).toBeNull();
    }
  });

  it("admits an invoice naming no preceding invoice, whatever else it holds", async () => {
    const store = await storeWith();
    expect(
      await guard(
        create(store, { document_type: "invoice", account_id: "acct-1", currency: "AED" }),
      ),
    ).toBeNull();
    expect(
      await guard(create(store, { document_type: "credit_note", preceding_invoice_id: "" })),
    ).toBeNull();
  });

  it("refuses the field on a credit note or a debit note", async () => {
    const store = await storeWith(ORIGINAL);
    for (const type of ["credit_note", "debit_note"]) {
      const r = await guard(create(store, { ...FOLLOWER, document_type: type }));
      expect(r?.error, type).toBe("preceding_invoice_unexpected");
      expect(r?.status).toBe(422);
    }
  });

  it("refuses an invoice following itself", async () => {
    const store = await storeWith(ORIGINAL, {
      id: "inv-2",
      ...FOLLOWER,
      preceding_invoice_id: null,
      state: "draft",
    });
    const r = await guard({
      operation: "update",
      entity: "Invoice",
      tenantId: T,
      id: "inv-2",
      before: { id: "inv-2", ...FOLLOWER, preceding_invoice_id: null },
      after: { id: "inv-2", ...FOLLOWER, preceding_invoice_id: "inv-2" },
      store,
    });
    expect(r?.error).toBe("preceding_invoice_self");
  });

  it("names each way the preceding invoice can be wrong", async () => {
    const store = await storeWith(
      ORIGINAL,
      {
        id: "cn-1",
        document_type: "credit_note",
        state: "sent",
        account_id: "acct-1",
        currency: "AED",
      },
      {
        id: "dn-1",
        document_type: "debit_note",
        state: "sent",
        account_id: "acct-1",
        currency: "AED",
      },
      {
        id: "draft-1",
        document_type: "invoice",
        state: "draft",
        account_id: "acct-1",
        currency: "AED",
      },
      {
        id: "void-1",
        document_type: "invoice",
        state: "void",
        account_id: "acct-1",
        currency: "AED",
      },
    );
    for (const [ref, extra, expected] of [
      ["nope", {}, "preceding_invoice_unknown"],
      ["cn-1", {}, "preceding_invoice_not_an_invoice"],
      ["dn-1", {}, "preceding_invoice_not_an_invoice"],
      ["draft-1", {}, "preceding_invoice_not_issued"],
      ["void-1", {}, "preceding_invoice_not_issued"],
      ["inv-1", { account_id: "acct-2" }, "preceding_invoice_customer_differs"],
      ["inv-1", { currency: "USD" }, "preceding_invoice_currency_differs"],
    ] as const) {
      const r = await guard(create(store, { ...FOLLOWER, preceding_invoice_id: ref, ...extra }));
      expect(r?.error, `${ref} ${JSON.stringify(extra)}`).toBe(expected);
      expect(r?.facts?.["field"]).toBe("preceding_invoice_id");
    }
  });

  it("leaves an update alone when neither the reference, the type, the customer nor the currency changes", async () => {
    // The preceding invoice has since been voided: the follower's notes stay editable.
    const store = await storeWith({ ...ORIGINAL, state: "void" });
    const before = { id: "inv-9", ...FOLLOWER, notes: "a" };
    expect(
      await guard({
        operation: "update",
        entity: "Invoice",
        tenantId: T,
        id: "inv-9",
        before,
        after: { ...before, notes: "b" },
        store,
      }),
    ).toBeNull();
  });

  it("checks again when an update moves the customer under a stored reference", async () => {
    const store = await storeWith(ORIGINAL);
    const before = { id: "inv-9", ...FOLLOWER };
    const r = await guard({
      operation: "update",
      entity: "Invoice",
      tenantId: T,
      id: "inv-9",
      before,
      after: { ...before, account_id: "acct-2" },
      store,
    });
    expect(r?.error).toBe("preceding_invoice_customer_differs");
  });

  it("ignores other entities, transitions and deletes", async () => {
    const store = await storeWith();
    expect(await guard({ ...create(store, FOLLOWER), entity: "Bill" })).toBeNull();
    expect(await guard({ ...create(store, FOLLOWER), operation: "transition" })).toBeNull();
    expect(await guard({ ...create(store, FOLLOWER), operation: "delete" })).toBeNull();
  });

  it("names its refusals", () => {
    expect([...PRECEDING_INVOICE_REFUSALS]).toEqual([
      "preceding_invoice_unexpected",
      "preceding_invoice_self",
      "preceding_invoice_unknown",
      "preceding_invoice_not_an_invoice",
      "preceding_invoice_not_issued",
      "preceding_invoice_customer_differs",
      "preceding_invoice_currency_differs",
    ]);
  });
});

/**
 * ADR-0563: the check reads the original under a `share` lock, so a void of it in flight — which
 * holds the invoice `exclusive` from before it reads the state until it commits, as every transition
 * does — is decided before the further charge rather than beside it.
 *
 * The memory store has no MVCC, so "the void has not committed yet" is modelled the only way it can
 * be: the void's transaction takes its lock and has not written. Unlocked, the guard reads `sent`
 * there and admits; locked, it waits for the void to write and commit, then reads `void` and refuses.
 */
describe("precedingInvoiceGuard under a concurrent void (ADR-0563)", () => {
  const guard = precedingInvoiceGuard();

  function gate(): { readonly open: () => void; readonly opened: Promise<void> } {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    return { open, opened };
  }

  it("waits for a void in flight and then refuses the further charge", async () => {
    const store = await storeWith(ORIGINAL);
    const release = gate();
    const locked = gate();
    const voiding = store.withTransaction(T, async (tx) => {
      await tx.getLocked(T, "Invoice", "inv-1", "exclusive");
      locked.open();
      await release.opened;
      await tx.update(T, "Invoice", "inv-1", { state: "void" });
    });
    await locked.opened;
    let settled = false;
    const charging = store.withTransaction(T, async (tx) => {
      const r = await guard(create(tx as InMemoryEntityStore, FOLLOWER));
      settled = true;
      return r;
    });
    // The guard is waiting on the void's lock: it has not decided anything yet.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    release.open();
    await voiding;
    const r = await charging;
    expect(r?.error).toBe("preceding_invoice_not_issued");
    expect(r?.facts).toMatchObject({ namedState: "void" });
  });

  it("holds the original until its own transaction ends, so a void started after it waits", async () => {
    const store = await storeWith(ORIGINAL);
    const checked = gate();
    const finish = gate();
    const charging = store.withTransaction(T, async (tx) => {
      const r = await guard(create(tx as InMemoryEntityStore, FOLLOWER));
      checked.open();
      await finish.opened;
      return r;
    });
    await checked.opened;
    let voidLocked = false;
    const voiding = store.withTransaction(T, async (tx) => {
      await tx.getLocked(T, "Invoice", "inv-1", "exclusive");
      voidLocked = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(voidLocked).toBe(false);
    finish.open();
    expect(await charging).toBeNull();
    await voiding;
    expect(voidLocked).toBe(true);
  });

  it("does not serialise two further charges on one invoice", async () => {
    const store = await storeWith(ORIGINAL);
    const both = gate();
    let inside = 0;
    const one = (): Promise<unknown> =>
      store.withTransaction(T, async (tx) => {
        const r = await guard(create(tx as InMemoryEntityStore, FOLLOWER));
        inside += 1;
        if (inside === 2) both.open();
        await both.opened;
        return r;
      });
    const results = await Promise.race([
      Promise.all([one(), one()]),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("the second share waited on the first")), 500),
      ),
    ]);
    expect(results).toEqual([null, null]);
  });
});
