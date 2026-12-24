import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  CHAT_MESSAGE_MAX_CHARS,
  CHAT_MESSAGE_POLL_MS,
  CHAT_UNREAD_POLL_MS,
  applyMention,
  mentionAt,
  mentionsIn,
  mergeMessages,
  personLabel,
  type ChatMessage,
} from "./team-chat";

const SERVER_MODEL = fileURLToPath(
  new URL("../../operate-server/src/team-chat-model.ts", import.meta.url),
);

function msg(id: string, seq: number, changeSeq = seq, body: string | null = "x"): ChatMessage {
  return {
    id,
    channelId: "c",
    seq,
    changeSeq,
    authorId: "a",
    authorName: null,
    body,
    threadParentId: null,
    replyCount: 0,
    lastReplyAt: null,
    mentions: [],
    editedAt: null,
    deletedAt: body === null ? "2026-12-21T10:00:00Z" : null,
    createdAt: "2026-12-21T10:00:00Z",
  };
}

describe("the chat client", () => {
  it("holds the server's limits and poll intervals", () => {
    const source = readFileSync(SERVER_MODEL, "utf8");
    const num = (name: string): number => {
      const m = new RegExp(`export const ${name} = ([0-9_]+);`).exec(source);
      return Number((m?.[1] ?? "").replace(/_/g, ""));
    };
    expect(num("CHAT_MESSAGE_MAX_CHARS")).toBe(CHAT_MESSAGE_MAX_CHARS);
    expect(num("CHAT_MESSAGE_POLL_MS")).toBe(CHAT_MESSAGE_POLL_MS);
    expect(num("CHAT_UNREAD_POLL_MS")).toBe(CHAT_UNREAD_POLL_MS);
  });

  it("merges a poll into the screen: new messages added, changed ones replaced, posting order kept", () => {
    const merged = mergeMessages([msg("a", 1), msg("b", 2)], [msg("c", 3), msg("a", 1, 4, null)]);
    expect(merged.map((m) => m.id)).toEqual(["a", "b", "c"]);
    expect(merged[0]?.body).toBeNull();
    // An older version arriving late does not undo a newer one.
    expect(mergeMessages(merged, [msg("a", 1, 2, "old")])[0]?.body).toBeNull();
  });

  it("finds the @name being typed, and only at a word's start", () => {
    expect(mentionAt("hi @al", 6)).toEqual({ start: 3, term: "al" });
    expect(mentionAt("@", 1)).toEqual({ start: 0, term: "" });
    expect(mentionAt("mail@example", 12)).toBeNull();
    expect(mentionAt("hi @al bert", 11)).toBeNull();
    expect(mentionAt("no mention", 10)).toBeNull();
  });

  it("puts a picked person's name in place of what was typed", () => {
    expect(applyMention("hi @al", 3, 6, "Alice")).toEqual({ text: "hi @Alice ", caret: 10 });
    expect(applyMention("@b and more", 0, 2, "Bob")).toEqual({ text: "@Bob  and more", caret: 5 });
  });

  it("mentions only people picked and still named", () => {
    const picked = new Map([
      ["u1", "Alice"],
      ["u2", "Bob"],
    ]);
    expect(mentionsIn("thanks @Alice", picked)).toEqual(["u1"]);
    expect(mentionsIn("thanks @Carol", picked)).toEqual([]);
  });

  it("labels a person by name, else by address", () => {
    expect(personLabel({ userId: "u", displayName: "Alice", email: "a@x" })).toBe("Alice");
    expect(personLabel({ userId: "u", displayName: " ", email: "a@x" })).toBe("a@x");
  });
});
