import type { CompletionChunk, CompletionRequest } from "@crossengin/ai-providers";
import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import { buildAiAssist, type AiActionEvent, type AiAssistOptions } from "./ai-assist.js";
import type { DesignCompletionProvider } from "./ai-design.js";
import {
  DESIGN_NARRATIVE_MAX_FACT_CHARS,
  DESIGN_NARRATIVE_REFUSALS,
  DESIGN_NARRATIVE_SYSTEM_PROMPT,
  REVIEWER_NARRATIVE_REFUSALS,
  TENANT_NARRATIVE_REFUSALS,
  buildDesignNarrativeRoutes,
  designNarrativeFacts,
  formatDesignNarrative,
  type DesignNarrativeContext,
  type NarrativeAudience,
  type NarrativeProposal,
} from "./design-change-narrative.js";
import { summarizeDesignChanges, type DesignChangeSummary } from "./design-change-summary.js";
import { EMPTY_DIFF_VIEW } from "./manifest-diff.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER_TENANT = "22222222-2222-4222-8222-222222222222";
const PERSON = "33333333-3333-4333-8333-333333333333";
const PRICING = { inputPerMillionTokens: 1, outputPerMillionTokens: 2 };
const SECRET_MANIFEST_MARKER = "manifest-body-must-not-reach-the-model";

const PROPOSAL: NarrativeProposal = {
  id: "prop_1",
  tenantId: OTHER_TENANT,
  manifest: { manifestVersion: "1.0", meta: { description: SECRET_MANIFEST_MARKER } },
};

const SUMMARY: DesignChangeSummary = summarizeDesignChanges({
  diff: {
    ...EMPTY_DIFF_VIEW,
    comparable: true,
    impact: "breaking",
    baseline: "active_manifest",
    entitiesAdded: ["Rental"],
    entitiesRemoved: ["Asset"],
  },
});

const text = (t: string): CompletionChunk => ({ kind: "text", text: t }) as CompletionChunk;
const usageFinal = (cost: number): CompletionChunk =>
  ({ kind: "usage_final", usage: { inputTokens: 10, outputTokens: 20, cost } }) as CompletionChunk;

function provider(
  chunks: readonly CompletionChunk[],
  seen: CompletionRequest[],
): DesignCompletionProvider {
  return {
    pricing: PRICING,
    async *complete(req: CompletionRequest): AsyncIterable<CompletionChunk> {
      seen.push(req);
      for (const c of chunks) yield c;
    },
  };
}

interface Harness {
  readonly ctx: DesignNarrativeContext;
  readonly seen: CompletionRequest[];
  readonly recorded: AiActionEvent[];
  readonly audiences: NarrativeAudience[];
}

function harness(
  over: {
    chunks?: readonly CompletionChunk[];
    assist?: Partial<AiAssistOptions> | null;
    record?: "ok" | "throws" | null;
  } = {},
): Harness {
  const seen: CompletionRequest[] = [];
  const recorded: AiActionEvent[] = [];
  const audiences: NarrativeAudience[] = [];
  const assist =
    over.assist === null
      ? null
      : buildAiAssist({
          provider: provider(
            over.chunks ?? [text("Removes Asset and adds Rental."), usageFinal(0.0001)],
            seen,
          ),
          providerLabel: "local",
          model: "test-model",
          endpoint: "self_hosted",
          tenantPseudonymFor: null,
          ...(over.assist ?? {}),
        });
  const record =
    over.record === null
      ? null
      : async (event: AiActionEvent): Promise<void> => {
          if (over.record === "throws") throw new Error("audit down");
          recorded.push(event);
        };
  const ctx: DesignNarrativeContext = {
    assist,
    record,
    principalRoles: (p: ResolvedPrincipal | null) => ({
      primaryRole: p?.grantedScopes[0] ?? "anon",
    }),
    summaryFor: async (_proposal, audience) => {
      audiences.push(audience);
      return SUMMARY;
    },
    reviewer: {
      roles: new Set(["platform_admin"]),
      getById: async (id) => (id === PROPOSAL.id ? PROPOSAL : null),
    },
    tenant: {
      roles: new Set(["erp_admin"]),
      getById: async (tenantId, id) =>
        tenantId === TENANT && id === PROPOSAL.id ? { ...PROPOSAL, tenantId } : null,
    },
  };
  return { ctx, seen, recorded, audiences };
}

function principal(role: string, kind: "user" | "service_account" = "user"): ResolvedPrincipal {
  return {
    principalId: PERSON,
    tenantId: TENANT,
    principalKind: kind,
    authScheme: "bearer_jwt",
    grantedScopes: [role],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-01T00:00:00.000Z",
  } as ResolvedPrincipal;
}

function call(
  h: Harness,
  op: string,
  who: ResolvedPrincipal | null,
  id = PROPOSAL.id,
): Promise<HandlerOutput> {
  const route = buildDesignNarrativeRoutes(h.ctx).find((r) => r.route.operationId === op);
  if (route === undefined) throw new Error(`no route ${op}`);
  const handler: Handler = route.handler;
  const input: HandlerInput = {
    request: { query: {} } as never,
    route: {} as never,
    principal: who,
    params: { id },
    parsedBody: null,
  };
  return handler(input) as Promise<HandlerOutput>;
}

type Json = { status: number; body: Record<string, unknown> };
const REVIEWER = "platform.designReviews.narrative";
const TENANT_OP = "ai.manifests.narrative";

describe("design narrative routes", () => {
  it("writes the paragraph from the summary's facts, never the manifest, and labels it AI-written", async () => {
    const h = harness();
    const out = (await call(h, REVIEWER, principal("platform_admin"))) as Json;
    expect(out.status).toBe(200);
    expect(out.body["narrative"]).toEqual({
      text: "Removes Asset and adds Rental.",
      aiWritten: true,
      writtenFrom: "summary_facts",
      providerLabel: "local",
      model: "test-model",
    });
    expect(out.body["changeSummary"]).toBe(SUMMARY);
    const prompt = h.seen[0]?.messages.map((m) => m.content).join("\n") ?? "";
    expect(h.seen[0]?.messages[0]?.content).toBe(DESIGN_NARRATIVE_SYSTEM_PROMPT);
    expect(prompt).toContain("Removes 1 record type (Asset)");
    expect(prompt).not.toContain(SECRET_MANIFEST_MARKER);
    // The proposal's tenant answers residency, month and audit scope, not the reviewer's.
    expect(h.seen[0]?.tenantId).toBe(OTHER_TENANT);
    expect(h.audiences).toEqual(["reviewer"]);
  });

  it("records the call, naming the person and the model and no content, before answering", async () => {
    const h = harness();
    await call(h, TENANT_OP, principal("erp_admin"));
    expect(h.recorded).toEqual([
      {
        feature: "design_summary",
        tenantId: TENANT,
        principalId: PERSON,
        outcome: "answered",
        providerLabel: "local",
        model: "test-model",
        usage: { inputTokens: 10, outputTokens: 20, cost: 0.0001 },
        entity: "ManifestProposal",
        entityId: PROPOSAL.id,
      },
    ]);
    expect(h.audiences).toEqual(["tenant"]);
  });

  it("refuses to serve an answer it could not record", async () => {
    const out = (await call(
      harness({ record: "throws" }),
      TENANT_OP,
      principal("erp_admin"),
    )) as Json;
    expect(out).toMatchObject({ status: 503, body: { error: "ai_action_unrecorded" } });
  });

  it("makes no call without an audit trail or a provider, each by name", async () => {
    const noAudit = harness({ record: null });
    expect(await call(noAudit, TENANT_OP, principal("erp_admin"))).toMatchObject({
      status: 503,
      body: { error: "ai_audit_unavailable" },
    });
    expect(noAudit.seen).toHaveLength(0);
    expect(await call(harness({ assist: null }), TENANT_OP, principal("erp_admin"))).toMatchObject({
      status: 503,
      body: { error: "ai_unavailable" },
    });
  });

  it("acts only as a signed-in person with the route's role", async () => {
    const h = harness();
    expect(await call(h, TENANT_OP, null)).toMatchObject({ status: 401 });
    expect(await call(h, TENANT_OP, principal("platform_admin"))).toMatchObject({
      status: 403,
      body: { error: "forbidden" },
    });
    expect(await call(h, TENANT_OP, principal("erp_admin", "service_account"))).toMatchObject({
      status: 403,
      body: { error: "principal_names_no_person" },
    });
    expect(h.seen).toHaveLength(0);
    expect(h.recorded).toHaveLength(0);
  });

  it("answers a missing proposal with 404 and asks nothing", async () => {
    const h = harness();
    expect(await call(h, TENANT_OP, principal("erp_admin"), "prop_missing")).toMatchObject({
      status: 404,
    });
    expect(await call(h, REVIEWER, principal("platform_admin"), "prop_missing")).toMatchObject({
      status: 404,
    });
    expect(h.seen).toHaveLength(0);
  });

  it("turns a refused call into its named refusal and still records it", async () => {
    const h = harness({
      assist: {
        providerAdmission: async () => ({
          allowed: false,
          refusal: { decision: "forbidden", detail: "EU only" },
        }),
      },
    });
    const out = (await call(h, TENANT_OP, principal("erp_admin"))) as Json;
    expect(out.status).toBe(403);
    expect(h.seen).toHaveLength(0);
    expect(h.recorded.map((r) => r.outcome)).toEqual(["residency_refused"]);

    const ceiling = harness({ assist: { ceilings: { design_summary: 0.000001 } } });
    const refused = (await call(ceiling, TENANT_OP, principal("erp_admin"))) as Json;
    expect(refused).toMatchObject({ status: 422, body: { error: "request_cost_ceiling" } });
    expect(ceiling.recorded.map((r) => r.outcome)).toEqual(["request_cost_ceiling"]);
  });

  it("refuses an empty answer rather than serving a blank paragraph", async () => {
    const out = (await call(
      harness({ chunks: [text("   "), usageFinal(0.0001)] }),
      TENANT_OP,
      principal("erp_admin"),
    )) as Json;
    expect(out).toMatchObject({ status: 502, body: { error: "narrative_empty" } });
  });

  it("declares each route's refusals, the tenant route's 400 and 404 and the reviewer's own 404 (ADR-0559)", () => {
    for (const refusal of DESIGN_NARRATIVE_REFUSALS)
      expect(["403", "422", "503"]).toContain(refusal.status);
    const routes = buildDesignNarrativeRoutes(harness().ctx);
    expect(routes.map((r) => r.route.operationId)).toEqual([REVIEWER, TENANT_OP]);
    expect(routes[0]!.refusals).toBe(REVIEWER_NARRATIVE_REFUSALS);
    expect(routes[1]!.refusals).toBe(TENANT_NARRATIVE_REFUSALS);
    const own = (list: readonly { status: string; code: string }[]) =>
      list
        .filter((r) => !DESIGN_NARRATIVE_REFUSALS.some((d) => d.code === r.code))
        .map((r) => `${r.status} ${r.code}`);
    expect(own(REVIEWER_NARRATIVE_REFUSALS)).toEqual(["404 review_not_found"]);
    expect(own(TENANT_NARRATIVE_REFUSALS)).toEqual([
      "400 tenant_required",
      "404 proposal_not_found",
    ]);
  });

  it("mounts only the halves it is given and says which at boot", () => {
    const { reviewer: _r, ...tenantOnly } = harness().ctx;
    expect(buildDesignNarrativeRoutes(tenantOnly).map((r) => r.route.operationId)).toEqual([
      TENANT_OP,
    ]);
    expect(formatDesignNarrative(tenantOnly)).toContain(
      "AI paragraph (tenant): on request, at most $0.100 a call",
    );
    expect(formatDesignNarrative({ ...tenantOnly, assist: null })).toContain("503 ai_unavailable");
  });
});

describe("designNarrativeFacts", () => {
  it("groups the facts as the page does and keeps the leading ones when it has to cut", () => {
    const many = summarizeDesignChanges({
      diff: {
        ...EMPTY_DIFF_VIEW,
        comparable: true,
        impact: "breaking",
        baseline: "active_manifest",
        entitiesRemoved: ["Asset"],
        fieldChanges: Array.from({ length: 600 }, (_, i) => ({
          entity: `E${String(i)}`,
          field: "notes_field_with_a_long_name",
          change: "added",
          from: null,
          to: "text",
        })),
      },
    });
    const facts = designNarrativeFacts(many);
    expect(facts.length).toBeLessThanOrEqual(DESIGN_NARRATIVE_MAX_FACT_CHARS + 200);
    expect(facts).toContain(
      "Facts that take something away or need care:\n- Removes 1 record type (Asset)",
    );
    expect(facts).toMatch(/\(\d+ further facts are not listed here; say that there are more\.\)$/);
  });
});
