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

/**
 * Searching across the records a person may read (ADR-0642): `GET /v1/search?q=…`.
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
 * classified field the caller may not read never reaches a label or a snippet.
 *
 * **Never silent.** An entity that is searched and refused is named with the list's own code; an
 * entity the caller may list that declares no searchable field is named; an entity left out by the
 * entity cap or the time budget is named. Entities the caller may not list are not mentioned at all
 * unless the caller named them, because they are not part of what the caller may search.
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
  /** Hits in one answer across every entity; groups past it are cut and the answer says so. */
  maxTotal: 50,
  /**
   * Entities searched in one request; the rest are named as not searched. Above every built-in pack's
   * count of searchable entities (erp-core 54, the widest resolved pack under 80), so the cap bites
   * only on a tenant's own wider design, and a caller can name the rest with `entity`.
   */
  maxEntities: 80,
  /** Entity lists run at once. */
  concurrency: 8,
  /** Wall-clock budget for one search; an entity not answered by then is named as not searched. */
  budgetMs: 3_000,
  /** Characters of a matching field's text returned beside a hit. */
  snippetLength: 120,
} as const;

export const RECORD_SEARCH_REFUSAL_CODES = [
  "search_query_too_short",
  "search_query_too_long",
  "search_request_invalid",
  "search_entity_unknown",
  "search_unavailable",
] as const;

/** Why a listable entity was searched and gave no group. */
export const RECORD_SEARCH_SKIP_REASONS = [
  /** The caller named it and may not list it. */
  "not_listable",
  /** The caller may list it; it declares no searchable field, so `?q=` would be refused. */
  "no_searchable_fields",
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

export interface RecordSearchHit {
  readonly id: string;
  /** A readable field's value, or the id when no readable field gives one. */
  readonly label: string;
  /** The field the label came from; `null` when the label is the id. */
  readonly labelField: string | null;
  /** A readable searchable field containing the term, and its text; `null` when none visibly does. */
  readonly match: { readonly field: string; readonly text: string } | null;
}

export interface RecordSearchGroup {
  readonly entity: string;
  readonly slug: string;
  readonly records: readonly RecordSearchHit[];
  /** The list had more matching rows than this group shows. */
  readonly hasMore: boolean;
  /** The total cap cut this group's hits short. */
  readonly cutByTotal: boolean;
  /** Searchable fields the store left out of the match (ADR-0359), as the list reported them. */
  readonly searchNarrowedBy?: readonly string[];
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
  readonly groups: readonly RecordSearchGroup[];
  readonly searched: number;
  readonly skipped: readonly RecordSearchSkip[];
  readonly notSearched: readonly {
    readonly entity: string;
    readonly reason: RecordSearchNotSearchedReason;
  }[];
  /** The total cap was reached, so at least one group was cut or emptied. */
  readonly truncated: boolean;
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
  /** Where a list that threw is reported, with the request id the caller holds. */
  readonly onFailure?: (entry: {
    readonly entity: string;
    readonly requestId: string;
    readonly error: unknown;
  }) => void;
}

type Rec = Readonly<Record<string, unknown>>;

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function route(): RouteDefinition {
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
    rateLimitPolicyId: null,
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
    sentence: "A query parameter is repeated, malformed or out of range.",
  },
  {
    status: "400",
    code: "search_entity_unknown",
    sentence: "An `entity` parameter names no entity this deployment lists.",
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
      "The records matching the term in each entity the caller may list, grouped by entity, each " +
      "searched by that entity's own list as the caller; every entity searched and refused, or not " +
      "searched, is named.",
    content: {
      mediaType: "application/json",
      schema: {
        type: "object",
        required: [
          "query",
          "limitPerEntity",
          "groups",
          "searched",
          "skipped",
          "notSearched",
          "truncated",
        ],
        properties: {
          query: { type: "string" },
          limitPerEntity: { type: "integer" },
          searched: { type: "integer" },
          truncated: { type: "boolean" },
          groups: {
            type: "array",
            items: {
              type: "object",
              required: ["entity", "slug", "records", "hasMore", "cutByTotal"],
              properties: {
                entity: { type: "string" },
                slug: { type: "string" },
                hasMore: { type: "boolean" },
                cutByTotal: { type: "boolean" },
                searchNarrowedBy: STRING_ARRAY,
                records: {
                  type: "array",
                  items: {
                    type: "object",
                    required: ["id", "label", "labelField", "match"],
                    properties: {
                      id: { type: "string" },
                      label: { type: "string" },
                      labelField: { type: ["string", "null"] },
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
 * one rule that matters — a field outside `readable` never reaches the output — is tested directly.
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
  const folded = foldForMatch(input.term.trim());
  let match: RecordSearchHit["match"] = null;
  if (folded !== "") {
    for (const f of input.searchable) {
      const v = value(f);
      if (v !== null && foldForMatch(v).includes(folded)) {
        match = { field: f, text: truncate(v, RECORD_SEARCH_BOUNDS.snippetLength) };
        break;
      }
    }
  }
  return {
    id,
    label: label === null ? id : truncate(label, RECORD_SEARCH_BOUNDS.snippetLength),
    labelField,
    match,
  };
}

type ParsedSearch =
  | {
      readonly ok: true;
      readonly term: string;
      readonly perEntity: number;
      readonly entities: readonly string[] | null;
    }
  | { readonly ok: false; readonly output: HandlerOutput };

const ENTITY_NAME = /^[A-Z][A-Za-z0-9]{0,99}$/;

/** The request's term, per-entity limit and named entities, or the refusal that stops it. */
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
  if (q === "repeated")
    return {
      ok: false,
      output: json(400, {
        error: "search_request_invalid",
        detail: "send one q parameter, not several",
      }),
    };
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
      return {
        ok: false,
        output: json(400, {
          error: "search_request_invalid",
          detail: `limit is a whole number from 1 to ${RECORD_SEARCH_BOUNDS.maxPerEntity.toString()}`,
        }),
      };
    perEntity = n;
  }
  const rawEntities = query["entity"];
  if (rawEntities === undefined) return { ok: true, term, perEntity, entities: null };
  const named = (typeof rawEntities === "string" ? [rawEntities] : [...rawEntities]).flatMap((v) =>
    v.split(","),
  );
  if (named.length > RECORD_SEARCH_BOUNDS.maxEntities)
    return {
      ok: false,
      output: json(400, {
        error: "search_request_invalid",
        detail: `name at most ${RECORD_SEARCH_BOUNDS.maxEntities.toString()} entities`,
      }),
    };
  const seen = new Set<string>();
  for (const name of named) {
    if (!ENTITY_NAME.test(name))
      return {
        ok: false,
        output: json(400, {
          error: "search_request_invalid",
          detail: "an entity parameter is an entity name such as Account",
        }),
      };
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
  return { ok: true, term, perEntity, entities: [...seen] };
}

type EntityOutcome =
  | {
      readonly kind: "hits";
      readonly records: readonly RecordSearchHit[];
      readonly hasMore: boolean;
      readonly searchNarrowedBy: readonly string[];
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

export function buildRecordSearchRoutes(
  wiring: RecordSearchWiring,
  factsOf: () => RecordSearchGatewayFacts | null,
): readonly ExtraGatewayRoute[] {
  const clock = wiring.clock ?? (() => Date.now());
  const budgetMs = wiring.budgetMs ?? RECORD_SEARCH_BOUNDS.budgetMs;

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

  const searchOne = async (
    facts: RecordSearchGatewayFacts,
    principal: ResolvedPrincipal,
    entry: RecordQueryEntity,
    term: string,
    perEntity: number,
    requestId: string,
    deadline: number,
  ): Promise<EntityOutcome> => {
    const limit = Math.max(1, Math.min(perEntity, entry.listConfig.maxLimit));
    const run = facts.dispatcher
      .dispatch({
        operationId: operationId(entry.entity, "list"),
        principal,
        params: {},
        body: null,
        query: { q: term, limit: String(limit) },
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
      wiring.onFailure?.({ entity: entry.entity, requestId, error: settled.error });
      return { kind: "skip", skip: { entity: entry.entity, reason: "failed" } };
    }
    const r = settled.r;
    if (r.kind === "not_served")
      return { kind: "skip", skip: { entity: entry.entity, reason: "not_served" } };
    const refusal = refusalOf(r.output);
    if (refusal !== null)
      return {
        kind: "skip",
        skip: {
          entity: entry.entity,
          reason: "refused",
          code: refusal.code,
          ...(refusal.detail !== null ? { detail: refusal.detail } : {}),
        },
      };
    const page = r.output.kind === "json" ? pageOf(r.output.body) : null;
    if (page === null) {
      wiring.onFailure?.({
        entity: entry.entity,
        requestId,
        error: new Error(`${entry.entity} list answered a body that is not a page`),
      });
      return { kind: "skip", skip: { entity: entry.entity, reason: "failed" } };
    }
    const withheld = withheldOn(facts, principal, entry.entity);
    const readable = new Set(entry.listConfig.fields.filter((f) => f !== "id" && !withheld.has(f)));
    const searchable = entry.listConfig.searchableFields.filter((f) => readable.has(f));
    const records: RecordSearchHit[] = [];
    for (const record of page.data) {
      const hit = searchHitOf({ entity: entry.entity, record, readable, searchable, term });
      if (hit !== null) records.push(hit);
      if (records.length >= limit) break;
    }
    const narrowed = page.page?.["searchNarrowedBy"];
    return {
      kind: "hits",
      records,
      hasMore:
        (typeof page.page?.["nextCursor"] === "string" && page.page["nextCursor"] !== "") ||
        page.data.length > records.length,
      // Field names only, and only ones the caller may read: a narrowed field the caller is not shown
      // is not named, so the answer does not say which hidden field the store could not search.
      searchNarrowedBy: Array.isArray(narrowed)
        ? narrowed.filter((f): f is string => typeof f === "string" && readable.has(f))
        : [],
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
    const { term, perEntity } = parsed;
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
    for (const entry of candidates) {
      if (entry.listConfig.searchableFields.length === 0)
        skipped.push({ entity: entry.entity, reason: "no_searchable_fields" });
      else searchableEntries.push(entry);
    }
    const toSearch = searchableEntries.slice(0, RECORD_SEARCH_BOUNDS.maxEntities);
    const notSearched: { entity: string; reason: RecordSearchNotSearchedReason }[] =
      searchableEntries
        .slice(RECORD_SEARCH_BOUNDS.maxEntities)
        .map((e) => ({ entity: e.entity, reason: "entity_cap" as const }));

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
          input.request.id,
          deadline,
        );
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(RECORD_SEARCH_BOUNDS.concurrency, toSearch.length) }, () =>
        worker(),
      ),
    );

    const groups: RecordSearchGroup[] = [];
    let total = 0;
    let truncated = false;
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
      if (outcome.records.length === 0) return;
      const room = Math.max(0, RECORD_SEARCH_BOUNDS.maxTotal - total);
      const records = outcome.records.slice(0, room);
      const cut = records.length < outcome.records.length;
      if (cut) truncated = true;
      total += records.length;
      if (records.length === 0) {
        // The total cap emptied this group: say so with the entity rather than dropping it.
        groups.push({
          entity: entry.entity,
          slug: entry.slug,
          records: [],
          hasMore: true,
          cutByTotal: true,
        });
        return;
      }
      groups.push({
        entity: entry.entity,
        slug: entry.slug,
        records,
        hasMore: outcome.hasMore || cut,
        cutByTotal: cut,
        ...(outcome.searchNarrowedBy.length > 0
          ? { searchNarrowedBy: outcome.searchNarrowedBy }
          : {}),
      });
    });

    const answer: RecordSearchAnswer = {
      query: term,
      limitPerEntity: perEntity,
      groups,
      searched,
      skipped,
      notSearched,
      truncated,
    };
    return json(200, answer);
  };

  return [
    {
      route: route(),
      handler,
      refusals: RECORD_SEARCH_ROUTE_REFUSALS,
      description: RECORD_SEARCH_ROUTE_DESCRIPTION,
    },
  ];
}
