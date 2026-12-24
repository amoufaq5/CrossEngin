import { sha256 } from "@crossengin/crypto";

import type { DispatchInput } from "./notification-store.js";

/**
 * Team chat's vocabulary and its pure rules (ADR-0566): what a channel is, who may see it, how a
 * message is bounded and how a mention becomes a notice. The store and the routes read these; nothing
 * here touches a database or a request.
 */

/** The four kinds of conversation. Mirrored by `meta.chat_channels.kind`'s CHECK. */
export const CHAT_CHANNEL_KINDS = ["public", "private", "direct", "record"] as const;
export type ChatChannelKind = (typeof CHAT_CHANNEL_KINDS)[number];

/** A member's standing in a conversation. Mirrored by `meta.chat_members.role`'s CHECK. */
export const CHAT_MEMBER_ROLES = ["owner", "member"] as const;
export type ChatMemberRole = (typeof CHAT_MEMBER_ROLES)[number];

/** The longest message, in characters; the column's CHECK says the same. */
export const CHAT_MESSAGE_MAX_CHARS = 4000;
/** The most people one message may mention; the column's CHECK says the same. */
export const CHAT_MENTION_LIMIT = 20;
/** The most people in a direct conversation, the person opening it included. */
export const CHAT_DIRECT_MAX_MEMBERS = 8;
/** The longest channel topic. */
export const CHAT_TOPIC_MAX_CHARS = 500;
/** The most messages one page answers, and its default. */
export const CHAT_PAGE_MAX = 100;
export const CHAT_PAGE_DEFAULT = 50;
/** The most search results one request answers. */
export const CHAT_SEARCH_LIMIT = 50;
/** The fewest characters a search term needs, so a one-letter term does not scan every message. */
export const CHAT_SEARCH_MIN_CHARS = 2;
/** The most record discussions one channel list re-checks; past it the oldest are not listed. */
export const CHAT_RECORD_CHANNEL_CHECK_LIMIT = 100;
/**
 * How often the console asks for new messages while a conversation is open and the page is visible,
 * and how often it refreshes the unread badge. Polling, not a socket (ADR-0566): every request goes
 * through the gateway's whole pipeline, so the same checks answer a poll as answer a post.
 */
export const CHAT_MESSAGE_POLL_MS = 4_000;
export const CHAT_UNREAD_POLL_MS = 30_000;

/** A channel name: lower case, digits, `-` and `_`, starting with a letter or digit. */
export const CHAT_CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,79}$/;
export const CHAT_ENTITY_RE = /^[A-Z][A-Za-z0-9]{0,99}$/;
export const CHAT_RECORD_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
export const CHAT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isChatUuid(value: unknown): value is string {
  return typeof value === "string" && CHAT_UUID_RE.test(value);
}

/** The digest that identifies a direct conversation by its people, whatever order they were named in. */
export function directKeyOf(memberIds: readonly string[]): string {
  const ids = [...new Set(memberIds.map((id) => id.toLowerCase()))].sort();
  return sha256(`crossengin.chat.direct.v1\n${ids.join("\n")}`);
}

export type ChatTextDecision =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "invalid"; readonly detail: string };

/**
 * A message's text, trimmed. Refused when empty or over the cap, never cut: a message shortened by the
 * server says something its author did not write.
 */
export function decideMessageBody(raw: unknown): ChatTextDecision {
  if (typeof raw !== "string") return { kind: "invalid", detail: "body must be a string" };
  const text = raw.trim();
  if (text.length === 0) return { kind: "invalid", detail: "body must not be empty" };
  if ([...text].length > CHAT_MESSAGE_MAX_CHARS || text.length > CHAT_MESSAGE_MAX_CHARS) {
    return {
      kind: "invalid",
      detail: `body must be at most ${CHAT_MESSAGE_MAX_CHARS.toString()} characters`,
    };
  }
  return { kind: "ok", text };
}

export function decideTopic(raw: unknown): ChatTextDecision | { readonly kind: "absent" } {
  if (raw === undefined || raw === null) return { kind: "absent" };
  if (typeof raw !== "string") return { kind: "invalid", detail: "topic must be a string" };
  const text = raw.trim();
  if (text.length === 0) return { kind: "absent" };
  if (text.length > CHAT_TOPIC_MAX_CHARS) {
    return {
      kind: "invalid",
      detail: `topic must be at most ${CHAT_TOPIC_MAX_CHARS.toString()} characters`,
    };
  }
  return { kind: "ok", text };
}

export type MentionDecision =
  | { readonly kind: "ok"; readonly ids: readonly string[] }
  | { readonly kind: "invalid"; readonly detail: string };

/** The people a message names, de-duplicated, as lower-case uuids. */
export function decideMentions(raw: unknown): MentionDecision {
  if (raw === undefined || raw === null) return { kind: "ok", ids: [] };
  if (!Array.isArray(raw))
    return { kind: "invalid", detail: "mentions must be an array of user ids" };
  const ids: string[] = [];
  for (const value of raw) {
    if (typeof value !== "string" || !CHAT_UUID_RE.test(value.toLowerCase())) {
      return { kind: "invalid", detail: "each mention must be a user id" };
    }
    const id = value.toLowerCase();
    if (!ids.includes(id)) ids.push(id);
  }
  if (ids.length > CHAT_MENTION_LIMIT) {
    return {
      kind: "invalid",
      detail: `a message may mention at most ${CHAT_MENTION_LIMIT.toString()} people`,
    };
  }
  return { kind: "ok", ids };
}

/**
 * Whether a person may see a conversation without a record check. A public channel is open to every
 * person in the company; a private or direct one only to its members. A record discussion is answered
 * by the record — whether this person may read it now — which the routes ask on every request.
 */
export function channelOpenTo(kind: ChatChannelKind, isMember: boolean): boolean | "ask_record" {
  switch (kind) {
    case "public":
      return true;
    case "private":
    case "direct":
      return isMember;
    case "record":
      return "ask_record";
  }
}

/** Kinds a person may invite someone into. A direct conversation is opened afresh with the new set. */
export const CHAT_INVITABLE_KINDS: ReadonlySet<ChatChannelKind> = new Set(["public", "private"]);
/** Kinds whose name and topic an owner may change. */
export const CHAT_RENAMEABLE_KINDS: ReadonlySet<ChatChannelKind> = new Set(["public", "private"]);

// ── Mention notices ───────────────────────────────────────────────────────────────────────────────

/** The template an @mention notice is filed under in `meta.notification_dispatches`. */
export const CHAT_MENTION_TEMPLATE = "chat.mention";
export const CHAT_MENTION_TEMPLATE_VERSION = "1.0.0";
const CHAT_REQUESTING_SYSTEM = "operate-server.team-chat";

/** One notice per message per person: a second post, an edit or a retry finds the first. */
export function mentionIdempotencyKey(messageId: string, userId: string): string {
  return `${CHAT_MENTION_TEMPLATE}:${messageId}:${userId}`;
}

/**
 * The in-app notice telling a person they were mentioned. It carries no text from the message: the
 * ledger stores no text, and the inbox renders this from the correlation id alone, so what a person
 * sees there is "you were mentioned" and a link — the words are behind the conversation's own checks.
 */
export function buildMentionDispatch(input: {
  readonly tenantId: string;
  readonly channelId: string;
  readonly channelKind: ChatChannelKind;
  readonly messageId: string;
  readonly mentionedUserId: string;
  readonly now: string;
}): DispatchInput {
  const idempotencyKey = mentionIdempotencyKey(input.messageId, input.mentionedUserId);
  const correlationId = `${input.channelKind}:${input.channelId}:${input.messageId}`;
  return {
    id: `disp_${sha256(idempotencyKey).slice(0, 32)}`,
    tenantId: input.tenantId,
    templateId: CHAT_MENTION_TEMPLATE,
    templateVersion: CHAT_MENTION_TEMPLATE_VERSION,
    locale: "en",
    channel: "in_app",
    category: "system_notice",
    priority: "normal",
    audienceJson: { kind: "specific_user", userId: input.mentionedUserId },
    variablesSha256: sha256(JSON.stringify([CHAT_MENTION_TEMPLATE, correlationId])),
    correlationId,
    idempotencyKey,
    status: "queued",
    queuedAt: input.now,
    startedAt: null,
    completedAt: null,
    recipientCount: 1,
    deliveredCount: 0,
    failedCount: 0,
    suppressedCount: 0,
    cancelledReason: null,
    requestedBy: null,
    requestingSystem: CHAT_REQUESTING_SYSTEM,
  };
}

export interface ChatNoticeContent {
  readonly title: string;
  readonly detail: string;
  readonly href: string | null;
}

/** What the inbox shows for a mention notice, from its correlation id; `null` for any other notice. */
export function chatNoticeContent(
  templateId: string,
  correlationId: string | null,
): ChatNoticeContent | null {
  if (templateId !== CHAT_MENTION_TEMPLATE || correlationId === null) return null;
  const parts = correlationId.split(":");
  if (parts.length !== 3) return null;
  const [kind, channelId, messageId] = parts as [string, string, string];
  if (!(CHAT_CHANNEL_KINDS as readonly string[]).includes(kind)) return null;
  if (!CHAT_UUID_RE.test(channelId) || !CHAT_UUID_RE.test(messageId)) return null;
  const where =
    kind === "direct"
      ? "a direct message"
      : kind === "record"
        ? "a record discussion"
        : "a channel";
  return {
    title: `You were mentioned in ${where}`,
    detail: "Open the conversation to read the message.",
    href: `/chat?channel=${channelId}&message=${messageId}`,
  };
}

/* ---------------------------------------------------------------- search terms (ADR-0574) */

/**
 * The longest stored word, in characters. A longer word is stored by its first 32 characters, and a
 * longer search word is looked up by the same prefix: the body is re-checked with the whole term, so
 * truncation costs precision of the index and never an answer.
 */
export const CHAT_TERM_MAX_CHARS = 32;

/**
 * The form a word is stored and looked up in: NFKD, combining marks (Latin accents, Arabic harakat)
 * and the Arabic tatweel removed, lowercased. Folding only ever **widens** the candidates the index
 * returns; the message body is re-checked with the term exactly as typed, so the answer is what the
 * unindexed search answered.
 */
export function foldChatText(text: string): string {
  // Final sigma folds to sigma: JavaScript lowercases a word-final capital sigma to "ς" while a
  // lowercase prefix someone types carries "σ", and the database's ILIKE equates the two.
  return text
    .normalize("NFKD")
    .replace(/[\p{M}\u0640]/gu, "")
    .toLowerCase()
    .replace(/ς/gu, "σ");
}

/** The distinct folded words of a text, each truncated to {@link CHAT_TERM_MAX_CHARS} characters. */
export function chatWords(text: string): readonly string[] {
  const out = new Set<string>();
  for (const m of foldChatText(text).matchAll(/[\p{L}\p{N}]+/gu)) {
    const word = [...m[0]].slice(0, CHAT_TERM_MAX_CHARS).join("");
    if (word !== "") out.add(word);
  }
  return [...out];
}

/** The rows a message's body is indexed by: its distinct words as UTF-8 bytes. */
export function chatMessageTerms(body: string): readonly Buffer[] {
  return chatWords(body).map((w) => Buffer.from(w, "utf8"));
}

/**
 * The byte range `[lo, hi)` every stored word starting with `prefix` falls in. UTF-8 never contains
 * the byte 0xFF, so incrementing the last byte of a non-empty encoding never carries.
 */
export function chatTermRange(prefix: string): { readonly lo: Buffer; readonly hi: Buffer } {
  const lo = Buffer.from(prefix, "utf8");
  const hi = Buffer.from(lo);
  const last = hi.length - 1;
  hi[last] = (hi[last] ?? 0) + 1;
  return { lo, hi };
}

/**
 * The word a search is looked up by, or `null` when the term has none the index can answer for.
 *
 * If a term occurs in a body, every word of it **after the first** begins at a word boundary of the
 * body (it follows a separator in the term, so it follows one in the body), so a body word starts
 * with it. The first word may begin mid-word (`voice` inside `invoice`). So the longest word after
 * the first is used; a one-word term uses its only word, which finds the word at a word's start and
 * not inside one — the one narrowing of the indexed search, stated in ADR-0574.
 */
export function chatSearchWord(term: string): string | null {
  const folded = foldChatText(term);
  const words = [...folded.matchAll(/[\p{L}\p{N}]+/gu)].map((m) =>
    [...m[0]].slice(0, CHAT_TERM_MAX_CHARS).join(""),
  );
  if (words.length === 0) return null;
  // A term that starts with a separator puts its first word at a word boundary too.
  const firstAtBoundary = !/^[\p{L}\p{N}]/u.test(folded);
  const candidates = words.length > 1 && !firstAtBoundary ? words.slice(1) : words;
  let best = candidates[0] ?? null;
  for (const w of candidates) if ([...w].length > [...(best ?? "")].length) best = w;
  return best;
}
