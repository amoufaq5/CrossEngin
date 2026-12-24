import {
  ATTACHMENT_MEDIA_TYPES,
  LlmAttachmentSchema,
  acceptedMediaTypes,
  type AttachmentSupport,
} from "@crossengin/ai-providers";
import type { HandlerOutput } from "@crossengin/api-gateway-runtime";
import {
  BILL_EXTRACTION_UNRECORDED,
  BILL_EXTRACTION_AI_UNAVAILABLE,
  BILL_DOCUMENT_INSTRUCTIONS,
  BILL_DOCUMENT_REQUEST,
  BILL_EXTRACTION_BILL_ENTITY,
  BILL_EXTRACTION_PATH_SEGMENTS,
  BILL_EXTRACTION_VENDOR_REFUSAL,
  BILL_EXTRACTION_UNREADABLE,
  type BillDocumentRead,
  type BillDocumentReadInput,
  type BillExtractionOptions,
} from "@crossengin/operate-runtime";

import { aiAssistRefusalOutput, type AiActionRecorder, type AiAssist } from "./ai-assist.js";

/*
 * The model half of reading a supplier bill (ADR-0498): the document goes through `AiAssist`, the one
 * guarded call, and comes back as JSON the runtime then checks deterministically. This module decides
 * only what may leave the deployment and records that it did.
 */

export const DOCUMENT_EXTRACTION_VENDOR_FLAG = "--ai-document-extraction-vendor";

/**
 * Output tokens one read may use. A bill of 200 lines at about thirty tokens a line fits; the cost of
 * the bound is priced into the request before it is sent, under `document_extraction`'s ceiling.
 */
export const DOCUMENT_EXTRACTION_MAX_OUTPUT_TOKENS = 6_000;
export const DOCUMENT_EXTRACTION_MAX_RESPONSE_CHARS = 40_000;

export interface BillDocumentReaderOptions {
  /** `null` when no provider is configured: every read answers 503 `ai_unavailable`. */
  readonly assist: AiAssist | null;
  /** `--ai-document-extraction-vendor`: documents may go to a model outside the deployment. */
  readonly vendorAcknowledged: boolean;
  /** Records each call before its answer is served; a throw withholds the answer (503). */
  readonly record: AiActionRecorder;
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

/**
 * Why a document body was not a document, as a status and a code the person can act on: too big is
 * a smaller scan, an unlisted type is another format, anything else is a client fault.
 */
function documentRefusal(document: unknown): HandlerOutput | null {
  const parsed = LlmAttachmentSchema.safeParse(document);
  if (parsed.success) return null;
  const issues = parsed.error.issues;
  if (issues.some((i) => i.path[0] === "mediaType")) {
    return json(415, {
      error: "document_type_unsupported",
      detail: `document.mediaType must be one of ${ATTACHMENT_MEDIA_TYPES.join(", ")}`,
    });
  }
  if (issues.some((i) => i.code === "too_big" || /decodes to more than/.test(i.message))) {
    return json(413, {
      error: "document_too_large",
      detail: "the document is over the size one read accepts",
    });
  }
  return json(400, {
    error: "document_invalid",
    detail: issues.map((i) => `${i.path.join(".") || "document"}: ${i.message}`).join("; "),
  });
}

/** The model's text as JSON: one object, optionally inside a fenced block. Never the text itself on failure. */
export function parseModelJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n?```$/i.exec(trimmed);
  try {
    return { ok: true, value: JSON.parse(fenced !== null ? (fenced[1] ?? "") : trimmed) };
  } catch {
    return { ok: false };
  }
}

/**
 * The deployment's reader. Every refusal that costs nothing is answered before the model is called:
 * no provider, a vendor endpoint nobody acknowledged, a body that is not a document. The call is then
 * recorded whatever it answered, before anything is served.
 */
export function buildBillDocumentReader(opts: BillDocumentReaderOptions): BillExtractionOptions {
  const readDocument = async (input: BillDocumentReadInput): Promise<BillDocumentRead> => {
    const assist = opts.assist;
    if (assist === null) {
      return {
        ok: false,
        output: json(503, {
          error: BILL_EXTRACTION_AI_UNAVAILABLE,
          detail: "no AI provider is configured on this deployment",
        }),
      };
    }
    // A whole document carries everything printed on it — a tax id, a bank account — and none of it
    // passes through a field classification first. So the rule that keeps a classified value on a
    // self-hosted model keeps the document there too, unless the operator declared otherwise.
    if (!assist.mayReceiveClassifiedValues && !opts.vendorAcknowledged) {
      return {
        ok: false,
        output: json(403, {
          error: BILL_EXTRACTION_VENDOR_REFUSAL,
          detail:
            `the AI model (${assist.providerLabel}) runs outside this deployment, and sending it a whole ` +
            `document has not been declared (${DOCUMENT_EXTRACTION_VENDOR_FLAG}); nothing was sent`,
        }),
      };
    }
    const refused = documentRefusal(input.document);
    if (refused !== null) return { ok: false, output: refused };
    const document = LlmAttachmentSchema.parse(input.document);

    const result = await assist.complete({
      feature: "document_extraction",
      tenantId: input.tenantId,
      system: BILL_DOCUMENT_INSTRUCTIONS,
      user: BILL_DOCUMENT_REQUEST,
      maxOutputTokens: DOCUMENT_EXTRACTION_MAX_OUTPUT_TOKENS,
      maxResponseChars: DOCUMENT_EXTRACTION_MAX_RESPONSE_CHARS,
      jsonMode: true,
      attachments: [document],
    });
    try {
      await opts.record({
        feature: "document_extraction",
        tenantId: input.tenantId,
        principalId: input.principalUserId,
        outcome: result.ok ? "answered" : result.refusal,
        providerLabel: assist.providerLabel,
        model: assist.model,
        usage: result.usage,
        entity: BILL_EXTRACTION_BILL_ENTITY,
      });
    } catch {
      return {
        ok: false,
        output: json(503, {
          error: BILL_EXTRACTION_UNRECORDED,
          detail:
            "the document was read but the call could not be recorded, so the answer is withheld",
        }),
      };
    }
    if (!result.ok) return { ok: false, output: aiAssistRefusalOutput(result) };
    const parsed = parseModelJson(result.text);
    if (!parsed.ok) {
      return {
        ok: false,
        output: json(502, {
          error: BILL_EXTRACTION_UNREADABLE,
          detail: "the model's answer is not JSON",
          paths: [],
        }),
      };
    }
    return { ok: true, document: parsed.value, provider: assist.providerLabel };
  };
  return { readDocument };
}

/**
 * The boot line, said either way: where a document would go, whether it may, and which formats the
 * provider takes. `support` is the provider's own declaration, read off the built provider.
 */
export function formatDocumentExtraction(input: {
  readonly assist: AiAssist | null;
  readonly vendorAcknowledged: boolean;
  readonly support: AttachmentSupport | undefined;
}): { readonly level: "info" | "warn"; readonly line: string } {
  const route = `POST /${BILL_EXTRACTION_PATH_SEGMENTS.join("/")}`;
  if (input.assist === null) {
    return { level: "warn", line: `document extraction: ${route} answers 503 (no AI provider)` };
  }
  const types = input.support === undefined ? [] : acceptedMediaTypes(input.support);
  const formats =
    types.length === 0 ? "no document format (the provider takes text only)" : types.join(", ");
  if (input.assist.mayReceiveClassifiedValues) {
    return {
      level: "info",
      line:
        `document extraction: ${route} reads ${formats} with ${input.assist.providerLabel} on this deployment's own hardware` +
        (input.vendorAcknowledged
          ? ` (${DOCUMENT_EXTRACTION_VENDOR_FLAG} has no effect here)`
          : ""),
    };
  }
  if (!input.vendorAcknowledged) {
    return {
      level: "info",
      line:
        `document extraction: ${route} refuses every document — ${input.assist.providerLabel} runs outside this ` +
        `deployment and ${DOCUMENT_EXTRACTION_VENDOR_FLAG} is not set`,
    };
  }
  return {
    level: "warn",
    line:
      `document extraction: ${route} sends ${formats} whole to ${input.assist.providerLabel}, outside this deployment ` +
      `(${DOCUMENT_EXTRACTION_VENDOR_FLAG}); everything printed on a document goes with it`,
  };
}
