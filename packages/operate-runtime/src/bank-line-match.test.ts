import { describe, expect, it } from "vitest";

import {
  bankAccountLedgerGuard,
  bankLineMatchGuard,
  bankStatementLineFixedGuard,
  paymentBankLineGuard,
  paymentFeeGuard,
  paymentNetCents,
  paymentRefundPayoutGuard,
} from "./bank-line-match.js";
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
      await guard(
        paymentWrite(store, {
          bank_statement_line_id: lineId,
          direction: "inbound",
          amount: "1250",
          currency: "eur",
        }),
      ),
    ).toBeNull();
    const out = await setup("-80.50");
    expect(
      await guard(
        paymentWrite(out.store, {
          bank_statement_line_id: out.lineId,
          direction: "outbound",
          amount: "80.5",
          currency: "EUR",
        }),
      ),
    ).toBeNull();
  });

  it("refuses more than the line, a different currency or direction, and an unknown line", async () => {
    const { store, lineId } = await setup("1250.00");
    const base = {
      bank_statement_line_id: lineId,
      direction: "inbound",
      amount: "1250.00",
      currency: "EUR",
    };
    expect(await guard(paymentWrite(store, { ...base, amount: "1250.01" }))).toMatchObject({
      status: 422,
      error: "bank_line_overallocated",
    });
    expect(await guard(paymentWrite(store, { ...base, currency: "USD" }))).toMatchObject({
      error: "bank_line_mismatch",
    });
    expect(await guard(paymentWrite(store, { ...base, direction: "outbound" }))).toMatchObject({
      error: "bank_line_mismatch",
    });
    expect(
      await guard(paymentWrite(store, { ...base, bank_statement_line_id: "nope" })),
    ).toMatchObject({ error: "bank_line_unknown" });
  });

  it("admits part of a line, and several payments that between them record no more than it", async () => {
    const { store, lineId } = await setup("300.00");
    const base = { bank_statement_line_id: lineId, direction: "inbound", currency: "EUR" };
    expect(await guard(paymentWrite(store, { ...base, amount: "100.00" }))).toBeNull();
    await store.create(T, "Payment", { ...base, amount: "100.00", state: "completed" });
    await store.create(T, "Payment", { ...base, amount: "150.00", state: "draft" });
    expect(await guard(paymentWrite(store, { ...base, amount: "50.00" }))).toBeNull();
    const over = await guard(paymentWrite(store, { ...base, amount: "50.01" }));
    expect(over).toMatchObject({ error: "bank_line_overallocated" });
    expect(over?.detail).toContain("at most 50.00 of the line is left");
  });

  it("releases the share of a failed or refunded payment, and does not count the payment against itself", async () => {
    const { store, lineId } = await setup("100.00");
    const base = {
      bank_statement_line_id: lineId,
      direction: "inbound",
      currency: "EUR",
      amount: "100.00",
    };
    await store.create(T, "Payment", { ...base, state: "failed" });
    await store.create(T, "Payment", { ...base, state: "refunded" });
    expect(await guard(paymentWrite(store, base))).toBeNull();
    const held = await store.create(T, "Payment", { ...base, state: "pending" });
    expect(await guard(paymentWrite(store, base))).toMatchObject({
      error: "bank_line_overallocated",
    });
    // Moving the held payment's own reference is measured against everyone else.
    expect(
      await guard({
        ...paymentWrite(store, { ...base, reference: "x", amount: "99.00" }, { ...held }),
        id: String(held["id"]),
      }),
    ).toBeNull();
  });

  it("measures a fee-netted payment by the cash it moved, not its amount", async () => {
    const inbound = await setup("98.00");
    const base = { bank_statement_line_id: inbound.lineId, direction: "inbound", currency: "EUR" };
    // The customer sent 100.00 and the bank kept 2.00: the payment settles 100 and moves 98.
    expect(
      await guard(paymentWrite(inbound.store, { ...base, amount: "100.00", fee_amount: "2.00" })),
    ).toBeNull();
    expect(
      await guard(paymentWrite(inbound.store, { ...base, amount: "100.00", fee_amount: "1.99" })),
    ).toMatchObject({
      error: "bank_line_overallocated",
    });
    const outbound = await setup("-102.00");
    // A supplier was paid 100.00 and the bank charged 2.00 on top: the line is 102 out.
    expect(
      await guard(
        paymentWrite(outbound.store, {
          bank_statement_line_id: outbound.lineId,
          direction: "outbound",
          currency: "EUR",
          amount: "100.00",
          fee_amount: "2.00",
        }),
      ),
    ).toBeNull();
    expect(
      await guard(paymentWrite(inbound.store, { ...base, amount: "2.00", fee_amount: "2.00" })),
    ).toMatchObject({
      error: "bank_line_mismatch",
    });
  });

  it("checks an update only when it moves what the match rests on, or brings a released payment back", async () => {
    const { store, lineId } = await setup("10.00");
    const before = {
      bank_statement_line_id: lineId,
      direction: "inbound",
      amount: "99.00",
      currency: "EUR",
    };
    // A stored overallocation (written before this guard) can still have its note edited...
    expect(await guard(paymentWrite(store, { ...before, reference: "x" }, before))).toBeNull();
    // ...but not have its amount moved to another wrong one.
    expect(await guard(paymentWrite(store, { ...before, amount: "98.00" }, before))).toMatchObject({
      error: "bank_line_overallocated",
    });
    const failed = { ...before, state: "failed" };
    expect(await guard(paymentWrite(store, { ...failed, state: "pending" }, failed))).toMatchObject(
      { error: "bank_line_overallocated" },
    );
  });

  it("ignores a payment that names no line, and every other entity", async () => {
    const { store } = await setup("10.00");
    expect(
      await guard(paymentWrite(store, { direction: "inbound", amount: "1", currency: "EUR" })),
    ).toBeNull();
    expect(
      await guard({
        ...paymentWrite(store, { bank_statement_line_id: "nope" }),
        entity: "Invoice",
      }),
    ).toBeNull();
  });
});

describe("bankStatementLineFixedGuard", () => {
  const guard = bankStatementLineFixedGuard();
  const before = {
    bank_account_id: "ba1",
    external_id: "X1",
    booking_date: "2026-12-10",
    amount: "10.00",
    currency: "EUR",
    description: "a",
  };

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
    expect(await guard(input({ ...before, amount: "11.00" }))).toMatchObject({
      status: 409,
      error: "bank_line_fixed",
    });
    expect(await guard(input({ ...before, booking_date: "2026-12-11" }))).toMatchObject({
      error: "bank_line_fixed",
    });
    expect(await guard(input({ ...before, description: "corrected" }))).toBeNull();
  });
});

describe("paymentNetCents", () => {
  it("is the amount less the fee on money in and plus it on money out", () => {
    // In the ledger unit, thousandths (ADR-0528), so a KWD fee keeps its fils.
    expect(paymentNetCents({ direction: "inbound", amount: "100.00", fee_amount: "2.50" })).toBe(
      97500n,
    );
    expect(paymentNetCents({ direction: "outbound", amount: "100.00", fee_amount: "2.50" })).toBe(
      102500n,
    );
    expect(paymentNetCents({ direction: "inbound", amount: "100.00" })).toBe(100000n);
    expect(paymentNetCents({ direction: "inbound", amount: "100.500", fee_amount: "0.125" })).toBe(
      100375n,
    );
    expect(
      paymentNetCents({ direction: "inbound", amount: "100.00", fee_amount: "100.00" }),
    ).toBeNull();
    expect(
      paymentNetCents({ direction: "outbound", amount: "100.00", fee_amount: "-1" }),
    ).toBeNull();
  });
});

describe("paymentFeeGuard", () => {
  const guard = paymentFeeGuard();
  const store = new InMemoryEntityStore();
  const write = (after: Record<string, unknown>): WriteGuardInput => ({
    operation: "create",
    entity: "Payment",
    tenantId: T,
    id: null,
    before: null,
    after,
    store,
  });

  it("refuses a negative fee and an inbound fee not less than the amount", async () => {
    expect(
      await guard(write({ direction: "inbound", amount: "100", fee_amount: "-1" })),
    ).toMatchObject({ error: "payment_fee_invalid" });
    expect(
      await guard(write({ direction: "inbound", amount: "100", fee_amount: "100" })),
    ).toMatchObject({ error: "payment_fee_invalid" });
    expect(
      await guard(write({ direction: "outbound", amount: "100", fee_amount: "100" })),
    ).toBeNull();
    expect(await guard(write({ direction: "inbound", amount: "100", fee_amount: "2" }))).toBeNull();
    expect(await guard(write({ direction: "inbound", amount: "100" }))).toBeNull();
  });
});

describe("paymentRefundPayoutGuard (ADR-0658)", () => {
  const guard = paymentRefundPayoutGuard();
  const store = new InMemoryEntityStore();
  const write = (after: Record<string, unknown>, operation: "create" | "update" = "create") =>
    guard({ operation, entity: "Payment", tenantId: T, id: "p1", before: null, after, store });

  it("refuses a refund payout on a payment that is not refunded, and admits it or its absence otherwise", async () => {
    expect(await write({ state: "completed", refund_payout_reference: "po_1" })).toMatchObject({
      status: 422,
      error: "payment_refund_payout_not_refunded",
    });
    expect(
      await write({ state: "draft", refund_payout_reference: "po_1" }, "update"),
    ).toMatchObject({ error: "payment_refund_payout_not_refunded" });
    expect(
      await write({ state: "refunded", refund_payout_reference: "po_1" }, "update"),
    ).toBeNull();
    expect(await write({ state: "completed", refund_payout_reference: null })).toBeNull();
    expect(await write({ state: "completed" })).toBeNull();
  });
});

describe("bankAccountLedgerGuard", () => {
  const guard = bankAccountLedgerGuard();
  it("admits an active postable asset, and refuses any other account a bank's cash could go to", async () => {
    const store = new InMemoryEntityStore();
    const mk = (r: Record<string, unknown>) =>
      store.create(T, "LedgerAccount", {
        account_code: "X",
        status: "active",
        is_postable: true,
        ...r,
      });
    const write = (
      ledger: unknown,
      before: Record<string, unknown> | null = null,
    ): WriteGuardInput => ({
      operation: before === null ? "create" : "update",
      entity: "BankAccount",
      tenantId: T,
      id: before === null ? null : "b1",
      before,
      after: { ...(before ?? {}), name: "Ops", ledger_account_id: ledger },
      store,
    });
    const asset = await mk({ account_type: "asset" });
    expect(await guard(write(asset.id))).toBeNull();
    for (const bad of [
      { account_type: "revenue" },
      { account_type: "asset", status: "archived" },
      { account_type: "asset", is_postable: false },
    ]) {
      expect(await guard(write((await mk(bad)).id))).toMatchObject({
        status: 422,
        error: "bank_account_ledger_unusable",
      });
    }
    // An unchanged reference is not re-judged, and a missing one is the reference check's.
    const revenue = await mk({ account_type: "revenue" });
    expect(await guard(write(revenue.id, { ledger_account_id: revenue.id }))).toBeNull();
    expect(await guard(write("nope"))).toBeNull();
  });
});

describe("shares of one payment across several lines (ADR-0508)", () => {
  const shareGuard = paymentBankLineGuard();
  const payGuard = bankLineMatchGuard({ sharesWired: true });

  async function twoLines() {
    const store = new InMemoryEntityStore();
    const mk = (amount: string, id: string) =>
      store.create(T, "BankStatementLine", {
        bank_account_id: "ba1",
        external_id: id,
        booking_date: "2026-12-10",
        amount,
        currency: "EUR",
      });
    const a = await mk("600.00", "A");
    const b = await mk("400.00", "B");
    const pay = await store.create(T, "Payment", {
      state: "completed",
      direction: "inbound",
      amount: "1000.00",
      currency: "EUR",
    });
    const shareWrite = (
      after: Record<string, unknown>,
      before: Record<string, unknown> | null = null,
      op?: "delete",
    ): WriteGuardInput => ({
      operation: op ?? (before === null ? "create" : "update"),
      entity: "PaymentBankLine",
      tenantId: T,
      id: (before?.["id"] as string | undefined) ?? null,
      before,
      after,
      store,
    });
    return { store, a: String(a.id), b: String(b.id), pay, payId: String(pay.id), shareWrite };
  }

  it("records one payment across two lines, and never more than either line or the payment", async () => {
    const { store, a, b, payId, shareWrite } = await twoLines();
    expect(
      await shareGuard(
        shareWrite({ payment_id: payId, bank_statement_line_id: a, amount: "600.00" }),
      ),
    ).toBeNull();
    await store.create(T, "PaymentBankLine", {
      payment_id: payId,
      bank_statement_line_id: a,
      amount: "600.00",
    });
    expect(
      await shareGuard(
        shareWrite({ payment_id: payId, bank_statement_line_id: b, amount: "400.01" }),
      ),
    ).toMatchObject({
      error: "payment_bank_lines_exceed_payment",
    });
    expect(
      await shareGuard(
        shareWrite({ payment_id: payId, bank_statement_line_id: b, amount: "400.00" }),
      ),
    ).toBeNull();
    // Another payment cannot take line A, which the share already holds in full.
    const other = await store.create(T, "Payment", {
      state: "draft",
      direction: "inbound",
      amount: "50.00",
      currency: "EUR",
    });
    expect(
      await shareGuard(
        shareWrite({ payment_id: other.id, bank_statement_line_id: a, amount: "1.00" }),
      ),
    ).toMatchObject({
      error: "bank_line_overallocated",
    });
    expect(
      await payGuard({
        operation: "create",
        entity: "Payment",
        tenantId: T,
        id: null,
        before: null,
        after: {
          state: "draft",
          direction: "inbound",
          amount: "1.00",
          currency: "EUR",
          bank_statement_line_id: a,
        },
        store,
      }),
    ).toMatchObject({
      error: "bank_line_overallocated",
    });
  });

  it("refuses a share of the wrong direction, of the payment's own line, of a released payment, and zero", async () => {
    const { store, a, payId, shareWrite } = await twoLines();
    const out = await store.create(T, "Payment", {
      state: "draft",
      direction: "outbound",
      amount: "10.00",
      currency: "EUR",
    });
    expect(
      await shareGuard(
        shareWrite({ payment_id: out.id, bank_statement_line_id: a, amount: "10.00" }),
      ),
    ).toMatchObject({ error: "bank_line_mismatch" });
    const own = await store.create(T, "Payment", {
      state: "draft",
      direction: "inbound",
      amount: "10.00",
      currency: "EUR",
      bank_statement_line_id: a,
    });
    expect(
      await shareGuard(
        shareWrite({ payment_id: own.id, bank_statement_line_id: a, amount: "5.00" }),
      ),
    ).toMatchObject({ error: "payment_bank_line_invalid" });
    const failed = await store.create(T, "Payment", {
      state: "failed",
      direction: "inbound",
      amount: "10.00",
      currency: "EUR",
    });
    expect(
      await shareGuard(
        shareWrite({ payment_id: failed.id, bank_statement_line_id: a, amount: "5.00" }),
      ),
    ).toMatchObject({ error: "payment_bank_line_invalid" });
    expect(
      await shareGuard(
        shareWrite({ payment_id: payId, bank_statement_line_id: a, amount: "0.00" }),
      ),
    ).toMatchObject({ error: "payment_bank_line_invalid" });
  });

  it("holds a completed payment's shares still, and lets a draft one's go", async () => {
    const { store, a, payId, shareWrite } = await twoLines();
    const sh = await store.create(T, "PaymentBankLine", {
      payment_id: payId,
      bank_statement_line_id: a,
      amount: "600.00",
    });
    expect(await shareGuard(shareWrite({ ...sh, amount: "500.00" }, sh))).toMatchObject({
      error: "payment_bank_line_fixed",
    });
    expect(await shareGuard(shareWrite(sh, sh, "delete"))).toMatchObject({
      error: "payment_bank_line_fixed",
    });
    await store.update(T, "Payment", payId, { state: "pending" });
    expect(await shareGuard(shareWrite(sh, sh, "delete"))).toBeNull();
  });

  it("gives a payment's own line what its shares leave, and refuses lowering it below its shares", async () => {
    const { store, a, b, pay, payId } = await twoLines();
    await store.create(T, "PaymentBankLine", {
      payment_id: payId,
      bank_statement_line_id: a,
      amount: "600.00",
    });
    const draft = { ...pay, state: "pending" };
    // Its own line b holds the 400.00 the share leaves: admitted.
    expect(
      await payGuard({
        operation: "update",
        entity: "Payment",
        tenantId: T,
        id: payId,
        before: draft,
        after: { ...draft, bank_statement_line_id: b },
        store,
      }),
    ).toBeNull();
    expect(
      await payGuard({
        operation: "update",
        entity: "Payment",
        tenantId: T,
        id: payId,
        before: draft,
        after: { ...draft, amount: "500.00" },
        store,
      }),
    ).toMatchObject({
      error: "payment_bank_lines_exceed_payment",
    });
    expect(
      await payGuard({
        operation: "update",
        entity: "Payment",
        tenantId: T,
        id: payId,
        before: draft,
        after: { ...draft, amount: "600.00", bank_statement_line_id: b },
        store,
      }),
    ).toMatchObject({
      error: "payment_bank_lines_exceed_payment",
    });
  });
});
