import {
  assertAttachmentsAccepted,
  tenantPseudonymForWire,
  type AttachmentSupport,
  type CompletionRequest,
  type LlmAttachment,
  type LlmMessage,
  type LlmTool,
  type Usage,
} from "@crossengin/ai-providers";

import { computeUsageCost, type AnthropicModel, type AnthropicModelPricing } from "./pricing.js";

export interface AnthropicMessagesRequest {
  readonly model: string;
  readonly max_tokens: number;
  readonly system?: string | readonly AnthropicSystemBlock[];
  readonly messages: readonly AnthropicMessage[];
  readonly tools?: readonly AnthropicTool[];
  readonly temperature?: number;
  readonly stream?: boolean;
  /**
   * Anthropic's per-request end-user identifier, documented as an opaque id for abuse detection
   * (max 256 characters, no names or contact details). Carries the tenant pseudonym and nothing
   * else (ADR-0456); absent when the deployment configured none.
   */
  readonly metadata?: { readonly user_id: string };
}

export interface AnthropicSystemBlock {
  readonly type: "text";
  readonly text: string;
  readonly cache_control?: { readonly type: "ephemeral" };
}

export interface AnthropicMessage {
  readonly role: "user" | "assistant";
  readonly content: string | readonly AnthropicContentBlock[];
}

export type AnthropicContentBlock =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image";
      readonly source: {
        readonly type: "base64";
        readonly media_type: "image/png" | "image/jpeg";
        readonly data: string;
      };
    }
  | {
      readonly type: "document";
      readonly source: {
        readonly type: "base64";
        readonly media_type: "application/pdf";
        readonly data: string;
      };
    }
  | {
      readonly type: "tool_use";
      readonly id: string;
      readonly name: string;
      readonly input: unknown;
    }
  | {
      readonly type: "tool_result";
      readonly tool_use_id: string;
      readonly content: string;
    };

export interface AnthropicTool {
  readonly name: string;
  readonly description: string;
  readonly input_schema: unknown;
}

export interface AnthropicUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_creation_input_tokens?: number;
  readonly cache_read_input_tokens?: number;
}

export interface AnthropicResponse {
  readonly id: string;
  readonly type: "message";
  readonly role: "assistant";
  readonly model: string;
  readonly content: readonly AnthropicContentBlock[];
  readonly stop_reason: "end_turn" | "max_tokens" | "stop_sequence" | "tool_use";
  readonly usage: AnthropicUsage;
}

export const DEFAULT_MAX_TOKENS = 4_096;

/**
 * What the Messages API takes beside text (ADR-0498): a base64 `image` block for PNG and JPEG and a
 * base64 `document` block for a PDF, both documented.
 *
 * An image's bound is a margin over the documented figure rather than the figure: Anthropic
 * documents roughly `width × height / 750` tokens after its own downscaling to about 1.15
 * megapixels, which tops out near 1,600 tokens, and a model that downscales less would bill more —
 * so 5,000 is three times the documented maximum, and the cost of over-counting is a few tenths of a
 * cent per image. A PDF is billed as each page's extracted text plus each page as an image, and
 * nothing in a PDF's byte size bounds its text (a content stream is compressed), so a document is
 * bounded only by the context window.
 */
export const ANTHROPIC_ATTACHMENT_SUPPORT: AttachmentSupport = {
  "image/png": {
    accepted: true,
    inputTokenBound: 5_000,
    basis: "three times the documented per-image maximum (about 1,600 tokens after downscaling)",
  },
  "image/jpeg": {
    accepted: true,
    inputTokenBound: 5_000,
    basis: "three times the documented per-image maximum (about 1,600 tokens after downscaling)",
  },
  "application/pdf": {
    accepted: true,
    inputTokenBound: "context_window",
    basis: "a PDF's per-page text has no bound in its byte size",
  },
};

const PROVIDER_LABEL = "anthropic";

function attachmentBlock(att: LlmAttachment): AnthropicContentBlock {
  if (att.mediaType === "application/pdf") {
    return {
      type: "document",
      source: { type: "base64", media_type: att.mediaType, data: att.dataBase64 },
    };
  }
  return {
    type: "image",
    source: { type: "base64", media_type: att.mediaType, data: att.dataBase64 },
  };
}

export interface BuildRequestOptions {
  readonly defaultModel: string;
  readonly defaultMaxTokens?: number;
  readonly stream?: boolean;
}

export function buildAnthropicRequest(
  req: CompletionRequest,
  opts: BuildRequestOptions,
): AnthropicMessagesRequest {
  const model = req.model ?? opts.defaultModel;
  const maxTokens = req.maxTokens ?? opts.defaultMaxTokens ?? DEFAULT_MAX_TOKENS;
  const { systemBlocks, conversation } = splitSystem(req.messages, req.cacheControl?.systemPrompt);
  const tools = req.tools?.map(buildTool);
  const pseudonym = tenantPseudonymForWire(req);
  return {
    model,
    max_tokens: maxTokens,
    ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
    messages: conversation,
    ...(tools !== undefined && tools.length > 0 ? { tools } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(opts.stream !== undefined ? { stream: opts.stream } : {}),
    ...(pseudonym !== undefined ? { metadata: { user_id: pseudonym } } : {}),
  };
}

function splitSystem(
  messages: readonly LlmMessage[],
  systemCacheKey: string | undefined,
): { systemBlocks: readonly AnthropicSystemBlock[]; conversation: readonly AnthropicMessage[] } {
  const systemBlocks: AnthropicSystemBlock[] = [];
  const conversation: AnthropicMessage[] = [];
  for (const m of messages) {
    assertAttachmentsAccepted(PROVIDER_LABEL, ANTHROPIC_ATTACHMENT_SUPPORT, m.role, m.attachments);
    if (m.role === "system") {
      const block: AnthropicSystemBlock = {
        type: "text",
        text: m.content,
        ...(systemCacheKey !== undefined ? { cache_control: { type: "ephemeral" } } : {}),
      };
      systemBlocks.push(block);
      continue;
    }
    if (m.role === "user") {
      const attachments = m.attachments ?? [];
      if (attachments.length === 0) {
        conversation.push({ role: "user", content: m.content });
        continue;
      }
      // Attachments before the text, which is the order Anthropic documents for a question about a
      // picture or a document; an empty text block is refused by the API, so none is sent.
      const blocks: AnthropicContentBlock[] = attachments.map(attachmentBlock);
      if (m.content.length > 0) blocks.push({ type: "text", text: m.content });
      conversation.push({ role: "user", content: blocks });
      continue;
    }
    if (m.role === "assistant") {
      const toolUses = m.toolUses ?? [];
      if (toolUses.length === 0) {
        conversation.push({ role: "assistant", content: m.content });
        continue;
      }
      const blocks: AnthropicContentBlock[] = [];
      if (m.content.length > 0) {
        blocks.push({ type: "text", text: m.content });
      }
      for (const u of toolUses) {
        blocks.push({ type: "tool_use", id: u.id, name: u.name, input: u.input });
      }
      conversation.push({ role: "assistant", content: blocks });
      continue;
    }
    if (m.role === "tool" && m.toolCallId !== undefined) {
      conversation.push({
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: m.toolCallId,
            content: m.content,
          },
        ],
      });
      continue;
    }
  }
  return { systemBlocks, conversation };
}

function buildTool(tool: LlmTool): AnthropicTool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  };
}

export interface NormalizeOptions {
  readonly cacheWriteAsInput?: boolean;
  readonly pricing?: AnthropicModelPricing;
}

export function normalizeUsage(
  model: AnthropicModel,
  usage: AnthropicUsage,
  opts: NormalizeOptions = {},
): Usage {
  const cachedInput = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const baseInput = usage.input_tokens;
  const inputTokens = opts.cacheWriteAsInput === true ? baseInput + cacheWrite : baseInput;
  const cost = computeUsageCost(
    model,
    {
      inputTokens: baseInput + cachedInput,
      cachedInputTokens: cachedInput,
      cacheWriteTokens: cacheWrite,
      outputTokens: usage.output_tokens,
    },
    opts.pricing,
  );
  return {
    inputTokens,
    outputTokens: usage.output_tokens,
    ...(cachedInput > 0 ? { cachedInputTokens: cachedInput } : {}),
    cost,
  };
}

export function extractText(response: AnthropicResponse): string {
  const parts: string[] = [];
  for (const block of response.content) {
    if (block.type === "text") parts.push(block.text);
  }
  return parts.join("");
}

export function extractToolCalls(
  response: AnthropicResponse,
): ReadonlyArray<{ id: string; name: string; input: unknown }> {
  const calls: Array<{ id: string; name: string; input: unknown }> = [];
  for (const block of response.content) {
    if (block.type === "tool_use") {
      calls.push({ id: block.id, name: block.name, input: block.input });
    }
  }
  return calls;
}
