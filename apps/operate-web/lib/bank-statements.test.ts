import { describe, expect, it } from "vitest";

import { fromCents, guessFormat, splitArithmetic, toCents, widerSearchCouldHelp, type LineMatchOptions } from "./bank-statements";

describe("split arithmetic", () => {
  it("reads amounts to the cent and refuses anything else", () => {
    expect(toCents("12.3")).toBe(1230);
    expect(toCents(" 100 ")).toBe(10000);
    expect(toCents("1.234")).toBeNull();
    expect(toCents("-5")).toBeNull();
    expect(fromCents(1230)).toBe("12.30");
    expect(fromCents(-5)).toBe("-0.05");
  });

  it("counts a fee against money in and on top of money out, as the server does", () => {
    expect(splitArithmetic(true, "98.00", ["100.00"], "2.00")).toEqual({ valid: true, net: 9800, left: 0 });
    expect(splitArithmetic(false, "102.00", ["100.00"], "2.00")).toEqual({ valid: true, net: 10200, left: 0 });
    expect(splitArithmetic(true, "300.00", ["100.00", "150.00"], "")).toEqual({ valid: true, net: 25000, left: 5000 });
    expect(splitArithmetic(true, "300.00", ["100.00", "x"], "").valid).toBe(false);
    expect(splitArithmetic(true, "10.00", ["2.00"], "2.00").valid).toBe(false);
  });

  it("still guesses a statement's format", () => {
    expect(guessFormat("s.xml", "")).toBe("camt053");
  });
});

describe("whether a wider search could help (ADR-0515)", () => {
  const base: LineMatchOptions = {
    remaining: "600.00", allocated: "0.00", matchStatus: "unmatched",
    candidates: [], suggestions: [], searchExhausted: false, openDocuments: [],
  };
  it("is offered only when a limit the wider search raises was reached", () => {
    expect(widerSearchCouldHelp(base)).toBe(false);
    expect(widerSearchCouldHelp({ ...base, spreadPoolCuts: [{ paymentId: "p", paymentNumber: null, linesSearched: 30, linesLeftOut: 2 }] })).toBe(true);
    expect(widerSearchCouldHelp({ ...base, combinePoolCut: { paymentsSearched: 30, paymentsLeftOut: 1 } })).toBe(true);
    expect(widerSearchCouldHelp({ ...base, spreadSearchExhausted: true })).toBe(true);
    expect(widerSearchCouldHelp({ ...base, combineSearchExhausted: true })).toBe(true);
    expect(widerSearchCouldHelp({ ...base, existingPaymentsTruncated: true })).toBe(true);
    // The read around the date is the same at both depths, so it alone offers nothing.
    expect(widerSearchCouldHelp({ ...base, spreadLinesTruncated: true })).toBe(false);
  });
  it("is not offered again once the answer was wide", () => {
    expect(widerSearchCouldHelp({ ...base, searchDepth: "wide", spreadSearchExhausted: true })).toBe(false);
  });
});
