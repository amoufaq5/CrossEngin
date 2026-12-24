import { randomUUID } from "node:crypto";

import {
  principalUserId,
  type PathSegment,
  type ResolvedPrincipal,
  type RouteDefinition,
} from "@crossengin/api-gateway";
import type { Handler, HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";

import type { DispatchInput } from "./notification-store.js";
import type { OperationDispatcher } from "./operation-dispatch.js";
import {
  CHAT_DIRECT_MAX_MEMBERS,
  CHAT_CHANNEL_NAME_RE,
  CHAT_ENTITY_RE,
  CHAT_INVITABLE_KINDS,
  CHAT_PAGE_DEFAULT,
  CHAT_PAGE_MAX,
  CHAT_RECORD_CHANNEL_CHECK_LIMIT,
  CHAT_RECORD_ID_RE,
  CHAT_RENAMEABLE_KINDS,
  CHAT_SEARCH_LIMIT,
  CHAT_SEARCH_MIN_CHARS,
  buildMentionDispatch,
  channelOpenTo,
  decideMentions,
  decideMessageBody,
  decideTopic,
  directKeyOf,
  isChatUuid,
} from "./team-chat-model.js";
import {
  ChatConflict,
  type ChatChannel,
  type ChatMembership,
  type ChatMessage,
  type ChatPerson,
  type TeamChatStorePort,
} from "./team-chat-store.js";

/**
 * Team chat's routes (ADR-0566): channels, direct conversations, threads, mentions and the discussion
 * attached to a record, under `/v1/chat`.
 *
 * **Only a person chats.** The viewer is the credential's person (`principalUserId`); a bare api-key,
 * a service account and an agent are refused `chat_person_required` by name. None of these routes is
 * an entity route, so an agent's token is refused one layer out by the autonomy gate as well.
 *
 * **A record discussion is the record's.** Who may read it is whoever may read the record now, asked
 * on every request by running the entity's own `read` operation as the caller through this gateway's
 * decorated handlers — so the same grants, record policies, tenant gate and residency gate answer the
 * discussion as answer the record, and losing access to the record loses the discussion with it. A
 * person mentioned in one is asked the same question as themselves before they are notified.
 *
 * **A private conversation does not confirm it exists.** A person who is not a member of a private or
 * direct conversation gets the same 404 as for an id nobody holds.
 *
 * Messages are not audited in `meta.audit_log`: the message row is itself the record of what was said,
 * by whom and when, and a delete keeps its placeholder with its time.
 */

export const TEAM_CHAT_OPERATIONS = {
  channels: "chat.channels.list",
  createChannel: "chat.channels.create",
  updateChannel: "chat.channels.update",
  join: "chat.channels.join",
  leave: "chat.channels.leave",
  members: "chat.channels.members",
  invite: "chat.channels.invite",
  read: "chat.channels.read",
  messages: "chat.messages.list",
  post: "chat.messages.post",
  edit: "chat.messages.edit",
  remove: "chat.messages.delete",
  direct: "chat.direct.open",
  unread: "chat.unread",
  search: "chat.search",
  people: "chat.people",
  record: "chat.records.get",
  recordPost: "chat.records.post",
} as const;

/** What a mention notice is recorded into; `PostgresNotificationStore` satisfies it. */
export interface ChatNoticeSink {
  record(input: DispatchInput): Promise<boolean>;
}

export interface TeamChatGatewayFacts {
  readonly operations: ReadonlyMap<string, { readonly entity: string; readonly action: string }>;
  readonly dispatcher: OperationDispatcher;
}

export interface TeamChatRoutesContext {
  readonly store: TeamChatStorePort;
  /** This gateway's operations and dispatcher, read at request time (filled once the gateway exists). */
  readonly gateway: () => TeamChatGatewayFacts | null;
  /** Where @mention notices go; absent, mentions are stored and nobody is told. */
  readonly notices?: ChatNoticeSink;
  readonly now?: () => Date;
  /** Where a failure that does not fail the request is said. */
  readonly log?: (line: string) => void;
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function refuse(status: number, error: string, detail: string): HandlerOutput {
  return json(status, { error, detail });
}

interface Viewer {
  readonly tenantId: string;
  readonly userId: string;
  readonly principal: ResolvedPrincipal;
}

const TENANT_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function viewerOf(input: HandlerInput): Viewer | HandlerOutput {
  const principal = input.principal;
  if (principal === null) return refuse(401, "authentication_required", "sign in to use chat");
  const userId = principalUserId(principal);
  if (userId === null) {
    return refuse(
      403,
      "chat_person_required",
      "chat is for people: this credential names no person (an api key, a service account or an agent)",
    );
  }
  const tenantId = principal.tenantId ?? "";
  if (!TENANT_RE.test(tenantId)) {
    return refuse(403, "chat_tenant_required", "no company resolves for this credential");
  }
  return { tenantId: tenantId.toLowerCase(), userId: userId.toLowerCase(), principal };
}

function isOutput(value: unknown): value is HandlerOutput {
  return typeof value === "object" && value !== null && "kind" in value && "status" in value;
}

function queryOf(input: HandlerInput): Record<string, string | string[]> {
  return (input.request as { query?: Record<string, string | string[]> } | undefined)?.query ?? {};
}

function first(value: string | readonly string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : value[0];
}

function nonNegativeInt(raw: string | undefined): number | null | "invalid" {
  if (raw === undefined || raw.length === 0) return null;
  if (!/^\d{1,15}$/.test(raw)) return "invalid";
  return Number.parseInt(raw, 10);
}

function personLabel(p: ChatPerson | undefined): string | null {
  if (p === undefined) return null;
  return p.displayName ?? p.email;
}

/** A person as another person sees them in chat: no roles, no status. */
function personView(p: ChatPerson): Record<string, unknown> {
  return { userId: p.userId, displayName: p.displayName, email: p.email };
}

function messageView(
  m: ChatMessage,
  people: ReadonlyMap<string, ChatPerson>,
): Record<string, unknown> {
  return {
    id: m.id,
    channelId: m.channelId,
    seq: m.seq,
    changeSeq: m.changeSeq,
    authorId: m.authorId,
    authorName: personLabel(people.get(m.authorId)),
    body: m.body,
    threadParentId: m.threadParentId,
    replyCount: m.replyCount,
    lastReplyAt: m.lastReplyAt,
    mentions: m.mentions,
    editedAt: m.editedAt,
    deletedAt: m.deletedAt,
    createdAt: m.createdAt,
  };
}

function channelView(
  c: ChatChannel,
  membership: ChatMembership | null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: c.id,
    kind: c.kind,
    name: c.name,
    topic: c.topic,
    recordEntity: c.recordEntity,
    recordId: c.recordId,
    createdBy: c.createdBy,
    createdAt: c.createdAt,
    lastSeq: c.lastSeq,
    lastMessageAt: c.lastMessageAt,
    member: membership !== null,
    role: membership?.role ?? null,
    lastReadSeq: membership?.lastReadSeq ?? null,
    ...extra,
  };
}

export type RecordReadability =
  | "readable"
  | "forbidden"
  | "not_found"
  | "not_served"
  | "unavailable";

/**
 * Whether `principal` may read one record now, by running the entity's own `read` as them. The body is
 * discarded: what is wanted is the gateway's answer, not the record.
 */
export async function recordReadability(
  ctx: TeamChatRoutesContext,
  principal: ResolvedPrincipal,
  entity: string,
  recordId: string,
): Promise<RecordReadability> {
  const facts = ctx.gateway();
  if (facts === null) return "unavailable";
  let operationId: string | null = null;
  for (const [id, op] of facts.operations) {
    if (op.entity === entity && op.action === "read") {
      operationId = id;
      break;
    }
  }
  if (operationId === null) return "not_served";
  try {
    const result = await facts.dispatcher.dispatch({
      operationId,
      principal,
      params: { id: recordId },
      body: null,
      requestId: `req_chat_${randomUUID().replace(/-/g, "").slice(0, 24)}`,
      at: (ctx.now ?? ((): Date => new Date()))(),
    });
    if (result.kind === "not_served") return "not_served";
    const status = result.output.status;
    if (status >= 200 && status < 300) return "readable";
    if (status === 401 || status === 403) return "forbidden";
    if (status === 404) return "not_found";
    return "unavailable";
  } catch {
    return "unavailable";
  }
}

function readabilityRefusal(r: Exclude<RecordReadability, "readable">): HandlerOutput {
  switch (r) {
    case "forbidden":
      return refuse(
        403,
        "chat_record_not_readable",
        "you may not read this record, so you may not read its discussion",
      );
    case "not_found":
      return refuse(404, "chat_record_not_found", "no such record");
    case "not_served":
      return refuse(404, "chat_record_not_served", "this deployment serves no such record type");
    case "unavailable":
      return refuse(
        503,
        "chat_unavailable",
        "whether you may read this record could not be established",
      );
  }
}

/** A principal standing for another person, built from their membership in this company. */
export function principalForPerson(
  tenantId: string,
  person: ChatPerson,
  now: Date,
): ResolvedPrincipal {
  return {
    principalId: person.userId,
    tenantId,
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [
      person.primaryRole,
      ...person.secondaryRoles.filter((r) => r !== person.primaryRole),
    ],
    mfaProofAgeSeconds: null,
    resolvedAt: now.toISOString(),
  };
}

type ChannelAccess =
  | {
      readonly kind: "ok";
      readonly channel: ChatChannel;
      readonly membership: ChatMembership | null;
    }
  | { readonly kind: "refused"; readonly output: HandlerOutput };

const CHANNEL_NOT_FOUND = refuse(404, "chat_channel_not_found", "no such conversation");

async function channelAccess(
  ctx: TeamChatRoutesContext,
  viewer: Viewer,
  channelId: string,
): Promise<ChannelAccess> {
  if (!isChatUuid(channelId)) return { kind: "refused", output: CHANNEL_NOT_FOUND };
  let channel: ChatChannel | null;
  let membership: ChatMembership | null;
  try {
    channel = await ctx.store.channel(viewer.tenantId, channelId);
    membership =
      channel === null
        ? null
        : await ctx.store.membership(viewer.tenantId, channelId, viewer.userId);
  } catch {
    return {
      kind: "refused",
      output: refuse(503, "chat_unavailable", "the conversation could not be read"),
    };
  }
  if (channel === null) return { kind: "refused", output: CHANNEL_NOT_FOUND };
  const open = channelOpenTo(channel.kind, membership !== null);
  if (open === false) return { kind: "refused", output: CHANNEL_NOT_FOUND };
  if (open === "ask_record") {
    const r = await recordReadability(
      ctx,
      viewer.principal,
      channel.recordEntity ?? "",
      channel.recordId ?? "",
    );
    if (r !== "readable") return { kind: "refused", output: readabilityRefusal(r) };
  }
  return { kind: "ok", channel, membership };
}

async function peopleIndex(
  ctx: TeamChatRoutesContext,
  tenantId: string,
  ids: Iterable<string>,
): Promise<ReadonlyMap<string, ChatPerson>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const people = await ctx.store.people(tenantId, { ids: unique, limit: 500 });
  return new Map(people.map((p) => [p.userId, p] as const));
}

/**
 * Which of a message's mentions are valid here, and the refusal when one is not. Every mentioned
 * person must be an active person in this company; in a private or direct conversation a member of
 * it; in a record discussion someone who may read the record — asked as them.
 */
async function checkMentions(
  ctx: TeamChatRoutesContext,
  viewer: Viewer,
  channel: ChatChannel,
  ids: readonly string[],
): Promise<{ readonly people: readonly ChatPerson[] } | HandlerOutput> {
  if (ids.length === 0) return { people: [] };
  const index = await peopleIndex(ctx, viewer.tenantId, ids);
  const people: ChatPerson[] = [];
  for (const id of ids) {
    const p = index.get(id);
    if (p === undefined) {
      return refuse(
        422,
        "chat_mention_unknown",
        "a mentioned person is not an active person in this company",
      );
    }
    people.push(p);
  }
  if (channel.kind === "private" || channel.kind === "direct") {
    const members = new Set(
      (await ctx.store.membersOf(viewer.tenantId, [channel.id])).map((m) => m.userId),
    );
    if (people.some((p) => !members.has(p.userId))) {
      return refuse(
        422,
        "chat_mention_not_member",
        "a mentioned person is not in this conversation; invite them first",
      );
    }
  }
  if (channel.kind === "record") {
    const now = (ctx.now ?? ((): Date => new Date()))();
    for (const p of people) {
      if (p.userId === viewer.userId) continue;
      const r = await recordReadability(
        ctx,
        principalForPerson(viewer.tenantId, p, now),
        channel.recordEntity ?? "",
        channel.recordId ?? "",
      );
      if (r === "unavailable") {
        return refuse(
          503,
          "chat_unavailable",
          "whether a mentioned person may read this record could not be established",
        );
      }
      if (r !== "readable") {
        return refuse(
          422,
          "chat_mention_cannot_read",
          "a mentioned person may not read this record, so they may not read its discussion",
        );
      }
    }
  }
  return { people };
}

/** Files one notice per mentioned person; a failure is said, not thrown, since the message is stored. */
async function notifyMentions(
  ctx: TeamChatRoutesContext,
  viewer: Viewer,
  channel: ChatChannel,
  message: ChatMessage,
  people: readonly ChatPerson[],
): Promise<number> {
  if (ctx.notices === undefined) return 0;
  let filed = 0;
  const now = (ctx.now ?? ((): Date => new Date()))().toISOString();
  for (const p of people) {
    if (p.userId === viewer.userId) continue;
    try {
      const recorded = await ctx.notices.record(
        buildMentionDispatch({
          tenantId: viewer.tenantId,
          channelId: channel.id,
          channelKind: channel.kind,
          messageId: message.id,
          mentionedUserId: p.userId,
          now,
        }),
      );
      if (recorded) filed += 1;
    } catch (err) {
      ctx.log?.(
        `[chat] a mention notice for message ${message.id} could not be recorded: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return filed;
}

async function postInto(
  ctx: TeamChatRoutesContext,
  viewer: Viewer,
  channel: ChatChannel,
  membership: ChatMembership | null,
  body: Record<string, unknown> | null,
): Promise<HandlerOutput> {
  const text = decideMessageBody(body?.["body"]);
  if (text.kind === "invalid") return refuse(400, "invalid_request", text.detail);
  const mentions = decideMentions(body?.["mentions"]);
  if (mentions.kind === "invalid") return refuse(400, "invalid_request", mentions.detail);
  const parentRaw = body?.["threadParentId"];
  let threadParentId: string | null = null;
  if (parentRaw !== undefined && parentRaw !== null) {
    if (!isChatUuid(parentRaw))
      return refuse(400, "invalid_request", "threadParentId must be a message id");
    threadParentId = parentRaw;
  }
  if (membership === null && (channel.kind === "private" || channel.kind === "direct")) {
    return CHANNEL_NOT_FOUND;
  }
  try {
    const checked = await checkMentions(ctx, viewer, channel, mentions.ids);
    if (isOutput(checked)) return checked;
    // Posting in a public channel or a record discussion joins it, so it appears in the person's list
    // and counts their unread replies; a mentioned person in a record discussion follows it too.
    if (membership === null)
      await ctx.store.addMember(viewer.tenantId, channel.id, viewer.userId, "member");
    if (channel.kind === "record") {
      for (const p of checked.people)
        await ctx.store.addMember(viewer.tenantId, channel.id, p.userId, "member");
    }
    const posted = await ctx.store.postMessage(viewer.tenantId, {
      channelId: channel.id,
      authorId: viewer.userId,
      body: text.text,
      threadParentId,
      mentions: mentions.ids,
    });
    if ("kind" in posted) {
      return refuse(
        422,
        "chat_thread_parent_invalid",
        "a reply must answer a top-level message in this conversation",
      );
    }
    // The author's own message is read by them.
    await ctx.store.markRead(viewer.tenantId, channel.id, viewer.userId, posted.seq);
    const notified = await notifyMentions(ctx, viewer, channel, posted, checked.people);
    const people = await peopleIndex(ctx, viewer.tenantId, [viewer.userId]);
    return json(201, { message: messageView(posted, people), notified });
  } catch {
    return refuse(503, "chat_unavailable", "the message could not be stored");
  }
}

function buildChannelsHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    try {
      const [mine, unread, publicChannels] = await Promise.all([
        ctx.store.channelsFor(viewer.tenantId, viewer.userId),
        ctx.store.unreadFor(viewer.tenantId, viewer.userId),
        ctx.store.publicChannels(viewer.tenantId),
      ]);
      const visible = await visibleMemberships(ctx, viewer, mine);
      const directIds = visible.filter((v) => v.channel.kind === "direct").map((v) => v.channel.id);
      const directMembers = await ctx.store.membersOf(viewer.tenantId, directIds);
      const people = await peopleIndex(
        ctx,
        viewer.tenantId,
        directMembers.map((m) => m.userId),
      );
      const joined = new Set(visible.map((v) => v.channel.id));
      return json(200, {
        channels: visible.map((v) =>
          channelView(v.channel, v.membership, {
            unread: unread.get(v.channel.id) ?? 0,
            ...(v.channel.kind === "direct"
              ? {
                  members: directMembers
                    .filter((m) => m.channelId === v.channel.id)
                    .map((m) => people.get(m.userId))
                    .filter((p): p is ChatPerson => p !== undefined)
                    .map(personView),
                }
              : {}),
          }),
        ),
        publicChannels: publicChannels
          .filter((c) => !joined.has(c.id))
          .map((c) => channelView(c, null)),
      });
    } catch {
      return refuse(503, "chat_unavailable", "your conversations could not be read");
    }
  };
}

/**
 * A person's memberships with every record discussion re-checked: one they can no longer read is left
 * out of their list (the membership stays, and comes back if access does).
 */
async function visibleMemberships(
  ctx: TeamChatRoutesContext,
  viewer: Viewer,
  mine: readonly { readonly channel: ChatChannel; readonly membership: ChatMembership }[],
): Promise<readonly { readonly channel: ChatChannel; readonly membership: ChatMembership }[]> {
  const records = mine
    .filter((m) => m.channel.kind === "record")
    .slice(0, CHAT_RECORD_CHANNEL_CHECK_LIMIT);
  const readable = new Set<string>();
  const results = await Promise.all(
    records.map(async (m) => ({
      id: m.channel.id,
      r: await recordReadability(
        ctx,
        viewer.principal,
        m.channel.recordEntity ?? "",
        m.channel.recordId ?? "",
      ),
    })),
  );
  for (const { id, r } of results) if (r === "readable") readable.add(id);
  return mine.filter((m) => m.channel.kind !== "record" || readable.has(m.channel.id));
}

function buildUnreadHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    try {
      const [mine, unread] = await Promise.all([
        ctx.store.channelsFor(viewer.tenantId, viewer.userId),
        ctx.store.unreadFor(viewer.tenantId, viewer.userId),
      ]);
      const visible = await visibleMemberships(ctx, viewer, mine);
      const channels = visible
        .map((v) => ({ channelId: v.channel.id, unread: unread.get(v.channel.id) ?? 0 }))
        .filter((c) => c.unread > 0);
      return json(200, { total: channels.reduce((n, c) => n + c.unread, 0), channels });
    } catch {
      return refuse(503, "chat_unavailable", "the unread count could not be read");
    }
  };
}

function buildCreateChannelHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const body = input.parsedBody;
    const kind = body?.["kind"];
    if (kind !== "public" && kind !== "private") {
      return refuse(
        400,
        "invalid_request",
        "kind must be public or private; use /v1/chat/direct for a direct conversation",
      );
    }
    const name = body?.["name"];
    if (typeof name !== "string" || !CHAT_CHANNEL_NAME_RE.test(name)) {
      return refuse(
        400,
        "invalid_request",
        "name must be lower case letters, digits, - and _, 1 to 80 characters",
      );
    }
    const topic = decideTopic(body?.["topic"]);
    if (topic.kind === "invalid") return refuse(400, "invalid_request", topic.detail);
    const membersRaw = body?.["memberIds"] ?? [];
    const memberIds = decideMentions(membersRaw);
    if (memberIds.kind === "invalid")
      return refuse(400, "invalid_request", "memberIds must be an array of user ids");
    try {
      if (memberIds.ids.length > 0) {
        const index = await peopleIndex(ctx, viewer.tenantId, memberIds.ids);
        if (memberIds.ids.some((id) => !index.has(id))) {
          return refuse(
            422,
            "chat_person_unknown",
            "a named person is not an active person in this company",
          );
        }
      }
      const channel = await ctx.store.createNamedChannel(viewer.tenantId, {
        kind,
        name,
        topic: topic.kind === "ok" ? topic.text : null,
        createdBy: viewer.userId,
        memberIds: memberIds.ids,
      });
      return json(201, {
        channel: channelView(channel, {
          channelId: channel.id,
          userId: viewer.userId,
          role: "owner",
          lastReadSeq: 0,
          joinedAt: channel.createdAt,
        }),
      });
    } catch (err) {
      if (err instanceof ChatConflict) {
        return refuse(
          409,
          "chat_channel_name_taken",
          "a channel by that name already exists in this company",
        );
      }
      return refuse(503, "chat_unavailable", "the channel could not be created");
    }
  };
}

function buildUpdateChannelHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const access = await channelAccess(ctx, viewer, input.params["channelId"] ?? "");
    if (access.kind === "refused") return access.output;
    const { channel, membership } = access;
    if (!CHAT_RENAMEABLE_KINDS.has(channel.kind)) {
      return refuse(
        409,
        "chat_channel_not_renameable",
        "only a public or private channel has a name and a topic",
      );
    }
    if (membership?.role !== "owner")
      return refuse(403, "chat_owner_required", "only the channel's owner may change it");
    const body = input.parsedBody;
    const patch: { name?: string; topic?: string | null } = {};
    if (body?.["name"] !== undefined) {
      const name = body["name"];
      if (typeof name !== "string" || !CHAT_CHANNEL_NAME_RE.test(name)) {
        return refuse(
          400,
          "invalid_request",
          "name must be lower case letters, digits, - and _, 1 to 80 characters",
        );
      }
      patch.name = name;
    }
    if (body !== null && Object.prototype.hasOwnProperty.call(body, "topic")) {
      const topic = decideTopic(body["topic"]);
      if (topic.kind === "invalid") return refuse(400, "invalid_request", topic.detail);
      patch.topic = topic.kind === "ok" ? topic.text : null;
    }
    try {
      const updated = await ctx.store.updateNamedChannel(viewer.tenantId, channel.id, patch);
      if (updated === null) return CHANNEL_NOT_FOUND;
      return json(200, { channel: channelView(updated, membership) });
    } catch (err) {
      if (err instanceof ChatConflict) {
        return refuse(
          409,
          "chat_channel_name_taken",
          "a channel by that name already exists in this company",
        );
      }
      return refuse(503, "chat_unavailable", "the channel could not be changed");
    }
  };
}

function buildJoinHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const access = await channelAccess(ctx, viewer, input.params["channelId"] ?? "");
    if (access.kind === "refused") return access.output;
    if (access.membership !== null) return json(200, { joined: false, member: true });
    if (access.channel.kind !== "public" && access.channel.kind !== "record") {
      return CHANNEL_NOT_FOUND;
    }
    try {
      const joined = await ctx.store.addMember(
        viewer.tenantId,
        access.channel.id,
        viewer.userId,
        "member",
      );
      return json(200, { joined, member: true });
    } catch {
      return refuse(503, "chat_unavailable", "the conversation could not be joined");
    }
  };
}

function buildLeaveHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const channelId = input.params["channelId"] ?? "";
    if (!isChatUuid(channelId)) return CHANNEL_NOT_FOUND;
    try {
      // Leaving needs no access check beyond membership: a person may always step out of a
      // conversation, including a record discussion they can no longer read.
      const left = await ctx.store.removeMember(viewer.tenantId, channelId, viewer.userId);
      if (!left) return CHANNEL_NOT_FOUND;
      return json(200, { left: true });
    } catch {
      return refuse(503, "chat_unavailable", "the conversation could not be left");
    }
  };
}

function buildMembersHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const access = await channelAccess(ctx, viewer, input.params["channelId"] ?? "");
    if (access.kind === "refused") return access.output;
    try {
      const members = await ctx.store.membersOf(viewer.tenantId, [access.channel.id]);
      const people = await peopleIndex(
        ctx,
        viewer.tenantId,
        members.map((m) => m.userId),
      );
      return json(200, {
        members: members
          .filter((m) => people.has(m.userId))
          .map((m) => ({ ...personView(people.get(m.userId) as ChatPerson), role: m.role })),
      });
    } catch {
      return refuse(503, "chat_unavailable", "the members could not be read");
    }
  };
}

function buildInviteHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const access = await channelAccess(ctx, viewer, input.params["channelId"] ?? "");
    if (access.kind === "refused") return access.output;
    if (!CHAT_INVITABLE_KINDS.has(access.channel.kind)) {
      return refuse(
        409,
        "chat_channel_not_invitable",
        "people are added to a public or private channel; open a new direct conversation for a different group",
      );
    }
    if (access.membership === null)
      return refuse(403, "chat_member_required", "join the channel before inviting someone");
    const userId = input.parsedBody?.["userId"];
    if (!isChatUuid(typeof userId === "string" ? userId.toLowerCase() : userId)) {
      return refuse(400, "invalid_request", "userId must be a user id");
    }
    const target = (userId as string).toLowerCase();
    try {
      const people = await peopleIndex(ctx, viewer.tenantId, [target]);
      if (!people.has(target)) {
        return refuse(
          422,
          "chat_person_unknown",
          "that person is not an active person in this company",
        );
      }
      const added = await ctx.store.addMember(viewer.tenantId, access.channel.id, target, "member");
      return json(added ? 201 : 200, { added });
    } catch {
      return refuse(503, "chat_unavailable", "the person could not be added");
    }
  };
}

function buildDirectHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const ids = decideMentions(input.parsedBody?.["userIds"]);
    if (ids.kind === "invalid")
      return refuse(400, "invalid_request", "userIds must be an array of user ids");
    const others = ids.ids.filter((id) => id !== viewer.userId);
    if (others.length === 0)
      return refuse(400, "invalid_request", "name at least one other person");
    if (others.length + 1 > CHAT_DIRECT_MAX_MEMBERS) {
      return refuse(
        400,
        "invalid_request",
        `a direct conversation holds at most ${CHAT_DIRECT_MAX_MEMBERS.toString()} people; create a private channel for more`,
      );
    }
    try {
      const people = await peopleIndex(ctx, viewer.tenantId, others);
      if (others.some((id) => !people.has(id))) {
        return refuse(
          422,
          "chat_person_unknown",
          "a named person is not an active person in this company",
        );
      }
      const all = [viewer.userId, ...others];
      const { channel, created } = await ctx.store.openDirect(viewer.tenantId, {
        directKey: directKeyOf(all),
        createdBy: viewer.userId,
        memberIds: all,
      });
      const membership = await ctx.store.membership(viewer.tenantId, channel.id, viewer.userId);
      const named = await peopleIndex(ctx, viewer.tenantId, all);
      return json(created ? 201 : 200, {
        channel: channelView(channel, membership, {
          members: all
            .map((id) => named.get(id))
            .filter((p): p is ChatPerson => p !== undefined)
            .map(personView),
        }),
      });
    } catch {
      return refuse(503, "chat_unavailable", "the conversation could not be opened");
    }
  };
}

function buildMessagesHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const access = await channelAccess(ctx, viewer, input.params["channelId"] ?? "");
    if (access.kind === "refused") return access.output;
    const { channel, membership } = access;
    const query = queryOf(input);
    const before = nonNegativeInt(first(query["before"]));
    const changedAfter = nonNegativeInt(first(query["changedAfter"]));
    const limitRaw = nonNegativeInt(first(query["limit"]));
    if (before === "invalid" || changedAfter === "invalid" || limitRaw === "invalid") {
      return refuse(400, "invalid_request", "before, changedAfter and limit must be whole numbers");
    }
    const limit = limitRaw === null ? CHAT_PAGE_DEFAULT : limitRaw;
    if (limit < 1 || limit > CHAT_PAGE_MAX) {
      return refuse(400, "invalid_request", `limit must be 1 to ${CHAT_PAGE_MAX.toString()}`);
    }
    const thread = first(query["thread"]);
    if (thread !== undefined && !isChatUuid(thread))
      return refuse(400, "invalid_request", "thread must be a message id");
    if ([before !== null, changedAfter !== null, thread !== undefined].filter(Boolean).length > 1) {
      return refuse(400, "invalid_request", "ask for one of before, changedAfter or thread");
    }
    try {
      let messages: readonly ChatMessage[];
      let hasMore = false;
      let parent: ChatMessage | null = null;
      if (changedAfter !== null) {
        messages = await ctx.store.changesSince(
          viewer.tenantId,
          channel.id,
          changedAfter,
          CHAT_PAGE_MAX * 2,
        );
        hasMore = messages.length === CHAT_PAGE_MAX * 2;
      } else if (thread !== undefined) {
        parent = await ctx.store.message(viewer.tenantId, thread);
        if (parent === null || parent.channelId !== channel.id || parent.threadParentId !== null) {
          return refuse(404, "chat_message_not_found", "no such thread in this conversation");
        }
        messages = await ctx.store.thread(viewer.tenantId, channel.id, thread, CHAT_PAGE_MAX * 2);
      } else {
        const page = await ctx.store.topLevelPage(viewer.tenantId, channel.id, {
          beforeSeq: before,
          limit,
        });
        hasMore = page.length === limit;
        messages = [...page].reverse();
      }
      const ids = [
        ...messages.map((m) => m.authorId),
        ...(parent !== null ? [parent.authorId] : []),
      ];
      const people = await peopleIndex(ctx, viewer.tenantId, ids);
      return json(200, {
        channel: channelView(channel, membership),
        messages: messages.map((m) => messageView(m, people)),
        ...(parent !== null ? { parent: messageView(parent, people) } : {}),
        hasMore,
        // Poll with `changedAfter` set to this: it is the newest change this answer had in view.
        cursor: Math.max(channel.lastSeq, ...messages.map((m) => m.changeSeq)),
      });
    } catch {
      return refuse(503, "chat_unavailable", "the messages could not be read");
    }
  };
}

function buildPostHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const access = await channelAccess(ctx, viewer, input.params["channelId"] ?? "");
    if (access.kind === "refused") return access.output;
    return postInto(ctx, viewer, access.channel, access.membership, input.parsedBody);
  };
}

async function messageAccess(
  ctx: TeamChatRoutesContext,
  viewer: Viewer,
  messageId: string,
): Promise<{ readonly message: ChatMessage; readonly channel: ChatChannel } | HandlerOutput> {
  const notFound = refuse(404, "chat_message_not_found", "no such message");
  if (!isChatUuid(messageId)) return notFound;
  let message: ChatMessage | null;
  try {
    message = await ctx.store.message(viewer.tenantId, messageId);
  } catch {
    return refuse(503, "chat_unavailable", "the message could not be read");
  }
  if (message === null) return notFound;
  const access = await channelAccess(ctx, viewer, message.channelId);
  if (access.kind === "refused") return access.output.status === 404 ? notFound : access.output;
  return { message, channel: access.channel };
}

function buildEditHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const found = await messageAccess(ctx, viewer, input.params["messageId"] ?? "");
    if (isOutput(found)) return found;
    if (found.message.authorId !== viewer.userId) {
      return refuse(403, "chat_not_author", "only a message's author may change it");
    }
    const text = decideMessageBody(input.parsedBody?.["body"]);
    if (text.kind === "invalid") return refuse(400, "invalid_request", text.detail);
    const mentions = decideMentions(input.parsedBody?.["mentions"]);
    if (mentions.kind === "invalid") return refuse(400, "invalid_request", mentions.detail);
    try {
      const checked = await checkMentions(ctx, viewer, found.channel, mentions.ids);
      if (isOutput(checked)) return checked;
      const result = await ctx.store.editMessage(viewer.tenantId, {
        messageId: found.message.id,
        authorId: viewer.userId,
        body: text.text,
        mentions: mentions.ids,
      });
      if (result.kind === "not_found")
        return refuse(404, "chat_message_not_found", "no such message");
      if (result.kind === "not_author")
        return refuse(403, "chat_not_author", "only a message's author may change it");
      if (result.kind === "deleted")
        return refuse(409, "chat_message_deleted", "a deleted message cannot be changed");
      if (found.channel.kind === "record") {
        for (const p of checked.people)
          await ctx.store.addMember(viewer.tenantId, found.channel.id, p.userId, "member");
      }
      // A person newly mentioned by the edit is told; one mentioned before already was (one notice
      // per message per person, by the ledger's idempotency key).
      const notified = await notifyMentions(
        ctx,
        viewer,
        found.channel,
        result.message,
        checked.people,
      );
      const people = await peopleIndex(ctx, viewer.tenantId, [viewer.userId]);
      return json(200, { message: messageView(result.message, people), notified });
    } catch {
      return refuse(503, "chat_unavailable", "the message could not be changed");
    }
  };
}

function buildDeleteHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const found = await messageAccess(ctx, viewer, input.params["messageId"] ?? "");
    if (isOutput(found)) return found;
    if (found.message.authorId !== viewer.userId) {
      return refuse(403, "chat_not_author", "only a message's author may delete it");
    }
    try {
      const result = await ctx.store.editMessage(viewer.tenantId, {
        messageId: found.message.id,
        authorId: viewer.userId,
        body: null,
        mentions: [],
      });
      if (result.kind === "not_found")
        return refuse(404, "chat_message_not_found", "no such message");
      if (result.kind === "not_author")
        return refuse(403, "chat_not_author", "only a message's author may delete it");
      if (result.kind === "deleted")
        return json(200, { message: messageView(found.message, new Map()), deleted: false });
      const people = await peopleIndex(ctx, viewer.tenantId, [viewer.userId]);
      return json(200, { message: messageView(result.message, people), deleted: true });
    } catch {
      return refuse(503, "chat_unavailable", "the message could not be deleted");
    }
  };
}

function buildReadHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const access = await channelAccess(ctx, viewer, input.params["channelId"] ?? "");
    if (access.kind === "refused") return access.output;
    const raw = input.parsedBody?.["seq"];
    let seq: number | null = null;
    if (raw !== undefined && raw !== null) {
      if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0) {
        return refuse(400, "invalid_request", "seq must be a whole number");
      }
      seq = raw;
    }
    try {
      // Opening a record discussion follows it; reading a public channel one has not joined does not.
      if (access.membership === null && access.channel.kind === "record") {
        await ctx.store.addMember(viewer.tenantId, access.channel.id, viewer.userId, "member");
      }
      const lastReadSeq = await ctx.store.markRead(
        viewer.tenantId,
        access.channel.id,
        viewer.userId,
        seq,
      );
      return json(200, { member: lastReadSeq !== null, lastReadSeq });
    } catch {
      return refuse(503, "chat_unavailable", "the read position could not be recorded");
    }
  };
}

function buildSearchHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const term = (first(queryOf(input)["q"]) ?? "").trim();
    if (term.length < CHAT_SEARCH_MIN_CHARS || term.length > 100) {
      return refuse(
        400,
        "invalid_request",
        `q must be ${CHAT_SEARCH_MIN_CHARS.toString()} to 100 characters`,
      );
    }
    try {
      const hits = await ctx.store.search(viewer.tenantId, viewer.userId, term, CHAT_SEARCH_LIMIT);
      const channels = await ctx.store.channelsByIds(viewer.tenantId, [
        ...new Set(hits.map((h) => h.channelId)),
      ]);
      const allowed = new Map<string, ChatChannel>();
      for (const c of channels) {
        if (c.kind !== "record") {
          allowed.set(c.id, c);
          continue;
        }
        const r = await recordReadability(
          ctx,
          viewer.principal,
          c.recordEntity ?? "",
          c.recordId ?? "",
        );
        if (r === "readable") allowed.set(c.id, c);
      }
      const kept = hits.filter((h) => allowed.has(h.channelId));
      const people = await peopleIndex(
        ctx,
        viewer.tenantId,
        kept.map((h) => h.authorId),
      );
      return json(200, {
        results: kept.map((h) => {
          const c = allowed.get(h.channelId) as ChatChannel;
          return { message: messageView(h, people), channel: channelView(c, null) };
        }),
      });
    } catch {
      return refuse(503, "chat_unavailable", "the search could not be run");
    }
  };
}

function buildPeopleHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const term = (first(queryOf(input)["q"]) ?? "").trim();
    if (term.length > 100)
      return refuse(400, "invalid_request", "q must be at most 100 characters");
    try {
      const people = await ctx.store.people(viewer.tenantId, { term, limit: 50 });
      return json(200, { people: people.map(personView) });
    } catch {
      return refuse(503, "chat_unavailable", "the company's people could not be read");
    }
  };
}

function recordParams(
  input: HandlerInput,
): { readonly entity: string; readonly recordId: string } | HandlerOutput {
  const entity = input.params["entity"] ?? "";
  const recordId = input.params["recordId"] ?? "";
  if (!CHAT_ENTITY_RE.test(entity) || !CHAT_RECORD_ID_RE.test(recordId)) {
    return refuse(404, "chat_record_not_found", "no such record");
  }
  return { entity, recordId };
}

function buildRecordHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const rec = recordParams(input);
    if (isOutput(rec)) return rec;
    const r = await recordReadability(ctx, viewer.principal, rec.entity, rec.recordId);
    if (r !== "readable") return readabilityRefusal(r);
    try {
      const channel = await ctx.store.recordChannel(viewer.tenantId, rec.entity, rec.recordId);
      if (channel === null) return json(200, { channel: null });
      const membership = await ctx.store.membership(viewer.tenantId, channel.id, viewer.userId);
      return json(200, { channel: channelView(channel, membership) });
    } catch {
      return refuse(503, "chat_unavailable", "the discussion could not be read");
    }
  };
}

function buildRecordPostHandler(ctx: TeamChatRoutesContext): Handler {
  return async (input) => {
    const viewer = viewerOf(input);
    if (isOutput(viewer)) return viewer;
    const rec = recordParams(input);
    if (isOutput(rec)) return rec;
    const r = await recordReadability(ctx, viewer.principal, rec.entity, rec.recordId);
    if (r !== "readable") return readabilityRefusal(r);
    // Validated before the discussion is opened, so a refused first message leaves no empty channel.
    const text = decideMessageBody(input.parsedBody?.["body"]);
    if (text.kind === "invalid") return refuse(400, "invalid_request", text.detail);
    try {
      const channel = await ctx.store.openRecordChannel(viewer.tenantId, {
        recordEntity: rec.entity,
        recordId: rec.recordId,
        createdBy: viewer.userId,
      });
      const membership = await ctx.store.membership(viewer.tenantId, channel.id, viewer.userId);
      return postInto(ctx, viewer, channel, membership, input.parsedBody);
    } catch {
      return refuse(503, "chat_unavailable", "the discussion could not be opened");
    }
  };
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: ReadonlyArray<string | { param: string }>,
): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) =>
    typeof s === "string"
      ? { kind: "literal", value: s }
      : { kind: "parameter", name: s.param, pattern: null },
  );
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

export function buildTeamChatRoutes(ctx: TeamChatRoutesContext): readonly ExtraGatewayRoute[] {
  const O = TEAM_CHAT_OPERATIONS;
  const ch = { param: "channelId" } as const;
  return [
    {
      route: route(O.channels, "GET", ["v1", "chat", "channels"]),
      handler: buildChannelsHandler(ctx),
    },
    {
      route: route(O.createChannel, "POST", ["v1", "chat", "channels"]),
      handler: buildCreateChannelHandler(ctx),
    },
    {
      route: route(O.updateChannel, "PATCH", ["v1", "chat", "channels", ch]),
      handler: buildUpdateChannelHandler(ctx),
    },
    {
      route: route(O.join, "POST", ["v1", "chat", "channels", ch, "join"]),
      handler: buildJoinHandler(ctx),
    },
    {
      route: route(O.leave, "POST", ["v1", "chat", "channels", ch, "leave"]),
      handler: buildLeaveHandler(ctx),
    },
    {
      route: route(O.members, "GET", ["v1", "chat", "channels", ch, "members"]),
      handler: buildMembersHandler(ctx),
    },
    {
      route: route(O.invite, "POST", ["v1", "chat", "channels", ch, "members"]),
      handler: buildInviteHandler(ctx),
    },
    {
      route: route(O.read, "POST", ["v1", "chat", "channels", ch, "read"]),
      handler: buildReadHandler(ctx),
    },
    {
      route: route(O.messages, "GET", ["v1", "chat", "channels", ch, "messages"]),
      handler: buildMessagesHandler(ctx),
    },
    {
      route: route(O.post, "POST", ["v1", "chat", "channels", ch, "messages"]),
      handler: buildPostHandler(ctx),
    },
    {
      route: route(O.edit, "PATCH", ["v1", "chat", "messages", { param: "messageId" }]),
      handler: buildEditHandler(ctx),
    },
    {
      route: route(O.remove, "DELETE", ["v1", "chat", "messages", { param: "messageId" }]),
      handler: buildDeleteHandler(ctx),
    },
    { route: route(O.direct, "POST", ["v1", "chat", "direct"]), handler: buildDirectHandler(ctx) },
    { route: route(O.unread, "GET", ["v1", "chat", "unread"]), handler: buildUnreadHandler(ctx) },
    { route: route(O.search, "GET", ["v1", "chat", "search"]), handler: buildSearchHandler(ctx) },
    { route: route(O.people, "GET", ["v1", "chat", "people"]), handler: buildPeopleHandler(ctx) },
    {
      route: route(O.record, "GET", [
        "v1",
        "chat",
        "records",
        { param: "entity" },
        { param: "recordId" },
      ]),
      handler: buildRecordHandler(ctx),
    },
    {
      route: route(O.recordPost, "POST", [
        "v1",
        "chat",
        "records",
        { param: "entity" },
        { param: "recordId" },
        "messages",
      ]),
      handler: buildRecordPostHandler(ctx),
    },
  ];
}
