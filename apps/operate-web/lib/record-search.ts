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
  /** The server's relevance score (ADR-0651); 0 when no readable field visibly contains the term. */
  readonly score: number;
}

export interface RecordSearchGroup {
  readonly entity: string;
  readonly slug: string;
  readonly records: readonly RecordSearchHit[];
  readonly hasMore: boolean;
  readonly cutByTotal: boolean;
  /**
   * Every row the lists match was ranked (ADR-0659); false when a list had more than the server read,
   * so a better match may be further down. Absent from a server older than ADR-0659.
   */
  readonly rankingComplete?: boolean;
  readonly searchNarrowedBy?: readonly string[];
  /** `match=readable` only: readable searchable fields that were not matched, and why. */
  readonly unmatchedFields?: readonly {
    readonly field: string;
    readonly reason: "store_narrowed" | "search_refused" | "term_not_comparable";
  }[];
  /** `match=readable` only: readable fields matched in the server rather than by the store (ADR-0659). */
  readonly matchedAsWritten?: readonly string[];
  /** How those fields were compared: as written, or with the accent fold the server checked (ADR-0664). */
  readonly matchedBy?: "as_written" | "accent_folded";
}

export type RecordSearchSkipReason =
  | "not_listable"
  | "no_searchable_fields"
  | "no_readable_match"
  | "refused"
  | "not_served"
  | "failed";

export interface RecordSearchSkip {
  readonly entity: string;
  readonly reason: RecordSearchSkipReason;
  readonly code?: string;
  readonly detail?: string;
}

/** `all` matches as each list's own `?q=` does; `readable` only fields the person may read. */
export type RecordSearchMatchMode = "all" | "readable";

export interface RecordSearchAnswer {
  readonly query: string;
  readonly limitPerEntity: number;
  /** Absent from a server older than ADR-0651, which matched as `all`. */
  readonly match?: RecordSearchMatchMode;
  readonly groups: readonly RecordSearchGroup[];
  readonly searched: number;
  readonly skipped: readonly RecordSearchSkip[];
  readonly notSearched: readonly {
    readonly entity: string;
    readonly reason: "entity_cap" | "time_budget";
  }[];
  readonly truncated: boolean;
  /**
   * Sent back to search the kinds of record the entity cap left out (ADR-0651); `null` when it left
   * none. Absent from a server older than ADR-0651.
   */
  readonly continuation?: string | null;
}

/** What a search asks beyond its term: named entities, a continuation, and the match mode. */
export interface RecordSearchOptions {
  readonly entities?: readonly string[];
  readonly cursor?: string | null;
  readonly match?: RecordSearchMatchMode;
}

/** Whether a term is long enough and short enough to send. Counted in code points, as the server does. */
export function searchTermUsable(term: string): boolean {
  const n = [...term.trim()].length;
  return n >= RECORD_SEARCH_MIN_LENGTH && n <= RECORD_SEARCH_MAX_LENGTH;
}

/**
 * The search URL: the term; the entities to narrow to, or the continuation cursor, when a follow-up
 * names them (never both — the server refuses that); and `match=readable` when asked for.
 */
export function recordSearchUrl(term: string, options: RecordSearchOptions = {}): string {
  const p = new URLSearchParams();
  p.set("q", term.trim());
  const entities = options.entities ?? [];
  if (options.cursor !== undefined && options.cursor !== null) p.set("cursor", options.cursor);
  else if (entities.length > 0) p.set("entity", entities.join(","));
  if (options.match === "readable") p.set("match", "readable");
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
  options: RecordSearchOptions = {},
  signal?: AbortSignal,
): Promise<RecordSearchAnswer> {
  const res = await fetch(recordSearchUrl(term, options), {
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

/**
 * The follow-up that searches what this answer did not reach. The time budget's entities are named
 * (at most the server's cap of 80 at once); the entity cap's are reached by the continuation cursor,
 * which covers any number of them. With both, the time budget's are searched first, since the
 * cursor's page is the next one after these.
 */
export function followUpOf(answer: RecordSearchAnswer): RecordSearchOptions | null {
  const timedOut = answer.notSearched
    .filter((n) => n.reason === "time_budget")
    .map((n) => n.entity);
  if (timedOut.length > 0) return { entities: timedOut.slice(0, 80) };
  if (answer.continuation !== undefined && answer.continuation !== null)
    return { cursor: answer.continuation };
  // A server older than ADR-0651 sends no cursor; name the capped entities instead.
  const capped = answer.notSearched.filter((n) => n.reason === "entity_cap").map((n) => n.entity);
  return capped.length > 0 ? { entities: capped.slice(0, 80) } : null;
}

/** The number of seconds a `search_rate_limited` refusal asks the person to wait, when it says. */
export function retryAfterOf(fields: Readonly<Record<string, unknown>>): number | null {
  const v = fields["retryAfterSeconds"];
  return typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null;
}
