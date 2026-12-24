import { describe, expect, it } from "vitest";

import {
  add,
  dec,
  eq,
  parseDec,
  percentOf,
  render,
  renderTrimmed,
  rescale,
  writtenScale,
} from "./decimal.js";

describe("decimal", () => {
  it("parses only plain decimal text", () => {
    expect(parseDec("10.25")).toEqual({ units: 1025n, scale: 2 });
    expect(parseDec("-0.5")).toEqual({ units: -5n, scale: 1 });
    for (const bad of ["1e3", "0x10", "", "1.", "abc", "1,5"]) expect(parseDec(bad)).toBeNull();
  });

  it("rounds half away from zero", () => {
    expect(render(rescale(dec("2.345", 3), 2))).toBe("2.35");
    expect(render(rescale(dec("-2.345", 3), 2))).toBe("-2.35");
    expect(render(rescale(dec("2.344", 3), 2))).toBe("2.34");
  });

  it("computes VAT on a taxable amount exactly", () => {
    expect(render(percentOf(dec("13.40"), dec("15")))).toBe("2.01");
    expect(render(percentOf(dec("100.00"), dec("5")))).toBe("5.00");
    expect(render(percentOf(dec("0.03"), dec("15")))).toBe("0.00");
  });

  it("adds across scales and compares by value", () => {
    expect(eq(add(dec("1.1", 1), dec("0.05", 2)), dec("1.15"))).toBe(true);
    expect(renderTrimmed(dec("10.5000", 4))).toBe("10.5");
    expect(writtenScale("1.230")).toBe(3);
  });
});
