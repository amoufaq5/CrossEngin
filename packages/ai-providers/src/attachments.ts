import { z } from "zod";

/**
 * A document or picture sent beside a user message (ADR-0498). Three media types and no more: each
 * one a provider accepts is a statement about a wire format and a bill, and a fourth must be a
 * compile error in every provider's support map until somebody says how that provider takes it and
 * what one of them may cost.
 */
export const ATTACHMENT_MEDIA_TYPES = ["image/png", "image/jpeg", "application/pdf"] as const;
export type AttachmentMediaType = (typeof ATTACHMENT_MEDIA_TYPES)[number];

/**
 * The most bytes one attachment may decode to. Every provider here takes the bytes base64-encoded
 * inside one JSON body, and the smallest per-attachment limit among them is a 5 MB image, which is
 * the encoded size of about 3.75 MB: 3 MiB leaves a margin that does not depend on which of the two
 * readings of that limit a vendor applies.
 */
export const MAX_ATTACHMENT_BYTES = 3 * 1024 * 1024;

/** The base64 length of `MAX_ATTACHMENT_BYTES`, padding included. */
export const MAX_ATTACHMENT_BASE64_CHARS = Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4;

export const MAX_ATTACHMENTS_PER_MESSAGE = 4;

const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** The leading bytes each media type's content starts with. Checked, so a label cannot lie. */
const MEDIA_SIGNATURES: Readonly<Record<AttachmentMediaType, readonly number[]>> = {
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  "image/jpeg": [0xff, 0xd8, 0xff],
  // "%PDF-"
  "application/pdf": [0x25, 0x50, 0x44, 0x46, 0x2d],
};

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** Decodes the first `bytes` bytes of a base64 string; fewer when the string is shorter. */
function leadingBytes(base64: string, bytes: number): number[] {
  const chars = Math.ceil(bytes / 3) * 4;
  const out: number[] = [];
  let acc = 0;
  let bits = 0;
  for (const ch of base64.slice(0, chars)) {
    if (ch === "=") break;
    const v = BASE64_ALPHABET.indexOf(ch);
    if (v < 0) break;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >> bits) & 0xff);
    }
  }
  return out.slice(0, bytes);
}

/** The number of bytes a well-formed base64 string decodes to. */
export function decodedBase64Length(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

/** Whether the content's leading bytes are the signature its declared media type starts with. */
export function attachmentContentMatches(
  mediaType: AttachmentMediaType,
  dataBase64: string,
): boolean {
  const signature = MEDIA_SIGNATURES[mediaType];
  const head = leadingBytes(dataBase64, signature.length);
  return head.length === signature.length && signature.every((b, i) => head[i] === b);
}

export const LlmAttachmentSchema = z
  .object({
    mediaType: z.enum(ATTACHMENT_MEDIA_TYPES),
    dataBase64: z.string().min(4).max(MAX_ATTACHMENT_BASE64_CHARS),
  })
  .strict()
  .superRefine((att, ctx) => {
    if (att.dataBase64.length % 4 !== 0 || !BASE64_RE.test(att.dataBase64)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["dataBase64"], message: "not base64" });
      return;
    }
    if (decodedBase64Length(att.dataBase64) > MAX_ATTACHMENT_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dataBase64"],
        message: `decodes to more than ${String(MAX_ATTACHMENT_BYTES)} bytes`,
      });
      return;
    }
    if (!attachmentContentMatches(att.mediaType, att.dataBase64)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["dataBase64"],
        message: `content is not ${att.mediaType}`,
      });
    }
  });
export type LlmAttachment = z.infer<typeof LlmAttachmentSchema>;

/**
 * How a provider takes one media type. `inputTokenBound` is what one attachment may add to the
 * request's billed input, and it feeds a cost ceiling, so it must never be low:
 *
 * - a number is a documented per-attachment maximum (with whatever margin the declaring provider
 *   states), so an estimate built from it is an upper bound;
 * - `context_window` says nothing tighter can be stated — a PDF's text has no bound in its byte
 *   size, and a self-hosted vision model tokenises an image however it was trained to — so the only
 *   honest bound is that no request is billed more input than the model's context window admits.
 */
export type AttachmentAcceptance =
  | { readonly accepted: false; readonly reason: string }
  | {
      readonly accepted: true;
      readonly inputTokenBound: number | "context_window";
      /** Where the bound comes from, for the ADR and the boot line rather than for arithmetic. */
      readonly basis: string;
    };

/** A total map, so a fourth media type cannot reach a provider that never said how it takes it. */
export type AttachmentSupport = Readonly<Record<AttachmentMediaType, AttachmentAcceptance>>;

/** The declaration a provider with no attachment support answers with. */
export const NO_ATTACHMENT_SUPPORT: AttachmentSupport = {
  "image/png": { accepted: false, reason: "this provider takes text only" },
  "image/jpeg": { accepted: false, reason: "this provider takes text only" },
  "application/pdf": { accepted: false, reason: "this provider takes text only" },
};

/** The media types a support map accepts, in `ATTACHMENT_MEDIA_TYPES` order. */
export function acceptedMediaTypes(support: AttachmentSupport): readonly AttachmentMediaType[] {
  return ATTACHMENT_MEDIA_TYPES.filter((t) => support[t].accepted);
}

export interface AttachmentRefusal {
  readonly mediaType: AttachmentMediaType;
  readonly reason: string;
}

/** The first attachment the support map does not accept, or null. */
export function attachmentRefusal(
  support: AttachmentSupport,
  attachments: readonly Pick<LlmAttachment, "mediaType">[],
): AttachmentRefusal | null {
  for (const att of attachments) {
    const acceptance = support[att.mediaType];
    if (!acceptance.accepted) return { mediaType: att.mediaType, reason: acceptance.reason };
  }
  return null;
}

/**
 * Thrown by a request builder handed an attachment its provider does not take, or one on a message
 * that is not the user's — before anything is sent. A caller that checked `attachmentRefusal` first
 * never sees it; it exists so that a caller that did not cannot ship a request the provider would
 * answer with a 400 that names nothing, or worse, silently drop the attachment.
 */
export class AttachmentNotAccepted extends Error {
  override readonly name = "AttachmentNotAccepted";
  constructor(
    readonly provider: string,
    readonly mediaType: AttachmentMediaType | null,
    detail: string,
  ) {
    super(`${provider}: ${detail}`);
  }
}

/** The builders' shared check: throws unless every attachment is accepted and on a user message. */
export function assertAttachmentsAccepted(
  provider: string,
  support: AttachmentSupport,
  role: string,
  attachments: readonly LlmAttachment[] | undefined,
): void {
  if (attachments === undefined || attachments.length === 0) return;
  if (role !== "user") {
    throw new AttachmentNotAccepted(
      provider,
      null,
      `an attachment rides on a user message, not a ${role} one`,
    );
  }
  const refused = attachmentRefusal(support, attachments);
  if (refused !== null) {
    throw new AttachmentNotAccepted(
      provider,
      refused.mediaType,
      `${refused.mediaType} is not accepted: ${refused.reason}`,
    );
  }
}

/** `data:<type>;base64,<data>`, the form an `image_url` part carries inline. */
export function attachmentDataUri(att: LlmAttachment): string {
  return `data:${att.mediaType};base64,${att.dataBase64}`;
}

export type AttachmentInputBound =
  | { readonly kind: "bounded"; readonly tokens: number; readonly contextWindowBound: boolean }
  | { readonly kind: "unbounded"; readonly reason: string };

/**
 * What the attachments may add to a request's billed input, as an upper bound. Every accepted bound
 * is summed; an attachment bounded only by the context window adds the whole window, which over-counts
 * whenever the attachment is small — the safe direction for a number that feeds a ceiling. With no
 * context window to read, such an attachment cannot be bounded and the request must be refused
 * rather than estimated low.
 */
export function attachmentInputTokenBound(
  support: AttachmentSupport,
  attachments: readonly Pick<LlmAttachment, "mediaType">[],
  maxContextTokens: number | undefined,
): AttachmentInputBound {
  let tokens = 0;
  let windowed = false;
  for (const att of attachments) {
    const acceptance = support[att.mediaType];
    if (!acceptance.accepted) {
      return {
        kind: "unbounded",
        reason: `${att.mediaType} is not accepted: ${acceptance.reason}`,
      };
    }
    if (acceptance.inputTokenBound === "context_window") {
      windowed = true;
    } else {
      tokens += acceptance.inputTokenBound;
    }
  }
  if (windowed) {
    if (maxContextTokens === undefined) {
      return {
        kind: "unbounded",
        reason:
          "an attachment's input can be bounded only by the model's context window, which this provider does not declare",
      };
    }
    // Once: the whole request's input cannot exceed one window however many such attachments it has.
    tokens += maxContextTokens;
  }
  return { kind: "bounded", tokens, contextWindowBound: windowed };
}
