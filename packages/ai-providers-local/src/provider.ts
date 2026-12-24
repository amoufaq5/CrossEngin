import {
  ProviderInactivityTimeout,
  resolveInactivityTimeoutMs,
  startInactivityWatchdog,
  tenantPseudonymForWire,
  type InactivityWatchdog,
} from "@crossengin/ai-providers";
import type {
  CompletionChunk,
  CompletionRequest,
  EmbeddingRequest,
  EmbeddingResponse,
  LlmProvider,
  ProviderCapabilities,
  ProviderPricing,
  Region,
  Usage,
} from "@crossengin/ai-providers";

import { LOCAL_ATTACHMENT_SUPPORT, buildLocalRequest, type LocalResponse } from "./chat-api.js";
import { LocalProviderError, fromHttpResponse, fromNetworkError } from "./errors.js";
import { LOCAL_ZERO_PRICING, priceLocalUsage } from "./pricing.js";
import { chunksFromSse, readSseStream } from "./streaming.js";

/** Ollama's OpenAI-compatible endpoint. Includes the `/v1` version segment. */
export const DEFAULT_LOCAL_BASE_URL = "http://localhost:11434/v1";
export const DEFAULT_LOCAL_MODEL = "llama3.1";

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  body: ReadableStream<Uint8Array> | null;
}>;

export interface LocalLlmProviderOptions {
  /** Default chat model name, e.g. "llama3.1", "qwen2.5", "mistral". */
  readonly defaultModel?: string;
  /** Base URL of the OpenAI-compatible server (default Ollama on :11434/v1). */
  readonly baseUrl?: string;
  /** Optional bearer token (some servers, e.g. LM Studio behind a proxy, want one). */
  readonly apiKey?: string;
  /** Provider id used by the router (default "local"). */
  readonly id?: string;
  /** Models advertised on `.models` (defaults to just the default model). */
  readonly models?: readonly string[];
  readonly defaultEmbeddingModel?: string;
  readonly defaultMaxTokens?: number;
  readonly maxContextTokens?: number;
  /**
   * Residency regions this provider satisfies. Local inference never leaves the
   * operator's hardware, so by default it satisfies every region.
   */
  readonly residency?: readonly Region[];
  readonly capabilities?: Partial<ProviderCapabilities>;
  readonly fetch?: FetchLike;
  /**
   * Abort a call the server sends nothing for this long (`startInactivityWatchdog`). A CPU-served
   * model can take minutes over a long reply, which an inactivity clock tolerates as long as tokens
   * keep arriving.
   */
  readonly inactivityTimeoutMs?: number;
  /** What a token costs this deployment; absent, every call costs 0 (`priceLocalUsage`). */
  readonly pricingOverride?: ProviderPricing;
}

interface LocalEmbeddingApiResponse {
  readonly data: readonly { readonly embedding: readonly number[]; readonly index: number }[];
  readonly model?: string;
  readonly usage?: { readonly prompt_tokens?: number; readonly total_tokens?: number };
}

const ALL_REGIONS: readonly Region[] = ["eu", "us", "me", "ap", "sa"];

const DEFAULT_CAPABILITIES: ProviderCapabilities = {
  chat: true,
  streaming: true,
  toolUse: true,
  jsonMode: true,
  embedding: true,
  maxContextTokens: 8_192,
  supportsThinking: false,
};

/**
 * An `LlmProvider` backed by any local OpenAI-compatible inference server —
 * Ollama, vLLM, LM Studio, llama.cpp's server, LocalAI, text-generation-webui.
 * Arbitrary model names are accepted (no fixed allow-list), cost is always
 * zero, and data never leaves the host. Drops straight into the ai-router
 * fallback chain alongside the cloud providers.
 */
export class LocalLlmProvider implements LlmProvider {
  readonly id: string;
  readonly models: readonly string[];
  readonly capabilities: ProviderCapabilities;
  readonly residency: readonly Region[];
  readonly pricing: ProviderPricing;
  readonly attachmentSupport = LOCAL_ATTACHMENT_SUPPORT;

  private readonly defaultModel: string;
  private readonly defaultEmbeddingModel: string;
  private readonly defaultMaxTokens: number | undefined;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetchImpl: FetchLike;
  private readonly inactivityTimeoutMs: number;
  private readonly pricingOverride: ProviderPricing | undefined;

  constructor(opts: LocalLlmProviderOptions = {}) {
    this.defaultModel = opts.defaultModel ?? DEFAULT_LOCAL_MODEL;
    this.defaultEmbeddingModel = opts.defaultEmbeddingModel ?? this.defaultModel;
    this.defaultMaxTokens = opts.defaultMaxTokens;
    this.baseUrl = (opts.baseUrl ?? DEFAULT_LOCAL_BASE_URL).replace(/\/+$/, "");
    this.apiKey = opts.apiKey;
    this.fetchImpl = opts.fetch ?? (globalThis.fetch as FetchLike);
    this.inactivityTimeoutMs = resolveInactivityTimeoutMs(opts.inactivityTimeoutMs);
    this.pricingOverride = opts.pricingOverride;
    this.pricing = opts.pricingOverride ?? LOCAL_ZERO_PRICING;
    this.id = opts.id ?? "local";
    this.models = opts.models ?? [this.defaultModel];
    this.residency = opts.residency ?? ALL_REGIONS;
    this.capabilities = { ...DEFAULT_CAPABILITIES, ...opts.capabilities };
    if (opts.maxContextTokens !== undefined) {
      this.capabilities = { ...this.capabilities, maxContextTokens: opts.maxContextTokens };
    }
  }

  async *complete(req: CompletionRequest): AsyncIterable<CompletionChunk> {
    const built = buildLocalRequest(req, {
      defaultModel: this.defaultModel,
      defaultMaxTokens: this.defaultMaxTokens,
      stream: true,
    });
    const watchdog = startInactivityWatchdog(this.inactivityTimeoutMs);
    try {
      const response = await this.send(watchdog, "/chat/completions", built, true);
      if (response.body === null) {
        throw new LocalProviderError({
          kind: "server_error",
          message: "local streaming response had no body",
          status: response.status,
        });
      }
      for await (const chunk of readSseStream(watchdog.watch(response.body))) {
        yield chunk.kind === "usage_final" && this.pricingOverride !== undefined
          ? { ...chunk, usage: priceLocalUsage(chunk.usage, this.pricingOverride) }
          : chunk;
      }
    } catch (err) {
      throw asTimeout(err);
    } finally {
      watchdog.dispose();
    }
  }

  async embed(req: EmbeddingRequest): Promise<EmbeddingResponse> {
    const model = req.model ?? this.defaultEmbeddingModel;
    // The embedding body carries the pseudonym under the same rule as the chat one (ADR-0456).
    const pseudonym = tenantPseudonymForWire(req);
    const { response, text } = await this.sendForText("/embeddings", {
      model,
      input: req.texts,
      ...(pseudonym !== undefined ? { user: pseudonym } : {}),
    });
    let parsed: LocalEmbeddingApiResponse;
    try {
      parsed = JSON.parse(text) as LocalEmbeddingApiResponse;
    } catch (err) {
      throw new LocalProviderError({
        kind: "server_error",
        message: `failed to parse local embedding response: ${err instanceof Error ? err.message : String(err)}`,
        status: response.status,
      });
    }
    const ordered = [...parsed.data].sort((a, b) => a.index - b.index);
    const vectors = ordered.map((d) => [...d.embedding]);
    const dim = vectors[0]?.length ?? 0;
    if (dim === 0) {
      throw new LocalProviderError({
        kind: "server_error",
        message: "local embedding response contained no vectors",
        status: response.status,
      });
    }
    const usage: Usage = {
      inputTokens: parsed.usage?.prompt_tokens ?? 0,
      outputTokens: 0,
      cost: 0,
    };
    return { vectors, dim, model, usage };
  }

  async completeNonStreaming(req: CompletionRequest): Promise<LocalResponse> {
    const built = buildLocalRequest(req, {
      defaultModel: this.defaultModel,
      defaultMaxTokens: this.defaultMaxTokens,
      stream: false,
    });
    const { response, text } = await this.sendForText("/chat/completions", built);
    try {
      return JSON.parse(text) as LocalResponse;
    } catch (err) {
      throw new LocalProviderError({
        kind: "server_error",
        message: `failed to parse local response: ${err instanceof Error ? err.message : String(err)}`,
        status: response.status,
      });
    }
  }

  chunksFromTextStream(sse: string): readonly CompletionChunk[] {
    return [...chunksFromSse(sse)];
  }

  /** POST under `watchdog`; a non-2xx is thrown as a `LocalProviderError`. */
  private async send(
    watchdog: InactivityWatchdog,
    path: string,
    body: unknown,
    stream: boolean,
  ): ReturnType<FetchLike> {
    let response;
    try {
      response = await watchdog.guard(
        this.fetchImpl(this.url(path), {
          method: "POST",
          headers: this.headers({ stream }),
          body: JSON.stringify(body),
          signal: watchdog.signal,
        }),
      );
    } catch (err) {
      if (err instanceof ProviderInactivityTimeout) throw err;
      throw fromNetworkError(err);
    }
    if (!response.ok) {
      throw fromHttpResponse({
        status: response.status,
        body: await watchdog.guard(response.text()),
      });
    }
    return response;
  }

  private async sendForText(
    path: string,
    body: unknown,
  ): Promise<{ response: Awaited<ReturnType<FetchLike>>; text: string }> {
    const watchdog = startInactivityWatchdog(this.inactivityTimeoutMs);
    try {
      const response = await this.send(watchdog, path, body, false);
      return { response, text: await watchdog.guard(response.text()) };
    } catch (err) {
      throw asTimeout(err);
    } finally {
      watchdog.dispose();
    }
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private headers(_opts: { stream: boolean }): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey !== undefined && this.apiKey.length > 0) {
      headers["authorization"] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }
}

function asTimeout(err: unknown): unknown {
  return err instanceof ProviderInactivityTimeout
    ? new LocalProviderError({ kind: "timeout_error", message: err.message })
    : err;
}
