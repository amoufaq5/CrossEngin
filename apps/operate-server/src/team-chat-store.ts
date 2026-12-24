import {
  isoInstant,
  readRows,
  requireIsoInstant,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

import {
  CHAT_CHANNEL_KINDS,
  CHAT_MEMBER_ROLES,
  chatMessageTerms,
  chatSearchWord,
  chatTermRange,
  chatWords,
  type ChatChannelKind,
  type ChatMemberRole,
} from "./team-chat-model.js";

/**
 * Team chat's Postgres store (ADR-0566), over `meta.chat_channels`, `meta.chat_members` and
 * `meta.chat_messages`. Every statement runs under the tenant's own context, so the isolation policy
 * confines it, and also names `tenant_id` itself — the predicate beside RLS rather than instead of it
 * (ADR-0333). The store knows nothing about who may see what: that is the routes' to decide, and every
 * method here does exactly what it is asked within one tenant.
 */

export interface ChatChannel {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: ChatChannelKind;
  readonly name: string | null;
  readonly topic: string | null;
  readonly recordEntity: string | null;
  readonly recordId: string | null;
  readonly directKey: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly lastSeq: number;
  readonly lastMessageAt: string | null;
}

export interface ChatMembership {
  readonly channelId: string;
  readonly userId: string;
  readonly role: ChatMemberRole;
  readonly lastReadSeq: number;
  readonly joinedAt: string;
}

export interface ChatMessage {
  readonly id: string;
  readonly channelId: string;
  readonly seq: number;
  readonly changeSeq: number;
  readonly authorId: string;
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

/** A person in the company, as chat names them. */
export interface ChatPerson {
  readonly userId: string;
  readonly displayName: string | null;
  readonly email: string;
  readonly primaryRole: string;
  readonly secondaryRoles: readonly string[];
}

export interface ChatChannelWithMembership {
  readonly channel: ChatChannel;
  readonly membership: ChatMembership;
}

/** Raised when a write would break one of the store's uniqueness rules; the routes answer 409. */
export class ChatConflict extends Error {
  constructor(readonly code: "chat_channel_name_taken") {
    super(code);
    this.name = "ChatConflict";
  }
}

export type ChatMessageEdit =
  | { readonly kind: "edited"; readonly message: ChatMessage }
  | { readonly kind: "not_found" }
  | { readonly kind: "not_author" }
  | { readonly kind: "deleted" };

export interface TeamChatStoreOptions {
  readonly schema?: string;
  /** Where a row this store cannot read is reported. Required: a silent drop is the defect. */
  readonly onUnreadable: UnreadableRowReporter;
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

const CHANNEL_COLUMNS =
  "c.id, c.tenant_id, c.kind, c.name, c.topic, c.record_entity, c.record_id, c.direct_key, c.created_by, c.created_at, c.last_seq, c.last_message_at";
const MESSAGE_COLUMNS =
  "msg.id, msg.channel_id, msg.seq, msg.change_seq, msg.author_id, msg.body, msg.thread_parent_id, msg.reply_count, msg.last_reply_at, msg.mentions, msg.edited_at, msg.deleted_at, msg.created_at";

function str(row: Record<string, unknown>, key: string): string {
  const v = row[key];
  if (typeof v !== "string") throw new Error(`chat row is missing ${key}`);
  return v;
}

function optStr(row: Record<string, unknown>, key: string): string | null {
  const v = row[key];
  return typeof v === "string" ? v : null;
}

function int(row: Record<string, unknown>, key: string): number {
  const v = row[key];
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`chat row carries an unreadable ${key}`);
  return n;
}

/** A Postgres `uuid[]`, which node-postgres may hand back parsed or as its text form. */
export function uuidArray(value: unknown): readonly string[] {
  if (Array.isArray(value)) return value.map((v) => String(v));
  if (typeof value === "string") {
    const inner = value.replace(/^\{|\}$/g, "").trim();
    return inner.length === 0 ? [] : inner.split(",").map((s) => s.replace(/"/g, "").trim());
  }
  return [];
}

function textArray(value: unknown): readonly string[] {
  return uuidArray(value);
}

export function rowToChannel(row: Record<string, unknown>): ChatChannel {
  const kind = str(row, "kind");
  if (!(CHAT_CHANNEL_KINDS as readonly string[]).includes(kind)) {
    throw new Error("chat channel row carries an unknown kind");
  }
  return {
    id: str(row, "id"),
    tenantId: str(row, "tenant_id"),
    kind: kind as ChatChannelKind,
    name: optStr(row, "name"),
    topic: optStr(row, "topic"),
    recordEntity: optStr(row, "record_entity"),
    recordId: optStr(row, "record_id"),
    directKey: optStr(row, "direct_key"),
    createdBy: str(row, "created_by"),
    createdAt: requireIsoInstant(row["created_at"], "created_at"),
    lastSeq: int(row, "last_seq"),
    lastMessageAt: isoInstant(row["last_message_at"]),
  };
}

export function rowToMembership(row: Record<string, unknown>): ChatMembership {
  const role = str(row, "role");
  if (!(CHAT_MEMBER_ROLES as readonly string[]).includes(role)) {
    throw new Error("chat member row carries an unknown role");
  }
  return {
    channelId: str(row, "channel_id"),
    userId: str(row, "user_id"),
    role: role as ChatMemberRole,
    lastReadSeq: int(row, "last_read_seq"),
    joinedAt: requireIsoInstant(row["joined_at"], "joined_at"),
  };
}

export function rowToMessage(row: Record<string, unknown>): ChatMessage {
  return {
    id: str(row, "id"),
    channelId: str(row, "channel_id"),
    seq: int(row, "seq"),
    changeSeq: int(row, "change_seq"),
    authorId: str(row, "author_id"),
    body: optStr(row, "body"),
    threadParentId: optStr(row, "thread_parent_id"),
    replyCount: int(row, "reply_count"),
    lastReplyAt: isoInstant(row["last_reply_at"]),
    mentions: uuidArray(row["mentions"]),
    editedAt: isoInstant(row["edited_at"]),
    deletedAt: isoInstant(row["deleted_at"]),
    createdAt: requireIsoInstant(row["created_at"], "created_at"),
  };
}

function rowToPerson(row: Record<string, unknown>): ChatPerson {
  return {
    userId: str(row, "user_id"),
    displayName: optStr(row, "display_name"),
    email: str(row, "email"),
    primaryRole: str(row, "primary_role"),
    secondaryRoles: textArray(row["secondary_roles"]),
  };
}

/** `%`, `_` and `\` escaped, so a search term is matched as typed. */
export function likePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** One backfill batch of the search index (ADR-0574). */
export interface ChatIndexBatch {
  /** Messages the batch read. */
  readonly visited: number;
  /** Of those, the messages it wrote words for (a body with no word is visited and holds none). */
  readonly indexed: number;
  /** The id the next batch starts after, or null when the batch read nothing. */
  readonly next: string | null;
}

export class PostgresTeamChatStore {
  private readonly channels: string;
  private readonly members: string;
  private readonly messages: string;
  private readonly terms: string;
  private readonly tenants: string;
  /**
   * Whether every message this process could see was indexed when the backfill last finished
   * (ADR-0574). Until it is, a search keeps the unindexed scan, so a message posted before the index
   * existed is never missed during the backfill; a new message is indexed in its own write.
   */
  private searchIndexComplete = false;
  private readonly memberships: string;
  private readonly users: string;
  private readonly onUnreadable: UnreadableRowReporter;

  constructor(
    private readonly conn: PgConnection,
    options: TeamChatStoreOptions,
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.channels = `"${schema}"."chat_channels"`;
    this.members = `"${schema}"."chat_members"`;
    this.messages = `"${schema}"."chat_messages"`;
    this.terms = `"${schema}"."chat_message_terms"`;
    this.tenants = `"${schema}"."tenants"`;
    this.memberships = `"${schema}"."user_tenant_membership"`;
    this.users = `"${schema}"."users"`;
    this.onUnreadable = options.onUnreadable;
  }

  /** The company's active people, optionally narrowed by a name or address fragment or by ids. */
  async people(
    tenantId: string,
    query: {
      readonly term?: string;
      readonly ids?: readonly string[];
      readonly limit?: number;
    } = {},
  ): Promise<readonly ChatPerson[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const params: unknown[] = [tenantId];
      const where = ["m.tenant_id = $1", "m.status = 'active'", "u.status = 'active'"];
      if (query.term !== undefined && query.term.length > 0) {
        params.push(likePattern(query.term));
        where.push(
          `(u.display_name ILIKE $${params.length.toString()} OR u.email ILIKE $${params.length.toString()})`,
        );
      }
      if (query.ids !== undefined) {
        params.push([...query.ids]);
        where.push(`m.user_id = ANY($${params.length.toString()}::uuid[])`);
      }
      params.push(Math.min(Math.max(query.limit ?? 200, 1), 500));
      const res = await tx.query<Record<string, unknown>>(
        `SELECT m.user_id, u.display_name, u.email, m.primary_role, m.secondary_roles
           FROM ${this.memberships} m JOIN ${this.users} u ON u.id = m.user_id
          WHERE ${where.join(" AND ")}
          ORDER BY lower(coalesce(u.display_name, u.email)), m.user_id
          LIMIT $${params.length.toString()}`,
        params,
      );
      return readRows(res.rows, rowToPerson, (r) => textIdentity(r, "user_id"), this.onUnreadable);
    });
  }

  async channel(tenantId: string, channelId: string): Promise<ChatChannel | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${CHANNEL_COLUMNS} FROM ${this.channels} c WHERE c.tenant_id = $1 AND c.id = $2::uuid`,
        [tenantId, channelId],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToChannel(row);
    });
  }

  async membership(
    tenantId: string,
    channelId: string,
    userId: string,
  ): Promise<ChatMembership | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT channel_id, user_id, role, last_read_seq, joined_at FROM ${this.members}
          WHERE tenant_id = $1 AND channel_id = $2::uuid AND user_id = $3::uuid`,
        [tenantId, channelId, userId],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToMembership(row);
    });
  }

  /** The members of each named channel, for listing a conversation's people. */
  async membersOf(
    tenantId: string,
    channelIds: readonly string[],
  ): Promise<readonly ChatMembership[]> {
    if (channelIds.length === 0) return [];
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT channel_id, user_id, role, last_read_seq, joined_at FROM ${this.members}
          WHERE tenant_id = $1 AND channel_id = ANY($2::uuid[])
          ORDER BY joined_at, user_id`,
        [tenantId, [...channelIds]],
      );
      return readRows(
        res.rows,
        rowToMembership,
        (r) => textIdentity(r, "channel_id"),
        this.onUnreadable,
      );
    });
  }

  /** Every conversation this person belongs to, most recently active first. */
  async channelsFor(
    tenantId: string,
    userId: string,
  ): Promise<readonly ChatChannelWithMembership[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${CHANNEL_COLUMNS}, m.channel_id, m.user_id, m.role, m.last_read_seq, m.joined_at
           FROM ${this.channels} c JOIN ${this.members} m ON m.channel_id = c.id
          WHERE c.tenant_id = $1 AND m.tenant_id = $1 AND m.user_id = $2::uuid
          ORDER BY c.last_message_at DESC NULLS LAST, c.created_at DESC
          LIMIT 1000`,
        [tenantId, userId],
      );
      return readRows(
        res.rows,
        (row) => ({ channel: rowToChannel(row), membership: rowToMembership(row) }),
        (r) => textIdentity(r, "id"),
        this.onUnreadable,
      );
    });
  }

  /** The company's public channels, joined or not. */
  async publicChannels(tenantId: string): Promise<readonly ChatChannel[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${CHANNEL_COLUMNS} FROM ${this.channels} c
          WHERE c.tenant_id = $1 AND c.kind = 'public' ORDER BY c.name LIMIT 1000`,
        [tenantId],
      );
      return readRows(res.rows, rowToChannel, (r) => textIdentity(r, "id"), this.onUnreadable);
    });
  }

  /** Unread messages per conversation: other people's, not deleted, past the person's last read. */
  async unreadFor(tenantId: string, userId: string): Promise<ReadonlyMap<string, number>> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT m.channel_id, count(msg.id) AS unread
           FROM ${this.members} m
           JOIN ${this.messages} msg
             ON msg.channel_id = m.channel_id AND msg.seq > m.last_read_seq
            AND msg.author_id <> m.user_id AND msg.deleted_at IS NULL
          WHERE m.tenant_id = $1 AND m.user_id = $2::uuid AND msg.tenant_id = $1
          GROUP BY m.channel_id`,
        [tenantId, userId],
      );
      const counts = readRows(
        res.rows,
        (row) => [str(row, "channel_id"), int(row, "unread")] as const,
        (r) => textIdentity(r, "channel_id"),
        this.onUnreadable,
      );
      const out = new Map<string, number>(counts);
      return out;
    });
  }

  /**
   * Creates a named channel with its first members, the creator as owner. A name already used by a
   * public or private channel in this company is a `ChatConflict`.
   */
  async createNamedChannel(
    tenantId: string,
    input: {
      readonly kind: "public" | "private";
      readonly name: string;
      readonly topic: string | null;
      readonly createdBy: string;
      readonly memberIds: readonly string[];
    },
  ): Promise<ChatChannel> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `INSERT INTO ${this.channels} AS c (tenant_id, kind, name, topic, created_by)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, name) WHERE kind IN ('public', 'private') DO NOTHING
         RETURNING ${CHANNEL_COLUMNS}`,
        [tenantId, input.kind, input.name, input.topic, input.createdBy],
      );
      const row = res.rows[0];
      if (row === undefined) throw new ChatConflict("chat_channel_name_taken");
      const channel = rowToChannel(row);
      await this.insertMembers(tx, tenantId, channel.id, input.createdBy, input.memberIds);
      return channel;
    });
  }

  /** The direct conversation between exactly these people, opened when it does not exist yet. */
  async openDirect(
    tenantId: string,
    input: {
      readonly directKey: string;
      readonly createdBy: string;
      readonly memberIds: readonly string[];
    },
  ): Promise<{ readonly channel: ChatChannel; readonly created: boolean }> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const inserted = await tx.query<Record<string, unknown>>(
        `INSERT INTO ${this.channels} AS c (tenant_id, kind, direct_key, created_by)
         VALUES ($1, 'direct', $2, $3)
         ON CONFLICT (tenant_id, direct_key) WHERE kind = 'direct' DO NOTHING
         RETURNING ${CHANNEL_COLUMNS}`,
        [tenantId, input.directKey, input.createdBy],
      );
      let row = inserted.rows[0];
      const created = row !== undefined;
      if (row === undefined) {
        const found = await tx.query<Record<string, unknown>>(
          `SELECT ${CHANNEL_COLUMNS} FROM ${this.channels} c
            WHERE c.tenant_id = $1 AND c.kind = 'direct' AND c.direct_key = $2`,
          [tenantId, input.directKey],
        );
        row = found.rows[0];
      }
      if (row === undefined) throw new Error("the direct conversation could not be opened");
      const channel = rowToChannel(row);
      // A person who left comes back: the conversation is defined by its people.
      await this.insertMembers(tx, tenantId, channel.id, null, input.memberIds);
      return { channel, created };
    });
  }

  async recordChannel(
    tenantId: string,
    entity: string,
    recordId: string,
  ): Promise<ChatChannel | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${CHANNEL_COLUMNS} FROM ${this.channels} c
          WHERE c.tenant_id = $1 AND c.kind = 'record' AND c.record_entity = $2 AND c.record_id = $3`,
        [tenantId, entity, recordId],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToChannel(row);
    });
  }

  /** The discussion on one record, created by its first message. */
  async openRecordChannel(
    tenantId: string,
    input: { readonly recordEntity: string; readonly recordId: string; readonly createdBy: string },
  ): Promise<ChatChannel> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO ${this.channels} AS c (tenant_id, kind, record_entity, record_id, created_by)
         VALUES ($1, 'record', $2, $3, $4)
         ON CONFLICT (tenant_id, record_entity, record_id) WHERE kind = 'record' DO NOTHING`,
        [tenantId, input.recordEntity, input.recordId, input.createdBy],
      );
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${CHANNEL_COLUMNS} FROM ${this.channels} c
          WHERE c.tenant_id = $1 AND c.kind = 'record' AND c.record_entity = $2 AND c.record_id = $3`,
        [tenantId, input.recordEntity, input.recordId],
      );
      const row = res.rows[0];
      if (row === undefined) throw new Error("the record discussion could not be opened");
      return rowToChannel(row);
    });
  }

  private async insertMembers(
    tx: PgConnection,
    tenantId: string,
    channelId: string,
    ownerId: string | null,
    memberIds: readonly string[],
  ): Promise<void> {
    const ids = [...new Set([...(ownerId !== null ? [ownerId] : []), ...memberIds])];
    for (const userId of ids) {
      const role: ChatMemberRole = userId === ownerId ? "owner" : "member";
      await tx.query(
        `INSERT INTO ${this.members} (tenant_id, channel_id, user_id, role)
         VALUES ($1, $2::uuid, $3::uuid, $4)
         ON CONFLICT (channel_id, user_id) DO NOTHING`,
        [tenantId, channelId, userId, role],
      );
    }
  }

  /** Adds a member; `false` when they already were one. */
  async addMember(
    tenantId: string,
    channelId: string,
    userId: string,
    role: ChatMemberRole,
  ): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query(
        `INSERT INTO ${this.members} (tenant_id, channel_id, user_id, role)
         VALUES ($1, $2::uuid, $3::uuid, $4)
         ON CONFLICT (channel_id, user_id) DO NOTHING`,
        [tenantId, channelId, userId, role],
      );
      return res.rowCount > 0;
    });
  }

  /** Removes a member; `false` when they were not one. A person deleting their own row is leaving. */
  async removeMember(tenantId: string, channelId: string, userId: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query(
        `DELETE FROM ${this.members} WHERE tenant_id = $1 AND channel_id = $2::uuid AND user_id = $3::uuid`,
        [tenantId, channelId, userId],
      );
      return res.rowCount > 0;
    });
  }

  async updateNamedChannel(
    tenantId: string,
    channelId: string,
    input: { readonly name?: string; readonly topic?: string | null },
  ): Promise<ChatChannel | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      // One fixed statement: an absent name keeps the stored one, and the topic changes only when the
      // caller said something about it (which may be "no topic").
      try {
        const res = await tx.query<Record<string, unknown>>(
          `UPDATE ${this.channels} c
              SET name = COALESCE($3, c.name),
                  topic = CASE WHEN $4::boolean THEN $5 ELSE c.topic END
            WHERE c.tenant_id = $1 AND c.id = $2::uuid AND c.kind IN ('public', 'private')
            RETURNING ${CHANNEL_COLUMNS}`,
          [tenantId, channelId, input.name ?? null, input.topic !== undefined, input.topic ?? null],
        );
        const row = res.rows[0];
        return row === undefined ? null : rowToChannel(row);
      } catch (err) {
        if ((err as { code?: unknown }).code === "23505")
          throw new ChatConflict("chat_channel_name_taken");
        throw err;
      }
    });
  }

  /**
   * Posts one message. The channel's counter is advanced first, in the same transaction, so the row
   * lock it takes numbers concurrent posts one after the other; a reply also moves its parent's reply
   * count and change number, so a client polling for changes sees the thread grow.
   */
  async postMessage(
    tenantId: string,
    input: {
      readonly channelId: string;
      readonly authorId: string;
      readonly body: string;
      readonly threadParentId: string | null;
      readonly mentions: readonly string[];
    },
  ): Promise<ChatMessage | { readonly kind: "parent_invalid" }> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const bumped = await tx.query<Record<string, unknown>>(
        `UPDATE ${this.channels} c SET last_seq = c.last_seq + 1, last_message_at = now()
          WHERE c.tenant_id = $1 AND c.id = $2::uuid RETURNING c.last_seq`,
        [tenantId, input.channelId],
      );
      const bumpedRow = bumped.rows[0];
      if (bumpedRow === undefined) throw new Error("the conversation no longer exists");
      const seq = int(bumpedRow, "last_seq");
      if (input.threadParentId !== null) {
        const parent = await tx.query<Record<string, unknown>>(
          `UPDATE ${this.messages} msg
              SET reply_count = msg.reply_count + 1, last_reply_at = now(), change_seq = $4
            WHERE msg.tenant_id = $1 AND msg.channel_id = $2::uuid AND msg.id = $3::uuid
              AND msg.thread_parent_id IS NULL
            RETURNING msg.id`,
          [tenantId, input.channelId, input.threadParentId, seq],
        );
        // Rolled back with the counter: a reply to nothing, or to a reply, is refused whole.
        if (parent.rowCount === 0) throw new ParentInvalid();
      }
      const changeSeq = seq;
      const res = await tx.query<Record<string, unknown>>(
        `INSERT INTO ${this.messages} AS msg
           (tenant_id, channel_id, seq, change_seq, author_id, body, thread_parent_id, mentions)
         VALUES ($1, $2::uuid, $3, $4, $5::uuid, $6, $7::uuid, $8::uuid[])
         RETURNING ${MESSAGE_COLUMNS}`,
        [
          tenantId,
          input.channelId,
          seq,
          changeSeq,
          input.authorId,
          input.body,
          input.threadParentId,
          [...input.mentions],
        ],
      );
      const row = res.rows[0];
      if (row === undefined) throw new Error("the message was not stored");
      const message = rowToMessage(row);
      await this.indexTerms(tx, tenantId, message.id, input.body);
      return message;
    }).catch((err: unknown) => {
      if (err instanceof ParentInvalid) return { kind: "parent_invalid" } as const;
      throw err;
    });
  }

  async message(tenantId: string, messageId: string): Promise<ChatMessage | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${MESSAGE_COLUMNS} FROM ${this.messages} msg WHERE msg.tenant_id = $1 AND msg.id = $2::uuid`,
        [tenantId, messageId],
      );
      const row = res.rows[0];
      return row === undefined ? null : rowToMessage(row);
    });
  }

  /**
   * Changes a message's text, by its author only, and moves its change number. `body: null` deletes
   * it: the text and the mentions are emptied and the row stays as a placeholder.
   */
  async editMessage(
    tenantId: string,
    input: {
      readonly messageId: string;
      readonly authorId: string;
      readonly body: string | null;
      readonly mentions: readonly string[];
    },
  ): Promise<ChatMessageEdit> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const current = await tx.query<Record<string, unknown>>(
        `SELECT ${MESSAGE_COLUMNS} FROM ${this.messages} msg
          WHERE msg.tenant_id = $1 AND msg.id = $2::uuid FOR UPDATE`,
        [tenantId, input.messageId],
      );
      const currentRow = current.rows[0];
      if (currentRow === undefined) return { kind: "not_found" } as const;
      const before = rowToMessage(currentRow);
      if (before.authorId !== input.authorId) return { kind: "not_author" } as const;
      if (before.deletedAt !== null) return { kind: "deleted" } as const;
      const bumped = await tx.query<Record<string, unknown>>(
        `UPDATE ${this.channels} c SET last_seq = c.last_seq + 1
          WHERE c.tenant_id = $1 AND c.id = $2::uuid RETURNING c.last_seq`,
        [tenantId, before.channelId],
      );
      const bumpedRow = bumped.rows[0];
      if (bumpedRow === undefined) return { kind: "not_found" } as const;
      const changeSeq = int(bumpedRow, "last_seq");
      const res =
        input.body === null
          ? await tx.query<Record<string, unknown>>(
              `UPDATE ${this.messages} msg
                  SET body = NULL, mentions = '{}', deleted_at = now(), change_seq = $3
                WHERE msg.tenant_id = $1 AND msg.id = $2::uuid
                RETURNING ${MESSAGE_COLUMNS}`,
              [tenantId, input.messageId, changeSeq],
            )
          : await tx.query<Record<string, unknown>>(
              `UPDATE ${this.messages} msg
                  SET body = $3, mentions = $4::uuid[], edited_at = now(), change_seq = $5
                WHERE msg.tenant_id = $1 AND msg.id = $2::uuid
                RETURNING ${MESSAGE_COLUMNS}`,
              [tenantId, input.messageId, input.body, [...input.mentions], changeSeq],
            );
      const row = res.rows[0];
      if (row === undefined) return { kind: "not_found" } as const;
      // The search index follows the text in the same transaction: an edit replaces the words, a
      // delete empties them (ADR-0574).
      await tx.query(`DELETE FROM ${this.terms} WHERE tenant_id = $1 AND message_id = $2::uuid`, [
        tenantId,
        input.messageId,
      ]);
      if (input.body !== null) await this.indexTerms(tx, tenantId, input.messageId, input.body);
      return { kind: "edited", message: rowToMessage(row) } as const;
    });
  }

  /** Writes a message's search words (ADR-0574), in the caller's transaction. */
  private async indexTerms(
    tx: PgConnection,
    tenantId: string,
    messageId: string,
    body: string,
  ): Promise<void> {
    const terms = chatMessageTerms(body).map((t) => t.toString("hex"));
    if (terms.length === 0) return;
    await tx.query(
      `INSERT INTO ${this.terms} (tenant_id, message_id, term)
       SELECT $1, $2::uuid, decode(t, 'hex') FROM unnest($3::text[]) AS t
       ON CONFLICT DO NOTHING`,
      [tenantId, messageId, terms],
    );
  }

  /**
   * Indexes up to `batch` live messages that have no search words yet — the messages posted before
   * the index existed (ADR-0574) — walking by id after `after` on the primary key, so a message whose
   * body has no word (only punctuation or emoji) is passed once and does not hold the walk. Answers
   * how many were visited and indexed, and the id the next call starts after.
   */
  async indexUnindexed(
    tenantId: string,
    batch: number,
    after: string | null,
  ): Promise<ChatIndexBatch> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const params: unknown[] = [tenantId, batch];
      let cursor = "";
      if (after !== null) {
        params.push(after);
        cursor = " AND msg.id > $3::uuid";
      }
      const res = await tx.query<Record<string, unknown>>(
        `SELECT msg.id, msg.body FROM ${this.messages} msg
          WHERE msg.tenant_id = $1 AND msg.deleted_at IS NULL${cursor}
            AND NOT EXISTS (SELECT 1 FROM ${this.terms} t WHERE t.message_id = msg.id)
          ORDER BY msg.id LIMIT $2`,
        params,
      );
      let indexed = 0;
      let next: string | null = null;
      // One statement for the whole batch: a row per (message, word), built here.
      const messageIds: string[] = [];
      const terms: string[] = [];
      for (const row of res.rows) {
        const id = row["id"];
        const body = row["body"];
        if (typeof id !== "string") continue;
        next = id;
        if (typeof body !== "string") continue;
        const words = chatWords(body);
        if (words.length === 0) continue;
        for (const w of words) {
          messageIds.push(id);
          terms.push(Buffer.from(w, "utf8").toString("hex"));
        }
        indexed += 1;
      }
      if (terms.length > 0) {
        await tx.query(
          `INSERT INTO ${this.terms} (tenant_id, message_id, term)
           SELECT $1, x.m::uuid, decode(x.t, 'hex') FROM unnest($2::text[], $3::text[]) AS x(m, t)
           ON CONFLICT DO NOTHING`,
          [tenantId, messageIds, terms],
        );
      }
      return { visited: res.rows.length, indexed, next };
    });
  }

  /** Marks the backfill finished for every tenant, so a search may use the index (ADR-0574). */
  markSearchIndexComplete(): void {
    this.searchIndexComplete = true;
  }

  /** Every tenant id, for the backfill. `meta.tenants` carries no RLS. */
  async tenantIds(): Promise<readonly string[]> {
    const r = await this.conn.query<{ id: unknown }>(
      `SELECT id FROM ${this.tenants} ORDER BY id`,
      [],
    );
    return r.rows.flatMap((row) => (typeof row.id === "string" ? [row.id] : []));
  }

  /** A page of top-level messages before `beforeSeq` (or the newest), newest first. */
  async topLevelPage(
    tenantId: string,
    channelId: string,
    input: { readonly beforeSeq: number | null; readonly limit: number },
  ): Promise<readonly ChatMessage[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const params: unknown[] = [tenantId, channelId, input.limit];
      let before = "";
      if (input.beforeSeq !== null) {
        params.push(input.beforeSeq);
        before = " AND msg.seq < $4";
      }
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${MESSAGE_COLUMNS} FROM ${this.messages} msg
          WHERE msg.tenant_id = $1 AND msg.channel_id = $2::uuid AND msg.thread_parent_id IS NULL${before}
          ORDER BY msg.seq DESC LIMIT $3`,
        params,
      );
      return readRows(res.rows, rowToMessage, (r) => textIdentity(r, "id"), this.onUnreadable);
    });
  }

  /** One thread's replies, oldest first. */
  async thread(
    tenantId: string,
    channelId: string,
    parentId: string,
    limit: number,
  ): Promise<readonly ChatMessage[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${MESSAGE_COLUMNS} FROM ${this.messages} msg
          WHERE msg.tenant_id = $1 AND msg.channel_id = $2::uuid AND msg.thread_parent_id = $3::uuid
          ORDER BY msg.seq ASC LIMIT $4`,
        [tenantId, channelId, parentId, limit],
      );
      return readRows(res.rows, rowToMessage, (r) => textIdentity(r, "id"), this.onUnreadable);
    });
  }

  /** Every message whose change number is past `afterSeq`: new ones, edited ones, deleted ones. */
  async changesSince(
    tenantId: string,
    channelId: string,
    afterSeq: number,
    limit: number,
  ): Promise<readonly ChatMessage[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${MESSAGE_COLUMNS} FROM ${this.messages} msg
          WHERE msg.tenant_id = $1 AND msg.channel_id = $2::uuid AND msg.change_seq > $3
          ORDER BY msg.change_seq ASC LIMIT $4`,
        [tenantId, channelId, afterSeq, limit],
      );
      return readRows(res.rows, rowToMessage, (r) => textIdentity(r, "id"), this.onUnreadable);
    });
  }

  /**
   * Moves a member's read position forward, never past the channel's counter and never back.
   * `null` when the person is not a member.
   */
  async markRead(
    tenantId: string,
    channelId: string,
    userId: string,
    uptoSeq: number | null,
  ): Promise<number | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `UPDATE ${this.members} m
            SET last_read_seq = GREATEST(m.last_read_seq, LEAST(COALESCE($4::bigint, c.last_seq), c.last_seq))
           FROM ${this.channels} c
          WHERE c.id = m.channel_id AND c.tenant_id = $1
            AND m.tenant_id = $1 AND m.channel_id = $2::uuid AND m.user_id = $3::uuid
          RETURNING m.last_read_seq`,
        [tenantId, channelId, userId, uptoSeq],
      );
      const row = res.rows[0];
      return row === undefined ? null : int(row, "last_read_seq");
    });
  }

  /**
   * Messages matching a term in the conversations this person belongs to, newest first.
   *
   * Narrowed through `chat_message_terms` (ADR-0574): candidates are the messages holding a word that
   * starts with the term's lookup word ({@link chatSearchWord}), found by a byte range on an index
   * whose comparisons are LEAKPROOF and so usable under RLS by the confined serving role; each
   * candidate's body is then re-checked with the term as typed. A term with no word, and every search
   * before this process's backfill has finished, falls back to the unindexed scan.
   */
  async search(
    tenantId: string,
    userId: string,
    term: string,
    limit: number,
  ): Promise<readonly ChatMessage[]> {
    const word = this.searchIndexComplete ? chatSearchWord(term) : null;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const params: unknown[] = [tenantId, userId, likePattern(term), limit];
      let narrowed = "";
      if (word !== null) {
        const range = chatTermRange(word);
        params.push(range.lo, range.hi);
        narrowed = ` AND msg.id IN (SELECT t.message_id FROM ${this.terms} t
                                   WHERE t.tenant_id = $1 AND t.term >= $5::bytea AND t.term < $6::bytea)`;
      }
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${MESSAGE_COLUMNS} FROM ${this.messages} msg
           JOIN ${this.members} m ON m.channel_id = msg.channel_id AND m.user_id = $2::uuid AND m.tenant_id = $1
          WHERE msg.tenant_id = $1 AND msg.deleted_at IS NULL AND msg.body ILIKE $3 ESCAPE '\\'${narrowed}
          ORDER BY msg.created_at DESC, msg.id DESC LIMIT $4`,
        params,
      );
      return readRows(res.rows, rowToMessage, (r) => textIdentity(r, "id"), this.onUnreadable);
    });
  }

  /** The channels named, for labelling search results. */
  async channelsByIds(tenantId: string, ids: readonly string[]): Promise<readonly ChatChannel[]> {
    if (ids.length === 0) return [];
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<Record<string, unknown>>(
        `SELECT ${CHANNEL_COLUMNS} FROM ${this.channels} c WHERE c.tenant_id = $1 AND c.id = ANY($2::uuid[])`,
        [tenantId, [...ids]],
      );
      return readRows(res.rows, rowToChannel, (r) => textIdentity(r, "id"), this.onUnreadable);
    });
  }
}

class ParentInvalid extends Error {
  constructor() {
    super("parent_invalid");
    this.name = "ParentInvalid";
  }
}

/** The store's surface the routes use, so a test can hand them an in-memory one. */
export type TeamChatStorePort = Pick<
  PostgresTeamChatStore,
  | "people"
  | "channel"
  | "membership"
  | "membersOf"
  | "channelsFor"
  | "publicChannels"
  | "unreadFor"
  | "createNamedChannel"
  | "openDirect"
  | "recordChannel"
  | "openRecordChannel"
  | "addMember"
  | "removeMember"
  | "updateNamedChannel"
  | "postMessage"
  | "message"
  | "editMessage"
  | "topLevelPage"
  | "thread"
  | "changesSince"
  | "markRead"
  | "search"
  | "channelsByIds"
>;

/** Messages one backfill statement visits. */
export const CHAT_SEARCH_BACKFILL_BATCH = 500;

/**
 * Indexes every live message posted before the search index existed (ADR-0574), tenant by tenant, in
 * batches; run once in the background at boot. Idempotent: a message already indexed is not visited,
 * and a second process running it at once writes nothing twice (`ON CONFLICT DO NOTHING`). Only when
 * every tenant finished does the store use the index for search; a tenant whose batch fails is
 * logged and skipped, search stays on the unindexed scan in this process, and the next boot
 * continues it.
 */
export async function backfillChatSearchIndex(
  store: Pick<PostgresTeamChatStore, "indexUnindexed" | "tenantIds" | "markSearchIndexComplete">,
  log: (line: string) => void,
): Promise<number> {
  let total = 0;
  let failed = 0;
  let tenantIds: readonly string[];
  try {
    tenantIds = await store.tenantIds();
  } catch (err) {
    log(
      `[chat] search index backfill could not list tenants: ${err instanceof Error ? err.message : String(err)}; search stays unindexed in this process`,
    );
    return 0;
  }
  for (const tenantId of tenantIds) {
    try {
      let after: string | null = null;
      for (;;) {
        const r = await store.indexUnindexed(tenantId, CHAT_SEARCH_BACKFILL_BATCH, after);
        total += r.indexed;
        if (r.visited < CHAT_SEARCH_BACKFILL_BATCH || r.next === null) break;
        after = r.next;
      }
    } catch (err) {
      failed += 1;
      log(
        `[chat] search index backfill failed for tenant ${tenantId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (total > 0) log(`[chat] search index: ${String(total)} earlier messages indexed`);
  if (failed === 0) store.markSearchIndexComplete();
  else
    log(
      `[chat] search index incomplete for ${String(failed)} tenant(s); search stays unindexed in this process until a later boot completes it`,
    );
  return total;
}
