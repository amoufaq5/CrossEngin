import { describe, expect, it } from "vitest";
import { formatTaxCode, parseTaxCode } from "./gb-tax-code.js";

describe("parseTaxCode", () => {
  it("reads suffix codes with every suffix letter", () => {
    expect(parseTaxCode("1257L")).toEqual({
      kind: "suffix",
      regime: "rUK",
      number: 1257,
      suffix: "L",
      nonCumulative: false,
    });
    expect(parseTaxCode("1383M")).toMatchObject({ kind: "suffix", number: 1383, suffix: "M" });
    expect(parseTaxCode("1131N")).toMatchObject({ kind: "suffix", number: 1131, suffix: "N" });
    expect(parseTaxCode("500T")).toMatchObject({ kind: "suffix", number: 500, suffix: "T" });
  });

  it("reads 0T and refuses 0L", () => {
    expect(parseTaxCode("0T")).toMatchObject({ kind: "suffix", number: 0, suffix: "T" });
    expect(parseTaxCode("0L")).toBeNull();
    expect(parseTaxCode("01257L")).toBeNull();
  });

  it("reads Scottish and Welsh prefixes", () => {
    expect(parseTaxCode("S1257L")).toMatchObject({ regime: "scotland", number: 1257 });
    expect(parseTaxCode("C1257L")).toMatchObject({ regime: "wales", number: 1257 });
    expect(parseTaxCode("SK100")).toMatchObject({ kind: "k", regime: "scotland", number: 100 });
    expect(parseTaxCode("CBR")).toEqual({ kind: "br", regime: "wales", nonCumulative: false });
    expect(parseTaxCode("SD3")).toEqual({
      kind: "d",
      regime: "scotland",
      index: 3,
      nonCumulative: false,
    });
  });

  it("reads K, BR, D and NT codes", () => {
    expect(parseTaxCode("K475")).toEqual({
      kind: "k",
      regime: "rUK",
      number: 475,
      nonCumulative: false,
    });
    expect(parseTaxCode("BR")).toEqual({ kind: "br", regime: "rUK", nonCumulative: false });
    expect(parseTaxCode("D0")).toEqual({
      kind: "d",
      regime: "rUK",
      index: 0,
      nonCumulative: false,
    });
    expect(parseTaxCode("D1")).toEqual({
      kind: "d",
      regime: "rUK",
      index: 1,
      nonCumulative: false,
    });
    expect(parseTaxCode("NT")).toEqual({ kind: "nt", nonCumulative: false });
  });

  it("reads the week 1 / month 1 markers, with or without a space", () => {
    expect(parseTaxCode("1257L W1")).toMatchObject({ number: 1257, nonCumulative: true });
    expect(parseTaxCode("1257LM1")).toMatchObject({ nonCumulative: true });
    expect(parseTaxCode("1257L X")).toMatchObject({ nonCumulative: true });
    expect(parseTaxCode("BR M1")).toEqual({ kind: "br", regime: "rUK", nonCumulative: true });
    expect(parseTaxCode("nt w1")).toEqual({ kind: "nt", nonCumulative: true });
  });

  it("refuses what HMRC does not issue", () => {
    for (const bad of [
      "",
      "K0",
      "K0475",
      "SNT",
      "CNT",
      "1257",
      "L",
      "1257Q",
      "DX",
      "1234567L",
      "S",
      "SBRX1",
    ]) {
      expect(parseTaxCode(bad), bad).toBeNull();
    }
  });

  it("formats for a payslip", () => {
    expect(formatTaxCode(parseTaxCode("S1257L M1")!)).toBe("S1257L (week 1/month 1 basis)");
    expect(formatTaxCode(parseTaxCode("CK40")!)).toBe("CK40");
    expect(formatTaxCode(parseTaxCode("NT")!)).toBe("NT");
  });
});
