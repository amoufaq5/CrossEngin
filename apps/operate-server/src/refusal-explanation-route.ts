import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import { principalUserId } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import {
  SHARED_AI_ROUTE_REFUSALS,
  SHARED_ROUTE_REFUSALS,
  type ExtraGatewayRoute,
  type OpenApiRouteRefusal,
} from "@crossengin/operate-runtime";
import { z } from "zod";

import { aiAssistRefusalOutput, type AiActionRecorder, type AiAssist } from "./ai-assist.js";

/**
 * `POST /v1/ai/explain-refusal` — the model's reading of a refusal the console has no explanation
 * for (ADR-0495).
 *
 * Almost every refusal a person can meet is explained **deterministically**: the console's
 * `lib/refusal-catalog.ts` holds a plain-language sentence and a remedy for every code the server
 * emits, and a workspace rule fails when one is missing. What is left for a model is the answer no
 * catalog can hold — a body from something that is not this server (a proxy's 5xx page, a code a
 * newer server added before this console was rebuilt). So the console offers "Explain this" only
 * when the catalog has no entry, and this route is what it calls.
 *
 * The model is told only what the person already saw: the code, the HTTP status, the operation (its
 * path with every id-like segment replaced by `{id}`), and — to a model on this deployment's own
 * hardware only — the server's message. A vendor endpoint does not get the message, because on this
 * path it is by construction text nothing here wrote, so nothing establishes it carries no value of
 * a classified field (rule 4 of ADR-0492's features). It is told to say it does not know the remedy
 * rather than invent one, and the answer is labelled as written by AI.
 *
 * It reads no record and writes none, so it needs no grant beyond being a signed-in person — an
 * explanation of a refusal the person already met discloses nothing they did not have. A shared
 * api-key is refused: the call is charged to the tenant and recorded against whoever asked.
 */

export const REFUSAL_EXPLANATION_OPERATION = "ai.explain_refusal";
export const REFUSAL_EXPLANATION_PATH = ["v1", "ai", "explain-refusal"] as const;

/** Bounds the model's answer: a few sentences, and a cut well before a response body could grow. */
export const REFUSAL_EXPLANATION_MAX_OUTPUT_TOKENS = 250;
export const REFUSAL_EXPLANATION_MAX_RESPONSE_CHARS = 1200;
export const REFUSAL_EXPLANATION_MAX_DETAIL_CHARS = 1000;

const RequestSchema = z
  .object({
    code: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9_:/.-]+$/, "a refusal code or a problem type URI")
      .nullable(),
    status: z.number().int().min(100).max(599),
    operation: z
      .string()
      .max(300)
      .regex(/^(GET|POST|PUT|PATCH|DELETE) \/[A-Za-z0-9_.{}/-]*$/, "a method and a path")
      .optional(),
    detail: z.string().max(REFUSAL_EXPLANATION_MAX_DETAIL_CHARS).optional(),
  })
  .strict();

/** A path segment kept as written: `v1`, or a lower-case word with no digit. Anything else may be an id. */
const KEPT_SEGMENT = /^(?:v\d+|[a-z][a-z_-]*|\{[a-z_]+\})$/;

/** The operation with every segment that could name a record replaced, so no id reaches the model. */
export function redactOperation(operation: string): string {
  const space = operation.indexOf(" ");
  const method = operation.slice(0, space);
  const path = operation
    .slice(space + 1)
    .split("/")
    .map((seg) => (seg === "" || KEPT_SEGMENT.test(seg) ? seg : "{id}"))
    .join("/");
  return `${method} ${path}`;
}

const SYSTEM_PROMPT = [
  "You explain an error from a business application to the person who met it, who is not technical.",
  "You are given only the error's code, its HTTP status, the operation that failed and sometimes the",
  "server's own message. Say in at most three short plain sentences what the error most likely means.",
  "Do not invent a fix: if the information does not say what the person can do, say plainly that you",
  "do not know the remedy and suggest they show the error code to their administrator. Do not claim",
  "certainty you do not have. Answer in plain text with no markdown, no lists and no code.",
].join(" ");

export interface RefusalExplanationPrompt {
  readonly system: string;
  readonly user: string;
}

/** The prompt, and the one place the classified-value rule is applied to it. */
export function refusalExplanationPrompt(
  request: z.infer<typeof RequestSchema>,
  mayReceiveDetail: boolean,
): RefusalExplanationPrompt {
  const facts: Record<string, unknown> = {
    code: request.code,
    status: request.status,
    operation: request.operation === undefined ? null : redactOperation(request.operation),
  };
  if (request.detail !== undefined) {
    facts["message"] = mayReceiveDetail
      ? request.detail
      : "(withheld: the server's message is not sent to an AI service outside this deployment)";
  }
  return { system: SYSTEM_PROMPT, user: JSON.stringify(facts) };
}

export interface RefusalExplanationContext {
  /** `null` when the deployment has no AI provider: the route answers 503 `ai_unavailable`. */
  readonly aiAssist: AiAssist | null;
  /** `null` when nothing can record an AI call: the route refuses before calling (ADR-0313). */
  readonly record: AiActionRecorder | null;
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

const UNRECORDABLE = json(503, {
  error: "unrecordable",
  detail:
    "an AI call on this workspace's behalf must be recorded, and it could not be; nothing is answered",
});

function buildHandler(ctx: RefusalExplanationContext): Handler {
  return async ({
    principal,
    parsedBody,
  }: {
    principal: ResolvedPrincipal | null;
    parsedBody: unknown;
  }) => {
    if (principal === null) return json(401, { error: "authentication_required" });
    const userId = principalUserId(principal);
    const tenantId = principal.tenantId;
    if (userId === null || tenantId === null || tenantId === undefined) {
      return json(403, {
        error: "principal_names_no_person",
        detail: "an AI explanation is asked for by a signed-in person, not a shared credential",
      });
    }
    if (ctx.aiAssist === null)
      return json(503, { error: "ai_unavailable", detail: "no AI provider configured" });
    if (ctx.record === null) return UNRECORDABLE;
    const parsed = RequestSchema.safeParse(parsedBody ?? {});
    if (!parsed.success) {
      return json(400, {
        error: "invalid_request",
        detail: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
    }
    const assist = ctx.aiAssist;
    const prompt = refusalExplanationPrompt(parsed.data, assist.mayReceiveClassifiedValues);
    const result = await assist.complete({
      feature: "refusal_explanation",
      tenantId,
      system: prompt.system,
      user: prompt.user,
      maxOutputTokens: REFUSAL_EXPLANATION_MAX_OUTPUT_TOKENS,
      maxResponseChars: REFUSAL_EXPLANATION_MAX_RESPONSE_CHARS,
      jsonMode: false,
    });
    const explanation = result.ok ? result.text.trim() : "";
    const outcome = result.ok
      ? explanation === ""
        ? "provider_error"
        : "answered"
      : result.refusal;
    try {
      await ctx.record({
        feature: "refusal_explanation",
        tenantId,
        principalId: userId,
        outcome,
        providerLabel: assist.providerLabel,
        model: assist.model,
        usage: result.usage,
      });
    } catch {
      return UNRECORDABLE;
    }
    if (!result.ok) return aiAssistRefusalOutput(result);
    if (explanation === "") {
      return json(502, {
        error: "explanation_unusable",
        detail: "the AI service answered with nothing to show",
      });
    }
    return json(200, {
      explanation,
      aiWritten: true,
      provider: assist.providerLabel,
      model: assist.model,
      messageSent: parsed.data.detail !== undefined && assist.mayReceiveClassifiedValues,
    });
  };
}

function route(operationId: string, segments: readonly string[]): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((value) => ({ kind: "literal", value }));
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method: "POST",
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

/**
 * The refusals this route declares on the API description (ADR-0559). The shared codes come from the
 * one shared declaration, because two routes declaring one code with two sentences is a document the
 * API description refuses to build. Its own `explanation_unusable` and the assist guard's 402 and 502s
 * are statuses no declaration carries yet.
 */
export const REFUSAL_EXPLANATION_REFUSALS: readonly OpenApiRouteRefusal[] = [
  SHARED_AI_ROUTE_REFUSALS.principalNamesNoPerson,
  SHARED_ROUTE_REFUSALS.invalidRequest,
  SHARED_AI_ROUTE_REFUSALS.requestCostCeiling,
  SHARED_AI_ROUTE_REFUSALS.aiUnavailable,
  SHARED_AI_ROUTE_REFUSALS.providerUnpriced,
  {
    status: "503",
    code: "unrecordable",
    sentence:
      "An AI call on this workspace's behalf must be recorded and it could not be, so nothing is answered.",
  },
];

export function buildRefusalExplanationRoutes(
  ctx: RefusalExplanationContext,
): readonly ExtraGatewayRoute[] {
  return [
    {
      route: route(REFUSAL_EXPLANATION_OPERATION, REFUSAL_EXPLANATION_PATH),
      handler: buildHandler(ctx),
      refusals: REFUSAL_EXPLANATION_REFUSALS,
    },
  ];
}
