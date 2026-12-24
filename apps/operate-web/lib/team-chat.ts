// Team chat's contract with `/v1/chat` (ADR-0566). The server decides who may see a conversation —
// a private one answers "not found" to anyone outside it, and a record's discussion is answered by
// whether the viewer may read the record, asked on every request — so this module holds no copy of
// that rule. What it holds is the client's own arithmetic: merging a poll's changes into what is on
// screen, and finding the `@name` a person is typing.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export type ChatChannelKind = "public" | "private" | "direct" | "record";

export interface ChatPerson {
  readonly userId: string;
  readonly displayName: string | null;
  readonly email: string;
}

export interface ChatChannel {
  readonly id: string;
  readonly kind: ChatChannelKind;
  readonly name: string | null;
  readonly topic: string | null;
  readonly recordEntity: string | null;
  readonly recordId: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly lastSeq: number;
  readonly lastMessageAt: string | null;
  readonly member: boolean;
  readonly role: "owner" | "member" | null;
  readonly lastReadSeq: number | null;
  readonly unread?: number;
  readonly members?: readonly ChatPerson[];
}

export interface ChatMessage {
  readonly id: string;
  readonly channelId: string;
  readonly seq: number;
  readonly changeSeq: number;
  readonly authorId: string;
  readonly authorName: string | null;
  /** `null` exactly when the message was deleted. */
  readonly body: string | null;
  readonly threadParentId: string | null;
  readonly replyCount: number;
  readonly lastReplyAt: string | null;
  readonly mentions: readonly string[];
  readonly editedAt: string | null;
  readonly deletedAt: string | null;
  readonly createdAt: string;
}

export interface ChatMessagePage {
  readonly channel: ChatChannel;
  readonly messages: readonly ChatMessage[];
  readonly parent?: ChatMessage;
  readonly hasMore: boolean;
  readonly cursor: number;
}

/**
 * How often an open conversation asks for changes while the page is visible, and how often the
 * sidebar badge refreshes. Polling, not a socket: every poll passes the gateway's own checks, so a
 * person who loses access to a record stops seeing its discussion at the next poll.
 */
export const CHAT_MESSAGE_POLL_MS = 4_000;
export const CHAT_UNREAD_POLL_MS = 30_000;
/** The longest message the server accepts. */
export const CHAT_MESSAGE_MAX_CHARS = 4000;

const BASE = "/api/v1/chat";

async function call<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(path, {
    method,
    headers:
      body === undefined
        ? { accept: "application/json" }
        : { "content-type": "application/json", accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

export function fetchChannels(): Promise<{
  channels: ChatChannel[];
  publicChannels: ChatChannel[];
}> {
  return call("GET", `${BASE}/channels`);
}

export function createChannel(input: {
  kind: "public" | "private";
  name: string;
  topic?: string;
  memberIds?: readonly string[];
}): Promise<{ channel: ChatChannel }> {
  return call("POST", `${BASE}/channels`, input);
}

export function updateChannel(
  id: string,
  input: { name?: string; topic?: string | null },
): Promise<{ channel: ChatChannel }> {
  return call("PATCH", `${BASE}/channels/${enc(id)}`, input);
}

export function joinChannel(id: string): Promise<{ joined: boolean }> {
  return call("POST", `${BASE}/channels/${enc(id)}/join`, {});
}

export function leaveChannel(id: string): Promise<{ left: boolean }> {
  return call("POST", `${BASE}/channels/${enc(id)}/leave`, {});
}

export function listMembers(id: string): Promise<{ members: (ChatPerson & { role: string })[] }> {
  return call("GET", `${BASE}/channels/${enc(id)}/members`);
}

export function inviteMember(id: string, userId: string): Promise<{ added: boolean }> {
  return call("POST", `${BASE}/channels/${enc(id)}/members`, { userId });
}

export function openDirect(userIds: readonly string[]): Promise<{ channel: ChatChannel }> {
  return call("POST", `${BASE}/direct`, { userIds });
}

export function listMessages(
  channelId: string,
  opts: { before?: number; changedAfter?: number; thread?: string; limit?: number } = {},
): Promise<ChatMessagePage> {
  const q = new URLSearchParams();
  if (opts.before !== undefined) q.set("before", String(opts.before));
  if (opts.changedAfter !== undefined) q.set("changedAfter", String(opts.changedAfter));
  if (opts.thread !== undefined) q.set("thread", opts.thread);
  if (opts.limit !== undefined) q.set("limit", String(opts.limit));
  const qs = q.toString();
  return call("GET", `${BASE}/channels/${enc(channelId)}/messages${qs === "" ? "" : `?${qs}`}`);
}

export interface PostInput {
  readonly body: string;
  readonly mentions: readonly string[];
  readonly threadParentId?: string;
}

export function postMessage(
  channelId: string,
  input: PostInput,
): Promise<{ message: ChatMessage; notified: number }> {
  return call("POST", `${BASE}/channels/${enc(channelId)}/messages`, input);
}

export function editMessage(
  messageId: string,
  body: string,
  mentions: readonly string[],
): Promise<{ message: ChatMessage }> {
  return call("PATCH", `${BASE}/messages/${enc(messageId)}`, { body, mentions });
}

export function deleteMessage(messageId: string): Promise<{ message: ChatMessage }> {
  return call("DELETE", `${BASE}/messages/${enc(messageId)}`);
}

export function markRead(channelId: string, seq?: number): Promise<{ lastReadSeq: number | null }> {
  return call("POST", `${BASE}/channels/${enc(channelId)}/read`, seq === undefined ? {} : { seq });
}

export function fetchUnread(): Promise<{
  total: number;
  channels: { channelId: string; unread: number }[];
}> {
  return call("GET", `${BASE}/unread`);
}

export function searchMessages(
  q: string,
): Promise<{ results: { message: ChatMessage; channel: ChatChannel }[] }> {
  return call("GET", `${BASE}/search?q=${enc(q)}`);
}

export function searchPeople(q: string): Promise<{ people: ChatPerson[] }> {
  return call("GET", `${BASE}/people${q === "" ? "" : `?q=${enc(q)}`}`);
}

export function recordDiscussion(
  entity: string,
  recordId: string,
): Promise<{ channel: ChatChannel | null }> {
  return call("GET", `${BASE}/records/${enc(entity)}/${enc(recordId)}`);
}

export function postToRecord(
  entity: string,
  recordId: string,
  input: PostInput,
): Promise<{ message: ChatMessage; notified: number }> {
  return call("POST", `${BASE}/records/${enc(entity)}/${enc(recordId)}/messages`, input);
}

// ── Pure helpers ─────────────────────────────────────────────────────────────────────────────────

/** A person's name as chat shows it: their name, else their address. */
export function personLabel(p: ChatPerson): string {
  return p.displayName !== null && p.displayName.trim() !== "" ? p.displayName : p.email;
}

/**
 * Merges messages a poll or a page brought into what is on screen: a message already shown is
 * replaced by its newer version (an edit, a delete, a reply count), a new one is added, and the list
 * stays in posting order.
 */
export function mergeMessages(
  current: readonly ChatMessage[],
  incoming: readonly ChatMessage[],
): ChatMessage[] {
  const byId = new Map(current.map((m) => [m.id, m] as const));
  for (const m of incoming) {
    const existing = byId.get(m.id);
    if (existing === undefined || existing.changeSeq <= m.changeSeq) byId.set(m.id, m);
  }
  return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

/** The `@term` being typed just before the caret, or `null` when the caret is not in one. */
export function mentionAt(
  text: string,
  caret: number,
): { readonly start: number; readonly term: string } | null {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && !/\s/.test(before.charAt(at - 1))) return null;
  const term = before.slice(at + 1);
  if (/[\s@]/.test(term) || term.length > 40) return null;
  return { start: at, term };
}

/** Replaces the `@term` at `start` with `@Label ` and says where the caret goes. */
export function applyMention(
  text: string,
  start: number,
  caret: number,
  label: string,
): { readonly text: string; readonly caret: number } {
  const inserted = `@${label} `;
  return {
    text: text.slice(0, start) + inserted + text.slice(caret),
    caret: start + inserted.length,
  };
}

/**
 * The people a message mentions: everyone picked from the suggestions whose `@Label` is still in the
 * text. A name the person typed by hand and never picked mentions nobody, so nobody is notified of a
 * name that merely looks like theirs.
 */
export function mentionsIn(text: string, picked: ReadonlyMap<string, string>): string[] {
  const out: string[] = [];
  for (const [userId, label] of picked) {
    if (text.includes(`@${label}`)) out.push(userId);
  }
  return out;
}
