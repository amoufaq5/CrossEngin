import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { minimalWorkbook, writeTestZip } from "./test-zip.js";
import {
  DEFAULT_XLSX_LIMITS,
  columnLetters,
  displayNumber,
  formatCodeKind,
  parseCellReference,
  parseXlsx,
  serialToText,
  type XlsxParseResult,
} from "./xlsx.js";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "test-fixtures");
const fixture = (name: string): Uint8Array => new Uint8Array(readFileSync(join(FIXTURES, name)));

function ok(result: XlsxParseResult): Extract<XlsxParseResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected a parse, got ${result.refusal}: ${result.detail}`);
  return result;
}

function refused(result: XlsxParseResult): Extract<XlsxParseResult, { ok: false }> {
  if (result.ok) throw new Error("expected a refusal");
  return result;
}

const DATE_STYLES =
  '<numFmts count="1"><numFmt numFmtId="164" formatCode="dd/mm/yyyy"/></numFmts><cellXfs count="3"><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="22"/></cellXfs>';

describe("parseXlsx on files real spreadsheet programs wrote", () => {
  it("reads LibreOffice's two-sheet workbook, listing both sheets and defaulting to the first", () => {
    const r = ok(parseXlsx(fixture("libreoffice-two-sheets.xlsx")));
    expect(r.sheets.map((s) => s.name)).toEqual(["Notes", "Accounts"]);
    expect(r.sheet).toBe("Notes");
    expect(r.headers).toEqual(["This sheet is not the one imported"]);
    expect(r.rows).toEqual([]);
  });

  it("reads the chosen sheet: shared strings, numbers, dates and formulas as their calculated values", () => {
    const r = ok(parseXlsx(fixture("libreoffice-two-sheets.xlsx"), { sheet: "Accounts" }));
    expect(r.dateSystem).toBe(1900);
    expect(r.headers).toEqual([
      "Name",
      "Billing email",
      "Postal code",
      "Customer since",
      "Credit limit",
      "Legal name",
    ]);
    expect(r.rows).toEqual([
      {
        rowNumber: 2,
        cells: [
          "Acme Trading",
          "billing@acme.example",
          "11564",
          "2024-03-15",
          "2500.5",
          "Acme Trading LLC",
        ],
      },
      {
        rowNumber: 3,
        cells: [
          "Beta Supplies",
          "ap@beta.example",
          "11600",
          "1999-12-31",
          "0.3",
          "Beta Supplies FZE",
        ],
      },
    ]);
  });

  it("reads xlsxwriter's 1904-system workbook: booleans, date, date-time, time, elapsed hours, a cached formula, a blank row", () => {
    const r = ok(parseXlsx(fixture("xlsxwriter-1904.xlsx")));
    expect(r.dateSystem).toBe(1904);
    expect(r.headers).toEqual(["name", "active", "joined", "stamp", "opens", "hours", "total"]);
    expect(r.rows).toEqual([
      {
        rowNumber: 2,
        cells: ["Gamma", "true", "2026-01-02", "2026-01-02T13:45:30", "09:30:00", "1.5", "42"],
      },
      { rowNumber: 4, cells: ["Delta", "false", "", "", "", "", ""] },
    ]);
    expect(r.blankRowsSkipped).toBe(1);
  });

  it("refuses openpyxl's formula with no calculated value, naming the cell", () => {
    const r = refused(parseXlsx(fixture("openpyxl-no-cache.xlsx")));
    expect(r.refusal).toBe("formula_without_value");
    expect(r.cell).toBe("B3");
    expect(r.rowNumber).toBe(3);
  });

  it("refuses a formula whose calculated value is an error, naming the cell", () => {
    const r = refused(parseXlsx(fixture("xlsxwriter-error.xlsx")));
    expect(r.refusal).toBe("cell_error_value");
    expect(r.cell).toBe("B2");
    expect(r.detail).toContain("#DIV/0!");
  });

  it("refuses a sheet the workbook does not have and lists the ones it does", () => {
    const r = refused(parseXlsx(fixture("libreoffice-two-sheets.xlsx"), { sheet: "Customers" }));
    expect(r.refusal).toBe("sheet_unknown");
    expect(r.sheets?.map((s) => s.name)).toEqual(["Notes", "Accounts"]);
  });
});

describe("parseXlsx on hand-built workbooks", () => {
  it("reads inline strings, rich shared strings, cells with no reference, and pads a short row", () => {
    const r = ok(
      parseXlsx(
        minimalWorkbook(
          '<row r="1"><c t="inlineStr"><is><t>name</t></is></c><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row>' +
            '<row r="2"><c r="A2" t="inlineStr"><is><r><t>Ac</t></r><r><t>me</t></r></is></c></row>',
          {
            sharedStrings:
              '<si><t xml:space="preserve"> code </t></si><si><r><t>ci</t></r><r><t>ty</t></r><rPh><t>x</t></rPh></si>',
          },
        ),
      ),
    );
    expect(r.headers).toEqual(["name", "code", "city"]);
    expect(r.rows).toEqual([{ rowNumber: 2, cells: ["Acme", "", ""] }]);
  });

  it("reads the sheet that was open when the file was saved, unless it is hidden", () => {
    const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
    const ns = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
    const book = (activeTab: number, secondState: string) =>
      writeTestZip([
        {
          name: "xl/workbook.xml",
          data: `<workbook ${ns} xmlns:r="${rel}"><bookViews><workbookView activeTab="${activeTab.toString()}"/></bookViews><sheets><sheet name="First" sheetId="1" r:id="rId1"/><sheet name="Second" sheetId="2" state="${secondState}" r:id="rId2"/></sheets></workbook>`,
        },
        {
          name: "xl/_rels/workbook.xml.rels",
          data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${rel}/worksheet" Target="/xl/worksheets/sheet2.xml"/></Relationships>`,
        },
        {
          name: "xl/worksheets/sheet1.xml",
          data: `<worksheet ${ns}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>first</t></is></c></row></sheetData></worksheet>`,
        },
        {
          name: "xl/worksheets/sheet2.xml",
          data: `<worksheet ${ns}><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>second</t></is></c></row></sheetData></worksheet>`,
        },
      ]);
    expect(ok(parseXlsx(book(1, "visible"))).headers).toEqual(["second"]);
    expect(ok(parseXlsx(book(1, "hidden"))).headers).toEqual(["first"]);
    expect(ok(parseXlsx(book(0, "visible"))).headers).toEqual(["first"]);
    expect(
      ok(parseXlsx(book(0, "hidden"), { sheet: "Second" })).sheets.find((x) => x.name === "Second")
        ?.hidden,
    ).toBe(true);
  });

  it("converts date serials in the 1900 system, refusing its fictitious 29 February", () => {
    const sheet = (v: string) =>
      minimalWorkbook(
        `<row r="1"><c r="A1" t="inlineStr"><is><t>d</t></is></c></row><row r="2"><c r="A2" s="1"><v>${v}</v></c></row>`,
        {
          styles: DATE_STYLES,
        },
      );
    expect(ok(parseXlsx(sheet("1"))).rows[0]?.cells).toEqual(["1900-01-01"]);
    expect(ok(parseXlsx(sheet("59"))).rows[0]?.cells).toEqual(["1900-02-28"]);
    expect(ok(parseXlsx(sheet("61"))).rows[0]?.cells).toEqual(["1900-03-01"]);
    expect(ok(parseXlsx(sheet("45366"))).rows[0]?.cells).toEqual(["2024-03-15"]);
    const feb29 = refused(parseXlsx(sheet("60")));
    expect(feb29.refusal).toBe("date_out_of_range");
    expect(feb29.cell).toBe("A2");
    expect(refused(parseXlsx(sheet("-1"))).refusal).toBe("date_out_of_range");
  });

  it("reads a date-time format with no offset, and the 1904 system from day 0", () => {
    const wb = minimalWorkbook(
      '<row r="1"><c r="A1" t="inlineStr"><is><t>d</t></is></c></row><row r="2"><c r="A2" s="2"><v>0.5</v></c></row>',
      { styles: DATE_STYLES, workbookPr: '<workbookPr date1904="1"/>' },
    );
    expect(ok(parseXlsx(wb)).rows[0]?.cells).toEqual(["1904-01-01T12:00:00"]);
  });

  it("reads a numeric formula with a cached value and a string formula whose value is empty", () => {
    const r = ok(
      parseXlsx(
        minimalWorkbook(
          '<row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c><c r="B1" t="inlineStr"><is><t>b</t></is></c></row>' +
            '<row r="2"><c r="A2"><f>1+1</f><v>2</v></c><c r="B2" t="str"><f>""</f><v></v></c></row>',
        ),
      ),
    );
    expect(r.rows[0]?.cells).toEqual(["2", ""]);
  });

  it("shows numbers at 15 significant digits, as a spreadsheet's General format does", () => {
    const r = ok(
      parseXlsx(
        minimalWorkbook(
          '<row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c><c r="B1" t="inlineStr"><is><t>b</t></is></c><c r="C1" t="inlineStr"><is><t>c</t></is></c></row>' +
            '<row r="2"><c r="A2"><v>0.30000000000000004</v></c><c r="B2"><v>1E-3</v></c><c r="C2"><v>-0</v></c></row>',
        ),
      ),
    );
    expect(r.rows[0]?.cells).toEqual(["0.3", "0.001", "0"]);
  });

  it("refuses a value in a column with no header, naming the cell", () => {
    const r = refused(
      parseXlsx(
        minimalWorkbook(
          '<row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c></row><row r="2"><c r="C2"><v>1</v></c></row>',
        ),
      ),
    );
    expect(r.refusal).toBe("value_without_header");
    expect(r.cell).toBe("C2");
  });

  it("refuses a blank or duplicated header, naming the columns", () => {
    const blank = refused(
      parseXlsx(
        minimalWorkbook(
          '<row r="1"><c r="A1" t="inlineStr"><is><t>a</t></is></c><c r="C1" t="inlineStr"><is><t>c</t></is></c></row>',
        ),
      ),
    );
    expect(blank.refusal).toBe("header_blank");
    expect(blank.detail).toContain("column B");
    const dup = refused(
      parseXlsx(
        minimalWorkbook(
          '<row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1" t="inlineStr"><is><t>name</t></is></c></row>',
        ),
      ),
    );
    expect(dup.refusal).toBe("header_duplicate");
    expect(dup.detail).toContain("column A and column B");
  });

  it("refuses an out-of-order or malformed cell reference, and an unknown shared string", () => {
    expect(
      refused(
        parseXlsx(minimalWorkbook('<row r="1"><c r="B1"><v>1</v></c><c r="A1"><v>2</v></c></row>')),
      ).refusal,
    ).toBe("cell_reference_invalid");
    expect(
      refused(parseXlsx(minimalWorkbook('<row r="1"><c r="A2"><v>1</v></c></row>'))).refusal,
    ).toBe("cell_reference_invalid");
    expect(
      refused(parseXlsx(minimalWorkbook('<row r="1"><c r="A1" t="s"><v>5</v></c></row>'))).refusal,
    ).toBe("shared_string_unknown");
  });

  it("refuses a part carrying a DTD or an undeclared entity, rather than expanding it", () => {
    const dtd = writeTestZip([
      {
        name: "xl/workbook.xml",
        data: '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><workbook/>',
      },
    ]);
    expect(refused(parseXlsx(dtd)).refusal).toBe("part_unreadable");
    const entity = minimalWorkbook(
      '<row r="1"><c r="A1" t="inlineStr"><is><t>&lol;</t></is></c></row>',
    );
    expect(refused(parseXlsx(entity)).refusal).toBe("part_unreadable");
  });

  it("refuses an empty sheet, too many rows and too many columns", () => {
    expect(refused(parseXlsx(minimalWorkbook(""))).refusal).toBe("empty_file");
    const rows = Array.from(
      { length: 5 },
      (_, i) => `<row r="${(i + 1).toString()}"><c r="A${(i + 1).toString()}"><v>1</v></c></row>`,
    ).join("");
    const limits = { ...DEFAULT_XLSX_LIMITS, maxRows: 3, maxColumns: 2 };
    expect(refused(parseXlsx(minimalWorkbook(rows), { limits })).refusal).toBe("too_many_rows");
    expect(
      refused(parseXlsx(minimalWorkbook('<row r="1"><c r="C1"><v>1</v></c></row>'), { limits }))
        .refusal,
    ).toBe("too_many_columns");
  });

  it("refuses an old .xls or password-protected workbook, a ZIP that is not a workbook, and a file over the limit", () => {
    const ole = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0, 0, 0, 0]);
    expect(refused(parseXlsx(ole)).refusal).toBe("xls_not_supported");
    expect(refused(parseXlsx(writeTestZip([{ name: "readme.txt", data: "hi" }]))).refusal).toBe(
      "not_a_workbook",
    );
    expect(refused(parseXlsx(new TextEncoder().encode("a,b\n1,2\n"))).refusal).toBe("not_a_zip");
    expect(
      refused(parseXlsx(minimalWorkbook(""), { limits: { ...DEFAULT_XLSX_LIMITS, maxBytes: 100 } }))
        .refusal,
    ).toBe("too_large");
  });

  it("refuses a workbook bomb: a sheet that inflates past the cap", () => {
    const huge = '<row r="1"><c r="A1"><v>1</v></c></row>'.padEnd(20_000_000, " ");
    const r = refused(parseXlsx(minimalWorkbook(huge)));
    expect(r.refusal).toBe("zip_entry_too_large");
  });
});

describe("the cell vocabulary", () => {
  it("reads and writes cell references", () => {
    expect(parseCellReference("A1")).toEqual({ column: 0, row: 1 });
    expect(parseCellReference("AB12")).toEqual({ column: 27, row: 12 });
    expect(parseCellReference("XFD1048576")).toEqual({ column: 16_383, row: 1_048_576 });
    for (const bad of ["a1", "A0", "1A", "XFE1", ""])
      expect(parseCellReference(bad), bad).toBeNull();
    expect([0, 25, 26, 27, 701, 702].map(columnLetters)).toEqual([
      "A",
      "Z",
      "AA",
      "AB",
      "ZZ",
      "AAA",
    ]);
  });

  it("tells dates, date-times, times and durations from numbers by their format code", () => {
    expect(formatCodeKind("yyyy\\-mm\\-dd")).toBe("date");
    expect(formatCodeKind("mmm yyyy")).toBe("date");
    expect(formatCodeKind("dd/mm/yyyy hh:mm")).toBe("datetime");
    expect(formatCodeKind("h:mm AM/PM")).toBe("time");
    expect(formatCodeKind("mm:ss")).toBe("time");
    expect(formatCodeKind("[h]:mm")).toBe("number");
    expect(formatCodeKind('#,##0.00 "days"')).toBe("number");
    expect(formatCodeKind("[Red]0.00;[Blue]-0.00")).toBe("number");
    expect(formatCodeKind("General")).toBe("number");
  });

  it("renders serials, including milliseconds and a time-only value", () => {
    expect(serialToText(45366.5, "datetime", 1900)).toBe("2024-03-15T12:00:00");
    expect(serialToText(0.000011574074, "time", 1900)).toBe("00:00:01");
    expect(serialToText(1.5 / 86_400, "time", 1900)).toBe("00:00:01.500");
    expect(serialToText(60, "date", 1900, false)).toBe("1900-02-28");
    expect(serialToText(2_958_466, "date", 1900)).toEqual({ reason: "is past 9999-12-31" });
    expect(displayNumber(123456789012345678)).toBe("123456789012346000");
  });
});
