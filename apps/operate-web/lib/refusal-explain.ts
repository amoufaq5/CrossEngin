// Turns a caught request error into the catalog's explanation (ADR-0495).
//
// Read structurally rather than by class, as `classifyRequestFailure` reads them: `ApiError`,
// `PlatformError`, `ReviewError`, `DesignError` and the rest each carry `status` and `code`, and
// `ApiError` also carries the parsed body's `fields` and the problem `type`. A class with no
// `fields` simply gets the entry's field-free wording.

import { REFUSAL_CATALOG, type RefusalFields } from "@/lib/refusal-catalog";

export interface RefusalExplanation {
  /** The key the entry was found under: a code, or a problem type URI. */
  readonly code: string;
  readonly status: number | null;
  readonly what: string;
  readonly fix: string;
  /** The server's own sentence, for a developer. */
  readonly detail: string;
}

/** What a caught error says about the refusal, whatever its class. */
export interface RefusalFacts {
  readonly status: number | null;
  readonly code: string | null;
  readonly problemType: string | null;
  readonly detail: string;
  readonly fields: RefusalFields;
}

const EMPTY: RefusalFields = Object.freeze({});

function stringProp(err: object, key: string): string | null {
  const v = (err as Record<string, unknown>)[key];
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

export function refusalFacts(err: unknown): RefusalFacts | null {
  if (typeof err !== "object" || err === null) return null;
  const status = (err as { status?: unknown }).status;
  const fields = (err as { fields?: unknown }).fields;
  return {
    status: typeof status === "number" && status > 0 ? status : null,
    code: stringProp(err, "code"),
    problemType: stringProp(err, "problemType"),
    detail: stringProp(err, "detail") ?? (err instanceof Error ? err.message : ""),
    fields: typeof fields === "object" && fields !== null ? (fields as RefusalFields) : EMPTY,
  };
}

/**
 * The catalog's entry for this error, or `null` when the error names no code the catalog knows —
 * which is what decides whether a page offers to ask the model instead.
 */
export function explainRefusal(err: unknown): RefusalExplanation | null {
  const facts = refusalFacts(err);
  if (facts === null) return null;
  for (const key of [facts.code, facts.problemType]) {
    if (key === null || !Object.prototype.hasOwnProperty.call(REFUSAL_CATALOG, key)) continue;
    const entry = REFUSAL_CATALOG[key];
    if (entry === undefined) continue;
    const render = (t: string | ((f: RefusalFields) => string)): string => (typeof t === "string" ? t : t(facts.fields));
    return { code: key, status: facts.status, what: render(entry.what), fix: render(entry.fix), detail: facts.detail };
  }
  return null;
}

/** What `POST /v1/ai/explain-refusal` is sent: only what the person already saw. */
export interface ExplainRequestBody {
  readonly code: string | null;
  readonly status: number;
  readonly operation?: string;
  readonly detail?: string;
}

const OPERATION = /^(GET|POST|PUT|PATCH|DELETE) \/[A-Za-z0-9_.{}/-]*$/;
const CODE = /^[A-Za-z0-9_:/.-]{1,200}$/;

/**
 * The body the console sends to ask the model, or `null` when there is nothing to ask about: no
 * status means no answer came back, which the outage sentence already covers, and a catalogued
 * code is explained without a model. The operation is the API path, which the server reduces to a
 * template before the model sees it.
 */
export function explainRequestBody(err: unknown, operation?: string): ExplainRequestBody | null {
  if (explainRefusal(err) !== null) return null;
  const facts = refusalFacts(err);
  if (facts === null || facts.status === null) return null;
  const code = facts.code ?? facts.problemType;
  return {
    code: code !== null && CODE.test(code) ? code : null,
    status: facts.status,
    ...(operation !== undefined && OPERATION.test(operation) ? { operation } : {}),
    ...(facts.detail.trim() !== "" ? { detail: facts.detail.slice(0, 1000) } : {}),
  };
}
