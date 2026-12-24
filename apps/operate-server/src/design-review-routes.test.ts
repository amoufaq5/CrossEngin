import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import { diffManifests, type ManifestDiffView } from "./manifest-diff.js";
import {
  DesignerCannotApproveError,
  FOUR_EYES_OUTCOMES,
  FOUR_EYES_UNVERIFIABLE_DETAIL,
  MANIFEST_ACTIVE_DETAIL,
  REVIEW_DECISION_FROM,
  buildDesignReviewRoutes,
  diffFragment,
  formatFourEyesLine,
  fourEyesOutcome,
  type DiffLineageLike,
  type DesignReviewContext,
  type DesignDecisionNoticeLike,
  type DesignDecisionNotifier,
  type DesignReviewCountsLike,
  type DesignApprovalInput,
  type DesignDecisionOutcome,
  type DesignReviewDecisionInput,
  type DesignReviewListPageLike,
  type DesignReviewListQueryLike,
  type DesignReviewRecordLike,
  type DesignReviewStoreLike,
  type ActiveManifestSourceLike,
  type ManifestDiffViewLike,
  type ManifestDiffer,
  type ManifestProjector,
  type ManifestViewLike,
  type ReviewStatusLike,
  type RiskReportLike,
} from "./design-review-routes.js";
import { DESIGN_EXAMPLE_MANIFEST } from "./ai-design.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER_TENANT = "00000000-0000-4000-8000-000000000002";
const REVIEWER = "00000000-0000-4000-8000-0000000000aa";
const DESIGNER = "00000000-0000-4000-8000-0000000000dd";
const OTHER_REVIEWER = "00000000-0000-4000-8000-0000000000bb";

const MANIFEST: Record<string, unknown> = {
  meta: { slug: "acme/crm" },
  entities: [{ name: "Lead" }, { name: "Deal" }],
};

class FakeReviewStore implements DesignReviewStoreLike {
  readonly records = new Map<string, DesignReviewRecordLike>();
  readonly listCalls: DesignReviewListQueryLike[] = [];
  readonly approveCalls: Array<{ id: string; input: DesignApprovalInput }> = [];
  readonly rejectCalls: Array<{ id: string; input: DesignReviewDecisionInput }> = [];
  private seq = 0;

  seed(overrides: Partial<DesignReviewRecordLike> = {}): DesignReviewRecordLike {
    this.seq += 1;
    const at = new Date(Date.UTC(2026, 5, 1) + this.seq * 1000).toISOString();
    const record: DesignReviewRecordLike = {
      id: `aim_${String(this.seq).padStart(4, "0")}`,
      tenantId: TENANT,
      name: "Plumber CRM",
      description: "A CRM for plumbers",
      manifest: MANIFEST,
      manifestHash: "sha256:abc123",
      status: "draft",
      reviewStatus: "pending",
      reviewedBy: null,
      reviewedAt: null,
      reviewNotes: null,
      providerLabel: "anthropic/claude-sonnet-4-6",
      designedBy: DESIGNER,
      createdAt: at,
      updatedAt: at,
      revisesId: null,
      ...overrides,
    };
    this.records.set(record.id, record);
    return record;
  }

  async list(query: DesignReviewListQueryLike = {}): Promise<DesignReviewListPageLike> {
    this.listCalls.push(query);
    let visible = [...this.records.values()];
    if (query.reviewStatus !== undefined) {
      visible = visible.filter((r) => r.reviewStatus === query.reviewStatus);
    }
    if (query.tenantId !== undefined)
      visible = visible.filter((r) => r.tenantId === query.tenantId);
    visible.sort((a, b) => a.id.localeCompare(b.id));
    const limit = query.limit ?? 50;
    const offset = query.cursor === undefined ? 0 : Number.parseInt(query.cursor, 10);
    const page = visible.slice(offset, offset + limit);
    const nextCursor = offset + limit < visible.length ? String(offset + limit) : null;
    return { data: page, nextCursor };
  }

  async getById(id: string): Promise<DesignReviewRecordLike | null> {
    return this.records.get(id) ?? null;
  }

  async counts(): Promise<DesignReviewCountsLike> {
    const tally: DesignReviewCountsLike = {
      pending: 0,
      approved: 0,
      rejected: 0,
      notRequired: 0,
      total: 0,
    };
    const mutable = { ...tally };
    for (const r of this.records.values()) {
      if (r.reviewStatus === "not_required") mutable.notRequired += 1;
      else mutable[r.reviewStatus] += 1;
      mutable.total += 1;
    }
    return mutable;
  }

  /**
   * Set to make the next decision lose a race: the proposal moves to this review status between the
   * route's read and the store's write, which is exactly the window the store's `UPDATE` predicate
   * closes (ADR-0470).
   */
  raceTo: ReviewStatusLike | null = null;

  /** The real store's predicate, modelled: the decision lands only from an allowed source status. */
  private decide(
    id: string,
    reviewStatus: "approved" | "rejected",
    input: DesignReviewDecisionInput,
  ): DesignDecisionOutcome {
    const before = this.records.get(id);
    if (before === undefined) return { kind: "not_found" };
    const record =
      this.raceTo === null
        ? before
        : { ...before, reviewStatus: this.raceTo, reviewedBy: OTHER_REVIEWER };
    this.raceTo = null;
    this.records.set(id, record);
    if (!REVIEW_DECISION_FROM[reviewStatus].includes(record.reviewStatus)) {
      return { kind: "status_changed", current: record.reviewStatus };
    }
    if (reviewStatus === "rejected" && record.status === "active")
      return { kind: "manifest_active" };
    const next: DesignReviewRecordLike = {
      ...record,
      reviewStatus,
      reviewedBy: input.reviewedBy,
      reviewedAt: "2026-06-02T00:00:00.000Z",
      reviewNotes: input.notes ?? null,
      updatedAt: "2026-06-02T00:00:00.000Z",
    };
    this.records.set(id, next);
    return { kind: "decided", review: next };
  }

  async approve(id: string, input: DesignApprovalInput): Promise<DesignDecisionOutcome> {
    this.approveCalls.push({ id, input });
    return this.decide(id, "approved", input);
  }

  async reject(id: string, input: DesignReviewDecisionInput): Promise<DesignDecisionOutcome> {
    this.rejectCalls.push({ id, input });
    return this.decide(id, "rejected", input);
  }
}

function riskOf(manifest: Record<string, unknown>): RiskReportLike {
  const entities = Array.isArray(manifest["entities"])
    ? (manifest["entities"] as unknown[]).length
    : 0;
  return {
    level: entities > 5 ? "high" : "low",
    findings: [],
    counts: { entities, fields: 0, roles: 0, relations: 0, sensitiveFields: 0 },
  };
}

interface Harness {
  readonly ctx: DesignReviewContext & { store: FakeReviewStore };
  readonly store: FakeReviewStore;
  readonly riskCalls: Record<string, unknown>[];
}

function makeCtx(): Harness {
  const store = new FakeReviewStore();
  const riskCalls: Record<string, unknown>[] = [];
  const ctx = {
    store,
    principalRoles: (p: ResolvedPrincipal | null) => ({
      primaryRole: p?.grantedScopes[0] ?? "anon",
    }),
    adminRoles: new Set(["platform_admin"]),
    selfApproval: "refused" as const,
    assessRisk: (manifest: Record<string, unknown>): RiskReportLike => {
      riskCalls.push(manifest);
      return riskOf(manifest);
    },
  };
  return { ctx, store, riskCalls };
}

function principal(role: string | null): ResolvedPrincipal | null {
  if (role === null) return null;
  return {
    principalId: REVIEWER,
    tenantId: TENANT,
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
  } = {},
): HandlerInput {
  return {
    request: { query: opts.query ?? {} } as never,
    route: {} as never,
    principal: principal(role),
    params: opts.params ?? {},
    parsedBody: opts.body ?? null,
  };
}

function findHandler(ctx: DesignReviewContext, op: string): Handler {
  const found = buildDesignReviewRoutes(ctx).find((r) => r.route.operationId === op);
  if (found === undefined) throw new Error(`no route ${op}`);
  return found.handler;
}

type JsonOut = HandlerOutput & { status: number; body: Record<string, unknown> };

async function call(
  ctx: DesignReviewContext,
  op: string,
  opts: Parameters<typeof input>[1] = {},
  role: string | null = "platform_admin",
): Promise<JsonOut> {
  return (await findHandler(ctx, op)(input(role, opts))) as JsonOut;
}

const ALL_OPS = [
  "platform.designReviews.list",
  "platform.designReviews.stats",
  "platform.designReviews.get",
  "platform.designReviews.approve",
  "platform.designReviews.reject",
] as const;

function pathOf(route: { pathSegments: readonly unknown[] }): string {
  return (route.pathSegments as ReadonlyArray<{ kind: string; value?: string; name?: string }>)
    .map((s) => (s.kind === "literal" ? String(s.value) : `:${String(s.name)}`))
    .join("/");
}

describe("design-review-routes — route table", () => {
  it("builds exactly the five platform review routes with exact ids, methods, and paths", () => {
    const routes = buildDesignReviewRoutes(makeCtx().ctx);
    expect(routes).toHaveLength(5);
    expect(routes.map((r) => [r.route.operationId, r.route.method, pathOf(r.route)])).toEqual([
      ["platform.designReviews.list", "GET", "v1/platform/design-reviews"],
      ["platform.designReviews.stats", "GET", "v1/platform/design-reviews/stats"],
      ["platform.designReviews.get", "GET", "v1/platform/design-reviews/:id"],
      ["platform.designReviews.approve", "POST", "v1/platform/design-reviews/:id/approve"],
      ["platform.designReviews.reject", "POST", "v1/platform/design-reviews/:id/reject"],
    ]);
  });

  it("orders the literal stats path before the :id path so it is not swallowed", () => {
    const ops = buildDesignReviewRoutes(makeCtx().ctx).map((r) => r.route.operationId);
    expect(ops.indexOf("platform.designReviews.stats")).toBeLessThan(
      ops.indexOf("platform.designReviews.get"),
    );
  });
});

describe("design-review-routes — auth gating", () => {
  it("401s an unauthenticated caller on every route", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed();
    for (const op of ALL_OPS) {
      const out = await call(ctx, op, { params: { id: seeded.id } }, null);
      expect(out.status).toBe(401);
      expect(out.body["error"]).toBe("authentication_required");
    }
    expect(store.approveCalls).toHaveLength(0);
    expect(store.rejectCalls).toHaveLength(0);
  });

  it("403s a caller without a platform reviewer role on every route", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed();
    for (const op of ALL_OPS) {
      const out = await call(ctx, op, { params: { id: seeded.id } }, "tenant_admin");
      expect(out.status).toBe(403);
      expect(out.body["error"]).toBe("forbidden");
    }
    expect(store.approveCalls).toHaveLength(0);
    expect(store.rejectCalls).toHaveLength(0);
  });

  it("is fail-closed when no admin role is configured", async () => {
    const { ctx } = makeCtx();
    const closed: DesignReviewContext = { ...ctx, adminRoles: new Set<string>() };
    expect((await call(closed, "platform.designReviews.list")).status).toBe(403);
  });
});

describe("design-review-routes — list", () => {
  it("returns a risk summary per item and omits the manifest", async () => {
    const { ctx, store } = makeCtx();
    store.seed();
    store.seed({ manifest: { entities: [1, 2, 3, 4, 5, 6] } });
    const out = await call(ctx, "platform.designReviews.list");
    expect(out.status).toBe(200);
    const data = out.body["data"] as ReadonlyArray<Record<string, unknown>>;
    expect(data).toHaveLength(2);
    for (const item of data) {
      expect(item).not.toHaveProperty("manifest");
      expect(item["risk"]).toBeDefined();
    }
    expect((data[0]?.["risk"] as RiskReportLike).counts.entities).toBe(2);
    expect((data[0]?.["risk"] as RiskReportLike).level).toBe("low");
    expect((data[1]?.["risk"] as RiskReportLike).level).toBe("high");
  });

  it("refuses the page rather than shortening it when a stored proposal no longer parses", async () => {
    const { ctx, store } = makeCtx();
    store.seed();
    const failing: DesignReviewStoreLike = {
      ...store,
      list: async (): Promise<DesignReviewListPageLike> => {
        throw new Error("stored design review invalid");
      },
      getById: (id) => store.getById(id),
      counts: () => store.counts(),
      approve: (id, input) => store.approve(id, input),
      reject: (id, input) => store.reject(id, input),
    };
    const out = await call({ ...ctx, store: failing }, "platform.designReviews.list");
    expect(out.status).toBe(500);
    expect(out.body["error"]).toBe("design_review_page_unreadable");
    // No store text reaches the caller, and no partial page either.
    expect(JSON.stringify(out.body)).not.toContain("stored design review invalid");
    expect(out.body["data"]).toBeUndefined();
  });

  it("does not launder a risk-assessor throw into the page refusal", async () => {
    // The `try` is scoped to the store call alone, which is the half a wider `try` would lose:
    // a throw from `assessRisk` is a different condition and must not read as an unreadable row.
    const { ctx, store } = makeCtx();
    store.seed();
    const exploding = {
      ...ctx,
      assessRisk: (): RiskReportLike => {
        throw new Error("risk assessor down");
      },
    };
    await expect(call(exploding, "platform.designReviews.list")).rejects.toThrow(
      /risk assessor down/,
    );
  });

  it("keeps the review fields the queue UI needs on each stripped item", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({
      reviewStatus: "approved",
      reviewedBy: REVIEWER,
      reviewNotes: "ok",
    });
    const out = await call(ctx, "platform.designReviews.list");
    const item = (out.body["data"] as ReadonlyArray<Record<string, unknown>>)[0];
    expect(item?.["id"]).toBe(seeded.id);
    expect(item?.["tenantId"]).toBe(TENANT);
    expect(item?.["reviewStatus"]).toBe("approved");
    expect(item?.["reviewedBy"]).toBe(REVIEWER);
    expect(item?.["manifestHash"]).toBe("sha256:abc123");
  });

  it("passes reviewStatus, tenantId, limit, and cursor through to the store", async () => {
    const { ctx, store } = makeCtx();
    await call(ctx, "platform.designReviews.list", {
      query: { reviewStatus: "pending", tenantId: OTHER_TENANT, limit: "7", cursor: "3" },
    });
    expect(store.listCalls).toEqual([
      { reviewStatus: "pending", tenantId: OTHER_TENANT, limit: 7, cursor: "3" },
    ]);
  });

  it("filters by reviewStatus and by tenantId", async () => {
    const { ctx, store } = makeCtx();
    store.seed({ reviewStatus: "pending" });
    const approved = store.seed({ reviewStatus: "approved" });
    store.seed({ reviewStatus: "pending", tenantId: OTHER_TENANT });

    const byStatus = await call(ctx, "platform.designReviews.list", {
      query: { reviewStatus: "approved" },
    });
    expect((byStatus.body["data"] as { id: string }[]).map((r) => r.id)).toEqual([approved.id]);

    const byTenant = await call(ctx, "platform.designReviews.list", {
      query: { tenantId: OTHER_TENANT },
    });
    expect(byTenant.body["data"]).toHaveLength(1);
  });

  it("ignores an unknown reviewStatus rather than filtering on it", async () => {
    const { ctx, store } = makeCtx();
    store.seed();
    const out = await call(ctx, "platform.designReviews.list", {
      query: { reviewStatus: "bogus" },
    });
    expect(store.listCalls[0]?.reviewStatus).toBeUndefined();
    expect(out.body["data"]).toHaveLength(1);
  });

  it("paginates with limit + cursor", async () => {
    const { ctx, store } = makeCtx();
    for (let i = 0; i < 3; i += 1) store.seed();
    const first = await call(ctx, "platform.designReviews.list", { query: { limit: "2" } });
    expect(first.body["data"]).toHaveLength(2);
    const cursor = (first.body["page"] as { nextCursor: string | null }).nextCursor;
    expect(cursor).not.toBeNull();
    const second = await call(ctx, "platform.designReviews.list", {
      query: { limit: "2", cursor: cursor as string },
    });
    expect(second.body["data"]).toHaveLength(1);
    expect((second.body["page"] as { nextCursor: string | null }).nextCursor).toBeNull();
  });
});

describe("design-review-routes — stats", () => {
  it("returns the store's review counts", async () => {
    const { ctx, store } = makeCtx();
    store.seed({ reviewStatus: "pending" });
    store.seed({ reviewStatus: "pending" });
    store.seed({ reviewStatus: "approved" });
    store.seed({ reviewStatus: "rejected" });
    store.seed({ reviewStatus: "not_required" });
    const out = await call(ctx, "platform.designReviews.stats");
    expect(out.status).toBe(200);
    expect(out.body["counts"]).toEqual({
      pending: 2,
      approved: 1,
      rejected: 1,
      notRequired: 1,
      total: 5,
    });
  });
});

describe("design-review-routes — get", () => {
  it("200s the full review including the manifest, plus its risk report", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed();
    const out = await call(ctx, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    const review = out.body["review"] as DesignReviewRecordLike;
    expect(review.id).toBe(seeded.id);
    expect(review.manifest).toEqual(MANIFEST);
    expect((out.body["risk"] as RiskReportLike).counts.entities).toBe(2);
  });

  it("names the fields a design labels identically, and says none with an empty list (ADR-0560)", async () => {
    const { ctx, store } = makeCtx();
    const plain = store.seed();
    const clean = await call(ctx, "platform.designReviews.get", { params: { id: plain.id } });
    expect(clean.body["labelCollisions"]).toEqual([]);
    const colliding = store.seed({
      manifest: {
        entities: [
          { name: "Visit", fields: [{ name: "start_at" }, { name: "end_at" }, { name: "notes" }] },
        ],
        i18n: {
          translations: {
            en: { "entity.Visit.field.start_at": "Start", "entity.Visit.field.end_at": "End" },
            ar: {
              "entity.Visit.field.start_at": "الوقت",
              "field.end_at": "الوقت ",
              "field.notes": "ملاحظات",
            },
          },
        },
      },
    });
    const out = await call(ctx, "platform.designReviews.get", { params: { id: colliding.id } });
    expect(out.status).toBe(200);
    expect(out.body["labelCollisions"]).toEqual([
      { entity: "Visit", locale: "ar", label: "الوقت", fields: ["end_at", "start_at"] },
    ]);
  });

  it("404s a missing review", async () => {
    const { ctx } = makeCtx();
    const out = await call(ctx, "platform.designReviews.get", { params: { id: "aim_9999" } });
    expect(out.status).toBe(404);
    expect(out.body).toEqual({ error: "review_not_found", detail: "aim_9999" });
  });
});

describe("design-review-routes — approve", () => {
  it("200s a pending review and records the authenticated principal as the reviewer", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending" });
    const out = await call(ctx, "platform.designReviews.approve", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    const review = out.body["review"] as DesignReviewRecordLike;
    expect(review.reviewStatus).toBe("approved");
    expect(review.reviewedBy).toBe(REVIEWER);
    expect(store.approveCalls).toEqual([
      { id: seeded.id, input: { reviewedBy: REVIEWER, notes: null, selfApproval: "refused" } },
    ]);
    // The seed names a designer who is not the reviewer, so the 200 says two people looked.
    expect(out.body["fourEyes"]).toBe("distinct_principals");
  });

  it("ignores a body-supplied reviewedBy — attribution comes from the principal only", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed();
    const out = await call(ctx, "platform.designReviews.approve", {
      params: { id: seeded.id },
      body: { reviewedBy: "00000000-0000-4000-8000-00000000dead", notes: "lgtm" },
    });
    expect(out.status).toBe(200);
    expect(store.approveCalls[0]?.input.reviewedBy).toBe(REVIEWER);
    expect((out.body["review"] as DesignReviewRecordLike).reviewedBy).toBe(REVIEWER);
  });

  it("passes notes through to the store", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed();
    const out = await call(ctx, "platform.designReviews.approve", {
      params: { id: seeded.id },
      body: { notes: "schema looks safe" },
    });
    expect(store.approveCalls[0]?.input.notes).toBe("schema looks safe");
    expect((out.body["review"] as DesignReviewRecordLike).reviewNotes).toBe("schema looks safe");
  });

  it("400s notes longer than 2000 characters without touching the store", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed();
    const out = await call(ctx, "platform.designReviews.approve", {
      params: { id: seeded.id },
      body: { notes: "x".repeat(2001) },
    });
    expect(out.status).toBe(400);
    expect(out.body["error"]).toBe("invalid_request");
    expect(store.approveCalls).toHaveLength(0);
  });

  it("accepts notes of exactly 2000 characters", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed();
    const out = await call(ctx, "platform.designReviews.approve", {
      params: { id: seeded.id },
      body: { notes: "x".repeat(2000) },
    });
    expect(out.status).toBe(200);
    expect(store.approveCalls).toHaveLength(1);
  });

  it("409s approving anything that is not pending", async () => {
    for (const from of ["approved", "rejected", "not_required"] as const) {
      const { ctx, store } = makeCtx();
      const seeded = store.seed({ reviewStatus: from });
      const out = await call(ctx, "platform.designReviews.approve", { params: { id: seeded.id } });
      expect(out.status).toBe(409);
      expect(out.body).toEqual({ error: "illegal_transition", detail: `${from} -> approved` });
      expect(store.approveCalls).toHaveLength(0);
    }
  });

  it("404s approving a missing review", async () => {
    const { ctx, store } = makeCtx();
    const out = await call(ctx, "platform.designReviews.approve", { params: { id: "aim_9999" } });
    expect(out.status).toBe(404);
    expect(out.body["error"]).toBe("review_not_found");
    expect(store.approveCalls).toHaveLength(0);
  });
});

describe("design-review-routes — reject", () => {
  it("200s rejecting a pending review with the principal as reviewer", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending" });
    const out = await call(ctx, "platform.designReviews.reject", {
      params: { id: seeded.id },
      body: { notes: "PHI without an auditable trait" },
    });
    expect(out.status).toBe(200);
    expect((out.body["review"] as DesignReviewRecordLike).reviewStatus).toBe("rejected");
    expect(store.rejectCalls).toEqual([
      { id: seeded.id, input: { reviewedBy: REVIEWER, notes: "PHI without an auditable trait" } },
    ]);
  });

  it("200s rejecting an already-approved review — an operator can revoke an approval", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "approved", reviewedBy: REVIEWER });
    const out = await call(ctx, "platform.designReviews.reject", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    expect((out.body["review"] as DesignReviewRecordLike).reviewStatus).toBe("rejected");
    expect(store.rejectCalls).toHaveLength(1);
  });

  it("409s rejecting an already-rejected or not_required review", async () => {
    for (const from of ["rejected", "not_required"] as const) {
      const { ctx, store } = makeCtx();
      const seeded = store.seed({ reviewStatus: from });
      const out = await call(ctx, "platform.designReviews.reject", { params: { id: seeded.id } });
      expect(out.status).toBe(409);
      expect(out.body).toEqual({ error: "illegal_transition", detail: `${from} -> rejected` });
      expect(store.rejectCalls).toHaveLength(0);
    }
  });

  it("400s oversized notes on reject too", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed();
    const out = await call(ctx, "platform.designReviews.reject", {
      params: { id: seeded.id },
      body: { notes: "x".repeat(2001) },
    });
    expect(out.status).toBe(400);
    expect(store.rejectCalls).toHaveLength(0);
  });

  it("404s rejecting a missing review", async () => {
    const { ctx } = makeCtx();
    const out = await call(ctx, "platform.designReviews.reject", { params: { id: "aim_9999" } });
    expect(out.status).toBe(404);
  });

  it("supports the pending → approved → rejected → (409) sequence end to end", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending" });
    expect(
      (await call(ctx, "platform.designReviews.approve", { params: { id: seeded.id } })).status,
    ).toBe(200);
    expect(
      (await call(ctx, "platform.designReviews.reject", { params: { id: seeded.id } })).status,
    ).toBe(200);
    const again = await call(ctx, "platform.designReviews.reject", { params: { id: seeded.id } });
    expect(again.status).toBe(409);
    expect(again.body["detail"]).toBe("rejected -> rejected");
  });
});

describe("design-review-routes — decisions under concurrency and on an active manifest (ADR-0470)", () => {
  it("409s an approval that lost a race to a concurrent decision, rather than 404ing", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending" });
    // The route reads `pending`; by the time the store's UPDATE runs another reviewer has rejected.
    store.raceTo = "rejected";
    const out = await call(ctx, "platform.designReviews.approve", { params: { id: seeded.id } });
    expect(out.status).toBe(409);
    expect(out.body).toEqual({
      error: "illegal_transition",
      detail: "rejected -> approved",
      concurrent: true,
    });
    // The winner's decision stands; the loser wrote nothing.
    expect(store.records.get(seeded.id)?.reviewStatus).toBe("rejected");
    expect(store.records.get(seeded.id)?.reviewedBy).toBe(OTHER_REVIEWER);
  });

  it("409s the second of two approvals of one proposal", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending" });
    store.raceTo = "approved";
    const out = await call(ctx, "platform.designReviews.approve", { params: { id: seeded.id } });
    expect(out.status).toBe(409);
    expect(out.body["detail"]).toBe("approved -> approved");
    expect(out.body["concurrent"]).toBe(true);
  });

  it("still 404s a proposal that does not exist", async () => {
    const { ctx } = makeCtx();
    const out = await call(ctx, "platform.designReviews.approve", { params: { id: "aim_9999" } });
    expect(out.status).toBe(404);
    expect(out.body["error"]).toBe("review_not_found");
  });

  it("409s rejecting an approved manifest the tenant is already served, and moves nothing", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "approved", status: "active", reviewedBy: REVIEWER });
    const out = await call(ctx, "platform.designReviews.reject", { params: { id: seeded.id } });
    expect(out.status).toBe(409);
    expect(out.body).toEqual({ error: "manifest_active", detail: MANIFEST_ACTIVE_DETAIL });
    expect(MANIFEST_ACTIVE_DETAIL).toContain("activate a replacement");
    expect(store.rejectCalls).toHaveLength(0);
    expect(store.records.get(seeded.id)?.reviewStatus).toBe("approved");
    expect(store.records.get(seeded.id)?.status).toBe("active");
  });

  it("answers the store's manifest_active the same way when activation landed after the route read", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "approved", status: "draft", reviewedBy: REVIEWER });
    store.reject = async () => ({ kind: "manifest_active" });
    const out = await call(ctx, "platform.designReviews.reject", { params: { id: seeded.id } });
    expect(out.status).toBe(409);
    expect(out.body["error"]).toBe("manifest_active");
  });

  it("keeps the decidable source states in one map both layers read", () => {
    expect(REVIEW_DECISION_FROM).toEqual({
      approved: ["pending"],
      rejected: ["pending", "approved"],
    });
  });
});

describe("design-review-routes — four-eyes needs a person (ADR-0470)", () => {
  function asServiceAccount(seededId: string): HandlerInput {
    return {
      request: { query: {} } as never,
      route: {} as never,
      principal: {
        principalId: "00000000-0000-4000-8000-000000000000",
        tenantId: TENANT,
        principalKind: "service_account",
        authScheme: "api_key_header",
        grantedScopes: ["platform_admin"],
        mfaProofAgeSeconds: null,
        resolvedAt: "2026-06-01T00:00:00.000Z",
      } as ResolvedPrincipal,
      params: { id: seededId },
      parsedBody: null,
    };
  }

  it("403s an approval by a credential that names no person while self-approval is refused", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending" });
    const out = (await findHandler(
      ctx,
      "platform.designReviews.approve",
    )(asServiceAccount(seeded.id))) as JsonOut;
    expect(out.status).toBe(403);
    expect(out.body).toEqual({
      error: "four_eyes_unverifiable",
      detail: FOUR_EYES_UNVERIFIABLE_DETAIL,
    });
    expect(store.approveCalls).toHaveLength(0);
    expect(store.records.get(seeded.id)?.reviewStatus).toBe("pending");
  });

  it("admits the same credential when self-approval is permitted", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending" });
    const permitted: DesignReviewContext = { ...ctx, selfApproval: "permitted" };
    const out = (await findHandler(
      permitted,
      "platform.designReviews.approve",
    )(asServiceAccount(seeded.id))) as JsonOut;
    expect(out.status).toBe(200);
  });

  it("lets the same credential reject, which withholds nothing", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending" });
    const out = (await findHandler(
      ctx,
      "platform.designReviews.reject",
    )(asServiceAccount(seeded.id))) as JsonOut;
    expect(out.status).toBe(200);
  });
});

const STUB_VIEW: ManifestViewLike = {
  meta: { name: "Plumber CRM", slug: "acme/crm", version: "1.0.0", description: null },
  entities: [],
  relations: [],
  roles: [],
  counts: { entities: 2, fields: 0, roles: 0, relations: 0, sensitiveFields: 0, lifecycles: 0 },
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

describe("design-review-routes — schema projection", () => {
  it("includes the projected schema on get, built from the review's own manifest", async () => {
    const { ctx, store } = makeCtx();
    const projector = recordingProjector();
    const withSchema: DesignReviewContext = { ...ctx, projectSchema: projector.project };
    const seeded = store.seed();
    const out = await call(withSchema, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    expect(projector.calls).toEqual([MANIFEST]);
    expect(out.body["schema"]).toBe(STUB_VIEW);
  });

  it("keeps review + manifest + risk intact alongside the schema", async () => {
    const { ctx, store } = makeCtx();
    const projector = recordingProjector();
    const withSchema: DesignReviewContext = { ...ctx, projectSchema: projector.project };
    const seeded = store.seed();
    const out = await call(withSchema, "platform.designReviews.get", { params: { id: seeded.id } });
    const review = out.body["review"] as DesignReviewRecordLike;
    expect(review.id).toBe(seeded.id);
    expect(review.manifest).toEqual(MANIFEST);
    expect((out.body["risk"] as RiskReportLike).counts.entities).toBe(2);
    expect(Object.keys(out.body).sort()).toEqual(["labelCollisions", "review", "risk", "schema"]);
  });

  it("shows the reviewer what a revision dropped from the proposal it revises (ADR-0493)", async () => {
    const { ctx, store } = makeCtx();
    const base = store.seed({ manifest: DESIGN_EXAMPLE_MANIFEST, status: "active" });
    const dropped = JSON.parse(JSON.stringify(DESIGN_EXAMPLE_MANIFEST)) as {
      entities: { name: string }[];
    };
    dropped.entities = dropped.entities.filter((e) => e.name !== "ServiceVisit");
    const revised = store.seed({
      manifest: dropped as unknown as Record<string, unknown>,
      revisesId: base.id,
    });
    const out = await call(ctx, "platform.designReviews.get", { params: { id: revised.id } });
    expect(out.body["revision"]).toEqual({
      revisesId: base.id,
      base: { id: base.id, name: "Plumber CRM", status: "active" },
      removed: [{ kind: "entity", name: "ServiceVisit" }],
    });
  });

  it("does not compare a revision against another tenant's proposal of the same id", async () => {
    const { ctx, store } = makeCtx();
    const foreign = store.seed({ tenantId: OTHER_TENANT, manifest: DESIGN_EXAMPLE_MANIFEST });
    const revised = store.seed({ manifest: DESIGN_EXAMPLE_MANIFEST, revisesId: foreign.id });
    const out = await call(ctx, "platform.designReviews.get", { params: { id: revised.id } });
    expect(out.body["revision"]).toEqual({ revisesId: foreign.id, base: null, removed: null });
  });

  it("omits the schema key entirely when no projector is configured", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed();
    const out = await call(ctx, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    expect("schema" in out.body).toBe(false);
    expect(Object.keys(out.body).sort()).toEqual(["labelCollisions", "review", "risk"]);
  });

  it("leaves the list untouched — no manifest, no schema, projector never called", async () => {
    const { ctx, store } = makeCtx();
    const projector = recordingProjector();
    const withSchema: DesignReviewContext = { ...ctx, projectSchema: projector.project };
    store.seed();
    store.seed();
    const out = await call(withSchema, "platform.designReviews.list");
    expect(out.status).toBe(200);
    expect("schema" in out.body).toBe(false);
    for (const item of out.body["data"] as ReadonlyArray<Record<string, unknown>>) {
      expect("manifest" in item).toBe(false);
      expect("schema" in item).toBe(false);
      expect(item["risk"]).toBeDefined();
    }
    expect(projector.calls).toHaveLength(0);
  });

  it("does not project for a missing review — the 404 body is unchanged", async () => {
    const { ctx } = makeCtx();
    const projector = recordingProjector();
    const withSchema: DesignReviewContext = { ...ctx, projectSchema: projector.project };
    const out = await call(withSchema, "platform.designReviews.get", {
      params: { id: "aim_9999" },
    });
    expect(out.status).toBe(404);
    expect(out.body).toEqual({ error: "review_not_found", detail: "aim_9999" });
    expect(projector.calls).toHaveLength(0);
  });

  it("does not project behind a guard denial on get", async () => {
    const { ctx, store } = makeCtx();
    const projector = recordingProjector();
    const withSchema: DesignReviewContext = { ...ctx, projectSchema: projector.project };
    const seeded = store.seed();
    const unauth = await call(
      withSchema,
      "platform.designReviews.get",
      { params: { id: seeded.id } },
      null,
    );
    expect(unauth.status).toBe(401);
    const forbidden = await call(
      withSchema,
      "platform.designReviews.get",
      { params: { id: seeded.id } },
      "tenant_admin",
    );
    expect(forbidden.status).toBe(403);
    expect(projector.calls).toHaveLength(0);
  });

  it("leaves approve and reject responses free of a schema", async () => {
    const { ctx, store } = makeCtx();
    const projector = recordingProjector();
    const withSchema: DesignReviewContext = { ...ctx, projectSchema: projector.project };
    const seeded = store.seed({ reviewStatus: "pending" });
    const approved = await call(withSchema, "platform.designReviews.approve", {
      params: { id: seeded.id },
    });
    expect(approved.status).toBe(200);
    expect(Object.keys(approved.body)).toEqual(["review", "fourEyes"]);
    const rejected = await call(withSchema, "platform.designReviews.reject", {
      params: { id: seeded.id },
    });
    expect(rejected.status).toBe(200);
    expect(Object.keys(rejected.body)).toEqual(["review"]);
    expect(projector.calls).toHaveLength(0);
  });

  it("projects once per get call", async () => {
    const { ctx, store } = makeCtx();
    const projector = recordingProjector();
    const withSchema: DesignReviewContext = { ...ctx, projectSchema: projector.project };
    const seeded = store.seed();
    await call(withSchema, "platform.designReviews.get", { params: { id: seeded.id } });
    await call(withSchema, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(projector.calls).toHaveLength(2);
  });
});

const ACTIVE_MANIFEST: Record<string, unknown> = {
  meta: { slug: "acme/crm" },
  entities: [{ name: "Lead" }],
};

const STUB_DIFF: ManifestDiffViewLike = {
  comparable: true,
  impact: "additive",
  warnings: [],
  entitiesAdded: ["Deal"],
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
  sectionChanges: [
    {
      section: "entities",
      reach: "served",
      reachNote: "a change here alters what a request gets",
      keying: "named_array",
      presence: "present",
      membersKeyed: true,
      added: ["Deal"],
      removed: [],
      changed: [],
      countBefore: 1,
      countAfter: 2,
      mayWithhold: false,
    },
  ],
  counts: { added: 1, removed: 0, modified: 0, warnings: 0 },
};

/**
 * The mirror must cover every field the real view carries, which is the direction structural
 * assignability cannot check.
 *
 * Passing `diffManifests` as a `ManifestDiffer` already proves `ManifestDiffView` is assignable to
 * `ManifestDiffViewLike` — i.e. the real view has *at least* the mirror's fields. The other
 * direction is unchecked by construction, and that is how ADR-0388 added `sectionChanges` to the
 * view, to the web mirror and not to this one: the route's type stopped describing its own response
 * and `STUB_DIFF` above could omit the census while typechecking.
 *
 * `AssertNever` is the fence and an array of the `Exclude` would not be: `[]` is assignable to
 * `"sectionChanges"[]` just as it is to `never[]`, so a missing field would compile and the test
 * would pass. The constraint fails at the alias instead, naming the field. The assertion below only
 * gives the alias a reader.
 */
type AssertNever<T extends never> = T;
type UncoveredViewField = AssertNever<Exclude<keyof ManifestDiffView, keyof ManifestDiffViewLike>>;
const UNCOVERED_VIEW_FIELDS: UncoveredViewField[] = [];

/**
 * The same fence one level in, and it is a second fence rather than a tidier first one: the alias
 * above compares the two *views'* keys, so it is blind to everything inside an array. `reachNote`
 * proved it — the field landed on `ManifestSectionChange` one commit after this mirror was written
 * and `UncoveredViewField` stayed `never`, exactly as it had for `sectionChanges` itself one level
 * out. There is no generic way to walk a type's nested array elements, so each mirrored element
 * shape owes its own alias; this is the only one, because `sectionChanges` is the only field of
 * this mirror whose element the kernel owns.
 */
type UncoveredSectionChangeField = AssertNever<
  Exclude<
    keyof ManifestDiffView["sectionChanges"][number],
    keyof ManifestDiffViewLike["sectionChanges"][number]
  >
>;
const UNCOVERED_SECTION_CHANGE_FIELDS: UncoveredSectionChangeField[] = [];

describe("ManifestDiffViewLike", () => {
  it("declares every field the real diff view carries", () => {
    // The compile error above is the fence; this names it in the suite so a reader of the test list
    // knows the property is checked at all.
    expect(UNCOVERED_VIEW_FIELDS).toEqual([]);
  });

  it("declares every field a real section change carries", () => {
    expect(UNCOVERED_SECTION_CHANGE_FIELDS).toEqual([]);
  });
});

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

/** A principal whose own tenant differs from the proposal's — the platform reviewer case. */
function otherTenantInput(id: string): HandlerInput {
  return {
    request: { query: {} } as never,
    route: {} as never,
    principal: {
      principalId: REVIEWER,
      tenantId: OTHER_TENANT,
      principalKind: "user",
      authScheme: "api_key_header",
      grantedScopes: ["platform_admin"],
      mfaProofAgeSeconds: null,
      resolvedAt: "2026-06-01T00:00:00.000Z",
    } as ResolvedPrincipal,
    params: { id },
    parsedBody: null,
  };
}

describe("design-review-routes — activation diff", () => {
  it("includes the diff on get when both the differ and the active source are wired", async () => {
    const { ctx, store } = makeCtx();
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const withDiff: DesignReviewContext = {
      ...ctx,
      diffManifests: differ.diff,
      activeManifests: active.source,
    };
    const seeded = store.seed();
    const out = await call(withDiff, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    expect(out.body["diff"]).toBe(STUB_DIFF);
    expect(Object.keys(out.body).sort()).toEqual(["diff", "labelCollisions", "review", "risk"]);
  });

  it("serves the real differ's section census in the response body", async () => {
    // The route's own tests drive a stub, so the mirror being short of a field was invisible to all
    // of them: the view is passed by reference and serialized by own properties, so the bytes were
    // right while the type was wrong. This one wires the **real** `diffManifests` and asserts the
    // census reaches the body — the property that mirror drift makes unobservable.
    //
    // It needs its own fixtures, which is the point rather than an inconvenience: this file's
    // `MANIFEST` and `ACTIVE_MANIFEST` carry no `manifestVersion`, so the real differ refuses them
    // and answers `comparable: false` with every list empty. Written against those, this test
    // failed — a probe that had not parsed, which is the same trap three of the probes behind this
    // addendum walked into, so `comparable` is asserted first here for that reason.
    const { ctx, store } = makeCtx();
    const parseable = (names: readonly string[]): Record<string, unknown> => ({
      manifestVersion: "1.0",
      meta: { name: "Plumber CRM", slug: "acme/crm", version: "1.0.0" },
      entities: names.map((name) => ({
        name,
        fields: [{ name: "title", type: { kind: "text", maxLength: 80 }, required: true }],
      })),
    });
    const active = recordingActiveSource(parseable(["Lead"]));
    const withDiff: DesignReviewContext = {
      ...ctx,
      diffManifests,
      activeManifests: active.source,
    };
    const seeded = store.seed({ manifest: parseable(["Lead", "Deal"]) });
    const out = await call(withDiff, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    const diff = out.body["diff"] as ManifestDiffViewLike;
    expect(diff.comparable).toBe(true);
    expect(diff.sectionChanges.map((change) => change.section)).toEqual(["entities"]);
    expect(diff.sectionChanges[0]?.added).toEqual(["Deal"]);
    // And it survives JSON, which is what the wire does to it.
    expect(JSON.parse(JSON.stringify(diff))["sectionChanges"]).toHaveLength(1);
  });

  it("diffs the resolved active manifest against the review's own manifest", async () => {
    const { ctx, store } = makeCtx();
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const withDiff: DesignReviewContext = {
      ...ctx,
      diffManifests: differ.diff,
      activeManifests: active.source,
    };
    const seeded = store.seed();
    await call(withDiff, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(differ.calls).toEqual([{ active: ACTIVE_MANIFEST, next: MANIFEST }]);
  });

  it("resolves the active manifest for the review's tenant, not the caller's", async () => {
    const { ctx, store } = makeCtx();
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const withDiff: DesignReviewContext = {
      ...ctx,
      diffManifests: differ.diff,
      activeManifests: active.source,
    };
    const seeded = store.seed({ tenantId: OTHER_TENANT });
    const out = await call(withDiff, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    expect(active.asked).toEqual([OTHER_TENANT]);
  });

  it("ignores the reviewer's own tenant even when it differs from the proposal's", async () => {
    const { ctx, store } = makeCtx();
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const withDiff: DesignReviewContext = {
      ...ctx,
      diffManifests: differ.diff,
      activeManifests: active.source,
    };
    const seeded = store.seed({ tenantId: TENANT });
    const handler = findHandler(withDiff, "platform.designReviews.get");
    const out = (await handler(otherTenantInput(seeded.id))) as JsonOut;
    expect(out.status).toBe(200);
    expect(active.asked).toEqual([TENANT]);
    expect(active.asked).not.toContain(OTHER_TENANT);
  });

  it("passes a null active manifest through when the tenant has no live system yet", async () => {
    const { ctx, store } = makeCtx();
    const differ = recordingDiffer();
    const active = recordingActiveSource(null);
    const withDiff: DesignReviewContext = {
      ...ctx,
      diffManifests: differ.diff,
      activeManifests: active.source,
    };
    const seeded = store.seed();
    const out = await call(withDiff, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    expect(differ.calls).toEqual([{ active: null, next: MANIFEST }]);
  });

  it("still 200s when resolving the active manifest throws, and says the baseline was unreadable", async () => {
    const { ctx, store } = makeCtx();
    const differ = recordingDiffer();
    const active = recordingActiveSource(ACTIVE_MANIFEST, true);
    const withDiff: DesignReviewContext = {
      ...ctx,
      diffManifests: differ.diff,
      activeManifests: active.source,
    };
    const seeded = store.seed();
    const out = await call(withDiff, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    // Rewritten: this pinned the STUB_DIFF identity, i.e. a read failure passed through as an
    // ordinary null-active diff — which the page rendered as "This is the first system for this
    // tenant" for a tenant that has one.
    expect(out.body["diff"]).toEqual({ ...STUB_DIFF, baseline: "unreadable" });
    expect(differ.calls).toEqual([{ active: null, next: MANIFEST }]);
  });

  it("omits the diff key when only the differ is wired", async () => {
    const { ctx, store } = makeCtx();
    const differ = recordingDiffer();
    const withDiff: DesignReviewContext = { ...ctx, diffManifests: differ.diff };
    const seeded = store.seed();
    const out = await call(withDiff, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    expect("diff" in out.body).toBe(false);
    expect(Object.keys(out.body).sort()).toEqual(["labelCollisions", "review", "risk"]);
    expect(differ.calls).toHaveLength(0);
  });

  it("omits the diff key when only the active manifest source is wired", async () => {
    const { ctx, store } = makeCtx();
    const active = recordingActiveSource();
    const withDiff: DesignReviewContext = { ...ctx, activeManifests: active.source };
    const seeded = store.seed();
    const out = await call(withDiff, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    expect("diff" in out.body).toBe(false);
    expect(active.asked).toHaveLength(0);
  });

  it("does not diff for a missing review or behind a guard denial", async () => {
    const { ctx, store } = makeCtx();
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const withDiff: DesignReviewContext = {
      ...ctx,
      diffManifests: differ.diff,
      activeManifests: active.source,
    };
    const seeded = store.seed();
    const missing = await call(withDiff, "platform.designReviews.get", {
      params: { id: "aim_9999" },
    });
    expect(missing.status).toBe(404);
    const unauth = await call(
      withDiff,
      "platform.designReviews.get",
      { params: { id: seeded.id } },
      null,
    );
    expect(unauth.status).toBe(401);
    const forbidden = await call(
      withDiff,
      "platform.designReviews.get",
      { params: { id: seeded.id } },
      "tenant_admin",
    );
    expect(forbidden.status).toBe(403);
    expect(differ.calls).toHaveLength(0);
    expect(active.asked).toHaveLength(0);
  });

  it("leaves list, stats, approve, and reject free of a diff", async () => {
    const { ctx, store } = makeCtx();
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const withDiff: DesignReviewContext = {
      ...ctx,
      diffManifests: differ.diff,
      activeManifests: active.source,
    };
    const seeded = store.seed({ reviewStatus: "pending" });
    const list = await call(withDiff, "platform.designReviews.list");
    expect(Object.keys(list.body).sort()).toEqual(["data", "page"]);
    for (const item of list.body["data"] as ReadonlyArray<Record<string, unknown>>) {
      expect("diff" in item).toBe(false);
    }
    expect(Object.keys((await call(withDiff, "platform.designReviews.stats")).body)).toEqual([
      "counts",
    ]);
    const approved = await call(withDiff, "platform.designReviews.approve", {
      params: { id: seeded.id },
    });
    expect(Object.keys(approved.body)).toEqual(["review", "fourEyes"]);
    const rejected = await call(withDiff, "platform.designReviews.reject", {
      params: { id: seeded.id },
    });
    expect(Object.keys(rejected.body)).toEqual(["review"]);
    expect(differ.calls).toHaveLength(0);
    expect(active.asked).toHaveLength(0);
  });

  it("composes with the schema projection — both keys ride the same response", async () => {
    const { ctx, store } = makeCtx();
    const projector = recordingProjector();
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const full: DesignReviewContext = {
      ...ctx,
      projectSchema: projector.project,
      diffManifests: differ.diff,
      activeManifests: active.source,
    };
    const seeded = store.seed();
    const out = await call(full, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    expect(Object.keys(out.body).sort()).toEqual([
      "diff",
      "labelCollisions",
      "review",
      "risk",
      "schema",
    ]);
    expect(out.body["schema"]).toBe(STUB_VIEW);
    expect(out.body["diff"]).toBe(STUB_DIFF);
  });

  it("diffs once per get call", async () => {
    const { ctx, store } = makeCtx();
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const withDiff: DesignReviewContext = {
      ...ctx,
      diffManifests: differ.diff,
      activeManifests: active.source,
    };
    const seeded = store.seed();
    await call(withDiff, "platform.designReviews.get", { params: { id: seeded.id } });
    await call(withDiff, "platform.designReviews.get", { params: { id: seeded.id } });
    expect(differ.calls).toHaveLength(2);
    expect(active.asked).toEqual([TENANT, TENANT]);
  });
});

interface NotifierStub {
  readonly notify: DesignDecisionNotifier;
  readonly calls: DesignDecisionNoticeLike[];
}

function recordingNotifier(result: boolean | "throw" = true): NotifierStub {
  const calls: DesignDecisionNoticeLike[] = [];
  return {
    calls,
    notify: async (notice: DesignDecisionNoticeLike): Promise<boolean> => {
      calls.push(notice);
      if (result === "throw") throw new Error("dispatch store unreachable");
      return result;
    },
  };
}

describe("design-review-routes — decision notification", () => {
  it("notifies once on approve with the decided record's data", async () => {
    const { ctx, store } = makeCtx();
    const notifier = recordingNotifier();
    const withNotify: DesignReviewContext = { ...ctx, notifyDecision: notifier.notify };
    const seeded = store.seed({ reviewStatus: "pending", name: "Plumber CRM" });
    const out = await call(withNotify, "platform.designReviews.approve", {
      params: { id: seeded.id },
      body: { notes: "schema looks safe" },
    });
    expect(out.status).toBe(200);
    expect(notifier.calls).toEqual([
      {
        tenantId: TENANT,
        proposalId: seeded.id,
        proposalName: "Plumber CRM",
        decision: "approved",
        reviewedBy: REVIEWER,
        notes: "schema looks safe",
        decidedAt: "2026-06-02T00:00:00.000Z",
      },
    ]);
  });

  it("notifies with the REVIEW's tenant, not the reviewing principal's", async () => {
    const { ctx, store } = makeCtx();
    const notifier = recordingNotifier();
    const withNotify: DesignReviewContext = { ...ctx, notifyDecision: notifier.notify };
    const seeded = store.seed({ reviewStatus: "pending", tenantId: OTHER_TENANT });
    const handler = findHandler(withNotify, "platform.designReviews.approve");
    const out = (await handler(otherTenantInput(seeded.id))) as JsonOut;
    expect(out.status).toBe(200);
    expect(notifier.calls[0]?.tenantId).toBe(OTHER_TENANT);
    expect(notifier.calls[0]?.reviewedBy).toBe(REVIEWER);
  });

  it("notifies on reject with decision 'rejected' and a null notes when none were sent", async () => {
    const { ctx, store } = makeCtx();
    const notifier = recordingNotifier();
    const withNotify: DesignReviewContext = { ...ctx, notifyDecision: notifier.notify };
    const seeded = store.seed({ reviewStatus: "pending" });
    const out = await call(withNotify, "platform.designReviews.reject", {
      params: { id: seeded.id },
    });
    expect(out.status).toBe(200);
    expect(notifier.calls).toHaveLength(1);
    expect(notifier.calls[0]?.decision).toBe("rejected");
    expect(notifier.calls[0]?.notes).toBeNull();
    expect(notifier.calls[0]?.proposalId).toBe(seeded.id);
  });

  it("still 200s with an unchanged body when the notifier throws", async () => {
    const { ctx, store } = makeCtx();
    const notifier = recordingNotifier("throw");
    const errors: string[] = [];
    const withNotify: DesignReviewContext = {
      ...ctx,
      notifyDecision: notifier.notify,
      onNotifyError: (_err, proposalId) => errors.push(proposalId),
    };
    const seeded = store.seed({ reviewStatus: "pending" });
    const out = await call(withNotify, "platform.designReviews.approve", {
      params: { id: seeded.id },
    });
    expect(out.status).toBe(200);
    expect(Object.keys(out.body)).toEqual(["review", "fourEyes"]);
    expect((out.body["review"] as DesignReviewRecordLike).reviewStatus).toBe("approved");
    expect(errors).toEqual([seeded.id]);
  });

  it("swallows a throwing notifier even with no onNotifyError wired", async () => {
    const { ctx, store } = makeCtx();
    const withNotify: DesignReviewContext = {
      ...ctx,
      notifyDecision: recordingNotifier("throw").notify,
    };
    const seeded = store.seed({ reviewStatus: "pending" });
    const out = await call(withNotify, "platform.designReviews.reject", {
      params: { id: seeded.id },
    });
    expect(out.status).toBe(200);
    expect((out.body["review"] as DesignReviewRecordLike).reviewStatus).toBe("rejected");
  });

  it("200s unchanged when the notifier reports the notice was already recorded", async () => {
    const { ctx, store } = makeCtx();
    const notifier = recordingNotifier(false);
    const withNotify: DesignReviewContext = { ...ctx, notifyDecision: notifier.notify };
    const seeded = store.seed({ reviewStatus: "pending" });
    const out = await call(withNotify, "platform.designReviews.approve", {
      params: { id: seeded.id },
    });
    expect(out.status).toBe(200);
    expect(Object.keys(out.body)).toEqual(["review", "fourEyes"]);
    expect(notifier.calls).toHaveLength(1);
  });

  it("changes nothing when no notifier is configured", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending" });
    const out = await call(ctx, "platform.designReviews.approve", { params: { id: seeded.id } });
    expect(out.status).toBe(200);
    expect(Object.keys(out.body)).toEqual(["review", "fourEyes"]);
    expect((out.body["review"] as DesignReviewRecordLike).reviewStatus).toBe("approved");
  });

  it("does not notify on a 404", async () => {
    const { ctx } = makeCtx();
    const notifier = recordingNotifier();
    const withNotify: DesignReviewContext = { ...ctx, notifyDecision: notifier.notify };
    expect(
      (await call(withNotify, "platform.designReviews.approve", { params: { id: "aim_9999" } }))
        .status,
    ).toBe(404);
    expect(
      (await call(withNotify, "platform.designReviews.reject", { params: { id: "aim_9999" } }))
        .status,
    ).toBe(404);
    expect(notifier.calls).toHaveLength(0);
  });

  it("does not notify on a 409 illegal transition", async () => {
    const { ctx, store } = makeCtx();
    const notifier = recordingNotifier();
    const withNotify: DesignReviewContext = { ...ctx, notifyDecision: notifier.notify };
    const seeded = store.seed({ reviewStatus: "rejected" });
    const out = await call(withNotify, "platform.designReviews.approve", {
      params: { id: seeded.id },
    });
    expect(out.status).toBe(409);
    expect(notifier.calls).toHaveLength(0);
  });

  it("does not notify behind a guard denial or an invalid body", async () => {
    const { ctx, store } = makeCtx();
    const notifier = recordingNotifier();
    const withNotify: DesignReviewContext = { ...ctx, notifyDecision: notifier.notify };
    const seeded = store.seed({ reviewStatus: "pending" });
    expect(
      (
        await call(
          withNotify,
          "platform.designReviews.approve",
          { params: { id: seeded.id } },
          null,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await call(
          withNotify,
          "platform.designReviews.approve",
          { params: { id: seeded.id } },
          "tenant_admin",
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(withNotify, "platform.designReviews.approve", {
          params: { id: seeded.id },
          body: { notes: "x".repeat(2001) },
        })
      ).status,
    ).toBe(400);
    expect(notifier.calls).toHaveLength(0);
  });
});

describe("design-review-routes — four-eyes", () => {
  function asDesigner(seededId: string): HandlerInput {
    return {
      request: { query: {} } as never,
      route: {} as never,
      principal: {
        principalId: DESIGNER,
        tenantId: TENANT,
        principalKind: "user",
        authScheme: "api_key_header",
        grantedScopes: ["platform_admin"],
        mfaProofAgeSeconds: null,
        resolvedAt: "2026-06-01T00:00:00.000Z",
      } as ResolvedPrincipal,
      params: { id: seededId },
      parsedBody: null,
    };
  }

  it("403s an approval by the principal that requested the design, before the store is asked", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending" });
    const out = (await findHandler(
      ctx,
      "platform.designReviews.approve",
    )(asDesigner(seeded.id))) as JsonOut;
    expect(out.status).toBe(403);
    expect(out.body["error"]).toBe("designer_cannot_approve");
    expect(store.approveCalls).toHaveLength(0);
    expect(store.records.get(seeded.id)?.reviewStatus).toBe("pending");
  });

  it("lets the designer reject their own design, which withholds nothing", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending" });
    const out = (await findHandler(
      ctx,
      "platform.designReviews.reject",
    )(asDesigner(seeded.id))) as JsonOut;
    expect(out.status).toBe(200);
    expect(Object.keys(out.body)).toEqual(["review"]);
  });

  it("admits the designer's approval when self-approval is permitted, and records it as such", async () => {
    const { ctx, store } = makeCtx();
    const permitted: DesignReviewContext = { ...ctx, selfApproval: "permitted" };
    const seeded = store.seed({ reviewStatus: "pending" });
    const out = (await findHandler(
      permitted,
      "platform.designReviews.approve",
    )(asDesigner(seeded.id))) as JsonOut;
    expect(out.status).toBe(200);
    expect(out.body["fourEyes"]).toBe("self_approved");
    expect(store.approveCalls[0]?.input.selfApproval).toBe("permitted");
  });

  it("admits an approval of a proposal with no recorded designer and says so rather than claiming two people", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending", designedBy: null });
    const out = (await findHandler(
      ctx,
      "platform.designReviews.approve",
    )(asDesigner(seeded.id))) as JsonOut;
    expect(out.status).toBe(200);
    expect(out.body["fourEyes"]).toBe("designer_unrecorded");
  });

  it("answers the store's own refusal with the same 403, so the second layer is not a 500", async () => {
    const { ctx, store } = makeCtx();
    const seeded = store.seed({ reviewStatus: "pending", designedBy: null });
    store.approve = async (id) => {
      throw new DesignerCannotApproveError(id);
    };
    const out = await call(ctx, "platform.designReviews.approve", { params: { id: seeded.id } });
    expect(out.status).toBe(403);
    expect(out.body["error"]).toBe("designer_cannot_approve");
  });

  it("classifies the two principals of an approval", () => {
    expect(fourEyesOutcome(null, "a")).toBe("designer_unrecorded");
    expect(fourEyesOutcome("a", "a")).toBe("self_approved");
    expect(fourEyesOutcome("a", "b")).toBe("distinct_principals");
    expect(new Set(FOUR_EYES_OUTCOMES).size).toBe(3);
  });

  it("says the policy at boot either way, louder when it is off", () => {
    const on = formatFourEyesLine("refused");
    expect(on.level).toBe("info");
    expect(on.line).toContain("designer_cannot_approve");
    const off = formatFourEyesLine("permitted");
    expect(off.level).toBe("warn");
    expect(off.line).toContain("--allow-design-self-approval");
  });
});

describe("diffFragment — lineage", () => {
  const DEPLOYMENT: Record<string, unknown> = {
    meta: { slug: "operate-erp/core" },
    entities: [{ name: "Account" }],
  };
  const RESOLVED: Record<string, unknown> = {
    meta: { slug: "acme/crm" },
    entities: [{ name: "Account" }, { name: "Lead" }],
  };

  function lineage(
    fail: "never" | "next" | "active" = "never",
  ): DiffLineageLike & { resolved: unknown[] } {
    const resolved: unknown[] = [];
    return {
      resolved,
      deploymentManifest: DEPLOYMENT,
      async resolve(manifest: Record<string, unknown>): Promise<Record<string, unknown>> {
        resolved.push(manifest);
        if (fail === "next" && manifest === MANIFEST) throw new Error("extends unknown parent 'x'");
        if (fail === "active" && manifest === ACTIVE_MANIFEST) throw new Error("cannot compose");
        return manifest === MANIFEST ? RESOLVED : { ...manifest, resolved: true };
      },
    };
  }

  it("compares a first activation against the deployment's manifest, both sides served", async () => {
    // Before: `diffManifests(null, next)` — no diff at all for the activation that decides whether a
    // design extends the pack or replaces it.
    const differ = recordingDiffer();
    const out = await diffFragment(
      differ.diff,
      recordingActiveSource(null).source,
      TENANT,
      MANIFEST,
      lineage(),
    );
    expect(differ.calls).toEqual([{ active: DEPLOYMENT, next: RESOLVED }]);
    expect(out.diff?.baseline).toBe("deployment_manifest");
  });

  it("composes both sides when the tenant has a live manifest", async () => {
    const differ = recordingDiffer();
    const out = await diffFragment(
      differ.diff,
      recordingActiveSource().source,
      TENANT,
      MANIFEST,
      lineage(),
    );
    expect(differ.calls).toEqual([
      { active: { ...ACTIVE_MANIFEST, resolved: true }, next: RESOLVED },
    ]);
    expect(out.diff?.baseline).toBe("active_manifest");
  });

  it("compares stored against stored, with a warning, when the live manifest no longer composes", async () => {
    // This compared the stored live manifest with the *composed* proposal, so every inherited
    // entity read as added — on erp-core 51 entities and 377 grant warnings, with no warning that
    // the two sides were composed differently.
    const differ = recordingDiffer();
    const out = await diffFragment(
      differ.diff,
      recordingActiveSource().source,
      TENANT,
      MANIFEST,
      lineage("active"),
    );
    expect(differ.calls).toEqual([{ active: ACTIVE_MANIFEST, next: MANIFEST }]);
    expect(out.diff?.baseline).toBe("active_manifest");
    expect(out.diff?.impact).toBe("breaking");
    expect(out.diff?.warnings[0]?.code).toBe("lineage_unresolved");
    expect(out.diff?.warnings[0]?.message).toContain("live manifest cannot be composed");
    expect(out.diff?.warnings[0]?.message).toContain("cannot compose");
  });

  it("compares stored against stored when the proposal does not compose and a live manifest exists", async () => {
    const differ = recordingDiffer();
    const out = await diffFragment(
      differ.diff,
      recordingActiveSource().source,
      TENANT,
      MANIFEST,
      lineage("next"),
    );
    expect(differ.calls).toEqual([{ active: ACTIVE_MANIFEST, next: MANIFEST }]);
    expect(out.diff?.warnings[0]?.code).toBe("lineage_unresolved");
    expect(out.diff?.warnings[0]?.message).toContain("between the two manifests as stored");
  });

  it("warns, breaking, when the proposal's own lineage cannot be composed", async () => {
    const differ = recordingDiffer();
    const out = await diffFragment(
      differ.diff,
      recordingActiveSource(null).source,
      TENANT,
      MANIFEST,
      lineage("next"),
    );
    expect(differ.calls).toEqual([{ active: DEPLOYMENT, next: MANIFEST }]);
    expect(out.diff?.impact).toBe("breaking");
    expect(out.diff?.warnings[0]?.code).toBe("lineage_unresolved");
    expect(out.diff?.warnings[0]?.message).toContain("extends unknown parent");
    expect(out.diff?.counts.warnings).toBe(STUB_DIFF.counts.warnings + 1);
  });

  it("keeps the unlined behaviour when no lineage is wired", async () => {
    const differ = recordingDiffer();
    const out = await diffFragment(
      differ.diff,
      recordingActiveSource(null).source,
      TENANT,
      MANIFEST,
    );
    expect(differ.calls).toEqual([{ active: null, next: MANIFEST }]);
    expect(out.diff).toBe(STUB_DIFF);
  });

  it("reaches the route: get passes the context's lineage", async () => {
    const { ctx, store } = makeCtx();
    const differ = recordingDiffer();
    const withLineage: DesignReviewContext = {
      ...ctx,
      diffManifests: differ.diff,
      activeManifests: recordingActiveSource(null).source,
      diffLineage: lineage(),
    };
    const seeded = store.seed();
    const out = await call(withLineage, "platform.designReviews.get", {
      params: { id: seeded.id },
    });
    expect((out.body["diff"] as ManifestDiffViewLike).baseline).toBe("deployment_manifest");
  });
});

describe("design-review-routes — plain-language change summary (ADR-0494)", () => {
  it("says the diff it computed, given the review's own manifest", async () => {
    const { ctx, store } = makeCtx();
    const differ = recordingDiffer();
    const active = recordingActiveSource();
    const seen: { diff: unknown; manifest: unknown }[] = [];
    const withSummary: DesignReviewContext = {
      ...ctx,
      diffManifests: differ.diff,
      activeManifests: active.source,
      summarizeChanges: (diff, manifest) => {
        seen.push({ diff, manifest });
        return { headline: "said" };
      },
    };
    const seeded = store.seed();
    const out = await call(withSummary, "platform.designReviews.get", {
      params: { id: seeded.id },
    });
    expect(out.status).toBe(200);
    expect(out.body["changeSummary"]).toEqual({ headline: "said" });
    expect(seen).toEqual([{ diff: STUB_DIFF, manifest: MANIFEST }]);
  });

  it("omits the summary when there is no diff to say it from", async () => {
    const { ctx, store } = makeCtx();
    let asked = 0;
    const withSummary: DesignReviewContext = {
      ...ctx,
      summarizeChanges: () => {
        asked += 1;
        return {};
      },
    };
    const seeded = store.seed();
    const out = await call(withSummary, "platform.designReviews.get", {
      params: { id: seeded.id },
    });
    expect("changeSummary" in out.body).toBe(false);
    expect(asked).toBe(0);
  });
});
