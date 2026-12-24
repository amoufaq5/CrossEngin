import { describe, expect, it } from "vitest";

import {
  GS1_GROUP_SEPARATOR,
  gtinCheckDigitValid,
  normaliseGtin,
  parseGs1,
  ssccCheckDigitValid,
} from "./gs1.js";

const GS = GS1_GROUP_SEPARATOR;
const GTIN = "06291100012343";

describe("gtinCheckDigitValid", () => {
  it("accepts a GTIN-13 and its GTIN-14 form, and refuses a wrong check digit", () => {
    expect(gtinCheckDigitValid("4006381333931")).toBe(true);
    expect(gtinCheckDigitValid("04006381333931")).toBe(true);
    expect(gtinCheckDigitValid(GTIN)).toBe(true);
    expect(gtinCheckDigitValid("06291100012344")).toBe(false);
    expect(gtinCheckDigitValid("12345")).toBe(false);
  });

  it("pads a shorter GTIN to fourteen digits", () => {
    expect(normaliseGtin("4006381333931")).toBe("04006381333931");
  });
});

describe("ssccCheckDigitValid (AI 00, ADR-0549)", () => {
  it("accepts an 18-digit SSCC with its mod-10 check digit and refuses any other", () => {
    expect(ssccCheckDigitValid("106141411234567897")).toBe(true);
    expect(ssccCheckDigitValid("106141411234567898")).toBe(false);
    expect(ssccCheckDigitValid("10614141123456789")).toBe(false);
  });
});

describe("parseGs1", () => {
  it("reads an SSCC on its own (a case or pallet label), and refuses one with a bad check digit", () => {
    const out = parseGs1("(00)106141411234567897");
    expect(out.ok && out.element.sscc).toBe("106141411234567897");
    expect(out.ok && out.element.gtin).toBeNull();
    const bad = parseGs1("(00)106141411234567898");
    expect(bad.ok ? null : bad.refusal).toBe("gs1_sscc_check_digit");
  });

  it("reads a raw DataMatrix string, with the symbology identifier and a group separator", () => {
    const out = parseGs1(`]d201${GTIN}17270630` + `10B-123${GS}21SN0001`);
    expect(out).toEqual({
      ok: true,
      element: {
        gtin: GTIN,
        serial: "SN0001",
        batch: "B-123",
        expiry: "2027-06-30",
        expiryDayDefaulted: false,
        sscc: null,
      },
    });
  });

  it("reads the elements in any order, a serial before the batch", () => {
    const out = parseGs1(`01${GTIN}21SN9${GS}17280229` + `10L7`);
    expect(out.ok && out.element).toEqual({
      gtin: GTIN,
      serial: "SN9",
      batch: "L7",
      expiry: "2028-02-29",
      expiryDayDefaulted: false,
      sscc: null,
    });
  });

  it("reads the human-readable form printed under the symbol", () => {
    const out = parseGs1(`(01)${GTIN}(17)270630(10)B123(21)S1`);
    expect(out.ok && out.element.batch).toBe("B123");
    expect(out.ok && out.element.serial).toBe("S1");
  });

  it("reads day 00 as the month's last day and says so", () => {
    const out = parseGs1(`(01)${GTIN}(17)270200(10)B1`);
    expect(out.ok && out.element).toMatchObject({ expiry: "2027-02-28", expiryDayDefaulted: true });
  });

  it("refuses a misread GTIN, an unknown AI, a repeated AI, a bad date and an empty scan", () => {
    expect(parseGs1("(01)06291100012344")).toMatchObject({
      ok: false,
      refusal: "gs1_gtin_check_digit",
    });
    expect(parseGs1(`01${GTIN}99ABC`)).toMatchObject({ ok: false, refusal: "gs1_unknown_ai" });
    expect(parseGs1(`(10)A(10)B`)).toMatchObject({ ok: false, refusal: "gs1_ai_repeated" });
    expect(parseGs1(`(17)271340`)).toMatchObject({ ok: false, refusal: "gs1_expiry_invalid" });
    expect(parseGs1(`(17)270231`)).toMatchObject({ ok: false, refusal: "gs1_expiry_invalid" });
    expect(parseGs1("   ")).toMatchObject({ ok: false, refusal: "gs1_empty" });
    expect(parseGs1(`(10)${"X".repeat(21)}`)).toMatchObject({
      ok: false,
      refusal: "gs1_value_malformed",
    });
  });
});
