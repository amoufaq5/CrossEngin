import type { PgConnection } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import { chatSearchWord, chatTermRange, chatWords, foldChatText } from "./team-chat-model.js";
import {
  CHAT_SEARCH_BACKFILL_BATCH,
  PostgresTeamChatStore,
  backfillChatSearchIndex,
  likePattern,
  rowToChannel,
  rowToMessage,
  uuidArray,
} from "./team-chat-store.js";

const T = "0190f3a2-0000-7000-8000-0000000000aa";
const U = "0190f3a2-0000-7000-8000-00000000000a";
const C = "0190f3a2-0000-7000-8000-0000000000cc";
const M = "0190f3a2-0000-7000-8000-0000000000dd";

type Row = Record<string, unknown>;

/** Records every statement, checks its bind arity, and answers from a script of row pages. */
function fakeDb(responses: readonly Row[][]): {
  conn: PgConnection;
  captured: { sql: string; params: readonly unknown[] }[];
  tenants: string[];
} {
  const captured: { sql: string; params: readonly unknown[] }[] = [];
  const tenants: string[] = [];
  let next = 0;
  const run = async (
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ rows: Row[]; rowCount: number }> => {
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
    transaction: async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> =>
      fn(conn as unknown as PgConnection),
    withAdvisoryLock: async <T>(_k: bigint, fn: () => Promise<T>): Promise<T> => fn(),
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
    const posted = await store.postMessage(T, {
      channelId: C,
      authorId: U,
      body: "hello",
      threadParentId: null,
      mentions: [],
    });
    expect("kind" in posted).toBe(false);
    const sqls = db.captured.map((c) => c.sql);
    expect(sqls[1]).toMatch(/UPDATE "meta"\."chat_channels" c SET last_seq = c\.last_seq \+ 1/);
    expect(sqls[2]).toMatch(/INSERT INTO "meta"\."chat_messages"/);
    expect(db.captured[2]?.params[2]).toBe(5);
  });

  it("refuses a reply whose parent is not a top-level message in the channel", async () => {
    const db = fakeDb([[{ last_seq: "6" }], []]);
    const store = new PostgresTeamChatStore(db.conn, { onUnreadable: silent });
    const posted = await store.postMessage(T, {
      channelId: C,
      authorId: U,
      body: "re",
      threadParentId: M,
      mentions: [],
    });
    expect(posted).toEqual({ kind: "parent_invalid" });
    expect(db.captured.some((c) => c.sql.includes("INSERT INTO"))).toBe(false);
  });

  it("deletes softly: the text and mentions go, the row stays", async () => {
    const db = fakeDb([
      [messageRow()],
      [{ last_seq: "7" }],
      [messageRow({ body: null, deleted_at: new Date() })],
    ]);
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
    const store = new PostgresTeamChatStore(db.conn, {
      onUnreadable: (r) => reported.push(r.identity ?? "?"),
    });
    const page = await store.topLevelPage(T, C, { beforeSeq: null, limit: 10 });
    expect(page).toHaveLength(1);
    expect(reported).toEqual(["x"]);
  });

  it("never moves a read position back or past the channel's counter", async () => {
    const db = fakeDb([[{ last_read_seq: "3" }]]);
    const store = new PostgresTeamChatStore(db.conn, { onUnreadable: silent });
    expect(await store.markRead(T, C, U, null)).toBe(3);
    expect(db.captured[1]?.sql).toMatch(
      /GREATEST\(m\.last_read_seq, LEAST\(COALESCE\(\$4::bigint, c\.last_seq\), c\.last_seq\)\)/,
    );
  });

  it("refuses an unsafe schema identifier", () => {
    expect(
      () => new PostgresTeamChatStore(fakeDb([]).conn, { schema: "x; drop", onUnreadable: silent }),
    ).toThrow();
  });
});

describe("the search index (ADR-0574)", () => {
  it("folds case, accents, harakat and tatweel, and keeps each distinct word once", () => {
    expect(foldChatText("Café ÉCOLE")).toBe("cafe ecole");
    expect(chatWords("مَرْحَبًا بِكُم مرحـــبا")).toEqual(["مرحبا", "بكم"]);
    expect(chatWords("Budget, budget; BUDGET 2026!")).toEqual(["budget", "2026"]);
    expect(chatWords("…!?")).toEqual([]);
    expect(chatWords("x".repeat(50))).toEqual(["x".repeat(32)]);
    expect(chatWords("ΟΔΟΣ")).toEqual(["οδοσ"]);
  });

  it("looks a term up by a word that starts at a word boundary of any body containing it", () => {
    expect(chatSearchWord("budget")).toBe("budget");
    // "voice total" may sit inside "invoice total": the first word can start mid-word, so the
    // longest word after it is used.
    expect(chatSearchWord("voice total")).toBe("total");
    expect(chatSearchWord("q3 revenue numbers")).toBe("revenue");
    expect(chatSearchWord(" voice")).toBe("voice");
    expect(chatSearchWord("--")).toBeNull();
  });

  it("makes a prefix a byte range", () => {
    const { lo, hi } = chatTermRange("ab");
    expect(lo.toString("hex")).toBe("6162");
    expect(hi.toString("hex")).toBe("6163");
    const ar = chatTermRange("مر");
    expect(Buffer.compare(ar.lo, Buffer.from("مرحبا", "utf8"))).toBeLessThan(0);
    expect(Buffer.compare(Buffer.from("مرحبا", "utf8"), ar.hi)).toBeLessThan(0);
    expect(Buffer.compare(Buffer.from("مس", "utf8"), ar.hi)).toBeGreaterThanOrEqual(0);
  });

  it("writes a posted message's words in the post's own transaction", async () => {
    const db = fakeDb([
      [{ last_seq: "5" }],
      [messageRow({ seq: "5", change_seq: "5", body: "Budget budget review" })],
    ]);
    const store = new PostgresTeamChatStore(db.conn, { onUnreadable: silent });
    await store.postMessage(T, {
      channelId: C,
      authorId: U,
      body: "Budget budget review",
      threadParentId: null,
      mentions: [],
    });
    const insert = db.captured.find((c) =>
      c.sql.includes('INSERT INTO "meta"."chat_message_terms"'),
    );
    expect(insert?.params).toEqual([
      T,
      M,
      [Buffer.from("budget").toString("hex"), Buffer.from("review").toString("hex")],
    ]);
  });

  it("replaces the words on an edit and empties them on a delete", async () => {
    const edit = fakeDb([[messageRow()], [{ last_seq: "7" }], [messageRow({ body: "new words" })]]);
    await new PostgresTeamChatStore(edit.conn, { onUnreadable: silent }).editMessage(T, {
      messageId: M,
      authorId: U,
      body: "new words",
      mentions: [],
    });
    const editSql = edit.captured.map((c) => c.sql);
    expect(editSql.some((q) => q.startsWith('DELETE FROM "meta"."chat_message_terms"'))).toBe(true);
    expect(editSql.some((q) => q.includes('INSERT INTO "meta"."chat_message_terms"'))).toBe(true);
    const del = fakeDb([
      [messageRow()],
      [{ last_seq: "8" }],
      [messageRow({ body: null, deleted_at: new Date() })],
    ]);
    await new PostgresTeamChatStore(del.conn, { onUnreadable: silent }).editMessage(T, {
      messageId: M,
      authorId: U,
      body: null,
      mentions: [],
    });
    const delSql = del.captured.map((c) => c.sql);
    expect(delSql.some((q) => q.startsWith('DELETE FROM "meta"."chat_message_terms"'))).toBe(true);
    expect(delSql.some((q) => q.includes('INSERT INTO "meta"."chat_message_terms"'))).toBe(false);
  });

  it("keeps the unindexed scan until this process's backfill has finished", async () => {
    const db = fakeDb([[]]);
    await new PostgresTeamChatStore(db.conn, { onUnreadable: silent }).search(T, U, "budget", 50);
    expect(db.captured[1]?.sql).not.toMatch(/chat_message_terms/);
  });

  it("narrows a search through the byte range and re-checks the body with the term as typed", async () => {
    const db = fakeDb([[messageRow({ body: "the invoice total is due" })]]);
    const store = new PostgresTeamChatStore(db.conn, { onUnreadable: silent });
    store.markSearchIndexComplete();
    const hits = await store.search(T, U, "voice total", 50);
    expect(hits).toHaveLength(1);
    const q = db.captured[1];
    expect(q?.sql).toMatch(/msg\.body ILIKE \$3/);
    expect(q?.sql).toMatch(/t\.term >= \$5::bytea AND t\.term < \$6::bytea/);
    expect(q?.params.slice(2, 4)).toEqual(["%voice total%", 50]);
    expect((q?.params[4] as Buffer).toString()).toBe("total");
  });

  it("falls back to the unindexed scan for a term with no word", async () => {
    const db = fakeDb([[]]);
    const store = new PostgresTeamChatStore(db.conn, { onUnreadable: silent });
    store.markSearchIndexComplete();
    await store.search(T, U, "--", 50);
    expect(db.captured[1]?.sql).not.toMatch(/chat_message_terms/);
    expect(db.captured[1]?.params).toHaveLength(4);
  });

  it("backfills earlier messages by walking past a message with no word", async () => {
    const walked: (string | null)[] = [];
    const pages = [
      { visited: CHAT_SEARCH_BACKFILL_BATCH, indexed: 3, next: M },
      { visited: 2, indexed: 1, next: C },
    ];
    let i = 0;
    let complete = false;
    const total = await backfillChatSearchIndex(
      {
        tenantIds: async () => [T],
        indexUnindexed: async (_t, _b, after) => {
          walked.push(after);
          return pages[i++] ?? { visited: 0, indexed: 0, next: null };
        },
        markSearchIndexComplete: () => void (complete = true),
      },
      silent,
    );
    expect(total).toBe(4);
    expect(walked).toEqual([null, M]);
    expect(complete).toBe(true);
  });

  it("leaves search unindexed when one tenant's backfill fails", async () => {
    let complete = false;
    const lines: string[] = [];
    await backfillChatSearchIndex(
      {
        tenantIds: async () => [T, C],
        indexUnindexed: async (t) => {
          if (t === C) throw new Error("boom");
          return { visited: 0, indexed: 0, next: null };
        },
        markSearchIndexComplete: () => void (complete = true),
      },
      (l) => void lines.push(l),
    );
    expect(complete).toBe(false);
    expect(lines.some((l) => l.includes("incomplete for 1 tenant"))).toBe(true);
  });
});

describe("the search index backfill statement (ADR-0574)", () => {
  it("walks by id after the cursor and writes a batch's words in one statement", async () => {
    const db = fakeDb([
      [
        { id: M, body: "Hello hello world" },
        { id: C, body: "!!!" },
      ],
    ]);
    const r = await new PostgresTeamChatStore(db.conn, { onUnreadable: silent }).indexUnindexed(
      T,
      500,
      U,
    );
    expect(r).toEqual({ visited: 2, indexed: 1, next: C });
    expect(db.captured[1]?.sql).toMatch(/msg\.id > \$3::uuid/);
    const insert = db.captured.filter((c) => c.sql.includes("INSERT INTO"));
    expect(insert).toHaveLength(1);
    expect(insert[0]?.params).toEqual([
      T,
      [M, M],
      [Buffer.from("hello").toString("hex"), Buffer.from("world").toString("hex")],
    ]);
  });
});
