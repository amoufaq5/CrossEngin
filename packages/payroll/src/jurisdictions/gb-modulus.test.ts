import { describe, expect, it } from "vitest";

import {
  MODULUS_OUTCOME_ADMITS,
  ModulusTableInvalid,
  buildModulusTable,
  checkUkAccount,
  gbModulusTable,
  parseModulusWeightTable,
  parseSortCodeSubstitutions,
} from "./gb-modulus.js";
import { GB_MODULUS_TABLE_SOURCE, GB_VALACDOS_TEXT } from "./gb-modulus-table.js";

/**
 * Vocalink's own test cases, section 3.1 of "Validating account numbers — UK modulus checking"
 * version 9.20 (4 November 2026): number, sorting code, account number and whether it is valid.
 */
const VOCALINK_CASES: readonly (readonly [number, string, string, boolean])[] = [
  [1, "089999", "66374958", true],
  [2, "107999", "88837491", true],
  [3, "202959", "63748472", true],
  [4, "871427", "46238510", true],
  [5, "872427", "46238510", true],
  [6, "871427", "09123496", true],
  [7, "871427", "99123496", true],
  [8, "820000", "73688637", true],
  [9, "827999", "73988638", true],
  [10, "827101", "28748352", true],
  [11, "134020", "63849203", true],
  [12, "118765", "64371389", true],
  [13, "200915", "41011166", true],
  [14, "938611", "07806039", true],
  [15, "938600", "42368003", true],
  [16, "938063", "55065200", true],
  [17, "772798", "99345694", true],
  [18, "086090", "06774744", true],
  [19, "309070", "02355688", true],
  [20, "309070", "12345668", true],
  [21, "309070", "12345677", true],
  [22, "309070", "99345694", true],
  [23, "938063", "15764273", false],
  [24, "938063", "15764264", false],
  [25, "938063", "15763217", false],
  [26, "118765", "64371388", false],
  [27, "203099", "66831036", false],
  [28, "203099", "58716970", false],
  [29, "089999", "66374959", false],
  [30, "107999", "88837493", false],
  [31, "074456", "12345112", true],
  [32, "070116", "34012583", true],
  [33, "074456", "11104102", true],
  [34, "180002", "00000190", true],
];

describe("UK modulus checking (ADR-0626)", () => {
  it.each(VOCALINK_CASES)(
    "Vocalink test case %i: %s %s is valid=%s",
    (_n, sortCode, account, valid) => {
      const outcome = checkUkAccount(sortCode, account);
      expect(MODULUS_OUTCOME_ADMITS[outcome]).toBe(valid);
      // Every published case names a covered sorting code, so none may pass by being uncheckable.
      expect(outcome).not.toBe("not_checkable");
    },
  );

  it("names exception 6's foreign currency accounts rather than calling them checked", () => {
    expect(checkUkAccount("200915", "41011166")).toBe("foreign_currency");
  });

  it("presumes a sorting code no row covers to be uncheckable, not invalid", () => {
    expect(checkUkAccount("000000", "12345678")).toBe("not_checkable");
    expect(MODULUS_OUTCOME_ADMITS.not_checkable).toBe(true);
  });

  it("refuses a malformed sorting code or account number outright", () => {
    expect(checkUkAccount("08999", "66374958")).toBe("invalid");
    expect(checkUkAccount("089999", "6637495")).toBe("invalid");
    expect(checkUkAccount("08-99-99", "66374958")).toBe("invalid");
  });

  it("passes exception 14's first check without the second (Vocalink example 1)", () => {
    expect(checkUkAccount("180002", "98093517")).toBe("valid");
  });

  it("fails exception 14 when the eighth digit is not 0, 1 or 9", () => {
    expect(checkUkAccount("180002", "00000192")).toBe("invalid");
  });

  it("parses the whole shipped table, every row of it", () => {
    const table = gbModulusTable();
    const lines = GB_VALACDOS_TEXT.trim().split("\n").length;
    expect(table.rows.length).toBe(lines);
    expect(table.rows.length).toBeGreaterThan(1_000);
    expect(table.substitutions.get("938600")).toBe("938611");
    expect(GB_MODULUS_TABLE_SOURCE.version).toBe("9.20");
  });

  it("refuses a table with a malformed line rather than skipping it", () => {
    expect(() =>
      parseModulusWeightTable("010004 016715 MOD12 0 0 0 0 0 0 8 7 6 5 4 3 2 1"),
    ).toThrow(ModulusTableInvalid);
    expect(() => parseModulusWeightTable("010004 016715 MOD11 0 0 0")).toThrow(ModulusTableInvalid);
    expect(() =>
      parseModulusWeightTable("016715 010004 MOD11 0 0 0 0 0 0 8 7 6 5 4 3 2 1"),
    ).toThrow(ModulusTableInvalid);
    expect(() =>
      parseModulusWeightTable("010004 016715 MOD11 0 0 0 0 0 0 8 7 6 5 4 3 2 1 15"),
    ).toThrow(ModulusTableInvalid);
    expect(() => parseModulusWeightTable("")).toThrow(ModulusTableInvalid);
    expect(() => parseSortCodeSubstitutions("938173 93801")).toThrow(ModulusTableInvalid);
    expect(() => parseSortCodeSubstitutions("938173 938017\n938173 938018")).toThrow(
      ModulusTableInvalid,
    );
  });

  it("checks against a table a deployment supplies instead of the shipped one", () => {
    const table = buildModulusTable("089999 089999 MOD10 0 0 0 0 0 0 7 1 3 7 1 3 7 1\r\n", "");
    expect(checkUkAccount("089999", "66374958", table)).toBe("valid");
    expect(checkUkAccount("089999", "66374959", table)).toBe("invalid");
    expect(checkUkAccount("107999", "88837493", table)).toBe("not_checkable");
  });
});
