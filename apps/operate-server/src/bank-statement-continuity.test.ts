import { describe, expect, it } from "vitest";

import {
  STATEMENT_CONTINUITIES,
  chainOrder,
  inUncoveredDays,
  statementChain,
  type StatementLink,
} from "./bank-statement-continuity.js";

const link = (
  id: string,
  openingDate: string | null,
  opening: bigint | null,
  closingDate: string,
  closing: bigint,
  createdAt: string | null = null,
  openingBasis: StatementLink["openingBasis"] = null,
): StatementLink => ({
  id,
  reference: id,
  openingDate,
  openingBasis,
  openingUnits: opening,
  closingDate,
  closingUnits: closing,
  createdAt,
});

describe("statementChain (ADR-0599)", () => {
  it("chains statements whose opening is the previous closing, dated the same day (PRCD) or the next (OPBD)", () => {
    const chain = statementChain([
      link("c", "2026-12-11", 300n, "2026-12-12", 400n),
      link("a", "2026-12-08", 100n, "2026-12-09", 200n),
      // PRCD: dated on the previous statement's closing date.
      link("b", "2026-12-09", 200n, "2026-12-10", 300n),
    ]);
    expect(chain.map((e) => [e.statement.id, e.continuity, e.uncoveredDays])).toEqual([
      ["a", "first", 0],
      ["b", "continuous", 0],
      // OPBD: dated on its own first day, the day after the previous one closed.
      ["c", "continuous", 0],
    ]);
  });

  it("calls a different opening balance a break, signed as the movement no statement carries", () => {
    const [, b] = statementChain([
      link("a", "2026-12-01", 0n, "2026-12-09", 1_000_000n),
      link("b", "2026-12-12", 1_250_000n, "2026-12-14", 1_300_000n),
    ]);
    expect(b).toMatchObject({
      continuity: "balance_break",
      breakUnits: 250_000n,
      uncoveredDays: 2,
      uncoveredFrom: "2026-12-10",
      uncoveredTo: "2026-12-11",
    });
  });

  it("calls whole days between two statements that do chain a date gap, and names them", () => {
    const [, b] = statementChain([
      link("a", "2026-12-01", 0n, "2026-12-04", 50n),
      link("b", "2026-12-07", 50n, "2026-12-08", 60n),
    ]);
    expect(b).toMatchObject({
      continuity: "date_gap",
      breakUnits: null,
      uncoveredDays: 2,
      uncoveredFrom: "2026-12-05",
    });
    expect(inUncoveredDays(b!, "2026-12-06")).toBe(true);
    expect(inUncoveredDays(b!, "2026-12-07")).toBe(false);
    expect(inUncoveredDays(b!, "2026-12-04")).toBe(false);
  });

  it("judges a recorded basis exactly, where an unrecorded one keeps its one-day tolerance (ADR-0624)", () => {
    // PRCD dated on the previous closing date: the same chain.
    const [, prcdSame] = statementChain([
      link("a", "2026-12-01", 0n, "2026-12-04", 50n),
      link("b", "2026-12-04", 50n, "2026-12-08", 60n, null, "previous_closing"),
    ]);
    expect(prcdSame).toMatchObject({ continuity: "continuous", uncoveredDays: 0 });
    // PRCD dated a day later says a statement closed on 12-05 that was never imported.
    const [, prcdLate] = statementChain([
      link("a", "2026-12-01", 0n, "2026-12-04", 50n),
      link("b", "2026-12-05", 50n, "2026-12-08", 60n, null, "previous_closing"),
    ]);
    expect(prcdLate).toMatchObject({
      continuity: "date_gap",
      uncoveredDays: 1,
      uncoveredFrom: "2026-12-05",
    });
    // OPBD the day after the previous closing: continuous; unrecorded: the same, tolerantly.
    for (const basis of ["opening_day", null] as const) {
      const [, next] = statementChain([
        link("a", "2026-12-01", 0n, "2026-12-04", 50n),
        link("b", "2026-12-05", 50n, "2026-12-08", 60n, null, basis),
      ]);
      expect(next, String(basis)).toMatchObject({ continuity: "continuous", uncoveredDays: 0 });
    }
  });

  it("cannot check a statement that states no opening balance, and says so", () => {
    const [, b] = statementChain([
      link("a", null, null, "2026-12-04", 50n),
      link("b", null, null, "2026-12-08", 60n),
    ]);
    expect(b).toMatchObject({ continuity: "opening_unstated", uncoveredDays: 0 });
  });

  it("orders two pages closing on one date by opening date, then by import order", () => {
    // An MT940 interim page (:62M:) and the final page share a closing date.
    const ordered = chainOrder([
      link("p2", "2026-12-09", 150n, "2026-12-09", 200n, "2026-12-13T10:00:01Z"),
      link("p1", "2026-12-09", 100n, "2026-12-09", 150n, "2026-12-13T10:00:00Z"),
    ]);
    expect(ordered.map((s) => s.id)).toEqual(["p1", "p2"]);
    expect(statementChain(ordered).map((e) => e.continuity)).toEqual(["first", "continuous"]);
  });

  it("names five continuities", () => {
    expect(STATEMENT_CONTINUITIES).toEqual([
      "first",
      "continuous",
      "balance_break",
      "date_gap",
      "opening_unstated",
    ]);
  });
});
