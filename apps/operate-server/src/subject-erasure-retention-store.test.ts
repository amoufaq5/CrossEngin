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
  attempts: 0,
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
    ]);
  });

  it("writes nothing for an erasure that scheduled nothing", async () => {
    const { conn, captured } = fakeConn([]);
    await new PostgresSubjectErasureRetentionStore(conn).scheduleWithin(conn, T, "sar_x0000001", []);
    expect(captured).toEqual([]);
  });

  it("reads the due rows deepest first, and counts a row it cannot read rather than dropping it", async () => {
    const { conn, captured } = fakeConn([
      { match: /status = 'scheduled' AND retain_until <=/, rows: [ROW, { ...ROW, id: "bad", status: "odd" }] },
    ]);
    const page = await new PostgresSubjectErasureRetentionStore(conn).due(
      T,
      "2037-03-03T00:00:00.000Z",
      100,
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
    expect(captured.at(-1)?.sql).toMatch(/ORDER BY depth DESC, retain_until ASC, id ASC/);
  });

  it("finishes a row only from scheduled, and cuts a long refusal to what the column admits", async () => {
    const { conn, captured } = fakeConn([{ match: /UPDATE/, rowCount: 1 }]);
    const store = new PostgresSubjectErasureRetentionStore(conn);
    expect(await store.markDeleted(T, ROW.id, "2037-03-03T00:00:00.000Z")).toBe(true);
    expect(captured.at(-1)?.sql).toMatch(/SET status = 'deleted'[\s\S]*AND status = 'scheduled'/);
    await store.markFailed(T, ROW.id, "x".repeat(1000));
    expect(String(captured.at(-1)?.params[2])).toHaveLength(RETENTION_LAST_ERROR_MAX);
  });

  it("refuses a schema name it could not quote safely", () => {
    const { conn } = fakeConn([]);
    expect(() => new PostgresSubjectErasureRetentionStore(conn, { schema: 'x"; drop' })).toThrow();
  });
});
