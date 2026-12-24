/**
 * A dependency-free RFC 4180 reader for the one source kind a person can produce from any
 * spreadsheet (ADR-0497). Strict where the RFC is strict and the leniency would be a guess: a quote
 * inside an unquoted field, text after a closing quote and a row whose width differs from the
 * header are each refused by name with the spreadsheet row they were found on, rather than read one
 * of the several ways a spreadsheet program might have meant them.
 *
 * Accepted beyond the RFC, because every mainstream exporter produces them: a leading UTF-8 byte
 * order mark (Excel's "CSV UTF-8"), LF or a lone CR as well as CRLF between records, and blank
 * records, which are skipped and counted rather than refused. A file starting with a ZIP signature is
 * an Excel workbook, which `xlsx.ts` reads (ADR-0585) and this reader does not, so it is refused here
 * with that remedy; the bank statement import, which reads CSV alone, keeps the "export as CSV" one.
 */

/** The bounds one import is held to. Each is said in the refusal that enforces it. */
export interface CsvLimits {
  /** The file's size in UTF-8 bytes. */
  readonly maxBytes: number;
  /** Data rows, not counting the header or skipped blank rows. */
  readonly maxRows: number;
  readonly maxColumns: number;
  /** One cell's length in characters. */
  readonly maxCellChars: number;
}

export const DEFAULT_CSV_LIMITS: CsvLimits = {
  maxBytes: 1_048_576,
  maxRows: 2_000,
  maxColumns: 100,
  maxCellChars: 10_000,
};

export const CSV_REFUSALS = [
  "empty_file",
  "xlsx_not_supported",
  "delimiter_not_comma",
  "too_large",
  "too_many_rows",
  "too_many_columns",
  "cell_too_long",
  "unterminated_quote",
  "quote_in_unquoted_field",
  "text_after_closing_quote",
  "header_blank",
  "header_duplicate",
  "row_width_mismatch",
] as const;
export type CsvRefusal = (typeof CSV_REFUSALS)[number];

export interface CsvRow {
  /** The row's number as a spreadsheet shows it: the header is row 1, the first data row is 2. */
  readonly rowNumber: number;
  readonly cells: readonly string[];
}

export type CsvParseResult =
  | {
      readonly ok: true;
      readonly headers: readonly string[];
      readonly rows: readonly CsvRow[];
      readonly blankRowsSkipped: number;
    }
  | {
      readonly ok: false;
      readonly refusal: CsvRefusal;
      readonly detail: string;
      /** The spreadsheet row the refusal was found on, when it is about one row. */
      readonly rowNumber: number | null;
    };

const BOM = "﻿";
const ZIP_SIGNATURE = "PK\u0003\u0004";

/** UTF-8 length without allocating an encoded copy; a lone surrogate counts as the 3 bytes U+FFFD takes. */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

function refuse(
  refusal: CsvRefusal,
  detail: string,
  rowNumber: number | null = null,
): CsvParseResult {
  return { ok: false, refusal, detail, rowNumber };
}

/** A record is blank when it is one empty cell: what an empty line, or trailing newlines, read as. */
function isBlankRecord(cells: readonly string[]): boolean {
  return cells.length === 1 && cells[0] === "";
}

export function parseCsv(input: string, limits: CsvLimits = DEFAULT_CSV_LIMITS): CsvParseResult {
  const bytes = utf8ByteLength(input);
  if (bytes > limits.maxBytes) {
    return refuse(
      "too_large",
      `the file is ${bytes.toString()} bytes; the limit is ${limits.maxBytes.toString()}`,
    );
  }
  if (input.startsWith(ZIP_SIGNATURE)) {
    return refuse(
      "xlsx_not_supported",
      "this looks like an Excel workbook (.xlsx); save or export the sheet as CSV (comma-separated) and import that",
    );
  }
  const text = input.startsWith(BOM) ? input.slice(BOM.length) : input;

  const records: { rowNumber: number; cells: string[] }[] = [];
  let cells: string[] = [];
  let cell = "";
  let i = 0;
  // A record's number is the count of records begun, so a quoted newline inside a cell does not
  // move the numbering a spreadsheet would show.
  let recordNumber = 1;
  let atFieldStart = true;

  const endField = (): CsvParseResult | null => {
    if (cell.length > limits.maxCellChars) {
      return refuse(
        "cell_too_long",
        `a cell is ${cell.length.toString()} characters; the limit is ${limits.maxCellChars.toString()}`,
        recordNumber,
      );
    }
    cells.push(cell);
    cell = "";
    atFieldStart = true;
    return null;
  };
  const endRecord = (): CsvParseResult | null => {
    const refused = endField();
    if (refused !== null) return refused;
    records.push({ rowNumber: recordNumber, cells });
    cells = [];
    recordNumber++;
    return null;
  };

  while (i < text.length) {
    const ch = text[i];
    if (atFieldStart && ch === '"') {
      // A quoted field: runs to the quote not followed by another quote.
      const start = recordNumber;
      i++;
      let closed = false;
      while (i < text.length) {
        const c = text[i];
        if (c === '"') {
          if (text[i + 1] === '"') {
            cell += '"';
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        cell += c;
        if (cell.length > limits.maxCellChars) {
          return refuse(
            "cell_too_long",
            `a cell exceeds ${limits.maxCellChars.toString()} characters`,
            start,
          );
        }
        i++;
      }
      if (!closed) {
        return refuse(
          "unterminated_quote",
          "a quoted cell is never closed; every opening quote needs a closing one",
          start,
        );
      }
      atFieldStart = false;
      const after = text[i];
      if (after !== undefined && after !== "," && after !== "\r" && after !== "\n") {
        return refuse(
          "text_after_closing_quote",
          "a quoted cell is followed by more text before the next comma",
          recordNumber,
        );
      }
      continue;
    }
    if (ch === ",") {
      const refused = endField();
      if (refused !== null) return refused;
      i++;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      const refused = endRecord();
      if (refused !== null) return refused;
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    if (ch === '"') {
      return refuse(
        "quote_in_unquoted_field",
        'a cell contains a quote but is not itself quoted; a spreadsheet exporter writes such a cell as "…""…"',
        recordNumber,
      );
    }
    cell += ch;
    atFieldStart = false;
    i++;
  }
  // The last record, unless the text was empty or ended on a newline, which already closed it: those
  // are the only two states with nothing begun since the last record.
  if (!(atFieldStart && cells.length === 0 && cell === "")) {
    const refused = endRecord();
    if (refused !== null) return refused;
  }

  const nonBlank = records.filter((r) => !isBlankRecord(r.cells));
  const header = nonBlank[0];
  if (header === undefined) return refuse("empty_file", "the file has no header row");
  if (header.cells.length > limits.maxColumns) {
    return refuse(
      "too_many_columns",
      `the header has ${header.cells.length.toString()} columns; the limit is ${limits.maxColumns.toString()}`,
      header.rowNumber,
    );
  }
  if (header.cells.length === 1 && /[;\t|]/.test(header.cells[0] ?? "")) {
    return refuse(
      "delimiter_not_comma",
      "the header is one column holding a semicolon, tab or bar; only comma-separated files are read, so export the sheet as CSV with commas",
      header.rowNumber,
    );
  }
  const headers = header.cells.map((h) => h.trim());
  const seen = new Map<string, number>();
  for (let c = 0; c < headers.length; c++) {
    const h = headers[c] ?? "";
    if (h === "") {
      return refuse("header_blank", `column ${(c + 1).toString()} has no header`, header.rowNumber);
    }
    const prior = seen.get(h.toLowerCase());
    if (prior !== undefined) {
      return refuse(
        "header_duplicate",
        `columns ${(prior + 1).toString()} and ${(c + 1).toString()} are both headed ${JSON.stringify(h)}`,
        header.rowNumber,
      );
    }
    seen.set(h.toLowerCase(), c);
  }

  const rows: CsvRow[] = [];
  for (const record of nonBlank.slice(1)) {
    if (record.cells.length !== headers.length) {
      return refuse(
        "row_width_mismatch",
        `the row has ${record.cells.length.toString()} cells and the header has ${headers.length.toString()}`,
        record.rowNumber,
      );
    }
    rows.push({ rowNumber: record.rowNumber, cells: record.cells });
    if (rows.length > limits.maxRows) {
      return refuse(
        "too_many_rows",
        `the file has more than ${limits.maxRows.toString()} data rows; split it and import the parts one after another`,
      );
    }
  }
  return { ok: true, headers, rows, blankRowsSkipped: records.length - nonBlank.length };
}
