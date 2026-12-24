// The spreadsheet import (ADR-0497): three server steps that write nothing — analyze, suggest,
// preview — and a commit that is this browser posting each previewed row as the signed-in person's
// own create, one at a time, with the idempotency key the preview derived. The commit loop and the
// error report are pure and tested beside this file. ADR-0585 added JSON Lines and Excel files: the
// browser names the format from the file's extension and sends a workbook's bytes as base64.

import { csvCell } from "@/lib/csv";
import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export type MappingSource = "header" | "shape" | "model" | "person";

export interface ImportColumn {
  readonly column: string;
  readonly inferredType: string;
  readonly field: string | null;
  readonly source: MappingSource | null;
}

export interface ImportField {
  readonly name: string;
  readonly kind: string;
  readonly required: boolean;
  readonly enumValues?: readonly string[];
  readonly reference?: { readonly target: string; readonly keys: readonly string[] };
  readonly sensitive: boolean;
  readonly importable: boolean;
  readonly notImportable?: string;
}

/** The three file formats the server reads (ADR-0585). */
export type ImportFormat = "csv" | "jsonl" | "xlsx";

/** A file ready to send: its format, and its text, or for a workbook its bytes in base64. */
export interface ImportFile {
  readonly format: ImportFormat;
  readonly content: string;
  /** What the person picked, in bytes, shown beside the file name. */
  readonly bytes: number;
}

export interface ImportSheet {
  readonly name: string;
  readonly kind: "worksheet" | "chartsheet" | "other";
  readonly hidden: boolean;
}

/**
 * The format a file is read as, from its extension, or `null` for a kind the server does not read.
 * `.json` is read as JSON Lines because that is what most programs mean by an exported list of
 * records one per line; a file holding one JSON array is refused by the server by name.
 */
export function importFormatOf(fileName: string): ImportFormat | null {
  const ext = /\.([^.]+)$/.exec(fileName.toLowerCase())?.[1] ?? "";
  if (ext === "csv" || ext === "txt") return "csv";
  if (ext === "jsonl" || ext === "ndjson" || ext === "json") return "jsonl";
  if (ext === "xlsx" || ext === "xlsm") return "xlsx";
  return null;
}

/** Bytes as base64, in chunks small enough for `String.fromCharCode`'s argument limit. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Reads a picked file into what the server is sent; `null` when its kind is not one the server reads. */
export async function readImportFile(file: File): Promise<ImportFile | null> {
  const format = importFormatOf(file.name);
  if (format === null) return null;
  if (format === "xlsx") {
    return {
      format,
      content: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
      bytes: file.size,
    };
  }
  return { format, content: await file.text(), bytes: file.size };
}

export interface ImportAnalysis {
  readonly entity: string;
  readonly format?: ImportFormat;
  /** A workbook's sheets, and the one read. */
  readonly sheets?: readonly ImportSheet[];
  readonly sheet?: string;
  readonly createPath: string;
  readonly fileSha256: string;
  readonly rowCount: number;
  readonly blankRowsSkipped: number;
  readonly columns: readonly ImportColumn[];
  readonly fields: readonly ImportField[];
  readonly limits: {
    readonly maxBytes: number;
    readonly maxRows: number;
    readonly maxColumns: number;
    readonly maxCellChars: number;
  };
  readonly assistAvailable: boolean;
}

export interface ImportSuggestion {
  readonly asked: readonly string[];
  readonly accepted: readonly {
    readonly column: string;
    readonly field: string;
    readonly source: "model";
  }[];
  readonly rejected: readonly {
    readonly column: string;
    readonly field: string | null;
    readonly reason: string;
  }[];
  readonly withheld: readonly { readonly column: string; readonly reason: string }[];
}

export interface RowError {
  readonly code: string;
  readonly detail: string;
  readonly field?: string;
  readonly column?: string;
}

export type PreviewRow =
  | {
      readonly rowNumber: number;
      readonly ok: true;
      readonly body: Record<string, unknown>;
      readonly idempotencyKey: string;
    }
  | { readonly rowNumber: number; readonly ok: false; readonly errors: readonly RowError[] };

export interface ImportPreview {
  readonly entity: string;
  readonly createPath: string;
  readonly fileSha256: string;
  readonly rowCount: number;
  readonly okCount: number;
  readonly errorCount: number;
  readonly rows: readonly PreviewRow[];
}

/** column → field, or null for a column the person chose not to import. */
export type ImportMapping = Readonly<Record<string, string | null>>;

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`/api/v1/meta/import/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
  handleUnauthorized(res);
  const text = await res.text();
  if (!res.ok) throw new ApiError(res.status, text);
  return JSON.parse(text) as T;
}

/** The body every step sends: the entity, the file, and for a workbook the sheet to read. */
export function importRequestBody(
  entity: string,
  file: ImportFile,
  sheet: string | null,
  mapping?: ImportMapping,
): Record<string, unknown> {
  return {
    entity,
    format: file.format,
    content: file.content,
    ...(file.format === "xlsx" && sheet !== null ? { sheet } : {}),
    ...(mapping !== undefined ? { mapping } : {}),
  };
}

export function analyzeImport(
  entity: string,
  file: ImportFile,
  sheet: string | null,
): Promise<ImportAnalysis> {
  return postJson<ImportAnalysis>("analyze", importRequestBody(entity, file, sheet));
}

export function suggestImport(
  entity: string,
  file: ImportFile,
  sheet: string | null,
  mapping: ImportMapping,
): Promise<ImportSuggestion> {
  return postJson<ImportSuggestion>("suggest", importRequestBody(entity, file, sheet, mapping));
}

export function previewImport(
  entity: string,
  file: ImportFile,
  sheet: string | null,
  mapping: ImportMapping,
): Promise<ImportPreview> {
  return postJson<ImportPreview>("preview", importRequestBody(entity, file, sheet, mapping));
}

/** The sheets a person may pick between: those holding cells, in the workbook's order. */
export function pickableSheets(analysis: ImportAnalysis): readonly ImportSheet[] {
  return (analysis.sheets ?? []).filter((s) => s.kind === "worksheet");
}

/** The mapping the analysis proposed, as the editable form the page holds. */
export function mappingOf(columns: readonly ImportColumn[]): Record<string, string | null> {
  return Object.fromEntries(columns.map((c) => [c.column, c.field]));
}

/** What became of one row's create. */
export type CommitOutcome =
  | { readonly rowNumber: number; readonly kind: "created"; readonly id: string | null }
  /** The same key was posted before with the same body, so the API answered the first create again. */
  | { readonly rowNumber: number; readonly kind: "replayed"; readonly id: string | null }
  | {
      readonly rowNumber: number;
      readonly kind: "refused";
      readonly status: number;
      readonly code: string;
      readonly detail: string;
    };

export type RowPoster = (
  createPath: string,
  body: Record<string, unknown>,
  idempotencyKey: string,
) => Promise<{
  readonly status: number;
  readonly replay: boolean;
  readonly text: string;
}>;

/** The browser's own create request for one row: the same route the record form posts to. */
export const postRow: RowPoster = async (createPath, body, idempotencyKey) => {
  const res = await fetch(`/api${createPath}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "idempotency-key": idempotencyKey,
    },
    body: JSON.stringify(body),
  });
  handleUnauthorized(res);
  return {
    status: res.status,
    replay: res.headers.get("x-idempotent-replay") === "true",
    text: await res.text(),
  };
};

function idOf(text: string): string | null {
  try {
    const doc = JSON.parse(text) as unknown;
    return typeof doc === "object" && doc !== null && "id" in doc && typeof doc.id === "string"
      ? doc.id
      : null;
  } catch {
    return null;
  }
}

/**
 * Posts every row the preview passed, **one at a time and in file order**, so progress is a count a
 * person can watch and a failure names its row; a refused row is recorded and the next one is
 * posted. `shouldStop` is asked before each row, so stopping leaves the rows already posted and posts
 * no more. A 401 stops the whole run: the session is over and every later row would answer the same.
 */
export async function commitRows(
  createPath: string,
  rows: readonly PreviewRow[],
  post: RowPoster,
  onProgress: (done: number, total: number, outcome: CommitOutcome) => void,
  shouldStop: () => boolean = () => false,
): Promise<{ readonly outcomes: readonly CommitOutcome[]; readonly stopped: boolean }> {
  const todo = rows.filter((r): r is Extract<PreviewRow, { ok: true }> => r.ok);
  const outcomes: CommitOutcome[] = [];
  for (const row of todo) {
    if (shouldStop()) return { outcomes, stopped: true };
    let outcome: CommitOutcome;
    try {
      const res = await post(createPath, row.body, row.idempotencyKey);
      if (res.status >= 200 && res.status < 300) {
        outcome = {
          rowNumber: row.rowNumber,
          kind: res.replay ? "replayed" : "created",
          id: idOf(res.text),
        };
      } else {
        const err = new ApiError(res.status, res.text);
        outcome = {
          rowNumber: row.rowNumber,
          kind: "refused",
          status: res.status,
          code: err.code ?? "refused",
          detail: err.detail,
        };
      }
    } catch (err) {
      outcome = {
        rowNumber: row.rowNumber,
        kind: "refused",
        status: 0,
        code: "unreachable",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
    outcomes.push(outcome);
    onProgress(outcomes.length, todo.length, outcome);
    if (outcome.kind === "refused" && outcome.status === 401) return { outcomes, stopped: true };
  }
  return { outcomes, stopped: false };
}

export interface CommitSummary {
  readonly created: number;
  readonly replayed: number;
  readonly refused: number;
}

export function summarizeCommit(outcomes: readonly CommitOutcome[]): CommitSummary {
  return {
    created: outcomes.filter((o) => o.kind === "created").length,
    replayed: outcomes.filter((o) => o.kind === "replayed").length,
    refused: outcomes.filter((o) => o.kind === "refused").length,
  };
}

/**
 * Every row that did not become a record, as a CSV the person can fix and re-import: the preview's
 * refusals and the commit's, one line per problem, in row order. Values a cell held are not repeated
 * — the person has the file — so the report carries only what the server said.
 */
export function errorReportCsv(preview: ImportPreview, outcomes: readonly CommitOutcome[]): string {
  const lines: { row: number; line: string }[] = [];
  for (const row of preview.rows) {
    if (row.ok) continue;
    for (const e of row.errors) {
      lines.push({
        row: row.rowNumber,
        line: [row.rowNumber, "preview", e.column ?? "", e.field ?? "", e.code, e.detail]
          .map(csvCell)
          .join(","),
      });
    }
  }
  for (const o of outcomes) {
    if (o.kind !== "refused") continue;
    lines.push({
      row: o.rowNumber,
      line: [o.rowNumber, "create", "", "", o.code, o.detail].map(csvCell).join(","),
    });
  }
  lines.sort((a, b) => a.row - b.row);
  // i18n-exempt: a CSV header row a spreadsheet reads back by column name
  return ["row,stage,column,field,code,detail", ...lines.map((l) => l.line)].join("\r\n") + "\r\n";
}
