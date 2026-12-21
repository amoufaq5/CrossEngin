import type { PgConnection } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import { PostgresTeamChatStore, likePattern, rowToChannel, rowToMessage, uuidArray } from "./team-chat-store.js";

const T = "0190f3a2-0000-7000-8000-0000000000aa";
const U = "0190f3a2-0000-7000-8000-00000000000a";
const C = "0190f3a2-0000-7000-8000-0000000000cc";
const M = "0190f3a2-0000-7000-8000-0000000000dd";

type Row = Record<string, unknown>;

/** Records every statement, checks its bind arity, and answers from a script of row pages. */
function fakeDb(responses: readonly Row[][]): { conn: PgConnection; captured: { sql: string; params: readonly unknown[] }[]; tenants: string[] } {
  const captured: { sql: string; params: readonly unknown[] }[] = [];
  const tenants: string[] = [];
  let next = 0;
  const run = async (sql: string, params?: readonly unknown[]): Promise<{ rows: Row[]; rowCount: number }> => {
    const p = params ?? [];
    assertBindArity(sql, p);
    captured.push({ sql, params: p });
    if (sql.includes("set_config")) {
      tenants.push(String(p[0]));
      return { rows: [], rowCount: 0 };
    }
    const rows = responses[next] ?? [];
    next += 1;
    return { rows: [...rows], rowCount: rows.length };
  };
  const conn = {
    query: run,
    transaction: async <T,>(fn: (tx: PgConnection) => Promise<T>): Promise<T> => fn(conn as unknown as PgConnection),
    withAdvisoryLock: async <T,>(_k: bigint, fn: () => Promise<T>): Promise<T> => fn(),
    close: async (): Promise<undefined> => undefined,
  };
  return { conn: conn as unknown as PgConnection, captured, tenants };
}

function channelRow(over: Row = {}): Row {
  return {
    id: C,
    tenant_id: T,
    kind: "public",
    name: "general",
    topic: null,
    record_entity: null,
    record_id: null,
    direct_key: null,
    created_by: U,
    created_at: new Date("2026-12-21T10:00:00Z"),
    last_seq: "3",
    last_message_at: null,
    ...over,
  };
}

function messageRow(over: Row = {}): Row {
  return {
    id: M,
    channel_id: C,
    seq: "4",
    change_seq: "4",
    author_id: U,
    body: "hello",
    thread_parent_id: null,
    reply_count: 0,
    last_reply_at: null,
    mentions: "{}",
    edited_at: null,
    deleted_at: null,
    created_at: new Date("2026-12-21T10:00:00Z"),
    ...over,
  };
}

const silent = (): void => undefined;

describe("row mapping", () => {
  it("reads a BIGINT counter that arrives as text, and an instant that arrives as a Date", () => {
    const c = rowToChannel(channelRow());
    expect(c.lastSeq).toBe(3);
    expect(c.createdAt).toBe("2026-12-21T10:00:00.000Z");
    expect(() => rowToChannel(channelRow({ kind: "secret" }))).toThrow(/unknown kind/);
  });

  it("reads a uuid[] in either form node-postgres hands back", () => {
    expect(uuidArray("{}")).toEqual([]);
    expect(uuidArray(`{${U},${C}}`)).toEqual([U, C]);
    expect(uuidArray([U])).toEqual([U]);
    expect(rowToMessage(messageRow({ mentions: [U] })).mentions).toEqual([U]);
  });

  it("escapes LIKE's wildcards so a term is matched as typed", () => {
    expect(likePattern("50%_off\\")).toBe("%50\\%\\_off\\\\%");
  });
});

describe("statements", () => {
  it("runs every read under the tenant's own context and names the tenant beside it", async () => {
    const db = fakeDb([[channelRow()]]);
    const store = new PostgresTeamChatStore(db.conn, { onUnreadable: silent });
    const c = await store.channel(T, C);
    expect(c?.name).toBe("general");
    expect(db.tenants).toEqual([T]);
    expect(db.captured[1]?.sql).toMatch(/c\.tenant_id = \$1/);
  });

  it("numbers a post from the channel's counter in the same transaction", async () => {
    const db = fakeDb([[{ last_seq: "5" }], [messageRow({ seq: "5", change_seq: "5" })]]);
    const store = new PostgresTeamChatStore(db.conn, { onUnreadable: silent });
    const posted = await store.postMessage(T, { channelId: C, authorId: U, body: "hello", threadParentId: null, mentions: [] });
    expect("kind" in posted).toBe(false);
    const sqls = db.captured.map((c) => c.sql);
    expect(sqls[1]).toMatch(/UPDATE "meta"\."chat_channels" c SET last_seq = c\.last_seq \+ 1/);
    expect(sqls[2]).toMatch(/INSERT INTO "meta"\."chat_messages"/);
    expect(db.captured[2]?.params[2]).toBe(5);
  });

  it("refuses a reply whose parent is not a top-level message in the channel", async () => {
    const db = fakeDb([[{ last_seq: "6" }], []]);
    const store = new PostgresTeamChatStore(db.conn, { onUnreadable: silent });
    const posted = await store.postMessage(T, { channelId: C, authorId: U, body: "re", threadParentId: M, mentions: [] });
    expect(posted).toEqual({ kind: "parent_invalid" });
    expect(db.captured.some((c) => c.sql.includes("INSERT INTO"))).toBe(false);
  });

  it("deletes softly: the text and mentions go, the row stays", async () => {
    const db = fakeDb([[messageRow()], [{ last_seq: "7" }], [messageRow({ body: null, deleted_at: new Date() })]]);
    const store = new PostgresTeamChatStore(db.conn, { onUnreadable: silent });
    const r = await store.editMessage(T, { messageId: M, authorId: U, body: null, mentions: [] });
    expect(r.kind).toBe("edited");
    expect(db.captured[3]?.sql).toMatch(/SET body = NULL, mentions = '\{\}', deleted_at = now\(\)/);
  });

  it("refuses an edit by anyone but the author before moving the counter", async () => {
    const db = fakeDb([[messageRow()]]);
    const store = new PostgresTeamChatStore(db.conn, { onUnreadable: silent });
    const r = await store.editMessage(T, { messageId: M, authorId: C, body: "x", mentions: [] });
    expect(r).toEqual({ kind: "not_author" });
    expect(db.captured.some((c) => c.sql.includes("last_seq + 1"))).toBe(false);
  });

  it("reports an unreadable row in a page rather than losing the page", async () => {
    const reported: string[] = [];
    const db = fakeDb([[messageRow(), messageRow({ id: "x", seq: "not a number" })]]);
    const store = new PostgresTeamChatStore(db.conn, { onUnreadable: (r) => reported.push(r.identity ?? "?") });
    const page = await store.topLevelPage(T, C, { beforeSeq: null, limit: 10 });
    expect(page).toHaveLength(1);
    expect(reported).toEqual(["x"]);
  });

  it("never moves a read position back or past the channel's counter", async () => {
    const db = fakeDb([[{ last_read_seq: "3" }]]);
    const store = new PostgresTeamChatStore(db.conn, { onUnreadable: silent });
    expect(await store.markRead(T, C, U, null)).toBe(3);
    expect(db.captured[1]?.sql).toMatch(/GREATEST\(m\.last_read_seq, LEAST\(COALESCE\(\$4::bigint, c\.last_seq\), c\.last_seq\)\)/);
  });

  it("refuses an unsafe schema identifier", () => {
    expect(() => new PostgresTeamChatStore(fakeDb([]).conn, { schema: "x; drop", onUnreadable: silent })).toThrow();
  });
});
