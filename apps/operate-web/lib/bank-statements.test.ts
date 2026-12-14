import { describe, expect, it } from "vitest";

import { fromCents, guessFormat, splitArithmetic, toCents } from "./bank-statements";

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
