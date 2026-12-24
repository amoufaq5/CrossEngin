import { describe, expect, it } from "vitest";

import {
  fromUnits,
  guessFormat,
  splitArithmetic,
  toUnits,
  widerSearchCouldHelp,
  type LineMatchOptions,
} from "./bank-statements";

describe("split arithmetic", () => {
  it("reads amounts to the fils (ADR-0528) and refuses anything else", () => {
    expect(toUnits("12.3")).toBe(12300);
    expect(toUnits(" 100 ")).toBe(100000);
    expect(toUnits("1.234")).toBe(1234);
    expect(toUnits("1.2345")).toBeNull();
    expect(toUnits("-5")).toBeNull();
    expect(fromUnits(12300)).toBe("12.30");
    expect(fromUnits(-50)).toBe("-0.05");
    expect(fromUnits(1234)).toBe("1.234");
  });

  it("keeps a three-decimal line's running figure instead of reading it as zero", () => {
    expect(splitArithmetic(true, "100.105", ["60.100", "40.005"], "")).toEqual({
      valid: true,
      net: 100105,
      left: 0,
    });
  });

  it("counts a fee against money in and on top of money out, as the server does", () => {
    expect(splitArithmetic(true, "98.00", ["100.00"], "2.00")).toEqual({
      valid: true,
      net: 98000,
      left: 0,
    });
    expect(splitArithmetic(false, "102.00", ["100.00"], "2.00")).toEqual({
      valid: true,
      net: 102000,
      left: 0,
    });
    expect(splitArithmetic(true, "300.00", ["100.00", "150.00"], "")).toEqual({
      valid: true,
      net: 250000,
      left: 50000,
    });
    expect(splitArithmetic(true, "300.00", ["100.00", "x"], "").valid).toBe(false);
    expect(splitArithmetic(true, "10.00", ["2.00"], "2.00").valid).toBe(false);
  });

  it("still guesses a statement's format", () => {
    expect(guessFormat("s.xml", "")).toBe("camt053");
  });
});

describe("whether a wider search could help (ADR-0515)", () => {
  const base: LineMatchOptions = {
    remaining: "600.00",
    allocated: "0.00",
    matchStatus: "unmatched",
    candidates: [],
    suggestions: [],
    searchExhausted: false,
    openDocuments: [],
  };
  it("is offered only when a limit the wider search raises was reached", () => {
    expect(widerSearchCouldHelp(base)).toBe(false);
    expect(
      widerSearchCouldHelp({
        ...base,
        spreadPoolCuts: [
          { paymentId: "p", paymentNumber: null, linesSearched: 30, linesLeftOut: 2 },
        ],
      }),
    ).toBe(true);
    expect(
      widerSearchCouldHelp({
        ...base,
        combinePoolCut: { paymentsSearched: 30, paymentsLeftOut: 1 },
      }),
    ).toBe(true);
    expect(widerSearchCouldHelp({ ...base, spreadSearchExhausted: true })).toBe(true);
    expect(widerSearchCouldHelp({ ...base, combineSearchExhausted: true })).toBe(true);
    expect(widerSearchCouldHelp({ ...base, existingPaymentsTruncated: true })).toBe(true);
    // The read around the date is wider at the wide depth too (ADR-0516).
    expect(widerSearchCouldHelp({ ...base, spreadLinesTruncated: true })).toBe(true);
  });
  it("is not offered again once the answer was wide", () => {
    expect(
      widerSearchCouldHelp({ ...base, searchDepth: "wide", spreadSearchExhausted: true }),
    ).toBe(false);
  });
});
