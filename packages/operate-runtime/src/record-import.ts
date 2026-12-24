import { principalUserId } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { rbacCheck, type AuthorizationDecision, type Principal } from "@crossengin/auth";
import { sha256 } from "@crossengin/crypto";
import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";
import {
  DEFAULT_CSV_LIMITS,
  DEFAULT_XLSX_LIMITS,
  consolidateTypes,
  inferTypeFromSample,
  parseCsv,
  parseJsonLines,
  parseXlsx,
  type CsvRow,
  type InferredType,
  type XlsxSheet,
} from "@crossengin/migration";
import {
  SENSITIVE_DATA_CLASSIFICATIONS,
  type PrimitiveFieldType,
} from "@crossengin/types/meta-schema";

import { SHARED_AI_ROUTE_REFUSALS, type OpenApiRouteRefusal } from "./openapi.js";

import {
  authPrincipal,
  createMaskRefusal,
  precheckCreate,
  type HandlerContext,
} from "./handlers.js";
import type { SettingsStore } from "./settings.js";
import { ListSurfaceUnserveable } from "./store.js";
import { runWriteGuards } from "./write-guards.js";

/**
 * Importing records from a spreadsheet (ADR-0497). Three routes, and **none of them writes**:
 *
 * - `analyze` reads the file and proposes a column→field mapping deterministically — a header that
 *   names a field, then a column whose values have the one shape exactly one unmapped field takes;
 * - `suggest` asks the model about the columns that pass left unmapped, and checks its answer
 *   against the fields the person may write (`AiAssist.complete`, through an injected seam);
 * - `preview` converts every row under the person's mapping and runs the create handler's own
 *   checks on it (`precheckCreate`, the write guards), returning a body per good row and the
 *   create's own refusal per bad one.
 *
 * The rows are then written by the **person's own create requests**, one per row, from the browser,
 * each carrying the idempotency key the preview derived — so every guard, effect, audit row and lock
 * a hand-typed record gets, an imported one gets, and there is no second write path to keep in step.
 */

export const RECORD_IMPORT_STEPS = ["analyze", "suggest", "preview"] as const;
export type RecordImportStep = (typeof RECORD_IMPORT_STEPS)[number];

export const RECORD_IMPORT_OPERATION_IDS: Readonly<Record<RecordImportStep, string>> = {
  analyze: "meta.import.analyze",
  suggest: "meta.import.suggest",
  preview: "meta.import.preview",
};

export const RECORD_IMPORT_PATH_SEGMENTS: Readonly<Record<RecordImportStep, readonly string[]>> = {
  analyze: ["v1", "meta", "import", "analyze"],
  suggest: ["v1", "meta", "import", "suggest"],
  preview: ["v1", "meta", "import", "preview"],
};

/** What the model is asked and answers through. Built by the deployment around its guarded call. */
export interface ImportAssistRequest {
  readonly tenantId: string;
  /** The signed-in person the suggestion is made for; the call is recorded against them. */
  readonly principalId: string;
  readonly entity: string;
  readonly system: string;
  readonly user: string;
}

export type ImportAssistAnswer =
  | { readonly ok: true; readonly text: string }
  /** A refused, failed or unrecordable call, already shaped as the response to send. */
  | { readonly ok: false; readonly output: HandlerOutput };

export interface ImportMappingAssist {
  /** Whether a sample cell value may be put in the prompt whatever its column could hold. */
  readonly mayReceiveClassifiedValues: boolean;
  ask(request: ImportAssistRequest): Promise<ImportAssistAnswer>;
}

export interface RecordImportOptions {
  /**
   * The model seam, or `null` when this deployment has no AI provider — the claim, not an omission:
   * `suggest` then answers 503 `ai_unavailable` and the two deterministic routes still serve.
   */
  readonly assist: ImportMappingAssist | null;
}

/**
 * How a CSV cell becomes a field value, per field kind — a **total** map over
 * `PrimitiveFieldType["kind"]`, so a new kind is a compile error here until somebody says whether one
 * spreadsheet cell can carry it. Each conversion is lenient only where a spreadsheet has a
 * convention the API does not (`yes` for a boolean, any case for an enum value); anything it cannot
 * convert is passed through as the trimmed text, so the create handler's own validation refuses it
 * with its own message rather than this module inventing a second one.
 */
type CellConversion =
  | "text"
  | "integer"
  | "decimal"
  | "boolean"
  | "enum"
  | "reference"
  | { readonly notImportable: string };

export const IMPORT_CELL_CONVERSION: {
  readonly [K in PrimitiveFieldType["kind"]]: CellConversion;
} = {
  text: "text",
  long_text: "text",
  integer: "integer",
  decimal: "decimal",
  boolean: "boolean",
  date: "text",
  time: "text",
  datetime: "text",
  duration: {
    notImportable:
      "a duration's wire form is undecided (ADR-0334), so no cell can be converted to one",
  },
  uuid: "text",
  enum: "enum",
  reference: "reference",
  json: { notImportable: "a JSON value is a structure, and a spreadsheet cell holds one value" },
  file: { notImportable: "a file field holds the id of an upload; attach files after the import" },
  email: "text",
  phone: "text",
  url: "text",
  currency_amount: {
    notImportable: "a currency amount is an amount and a currency, which is two cells",
  },
  geo_point: {
    notImportable: "a geographic point is a structure, and a spreadsheet cell holds one value",
  },
  geo_polygon: {
    notImportable: "a geographic polygon is a structure, and a spreadsheet cell holds one value",
  },
  country_code: "text",
  language_code: "text",
  timezone: "text",
};

const ARRAY_NOT_IMPORTABLE = "a list field holds several values, and a spreadsheet cell holds one";

const BOOLEAN_TOKENS: ReadonlyMap<string, boolean> = new Map([
  ["true", true],
  ["yes", true],
  ["y", true],
  ["t", true],
  ["1", true],
  ["false", false],
  ["no", false],
  ["n", false],
  ["f", false],
  ["0", false],
]);

/** One field of the target entity as the import sees it. */
export interface ImportFieldView {
  readonly name: string;
  readonly kind: string;
  readonly required: boolean;
  readonly hasDefault: boolean;
  readonly enumValues?: readonly string[];
  /** For a reference: the entity it names, and the fields a cell may name a record of it by. */
  readonly reference?: { readonly target: string; readonly keys: readonly string[] };
  /** `pii`, `phi`, `commercial_sensitive` or `regulated` — the classes a value of which is withheld from a vendor model. */
  readonly sensitive: boolean;
  /** Null when a column may be mapped to this field; otherwise why it may not. */
  readonly notImportable: string | null;
}

interface EntityImportModel {
  readonly entity: string;
  /** Every resolved field a client may write on create, importable or not. */
  readonly fields: readonly ImportFieldView[];
  /** Resolved fields the server owns, with the reason a mapping to one is refused. */
  readonly serverOwned: ReadonlyMap<string, string>;
  /** Unique declarations, each a field tuple (scope first, the unique field last). */
  readonly uniqueTuples: readonly (readonly string[])[];
  readonly createPath: string;
}

function isTextLikeKind(kind: string): boolean {
  const conversion = IMPORT_CELL_CONVERSION[kind as PrimitiveFieldType["kind"]] as
    | CellConversion
    | undefined;
  return conversion === "text";
}

/**
 * The fields of `target` a reference cell may name a record by: `id`, and every bare `unique: true`
 * text-like field that carries no sensitive classification and no field-level grant. Both exclusions
 * are about the lookup being an oracle: resolving `contact_email = x` for a person who may not read
 * `contact_email` would tell them which record holds it.
 */
function referenceKeys(manifest: Manifest, ctx: HandlerContext, target: string): readonly string[] {
  const entity = (manifest.entities ?? []).find((e) => e.name === target);
  if (entity === undefined) return ["id"];
  const sensitive = new Set(
    (ctx.classifiedFields?.get(target) ?? [])
      .filter(
        (f) =>
          f.classification !== undefined && SENSITIVE_DATA_CLASSIFICATIONS.has(f.classification),
      )
      .map((f) => f.name),
  );
  const grantedFields = new Set(Object.keys(ctx.permissions[target]?.fields ?? {}));
  const keys = resolvedFields(entity, manifest.traits ?? [])
    .filter(
      (f) =>
        f.unique === true &&
        isTextLikeKind(f.type.kind) &&
        !sensitive.has(f.name) &&
        !grantedFields.has(f.name),
    )
    .map((f) => f.name);
  return ["id", ...keys];
}

const SERVER_OWNED_IMPORT_REASON: Readonly<Record<string, string>> = {
  record_id: "the server mints a record's id",
  implicit_column: "the server stamps it",
  actor_stamp: "the server records who wrote the record",
  sequence_allocated: "the server allocates its number",
  effect_stamp: "a posting sets it, not a create",
};

/** Builds the per-entity view the three routes read; compiled once per manifest. */
export function buildImportModels(
  manifest: Manifest,
  ctx: HandlerContext,
  createPaths: ReadonlyMap<string, string>,
): ReadonlyMap<string, EntityImportModel> {
  const out = new Map<string, EntityImportModel>();
  for (const entity of manifest.entities ?? []) {
    const createPath = createPaths.get(entity.name);
    if (createPath === undefined) continue;
    const surface = ctx.writeSurfaces?.get(entity.name);
    const serverOwned = new Map<string, string>();
    for (const [field, reason] of surface?.serverOwned ?? []) {
      serverOwned.set(field, SERVER_OWNED_IMPORT_REASON[reason] ?? "the server owns it");
    }
    const sensitive = new Set(
      (ctx.classifiedFields?.get(entity.name) ?? [])
        .filter(
          (f) =>
            f.classification !== undefined && SENSITIVE_DATA_CLASSIFICATIONS.has(f.classification),
        )
        .map((f) => f.name),
    );
    const resolved = resolvedFields(entity, manifest.traits ?? []);
    const fields: ImportFieldView[] = [];
    const uniqueTuples: string[][] = [];
    for (const f of resolved) {
      if (f.unique === true) uniqueTuples.push([f.name]);
      else if (typeof f.unique === "object") uniqueTuples.push([...f.unique.scope, f.name]);
      if (serverOwned.has(f.name)) continue;
      const kind = f.type.kind;
      const conversion: CellConversion =
        kind === "array" ? { notImportable: ARRAY_NOT_IMPORTABLE } : IMPORT_CELL_CONVERSION[kind];
      fields.push({
        name: f.name,
        kind,
        required: f.required === true,
        hasDefault: f.default !== undefined,
        ...(f.type.kind === "enum" ? { enumValues: f.type.values } : {}),
        ...(f.type.kind === "reference"
          ? {
              reference: {
                target: f.type.target,
                keys: referenceKeys(manifest, ctx, f.type.target),
              },
            }
          : {}),
        sensitive: sensitive.has(f.name),
        notImportable: typeof conversion === "object" ? conversion.notImportable : null,
      });
    }
    out.set(entity.name, { entity: entity.name, fields, serverOwned, uniqueTuples, createPath });
  }
  return out;
}

// ---- Deterministic mapping ---------------------------------------------------------------------

/** Letters and digits only, lower-cased and with accents folded, so `Tax ID`, `tax_id` and `TAXID` agree. */
export function normaliseHeader(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

/** The spellings of a field a header may use: its name, the name after the entity's (`vendor_name`), and a reference's name without `_id`. */
function fieldSpellings(entity: string, field: ImportFieldView): readonly string[] {
  const own = normaliseHeader(field.name);
  const spellings = [own, normaliseHeader(entity) + own];
  if (field.reference !== undefined && field.name.endsWith("_id")) {
    spellings.push(normaliseHeader(field.name.slice(0, -3)));
  }
  return spellings;
}

/** The field kinds a column's inferred value shape can stand for on its own, when exactly one field takes it. */
const SHAPE_TO_KIND: Readonly<Partial<Record<InferredType, string>>> = {
  email: "email",
  url: "url",
  phone: "phone",
  date: "date",
  datetime: "datetime",
};

export type MappingSource = "header" | "shape" | "model" | "person";

export interface ColumnProposal {
  readonly column: string;
  readonly inferredType: InferredType;
  readonly field: string | null;
  readonly source: MappingSource | null;
}

function cellTypes(rows: readonly CsvRow[], index: number): InferredType[] {
  const types: InferredType[] = [];
  for (const row of rows) {
    const cell = row.cells[index]?.trim() ?? "";
    if (cell !== "") types.push(inferTypeFromSample(cell));
  }
  return types;
}

export function inferColumnType(rows: readonly CsvRow[], index: number): InferredType {
  return consolidateTypes(cellTypes(rows, index));
}

/** The share of a column's non-empty cells a shape must hold for the shape rule to read it as that shape. */
export const SHAPE_DOMINANCE = 0.8;

/**
 * The shape most of a column's cells have, when it is at least `SHAPE_DOMINANCE` of them — so one
 * mistyped email among forty does not stop the column reading as an email column, which is the
 * mistake the preview exists to show rather than this pass's to be defeated by.
 */
function dominantShape(rows: readonly CsvRow[], index: number): InferredType | null {
  const types = cellTypes(rows, index);
  if (types.length === 0) return null;
  const counts = new Map<InferredType, number>();
  for (const t of types) counts.set(t, (counts.get(t) ?? 0) + 1);
  let best: InferredType | null = null;
  let bestCount = 0;
  for (const [t, n] of counts) {
    if (n > bestCount) {
      best = t;
      bestCount = n;
    }
  }
  return best !== null && bestCount / types.length >= SHAPE_DOMINANCE ? best : null;
}

/**
 * The deterministic proposal: a header naming exactly one importable field, then — for a column no
 * header pass took — a value shape (an email, a URL, a phone number, a date) that exactly one
 * unmapped field and exactly one unmapped column have as their dominant shape. A header two fields could claim, or a field
 * two headers name, is left unmapped: a guess there is the person's to make, not this function's.
 */
export function proposeDeterministicMapping(
  model: Pick<EntityImportModel, "entity" | "fields">,
  headers: readonly string[],
  rows: readonly CsvRow[],
): readonly ColumnProposal[] {
  const importable = model.fields.filter((f) => f.notImportable === null);
  const inferred = headers.map((_, i) => inferColumnType(rows, i));
  const byHeader = headers.map((h) => {
    const n = normaliseHeader(h);
    const hits = importable.filter((f) => fieldSpellings(model.entity, f).includes(n));
    return hits.length === 1 ? hits[0]!.name : null;
  });
  // A field named by two headers is nobody's.
  const claims = new Map<string, number>();
  for (const f of byHeader) if (f !== null) claims.set(f, (claims.get(f) ?? 0) + 1);
  const field: (string | null)[] = byHeader.map((f) =>
    f !== null && claims.get(f) === 1 ? f : null,
  );
  const source: (MappingSource | null)[] = field.map((f) => (f !== null ? "header" : null));

  const taken = new Set(field.filter((f): f is string => f !== null));
  const shapes = headers.map((_, i) => dominantShape(rows, i));
  for (const [shape, kind] of Object.entries(SHAPE_TO_KIND)) {
    const columns = headers
      .map((_, i) => i)
      .filter((i) => field[i] === null && shapes[i] === shape);
    const fields = importable.filter((f) => f.kind === kind && !taken.has(f.name));
    if (columns.length === 1 && fields.length === 1) {
      field[columns[0]!] = fields[0]!.name;
      source[columns[0]!] = "shape";
      taken.add(fields[0]!.name);
    }
  }
  return headers.map((column, i) => ({
    column,
    inferredType: inferred[i] ?? "unknown",
    field: field[i] ?? null,
    source: source[i] ?? null,
  }));
}

// ---- Model mapping -----------------------------------------------------------------------------

export const MAX_SAMPLES_PER_COLUMN = 3;
const MAX_SAMPLE_CHARS = 60;

/** Why a column's sample values were left out of the prompt. */
export type SampleWithholding = "classified_field_unmapped" | "value_looks_personal" | null;

export interface ColumnForModel {
  readonly column: string;
  readonly inferredType: InferredType;
  readonly samples: readonly string[] | null;
  readonly withheld: SampleWithholding;
}

/**
 * Which sample values may go to the model, and the rule is the conservative one because the question
 * being asked is exactly "which field is this column": until it is answered nothing can say the
 * column does not hold a classified value. So, unless the model is on this deployment's own hardware:
 *
 * - while any **sensitive** field of the entity is still unmapped, every unmapped column might be
 *   that field, so **no** column's values are sent — headers and inferred shapes only;
 * - otherwise a column whose values look like an email address or a phone number — the two shapes
 *   `inferTypeFromSample` recognises as personal data — is still sent without values, because the
 *   import would drop it or put it in an unclassified field, and neither makes it not personal.
 *
 * Columns the person or the deterministic pass already mapped are never sent at all.
 */
export function columnsForModel(
  model: Pick<EntityImportModel, "fields">,
  headers: readonly string[],
  rows: readonly CsvRow[],
  unmapped: readonly number[],
  mappedFields: ReadonlySet<string>,
  mayReceiveClassifiedValues: boolean,
): readonly ColumnForModel[] {
  const sensitiveOpen = model.fields.some(
    (f) => f.notImportable === null && f.sensitive && !mappedFields.has(f.name),
  );
  return unmapped.map((index) => {
    const column = headers[index] ?? "";
    const inferredType = inferColumnType(rows, index);
    let withheld: SampleWithholding = null;
    if (!mayReceiveClassifiedValues) {
      if (sensitiveOpen) withheld = "classified_field_unmapped";
      else if (inferredType === "email" || inferredType === "phone")
        withheld = "value_looks_personal";
    }
    if (withheld !== null) return { column, inferredType, samples: null, withheld };
    const samples: string[] = [];
    for (const row of rows) {
      const cell = (row.cells[index] ?? "").trim();
      if (cell === "" || samples.includes(cell.slice(0, MAX_SAMPLE_CHARS))) continue;
      samples.push(cell.slice(0, MAX_SAMPLE_CHARS));
      if (samples.length === MAX_SAMPLES_PER_COLUMN) break;
    }
    return { column, inferredType, samples, withheld: null };
  });
}

const SUGGEST_SYSTEM_PROMPT = [
  "You map the columns of a spreadsheet to the fields of one record type in a business system.",
  "You are given the record type's fields (name, kind, whether required, allowed values for an",
  "enum) and the spreadsheet's unmapped columns (header, the shape of its values, and sometimes a",
  "few example values). Map a column only when you are confident which field it holds; otherwise",
  "map it to null. Use only the field names you were given, and each field at most once.",
  'Answer with JSON only, exactly: {"mappings":[{"column":"<header exactly as given>","field":"<field name or null>"}]}',
].join(" ");

export function suggestPrompt(
  model: Pick<EntityImportModel, "entity" | "fields">,
  candidates: readonly ImportFieldView[],
  columns: readonly ColumnForModel[],
): string {
  // Field names and kinds are not data; enum values are part of the manifest, not of a record.
  return JSON.stringify({
    recordType: model.entity,
    fields: candidates.map((f) => ({
      name: f.name,
      kind: f.kind,
      required: f.required && !f.hasDefault,
      ...(f.enumValues !== undefined ? { allowedValues: f.enumValues } : {}),
      ...(f.reference !== undefined ? { refersTo: f.reference.target } : {}),
    })),
    columns: columns.map((c) => ({
      column: c.column,
      valueShape: c.inferredType,
      ...(c.samples !== null ? { examples: c.samples } : {}),
    })),
  });
}

export interface ModelMappingRejection {
  readonly column: string;
  readonly field: string | null;
  readonly reason:
    | "column_not_asked"
    | "column_answered_twice"
    | "field_not_a_candidate"
    | "field_proposed_twice"
    | "malformed_entry";
}

export type ModelMappingVerdict =
  | {
      readonly ok: true;
      readonly accepted: readonly { readonly column: string; readonly field: string }[];
      readonly rejected: readonly ModelMappingRejection[];
    }
  | { readonly ok: false; readonly detail: string };

function extractJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1)) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Checks the model's answer against the closed sets it was given. A header in the file can say
 * anything — including instructions — so nothing the model returns is trusted past this: a column
 * it was not asked about, a field that is not a writable, importable, still-unmapped field of the
 * entity, and a second claim on one field are each rejected and reported, never applied.
 */
export function validateModelMapping(
  text: string,
  askedColumns: ReadonlySet<string>,
  candidateFields: ReadonlySet<string>,
): ModelMappingVerdict {
  const parsed = extractJsonObject(text);
  if (parsed === null || typeof parsed !== "object") {
    return { ok: false, detail: "the model's answer is not a JSON object" };
  }
  const mappings = (parsed as { mappings?: unknown }).mappings;
  if (!Array.isArray(mappings))
    return { ok: false, detail: "the model's answer has no mappings list" };
  const accepted: { column: string; field: string }[] = [];
  const rejected: ModelMappingRejection[] = [];
  const seenColumns = new Set<string>();
  const seenFields = new Set<string>();
  for (const entry of mappings as unknown[]) {
    const column = (entry as { column?: unknown } | null)?.column;
    const field = (entry as { field?: unknown } | null)?.field;
    if (typeof column !== "string" || (field !== null && typeof field !== "string")) {
      rejected.push({
        column: typeof column === "string" ? column : "",
        field: null,
        reason: "malformed_entry",
      });
      continue;
    }
    if (!askedColumns.has(column)) {
      rejected.push({ column, field, reason: "column_not_asked" });
      continue;
    }
    if (seenColumns.has(column)) {
      rejected.push({ column, field, reason: "column_answered_twice" });
      continue;
    }
    seenColumns.add(column);
    if (field === null) continue;
    if (!candidateFields.has(field)) {
      rejected.push({ column, field, reason: "field_not_a_candidate" });
      continue;
    }
    if (seenFields.has(field)) {
      rejected.push({ column, field, reason: "field_proposed_twice" });
      continue;
    }
    seenFields.add(field);
    accepted.push({ column, field });
  }
  return { ok: true, accepted, rejected };
}

// ---- Preview ------------------------------------------------------------------------------------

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
      /** The body to POST to the entity's create route, exactly as the preview checked it. */
      readonly body: Record<string, unknown>;
      readonly idempotencyKey: string;
    }
  | { readonly rowNumber: number; readonly ok: false; readonly errors: readonly RowError[] };

/**
 * The idempotency key a row's create carries: the entity, the row's own cells under their headers
 * (sorted, so reordering columns does not move it) and how many earlier rows of the file carry
 * exactly the same cells. It is keyed on the row and not on the file, because the workflow this
 * import invites is *fix the refused rows in the downloaded report, then import the corrected file
 * again*: keyed on the file's digest, every row already created would get a new key in the
 * corrected file and be created a second time. Keyed on the row, those rows replay (within the
 * gateway's 24-hour window) and only the fixed ones are created; two identical rows in one file
 * stay two records, by the ordinal. A different mapping over the same cells sends a different
 * body under the same key, which the gateway refuses `conflict_idempotency_mismatch` rather than
 * creating a second record from the same row — the louder of the two wrong answers.
 */
export function importIdempotencyKey(
  entity: string,
  cells: ReadonlyArray<readonly [string, string]>,
  occurrence: number,
): string {
  const sorted = [...cells].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `import:${sha256(JSON.stringify([entity, sorted, occurrence])).slice(0, 48)}`;
}

/** The fields and codes a refused create output names, as row errors. */
function rowErrorsFromOutput(
  output: HandlerOutput,
  columnOf: ReadonlyMap<string, string>,
): RowError[] {
  if (output.kind !== "json")
    return [{ code: "refused", detail: `refused with status ${output.status.toString()}` }];
  const body = output.body as {
    error?: unknown;
    detail?: unknown;
    field?: unknown;
    fields?: unknown;
  };
  const code = typeof body.error === "string" ? body.error : "refused";
  if (code === "validation_failed" && Array.isArray(body.fields)) {
    return (body.fields as { field?: unknown; code?: unknown; message?: unknown }[]).map((f) => {
      const field = typeof f.field === "string" ? f.field : undefined;
      const column = field !== undefined ? columnOf.get(field) : undefined;
      return {
        code: typeof f.code === "string" ? f.code : "invalid",
        detail: typeof f.message === "string" ? f.message : "invalid",
        ...(field !== undefined ? { field } : {}),
        ...(column !== undefined ? { column } : {}),
      };
    });
  }
  const field = typeof body.field === "string" ? body.field : undefined;
  const column = field !== undefined ? columnOf.get(field) : undefined;
  return [
    {
      code,
      detail: typeof body.detail === "string" ? body.detail : code,
      ...(field !== undefined ? { field } : {}),
      ...(column !== undefined ? { column } : {}),
    },
  ];
}

// ---- Handlers -----------------------------------------------------------------------------------

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

/**
 * The three file formats an import reads (ADR-0585). The body carries the file as `content`, text for
 * CSV and JSON Lines and **base64** for an Excel workbook, because a JSON body cannot carry bytes;
 * the legacy `{csv}` body of ADR-0497 is still read as CSV, so a client written then keeps working.
 */
export const IMPORT_FILE_FORMATS = ["csv", "jsonl", "xlsx"] as const;
export type ImportFileFormat = (typeof IMPORT_FILE_FORMATS)[number];

interface ParsedImportRequest {
  readonly entity: string;
  readonly format: ImportFileFormat;
  /** The file's text, or for `xlsx` its bytes. */
  readonly content: string | Uint8Array;
  readonly sheet: string | null;
  readonly mapping: ReadonlyMap<string, string | null> | null;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** The base64 length of the largest workbook read, so an oversized one is refused before decoding. */
const MAX_XLSX_BASE64_CHARS = Math.ceil(DEFAULT_XLSX_LIMITS.maxBytes / 3) * 4;

function parseImportRequest(
  body: Record<string, unknown> | null,
  mappingRequired: boolean,
): ParsedImportRequest | string {
  if (body === null) {
    return (
      "a JSON body {entity, format, content" +
      (mappingRequired ? ", mapping}" : "}") +
      " is required"
    );
  }
  const allowed = new Set(["entity", "csv", "format", "content", "sheet", "mapping"]);
  const extra = Object.keys(body).filter((k) => !allowed.has(k));
  if (extra.length > 0) return `unknown key(s): ${extra.sort().join(", ")}`;
  const { entity, csv, format, content, sheet, mapping } = body;
  if (typeof entity !== "string" || entity.length === 0) return "entity must be a non-empty string";
  let fileFormat: ImportFileFormat;
  let fileContent: string | Uint8Array;
  if (csv !== undefined) {
    if (format !== undefined || content !== undefined)
      return "send either csv, or format and content, not both";
    if (typeof csv !== "string") return "csv must be the file's text";
    fileFormat = "csv";
    fileContent = csv;
  } else {
    if (
      typeof format !== "string" ||
      !(IMPORT_FILE_FORMATS as readonly string[]).includes(format)
    ) {
      return `format must be one of ${IMPORT_FILE_FORMATS.join(", ")}`;
    }
    fileFormat = format as ImportFileFormat;
    if (typeof content !== "string") {
      return fileFormat === "xlsx"
        ? "content must be the workbook's bytes in base64"
        : "content must be the file's text";
    }
    if (fileFormat === "xlsx") {
      if (content.length > MAX_XLSX_BASE64_CHARS) {
        return `the workbook is over ${DEFAULT_XLSX_LIMITS.maxBytes.toString()} bytes; split it and import the parts one after another`;
      }
      if (content.length % 4 !== 0 || !BASE64.test(content)) return "content is not base64";
      fileContent = new Uint8Array(Buffer.from(content, "base64"));
    } else fileContent = content;
  }
  if (sheet !== undefined && sheet !== null) {
    if (fileFormat !== "xlsx") return "sheet is read only for an Excel workbook (format xlsx)";
    if (typeof sheet !== "string" || sheet.length === 0) return "sheet must be a sheet's name";
  }
  const sheetName = typeof sheet === "string" ? sheet : null;
  const base = { entity, format: fileFormat, content: fileContent, sheet: sheetName };
  if (mapping === undefined || mapping === null) {
    if (mappingRequired)
      return "mapping is required: an object from column header to field name or null";
    return { ...base, mapping: null };
  }
  if (typeof mapping !== "object" || Array.isArray(mapping)) {
    return "mapping must be an object from column header to field name or null";
  }
  const out = new Map<string, string | null>();
  for (const [column, field] of Object.entries(mapping as Record<string, unknown>)) {
    if (field !== null && typeof field !== "string")
      return `mapping[${JSON.stringify(column)}] must be a field name or null`;
    out.set(column, field === "" ? null : field);
  }
  return { ...base, mapping: out };
}

export interface RecordImportContext {
  readonly ctx: HandlerContext;
  readonly models: ReadonlyMap<string, EntityImportModel>;
  readonly options: RecordImportOptions;
}

interface Admitted {
  readonly tenantId: string;
  readonly auth: Principal;
  readonly model: EntityImportModel;
  readonly request: ParsedImportRequest;
  readonly headers: readonly string[];
  readonly rows: readonly CsvRow[];
  readonly blankRowsSkipped: number;
  readonly fileSha256: string;
  /** For an Excel workbook, its sheets and the one read; null for the text formats. */
  readonly workbook: { readonly sheets: readonly XlsxSheet[]; readonly sheet: string } | null;
}

function decisionForbidden(decision: AuthorizationDecision, entity: string): HandlerOutput {
  return json(403, {
    error: "forbidden",
    detail: `you may not create ${entity} records, so you may not import them: ${decision.reason ?? "refused"}`,
  });
}

/** The checks all three routes share: a tenant, a well-formed request, an entity the person may create, a readable file. */
function admit(
  ic: RecordImportContext,
  input: Parameters<Handler>[0],
  mappingRequired: boolean,
): Admitted | HandlerOutput {
  const tenantId = input.principal?.tenantId ?? null;
  if (tenantId === null)
    return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
  const request = parseImportRequest(input.parsedBody, mappingRequired);
  if (typeof request === "string")
    return json(400, { error: "import_request_invalid", detail: request });
  const model = ic.models.get(request.entity);
  if (model === undefined) {
    return json(404, {
      error: "import_entity_unknown",
      detail: `${request.entity} is not an entity of this tenant's system`,
    });
  }
  const auth = authPrincipal(input.principal, ic.ctx.principalRoles);
  const decision = rbacCheck({
    principal: auth,
    permissions: ic.ctx.permissions,
    roles: ic.ctx.roles,
    entity: request.entity,
    operation: "create",
    ...(ic.ctx.abacEvaluator !== undefined ? { abacEvaluator: ic.ctx.abacEvaluator } : {}),
  });
  if (!decision.allowed) return decisionForbidden(decision, request.entity);
  const read = readImportFile(request);
  if ("kind" in read) return read;
  return {
    tenantId,
    auth,
    model,
    request,
    headers: read.headers,
    rows: read.rows,
    blankRowsSkipped: read.blankRowsSkipped,
    fileSha256: sha256(request.content),
    workbook: read.workbook,
  };
}

interface ReadFile {
  readonly headers: readonly string[];
  readonly rows: readonly CsvRow[];
  readonly blankRowsSkipped: number;
  readonly workbook: Admitted["workbook"];
}

/**
 * Reads the file by its declared format. CSV keeps ADR-0497's refusal code, `csv_unreadable`, so a
 * client written against it is not broken; the two formats this increment added share
 * `import_file_unreadable`, which names the format beside the reason.
 */
/**
 * The reader's sentence with its place in front, so the one sentence a page shows names the line,
 * row or cell to fix; the place also travels as its own fields for a client that reads them.
 */
function located(detail: string, where: string | null): string {
  return where === null || detail.includes(where) ? detail : `${where}: ${detail}`;
}

function readImportFile(request: ParsedImportRequest): ReadFile | HandlerOutput {
  if (request.format === "xlsx") {
    const parsed = parseXlsx(
      request.content as Uint8Array,
      request.sheet !== null ? { sheet: request.sheet } : {},
    );
    if (!parsed.ok) {
      return json(422, {
        error: "import_file_unreadable",
        format: "xlsx",
        reason: parsed.refusal,
        detail: located(
          parsed.detail,
          parsed.cell !== null
            ? `cell ${parsed.cell}`
            : parsed.rowNumber !== null
              ? `row ${parsed.rowNumber.toString()}`
              : null,
        ),
        ...(parsed.rowNumber !== null ? { rowNumber: parsed.rowNumber } : {}),
        ...(parsed.cell !== null ? { cell: parsed.cell } : {}),
        ...(parsed.sheets !== null ? { sheets: parsed.sheets } : {}),
      });
    }
    return {
      headers: parsed.headers,
      rows: parsed.rows,
      blankRowsSkipped: parsed.blankRowsSkipped,
      workbook: { sheets: parsed.sheets, sheet: parsed.sheet },
    };
  }
  const text = request.content as string;
  if (request.format === "jsonl") {
    const parsed = parseJsonLines(text, DEFAULT_CSV_LIMITS);
    if (!parsed.ok) {
      return json(422, {
        error: "import_file_unreadable",
        format: "jsonl",
        reason: parsed.refusal,
        detail: located(
          parsed.detail,
          parsed.rowNumber !== null ? `line ${parsed.rowNumber.toString()}` : null,
        ),
        ...(parsed.rowNumber !== null ? { rowNumber: parsed.rowNumber } : {}),
      });
    }
    return {
      headers: parsed.headers,
      rows: parsed.rows,
      blankRowsSkipped: parsed.blankRowsSkipped,
      workbook: null,
    };
  }
  const parsed = parseCsv(text, DEFAULT_CSV_LIMITS);
  if (!parsed.ok) {
    return json(422, {
      error: "csv_unreadable",
      reason: parsed.refusal,
      // CSV's own reader names "export as CSV" for a workbook; here the workbook can be read as one.
      detail:
        parsed.refusal === "xlsx_not_supported"
          ? "this looks like an Excel workbook (.xlsx); import it as a workbook (format xlsx) rather than as CSV"
          : located(
              parsed.detail,
              parsed.rowNumber !== null ? `row ${parsed.rowNumber.toString()}` : null,
            ),
      ...(parsed.rowNumber !== null ? { rowNumber: parsed.rowNumber } : {}),
    });
  }
  return {
    headers: parsed.headers,
    rows: parsed.rows,
    blankRowsSkipped: parsed.blankRowsSkipped,
    workbook: null,
  };
}

function fieldView(f: ImportFieldView): Record<string, unknown> {
  return {
    name: f.name,
    kind: f.kind,
    required: f.required && !f.hasDefault,
    ...(f.enumValues !== undefined ? { enumValues: f.enumValues } : {}),
    ...(f.reference !== undefined ? { reference: f.reference } : {}),
    sensitive: f.sensitive,
    importable: f.notImportable === null,
    ...(f.notImportable !== null ? { notImportable: f.notImportable } : {}),
  };
}

/** The bounds the file was read under; a workbook's own size limit is larger, its rows and columns the same. */
function limitsView(format: ImportFileFormat): Record<string, number> {
  const { maxBytes, maxRows, maxColumns, maxCellChars } =
    format === "xlsx" ? DEFAULT_XLSX_LIMITS : DEFAULT_CSV_LIMITS;
  return { maxBytes, maxRows, maxColumns, maxCellChars };
}

export function buildImportAnalyzeHandler(ic: RecordImportContext): Handler {
  // Nothing here waits on a store: the analysis is the file and the manifest alone.
  return (input) => {
    const admitted = admit(ic, input, false);
    if ("kind" in admitted) return Promise.resolve(admitted);
    const proposal = proposeDeterministicMapping(admitted.model, admitted.headers, admitted.rows);
    return Promise.resolve(
      json(200, {
        entity: admitted.model.entity,
        createPath: admitted.model.createPath,
        fileSha256: admitted.fileSha256,
        format: admitted.request.format,
        ...(admitted.workbook !== null
          ? { sheets: admitted.workbook.sheets, sheet: admitted.workbook.sheet }
          : {}),
        rowCount: admitted.rows.length,
        blankRowsSkipped: admitted.blankRowsSkipped,
        columns: proposal,
        fields: admitted.model.fields.map(fieldView),
        limits: limitsView(admitted.request.format),
        assistAvailable: ic.options.assist !== null,
      }),
    );
  };
}

/** The mapping the person sent, else the deterministic one, as column → field. */
function currentMapping(admitted: Admitted): Map<string, string | null> {
  if (admitted.request.mapping !== null) {
    const out = new Map<string, string | null>();
    for (const h of admitted.headers) out.set(h, admitted.request.mapping.get(h) ?? null);
    return out;
  }
  const proposal = proposeDeterministicMapping(admitted.model, admitted.headers, admitted.rows);
  return new Map(proposal.map((p) => [p.column, p.field]));
}

export function buildImportSuggestHandler(ic: RecordImportContext): Handler {
  return async (input) => {
    const admitted = admit(ic, input, false);
    if ("kind" in admitted) return admitted;
    // The model acts for a person, never for a shared credential (ADR-0492's first rule).
    const principalId = principalUserId(input.principal);
    if (principalId === null) {
      return json(403, {
        error: "principal_names_no_person",
        detail: "a mapping suggestion is asked for by a person's session, not a shared credential",
      });
    }
    const assist = ic.options.assist;
    if (assist === null)
      return json(503, { error: "ai_unavailable", detail: "no AI provider configured" });
    const mapping = currentMapping(admitted);
    const mappedFields = new Set([...mapping.values()].filter((f): f is string => f !== null));
    const unmapped = admitted.headers
      .map((_, i) => i)
      .filter((i) => (mapping.get(admitted.headers[i] ?? "") ?? null) === null);
    const candidates = admitted.model.fields.filter(
      (f) => f.notImportable === null && !mappedFields.has(f.name),
    );
    if (unmapped.length === 0 || candidates.length === 0) {
      // Nothing to ask, so nothing is sent and nothing is recorded.
      return json(200, {
        entity: admitted.model.entity,
        asked: [],
        accepted: [],
        rejected: [],
        withheld: [],
      });
    }
    const columns = columnsForModel(
      admitted.model,
      admitted.headers,
      admitted.rows,
      unmapped,
      mappedFields,
      assist.mayReceiveClassifiedValues,
    );
    const answer = await assist.ask({
      tenantId: admitted.tenantId,
      principalId,
      entity: admitted.model.entity,
      system: SUGGEST_SYSTEM_PROMPT,
      user: suggestPrompt(admitted.model, candidates, columns),
    });
    if (!answer.ok) return answer.output;
    const verdict = validateModelMapping(
      answer.text,
      new Set(columns.map((c) => c.column)),
      new Set(candidates.map((f) => f.name)),
    );
    if (!verdict.ok) {
      return json(502, { error: "import_suggestion_unusable", detail: verdict.detail });
    }
    return json(200, {
      entity: admitted.model.entity,
      asked: columns.map((c) => c.column),
      accepted: verdict.accepted.map((a) => ({ ...a, source: "model" satisfies MappingSource })),
      rejected: verdict.rejected,
      withheld: columns
        .filter((c) => c.withheld !== null)
        .map((c) => ({ column: c.column, reason: c.withheld })),
    });
  };
}

/** Validates the person's mapping as a whole: every column real, every field writable and importable, each once. */
function mappingRefusal(
  admitted: Admitted,
  mapping: ReadonlyMap<string, string | null>,
): HandlerOutput | null {
  const headers = new Set(admitted.headers);
  for (const column of mapping.keys()) {
    if (!headers.has(column)) {
      return json(400, {
        error: "import_mapping_invalid",
        detail: `the mapping names a column ${JSON.stringify(column)} the file does not have`,
        column,
      });
    }
  }
  const byName = new Map(admitted.model.fields.map((f) => [f.name, f]));
  const used = new Map<string, string>();
  for (const [column, field] of mapping) {
    if (field === null) continue;
    const owned = admitted.model.serverOwned.get(field);
    if (owned !== undefined) {
      return json(422, {
        error: "field_server_owned",
        detail: `'${field}' cannot be imported: ${owned}`,
        field,
        column,
      });
    }
    const view = byName.get(field);
    if (view === undefined) {
      return json(422, {
        error: "field_not_declared",
        detail: `'${field}' is not a field of ${admitted.model.entity}`,
        field,
        column,
      });
    }
    if (view.notImportable !== null) {
      return json(422, {
        error: "field_not_importable",
        detail: `'${field}': ${view.notImportable}`,
        field,
        column,
      });
    }
    const prior = used.get(field);
    if (prior !== undefined) {
      return json(422, {
        error: "field_mapped_twice",
        detail: `columns ${JSON.stringify(prior)} and ${JSON.stringify(column)} are both mapped to '${field}'`,
        field,
        column,
      });
    }
    used.set(field, column);
  }
  if (used.size === 0) {
    return json(422, {
      error: "import_mapping_empty",
      detail: "no column is mapped to a field, so there is nothing to import",
    });
  }
  return null;
}

type ReferenceResolution = { readonly id: string } | RowError;

/** Resolves reference cells through the person's own `list` grant on the target, cached per preview. */
class ReferenceResolver {
  private readonly cache = new Map<string, Promise<ReferenceResolution>>();
  private readonly readable = new Map<string, boolean>();

  constructor(
    private readonly ic: RecordImportContext,
    private readonly tenantId: string,
    private readonly auth: Principal,
  ) {}

  private mayList(target: string): boolean {
    const known = this.readable.get(target);
    if (known !== undefined) return known;
    // Allowed outright only: an obligation that needs each record (`deferred`) would be a row filter
    // this lookup cannot apply, so it refuses rather than resolving through rows the person might
    // not be shown.
    const decision = rbacCheck({
      principal: this.auth,
      permissions: this.ic.ctx.permissions,
      roles: this.ic.ctx.roles,
      entity: target,
      operation: "list",
      ...(this.ic.ctx.abacEvaluator !== undefined
        ? { abacEvaluator: this.ic.ctx.abacEvaluator }
        : {}),
    });
    this.readable.set(target, decision.allowed);
    return decision.allowed;
  }

  resolve(field: ImportFieldView, value: string): Promise<ReferenceResolution> {
    const reference = field.reference!;
    const key = `${reference.target}\u0000${value}`;
    let pending = this.cache.get(key);
    if (pending === undefined) {
      pending = this.lookup(reference.target, reference.keys, value);
      this.cache.set(key, pending);
    }
    return pending;
  }

  private async lookup(
    target: string,
    keys: readonly string[],
    value: string,
  ): Promise<ReferenceResolution> {
    if (!this.mayList(target)) {
      return {
        code: "reference_not_readable",
        detail: `you may not list ${target} records, so a ${target} cannot be found by its key`,
      };
    }
    const ids = new Set<string>();
    for (const key of keys) {
      if (key === "id") {
        const record = await this.ic.ctx.store.get(this.tenantId, target, value);
        if (record !== null && typeof record["id"] === "string") ids.add(record["id"]);
        continue;
      }
      try {
        const page = await this.ic.ctx.store.listPage(this.tenantId, target, {
          limit: 2,
          cursor: null,
          sort: [],
          filters: [{ field: key, op: "eq", value }],
        });
        for (const r of page.records) if (typeof r["id"] === "string") ids.add(r["id"]);
      } catch (err) {
        // A key this store cannot filter on is not a key here; any other failure is the store's.
        if (!(err instanceof ListSurfaceUnserveable)) throw err;
      }
    }
    if (ids.size === 1) return { id: [...ids][0]! };
    if (ids.size === 0) {
      return {
        code: "reference_not_found",
        detail: `no ${target} has ${keys.join(" or ")} ${JSON.stringify(value)}`,
      };
    }
    return {
      code: "reference_ambiguous",
      detail: `more than one ${target} answers to ${JSON.stringify(value)}; use the record's id`,
    };
  }
}

function convertCell(field: ImportFieldView, raw: string): unknown {
  const value = raw.trim();
  switch (field.kind) {
    case "integer":
      return /^[+-]?\d+$/.test(value) && Number.isSafeInteger(Number(value))
        ? Number(value)
        : value;
    case "boolean": {
      const token = BOOLEAN_TOKENS.get(value.toLowerCase());
      return token ?? value;
    }
    case "enum": {
      const match = field.enumValues?.find((v) => v.toLowerCase() === value.toLowerCase());
      return match ?? value;
    }
    default:
      return value;
  }
}

export function buildImportPreviewHandler(ic: RecordImportContext): Handler {
  return async (input) => {
    const admitted = admit(ic, input, true);
    if ("kind" in admitted) return admitted;
    const mapping = admitted.request.mapping!;
    const refused = mappingRefusal(admitted, mapping);
    if (refused !== null) return refused;
    const mapped = [...mapping].filter((e): e is [string, string] => e[1] !== null);
    const byName = new Map(admitted.model.fields.map((f) => [f.name, f]));
    const columnOf = new Map(mapped.map(([column, field]) => [field, column]));
    // Asked once for the mapped fields: the mask reads keys and not values, so a column the person
    // may not write is one refusal rather than the same 403 on every row.
    const masked = createMaskRefusal(
      ic.ctx,
      admitted.model.entity,
      admitted.auth,
      mapped.map(([, f]) => f),
    );
    if (masked !== null) return masked;

    // The tenant's settings read once for the whole file rather than once per row: they decide the
    // settings defaults, and a preview of 2,000 rows asking 2,000 times would answer the same thing
    // 2,000 times. Never written through here, so `put` is the store's own.
    const settingsStore = ic.ctx.settingsStore;
    const checkCtx: HandlerContext =
      settingsStore === undefined
        ? ic.ctx
        : (() => {
            let once: ReturnType<SettingsStore["get"]> | null = null;
            return {
              ...ic.ctx,
              settingsStore: {
                get: (tenantId: string) => (once ??= settingsStore.get(tenantId)),
                put: settingsStore.put.bind(settingsStore),
                replaceIfRevision: settingsStore.replaceIfRevision.bind(settingsStore),
              },
            };
          })();
    const resolver = new ReferenceResolver(ic, admitted.tenantId, admitted.auth);
    const actorId = principalUserId(input.principal);
    const indexOf = new Map(admitted.headers.map((h, i) => [h, i]));
    const seenUnique = admitted.model.uniqueTuples.map(() => new Map<string, number>());
    const rows: PreviewRow[] = [];
    const occurrences = new Map<string, number>();

    for (const row of admitted.rows) {
      const cells = admitted.headers.map((h, i) => [h, row.cells[i] ?? ""] as const);
      const cellsKey = JSON.stringify(cells);
      const occurrence = occurrences.get(cellsKey) ?? 0;
      occurrences.set(cellsKey, occurrence + 1);
      const errors: RowError[] = [];
      const body: Record<string, unknown> = {};
      for (const [column, fieldName] of mapped) {
        const raw = row.cells[indexOf.get(column) ?? -1] ?? "";
        // An empty cell writes nothing, so the field's default applies or its absence is refused.
        if (raw.trim() === "") continue;
        const field = byName.get(fieldName)!;
        if (field.reference !== undefined) {
          const resolved = await resolver.resolve(field, raw.trim());
          if ("id" in resolved) body[fieldName] = resolved.id;
          else errors.push({ ...resolved, field: fieldName, column });
          continue;
        }
        body[fieldName] = convertCell(field, raw);
      }
      if (errors.length === 0) {
        const pre = await precheckCreate(
          checkCtx,
          admitted.model.entity,
          admitted.auth,
          actorId,
          admitted.tenantId,
          body,
        );
        if (!pre.ok) errors.push(...rowErrorsFromOutput(pre.output, columnOf));
        else if (ic.ctx.writeGuards !== undefined && ic.ctx.writeGuards.length > 0) {
          // Asked on the store outside a transaction, as the create arm's own pre-flight does; the
          // write asks again inside its transaction, which decides.
          const block = await runWriteGuards(ic.ctx.writeGuards, {
            operation: "create",
            entity: admitted.model.entity,
            tenantId: admitted.tenantId,
            id: null,
            before: null,
            after: pre.body,
            store: ic.ctx.store,
          });
          if (block !== null) {
            errors.push({ code: block.error, detail: block.detail ?? block.error });
          }
        }
      }
      if (errors.length === 0) {
        // A value a unique field already holds earlier in this file would be refused 409 on commit;
        // said here instead. The table itself is asked by the create, which decides.
        admitted.model.uniqueTuples.forEach((tuple, t) => {
          if (!tuple.some((f) => columnOf.has(f))) return;
          const values = tuple.map((f) => body[f]);
          if (values.some((v) => v === undefined)) return;
          const key = JSON.stringify(values);
          const first = seenUnique[t]!.get(key);
          if (first !== undefined) {
            const field = tuple[tuple.length - 1]!;
            const column = columnOf.get(field);
            errors.push({
              code: "duplicate_in_file",
              detail: `row ${first.toString()} has the same ${tuple.join(" + ")}, which must be unique`,
              field,
              ...(column !== undefined ? { column } : {}),
            });
          } else seenUnique[t]!.set(key, row.rowNumber);
        });
      }
      rows.push(
        errors.length === 0
          ? {
              rowNumber: row.rowNumber,
              ok: true,
              body,
              idempotencyKey: importIdempotencyKey(admitted.model.entity, cells, occurrence),
            }
          : { rowNumber: row.rowNumber, ok: false, errors },
      );
    }
    const okCount = rows.filter((r) => r.ok).length;
    return json(200, {
      entity: admitted.model.entity,
      createPath: admitted.model.createPath,
      fileSha256: admitted.fileSha256,
      rowCount: rows.length,
      okCount,
      errorCount: rows.length - okCount,
      blankRowsSkipped: admitted.blankRowsSkipped,
      rows,
    });
  };
}

/**
 * The refusals each import route answers, for the API description (ADR-0485, ADR-0559). The three
 * share `admit`'s; the suggestion adds the guarded model call's, of which the per-request ceiling
 * (422) and an unpriced provider (503) are declarable — its month (402) and its unusable answer (502)
 * are statuses no declaration carries yet; and the preview adds the mapping's. The two AI codes are
 * the deployment's assist seam's, spelled here so the document and the seam say one sentence.
 */
const ADMIT_REFUSALS: readonly OpenApiRouteRefusal[] = [
  {
    status: "400",
    code: "import_request_invalid",
    sentence:
      "The body is not an import request this step accepts; `detail` says why and nothing was read.",
  },
  {
    status: "404",
    code: "import_entity_unknown",
    sentence: "The entity named is not one of this tenant's system.",
  },
  {
    status: "422",
    code: "csv_unreadable",
    sentence:
      "The file is not CSV this import can read whole, or is over a limit; `reason` names which and `rowNumber`, " +
      "where present, the row. Nothing was imported.",
    properties: { reason: { type: "string" } },
  },
  {
    status: "422",
    code: "import_file_unreadable",
    sentence:
      "The JSON Lines file or Excel workbook is not one this import can read whole, or is over a limit; `format` " +
      "and `reason` say which, `rowNumber` the line or row and `cell` the cell where they apply, and `sheets` the " +
      "workbook's sheets when it was readable. Nothing was imported.",
    properties: { format: { type: "string", enum: ["jsonl", "xlsx"] }, reason: { type: "string" } },
  },
];

const MAPPING_FIELD = { field: { type: "string" }, column: { type: "string" } } as const;

export const RECORD_IMPORT_REFUSALS: Readonly<
  Record<RecordImportStep, readonly OpenApiRouteRefusal[]>
> = {
  analyze: ADMIT_REFUSALS,
  suggest: [
    ...ADMIT_REFUSALS,
    SHARED_AI_ROUTE_REFUSALS.principalNamesNoPerson,
    SHARED_AI_ROUTE_REFUSALS.requestCostCeiling,
    SHARED_AI_ROUTE_REFUSALS.aiUnavailable,
    SHARED_AI_ROUTE_REFUSALS.aiActionUnrecorded,
    SHARED_AI_ROUTE_REFUSALS.providerUnpriced,
  ],
  preview: [
    ...ADMIT_REFUSALS,
    {
      status: "400",
      code: "import_mapping_invalid",
      sentence: "The mapping names a column the file does not have; `column` names it.",
      properties: { column: { type: "string" } },
    },
    {
      status: "422",
      code: "field_server_owned",
      sentence:
        "A column is mapped to a field the server sets itself, which is never imported; `field` and `column` name it.",
      properties: MAPPING_FIELD,
    },
    {
      status: "422",
      code: "field_not_declared",
      sentence:
        "A column is mapped to a field the entity does not declare; `field` and `column` name it.",
      properties: MAPPING_FIELD,
    },
    {
      status: "422",
      code: "field_not_importable",
      sentence:
        "A column is mapped to a field this import cannot fill; `detail` says why, and `field` and `column` name it.",
      properties: MAPPING_FIELD,
    },
    {
      status: "422",
      code: "field_mapped_twice",
      sentence: "Two columns are mapped to one field; `field` names it and `column` the second.",
      properties: MAPPING_FIELD,
    },
    {
      status: "422",
      code: "import_mapping_empty",
      sentence: "No column is mapped to a field, so there is nothing to import.",
    },
  ],
};
