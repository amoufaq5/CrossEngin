import { describe, expect, it } from "vitest";

import { parseCsv } from "./report-schedules";

describe("parseCsv", () => {
  it("reads quoted cells, doubled quotes and CRLF rows", () => {
    expect(parseCsv('\ufeffName,Note\r\n"Smith, J","said ""hi"""\r\nLee,\r\n')).toEqual([
      ["Name", "Note"],
      ["Smith, J", 'said "hi"'],
      ["Lee", ""],
    ]);
  });

  it("keeps a formula-escaped cell as text and skips blank lines", () => {
    expect(parseCsv("A\n'=1+1\n\n")).toEqual([["A"], ["'=1+1"]]);
  });

  it("answers no rows for an empty body", () => {
    expect(parseCsv("")).toEqual([]);
  });
});
