import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import {
  SHARED_AI_ROUTE_REFUSALS,
  SHARED_ROUTE_REFUSALS,
  type ExtraGatewayRoute,
  type OpenApiRouteRefusal,
} from "@crossengin/operate-runtime";

import {
  AI_ASSIST_DEFAULT_MAX_REQUEST_DOLLARS,
  aiAssistRefusalOutput,
  type AiActionRecorder,
  type AiAssist,
} from "./ai-assist.js";
import { AI_DESIGN_REFUSALS } from "./ai-design-routes.js";
import type { DesignChangeSummary } from "./design-change-summary.js";

/**
 * The AI-written paragraph beside a design's plain-language summary (ADR-0494).
 *
 * The facts are deterministic and are served on every proposal read; this is the one optional
 * part, written by the model *from* those facts and only when a person presses the button for it.
 * The model is handed the sentences and nothing else — not the manifest, not the diff — so it can
 * restate and order what the summary says and cannot add a fact the summary does not carry. It is
 * returned beside the facts it was written from, labelled as AI-written, and never stored: a person
 * who wants it again asks again, and each ask is one recorded, budgeted call.
 *
 * A manifest carries no record values, so the classified-value rule (ADR-0492's
 * `mayReceiveClassifiedValues`) has nothing to withhold here: the facts name entities, fields,
 * roles and classes, and a field default is a literal the designer chose rather than tenant data.
 */

/** A route answers with the person who asked; a credential naming nobody gets this instead. */
export const PRINCIPAL_NAMES_NO_PERSON_DETAIL =
  "an AI summary is written on a signed-in person's behalf, and this credential names no person; sign in to ask for one";

export const DESIGN_NARRATIVE_MAX_OUTPUT_TOKENS = 400;
export const DESIGN_NARRATIVE_MAX_RESPONSE_CHARS = 2400;
/** The facts handed to the model are cut here, after the leading ones, and the cut is said. */
export const DESIGN_NARRATIVE_MAX_FACT_CHARS = 12_000;

export const DESIGN_NARRATIVE_SYSTEM_PROMPT = [
  "You write one short paragraph in plain English for a business owner deciding whether to accept a change to their business software.",
  "You are given a list of facts about the change. Use only those facts. Do not add, guess, soften or exaggerate anything, and do not give advice.",
  "Say first anything that takes something away, narrows who may do something, or weakens how data is protected.",
  "If the facts list parts they do not describe, say that some parts are not described.",
  "Write no headings, no lists and no markdown, and at most 120 words.",
].join(" ");

function bullets(facts: readonly { readonly sentence: string }[]): string[] {
  return facts.map((f) => `- ${f.sentence}`);
}

/**
 * The prompt's user message: the summary's sentences, grouped as the page groups them. Cut at
 * `DESIGN_NARRATIVE_MAX_FACT_CHARS` from the end, so a very large change keeps its leading facts
 * and the model is told how many were left out rather than handed a list that reads complete.
 */
export function designNarrativeFacts(summary: DesignChangeSummary): string {
  const sections: { title: string; lines: string[] }[] = [
    { title: "Facts that take something away or need care", lines: bullets(summary.leads) },
    { title: "Other changes", lines: bullets(summary.changes) },
    { title: "Changes these facts do not describe", lines: bullets(summary.notCovered) },
    { title: "About the proposal as a whole", lines: bullets(summary.risks) },
  ];
  const header = [
    `Overall: ${summary.impactSentence} ${summary.basis}`,
    `Summary line: ${summary.headline}`,
  ];
  const out: string[] = [...header];
  let used = header.join("\n").length;
  let omitted = 0;
  for (const section of sections) {
    if (section.lines.length === 0) continue;
    const title = `${section.title}:`;
    let titled = false;
    for (const line of section.lines) {
      if (used + line.length + title.length + 2 > DESIGN_NARRATIVE_MAX_FACT_CHARS) {
        omitted += 1;
        continue;
      }
      if (!titled) {
        out.push(title);
        used += title.length + 1;
        titled = true;
      }
      out.push(line);
      used += line.length + 1;
    }
  }
  if (omitted > 0)
    out.push(`(${String(omitted)} further facts are not listed here; say that there are more.)`);
  return out.join("\n");
}

/** The response's narrative: written by the model, never a fact, and labelled so on the wire. */
export interface DesignNarrative {
  readonly text: string;
  readonly aiWritten: true;
  readonly writtenFrom: "summary_facts";
  readonly providerLabel: string;
  readonly model: string;
}

export type NarrativeAudience = "reviewer" | "tenant";

export interface NarrativeProposal {
  readonly id: string;
  readonly tenantId: string;
  readonly manifest: Record<string, unknown>;
}

export interface DesignNarrativeContext {
  /** `null` when this deployment has no AI provider: every ask answers 503 `ai_unavailable`. */
  readonly assist: AiAssist | null;
  /** `null` when this deployment has no audit emitter: an unrecordable call is not made. */
  readonly record: AiActionRecorder | null;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /**
   * The summary the page shows, computed now for this proposal: the reviewer's carries the risk
   * report, the tenant's does not, so each paragraph is written from the facts its reader sees.
   */
  readonly summaryFor: (
    proposal: NarrativeProposal,
    audience: NarrativeAudience,
  ) => Promise<DesignChangeSummary>;
  /** The platform reviewer's route, over the review queue. Absent: not mounted. */
  readonly reviewer?: {
    readonly roles: ReadonlySet<string>;
    getById(id: string): Promise<NarrativeProposal | null>;
  };
  /** The tenant's own route, over its AI Studio proposals. Absent: not mounted. */
  readonly tenant?: {
    readonly roles: ReadonlySet<string>;
    getById(tenantId: string, id: string): Promise<NarrativeProposal | null>;
  };
}

/**
 * The refusals both narrative routes declare on the API description (ADR-0485, ADR-0559). The assist
 * guard's 402 (the month) and 502s are statuses no declaration carries yet; the handler answers them
 * all the same, at `AI_ASSIST_REFUSAL_STATUS`.
 */
export const DESIGN_NARRATIVE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  SHARED_AI_ROUTE_REFUSALS.principalNamesNoPerson,
  SHARED_AI_ROUTE_REFUSALS.requestCostCeiling,
  SHARED_AI_ROUTE_REFUSALS.aiUnavailable,
  {
    status: "503",
    code: "ai_audit_unavailable",
    sentence: "This deployment has no audit trail to record the call in, so the call is not made.",
  },
  SHARED_AI_ROUTE_REFUSALS.aiActionUnrecorded,
  SHARED_AI_ROUTE_REFUSALS.providerUnpriced,
];

/** The reviewer's route: a proposal of any tenant, so a missing one is a missing review. */
export const REVIEWER_NARRATIVE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  ...DESIGN_NARRATIVE_REFUSALS,
  {
    status: "404",
    code: "review_not_found",
    sentence: "No design review has that proposal id; `detail` echoes it.",
  },
];

/** The tenant's route: its own proposal, read within its tenant. */
export const TENANT_NARRATIVE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  ...DESIGN_NARRATIVE_REFUSALS,
  SHARED_ROUTE_REFUSALS.tenantRequired,
  AI_DESIGN_REFUSALS.proposalNotFound,
];

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function hasRole(
  ctx: DesignNarrativeContext,
  principal: ResolvedPrincipal | null,
  roles: ReadonlySet<string>,
): boolean {
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  return [primaryRole, ...(secondaryRoles ?? [])].some((r) => roles.has(r));
}

/** Writes the paragraph for one proposal on behalf of `personId`, recording the call before answering. */
async function narrate(
  ctx: DesignNarrativeContext,
  proposal: NarrativeProposal,
  personId: string,
  audience: NarrativeAudience,
): Promise<HandlerOutput> {
  const assist = ctx.assist;
  if (assist === null) {
    return json(503, { error: "ai_unavailable", detail: "no AI provider configured" });
  }
  const record = ctx.record;
  if (record === null) {
    return json(503, {
      error: "ai_audit_unavailable",
      detail: "this deployment has no audit trail to record an AI call in, so none is made",
    });
  }
  const summary = await ctx.summaryFor(proposal, audience);
  const result = await assist.complete({
    feature: "design_summary",
    tenantId: proposal.tenantId,
    system: DESIGN_NARRATIVE_SYSTEM_PROMPT,
    user: designNarrativeFacts(summary),
    maxOutputTokens: DESIGN_NARRATIVE_MAX_OUTPUT_TOKENS,
    maxResponseChars: DESIGN_NARRATIVE_MAX_RESPONSE_CHARS,
    jsonMode: false,
  });
  const text = result.ok ? result.text.trim() : "";
  try {
    await record({
      feature: "design_summary",
      tenantId: proposal.tenantId,
      principalId: personId,
      outcome: result.ok ? "answered" : result.refusal,
      providerLabel: assist.providerLabel,
      model: assist.model,
      usage: result.usage,
      entity: "ManifestProposal",
      entityId: proposal.id,
    });
  } catch {
    return json(503, {
      error: "ai_action_unrecorded",
      detail: "the AI call could not be recorded, so its answer is not served; try again",
    });
  }
  if (!result.ok) return aiAssistRefusalOutput(result);
  if (text === "") {
    return json(502, { error: "narrative_empty", detail: "the AI provider answered with no text" });
  }
  const narrative: DesignNarrative = {
    text,
    aiWritten: true,
    writtenFrom: "summary_facts",
    providerLabel: result.providerLabel,
    model: result.model,
  };
  return json(200, { narrative, changeSummary: summary });
}

/** 401 / 403 / the person's id. */
function admit(
  ctx: DesignNarrativeContext,
  principal: ResolvedPrincipal | null,
  roles: ReadonlySet<string>,
): HandlerOutput | string {
  if (principal === null) return json(401, { error: "authentication_required" });
  if (!hasRole(ctx, principal, roles))
    return json(403, { error: "forbidden", detail: "insufficient role" });
  const person = principalUserId(principal);
  if (person === null) {
    return json(403, {
      error: "principal_names_no_person",
      detail: PRINCIPAL_NAMES_NO_PERSON_DETAIL,
    });
  }
  return person;
}

function buildReviewerHandler(
  ctx: DesignNarrativeContext,
  reviewer: NonNullable<DesignNarrativeContext["reviewer"]>,
): Handler {
  return async ({ principal, params }) => {
    const admitted = admit(ctx, principal, reviewer.roles);
    if (typeof admitted !== "string") return admitted;
    const id = params["id"] ?? "";
    const proposal = await reviewer.getById(id);
    if (proposal === null) return json(404, { error: "review_not_found", detail: id });
    // The proposal's own tenant: its residency profile, its month and its audit scope are the ones
    // that apply, because the facts sent describe that tenant's design.
    return narrate(ctx, proposal, admitted, "reviewer");
  };
}

function buildTenantHandler(
  ctx: DesignNarrativeContext,
  tenant: NonNullable<DesignNarrativeContext["tenant"]>,
): Handler {
  return async ({ principal, params }) => {
    const admitted = admit(ctx, principal, tenant.roles);
    if (typeof admitted !== "string") return admitted;
    const tenantId = principal?.tenantId ?? null;
    if (tenantId === null) return json(400, { error: "tenant_required" });
    const id = params["id"] ?? "";
    const proposal = await tenant.getById(tenantId, id);
    if (proposal === null) return json(404, { error: "proposal_not_found", detail: id });
    return narrate(ctx, proposal, admitted, "tenant");
  };
}

/** The ceiling this feature's calls are held to, for the boot line. */
export function formatDesignNarrative(ctx: DesignNarrativeContext): string {
  const mounted = [
    ctx.reviewer !== undefined ? "reviewer" : null,
    ctx.tenant !== undefined ? "tenant" : null,
  ].filter((m): m is string => m !== null);
  const ceiling =
    ctx.assist?.ceilingFor("design_summary") ??
    AI_ASSIST_DEFAULT_MAX_REQUEST_DOLLARS.design_summary;
  const state =
    ctx.assist === null
      ? "no AI provider, so every ask answers 503 ai_unavailable"
      : ctx.record === null
        ? "no audit trail, so every ask answers 503 ai_audit_unavailable"
        : `on request, at most $${ceiling.toFixed(3)} a call`;
  return `[design-summary] plain-language design summaries on every proposal read; AI paragraph (${mounted.join(", ") || "no route"}): ${state}`;
}

export function buildDesignNarrativeRoutes(
  ctx: DesignNarrativeContext,
): readonly ExtraGatewayRoute[] {
  const routes: ExtraGatewayRoute[] = [];
  if (ctx.reviewer !== undefined) {
    routes.push({
      route: route("platform.designReviews.narrative", "POST", [
        "v1",
        "platform",
        "design-reviews",
        { param: "id" },
        "narrative",
      ]),
      handler: buildReviewerHandler(ctx, ctx.reviewer),
      refusals: REVIEWER_NARRATIVE_REFUSALS,
    });
  }
  if (ctx.tenant !== undefined) {
    routes.push({
      route: route("ai.manifests.narrative", "POST", [
        "v1",
        "ai",
        "manifests",
        { param: "id" },
        "narrative",
      ]),
      handler: buildTenantHandler(ctx, ctx.tenant),
      refusals: TENANT_NARRATIVE_REFUSALS,
    });
  }
  return routes;
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: null },
  );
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
