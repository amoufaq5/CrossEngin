import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import {
  aiProviderResidencyRefusal,
  type AiProviderResidencyRefusalInput,
  type Handler,
  type HandlerOutput,
  type PrincipalRoles,
} from "@crossengin/api-gateway-runtime";
import {
  SHARED_AI_ROUTE_REFUSALS,
  SHARED_ROUTE_REFUSALS,
  type ExtraGatewayRoute,
  type OpenApiRouteRefusal,
} from "@crossengin/operate-runtime";
import { z } from "zod";

import type { ActivationCheck } from "./activation-check.js";
import { formatDesignJobReport, type DesignJobReport } from "./tenant-jobs.js";
import {
  changeSummaryFragment,
  diffFragment,
  schemaFragment,
  type ChangeSummarizer,
  type ActiveManifestSourceLike,
  type DiffLineageLike,
  type ManifestDiffer,
  type ManifestProjector,
  type ReviewStatusLike,
} from "./design-review-routes.js";
import {
  parseRevisionBase,
  revisionFragmentFor,
  type DesignRevision,
  type RevisionFragment,
} from "./design-revision.js";
import {
  DESIGN_JOB_MAX_ATTEMPTS,
  type DesignJobStoreLike,
  type DesignRunnerInput,
} from "./design-runner.js";
import {
  MANIFEST_PROPOSAL_STATUSES,
  type ManifestProposalSource,
  type ManifestProposalStatus,
} from "./tenant-manifests.js";

/*
 * The manifest status and source domains are *imported* from `tenant-manifests.ts` rather than
 * declared here, and that asymmetry is deliberate: `AiManifestRecordLike` below is a structural
 * seam, because this module must not depend on the concrete store — but a value set is not a
 * structure. Spelling one twice is how a declaration ends up naming a constant no writer binds
 * (ADR-0354): `AI_MANIFEST_SOURCES` here and `MANIFEST_PROPOSAL_SOURCES` there were the same two
 * members in one app, and the catalog's `operate_tenant_manifests.source` CHECK answers to the one
 * `tenant-manifests.ts` writes.
 */

export interface AiManifestRecordLike {
  readonly id: string;
  readonly tenantId: string;
  readonly name: string;
  readonly description: string;
  readonly manifest: Record<string, unknown>;
  readonly manifestHash: string;
  readonly status: ManifestProposalStatus;
  readonly source: ManifestProposalSource;
  readonly providerLabel: string | null;
  readonly designedBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly activatedAt: string | null;
  /** The proposal this one revises (ADR-0493), or `null` for a design from a description. */
  readonly revisesId: string | null;
}

export interface AiManifestCreateInput {
  readonly name: string;
  readonly description: string;
  readonly manifest: Record<string, unknown>;
  readonly manifestHash: string;
  readonly source: ManifestProposalSource;
  readonly providerLabel?: string | null;
  /** The requesting principal, which the review route refuses as the approver (H-28). */
  readonly designedBy: string | null;
  /**
   * The proposal this one revises, or `null`. Required and nullable, like `designedBy`: an omitted
   * key would let a writer forget the one fact that tells a revision from a fresh design.
   */
  readonly revisesId: string | null;
}

export interface AiManifestListQuery {
  readonly status?: ManifestProposalStatus;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface AiManifestListPage {
  readonly data: readonly AiManifestRecordLike[];
  readonly nextCursor: string | null;
}

export interface AiManifestStore {
  create(tenantId: string, input: AiManifestCreateInput): Promise<AiManifestRecordLike>;
  list(tenantId: string, query?: AiManifestListQuery): Promise<AiManifestListPage>;
  getById(tenantId: string, id: string): Promise<AiManifestRecordLike | null>;
  setStatus(
    tenantId: string,
    id: string,
    status: ManifestProposalStatus,
  ): Promise<AiManifestRecordLike | null>;
  activate(tenantId: string, id: string): Promise<AiManifestRecordLike | null>;
}

export interface DesignResultLike {
  readonly ok: boolean;
  readonly manifest: Record<string, unknown> | null;
  readonly manifestHash: string | null;
  readonly issues: readonly string[];
  readonly attempts: number;
  readonly providerLabel: string | null;
  readonly usage: { inputTokens: number; outputTokens: number; cost: number } | null;
  /** Why the run ended without a manifest, when it did (`DesignFailureKind`). */
  readonly failure?: string | null;
}

export type ManifestDesignerLike = (input: {
  tenantId: string;
  description: string;
  name?: string;
  revision?: DesignRevision;
}) => Promise<DesignResultLike>;

/**
 * Whether this deployment's AI provider may process a tenant's business description, by the
 * tenant's residency profile. A refusal names its decision and the routes build the answer through
 * `aiProviderResidencyRefusal`, so the status, the problem type and the code have one spelling
 * (ADR-0462) rather than one per producer of an admission.
 */
export type AiProviderAdmission =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly refusal: AiProviderResidencyRefusalInput };

/**
 * The refusal on the wire: an RFC 9457 problem, the minority shape among these routes' refusals and
 * deliberately so — it is a residency answer, and every residency answer is in the registry. The
 * `content-type` header survives because the dispatcher fills it only when absent; the length is
 * the dispatcher's to compute from the body it serializes, as in `residency-gate.ts`.
 */
function providerResidencyRefusal(input: AiProviderResidencyRefusalInput): HandlerOutput {
  const env = aiProviderResidencyRefusal(input);
  const { "content-length": _length, ...headers } = env.response.headers;
  return { kind: "json", status: env.body.status, headers, body: env.body };
}

export interface AiDesignContext {
  readonly store: AiManifestStore;
  /** null ⇒ no AI provider configured — design requests get 503. */
  readonly designer: ManifestDesignerLike | null;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Roles permitted to use the AI Architect. Fail-closed: empty ⇒ nobody. */
  readonly allowedRoles: ReadonlySet<string>;
  readonly onActivated?: (tenantId: string) => void;
  /**
   * The per-tenant month, read before a design is accepted so an exhausted tenant is told at once
   * rather than after a job is queued. It is a courtesy and not the fence: the designer reserves
   * each attempt against the month itself (`DesignerBudget.reserve`), and that is what holds under
   * concurrency. The routes therefore no longer record spend — the designer has charged it.
   */
  readonly budget?: {
    check(tenantId: string): Promise<BudgetCheckLike>;
  };
  /**
   * Whether the proposal can be served, asked before an activation is written (ADR-0470).
   *
   * **Required**, so a deployment cannot wire the activate route and forget it: an optional check
   * defaulting to *admit* would be the pre-ADR-0470 behaviour kept as the default, where an
   * unservable manifest is activated with a 200 and its tenant gets a 503 on every request after.
   */
  readonly activationCheck: ActivationCheck;
  /**
   * What a proposal does to its company's jobs once active (ADR-0548): which of the jobs it declares
   * run on its own schedule and retry policy, and which will not run and why. Returned on the proposal
   * detail and on the activation's 200, so the person activating a design is told before and after.
   *
   * **Required, and `null` is the claim** that this deployment runs no job for a design to redeclare —
   * an optional report would let a deployment wire the routes and say nothing about a design whose
   * invented job never runs, which is the silence this exists to end. It reports and never refuses:
   * whether a job runs is a property of this binary's handlers, not of the manifest (ADR-0348's split),
   * and refusing would take the rest of the design from the company over a declaration that changes
   * nothing (ADR-0338's rule read the other way: the design's other content works).
   */
  readonly designJobs:
    | ((tenantId: string, manifest: Record<string, unknown>) => Promise<DesignJobReport | null>)
    | null;
  /** The tenant's residency profile against this deployment's AI provider; absent admits all. */
  readonly providerAdmission?: (tenantId: string) => Promise<AiProviderAdmission>;
  readonly summarize: (manifest: Record<string, unknown>) => unknown;
  /** Optional: when wired, proposal detail responses carry a rendered schema view. */
  readonly projectSchema?: ManifestProjector;
  /** Optional: with `activeManifests`, detail responses also carry what activation would change. */
  readonly diffManifests?: ManifestDiffer;
  readonly activeManifests?: ActiveManifestSourceLike;
  /** Optional: with the two above, the diff compares what the tenant is served, lineage composed. */
  readonly diffLineage?: DiffLineageLike;
  /** Optional: with the differ wired, detail responses also say the diff in plain language (ADR-0494). */
  readonly summarizeChanges?: ChangeSummarizer;
  /** Async design mode. Both must be wired or the job routes self-503. */
  readonly jobs?: DesignJobStoreLike;
  readonly startJob?: (tenantId: string, jobId: string, input: DesignRunnerInput) => void;
  /** When set, activation requires platform approval: resolves the proposal's review status. */
  readonly reviewGate?: {
    reviewStatusFor(tenantId: string, id: string): Promise<ReviewStatusLike | null>;
  };
}

/**
 * Structural mirror of `BudgetCheck` in `ai-design-budget.ts`. Discriminated, because "the month is
 * spent" and "the ledger could not be read" have different answers: the first is a 402 the tenant
 * can only wait out, the second a 503 that is over when the database is back (ADR-0470).
 */
export type BudgetCheckLike =
  | { readonly allowed: true; readonly spentUsd: number; readonly limitUsd: number }
  | {
      readonly allowed: false;
      readonly reason: "month_exceeded";
      readonly spentUsd: number;
      readonly limitUsd: number;
    }
  | { readonly allowed: false; readonly reason: "unavailable"; readonly limitUsd: number };

/** How long a client is told to wait before retrying a design the ledger could not admit. */
export const BUDGET_UNAVAILABLE_RETRY_AFTER_SECONDS = 30;

/** How long a client is told to wait after an activation check that established nothing. */
export const ACTIVATION_CHECK_RETRY_AFTER_SECONDS = 5;

export const DesignRequestSchema = z.object({
  description: z.string().min(1).max(4000),
  name: z.string().min(1).max(200).optional(),
});
export type DesignRequest = z.infer<typeof DesignRequestSchema>;

export const DEFAULT_PROPOSAL_NAME = "Untitled system";

/**
 * A revision request (ADR-0493). `allowRemovals` defaults to false at this boundary, which is the
 * refusing direction: a revision the person did not say removes anything is held to removing
 * nothing, and a model that drops an entity anyway is corrected and, failing that, refused.
 */
export const RevisionRequestSchema = z
  .object({
    instruction: z.string().trim().min(1).max(4000),
    name: z.string().min(1).max(200).optional(),
    allowRemovals: z.boolean().default(false),
  })
  .strict();
export type RevisionRequest = z.infer<typeof RevisionRequestSchema>;

/**
 * The revision fragment for a proposal in this tenant: the base is read through the tenant's own
 * store, so an id naming another tenant's proposal reads as gone (ADR-0493).
 */
export async function revisionFragment(
  store: Pick<AiManifestStore, "getById">,
  tenantId: string,
  proposal: AiManifestRecordLike,
): Promise<{ readonly revision?: RevisionFragment }> {
  if (proposal.revisesId === null) return {};
  const base = await store.getById(tenantId, proposal.revisesId);
  return { revision: revisionFragmentFor(proposal.revisesId, base, proposal.manifest) };
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function hasRole(ctx: AiDesignContext, principal: ResolvedPrincipal | null): boolean {
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  return [primaryRole, ...(secondaryRoles ?? [])].some((r) => ctx.allowedRoles.has(r));
}

/** 401 when unauthenticated, 403 when the caller lacks an allowed role, else null (allowed). */
function guard(ctx: AiDesignContext, principal: ResolvedPrincipal | null): HandlerOutput | null {
  if (principal === null) return json(401, { error: "authentication_required" });
  if (!hasRole(ctx, principal)) {
    return json(403, { error: "forbidden", detail: "insufficient role" });
  }
  return null;
}

function tenantOf(principal: ResolvedPrincipal | null): string | null {
  return principal?.tenantId ?? null;
}

/**
 * Who asked for a design, as the review route will compare it against the approver. The principal
 * id and not `principalUserId`: a bare api-key's shared placeholder names nobody, and recording
 * `null` for it would make its design approvable by the same key, while recording the placeholder
 * makes it unapprovable by any key resolving to that placeholder — the conservative reading of an
 * identity that cannot tell two people apart.
 */
function designerOf(principal: ResolvedPrincipal | null): string | null {
  const id = principal?.principalId;
  return id === undefined || id.length === 0 ? null : id;
}

function firstQueryValue(value: string | readonly string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : (value as string);
}

function readListQuery(input: Parameters<Handler>[0]): AiManifestListQuery {
  const query =
    (input.request as { query?: Record<string, string | string[]> } | undefined)?.query ?? {};
  const statusRaw = firstQueryValue(query["status"]);
  const status =
    statusRaw !== undefined && (MANIFEST_PROPOSAL_STATUSES as readonly string[]).includes(statusRaw)
      ? (statusRaw as ManifestProposalStatus)
      : undefined;
  const limitRaw = firstQueryValue(query["limit"]);
  const limit = limitRaw === undefined ? undefined : Number.parseInt(limitRaw, 10);
  const cursor = firstQueryValue(query["cursor"]);
  return { status, limit, cursor };
}

/**
 * The two gates before a design is accepted: the tenant's residency profile against the provider,
 * then the month. Residency first, because a tenant whose data may not go to this provider is
 * refused whatever its budget says, and telling it about money first would name the wrong remedy.
 */
async function admitDesign(ctx: AiDesignContext, tenant: string): Promise<HandlerOutput | null> {
  if (ctx.providerAdmission !== undefined) {
    const admission = await ctx.providerAdmission(tenant);
    if (!admission.allowed) return providerResidencyRefusal(admission.refusal);
  }
  // Spend gate before the LLM call: an unbounded design loop is the one way a tenant admin
  // can run up real money on this endpoint. Fail-closed (a ledger read error denies) — and denies
  // as what it is: a 503 with a retry, not a 402 telling the tenant its month is spent when nobody
  // could read the month (ADR-0470).
  if (ctx.budget !== undefined) {
    const budget = await ctx.budget.check(tenant);
    if (!budget.allowed && budget.reason === "unavailable") {
      return {
        kind: "json",
        status: 503,
        headers: { "retry-after": BUDGET_UNAVAILABLE_RETRY_AFTER_SECONDS.toString() },
        body: {
          error: "ai_budget_unavailable",
          detail:
            "the AI design budget ledger could not be read, so no design was started; try again shortly",
        },
      };
    }
    if (!budget.allowed) {
      return json(402, {
        error: "ai_budget_exceeded",
        detail: `monthly AI design budget of $${budget.limitUsd.toString()} is exhausted`,
        spentUsd: budget.spentUsd,
        limitUsd: budget.limitUsd,
      });
    }
  }
  return null;
}

function buildDesignHandler(ctx: AiDesignContext): Handler {
  return async ({ principal, parsedBody }) => {
    const denial = guard(ctx, principal);
    if (denial !== null) return denial;
    const tenant = tenantOf(principal);
    if (tenant === null) return json(400, { error: "tenant_required" });
    if (ctx.designer === null) {
      return json(503, { error: "ai_unavailable", detail: "no AI provider configured" });
    }
    const parsed = DesignRequestSchema.safeParse(parsedBody ?? {});
    if (!parsed.success)
      return json(400, { error: "invalid_request", detail: parsed.error.issues });
    const admitted = await admitDesign(ctx, tenant);
    if (admitted !== null) return admitted;
    const result = await ctx.designer({ tenantId: tenant, ...parsed.data });
    if (result.failure === "monthly_budget_exhausted") {
      return json(402, {
        error: "ai_budget_exceeded",
        detail: result.issues[0] ?? "the monthly AI design budget cannot absorb this design",
        attempts: result.attempts,
      });
    }
    if (!result.ok || result.manifest === null || result.manifestHash === null) {
      return json(422, {
        error: "design_failed",
        issues: result.issues,
        attempts: result.attempts,
      });
    }
    const proposal = await ctx.store.create(tenant, {
      name: parsed.data.name ?? DEFAULT_PROPOSAL_NAME,
      description: parsed.data.description,
      manifest: result.manifest,
      manifestHash: result.manifestHash,
      source: "ai",
      providerLabel: result.providerLabel,
      designedBy: designerOf(principal),
      revisesId: null,
    });
    return json(201, { proposal, summary: ctx.summarize(proposal.manifest) });
  };
}

function buildDesignJobCreateHandler(ctx: AiDesignContext): Handler {
  return async ({ principal, parsedBody }) => {
    const denial = guard(ctx, principal);
    if (denial !== null) return denial;
    const tenant = tenantOf(principal);
    if (tenant === null) return json(400, { error: "tenant_required" });
    if (ctx.designer === null) {
      return json(503, { error: "ai_unavailable", detail: "no AI provider configured" });
    }
    const { jobs, startJob } = ctx;
    if (jobs === undefined || startJob === undefined) {
      return json(503, { error: "async_unavailable", detail: "no design job store configured" });
    }
    const parsed = DesignRequestSchema.safeParse(parsedBody ?? {});
    if (!parsed.success)
      return json(400, { error: "invalid_request", detail: parsed.error.issues });
    // Same gates as the synchronous route: enqueueing must not be a way around either.
    const admitted = await admitDesign(ctx, tenant);
    if (admitted !== null) return admitted;
    const name = parsed.data.name ?? DEFAULT_PROPOSAL_NAME;
    const job = await jobs.create(tenant, {
      name,
      description: parsed.data.description,
      maxAttempts: DESIGN_JOB_MAX_ATTEMPTS,
    });
    startJob(tenant, job.id, {
      description: parsed.data.description,
      name,
      designedBy: designerOf(principal),
      revision: null,
    });
    return json(202, { job });
  };
}

/**
 * `POST /v1/ai/manifests/{id}/revise` (ADR-0493): a design whose input is an existing proposal and an
 * instruction. It is a design and not an assist call — the same designer loop, the same gates, the
 * same job — and its result is a NEW draft proposal: the base is read and never written, so revising
 * the active manifest leaves the tenant served exactly what it was until the new draft goes through
 * review and activation like any other.
 */
function buildReviseHandler(ctx: AiDesignContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const denial = guard(ctx, principal);
    if (denial !== null) return denial;
    const tenant = tenantOf(principal);
    if (tenant === null) return json(400, { error: "tenant_required" });
    if (ctx.designer === null) {
      return json(503, { error: "ai_unavailable", detail: "no AI provider configured" });
    }
    const { jobs, startJob } = ctx;
    if (jobs === undefined || startJob === undefined) {
      return json(503, { error: "async_unavailable", detail: "no design job store configured" });
    }
    const parsed = RevisionRequestSchema.safeParse(parsedBody ?? {});
    if (!parsed.success)
      return json(400, { error: "invalid_request", detail: parsed.error.issues });
    const id = params["id"] ?? "";
    const base = await ctx.store.getById(tenant, id);
    if (base === null) return json(404, { error: "proposal_not_found", detail: id });
    if (base.status === "archived") {
      return json(409, {
        error: "revision_base_archived",
        detail:
          "an archived proposal is not revised; activate it, or revise a draft or the active proposal",
      });
    }
    // Before the gates and the job: a base the kernel no longer reads cannot be shown to the model,
    // and saying so costs the tenant nothing.
    if (parseRevisionBase(base.manifest) === null) {
      return json(422, {
        error: "revision_base_unreadable",
        detail: "that proposal no longer parses as a manifest, so it cannot be revised",
      });
    }
    const admitted = await admitDesign(ctx, tenant);
    if (admitted !== null) return admitted;
    const name = parsed.data.name ?? base.name;
    const job = await jobs.create(tenant, {
      name,
      description: parsed.data.instruction,
      maxAttempts: DESIGN_JOB_MAX_ATTEMPTS,
    });
    startJob(tenant, job.id, {
      description: parsed.data.instruction,
      name,
      designedBy: designerOf(principal),
      revision: {
        revisesId: base.id,
        previous: base.manifest,
        allowRemovals: parsed.data.allowRemovals,
      },
    });
    return json(202, { job, revisesId: base.id });
  };
}

/**
 * The refusals these routes answer themselves, each spelled once so every route answering one code
 * declares one body (ADR-0485's rule, ADR-0559's coverage). The residency refusal is the registry's
 * own problem and the 402 `ai_budget_exceeded` a status a route may not declare yet; both are named
 * in ADR-0559 as left.
 */
export const AI_DESIGN_REFUSALS = {
  proposalNotFound: {
    status: "404",
    code: "proposal_not_found",
    sentence: "No proposal of this tenant has that id; `detail` echoes it.",
  },
  jobNotFound: {
    status: "404",
    code: "job_not_found",
    sentence: "No design job of this tenant has that id; `detail` echoes it.",
  },
  illegalTransition: {
    status: "409",
    code: "illegal_transition",
    sentence:
      "The proposal is already in the status this asks for; `detail` names the move. Nothing changed.",
  },
  asyncUnavailable: {
    status: "503",
    code: "async_unavailable",
    sentence: "No design job store is configured, so a design job cannot be queued or read.",
  },
  budgetUnavailable: {
    status: "503",
    code: "ai_budget_unavailable",
    sentence:
      "The tenant's AI budget ledger could not be read, so no design was started. Retryable.",
  },
} as const satisfies Readonly<Record<string, OpenApiRouteRefusal>>;

/** `POST /v1/ai/design`: the synchronous designer. */
export const DESIGN_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  SHARED_ROUTE_REFUSALS.tenantRequired,
  SHARED_ROUTE_REFUSALS.invalidRequest,
  {
    status: "422",
    code: "design_failed",
    sentence:
      "The model did not produce a manifest that validates within its attempts; `issues` lists why and " +
      "`attempts` how many were made. Nothing was stored.",
    properties: { issues: { type: "array", items: {} }, attempts: { type: "integer" } },
    withoutDetail: true,
  },
  SHARED_AI_ROUTE_REFUSALS.aiUnavailable,
  AI_DESIGN_REFUSALS.budgetUnavailable,
];

/** `POST /v1/ai/design/jobs`: the same design, queued. */
export const DESIGN_JOB_CREATE_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  SHARED_ROUTE_REFUSALS.tenantRequired,
  SHARED_ROUTE_REFUSALS.invalidRequest,
  SHARED_AI_ROUTE_REFUSALS.aiUnavailable,
  AI_DESIGN_REFUSALS.asyncUnavailable,
  AI_DESIGN_REFUSALS.budgetUnavailable,
];

/** `GET /v1/ai/design/jobs/{id}`. */
export const DESIGN_JOB_GET_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  SHARED_ROUTE_REFUSALS.tenantRequired,
  AI_DESIGN_REFUSALS.jobNotFound,
  AI_DESIGN_REFUSALS.asyncUnavailable,
];

/** `GET /v1/ai/manifests`. Its 500 `manifest_page_unreadable` is a status no declaration carries. */
export const MANIFEST_LIST_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  SHARED_ROUTE_REFUSALS.tenantRequired,
];

/** `GET /v1/ai/manifests/{id}`. */
export const MANIFEST_GET_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  SHARED_ROUTE_REFUSALS.tenantRequired,
  AI_DESIGN_REFUSALS.proposalNotFound,
];

/** `POST /v1/ai/manifests/{id}/activate` (ADR-0470). */
export const MANIFEST_ACTIVATE_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  SHARED_ROUTE_REFUSALS.tenantRequired,
  {
    status: "403",
    code: "review_required",
    sentence:
      "This deployment requires a platform reviewer's approval before activation and the proposal does not " +
      "have it; `reviewStatus` says where its review stands.",
    properties: { reviewStatus: { type: "string" } },
  },
  AI_DESIGN_REFUSALS.proposalNotFound,
  AI_DESIGN_REFUSALS.illegalTransition,
  {
    status: "422",
    code: "activation_unservable",
    sentence:
      "This deployment could not serve the proposal's manifest, so nothing was activated and the tenant goes " +
      "on being served what it was; `kind` names why and `issues` lists the manifest's problems.",
    properties: { kind: { type: "string" }, issues: { type: "array", items: {} } },
  },
  {
    status: "503",
    code: "activation_check_unavailable",
    sentence:
      "Whether this deployment can serve the manifest could not be established; nothing was activated. Retryable.",
    properties: { kind: { type: "string" } },
  },
];

/** `POST /v1/ai/manifests/{id}/archive`. */
export const MANIFEST_ARCHIVE_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  SHARED_ROUTE_REFUSALS.tenantRequired,
  AI_DESIGN_REFUSALS.proposalNotFound,
  AI_DESIGN_REFUSALS.illegalTransition,
];

/** `POST /v1/ai/manifests/{id}/revise` (ADR-0493). */
export const REVISE_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  SHARED_ROUTE_REFUSALS.tenantRequired,
  SHARED_ROUTE_REFUSALS.invalidRequest,
  AI_DESIGN_REFUSALS.proposalNotFound,
  {
    status: "409",
    code: "revision_base_archived",
    sentence:
      "The proposal named as the base is archived, and an archived proposal is not revised.",
  },
  {
    status: "422",
    code: "revision_base_unreadable",
    sentence:
      "The proposal named as the base no longer parses as a manifest, so it cannot be shown to the model.",
  },
  SHARED_AI_ROUTE_REFUSALS.aiUnavailable,
  AI_DESIGN_REFUSALS.asyncUnavailable,
  AI_DESIGN_REFUSALS.budgetUnavailable,
];

function buildDesignJobGetHandler(ctx: AiDesignContext): Handler {
  return async ({ principal, params }) => {
    const denial = guard(ctx, principal);
    if (denial !== null) return denial;
    const tenant = tenantOf(principal);
    if (tenant === null) return json(400, { error: "tenant_required" });
    const { jobs } = ctx;
    if (jobs === undefined) {
      return json(503, { error: "async_unavailable", detail: "no design job store configured" });
    }
    const id = params["id"] ?? "";
    const job = await jobs.getById(tenant, id);
    if (job === null) return json(404, { error: "job_not_found", detail: id });
    if (job.status !== "succeeded" || job.proposalId === null) return json(200, { job });
    // Hand the wizard the finished proposal in the same poll it learns the job is done.
    const proposal = await ctx.store.getById(tenant, job.proposalId);
    const diff =
      proposal === null
        ? {}
        : await diffFragment(
            ctx.diffManifests,
            ctx.activeManifests,
            tenant,
            proposal.manifest,
            ctx.diffLineage,
          );
    return json(200, {
      job,
      proposal,
      summary: proposal === null ? null : ctx.summarize(proposal.manifest),
      ...(proposal === null ? {} : schemaFragment(ctx.projectSchema, proposal.manifest)),
      ...diff,
      ...(proposal === null ? {} : await revisionFragment(ctx.store, tenant, proposal)),
      ...(proposal === null
        ? {}
        : changeSummaryFragment(ctx.summarizeChanges, diff, proposal.manifest)),
    });
  };
}

function buildListHandler(ctx: AiDesignContext): Handler {
  return async (input) => {
    const denial = guard(ctx, input.principal);
    if (denial !== null) return denial;
    const tenant = tenantOf(input.principal);
    if (tenant === null) return json(400, { error: "tenant_required" });
    let page: AiManifestListPage;
    try {
      page = await ctx.store.list(tenant, readListQuery(input));
    } catch {
      // This handler had no catch at all, so a stored manifest row the contract no longer accepts
      // escaped as an unclassified 500 — and it is the one of these list routes that is live on a
      // flag the shipped compose passes (`--ai-design`). The declared consequence is that the design
      // list is unreadable for that tenant. Named, with no detail: a manifest row quotes a tenant's
      // own design.
      return json(500, { error: "manifest_page_unreadable" });
    }
    return json(200, { data: page.data, page: { nextCursor: page.nextCursor } });
  };
}

function buildGetHandler(ctx: AiDesignContext): Handler {
  return async ({ principal, params }) => {
    const denial = guard(ctx, principal);
    if (denial !== null) return denial;
    const tenant = tenantOf(principal);
    if (tenant === null) return json(400, { error: "tenant_required" });
    const id = params["id"] ?? "";
    const proposal = await ctx.store.getById(tenant, id);
    if (proposal === null) return json(404, { error: "proposal_not_found", detail: id });
    const diff = await diffFragment(
      ctx.diffManifests,
      ctx.activeManifests,
      tenant,
      proposal.manifest,
      ctx.diffLineage,
    );
    return json(200, {
      proposal,
      summary: ctx.summarize(proposal.manifest),
      ...schemaFragment(ctx.projectSchema, proposal.manifest),
      ...diff,
      ...(await revisionFragment(ctx.store, tenant, proposal)),
      ...changeSummaryFragment(ctx.summarizeChanges, diff, proposal.manifest),
      ...(await jobsFragment(ctx, tenant, proposal.manifest)),
    });
  };
}

/**
 * The proposal's job report as a response fragment (ADR-0548): absent when nothing reports it, and
 * absent when the report could not be made — a design that does not resolve says so through the
 * activation check, and a report failure must not cost the proposal's detail page.
 */
async function jobsFragment(
  ctx: AiDesignContext,
  tenant: string,
  manifest: Record<string, unknown>,
): Promise<{ jobs?: DesignJobReport & { readonly lines: readonly string[] } }> {
  if (ctx.designJobs === null) return {};
  try {
    const report = await ctx.designJobs(tenant, manifest);
    return report === null ? {} : { jobs: { ...report, lines: formatDesignJobReport(report) } };
  } catch {
    return {};
  }
}

function buildActivateHandler(ctx: AiDesignContext): Handler {
  return async ({ principal, params }) => {
    const denial = guard(ctx, principal);
    if (denial !== null) return denial;
    const tenant = tenantOf(principal);
    if (tenant === null) return json(400, { error: "tenant_required" });
    const id = params["id"] ?? "";
    const current = await ctx.store.getById(tenant, id);
    if (current === null) return json(404, { error: "proposal_not_found", detail: id });
    if (current.status === "active") {
      return json(409, { error: "illegal_transition", detail: `${current.status} -> active` });
    }
    // A configured gate admits only an explicit `approved`. `not_required` is denied too:
    // turning review on must not leave proposals minted beforehand as a back door.
    if (ctx.reviewGate !== undefined) {
      const reviewStatus = await ctx.reviewGate.reviewStatusFor(tenant, id);
      if (reviewStatus !== "approved") {
        return json(403, {
          error: "review_required",
          detail: "this proposal must be approved by a platform reviewer before activation",
          reviewStatus,
        });
      }
    }
    // After the review gate, so an unreviewed proposal is told it needs review rather than what is
    // wrong with it; before `activate`, so a refusal writes nothing and the tenant goes on being
    // served what it was served (ADR-0470). 422 and not 503: the request was understood and the
    // manifest is what is wrong, so retrying it unchanged cannot succeed.
    //
    // Except for `unknown`, which says the reverse: nothing about the manifest was established —
    // the check threw something the cache could not classify — so the honest answer is the one the
    // gateway gives the same condition, a 503 a client may retry (`GATEWAY_BUILD_REFUSALS` marks
    // `unknown` non-permanent). A 422 there would tell a tenant admin their manifest is wrong while
    // its sentence tells them to try again.
    const refusal = await ctx.activationCheck(tenant, current.manifest);
    if (refusal !== null && refusal.kind === "unknown") {
      return {
        kind: "json",
        status: 503,
        headers: { "retry-after": ACTIVATION_CHECK_RETRY_AFTER_SECONDS.toString() },
        body: {
          error: "activation_check_unavailable",
          kind: refusal.kind,
          detail: refusal.sentence,
        },
      };
    }
    if (refusal !== null) {
      return json(422, {
        error: "activation_unservable",
        kind: refusal.kind,
        detail: refusal.sentence,
        issues: refusal.issues,
      });
    }
    const proposal = await ctx.store.activate(tenant, id);
    if (proposal === null) return json(404, { error: "proposal_not_found", detail: id });
    ctx.onActivated?.(tenant);
    return json(200, { proposal, ...(await jobsFragment(ctx, tenant, proposal.manifest)) });
  };
}

function buildArchiveHandler(ctx: AiDesignContext): Handler {
  return async ({ principal, params }) => {
    const denial = guard(ctx, principal);
    if (denial !== null) return denial;
    const tenant = tenantOf(principal);
    if (tenant === null) return json(400, { error: "tenant_required" });
    const id = params["id"] ?? "";
    const current = await ctx.store.getById(tenant, id);
    if (current === null) return json(404, { error: "proposal_not_found", detail: id });
    if (current.status === "archived") {
      return json(409, { error: "illegal_transition", detail: `${current.status} -> archived` });
    }
    const proposal = await ctx.store.setStatus(tenant, id, "archived");
    if (proposal === null) return json(404, { error: "proposal_not_found", detail: id });
    return json(200, { proposal });
  };
}

/**
 * The in-product AI Architect routes to inject via the gateway's `extraRoutes` hook.
 * The table is fixed at eight routes whether or not async mode is wired — the job
 * handlers and the revise route self-503 — so the route table never varies with deployment config.
 */
export function buildAiDesignRoutes(ctx: AiDesignContext): readonly ExtraGatewayRoute[] {
  const v = (
    op: string,
    method: RouteDefinition["method"],
    segs: ReadonlyArray<string | { param: string }>,
    handler: Handler,
    refusals: readonly OpenApiRouteRefusal[],
  ): ExtraGatewayRoute => ({ route: route(op, method, segs), handler, refusals });
  return [
    v("ai.design", "POST", ["v1", "ai", "design"], buildDesignHandler(ctx), DESIGN_ROUTE_REFUSALS),
    v(
      "ai.design.jobs.create",
      "POST",
      ["v1", "ai", "design", "jobs"],
      buildDesignJobCreateHandler(ctx),
      DESIGN_JOB_CREATE_ROUTE_REFUSALS,
    ),
    v(
      "ai.design.jobs.get",
      "GET",
      ["v1", "ai", "design", "jobs", { param: "id" }],
      buildDesignJobGetHandler(ctx),
      DESIGN_JOB_GET_ROUTE_REFUSALS,
    ),
    v(
      "ai.manifests.list",
      "GET",
      ["v1", "ai", "manifests"],
      buildListHandler(ctx),
      MANIFEST_LIST_ROUTE_REFUSALS,
    ),
    v(
      "ai.manifests.get",
      "GET",
      ["v1", "ai", "manifests", { param: "id" }],
      buildGetHandler(ctx),
      MANIFEST_GET_ROUTE_REFUSALS,
    ),
    v(
      "ai.manifests.activate",
      "POST",
      ["v1", "ai", "manifests", { param: "id" }, "activate"],
      buildActivateHandler(ctx),
      MANIFEST_ACTIVATE_ROUTE_REFUSALS,
    ),
    v(
      "ai.manifests.archive",
      "POST",
      ["v1", "ai", "manifests", { param: "id" }, "archive"],
      buildArchiveHandler(ctx),
      MANIFEST_ARCHIVE_ROUTE_REFUSALS,
    ),
    {
      route: route("ai.manifests.revise", "POST", [
        "v1",
        "ai",
        "manifests",
        { param: "id" },
        "revise",
      ]),
      handler: buildReviseHandler(ctx),
      refusals: REVISE_ROUTE_REFUSALS,
    },
  ];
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
