import {
  assertAttachmentsAccepted,
  attachmentDataUri,
  tenantPseudonymForWire,
  type AttachmentSupport,
  type CompletionRequest,
  type LlmMessage,
  type LlmTool,
  type Usage,
} from "@crossengin/ai-providers";

import { computeUsageCost, type OpenAiModel, type OpenAiModelPricing } from "./pricing.js";

export interface OpenAiChatRequest {
  readonly model: string;
  readonly messages: readonly OpenAiMessage[];
  readonly tools?: readonly OpenAiTool[];
  readonly max_completion_tokens?: number;
  readonly temperature?: number;
  readonly response_format?: { readonly type: "json_object" };
  readonly stream?: boolean;
  readonly stream_options?: { readonly include_usage: true };
  /**
   * The OpenAI-compatible end-user identifier. Carries the tenant pseudonym and nothing else
   * (ADR-0456); absent when the deployment configured none, never the raw tenant id. Sent to an
   * OpenAI-compatible server and never to `api.openai.com`, which documents it as deprecated in
   * favour of `safety_identifier` (ADR-0461). This interface admits both keys; that at most one is
   * set is held by `endUserFieldOf`'s return type, which is the only producer of either.
   */
  readonly user?: string;
  /** `api.openai.com`'s replacement for `user` on Chat Completions; the same value (ADR-0461). */
  readonly safety_identifier?: string;
}

/**
 * Which body field carries the tenant pseudonym. Chosen per endpoint by `openAiEndUserField` in
 * `provider.ts` and passed in, rather than decided here, because the builder does not know where
 * the body is going.
 */
export const OPENAI_END_USER_FIELDS = ["safety_identifier", "user"] as const;
export type OpenAiEndUserField = (typeof OPENAI_END_USER_FIELDS)[number];

export interface OpenAiToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: { readonly name: string; readonly arguments: string };
}

/** A user message's content when it carries an attachment (ADR-0498). */
export type OpenAiContentPart =
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "image_url";
      readonly image_url: { readonly url: string; readonly detail: "high" };
    };

export interface OpenAiMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string | null | readonly OpenAiContentPart[];
  readonly name?: string;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly OpenAiToolCall[];
}

export interface OpenAiTool {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: unknown;
  };
}

export interface OpenAiUsage {
  readonly prompt_tokens: number;
  readonly completion_tokens: number;
  readonly total_tokens?: number;
  readonly prompt_tokens_details?: { readonly cached_tokens?: number };
}

export interface OpenAiResponseMessage {
  readonly role: "assistant";
  readonly content: string | null;
  readonly tool_calls?: readonly OpenAiToolCall[];
}

export interface OpenAiResponse {
  readonly id: string;
  readonly model: string;
  readonly choices: readonly {
    readonly index: number;
    readonly message: OpenAiResponseMessage;
    readonly finish_reason: string | null;
  }[];
  readonly usage: OpenAiUsage;
}

/**
 * What Chat Completions takes beside text (ADR-0498): PNG and JPEG as an `image_url` part carrying a
 * data URI, at `detail: "high"` so a supplier's small print is legible and the token count is the
 * documented high-detail one rather than whatever `auto` picks.
 *
 * The bound is the largest per-image count documented for any catalogued chat model at high detail:
 * an image is scaled to fit 2048 × 2048 and then to 768 on its short side, so at most 2 × 4 = 8
 * tiles of 512 pixels, and the most expensive documented per-tile multiplier (a smaller model's
 * 5,667 tokens per tile over a 2,833 base) gives 48,169 — rounded up to 50,000. The mainstream
 * models document under 1,500 for the same image, so this over-counts them thirty-fold; that is a
 * cost of a few cents per image against a ceiling, which is the safe direction.
 *
 * A PDF is **not** offered. OpenAI documents a `file` content part for Chat Completions, and this
 * client has not been run against it, so declaring it would be a claim nothing here has checked —
 * and a custom base URL (an OpenAI-compatible server) has no such part at all.
 */
export const OPENAI_ATTACHMENT_SUPPORT: AttachmentSupport = {
  "image/png": {
    accepted: true,
    inputTokenBound: 50_000,
    basis:
      "the largest documented high-detail per-image count among catalogued chat models (48,169), rounded up",
  },
  "image/jpeg": {
    accepted: true,
    inputTokenBound: 50_000,
    basis:
      "the largest documented high-detail per-image count among catalogued chat models (48,169), rounded up",
  },
  "application/pdf": {
    accepted: false,
    reason:
      "this client sends no PDF part: the Chat Completions file part has not been verified against the API",
  },
};

const PROVIDER_LABEL = "openai";

export const DEFAULT_MAX_TOKENS = 4_096;

export interface BuildRequestOptions {
  readonly defaultModel: string;
  readonly defaultMaxTokens?: number;
  readonly stream?: boolean;
  /**
   * Required, not defaulted: either default is wrong for one of the two endpoint kinds, and an
   * optional field defaulting to the old `user` would make a forgotten argument send the
   * deprecated field to `api.openai.com` with nothing failing (ADR-0386's lesson).
   */
  readonly endUserField: OpenAiEndUserField;
}

export function buildOpenAiRequest(
  req: CompletionRequest,
  opts: BuildRequestOptions,
): OpenAiChatRequest {
  const model = req.model ?? opts.defaultModel;
  const maxTokens = req.maxTokens ?? opts.defaultMaxTokens ?? DEFAULT_MAX_TOKENS;
  const messages = req.messages.map(toOpenAiMessage);
  const tools = req.tools?.map(buildTool);
  const pseudonym = tenantPseudonymForWire(req);
  return {
    model,
    messages,
    max_completion_tokens: maxTokens,
    ...(tools !== undefined && tools.length > 0 ? { tools } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.jsonMode === true ? { response_format: { type: "json_object" } } : {}),
    ...(opts.stream === true
      ? { stream: true, stream_options: { include_usage: true } }
      : opts.stream === false
        ? { stream: false }
        : {}),
    ...endUserFieldOf(opts.endUserField, pseudonym),
  };
}

/**
 * At most one of the two keys, as a type. Each arm forbids the other key with `?: never`: a bare
 * union of `{user}` and `{safety_identifier}` would not, because a literal carrying both is
 * structurally assignable to either arm and TypeScript's excess-property check on a union accepts a
 * key any member declares.
 */
export type OpenAiEndUserBody =
  | { readonly user?: never; readonly safety_identifier?: never }
  | { readonly user: string; readonly safety_identifier?: never }
  | { readonly user?: never; readonly safety_identifier: string };

/** The one place the field name is turned into a body key, shared by the chat and embedding bodies. */
export function endUserFieldOf(
  field: OpenAiEndUserField,
  pseudonym: string | undefined,
): OpenAiEndUserBody {
  if (pseudonym === undefined) return {};
  return field === "safety_identifier" ? { safety_identifier: pseudonym } : { user: pseudonym };
}

function toOpenAiMessage(m: LlmMessage): OpenAiMessage {
  assertAttachmentsAccepted(PROVIDER_LABEL, OPENAI_ATTACHMENT_SUPPORT, m.role, m.attachments);
  if (m.role === "tool") {
    return {
      role: "tool",
      content: m.content,
      ...(m.toolCallId !== undefined ? { tool_call_id: m.toolCallId } : {}),
    };
  }
  if (m.role === "assistant") {
    const toolUses = m.toolUses ?? [];
    if (toolUses.length === 0) {
      return { role: "assistant", content: m.content };
    }
    const tool_calls: OpenAiToolCall[] = toolUses.map((u) => ({
      id: u.id,
      type: "function",
      function: {
        name: u.name,
        arguments: typeof u.input === "string" ? u.input : JSON.stringify(u.input ?? {}),
      },
    }));
    return {
      role: "assistant",
      content: m.content.length > 0 ? m.content : null,
      tool_calls,
    };
  }
  if (m.role === "system") {
    return { role: "system", content: m.content };
  }
  const attachments = m.attachments ?? [];
  const content: string | readonly OpenAiContentPart[] =
    attachments.length === 0
      ? m.content
      : [
          ...(m.content.length > 0 ? [{ type: "text" as const, text: m.content }] : []),
          ...attachments.map(
            (att): OpenAiContentPart => ({
              type: "image_url",
              image_url: { url: attachmentDataUri(att), detail: "high" },
            }),
          ),
        ];
  return {
    role: "user",
    content,
    ...(m.name !== undefined ? { name: m.name } : {}),
  };
}

function buildTool(tool: LlmTool): OpenAiTool {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  };
}

export function normalizeUsage(
  model: OpenAiModel,
  usage: OpenAiUsage,
  pricing?: OpenAiModelPricing,
): Usage {
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const cost = computeUsageCost(
    model,
    {
      inputTokens: usage.prompt_tokens,
      cachedInputTokens: cached,
      outputTokens: usage.completion_tokens,
    },
    pricing,
  );
  return {
    inputTokens: usage.prompt_tokens,
    outputTokens: usage.completion_tokens,
    ...(cached > 0 ? { cachedInputTokens: cached } : {}),
    cost,
  };
}

export function extractText(response: OpenAiResponse): string {
  const choice = response.choices[0];
  if (choice === undefined) return "";
  return choice.message.content ?? "";
}

export function extractToolCalls(
  response: OpenAiResponse,
): ReadonlyArray<{ id: string; name: string; input: unknown }> {
  const choice = response.choices[0];
  if (choice === undefined) return [];
  const calls: Array<{ id: string; name: string; input: unknown }> = [];
  for (const call of choice.message.tool_calls ?? []) {
    let input: unknown = {};
    try {
      input = call.function.arguments.length > 0 ? JSON.parse(call.function.arguments) : {};
    } catch {
      input = call.function.arguments;
    }
    calls.push({ id: call.id, name: call.function.name, input });
  }
  return calls;
}
