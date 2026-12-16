import { describe, expect, it } from "vitest";

import {
  commitRows,
  errorReportCsv,
  mappingOf,
  summarizeCommit,
  type ImportPreview,
  type PreviewRow,
  type RowPoster,
} from "./import";

const ROWS: PreviewRow[] = [
  { rowNumber: 2, ok: true, body: { name: "Acme" }, idempotencyKey: "import:aaa" },
  { rowNumber: 3, ok: false, errors: [{ code: "required", detail: "name is required", field: "name", column: "Vendor Name" }] },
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

function poster(answers: Record<string, { status: number; replay?: boolean; text: string }>, seen: string[] = []): RowPoster {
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
          "import:ccc": { status: 409, text: '{"error":"unique_violation","detail":"name is taken"}' },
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
      { rowNumber: 5, kind: "refused", status: 409, code: "unique_violation", detail: "name is taken" },
    ]);
    expect(summarizeCommit(out.outcomes)).toEqual({ created: 1, replayed: 1, refused: 1 });
  });

  it("records a network failure against its row and goes on", async () => {
    const out = await commitRows("/v1/vendors", ROWS, poster({ "import:bbb": { status: 201, text: "{}" } }), () => {});
    expect(out.outcomes.map((o) => o.kind)).toEqual(["refused", "created", "refused"]);
    expect(out.outcomes[0]).toMatchObject({ code: "unreachable", status: 0 });
  });

  it("stops when asked, leaving the rows already posted", async () => {
    let n = 0;
    const out = await commitRows(
      "/v1/vendors",
      ROWS,
      poster({ "import:aaa": { status: 201, text: "{}" }, "import:bbb": { status: 201, text: "{}" } }),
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
