import { XmlParseError, parseXml, type XmlElement } from "@crossengin/xml";

import { DEFAULT_CSV_LIMITS, type CsvLimits } from "./csv.js";
import { checkHeaders, type TabularRow } from "./tabular.js";
import { ZIP_REFUSALS, ZipRefused, openZip, type ZipArchive, type ZipLimits } from "./zip.js";

/**
 * An Excel workbook (`.xlsx`) reader for imports, with no dependency (ADR-0585): the ZIP container is
 * opened by `zip.ts`, and the four parts a sheet's values need — the workbook, its relationships, the
 * shared strings and the styles — plus the chosen sheet are read with `@crossengin/xml`, which refuses
 * DTDs, entities other than the five predefined ones, comments and processing instructions. Its
 * output is the header and rows a CSV produces, so everything downstream is one code path.
 *
 * **What a cell becomes**, chosen to be what the person sees in the program, and said here once:
 * - a shared or inline string is its text (rich text runs joined, phonetic runs dropped);
 * - a number is the value at **15 significant digits**, which is what a spreadsheet displays in its
 *   General format — the file can hold `0.30000000000000004` for `=0.1+0.2`, and the person saw 0.3;
 * - a boolean is `true` or `false`;
 * - a number whose cell format is a **date** becomes `YYYY-MM-DD`, a date-and-time format
 *   `YYYY-MM-DDTHH:MM:SS` (with `.sss` only when there are milliseconds) and **no offset**, because a
 *   spreadsheet stores a wall-clock time with no zone and adding one would assert a fact the file
 *   does not hold; a time-only format becomes `HH:MM:SS`. An elapsed-time format (`[h]:mm`) is a
 *   duration and stays a number. Both date systems are read, 1900 (with its fictitious 29 February,
 *   which is refused by name) and 1904;
 * - a formula is its **cached** value. A formula with none — written by a program that does not
 *   calculate, which is what a library-generated file usually is — is refused naming the cell, since
 *   computing it here would be a spreadsheet engine; an error value (`#DIV/0!`) is refused the same way.
 *
 * **The sheet**: the one that was open when the file was saved (the workbook's active tab), if it is
 * a visible worksheet, else the first visible worksheet, unless one is named. Every sheet is listed in
 * the result, so a person can pick another. **The header** is the first row holding any value; a value in
 * a column past the last header is refused naming its cell rather than dropped. Rows a spreadsheet
 * leaves out of the file are blank rows, counted between the header and the last data row.
 */

export interface XlsxLimits extends CsvLimits {
  /** The `.xlsx` file's own size; `maxBytes` here is the same figure, kept for the shared shape. */
  readonly zip: ZipLimits;
}

export const DEFAULT_XLSX_LIMITS: XlsxLimits = {
  ...DEFAULT_CSV_LIMITS,
  maxBytes: 4_194_304,
  zip: {
    maxArchiveBytes: 4_194_304,
    maxEntries: 10_000,
    maxEntryBytes: 16_777_216,
    maxTotalInflatedBytes: 50_331_648,
  },
};

export const XLSX_REFUSALS = [
  "empty_file",
  "too_large",
  "xls_not_supported",
  "not_a_workbook",
  "part_missing",
  "part_unreadable",
  "sheet_unknown",
  "sheet_not_worksheet",
  "cell_reference_invalid",
  "shared_string_unknown",
  "formula_without_value",
  "cell_error_value",
  "number_unreadable",
  "date_out_of_range",
  "value_without_header",
  "too_many_rows",
  "too_many_columns",
  "cell_too_long",
  "header_blank",
  "header_duplicate",
  ...ZIP_REFUSALS,
] as const;
export type XlsxRefusal = (typeof XLSX_REFUSALS)[number];

export interface XlsxSheet {
  readonly name: string;
  /** `worksheet` holds cells; a chart sheet does not. */
  readonly kind: "worksheet" | "chartsheet" | "other";
  readonly hidden: boolean;
}

export type XlsxParseResult =
  | {
      readonly ok: true;
      readonly sheets: readonly XlsxSheet[];
      readonly sheet: string;
      readonly dateSystem: 1900 | 1904;
      readonly headers: readonly string[];
      readonly rows: readonly TabularRow[];
      readonly blankRowsSkipped: number;
    }
  | {
      readonly ok: false;
      readonly refusal: XlsxRefusal;
      readonly detail: string;
      readonly rowNumber: number | null;
      /** The cell the refusal is about, as `A1`, when it is about one. */
      readonly cell: string | null;
      /** The sheets the workbook holds, when the workbook itself was readable. */
      readonly sheets: readonly XlsxSheet[] | null;
    };

export interface XlsxParseOptions {
  /** The sheet to read, by its name; absent reads the active sheet, else the first visible worksheet. */
  readonly sheet?: string;
  readonly limits?: XlsxLimits;
}

class XlsxRefused extends Error {
  constructor(
    readonly refusal: XlsxRefusal,
    readonly detail: string,
    readonly cell: string | null = null,
    readonly rowNumber: number | null = null,
  ) {
    super(detail);
  }
}

const XML_MAX_DEPTH = 32;
const OLE_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const REL_OFFICE_DOCUMENT = "/officeDocument";
const REL_WORKSHEET = "/worksheet";
const REL_CHARTSHEET = "/chartsheet";
const MS_PER_DAY = 86_400_000;
/** 9999-12-31, the last date a spreadsheet represents, in the 1900 system. */
const MAX_SERIAL_1900 = 2_958_465;

/** The element's name without its namespace prefix: some writers prefix SpreadsheetML (`x:c`). */
function local(name: string): string {
  const colon = name.indexOf(":");
  return colon < 0 ? name : name.slice(colon + 1);
}

function kids(node: XmlElement, name?: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (const c of node.children)
    if (c.kind === "element" && (name === undefined || local(c.name) === name)) out.push(c);
  return out;
}

function kid(node: XmlElement, name: string): XmlElement | null {
  return kids(node, name)[0] ?? null;
}

/** An attribute by local name, so `r:id` and an unprefixed `id` are not confused only if both exist. */
function attribute(node: XmlElement, name: string): string | null {
  for (const a of node.attributes) if (a.name === name) return a.value;
  for (const a of node.attributes)
    if (!a.name.startsWith("xmlns") && local(a.name) === name) return a.value;
  return null;
}

function text(node: XmlElement | null): string {
  if (node === null) return "";
  let out = "";
  for (const c of node.children) out += c.kind === "text" ? c.value : "";
  return out;
}

/** A string item's text: its `<t>`, or its rich runs' `<t>`s joined; phonetic `<rPh>` runs are hints, not text. */
function stringItemText(si: XmlElement): string {
  const t = kid(si, "t");
  if (t !== null) return text(t);
  let out = "";
  for (const r of kids(si, "r")) out += text(kid(r, "t"));
  return out;
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function readPart(zip: ZipArchive, path: string, required: true): XmlElement;
function readPart(zip: ZipArchive, path: string, required: false): XmlElement | null;
function readPart(zip: ZipArchive, path: string, required: boolean): XmlElement | null {
  const bytes = zip.read(path);
  if (bytes === null) {
    if (required) throw new XlsxRefused("part_missing", `the workbook has no ${path}`);
    return null;
  }
  try {
    return parseXml(decode(bytes), { maxDepth: XML_MAX_DEPTH });
  } catch (err) {
    if (err instanceof XmlParseError)
      throw new XlsxRefused(
        "part_unreadable",
        `${path} is not XML this import reads: ${err.message}`,
      );
    throw err;
  }
}

/** Resolves a relationship target against the part that holds the relationship (`xl/workbook.xml`). */
function resolveTarget(base: string, target: string): string | null {
  const parts = target.startsWith("/") ? [] : base.split("/").slice(0, -1);
  for (const seg of target.replace(/^\//, "").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/");
}

interface Relationship {
  readonly target: string;
  readonly type: string;
}

function relationships(
  zip: ZipArchive,
  relsPath: string,
  basePart: string,
): Map<string, Relationship> {
  const out = new Map<string, Relationship>();
  const root = readPart(zip, relsPath, false);
  if (root === null) return out;
  for (const rel of kids(root, "Relationship")) {
    const id = attribute(rel, "Id");
    const target = attribute(rel, "Target");
    if (id === null || target === null || attribute(rel, "TargetMode") === "External") continue;
    const resolved = resolveTarget(basePart, target);
    if (resolved !== null) out.set(id, { target: resolved, type: attribute(rel, "Type") ?? "" });
  }
  return out;
}

/** `A1` → zero-based column and the row number; null when it is not a cell reference. */
export function parseCellReference(
  ref: string,
): { readonly column: number; readonly row: number } | null {
  const m = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(ref);
  if (m === null) return null;
  let column = 0;
  for (const ch of m[1] ?? "") column = column * 26 + (ch.charCodeAt(0) - 64);
  if (column > 16_384) return null;
  return { column: column - 1, row: Number(m[2]) };
}

export function columnLetters(index: number): string {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

// ---- number formats ------------------------------------------------------------------------------

export type NumberFormatKind = "number" | "date" | "datetime" | "time";

/** Built-in format ids that are dates or times. 27–36 and 50–58 are the East Asian locales' dates. */
const BUILTIN_FORMAT_KIND: ReadonlyMap<number, NumberFormatKind> = new Map([
  [14, "date"],
  [15, "date"],
  [16, "date"],
  [17, "date"],
  [18, "time"],
  [19, "time"],
  [20, "time"],
  [21, "time"],
  [22, "datetime"],
  [45, "time"],
  [46, "number"], // [h]:mm:ss — elapsed, a duration
  [47, "time"],
  ...[27, 28, 29, 30, 31, 34, 35, 36, 50, 51, 52, 53, 54, 57, 58].map(
    (id) => [id, "date"] as const,
  ),
  ...[32, 33, 55, 56].map((id) => [id, "time"] as const),
]);

/**
 * What a custom format code displays. Its first section is read with quoted text, escapes, fill and
 * padding characters, colour and locale brackets removed; an elapsed bracket (`[h]`) makes it a
 * duration. `m` alone is a month (`mmm yyyy`); beside an hour or a second it is a minute.
 */
export function formatCodeKind(code: string): NumberFormatKind {
  const first = (code.split(";")[0] ?? "").toLowerCase();
  if (/\[(h+|m+|s+)\]/.test(first)) return "number";
  const stripped = first
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/[_*]./g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/am\/pm|a\/p/g, "")
    .replace(/general/g, "");
  const hasDay = /[dy]/.test(stripped);
  const hasClock = /[hs]/.test(stripped);
  const hasDate = hasDay || (/m/.test(stripped) && !hasClock);
  if (hasDate && hasClock) return "datetime";
  if (hasDate) return "date";
  if (hasClock) return "time";
  return "number";
}

/** The display kind of each cell style index (`c/@s`), from `styles.xml`. */
function styleKinds(styles: XmlElement | null): NumberFormatKind[] {
  if (styles === null) return [];
  const custom = new Map<number, string>();
  const numFmts = kid(styles, "numFmts");
  if (numFmts !== null) {
    for (const f of kids(numFmts, "numFmt")) {
      const id = Number(attribute(f, "numFmtId"));
      const code = attribute(f, "formatCode");
      if (Number.isInteger(id) && code !== null) custom.set(id, code);
    }
  }
  const cellXfs = kid(styles, "cellXfs");
  if (cellXfs === null) return [];
  return kids(cellXfs, "xf").map((xf) => {
    const id = Number(attribute(xf, "numFmtId") ?? "0");
    const code = custom.get(id);
    if (code !== undefined) return formatCodeKind(code);
    return BUILTIN_FORMAT_KIND.get(id) ?? "number";
  });
}

// ---- values ------------------------------------------------------------------------------------

/** A number as a spreadsheet's General format shows it: 15 significant digits, no trailing zeros. */
export function displayNumber(value: number): string {
  if (Object.is(value, -0)) return "0";
  return Number(value.toPrecision(15)).toString();
}

function pad(n: number, width = 2): string {
  return n.toString().padStart(width, "0");
}

/**
 * A date serial as the text the module comment describes, or a refusal reason. 1900: day 1 is
 * 1900-01-01 and day 60 is 1900-02-29, a date that never existed (kept for Lotus 1-2-3), so days
 * after it are one less than their count from 1899-12-31. 1904: day 0 is 1904-01-01.
 */
export function serialToText(
  serial: number,
  kind: Exclude<NumberFormatKind, "number">,
  dateSystem: 1900 | 1904,
  leapBugCompatible = true,
): string | { readonly reason: string } {
  if (!Number.isFinite(serial) || serial < 0)
    return { reason: "is negative, which no date or time is" };
  const whole = Math.floor(serial);
  const fraction = serial - whole;
  let ms = Math.round(fraction * MS_PER_DAY);
  let days = whole;
  if (ms >= MS_PER_DAY) {
    ms -= MS_PER_DAY;
    days += 1;
  }
  const clock = (): string => {
    const h = Math.floor(ms / 3_600_000);
    const m = Math.floor((ms % 3_600_000) / 60_000);
    const s = Math.floor((ms % 60_000) / 1000);
    const milli = ms % 1000;
    return `${pad(h)}:${pad(m)}:${pad(s)}${milli > 0 ? `.${pad(milli, 3)}` : ""}`;
  };
  if (kind === "time") return clock();
  let epochMs: number;
  if (dateSystem === 1904) {
    if (days > MAX_SERIAL_1900 - 1462) return { reason: "is past 9999-12-31" };
    epochMs = Date.UTC(1904, 0, 1) + days * MS_PER_DAY;
  } else if (!leapBugCompatible) {
    // LibreOffice's `dateCompatibility="false"`: one proleptic count from 1899-12-30, no 29 February.
    if (days > MAX_SERIAL_1900) return { reason: "is past 9999-12-31" };
    epochMs = Date.UTC(1899, 11, 30) + days * MS_PER_DAY;
  } else {
    if (days === 0)
      return { reason: "is day 0, which a spreadsheet shows as 1900-01-00 and is no date" };
    if (days === 60) return { reason: "is 1900-02-29, a date that does not exist" };
    if (days > MAX_SERIAL_1900) return { reason: "is past 9999-12-31" };
    epochMs = Date.UTC(1899, 11, days < 60 ? 31 : 30) + days * MS_PER_DAY;
  }
  const d = new Date(epochMs);
  const date = `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return kind === "date" ? date : `${date}T${clock()}`;
}

interface CellContext {
  readonly shared: readonly string[];
  readonly styles: readonly NumberFormatKind[];
  readonly dateSystem: 1900 | 1904;
  readonly leapBugCompatible: boolean;
}

function cellValue(c: XmlElement, ref: string, row: number, ctx: CellContext): string {
  const type = attribute(c, "t") ?? "n";
  const formula = kid(c, "f");
  const v = kid(c, "v");
  const raw = v === null ? null : text(v);
  if (type === "inlineStr") {
    const is = kid(c, "is");
    return is === null ? "" : stringItemText(is);
  }
  const stringTyped = type === "str" || type === "s";
  if (formula !== null && (raw === null || (raw === "" && !stringTyped))) {
    throw new XlsxRefused(
      "formula_without_value",
      `cell ${ref} holds a formula with no calculated value saved; open the file in a spreadsheet program, let it calculate, save, and import again`,
      ref,
      row,
    );
  }
  if (raw === null) return "";
  switch (type) {
    case "s": {
      const index = Number(raw);
      const s = Number.isInteger(index) ? ctx.shared[index] : undefined;
      if (s === undefined)
        throw new XlsxRefused(
          "shared_string_unknown",
          `cell ${ref} names shared string ${raw}, which the workbook does not have`,
          ref,
          row,
        );
      return s;
    }
    case "str":
    case "d":
      return raw;
    case "b":
      if (raw === "1" || raw.toLowerCase() === "true") return "true";
      if (raw === "0" || raw.toLowerCase() === "false") return "false";
      throw new XlsxRefused(
        "number_unreadable",
        `cell ${ref} is a boolean holding ${JSON.stringify(raw)}`,
        ref,
        row,
      );
    case "e":
      throw new XlsxRefused(
        "cell_error_value",
        `cell ${ref} holds the error ${raw}; fix it in the spreadsheet, save, and import again`,
        ref,
        row,
      );
    case "n": {
      if (raw.trim() === "") return "";
      const n = Number(raw);
      if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(raw.trim()) || !Number.isFinite(n)) {
        throw new XlsxRefused(
          "number_unreadable",
          `cell ${ref} is a number holding ${JSON.stringify(raw)}`,
          ref,
          row,
        );
      }
      const style = Number(attribute(c, "s") ?? "0");
      const kind = ctx.styles[Number.isInteger(style) ? style : 0] ?? "number";
      if (kind === "number") return displayNumber(n);
      const out = serialToText(n, kind, ctx.dateSystem, ctx.leapBugCompatible);
      if (typeof out !== "string")
        throw new XlsxRefused(
          "date_out_of_range",
          `cell ${ref} is formatted as a date but its value ${out.reason}`,
          ref,
          row,
        );
      return out;
    }
    default:
      throw new XlsxRefused(
        "number_unreadable",
        `cell ${ref} has the type ${JSON.stringify(type)}, which this import does not read`,
        ref,
        row,
      );
  }
}

// ---- the workbook --------------------------------------------------------------------------------

function isOle(bytes: Uint8Array): boolean {
  return OLE_SIGNATURE.every((b, i) => bytes[i] === b);
}

/** The parts every read needs; also what a sheet listing needs. */
function openWorkbook(bytes: Uint8Array, limits: XlsxLimits) {
  if (isOle(bytes)) {
    throw new XlsxRefused(
      "xls_not_supported",
      "this is an older Excel workbook (.xls) or a password-protected one; open it, remove any password, save it as .xlsx and import that",
    );
  }
  const zip = openZip(bytes, limits.zip);
  const pkgRels = relationships(zip, "_rels/.rels", "");
  const office = [...pkgRels.values()].find((r) => r.type.endsWith(REL_OFFICE_DOCUMENT));
  const workbookPath =
    office?.target ?? (zip.entries.has("xl/workbook.xml") ? "xl/workbook.xml" : null);
  if (workbookPath === null || !zip.entries.has(workbookPath)) {
    throw new XlsxRefused(
      "not_a_workbook",
      "the file is a ZIP archive but not an Excel workbook; it has no workbook part",
    );
  }
  const workbook = readPart(zip, workbookPath, true);
  const dir = workbookPath.split("/").slice(0, -1).join("/");
  const relsPath = `${dir === "" ? "" : `${dir}/`}_rels/${workbookPath.split("/").pop() ?? ""}.rels`;
  const rels = relationships(zip, relsPath, workbookPath);
  const pr = kid(workbook, "workbookPr");
  const date1904 = pr === null ? null : attribute(pr, "date1904");
  const dateSystem: 1900 | 1904 = date1904 === "1" || date1904 === "true" ? 1904 : 1900;
  // ISO 29500's `dateCompatibility` (default true): false drops the fictitious 1900-02-29.
  const compatibility = pr === null ? null : attribute(pr, "dateCompatibility");
  const leapBugCompatible = !(compatibility === "0" || compatibility === "false");
  const sheetsEl = kid(workbook, "sheets");
  const sheets: (XlsxSheet & { readonly part: string | null })[] = (
    sheetsEl === null ? [] : kids(sheetsEl, "sheet")
  ).map((s) => {
    const rel = rels.get(attribute(s, "id") ?? "");
    const kind =
      rel === undefined
        ? "other"
        : rel.type.endsWith(REL_WORKSHEET)
          ? "worksheet"
          : rel.type.endsWith(REL_CHARTSHEET)
            ? "chartsheet"
            : "other";
    const state = attribute(s, "state");
    return {
      name: attribute(s, "name") ?? "",
      kind,
      hidden: state === "hidden" || state === "veryHidden",
      part: rel?.target ?? null,
    };
  });
  const partOf = (type: string): string | null =>
    [...rels.values()].find((r) => r.type.endsWith(type))?.target ?? null;
  // The sheet that was open when the file was saved, which is the one a person saw last.
  const views = kid(workbook, "bookViews");
  const view = views === null ? null : kid(views, "workbookView");
  const activeTab = Number((view === null ? null : attribute(view, "activeTab")) ?? "0");
  const active = Number.isInteger(activeTab) ? (sheets[activeTab] ?? null) : null;
  return {
    zip,
    sheets,
    active,
    dateSystem,
    leapBugCompatible,
    sharedStringsPath: partOf("/sharedStrings"),
    stylesPath: partOf("/styles"),
  };
}

export function parseXlsx(bytes: Uint8Array, options: XlsxParseOptions = {}): XlsxParseResult {
  const limits = options.limits ?? DEFAULT_XLSX_LIMITS;
  let listed: readonly XlsxSheet[] | null = null;
  const refuse = (
    refusal: XlsxRefusal,
    detail: string,
    cell: string | null = null,
    rowNumber: number | null = null,
  ): XlsxParseResult => ({
    ok: false,
    refusal,
    detail,
    cell,
    rowNumber,
    sheets: listed,
  });
  if (bytes.length > limits.maxBytes) {
    return refuse(
      "too_large",
      `the file is ${bytes.length.toString()} bytes; the limit is ${limits.maxBytes.toString()}`,
    );
  }
  try {
    const wb = openWorkbook(bytes, limits);
    listed = wb.sheets.map(({ name, kind, hidden }) => ({ name, kind, hidden }));
    const chosen =
      options.sheet !== undefined
        ? wb.sheets.find((s) => s.name === options.sheet)
        : wb.active !== null && wb.active.kind === "worksheet" && !wb.active.hidden
          ? wb.active
          : (wb.sheets.find((s) => s.kind === "worksheet" && !s.hidden) ??
            wb.sheets.find((s) => s.kind === "worksheet"));
    if (chosen === undefined) {
      return options.sheet !== undefined
        ? refuse(
            "sheet_unknown",
            `the workbook has no sheet named ${JSON.stringify(options.sheet)}`,
          )
        : refuse("empty_file", "the workbook has no worksheet");
    }
    if (chosen.kind !== "worksheet" || chosen.part === null) {
      return refuse(
        "sheet_not_worksheet",
        `the sheet ${JSON.stringify(chosen.name)} is a chart or other sheet, not one holding cells`,
      );
    }
    const sharedRoot =
      wb.sharedStringsPath === null ? null : readPart(wb.zip, wb.sharedStringsPath, false);
    const shared = sharedRoot === null ? [] : kids(sharedRoot, "si").map(stringItemText);
    const styles = styleKinds(
      wb.stylesPath === null ? null : readPart(wb.zip, wb.stylesPath, false),
    );
    const sheetRoot = readPart(wb.zip, chosen.part, true);
    const data = kid(sheetRoot, "sheetData");
    const ctx: CellContext = {
      shared,
      styles,
      dateSystem: wb.dateSystem,
      leapBugCompatible: wb.leapBugCompatible,
    };

    // Every row that holds a value, as row number → column → text.
    const filled: { row: number; cells: Map<number, { ref: string; value: string }> }[] = [];
    let previousRow = 0;
    for (const rowEl of data === null ? [] : kids(data, "row")) {
      const rAttr = attribute(rowEl, "r");
      const rowNumber = rAttr === null ? previousRow + 1 : Number(rAttr);
      if (!Number.isInteger(rowNumber) || rowNumber <= previousRow || rowNumber > 1_048_576) {
        throw new XlsxRefused(
          "cell_reference_invalid",
          `a row is numbered ${JSON.stringify(rAttr)} after row ${previousRow.toString()}`,
          null,
          previousRow,
        );
      }
      previousRow = rowNumber;
      const cells = new Map<number, { ref: string; value: string }>();
      let previousColumn = -1;
      for (const c of kids(rowEl, "c")) {
        const refAttr = attribute(c, "r");
        let column: number;
        if (refAttr === null) column = previousColumn + 1;
        else {
          const parsed = parseCellReference(refAttr);
          if (parsed === null || parsed.row !== rowNumber || parsed.column <= previousColumn) {
            throw new XlsxRefused(
              "cell_reference_invalid",
              `row ${rowNumber.toString()} holds a cell referenced as ${JSON.stringify(refAttr)}`,
              refAttr,
              rowNumber,
            );
          }
          column = parsed.column;
        }
        previousColumn = column;
        const ref = `${columnLetters(column)}${rowNumber.toString()}`;
        const value = cellValue(c, ref, rowNumber, ctx);
        if (value.length > limits.maxCellChars) {
          throw new XlsxRefused(
            "cell_too_long",
            `cell ${ref} is ${value.length.toString()} characters; the limit is ${limits.maxCellChars.toString()}`,
            ref,
            rowNumber,
          );
        }
        if (value !== "") cells.set(column, { ref, value });
      }
      if (cells.size > 0) {
        filled.push({ row: rowNumber, cells });
        if (filled.length > limits.maxRows + 1) {
          return refuse(
            "too_many_rows",
            `the sheet has more than ${limits.maxRows.toString()} data rows; split it and import the parts one after another`,
          );
        }
      }
    }
    const header = filled[0];
    if (header === undefined)
      return refuse("empty_file", `the sheet ${JSON.stringify(chosen.name)} holds no values`);
    const width = Math.max(...header.cells.keys()) + 1;
    if (width > limits.maxColumns) {
      return refuse(
        "too_many_columns",
        `the header has ${width.toString()} columns; the limit is ${limits.maxColumns.toString()}`,
        null,
        header.row,
      );
    }
    const headers = Array.from({ length: width }, (_, c) =>
      (header.cells.get(c)?.value ?? "").trim(),
    );
    const headerProblem = checkHeaders(
      headers,
      limits.maxColumns,
      (c) => `column ${columnLetters(c)}`,
    );
    if (headerProblem !== null)
      return refuse(headerProblem.refusal, headerProblem.detail, null, header.row);

    const rows: TabularRow[] = [];
    for (const f of filled.slice(1)) {
      for (const [column, cell] of f.cells) {
        if (column >= width) {
          return refuse(
            "value_without_header",
            `cell ${cell.ref} holds a value in a column with no header`,
            cell.ref,
            f.row,
          );
        }
      }
      rows.push({
        rowNumber: f.row,
        cells: Array.from({ length: width }, (_, c) => f.cells.get(c)?.value ?? ""),
      });
    }
    const last = rows[rows.length - 1];
    const blankRowsSkipped = last === undefined ? 0 : last.rowNumber - header.row - rows.length;
    return {
      ok: true,
      sheets: listed,
      sheet: chosen.name,
      dateSystem: wb.dateSystem,
      headers,
      rows,
      blankRowsSkipped,
    };
  } catch (err) {
    if (err instanceof XlsxRefused) return refuse(err.refusal, err.detail, err.cell, err.rowNumber);
    if (err instanceof ZipRefused) return refuse(err.refusal, err.detail);
    throw err;
  }
}
