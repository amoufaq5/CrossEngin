// Searching across the records the signed-in person may read (ADR-0642). The server runs each
// entity's own list as the person, so this module only asks and arranges the answer: it never sees
// a record the person's lists would not show, and a hit carries only fields they may read.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

/** The server's bounds, mirrored so the box can refuse a term the server would refuse anyway. */
export const RECORD_SEARCH_MIN_LENGTH = 2;
export const RECORD_SEARCH_MAX_LENGTH = 100;

export interface RecordSearchHit {
  readonly id: string;
  readonly label: string;
  readonly labelField: string | null;
  readonly match: { readonly field: string; readonly text: string } | null;
}

export interface RecordSearchGroup {
  readonly entity: string;
  readonly slug: string;
  readonly records: readonly RecordSearchHit[];
  readonly hasMore: boolean;
  readonly cutByTotal: boolean;
  readonly searchNarrowedBy?: readonly string[];
}

export type RecordSearchSkipReason =
  | "not_listable"
  | "no_searchable_fields"
  | "refused"
  | "not_served"
  | "failed";

export interface RecordSearchSkip {
  readonly entity: string;
  readonly reason: RecordSearchSkipReason;
  readonly code?: string;
  readonly detail?: string;
}

export interface RecordSearchAnswer {
  readonly query: string;
  readonly limitPerEntity: number;
  readonly groups: readonly RecordSearchGroup[];
  readonly searched: number;
  readonly skipped: readonly RecordSearchSkip[];
  readonly notSearched: readonly {
    readonly entity: string;
    readonly reason: "entity_cap" | "time_budget";
  }[];
  readonly truncated: boolean;
}

/** Whether a term is long enough and short enough to send. Counted in code points, as the server does. */
export function searchTermUsable(term: string): boolean {
  const n = [...term.trim()].length;
  return n >= RECORD_SEARCH_MIN_LENGTH && n <= RECORD_SEARCH_MAX_LENGTH;
}

/** The search URL: the term, and the entities to narrow to when a follow-up names them. */
export function recordSearchUrl(term: string, entities: readonly string[] = []): string {
  const p = new URLSearchParams();
  p.set("q", term.trim());
  if (entities.length > 0) p.set("entity", entities.join(","));
  return `/api/v1/search?${p.toString()}`;
}

/**
 * The console's record page for a hit. The slug is the schema's when the console knows the entity —
 * it is the same route segment the server reports — and the server's otherwise.
 */
export function recordHref(slug: string, id: string): string {
  return `/e/${encodeURIComponent(slug)}/${encodeURIComponent(id)}`;
}

/** Thrown when the deployment does not mount the route, so the box can hide itself. */
export class RecordSearchNotServed extends Error {
  constructor() {
    super("record search is not served"); // i18n-exempt: never shown; the box hides itself
    this.name = "RecordSearchNotServed";
  }
}

export async function searchRecords(
  term: string,
  entities: readonly string[] = [],
  signal?: AbortSignal,
): Promise<RecordSearchAnswer> {
  const res = await fetch(recordSearchUrl(term, entities), {
    headers: { accept: "application/json" },
    ...(signal !== undefined ? { signal } : {}),
  });
  if (handleUnauthorized(res)) throw new ApiError(401, "");
  const text = await res.text();
  // The route's handler answers no 404, so a 404 is the gateway's own "no route": the deployment does
  // not pass `--record-search`.
  if (res.status === 404) throw new RecordSearchNotServed();
  if (!res.ok) throw new ApiError(res.status, text);
  return JSON.parse(text) as RecordSearchAnswer;
}

/** Entities a follow-up search can name: those the cap or the time budget left out. */
export function entitiesLeftOut(answer: RecordSearchAnswer): readonly string[] {
  return answer.notSearched.map((n) => n.entity);
}
