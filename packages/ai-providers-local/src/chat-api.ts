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

import { localUsage } from "./pricing.js";

export interface LocalChatRequest {
  readonly model: string;
  readonly messages: readonly LocalMessage[];
  readonly tools?: readonly LocalTool[];
  readonly max_tokens?: number;
  readonly temperature?: number;
  readonly response_format?: { readonly type: "json_object" };
  readonly stream?: boolean;
  readonly stream_options?: { readonly include_usage: true };
  /**
   * The OpenAI-compatible end-user identifier. Carries the tenant pseudonym and nothing else
   * (ADR-0456); absent when the deployment configured none, never the raw tenant id.
   */
  readonly user?: string;
}

export interface LocalToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: { readonly name: string; readonly arguments: string };
}

/** A user message's content when it carries an attachment (ADR-0498). */
export type LocalContentPart =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image_url"; readonly image_url: { readonly url: string } };

export interface LocalMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string | null | readonly LocalContentPart[];
  readonly name?: string;
  readonly tool_call_id?: string;
  readonly tool_calls?: readonly LocalToolCall[];
}

export interface LocalTool {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: unknown;
  };
}

export interface LocalUsage {
  readonly prompt_tokens?: number;
  readonly completion_tokens?: number;
  readonly total_tokens?: number;
  readonly prompt_tokens_details?: { readonly cached_tokens?: number };
}

export interface LocalResponseMessage {
  readonly role: "assistant";
  readonly content: string | null;
  readonly tool_calls?: readonly LocalToolCall[];
}

export interface LocalResponse {
  readonly id?: string;
  readonly model?: string;
  readonly choices: readonly {
    readonly index: number;
    readonly message: LocalResponseMessage;
    readonly finish_reason: string | null;
  }[];
  readonly usage?: LocalUsage;
}

/**
 * What an OpenAI-compatible server takes beside text (ADR-0498): PNG and JPEG as an `image_url`
 * part carrying a data URI, which is what Ollama, vLLM and LM Studio read for a vision model. No
 * `detail`, which not every such server accepts.
 *
 * Bounded only by the context window, because a self-hosted vision model tokenises an image however
 * it was trained to — a fixed count for one, a resolution-dependent count for another — and nothing
 * in this process can tell which model is behind the URL. That over-counts, and for a server priced
 * at zero (the default) it costs nothing at all.
 *
 * A PDF is not offered: the OpenAI-compatible chat format has no document part these servers share.
 * A model that is not a vision model will refuse or ignore an image; that is the server's answer to
 * give, and it is not something a declaration made here could know.
 */
export const LOCAL_ATTACHMENT_SUPPORT: AttachmentSupport = {
  "image/png": {
    accepted: true,
    inputTokenBound: "context_window",
    basis: "a self-hosted model's image tokenisation is not knowable from its URL",
  },
  "image/jpeg": {
    accepted: true,
    inputTokenBound: "context_window",
    basis: "a self-hosted model's image tokenisation is not knowable from its URL",
  },
  "application/pdf": {
    accepted: false,
    reason: "the OpenAI-compatible chat format has no document part self-hosted servers share",
  },
};

const PROVIDER_LABEL = "local";

export const DEFAULT_MAX_TOKENS = 2_048;

export interface BuildRequestOptions {
  readonly defaultModel: string;
  readonly defaultMaxTokens?: number;
  readonly stream?: boolean;
}

/**
 * Builds an OpenAI-compatible chat request. Local servers (Ollama, vLLM,
 * LM Studio, llama.cpp) use the classic `max_tokens` field rather than
 * OpenAI's newer `max_completion_tokens`, so that is what we emit.
 */
export function buildLocalRequest(
  req: CompletionRequest,
  opts: BuildRequestOptions,
): LocalChatRequest {
  const model = req.model ?? opts.defaultModel;
  const maxTokens = req.maxTokens ?? opts.defaultMaxTokens ?? DEFAULT_MAX_TOKENS;
  const messages = req.messages.map(toLocalMessage);
  const tools = req.tools?.map(buildTool);
  const pseudonym = tenantPseudonymForWire(req);
  return {
    model,
    messages,
    max_tokens: maxTokens,
    ...(tools !== undefined && tools.length > 0 ? { tools } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    ...(req.jsonMode === true ? { response_format: { type: "json_object" } } : {}),
    ...(opts.stream === true
      ? { stream: true, stream_options: { include_usage: true } }
      : opts.stream === false
        ? { stream: false }
        : {}),
    ...(pseudonym !== undefined ? { user: pseudonym } : {}),
  };
}

function toLocalMessage(m: LlmMessage): LocalMessage {
  assertAttachmentsAccepted(PROVIDER_LABEL, LOCAL_ATTACHMENT_SUPPORT, m.role, m.attachments);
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
    const tool_calls: LocalToolCall[] = toolUses.map((u) => ({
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
  const content: string | readonly LocalContentPart[] =
    attachments.length === 0
      ? m.content
      : [
          ...(m.content.length > 0 ? [{ type: "text" as const, text: m.content }] : []),
          ...attachments.map(
            (att): LocalContentPart => ({
              type: "image_url",
              image_url: { url: attachmentDataUri(att) },
            }),
          ),
        ];
  return {
    role: "user",
    content,
    ...(m.name !== undefined ? { name: m.name } : {}),
  };
}

function buildTool(tool: LlmTool): LocalTool {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  };
}

export function normalizeUsage(usage: LocalUsage | undefined): Usage {
  const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
  return localUsage({
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
    cachedInputTokens: cached,
  });
}

export function extractText(response: LocalResponse): string {
  const choice = response.choices[0];
  if (choice === undefined) return "";
  return choice.message.content ?? "";
}

export function extractToolCalls(
  response: LocalResponse,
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
