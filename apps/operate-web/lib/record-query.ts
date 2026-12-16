// A plain-English question about records, answered with a list the person then opens themselves
// (ADR-0496). The server translates the question into a validated list query and a reading of it;
// this module asks, and turns the answer into the console's own list URL. Opening that URL issues
// the ordinary list request with the person's own session, so what they see is exactly what their
// grants show them — the translation never carries a record.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export interface RecordQueryFilter {
  readonly key: string;
  readonly field: string;
  readonly op: string;
  readonly value: string;
}

export interface RecordQueryUnapplied {
  readonly phrase: string;
  readonly reason: string;
}

export interface RecordQueryAnswer {
  readonly entity: string;
  readonly slug: string;
  readonly filters: readonly RecordQueryFilter[];
  readonly sort: { readonly field: string; readonly order: "asc" | "desc" } | null;
  readonly search: string | null;
  readonly reading: string;
  readonly unapplied: readonly RecordQueryUnapplied[];
}

/** What a refused question carries besides its code: the model's reasons, when it said why it could not answer. */
export class RecordQueryRefused extends ApiError {
  readonly unapplied: readonly RecordQueryUnapplied[];
  constructor(status: number, body: string, unapplied: readonly RecordQueryUnapplied[]) {
    super(status, body);
    this.name = "RecordQueryRefused";
    this.unapplied = unapplied;
  }
}

/** The list filters the console's list page reads from its URL ride under this prefix (`e/[slug]/page.tsx`). */
export const LIST_FILTER_URL_PREFIX = "fl_";

/**
 * The console list URL for an answer. Filters keep their `[op]` bracket after the prefix — the list
 * page reads `fl_<field>[op]` back into the same API key — and the sort and search ride under the
 * names that page already reads.
 */
export function consoleListHref(answer: Pick<RecordQueryAnswer, "slug" | "filters" | "sort" | "search">): string {
  const p = new URLSearchParams();
  for (const f of answer.filters) p.set(`${LIST_FILTER_URL_PREFIX}${f.key}`, f.value);
  if (answer.search !== null) p.set("q", answer.search);
  if (answer.sort !== null) {
    p.set("sort", answer.sort.field);
    p.set("order", answer.sort.order);
  }
  const qs = p.toString();
  return `/e/${encodeURIComponent(answer.slug)}${qs === "" ? "" : `?${qs}`}`;
}

/** The API's filter operators, which the list page accepts in a `fl_<field>[op]` key. */
export const LIST_FILTER_OPS = ["eq", "ne", "gt", "gte", "lt", "lte", "in", "contains"] as const;
const FILTER_KEY_RE = /^([a-z][a-z0-9_]*)(?:\[([a-z]+)\])?$/;

/**
 * The field a list-URL filter key names, or null when the key is not one the list page may forward.
 * The page forwards a key only for a filterable field and a served operator, so a hand-edited link
 * cannot push a parameter the API would read as something else.
 */
export function listFilterField(key: string, filterable: readonly string[]): string | null {
  const m = FILTER_KEY_RE.exec(key);
  if (m === null) return null;
  const [, field = "", op] = m;
  if (!filterable.includes(field)) return null;
  if (op !== undefined && !(LIST_FILTER_OPS as readonly string[]).includes(op)) return null;
  return field;
}

const OP_WORDS: Readonly<Record<(typeof LIST_FILTER_OPS)[number], string>> = {
  eq: "is",
  ne: "is not",
  gt: "is greater than / after",
  gte: "is at least / on or after",
  lt: "is less than / before",
  lte: "is at most / on or before",
  in: "is one of",
  contains: "contains",
};

/** A filter chip's words, for the list page: `due date is less than / before 2026-09-14`. */
export function describeListFilter(key: string, value: string, label: (field: string) => string): string {
  const m = FILTER_KEY_RE.exec(key);
  const field = m?.[1] ?? key;
  const op = (m?.[2] ?? "eq") as (typeof LIST_FILTER_OPS)[number];
  const words = OP_WORDS[op] ?? op;
  return `${label(field)} ${words} ${op === "in" ? value.split(",").join(", ") : value}`;
}

function unappliedOf(body: unknown): readonly RecordQueryUnapplied[] {
  if (typeof body !== "object" || body === null || !("unapplied" in body) || !Array.isArray(body.unapplied)) return [];
  const items: readonly unknown[] = body.unapplied;
  return items.filter(
    (u): u is RecordQueryUnapplied =>
      typeof u === "object" &&
      u !== null &&
      "phrase" in u &&
      typeof u.phrase === "string" &&
      "reason" in u &&
      typeof u.reason === "string",
  );
}

export async function askRecordQuestion(question: string): Promise<RecordQueryAnswer> {
  const res = await fetch("/api/v1/ai/record-query", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ question }),
  });
  if (handleUnauthorized(res)) throw new ApiError(401, "");
  const text = await res.text();
  if (!res.ok) {
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // the class reads the code from the text itself; a body that is not JSON has none
    }
    throw new RecordQueryRefused(res.status, text, unappliedOf(parsed));
  }
  return JSON.parse(text) as RecordQueryAnswer;
}

/**
 * What a refused question tells the person, keyed on the server's code. A code not listed here gets
 * the server's own detail through `requestFailureSentence`, so an unlisted refusal is never silent.
 */
export const RECORD_QUERY_REFUSAL_SENTENCES: Readonly<Record<string, string>> = {
  question_not_expressible: "None of the records you can list answers that question.",
  no_listable_entity: "Your role does not let you list any records, so there is nothing to ask about.",
  principal_names_no_person: "Questions are asked as a signed-in person; this session is not one.",
  ai_unavailable: "This workspace has no AI model configured.",
  monthly_budget_exhausted: "This workspace has used its AI budget for the month.",
  audit_unavailable: "The question could not be recorded, so its answer was withheld. Try again shortly.",
};
