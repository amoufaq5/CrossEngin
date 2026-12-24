import type { PgConnection } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import { TRACK_TRACE_SUBMISSION_RANK } from "./track-trace-model.js";
import { PostgresTrackTraceStore, submissionRankSql } from "./track-trace-store.js";

const T = "11111111-1111-4111-8111-111111111111";

/** Records every statement and runs a transaction's callback on itself, so its body is observable. */
function recorder(
  answer: (sql: string) => { rows: Record<string, unknown>[]; rowCount?: number } = () => ({
    rows: [],
  }),
) {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const conn: PgConnection = {
    query: (async (sql: string, params: readonly unknown[] = []) => {
      assertBindArity(sql, params);
      calls.push({ sql, params });
      const r = answer(sql);
      return { rows: r.rows, rowCount: r.rowCount ?? r.rows.length };
    }) as PgConnection["query"],
    transaction: (async <R>(fn: (tx: PgConnection) => Promise<R>) =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async () => {
      throw new Error("unused");
    }) as PgConnection["withAdvisoryLock"],
    close: async () => undefined,
  };
  return { conn, calls };
}

const store = (conn: PgConnection) =>
  new PostgresTrackTraceStore(conn, { onUnreadable: () => undefined });

describe("PostgresTrackTraceStore", () => {
  it("sets the row's tenant context before every statement, the cross-tenant enumeration aside", async () => {
    const { conn, calls } = recorder();
    await store(conn).connections(T);
    expect(calls[0]!.sql).toContain("set_config");
    expect(calls[1]!.sql).toContain("FROM meta.track_trace_connections WHERE tenant_id = $1");
    const before = calls.length;
    await store(conn).tenantIds();
    expect(calls.slice(before).map((c) => c.sql)).toEqual([
      "SELECT id FROM meta.tenants ORDER BY id",
    ]);
  });

  it("claims due rows with a fresh token and SKIP LOCKED, and records an outcome only under that token", async () => {
    const { conn, calls } = recorder();
    await store(conn).claimDue(T, 25, 120_000);
    const claim = calls.find((c) => c.sql.includes("claim_token = $2"))!;
    expect(claim.sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(claim.sql).toContain("e.status = 'pending' AND e.next_attempt_at <= now()");
    expect(claim.sql).toContain("e.claimed_until IS NULL OR e.claimed_until < now()");
    expect(claim.params[1]).toMatch(/^[0-9a-f]{32}$/);
    await store(conn).recordOutcome(T, "tte_x", "a".repeat(32), {
      status: "pending",
      attempts: 1,
      nextAttemptInMs: 60_000,
      authorityReference: null,
      messages: [],
    });
    const rec = calls.at(-1)!;
    expect(rec.sql).toContain("AND claim_token = $3");
    expect(rec.sql).toContain("claim_token = NULL, claimed_until = NULL");
  });

  it("claims, per authority, only the run from the oldest pending event, under the tenant's claim lock (ADR-0562)", async () => {
    const { conn, calls } = recorder();
    await store(conn).claimDue(T, 25, 120_000);
    const lockAt = calls.findIndex((c) => c.sql.includes("pg_advisory_xact_lock"));
    const claimAt = calls.findIndex((c) => c.sql.includes("claim_token = $2"));
    expect(lockAt).toBeGreaterThan(0);
    expect(lockAt).toBeLessThan(claimAt);
    const claim = calls[claimAt]!.sql;
    // An earlier pending event of the same authority that is not claimable holds this one back.
    expect(claim).toContain("NOT EXISTS");
    expect(claim).toContain("p.authority = e.authority AND p.status = 'pending'");
    expect(claim).toContain(
      `(p.created_at, ${submissionRankSql("p")}, p.event_id) < (e.created_at, ${submissionRankSql("e")}, e.event_id)`,
    );
    expect(claim).toContain(
      "p.next_attempt_at > now() OR (p.claimed_until IS NOT NULL AND p.claimed_until >= now())",
    );
    // And the rows come back in submission order, not heap order.
    expect(claim).toContain(
      `SELECT * FROM claimed c ORDER BY c.created_at, ${submissionRankSql("c")}, c.event_id`,
    );
    // An outcome is recorded under the same lock, so a claim never reads one half-written.
    await store(conn).recordOutcome(T, "tte_x", "a".repeat(32), {
      status: "accepted",
      attempts: 1,
      nextAttemptInMs: 0,
      authorityReference: null,
      messages: [],
    });
    expect(calls.at(-2)!.sql).toContain("pg_advisory_xact_lock");
  });

  it("spells the submission rank in SQL from the drain's own map", () => {
    const sql = submissionRankSql("e");
    for (const [kind, rank] of Object.entries(TRACK_TRACE_SUBMISSION_RANK))
      expect(sql).toContain(`WHEN '${kind}' THEN ${rank.toString()}`);
    expect(() => submissionRankSql("e; drop")).toThrow(/invalid alias/);
  });

  it("gives back claimed rows only under the claim's own token, and nothing for an empty list", async () => {
    const { conn, calls } = recorder(() => ({ rows: [], rowCount: 2 }));
    expect(await store(conn).releaseClaims(T, [], "a".repeat(32))).toBe(0);
    expect(calls).toHaveLength(0);
    expect(await store(conn).releaseClaims(T, ["tte_a", "tte_b"], "a".repeat(32))).toBe(2);
    const rel = calls.at(-1)!;
    expect(rel.sql).toContain("claim_token = $2 AND event_id = ANY($3::text[])");
    expect(rel.sql).not.toContain("attempts");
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
    // Stamped when the row is written, not when the write's transaction began, at the drain's precision
    // (ADR-0562): a dispatch whose write began before the receipt it depends on committed still sorts after it.
    expect(calls[1]!.sql).toContain("date_trunc('milliseconds', clock_timestamp())");
  });

  it("requeues only a rejected or dead event", async () => {
    const { conn, calls } = recorder();
    expect(await store(conn).requeue(T, "tte_x")).toBeNull();
    expect(calls.at(-1)!.sql).toContain("status IN ('rejected', 'dead')");
  });

  it("refuses a schema that is not an identifier", () => {
    const { conn } = recorder();
    expect(
      () =>
        new PostgresTrackTraceStore(conn, { schema: "meta; drop", onUnreadable: () => undefined }),
    ).toThrow(/invalid schema/);
  });
});
