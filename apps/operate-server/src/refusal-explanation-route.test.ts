import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { CompletionChunk, CompletionRequest } from "@crossengin/ai-providers";
import type { HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import { describe, expect, it } from "vitest";

import { buildAiAssist, type AiActionEvent, type AiAssistOptions } from "./ai-assist.js";
import type { DesignCompletionProvider } from "./ai-design.js";
import {
  REFUSAL_EXPLANATION_OPERATION,
  buildRefusalExplanationRoutes,
  redactOperation,
  type RefusalExplanationContext,
} from "./refusal-explanation-route.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";

const person: ResolvedPrincipal = {
  principalId: USER,
  tenantId: TENANT,
  principalKind: "user",
  authScheme: "bearer_jwt",
  grantedScopes: ["erp_viewer"],
  mfaProofAgeSeconds: null,
  resolvedAt: "2026-12-13T00:00:00.000Z",
};
const sharedKey: ResolvedPrincipal = {
  ...person,
  principalKind: "service_account",
  authScheme: "api_key_header",
};

const text = (t: string): CompletionChunk => ({ kind: "text", text: t }) as CompletionChunk;
const usageFinal: CompletionChunk = {
  kind: "usage_final",
  usage: { inputTokens: 40, outputTokens: 20, cost: 0.0001 },
} as CompletionChunk;

function fakeProvider(
  answer: readonly CompletionChunk[],
  seen: CompletionRequest[],
): DesignCompletionProvider {
  return {
    pricing: { inputPerMillionTokens: 1, outputPerMillionTokens: 2 },
    async *complete(req: CompletionRequest): AsyncIterable<CompletionChunk> {
      seen.push(req);
      for (const c of answer) yield c;
    },
  };
}

interface Harness {
  readonly seen: CompletionRequest[];
  readonly recorded: AiActionEvent[];
  call(principal: ResolvedPrincipal | null, body: unknown): Promise<HandlerOutput>;
}

function harness(
  over: {
    answer?: readonly CompletionChunk[];
    endpoint?: AiAssistOptions["endpoint"];
    noAssist?: boolean;
    noRecorder?: boolean;
    recordThrows?: boolean;
    ceiling?: number;
  } = {},
): Harness {
  const seen: CompletionRequest[] = [];
  const recorded: AiActionEvent[] = [];
  const aiAssist =
    over.noAssist === true
      ? null
      : buildAiAssist({
          provider: fakeProvider(
            over.answer ?? [text("It means the period is closed."), usageFinal],
            seen,
          ),
          providerLabel: "local/test",
          model: "test-model",
          endpoint: over.endpoint ?? "self_hosted",
          tenantPseudonymFor: null,
          ...(over.ceiling !== undefined
            ? { ceilings: { refusal_explanation: over.ceiling } }
            : {}),
        });
  const ctx: RefusalExplanationContext = {
    aiAssist,
    record:
      over.noRecorder === true
        ? null
        : async (event) => {
            if (over.recordThrows === true) throw new Error("audit down");
            recorded.push(event);
          },
  };
  const [route] = buildRefusalExplanationRoutes(ctx);
  if (route === undefined) throw new Error("no route");
  return {
    seen,
    recorded,
    call: async (principal, body) => {
      const out = await route.handler({
        principal,
        parsedBody: body,
        params: {},
      } as unknown as HandlerInput);
      return out;
    },
  };
}

const bodyOf = (out: HandlerOutput): Record<string, unknown> =>
  (out as { body: Record<string, unknown> }).body;
const statusOf = (out: HandlerOutput): number => (out as { status: number }).status;

const ASK = {
  code: "a_code_nobody_declared",
  status: 502,
  operation: "POST /v1/invoices/rec_9f2/send",
  detail: "upstream said no",
};

describe("POST /v1/ai/explain-refusal", () => {
  it("is one POST route under its operation id", () => {
    const [route] = buildRefusalExplanationRoutes({ aiAssist: null, record: null });
    expect(route?.route.operationId).toBe(REFUSAL_EXPLANATION_OPERATION);
    expect(route?.route.method).toBe("POST");
  });

  it("refuses an anonymous caller and a shared key before anything is sent", async () => {
    const h = harness();
    expect(statusOf(await h.call(null, ASK))).toBe(401);
    const shared = await h.call(sharedKey, ASK);
    expect(statusOf(shared)).toBe(403);
    expect(bodyOf(shared)["error"]).toBe("principal_names_no_person");
    expect(h.seen).toHaveLength(0);
    expect(h.recorded).toHaveLength(0);
  });

  it("answers 503 ai_unavailable with no provider, and refuses before calling when nothing can record", async () => {
    expect(bodyOf(await harness({ noAssist: true }).call(person, ASK))["error"]).toBe(
      "ai_unavailable",
    );
    const h = harness({ noRecorder: true });
    const out = await h.call(person, ASK);
    expect(statusOf(out)).toBe(503);
    expect(bodyOf(out)["error"]).toBe("unrecordable");
    expect(h.seen).toHaveLength(0);
  });

  it("refuses a body it does not understand", async () => {
    const h = harness();
    expect(statusOf(await h.call(person, { ...ASK, extra: 1 }))).toBe(400);
    expect(statusOf(await h.call(person, { ...ASK, code: "has spaces" }))).toBe(400);
    expect(statusOf(await h.call(person, { ...ASK, operation: "POST nope" }))).toBe(400);
    expect(h.seen).toHaveLength(0);
  });

  it("answers the model's text labelled as AI-written, recorded before it is served", async () => {
    const h = harness();
    const out = await h.call(person, ASK);
    expect(statusOf(out)).toBe(200);
    expect(bodyOf(out)).toMatchObject({
      explanation: "It means the period is closed.",
      aiWritten: true,
      model: "test-model",
    });
    expect(h.recorded).toEqual([
      expect.objectContaining({
        feature: "refusal_explanation",
        tenantId: TENANT,
        principalId: USER,
        outcome: "answered",
        model: "test-model",
      }),
    ]);
    // The record carries no prompt and no answer.
    expect(JSON.stringify(h.recorded)).not.toContain("upstream said no");
    expect(JSON.stringify(h.recorded)).not.toContain("period is closed");
  });

  it("sends the code, the status and the redacted operation, and the message only to a self-hosted model", async () => {
    const local = harness({ endpoint: "self_hosted" });
    await local.call(person, ASK);
    const localUser = local.seen[0]?.messages.find((m) => m.role === "user")?.content ?? "";
    expect(JSON.parse(String(localUser))).toEqual({
      code: "a_code_nobody_declared",
      status: 502,
      operation: "POST /v1/invoices/{id}/send",
      message: "upstream said no",
    });

    const vendor = harness({ endpoint: "vendor" });
    const out = await vendor.call(person, ASK);
    const vendorUser = String(
      vendor.seen[0]?.messages.find((m) => m.role === "user")?.content ?? "",
    );
    expect(vendorUser).not.toContain("upstream said no");
    expect(JSON.parse(vendorUser)["message"]).toMatch(/withheld/);
    expect(bodyOf(out)["messageSent"]).toBe(false);
  });

  it("tells the model not to invent a remedy", async () => {
    const h = harness();
    await h.call(person, ASK);
    const system = String(h.seen[0]?.messages.find((m) => m.role === "system")?.content ?? "");
    expect(system).toMatch(/Do not invent a fix/);
    expect(system).toMatch(/do not know the remedy/);
  });

  it("does not answer when the call cannot be recorded, even though the model answered", async () => {
    const h = harness({ recordThrows: true });
    const out = await h.call(person, ASK);
    expect(statusOf(out)).toBe(503);
    expect(bodyOf(out)["error"]).toBe("unrecordable");
    expect(JSON.stringify(bodyOf(out))).not.toContain("period is closed");
  });

  it("turns a guarded refusal into its response and records it", async () => {
    const h = harness({ ceiling: 0.0001 });
    const out = await h.call(person, { ...ASK, detail: "x".repeat(1000) });
    // The request is estimated over a ceiling this low and refused before anything is sent.
    expect(statusOf(out)).toBe(422);
    expect(bodyOf(out)["error"]).toBe("request_cost_ceiling");
    expect(h.seen).toHaveLength(0);
    expect(h.recorded[0]?.outcome).toBe("request_cost_ceiling");
  });

  it("answers 502 explanation_unusable for an empty answer, recorded as a provider error", async () => {
    const h = harness({ answer: [text("   "), usageFinal] });
    const out = await h.call(person, ASK);
    expect(statusOf(out)).toBe(502);
    expect(bodyOf(out)["error"]).toBe("explanation_unusable");
    expect(h.recorded[0]?.outcome).toBe("provider_error");
  });
});

describe("redactOperation", () => {
  it("keeps words and the version and replaces anything that could be an id", () => {
    expect(redactOperation("POST /v1/invoices/rec_muybya7w0002/send")).toBe(
      "POST /v1/invoices/{id}/send",
    );
    expect(redactOperation("GET /v1/platform/tenants/3f1c2d4e-0000-4000-8000-000000000000")).toBe(
      "GET /v1/platform/tenants/{id}",
    );
    expect(redactOperation("PATCH /v1/journal-entries/{id}")).toBe(
      "PATCH /v1/journal-entries/{id}",
    );
    expect(redactOperation("DELETE /v1/vendors/ACME")).toBe("DELETE /v1/vendors/{id}");
  });
});
