import { describe, expect, it } from "vitest";

import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";

import type { DispatchInput } from "./notification-store.js";
import type { OperationDispatcher } from "./operation-dispatch.js";
import {
  TEAM_CHAT_OPERATIONS,
  buildTeamChatRoutes,
  type TeamChatRoutesContext,
} from "./team-chat-routes.js";
import {
  ChatConflict,
  type ChatChannel,
  type ChatMembership,
  type ChatMessage,
  type ChatPerson,
  type TeamChatStorePort,
} from "./team-chat-store.js";

const T = "0190f3a2-0000-7000-8000-0000000000aa";
const T2 = "0190f3a2-0000-7000-8000-0000000000bb";
const ALICE = "0190f3a2-0000-7000-8000-00000000000a";
const BOB = "0190f3a2-0000-7000-8000-00000000000b";
const CAROL = "0190f3a2-0000-7000-8000-00000000000c";

let seqId = 0;
function uuid(): string {
  seqId += 1;
  return `0190f3a2-0000-7000-9000-${seqId.toString(16).padStart(12, "0")}`;
}

/** An in-memory stand-in with the Postgres store's semantics, tenant by tenant. */
class MemoryChatStore implements TeamChatStorePort {
  channelsTable: ChatChannel[] = [];
  membersTable: (ChatMembership & { tenantId: string })[] = [];
  messagesTable: (ChatMessage & { tenantId: string })[] = [];
  constructor(readonly persons: Map<string, ChatPerson[]>) {}

  async people(
    tenantId: string,
    q: { term?: string; ids?: readonly string[]; limit?: number } = {},
  ): Promise<readonly ChatPerson[]> {
    return (this.persons.get(tenantId) ?? []).filter(
      (p) =>
        (q.ids === undefined || q.ids.includes(p.userId)) &&
        (q.term === undefined ||
          q.term === "" ||
          (p.displayName ?? p.email).toLowerCase().includes(q.term.toLowerCase())),
    );
  }
  async channel(tenantId: string, id: string): Promise<ChatChannel | null> {
    return this.channelsTable.find((c) => c.tenantId === tenantId && c.id === id) ?? null;
  }
  async membership(
    tenantId: string,
    channelId: string,
    userId: string,
  ): Promise<ChatMembership | null> {
    const m = this.membersTable.find(
      (x) => x.tenantId === tenantId && x.channelId === channelId && x.userId === userId,
    );
    return m ?? null;
  }
  async membersOf(tenantId: string, ids: readonly string[]): Promise<readonly ChatMembership[]> {
    return this.membersTable.filter((m) => m.tenantId === tenantId && ids.includes(m.channelId));
  }
  async channelsFor(tenantId: string, userId: string) {
    return this.membersTable
      .filter((m) => m.tenantId === tenantId && m.userId === userId)
      .map((m) => ({
        channel: this.channelsTable.find((c) => c.id === m.channelId) as ChatChannel,
        membership: m,
      }));
  }
  async publicChannels(tenantId: string): Promise<readonly ChatChannel[]> {
    return this.channelsTable.filter((c) => c.tenantId === tenantId && c.kind === "public");
  }
  async unreadFor(tenantId: string, userId: string): Promise<ReadonlyMap<string, number>> {
    const out = new Map<string, number>();
    for (const m of this.membersTable.filter(
      (x) => x.tenantId === tenantId && x.userId === userId,
    )) {
      const n = this.messagesTable.filter(
        (msg) =>
          msg.channelId === m.channelId &&
          msg.seq > m.lastReadSeq &&
          msg.authorId !== userId &&
          msg.deletedAt === null,
      ).length;
      if (n > 0) out.set(m.channelId, n);
    }
    return out;
  }
  private newChannel(
    tenantId: string,
    fields: Partial<ChatChannel> & { kind: ChatChannel["kind"]; createdBy: string },
  ): ChatChannel {
    const c: ChatChannel = {
      id: uuid(),
      tenantId,
      name: null,
      topic: null,
      recordEntity: null,
      recordId: null,
      directKey: null,
      createdAt: new Date().toISOString(),
      lastSeq: 0,
      lastMessageAt: null,
      ...fields,
    };
    this.channelsTable.push(c);
    return c;
  }
  private join(
    tenantId: string,
    channelId: string,
    userId: string,
    role: "owner" | "member",
  ): boolean {
    if (this.membersTable.some((m) => m.channelId === channelId && m.userId === userId))
      return false;
    this.membersTable.push({
      tenantId,
      channelId,
      userId,
      role,
      lastReadSeq: 0,
      joinedAt: new Date().toISOString(),
    });
    return true;
  }
  async createNamedChannel(
    tenantId: string,
    input: {
      kind: "public" | "private";
      name: string;
      topic: string | null;
      createdBy: string;
      memberIds: readonly string[];
    },
  ) {
    if (this.channelsTable.some((c) => c.tenantId === tenantId && c.name === input.name)) {
      throw new ChatConflict("chat_channel_name_taken");
    }
    const c = this.newChannel(tenantId, {
      kind: input.kind,
      name: input.name,
      topic: input.topic,
      createdBy: input.createdBy,
    });
    this.join(tenantId, c.id, input.createdBy, "owner");
    for (const id of input.memberIds) this.join(tenantId, c.id, id, "member");
    return c;
  }
  async openDirect(
    tenantId: string,
    input: { directKey: string; createdBy: string; memberIds: readonly string[] },
  ) {
    let c = this.channelsTable.find(
      (x) => x.tenantId === tenantId && x.directKey === input.directKey,
    );
    const created = c === undefined;
    if (c === undefined)
      c = this.newChannel(tenantId, {
        kind: "direct",
        directKey: input.directKey,
        createdBy: input.createdBy,
      });
    for (const id of input.memberIds) this.join(tenantId, c.id, id, "member");
    return { channel: c, created };
  }
  async recordChannel(tenantId: string, entity: string, recordId: string) {
    return (
      this.channelsTable.find(
        (c) => c.tenantId === tenantId && c.recordEntity === entity && c.recordId === recordId,
      ) ?? null
    );
  }
  async openRecordChannel(
    tenantId: string,
    input: { recordEntity: string; recordId: string; createdBy: string },
  ) {
    return (
      (await this.recordChannel(tenantId, input.recordEntity, input.recordId)) ??
      this.newChannel(tenantId, {
        kind: "record",
        recordEntity: input.recordEntity,
        recordId: input.recordId,
        createdBy: input.createdBy,
      })
    );
  }
  async addMember(tenantId: string, channelId: string, userId: string, role: "owner" | "member") {
    return this.join(tenantId, channelId, userId, role);
  }
  async removeMember(tenantId: string, channelId: string, userId: string) {
    const before = this.membersTable.length;
    this.membersTable = this.membersTable.filter(
      (m) => !(m.tenantId === tenantId && m.channelId === channelId && m.userId === userId),
    );
    return this.membersTable.length < before;
  }
  async updateNamedChannel(
    tenantId: string,
    channelId: string,
    input: { name?: string; topic?: string | null },
  ) {
    const i = this.channelsTable.findIndex((c) => c.tenantId === tenantId && c.id === channelId);
    if (i < 0) return null;
    const c = {
      ...(this.channelsTable[i] as ChatChannel),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.topic !== undefined ? { topic: input.topic } : {}),
    };
    this.channelsTable[i] = c;
    return c;
  }
  private bump(channelId: string): number {
    const i = this.channelsTable.findIndex((c) => c.id === channelId);
    const c = this.channelsTable[i] as ChatChannel;
    const next = { ...c, lastSeq: c.lastSeq + 1, lastMessageAt: new Date().toISOString() };
    this.channelsTable[i] = next;
    return next.lastSeq;
  }
  async postMessage(
    tenantId: string,
    input: {
      channelId: string;
      authorId: string;
      body: string;
      threadParentId: string | null;
      mentions: readonly string[];
    },
  ) {
    if (input.threadParentId !== null) {
      const parent = this.messagesTable.find(
        (m) =>
          m.id === input.threadParentId &&
          m.channelId === input.channelId &&
          m.threadParentId === null,
      );
      if (parent === undefined) return { kind: "parent_invalid" } as const;
    }
    const seq = this.bump(input.channelId);
    if (input.threadParentId !== null) {
      const pi = this.messagesTable.findIndex((m) => m.id === input.threadParentId);
      const p = this.messagesTable[pi] as ChatMessage & { tenantId: string };
      this.messagesTable[pi] = { ...p, replyCount: p.replyCount + 1, changeSeq: seq };
    }
    const msg = {
      tenantId,
      id: uuid(),
      channelId: input.channelId,
      seq,
      changeSeq: seq,
      authorId: input.authorId,
      body: input.body,
      threadParentId: input.threadParentId,
      replyCount: 0,
      lastReplyAt: null,
      mentions: input.mentions,
      editedAt: null,
      deletedAt: null,
      createdAt: new Date().toISOString(),
    };
    this.messagesTable.push(msg);
    return msg;
  }
  async message(tenantId: string, id: string) {
    return this.messagesTable.find((m) => m.tenantId === tenantId && m.id === id) ?? null;
  }
  async editMessage(
    tenantId: string,
    input: {
      messageId: string;
      authorId: string;
      body: string | null;
      mentions: readonly string[];
    },
  ) {
    const i = this.messagesTable.findIndex(
      (m) => m.tenantId === tenantId && m.id === input.messageId,
    );
    if (i < 0) return { kind: "not_found" } as const;
    const m = this.messagesTable[i] as ChatMessage & { tenantId: string };
    if (m.authorId !== input.authorId) return { kind: "not_author" } as const;
    if (m.deletedAt !== null) return { kind: "deleted" } as const;
    const changeSeq = this.bump(m.channelId);
    const next =
      input.body === null
        ? { ...m, body: null, mentions: [], deletedAt: new Date().toISOString(), changeSeq }
        : {
            ...m,
            body: input.body,
            mentions: input.mentions,
            editedAt: new Date().toISOString(),
            changeSeq,
          };
    this.messagesTable[i] = next;
    return { kind: "edited", message: next } as const;
  }
  async topLevelPage(
    tenantId: string,
    channelId: string,
    q: { beforeSeq: number | null; limit: number },
  ) {
    return this.messagesTable
      .filter(
        (m) =>
          m.tenantId === tenantId &&
          m.channelId === channelId &&
          m.threadParentId === null &&
          (q.beforeSeq === null || m.seq < q.beforeSeq),
      )
      .sort((a, b) => b.seq - a.seq)
      .slice(0, q.limit);
  }
  async thread(tenantId: string, channelId: string, parentId: string) {
    return this.messagesTable.filter(
      (m) => m.tenantId === tenantId && m.channelId === channelId && m.threadParentId === parentId,
    );
  }
  async changesSince(tenantId: string, channelId: string, after: number) {
    return this.messagesTable.filter(
      (m) => m.tenantId === tenantId && m.channelId === channelId && m.changeSeq > after,
    );
  }
  async markRead(tenantId: string, channelId: string, userId: string, upto: number | null) {
    const i = this.membersTable.findIndex(
      (m) => m.tenantId === tenantId && m.channelId === channelId && m.userId === userId,
    );
    if (i < 0) return null;
    const c = this.channelsTable.find((x) => x.id === channelId) as ChatChannel;
    const m = this.membersTable[i] as ChatMembership & { tenantId: string };
    const next = Math.max(m.lastReadSeq, Math.min(upto ?? c.lastSeq, c.lastSeq));
    this.membersTable[i] = { ...m, lastReadSeq: next };
    return next;
  }
  async search(tenantId: string, userId: string, term: string) {
    const mine = new Set(
      this.membersTable
        .filter((m) => m.tenantId === tenantId && m.userId === userId)
        .map((m) => m.channelId),
    );
    return this.messagesTable.filter(
      (m) => m.tenantId === tenantId && mine.has(m.channelId) && (m.body ?? "").includes(term),
    );
  }
  async channelsByIds(tenantId: string, ids: readonly string[]) {
    return this.channelsTable.filter((c) => c.tenantId === tenantId && ids.includes(c.id));
  }
}

function person(userId: string, name: string, role = "erp_admin"): ChatPerson {
  return {
    userId,
    displayName: name,
    email: `${name.toLowerCase()}@example.test`,
    primaryRole: role,
    secondaryRoles: [],
  };
}

function principal(
  userId: string,
  tenantId = T,
  kind: ResolvedPrincipal["principalKind"] = "user",
): ResolvedPrincipal {
  return {
    principalId: userId,
    tenantId,
    principalKind: kind,
    authScheme: "bearer_jwt",
    grantedScopes: ["erp_admin"],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-21T10:00:00.000Z",
  };
}

interface Harness {
  readonly store: MemoryChatStore;
  readonly notices: DispatchInput[];
  /** (principalId, recordId) pairs the fake gateway lets read an Invoice. */
  readonly readable: Set<string>;
  call(
    op: string,
    p: ResolvedPrincipal | null,
    params?: Record<string, string>,
    body?: Record<string, unknown> | null,
    query?: Record<string, string>,
  ): Promise<{ status: number; body: Record<string, unknown> }>;
}

function harness(): Harness {
  const store = new MemoryChatStore(
    new Map([
      [T, [person(ALICE, "Alice"), person(BOB, "Bob"), person(CAROL, "Carol")]],
      [T2, [person(ALICE, "Alice")]],
    ]),
  );
  const notices: DispatchInput[] = [];
  const seen = new Set<string>();
  const readable = new Set<string>();
  const dispatcher: OperationDispatcher = {
    atomically: null,
    spec: () => undefined,
    async dispatch(req) {
      if (req.operationId !== "invoice.read")
        return { kind: "not_served", operationId: req.operationId };
      const id = req.params["id"] ?? "";
      if (id === "missing")
        return { kind: "answered", output: { kind: "json", status: 404, body: {} } };
      const ok = readable.has(`${req.principal.principalId}|${id}`);
      return { kind: "answered", output: { kind: "json", status: ok ? 200 : 403, body: {} } };
    },
  };
  const ctx: TeamChatRoutesContext = {
    store,
    gateway: () => ({
      operations: new Map([["invoice.read", { entity: "Invoice", action: "read" }]]),
      dispatcher,
    }),
    notices: {
      async record(d) {
        if (seen.has(d.idempotencyKey)) return false;
        seen.add(d.idempotencyKey);
        notices.push(d);
        return true;
      },
    },
  };
  const routes = buildTeamChatRoutes(ctx);
  const byOp = new Map<string, Handler>(routes.map((r) => [r.route.operationId, r.handler]));
  return {
    store,
    notices,
    readable,
    async call(op, p, params = {}, body = null, query = {}) {
      const handler = byOp.get(op);
      if (handler === undefined) throw new Error(`no route ${op}`);
      const out = (await handler({
        request: { query } as never,
        route: routes[0]?.route as never,
        principal: p,
        params,
        parsedBody: body,
      })) as HandlerOutput & { body?: unknown };
      return { status: out.status, body: (out.body ?? {}) as Record<string, unknown> };
    },
  };
}

const O = TEAM_CHAT_OPERATIONS;

async function createChannel(
  h: Harness,
  kind: "public" | "private",
  name: string,
  by = ALICE,
  memberIds: string[] = [],
): Promise<string> {
  const r = await h.call(O.createChannel, principal(by), {}, { kind, name, memberIds });
  expect(r.status).toBe(201);
  return (r.body["channel"] as { id: string }).id;
}

describe("only a person chats", () => {
  it("refuses no credential, an api key and an agent by name", async () => {
    const h = harness();
    expect((await h.call(O.channels, null)).status).toBe(401);
    const key = await h.call(O.channels, principal(ALICE, T, "service_account"));
    expect(key.status).toBe(403);
    expect(key.body["error"]).toBe("chat_person_required");
    const agent = await h.call(O.channels, principal(ALICE, T, "agent"));
    expect(agent.body["error"]).toBe("chat_person_required");
  });
});

describe("channels", () => {
  it("creates a channel with its creator as owner and refuses a second of the same name", async () => {
    const h = harness();
    await createChannel(h, "public", "general");
    const again = await h.call(
      O.createChannel,
      principal(BOB),
      {},
      { kind: "public", name: "general" },
    );
    expect(again.status).toBe(409);
    expect(again.body["error"]).toBe("chat_channel_name_taken");
    const bad = await h.call(
      O.createChannel,
      principal(BOB),
      {},
      { kind: "public", name: "Has Spaces" },
    );
    expect(bad.status).toBe(400);
  });

  it("lists a public channel to someone who has not joined it, and joins on the first post", async () => {
    const h = harness();
    const id = await createChannel(h, "public", "general");
    const list = await h.call(O.channels, principal(BOB));
    expect((list.body["publicChannels"] as { id: string }[]).map((c) => c.id)).toEqual([id]);
    expect((list.body["channels"] as unknown[]).length).toBe(0);
    expect((await h.call(O.messages, principal(BOB), { channelId: id })).status).toBe(200);
    const posted = await h.call(O.post, principal(BOB), { channelId: id }, { body: "hello" });
    expect(posted.status).toBe(201);
    const after = await h.call(O.channels, principal(BOB));
    expect((after.body["channels"] as { id: string }[]).map((c) => c.id)).toEqual([id]);
  });

  it("hides a private channel from a non-member behind the same 404 as a missing one", async () => {
    const h = harness();
    const id = await createChannel(h, "private", "board", ALICE, [BOB]);
    expect((await h.call(O.messages, principal(BOB), { channelId: id })).status).toBe(200);
    const carol = await h.call(O.messages, principal(CAROL), { channelId: id });
    expect(carol.status).toBe(404);
    expect(carol.body["error"]).toBe("chat_channel_not_found");
    expect((await h.call(O.post, principal(CAROL), { channelId: id }, { body: "hi" })).status).toBe(
      404,
    );
    expect((await h.call(O.join, principal(CAROL), { channelId: id })).status).toBe(404);
  });

  it("keeps one company's channels from another", async () => {
    const h = harness();
    const id = await createChannel(h, "public", "general");
    const other = await h.call(O.messages, principal(ALICE, T2), { channelId: id });
    expect(other.status).toBe(404);
  });

  it("lets only the owner rename", async () => {
    const h = harness();
    const id = await createChannel(h, "public", "general", ALICE, [BOB]);
    expect(
      (await h.call(O.updateChannel, principal(BOB), { channelId: id }, { topic: "x" })).body[
        "error"
      ],
    ).toBe("chat_owner_required");
    const ok = await h.call(
      O.updateChannel,
      principal(ALICE),
      { channelId: id },
      { name: "everyone", topic: "All hands" },
    );
    expect(ok.status).toBe(200);
    expect((ok.body["channel"] as { name: string }).name).toBe("everyone");
  });

  it("invites into a private channel only from inside it", async () => {
    const h = harness();
    const id = await createChannel(h, "private", "board", ALICE);
    expect(
      (await h.call(O.invite, principal(ALICE), { channelId: id }, { userId: BOB })).status,
    ).toBe(201);
    expect(
      (
        await h.call(
          O.invite,
          principal(ALICE),
          { channelId: id },
          { userId: "0190f3a2-0000-7000-8000-0000000000ff" },
        )
      ).body["error"],
    ).toBe("chat_person_unknown");
    const members = await h.call(O.members, principal(BOB), { channelId: id });
    expect((members.body["members"] as { userId: string }[]).map((m) => m.userId).sort()).toEqual(
      [ALICE, BOB].sort(),
    );
    expect((await h.call(O.leave, principal(BOB), { channelId: id })).status).toBe(200);
    expect((await h.call(O.messages, principal(BOB), { channelId: id })).status).toBe(404);
  });
});

describe("messages", () => {
  it("counts another person's messages as unread until they read them", async () => {
    const h = harness();
    const id = await createChannel(h, "public", "general", ALICE, [BOB]);
    await h.call(O.post, principal(ALICE), { channelId: id }, { body: "one" });
    await h.call(O.post, principal(ALICE), { channelId: id }, { body: "two" });
    const unread = await h.call(O.unread, principal(BOB));
    expect(unread.body["total"]).toBe(2);
    expect((await h.call(O.unread, principal(ALICE))).body["total"]).toBe(0);
    expect((await h.call(O.read, principal(BOB), { channelId: id }, {})).status).toBe(200);
    expect((await h.call(O.unread, principal(BOB))).body["total"]).toBe(0);
  });

  it("threads a reply under its message and refuses a reply to a reply", async () => {
    const h = harness();
    const id = await createChannel(h, "public", "general", ALICE, [BOB]);
    const top = await h.call(O.post, principal(ALICE), { channelId: id }, { body: "question" });
    const topId = (top.body["message"] as { id: string }).id;
    const reply = await h.call(
      O.post,
      principal(BOB),
      { channelId: id },
      { body: "answer", threadParentId: topId },
    );
    expect(reply.status).toBe(201);
    const replyId = (reply.body["message"] as { id: string }).id;
    const nested = await h.call(
      O.post,
      principal(ALICE),
      { channelId: id },
      { body: "x", threadParentId: replyId },
    );
    expect(nested.body["error"]).toBe("chat_thread_parent_invalid");
    const page = await h.call(O.messages, principal(ALICE), { channelId: id });
    const msgs = page.body["messages"] as { id: string; replyCount: number }[];
    expect(msgs.map((m) => m.id)).toEqual([topId]);
    expect(msgs[0]?.replyCount).toBe(1);
    const thread = await h.call(O.messages, principal(ALICE), { channelId: id }, null, {
      thread: topId,
    });
    expect((thread.body["messages"] as { id: string }[]).map((m) => m.id)).toEqual([replyId]);
  });

  it("lets only the author edit or delete, and keeps a deleted message as a placeholder", async () => {
    const h = harness();
    const id = await createChannel(h, "public", "general", ALICE, [BOB]);
    const posted = await h.call(O.post, principal(ALICE), { channelId: id }, { body: "draft" });
    const mid = (posted.body["message"] as { id: string; changeSeq: number }).id;
    expect(
      (await h.call(O.edit, principal(BOB), { messageId: mid }, { body: "x" })).body["error"],
    ).toBe("chat_not_author");
    expect((await h.call(O.remove, principal(BOB), { messageId: mid })).body["error"]).toBe(
      "chat_not_author",
    );
    const edited = await h.call(O.edit, principal(ALICE), { messageId: mid }, { body: "final" });
    expect((edited.body["message"] as { editedAt: string | null }).editedAt).not.toBeNull();
    const changes = await h.call(O.messages, principal(BOB), { channelId: id }, null, {
      changedAfter: "1",
    });
    expect((changes.body["messages"] as { body: string }[]).map((m) => m.body)).toEqual(["final"]);
    const deleted = await h.call(O.remove, principal(ALICE), { messageId: mid });
    expect(
      (deleted.body["message"] as { body: string | null; deletedAt: string | null }).body,
    ).toBeNull();
    expect((deleted.body["message"] as { deletedAt: string | null }).deletedAt).not.toBeNull();
    expect(
      (await h.call(O.edit, principal(ALICE), { messageId: mid }, { body: "again" })).body["error"],
    ).toBe("chat_message_deleted");
  });

  it("refuses an empty message and a malformed page request", async () => {
    const h = harness();
    const id = await createChannel(h, "public", "general");
    expect((await h.call(O.post, principal(ALICE), { channelId: id }, { body: "  " })).status).toBe(
      400,
    );
    expect(
      (await h.call(O.messages, principal(ALICE), { channelId: id }, null, { before: "x" })).status,
    ).toBe(400);
    expect(
      (
        await h.call(O.messages, principal(ALICE), { channelId: id }, null, {
          before: "3",
          changedAfter: "1",
        })
      ).status,
    ).toBe(400);
  });

  it("searches only the conversations the person belongs to", async () => {
    const h = harness();
    const open = await createChannel(h, "public", "general", ALICE, [BOB]);
    const secret = await createChannel(h, "private", "board", ALICE);
    await h.call(O.post, principal(ALICE), { channelId: open }, { body: "the budget is late" });
    await h.call(O.post, principal(ALICE), { channelId: secret }, { body: "the budget is cut" });
    const bob = await h.call(O.search, principal(BOB), {}, null, { q: "budget" });
    expect((bob.body["results"] as unknown[]).length).toBe(1);
    const alice = await h.call(O.search, principal(ALICE), {}, null, { q: "budget" });
    expect((alice.body["results"] as unknown[]).length).toBe(2);
    expect((await h.call(O.search, principal(ALICE), {}, null, { q: "b" })).status).toBe(400);
  });
});

describe("mentions", () => {
  it("tells a mentioned person once per message, and never the author", async () => {
    const h = harness();
    const id = await createChannel(h, "public", "general", ALICE);
    const posted = await h.call(
      O.post,
      principal(ALICE),
      { channelId: id },
      { body: "@Bob @Alice look", mentions: [BOB, ALICE] },
    );
    expect(posted.body["notified"]).toBe(1);
    expect(h.notices.map((n) => n.audienceJson)).toEqual([{ kind: "specific_user", userId: BOB }]);
    const mid = (posted.body["message"] as { id: string }).id;
    const edited = await h.call(
      O.edit,
      principal(ALICE),
      { messageId: mid },
      { body: "@Bob @Carol look", mentions: [BOB, CAROL] },
    );
    expect(edited.body["notified"]).toBe(1);
    expect(h.notices.map((n) => (n.audienceJson as { userId: string }).userId)).toEqual([
      BOB,
      CAROL,
    ]);
  });

  it("refuses mentioning someone outside a private conversation or outside the company", async () => {
    const h = harness();
    const id = await createChannel(h, "private", "board", ALICE, [BOB]);
    const outside = await h.call(
      O.post,
      principal(ALICE),
      { channelId: id },
      { body: "hi", mentions: [CAROL] },
    );
    expect(outside.body["error"]).toBe("chat_mention_not_member");
    const stranger = await h.call(
      O.post,
      principal(ALICE),
      { channelId: id },
      { body: "hi", mentions: ["0190f3a2-0000-7000-8000-0000000000ff"] },
    );
    expect(stranger.body["error"]).toBe("chat_mention_unknown");
    expect(h.notices).toHaveLength(0);
  });
});

describe("direct conversations", () => {
  it("opens one conversation per set of people", async () => {
    const h = harness();
    const first = await h.call(O.direct, principal(ALICE), {}, { userIds: [BOB] });
    expect(first.status).toBe(201);
    const again = await h.call(O.direct, principal(BOB), {}, { userIds: [ALICE] });
    expect(again.status).toBe(200);
    expect((again.body["channel"] as { id: string }).id).toBe(
      (first.body["channel"] as { id: string }).id,
    );
    const id = (first.body["channel"] as { id: string }).id;
    expect((await h.call(O.messages, principal(CAROL), { channelId: id })).status).toBe(404);
    expect((await h.call(O.direct, principal(ALICE), {}, { userIds: [ALICE] })).status).toBe(400);
    expect(
      (await h.call(O.invite, principal(ALICE), { channelId: id }, { userId: CAROL })).body[
        "error"
      ],
    ).toBe("chat_channel_not_invitable");
  });
});

describe("record discussions", () => {
  it("are visible only to people who may read the record, re-checked on every request", async () => {
    const h = harness();
    h.readable.add(`${ALICE}|inv1`);
    h.readable.add(`${BOB}|inv1`);
    const none = await h.call(O.record, principal(ALICE), { entity: "Invoice", recordId: "inv1" });
    expect(none.body).toEqual({ channel: null });
    const posted = await h.call(
      O.recordPost,
      principal(ALICE),
      { entity: "Invoice", recordId: "inv1" },
      { body: "is this paid?", mentions: [BOB] },
    );
    expect(posted.status).toBe(201);
    expect(h.notices).toHaveLength(1);
    const channelId = (posted.body["message"] as { channelId: string }).channelId;
    expect((await h.call(O.messages, principal(BOB), { channelId })).status).toBe(200);
    const carol = await h.call(O.messages, principal(CAROL), { channelId });
    expect(carol.status).toBe(403);
    expect(carol.body["error"]).toBe("chat_record_not_readable");
    expect(
      (await h.call(O.record, principal(CAROL), { entity: "Invoice", recordId: "inv1" })).status,
    ).toBe(403);
    // Bob follows it because he was mentioned, and loses it with the record.
    expect((await h.call(O.channels, principal(BOB))).body["channels"]).toHaveLength(1);
    h.readable.delete(`${BOB}|inv1`);
    expect((await h.call(O.channels, principal(BOB))).body["channels"]).toHaveLength(0);
    expect((await h.call(O.messages, principal(BOB), { channelId })).status).toBe(403);
    expect((await h.call(O.unread, principal(BOB))).body["total"]).toBe(0);
  });

  it("refuses to mention someone who may not read the record", async () => {
    const h = harness();
    h.readable.add(`${ALICE}|inv1`);
    const r = await h.call(
      O.recordPost,
      principal(ALICE),
      { entity: "Invoice", recordId: "inv1" },
      { body: "hi", mentions: [CAROL] },
    );
    expect(r.body["error"]).toBe("chat_mention_cannot_read");
    expect(h.notices).toHaveLength(0);
  });

  it("answers a missing record and an unserved record type by name", async () => {
    const h = harness();
    expect(
      (await h.call(O.record, principal(ALICE), { entity: "Invoice", recordId: "missing" })).body[
        "error"
      ],
    ).toBe("chat_record_not_found");
    expect(
      (await h.call(O.record, principal(ALICE), { entity: "Spaceship", recordId: "x" })).body[
        "error"
      ],
    ).toBe("chat_record_not_served");
    expect(
      (await h.call(O.record, principal(ALICE), { entity: "lower", recordId: "x" })).status,
    ).toBe(404);
  });
});
