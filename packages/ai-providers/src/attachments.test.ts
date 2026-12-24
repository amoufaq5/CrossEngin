import { describe, expect, it } from "vitest";

import {
  ATTACHMENT_MEDIA_TYPES,
  AttachmentNotAccepted,
  LlmAttachmentSchema,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_BASE64_CHARS,
  NO_ATTACHMENT_SUPPORT,
  acceptedMediaTypes,
  assertAttachmentsAccepted,
  attachmentContentMatches,
  attachmentDataUri,
  attachmentInputTokenBound,
  attachmentRefusal,
  decodedBase64Length,
  type AttachmentSupport,
} from "./attachments.js";
import { CompletionRequestSchema } from "./types.js";

function b64(bytes: readonly number[]): string {
  return btoa(String.fromCharCode(...bytes));
}

const PNG_1X1 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const JPEG = b64([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PDF = b64([...Array.from("%PDF-1.7\n%", (c) => c.charCodeAt(0)), 0xe2, 0xe3]);

const SUPPORT: AttachmentSupport = {
  "image/png": { accepted: true, inputTokenBound: 100, basis: "test" },
  "image/jpeg": { accepted: true, inputTokenBound: 200, basis: "test" },
  "application/pdf": { accepted: true, inputTokenBound: "context_window", basis: "test" },
};

describe("attachment vocabulary", () => {
  it("is the three media types", () => {
    expect(ATTACHMENT_MEDIA_TYPES).toEqual(["image/png", "image/jpeg", "application/pdf"]);
  });

  it("caps the encoded length at the encoding of the byte cap", () => {
    expect(MAX_ATTACHMENT_BASE64_CHARS).toBe(Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4);
  });

  it("measures decoded length including padding", () => {
    expect(decodedBase64Length(b64([1]))).toBe(1);
    expect(decodedBase64Length(b64([1, 2]))).toBe(2);
    expect(decodedBase64Length(b64([1, 2, 3]))).toBe(3);
  });
});

describe("LlmAttachmentSchema", () => {
  it("accepts each media type whose bytes carry its signature", () => {
    expect(
      LlmAttachmentSchema.safeParse({ mediaType: "image/png", dataBase64: PNG_1X1 }).success,
    ).toBe(true);
    expect(
      LlmAttachmentSchema.safeParse({ mediaType: "image/jpeg", dataBase64: JPEG }).success,
    ).toBe(true);
    expect(
      LlmAttachmentSchema.safeParse({ mediaType: "application/pdf", dataBase64: PDF }).success,
    ).toBe(true);
  });

  it("refuses a label the content contradicts", () => {
    const r = LlmAttachmentSchema.safeParse({ mediaType: "image/png", dataBase64: PDF });
    expect(r.success).toBe(false);
    expect(attachmentContentMatches("application/pdf", PNG_1X1)).toBe(false);
  });

  it("refuses an unlisted media type, malformed base64 and an unknown key", () => {
    expect(
      LlmAttachmentSchema.safeParse({ mediaType: "image/gif", dataBase64: PNG_1X1 }).success,
    ).toBe(false);
    expect(
      LlmAttachmentSchema.safeParse({ mediaType: "image/png", dataBase64: "iVBO!w0K" }).success,
    ).toBe(false);
    expect(
      LlmAttachmentSchema.safeParse({ mediaType: "image/png", dataBase64: "iVBORw0" }).success,
    ).toBe(false);
    expect(
      LlmAttachmentSchema.safeParse({ mediaType: "image/png", dataBase64: PNG_1X1, url: "x" })
        .success,
    ).toBe(false);
  });

  it("refuses content over the byte cap", () => {
    const over = "iVBORw0K" + "A".repeat(MAX_ATTACHMENT_BASE64_CHARS - 8);
    // The encoded length is exactly the cap, which decodes to at most the cap: admitted by size.
    expect(decodedBase64Length(over)).toBeLessThanOrEqual(MAX_ATTACHMENT_BYTES);
    const tooLong = over + "AAAA";
    expect(
      LlmAttachmentSchema.safeParse({ mediaType: "image/png", dataBase64: tooLong }).success,
    ).toBe(false);
  });

  it("rides on a message, at most four", () => {
    const att = { mediaType: "image/png", dataBase64: PNG_1X1 };
    const base = { task: "planner", tenantId: "t", sessionId: "s" };
    expect(
      CompletionRequestSchema.safeParse({
        ...base,
        messages: [{ role: "user", content: "", attachments: [att] }],
      }).success,
    ).toBe(true);
    expect(
      CompletionRequestSchema.safeParse({
        ...base,
        messages: [{ role: "user", content: "", attachments: [att, att, att, att, att] }],
      }).success,
    ).toBe(false);
  });
});

describe("support maps", () => {
  it("the empty declaration accepts nothing", () => {
    expect(acceptedMediaTypes(NO_ATTACHMENT_SUPPORT)).toEqual([]);
    expect(attachmentRefusal(NO_ATTACHMENT_SUPPORT, [{ mediaType: "image/png" }])?.mediaType).toBe(
      "image/png",
    );
  });

  it("names the first refused attachment", () => {
    const partial: AttachmentSupport = {
      ...SUPPORT,
      "application/pdf": { accepted: false, reason: "no pdf" },
    };
    expect(attachmentRefusal(partial, [{ mediaType: "image/png" }])).toBeNull();
    expect(
      attachmentRefusal(partial, [{ mediaType: "image/png" }, { mediaType: "application/pdf" }]),
    ).toEqual({
      mediaType: "application/pdf",
      reason: "no pdf",
    });
  });

  it("the builders' check throws on a refused type and on a non-user message", () => {
    const att = { mediaType: "image/png" as const, dataBase64: PNG_1X1 };
    expect(() => assertAttachmentsAccepted("p", SUPPORT, "user", [att])).not.toThrow();
    expect(() => assertAttachmentsAccepted("p", SUPPORT, "user", undefined)).not.toThrow();
    expect(() => assertAttachmentsAccepted("p", NO_ATTACHMENT_SUPPORT, "user", [att])).toThrow(
      AttachmentNotAccepted,
    );
    expect(() => assertAttachmentsAccepted("p", SUPPORT, "assistant", [att])).toThrow(
      /user message/,
    );
  });

  it("renders a data uri", () => {
    expect(attachmentDataUri({ mediaType: "image/png", dataBase64: PNG_1X1 })).toBe(
      `data:image/png;base64,${PNG_1X1}`,
    );
  });
});

describe("attachmentInputTokenBound", () => {
  it("sums declared per-attachment bounds", () => {
    expect(
      attachmentInputTokenBound(
        SUPPORT,
        [{ mediaType: "image/png" }, { mediaType: "image/jpeg" }],
        8_000,
      ),
    ).toEqual({
      kind: "bounded",
      tokens: 300,
      contextWindowBound: false,
    });
  });

  it("adds the whole context window once for anything bounded only by it", () => {
    expect(
      attachmentInputTokenBound(
        SUPPORT,
        [
          { mediaType: "application/pdf" },
          { mediaType: "application/pdf" },
          { mediaType: "image/png" },
        ],
        8_000,
      ),
    ).toEqual({ kind: "bounded", tokens: 8_100, contextWindowBound: true });
  });

  it("refuses to bound a context-window attachment with no window", () => {
    expect(
      attachmentInputTokenBound(SUPPORT, [{ mediaType: "application/pdf" }], undefined).kind,
    ).toBe("unbounded");
  });

  it("refuses to bound a refused attachment", () => {
    expect(
      attachmentInputTokenBound(NO_ATTACHMENT_SUPPORT, [{ mediaType: "image/png" }], 8_000).kind,
    ).toBe("unbounded");
  });
});
