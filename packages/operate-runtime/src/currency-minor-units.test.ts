import { describe, expect, it } from "vitest";

import {
  currencyMinorUnits,
  currencyMinorUnitsSupported,
  ISO_4217_MINOR_UNITS,
  ISO_4217_NO_MINOR_UNIT,
  isoMinorUnits,
  MAX_SUPPORTED_MINOR_UNITS,
  UNKNOWN_CURRENCY_MINOR_UNITS,
} from "./currency-minor-units.js";
import { LEDGER_MONEY_SCALE } from "./money.js";

describe("ISO 4217 minor units (ADR-0528)", () => {
  it("answers three for every circulating thousandths currency", () => {
    for (const code of ["BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"])
      expect(isoMinorUnits(code), code).toBe(3);
  });

  it("answers zero for the no-minor-unit currencies and two for the rest of the Gulf", () => {
    for (const code of ["JPY", "KRW", "VND", "CLP", "ISK"])
      expect(isoMinorUnits(code), code).toBe(0);
    for (const code of ["AED", "SAR", "QAR", "EGP", "USD", "EUR", "GBP"])
      expect(isoMinorUnits(code), code).toBe(2);
  });

  it("normalises the code it is given and answers null for what ISO does not list", () => {
    expect(isoMinorUnits(" kwd ")).toBe(3);
    expect(isoMinorUnits("XAU")).toBeNull();
    expect(isoMinorUnits("XBT")).toBeNull();
    expect(isoMinorUnits("")).toBeNull();
    expect(isoMinorUnits(42)).toBeNull();
  });

  it("books an unlisted code at the two places every amount had before", () => {
    expect(UNKNOWN_CURRENCY_MINOR_UNITS).toBe(2);
    expect(currencyMinorUnits("XBT")).toBe(2);
    expect(currencyMinorUnits(undefined)).toBe(2);
    expect(currencyMinorUnits("KWD")).toBe(3);
  });

  it("holds the ledger's scale to the widest minor unit it supports, and refuses CLF and UYW", () => {
    expect(MAX_SUPPORTED_MINOR_UNITS).toBe(LEDGER_MONEY_SCALE);
    expect(currencyMinorUnitsSupported("CLF")).toBe(false);
    expect(currencyMinorUnitsSupported("UYW")).toBe(false);
    expect(currencyMinorUnitsSupported("KWD")).toBe(true);
    expect(currencyMinorUnitsSupported("JPY")).toBe(true);
  });

  it("lists no code both with and without a minor unit, and every code as three upper-case letters", () => {
    for (const code of ISO_4217_NO_MINOR_UNIT)
      expect(ISO_4217_MINOR_UNITS.has(code), code).toBe(false);
    for (const [code, places] of ISO_4217_MINOR_UNITS) {
      expect(code, code).toMatch(/^[A-Z]{3}$/);
      expect([0, 2, 3, 4], code).toContain(places);
    }
    expect(ISO_4217_MINOR_UNITS.size).toBeGreaterThan(150);
  });
});
