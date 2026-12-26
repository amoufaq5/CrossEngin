import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import {
  PostgresSubjectErasureRetentionStore,
  RETENTION_LAST_ERROR_MAX,
} from "./subject-erasure-retention-store.js";

const T = "00000000-0000-4000-8000-000000000001";

interface Captured {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/**
 * A recorder that answers only what it was scripted for and throws on anything else (ADR-0350), checks
 * bind arity both ways (ADR-0370), runs every transaction callback (ADR-0389), and refuses a statement
 * on the schedule table that does not name the tenant beside RLS (ADR-0331).
 */
function fakeConn(script: readonly { match: RegExp; rows?: unknown[]; rowCount?: number }[]) {
  const captured: Captured[] = [];
  const query = async <R = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<R>> => {
    assertBindArity(sql, params);
    captured.push({ sql, params });
    if (/set_config/.test(sql)) return { rows: [], rowCount: 1 } as unknown as PgQueryResult<R>;
    if (/subject_erasure_retentions/.test(sql) && !/tenant_id/.test(sql))
      throw new Error(`unscoped statement: ${sql}`);
    const hit = script.find((s) => s.match.test(sql));
    if (hit === undefined) throw new Error(`unscripted statement: ${sql}`);
    const rows = (hit.rows ?? []) as R[];
    return { rows, rowCount: hit.rowCount ?? rows.length } as PgQueryResult<R>;
  };
  const conn = {
    query,
    transaction: async <X>(fn: (tx: PgConnection) => Promise<X>): Promise<X> =>
      fn(conn as unknown as PgConnection),
    close: async () => undefined,
  } as unknown as PgConnection;
  return { conn, captured };
}

const ROW = {
  id: "0190a4d2-0000-7000-8000-000000000001",
  tenant_id: T,
  request_id: "sar_follow00001",
  entity: "Patient",
  record_id: "rec_1",
  obligation: "medical_records_10y",
  retain_until: new Date("2037-03-02T10:00:00.000Z"),
  depth: 2,
  status: "scheduled",
  action: "delete",
  attempts: 0,
  reminders_sent: 0,
  last_error: null,
  completed_at: null,
};

describe("PostgresSubjectErasureRetentionStore (ADR-0621)", () => {
  it("schedules inside the erasure's transaction, under the row's tenant, keeping the later date", async () => {
    const { conn, captured } = fakeConn([{ match: /INSERT INTO/, rowCount: 1 }]);
    const store = new PostgresSubjectErasureRetentionStore(conn);
    await store.scheduleWithin(conn, T, "sar_follow00001", [
      {
        entity: "Patient",
        recordId: "rec_1",
        obligation: "medical_records_10y",
        retainUntil: "2037-03-02T10:00:00.000Z",
        depth: 2,
        action: "delete",
      },
    ]);
    expect(captured[0]?.sql).toMatch(/set_config/);
    expect(captured[1]?.sql).toMatch(/GREATEST\(subject_erasure_retentions\.retain_until/);
    expect(captured[1]?.params).toEqual([
      T,
      "sar_follow00001",
      "Patient",
      "rec_1",
      "medical_records_10y",
      "2037-03-02T10:00:00.000Z",
      2,
      "delete",
    ]);
    expect(captured[1]?.sql).toMatch(/claimed_by = NULL/);
  });

  it("writes nothing for an erasure that scheduled nothing", async () => {
    const { conn, captured } = fakeConn([]);
    await new PostgresSubjectErasureRetentionStore(conn).scheduleWithin(conn, T, "sar_x0000001", []);
    expect(captured).toEqual([]);
  });

  it("claims the due rows deepest first, skipping held rows, and counts a row it cannot read rather than dropping it", async () => {
    const { conn, captured } = fakeConn([
      {
        match: /status = 'scheduled' AND retain_until <=/,
        rows: [ROW, { ...ROW, id: "bad", status: "odd" }],
      },
      { match: /SET claimed_by = \$3/, rowCount: 1 },
    ]);
    const page = await new PostgresSubjectErasureRetentionStore(conn).claimDue(
      T,
      "2037-03-03T00:00:00.000Z",
      100,
      "host:1",
    );
    expect(page.records).toEqual([
      expect.objectContaining({
        recordId: "rec_1",
        retainUntil: "2037-03-02T10:00:00.000Z",
        depth: 2,
        status: "scheduled",
      }),
    ]);
    expect(page.unreadable.map((u) => u.identity)).toEqual(["bad"]);
    const select = captured.find((c) => /FOR UPDATE SKIP LOCKED/.test(c.sql));
    expect(select?.sql).toMatch(/ORDER BY depth DESC, retain_until ASC, id ASC/);
    expect(select?.sql).toMatch(/claim_expires_at IS NULL OR claim_expires_at <= now\(\)/);
    // Only the readable row is claimed, for this claimant, on the database's clock.
    const claim = captured.at(-1);
    expect(claim?.sql).toMatch(/claim_expires_at = now\(\) \+/);
    expect(claim?.params).toEqual([T, [ROW.id], "host:1", 15 * 60 * 1000]);
  });

  it("claims nothing and writes nothing when no row is due", async () => {
    const { conn, captured } = fakeConn([{ match: /FOR UPDATE SKIP LOCKED/, rows: [] }]);
    const page = await new PostgresSubjectErasureRetentionStore(conn).claimDue(
      T,
      "2037-03-03T00:00:00.000Z",
      100,
      "host:1",
    );
    expect(page.records).toEqual([]);
    expect(captured.some((c) => /SET claimed_by/.test(c.sql))).toBe(false);
  });

  it("refuses an empty or overlong claimant", async () => {
    const store = new PostgresSubjectErasureRetentionStore(fakeConn([]).conn);
    await expect(store.claimDue(T, "2037-03-03T00:00:00.000Z", 1, "")).rejects.toThrow();
    await expect(
      store.claimDue(T, "2037-03-03T00:00:00.000Z", 1, "h".repeat(201)),
    ).rejects.toThrow();
  });

  it("moves a review's date in the transaction that raised its notice, under the claim", async () => {
    const { conn, captured } = fakeConn([{ match: /SET retain_until = \$4/, rowCount: 1 }]);
    const order: string[] = [];
    const moved = await new PostgresSubjectErasureRetentionStore(conn).reviewWithin(
      T,
      "host:1",
      [{ id: ROW.id, nextAt: "2038-03-02T10:00:00.000Z" }],
      async (tx) => {
        order.push(tx === conn ? "announce" : "elsewhere");
      },
    );
    expect(moved).toEqual([ROW.id]);
    expect(order).toEqual(["announce"]);
    const update = captured.at(-1);
    expect(update?.sql).toMatch(/reminders_sent = reminders_sent \+ 1/);
    expect(update?.sql).toMatch(/action = 'review' AND claimed_by = \$3/);
    expect(update?.params).toEqual([T, ROW.id, "host:1", "2038-03-02T10:00:00.000Z"]);
  });

  it("finishes a row only from scheduled, and cuts a long refusal to what the column admits", async () => {
    const { conn, captured } = fakeConn([{ match: /UPDATE/, rowCount: 1 }]);
    const store = new PostgresSubjectErasureRetentionStore(conn);
    expect(await store.markDeleted(T, ROW.id, "host:1", "2037-03-03T00:00:00.000Z")).toBe(true);
    expect(captured.at(-1)?.sql).toMatch(
      /SET status = 'deleted'[\s\S]*claimed_by = NULL[\s\S]*AND status = 'scheduled'[\s\S]*claimed_by = \$3/,
    );
    await store.markFailed(T, ROW.id, "host:1", "x".repeat(1000));
    expect(String(captured.at(-1)?.params[3])).toHaveLength(RETENTION_LAST_ERROR_MAX);
  });

  it("answers false when the claim was lost, so a stale sweep cannot overwrite another's outcome", async () => {
    const { conn } = fakeConn([{ match: /UPDATE/, rowCount: 0 }]);
    const store = new PostgresSubjectErasureRetentionStore(conn);
    expect(await store.markDeleted(T, ROW.id, "stale:9", "2037-03-03T00:00:00.000Z")).toBe(false);
    expect(await store.noteAttempt(T, ROW.id, "stale:9", "boom")).toBe(false);
  });

  it("releases a claim without counting an attempt", async () => {
    const { conn, captured } = fakeConn([{ match: /UPDATE/, rowCount: 2 }]);
    const store = new PostgresSubjectErasureRetentionStore(conn);
    await store.release(T, [ROW.id, "x"], "host:1");
    expect(captured.at(-1)?.sql).not.toMatch(/attempts/);
    await store.release(T, [], "host:1");
    expect(captured.filter((c) => /UPDATE/.test(c.sql))).toHaveLength(1);
  });

  it("lists by status when asked, and every status otherwise", async () => {
    const { conn, captured } = fakeConn([{ match: /ORDER BY retain_until ASC/, rows: [ROW] }]);
    const store = new PostgresSubjectErasureRetentionStore(conn);
    await store.list(T, 50, ["scheduled", "failed"]);
    expect(captured.at(-1)?.params).toEqual([T, 50, ["scheduled", "failed"]]);
    await store.list(T, 50);
    expect(captured.at(-1)?.params).toEqual([T, 50, null]);
  });

  it("refuses a schema name it could not quote safely", () => {
    const { conn } = fakeConn([]);
    expect(() => new PostgresSubjectErasureRetentionStore(conn, { schema: 'x"; drop' })).toThrow();
  });
});
