import { describe, expect, it } from "vitest";
import {
  BANK_COMBINE_DATE_WINDOW_DAYS,
  BANK_COMBINE_PAYMENT_POOL,
  BANK_COMBINE_SUGGESTION_LIMIT,
  suggestPaymentCombinations,
  type CombineLine,
  type CombinePayment,
} from "./bank-combine-suggestions.js";

const line = (remaining: bigint, narrative = "", bookingDate = "2026-12-10"): CombineLine => ({
  lineId: "L",
  bookingDate,
  // Cents in these fixtures; the suggestion reads ledger units (thousandths, ADR-0528).
  remainingCents: remaining * 10n,
  narrative,
});

const pay = (
  id: string,
  cents: bigint,
  extra: Partial<Omit<CombinePayment, "paymentId" | "unrecordedCents">> = {},
): CombinePayment => ({
  paymentId: id,
  paymentNumber: extra.paymentNumber ?? null,
  reference: extra.reference ?? null,
  paidAt: extra.paidAt === undefined ? "2026-12-09" : extra.paidAt,
  partyId: extra.partyId === undefined ? "A" : extra.partyId,
  unrecordedCents: cents * 10n,
  recordsLines: extra.recordsLines ?? new Set<string>(),
});

const ids = (r: ReturnType<typeof suggestPaymentCombinations>) =>
  r.suggestions.map((s) => s.payments.map((p) => p.paymentId).join("+"));

describe("suggestPaymentCombinations (ADR-0510)", () => {
  it("offers two payments whose unrecorded cash adds up to the line exactly", () => {
    const r = suggestPaymentCombinations({
      line: line(50_000n),
      payments: [pay("P1", 30_000n), pay("P2", 20_000n), pay("P3", 19_999n)],
    });
    expect(ids(r)).toEqual(["P1+P2"]);
    expect(r.poolCut).toBeNull();
    expect(r.suggestions[0]).toMatchObject({ total: "500.00", sameParty: true, namedCount: 0 });
    expect(r.suggestions[0]!.payments.map((p) => p.unrecorded)).toEqual(["300.00", "200.00"]);
  });

  it("offers nothing for a near sum", () => {
    const r = suggestPaymentCombinations({
      line: line(50_000n),
      payments: [pay("P1", 30_000n), pay("P2", 19_999n)],
    });
    expect(r.suggestions).toEqual([]);
  });

  it("never sets a payment the line holds whole, or one worth more than it", () => {
    const r = suggestPaymentCombinations({
      line: line(50_000n),
      payments: [pay("P1", 50_000n), pay("P2", 60_000n), pay("P3", 0n), pay("P4", -10_000n)],
    });
    expect(r.suggestions).toEqual([]);
  });

  it("finds sets of up to four payments and no more", () => {
    const four = suggestPaymentCombinations({
      line: line(40_000n),
      payments: [pay("P1", 10_000n), pay("P2", 10_000n), pay("P3", 10_000n), pay("P4", 10_000n)],
    });
    expect(ids(four)).toEqual(["P1+P2+P3+P4"]);
    const five = suggestPaymentCombinations({
      line: line(50_000n),
      payments: ["P1", "P2", "P3", "P4", "P5"].map((id) => pay(id, 10_000n)),
    });
    expect(five.suggestions).toEqual([]);
  });

  it("leaves out a payment dated outside the window and keeps an undated one", () => {
    const far = suggestPaymentCombinations({
      line: line(50_000n),
      payments: [pay("P1", 30_000n), pay("P2", 20_000n, { paidAt: "2026-11-01" })],
    });
    expect(far.suggestions).toEqual([]);
    const edge = suggestPaymentCombinations({
      line: line(50_000n),
      payments: [
        pay("P1", 30_000n),
        pay("P2", 20_000n, { paidAt: `2026-12-${10 + BANK_COMBINE_DATE_WINDOW_DAYS}` }),
      ],
    });
    expect(ids(edge)).toEqual(["P1+P2"]);
    const undated = suggestPaymentCombinations({
      line: line(50_000n),
      payments: [pay("P1", 30_000n), pay("P2", 20_000n, { paidAt: null })],
    });
    expect(ids(undated)).toEqual(["P1+P2"]);
  });

  it("leaves out a payment that already records this line", () => {
    const r = suggestPaymentCombinations({
      line: line(50_000n),
      payments: [pay("P1", 30_000n, { recordsLines: new Set(["L"]) }), pay("P2", 20_000n)],
    });
    expect(r.suggestions).toEqual([]);
  });

  it("offers mixed-party sets only when no one-party set adds up", () => {
    const mixedOnly = suggestPaymentCombinations({
      line: line(50_000n),
      payments: [pay("P1", 30_000n, { partyId: "A" }), pay("P2", 20_000n, { partyId: "B" })],
    });
    expect(ids(mixedOnly)).toEqual(["P1+P2"]);
    expect(mixedOnly.suggestions[0]!.sameParty).toBe(false);
    expect(mixedOnly.suggestions[0]!.reason).toContain("more than one customer or supplier");
    const both = suggestPaymentCombinations({
      line: line(50_000n),
      payments: [
        pay("P1", 30_000n, { partyId: "A" }),
        pay("P2", 20_000n, { partyId: "A" }),
        pay("P3", 25_000n, { partyId: "B" }),
        pay("P4", 25_000n, { partyId: "C" }),
      ],
    });
    expect(ids(both)).toEqual(["P1+P2"]);
    // A payment naming no party never makes a set one-party.
    const unknown = suggestPaymentCombinations({
      line: line(50_000n),
      payments: [pay("P1", 30_000n, { partyId: null }), pay("P2", 20_000n, { partyId: null })],
    });
    expect(unknown.suggestions[0]!.sameParty).toBe(false);
  });

  it("ranks sets the line names first, then fewer payments, then nearer dates", () => {
    const r = suggestPaymentCombinations({
      line: line(60_000n, "TRANSFER PAY-0009 PAY-0010"),
      payments: [
        pay("P1", 30_000n, { paidAt: "2026-12-10" }),
        pay("P2", 30_000n, { paidAt: "2026-12-10" }),
        pay("P9", 40_000n, { paymentNumber: "PAY-0009", paidAt: "2026-12-01" }),
        pay("P10", 20_000n, { paymentNumber: "PAY-0010", paidAt: "2026-12-01" }),
        pay("P3", 10_000n, { paidAt: "2026-12-10" }),
        pay("P4", 20_000n, { paidAt: "2026-12-10" }),
      ],
    });
    expect(ids(r)[0]).toBe("P10+P9");
    expect(r.suggestions[0]!.namedCount).toBe(2);
    // Of the unnamed ones, the two-payment set before any three-payment one.
    const unnamed = r.suggestions.filter((s) => s.namedCount === 0).map((s) => s.payments.length);
    expect(unnamed).toEqual([...unnamed].sort((a, b) => a - b));
  });

  it("answers at most the suggestion limit", () => {
    const r = suggestPaymentCombinations({
      line: line(20_000n),
      payments: Array.from({ length: 12 }, (_, i) =>
        pay(`P${String(i).padStart(2, "0")}`, 10_000n),
      ),
    });
    expect(r.suggestions).toHaveLength(BANK_COMBINE_SUGGESTION_LIMIT);
    expect(r.searchExhausted).toBe(false);
  });

  it("says when it stopped at its payment pool, and how many payments it left out", () => {
    // 35 small payments near the line, plus two it never considers: one the line holds whole and one
    // outside the date window. Only the pool's worth of the 35 are looked at.
    const near = Array.from({ length: BANK_COMBINE_PAYMENT_POOL + 5 }, (_, i) =>
      pay(`P${String(i).padStart(2, "0")}`, BigInt(100 + i)),
    );
    const r = suggestPaymentCombinations({
      line: line(1_000_000n),
      payments: [...near, pay("WHOLE", 1_000_000n), pay("FAR", 100n, { paidAt: "2026-10-01" })],
    });
    expect(r.poolCut).toEqual({ paymentsSearched: BANK_COMBINE_PAYMENT_POOL, paymentsLeftOut: 5 });
  });

  it("does not report a cut at exactly the pool's worth of payments", () => {
    const r = suggestPaymentCombinations({
      line: line(1_000_000n),
      payments: Array.from({ length: BANK_COMBINE_PAYMENT_POOL }, (_, i) =>
        pay(`P${String(i).padStart(2, "0")}`, BigInt(100 + i)),
      ),
    });
    expect(r.poolCut).toBeNull();
  });

  it("answers nothing for a line with nothing left", () => {
    expect(
      suggestPaymentCombinations({ line: line(0n), payments: [pay("P1", 1n)] }).suggestions,
    ).toEqual([]);
  });
});
