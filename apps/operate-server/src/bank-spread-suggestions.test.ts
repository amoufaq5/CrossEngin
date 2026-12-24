import { describe, expect, it } from "vitest";

import {
  BANK_SPREAD_LINE_POOL,
  BANK_SPREAD_LINE_WINDOW_DAYS,
  BANK_SPREAD_MAX_LINES,
  BANK_SPREAD_SUGGESTION_LIMIT,
  daysApart,
  suggestPaymentSpreads,
  type SpreadLine,
  type SpreadPayment,
} from "./bank-spread-suggestions.js";

const line = (
  id: string,
  cents: bigint,
  date = "2026-03-10",
  extra: Partial<SpreadLine> = {},
): SpreadLine => ({
  lineId: id,
  reference: null,
  bookingDate: date,
  bankAccountId: "acct-1",
  // Cents in these fixtures; the suggestion reads ledger units (thousandths, ADR-0528).
  remainingCents: cents * 10n,
  narrative: "",
  ...extra,
});

const payment = (id: string, cents: bigint, extra: Partial<SpreadPayment> = {}): SpreadPayment => ({
  paymentId: id,
  paymentNumber: `PAY-${id}`,
  reference: null,
  unrecordedCents: cents * 10n,
  recordsLines: new Set<string>(),
  ...extra,
});

describe("daysApart", () => {
  it("counts whole days either way and refuses an unreadable date", () => {
    expect(daysApart("2026-03-10", "2026-03-12")).toBe(2);
    expect(daysApart("2026-03-12", "2026-03-10")).toBe(2);
    expect(daysApart("2026-03-10", null)).toBeNull();
    expect(daysApart("not a date", "2026-03-10")).toBeNull();
  });
});

describe("suggestPaymentSpreads", () => {
  it("proposes a payment over this line and another that add up to its cash exactly", () => {
    const r = suggestPaymentSpreads({
      line: line("L1", 60_000n),
      otherLines: [line("L2", 40_000n, "2026-03-11"), line("L3", 39_999n, "2026-03-11")],
      payments: [payment("P1", 100_000n)],
    });
    expect(r.suggestions).toHaveLength(1);
    const s = r.suggestions[0]!;
    expect(s.paymentId).toBe("P1");
    expect(s.unrecorded).toBe("1000.00");
    expect(s.lines.map((l) => [l.lineId, l.amount, l.thisLine])).toEqual([
      ["L1", "600.00", true],
      ["L2", "400.00", false],
    ]);
    expect(s.sameBankAccount).toBe(true);
    expect(r.searchExhausted).toBe(false);
    expect(r.poolCuts).toEqual([]);
  });

  it("offers nothing when no set of lines comes to the cash to the cent", () => {
    const r = suggestPaymentSpreads({
      line: line("L1", 60_000n),
      otherLines: [line("L2", 39_999n), line("L3", 30_000n)],
      payments: [payment("P1", 100_000n)],
    });
    expect(r.suggestions).toEqual([]);
  });

  it("does not offer a payment the line can hold whole: that is a link", () => {
    const r = suggestPaymentSpreads({
      line: line("L1", 60_000n),
      otherLines: [line("L2", 0n)],
      payments: [payment("P1", 60_000n), payment("P2", 50_000n)],
    });
    expect(r.suggestions).toEqual([]);
  });

  it("finds three or four lines, and never more than its limit", () => {
    const others = [
      line("L2", 10_000n),
      line("L3", 10_000n),
      line("L4", 10_000n),
      line("L5", 10_000n),
    ];
    const three = suggestPaymentSpreads({
      line: line("L1", 10_000n),
      otherLines: others,
      payments: [payment("P1", 40_000n)],
    });
    expect(three.suggestions.length).toBeGreaterThan(0);
    for (const s of three.suggestions) expect(s.lines.length).toBe(BANK_SPREAD_MAX_LINES);
    const five = suggestPaymentSpreads({
      line: line("L1", 10_000n),
      otherLines: others,
      payments: [payment("P1", 50_000n)],
    });
    expect(five.suggestions).toEqual([]);
  });

  it("looks only within the booking-date window", () => {
    const at = (days: number) => {
      const d = new Date(Date.UTC(2026, 2, 10 + days));
      return d.toISOString().slice(0, 10);
    };
    const inside = suggestPaymentSpreads({
      line: line("L1", 60_000n),
      otherLines: [line("L2", 40_000n, at(BANK_SPREAD_LINE_WINDOW_DAYS))],
      payments: [payment("P1", 100_000n)],
    });
    expect(inside.suggestions).toHaveLength(1);
    const outside = suggestPaymentSpreads({
      line: line("L1", 60_000n),
      otherLines: [line("L2", 40_000n, at(BANK_SPREAD_LINE_WINDOW_DAYS + 1))],
      payments: [payment("P1", 100_000n)],
    });
    expect(outside.suggestions).toEqual([]);
  });

  it("looks within the window it is given instead, wider or narrower (ADR-0519)", () => {
    const at = (days: number) => new Date(Date.UTC(2026, 2, 10 + days)).toISOString().slice(0, 10);
    const spread = (windowDays: number | undefined, days: number) =>
      suggestPaymentSpreads({
        line: line("L1", 60_000n),
        otherLines: [line("L2", 40_000n, at(days))],
        payments: [payment("P1", 100_000n)],
        ...(windowDays !== undefined ? { windowDays } : {}),
      }).suggestions.length;
    expect(spread(undefined, 20)).toBe(0);
    expect(spread(20, 20)).toBe(1);
    expect(spread(20, 21)).toBe(0);
    expect(spread(undefined, 4)).toBe(1);
    expect(spread(3, 4)).toBe(0);
  });

  it("skips a line the payment already records, and this line when it already records it", () => {
    const r = suggestPaymentSpreads({
      line: line("L1", 60_000n),
      otherLines: [line("L2", 40_000n)],
      payments: [payment("P1", 100_000n, { recordsLines: new Set(["L2"]) })],
    });
    expect(r.suggestions).toEqual([]);
    const own = suggestPaymentSpreads({
      line: line("L1", 60_000n),
      otherLines: [line("L2", 40_000n)],
      payments: [payment("P1", 100_000n, { recordsLines: new Set(["L1"]) })],
    });
    expect(own.suggestions).toEqual([]);
  });

  it("ranks a payment the lines name first, then one account over two, then fewer lines", () => {
    const r = suggestPaymentSpreads({
      line: line("L1", 50_000n, "2026-03-10", { narrative: "TRANSFER PAY-P2 PART 1" }),
      otherLines: [
        line("L2", 50_000n, "2026-03-11", { bankAccountId: "acct-2" }),
        line("L3", 25_000n, "2026-03-11"),
        line("L4", 25_000n, "2026-03-12"),
      ],
      payments: [payment("P1", 100_000n), payment("P2", 100_000n)],
    });
    const order = r.suggestions.map((s) => [s.paymentId, s.lines.length, s.sameBankAccount]);
    // P2 is named by this line, so it leads. Each payment has a spread on one account, so neither is
    // offered its spread across two.
    expect(order).toEqual([
      ["P2", 3, true],
      ["P1", 3, true],
    ]);
    expect(r.suggestions[0]!.namedByLine).toBe(true);
    expect(r.suggestions[1]!.namedByLine).toBe(false);
  });

  it("offers a spread across bank accounts only when the payment has none on one account", () => {
    const r = suggestPaymentSpreads({
      line: line("L1", 50_000n),
      otherLines: [
        line("L2", 50_000n, "2026-03-11", { bankAccountId: "acct-2" }),
        line("L3", 20_000n),
      ],
      payments: [payment("P1", 100_000n)],
    });
    expect(r.suggestions.map((s) => [s.lines.length, s.sameBankAccount])).toEqual([[2, false]]);
    expect(r.suggestions[0]!.reason).toContain("more than one bank account");
    const both = suggestPaymentSpreads({
      line: line("L1", 50_000n),
      otherLines: [
        line("L2", 50_000n, "2026-03-11", { bankAccountId: "acct-2" }),
        line("L3", 50_000n, "2026-03-12"),
      ],
      payments: [payment("P1", 100_000n)],
    });
    expect(both.suggestions.map((s) => [s.lines.map((l) => l.lineId), s.sameBankAccount])).toEqual([
      [["L1", "L3"], true],
    ]);
  });

  it("keeps the line's own account's lines in the pool however many other accounts' lines are nearer", () => {
    // The live case of ADR-0512: dozens of open lines on other accounts booked the same day, sorted
    // ahead of this account's by id, used to fill the pool and leave only a cross-account coincidence.
    const crowd = Array.from({ length: 40 }, (_, i) =>
      line(`A${String(i).padStart(2, "0")}`, 40_000n, "2026-03-10", { bankAccountId: "acct-2" }),
    );
    const r = suggestPaymentSpreads({
      line: line("L1", 60_000n),
      otherLines: [...crowd, line("Z2", 25_000n, "2026-03-12"), line("Z3", 15_000n, "2026-03-12")],
      payments: [payment("P1", 100_000n)],
    });
    expect(r.suggestions.map((s) => [s.lines.map((l) => l.lineId), s.sameBankAccount])).toEqual([
      [["L1", "Z2", "Z3"], true],
    ]);
  });

  it("stops at its suggestion limit", () => {
    const others = Array.from({ length: 12 }, (_, i) => line(`L${(i + 2).toString()}`, 10_000n));
    const r = suggestPaymentSpreads({
      line: line("L1", 10_000n),
      otherLines: others,
      payments: [payment("P1", 20_000n)],
    });
    expect(r.suggestions).toHaveLength(BANK_SPREAD_SUGGESTION_LIMIT);
  });

  it("says which payments' search stopped at the line pool, and how many lines it left out", () => {
    // 35 lines small enough to be part of a spread of P1; only the pool's worth are looked at. P2 can
    // hold only 5 of them (the rest are larger than what is left of it), so its search is whole, and
    // P3 is a link rather than a spread, so it is not searched at all.
    const others = Array.from({ length: BANK_SPREAD_LINE_POOL + 5 }, (_, i) =>
      line(`L${(i + 2).toString().padStart(2, "0")}`, BigInt(1_000 + i)),
    );
    const r = suggestPaymentSpreads({
      line: line("L01", 50_000n),
      otherLines: [...others, line("BIG", 900_000n)],
      payments: [payment("P1", 100_000n), payment("P2", 51_004n), payment("P3", 40_000n)],
    });
    expect(r.poolCuts).toEqual([
      {
        paymentId: "P1",
        paymentNumber: "PAY-P1",
        linesSearched: BANK_SPREAD_LINE_POOL,
        linesLeftOut: 5,
      },
    ]);
  });

  it("does not report a cut when the lines left out are exactly the pool's worth", () => {
    const others = Array.from({ length: BANK_SPREAD_LINE_POOL }, (_, i) =>
      line(`L${(i + 2).toString().padStart(2, "0")}`, BigInt(1_000 + i)),
    );
    const r = suggestPaymentSpreads({
      line: line("L01", 50_000n),
      otherLines: others,
      payments: [payment("P1", 100_000n)],
    });
    expect(r.poolCuts).toEqual([]);
  });

  it("shares the budget across payments so the first ones cannot spend it all (ADR-0516)", () => {
    // Five payments whose targets no set of lines reaches, each with a full pool to walk, then the
    // one whose spread is there. With one shared counter the five spent the budget and the sixth was
    // never searched.
    const crowd = Array.from({ length: 40 }, (_, i) =>
      line(`C${String(i).padStart(2, "0")}`, BigInt(101 + i), "2026-03-12"),
    );
    const real = [line("R1", 25_000n, "2026-03-11"), line("R2", 15_000n, "2026-03-11")];
    const decoys = Array.from({ length: 5 }, (_, i) =>
      payment(`D${i}`, 60_000n + 99_999_00n + BigInt(i)),
    );
    const r = suggestPaymentSpreads({
      line: line("L1", 60_000n),
      otherLines: [...real, ...crowd],
      payments: [...decoys, payment("P1", 100_000n)],
      limits: { linePool: 30, budget: 20_000 },
    });
    expect(r.searchExhausted).toBe(true);
    expect(r.suggestions.map((sg) => [sg.paymentId, sg.lines.map((l) => l.lineId)])).toEqual([
      ["P1", ["L1", "R1", "R2"]],
    ]);
  });

  it("answers nothing for a line with nothing left", () => {
    expect(
      suggestPaymentSpreads({
        line: line("L1", 0n),
        otherLines: [line("L2", 1n)],
        payments: [payment("P1", 1n)],
      }),
    ).toEqual({ suggestions: [], searchExhausted: false, poolCuts: [] });
  });
});
