import type { CompletionChunk, CompletionRequest } from "@crossengin/ai-providers";
import { describe, expect, it } from "vitest";

import { buildAiAssist, type AiActionEvent, type AiAssistOptions } from "./ai-assist.js";
import type { DesignCompletionProvider } from "./ai-design.js";
import {
  IMPORT_MAPPING_MAX_OUTPUT_TOKENS,
  IMPORT_MAPPING_MAX_RESPONSE_CHARS,
  buildImportMappingAssist,
} from "./import-mapping-assist.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const PERSON = "22222222-2222-4222-8222-222222222222";
const PRICING = { inputPerMillionTokens: 1, outputPerMillionTokens: 2 };

function provider(
  chunks: readonly CompletionChunk[],
  seen: CompletionRequest[],
  priced = true,
): DesignCompletionProvider {
  return {
    ...(priced ? { pricing: PRICING } : {}),
    async *complete(req: CompletionRequest): AsyncIterable<CompletionChunk> {
      seen.push(req);
      for (const c of chunks) yield c;
    },
  };
}

const text = (t: string): CompletionChunk => ({ kind: "text", text: t }) as CompletionChunk;
const usageFinal = (cost: number): CompletionChunk =>
  ({ kind: "usage_final", usage: { inputTokens: 10, outputTokens: 20, cost } }) as CompletionChunk;

function harness(over: Partial<AiAssistOptions> = {}, recordThrows = false) {
  const seen: CompletionRequest[] = [];
  const events: AiActionEvent[] = [];
  const assist = buildAiAssist({
    provider: provider([text('{"mappings":[]}'), usageFinal(0.0004)], seen),
    providerLabel: "local/test",
    model: "test-model",
    endpoint: "vendor",
    tenantPseudonymFor: null,
    ...over,
  });
  const seam = buildImportMappingAssist(assist, async (event) => {
    if (recordThrows) throw new Error("audit down");
    events.push(event);
  });
  return { seam, seen, events };
}

const ASK = {
  tenantId: TENANT,
  principalId: PERSON,
  entity: "Vendor",
  system: "sys",
  user: "cols",
};

describe("buildImportMappingAssist", () => {
  it("asks under the import_mapping feature's bounds and records the call without its content", async () => {
    const { seam, seen, events } = harness();
    const answer = await seam.ask(ASK);
    expect(answer).toEqual({ ok: true, text: '{"mappings":[]}' });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.maxTokens).toBe(IMPORT_MAPPING_MAX_OUTPUT_TOKENS);
    expect(seen[0]?.jsonMode).toBe(true);
    expect(seen[0]?.sessionId).toBe("assist-import_mapping");
    expect(events).toEqual([
      {
        feature: "import_mapping",
        tenantId: TENANT,
        principalId: PERSON,
        outcome: "answered",
        providerLabel: "local/test",
        model: "test-model",
        usage: { inputTokens: 10, outputTokens: 20, cost: 0.0004 },
        entity: "Vendor",
      },
    ]);
    expect(JSON.stringify(events)).not.toContain("cols");
    expect(IMPORT_MAPPING_MAX_RESPONSE_CHARS).toBeGreaterThan(1000);
  });

  it("refuses to serve an answer whose record could not be written", async () => {
    const { seam } = harness({}, true);
    const answer = await seam.ask(ASK);
    expect(answer).toMatchObject({
      ok: false,
      output: { status: 503, body: { error: "ai_action_unrecorded" } },
    });
  });

  it("records a refused call too, and answers it with the shared refusal mapping", async () => {
    const unpricedSeen: CompletionRequest[] = [];
    const { seam, events } = harness({ provider: provider([text("x")], unpricedSeen, false) });
    const answer = await seam.ask(ASK);
    expect(answer).toMatchObject({
      ok: false,
      output: { status: 503, body: { error: "provider_unpriced" } },
    });
    expect(unpricedSeen).toHaveLength(0);
    expect(events.map((e) => e.outcome)).toEqual(["provider_unpriced"]);
  });

  it("says whether values may go, from the assist's own rule", () => {
    expect(harness({ endpoint: "vendor" }).seam.mayReceiveClassifiedValues).toBe(false);
    expect(harness({ endpoint: "self_hosted" }).seam.mayReceiveClassifiedValues).toBe(true);
    expect(harness({ endpoint: "unknown" }).seam.mayReceiveClassifiedValues).toBe(false);
  });
});
