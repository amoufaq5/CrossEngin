import { describe, expect, it } from "vitest";

import {
  CHAT_CHANNEL_KINDS,
  CHAT_MENTION_LIMIT,
  CHAT_MENTION_TEMPLATE,
  CHAT_MESSAGE_MAX_CHARS,
  buildMentionDispatch,
  channelOpenTo,
  chatNoticeContent,
  decideMentions,
  decideMessageBody,
  decideTopic,
  directKeyOf,
  mentionIdempotencyKey,
} from "./team-chat-model.js";

const A = "0190f3a2-0000-7000-8000-00000000000a";
const B = "0190f3a2-0000-7000-8000-00000000000b";
const T = "0190f3a2-0000-7000-8000-0000000000aa";
const C = "0190f3a2-0000-7000-8000-0000000000cc";
const M = "0190f3a2-0000-7000-8000-0000000000dd";

describe("message text", () => {
  it("trims and keeps the text", () => {
    expect(decideMessageBody("  hello  ")).toEqual({ kind: "ok", text: "hello" });
  });

  it("refuses empty, non-string and over-long text rather than cutting it", () => {
    expect(decideMessageBody("   ").kind).toBe("invalid");
    expect(decideMessageBody(12).kind).toBe("invalid");
    expect(decideMessageBody("x".repeat(CHAT_MESSAGE_MAX_CHARS)).kind).toBe("ok");
    expect(decideMessageBody("x".repeat(CHAT_MESSAGE_MAX_CHARS + 1)).kind).toBe("invalid");
  });

  it("reads an empty topic as no topic", () => {
    expect(decideTopic("")).toEqual({ kind: "absent" });
    expect(decideTopic(undefined)).toEqual({ kind: "absent" });
    expect(decideTopic(" Sales ")).toEqual({ kind: "ok", text: "Sales" });
    expect(decideTopic(3).kind).toBe("invalid");
  });
});

describe("mentions", () => {
  it("de-duplicates and lower-cases", () => {
    expect(decideMentions([A, A.toUpperCase(), B])).toEqual({ kind: "ok", ids: [A, B] });
  });

  it("refuses a non-uuid and more than the limit", () => {
    expect(decideMentions(["nobody"]).kind).toBe("invalid");
    expect(decideMentions("x").kind).toBe("invalid");
    const many = Array.from(
      { length: CHAT_MENTION_LIMIT + 1 },
      (_, i) => `0190f3a2-0000-7000-8000-${i.toString(16).padStart(12, "0")}`,
    );
    expect(decideMentions(many).kind).toBe("invalid");
  });

  it("treats absent as none", () => {
    expect(decideMentions(undefined)).toEqual({ kind: "ok", ids: [] });
  });
});

describe("direct conversations", () => {
  it("are keyed by their people whatever the order", () => {
    expect(directKeyOf([A, B])).toBe(directKeyOf([B, A.toUpperCase(), B]));
    expect(directKeyOf([A, B])).not.toBe(directKeyOf([A]));
    expect(directKeyOf([A, B])).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("who may see a conversation", () => {
  it("opens a public channel to everyone, a private or direct one to members, and asks the record otherwise", () => {
    expect(channelOpenTo("public", false)).toBe(true);
    expect(channelOpenTo("private", false)).toBe(false);
    expect(channelOpenTo("private", true)).toBe(true);
    expect(channelOpenTo("direct", false)).toBe(false);
    // Membership is not what decides a record discussion: losing the record loses it.
    expect(channelOpenTo("record", true)).toBe("ask_record");
    expect(channelOpenTo("record", false)).toBe("ask_record");
  });

  it("answers every kind", () => {
    for (const kind of CHAT_CHANNEL_KINDS) expect(channelOpenTo(kind, true)).not.toBeUndefined();
  });
});

describe("mention notices", () => {
  it("are one per message per person, and carry no message text", () => {
    const d = buildMentionDispatch({
      tenantId: T,
      channelId: C,
      channelKind: "record",
      messageId: M,
      mentionedUserId: B,
      now: "2026-12-21T10:00:00.000Z",
    });
    expect(d.idempotencyKey).toBe(mentionIdempotencyKey(M, B));
    expect(d.id).toMatch(/^disp_[0-9a-f]{32}$/);
    expect(d.templateId).toBe(CHAT_MENTION_TEMPLATE);
    expect(d.channel).toBe("in_app");
    expect(d.audienceJson).toEqual({ kind: "specific_user", userId: B });
    expect(d.correlationId).toBe(`record:${C}:${M}`);
    const again = buildMentionDispatch({
      tenantId: T,
      channelId: C,
      channelKind: "record",
      messageId: M,
      mentionedUserId: B,
      now: "2026-12-21T11:00:00.000Z",
    });
    expect(again.id).toBe(d.id);
  });

  it("render as a link to the conversation, and nothing for another template or a malformed id", () => {
    expect(chatNoticeContent(CHAT_MENTION_TEMPLATE, `public:${C}:${M}`)).toEqual({
      title: "You were mentioned in a channel",
      detail: "Open the conversation to read the message.",
      href: `/chat?channel=${C}&message=${M}`,
    });
    expect(chatNoticeContent(CHAT_MENTION_TEMPLATE, `direct:${C}:${M}`)?.title).toContain(
      "direct message",
    );
    expect(chatNoticeContent("automation.job_failed", `public:${C}:${M}`)).toBeNull();
    expect(chatNoticeContent(CHAT_MENTION_TEMPLATE, `public:${C}`)).toBeNull();
    expect(chatNoticeContent(CHAT_MENTION_TEMPLATE, `public:x:${M}`)).toBeNull();
    expect(chatNoticeContent(CHAT_MENTION_TEMPLATE, null)).toBeNull();
  });
});
