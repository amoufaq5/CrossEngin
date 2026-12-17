import { describe, expect, it } from "vitest";

import {
  isLosslessNumericWidening,
  numericNarrowerThanPlanned,
  NumericColumnsNarrowerThanPlanned,
  numericTypmod,
  numericWideningSql,
} from "./numeric-widening.js";

describe("numeric widening (ADR-0528)", () => {
  it("reads both format_type's spelling and a plan's", () => {
    expect(numericTypmod("numeric(16,2)")).toEqual({ precision: 16, scale: 2 });
    expect(numericTypmod("NUMERIC(17, 3)")).toEqual({ precision: 17, scale: 3 });
    expect(numericTypmod("numeric")).toBeNull();
    expect(numericTypmod("text")).toBeNull();
  });

  it("calls (16,2) → (17,3) lossless and refuses any change that loses digits", () => {
    expect(isLosslessNumericWidening("numeric(16,2)", "NUMERIC(17, 3)")).toBe(true);
    expect(isLosslessNumericWidening("numeric(13,2)", "NUMERIC(14, 3)")).toBe(true);
    // Scale grows but integer digits shrink: 99999999999999.99 would not fit.
    expect(isLosslessNumericWidening("numeric(16,2)", "NUMERIC(16, 3)")).toBe(false);
    expect(isLosslessNumericWidening("numeric(17,3)", "NUMERIC(16, 2)")).toBe(false);
    expect(isLosslessNumericWidening("numeric(16,2)", "NUMERIC(16, 2)")).toBe(false);
    expect(isLosslessNumericWidening("text", "NUMERIC(17, 3)")).toBe(false);
  });

  it("names the state in which a write would be rounded", () => {
    expect(numericNarrowerThanPlanned("numeric(16,2)", "NUMERIC(17, 3)")).toBe(true);
    expect(numericNarrowerThanPlanned("numeric(17,3)", "NUMERIC(17, 3)")).toBe(false);
    expect(numericNarrowerThanPlanned("text", "NUMERIC(17, 3)")).toBe(false);
  });

  it("renders the statement the owner's step runs, quoting the column", () => {
    expect(numericWideningSql('"public"."invoice"', "total", "NUMERIC(17, 3)")).toBe(
      'ALTER TABLE "public"."invoice" ALTER COLUMN "total" TYPE NUMERIC(17, 3);',
    );
  });

  it("refuses with the columns and the remedy", () => {
    const err = new NumericColumnsNarrowerThanPlanned(["invoice.total"], ["ALTER TABLE x;"]);
    expect(err.name).toBe("NumericColumnsNarrowerThanPlanned");
    expect(err.message).toContain("invoice.total");
    expect(err.message).toContain("operate-server column-schema");
  });
});
