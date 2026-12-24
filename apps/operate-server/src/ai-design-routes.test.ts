import { ProblemDetailsResponseSchema, type ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_PROPOSAL_NAME,
  buildAiDesignRoutes,
  type AiDesignContext,
  type AiProviderAdmission,
  type AiManifestCreateInput,
  type AiManifestListPage,
  type AiManifestListQuery,
  type AiManifestRecordLike,
  type AiManifestStore,
  type BudgetCheckLike,
  type DesignResultLike,
  type ManifestDesignerLike,
} from "./ai-design-routes.js";
import type { ActivationCheck, ActivationRefusal } from "./activation-check.js";
import { DESIGN_EXAMPLE_MANIFEST } from "./ai-design.js";
import type { DesignRunnerInput } from "./design-runner.js";
import type { ManifestProposalStatus } from "./tenant-manifests.js";
import type { DesignJobReport } from "./tenant-jobs.js";
import type {
  ActiveManifestSourceLike,
  ManifestDiffViewLike,
  ManifestDiffer,
  ManifestProjector,
  ManifestViewLike,
  ReviewStatusLike,
} from "./design-review-routes.js";
import {
  DESIGN_JOB_MAX_ATTEMPTS,
  type DesignJobCreateInput,
  type DesignJobProgressInputLike,
  type DesignJobRecordLike,
  type DesignJobStoreLike,
} from "./design-runner.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "00000000-0000-4000-8000-000000000002";
const USER = "00000000-0000-4000-8000-0000000000aa";

class FakeStore implements AiManifestStore {
  readonly records = new Map<string, AiManifestRecordLike>();
  readonly createCalls: Array<{ tenantId: string; input: AiManifestCreateInput }> = [];
  private seq = 0;

  async create(tenantId: string, input: AiManifestCreateInput): Promise<AiManifestRecordLike> {
    this.createCalls.push({ tenantId, input });
    this.seq += 1;
    const at = new Date(Date.UTC(2026, 5, 1) + this.seq * 1000).toISOString();
    const record: AiManifestRecordLike = {
      id: `aim_${String(this.seq).padStart(4, "0")}`,
      tenantId,
      name: input.name,
      description: input.description,
      manifest: input.manifest,
      manifestHash: input.manifestHash,
      status: "draft",
      source: input.source,
      providerLabel: input.providerLabel ?? null,
      designedBy: input.designedBy,
      createdAt: at,
      updatedAt: at,
      activatedAt: null,
      revisesId: input.revisesId,
    };
    this.records.set(record.id, record);
    return record;
  }

  async list(
    tenantId: string,
    query: AiManifestListQuery = {},
  ): Promise<{ data: readonly AiManifestRecordLike[]; nextCursor: string | null }> {
    let visible = [...this.records.values()].filter((r) => r.tenantId === tenantId);
    if (query.status !== undefined) visible = visible.filter((r) => r.status === query.status);
    visible.sort((a, b) => a.id.localeCompare(b.id));
    const limit = query.limit ?? 50;
    const offset = query.cursor === undefined ? 0 : Number.parseInt(query.cursor, 10);
    const page = visible.slice(offset, offset + limit);
    const nextCursor = offset + limit < visible.length ? String(offset + limit) : null;
    return { data: page, nextCursor };
  }

  async getById(tenantId: string, id: string): Promise<AiManifestRecordLike | null> {
    const record = this.records.get(id);
    if (record === undefined || record.tenantId !== tenantId) return null;
    return record;
  }

  async setStatus(
    tenantId: string,
    id: string,
    status: ManifestProposalStatus,
  ): Promise<AiManifestRecordLike | null> {
    const record = await this.getById(tenantId, id);
    if (record === null) return null;
    const next: AiManifestRecordLike = { ...record, status, updatedAt: new Date().toISOString() };
    this.records.set(id, next);
    return next;
  }

  async activate(tenantId: string, id: string): Promise<AiManifestRecordLike | null> {
    const record = await this.getById(tenantId, id);
    if (record === null) return null;
    const now = new Date().toISOString();
    const next: AiManifestRecordLike = {
      ...record,
      status: "active",
      activatedAt: now,
      updatedAt: now,
    };
    this.records.set(id, next);
    return next;
  }
}

class FakeJobStore implements DesignJobStoreLike {
  readonly records = new Map<string, DesignJobRecordLike>();
  readonly createCalls: Array<{ tenantId: string; input: DesignJobCreateInput }> = [];
  private seq = 0;

  async create(tenantId: string, input: DesignJobCreateInput): Promise<DesignJobRecordLike> {
    this.createCalls.push({ tenantId, input });
    this.seq += 1;
    const at = new Date(Date.UTC(2026, 5, 1) + this.seq * 1000).toISOString();
    const record: DesignJobRecordLike = {
      id: `adj_${String(this.seq).padStart(4, "0")}`,
      tenantId,
      status: "queued",
      phase: "queued",
      attempt: 0,
      maxAttempts: input.maxAttempts,
      name: input.name,
      description: input.description,
      outputChars: 0,
      issues: [],
      proposalId: null,
      providerLabel: null,
      error: null,
      createdAt: at,
      updatedAt: at,
    };
    this.records.set(record.id, record);
    return record;
  }

  async getById(tenantId: string, id: string): Promise<DesignJobRecordLike | null> {
    const record = this.records.get(id);
    if (record === undefined || record.tenantId !== tenantId) return null;
    return record;
  }

  private async patch(
    tenantId: string,
    id: string,
    patch: Partial<DesignJobRecordLike>,
  ): Promise<DesignJobRecordLike | null> {
    const record = await this.getById(tenantId, id);
    if (record === null) return null;
    const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const next: DesignJobRecordLike = {
      ...record,
      ...defined,
      updatedAt: new Date().toISOString(),
    };
    this.records.set(id, next);
    return next;
  }

  async updateProgress(
    tenantId: string,
    id: string,
    input: DesignJobProgressInputLike,
  ): Promise<DesignJobRecordLike | null> {
    return this.patch(tenantId, id, {
      status: input.status,
      phase: input.phase,
      attempt: input.attempt,
      outputChars: input.outputChars,
      issues: input.issues,
    });
  }

  async succeed(
    tenantId: string,
    id: string,
    input: { proposalId: string; providerLabel: string | null },
  ): Promise<DesignJobRecordLike | null> {
    return this.patch(tenantId, id, {
      status: "succeeded",
      phase: "done",
      proposalId: input.proposalId,
      providerLabel: input.providerLabel,
    });
  }

  async fail(
    tenantId: string,
    id: string,
    input: { error: string; issues?: readonly string[]; providerLabel?: string | null },
  ): Promise<DesignJobRecordLike | null> {
    return this.patch(tenantId, id, {
      status: "failed",
      phase: "error",
      error: input.error,
      issues: input.issues ?? [],
      providerLabel: input.providerLabel ?? null,
    });
  }
}

const OK_MANIFEST: Record<string, unknown> = {
  meta: { slug: "acme/crm" },
  entities: [{ name: "Lead" }],
};

function okDesigner(): ManifestDesignerLike {
  return async () => ({
    ok: true,
    manifest: OK_MANIFEST,
    manifestHash: "sha256:abc123",
    issues: [],
    attempts: 1,
    providerLabel: "anthropic/claude-sonnet-4-6",
    usage: { inputTokens: 100, outputTokens: 400, cost: 0.0123 },
  });
}

function failDesigner(issues: readonly string[], attempts: number): ManifestDesignerLike {
  return async (): Promise<DesignResultLike> => ({
    ok: false,
    manifest: null,
    manifestHash: null,
    issues,
    attempts,
    providerLabel: "anthropic/claude-sonnet-4-6",
    usage: null,
  });
}

interface CtxOverrides {
  readonly store?: FakeStore;
  readonly designer?: ManifestDesignerLike | null;
  readonly onActivated?: (tenantId: string) => void;
  readonly activationCheck?: ActivationCheck;
  readonly designJobs?: AiDesignContext["designJobs"];
}

/** Admits every activation: the route tests below are about the route, not the check (ADR-0470). */
const admitAll: ActivationCheck = async () => null;

function budgetOk(spentUsd: number): BudgetCheckLike {
  return { allowed: true, spentUsd, limitUsd: 25 };
}

function budgetSpent(spentUsd: number): BudgetCheckLike {
  return { allowed: false, reason: "month_exceeded", spentUsd, limitUsd: 25 };
}

function makeCtx(overrides: CtxOverrides = {}): AiDesignContext & { store: FakeStore } {
  const store = overrides.store ?? new FakeStore();
  return {
    store,
    designer: overrides.designer === undefined ? okDesigner() : overrides.designer,
    principalRoles: (p: ResolvedPrincipal | null) => ({
      primaryRole: p?.grantedScopes[0] ?? "anon",
    }),
    allowedRoles: new Set(["tenant_admin"]),
    onActivated: overrides.onActivated,
    activationCheck: overrides.activationCheck ?? admitAll,
    designJobs: overrides.designJobs ?? null,
    summarize: (manifest: Record<string, unknown>) => ({ keys: Object.keys(manifest).sort() }),
  };
}

function principal(
  role: string | null,
  tenantId: string | null = TENANT,
): ResolvedPrincipal | null {
  if (role === null) return null;
  return {
    principalId: USER,
    tenantId,
    principalKind: "user",
    authScheme: "api_key_header",
    grantedScopes: [role],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-06-01T00:00:00.000Z",
  } as ResolvedPrincipal;
}

function input(
  role: string | null,
  opts: {
    body?: Record<string, unknown>;
    params?: Record<string, string>;
    query?: Record<string, string>;
    tenantId?: string | null;
  } = {},
): HandlerInput {
  return {
    request: { query: opts.query ?? {} } as never,
    route: {} as never,
    principal: principal(role, opts.tenantId === undefined ? TENANT : opts.tenantId),
    params: opts.params ?? {},
    parsedBody: opts.body ?? null,
  };
}

function findHandler(ctx: AiDesignContext, op: string): Handler {
  const found = buildAiDesignRoutes(ctx).find((r) => r.route.operationId === op);
  if (found === undefined) throw new Error(`no route ${op}`);
  return found.handler;
}

type JsonOut = HandlerOutput & { status: number; body: Record<string, unknown> };

async function design(ctx: AiDesignContext, body: Record<string, unknown>): Promise<JsonOut> {
  return (await findHandler(ctx, "ai.design")(input("tenant_admin", { body }))) as JsonOut;
}

async function draftId(
  ctx: AiDesignContext & { store: FakeStore },
  description = "A CRM",
): Promise<string> {
  const out = await design(ctx, { description });
  expect(out.status).toBe(201);
  return (out.body["proposal"] as { id: string }).id;
}

const ALL_OPS = [
  "ai.design",
  "ai.design.jobs.create",
  "ai.design.jobs.get",
  "ai.manifests.list",
  "ai.manifests.get",
  "ai.manifests.activate",
  "ai.manifests.archive",
  "ai.manifests.revise",
] as const;

interface StartedJob {
  readonly tenantId: string;
  readonly jobId: string;
  readonly input: { description: string; name: string };
}

interface JobCtx {
  readonly ctx: AiDesignContext & { store: FakeStore; jobs: FakeJobStore };
  readonly jobs: FakeJobStore;
  readonly started: StartedJob[];
}

function makeJobCtx(overrides: CtxOverrides = {}): JobCtx {
  const jobs = new FakeJobStore();
  const started: StartedJob[] = [];
  const ctx = {
    ...makeCtx(overrides),
    jobs,
    startJob: (
      tenantId: string,
      jobId: string,
      input: { description: string; name: string },
    ): void => {
      started.push({ tenantId, jobId, input });
    },
  };
  return { ctx, jobs, started };
}

function pathOf(route: { pathSegments: readonly unknown[] }): string {
  return (route.pathSegments as ReadonlyArray<{ kind: string; value?: string; name?: string }>)
    .map((s) => (s.kind === "literal" ? String(s.value) : `:${String(s.name)}`))
    .join("/");
}

describe("ai-design-routes — route table", () => {
  it("builds exactly the eight AI Architect routes with exact ids, methods, and paths", () => {
    const routes = buildAiDesignRoutes(makeCtx());
    expect(routes).toHaveLength(8);
    const table = routes.map((r) => [r.route.operationId, r.route.method, pathOf(r.route)]);
    expect(table).toEqual([
      ["ai.design", "POST", "v1/ai/design"],
      ["ai.design.jobs.create", "POST", "v1/ai/design/jobs"],
      ["ai.design.jobs.get", "GET", "v1/ai/design/jobs/:id"],
      ["ai.manifests.list", "GET", "v1/ai/manifests"],
      ["ai.manifests.get", "GET", "v1/ai/manifests/:id"],
      ["ai.manifests.activate", "POST", "v1/ai/manifests/:id/activate"],
      ["ai.manifests.archive", "POST", "v1/ai/manifests/:id/archive"],
      ["ai.manifests.revise", "POST", "v1/ai/manifests/:id/revise"],
    ]);
  });

  it("keeps the route table stable when async mode is not wired", () => {
    expect(buildAiDesignRoutes(makeCtx())).toHaveLength(8);
    expect(buildAiDesignRoutes(makeJobCtx().ctx)).toHaveLength(8);
  });
});

describe("ai-design-routes — auth gating", () => {
  it("401s an unauthenticated caller on every route", async () => {
    const ctx = makeCtx();
    for (const op of ALL_OPS) {
      const out = (await findHandler(
        ctx,
        op,
      )(input(null, { params: { id: "aim_0001" } }))) as JsonOut;
      expect(out.status).toBe(401);
      expect(out.body["error"]).toBe("authentication_required");
    }
  });

  it("403s a caller without an allowed role on every route", async () => {
    const ctx = makeCtx();
    for (const op of ALL_OPS) {
      const out = (await findHandler(
        ctx,
        op,
      )(input("cashier", { params: { id: "aim_0001" } }))) as JsonOut;
      expect(out.status).toBe(403);
      expect(out.body["error"]).toBe("forbidden");
    }
  });

  it("400s a tenantless principal on design", async () => {
    const ctx = makeCtx();
    const out = (await findHandler(
      ctx,
      "ai.design",
    )(input("tenant_admin", { body: { description: "A CRM" }, tenantId: null }))) as JsonOut;
    expect(out.status).toBe(400);
    expect(out.body["error"]).toBe("tenant_required");
  });

  it("400s a tenantless principal on list, get, activate, archive, and the job routes", async () => {
    const ctx = makeCtx();
    for (const op of [
      "ai.manifests.list",
      "ai.manifests.get",
      "ai.manifests.activate",
      "ai.manifests.archive",
      "ai.design.jobs.create",
      "ai.design.jobs.get",
      "ai.manifests.revise",
    ]) {
      const out = (await findHandler(
        ctx,
        op,
      )(input("tenant_admin", { params: { id: "aim_0001" }, tenantId: null }))) as JsonOut;
      expect(out.status).toBe(400);
      expect(out.body["error"]).toBe("tenant_required");
    }
  });
});

describe("ai-design-routes — design", () => {
  it("503s when no designer is configured", async () => {
    const ctx = makeCtx({ designer: null });
    const out = await design(ctx, { description: "A CRM" });
    expect(out.status).toBe(503);
    expect(out.body).toEqual({ error: "ai_unavailable", detail: "no AI provider configured" });
  });

  it("400s a missing description", async () => {
    const out = await design(makeCtx(), {});
    expect(out.status).toBe(400);
    expect(out.body["error"]).toBe("invalid_request");
  });

  it("400s an oversized description", async () => {
    const out = await design(makeCtx(), { description: "x".repeat(4001) });
    expect(out.status).toBe(400);
    expect(out.body["error"]).toBe("invalid_request");
  });

  it("400s an oversized name", async () => {
    const out = await design(makeCtx(), { description: "A CRM", name: "n".repeat(201) });
    expect(out.status).toBe(400);
  });

  it("422s a failed design and passes issues + attempts through", async () => {
    const ctx = makeCtx({
      designer: failDesigner(["entity Lead has no fields", "invalid slug"], 3),
    });
    const out = await design(ctx, { description: "A CRM" });
    expect(out.status).toBe(422);
    expect(out.body).toEqual({
      error: "design_failed",
      issues: ["entity Lead has no fields", "invalid slug"],
      attempts: 3,
    });
    expect(ctx.store.createCalls).toHaveLength(0);
  });

  it("201s a successful design, persists it tenant-scoped, and returns proposal + summary", async () => {
    const ctx = makeCtx();
    const out = await design(ctx, { description: "A CRM for plumbers", name: "Plumber CRM" });
    expect(out.status).toBe(201);
    expect(ctx.store.createCalls).toHaveLength(1);
    expect(ctx.store.createCalls[0]?.tenantId).toBe(TENANT);
    expect(ctx.store.createCalls[0]?.input).toEqual({
      name: "Plumber CRM",
      description: "A CRM for plumbers",
      manifest: OK_MANIFEST,
      manifestHash: "sha256:abc123",
      source: "ai",
      providerLabel: "anthropic/claude-sonnet-4-6",
      designedBy: USER,
      revisesId: null,
    });
    const proposal = out.body["proposal"] as AiManifestRecordLike;
    // The requesting principal is recorded, so a review can refuse that principal's approval.
    expect(proposal.designedBy).toBe(USER);
    expect(proposal.status).toBe("draft");
    expect(proposal.source).toBe("ai");
    expect(out.body["summary"]).toEqual({ keys: ["entities", "meta"] });
  });

  it("defaults the proposal name when none is given", async () => {
    const ctx = makeCtx();
    const out = await design(ctx, { description: "A CRM" });
    expect(out.status).toBe(201);
    expect((out.body["proposal"] as { name: string }).name).toBe(DEFAULT_PROPOSAL_NAME);
  });
});

describe("ai-design-routes — list", () => {
  it("lists only the caller tenant's proposals", async () => {
    const ctx = makeCtx();
    await draftId(ctx);
    await ctx.store.create(OTHER_TENANT, {
      name: "Other",
      description: "x",
      manifest: {},
      manifestHash: "sha256:z",
      source: "manual",
      designedBy: null,
      revisesId: null,
    });
    const out = (await findHandler(ctx, "ai.manifests.list")(input("tenant_admin"))) as JsonOut;
    expect(out.status).toBe(200);
    const data = out.body["data"] as readonly AiManifestRecordLike[];
    expect(data).toHaveLength(1);
    expect(data[0]?.tenantId).toBe(TENANT);
  });

  it("refuses the page rather than shortening it when a stored proposal no longer parses", async () => {
    const ctx = makeCtx();
    await draftId(ctx);
    const failing: AiManifestStore = {
      ...ctx.store,
      list: async (): Promise<AiManifestListPage> => {
        throw new Error("stored proposal invalid");
      },
      create: (t, i) => ctx.store.create(t, i),
      getById: (t, id) => ctx.store.getById(t, id),
      setStatus: (t, id, s) => ctx.store.setStatus(t, id, s),
      activate: (t, id) => ctx.store.activate(t, id),
    };
    const out = (await findHandler(
      { ...ctx, store: failing },
      "ai.manifests.list",
    )(input("tenant_admin"))) as JsonOut;
    // This handler had no catch at all before ADR-0373, so the throw escaped as an unclassified
    // 500 — on the one of these list routes the shipped compose mounts (`--ai-design`).
    expect(out.status).toBe(500);
    expect(out.body["error"]).toBe("manifest_page_unreadable");
    // No detail: a manifest row quotes the tenant's own design.
    expect(JSON.stringify(out.body)).not.toContain("stored proposal invalid");
    expect(out.body).not.toHaveProperty("detail");
    expect(out.body["data"]).toBeUndefined();
  });

  it("filters by status", async () => {
    const ctx = makeCtx();
    const activateMe = await draftId(ctx);
    await draftId(ctx);
    await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id: activateMe } }));
    const out = (await findHandler(
      ctx,
      "ai.manifests.list",
    )(input("tenant_admin", { query: { status: "active" } }))) as JsonOut;
    expect((out.body["data"] as readonly AiManifestRecordLike[]).map((r) => r.id)).toEqual([
      activateMe,
    ]);
  });

  it("ignores an unknown status value", async () => {
    const ctx = makeCtx();
    await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.list",
    )(input("tenant_admin", { query: { status: "bogus" } }))) as JsonOut;
    expect(out.body["data"] as unknown[]).toHaveLength(1);
  });

  it("paginates with limit + cursor", async () => {
    const ctx = makeCtx();
    for (let i = 0; i < 3; i += 1) await draftId(ctx);
    const first = (await findHandler(
      ctx,
      "ai.manifests.list",
    )(input("tenant_admin", { query: { limit: "2" } }))) as JsonOut;
    expect(first.body["data"] as unknown[]).toHaveLength(2);
    const cursor = (first.body["page"] as { nextCursor: string | null }).nextCursor;
    expect(cursor).not.toBeNull();
    const second = (await findHandler(
      ctx,
      "ai.manifests.list",
    )(input("tenant_admin", { query: { limit: "2", cursor: cursor as string } }))) as JsonOut;
    expect(second.body["data"] as unknown[]).toHaveLength(1);
    expect((second.body["page"] as { nextCursor: string | null }).nextCursor).toBeNull();
  });
});

describe("ai-design-routes — get", () => {
  it("200s an existing proposal with its summary", async () => {
    const ctx = makeCtx();
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(200);
    expect((out.body["proposal"] as { id: string }).id).toBe(id);
    expect(out.body["summary"]).toEqual({ keys: ["entities", "meta"] });
  });

  it("404s a missing proposal", async () => {
    const out = (await findHandler(
      makeCtx(),
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id: "aim_9999" } }))) as JsonOut;
    expect(out.status).toBe(404);
    expect(out.body["error"]).toBe("proposal_not_found");
  });

  it("404s another tenant's proposal", async () => {
    const ctx = makeCtx();
    const other = await ctx.store.create(OTHER_TENANT, {
      name: "Other",
      description: "x",
      manifest: {},
      manifestHash: "sha256:z",
      source: "manual",
      designedBy: null,
      revisesId: null,
    });
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id: other.id } }))) as JsonOut;
    expect(out.status).toBe(404);
  });
});

describe("ai-design-routes — activate", () => {
  it("activates a draft and fires onActivated with the tenant", async () => {
    const activated: string[] = [];
    const ctx = makeCtx({ onActivated: (t) => activated.push(t) });
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(200);
    const proposal = out.body["proposal"] as AiManifestRecordLike;
    expect(proposal.status).toBe("active");
    expect(proposal.activatedAt).not.toBeNull();
    expect(activated).toEqual([TENANT]);
  });

  it("409s an already-active proposal and does not re-fire onActivated", async () => {
    const activated: string[] = [];
    const ctx = makeCtx({ onActivated: (t) => activated.push(t) });
    const id = await draftId(ctx);
    await findHandler(ctx, "ai.manifests.activate")(input("tenant_admin", { params: { id } }));
    const again = (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "illegal_transition", detail: "active -> active" });
    expect(activated).toEqual([TENANT]);
  });

  it("404s activating a missing proposal", async () => {
    const out = (await findHandler(
      makeCtx(),
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id: "aim_9999" } }))) as JsonOut;
    expect(out.status).toBe(404);
  });

  it("404s activating another tenant's proposal", async () => {
    const ctx = makeCtx();
    const other = await ctx.store.create(OTHER_TENANT, {
      name: "Other",
      description: "x",
      manifest: {},
      manifestHash: "sha256:z",
      source: "manual",
      designedBy: null,
      revisesId: null,
    });
    const out = (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id: other.id } }))) as JsonOut;
    expect(out.status).toBe(404);
  });
});

describe("ai-design-routes — activation is refused when it cannot be served (ADR-0470)", () => {
  const refusal: ActivationRefusal = {
    kind: "lineage_parent_unknown",
    sentence: "this manifest extends a parent this deployment does not serve",
    issues: ["extends unknown parent 'operate-erp/retail'"],
  };

  it("422s activation_unservable naming the kind, and writes nothing", async () => {
    const asked: Array<{ tenantId: string; manifest: Record<string, unknown> }> = [];
    const activated: string[] = [];
    const ctx = makeCtx({
      onActivated: (t) => activated.push(t),
      activationCheck: async (tenantId, manifest) => {
        asked.push({ tenantId, manifest });
        return refusal;
      },
    });
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(422);
    expect(out.body).toEqual({
      error: "activation_unservable",
      kind: "lineage_parent_unknown",
      detail: refusal.sentence,
      issues: refusal.issues,
    });
    // Asked about the stored proposal's manifest, for this tenant.
    expect(asked).toEqual([{ tenantId: TENANT, manifest: ctx.store.records.get(id)?.manifest }]);
    // Nothing moved: the tenant goes on being served what it was served.
    expect(ctx.store.records.get(id)?.status).toBe("draft");
    expect(activated).toEqual([]);
  });

  it("asks the check only after the review gate, so an unreviewed proposal is told it needs review", async () => {
    let checked = 0;
    const ctx = {
      ...makeCtx({
        activationCheck: async () => {
          checked += 1;
          return refusal;
        },
      }),
      reviewGate: { reviewStatusFor: async (): Promise<ReviewStatusLike | null> => "pending" },
    };
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(403);
    expect(out.body["error"]).toBe("review_required");
    expect(checked).toBe(0);
  });

  it("activates when the check admits it", async () => {
    let checked = 0;
    const ctx = makeCtx({
      activationCheck: async () => {
        checked += 1;
        return null;
      },
    });
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(200);
    expect(checked).toBe(1);
  });

  // `unknown` establishes nothing about the manifest, so a 422 ("the manifest is wrong; retrying it
  // unchanged cannot succeed") would contradict its own sentence ("try again").
  it("503s with a retry, and writes nothing, when the check could not establish anything", async () => {
    const activated: string[] = [];
    const ctx = makeCtx({
      onActivated: (t) => activated.push(t),
      activationCheck: async () => ({
        kind: "unknown",
        sentence: "could not be checked; try again",
        issues: [],
      }),
    });
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(503);
    expect(out.body["error"]).toBe("activation_check_unavailable");
    expect(out.headers?.["retry-after"]).toBe("5");
    expect(ctx.store.records.get(id)?.status).toBe("draft");
    expect(activated).toEqual([]);
  });
});

describe("ai-design-routes — a design's jobs are reported, never refused (ADR-0548)", () => {
  const report: DesignJobReport = {
    runs: [{ jobId: "erp-core-overdue-invoice-reminder", adapted: ["trigger.cron"] }],
    withheld: [
      { jobId: "acme-nightly-export", reason: "unknown_job", detail: "names its work by id alone" },
    ],
  };

  it("says on the activation's 200 which of the design's jobs run and which will not", async () => {
    const asked: string[] = [];
    const ctx = makeCtx({
      designJobs: async (tenantId) => {
        asked.push(tenantId);
        return report;
      },
    });
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(200);
    expect(ctx.store.records.get(id)?.status).toBe("active");
    const jobs = out.body["jobs"] as DesignJobReport & { lines: string[] };
    expect(jobs.withheld[0]?.reason).toBe("unknown_job");
    expect(jobs.lines).toEqual([
      "acme-nightly-export will not run (unknown_job): names its work by id alone",
      "erp-core-overdue-invoice-reminder runs on its own trigger.cron",
    ]);
    expect(asked).toEqual([TENANT]);
  });

  it("says it on the proposal's detail before activation, and omits it when nothing reports or the report fails", async () => {
    const withReport = makeCtx({ designJobs: async () => report });
    const id = await draftId(withReport);
    const got = (await findHandler(
      withReport,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect((got.body["jobs"] as DesignJobReport).runs).toEqual(report.runs);
    const none = makeCtx();
    const id2 = await draftId(none);
    const bare = (await findHandler(
      none,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id: id2 } }))) as JsonOut;
    expect(bare.body["jobs"]).toBeUndefined();
    const failing = makeCtx({
      designJobs: async () => {
        throw new Error("boom");
      },
    });
    const id3 = await draftId(failing);
    const act = (await findHandler(
      failing,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id: id3 } }))) as JsonOut;
    expect(act.status).toBe(200);
    expect(act.body["jobs"]).toBeUndefined();
  });
});

describe("ai-design-routes — activation review gate", () => {
  interface GateHarness {
    readonly ctx: AiDesignContext & { store: FakeStore };
    readonly calls: Array<{ tenantId: string; id: string }>;
  }

  function withGate(status: ReviewStatusLike | null, activated: string[] = []): GateHarness {
    const calls: Array<{ tenantId: string; id: string }> = [];
    const ctx = {
      ...makeCtx({ onActivated: (t: string) => activated.push(t) }),
      reviewGate: {
        reviewStatusFor: async (tenantId: string, id: string): Promise<ReviewStatusLike | null> => {
          calls.push({ tenantId, id });
          return status;
        },
      },
    };
    return { ctx, calls };
  }

  async function activate(ctx: AiDesignContext, id: string): Promise<JsonOut> {
    return (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
  }

  it("activates without consulting any gate when none is configured", async () => {
    const ctx = makeCtx();
    const id = await draftId(ctx);
    const out = await activate(ctx, id);
    expect(out.status).toBe(200);
    expect((out.body["proposal"] as AiManifestRecordLike).status).toBe("active");
  });

  it("200s when the gate reports approved, passing the tenant + proposal id", async () => {
    const { ctx, calls } = withGate("approved");
    const id = await draftId(ctx);
    const out = await activate(ctx, id);
    expect(out.status).toBe(200);
    expect((out.body["proposal"] as AiManifestRecordLike).status).toBe("active");
    expect(calls).toEqual([{ tenantId: TENANT, id }]);
  });

  it("403s review_required for every non-approved status and echoes it back", async () => {
    for (const status of ["pending", "rejected", "not_required"] as const) {
      const activated: string[] = [];
      const { ctx } = withGate(status, activated);
      const id = await draftId(ctx);
      const out = await activate(ctx, id);
      expect(out.status).toBe(403);
      expect(out.body).toEqual({
        error: "review_required",
        detail: "this proposal must be approved by a platform reviewer before activation",
        reviewStatus: status,
      });
      expect(ctx.store.records.get(id)?.status).toBe("draft");
      expect(activated).toEqual([]);
    }
  });

  it("403s when the gate resolves nothing — a vanished review is not an approval", async () => {
    const { ctx } = withGate(null);
    const id = await draftId(ctx);
    const out = await activate(ctx, id);
    expect(out.status).toBe(403);
    expect(out.body["error"]).toBe("review_required");
    expect(out.body["reviewStatus"]).toBeNull();
  });

  it("does not consult the gate for a missing proposal — the 404 check runs first", async () => {
    const { ctx, calls } = withGate("approved");
    const out = await activate(ctx, "aim_9999");
    expect(out.status).toBe(404);
    expect(calls).toHaveLength(0);
  });

  it("does not consult the gate for an already-active proposal — the 409 check runs first", async () => {
    const { ctx, calls } = withGate("approved");
    const id = await draftId(ctx);
    expect((await activate(ctx, id)).status).toBe(200);
    expect(calls).toHaveLength(1);
    const again = await activate(ctx, id);
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "illegal_transition", detail: "active -> active" });
    expect(calls).toHaveLength(1);
  });

  it("does not consult the gate before the auth guard", async () => {
    const { ctx, calls } = withGate("approved");
    const id = await draftId(ctx);
    const unauth = (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input(null, { params: { id } }))) as JsonOut;
    expect(unauth.status).toBe(401);
    const forbidden = (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("cashier", { params: { id } }))) as JsonOut;
    expect(forbidden.status).toBe(403);
    expect(forbidden.body["error"]).toBe("forbidden");
    expect(calls).toHaveLength(0);
  });

  it("leaves archive ungated — only activation goes through platform review", async () => {
    const { ctx, calls } = withGate("pending");
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.archive",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(200);
    expect(calls).toHaveLength(0);
  });
});

describe("ai-design-routes — archive", () => {
  it("archives a draft proposal", async () => {
    const ctx = makeCtx();
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.archive",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(200);
    expect((out.body["proposal"] as { status: string }).status).toBe("archived");
  });

  it("409s an already-archived proposal", async () => {
    const ctx = makeCtx();
    const id = await draftId(ctx);
    await findHandler(ctx, "ai.manifests.archive")(input("tenant_admin", { params: { id } }));
    const again = (await findHandler(
      ctx,
      "ai.manifests.archive",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "illegal_transition", detail: "archived -> archived" });
  });

  it("404s archiving a missing proposal", async () => {
    const out = (await findHandler(
      makeCtx(),
      "ai.manifests.archive",
    )(input("tenant_admin", { params: { id: "aim_9999" } }))) as JsonOut;
    expect(out.status).toBe(404);
  });
});

describe("ai-design routes — spend ceiling", () => {
  function withBudget(allowed: boolean): {
    ctx: AiDesignContext & { store: FakeStore };
    recorded: { tenantId: string; costUsd: number }[];
    designCalls: () => number;
  } {
    const recorded: { tenantId: string; costUsd: number }[] = [];
    let calls = 0;
    const base = makeCtx({
      designer: async (i) => {
        calls += 1;
        return okDesigner()(i);
      },
    });
    const ctx = {
      ...base,
      budget: {
        check: async (): Promise<BudgetCheckLike> => (allowed ? budgetOk(1) : budgetSpent(30)),
        record: async (tenantId: string, costUsd: number) => {
          recorded.push({ tenantId, costUsd });
          return costUsd;
        },
      },
    };
    return { ctx, recorded, designCalls: () => calls };
  }

  it("denies with 402 and never calls the designer when the budget is exhausted", async () => {
    const { ctx, recorded, designCalls } = withBudget(false);
    const out = await design(ctx, { description: "a coffee shop" });
    expect(out.status).toBe(402);
    expect(out.body["error"]).toBe("ai_budget_exceeded");
    expect(out.body["limitUsd"]).toBe(25);
    expect(designCalls()).toBe(0);
    expect(recorded).toHaveLength(0);
  });

  it("allows under budget, hands the designer the tenant, and records nothing itself", async () => {
    // The designer reserves and settles each attempt against the month; a route that also
    // recorded `result.usage` would charge every design twice (it did until the reservation).
    const { ctx, recorded, designCalls } = withBudget(true);
    const seen: string[] = [];
    const designer = ctx.designer;
    const out = await design(
      {
        ...ctx,
        designer: async (i) => {
          seen.push(i.tenantId);
          return (designer as NonNullable<typeof designer>)(i);
        },
      },
      { description: "a coffee shop" },
    );
    expect(out.status).toBe(201);
    expect(designCalls()).toBe(1);
    expect(seen).toEqual([TENANT]);
    expect(recorded).toEqual([]);
  });

  it("402s a design the month refused mid-run, with the designer's own sentence", async () => {
    const base = makeCtx({
      designer: async () => ({
        ok: false,
        manifest: null,
        manifestHash: null,
        issues: ["the monthly AI design budget cannot absorb this request's estimated $0.1230"],
        attempts: 1,
        providerLabel: "openai/gpt-4o",
        usage: null,
        failure: "monthly_budget_exhausted",
      }),
    });
    const out = await design(
      { ...base, budget: { check: async () => budgetOk(24.9) } },
      { description: "a coffee shop" },
    );
    expect(out.status).toBe(402);
    expect(out.body["error"]).toBe("ai_budget_exceeded");
    expect(String(out.body["detail"])).toMatch(/cannot absorb/);
  });

  it("is a no-op when no budget is configured", async () => {
    const out = await design(makeCtx(), { description: "a coffee shop" });
    expect(out.status).toBe(201);
  });
});

describe("ai-design routes — provider residency", () => {
  function gated(admission: AiProviderAdmission): { ctx: AiDesignContext; calls: () => number } {
    let calls = 0;
    const base = makeCtx({
      designer: async (i) => {
        calls += 1;
        return okDesigner()(i);
      },
    });
    return {
      ctx: { ...base, providerAdmission: async () => admission },
      calls: () => calls,
    };
  }

  it("refuses a tenant whose profile forbids the provider before any call, on both routes", async () => {
    const refusal: AiProviderAdmission = {
      allowed: false,
      refusal: {
        decision: "forbidden",
        detail: "provider 'anthropic:us' not in allowedLlmProviders for profile 'eu-only'",
      },
    };
    const { ctx, calls } = gated(refusal);
    const out = await design(ctx, { description: "a coffee shop" });
    expect(out.status).toBe(403);
    // ADR-0462: the refusal is an RFC 9457 problem under its own registered type, and the code it
    // carried at the top level is an extension now.
    expect(out.body["type"]).toBe("https://crossengin.io/errors/ai-provider-residency-forbidden");
    expect(out.body["extensions"]).toEqual({ error: "ai_provider_residency_forbidden" });
    expect(out.body["error"]).toBeUndefined();
    expect(ProblemDetailsResponseSchema.parse(out.body)).toEqual(out.body);
    expect(calls()).toBe(0);
    const { ctx: jobCtx, jobs, started } = makeJobCtx();
    const job = await createJob(
      { ...jobCtx, providerAdmission: async () => refusal },
      { description: "x" },
    );
    expect(job.status).toBe(403);
    expect(jobs.createCalls).toHaveLength(0);
    expect(started).toHaveLength(0);
  });

  it("asks residency before the month, so the remedy named is the one that applies", async () => {
    const { ctx } = gated({ allowed: false, refusal: { decision: "unresolved" } });
    const out = await design(
      { ...ctx, budget: { check: async () => budgetSpent(30) } },
      { description: "a coffee shop" },
    );
    expect(out.status).toBe(503);
    expect(out.body["type"]).toBe("https://crossengin.io/errors/ai-provider-residency-unresolved");
    expect(out.body["extensions"]).toEqual({
      error: "ai_residency_unresolved",
      retryAfterSeconds: 5,
    });
    expect(out.headers?.["retry-after"]).toBe("5");
    expect(out.headers?.["content-type"]).toBe("application/problem+json");
  });

  it("admits an allowed tenant", async () => {
    const { ctx, calls } = gated({ allowed: true });
    expect((await design(ctx, { description: "a coffee shop" })).status).toBe(201);
    expect(calls()).toBe(1);
  });
});

async function createJob(ctx: AiDesignContext, body: Record<string, unknown>): Promise<JsonOut> {
  return (await findHandler(
    ctx,
    "ai.design.jobs.create",
  )(input("tenant_admin", { body }))) as JsonOut;
}

async function getJob(ctx: AiDesignContext, id: string): Promise<JsonOut> {
  return (await findHandler(
    ctx,
    "ai.design.jobs.get",
  )(input("tenant_admin", { params: { id } }))) as JsonOut;
}

describe("ai-design-routes — async job create", () => {
  it("202s, persists a queued job, and hands it to the runner", async () => {
    const { ctx, jobs, started } = makeJobCtx();
    const out = await createJob(ctx, { description: "A CRM for plumbers", name: "Plumber CRM" });
    expect(out.status).toBe(202);
    const job = out.body["job"] as DesignJobRecordLike;
    expect(job.status).toBe("queued");
    expect(job.phase).toBe("queued");
    expect(job.tenantId).toBe(TENANT);
    expect(jobs.createCalls).toEqual([
      {
        tenantId: TENANT,
        input: {
          name: "Plumber CRM",
          description: "A CRM for plumbers",
          maxAttempts: DESIGN_JOB_MAX_ATTEMPTS,
        },
      },
    ]);
    expect(started).toEqual([
      {
        tenantId: TENANT,
        jobId: job.id,
        input: {
          description: "A CRM for plumbers",
          name: "Plumber CRM",
          designedBy: USER,
          revision: null,
        },
      },
    ]);
  });

  it("defaults the job name and passes the same default to the runner", async () => {
    const { ctx, started } = makeJobCtx();
    const out = await createJob(ctx, { description: "A CRM" });
    expect((out.body["job"] as DesignJobRecordLike).name).toBe(DEFAULT_PROPOSAL_NAME);
    expect(started[0]?.input.name).toBe(DEFAULT_PROPOSAL_NAME);
  });

  it("does not call the synchronous designer — the runner owns that", async () => {
    let calls = 0;
    const { ctx } = makeJobCtx({
      designer: async (i) => {
        calls += 1;
        return okDesigner()(i);
      },
    });
    await createJob(ctx, { description: "A CRM" });
    expect(calls).toBe(0);
  });

  it("400s an invalid body without creating a job", async () => {
    const { ctx, jobs, started } = makeJobCtx();
    const missing = await createJob(ctx, {});
    const oversized = await createJob(ctx, { description: "x".repeat(4001) });
    expect(missing.status).toBe(400);
    expect(missing.body["error"]).toBe("invalid_request");
    expect(oversized.status).toBe(400);
    expect(jobs.createCalls).toHaveLength(0);
    expect(started).toHaveLength(0);
  });

  it("503s ai_unavailable when no designer is configured", async () => {
    const { ctx, jobs, started } = makeJobCtx({ designer: null });
    const out = await createJob(ctx, { description: "A CRM" });
    expect(out.status).toBe(503);
    expect(out.body).toEqual({ error: "ai_unavailable", detail: "no AI provider configured" });
    expect(jobs.createCalls).toHaveLength(0);
    expect(started).toHaveLength(0);
  });

  it("503s async_unavailable when the job store or the runner hook is missing", async () => {
    const bare = makeCtx();
    const jobsOnly = { ...makeCtx(), jobs: new FakeJobStore() };
    const startOnly = { ...makeCtx(), startJob: (): void => undefined };
    for (const ctx of [bare, jobsOnly, startOnly]) {
      const out = await createJob(ctx, { description: "A CRM" });
      expect(out.status).toBe(503);
      expect(out.body["error"]).toBe("async_unavailable");
    }
  });

  it("402s an exhausted budget and never enqueues the job", async () => {
    const { ctx: base, jobs, started } = makeJobCtx();
    const ctx = {
      ...base,
      budget: {
        check: async () => budgetSpent(30),
        record: async (_t: string, c: number) => c,
      },
    };
    const out = await createJob(ctx, { description: "A CRM" });
    expect(out.status).toBe(402);
    expect(out.body["error"]).toBe("ai_budget_exceeded");
    expect(out.body["limitUsd"]).toBe(25);
    expect(jobs.createCalls).toHaveLength(0);
    expect(started).toHaveLength(0);
  });

  it("503s with a retry, and never enqueues, when the budget ledger cannot be read (ADR-0470)", async () => {
    const { ctx: base, jobs, started } = makeJobCtx();
    const ctx = {
      ...base,
      budget: {
        check: async (): Promise<BudgetCheckLike> => ({
          allowed: false,
          reason: "unavailable",
          limitUsd: 25,
        }),
        record: async (_t: string, c: number) => c,
      },
    };
    const out = await createJob(ctx, { description: "A CRM" });
    expect(out.status).toBe(503);
    expect(out.body["error"]).toBe("ai_budget_unavailable");
    expect(out.headers?.["retry-after"]).toBe("30");
    // No spend figure: nobody read one, and a 402 claiming the month is spent would be invented.
    expect(out.body["spentUsd"]).toBeUndefined();
    expect(jobs.createCalls).toHaveLength(0);
    expect(started).toHaveLength(0);
  });

  it("202s when the budget allows", async () => {
    const { ctx: base, started } = makeJobCtx();
    const ctx = {
      ...base,
      budget: {
        check: async () => budgetOk(1),
        record: async (_t: string, c: number) => c,
      },
    };
    const out = await createJob(ctx, { description: "A CRM" });
    expect(out.status).toBe(202);
    expect(started).toHaveLength(1);
  });
});

describe("ai-design-routes — async job get", () => {
  it("200s a running job with its live progress", async () => {
    const { ctx, jobs } = makeJobCtx();
    const created = await createJob(ctx, { description: "A CRM" });
    const id = (created.body["job"] as DesignJobRecordLike).id;
    await jobs.updateProgress(TENANT, id, {
      status: "running",
      phase: "validating",
      attempt: 2,
      outputChars: 4096,
      issues: ["entity Lead has no fields"],
    });
    const out = await getJob(ctx, id);
    expect(out.status).toBe(200);
    const job = out.body["job"] as DesignJobRecordLike;
    expect(job.status).toBe("running");
    expect(job.phase).toBe("validating");
    expect(job.attempt).toBe(2);
    expect(job.outputChars).toBe(4096);
    expect(job.issues).toEqual(["entity Lead has no fields"]);
    expect(out.body["proposal"]).toBeUndefined();
  });

  it("404s an unknown job", async () => {
    const { ctx } = makeJobCtx();
    const out = await getJob(ctx, "adj_9999");
    expect(out.status).toBe(404);
    expect(out.body["error"]).toBe("job_not_found");
  });

  it("404s another tenant's job", async () => {
    const { ctx, jobs } = makeJobCtx();
    const other = await jobs.create(OTHER_TENANT, {
      name: "Other",
      description: "x",
      maxAttempts: DESIGN_JOB_MAX_ATTEMPTS,
    });
    const out = await getJob(ctx, other.id);
    expect(out.status).toBe(404);
  });

  it("includes the proposal and its summary once the job succeeds", async () => {
    const { ctx, jobs } = makeJobCtx();
    const proposalId = await draftId(ctx);
    const created = await createJob(ctx, { description: "A CRM" });
    const id = (created.body["job"] as DesignJobRecordLike).id;
    await jobs.succeed(TENANT, id, { proposalId, providerLabel: "anthropic/claude-sonnet-4-6" });
    const out = await getJob(ctx, id);
    expect(out.status).toBe(200);
    expect((out.body["job"] as DesignJobRecordLike).status).toBe("succeeded");
    expect((out.body["proposal"] as AiManifestRecordLike).id).toBe(proposalId);
    expect(out.body["summary"]).toEqual({ keys: ["entities", "meta"] });
  });

  it("200s a succeeded job whose proposal was since deleted", async () => {
    const { ctx, jobs } = makeJobCtx();
    const proposalId = await draftId(ctx);
    const created = await createJob(ctx, { description: "A CRM" });
    const id = (created.body["job"] as DesignJobRecordLike).id;
    await jobs.succeed(TENANT, id, { proposalId, providerLabel: null });
    ctx.store.records.delete(proposalId);
    const out = await getJob(ctx, id);
    expect(out.status).toBe(200);
    expect(out.body["proposal"]).toBeNull();
    expect(out.body["summary"]).toBeNull();
  });

  it("200s a failed job with its error and issues, and no proposal lookup", async () => {
    const { ctx, jobs } = makeJobCtx();
    const created = await createJob(ctx, { description: "A CRM" });
    const id = (created.body["job"] as DesignJobRecordLike).id;
    await jobs.fail(TENANT, id, {
      error: "design failed after 3 attempts",
      issues: ["invalid slug"],
    });
    const out = await getJob(ctx, id);
    expect(out.status).toBe(200);
    const job = out.body["job"] as DesignJobRecordLike;
    expect(job.status).toBe("failed");
    expect(job.phase).toBe("error");
    expect(job.error).toBe("design failed after 3 attempts");
    expect(out.body).not.toHaveProperty("proposal");
  });

  it("503s async_unavailable when no job store is wired", async () => {
    const out = await getJob(makeCtx(), "adj_0001");
    expect(out.status).toBe(503);
    expect(out.body["error"]).toBe("async_unavailable");
  });
});

const STUB_VIEW: ManifestViewLike = {
  meta: { name: "Acme CRM", slug: "acme/crm", version: "1.0.0", description: null },
  entities: [],
  relations: [],
  roles: [],
  counts: { entities: 1, fields: 0, roles: 0, relations: 0, sensitiveFields: 0, lifecycles: 0 },
};

interface ProjectorStub {
  readonly project: ManifestProjector;
  readonly calls: Record<string, unknown>[];
}

function recordingProjector(): ProjectorStub {
  const calls: Record<string, unknown>[] = [];
  return {
    calls,
    project: (manifest: Record<string, unknown>): ManifestViewLike => {
      calls.push(manifest);
      return STUB_VIEW;
    },
  };
}

describe("ai-design-routes — schema projection", () => {
  it("includes the projected schema on proposal get, built from the proposal's manifest", async () => {
    const projector = recordingProjector();
    const ctx = { ...makeCtx(), projectSchema: projector.project };
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(200);
    expect(projector.calls).toEqual([OK_MANIFEST]);
    expect(out.body["schema"]).toBe(STUB_VIEW);
    expect(out.body["summary"]).toEqual({ keys: ["entities", "meta"] });
    expect(Object.keys(out.body).sort()).toEqual(["proposal", "schema", "summary"]);
  });

  it("omits the schema key on proposal get when no projector is configured", async () => {
    const ctx = makeCtx();
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(200);
    expect("schema" in out.body).toBe(false);
    expect(Object.keys(out.body).sort()).toEqual(["proposal", "summary"]);
  });

  it("does not project for a missing proposal or behind a guard denial", async () => {
    const projector = recordingProjector();
    const ctx = { ...makeCtx(), projectSchema: projector.project };
    const id = await draftId(ctx);
    const missing = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id: "aim_9999" } }))) as JsonOut;
    expect(missing.status).toBe(404);
    const unauth = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input(null, { params: { id } }))) as JsonOut;
    expect(unauth.status).toBe(401);
    const forbidden = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("cashier", { params: { id } }))) as JsonOut;
    expect(forbidden.status).toBe(403);
    expect(projector.calls).toHaveLength(0);
  });

  it("includes the schema on a succeeded job get alongside job + proposal + summary", async () => {
    const projector = recordingProjector();
    const { ctx: base, jobs } = makeJobCtx();
    const ctx = { ...base, projectSchema: projector.project };
    const proposalId = await draftId(ctx);
    const created = await createJob(ctx, { description: "A CRM" });
    const jobId = (created.body["job"] as DesignJobRecordLike).id;
    await jobs.succeed(TENANT, jobId, { proposalId, providerLabel: null });
    const out = await getJob(ctx, jobId);
    expect(out.status).toBe(200);
    expect((out.body["proposal"] as AiManifestRecordLike).id).toBe(proposalId);
    expect(out.body["summary"]).toEqual({ keys: ["entities", "meta"] });
    expect(out.body["schema"]).toBe(STUB_VIEW);
    expect(projector.calls).toEqual([OK_MANIFEST]);
  });

  it("omits the schema on a succeeded job whose proposal is gone", async () => {
    const projector = recordingProjector();
    const { ctx: base, jobs } = makeJobCtx();
    const ctx = { ...base, projectSchema: projector.project };
    const proposalId = await draftId(ctx);
    const created = await createJob(ctx, { description: "A CRM" });
    const jobId = (created.body["job"] as DesignJobRecordLike).id;
    await jobs.succeed(TENANT, jobId, { proposalId, providerLabel: null });
    ctx.store.records.delete(proposalId);
    const out = await getJob(ctx, jobId);
    expect(out.status).toBe(200);
    expect(out.body["proposal"]).toBeNull();
    expect(out.body["summary"]).toBeNull();
    expect("schema" in out.body).toBe(false);
    expect(projector.calls).toHaveLength(0);
  });

  it("omits the schema on a job that has not succeeded", async () => {
    const projector = recordingProjector();
    const { ctx: base, jobs } = makeJobCtx();
    const ctx = { ...base, projectSchema: projector.project };
    const created = await createJob(ctx, { description: "A CRM" });
    const jobId = (created.body["job"] as DesignJobRecordLike).id;
    await jobs.fail(TENANT, jobId, { error: "design failed after 3 attempts" });
    const out = await getJob(ctx, jobId);
    expect(out.status).toBe(200);
    expect(Object.keys(out.body)).toEqual(["job"]);
    expect(projector.calls).toHaveLength(0);
  });

  it("leaves the synchronous design 201 response unchanged — no schema", async () => {
    const projector = recordingProjector();
    const ctx = { ...makeCtx(), projectSchema: projector.project };
    const out = await design(ctx, { description: "A CRM" });
    expect(out.status).toBe(201);
    expect(Object.keys(out.body).sort()).toEqual(["proposal", "summary"]);
    expect(projector.calls).toHaveLength(0);
  });

  it("leaves list, activate, and archive free of a schema", async () => {
    const projector = recordingProjector();
    const ctx = { ...makeCtx(), projectSchema: projector.project };
    const id = await draftId(ctx);
    const list = (await findHandler(ctx, "ai.manifests.list")(input("tenant_admin"))) as JsonOut;
    expect(Object.keys(list.body).sort()).toEqual(["data", "page"]);
    const activated = (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(Object.keys(activated.body)).toEqual(["proposal"]);
    const archived = (await findHandler(
      ctx,
      "ai.manifests.archive",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(Object.keys(archived.body)).toEqual(["proposal"]);
    expect(projector.calls).toHaveLength(0);
  });
});

const ACTIVE_MANIFEST: Record<string, unknown> = { meta: { slug: "acme/crm" }, entities: [] };

const STUB_DIFF: ManifestDiffViewLike = {
  comparable: true,
  impact: "additive",
  warnings: [],
  entitiesAdded: ["Lead"],
  entitiesRemoved: [],
  entitiesModified: [],
  fieldChanges: [],
  permissionChanges: [],
  relationChanges: [],
  rolesAdded: [],
  rolesRemoved: [],
  lifecycleChanges: [],
  roleChanges: [],
  obligationChanges: [],
  baseline: "active_manifest",
  // Required on the mirror since ADR-0388's addendum, which is what found this stub: a differ that
  // omitted the section census used to typecheck, so the route's own tests served a response the
  // route's type did not describe.
  sectionChanges: [
    {
      section: "entities",
      reach: "served",
      reachNote: "a change here alters what a request gets",
      keying: "named_array",
      presence: "present",
      membersKeyed: true,
      added: ["Lead"],
      removed: [],
      changed: [],
      countBefore: 0,
      countAfter: 1,
      mayWithhold: false,
    },
  ],
  counts: { added: 1, removed: 0, modified: 0, warnings: 0 },
};

interface DifferStub {
  readonly diff: ManifestDiffer;
  readonly calls: Array<{ active: Record<string, unknown> | null; next: Record<string, unknown> }>;
}

function recordingDiffer(): DifferStub {
  const calls: Array<{ active: Record<string, unknown> | null; next: Record<string, unknown> }> =
    [];
  return {
    calls,
    diff: (active, next): ManifestDiffViewLike => {
      calls.push({ active, next });
      return STUB_DIFF;
    },
  };
}

interface ActiveSourceStub {
  readonly source: ActiveManifestSourceLike;
  readonly asked: string[];
}

function recordingActiveSource(
  resolve: Record<string, unknown> | null = ACTIVE_MANIFEST,
  fail = false,
): ActiveSourceStub {
  const asked: string[] = [];
  return {
    asked,
    source: {
      activeManifestFor: async (tenantId: string): Promise<Record<string, unknown> | null> => {
        asked.push(tenantId);
        if (fail) throw new Error("manifest store unreachable");
        return resolve;
      },
    },
  };
}

describe("ai-design-routes — activation diff", () => {
  it("includes the diff on proposal get when both halves of the seam are wired", async () => {
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const ctx = { ...makeCtx(), diffManifests: differ.diff, activeManifests: active.source };
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(200);
    expect(out.body["diff"]).toBe(STUB_DIFF);
    expect(Object.keys(out.body).sort()).toEqual(["diff", "proposal", "summary"]);
  });

  it("diffs the tenant's active manifest against the proposal's own manifest", async () => {
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const ctx = { ...makeCtx(), diffManifests: differ.diff, activeManifests: active.source };
    const id = await draftId(ctx);
    await findHandler(ctx, "ai.manifests.get")(input("tenant_admin", { params: { id } }));
    expect(differ.calls).toEqual([{ active: ACTIVE_MANIFEST, next: OK_MANIFEST }]);
    expect(active.asked).toEqual([TENANT]);
  });

  it("resolves the active manifest for the authenticated tenant", async () => {
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const base = makeCtx();
    const ctx = { ...base, diffManifests: differ.diff, activeManifests: active.source };
    const created = await base.store.create(OTHER_TENANT, {
      name: "Other",
      description: "x",
      manifest: OK_MANIFEST,
      manifestHash: "sha256:z",
      source: "manual",
      designedBy: null,
      revisesId: null,
    });
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id: created.id }, tenantId: OTHER_TENANT }))) as JsonOut;
    expect(out.status).toBe(200);
    expect(active.asked).toEqual([OTHER_TENANT]);
  });

  it("passes a null active manifest through when the tenant has no live system yet", async () => {
    const differ = recordingDiffer();
    const active = recordingActiveSource(null);
    const ctx = { ...makeCtx(), diffManifests: differ.diff, activeManifests: active.source };
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(200);
    expect(differ.calls).toEqual([{ active: null, next: OK_MANIFEST }]);
  });

  it("still 200s with a null-active diff when resolving the active manifest throws", async () => {
    const differ = recordingDiffer();
    const active = recordingActiveSource(ACTIVE_MANIFEST, true);
    const ctx = { ...makeCtx(), diffManifests: differ.diff, activeManifests: active.source };
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(200);
    // Rewritten: the read failure used to pass through as an ordinary null-active diff, which the
    // page renders as "the first system for this tenant".
    expect(out.body["diff"]).toEqual({ ...STUB_DIFF, baseline: "unreadable" });
    expect(differ.calls).toEqual([{ active: null, next: OK_MANIFEST }]);
  });

  it("compares a first activation against the deployment's manifest when lineage is wired", async () => {
    const differ = recordingDiffer();
    const deployment: Record<string, unknown> = {
      meta: { slug: "operate-erp/core" },
      entities: [],
    };
    const ctx = {
      ...makeCtx(),
      diffManifests: differ.diff,
      activeManifests: recordingActiveSource(null).source,
      diffLineage: {
        deploymentManifest: deployment,
        resolve: async (m: Record<string, unknown>) => m,
      },
    };
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(differ.calls).toEqual([{ active: deployment, next: OK_MANIFEST }]);
    expect((out.body["diff"] as { baseline: string }).baseline).toBe("deployment_manifest");
  });

  it("omits the diff key when either half of the seam is missing", async () => {
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const differOnly = { ...makeCtx(), diffManifests: differ.diff };
    const sourceOnly = { ...makeCtx(), activeManifests: active.source };
    for (const ctx of [makeCtx(), differOnly, sourceOnly]) {
      const id = await draftId(ctx);
      const out = (await findHandler(
        ctx,
        "ai.manifests.get",
      )(input("tenant_admin", { params: { id } }))) as JsonOut;
      expect(out.status).toBe(200);
      expect("diff" in out.body).toBe(false);
      expect(Object.keys(out.body).sort()).toEqual(["proposal", "summary"]);
    }
    expect(differ.calls).toHaveLength(0);
    expect(active.asked).toHaveLength(0);
  });

  it("includes the diff on a succeeded job get alongside job + proposal + summary", async () => {
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const { ctx: base, jobs } = makeJobCtx();
    const ctx = { ...base, diffManifests: differ.diff, activeManifests: active.source };
    const proposalId = await draftId(ctx);
    const created = await createJob(ctx, { description: "A CRM" });
    const jobId = (created.body["job"] as DesignJobRecordLike).id;
    await jobs.succeed(TENANT, jobId, { proposalId, providerLabel: null });
    const out = await getJob(ctx, jobId);
    expect(out.status).toBe(200);
    expect(out.body["diff"]).toBe(STUB_DIFF);
    expect(Object.keys(out.body).sort()).toEqual(["diff", "job", "proposal", "summary"]);
    expect(differ.calls).toEqual([{ active: ACTIVE_MANIFEST, next: OK_MANIFEST }]);
    expect(active.asked).toEqual([TENANT]);
  });

  it("omits the diff on a succeeded job whose proposal is gone", async () => {
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const { ctx: base, jobs } = makeJobCtx();
    const ctx = { ...base, diffManifests: differ.diff, activeManifests: active.source };
    const proposalId = await draftId(ctx);
    const created = await createJob(ctx, { description: "A CRM" });
    const jobId = (created.body["job"] as DesignJobRecordLike).id;
    await jobs.succeed(TENANT, jobId, { proposalId, providerLabel: null });
    ctx.store.records.delete(proposalId);
    const out = await getJob(ctx, jobId);
    expect(out.status).toBe(200);
    expect(out.body["proposal"]).toBeNull();
    expect("diff" in out.body).toBe(false);
    expect(differ.calls).toHaveLength(0);
    expect(active.asked).toHaveLength(0);
  });

  it("omits the diff on a job that has not succeeded", async () => {
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const { ctx: base, jobs } = makeJobCtx();
    const ctx = { ...base, diffManifests: differ.diff, activeManifests: active.source };
    const created = await createJob(ctx, { description: "A CRM" });
    const jobId = (created.body["job"] as DesignJobRecordLike).id;
    await jobs.fail(TENANT, jobId, { error: "design failed after 3 attempts" });
    const out = await getJob(ctx, jobId);
    expect(out.status).toBe(200);
    expect(Object.keys(out.body)).toEqual(["job"]);
    expect(differ.calls).toHaveLength(0);
  });

  it("does not diff for a missing proposal or behind a guard denial", async () => {
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const ctx = { ...makeCtx(), diffManifests: differ.diff, activeManifests: active.source };
    const id = await draftId(ctx);
    const missing = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id: "aim_9999" } }))) as JsonOut;
    expect(missing.status).toBe(404);
    const unauth = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input(null, { params: { id } }))) as JsonOut;
    expect(unauth.status).toBe(401);
    const forbidden = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("cashier", { params: { id } }))) as JsonOut;
    expect(forbidden.status).toBe(403);
    expect(differ.calls).toHaveLength(0);
    expect(active.asked).toHaveLength(0);
  });

  it("leaves the synchronous design 201, list, activate, and archive free of a diff", async () => {
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const ctx = { ...makeCtx(), diffManifests: differ.diff, activeManifests: active.source };
    const created = await design(ctx, { description: "A CRM" });
    expect(created.status).toBe(201);
    expect(Object.keys(created.body).sort()).toEqual(["proposal", "summary"]);
    const id = (created.body["proposal"] as { id: string }).id;
    const list = (await findHandler(ctx, "ai.manifests.list")(input("tenant_admin"))) as JsonOut;
    expect(Object.keys(list.body).sort()).toEqual(["data", "page"]);
    const activated = (await findHandler(
      ctx,
      "ai.manifests.activate",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(Object.keys(activated.body)).toEqual(["proposal"]);
    const archived = (await findHandler(
      ctx,
      "ai.manifests.archive",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(Object.keys(archived.body)).toEqual(["proposal"]);
    expect(differ.calls).toHaveLength(0);
    expect(active.asked).toHaveLength(0);
  });

  it("composes with the schema projection — both keys ride the same proposal get", async () => {
    const projector = recordingProjector();
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const ctx = {
      ...makeCtx(),
      projectSchema: projector.project,
      diffManifests: differ.diff,
      activeManifests: active.source,
    };
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.status).toBe(200);
    expect(Object.keys(out.body).sort()).toEqual(["diff", "proposal", "schema", "summary"]);
    expect(out.body["schema"]).toBe(STUB_VIEW);
    expect(out.body["diff"]).toBe(STUB_DIFF);
  });
});

describe("ai-design-routes — revise (ADR-0493)", () => {
  interface RevisingCtx {
    readonly ctx: AiDesignContext & { store: FakeStore; jobs: FakeJobStore };
    readonly jobs: FakeJobStore;
    readonly started: Array<{ tenantId: string; jobId: string; input: DesignRunnerInput }>;
  }

  function revisingCtx(overrides: CtxOverrides = {}): RevisingCtx {
    const jobs = new FakeJobStore();
    const started: Array<{ tenantId: string; jobId: string; input: DesignRunnerInput }> = [];
    const ctx = {
      ...makeCtx(overrides),
      jobs,
      startJob: (tenantId: string, jobId: string, input: DesignRunnerInput): void => {
        started.push({ tenantId, jobId, input });
      },
    };
    return { ctx, jobs, started };
  }

  async function seedBase(store: FakeStore, tenantId = TENANT): Promise<AiManifestRecordLike> {
    return store.create(tenantId, {
      name: "Field Service",
      description: "service visits",
      manifest: DESIGN_EXAMPLE_MANIFEST,
      manifestHash: "sha256:base",
      source: "ai",
      providerLabel: null,
      designedBy: USER,
      revisesId: null,
    });
  }

  async function revise(
    ctx: AiDesignContext,
    id: string,
    body: Record<string, unknown>,
    role: string | null = "tenant_admin",
  ): Promise<JsonOut> {
    return (await findHandler(
      ctx,
      "ai.manifests.revise",
    )(input(role, { params: { id }, body }))) as JsonOut;
  }

  it("202s, queues a job named after the base, and hands the runner the base and the instruction", async () => {
    const { ctx, jobs, started } = revisingCtx();
    const base = await seedBase(ctx.store);
    const out = await revise(ctx, base.id, { instruction: "  add a due date to service visits  " });
    expect(out.status).toBe(202);
    expect(out.body["revisesId"]).toBe(base.id);
    const job = out.body["job"] as DesignJobRecordLike;
    expect(job.name).toBe("Field Service");
    expect(job.description).toBe("add a due date to service visits");
    expect(jobs.records.size).toBe(1);
    expect(started).toEqual([
      {
        tenantId: TENANT,
        jobId: job.id,
        input: {
          description: "add a due date to service visits",
          name: "Field Service",
          designedBy: USER,
          revision: { revisesId: base.id, previous: DESIGN_EXAMPLE_MANIFEST, allowRemovals: false },
        },
      },
    ]);
  });

  it("carries the person's allowRemovals and a new name through", async () => {
    const { ctx, started } = revisingCtx();
    const base = await seedBase(ctx.store);
    const out = await revise(ctx, base.id, {
      instruction: "drop quoted price",
      name: "Field v2",
      allowRemovals: true,
    });
    expect(out.status).toBe(202);
    expect(started[0]?.input.name).toBe("Field v2");
    expect(started[0]?.input.revision?.allowRemovals).toBe(true);
  });

  it("revises the active proposal without touching it", async () => {
    const { ctx } = revisingCtx();
    const base = await seedBase(ctx.store);
    await ctx.store.activate(TENANT, base.id);
    const before = JSON.stringify(await ctx.store.getById(TENANT, base.id));
    const out = await revise(ctx, base.id, { instruction: "add a due date" });
    expect(out.status).toBe(202);
    expect(JSON.stringify(await ctx.store.getById(TENANT, base.id))).toBe(before);
    expect(ctx.store.createCalls).toHaveLength(1);
  });

  it("404s an unknown proposal and another tenant's proposal alike", async () => {
    const { ctx, started } = revisingCtx();
    const theirs = await seedBase(ctx.store, OTHER_TENANT);
    for (const id of ["aim_9999", theirs.id]) {
      const out = await revise(ctx, id, { instruction: "add a due date" });
      expect(out.status).toBe(404);
      expect(out.body["error"]).toBe("proposal_not_found");
    }
    expect(started).toHaveLength(0);
  });

  it("409s an archived base", async () => {
    const { ctx, started } = revisingCtx();
    const base = await seedBase(ctx.store);
    await ctx.store.setStatus(TENANT, base.id, "archived");
    const out = await revise(ctx, base.id, { instruction: "add a due date" });
    expect(out.status).toBe(409);
    expect(out.body["error"]).toBe("revision_base_archived");
    expect(started).toHaveLength(0);
  });

  it("422s a base the kernel no longer reads, before any gate or job", async () => {
    let checked = 0;
    const { ctx, started } = revisingCtx();
    const withBudget = { ...ctx, budget: { check: async () => ((checked += 1), budgetOk(1)) } };
    const base = await ctx.store.create(TENANT, {
      name: "Old",
      description: "",
      manifest: OK_MANIFEST,
      manifestHash: "h",
      source: "ai",
      providerLabel: null,
      designedBy: USER,
      revisesId: null,
    });
    const out = await revise(withBudget, base.id, { instruction: "add a due date" });
    expect(out.status).toBe(422);
    expect(out.body["error"]).toBe("revision_base_unreadable");
    expect(checked).toBe(0);
    expect(started).toHaveLength(0);
  });

  it("400s an empty instruction and an unknown key", async () => {
    const { ctx } = revisingCtx();
    const base = await seedBase(ctx.store);
    expect((await revise(ctx, base.id, { instruction: "   " })).status).toBe(400);
    expect((await revise(ctx, base.id, {})).status).toBe(400);
    expect((await revise(ctx, base.id, { instruction: "x", manifest: {} })).status).toBe(400);
    expect((await revise(ctx, base.id, { instruction: "x".repeat(4001) })).status).toBe(400);
  });

  it("503s with no designer and with no job store, naming which", async () => {
    const noDesigner = revisingCtx({ designer: null });
    const b1 = await seedBase(noDesigner.ctx.store);
    expect((await revise(noDesigner.ctx, b1.id, { instruction: "x" })).body["error"]).toBe(
      "ai_unavailable",
    );
    const sync = makeCtx();
    const b2 = await seedBase(sync.store);
    const out = await revise(sync, b2.id, { instruction: "x" });
    expect(out.status).toBe(503);
    expect(out.body["error"]).toBe("async_unavailable");
  });

  it("is held to the same budget gate as a design", async () => {
    const { ctx, started } = revisingCtx();
    const base = await seedBase(ctx.store);
    const out = await revise({ ...ctx, budget: { check: async () => budgetSpent(30) } }, base.id, {
      instruction: "add a due date",
    });
    expect(out.status).toBe(402);
    expect(started).toHaveLength(0);
  });

  it("declares the refusals it answers for the API description, each at the status it answers (ADR-0559)", () => {
    const route = buildAiDesignRoutes(makeCtx()).find(
      (r) => r.route.operationId === "ai.manifests.revise",
    );
    expect(route?.refusals?.map((r) => `${r.status} ${r.code}`)).toEqual([
      "400 tenant_required",
      "400 invalid_request",
      "404 proposal_not_found",
      "409 revision_base_archived",
      "422 revision_base_unreadable",
      "503 ai_unavailable",
      "503 async_unavailable",
      "503 ai_budget_unavailable",
    ]);
  });

  it("declares refusals on every one of its routes (ADR-0559)", () => {
    const routes = buildAiDesignRoutes(makeCtx());
    for (const r of routes) expect(r.refusals?.length ?? 0, r.route.operationId).toBeGreaterThan(0);
  });

  it("tells the person on GET what a revision revises and what it removed", async () => {
    const ctx = makeCtx();
    const base = await seedBase(ctx.store);
    const dropped = JSON.parse(JSON.stringify(DESIGN_EXAMPLE_MANIFEST)) as {
      views: Record<string, unknown>;
    };
    delete dropped.views["customer.list"];
    const revised = await ctx.store.create(TENANT, {
      name: "Field Service",
      description: "tidy up",
      manifest: dropped as unknown as Record<string, unknown>,
      manifestHash: "sha256:rev",
      source: "ai",
      providerLabel: null,
      designedBy: USER,
      revisesId: base.id,
    });
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id: revised.id } }))) as JsonOut;
    expect(out.body["revision"]).toEqual({
      revisesId: base.id,
      base: { id: base.id, name: "Field Service", status: "draft" },
      removed: [{ kind: "view", name: "customer.list" }],
    });
    // A fresh design carries no revision key at all.
    const plain = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id: base.id } }))) as JsonOut;
    expect("revision" in plain.body).toBe(false);
  });
});

describe("ai-design-routes — plain-language change summary (ADR-0494)", () => {
  it("says the proposal's diff on get, from the diff it computed", async () => {
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const said: unknown[] = [];
    const ctx = {
      ...makeCtx(),
      diffManifests: differ.diff,
      activeManifests: active.source,
      summarizeChanges: (diff: unknown, manifest: unknown) => {
        said.push({ diff, manifest });
        return { headline: "said" };
      },
    };
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect(out.body["changeSummary"]).toEqual({ headline: "said" });
    expect(said).toEqual([{ diff: STUB_DIFF, manifest: OK_MANIFEST }]);
  });

  it("omits it when no differ is wired", async () => {
    const ctx = { ...makeCtx(), summarizeChanges: () => ({ headline: "never" }) };
    const id = await draftId(ctx);
    const out = (await findHandler(
      ctx,
      "ai.manifests.get",
    )(input("tenant_admin", { params: { id } }))) as JsonOut;
    expect("changeSummary" in out.body).toBe(false);
  });
});
