import { describe, expect, it } from "vitest";

import { DEFAULT_CSV_LIMITS } from "./csv.js";
import { parseJsonLines, type JsonLinesParseResult } from "./jsonl.js";

function ok(result: JsonLinesParseResult): Extract<JsonLinesParseResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected a parse, got ${result.refusal}: ${result.detail}`);
  return result;
}

function refused(result: JsonLinesParseResult): Extract<JsonLinesParseResult, { ok: false }> {
  if (result.ok) throw new Error("expected a refusal");
  return result;
}

describe("parseJsonLines", () => {
  it("reads one object per line, the header being every key in first-seen order", () => {
    const r = ok(
      parseJsonLines('{"name":"Acme","code":"A1"}\n{"code":"B2","name":"Beta","city":"Riyadh"}\n'),
    );
    expect(r.headers).toEqual(["name", "code", "city"]);
    expect(r.rows).toEqual([
      { rowNumber: 1, cells: ["Acme", "A1", ""] },
      { rowNumber: 2, cells: ["Beta", "B2", "Riyadh"] },
    ]);
  });

  it("keeps a number as written, writes booleans as words and null as an empty cell", () => {
    const r = ok(
      parseJsonLines(
        '{"big":12345678901234567890,"price":0.10,"exp":1e3,"on":true,"off":false,"gone":null}',
      ),
    );
    expect(r.rows[0]?.cells).toEqual(["12345678901234567890", "0.10", "1e3", "true", "false", ""]);
  });

  it("decodes string escapes, including a surrogate pair", () => {
    const r = ok(parseJsonLines('{"note":"a\\"b\\\\c\\nd\\u00e9\\ud83d\\ude00"}'));
    expect(r.rows[0]?.cells[0]).toBe('a"b\\c\nd\u00e9\u{1F600}');
  });

  it("flattens nested objects with dots at every depth, and an empty object adds no column", () => {
    const r = ok(
      parseJsonLines('{"name":"A","address":{"city":"Riyadh","geo":{"lat":"24.7"}},"extra":{}}'),
    );
    expect(r.headers).toEqual(["name", "address.city", "address.geo.lat"]);
    expect(r.rows[0]?.cells).toEqual(["A", "Riyadh", "24.7"]);
  });

  it("refuses an array value naming the line and the key", () => {
    const r = refused(parseJsonLines('{"name":"A"}\n{"name":"B","tags":["x","y"]}'));
    expect(r.refusal).toBe("array_value");
    expect(r.rowNumber).toBe(2);
    expect(r.detail).toContain('"tags"');
  });

  it("refuses a line that is not JSON, or is JSON but not an object, naming the line", () => {
    const notJson = refused(parseJsonLines('{"name":"A"}\n{"name": B}\n'));
    expect(notJson.refusal).toBe("line_not_json");
    expect(notJson.rowNumber).toBe(2);
    for (const line of ['"just a string"', "42", "null", "true"]) {
      const r = refused(parseJsonLines(`{"a":"1"}\n\n${line}\n`));
      expect(r.refusal, line).toBe("line_not_object");
      expect(r.rowNumber).toBe(3);
    }
  });

  it("refuses trailing text, a trailing comma, a leading zero and a single-quoted string", () => {
    for (const line of [
      '{"a":"1"} x',
      '{"a":"1",}',
      '{"a":01}',
      "{'a':'1'}",
      '{"a":"x',
      '{"a":"\t"}',
    ]) {
      expect(refused(parseJsonLines(line)).refusal, line).toBe("line_not_json");
    }
  });

  it("refuses a key repeated in one object, and a path written both nested and dotted", () => {
    expect(refused(parseJsonLines('{"a":"1","a":"2"}')).refusal).toBe("duplicate_key");
    expect(refused(parseJsonLines('{"a.b":"1","a":{"b":"2"}}')).refusal).toBe("duplicate_key");
  });

  it("refuses headers differing only in case, and a blank key", () => {
    expect(refused(parseJsonLines('{"Name":"1"}\n{"name":"2"}')).refusal).toBe("header_duplicate");
    expect(refused(parseJsonLines('{"":"1"}')).refusal).toBe("header_blank");
  });

  it("refuses a JSON array file with its own reason", () => {
    expect(refused(parseJsonLines('[{"a":1},{"a":2}]')).refusal).toBe("json_array_not_lines");
  });

  it("skips and counts blank lines, accepts CRLF and a byte order mark", () => {
    const r = ok(parseJsonLines('\uFEFF{"a":"1"}\r\n\r\n  \r\n{"a":"2"}'));
    expect(r.rows.map((x) => x.rowNumber)).toEqual([1, 4]);
    expect(r.blankRowsSkipped).toBe(2);
  });

  it("refuses an empty file, too many rows, too many keys, a long cell, a deep object and a large file", () => {
    expect(refused(parseJsonLines("\n\n")).refusal).toBe("empty_file");
    const limits = {
      ...DEFAULT_CSV_LIMITS,
      maxRows: 2,
      maxColumns: 2,
      maxCellChars: 5,
      maxBytes: 200,
    };
    expect(refused(parseJsonLines('{"a":"1"}\n{"a":"2"}\n{"a":"3"}', limits)).refusal).toBe(
      "too_many_rows",
    );
    expect(refused(parseJsonLines('{"a":"1","b":"2","c":"3"}', limits)).refusal).toBe(
      "too_many_columns",
    );
    expect(refused(parseJsonLines('{"a":"123456"}', limits)).refusal).toBe("cell_too_long");
    expect(refused(parseJsonLines(`{"a":"${"x".repeat(300)}"}`, limits)).refusal).toBe("too_large");
    expect(
      refused(parseJsonLines('{"a":{"b":{"c":{"d":{"e":{"f":{"g":{"h":{"i":"1"}}}}}}}}}')).refusal,
    ).toBe("nesting_too_deep");
  });
});
