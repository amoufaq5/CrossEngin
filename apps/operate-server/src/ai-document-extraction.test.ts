import { LOCAL_ATTACHMENT_SUPPORT } from "@crossengin/ai-providers-local";
import {
  NO_ATTACHMENT_SUPPORT,
  type CompletionChunk,
  type CompletionRequest,
} from "@crossengin/ai-providers";
import { describe, expect, it } from "vitest";

import { buildAiAssist, type AiActionEvent } from "./ai-assist.js";
import type { DesignCompletionProvider } from "./ai-design.js";
import {
  DOCUMENT_EXTRACTION_VENDOR_FLAG,
  buildBillDocumentReader,
  formatDocumentExtraction,
  parseModelJson,
} from "./ai-document-extraction.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const PERSON = "22222222-2222-4222-8222-222222222222";
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PDF = "JVBERi0xLjcKJeLj";

function provider(answer: string, seen: CompletionRequest[]): DesignCompletionProvider {
  return {
    pricing: { inputPerMillionTokens: 0, outputPerMillionTokens: 0 },
    attachmentSupport: LOCAL_ATTACHMENT_SUPPORT,
    capabilities: { maxContextTokens: 8_192 },
    async *complete(req: CompletionRequest): AsyncIterable<CompletionChunk> {
      seen.push(req);
      yield { kind: "text", text: answer };
      yield { kind: "usage_final", usage: { inputTokens: 900, outputTokens: 40, cost: 0 } };
    },
  };
}

function reader(opts: {
  answer?: string;
  endpoint?: "self_hosted" | "vendor" | "unknown";
  acknowledged?: boolean;
  recordFails?: boolean;
  noAssist?: boolean;
}) {
  const seen: CompletionRequest[] = [];
  const events: AiActionEvent[] = [];
  const assist =
    opts.noAssist === true
      ? null
      : buildAiAssist({
          provider: provider(opts.answer ?? '{"total":"10.00"}', seen),
          providerLabel: "local/vision",
          model: "vision",
          endpoint: opts.endpoint ?? "self_hosted",
          tenantPseudonymFor: null,
        });
  const r = buildBillDocumentReader({
    assist,
    vendorAcknowledged: opts.acknowledged ?? false,
    record: async (e) => {
      if (opts.recordFails === true) throw new Error("audit down");
      events.push(e);
    },
  });
  const read = (document: unknown) =>
    r.readDocument({ tenantId: TENANT, principalUserId: PERSON, document });
  return { seen, events, read };
}

function failure(result: Awaited<ReturnType<ReturnType<typeof reader>["read"]>>): {
  status: number;
  error: string;
} {
  if (result.ok) throw new Error("expected a refusal");
  const out = result.output;
  if (out.kind !== "json") throw new Error("expected json");
  const body = out.body as Record<string, unknown>;
  return { status: out.status, error: String(body["error"] ?? body["code"]) };
}

describe("buildBillDocumentReader", () => {
  it("sends the document as an attachment through the guarded call, and records the call without content", async () => {
    const h = reader({});
    const r = await h.read({ mediaType: "image/png", dataBase64: PNG });
    expect(r).toEqual({ ok: true, document: { total: "10.00" }, provider: "local/vision" });
    expect(h.seen[0]?.messages[1]?.attachments).toEqual([
      { mediaType: "image/png", dataBase64: PNG },
    ]);
    expect(h.seen[0]?.messages[0]?.content).toContain("Never compute");
    expect(h.events).toEqual([
      {
        feature: "document_extraction",
        tenantId: TENANT,
        principalId: PERSON,
        outcome: "answered",
        providerLabel: "local/vision",
        model: "vision",
        usage: { inputTokens: 900, outputTokens: 40, cost: 0 },
        entity: "Bill",
      },
    ]);
    expect(JSON.stringify(h.events)).not.toContain(PNG);
  });

  it("answers 503 ai_unavailable with no provider", async () => {
    expect(
      failure(await reader({ noAssist: true }).read({ mediaType: "image/png", dataBase64: PNG })),
    ).toEqual({
      status: 503,
      error: "ai_unavailable",
    });
  });

  it("refuses a vendor endpoint without the declaration, before anything is sent or recorded", async () => {
    for (const endpoint of ["vendor", "unknown"] as const) {
      const h = reader({ endpoint });
      expect(failure(await h.read({ mediaType: "image/png", dataBase64: PNG }))).toEqual({
        status: 403,
        error: "document_extraction_vendor_not_acknowledged",
      });
      expect(h.seen).toHaveLength(0);
      expect(h.events).toHaveLength(0);
    }
    const acknowledged = reader({ endpoint: "vendor", acknowledged: true });
    expect((await acknowledged.read({ mediaType: "image/png", dataBase64: PNG })).ok).toBe(true);
    expect(acknowledged.seen).toHaveLength(1);
  });

  it("refuses a malformed, oversized or unlisted document before calling the model", async () => {
    const h = reader({});
    expect(failure(await h.read({ mediaType: "image/gif", dataBase64: PNG }))).toEqual({
      status: 415,
      error: "document_type_unsupported",
    });
    expect(
      failure(await h.read({ mediaType: "image/png", dataBase64: "A".repeat(5_000_000) })),
    ).toEqual({
      status: 413,
      error: "document_too_large",
    });
    expect(failure(await h.read({ mediaType: "image/png", dataBase64: PDF }))).toEqual({
      status: 400,
      error: "document_invalid",
    });
    expect(failure(await h.read("not an object"))).toEqual({
      status: 400,
      error: "document_invalid",
    });
    expect(h.seen).toHaveLength(0);
  });

  it("answers a type the provider does not take as 415, recorded", async () => {
    const h = reader({});
    expect(failure(await h.read({ mediaType: "application/pdf", dataBase64: PDF }))).toEqual({
      status: 415,
      error: "attachment_unsupported",
    });
    expect(h.seen).toHaveLength(0);
    expect(h.events[0]?.outcome).toBe("attachment_unsupported");
  });

  it("withholds the answer when the call cannot be recorded", async () => {
    expect(
      failure(
        await reader({ recordFails: true }).read({ mediaType: "image/png", dataBase64: PNG }),
      ),
    ).toEqual({
      status: 503,
      error: "ai_action_unrecorded",
    });
  });

  it("answers 502 for an answer that is not JSON", async () => {
    expect(
      failure(
        await reader({ answer: "I cannot read this." }).read({
          mediaType: "image/png",
          dataBase64: PNG,
        }),
      ),
    ).toEqual({
      status: 502,
      error: "extraction_unreadable",
    });
  });
});

describe("parseModelJson", () => {
  it("reads bare and fenced JSON", () => {
    expect(parseModelJson('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseModelJson('```json\n{"a":1}\n```')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseModelJson("nope")).toEqual({ ok: false });
  });
});

describe("formatDocumentExtraction", () => {
  const assistAt = (endpoint: "self_hosted" | "vendor") =>
    buildAiAssist({
      provider: provider("{}", []),
      providerLabel: "p/m",
      model: "m",
      endpoint,
      tenantPseudonymFor: null,
    });

  it("says where a document goes, either way", () => {
    expect(
      formatDocumentExtraction({ assist: null, vendorAcknowledged: false, support: undefined })
        .line,
    ).toContain("503");
    expect(
      formatDocumentExtraction({
        assist: assistAt("self_hosted"),
        vendorAcknowledged: false,
        support: LOCAL_ATTACHMENT_SUPPORT,
      }).line,
    ).toContain("image/png, image/jpeg");
    expect(
      formatDocumentExtraction({
        assist: assistAt("vendor"),
        vendorAcknowledged: false,
        support: LOCAL_ATTACHMENT_SUPPORT,
      }).line,
    ).toContain(`${DOCUMENT_EXTRACTION_VENDOR_FLAG} is not set`);
    const sent = formatDocumentExtraction({
      assist: assistAt("vendor"),
      vendorAcknowledged: true,
      support: NO_ATTACHMENT_SUPPORT,
    });
    expect(sent.level).toBe("warn");
    expect(sent.line).toContain("no document format");
  });
});

describe("the deployment's default vendor provider (ADR-0498)", () => {
  it("refuses a PDF under document_extraction's default ceiling, because only the context window bounds it", async () => {
    const { buildDesignProviderFromEnv } = await import("./ai-design.js");
    const build = buildDesignProviderFromEnv({ ANTHROPIC_API_KEY: "test-key" });
    if (build === null) throw new Error("expected a provider");
    const assist = buildAiAssist({
      provider: build.provider,
      providerLabel: build.providerLabel,
      model: build.model,
      endpoint: build.endpoint,
      tenantPseudonymFor: null,
    });
    const r = buildBillDocumentReader({
      assist,
      vendorAcknowledged: true,
      record: async () => undefined,
    });
    const out = await r.readDocument({
      tenantId: TENANT,
      principalUserId: PERSON,
      document: { mediaType: "application/pdf", dataBase64: PDF },
    });
    expect(out.ok).toBe(false);
    if (!out.ok && out.output.kind === "json") {
      expect(out.output.status).toBe(422);
      expect(JSON.stringify(out.output.body)).toContain("whole context window");
    }
  });
});
