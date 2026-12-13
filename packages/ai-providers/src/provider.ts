import type { AttachmentSupport } from "./attachments.js";
import type {
  CompletionChunk,
  CompletionRequest,
  EmbeddingRequest,
  EmbeddingResponse,
  ProviderCapabilities,
  ProviderPricing,
  Region,
} from "./types.js";

export interface LlmProvider {
  readonly id: string;
  readonly models: readonly string[];
  readonly capabilities: ProviderCapabilities;
  readonly residency: readonly Region[];
  readonly pricing: ProviderPricing;
  /**
   * Which attachment media types this provider takes, and what one may cost (ADR-0498). Absent
   * means none — a provider that never declared how it takes a document must not be handed one.
   */
  readonly attachmentSupport?: AttachmentSupport;

  complete(req: CompletionRequest): AsyncIterable<CompletionChunk>;
  embed(req: EmbeddingRequest): Promise<EmbeddingResponse>;
}
