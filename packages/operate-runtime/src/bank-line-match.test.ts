import { describe, expect, it } from "vitest";

import { bankLineMatchGuard, bankStatementLineFixedGuard } from "./bank-line-match.js";
import { InMemoryEntityStore } from "./store.js";
import type { WriteGuardInput } from "./write-guards.js";

const T = "11111111-1111-4111-8111-111111111111";

async function setup(amount: string, currency = "EUR") {
  const store = new InMemoryEntityStore();
  const line = await store.create(T, "BankStatementLine", {
    bank_account_id: "ba1",
    external_id: "X1",
    booking_date: "2026-12-10",
    amount,
    currency,
  });
  return { store, lineId: String(line["id"]) };
}

function paymentWrite(
  store: InMemoryEntityStore,
  after: Record<string, unknown>,
  before: Record<string, unknown> | null = null,
): WriteGuardInput {
  return {
    operation: before === null ? "create" : "update",
    entity: "Payment",
    tenantId: T,
    id: before === null ? null : "p1",
    before,
    after,
    store,
  };
}

describe("bankLineMatchGuard", () => {
  const guard = bankLineMatchGuard();

  it("admits a payment that moves exactly the line's money", async () => {
    const { store, lineId } = await setup("1250.00");
    expect(
      await guard(paymentWrite(store, { bank_statement_line_id: lineId, direction: "inbound", amount: "1250", currency: "eur" })),
    ).toBeNull();
    const out = await setup("-80.50");
    expect(
      await guard(paymentWrite(out.store, { bank_statement_line_id: out.lineId, direction: "outbound", amount: "80.5", currency: "EUR" })),
    ).toBeNull();
  });

  it("refuses a different amount, currency or direction, and an unknown line", async () => {
    const { store, lineId } = await setup("1250.00");
    const base = { bank_statement_line_id: lineId, direction: "inbound", amount: "1250.00", currency: "EUR" };
    expect(await guard(paymentWrite(store, { ...base, amount: "1249.99" }))).toMatchObject({ status: 422, error: "bank_line_mismatch" });
    expect(await guard(paymentWrite(store, { ...base, currency: "USD" }))).toMatchObject({ error: "bank_line_mismatch" });
    expect(await guard(paymentWrite(store, { ...base, direction: "outbound" }))).toMatchObject({ error: "bank_line_mismatch" });
    expect(await guard(paymentWrite(store, { ...base, bank_statement_line_id: "nope" }))).toMatchObject({ error: "bank_line_unknown" });
  });

  it("checks an update only when it moves what the match rests on", async () => {
    const { store, lineId } = await setup("10.00");
    const before = { bank_statement_line_id: lineId, direction: "inbound", amount: "99.00", currency: "EUR" };
    // A stored mismatch (written before this guard) can still have its note edited...
    expect(await guard(paymentWrite(store, { ...before, reference: "x" }, before))).toBeNull();
    // ...but not have its amount moved to another wrong one.
    expect(await guard(paymentWrite(store, { ...before, amount: "98.00" }, before))).toMatchObject({ error: "bank_line_mismatch" });
  });

  it("ignores a payment that names no line, and every other entity", async () => {
    const { store } = await setup("10.00");
    expect(await guard(paymentWrite(store, { direction: "inbound", amount: "1", currency: "EUR" }))).toBeNull();
    expect(await guard({ ...paymentWrite(store, { bank_statement_line_id: "nope" }), entity: "Invoice" })).toBeNull();
  });
});

describe("bankStatementLineFixedGuard", () => {
  const guard = bankStatementLineFixedGuard();
  const before = { bank_account_id: "ba1", external_id: "X1", booking_date: "2026-12-10", amount: "10.00", currency: "EUR", description: "a" };

  it("refuses an edit to what the bank reported and admits one to the narrative", async () => {
    const store = new InMemoryEntityStore();
    const input = (after: Record<string, unknown>): WriteGuardInput => ({
      operation: "update",
      entity: "BankStatementLine",
      tenantId: T,
      id: "l1",
      before,
      after,
      store,
    });
    expect(await guard(input({ ...before, amount: "11.00" }))).toMatchObject({ status: 409, error: "bank_line_fixed" });
    expect(await guard(input({ ...before, booking_date: "2026-12-11" }))).toMatchObject({ error: "bank_line_fixed" });
    expect(await guard(input({ ...before, description: "corrected" }))).toBeNull();
  });
});
