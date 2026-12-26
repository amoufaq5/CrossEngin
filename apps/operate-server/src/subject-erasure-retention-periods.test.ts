import type { AuditLogEntry } from "@crossengin/auth";
import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import {
  buildRetentionPeriodSource,
  buildScheduleSource,
  PostgresSubjectErasureRetentionPeriodStore,
  retentionPeriodOperation,
} from "./subject-erasure-retention-periods.js";

const T = "00000000-0000-4000-8000-000000000001";
const ACTOR = "00000000-0000-4000-8000-0000000000a1";

interface Captured {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** Answers only what it was scripted for (ADR-0350), checks bind arity (ADR-0370), runs every transaction. */
function fakeConn(script: readonly { match: RegExp; rows?: unknown[]; rowCount?: number }[]) {
  const captured: Captured[] = [];
  const query = async <R = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<R>> => {
    assertBindArity(sql, params);
    captured.push({ sql, params });
    if (/set_config/.test(sql)) return { rows: [], rowCount: 1 } as unknown as PgQueryResult<R>;
    if (
      /subject_erasure_retention_periods/.test(sql) &&
      !/tenant_id = \$1/.test(sql) &&
      !/INSERT/.test(sql)
    )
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
  obligation: "tax_records_7y",
  period_years: 10,
  set_by: ACTOR,
  set_at: new Date("2026-12-26T00:00:00.000Z"),
};

describe("PostgresSubjectErasureRetentionPeriodStore (ADR-0629)", () => {
  it("reads the company's periods under its own tenant", async () => {
    const { conn, captured } = fakeConn([{ match: /SELECT obligation/, rows: [ROW] }]);
    const periods = await new PostgresSubjectErasureRetentionPeriodStore(conn).read(T);
    expect(periods).toEqual([
      { obligation: "tax_records_7y", years: 10, setBy: ACTOR, setAt: "2026-12-26T00:00:00.000Z" },
    ]);
    expect(captured[0]?.sql).toMatch(/set_config/);
  });

  it("refuses to answer when a row cannot be read, rather than planning without it", async () => {
    const { conn } = fakeConn([
      { match: /SELECT obligation/, rows: [ROW, { ...ROW, obligation: "not_an_obligation" }] },
    ]);
    await expect(new PostgresSubjectErasureRetentionPeriodStore(conn).read(T)).rejects.toThrow(
      /could not be read/,
    );
  });

  it("upserts a period, and removes it to return to the statutory one", async () => {
    const { conn, captured } = fakeConn([
      { match: /INSERT INTO/, rowCount: 1 },
      { match: /DELETE FROM/, rowCount: 1 },
    ]);
    const store = new PostgresSubjectErasureRetentionPeriodStore(conn);
    await store.set(T, "tax_records_7y", 10, ACTOR, "2026-12-26T00:00:00.000Z");
    expect(captured.at(-1)?.sql).toMatch(/ON CONFLICT \(tenant_id, obligation\) DO UPDATE/);
    expect(captured.at(-1)?.params).toEqual([
      T,
      "tax_records_7y",
      10,
      ACTOR,
      "2026-12-26T00:00:00.000Z",
    ]);
    await store.set(T, "tax_records_7y", null, ACTOR, "2026-12-26T00:00:00.000Z");
    expect(captured.at(-1)?.sql).toMatch(/DELETE FROM meta\.subject_erasure_retention_periods/);
    expect(captured.at(-1)?.params).toEqual([T, "tax_records_7y"]);
  });

  it("refuses a schema name it could not quote safely", () => {
    expect(
      () => new PostgresSubjectErasureRetentionPeriodStore(fakeConn([]).conn, { schema: 'x"' }),
    ).toThrow();
  });
});

describe("buildRetentionPeriodSource (ADR-0629)", () => {
  it("records a change in the audit trail with both periods and no person but the actor", async () => {
    const entries: AuditLogEntry[] = [];
    const source = buildRetentionPeriodSource({
      store: { read: async () => [], set: async () => undefined },
      emit: async (e) => void entries.push(e),
    });
    await source.record({
      tenantId: T,
      at: "2026-12-26T00:00:00.000Z",
      actorUserId: ACTOR,
      obligation: "tax_records_7y",
      statutoryYears: 7,
      previousYears: null,
      years: 10,
      act: "retention_period_set",
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      tenantId: T,
      operation: "subject_access.retention_period_set",
      entity: "SubjectErasureRetentionPeriod",
      entityId: "tax_records_7y",
      after: { obligation: "tax_records_7y", statutoryYears: 7, previousYears: null, years: 10 },
    });
    expect(retentionPeriodOperation("act_not_applied")).toBe(
      "subject_access.retention_period_not_applied",
    );
  });
});

describe("buildScheduleSource (ADR-0629)", () => {
  it("shows each row without its tenant or depth, and counts the unreadable", async () => {
    const source = buildScheduleSource({
      list: async (_t, limit, statuses) => {
        expect(limit).toBe(10);
        expect(statuses).toEqual(["failed"]);
        return {
          records: [
            {
              id: "s1",
              tenantId: T,
              requestId: "sar_x0000001",
              entity: "Patient",
              recordId: "p1",
              obligation: "medical_records_10y",
              retainUntil: "2037-03-02T10:00:00.000Z",
              depth: 3,
              status: "failed",
              action: "delete",
              attempts: 1,
              remindersSent: 0,
              lastError: "document_locked",
              completedAt: null,
            },
          ],
          unreadable: [{ identity: "bad", detail: "x" }],
        };
      },
    });
    const out = await source.list(T, { statuses: ["failed"], limit: 10 });
    expect(out.unreadable).toBe(1);
    expect(out.records[0]).not.toHaveProperty("tenantId");
    expect(out.records[0]).not.toHaveProperty("depth");
    expect(out.records[0]).toMatchObject({
      id: "s1",
      status: "failed",
      lastError: "document_locked",
    });
  });
});
