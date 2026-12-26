import { principalUserId, type PathSegment, type RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import {
  RECORD_QUERY_MAX_QUESTION_CHARS,
  recordQueryPrompt,
  resolveRecordQueryClock,
  validateRecordQueryAnswer,
  type ExtraGatewayRoute,
  RECORD_QUERY_REFUSALS,
  SHARED_AI_ROUTE_REFUSALS,
  type OpenApiRouteRefusal,
  type RecordQueryRefusal,
  type RecordQuerySurface,
} from "@crossengin/operate-runtime";
import { z } from "zod";

import { aiAssistRefusalOutput, type AiActionRecorder, type AiAssist } from "./ai-assist.js";

/**
 * `POST /v1/ai/record-query` (ADR-0496): a person's question about their records, translated into a
 * list query they then run themselves. The route never reads a record and never runs the query: it
 * answers with a validated query string and a reading of it, and the client issues the ordinary list
 * request with the person's own credential, so every rule the list applies — RBAC, row filtering,
 * field redaction, the withheld-addressing guard — applies exactly as if the person had typed it.
 */

export const RECORD_QUERY_OPERATION_ID = "ai.record_query";
export const RECORD_QUERY_PATH_SEGMENTS = ["v1", "ai", "record-query"] as const;

/** The size the model's answer is held to: one JSON object naming one entity and a handful of keys. */
const MAX_OUTPUT_TOKENS = 600;
const MAX_RESPONSE_CHARS = 4_000;

export type RecordQuerySurfaceResolution =
  | { readonly kind: "surface"; readonly surface: RecordQuerySurface }
  | { readonly kind: "unavailable"; readonly detail: string };

export interface RecordQueryRouteContext {
  /** `null` when this deployment has no AI provider: the route answers 503 rather than vanishing. */
  readonly assist: AiAssist | null;
  /** Files each model call before the answer is served; a throw refuses the answer. */
  readonly record: AiActionRecorder;
  /**
   * The surface of the manifest the person's tenant is served by — its own activated manifest when it
   * has one — so the entities offered are the ones that tenant's list routes serve.
   */
  readonly surfaceFor: (tenantId: string) => Promise<RecordQuerySurfaceResolution>;
  /** The workspace's `defaults.timezone`, or `null` when it sets none. A throw is a 503. */
  readonly timezoneSettingFor: (tenantId: string) => Promise<string | null>;
  readonly now: () => Date;
}

const BodySchema = z.object({ question: z.string() }).strict();

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

/**
 * What each translation refusal tells the caller, as the 422 the route answers it with. A **total**
 * map over `RECORD_QUERY_REFUSALS`, so a refusal added there is a compile error here rather than a
 * code the API description silently leaves out (ADR-0559). Every one means the same thing for the
 * caller — the model's translation was refused and no query is returned — and differs in why; the
 * body may carry `unapplied`, the phrases the model said it could not express.
 */
const RECORD_QUERY_REFUSAL_SENTENCES: Readonly<Record<RecordQueryRefusal, string>> = {
  answer_malformed:
    "The model's translation was not the JSON object it was asked for; no query is returned.",
  question_not_expressible:
    "No entity this person may list answers the question; no query is returned, and `unapplied` says why.",
  entity_not_offered: "The model chose an entity this person may not list; no query is returned.",
  too_many_params:
    "The translation used more keys than one list query accepts; no query is returned.",
  param_not_allowed:
    "The translation used a key this API does not offer to a translation; no query is returned.",
  field_unknown:
    "The translation named a field the chosen entity does not have; no query is returned.",
  filter_not_served:
    "The translation filtered on a field the list does not serve a filter on; no query is returned.",
  filter_operator_not_served:
    "The translation used an operator this API does not serve; no query is returned.",
  filter_too_many_values:
    "The translation named more values in one `[in]` filter than the list accepts; no query is returned.",
  operator_not_for_field:
    "The translation used an operator that does not apply to that field's kind; no query is returned.",
  value_invalid: "A value in the translation is not one the field accepts; no query is returned.",
  value_not_in_question:
    "The translation used an id the question does not contain; no query is returned.",
  sort_not_served:
    "The translation sorted by a field the list cannot sort by; no query is returned.",
  order_invalid:
    "The translation's order is not `asc` or `desc`, or was given without a sort; no query is returned.",
  search_not_served:
    "The translation asked for a free-text search on an entity with no searchable field; no query is returned.",
  parse_disagreement:
    "The list parser read the validated query differently than it was validated; no query is returned rather than one that might widen.",
};

/**
 * The refusals a client cannot predict from its own request, declared on the route's API description
 * (ADR-0485, ADR-0559). The assist guard's 402 and 502s are statuses no declaration carries yet.
 */
export const RECORD_QUERY_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  {
    status: "400",
    code: "question_invalid",
    sentence: `The body is not {"question": <1 to ${String(RECORD_QUERY_MAX_QUESTION_CHARS)} characters>}; nothing was sent to a model.`,
  },
  ...RECORD_QUERY_REFUSALS.map(
    (code): OpenApiRouteRefusal => ({
      status: "422",
      code,
      sentence: RECORD_QUERY_REFUSAL_SENTENCES[code],
    }),
  ),
  SHARED_AI_ROUTE_REFUSALS.requestCostCeiling,
  SHARED_AI_ROUTE_REFUSALS.providerUnpriced,
  SHARED_AI_ROUTE_REFUSALS.principalNamesNoPerson,
  {
    status: "403",
    code: "no_listable_entity",
    sentence:
      "This person may list no entity, so there is nothing a question could be translated into.",
  },
  SHARED_AI_ROUTE_REFUSALS.aiUnavailable,
  {
    status: "503",
    code: "audit_unavailable",
    sentence:
      "The model's call could not be recorded, so its answer is not served (ADR-0313's rule).",
  },
  {
    status: "503",
    code: "tenant_manifest_unavailable",
    sentence:
      "The manifest this tenant is served by cannot be read right now, so no entity can be offered.",
  },
  {
    status: "503",
    code: "settings_unavailable",
    sentence:
      "The workspace's timezone setting could not be read, so no relative date can be resolved.",
  },
];

export function buildRecordQueryRoutes(ctx: RecordQueryRouteContext): readonly ExtraGatewayRoute[] {
  return [
    {
      route: route(RECORD_QUERY_OPERATION_ID, "POST", RECORD_QUERY_PATH_SEGMENTS),
      handler: buildRecordQueryHandler(ctx),
      refusals: RECORD_QUERY_ROUTE_REFUSALS,
    },
  ];
}

export function buildRecordQueryHandler(ctx: RecordQueryRouteContext): Handler {
  return async ({ principal, parsedBody }) => {
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null)
      return json(401, { error: "tenant_required", detail: "request principal has no tenant" });
    const personId = principalUserId(principal);
    if (personId === null) {
      return json(403, {
        error: "principal_names_no_person",
        detail:
          "a record question is asked on a person's behalf and read with their own grants; this credential " +
          "names nobody. Sign in as a user.",
      });
    }
    const body = BodySchema.safeParse(parsedBody ?? {});
    const question = body.success ? body.data.question.trim() : "";
    if (!body.success || question === "" || question.length > RECORD_QUERY_MAX_QUESTION_CHARS) {
      return json(400, {
        error: "question_invalid",
        detail: `the body is {"question": <1 to ${String(RECORD_QUERY_MAX_QUESTION_CHARS)} characters>} and nothing else`,
      });
    }
    if (ctx.assist === null) {
      return json(503, {
        error: "ai_unavailable",
        detail: "no AI provider is configured on this deployment; nothing was sent",
      });
    }
    const resolved = await ctx.surfaceFor(tenantId);
    if (resolved.kind === "unavailable") {
      return json(503, { error: "tenant_manifest_unavailable", detail: resolved.detail });
    }
    const offers = resolved.surface.listableFor(principal);
    if (offers.length === 0) {
      return json(403, {
        error: "no_listable_entity",
        detail:
          "your roles let you list no entity, so a question has nothing to be translated into",
      });
    }
    let timezoneSetting: string | null;
    try {
      timezoneSetting = await ctx.timezoneSettingFor(tenantId);
    } catch {
      return json(503, {
        error: "settings_unavailable",
        detail: "the workspace's timezone setting could not be read; no question was sent",
      });
    }
    const clock = resolveRecordQueryClock({ now: ctx.now(), timezoneSetting });
    const prompt = recordQueryPrompt({ question, offers, clock });
    const result = await ctx.assist.complete({
      feature: "record_query",
      tenantId,
      system: prompt.system,
      user: prompt.user,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      maxResponseChars: MAX_RESPONSE_CHARS,
      jsonMode: true,
    });
    try {
      await ctx.record({
        feature: "record_query",
        tenantId,
        principalId: personId,
        outcome: result.ok ? "answered" : result.refusal,
        providerLabel: ctx.assist.providerLabel,
        model: ctx.assist.model,
        usage: result.usage,
      });
    } catch {
      return json(503, {
        error: "audit_unavailable",
        detail:
          "the model was asked and its call could not be recorded, so its answer is not served",
      });
    }
    if (!result.ok) return aiAssistRefusalOutput(result);

    const translated = validateRecordQueryAnswer({ text: result.text, question, offers, clock });
    if (!translated.ok) {
      return json(422, {
        error: translated.refusal,
        detail: translated.detail,
        ...(translated.unapplied !== undefined ? { unapplied: translated.unapplied } : {}),
      });
    }
    return json(200, {
      entity: translated.entity,
      slug: translated.slug,
      path: translated.path,
      query: translated.query,
      href: translated.query === "" ? translated.path : `${translated.path}?${translated.query}`,
      filters: translated.filters,
      sort: translated.sort,
      search: translated.search,
      reading: translated.reading,
      unapplied: translated.unapplied,
      resolvedDates: translated.resolvedDates,
      asOf: {
        today: translated.clock.today,
        timezone: translated.clock.timezone,
        timezoneSource: translated.clock.timezoneSource,
      },
    });
  };
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: readonly string[],
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) => ({ kind: "literal", value: s }));
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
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
