import { describe, expect, it } from "vitest";

import { PostingRefused } from "./posting-period.js";
import { InMemoryEntityStore, type EntityRecord } from "./store.js";
import {
  bankCashPlacementEffect,
  bankCashPlacementReversalEffect,
  gatewayPayoutCashEffect,
  paymentSettlementGlPostingEffect,
  postingReversalEffect,
  type WriteEffect,
} from "./write-effects.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const clock = { now: () => new Date("2026-12-28T00:00:00.000Z") };

/** The two accounts and the codes a company keeping a gateway clearing account sets (ADR-0649). */
async function chart(store: InMemoryEntityStore) {
  const cash = await store.create(TENANT, "LedgerAccount", {
    account_code: "1000",
    account_type: "asset",
    status: "active",
    is_postable: true,
  });
  const clearing = await store.create(TENANT, "LedgerAccount", {
    account_code: "1050",
    account_type: "asset",
    status: "active",
    is_postable: true,
  });
  return { cash: String(cash.id), clearing: String(clearing.id) };
}

function effects(codes: { cash?: string; gatewayClearing?: string }) {
  const resolveAccountCodes = async () => codes;
  return {
    settle: paymentSettlementGlPostingEffect({ clock, resolveAccountCodes }),
    payout: gatewayPayoutCashEffect({ clock, resolveAccountCodes }),
    link: bankCashPlacementEffect({ clock, resolveAccountCodes }),
    refundBank: bankCashPlacementReversalEffect({ clock }),
    refundSettle: postingReversalEffect({
      entity: "Payment",
      fromStates: ["completed"],
      toState: "refunded",
      numberField: "payment_number",
      sourceSuffix: "-SETTLE",
      reversalSuffix: "-REFUND",
      sourceLabel: "payment",
      clock,
    }),
  };
}

async function run(
  store: InMemoryEntityStore,
  list: readonly WriteEffect[],
  id: string,
  before: EntityRecord | null,
  after: EntityRecord,
  operation: "create" | "update" | "transition" = "transition",
): Promise<void> {
  for (const e of list)
    await e({ operation, entity: "Payment", tenantId: TENANT, id, before, after, store });
  await store.update(TENANT, "Payment", id, after);
}

async function pending(store: InMemoryEntityStore, extra: EntityRecord = {}) {
  const p = await store.create(TENANT, "Payment", {
    payment_number: "PAY-C",
    state: "pending",
    direction: "inbound",
    method: "card",
    amount: "100.00",
    fee_amount: "3.00",
    currency: "USD",
    ...extra,
  });
  return { id: String(p.id), record: p };
}

async function balances(store: InMemoryEntityStore): Promise<Map<string, number>> {
  const by = new Map<string, number>();
  for (const l of await store.list(TENANT, "JournalLine")) {
    const k = String(l.ledger_account_id);
    by.set(k, (by.get(k) ?? 0) + Number(l.functional_debit) - Number(l.functional_credit));
  }
  return by;
}

const numbers = async (store: InMemoryEntityStore) =>
  (await store.list(TENANT, "JournalEntry")).map((e) => e.entry_number);

describe("card payments and a gateway clearing account (ADR-0649)", () => {
  it("settles a card payment's net cash to the clearing account when the company keeps one", async () => {
    const store = new InMemoryEntityStore();
    const acc = await chart(store);
    const fx = effects({ cash: "1000", gatewayClearing: "1050" });
    const p = await pending(store);
    await run(store, [fx.settle], p.id, p.record, { ...p.record, state: "completed" });
    const b = await balances(store);
    expect(b.get(acc.clearing)).toBe(97);
    expect(b.get(acc.cash) ?? 0).toBe(0);
  });

  it("settles to cash, as before, when the setting is unset or the payment is not by card", async () => {
    const store = new InMemoryEntityStore();
    const acc = await chart(store);
    const unset = effects({ cash: "1000" });
    const p = await pending(store);
    await run(store, [unset.settle], p.id, p.record, { ...p.record, state: "completed" });
    expect((await balances(store)).get(acc.cash)).toBe(97);

    const store2 = new InMemoryEntityStore();
    const acc2 = await chart(store2);
    const set = effects({ cash: "1000", gatewayClearing: "1050" });
    const t = await pending(store2, { method: "bank_transfer" });
    await run(store2, [set.settle], t.id, t.record, { ...t.record, state: "completed" });
    const b = await balances(store2);
    expect(b.get(acc2.cash)).toBe(97);
    expect(b.get(acc2.clearing) ?? 0).toBe(0);
  });

  it("refuses rather than posting to cash when the clearing code names no usable account", async () => {
    const store = new InMemoryEntityStore();
    await chart(store);
    const missing = effects({ cash: "1000", gatewayClearing: "1999" });
    const p = await pending(store);
    await expect(
      missing.settle({
        operation: "transition",
        entity: "Payment",
        tenantId: TENANT,
        id: p.id,
        before: p.record,
        after: { ...p.record, state: "completed" },
        store,
      }),
    ).rejects.toMatchObject({ status: 409, error: "payment_gateway_clearing_account_unusable" });

    const store2 = new InMemoryEntityStore();
    await store2.create(TENANT, "LedgerAccount", {
      account_code: "1050",
      account_type: "asset",
      status: "archived",
      is_postable: true,
    });
    const archived = effects({ gatewayClearing: "1050" });
    const q = await pending(store2);
    const refused = await archived
      .settle({
        operation: "transition",
        entity: "Payment",
        tenantId: TENANT,
        id: q.id,
        before: q.record,
        after: { ...q.record, state: "completed" },
        store: store2,
      })
      .catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(PostingRefused);
    expect((await store2.list(TENANT, "JournalEntry")).length).toBe(0);
  });

  it("moves the cash from clearing to cash once its payout is recorded, once", async () => {
    const store = new InMemoryEntityStore();
    const acc = await chart(store);
    const fx = effects({ cash: "1000", gatewayClearing: "1050" });
    const p = await pending(store);
    const completed = { ...p.record, state: "completed" };
    await run(store, [fx.settle, fx.payout], p.id, p.record, completed);
    expect(await numbers(store)).toEqual(["PAY-C-SETTLE"]);
    const paidOut = { ...completed, payout_reference: "po_1", updated_by: "u-9" };
    await run(store, [fx.payout], p.id, completed, paidOut, "update");
    expect(await numbers(store)).toEqual(["PAY-C-SETTLE", "PAY-C-BANK"]);
    const move = (await store.list(TENANT, "JournalEntry")).find(
      (e) => e.entry_number === "PAY-C-BANK",
    )!;
    expect(move.memo).toContain("po_1");
    expect(move.created_by).toBe("u-9");
    let b = await balances(store);
    expect([b.get(acc.clearing), b.get(acc.cash)]).toEqual([0, 97]);
    // An update that leaves a recorded payout alone moves nothing again.
    await run(store, [fx.payout], p.id, paidOut, { ...paidOut, bank_reference: "x" }, "update");
    expect(await numbers(store)).toEqual(["PAY-C-SETTLE", "PAY-C-BANK"]);
    // A refund after the payout (ADR-0658) is not taken from the bank: the gateway deducts it from a
    // later payout. The cash stays; the settlement is reversed into clearing, owed to the gateway.
    const refunded = { ...paidOut, state: "refunded" };
    await run(store, [fx.refundSettle, fx.refundBank], p.id, paidOut, refunded);
    b = await balances(store);
    expect([b.get(acc.clearing), b.get(acc.cash)]).toEqual([-97, 97]);
    // The payout that deducted the refund moves it out of cash, once.
    const deducted = { ...refunded, refund_payout_reference: "po_2" };
    await run(store, [fx.payout], p.id, refunded, deducted, "update");
    b = await balances(store);
    expect([b.get(acc.clearing), b.get(acc.cash)]).toEqual([0, 0]);
    expect(await numbers(store)).toEqual([
      "PAY-C-SETTLE",
      "PAY-C-BANK",
      "PAY-C-REFUND",
      "PAY-C-BANK-2",
    ]);
    // That payout failing puts the refund back in clearing; nothing balances out of line.
    await run(
      store,
      [fx.payout],
      p.id,
      deducted,
      { ...deducted, refund_payout_reference: null },
      "update",
    );
    b = await balances(store);
    expect([b.get(acc.clearing), b.get(acc.cash)]).toEqual([-97, 97]);
  });

  it("moves a payment back to clearing when its payout is cleared (a payout that failed), once", async () => {
    const store = new InMemoryEntityStore();
    const acc = await chart(store);
    const fx = effects({ cash: "1000", gatewayClearing: "1050" });
    const p = await pending(store);
    const completed = { ...p.record, state: "completed" };
    await run(store, [fx.settle], p.id, p.record, completed);
    const paidOut = { ...completed, payout_reference: "po_1" };
    await run(store, [fx.payout], p.id, completed, paidOut, "update");
    const failedBack = { ...paidOut, payout_reference: null };
    await run(store, [fx.payout], p.id, paidOut, failedBack, "update");
    let b = await balances(store);
    expect([b.get(acc.clearing), b.get(acc.cash)]).toEqual([97, 0]);
    // Paid again by a later payout: out of clearing once more.
    const repaid = { ...failedBack, payout_reference: "po_9" };
    await run(store, [fx.payout], p.id, failedBack, repaid, "update");
    b = await balances(store);
    expect([b.get(acc.clearing), b.get(acc.cash)]).toEqual([0, 97]);
    expect(await numbers(store)).toEqual([
      "PAY-C-SETTLE",
      "PAY-C-BANK",
      "PAY-C-BANK-2",
      "PAY-C-BANK-3",
    ]);
    // A refund before any payout is netted: it reverses the settlement out of clearing as before.
    const store2 = new InMemoryEntityStore();
    const acc2 = await chart(store2);
    const q = await pending(store2);
    const qc = { ...q.record, state: "completed" };
    await run(store2, [fx.settle], q.id, q.record, qc);
    await run(store2, [fx.refundSettle, fx.refundBank], q.id, qc, { ...qc, state: "refunded" });
    const b2 = await balances(store2);
    expect([b2.get(acc2.clearing), b2.get(acc2.cash) ?? 0]).toEqual([0, 0]);
  });

  it("moves nothing for a card payment settled to cash before the clearing account was set", async () => {
    const store = new InMemoryEntityStore();
    await chart(store);
    const before = effects({ cash: "1000" });
    const p = await pending(store);
    const completed = { ...p.record, state: "completed" };
    await run(store, [before.settle], p.id, p.record, completed);
    const after = effects({ cash: "1000", gatewayClearing: "1050" });
    await run(
      store,
      [after.payout],
      p.id,
      completed,
      { ...completed, payout_reference: "po_1" },
      "update",
    );
    expect(await numbers(store)).toEqual(["PAY-C-SETTLE"]);
  });

  it("settles and moves at once a replacement completed already carrying its charge's payout", async () => {
    const store = new InMemoryEntityStore();
    const acc = await chart(store);
    const fx = effects({ cash: "1000", gatewayClearing: "1050" });
    const p = await pending(store, { payout_reference: "po_1" });
    await run(store, [fx.settle, fx.payout], p.id, p.record, { ...p.record, state: "completed" });
    expect(await numbers(store)).toEqual(["PAY-C-SETTLE", "PAY-C-BANK"]);
    const b = await balances(store);
    expect([b.get(acc.clearing), b.get(acc.cash)]).toEqual([0, 97]);
  });

  it("puts a card payment that names a bank line in the bank, and a later link moves clearing cash to the bank", async () => {
    const store = new InMemoryEntityStore();
    const acc = await chart(store);
    const fx = effects({ cash: "1000", gatewayClearing: "1050" });
    const bank = await store.create(TENANT, "BankAccount", { name: "Ops", currency: "USD" });
    const line = await store.create(TENANT, "BankStatementLine", {
      bank_account_id: bank.id,
      amount: "97.00",
      currency: "USD",
    });
    const linkedAtOnce = await pending(store, { bank_statement_line_id: line.id });
    await run(store, [fx.settle], linkedAtOnce.id, linkedAtOnce.record, {
      ...linkedAtOnce.record,
      state: "completed",
    });
    expect((await balances(store)).get(acc.clearing) ?? 0).toBe(0);

    const store2 = new InMemoryEntityStore();
    const acc2 = await chart(store2);
    const bank2 = await store2.create(TENANT, "BankAccount", { name: "Ops", currency: "USD" });
    const line2 = await store2.create(TENANT, "BankStatementLine", {
      bank_account_id: bank2.id,
      amount: "97.00",
      currency: "USD",
    });
    const p = await pending(store2);
    const completed = { ...p.record, state: "completed" };
    await run(store2, [fx.settle], p.id, p.record, completed);
    const linked = { ...completed, bank_statement_line_id: line2.id };
    await run(store2, [fx.link], p.id, completed, linked, "update");
    let b = await balances(store2);
    expect([b.get(acc2.clearing), b.get(acc2.cash)]).toEqual([0, 97]);
    // A payout recorded after the link finds nothing left in clearing.
    await run(store2, [fx.payout], p.id, linked, { ...linked, payout_reference: "po_1" }, "update");
    b = await balances(store2);
    expect([b.get(acc2.clearing), b.get(acc2.cash)]).toEqual([0, 97]);
    expect(await numbers(store2)).toEqual(["PAY-C-SETTLE", "PAY-C-BANK"]);
  });
});
