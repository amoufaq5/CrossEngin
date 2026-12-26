import { describe, expect, it } from "vitest";

import { paymentReferenceGuard } from "./payment-reference.js";
import { InMemoryEntityStore, type EntityStore } from "./store.js";
import type { WriteGuardInput } from "./write-guards.js";

const T = "11111111-1111-4111-8111-111111111111";
const guard = paymentReferenceGuard();

function write(
  store: EntityStore,
  after: Record<string, unknown>,
  before: Record<string, unknown> | null = null,
): WriteGuardInput {
  return {
    operation: before === null ? "create" : "update",
    entity: "Payment",
    tenantId: T,
    id: before === null ? null : "p-self",
    before,
    after,
    store,
  };
}

async function withCardPayment(over: Record<string, unknown> = {}) {
  const store = new InMemoryEntityStore();
  const held = await store.create(T, "Payment", {
    direction: "inbound",
    method: "card",
    amount: "120.000",
    currency: "USD",
    reference: "ch_3PxAbc",
    state: "completed",
    ...over,
  });
  return { store, heldId: String(held["id"]) };
}

describe("paymentReferenceGuard (ADR-0630)", () => {
  it("refuses a hand-recorded payment carrying a live card payment's reference, naming it", async () => {
    const { store, heldId } = await withCardPayment();
    const out = await guard(
      write(store, {
        direction: "inbound",
        method: "bank_transfer",
        reference: "ch_3PxAbc",
        state: "draft",
      }),
    );
    expect(out).toMatchObject({
      status: 409,
      error: "payment_reference_taken",
      facts: { paymentId: heldId },
    });
  });

  it("refuses a card payment carrying a live hand-recorded payment's reference", async () => {
    const { store } = await withCardPayment({ method: "cash" });
    expect(
      await guard(write(store, { direction: "inbound", method: "card", reference: "ch_3PxAbc" })),
    ).toMatchObject({ error: "payment_reference_taken" });
  });

  it("admits two non-card payments sharing remittance text", async () => {
    const { store } = await withCardPayment({ method: "bank_transfer" });
    expect(
      await guard(
        write(store, { direction: "inbound", method: "bank_transfer", reference: "ch_3PxAbc" }),
      ),
    ).toBeNull();
  });

  it("admits a reference held only by a failed payment, or by the other direction", async () => {
    for (const over of [{ state: "failed" }, { direction: "outbound" }]) {
      const { store } = await withCardPayment(over);
      expect(
        await guard(write(store, { direction: "inbound", method: "card", reference: "ch_3PxAbc" })),
      ).toBeNull();
    }
  });

  it("refuses a payment re-using a refunded card payment's reference, naming it (ADR-0639)", async () => {
    const { store, heldId } = await withCardPayment({ state: "refunded" });
    for (const method of ["card", "bank_transfer"]) {
      expect(
        await guard(write(store, { direction: "inbound", method, reference: "ch_3PxAbc" })),
      ).toEqual({
        status: 409,
        error: "payment_reference_refunded",
        detail: expect.stringContaining("refunded") as unknown as string,
        facts: { paymentId: heldId },
      });
    }
  });

  it("names the live holder before a refunded one when both carry the reference", async () => {
    const { store, heldId } = await withCardPayment({ state: "refunded" });
    const live = await store.create(T, "Payment", {
      direction: "inbound",
      method: "card",
      amount: "100.000",
      currency: "USD",
      reference: "ch_3PxAbc",
      state: "completed",
    });
    const out = await guard(
      write(store, { direction: "inbound", method: "card", reference: "ch_3PxAbc" }),
    );
    expect(out).toMatchObject({
      error: "payment_reference_taken",
      facts: { paymentId: String(live["id"]) },
    });
    expect(heldId).not.toBe(String(live["id"]));
  });

  it("admits a bank transfer sharing text with a refunded bank transfer, and the other direction", async () => {
    const { store } = await withCardPayment({ state: "refunded", method: "bank_transfer" });
    expect(
      await guard(
        write(store, { direction: "inbound", method: "bank_transfer", reference: "ch_3PxAbc" }),
      ),
    ).toBeNull();
    const out = await withCardPayment({ state: "refunded", direction: "outbound" });
    expect(
      await guard(
        write(out.store, { direction: "inbound", method: "card", reference: "ch_3PxAbc" }),
      ),
    ).toBeNull();
  });

  it("checks an update only when it changes the reference, the method or the direction", async () => {
    const { store } = await withCardPayment();
    const before = { direction: "inbound", method: "card", reference: "ch_other", state: "draft" };
    expect(await guard(write(store, { ...before, amount: "5.000" }, before))).toBeNull();
    expect(
      await guard(write(store, { ...before, reference: "ch_3PxAbc" }, before)),
    ).toMatchObject({ error: "payment_reference_taken" });
  });

  it("does not count the payment being written as its own holder", async () => {
    const { store, heldId } = await withCardPayment();
    const held = (await store.get(T, "Payment", heldId))!;
    expect(
      await guard({
        operation: "update",
        entity: "Payment",
        tenantId: T,
        id: heldId,
        before: { ...held, method: "cash" },
        after: held,
        store,
      }),
    ).toBeNull();
  });

  it("ignores an empty reference, another entity, and a payment in a state that holds no money", async () => {
    const { store } = await withCardPayment();
    expect(await guard(write(store, { direction: "inbound", method: "card", reference: " " }))).toBeNull();
    expect(
      await guard({ ...write(store, { reference: "ch_3PxAbc" }), entity: "Invoice" }),
    ).toBeNull();
    expect(
      await guard(
        write(store, { direction: "inbound", method: "card", reference: "ch_3PxAbc", state: "failed" }),
      ),
    ).toBeNull();
  });

  it("refuses rather than check unlocked when the store cannot lock a key", async () => {
    const { store } = await withCardPayment();
    const unlocked: EntityStore = Object.create(store, { lockKey: { value: undefined } });
    expect(
      await guard(write(unlocked, { direction: "inbound", method: "card", reference: "ch_3PxAbc" })),
    ).toMatchObject({ status: 503, error: "payment_reference_lock_unavailable" });
  });
});
