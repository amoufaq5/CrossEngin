import { DEFAULT_CSV_LIMITS, utf8ByteLength, type CsvLimits } from "./csv.js";
import { checkHeaders, type TabularRow } from "./tabular.js";

/**
 * A JSON Lines reader for imports (ADR-0585): one JSON object per line, read into the same header and
 * rows a CSV produces, so the mapping, the preview and the import downstream are unchanged.
 *
 * **Strict, the way the CSV reader is.** A line that is not one JSON object refuses the whole file and
 * names the line, because reading the rest and dropping it is a short import nobody asked for. A key
 * repeated inside one object is refused: `JSON.parse` keeps the last silently, and which of two values
 * a person meant is not a question to answer for them. The parse is this module's own rather than
 * `JSON.parse` for that reason and one more: a number is kept **as written** — `12345678901234567890`
 * and `0.10` reach the field converter as those characters, not as the nearest double.
 *
 * **How a line becomes cells**, the one way it is done:
 * - a string is the cell's text; a number is its literal text; `true`/`false` are those words; `null`
 *   is an empty cell (the same as a key the line does not have — CSV cannot tell them apart either);
 * - a nested object is flattened, its keys joined to the parent's with `.` at every depth
 *   (`{"address":{"city":"Riyadh"}}` is the column `address.city`), and an empty object adds no column;
 * - an **array is refused**, naming the line and the key: a cell holds one value, and choosing a
 *   separator to join several would be a format this import invented.
 *
 * The header is every key path in the order it first appears across the file; a line that lacks one
 * has an empty cell there. Blank lines are skipped and counted. A file whose first character is `[`
 * is refused with its own reason — that is a JSON array, the commonest thing saved as `.json`.
 */

export const JSONL_REFUSALS = [
  "empty_file",
  "too_large",
  "json_array_not_lines",
  "line_not_json",
  "line_not_object",
  "duplicate_key",
  "array_value",
  "nesting_too_deep",
  "too_many_rows",
  "too_many_columns",
  "cell_too_long",
  "header_blank",
  "header_duplicate",
] as const;
export type JsonLinesRefusal = (typeof JSONL_REFUSALS)[number];

export type JsonLinesParseResult =
  | {
      readonly ok: true;
      readonly headers: readonly string[];
      readonly rows: readonly TabularRow[];
      readonly blankRowsSkipped: number;
    }
  | {
      readonly ok: false;
      readonly refusal: JsonLinesRefusal;
      readonly detail: string;
      /** The line the refusal was found on, when it is about one line (the first line is 1). */
      readonly rowNumber: number | null;
    };

/** How deep an object may nest before its keys stop being columns a person would map. */
export const JSONL_MAX_DEPTH = 8;

type JsonValue =
  | { readonly kind: "object"; readonly entries: readonly (readonly [string, JsonValue])[] }
  | { readonly kind: "array" }
  | { readonly kind: "scalar"; readonly text: string | null };

class LineRefused extends Error {
  constructor(
    readonly refusal: JsonLinesRefusal,
    readonly detail: string,
  ) {
    super(detail);
  }
}

/** A strict RFC 8259 value parser for one line, keeping number literals as written. */
function parseLine(line: string): JsonValue {
  let i = 0;
  const ws = (): void => {
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  };
  const fail: (what: string) => never = (what) => {
    throw new LineRefused("line_not_json", `${what} at character ${(i + 1).toString()}`);
  };
  const parseString = (): string => {
    // Opening quote already checked.
    i++;
    let out = "";
    for (;;) {
      if (i >= line.length) fail("an unterminated string");
      const c = line[i] ?? "";
      if (c === '"') {
        i++;
        return out;
      }
      if (c.charCodeAt(0) < 0x20) fail("a control character inside a string");
      if (c === "\\") {
        const e = line[i + 1];
        const simple: Record<string, string> = {
          '"': '"',
          "\\": "\\",
          "/": "/",
          b: "\b",
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
        };
        if (e !== undefined && simple[e] !== undefined) {
          out += simple[e];
          i += 2;
          continue;
        }
        if (e === "u") {
          const hex = line.slice(i + 2, i + 6);
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) fail("a bad \\u escape");
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
          continue;
        }
        fail("a bad escape");
      }
      out += c;
      i++;
    }
  };
  const parseValue = (depth: number): JsonValue => {
    ws();
    const c = line[i];
    if (c === "{") {
      if (depth >= JSONL_MAX_DEPTH) {
        throw new LineRefused(
          "nesting_too_deep",
          `objects nest deeper than ${JSONL_MAX_DEPTH.toString()} levels`,
        );
      }
      i++;
      const entries: [string, JsonValue][] = [];
      const keys = new Set<string>();
      ws();
      if (line[i] === "}") {
        i++;
        return { kind: "object", entries };
      }
      for (;;) {
        ws();
        if (line[i] !== '"') fail("expected a key");
        const key = parseString();
        if (keys.has(key))
          throw new LineRefused(
            "duplicate_key",
            `the key ${JSON.stringify(key)} appears twice in one object`,
          );
        keys.add(key);
        ws();
        if (line[i] !== ":") fail("expected ':'");
        i++;
        entries.push([key, parseValue(depth + 1)]);
        ws();
        if (line[i] === ",") {
          i++;
          continue;
        }
        if (line[i] === "}") {
          i++;
          return { kind: "object", entries };
        }
        fail("expected ',' or '}'");
      }
    }
    if (c === "[") {
      // Read to its end so a malformed array is reported as malformed, then report it as an array.
      i++;
      ws();
      if (line[i] === "]") {
        i++;
        return { kind: "array" };
      }
      for (;;) {
        parseValue(depth + 1);
        ws();
        if (line[i] === ",") {
          i++;
          continue;
        }
        if (line[i] === "]") {
          i++;
          return { kind: "array" };
        }
        fail("expected ',' or ']'");
      }
    }
    if (c === '"') return { kind: "scalar", text: parseString() };
    for (const word of ["true", "false", "null"] as const) {
      if (line.startsWith(word, i)) {
        i += word.length;
        return { kind: "scalar", text: word === "null" ? null : word };
      }
    }
    const number = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(line.slice(i));
    if (number !== null && number[0].length > 0) {
      i += number[0].length;
      return { kind: "scalar", text: number[0] };
    }
    return fail("expected a value");
  };
  const value = parseValue(0);
  ws();
  if (i < line.length) fail("text after the value");
  return value;
}

/** The line's cells as key path → text, flattened as the module comment says. */
function flatten(value: JsonValue, prefix: string, out: Map<string, string>): void {
  if (value.kind !== "object") return;
  for (const [key, child] of value.entries) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (child.kind === "array") {
      throw new LineRefused(
        "array_value",
        `${JSON.stringify(path)} holds an array; a cell holds one value, so put each value in its own key`,
      );
    }
    if (child.kind === "object") {
      flatten(child, path, out);
      continue;
    }
    if (out.has(path)) {
      throw new LineRefused(
        "duplicate_key",
        `the key path ${JSON.stringify(path)} is written both nested and with a dot`,
      );
    }
    out.set(path, child.text ?? "");
  }
}

function refuse(
  refusal: JsonLinesRefusal,
  detail: string,
  rowNumber: number | null = null,
): JsonLinesParseResult {
  return { ok: false, refusal, detail, rowNumber };
}

export function parseJsonLines(
  input: string,
  limits: CsvLimits = DEFAULT_CSV_LIMITS,
): JsonLinesParseResult {
  const bytes = utf8ByteLength(input);
  if (bytes > limits.maxBytes) {
    return refuse(
      "too_large",
      `the file is ${bytes.toString()} bytes; the limit is ${limits.maxBytes.toString()}`,
    );
  }
  const text = input.startsWith("\uFEFF") ? input.slice(1) : input;
  if (text.trimStart().startsWith("[")) {
    return refuse(
      "json_array_not_lines",
      "the file is one JSON array; save it as JSON Lines, one object per line, and import that",
      1,
    );
  }
  const lines = text.split(/\r\n|\n|\r/);
  // A trailing newline ends the last line rather than beginning an empty one.
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();

  const headers: string[] = [];
  const headerIndex = new Map<string, number>();
  const parsed: { lineNumber: number; cells: Map<string, string> }[] = [];
  let blank = 0;
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n] ?? "";
    const lineNumber = n + 1;
    if (line.trim() === "") {
      blank++;
      continue;
    }
    let cells: Map<string, string>;
    try {
      const value = parseLine(line);
      if (value.kind !== "object") {
        return refuse(
          "line_not_object",
          "the line is a JSON value but not an object; each line must be one {…} object",
          lineNumber,
        );
      }
      cells = new Map();
      flatten(value, "", cells);
    } catch (err) {
      if (err instanceof LineRefused) return refuse(err.refusal, err.detail, lineNumber);
      throw err;
    }
    for (const [path, cell] of cells) {
      if (cell.length > limits.maxCellChars) {
        return refuse(
          "cell_too_long",
          `${JSON.stringify(path)} is ${cell.length.toString()} characters; the limit is ${limits.maxCellChars.toString()}`,
          lineNumber,
        );
      }
      if (!headerIndex.has(path)) {
        headerIndex.set(path, headers.length);
        headers.push(path);
        if (headers.length > limits.maxColumns) {
          return refuse(
            "too_many_columns",
            `the lines hold more than ${limits.maxColumns.toString()} distinct keys`,
            lineNumber,
          );
        }
      }
    }
    parsed.push({ lineNumber, cells });
    if (parsed.length > limits.maxRows) {
      return refuse(
        "too_many_rows",
        `the file has more than ${limits.maxRows.toString()} lines; split it and import the parts one after another`,
      );
    }
  }
  if (parsed.length === 0) return refuse("empty_file", "the file has no lines holding an object");

  const trimmed = headers.map((h) => h.trim());
  const headerProblem = checkHeaders(
    trimmed,
    limits.maxColumns,
    (c) => `key ${JSON.stringify(headers[c] ?? "")}`,
  );
  if (headerProblem !== null) return refuse(headerProblem.refusal, headerProblem.detail);

  const rows: TabularRow[] = parsed.map((p) => ({
    rowNumber: p.lineNumber,
    cells: headers.map((h) => p.cells.get(h) ?? ""),
  }));
  return { ok: true, headers: trimmed, rows, blankRowsSkipped: blank };
}
