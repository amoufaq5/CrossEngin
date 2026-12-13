import type { CompletionChunk, CompletionRequest } from "@crossengin/ai-providers";
import { describe, expect, it } from "vitest";
import {
  AI_ASSIST_AUDIT_OPERATION,
  AI_ASSIST_DEFAULT_MAX_REQUEST_DOLLARS,
  AI_ASSIST_FEATURES,
  AI_ASSIST_REFUSALS,
  AI_ASSIST_REFUSAL_STATUS,
  AiFeatureCeilingInvalid,
  aiAssistRefusalOutput,
  buildAiActionRecorder,
  buildAiAssist,
  formatAiAssist,
  parseAiFeatureCeilings,
  type AiAssistOptions,
} from "./ai-assist.js";
import type { DesignCompletionProvider, DesignerBudget } from "./ai-design.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const PRICING = { inputPerMillionTokens: 1, outputPerMillionTokens: 2 };

function provider(
  chunks: readonly CompletionChunk[],
  opts: { priced?: boolean; throwAfter?: number; seen?: CompletionRequest[] } = {},
): DesignCompletionProvider {
  const p: DesignCompletionProvider = {
    ...(opts.priced === false ? {} : { pricing: PRICING }),
    async *complete(req: CompletionRequest): AsyncIterable<CompletionChunk> {
      opts.seen?.push(req);
      let n = 0;
      for (const c of chunks) {
        if (opts.throwAfter !== undefined && n >= opts.throwAfter) throw new Error("https://internal.example/boom");
        n += 1;
        yield c;
      }
    },
  };
  return p;
}

const text = (t: string): CompletionChunk => ({ kind: "text", text: t }) as CompletionChunk;
const usageFinal = (cost: number): CompletionChunk =>
  ({ kind: "usage_final", usage: { inputTokens: 10, outputTokens: 20, cost } }) as CompletionChunk;

function budget(opts: { refuse?: boolean; throws?: boolean } = {}): DesignerBudget & {
  settled: number[];
  reserved: number[];
} {
  const settled: number[] = [];
  const reserved: number[] = [];
  return {
    settled,
    reserved,
    async reserve(_tenant: string, dollars: number) {
      if (opts.throws === true) throw new Error("ledger down");
      if (opts.refuse === true) return null;
      reserved.push(dollars);
      return { dollars, settle: async (actual: number) => void settled.push(actual) };
    },
  };
}

function assist(over: Partial<AiAssistOptions> = {}) {
  return buildAiAssist({
    provider: provider([text('{"a":1}'), usageFinal(0.001)]),
    providerLabel: "local/test",
    model: "test",
    endpoint: "self_hosted",
    tenantPseudonymFor: null,
    ...over,
  });
}

const REQ = {
  feature: "record_query" as const,
  tenantId: TENANT,
  system: "sys",
  user: "question",
  maxOutputTokens: 200,
  maxResponseChars: 1000,
  jsonMode: true,
};

describe("the feature vocabulary", () => {
  it("gives every feature a default ceiling and an audit operation", () => {
    for (const f of AI_ASSIST_FEATURES) {
      expect(AI_ASSIST_DEFAULT_MAX_REQUEST_DOLLARS[f]).toBeGreaterThan(0);
      expect(AI_ASSIST_AUDIT_OPERATION[f]).toBe(`ai.${f}`);
    }
  });

  it("maps every refusal to a status", () => {
    for (const r of AI_ASSIST_REFUSALS) expect(AI_ASSIST_REFUSAL_STATUS[r]).toBeGreaterThanOrEqual(400);
  });
});

describe("parseAiFeatureCeilings", () => {
  it("reads feature=usd pairs", () => {
    expect(parseAiFeatureCeilings(["record_query=0.2", "import_mapping=1"])).toEqual({
      record_query: 0.2,
      import_mapping: 1,
    });
  });

  it.each([
    ["record_query", "expected <feature>=<usd>"],
    ["nope=1", "unknown feature"],
    ["record_query=abc", "not a dollar amount"],
    ["record_query=0", "outside"],
    ["record_query=1000", "outside"],
  ])("refuses %s", (raw, message) => {
    expect(() => parseAiFeatureCeilings([raw])).toThrow(AiFeatureCeilingInvalid);
    expect(() => parseAiFeatureCeilings([raw])).toThrow(message);
  });

  it("refuses a repeated feature rather than letting argv order decide", () => {
    expect(() => parseAiFeatureCeilings(["record_query=1", "record_query=2"])).toThrow("given twice");
  });
});

describe("buildAiAssist", () => {
  it("answers the model's text and settles the reservation with the provider's cost", async () => {
    const b = budget();
    const result = await assist({ budget: b }).complete(REQ);
    expect(result).toMatchObject({ ok: true, text: '{"a":1}', providerLabel: "local/test" });
    expect(b.reserved).toHaveLength(1);
    expect(b.settled).toEqual([0.001]);
  });

  it("sends the pseudonym and never the tenant id in its place when one is configured", async () => {
    const seen: CompletionRequest[] = [];
    await assist({
      provider: provider([text("{}")], { seen }),
      tenantPseudonymFor: () => "ctp_00000000000000000000000000000000",
    }).complete(REQ);
    expect(seen[0]?.tenantPseudonym).toBe("ctp_00000000000000000000000000000000");
  });

  it("refuses before any call when the provider publishes no price", async () => {
    const seen: CompletionRequest[] = [];
    const result = await assist({ provider: provider([text("{}")], { priced: false, seen }) }).complete(REQ);
    expect(result).toMatchObject({ ok: false, refusal: "provider_unpriced" });
    expect(seen).toHaveLength(0);
  });

  it("refuses a request whose estimate exceeds its feature's ceiling, sending nothing", async () => {
    const seen: CompletionRequest[] = [];
    const result = await assist({
      provider: provider([text("{}")], { seen }),
      ceilings: { record_query: 0.001 },
    }).complete({ ...REQ, maxOutputTokens: 100_000 });
    expect(result).toMatchObject({ ok: false, refusal: "request_cost_ceiling" });
    expect(seen).toHaveLength(0);
  });

  it("refuses when the month cannot absorb the estimate, and when the ledger throws", async () => {
    expect(await assist({ budget: budget({ refuse: true }) }).complete(REQ)).toMatchObject({
      ok: false,
      refusal: "monthly_budget_exhausted",
    });
    expect(await assist({ budget: budget({ throws: true }) }).complete(REQ)).toMatchObject({
      ok: false,
      refusal: "monthly_budget_exhausted",
    });
  });

  it("refuses by residency before estimating or charging, and carries the registry input", async () => {
    const b = budget();
    const result = await assist({
      budget: b,
      providerAdmission: async () => ({ allowed: false, refusal: { decision: "forbidden", detail: "no" } }),
    }).complete(REQ);
    expect(result).toMatchObject({ ok: false, refusal: "residency_refused", residency: { decision: "forbidden" } });
    expect(b.reserved).toHaveLength(0);
  });

  it("reads an unreadable residency directory as unresolved, never as allowed", async () => {
    const result = await assist({
      providerAdmission: async () => {
        throw new Error("down");
      },
    }).complete(REQ);
    expect(result).toMatchObject({ ok: false, refusal: "residency_refused", residency: { decision: "unresolved" } });
    if (!result.ok) expect(aiAssistRefusalOutput(result)).toMatchObject({ status: 503 });
  });

  it("cuts a runaway answer at the size cap and still settles the charge", async () => {
    const b = budget();
    const result = await assist({
      provider: provider([text("x".repeat(600)), text("x".repeat(600))]),
      budget: b,
    }).complete(REQ);
    expect(result).toMatchObject({ ok: false, refusal: "response_too_long" });
    expect(b.settled).toHaveLength(1);
  });

  it("reports a provider failure without the provider's message", async () => {
    const result = await assist({ provider: provider([text("a"), text("b")], { throwAfter: 1 }) }).complete(REQ);
    expect(result).toMatchObject({ ok: false, refusal: "provider_error" });
    if (!result.ok) expect(result.detail).not.toContain("internal.example");
  });

  it("lets classified values reach a self-hosted model only", () => {
    expect(assist().mayReceiveClassifiedValues).toBe(true);
    expect(assist({ endpoint: "vendor" }).mayReceiveClassifiedValues).toBe(false);
    expect(assist({ endpoint: "unknown" }).mayReceiveClassifiedValues).toBe(false);
  });

  it("uses a configured ceiling in preference to the default", () => {
    const a = assist({ ceilings: { anomaly_narrative: 3 } });
    expect(a.ceilingFor("anomaly_narrative")).toBe(3);
    expect(a.ceilingFor("record_query")).toBe(AI_ASSIST_DEFAULT_MAX_REQUEST_DOLLARS.record_query);
  });
});

describe("aiAssistRefusalOutput and formatAiAssist", () => {
  it("answers a non-residency refusal at its mapped status with error and detail", () => {
    expect(
      aiAssistRefusalOutput({ ok: false, refusal: "monthly_budget_exhausted", detail: "d", usage: null }),
    ).toEqual({ kind: "json", status: 402, body: { error: "monthly_budget_exhausted", detail: "d" } });
  });

  it("says whether classified values may be sent and lists every ceiling", () => {
    const line = formatAiAssist(assist({ endpoint: "vendor" }));
    expect(line).toContain("never sent");
    for (const f of AI_ASSIST_FEATURES) expect(line).toContain(f);
  });
});

describe("buildAiActionRecorder", () => {
  it("files the feature, the model and the cost in the tenant's scope, with no prompt or answer", async () => {
    const entries: unknown[] = [];
    const record = buildAiActionRecorder(
      { emit: async (e) => void entries.push(e) },
      () => "00000000-0000-4000-8000-000000000001",
      () => new Date("2026-12-13T00:00:00.000Z"),
    );
    await record({
      feature: "record_query",
      tenantId: TENANT,
      principalId: "22222222-2222-4222-8222-222222222222",
      outcome: "answered",
      providerLabel: "local/test",
      model: "test",
      usage: { inputTokens: 1, outputTokens: 2, cost: 0.003 },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      tenantId: TENANT,
      operation: "ai.record_query",
      entity: "AiAssist",
      after: { provider: "local/test", model: "test", outcome: "answered", costUsd: 0.003 },
    });
    expect(JSON.stringify(entries[0])).not.toContain("question");
  });
});
