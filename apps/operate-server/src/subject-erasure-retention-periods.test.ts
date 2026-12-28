import type { AuditLogEntry } from "@crossengin/auth";
import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import {
  buildRetentionPeriodSource,
  buildScheduleSource,
  PostgresSubjectErasureRetentionPeriodStore,
  previewOf,
  retentionPeriodOperation,
  reviewIntervalOperation,
  scheduleActOperation,
} from "./subject-erasure-retention-periods.js";
import type { SubjectErasureRetention } from "./subject-erasure-retention-store.js";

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
  review_every_months: null,
  set_by: ACTOR,
  set_at: new Date("2026-12-26T00:00:00.000Z"),
};

describe("PostgresSubjectErasureRetentionPeriodStore (ADR-0629)", () => {
  it("reads the company's periods under its own tenant", async () => {
    const { conn, captured } = fakeConn([{ match: /SELECT obligation/, rows: [ROW] }]);
    const periods = await new PostgresSubjectErasureRetentionPeriodStore(conn).read(T);
    expect(periods).toEqual([
      {
        obligation: "tax_records_7y",
        years: 10,
        reviewEveryMonths: null,
        setBy: ACTOR,
        setAt: "2026-12-26T00:00:00.000Z",
      },
    ]);
    expect(captured[0]?.sql).toMatch(/set_config/);
    // A row carrying neither setting is a company that returned to the defaults: not read.
    expect(captured[1]?.sql).toMatch(/period_years IS NOT NULL OR review_every_months IS NOT NULL/);
  });

  it("refuses a row that carries both a period and a review interval", async () => {
    const { conn } = fakeConn([
      { match: /SELECT obligation/, rows: [{ ...ROW, review_every_months: 6 }] },
    ]);
    await expect(new PostgresSubjectErasureRetentionPeriodStore(conn).read(T)).rejects.toThrow(
      /could not be read/,
    );
  });

  it("refuses to answer when a row cannot be read, rather than planning without it", async () => {
    const { conn } = fakeConn([
      { match: /SELECT obligation/, rows: [ROW, { ...ROW, obligation: "not_an_obligation" }] },
    ]);
    await expect(new PostgresSubjectErasureRetentionPeriodStore(conn).read(T)).rejects.toThrow(
      /could not be read/,
    );
  });

  it("upserts a period, and clears it — never deletes the row — to return to the statutory one", async () => {
    const { conn, captured } = fakeConn([
      { match: /INSERT INTO/, rowCount: 1 },
      { match: /UPDATE meta\.subject_erasure_retention_periods/, rowCount: 1 },
    ]);
    const store = new PostgresSubjectErasureRetentionPeriodStore(conn);
    expect(await store.set(T, "tax_records_7y", 10, ACTOR, "2026-12-26T00:00:00.000Z")).toEqual({
      redated: 0,
      skippedClaimed: 0,
    });
    expect(captured.at(-1)?.sql).toMatch(/ON CONFLICT \(tenant_id, obligation\) DO UPDATE/);
    expect(captured.at(-1)?.params).toEqual([
      T,
      "tax_records_7y",
      10,
      ACTOR,
      "2026-12-26T00:00:00.000Z",
    ]);
    await store.set(T, "tax_records_7y", null, ACTOR, "2026-12-26T00:00:00.000Z");
    expect(captured.at(-1)?.sql).toMatch(/SET period_years = NULL/);
    expect(captured.at(-1)?.params).toEqual([
      T,
      "tax_records_7y",
      ACTOR,
      "2026-12-26T00:00:00.000Z",
    ]);
    expect(captured.some((c) => /DELETE/.test(c.sql))).toBe(false);
  });

  it("re-dates the waiting deletions later by the lengthening, in the period's own transaction, skipping held rows", async () => {
    const { conn, captured } = fakeConn([
      { match: /INSERT INTO/, rowCount: 1 },
      { match: /SELECT count\(\*\)::text AS n/, rows: [{ n: "1" }] },
      { match: /UPDATE meta\.subject_erasure_retentions/, rowCount: 4 },
    ]);
    const store = new PostgresSubjectErasureRetentionPeriodStore(conn);
    const out = await store.set(T, "tax_records_7y", 12, ACTOR, "2026-12-26T00:00:00.000Z", {
      statutoryYears: 7,
    });
    expect(out).toEqual({ redated: 4, skippedClaimed: 1 });
    const move = captured.find((c) => /UPDATE meta\.subject_erasure_retentions/.test(c.sql));
    expect(move?.params).toEqual([T, "tax_records_7y", 12, 7]);
    // Only later, only delete rows still waiting or failed, never a row a sweep holds.
    expect(move?.sql).toMatch(/COALESCE\(period_years, \$4::integer\) < \$3::integer/);
    expect(move?.sql).toMatch(/action = 'delete'/);
    expect(move?.sql).toMatch(/status IN \('scheduled', 'failed'\)/);
    expect(move?.sql).toMatch(/claim_expires_at IS NULL OR claim_expires_at <= now\(\)/);
    expect(move?.sql).toMatch(/tenant_id = \$1::uuid/);
    // One transaction: one tenant context for the period and the re-date.
    expect(captured.filter((c) => /set_config/.test(c.sql))).toHaveLength(1);
  });

  it("re-dates to the statutory period when the company's period is cleared", async () => {
    const { conn, captured } = fakeConn([
      { match: /UPDATE meta\.subject_erasure_retention_periods/, rowCount: 1 },
      { match: /SELECT count\(\*\)::text AS n/, rows: [{ n: "0" }] },
      { match: /UPDATE meta\.subject_erasure_retentions/, rowCount: 0 },
    ]);
    await new PostgresSubjectErasureRetentionPeriodStore(conn).set(
      T,
      "tax_records_7y",
      null,
      ACTOR,
      "2026-12-26T00:00:00.000Z",
      { statutoryYears: 7 },
    );
    const move = captured.find((c) => /UPDATE meta\.subject_erasure_retentions/.test(c.sql));
    expect(move?.params).toEqual([T, "tax_records_7y", 7, 7]);
  });

  it("sets and clears a review interval, and reads the intervals for the sweep", async () => {
    const { conn, captured } = fakeConn([
      { match: /INSERT INTO/, rowCount: 1 },
      { match: /SET review_every_months = NULL/, rowCount: 1 },
      {
        match: /SELECT obligation/,
        rows: [
          ROW,
          {
            obligation: "pharmacovigilance_records",
            period_years: null,
            review_every_months: 6,
            set_by: ACTOR,
            set_at: new Date("2026-12-26T00:00:00.000Z"),
          },
        ],
      },
    ]);
    const store = new PostgresSubjectErasureRetentionPeriodStore(conn);
    await store.setReviewInterval(T, "pharmacovigilance_records", 6, ACTOR, "2026-12-26T00:00:00.000Z");
    expect(captured.at(-1)?.sql).toMatch(/review_every_months, set_by, set_at/);
    expect(captured.at(-1)?.params).toEqual([
      T,
      "pharmacovigilance_records",
      6,
      ACTOR,
      "2026-12-26T00:00:00.000Z",
    ]);
    await store.setReviewInterval(T, "pharmacovigilance_records", null, ACTOR, "2026-12-26T00:00:00.000Z");
    expect(captured.at(-1)?.sql).toMatch(/SET review_every_months = NULL/);
    expect([...(await store.reviewIntervals(T))]).toEqual([["pharmacovigilance_records", 6]]);
  });

  it("refuses a schema name it could not quote safely", () => {
    expect(
      () => new PostgresSubjectErasureRetentionPeriodStore(fakeConn([]).conn, { schema: 'x"' }),
    ).toThrow();
  });
});

describe("previewing a re-date (ADR-0648)", () => {
  it("counts the rows a re-date would move under the tenant, with its own predicate, writing nothing", async () => {
    const { conn, captured } = fakeConn([
      {
        match: /SELECT \(\$3::integer - COALESCE/,
        rows: [
          { shift: 2, held: false, unrecorded: false, n: "3" },
          { shift: 4, held: false, unrecorded: true, n: "2" },
          { shift: 4, held: true, unrecorded: true, n: "1" },
        ],
      },
    ]);
    const preview = await new PostgresSubjectErasureRetentionPeriodStore(conn).previewRedate(
      T,
      "tax_records_7y",
      11,
      7,
    );
    expect(preview).toEqual({
      wouldMove: 5,
      skippedClaimed: 1,
      withoutRecordedPeriod: 2,
      byShift: [
        { years: 2, rows: 3 },
        { years: 4, rows: 2 },
      ],
    });
    expect(captured[0]?.sql).toMatch(/set_config/);
    const read = captured[1];
    expect(read?.params).toEqual([T, "tax_records_7y", 11, 7]);
    // The re-date's own predicate, so the count and the move cannot disagree about which rows.
    expect(read?.sql).toMatch(/action = 'delete'/);
    expect(read?.sql).toMatch(/status IN \('scheduled', 'failed'\)/);
    expect(read?.sql).toMatch(/COALESCE\(period_years, \$4::integer\) < \$3::integer/);
    expect(captured.some((c) => /UPDATE|INSERT|DELETE/.test(c.sql))).toBe(false);
  });

  it("orders the moves shortest first and refuses a count that is not a whole number", () => {
    expect(
      previewOf([
        { shift: 5, held: false, unrecorded: false, n: "1" },
        { shift: 1, held: false, unrecorded: false, n: "4" },
      ]).byShift,
    ).toEqual([
      { years: 1, rows: 4 },
      { years: 5, rows: 1 },
    ]);
    expect(() => previewOf([{ shift: 1, held: false, unrecorded: false, n: "x" }])).toThrow();
  });
});

describe("buildRetentionPeriodSource (ADR-0629)", () => {
  it("records a change in the audit trail with both periods and no person but the actor", async () => {
    const entries: AuditLogEntry[] = [];
    const source = buildRetentionPeriodSource({
      store: {
        read: async () => [],
        set: async () => ({ redated: 0, skippedClaimed: 0 }),
        setReviewInterval: async () => undefined,
        previewRedate: async () => ({
          wouldMove: 0,
          skippedClaimed: 0,
          withoutRecordedPeriod: 0,
          byShift: [],
        }),
      },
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
      redateScheduled: true,
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      tenantId: T,
      operation: "subject_access.retention_period_set",
      entity: "SubjectErasureRetentionPeriod",
      entityId: "tax_records_7y",
      after: {
        obligation: "tax_records_7y",
        statutoryYears: 7,
        previousYears: null,
        years: 10,
        redateScheduled: true,
      },
    });
    expect(retentionPeriodOperation("act_not_applied")).toBe(
      "subject_access.retention_period_not_applied",
    );
    await source.recordReviewInterval({
      tenantId: T,
      at: "2026-12-26T00:00:00.000Z",
      actorUserId: ACTOR,
      obligation: "pharmacovigilance_records",
      defaultMonths: 12,
      previousMonths: null,
      months: 6,
      act: "review_interval_set",
    });
    expect(entries[1]).toMatchObject({
      operation: "subject_access.review_interval_set",
      entityId: "pharmacovigilance_records",
      after: { defaultMonths: 12, previousMonths: null, months: 6 },
    });
    expect(reviewIntervalOperation("act_not_applied")).toBe(
      "subject_access.review_interval_not_applied",
    );
  });
});

const RETENTION: SubjectErasureRetention = {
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
  periodYears: 10,
  closedBy: null,
  closedAt: null,
  closeReason: null,
};

const unusedActs = {
  read: async () => null,
  retry: async () => null,
  close: async () => ({ kind: "changed" as const }),
};

describe("buildScheduleSource (ADR-0629)", () => {
  it("shows each row without its tenant or depth, and counts the unreadable", async () => {
    const source = buildScheduleSource({
      emit: async () => undefined,
      store: {
        ...unusedActs,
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
              periodYears: 10,
              closedBy: null,
              closedAt: null,
              closeReason: null,
            },
          ],
          unreadable: [{ identity: "bad", detail: "x" }],
        };
        },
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

describe("buildScheduleSource acts (ADR-0638)", () => {
  it("maps retry and close outcomes and hides the tenant, depth and period", async () => {
    const source = buildScheduleSource({
      emit: async () => undefined,
      store: {
        list: async () => ({ records: [], unreadable: [] }),
        read: async () => RETENTION,
        retry: async () => ({ ...RETENTION, status: "scheduled" }),
        close: async () => ({ kind: "claimed" }),
      },
    });
    const read = await source.read(T, "s1");
    expect(read).not.toHaveProperty("tenantId");
    expect(read).not.toHaveProperty("periodYears");
    expect(await source.retry(T, "s1")).toMatchObject({
      kind: "written",
      entry: { status: "scheduled" },
    });
    expect(await source.close(T, "s1", ["failed"], ACTOR, "2026-12-26T00:00:00.000Z", "x")).toEqual(
      { kind: "claimed" },
    );
    const lost = buildScheduleSource({
      emit: async () => undefined,
      store: { ...unusedActs, list: async () => ({ records: [], unreadable: [] }) },
    });
    expect(await lost.retry(T, "s1")).toEqual({ kind: "changed" });
  });

  it("records an act with the row and the record it names, never a reason", async () => {
    const entries: AuditLogEntry[] = [];
    const source = buildScheduleSource({
      emit: async (e) => void entries.push(e),
      store: { ...unusedActs, list: async () => ({ records: [], unreadable: [] }) },
    });
    await source.record({
      tenantId: T,
      at: "2026-12-26T00:00:00.000Z",
      actorUserId: ACTOR,
      scheduleId: "s1",
      requestId: "sar_x0000001",
      entity: "Patient",
      recordId: "p1",
      action: "delete",
      fromStatus: "failed",
      toStatus: "closed",
      act: "closed",
    });
    expect(entries[0]).toMatchObject({
      tenantId: T,
      operation: "subject_access.erasure_schedule_closed",
      entity: "SubjectErasureRetention",
      entityId: "s1",
      after: { fromStatus: "failed", toStatus: "closed", recordId: "p1" },
    });
    expect(Object.keys(entries[0]?.after ?? {})).not.toContain("reason");
    expect(scheduleActOperation("retried")).toBe("subject_access.erasure_schedule_retried");
    expect(scheduleActOperation("act_not_applied")).toBe(
      "subject_access.erasure_schedule_act_not_applied",
    );
  });
});
