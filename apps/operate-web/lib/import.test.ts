import { describe, expect, it } from "vitest";

import {
  bytesToBase64,
  commitRows,
  errorReportCsv,
  importFormatOf,
  importRequestBody,
  mappingOf,
  pickableSheets,
  summarizeCommit,
  type ImportPreview,
  type PreviewRow,
  type RowPoster,
} from "./import";

const ROWS: PreviewRow[] = [
  { rowNumber: 2, ok: true, body: { name: "Acme" }, idempotencyKey: "import:aaa" },
  {
    rowNumber: 3,
    ok: false,
    errors: [
      { code: "required", detail: "name is required", field: "name", column: "Vendor Name" },
    ],
  },
  { rowNumber: 4, ok: true, body: { name: "Beta" }, idempotencyKey: "import:bbb" },
  { rowNumber: 5, ok: true, body: { name: "=Gamma" }, idempotencyKey: "import:ccc" },
];

const PREVIEW: ImportPreview = {
  entity: "Vendor",
  createPath: "/v1/vendors",
  fileSha256: "f".repeat(64),
  rowCount: 4,
  okCount: 3,
  errorCount: 1,
  rows: ROWS,
};

function poster(
  answers: Record<string, { status: number; replay?: boolean; text: string }>,
  seen: string[] = [],
): RowPoster {
  return async (path, body, key) => {
    seen.push(`${path} ${key} ${JSON.stringify(body)}`);
    const a = answers[key];
    if (a === undefined) throw new Error("network down");
    return { status: a.status, replay: a.replay ?? false, text: a.text };
  };
}

describe("commitRows", () => {
  it("posts only the rows the preview passed, in file order, with each row's own key", async () => {
    const seen: string[] = [];
    const progress: number[] = [];
    const out = await commitRows(
      "/v1/vendors",
      ROWS,
      poster(
        {
          "import:aaa": { status: 201, text: '{"id":"rec_1"}' },
          "import:bbb": { status: 201, replay: true, text: '{"id":"rec_0"}' },
          "import:ccc": {
            status: 409,
            text: '{"error":"unique_violation","detail":"name is taken"}',
          },
        },
        seen,
      ),
      (done) => progress.push(done),
    );
    expect(seen).toEqual([
      '/v1/vendors import:aaa {"name":"Acme"}',
      '/v1/vendors import:bbb {"name":"Beta"}',
      '/v1/vendors import:ccc {"name":"=Gamma"}',
    ]);
    expect(progress).toEqual([1, 2, 3]);
    expect(out.stopped).toBe(false);
    expect(out.outcomes).toEqual([
      { rowNumber: 2, kind: "created", id: "rec_1" },
      { rowNumber: 4, kind: "replayed", id: "rec_0" },
      {
        rowNumber: 5,
        kind: "refused",
        status: 409,
        code: "unique_violation",
        detail: "name is taken",
      },
    ]);
    expect(summarizeCommit(out.outcomes)).toEqual({ created: 1, replayed: 1, refused: 1 });
  });

  it("records a network failure against its row and goes on", async () => {
    const out = await commitRows(
      "/v1/vendors",
      ROWS,
      poster({ "import:bbb": { status: 201, text: "{}" } }),
      () => {},
    );
    expect(out.outcomes.map((o) => o.kind)).toEqual(["refused", "created", "refused"]);
    expect(out.outcomes[0]).toMatchObject({ code: "unreachable", status: 0 });
  });

  it("stops when asked, leaving the rows already posted", async () => {
    let n = 0;
    const out = await commitRows(
      "/v1/vendors",
      ROWS,
      poster({
        "import:aaa": { status: 201, text: "{}" },
        "import:bbb": { status: 201, text: "{}" },
      }),
      () => {
        n += 1;
      },
      () => n >= 1,
    );
    expect(out).toMatchObject({ stopped: true });
    expect(out.outcomes).toHaveLength(1);
  });

  it("stops at a 401, because every later row would answer the same", async () => {
    const out = await commitRows(
      "/v1/vendors",
      ROWS,
      poster({ "import:aaa": { status: 401, text: '{"error":"unauthenticated"}' } }),
      () => {},
    );
    expect(out).toMatchObject({ stopped: true });
    expect(out.outcomes).toHaveLength(1);
  });
});

describe("errorReportCsv", () => {
  it("lists the preview's and the commit's refusals in row order, formula-safe", () => {
    const csv = errorReportCsv(PREVIEW, [
      { rowNumber: 2, kind: "created", id: "rec_1" },
      { rowNumber: 5, kind: "refused", status: 409, code: "unique_violation", detail: "=taken" },
    ]);
    expect(csv.split("\r\n")).toEqual([
      "row,stage,column,field,code,detail",
      "3,preview,Vendor Name,name,required,name is required",
      "5,create,,,unique_violation,'=taken",
      "",
    ]);
  });
});

describe("mappingOf", () => {
  it("turns the proposal into the editable mapping", () => {
    expect(
      mappingOf([
        { column: "A", inferredType: "string", field: "name", source: "header" },
        { column: "B", inferredType: "string", field: null, source: null },
      ]),
    ).toEqual({ A: "name", B: null });
  });
});

describe("the file formats (ADR-0585)", () => {
  it("names the format from the extension, and refuses one the server does not read", () => {
    expect(importFormatOf("vendors.CSV")).toBe("csv");
    expect(importFormatOf("export.txt")).toBe("csv");
    expect(importFormatOf("records.jsonl")).toBe("jsonl");
    expect(importFormatOf("records.ndjson")).toBe("jsonl");
    expect(importFormatOf("records.json")).toBe("jsonl");
    expect(importFormatOf("Book1.xlsx")).toBe("xlsx");
    expect(importFormatOf("Book1.xlsm")).toBe("xlsx");
    for (const name of ["old.xls", "sheet.ods", "numbers.numbers", "noext"])
      expect(importFormatOf(name), name).toBeNull();
  });

  it("encodes bytes as base64 the server decodes, across the chunk boundary", () => {
    const bytes = new Uint8Array(0x8000 * 2 + 3).map((_, i) => i % 251);
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    expect(bytesToBase64(new Uint8Array(0))).toBe("");
  });

  it("sends the sheet for a workbook only, and the mapping only when there is one", () => {
    const xlsx = { format: "xlsx" as const, content: "UEsD", bytes: 3 };
    expect(importRequestBody("Account", xlsx, "Accounts")).toEqual({
      entity: "Account",
      format: "xlsx",
      content: "UEsD",
      sheet: "Accounts",
    });
    expect(importRequestBody("Account", xlsx, null, { Name: "name" })).toEqual({
      entity: "Account",
      format: "xlsx",
      content: "UEsD",
      mapping: { Name: "name" },
    });
    const jsonl = { format: "jsonl" as const, content: '{"a":1}', bytes: 7 };
    expect(importRequestBody("Account", jsonl, "Accounts")).toEqual({
      entity: "Account",
      format: "jsonl",
      content: '{"a":1}',
    });
  });

  it("offers only the sheets that hold cells", () => {
    const sheets = [
      { name: "Notes", kind: "worksheet" as const, hidden: false },
      { name: "Chart", kind: "chartsheet" as const, hidden: false },
      { name: "Accounts", kind: "worksheet" as const, hidden: true },
    ];
    expect(pickableSheets({ ...PREVIEW_ANALYSIS, sheets }).map((s) => s.name)).toEqual([
      "Notes",
      "Accounts",
    ]);
    expect(pickableSheets(PREVIEW_ANALYSIS)).toEqual([]);
  });
});

const PREVIEW_ANALYSIS = {
  entity: "Account",
  createPath: "/v1/accounts",
  fileSha256: "x",
  rowCount: 0,
  blankRowsSkipped: 0,
  columns: [],
  fields: [],
  limits: { maxBytes: 1, maxRows: 1, maxColumns: 1, maxCellChars: 1 },
  assistAvailable: false,
};
