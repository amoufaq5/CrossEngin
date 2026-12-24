import { canonicalAuditEntryPayload, type AuditLogEntry } from "@crossengin/auth";
import type { ChainAppendInput, ChainedLogEntry } from "@crossengin/forensics-pg";
import type { PgConnection } from "@crossengin/kernel-pg";
import type { TenantId } from "@crossengin/types";
import { describe, expect, it } from "vitest";
import { ZodError } from "zod";

import {
  PostgresAuditEmitter,
  auditActor,
  auditEntry,
  auditEntryFromRow,
} from "./audit-log-store.js";

const TENANT_A = "00000000-0000-4000-8000-000000000001";
const TENANT_B = "00000000-0000-4000-8000-000000000002" as TenantId;
const USER_A = "00000000-0000-4000-8000-00000000000a";
const ENTRY_1 = "11111111-1111-4111-8111-000000000001";
const ENTRY_2 = "11111111-1111-4111-8111-000000000002";
const ENTRY_3 = "11111111-1111-4111-8111-000000000003";

const OPERATION = "digest.read_other_scope";
const ENTITY = "NotificationDigest";
const OCCURRED_AT = "2026-08-01T09:15:30.000Z";

/**
 * The two stored shapes whose zod issue carries row content in its own message, which is what
 * makes them the usable probes for the disclosure property.
 */
const BAD_ACTOR_KIND = "impersonated-root";
const BAD_KIND_ACTOR = {
  kind: BAD_ACTOR_KIND,
  userId: USER_A,
  sessionId: null,
  ip: null,
  userAgent: null,
};
const EXTRA_ACTOR_KEY = "escalated_via";
const ACTOR_WITH_EXTRA_KEY = {
  kind: "user",
  userId: USER_A,
  sessionId: null,
  ip: null,
  userAgent: null,
  [EXTRA_ACTOR_KEY]: "sudo",
};

interface Captured {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly inTx: boolean;
}

type Row = Record<string, unknown>;

interface FakeDb {
  readonly conn: PgConnection;
  readonly captured: Captured[];
  readonly rows: Row[];
}

/** The tenant-context `SELECT set_config(...)` also starts with SELECT. */
function isSetConfig(captured: Captured): boolean {
  return captured.sql.includes("set_config");
}

function statements(captured: readonly Captured[]): readonly Captured[] {
  return captured.filter((c) => !isSetConfig(c));
}

function toMillis(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  return new Date(String(value)).getTime();
}

function paramIndex(sql: string, pattern: RegExp): number | null {
  const match = pattern.exec(sql);
  if (match === null) return null;
  return Number(match[1]);
}

/**
 * A scripted fake PgConnection modelling `meta.audit_log` under RLS: rows are
 * only visible once the transaction's `set_config` has established
 * `app.current_tenant_id`, mirroring the real policy. Filter predicates are
 * located by their bound parameter index rather than assumed, so a store that
 * numbered `$n` wrongly would read the wrong value here too.
 *
 * The three policies are modelled separately, because the whole point of the split is that they
 * are not interchangeable: `app.current_tenant_id` reaches a tenant's rows for every command,
 * `app.platform_audit` reaches a platform row for `SELECT` only, and `app.platform_audit_write`
 * admits an INSERT of a platform row and nothing else. A store that set the read flag and tried to
 * insert, or set the write flag and tried to read, fails here the way it fails in Postgres.
 */
function fakeAuditDb(): FakeDb {
  const captured: Captured[] = [];
  const rows: Row[] = [];
  let currentTenant: string | null = null;
  let platformRead = false;
  let platformWrite = false;

  const run = async (
    sql: string,
    params: readonly unknown[] | undefined,
    inTx: boolean,
  ): Promise<{ rows: Row[]; rowCount: number }> => {
    const p = params ?? [];
    captured.push({ sql, params: p, inTx });

    if (sql.includes("set_config")) {
      if (sql.includes("app.platform_audit_write")) platformWrite = true;
      else if (sql.includes("app.platform_audit")) platformRead = true;
      else currentTenant = String(p[0]);
      return { rows: [], rowCount: 0 };
    }

    // The scope is read off the predicate, not assumed to be `$1`: a platform-scoped statement
    // binds no tenant at all and every later `$n` shifts by one.
    const platformScoped = sql.includes("tenant_id IS NULL");
    const tenantId = platformScoped ? null : String(p[0]);
    const visible = (r: Row): boolean => {
      if (r["tenant_id"] == null) return platformScoped && platformRead;
      return r["tenant_id"] === currentTenant && r["tenant_id"] === tenantId;
    };

    if (sql.startsWith("INSERT INTO")) {
      if (p[0] == null && !platformWrite) {
        throw new Error('new row violates row-level security policy for table "audit_log"');
      }
      if (p[0] != null && String(p[0]) !== currentTenant) {
        throw new Error('new row violates row-level security policy for table "audit_log"');
      }
      rows.push({
        tenant_id: p[0],
        id: p[1],
        occurred_at: p[2],
        actor: p[3],
        operation: p[4],
        entity: p[5],
        entity_id: p[6],
        before: p[7],
        after: p[8],
        diff: p[9],
        reason: p[10],
        e_signature: p[11],
        rego_decision_trace: p[12],
        created_at: "2026-08-01T10:00:00.000Z",
      });
      return { rows: [], rowCount: 1 };
    }

    const operationParam = paramIndex(sql, /operation = \$(\d+)/);
    const entityParam = paramIndex(sql, /entity = \$(\d+)/);
    const sinceParam = paramIndex(sql, /occurred_at >= \$(\d+)/);

    const matched = rows.filter((r) => {
      if (!visible(r)) return false;
      if (operationParam !== null && r["operation"] !== p[operationParam - 1]) return false;
      if (entityParam !== null && r["entity"] !== p[entityParam - 1]) return false;
      if (sinceParam !== null && toMillis(r["occurred_at"]) < toMillis(p[sinceParam - 1])) {
        return false;
      }
      return true;
    });

    if (sql.startsWith("SELECT count(*)")) {
      return { rows: [{ audit_rows: matched.length }], rowCount: 1 };
    }

    if (sql.includes("array_agg(actor ->> 'userId')")) {
      const json = (v: unknown): Row | null =>
        v === null || v === undefined ? null : ((typeof v === "string" ? JSON.parse(v) : v) as Row);
      const [, , field, parent] = p;
      const removers: (string | null)[] = [];
      let withheld = false;
      for (const r of matched) {
        const before = json(r["before"]);
        const after = json(r["after"]);
        const ref = before?.[String(field)];
        if (typeof ref === "object" && ref !== null) withheld = true;
        else if (ref === parent && (after === null || after[String(field)] !== parent)) {
          removers.push((json(r["actor"])?.["userId"] as string | null | undefined) ?? null);
        }
      }
      return { rows: [{ removers, withheld }], rowCount: 1 };
    }

    const limitParam = paramIndex(sql, /LIMIT \$(\d+)/);
    const limit = limitParam === null ? matched.length : Number(p[limitParam - 1]);
    // Rows are returned exactly as stored: one written through `emit` carries its
    // jsonb columns as the bound text, one pushed by a test carries them as the
    // parsed objects most drivers hand back. The store must read both.
    const selected = matched
      .slice()
      .sort((a, b) => {
        const d = toMillis(b["occurred_at"]) - toMillis(a["occurred_at"]);
        if (d !== 0) return d;
        return String(b["id"]).localeCompare(String(a["id"]));
      })
      .slice(0, limit);
    return { rows: selected, rowCount: selected.length };
  };

  const tx: PgConnection = {
    query: ((sql: string, params?: readonly unknown[]) =>
      run(sql, params, true)) as PgConnection["query"],
    transaction: (async () => {
      throw new Error("nested transaction not supported by fake");
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  const conn: PgConnection = {
    query: ((sql: string, params?: readonly unknown[]) =>
      run(sql, params, false)) as PgConnection["query"],
    transaction: (async <T>(fn: (t: PgConnection) => Promise<T>) => {
      try {
        return await fn(tx);
      } finally {
        // Every elevation is transaction-local, so none of them survives the commit.
        currentTenant = null;
        platformRead = false;
        platformWrite = false;
      }
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, captured, rows };
}

function entryOf(overrides: Partial<AuditLogEntry> = {}): AuditLogEntry {
  return {
    ...auditEntry({
      id: ENTRY_1,
      tenantId: TENANT_A,
      occurredAt: OCCURRED_AT,
      actor: auditActor({ userId: USER_A, ip: "203.0.113.7" }),
      operation: OPERATION,
      entity: ENTITY,
      entityId: "dgst_quiet_00000001",
      after: { scope: "tenant_wide" },
    }),
    ...overrides,
  };
}

function storedRow(overrides: Row = {}): Row {
  return {
    tenant_id: TENANT_A,
    id: ENTRY_1,
    occurred_at: OCCURRED_AT,
    actor: {
      kind: "user",
      userId: USER_A,
      sessionId: null,
      ip: null,
      userAgent: null,
    },
    operation: OPERATION,
    entity: ENTITY,
    entity_id: null,
    before: null,
    after: null,
    diff: null,
    reason: null,
    e_signature: null,
    rego_decision_trace: null,
    ...overrides,
  };
}

describe("audit-log-store — schema identifier", () => {
  it("defaults to the meta schema", async () => {
    const { conn, captured } = fakeAuditDb();
    await new PostgresAuditEmitter(conn).emit(entryOf());
    expect(statements(captured)[0]?.sql).toContain("meta.audit_log");
  });

  it("uses a custom schema when configured", async () => {
    const { conn, captured } = fakeAuditDb();
    await new PostgresAuditEmitter(conn, { schema: "audit_archive" }).emit(entryOf());
    const sql = statements(captured)[0]?.sql ?? "";
    expect(sql).toContain("audit_archive.audit_log");
    expect(sql).not.toContain("meta.audit_log");
  });

  it("rejects a malicious schema in the constructor, before any SQL is issued", () => {
    const { conn, captured } = fakeAuditDb();
    expect(
      () =>
        new PostgresAuditEmitter(conn, {
          schema: "meta; DROP TABLE audit_log",
        }),
    ).toThrow(/invalid schema identifier/);
    expect(captured).toHaveLength(0);
  });
});

describe("audit-log-store — emit is append-only", () => {
  it("writes the row with a plain INSERT — no ON CONFLICT, no UPDATE", async () => {
    const { conn, captured, rows } = fakeAuditDb();
    await new PostgresAuditEmitter(conn).emit(entryOf());
    const sql = statements(captured)[0]?.sql ?? "";
    expect(sql.startsWith("INSERT INTO meta.audit_log")).toBe(true);
    expect(sql).not.toContain("ON CONFLICT");
    expect(sql).not.toContain("UPDATE");
    expect(rows).toHaveLength(1);
  });

  it("exposes no update or delete path on the class", () => {
    const names = Object.getOwnPropertyNames(PostgresAuditEmitter.prototype);
    expect(names.filter((n) => /delete|remove|update|purge|truncate/i.test(n))).toEqual([]);
    // An exact list, so a future rewrite path cannot be added without this test noticing.
    expect(names.sort()).toEqual([
      "anchors",
      // Reads: who detached a child from its parent, for segregation of duties. Neither writes.
      "childDetachments",
      "childDetachmentsWithin",
      "constructor",
      "countSince",
      "emit",
      // Both append: one into a transaction it opens, one into the caller's. Neither rewrites.
      "emitWithin",
      "inScope",
      "listAnchoredForScope",
      "listAnchoredForTenant",
      "listForTenant",
      "table",
      "whereFor",
      "writeIn",
    ]);
  });

  it("appends a second row for a re-emitted id rather than de-duplicating", async () => {
    const { conn, rows } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    await store.emit(entryOf());
    await store.emit(entryOf());
    expect(rows).toHaveLength(2);
  });

  it("runs inside a transaction that first binds the tenant RLS context", async () => {
    const { conn, captured } = fakeAuditDb();
    await new PostgresAuditEmitter(conn).emit(entryOf());
    expect(captured[0]?.sql).toContain("set_config('app.current_tenant_id', $1, true)");
    expect(captured[0]?.params).toEqual([TENANT_A]);
    expect(captured.every((c) => c.inTx)).toBe(true);
  });

  it("binds tenant_id as $1 from the entry itself", async () => {
    const { conn, captured } = fakeAuditDb();
    await new PostgresAuditEmitter(conn).emit(
      entryOf({ tenantId: TENANT_B as AuditLogEntry["tenantId"] }),
    );
    expect(captured[0]?.params).toEqual([TENANT_B]);
    expect(statements(captured)[0]?.params[0]).toBe(TENANT_B);
  });

  it("binds every column value as a parameter", async () => {
    const { conn, captured } = fakeAuditDb();
    await new PostgresAuditEmitter(conn).emit(entryOf());
    const insert = statements(captured)[0];
    // 13 entry columns + the two forensic-chain anchor coordinates.
    expect(insert?.params).toHaveLength(15);
    expect(insert?.sql).toContain("VALUES ($1, $2, $3, $4::jsonb");
  });

  it("stringifies every jsonb column and casts it, keeping nulls as nulls", async () => {
    const { conn, captured } = fakeAuditDb();
    await new PostgresAuditEmitter(conn).emit(entryOf());
    const insert = statements(captured)[0];
    expect(insert?.params[3]).toBe(
      JSON.stringify({
        kind: "user",
        userId: USER_A,
        sessionId: null,
        ip: "203.0.113.7",
        userAgent: null,
      }),
    );
    expect(insert?.params[7]).toBeNull();
    expect(insert?.params[8]).toBe(JSON.stringify({ scope: "tenant_wide" }));
    expect(insert?.params[9]).toBeNull();
    expect(insert?.params[11]).toBeNull();
    expect(insert?.sql).toContain("$4::jsonb");
    expect(insert?.sql).toContain("$8::jsonb, $9::jsonb, $10::jsonb");
    expect(insert?.sql).toContain("$12::jsonb");
  });

  it("binds occurredAt exactly as the caller supplied it, never now()", async () => {
    const { conn, captured, rows } = fakeAuditDb();
    await new PostgresAuditEmitter(conn).emit(entryOf({ occurredAt: "2019-03-04T05:06:07.008Z" }));
    const insert = statements(captured)[0];
    expect(insert?.params[2]).toBe("2019-03-04T05:06:07.008Z");
    expect(insert?.sql).not.toContain("now()");
    expect(rows[0]?.["occurred_at"]).toBe("2019-03-04T05:06:07.008Z");
  });

  it("carries an optional reason, signature and rego trace to their columns", async () => {
    const { conn, captured } = fakeAuditDb();
    await new PostgresAuditEmitter(conn).emit(
      entryOf({
        reason: "auditor escalation",
        eSignature: {
          method: "e_signature_digital",
          challengeId: "chal_1",
          signedAt: OCCURRED_AT,
        },
        regoDecisionTrace: "allow=true",
      }),
    );
    const insert = statements(captured)[0];
    expect(insert?.params[10]).toBe("auditor escalation");
    expect(insert?.params[11]).toBe(
      JSON.stringify({
        method: "e_signature_digital",
        challengeId: "chal_1",
        signedAt: OCCURRED_AT,
      }),
    );
    expect(insert?.params[12]).toBe("allow=true");
  });
});

describe("audit-log-store — emitWithin joins the caller's transaction", () => {
  it("writes on the caller's transaction and opens none of its own", async () => {
    const db = fakeAuditDb();
    const emitter = new PostgresAuditEmitter(db.conn);
    await db.conn.transaction(async (tx) => {
      await tx.query("SELECT set_config('app.current_tenant_id', $1, true)", [TENANT_A]);
      await emitter.emitWithin(tx, entryOf());
    });
    expect(db.rows).toHaveLength(1);
    // One set_config — the caller's. emitWithin set no context of its own.
    expect(db.captured.filter(isSetConfig)).toHaveLength(1);
    expect(statements(db.captured).every((c) => c.inTx)).toBe(true);
  });

  it("is refused by the isolation policy inside another tenant's transaction", async () => {
    const db = fakeAuditDb();
    const emitter = new PostgresAuditEmitter(db.conn);
    await expect(
      db.conn.transaction(async (tx) => {
        await tx.query("SELECT set_config('app.current_tenant_id', $1, true)", [TENANT_B]);
        await emitter.emitWithin(tx, entryOf());
      }),
    ).rejects.toThrow(/row-level security/);
    expect(db.rows).toHaveLength(0);
  });

  it("refuses a platform-scope entry before any SQL, rather than claiming an elevation", async () => {
    const db = fakeAuditDb();
    const emitter = new PostgresAuditEmitter(db.conn);
    await expect(
      db.conn.transaction((tx) => emitter.emitWithin(tx, entryOf({ tenantId: null as never }))),
    ).rejects.toThrow(/tenant-scope entries only/);
    expect(db.captured).toHaveLength(0);
  });

  it("carries before and diff through auditEntry to their columns", async () => {
    const db = fakeAuditDb();
    const emitter = new PostgresAuditEmitter(db.conn);
    const entry = auditEntry({
      id: ENTRY_2,
      tenantId: TENANT_A,
      occurredAt: OCCURRED_AT,
      actor: auditActor({ userId: USER_A }),
      operation: "patient.update",
      entity: "Patient",
      entityId: "rec_1",
      before: { status: "a", mrn: { $redacted: "phi" } },
      after: { status: "b", mrn: { $redacted: "phi" } },
      diff: { status: { from: "a", to: "b" } },
    });
    await emitter.emit(entry);
    const back = auditEntryFromRow(db.rows[0]!);
    expect(back.before).toEqual(entry.before);
    expect(back.diff).toEqual(entry.diff);
  });
});

describe("audit-log-store — childDetachments", () => {
  const PARENT = "bill_parent_1";
  const removal = (over: Row): Row =>
    storedRow({ entity: "BillLine", occurred_at: "2026-08-02T09:00:00.000Z", ...over });
  const actor = (userId: string | null): Row => ({
    kind: userId === null ? "system" : "user",
    userId,
    sessionId: null,
    ip: null,
    userAgent: null,
  });
  const query = (parentCreatedAt: string | null = "2026-08-01T00:00:00.000Z") => ({
    tenantId: TENANT_A,
    childEntity: "BillLine",
    parentField: "bill_id",
    parentId: PARENT,
    parentCreatedAt,
  });

  it("names whoever deleted a child or moved it to another parent, under the tenant's own context", async () => {
    const db = fakeAuditDb();
    db.rows.push(
      removal({ id: ENTRY_1, actor: actor(USER_A), before: { bill_id: PARENT }, after: null }),
      removal({
        id: ENTRY_2,
        actor: actor("u-mover"),
        before: { bill_id: PARENT },
        after: { bill_id: "bill_other" },
      }),
      removal({
        id: ENTRY_3,
        actor: actor("u-editor"),
        before: { bill_id: PARENT },
        after: { bill_id: PARENT },
      }),
      removal({ actor: actor("u-elsewhere"), before: { bill_id: "bill_other" }, after: null }),
      removal({
        tenant_id: TENANT_B,
        actor: actor("u-other-tenant"),
        before: { bill_id: PARENT },
        after: null,
      }),
      removal({
        actor: actor("u-before-parent"),
        occurred_at: "2026-07-01T00:00:00.000Z",
        before: { bill_id: PARENT },
        after: null,
      }),
    );
    const out = await new PostgresAuditEmitter(db.conn).childDetachments(query());
    expect(out).toEqual({ removers: [USER_A, "u-mover"], withheld: false });
    const stmt = statements(db.captured)[0]!;
    expect(db.captured[0]?.sql).toContain("set_config('app.current_tenant_id'");
    expect(stmt.params).toEqual([
      TENANT_A,
      "BillLine",
      "bill_id",
      PARENT,
      "2026-08-01T00:00:00.000Z",
    ]);
    expect(stmt.sql).toContain("tenant_id = $1::uuid");
    expect(stmt.sql).toContain("interval '1 hour'");
  });

  it("binds no lower bound when the parent carries no created_at, and admits a removal with no person", async () => {
    const db = fakeAuditDb();
    db.rows.push(removal({ actor: actor(null), before: { bill_id: PARENT }, after: null }));
    const out = await new PostgresAuditEmitter(db.conn).childDetachments(query(null));
    expect(out).toEqual({ removers: [null], withheld: false });
    const stmt = statements(db.captured)[0]!;
    expect(stmt.params).toHaveLength(4);
    expect(stmt.sql).not.toContain("$5");
  });

  it("says the trail is withheld when a candidate row's parent reference is a redaction marker", async () => {
    const db = fakeAuditDb();
    db.rows.push(removal({ before: { bill_id: { $redacted: "pii" } }, after: null }));
    expect(await new PostgresAuditEmitter(db.conn).childDetachments(query())).toEqual({
      removers: [],
      withheld: true,
    });
  });

  it("reads inside a caller's transaction without setting a context of its own", async () => {
    const db = fakeAuditDb();
    db.rows.push(removal({ before: { bill_id: PARENT }, after: null }));
    const emitter = new PostgresAuditEmitter(db.conn);
    const out = await db.conn.transaction(async (tx) => {
      await tx.query("SELECT set_config('app.current_tenant_id', $1, true)", [TENANT_A]);
      return emitter.childDetachmentsWithin(tx, query());
    });
    expect(out.removers).toEqual([USER_A]);
    expect(db.captured.filter(isSetConfig)).toHaveLength(1);
  });

  it("refuses a removers column that is not a text array rather than reading it as nobody", async () => {
    const tx = {
      query: (async () => ({
        rows: [{ removers: "{a}", withheld: false }],
        rowCount: 1,
      })) as PgConnection["query"],
    } as PgConnection;
    await expect(
      new PostgresAuditEmitter(fakeAuditDb().conn).childDetachmentsWithin(tx, query()),
    ).rejects.toThrow(/not a text array/);
  });
});

describe("audit-log-store — validation happens before any SQL", () => {
  it("rejects a non-UUID id with zero queries issued", async () => {
    const { conn, captured } = fakeAuditDb();
    await expect(new PostgresAuditEmitter(conn).emit(entryOf({ id: "audit_1" }))).rejects.toThrow(
      /id must be a UUID/,
    );
    expect(captured).toHaveLength(0);
  });

  it("rejects a non-UUID tenantId with zero queries issued", async () => {
    const { conn, captured } = fakeAuditDb();
    await expect(
      new PostgresAuditEmitter(conn).emit(
        entryOf({ tenantId: "tenant_a" as AuditLogEntry["tenantId"] }),
      ),
    ).rejects.toThrow(/tenantId must be a UUID/);
    expect(captured).toHaveLength(0);
  });

  it("rejects an empty operation with zero queries issued", async () => {
    const { conn, captured } = fakeAuditDb();
    await expect(new PostgresAuditEmitter(conn).emit(entryOf({ operation: "" }))).rejects.toThrow(
      /operation must be a non-empty string/,
    );
    expect(captured).toHaveLength(0);
  });

  it("rejects a blank entity with zero queries issued", async () => {
    const { conn, captured } = fakeAuditDb();
    await expect(new PostgresAuditEmitter(conn).emit(entryOf({ entity: "   " }))).rejects.toThrow(
      /entity must be a non-empty string/,
    );
    expect(captured).toHaveLength(0);
  });
});

/**
 * What the write path refuses that only the read path's own parse catches.
 *
 * `verifyAuditAnchors` treats a refused row as disproven integrity rather than unproven, and that
 * reading is only honest if nothing this emitter writes could be refused on the way back — so the
 * rows `emit` admits have to be a subset of the rows `auditEntryFromRow` admits. The four
 * hand-written clauses are not that subset on their own.
 */
describe("audit-log-store — the writer's refusals cover the reader's", () => {
  it("refuses an actor carrying an extra key, which no hand-written clause sees", async () => {
    const { conn, captured } = fakeAuditDb();
    const entry = entryOf({
      actor: ACTOR_WITH_EXTRA_KEY as unknown as AuditLogEntry["actor"],
    });
    await expect(new PostgresAuditEmitter(conn).emit(entry)).rejects.toThrow(ZodError);
    expect(captured).toHaveLength(0);
  });

  it("refuses an occurredAt with no offset", async () => {
    const { conn, captured } = fakeAuditDb();
    await expect(
      new PostgresAuditEmitter(conn).emit(entryOf({ occurredAt: "2026-08-01T09:15:30" })),
    ).rejects.toThrow(ZodError);
    expect(captured).toHaveLength(0);
  });

  it("refuses an actor whose kind is not a principal kind", async () => {
    const { conn, captured } = fakeAuditDb();
    const entry = entryOf({ actor: BAD_KIND_ACTOR as unknown as AuditLogEntry["actor"] });
    await expect(new PostgresAuditEmitter(conn).emit(entry)).rejects.toThrow(ZodError);
    expect(captured).toHaveLength(0);
  });

  it("refuses a malformed eSignature", async () => {
    const { conn, captured } = fakeAuditDb();
    const entry = entryOf({
      eSignature: {
        method: "e_signature_digital",
        challengeId: "chal_1",
        signedAt: "yesterday",
      } as AuditLogEntry["eSignature"],
    });
    await expect(new PostgresAuditEmitter(conn).emit(entry)).rejects.toThrow(ZodError);
    expect(captured).toHaveLength(0);
  });

  it("refuses an extra top-level key", async () => {
    const { conn, captured } = fakeAuditDb();
    const entry = { ...entryOf(), escalatedVia: "sudo" } as unknown as AuditLogEntry;
    await expect(new PostgresAuditEmitter(conn).emit(entry)).rejects.toThrow(ZodError);
    expect(captured).toHaveLength(0);
  });

  it("neither side nests the other: the reader admits an operation the writer refuses", async () => {
    // So the trims stay. `z.string().min(1)` admits a single space; the hand-written clause does
    // not, and it is the hand-written clause that keeps a whitespace operation out of the table.
    const { conn, captured } = fakeAuditDb();
    await expect(new PostgresAuditEmitter(conn).emit(entryOf({ operation: " " }))).rejects.toThrow(
      /operation must be a non-empty string/,
    );
    expect(captured).toHaveLength(0);
    expect(auditEntryFromRow(storedRow({ operation: " " })).operation).toBe(" ");
  });

  it("writes an entry both sides admit, and reads it back unchanged", async () => {
    const { conn, rows } = fakeAuditDb();
    const entry = entryOf({ reason: "auditor escalation" });
    await new PostgresAuditEmitter(conn).emit(entry);
    expect(auditEntryFromRow(rows[0] as Row)).toEqual(entry);
  });
});

describe("audit-log-store — listForTenant", () => {
  it("returns newest first, breaking ties on id descending", async () => {
    const { conn, rows } = fakeAuditDb();
    rows.push(
      storedRow({ id: ENTRY_1, occurred_at: "2026-08-01T09:00:00.000Z" }),
      storedRow({ id: ENTRY_3, occurred_at: "2026-08-01T11:00:00.000Z" }),
      storedRow({ id: ENTRY_2, occurred_at: "2026-08-01T11:00:00.000Z" }),
    );
    const listed = await new PostgresAuditEmitter(conn).listForTenant(TENANT_A);
    expect(listed.map((e) => e.id)).toEqual([ENTRY_3, ENTRY_2, ENTRY_1]);
  });

  it("runs in the tenant context, orders newest-first and defaults the limit to 50", async () => {
    const { conn, captured } = fakeAuditDb();
    await new PostgresAuditEmitter(conn).listForTenant(TENANT_A);
    expect(captured[0]?.params).toEqual([TENANT_A]);
    const select = statements(captured)[0];
    expect(select?.inTx).toBe(true);
    expect(select?.sql).toContain("WHERE tenant_id = $1");
    expect(select?.sql).toContain("ORDER BY occurred_at DESC, id DESC");
    expect(select?.sql).toContain("LIMIT $2");
    expect(select?.params[1]).toBe(50);
  });

  it("clamps an oversized limit down to 500 and a tiny one up to 1", async () => {
    const { conn, captured } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    await store.listForTenant(TENANT_A, { limit: 100000 });
    await store.listForTenant(TENANT_A, { limit: 0 });
    const [first, second] = statements(captured);
    expect(first?.params[1]).toBe(500);
    expect(second?.params[1]).toBe(1);
  });

  it("binds an operation filter as $2", async () => {
    const { conn, captured, rows } = fakeAuditDb();
    rows.push(storedRow({ id: ENTRY_1 }), storedRow({ id: ENTRY_2, operation: "digest.assemble" }));
    const listed = await new PostgresAuditEmitter(conn).listForTenant(TENANT_A, {
      operation: OPERATION,
    });
    const select = statements(captured)[0];
    expect(select?.sql).toContain("operation = $2");
    expect(select?.params[1]).toBe(OPERATION);
    expect(listed.map((e) => e.id)).toEqual([ENTRY_1]);
  });

  it("binds an entity filter as $2", async () => {
    const { conn, captured, rows } = fakeAuditDb();
    rows.push(storedRow({ id: ENTRY_1 }), storedRow({ id: ENTRY_2, entity: "Patient" }));
    const listed = await new PostgresAuditEmitter(conn).listForTenant(TENANT_A, {
      entity: "Patient",
    });
    const select = statements(captured)[0];
    expect(select?.sql).toContain("entity = $2");
    expect(listed.map((e) => e.id)).toEqual([ENTRY_2]);
  });

  it("binds a since filter as a parameter, not an inlined timestamp", async () => {
    const { conn, captured, rows } = fakeAuditDb();
    rows.push(
      storedRow({ id: ENTRY_1, occurred_at: "2026-07-01T00:00:00.000Z" }),
      storedRow({ id: ENTRY_2, occurred_at: "2026-08-20T00:00:00.000Z" }),
    );
    const since = new Date("2026-08-01T00:00:00.000Z");
    const listed = await new PostgresAuditEmitter(conn).listForTenant(TENANT_A, { since });
    const select = statements(captured)[0];
    expect(select?.sql).toContain("occurred_at >= $2");
    expect(select?.params[1]).toBe(since);
    expect(listed.map((e) => e.id)).toEqual([ENTRY_2]);
  });

  it("numbers every filter parameter in combination, with the limit last", async () => {
    const { conn, captured, rows } = fakeAuditDb();
    rows.push(
      storedRow({ id: ENTRY_1, occurred_at: "2026-08-10T00:00:00.000Z" }),
      storedRow({
        id: ENTRY_2,
        occurred_at: "2026-08-10T00:00:00.000Z",
        entity: "Patient",
      }),
      storedRow({ id: ENTRY_3, occurred_at: "2026-06-01T00:00:00.000Z" }),
    );
    const since = new Date("2026-08-01T00:00:00.000Z");
    const listed = await new PostgresAuditEmitter(conn).listForTenant(TENANT_A, {
      operation: OPERATION,
      entity: ENTITY,
      since,
      limit: 10,
    });
    const select = statements(captured)[0];
    expect(select?.sql).toContain(
      "WHERE tenant_id = $1 AND operation = $2 AND entity = $3 AND occurred_at >= $4",
    );
    expect(select?.sql).toContain("LIMIT $5");
    expect(select?.params).toEqual([TENANT_A, OPERATION, ENTITY, since, 10]);
    expect(listed.map((e) => e.id)).toEqual([ENTRY_1]);
  });

  it("answers only the entries it can represent, and reports no refusal to its caller", async () => {
    // This asserted "drops a row it cannot map instead of failing the whole read" and read the
    // dropping as the virtue. Dropping is still what `listForTenant` does — its consumer is a
    // reader, not a verifier — but it is half the answer, and the asymmetry with
    // `listAnchoredForScope` is pinned below rather than left as a property of one method's title.
    const { conn, rows } = fakeAuditDb();
    rows.push(
      storedRow({ id: ENTRY_1, occurred_at: "2026-08-01T09:00:00.000Z" }),
      storedRow({
        id: ENTRY_2,
        occurred_at: "2026-08-01T10:00:00.000Z",
        actor: null,
      }),
      storedRow({
        id: ENTRY_3,
        occurred_at: "2026-08-01T11:00:00.000Z",
        operation: "",
      }),
    );
    const listed = await new PostgresAuditEmitter(conn).listForTenant(TENANT_A);
    expect(listed.map((e) => e.id)).toEqual([ENTRY_1]);
    expect(Array.isArray(listed)).toBe(true);
  });

  it("maps a jsonb column whether the driver returns an object or raw text", async () => {
    const { conn, rows } = fakeAuditDb();
    rows.push(
      storedRow({ id: ENTRY_1, occurred_at: "2026-08-01T09:00:00.000Z" }),
      storedRow({
        id: ENTRY_2,
        occurred_at: "2026-08-01T10:00:00.000Z",
        actor: JSON.stringify({
          kind: "system",
          userId: null,
          sessionId: null,
          ip: null,
          userAgent: null,
        }),
        after: JSON.stringify({ scope: "tenant_wide" }),
      }),
    );
    const listed = await new PostgresAuditEmitter(conn).listForTenant(TENANT_A);
    expect(listed[0]?.actor.kind).toBe("system");
    expect(listed[0]?.after).toEqual({ scope: "tenant_wide" });
    expect(listed[1]?.actor.kind).toBe("user");
  });

  it("round-trips an emitted entry back through the list path", async () => {
    const { conn } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    const emitted = entryOf({ reason: "auditor escalation" });
    await store.emit(emitted);
    const listed = await store.listForTenant(TENANT_A);
    expect(listed).toEqual([emitted]);
  });

  it("never returns another tenant's records", async () => {
    const { conn, rows } = fakeAuditDb();
    rows.push(storedRow({ id: ENTRY_1 }), storedRow({ id: ENTRY_2, tenant_id: TENANT_B }));
    const store = new PostgresAuditEmitter(conn);
    expect((await store.listForTenant(TENANT_A)).map((e) => e.id)).toEqual([ENTRY_1]);
    expect((await store.listForTenant(TENANT_B)).map((e) => e.id)).toEqual([ENTRY_2]);
  });
});

/**
 * What `listAnchoredForScope` does with a row `AuditLogEntrySchema` refuses.
 *
 * Its consumer is `verifyAuditAnchors`, the only detector there is for an edited audit row — so the
 * refusal is part of the answer, not a note on the side. The three rows are ordered so the refused
 * one is in the middle of the returned page, which is where a drop is least visible.
 */
describe("audit-log-store — a row the contract refuses", () => {
  /** Newest first, so the returned order is ENTRY_3, (refused), ENTRY_1. */
  function threeRowsWithMiddleRefused(middle: Row): Row[] {
    return [
      storedRow({ id: ENTRY_3, occurred_at: "2026-08-01T11:00:00.000Z" }),
      storedRow({ id: ENTRY_2, occurred_at: "2026-08-01T10:00:00.000Z", ...middle }),
      storedRow({ id: ENTRY_1, occurred_at: "2026-08-01T09:00:00.000Z" }),
    ];
  }

  it("costs only itself: the other rows come back in order and the refusal is reported", async () => {
    const { conn, rows } = fakeAuditDb();
    rows.push(...threeRowsWithMiddleRefused({ operation: "" }));
    const read = await new PostgresAuditEmitter(conn).listAnchoredForScope(TENANT_A);
    expect(read.rows.map((a) => a.entry.id)).toEqual([ENTRY_3, ENTRY_1]);
    expect(read.unreadable).toHaveLength(1);
    expect(read.unreadable[0]?.identity).toBe(ENTRY_2);
  });

  it("reports a malformed actor the same way — the schema is .strict()", async () => {
    const { conn, rows } = fakeAuditDb();
    rows.push(...threeRowsWithMiddleRefused({ actor: { ...ACTOR_WITH_EXTRA_KEY } }));
    const read = await new PostgresAuditEmitter(conn).listAnchoredForScope(TENANT_A);
    expect(read.rows.map((a) => a.entry.id)).toEqual([ENTRY_3, ENTRY_1]);
    expect(read.unreadable[0]?.identity).toBe(ENTRY_2);
  });

  it("reports one refusal per refused row, not one per page", async () => {
    const { conn, rows } = fakeAuditDb();
    rows.push(
      storedRow({ id: ENTRY_3, occurred_at: "2026-08-01T11:00:00.000Z", operation: "" }),
      storedRow({ id: ENTRY_2, occurred_at: "2026-08-01T10:00:00.000Z", actor: null }),
      storedRow({ id: ENTRY_1, occurred_at: "2026-08-01T09:00:00.000Z" }),
    );
    const read = await new PostgresAuditEmitter(conn).listAnchoredForScope(TENANT_A);
    expect(read.rows.map((a) => a.entry.id)).toEqual([ENTRY_1]);
    expect(read.unreadable.map((u) => u.identity)).toEqual([ENTRY_3, ENTRY_2]);
  });

  it("identifies the refusal by the refused row's own id, read off the raw row", async () => {
    const { conn, rows } = fakeAuditDb();
    // The id is well-formed and every *other* column is sound, so nothing but `identity` could
    // name this row — and the id is read straight off the row rather than off the mapped entry,
    // which does not exist.
    rows.push(...threeRowsWithMiddleRefused({ entity: "" }));
    const read = await new PostgresAuditEmitter(conn).listAnchoredForScope(TENANT_A);
    expect(read.unreadable).toEqual([{ identity: ENTRY_2, detail: "entity: too_small" }]);
  });

  it("answers a null identity when the id column is what does not read", async () => {
    const { conn, rows } = fakeAuditDb();
    rows.push(...threeRowsWithMiddleRefused({ id: null }));
    const read = await new PostgresAuditEmitter(conn).listAnchoredForScope(TENANT_A);
    expect(read.rows.map((a) => a.entry.id)).toEqual([ENTRY_3, ENTRY_1]);
    expect(read.unreadable).toHaveLength(1);
    expect(read.unreadable[0]?.identity).toBeNull();
  });

  it("details the column and the issue code, withholding the component below it", async () => {
    // `actor.<withheld>` and not `actor.kind`, and the cost is deliberate: `kind` is a *declared*
    // key of a `.strict()` schema and so safe to print, while a `z.record` component IS the stored
    // key — and the two are byte-identical in `issue.path`, with no marker on the issue and no
    // reference to the schema on the error. So the precise rule is not expressible without passing
    // the schema, and `renderIssuePath` pays precision on declared nested keys to close the
    // disclosure on record keys. The literal is written out rather than read from
    // `WITHHELD_PATH_COMPONENT`, so that changing the constant fails here.
    const { conn, rows } = fakeAuditDb();
    rows.push(...threeRowsWithMiddleRefused({ actor: { ...BAD_KIND_ACTOR } }));
    const read = await new PostgresAuditEmitter(conn).listAnchoredForScope(TENANT_A);
    expect(read.unreadable[0]?.detail).toBe("actor.<withheld>: invalid_enum_value");
  });

  it("details no value from the row, though the raw error carries one", async () => {
    // Both ends of the disclosure property: zod's own `invalid_enum_value` message quotes the
    // stored value, so the formatter has it in hand and drops it deliberately.
    let raised: unknown = null;
    try {
      auditEntryFromRow(storedRow({ actor: { ...BAD_KIND_ACTOR } }));
    } catch (err) {
      raised = err;
    }
    expect(raised).toBeInstanceOf(ZodError);
    expect((raised as ZodError).message).toContain(BAD_ACTOR_KIND);

    const { conn, rows } = fakeAuditDb();
    rows.push(...threeRowsWithMiddleRefused({ actor: { ...BAD_KIND_ACTOR } }));
    const read = await new PostgresAuditEmitter(conn).listAnchoredForScope(TENANT_A);
    const detail = read.unreadable[0]?.detail ?? "";
    expect(detail).not.toContain(BAD_ACTOR_KIND);
    expect(detail).toContain("actor.");
  });

  it("details no key name either, where zod's own message quotes the extra key", async () => {
    // The other issue code whose message carries row content: `unrecognized_keys` names the key,
    // and a JSONB key is as much a stored value as what it holds.
    const extra = { ...ACTOR_WITH_EXTRA_KEY };
    let raised: unknown = null;
    try {
      auditEntryFromRow(storedRow({ actor: extra }));
    } catch (err) {
      raised = err;
    }
    expect(raised).toBeInstanceOf(ZodError);
    expect((raised as ZodError).message).toContain(EXTRA_ACTOR_KEY);

    const { conn, rows } = fakeAuditDb();
    rows.push(...threeRowsWithMiddleRefused({ actor: extra }));
    const read = await new PostgresAuditEmitter(conn).listAnchoredForScope(TENANT_A);
    expect(read.unreadable[0]?.detail).toBe("actor: unrecognized_keys");
  });

  it("reports nothing when every row reads", async () => {
    const { conn, rows } = fakeAuditDb();
    rows.push(...threeRowsWithMiddleRefused({}));
    const read = await new PostgresAuditEmitter(conn).listAnchoredForScope(TENANT_A);
    expect(read.rows).toHaveLength(3);
    expect(read.unreadable).toEqual([]);
  });

  it("listForTenant answers a bare array and withholds the refusal its sibling reports", async () => {
    // The asymmetry is deliberate and this is the only place it is written down: one read, two
    // consumers. A reader gets the entries it can be shown; a verifier gets the finding too.
    const { conn, rows } = fakeAuditDb();
    rows.push(...threeRowsWithMiddleRefused({ operation: "" }));
    const store = new PostgresAuditEmitter(conn);

    const listed = await store.listForTenant(TENANT_A);
    expect(Array.isArray(listed)).toBe(true);
    expect(listed.map((e) => e.id)).toEqual([ENTRY_3, ENTRY_1]);
    expect(listed).toHaveLength(rows.length - 1);

    const read = await store.listAnchoredForScope(TENANT_A);
    expect(read.rows.map((a) => a.entry.id)).toEqual(listed.map((e) => e.id));
    expect(read.unreadable).toHaveLength(1);
  });

  it("reports a refused platform row too, so a platform chain is verifiable", async () => {
    const { conn, rows } = fakeAuditDb();
    rows.push(
      storedRow({ id: ENTRY_1, tenant_id: null }),
      storedRow({ id: ENTRY_2, tenant_id: null, operation: "" }),
    );
    const read = await new PostgresAuditEmitter(conn).listAnchoredForScope(null);
    expect(read.rows.map((a) => a.entry.id)).toEqual([ENTRY_1]);
    expect(read.unreadable[0]?.identity).toBe(ENTRY_2);
  });
});

describe("audit-log-store — countSince", () => {
  it("counts the tenant's rows since a bound timestamp", async () => {
    const { conn, captured, rows } = fakeAuditDb();
    rows.push(
      storedRow({ id: ENTRY_1, occurred_at: "2026-08-10T00:00:00.000Z" }),
      storedRow({ id: ENTRY_2, occurred_at: "2026-08-11T00:00:00.000Z" }),
      storedRow({ id: ENTRY_3, occurred_at: "2026-06-01T00:00:00.000Z" }),
    );
    const since = new Date("2026-08-01T00:00:00.000Z");
    const count = await new PostgresAuditEmitter(conn).countSince(TENANT_A, since);
    expect(count).toBe(2);
    const select = statements(captured)[0];
    expect(select?.sql).toContain("SELECT count(*) AS audit_rows");
    expect(select?.sql).toContain("WHERE tenant_id = $1 AND occurred_at >= $2");
    expect(select?.params).toEqual([TENANT_A, since]);
  });

  it("narrows the count to one operation bound as $3", async () => {
    const { conn, captured, rows } = fakeAuditDb();
    rows.push(
      storedRow({ id: ENTRY_1, occurred_at: "2026-08-10T00:00:00.000Z" }),
      storedRow({
        id: ENTRY_2,
        occurred_at: "2026-08-11T00:00:00.000Z",
        operation: "digest.assemble",
      }),
    );
    const since = new Date("2026-08-01T00:00:00.000Z");
    const count = await new PostgresAuditEmitter(conn).countSince(TENANT_A, since, OPERATION);
    expect(count).toBe(1);
    const select = statements(captured)[0];
    expect(select?.sql).toContain("AND operation = $3");
    expect(select?.params).toEqual([TENANT_A, since, OPERATION]);
  });

  it("counts only the caller's tenant and runs in the RLS context", async () => {
    const { conn, captured, rows } = fakeAuditDb();
    rows.push(
      storedRow({ id: ENTRY_1, occurred_at: "2026-08-10T00:00:00.000Z" }),
      storedRow({
        id: ENTRY_2,
        occurred_at: "2026-08-10T00:00:00.000Z",
        tenant_id: TENANT_B,
      }),
    );
    const since = new Date("2026-08-01T00:00:00.000Z");
    expect(await new PostgresAuditEmitter(conn).countSince(TENANT_A, since)).toBe(1);
    expect(captured[0]?.sql).toContain("set_config");
    expect(captured[0]?.params).toEqual([TENANT_A]);
  });

  it("returns 0 when nothing has been recorded", async () => {
    const { conn } = fakeAuditDb();
    const count = await new PostgresAuditEmitter(conn).countSince(
      TENANT_A,
      new Date("2026-08-01T00:00:00.000Z"),
    );
    expect(count).toBe(0);
  });
});

describe("audit-log-store — the schema name is the only interpolated identifier", () => {
  it("never places a tenant id, actor, operation value or timestamp in SQL text", async () => {
    const { conn, captured } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    const since = new Date("2026-08-01T00:00:00.000Z");
    await store.emit(entryOf());
    await store.listForTenant(TENANT_A, {
      operation: OPERATION,
      entity: ENTITY,
      since,
    });
    await store.countSince(TENANT_A, since, OPERATION);
    expect(captured.length).toBeGreaterThan(3);
    for (const { sql } of captured) {
      expect(sql).not.toContain(TENANT_A);
      expect(sql).not.toContain(USER_A);
      expect(sql).not.toContain(OPERATION);
      expect(sql).not.toContain(ENTITY);
      expect(sql).not.toContain(OCCURRED_AT);
      expect(sql).not.toContain(since.toISOString());
    }
  });
});

describe("audit-log-store — pure builders", () => {
  it("auditActor defaults the kind to user and every unset field to null", () => {
    expect(auditActor({})).toEqual({
      kind: "user",
      userId: null,
      sessionId: null,
      ip: null,
      userAgent: null,
    });
  });

  it("auditActor passes every supplied field through", () => {
    expect(
      auditActor({
        kind: "ai_architect",
        userId: USER_A,
        sessionId: "sess_1",
        ip: "203.0.113.7",
        userAgent: "curl/8",
      }),
    ).toEqual({
      kind: "ai_architect",
      userId: USER_A,
      sessionId: "sess_1",
      ip: "203.0.113.7",
      userAgent: "curl/8",
    });
  });

  it("auditEntry fills before and diff with null and defaults entityId/after to null", () => {
    const entry = auditEntry({
      id: ENTRY_1,
      tenantId: TENANT_A,
      occurredAt: OCCURRED_AT,
      actor: auditActor({}),
      operation: OPERATION,
      entity: ENTITY,
    });
    expect(entry.before).toBeNull();
    expect(entry.diff).toBeNull();
    expect(entry.entityId).toBeNull();
    expect(entry.after).toBeNull();
  });

  it("auditEntry omits the reason key entirely when none is given", () => {
    const entry = auditEntry({
      id: ENTRY_1,
      tenantId: TENANT_A,
      occurredAt: OCCURRED_AT,
      actor: auditActor({}),
      operation: OPERATION,
      entity: ENTITY,
    });
    expect(Object.hasOwn(entry, "reason")).toBe(false);
    expect(Object.keys(entry)).not.toContain("reason");
    const withReason = auditEntry({
      id: ENTRY_1,
      tenantId: TENANT_A,
      occurredAt: OCCURRED_AT,
      actor: auditActor({}),
      operation: OPERATION,
      entity: ENTITY,
      reason: "auditor escalation",
    });
    expect(withReason.reason).toBe("auditor escalation");
  });

  it("a built entry is emittable and maps back from its own row", async () => {
    const { conn, rows } = fakeAuditDb();
    const entry = auditEntry({
      id: ENTRY_2,
      tenantId: TENANT_A,
      occurredAt: OCCURRED_AT,
      actor: auditActor({ kind: "system" }),
      operation: OPERATION,
      entity: ENTITY,
      after: { scope: "tenant_wide" },
    });
    await new PostgresAuditEmitter(conn).emit(entry);
    const row = rows[0];
    expect(row).toBeDefined();
    expect(auditEntryFromRow(row as Record<string, unknown>)).toEqual(entry);
  });
});

describe("audit-log-store — forensic chain anchoring", () => {
  /** A chain stub that records what it was asked to append and hands back coordinates. */
  function fakeChain(seq = 0) {
    const appends: { tx: PgConnection; payload: string; tenantId: string | null }[] = [];
    return {
      appends,
      chain: {
        appendWithin: async (
          tx: PgConnection,
          input: ChainAppendInput,
        ): Promise<ChainedLogEntry> => {
          appends.push({
            tx,
            payload:
              typeof input.payload === "string"
                ? input.payload
                : new TextDecoder().decode(input.payload),
            tenantId: input.tenantId,
          });
          return {
            sequenceNumber: seq,
            kind: "audit_event",
            recordedAt: "2026-06-01T00:00:00.000Z",
            actorReference: "system:test",
            payloadSha256: "a".repeat(64),
            payloadSizeBytes: input.payload.length,
            priorEntryHash: "b".repeat(64),
            entryHash: `hash-${seq.toString()}`,
            signingKeyFingerprint: "c".repeat(64),
            signature: "sig",
          };
        },
      },
    };
  }

  it("writes the row unanchored when no chain is configured", async () => {
    const { conn, captured } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    expect(store.anchors()).toBe(false);
    await store.emit(entryOf());
    const insert = statements(captured)[0];
    expect(insert?.params[13]).toBeNull();
    expect(insert?.params[14]).toBeNull();
  });

  it("anchors the row's canonical payload and stores the coordinates", async () => {
    const { conn, captured } = fakeAuditDb();
    const { chain, appends } = fakeChain(4);
    const store = new PostgresAuditEmitter(conn, { chain });
    expect(store.anchors()).toBe(true);
    const entry = entryOf();
    await store.emit(entry);

    expect(appends).toHaveLength(1);
    expect(appends[0]?.tenantId).toBe(TENANT_A);
    expect(appends[0]?.payload).toBe(canonicalAuditEntryPayload(entry));

    const insert = statements(captured)[0];
    expect(insert?.params[13]).toBe(4);
    expect(insert?.params[14]).toBe("hash-4");
  });

  it("anchors inside the SAME transaction as the insert, so the two share a fate", async () => {
    const { conn, captured } = fakeAuditDb();
    const { chain, appends } = fakeChain();
    await new PostgresAuditEmitter(conn, { chain }).emit(entryOf());
    // Every captured statement in this emit ran in a transaction, and the chain append was
    // handed that same transaction object rather than the bare connection.
    expect(captured.every((c) => c.inTx)).toBe(true);
    expect(appends[0]?.tx).not.toBe(conn);
  });

  it("appends the anchor BEFORE the insert, so no UPDATE is ever needed", async () => {
    const { conn, captured } = fakeAuditDb();
    const order: string[] = [];
    const chain = {
      appendWithin: async () => {
        order.push("anchor");
        return { sequenceNumber: 0, entryHash: "h" } as never;
      },
    };
    await new PostgresAuditEmitter(conn, { chain }).emit(entryOf());
    for (const c of statements(captured)) order.push(c.sql.trimStart().slice(0, 6).toUpperCase());
    expect(order).toEqual(["anchor", "INSERT"]);
  });

  it("refuses the whole write when the anchor cannot be appended", async () => {
    // Fail-closed: an unanchorable audit record is not written at all, so ADR-0279's caller
    // returns 503 rather than keeping a record nothing can vouch for.
    const { conn, rows } = fakeAuditDb();
    const chain = {
      appendWithin: async () => {
        throw new Error("chain unavailable");
      },
    };
    await expect(new PostgresAuditEmitter(conn, { chain }).emit(entryOf())).rejects.toThrow(
      /chain unavailable/,
    );
    expect(rows).toHaveLength(0);
  });

  it("anchors under the entry's own tenant", async () => {
    const { conn } = fakeAuditDb();
    const { chain, appends } = fakeChain();
    await new PostgresAuditEmitter(conn, { chain }).emit(entryOf({ tenantId: TENANT_B }));
    expect(appends[0]?.tenantId).toBe(TENANT_B);
  });

  it("reads the anchor back with the row", async () => {
    const { conn, rows } = fakeAuditDb();
    const { chain } = fakeChain(9);
    const store = new PostgresAuditEmitter(conn, { chain });
    await store.emit(entryOf());
    // The fake stores what was bound; give the read path the anchor columns it will select.
    rows[0]!["chain_sequence_number"] = 9;
    rows[0]!["chain_entry_hash"] = "hash-9";
    const anchored = await store.listAnchoredForTenant(TENANT_A);
    expect(anchored.rows[0]?.anchor).toEqual({ sequenceNumber: 9, entryHash: "hash-9" });
  });

  it("reports a row with no anchor columns as unanchored", async () => {
    const { conn } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    await store.emit(entryOf());
    const anchored = await store.listAnchoredForTenant(TENANT_A);
    expect(anchored.rows[0]?.anchor).toBeNull();
  });

  it("treats half an anchor as no anchor", async () => {
    const { conn, rows } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    await store.emit(entryOf());
    rows[0]!["chain_sequence_number"] = 3;
    rows[0]!["chain_entry_hash"] = null;
    expect((await store.listAnchoredForTenant(TENANT_A)).rows[0]?.anchor).toBeNull();
  });

  it("listForTenant still returns plain entries", async () => {
    const { conn } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    await store.emit(entryOf());
    const entries = await store.listForTenant(TENANT_A);
    expect(entries[0]?.id).toBe(ENTRY_1);
    expect(entries[0]).not.toHaveProperty("anchor");
  });
});

/**
 * Platform scope (ADR-0331): `tenant_id IS NULL` means "about the deployment".
 *
 * Three escalation paths produce these rows and none of them can honestly name a tenant. The
 * assertions below are about the two things that make such a row safe: it is written under the
 * `INSERT`-only write elevation and never under a tenant's context, and it is invisible to a
 * tenant-scoped read.
 */
describe("audit-log-store — platform scope", () => {
  const platformEntry = (): AuditLogEntry =>
    auditEntry({
      id: ENTRY_1,
      tenantId: null,
      occurredAt: OCCURRED_AT,
      actor: auditActor({ kind: "system", userId: null }),
      operation: "platform.page_undelivered",
      entity: "incident",
      entityId: "INC-2026-0007",
      after: { incidentId: "INC-2026-0007", delivered: 0 },
    });

  function platformChain(seq = 0): {
    readonly appends: { tenantId: string | null }[];
    readonly chain: {
      appendWithin: (tx: PgConnection, i: ChainAppendInput) => Promise<ChainedLogEntry>;
    };
  } {
    const appends: { tenantId: string | null }[] = [];
    return {
      appends,
      chain: {
        appendWithin: async (
          _tx: PgConnection,
          input: ChainAppendInput,
        ): Promise<ChainedLogEntry> => {
          appends.push({ tenantId: input.tenantId });
          return {
            sequenceNumber: seq,
            kind: "audit_event",
            recordedAt: OCCURRED_AT,
            actorReference: "system",
            payloadSha256: "a".repeat(64),
            payloadSizeBytes: input.payload.length,
            priorEntryHash: "b".repeat(64),
            entryHash: `hash-${seq.toString()}`,
          } as ChainedLogEntry;
        },
      },
    };
  }

  it("binds a null tenant_id rather than refusing the entry", async () => {
    const { conn, rows } = fakeAuditDb();
    await new PostgresAuditEmitter(conn).emit(platformEntry());
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["tenant_id"]).toBeNull();
  });

  it("sets the write elevation and never a tenant context", async () => {
    const { conn, captured } = fakeAuditDb();
    await new PostgresAuditEmitter(conn).emit(platformEntry());
    const configs = captured.filter((c) => c.sql.includes("set_config"));
    expect(configs).toHaveLength(1);
    expect(configs[0]?.sql).toContain("app.platform_audit_write");
    expect(captured.some((c) => c.sql.includes("app.current_tenant_id"))).toBe(false);
  });

  it("does not set the cross-tenant READ elevation on the write path", async () => {
    // A read grant that also authorised a write is the forgery ADR-0313 split its policies to
    // prevent; the emitter must not hand itself that grant on the way to an INSERT.
    const { conn, captured } = fakeAuditDb();
    await new PostgresAuditEmitter(conn).emit(platformEntry());
    expect(captured.some((c) => c.sql.includes("set_config('app.platform_audit',"))).toBe(false);
  });

  it("anchors into the platform chain, not a tenant's", async () => {
    const { conn } = fakeAuditDb();
    const { chain, appends } = platformChain(7);
    await new PostgresAuditEmitter(conn, { chain }).emit(platformEntry());
    expect(appends).toHaveLength(1);
    expect(appends[0]?.tenantId).toBeNull();
  });

  it("binds the platform anchor's coordinates into the same INSERT", async () => {
    const { conn, captured } = fakeAuditDb();
    const { chain } = platformChain(7);
    await new PostgresAuditEmitter(conn, { chain }).emit(platformEntry());
    const insert = statements(captured).find((c) => c.sql.startsWith("INSERT INTO"));
    expect(insert?.params[0]).toBeNull();
    expect(insert?.params[13]).toBe(7);
    expect(insert?.params[14]).toBe("hash-7");
  });

  it("refuses the INSERT when the write elevation was never set", async () => {
    // Fidelity check on the fake, and on the claim: the row is reachable only through the
    // `INSERT`-scoped policy, so an emitter that skipped the elevation would be refused by RLS
    // rather than quietly writing an unprotected row.
    const { conn } = fakeAuditDb();
    await expect(
      conn.transaction(async (tx) =>
        tx.query("INSERT INTO meta.audit_log (tenant_id) VALUES ($1)", [null]),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("is invisible to a tenant-scoped read", async () => {
    const { conn, rows } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    await store.emit(platformEntry());
    await store.emit(entryOf({ id: ENTRY_2 }));
    expect(rows).toHaveLength(2);
    const tenantView = await store.listAnchoredForTenant(TENANT_A);
    expect(tenantView.rows.map((a) => a.entry.id)).toEqual([ENTRY_2]);
  });

  it("reads back under the platform scope with an IS NULL predicate and no bound tenant", async () => {
    const { conn, captured } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    await store.emit(platformEntry());
    const read = await store.listAnchoredForScope(null);
    expect(read.rows.map((a) => a.entry.id)).toEqual([ENTRY_1]);
    const select = captured.find((c) => c.sql.startsWith("SELECT id,"));
    expect(select?.sql).toContain("tenant_id IS NULL");
    expect(select?.sql).not.toContain("tenant_id = $1");
    // Only the LIMIT is bound, so every later `$n` shifted by one and the store renumbered.
    expect(select?.params).toEqual([50]);
  });

  it("renumbers the filter parameters for a platform read", async () => {
    const { conn, captured } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    await store.emit(platformEntry());
    const read = await store.listAnchoredForScope(null, {
      operation: "platform.page_undelivered",
      entity: "incident",
    });
    expect(read.rows).toHaveLength(1);
    const select = captured.find((c) => c.sql.startsWith("SELECT id,"));
    expect(select?.sql).toContain("operation = $1");
    expect(select?.sql).toContain("entity = $2");
  });

  it("filters a platform read by operation like a tenant read", async () => {
    const { conn } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    await store.emit(platformEntry());
    const read = await store.listAnchoredForScope(null, { operation: "something.else" });
    expect(read.rows).toEqual([]);
    // The filter excluded the row; nothing about it was unrepresentable.
    expect(read.unreadable).toEqual([]);
  });

  it("counts platform rows under the platform scope", async () => {
    const { conn } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    await store.emit(platformEntry());
    await store.emit(entryOf({ id: ENTRY_2 }));
    const since = new Date("2026-01-01T00:00:00.000Z");
    expect(await store.countSince(null, since)).toBe(1);
    expect(await store.countSince(TENANT_A, since)).toBe(1);
  });

  it("counts a platform operation without a bound tenant parameter", async () => {
    const { conn, captured } = fakeAuditDb();
    const store = new PostgresAuditEmitter(conn);
    await store.emit(platformEntry());
    expect(await store.countSince(null, new Date(0), "platform.page_undelivered")).toBe(1);
    const count = captured.find((c) => c.sql.startsWith("SELECT count(*)"));
    expect(count?.sql).toContain("occurred_at >= $1");
    expect(count?.sql).toContain("operation = $2");
  });

  it("reads a stored platform row back as a null tenantId", () => {
    expect(auditEntryFromRow(storedRow({ tenant_id: null })).tenantId).toBeNull();
  });

  it("does not read a stored null tenant as the string 'null'", () => {
    // `String(null)` is `"null"`, which the schema rejects as a malformed UUID — so without the
    // null guard every platform row would be refused by the re-parse-on-read path.
    expect(() => auditEntryFromRow(storedRow({ tenant_id: null }))).not.toThrow();
  });

  it("still rejects a non-UUID, non-null tenantId before any SQL", async () => {
    const { conn, captured } = fakeAuditDb();
    await expect(
      new PostgresAuditEmitter(conn).emit(
        entryOf({ tenantId: "tenant_a" as AuditLogEntry["tenantId"] }),
      ),
    ).rejects.toThrow(/tenantId must be a UUID or null/);
    expect(captured).toHaveLength(0);
  });

  it("commits to a payload naming the platform scope", async () => {
    const { conn } = fakeAuditDb();
    const entry = platformEntry();
    await new PostgresAuditEmitter(conn).emit(entry);
    expect(canonicalAuditEntryPayload(entry)).toContain('"tenantId":null');
  });
});
