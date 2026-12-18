import type { PgConnection } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import { PostgresTrackTraceStore } from "./track-trace-store.js";

const T = "11111111-1111-4111-8111-111111111111";

/** Records every statement and runs a transaction's callback on itself, so its body is observable. */
function recorder(answer: (sql: string) => { rows: Record<string, unknown>[]; rowCount?: number } = () => ({ rows: [] })) {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const conn: PgConnection = {
    query: (async (sql: string, params: readonly unknown[] = []) => {
      assertBindArity(sql, params);
      calls.push({ sql, params });
      const r = answer(sql);
      return { rows: r.rows, rowCount: r.rowCount ?? r.rows.length };
    }) as PgConnection["query"],
    transaction: (async <R,>(fn: (tx: PgConnection) => Promise<R>) => fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async () => {
      throw new Error("unused");
    }) as PgConnection["withAdvisoryLock"],
    close: async () => undefined,
  };
  return { conn, calls };
}

const store = (conn: PgConnection) => new PostgresTrackTraceStore(conn, { onUnreadable: () => undefined });

describe("PostgresTrackTraceStore", () => {
  it("sets the row's tenant context before every statement, the cross-tenant enumeration aside", async () => {
    const { conn, calls } = recorder();
    await store(conn).connections(T);
    expect(calls[0]!.sql).toContain("set_config");
    expect(calls[1]!.sql).toContain("FROM meta.track_trace_connections WHERE tenant_id = $1");
    const before = calls.length;
    await store(conn).tenantIds();
    expect(calls.slice(before).map((c) => c.sql)).toEqual(["SELECT id FROM meta.tenants ORDER BY id"]);
  });

  it("claims due rows with a fresh token and SKIP LOCKED, and records an outcome only under that token", async () => {
    const { conn, calls } = recorder();
    await store(conn).claimDue(T, 25, 120_000);
    const claim = calls.find((c) => c.sql.includes("claim_token = $2"))!;
    expect(claim.sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(claim.sql).toContain("status = 'pending' AND next_attempt_at <= now()");
    expect(claim.sql).toContain("claimed_until IS NULL OR claimed_until < now()");
    expect(claim.params[1]).toMatch(/^[0-9a-f]{32}$/);
    await store(conn).recordOutcome(T, "tte_x", "a".repeat(32), { status: "pending", attempts: 1, nextAttemptInMs: 60_000, authorityReference: null, messages: [] });
    const rec = calls.at(-1)!;
    expect(rec.sql).toContain("AND claim_token = $3");
    expect(rec.sql).toContain("claim_token = NULL, claimed_until = NULL");
  });

  it("queues in the caller's transaction, absorbing a duplicate by its dedupe key", async () => {
    const { conn, calls } = recorder(() => ({ rows: [], rowCount: 0 }));
    const n = await store(conn).enqueue(
      T,
      [
        {
          tenantId: T,
          eventId: `tte_${"a".repeat(32)}`,
          authority: "eda",
          eventKind: "dispatch",
          dedupeKey: "dispatch:Shipment:s1",
          sourceEntity: "Shipment",
          sourceId: "s1",
          occurredAt: "2026-12-17T00:00:00.000Z",
          packCount: 1,
          payload: "<x/>",
          contentType: "application/xml",
          status: "pending",
          messages: [],
        },
      ],
      conn,
    );
    expect(n).toBe(0);
    expect(calls[0]!.sql).toContain("set_config");
    expect(calls[1]!.sql).toContain("ON CONFLICT (tenant_id, authority, dedupe_key) DO NOTHING");
  });

  it("requeues only a rejected or dead event", async () => {
    const { conn, calls } = recorder();
    expect(await store(conn).requeue(T, "tte_x")).toBeNull();
    expect(calls.at(-1)!.sql).toContain("status IN ('rejected', 'dead')");
  });

  it("refuses a schema that is not an identifier", () => {
    const { conn } = recorder();
    expect(() => new PostgresTrackTraceStore(conn, { schema: "meta; drop", onUnreadable: () => undefined })).toThrow(/invalid schema/);
  });
});
