import { createHash } from "node:crypto";

import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import {
  computeResponseRedaction,
  type Handler,
  type HandlerOutput,
  type RedactionRegistry,
} from "@crossengin/api-gateway-runtime";
import {
  operationId,
  type ExtraGatewayRoute,
  type JsonSchema,
  type OpenApiRouteDescription,
  type OpenApiRouteRefusal,
  type RecordQueryEntity,
  type RecordQuerySurface,
} from "@crossengin/operate-runtime";

import { refusalOf, type OperationDispatcher } from "./operation-dispatch.js";
import { containsFolded, type ReadableFoldMode } from "./search-readable-fold.js";

/**
 * Searching across the records a person may read (ADR-0642, ADR-0651): `GET /v1/search?q=…`.
 *
 * **No new read path.** Each entity is searched by running **its own list handler as the caller**
 * with `?q=` — the dispatcher of ADR-0502, which resolves the handler from the registry at call time,
 * so the agent autonomy, tenant-status, residency and lapsed-pack gates all wrap it. So the entity
 * grant, row filtering by a record policy (ADR-0345), the tenant scope, the list's own refusals (an
 * entity with no searchable field, a search the store cannot express, a search addressing a withheld
 * field while rows are dropped) and the store's accent-folded match (ADR-0383) are exactly what the
 * caller meets on `GET /v1/<entity>?q=…`, and this route can return nothing that list would not.
 *
 * **What it shows of a record is less than that list shows.** The dispatcher does not run the
 * gateway's response redaction, so this module asks the gateway's own redaction registry which
 * fields the caller is not shown on that list — `redacted` and `deferred` both, as the report builder
 * does (ADR-0578) — and builds a hit only from the record's id and fields outside that set: a label
 * and, when one of the caller's readable searchable fields contains the term, that field's text. A
 * classified field the caller may not read never reaches a label, a snippet or a score.
 *
 * **Ranked across entities** (ADR-0651). Each list's rows are the source of truth for *which*
 * records match; this module only orders them, by a score computed from the caller's readable
 * searchable fields alone (`recordSearchScore`), and keeps the best `maxTotal` across every entity.
 *
 * **Readable-only matching** (ADR-0651, `match=readable`). The list's `?q=` matches every searchable
 * field, including one the caller may not read, so a hit can say that a hidden field contains the
 * term. With `match=readable` an entity with a hidden searchable field is searched instead by one
 * `<field>[contains]=` list per readable searchable field the list can filter by, and the rows are
 * merged: each such list answers a subset of what `?q=` answers, so this narrows and never widens.
 * A readable searchable field the list cannot filter by is matched from one `?q=` list's rows, keeping
 * a row only where that field contains the term as written (ADR-0659) — or, where the boot check
 * found the database's accent fold agreeing with the server's, under that fold (ADR-0664,
 * `search-readable-fold.ts`) — which implies the store's own match on it, so a row returned because
 * a hidden field matched is dropped, and plain lists accept nothing they did not before.
 *
 * **Ranked from more than the first page** (ADR-0659). Each list run is asked for up to
 * `rankCandidates` rows in the same statement, so a better match past the list's first page is
 * ranked; a group whose lists had more matching rows than that says `rankingComplete: false`, and so
 * does every group matched as written, whose `?q=` list's fullness also counts hidden matches.
 *
 * **Never silent.** An entity that is searched and refused is named with the list's own code; an
 * entity the caller may list that declares no searchable field is named; an entity left out by the
 * entity cap or the time budget is named, and the cap's remainder can be continued with a cursor.
 * Entities the caller may not list are not mentioned at all unless the caller named them, because
 * they are not part of what the caller may search.
 */

export const RECORD_SEARCH_OPERATION = "records.search";
export const RECORD_SEARCH_PATH_SEGMENTS = ["v1", "search"] as const;

/** The bounds of one search. Exported so the console and the ADR quote one set of numbers. */
export const RECORD_SEARCH_BOUNDS = {
  /** Fewest characters (code points, after trimming) a term may have. */
  minQueryLength: 2,
  maxQueryLength: 100,
  /** Hits per entity when the caller names no `limit`, and the most it may name. */
  defaultPerEntity: 5,
  maxPerEntity: 10,
  /**
   * Rows each list run is asked for, so the ranking chooses from up to this many matching rows rather
   * than only the first page of the list's default order (ADR-0659; it was 20). One list run per
   * field set either way: the rows come back in the same statement, never a second page, so a search
   * still costs at most `maxFieldListsPerEntity` list runs per entity, which is what the per-person
   * limit is sized against. Never fewer than the hits asked for, never more than the list's own
   * `maxLimit`. When the list had more matching rows than this, the group says `rankingComplete:
   * false`: a better match may sit past them, unread.
   */
  rankCandidates: 100,
  /** Hits in one answer across every entity; the lowest-ranked are cut and the answer says so. */
  maxTotal: 50,
  /**
   * Entities searched in one request; the rest are named as not searched and a `continuation`
   * cursor searches them. Above every built-in pack's count of searchable entities (erp-core 54, the
   * widest resolved pack under 80), so the cap bites only on a tenant's own wider design.
   */
  maxEntities: 80,
  /** Entity lists run at once. */
  concurrency: 8,
  /** Wall-clock budget for one search; an entity not answered by then is named as not searched. */
  budgetMs: 3_000,
  /** Characters of a matching field's text returned beside a hit. */
  snippetLength: 120,
  /**
   * With `match=readable`, the most list runs for one entity. Up to this many `[contains]` lists when
   * every readable searchable field is filterable; otherwise one fewer, plus one `?q=` list whose rows
   * are kept only where a readable field the `[contains]` lists did not cover contains the term as
   * written (ADR-0659).
   */
  maxFieldListsPerEntity: 6,
} as const;

/** Searches one principal may start, per window, and may have running at once (ADR-0651). */
export interface RecordSearchRateLimit {
  readonly searches: number;
  readonly windowSeconds: number;
  readonly concurrent: number;
}

/**
 * The default per-person limit. One search runs up to 80 lists, so 30 a minute is up to 2,400 list
 * queries a minute for one person — a person typing and pressing Enter does not reach it, a script
 * looping does. Two at once, because the console never has more than one in flight.
 */
export const DEFAULT_RECORD_SEARCH_RATE_LIMIT: RecordSearchRateLimit = {
  searches: 30,
  windowSeconds: 60,
  concurrent: 2,
};

/** Past this many keys, keys with no search in the window and none running are swept. */
export const RECORD_SEARCH_LIMITER_SWEEP_THRESHOLD = 10_000;

export type RecordSearchAdmission =
  | { readonly ok: true; readonly release: () => void }
  | {
      readonly ok: false;
      readonly reason: "rate" | "concurrent";
      readonly retryAfterSeconds: number;
    };

/**
 * The per-person search limit, in this process. A sliding window over the instants searches were
 * admitted (exact: at most `searches` in any `windowSeconds`), plus a cap on searches running at
 * once. Keyed by tenant and principal, so a principal's budget in one tenant is not spent in another.
 *
 * Per process, like the Postgres checker's window (`RATE_LIMIT_WINDOW_SEMANTICS`): N replicas admit
 * up to N times the figure. The deployment-wide figure is the gateway's own rate limiter, which this
 * route names a policy for when `--record-search-rate-limit-policy` is passed.
 */
export class RecordSearchRateLimiter {
  private readonly starts = new Map<string, number[]>();
  private readonly running = new Map<string, number>();

  constructor(
    readonly limit: RecordSearchRateLimit,
    private readonly clock: () => number = () => Date.now(),
  ) {
    if (!Number.isInteger(limit.searches) || limit.searches < 1)
      throw new Error("searches must be a whole number of at least 1");
    if (!Number.isInteger(limit.windowSeconds) || limit.windowSeconds < 1)
      throw new Error("windowSeconds must be a whole number of at least 1");
    if (!Number.isInteger(limit.concurrent) || limit.concurrent < 1)
      throw new Error("concurrent must be a whole number of at least 1");
  }

  admit(tenantId: string, principalId: string): RecordSearchAdmission {
    const key = `${tenantId}\u0000${principalId}`;
    const now = this.clock();
    const windowMs = this.limit.windowSeconds * 1000;
    if (this.starts.size > RECORD_SEARCH_LIMITER_SWEEP_THRESHOLD) this.sweep(now, windowMs);
    const running = this.running.get(key) ?? 0;
    if (running >= this.limit.concurrent)
      return { ok: false, reason: "concurrent", retryAfterSeconds: 1 };
    const recent = (this.starts.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= this.limit.searches) {
      const oldest = recent[0]!;
      this.starts.set(key, recent);
      return {
        ok: false,
        reason: "rate",
        retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
      };
    }
    recent.push(now);
    this.starts.set(key, recent);
    this.running.set(key, running + 1);
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        const n = (this.running.get(key) ?? 1) - 1;
        if (n <= 0) this.running.delete(key);
        else this.running.set(key, n);
      },
    };
  }

  private sweep(now: number, windowMs: number): void {
    for (const [key, times] of this.starts) {
      if (this.running.has(key)) continue;
      if (times.every((t) => now - t >= windowMs)) this.starts.delete(key);
    }
  }
}

export const RECORD_SEARCH_REFUSAL_CODES = [
  "search_query_too_short",
  "search_query_too_long",
  "search_request_invalid",
  "search_entity_unknown",
  "search_cursor_stale",
  "search_rate_limited",
  "search_unavailable",
] as const;

/** Why a listable entity was searched and gave no group. */
export const RECORD_SEARCH_SKIP_REASONS = [
  /** The caller named it and may not list it. */
  "not_listable",
  /** The caller may list it; it declares no searchable field, so `?q=` would be refused. */
  "no_searchable_fields",
  /**
   * `match=readable` only: no searchable field the caller may read could be matched — none is
   * readable, or every readable one is one the store cannot search or the term cannot be compared
   * on (ADR-0659) — so nothing could be matched without matching a field the caller is not shown.
   */
  "no_readable_match",
  /** Its list refused the search; the list's own code and detail ride beside. */
  "refused",
  /** This gateway serves no list handler for it. */
  "not_served",
  /** Its list threw; the cause is in the server log under this request's id. */
  "failed",
] as const;
export type RecordSearchSkipReason = (typeof RECORD_SEARCH_SKIP_REASONS)[number];

export const RECORD_SEARCH_NOT_SEARCHED_REASONS = ["entity_cap", "time_budget"] as const;
export type RecordSearchNotSearchedReason = (typeof RECORD_SEARCH_NOT_SEARCHED_REASONS)[number];

export const RECORD_SEARCH_MATCH_MODES = ["all", "readable"] as const;
export type RecordSearchMatchMode = (typeof RECORD_SEARCH_MATCH_MODES)[number];

/**
 * Why a readable searchable field was not matched under `match=readable` (ADR-0659). A readable field
 * the list cannot filter by is matched as written from the `?q=` list's rows now, so the two earlier
 * reasons (`not_filterable`, `field_cap`) have no case left and are gone. What remains:
 *
 * - `store_narrowed`: the store answered the `?q=` list without that field (an encrypted column,
 *   ADR-0359), so a row it returned matched on some other field — possibly a hidden one.
 * - `search_refused`: the `?q=` list was refused (its code is the entity's own on a plain search);
 *   the `[contains]` lists still ran.
 * - `term_not_comparable`: the term holds a backslash, which the store's `ILIKE` reads as an escape,
 *   a combining mark, which its accent fold may remove, or a Greek sigma, whose lowered form an ICU
 *   collation chooses from context (ADR-0664) — so a match here would not imply the store's own
 *   match, and a row matched only on a hidden field could pass.
 */
export const RECORD_SEARCH_UNMATCHED_REASONS = [
  "store_narrowed",
  "search_refused",
  "term_not_comparable",
] as const;
export type RecordSearchUnmatchedReason = (typeof RECORD_SEARCH_UNMATCHED_REASONS)[number];

export interface RecordSearchHit {
  readonly id: string;
  /** A readable field's value, or the id when no readable field gives one. */
  readonly label: string;
  /** The field the label came from; `null` when the label is the id. */
  readonly labelField: string | null;
  /**
   * The readable searchable field that scored highest, and its text; `null` when no readable field
   * visibly contains the term.
   */
  readonly match: { readonly field: string; readonly text: string } | null;
  /** `recordSearchScore`: 0 when no readable field visibly contains the term. */
  readonly score: number;
}

export interface RecordSearchGroup {
  readonly entity: string;
  readonly slug: string;
  readonly records: readonly RecordSearchHit[];
  /** The list had more matching rows than this group shows. */
  readonly hasMore: boolean;
  /** The total cap cut this group's hits short. */
  readonly cutByTotal: boolean;
  /**
   * Every row the entity's lists match was ranked (ADR-0659). False when a list had more matching
   * rows than `rankCandidates`, so a better match than the ones shown may sit past them, unread — and
   * always false (with `hasMore` true) for a group with `matchedAsWritten` fields, because the `?q=`
   * list those come from also counts rows matching a hidden field, so its fullness is not told.
   */
  readonly rankingComplete: boolean;
  /** Searchable fields the store left out of the match (ADR-0359), as the list reported them. */
  readonly searchNarrowedBy?: readonly string[];
  /** `match=readable` only: readable searchable fields that were not matched, and why. */
  readonly unmatchedFields?: readonly {
    readonly field: string;
    readonly reason: RecordSearchUnmatchedReason;
  }[];
  /**
   * `match=readable` only: readable searchable fields matched in the server rather than by the store,
   * because the list cannot filter by them (ADR-0659) — as written, or, where the deployment's boot
   * check passed, under the server's accent fold (ADR-0664), which is no wider than the store's. As
   * written, a value spelled with an accent the term lacks is not found through these.
   */
  readonly matchedAsWritten?: readonly string[];
  /**
   * How `matchedAsWritten`'s fields were compared (ADR-0664): present exactly when they are, so a
   * client does not say "accents compared exactly" of a deployment that folded them.
   */
  readonly matchedBy?: ReadableFoldMode;
}

export interface RecordSearchSkip {
  readonly entity: string;
  readonly reason: RecordSearchSkipReason;
  readonly code?: string;
  readonly detail?: string;
}

export interface RecordSearchAnswer {
  readonly query: string;
  readonly limitPerEntity: number;
  readonly match: RecordSearchMatchMode;
  /** Ordered by each group's best hit, best first; records in a group likewise. */
  readonly groups: readonly RecordSearchGroup[];
  readonly searched: number;
  readonly skipped: readonly RecordSearchSkip[];
  readonly notSearched: readonly {
    readonly entity: string;
    readonly reason: RecordSearchNotSearchedReason;
  }[];
  /** The total cap was reached, so at least one group was cut or emptied. */
  readonly truncated: boolean;
  /**
   * Sent back as `cursor=` to search the entities the entity cap left out; `null` when it left none.
   * Bound to the term and to the ordered list of entities the caller may search.
   */
  readonly continuation: string | null;
}

/** What a gateway hands this route once it is built, read through a cell (server.ts). */
export interface RecordSearchGatewayFacts {
  readonly dispatcher: OperationDispatcher;
  readonly redaction: RedactionRegistry;
  readonly recordQuery: RecordQuerySurface;
}

export interface RecordSearchWiring {
  /** Milliseconds now, for the time budget. Defaults to `Date.now`. */
  readonly clock?: () => number;
  /** Replaces `RECORD_SEARCH_BOUNDS.budgetMs`; tests use it. */
  readonly budgetMs?: number;
  /** Replaces `RECORD_SEARCH_BOUNDS.maxEntities` per page; tests use it to reach the cap. */
  readonly maxEntities?: number;
  /** Where a list that threw is reported, with the request id the caller holds. */
  readonly onFailure?: (entry: {
    readonly entity: string;
    readonly requestId: string;
    readonly error: unknown;
  }) => void;
  /**
   * The per-person limit, shared by every gateway the wiring is handed to so a tenant's own gateway
   * and the boot one spend one budget. Defaults to a limiter over `DEFAULT_RECORD_SEARCH_RATE_LIMIT`
   * per `buildRecordSearchRoutes` call; `null` turns it off (tests only).
   */
  readonly limiter?: RecordSearchRateLimiter | null;
  /**
   * The gateway rate-limit policy this route names (`--record-search-rate-limit-policy`), so the
   * deployment's Postgres rate limiter counts searches under their own terms rather than the
   * default policy's. `null` or absent: the default policy applies, as on every other route.
   */
  readonly rateLimitPolicyId?: string | null;
  /**
   * How a readable field the list cannot filter by is compared under `match=readable` (ADR-0664):
   * `accent_folded` only when `probeReadableFold` found the database's fold agreeing with the
   * server's; absent or `as_written`, as written (ADR-0659).
   */
  readonly readableFold?: ReadableFoldMode;
}

type Rec = Readonly<Record<string, unknown>>;

function json(status: number, body: unknown, headers?: Record<string, string>): HandlerOutput {
  return headers === undefined
    ? { kind: "json", status, body }
    : { kind: "json", status, headers, body };
}

function route(rateLimitPolicyId: string | null): RouteDefinition {
  const pathSegments: PathSegment[] = RECORD_SEARCH_PATH_SEGMENTS.map((value) => ({
    kind: "literal",
    value,
  }));
  return {
    id: "rt_records_search",
    operationId: RECORD_SEARCH_OPERATION,
    method: "GET",
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId,
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

export const RECORD_SEARCH_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  {
    status: "400",
    code: "search_query_too_short",
    sentence: `The search term is missing or shorter than ${RECORD_SEARCH_BOUNDS.minQueryLength.toString()} characters.`,
  },
  {
    status: "400",
    code: "search_query_too_long",
    sentence: `The search term is longer than ${RECORD_SEARCH_BOUNDS.maxQueryLength.toString()} characters.`,
  },
  {
    status: "400",
    code: "search_request_invalid",
    sentence:
      "A query parameter is repeated, malformed or out of range, or `cursor` is sent with `entity`.",
  },
  {
    status: "400",
    code: "search_entity_unknown",
    sentence: "An `entity` parameter names no entity this deployment lists.",
  },
  {
    status: "400",
    code: "search_cursor_stale",
    sentence:
      "The `cursor` was issued for another term, or the entities the caller may search have changed since; search again without it.",
  },
  {
    status: "429",
    code: "search_rate_limited",
    sentence:
      "The caller has started too many searches in the window, or has too many running at once; `retry-after` says how many seconds to wait.",
    properties: {
      retryAfterSeconds: { type: "integer" },
      reason: { type: "string", enum: ["rate", "concurrent"] },
    },
  },
  {
    status: "503",
    code: "search_unavailable",
    sentence: "This gateway is not ready to search yet.",
  },
];

const STRING_ARRAY: JsonSchema = { type: "array", items: { type: "string" } };

export const RECORD_SEARCH_ROUTE_DESCRIPTION: OpenApiRouteDescription = {
  success: {
    status: "200",
    description:
      "The records matching the term in each entity the caller may list, each entity searched by " +
      "its own list as the caller, ranked across entities by a score over the caller's readable " +
      "fields (groups and records best first); every entity searched and refused, or not searched, " +
      "is named, and `continuation` searches the entities the entity cap left out.",
    content: {
      mediaType: "application/json",
      schema: {
        type: "object",
        required: [
          "query",
          "limitPerEntity",
          "match",
          "groups",
          "searched",
          "skipped",
          "notSearched",
          "truncated",
          "continuation",
        ],
        properties: {
          query: { type: "string" },
          limitPerEntity: { type: "integer" },
          match: { type: "string", enum: [...RECORD_SEARCH_MATCH_MODES] },
          searched: { type: "integer" },
          truncated: { type: "boolean" },
          continuation: { type: ["string", "null"] },
          groups: {
            type: "array",
            items: {
              type: "object",
              required: ["entity", "slug", "records", "hasMore", "cutByTotal", "rankingComplete"],
              properties: {
                entity: { type: "string" },
                slug: { type: "string" },
                hasMore: { type: "boolean" },
                cutByTotal: { type: "boolean" },
                rankingComplete: { type: "boolean" },
                searchNarrowedBy: STRING_ARRAY,
                matchedAsWritten: STRING_ARRAY,
                matchedBy: { type: "string", enum: ["as_written", "accent_folded"] },
                unmatchedFields: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["field", "reason"],
                    properties: {
                      field: { type: "string" },
                      reason: { type: "string", enum: [...RECORD_SEARCH_UNMATCHED_REASONS] },
                    },
                  },
                },
                records: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["id", "label", "labelField", "match", "score"],
                    properties: {
                      id: { type: "string" },
                      label: { type: "string" },
                      labelField: { type: ["string", "null"] },
                      score: { type: "integer" },
                      match: {
                        type: ["object", "null"],
                        required: ["field", "text"],
                        properties: { field: { type: "string" }, text: { type: "string" } },
                      },
                    },
                  },
                },
              },
            },
          },
          skipped: {
            type: "array",
            items: {
              type: "object",
              required: ["entity", "reason"],
              properties: {
                entity: { type: "string" },
                reason: { type: "string", enum: [...RECORD_SEARCH_SKIP_REASONS] },
                code: { type: "string" },
                detail: { type: "string" },
              },
            },
          },
          notSearched: {
            type: "array",
            items: {
              type: "object",
              required: ["entity", "reason"],
              properties: {
                entity: { type: "string" },
                reason: { type: "string", enum: [...RECORD_SEARCH_NOT_SEARCHED_REASONS] },
              },
            },
          },
        },
      },
    },
  },
};

/** Folds case and accents, near enough to the store's `ce_unaccent(…) ILIKE` to find the snippet. */
export function foldForMatch(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLocaleLowerCase("en-US");
}

/** The field names a label is taken from, most preferred first; `*_number` is tried after these. */
const LABEL_FIELD_PREFERENCE = [
  "name",
  "title",
  "full_name",
  "display_name",
  "legal_name",
  "subject",
  "code",
  "sku",
] as const;

/** Fields that name a record: a match here is worth more than one in a free-text field. */
const NAME_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "title",
  "full_name",
  "display_name",
  "legal_name",
  "subject",
  "given_name",
  "family_name",
  "first_name",
  "last_name",
]);

/**
 * How a folded value contains a folded term, best first: the whole value (4), its start (3), the
 * start of a word in it (2), anywhere (1), not at all (0). A word starts after any character that is
 * not a letter or a digit, so `ap@acme.example` has a word start at `acme`.
 */
export function matchTier(foldedValue: string, foldedTerm: string): 0 | 1 | 2 | 3 | 4 {
  if (foldedTerm === "") return 0;
  if (foldedValue === foldedTerm) return 4;
  if (foldedValue.startsWith(foldedTerm)) return 3;
  let from = foldedValue.indexOf(foldedTerm);
  if (from < 0) return 0;
  while (from >= 0) {
    const before = foldedValue[from - 1];
    if (before !== undefined && !/[\p{L}\p{N}]/u.test(before)) return 2;
    from = foldedValue.indexOf(foldedTerm, from + 1);
  }
  return 1;
}

/**
 * A field's weight in the score: 3 for a field that names the record, 2 for an identifier (`code`,
 * `sku`, `*_code`, `*_number`, `email`, `*_email`), 1 for any other searchable field.
 */
export function fieldWeight(field: string): 1 | 2 | 3 {
  if (NAME_FIELDS.has(field)) return 3;
  if (
    field === "code" ||
    field === "sku" ||
    field === "email" ||
    field.endsWith("_code") ||
    field.endsWith("_number") ||
    field.endsWith("_email")
  )
    return 2;
  return 1;
}

/**
 * The score of one field against the term: `tier × 10 + weight`, so the kind of match always
 * outranks the kind of field (an exact match in a note beats a partial match in a name), and the
 * field breaks a tie between two matches of one kind. 0 when the field does not contain the term.
 */
export function recordSearchScore(field: string, value: string, term: string): number {
  const tier = matchTier(foldForMatch(value), foldForMatch(term.trim()));
  return tier === 0 ? 0 : tier * 10 + fieldWeight(field);
}

/** ASCII letters lowered except `I`, the one whose lowering differs between collations (ADR-0659). */
function lowerAsciiExceptI(s: string): string {
  return s.replace(/[A-HJ-Z]/g, (c) => c.toLowerCase());
}

/**
 * Whether a term can be compared in the server at all (ADR-0659), as written or folded (ADR-0664). A
 * backslash is the store's `ILIKE` escape, so `a\b` there means the literal `ab`; a combining mark may
 * be removed by its accent fold; a Greek sigma is lowered by an ICU collation to `σ` or `ς` depending
 * on the letters around it, so the store's lowering is not character-at-a-time for it. For any other
 * term, a value containing it (either way) is one the store's match contains too.
 */
export function termComparableAsWritten(term: string): boolean {
  return !/[\\\p{M}\u03a3\u03c3\u03c2]/u.test(term);
}

/**
 * Whether `value` contains `term` as written: exactly, except that ASCII letters other than `I`
 * compare case-insensitively (ADR-0659). Chosen so it can only be **stricter** than the store's
 * `fold(value) ILIKE '%' || fold(term) || '%'` and the in-memory store's lowercase match: both apply a
 * per-character mapping to both sides, so a value holding the term as written holds it after the
 * mapping too. ASCII case is safe in every collation but for `I`/`i`, which a Turkish or Azeri
 * collation lowers to the dotless `ı` and leaves `i` alone, so those two must match exactly.
 * Anything wider would let a row the `?q=` list returned for a hidden field pass as a readable match.
 */
export function containsAsWritten(value: string, term: string): boolean {
  if (term === "") return false;
  return lowerAsciiExceptI(value).includes(lowerAsciiExceptI(term));
}

function snakeOf(entity: string): string {
  return entity.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function textOf(v: unknown): string | null {
  if (typeof v === "string") return v.trim() === "" ? null : v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

function truncate(s: string, n: number): string {
  const cps = [...s];
  return cps.length <= n ? s : `${cps.slice(0, n - 1).join("")}…`;
}

/**
 * A hit built only from the record's id and the fields in `readable`. Pure, and exported so the
 * one rule that matters — a field outside `readable` never reaches the output, the score included —
 * is tested directly.
 */
export function searchHitOf(input: {
  readonly entity: string;
  readonly record: Rec;
  /** The entity's fields the caller is shown on its list. */
  readonly readable: ReadonlySet<string>;
  /** The entity's searchable fields, in the list config's order. */
  readonly searchable: readonly string[];
  readonly term: string;
}): RecordSearchHit | null {
  const id = input.record["id"];
  if (typeof id !== "string" || id === "") return null;
  const value = (field: string): string | null =>
    input.readable.has(field) ? textOf(input.record[field]) : null;
  const numberField = `${snakeOf(input.entity)}_number`;
  const candidates = [
    ...LABEL_FIELD_PREFERENCE,
    numberField,
    ...[...input.readable].filter((f) => f.endsWith("_number") && f !== numberField).sort(),
    ...input.searchable,
  ];
  let label: string | null = null;
  let labelField: string | null = null;
  for (const f of candidates) {
    const v = value(f);
    if (v !== null) {
      label = v;
      labelField = f;
      break;
    }
  }
  let match: RecordSearchHit["match"] = null;
  let score = 0;
  for (const f of input.searchable) {
    const v = value(f);
    if (v === null) continue;
    const s = recordSearchScore(f, v, input.term);
    // Strictly greater, so of two fields scoring alike the earlier in the list config wins.
    if (s > score) {
      score = s;
      match = { field: f, text: truncate(v, RECORD_SEARCH_BOUNDS.snippetLength) };
    }
  }
  return {
    id,
    label: label === null ? id : truncate(label, RECORD_SEARCH_BOUNDS.snippetLength),
    labelField,
    match,
    score,
  };
}

/** One hit with its place in the deterministic order: score, then entity, then list position. */
export interface RankedHit {
  readonly entityIndex: number;
  readonly position: number;
  readonly hit: RecordSearchHit;
}

/**
 * The one ordering every answer uses: score descending, then the entity's place in the catalog (the
 * order the caller may search entities in), then the row's place in that entity's list (its own
 * default sort). Every key is a number fixed by the request, so equal input orders equally.
 */
export function compareRankedHits(a: RankedHit, b: RankedHit): number {
  return b.hit.score - a.hit.score || a.entityIndex - b.entityIndex || a.position - b.position;
}

/** A continuation cursor's binding: the term and the ordered entities the caller may search. */
function cursorBinding(term: string, entities: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify([term, ...entities]))
    .digest("hex")
    .slice(0, 16);
}

const CURSOR_PREFIX = "c1.";

export function encodeSearchCursor(offset: number, binding: string): string {
  return `${CURSOR_PREFIX}${Buffer.from(JSON.stringify({ o: offset, h: binding }), "utf8").toString("base64url")}`;
}

/** The offset and binding a cursor carries, or `null` when it is not one this module wrote. */
export function decodeSearchCursor(
  cursor: string,
): { readonly offset: number; readonly binding: string } | null {
  if (!cursor.startsWith(CURSOR_PREFIX) || cursor.length > 200) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString());
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { o, h } = parsed as { readonly o?: unknown; readonly h?: unknown };
  if (typeof o !== "number" || !Number.isInteger(o) || o < 1) return null;
  if (typeof h !== "string" || !/^[0-9a-f]{16}$/.test(h)) return null;
  return { offset: o, binding: h };
}

type ParsedSearch =
  | {
      readonly ok: true;
      readonly term: string;
      readonly perEntity: number;
      readonly entities: readonly string[] | null;
      readonly match: RecordSearchMatchMode;
      readonly cursor: { readonly offset: number; readonly binding: string } | null;
    }
  | { readonly ok: false; readonly output: HandlerOutput };

const ENTITY_NAME = /^[A-Z][A-Za-z0-9]{0,99}$/;

function invalid(detail: string): { readonly ok: false; readonly output: HandlerOutput } {
  return { ok: false, output: json(400, { error: "search_request_invalid", detail }) };
}

/** The request's term, per-entity limit, named entities, match mode and cursor, or the refusal. */
export function parseRecordSearchQuery(
  query: Readonly<Record<string, string | readonly string[]>>,
  catalog: ReadonlyMap<string, RecordQueryEntity>,
): ParsedSearch {
  /** The parameter's one value, `null` when absent, or `repeated` when sent more than once. */
  const single = (key: string): { readonly value: string | null } | "repeated" => {
    const v = query[key];
    if (v === undefined) return { value: null };
    if (typeof v === "string") return { value: v };
    return v.length === 1 ? { value: v[0] ?? null } : "repeated";
  };
  const q = single("q");
  if (q === "repeated") return invalid("send one q parameter, not several");
  const term = (q.value ?? "").trim();
  const length = [...term].length;
  if (length < RECORD_SEARCH_BOUNDS.minQueryLength)
    return {
      ok: false,
      output: json(400, {
        error: "search_query_too_short",
        detail: `a search term has at least ${RECORD_SEARCH_BOUNDS.minQueryLength.toString()} characters`,
      }),
    };
  if (length > RECORD_SEARCH_BOUNDS.maxQueryLength)
    return {
      ok: false,
      output: json(400, {
        error: "search_query_too_long",
        detail: `a search term has at most ${RECORD_SEARCH_BOUNDS.maxQueryLength.toString()} characters`,
      }),
    };
  const limitArg = single("limit");
  let perEntity: number = RECORD_SEARCH_BOUNDS.defaultPerEntity;
  if (limitArg === "repeated" || limitArg.value !== null) {
    const limitRaw = limitArg === "repeated" ? "" : (limitArg.value ?? "");
    const n = Number(limitRaw);
    if (
      !/^\d{1,3}$/.test(limitRaw) ||
      !Number.isInteger(n) ||
      n < 1 ||
      n > RECORD_SEARCH_BOUNDS.maxPerEntity
    )
      return invalid(
        `limit is a whole number from 1 to ${RECORD_SEARCH_BOUNDS.maxPerEntity.toString()}`,
      );
    perEntity = n;
  }
  const matchArg = single("match");
  if (matchArg === "repeated") return invalid("send one match parameter, not several");
  let match: RecordSearchMatchMode = "all";
  if (matchArg.value !== null) {
    if (!(RECORD_SEARCH_MATCH_MODES as readonly string[]).includes(matchArg.value))
      return invalid(`match is one of ${RECORD_SEARCH_MATCH_MODES.join(", ")}`);
    match = matchArg.value as RecordSearchMatchMode;
  }
  const cursorArg = single("cursor");
  if (cursorArg === "repeated") return invalid("send one cursor parameter, not several");
  let cursor: { readonly offset: number; readonly binding: string } | null = null;
  if (cursorArg.value !== null) {
    if (query["entity"] !== undefined)
      return invalid("a cursor continues a search over every entity, so it is not sent with entity");
    cursor = decodeSearchCursor(cursorArg.value);
    if (cursor === null) return invalid("cursor is not one this route issued");
  }
  const rawEntities = query["entity"];
  if (rawEntities === undefined)
    return { ok: true, term, perEntity, entities: null, match, cursor };
  const named = (typeof rawEntities === "string" ? [rawEntities] : [...rawEntities]).flatMap((v) =>
    v.split(","),
  );
  if (named.length > RECORD_SEARCH_BOUNDS.maxEntities)
    return invalid(`name at most ${RECORD_SEARCH_BOUNDS.maxEntities.toString()} entities`);
  const seen = new Set<string>();
  for (const name of named) {
    if (!ENTITY_NAME.test(name))
      return invalid("an entity parameter is an entity name such as Account");
    if (!catalog.has(name))
      return {
        ok: false,
        output: json(400, {
          error: "search_entity_unknown",
          detail: `this deployment lists no entity named ${name}`,
        }),
      };
    seen.add(name);
  }
  return { ok: true, term, perEntity, entities: [...seen], match, cursor };
}

type EntityOutcome =
  | {
      readonly kind: "hits";
      /** In ranked order, best first, at most the hits asked for. */
      readonly records: readonly RecordSearchHit[];
      readonly hasMore: boolean;
      readonly rankingComplete: boolean;
      readonly searchNarrowedBy: readonly string[];
      readonly unmatchedFields: readonly {
        readonly field: string;
        readonly reason: RecordSearchUnmatchedReason;
      }[];
      readonly matchedAsWritten: readonly string[];
    }
  | { readonly kind: "skip"; readonly skip: RecordSearchSkip }
  | { readonly kind: "time_budget" };

function pageOf(
  body: unknown,
): { readonly data: readonly Rec[]; readonly page: Rec | null } | null {
  if (typeof body !== "object" || body === null) return null;
  const b = body as { readonly data?: unknown; readonly page?: unknown };
  if (!Array.isArray(b.data)) return null;
  const data = (b.data as readonly unknown[]).filter(
    (r): r is Rec => typeof r === "object" && r !== null,
  );
  const page = typeof b.page === "object" && b.page !== null ? (b.page as Rec) : null;
  return { data, page };
}

type ListRun =
  | { readonly kind: "page"; readonly data: readonly Rec[]; readonly page: Rec | null }
  | { readonly kind: "skip"; readonly skip: RecordSearchSkip }
  | { readonly kind: "time_budget" };

export function buildRecordSearchRoutes(
  wiring: RecordSearchWiring,
  factsOf: () => RecordSearchGatewayFacts | null,
): readonly ExtraGatewayRoute[] {
  const clock = wiring.clock ?? (() => Date.now());
  const budgetMs = wiring.budgetMs ?? RECORD_SEARCH_BOUNDS.budgetMs;
  // ADR-0664: the accent fold only where the boot check proved it no wider than the store's.
  const contains = wiring.readableFold === "accent_folded" ? containsFolded : containsAsWritten;
  const maxEntities = wiring.maxEntities ?? RECORD_SEARCH_BOUNDS.maxEntities;
  const limiter =
    wiring.limiter === undefined
      ? new RecordSearchRateLimiter(DEFAULT_RECORD_SEARCH_RATE_LIMIT)
      : wiring.limiter;

  /** The fields the gateway would not show this caller on the entity's list, deferred ones included. */
  const withheldOn = (
    facts: RecordSearchGatewayFacts,
    principal: ResolvedPrincipal,
    entity: string,
  ): ReadonlySet<string> => {
    const spec = facts.redaction.specFor(operationId(entity, "list"));
    if (spec === null) return new Set();
    const r = computeResponseRedaction(spec, principal);
    // A field whose policy needs the record answers `deferred`; a hit is built for many records at
    // once and never asks per row, so such a field is withheld rather than answered per record.
    return new Set([...r.redacted, ...r.deferred]);
  };

  /** One run of the entity's own list as the caller, against the deadline. */
  const listOnce = async (
    facts: RecordSearchGatewayFacts,
    principal: ResolvedPrincipal,
    entity: string,
    query: Readonly<Record<string, string>>,
    requestId: string,
    deadline: number,
  ): Promise<ListRun> => {
    const run = facts.dispatcher
      .dispatch({
        operationId: operationId(entity, "list"),
        principal,
        params: {},
        body: null,
        query,
        requestId,
        at: new Date(),
      })
      .then(
        (r) => ({ ok: true as const, r }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), Math.max(0, deadline - clock()));
    });
    const settled = await Promise.race([run, expired]);
    if (timer !== undefined) clearTimeout(timer);
    if (settled === "expired") return { kind: "time_budget" };
    if (!settled.ok) {
      wiring.onFailure?.({ entity, requestId, error: settled.error });
      return { kind: "skip", skip: { entity, reason: "failed" } };
    }
    const r = settled.r;
    if (r.kind === "not_served") return { kind: "skip", skip: { entity, reason: "not_served" } };
    const refusal = refusalOf(r.output);
    if (refusal !== null)
      return {
        kind: "skip",
        skip: {
          entity,
          reason: "refused",
          code: refusal.code,
          ...(refusal.detail !== null ? { detail: refusal.detail } : {}),
        },
      };
    const page = r.output.kind === "json" ? pageOf(r.output.body) : null;
    if (page === null) {
      wiring.onFailure?.({
        entity,
        requestId,
        error: new Error(`${entity} list answered a body that is not a page`),
      });
      return { kind: "skip", skip: { entity, reason: "failed" } };
    }
    return { kind: "page", data: page.data, page: page.page };
  };

  const hasNext = (page: Rec | null): boolean =>
    typeof page?.["nextCursor"] === "string" && page["nextCursor"] !== "";

  const searchOne = async (
    facts: RecordSearchGatewayFacts,
    principal: ResolvedPrincipal,
    entry: RecordQueryEntity,
    term: string,
    perEntity: number,
    match: RecordSearchMatchMode,
    requestId: string,
    deadline: number,
  ): Promise<EntityOutcome> => {
    const limit = Math.max(1, Math.min(perEntity, entry.listConfig.maxLimit));
    const pool = Math.max(
      limit,
      Math.min(RECORD_SEARCH_BOUNDS.rankCandidates, entry.listConfig.maxLimit),
    );
    const withheld = withheldOn(facts, principal, entry.entity);
    const readable = new Set(entry.listConfig.fields.filter((f) => f !== "id" && !withheld.has(f)));
    const allSearchable = entry.listConfig.searchableFields;
    const searchable = allSearchable.filter((f) => readable.has(f));
    const hidesASearchableField = searchable.length < allSearchable.length;

    let rows: Rec[];
    let more: boolean;
    let narrowed: unknown = undefined;
    const unmatchedFields: { field: string; reason: RecordSearchUnmatchedReason }[] = [];
    let matchedAsWritten: readonly string[] = [];
    // Set when rows were matched as written from a `?q=` list: how full that list was depends on rows
    // matching a hidden field, so neither `hasMore` nor `rankingComplete` may be read off it.
    let unknowable = false;
    if (match === "readable" && hidesASearchableField) {
      // The list's `?q=` would also match the hidden searchable fields. Each readable field the list
      // can filter by is asked on its own with `[contains]`, which folds as one disjunct of `?q=`
      // does (`list-sql.ts`), so the union is a subset of `?q=`'s answer: narrower, never wider.
      // A readable field the list cannot filter by (or past the list budget) is matched from one
      // `?q=` list's rows instead: a row is kept only where such a field contains the term as written
      // (`containsAsWritten`), which implies the store's own match on that field — so a row the `?q=`
      // list returned because a hidden field matched is dropped, and nothing hidden decides (ADR-0659).
      const filterable = new Set(entry.listConfig.filterableFields);
      const filterableReadable = searchable.filter((f) => filterable.has(f));
      const others = searchable.filter((f) => !filterable.has(f));
      const budget = RECORD_SEARCH_BOUNDS.maxFieldListsPerEntity;
      const needsQ = others.length > 0 || filterableReadable.length > budget;
      const containsFields = needsQ ? filterableReadable.slice(0, budget - 1) : filterableReadable;
      const asWrittenFields = needsQ
        ? [...filterableReadable.slice(budget - 1), ...others]
        : ([] as string[]);
      rows = [];
      more = false;
      const seen = new Set<string>();
      for (const f of containsFields) {
        const run = await listOnce(
          facts,
          principal,
          entry.entity,
          { [`${f}[contains]`]: term, limit: String(pool) },
          requestId,
          deadline,
        );
        if (run.kind !== "page") return run;
        if (hasNext(run.page)) more = true;
        for (const r of run.data) {
          const id = r["id"];
          if (typeof id !== "string" || seen.has(id)) continue;
          seen.add(id);
          rows.push(r);
        }
      }
      if (asWrittenFields.length > 0 && !termComparableAsWritten(term)) {
        for (const f of asWrittenFields)
          unmatchedFields.push({ field: f, reason: "term_not_comparable" });
      } else if (asWrittenFields.length > 0) {
        const run = await listOnce(
          facts,
          principal,
          entry.entity,
          { q: term, limit: String(pool) },
          requestId,
          deadline,
        );
        if (run.kind === "time_budget") return run;
        if (run.kind === "skip") {
          // Refused or failed: with no `[contains]` list either, the entity's answer is the refusal,
          // exactly as on a plain search; otherwise the `[contains]` rows stand and these fields say
          // they were not asked.
          if (containsFields.length === 0) return run;
          for (const f of asWrittenFields)
            unmatchedFields.push({ field: f, reason: "search_refused" });
        } else {
          const storeNarrowed = new Set(
            Array.isArray(run.page?.["searchNarrowedBy"])
              ? (run.page["searchNarrowedBy"] as readonly unknown[]).filter(
                  (f): f is string => typeof f === "string",
                )
              : [],
          );
          // A field the store did not search cannot have matched, so a row's text in it says nothing
          // about why the store returned the row: it is not matched as written.
          const usable = asWrittenFields.filter((f) => !storeNarrowed.has(f));
          for (const f of asWrittenFields)
            if (storeNarrowed.has(f)) unmatchedFields.push({ field: f, reason: "store_narrowed" });
          matchedAsWritten = usable;
          // The `?q=` list's `nextCursor` counts rows that matched only a hidden field, so saying
          // whether there were more would tell the caller something about hidden values. Both
          // signals are answered conservatively and the same way whatever the list said.
          unknowable = usable.length > 0;
          for (const r of run.data) {
            const id = r["id"];
            if (typeof id !== "string" || seen.has(id)) continue;
            const visible = usable.some((f) => {
              const v = textOf(r[f]);
              return v !== null && contains(v, term);
            });
            if (!visible) continue;
            seen.add(id);
            rows.push(r);
          }
        }
      }
      if (containsFields.length === 0 && matchedAsWritten.length === 0)
        return { kind: "skip", skip: { entity: entry.entity, reason: "no_readable_match" } };
    } else {
      const run = await listOnce(
        facts,
        principal,
        entry.entity,
        { q: term, limit: String(pool) },
        requestId,
        deadline,
      );
      if (run.kind !== "page") return run;
      rows = [...run.data];
      more = hasNext(run.page);
      narrowed = run.page?.["searchNarrowedBy"];
    }

    const ranked: RankedHit[] = [];
    rows.forEach((record, position) => {
      const hit = searchHitOf({ entity: entry.entity, record, readable, searchable, term });
      if (hit !== null) ranked.push({ entityIndex: 0, position, hit });
    });
    ranked.sort(compareRankedHits);
    const records = ranked.slice(0, limit).map((r) => r.hit);
    return {
      kind: "hits",
      records,
      hasMore: more || unknowable || ranked.length > records.length,
      rankingComplete: !more && !unknowable,
      // Field names only, and only ones the caller may read: a narrowed field the caller is not shown
      // is not named, so the answer does not say which hidden field the store could not search.
      searchNarrowedBy: Array.isArray(narrowed)
        ? narrowed.filter((f): f is string => typeof f === "string" && readable.has(f))
        : [],
      unmatchedFields,
      matchedAsWritten,
    };
  };

  const handler: Handler = async (input) => {
    const principal = input.principal;
    if (principal === null || principal.tenantId === null)
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    const facts = factsOf();
    if (facts === null)
      return json(503, {
        error: "search_unavailable",
        detail: "this gateway is not ready to answer",
      });
    const parsed = parseRecordSearchQuery(input.request.query, facts.recordQuery.catalog);
    if (!parsed.ok) return parsed.output;
    const { term, perEntity, match } = parsed;
    const listable = facts.recordQuery.listableFor(principal);
    const listableNames = new Set(listable.map((e) => e.entity));
    const skipped: RecordSearchSkip[] = [];
    let candidates: RecordQueryEntity[];
    if (parsed.entities === null) {
      candidates = [...listable];
    } else {
      candidates = [];
      for (const name of parsed.entities) {
        const entry = facts.recordQuery.catalog.get(name);
        if (entry === undefined) continue; // refused by the parser; unreachable
        if (!listableNames.has(name)) skipped.push({ entity: name, reason: "not_listable" });
        else candidates.push(entry);
      }
    }
    const searchableEntries: RecordQueryEntity[] = [];
    const notSearchable: RecordQueryEntity[] = [];
    for (const entry of candidates) {
      if (entry.listConfig.searchableFields.length === 0) notSearchable.push(entry);
      else searchableEntries.push(entry);
    }
    const binding = cursorBinding(
      term,
      searchableEntries.map((e) => e.entity),
    );
    let offset = 0;
    if (parsed.cursor !== null) {
      if (parsed.cursor.binding !== binding || parsed.cursor.offset >= searchableEntries.length)
        return json(400, {
          error: "search_cursor_stale",
          detail:
            "this cursor was issued for another term, or the entities you may search have changed since; search again without it",
        });
      offset = parsed.cursor.offset;
    } else {
      // Entities with no searchable field are named once, on the first page, not on every
      // continuation of it.
      for (const entry of notSearchable)
        skipped.push({ entity: entry.entity, reason: "no_searchable_fields" });
    }

    // Counted after every refusal that costs nothing, so a malformed request spends no budget.
    let release: (() => void) | null = null;
    if (limiter !== null) {
      const admission = limiter.admit(principal.tenantId, principal.principalId);
      if (!admission.ok)
        return json(
          429,
          {
            error: "search_rate_limited",
            detail:
              admission.reason === "rate"
                ? `too many searches in the last ${limiter.limit.windowSeconds.toString()} seconds; wait ${admission.retryAfterSeconds.toString()} seconds`
                : `at most ${limiter.limit.concurrent.toString()} searches may run at once; wait for one to finish`,
            retryAfterSeconds: admission.retryAfterSeconds,
            reason: admission.reason,
          },
          { "retry-after": admission.retryAfterSeconds.toString() },
        );
      release = admission.release;
    }
    try {
      return json(
        200,
        await runSearch(
          facts,
          principal,
          term,
          perEntity,
          match,
          searchableEntries,
          offset,
          binding,
          skipped,
          input.request.id,
        ),
      );
    } finally {
      release?.();
    }
  };

  const runSearch = async (
    facts: RecordSearchGatewayFacts,
    principal: ResolvedPrincipal,
    term: string,
    perEntity: number,
    match: RecordSearchMatchMode,
    searchableEntries: readonly RecordQueryEntity[],
    offset: number,
    binding: string,
    skipped: RecordSearchSkip[],
    requestId: string,
  ): Promise<RecordSearchAnswer> => {
    const end = offset + maxEntities;
    const toSearch = searchableEntries.slice(offset, end);
    const notSearched: { entity: string; reason: RecordSearchNotSearchedReason }[] =
      searchableEntries
        .slice(end)
        .map((e) => ({ entity: e.entity, reason: "entity_cap" as const }));
    const continuation = end < searchableEntries.length ? encodeSearchCursor(end, binding) : null;

    const deadline = clock() + budgetMs;
    const outcomes: (EntityOutcome | undefined)[] = new Array<EntityOutcome | undefined>(
      toSearch.length,
    ).fill(undefined);
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const i = next++;
        if (i >= toSearch.length) return;
        const entry = toSearch[i]!;
        if (clock() >= deadline) {
          outcomes[i] = { kind: "time_budget" };
          continue;
        }
        outcomes[i] = await searchOne(
          facts,
          principal,
          entry,
          term,
          perEntity,
          match,
          requestId,
          deadline,
        );
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(RECORD_SEARCH_BOUNDS.concurrency, toSearch.length) }, () =>
        worker(),
      ),
    );

    // Every hit from every entity, in the one deterministic order; the best `maxTotal` are kept.
    const all: RankedHit[] = [];
    const hitsByEntity = new Map<number, Extract<EntityOutcome, { kind: "hits" }>>();
    let searched = 0;
    toSearch.forEach((entry, i) => {
      const outcome = outcomes[i] ?? { kind: "time_budget" as const };
      if (outcome.kind === "time_budget") {
        notSearched.push({ entity: entry.entity, reason: "time_budget" });
        return;
      }
      searched += 1;
      if (outcome.kind === "skip") {
        skipped.push(outcome.skip);
        return;
      }
      hitsByEntity.set(i, outcome);
      outcome.records.forEach((hit, position) => all.push({ entityIndex: i, position, hit }));
    });
    all.sort(compareRankedHits);
    const kept = all.slice(0, RECORD_SEARCH_BOUNDS.maxTotal);
    const truncated = kept.length < all.length;

    // Groups in the order their best kept hit appears; then groups the total cap emptied, in the
    // order their best hit would have appeared.
    const keptByEntity = new Map<number, RecordSearchHit[]>();
    for (const r of kept) {
      const list = keptByEntity.get(r.entityIndex) ?? [];
      list.push(r.hit);
      keptByEntity.set(r.entityIndex, list);
    }
    const order: number[] = [];
    for (const r of all) if (!order.includes(r.entityIndex)) order.push(r.entityIndex);
    const groupOf = (i: number): RecordSearchGroup => {
      const entry = toSearch[i]!;
      const outcome = hitsByEntity.get(i)!;
      const records = keptByEntity.get(i) ?? [];
      const cut = records.length < outcome.records.length;
      return {
        entity: entry.entity,
        slug: entry.slug,
        records,
        hasMore: outcome.hasMore || cut,
        cutByTotal: cut,
        rankingComplete: outcome.rankingComplete,
        ...(outcome.searchNarrowedBy.length > 0
          ? { searchNarrowedBy: outcome.searchNarrowedBy }
          : {}),
        ...(outcome.unmatchedFields.length > 0 ? { unmatchedFields: outcome.unmatchedFields } : {}),
        ...(outcome.matchedAsWritten.length > 0
          ? {
              matchedAsWritten: outcome.matchedAsWritten,
              matchedBy: wiring.readableFold ?? "as_written",
            }
          : {}),
      };
    };
    const groups: RecordSearchGroup[] = [
      ...order.filter((i) => keptByEntity.has(i)).map(groupOf),
      ...order.filter((i) => !keptByEntity.has(i)).map(groupOf),
    ];
    // A group with no hit at all is omitted, unless readable-only matching left a field unmatched:
    // then "no hit" is not the whole truth, and the group says which readable fields were not asked.
    for (const [i, outcome] of hitsByEntity) {
      if (outcome.records.length === 0 && outcome.unmatchedFields.length > 0)
        groups.push(groupOf(i));
    }

    return {
      query: term,
      limitPerEntity: perEntity,
      match,
      groups,
      searched,
      skipped,
      notSearched,
      truncated,
      continuation,
    };
  };

  return [
    {
      route: route(wiring.rateLimitPolicyId ?? null),
      handler,
      refusals: RECORD_SEARCH_ROUTE_REFUSALS,
      description: RECORD_SEARCH_ROUTE_DESCRIPTION,
    },
  ];
}
