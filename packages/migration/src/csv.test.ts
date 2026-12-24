import { describe, expect, it } from "vitest";

import {
  CSV_REFUSALS,
  DEFAULT_CSV_LIMITS,
  parseCsv,
  utf8ByteLength,
  type CsvParseResult,
} from "./csv.js";

function ok(result: CsvParseResult): Extract<CsvParseResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected a parse, got ${result.refusal}: ${result.detail}`);
  return result;
}

function refused(result: CsvParseResult): Extract<CsvParseResult, { ok: false }> {
  if (result.ok) throw new Error("expected a refusal");
  return result;
}

describe("parseCsv", () => {
  it("reads a header and rows separated by CRLF", () => {
    const r = ok(parseCsv("name,code\r\nAcme,A1\r\nBeta,B2\r\n"));
    expect(r.headers).toEqual(["name", "code"]);
    expect(r.rows).toEqual([
      { rowNumber: 2, cells: ["Acme", "A1"] },
      { rowNumber: 3, cells: ["Beta", "B2"] },
    ]);
  });

  it("accepts LF, a lone CR and no trailing newline", () => {
    expect(ok(parseCsv("a,b\n1,2")).rows).toEqual([{ rowNumber: 2, cells: ["1", "2"] }]);
    expect(ok(parseCsv("a,b\r1,2\r")).rows).toEqual([{ rowNumber: 2, cells: ["1", "2"] }]);
  });

  it("strips a UTF-8 byte order mark from the first header", () => {
    expect(ok(parseCsv("﻿name,code\nx,y\n")).headers).toEqual(["name", "code"]);
  });

  it("reads quoted cells holding commas, doubled quotes and newlines", () => {
    const r = ok(parseCsv('name,note\r\n"Acme, Inc.","said ""hi""\r\nthen left"\r\nB,""\r\n'));
    expect(r.rows[0]?.cells).toEqual(["Acme, Inc.", 'said "hi"\r\nthen left']);
    // A quoted newline does not move the numbering a spreadsheet shows.
    expect(r.rows[1]).toEqual({ rowNumber: 3, cells: ["B", ""] });
  });

  it("keeps a trailing empty cell and the whitespace around a cell", () => {
    expect(ok(parseCsv("a,b,c\n x ,y,\n")).rows[0]?.cells).toEqual([" x ", "y", ""]);
  });

  it("skips blank rows and counts them", () => {
    const r = ok(parseCsv("a,b\n\n1,2\n\n\n3,4\n"));
    expect(r.rows.map((x) => x.rowNumber)).toEqual([3, 6]);
    expect(r.blankRowsSkipped).toBe(3);
  });

  it("trims headers and refuses a blank or duplicate one, case-insensitively", () => {
    expect(ok(parseCsv(" name , code \nx,y")).headers).toEqual(["name", "code"]);
    expect(refused(parseCsv("name,,code\n1,2,3")).refusal).toBe("header_blank");
    const dup = refused(parseCsv("Name,name\n1,2"));
    expect(dup.refusal).toBe("header_duplicate");
    expect(dup.detail).toContain("columns 1 and 2");
  });

  it("refuses a row whose width differs from the header, naming its row", () => {
    const r = refused(parseCsv("a,b\n1,2\n3\n"));
    expect(r).toMatchObject({ refusal: "row_width_mismatch", rowNumber: 3 });
  });

  it("refuses an unterminated quote at the row it opened on", () => {
    expect(refused(parseCsv('a,b\n1,"open\n2,3\n'))).toMatchObject({
      refusal: "unterminated_quote",
      rowNumber: 2,
    });
  });

  it("refuses a quote inside an unquoted cell rather than guessing", () => {
    expect(refused(parseCsv('a,b\n5" pipe,2\n'))).toMatchObject({
      refusal: "quote_in_unquoted_field",
      rowNumber: 2,
    });
  });

  it("refuses text after a closing quote", () => {
    expect(refused(parseCsv('a,b\n"x"y,2\n')).refusal).toBe("text_after_closing_quote");
  });

  it("refuses an empty file and a file of blank lines", () => {
    expect(refused(parseCsv("")).refusal).toBe("empty_file");
    expect(refused(parseCsv("\n\r\n")).refusal).toBe("empty_file");
  });

  it("refuses an xlsx workbook with the remedy", () => {
    const r = refused(parseCsv("PK\u0003\u0004\u0014\u0000\u0006\u0000garbage"));
    expect(r.refusal).toBe("xlsx_not_supported");
    expect(r.detail).toContain("export the sheet as CSV");
  });

  it("refuses a semicolon- or tab-separated file", () => {
    expect(refused(parseCsv("name;code\nx;y\n")).refusal).toBe("delimiter_not_comma");
    expect(refused(parseCsv("name\tcode\nx\ty\n")).refusal).toBe("delimiter_not_comma");
  });

  it("enforces every limit by name", () => {
    const limits = { maxBytes: 64, maxRows: 2, maxColumns: 3, maxCellChars: 5 };
    expect(refused(parseCsv("a\n" + "x\n".repeat(40), limits)).refusal).toBe("too_large");
    expect(refused(parseCsv("a\n1\n2\n3\n", limits)).refusal).toBe("too_many_rows");
    expect(ok(parseCsv("a\n1\n2\n", limits)).rows).toHaveLength(2);
    expect(refused(parseCsv("a,b,c,d\n1,2,3,4\n", limits)).refusal).toBe("too_many_columns");
    expect(refused(parseCsv("a\n123456\n", limits)).refusal).toBe("cell_too_long");
    expect(refused(parseCsv('a\n"123456"\n', limits)).refusal).toBe("cell_too_long");
  });

  it("measures size in UTF-8 bytes, not characters", () => {
    expect(utf8ByteLength("é")).toBe(2);
    expect(utf8ByteLength("€")).toBe(3);
    expect(utf8ByteLength("😀")).toBe(4);
    expect(utf8ByteLength("a")).toBe(1);
  });

  it("has a test above for every refusal it can answer", () => {
    // The vocabulary is closed; a new refusal must be reachable and tested.
    expect([...CSV_REFUSALS].sort()).toEqual(
      [
        "cell_too_long",
        "delimiter_not_comma",
        "empty_file",
        "header_blank",
        "header_duplicate",
        "quote_in_unquoted_field",
        "row_width_mismatch",
        "text_after_closing_quote",
        "too_large",
        "too_many_columns",
        "too_many_rows",
        "unterminated_quote",
        "xlsx_not_supported",
      ].sort(),
    );
    expect(DEFAULT_CSV_LIMITS).toEqual({
      maxBytes: 1_048_576,
      maxRows: 2_000,
      maxColumns: 100,
      maxCellChars: 10_000,
    });
  });
});
