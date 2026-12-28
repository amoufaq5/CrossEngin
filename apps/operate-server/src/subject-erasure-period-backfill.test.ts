import { erasureRetentionEndsAfter } from "@crossengin/kernel/manifest";
import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import {
  decideErasurePeriod,
  erasurePeriodBackfillCommand,
  parseErasurePeriodBackfillArgs,
  periodChangesOf,
  periodInForce,
  runErasurePeriodBackfill,
  type ErasurePeriodBackfillReport,
  type PeriodChange,
} from "./subject-erasure-period-backfill.js";

const T = "00000000-0000-4000-8000-000000000001";
const ERASED = "2026-03-02T10:00:00.000Z";
const SET_OP = "subject_access.retention_period_set";
const NOT_APPLIED_OP = "subject_access.retention_period_not_applied";

function change(at: string, years: number | null, previousYears: number | null): PeriodChange {
  return { at, applied: true, years, previousYears };
}

describe("decideErasurePeriod (ADR-0648)", () => {
  it("records the statutory period when the date says it and no change was ever made", () => {
    expect(
      decideErasurePeriod({
        obligation: "tax_records_7y",
        retainUntil: erasureRetentionEndsAfter(7, ERASED),
        erasedAt: [ERASED],
        changes: [],
      }),
    ).toEqual({ kind: "determined", years: 7, erasedAt: ERASED });
  });

  it("records a company period in force at the erasure, read from both sides of it", () => {
    expect(
      decideErasurePeriod({
        obligation: "tax_records_7y",
        retainUntil: erasureRetentionEndsAfter(9, ERASED),
        erasedAt: [ERASED],
        changes: [
          change("2026-01-01T00:00:00.000Z", 9, null),
          change("2026-06-01T00:00:00.000Z", 12, 9),
        ],
      }),
    ).toEqual({ kind: "determined", years: 9, erasedAt: ERASED });
  });

  it("uses a later change's previous period when none came before the erasure", () => {
    expect(
      decideErasurePeriod({
        obligation: "tax_records_7y",
        retainUntil: erasureRetentionEndsAfter(7, ERASED),
        erasedAt: [ERASED],
        changes: [change("2026-06-01T00:00:00.000Z", 10, null)],
      }).kind,
    ).toBe("determined");
  });

  it("picks the erasure attempt whose instant produced the date, among failed ones", () => {
    const failed = "2026-03-02T09:59:00.000Z";
    expect(
      decideErasurePeriod({
        obligation: "tax_records_7y",
        retainUntil: erasureRetentionEndsAfter(7, ERASED),
        erasedAt: [failed, ERASED],
        changes: [],
      }),
    ).toEqual({ kind: "determined", years: 7, erasedAt: ERASED });
  });

  it("never records when the period history says another period was in force", () => {
    // The date says 9 years, the trail says the company period was 10 at the time.
    expect(
      decideErasurePeriod({
        obligation: "tax_records_7y",
        retainUntil: erasureRetentionEndsAfter(9, ERASED),
        erasedAt: [ERASED],
        changes: [change("2026-01-01T00:00:00.000Z", 10, null)],
      }),
    ).toEqual({ kind: "undetermined", reason: "history_disagrees" });
    // No change on record: the statutory period was in force, and the date says otherwise.
    expect(
      decideErasurePeriod({
        obligation: "tax_records_7y",
        retainUntil: erasureRetentionEndsAfter(9, ERASED),
        erasedAt: [ERASED],
        changes: [],
      }),
    ).toEqual({ kind: "undetermined", reason: "history_disagrees" });
  });

  it("never records when the two sides of the erasure disagree", () => {
    expect(
      decideErasurePeriod({
        obligation: "tax_records_7y",
        retainUntil: erasureRetentionEndsAfter(9, ERASED),
        erasedAt: [ERASED],
        changes: [
          change("2026-01-01T00:00:00.000Z", 9, null),
          change("2026-06-01T00:00:00.000Z", 12, 11),
        ],
      }),
    ).toEqual({ kind: "undetermined", reason: "history_disagrees" });
  });

  it.each([
    ["no erasure of the request", { erasedAt: [] }, "no_erasure_record"],
    [
      "a date no erasure produces (re-scheduled by a later request)",
      { retainUntil: "2031-07-01T00:00:00.000Z" },
      "date_matches_no_erasure",
    ],
    ["an obligation with no period", { obligation: "pharmacovigilance_records" }, "obligation_without_period"],
    ["an obligation this binary does not know", { obligation: "ghost_records" }, "obligation_without_period"],
    [
      "an unreadable change",
      { changes: [{ at: "2026-01-01T00:00:00.000Z", applied: true, years: undefined, previousYears: null }] },
      "history_unreadable",
    ],
  ] as const)("leaves the row and names it: %s", (_label, over, reason) => {
    expect(
      decideErasurePeriod({
        obligation: "tax_records_7y",
        retainUntil: erasureRetentionEndsAfter(7, ERASED),
        erasedAt: [ERASED],
        changes: [],
        ...over,
      }),
    ).toEqual({ kind: "undetermined", reason });
  });

  it("is ambiguous when two attempts a year apart each produce the date with another period", () => {
    expect(
      decideErasurePeriod({
        obligation: "tax_records_7y",
        retainUntil: erasureRetentionEndsAfter(8, ERASED),
        erasedAt: [ERASED, "2027-03-02T10:00:00.000Z"],
        changes: [],
      }),
    ).toEqual({ kind: "undetermined", reason: "ambiguous" });
  });
});

describe("the period history (ADR-0648)", () => {
  it("drops a change a not-applied record at the same instant cancels", () => {
    const at = "2026-01-01T00:00:00.000Z";
    const changes = periodChangesOf([
      { operation: SET_OP, at, after: { years: 10, previousYears: null } },
      { operation: NOT_APPLIED_OP, at, after: { years: 10, previousYears: null } },
    ]);
    expect(changes).toEqual([{ at, applied: false, years: 10, previousYears: null }]);
    expect(periodInForce(changes, ERASED)).toBeNull();
  });

  it("reads a field of another shape as unreadable, never as statutory", () => {
    const changes = periodChangesOf([
      { operation: SET_OP, at: "2026-01-01T00:00:00.000Z", after: { years: "ten" } },
    ]);
    expect(changes[0]?.years).toBeUndefined();
    expect(periodInForce(changes, ERASED)).toBe("unreadable");
  });

  it("counts a change at the erasure's own instant as in force", () => {
    expect(periodInForce([change(ERASED, 11, null)], ERASED)).toBe(11);
  });
});

describe("parseErasurePeriodBackfillArgs (ADR-0648)", () => {
  it("requires exactly one of --tenant and --all-tenants", () => {
    expect(() => parseErasurePeriodBackfillArgs([])).toThrow(/exactly one/);
    expect(() => parseErasurePeriodBackfillArgs(["--tenant", T, "--all-tenants"])).toThrow(
      /exactly one/,
    );
    expect(parseErasurePeriodBackfillArgs(["--tenant", T, "--plan"])).toMatchObject({
      tenant: T,
      plan: true,
    });
  });

  it("refuses a malformed tenant, schema or format, and an unknown flag", () => {
    expect(() => parseErasurePeriodBackfillArgs(["--tenant", "nope"])).toThrow(/uuid/);
    expect(() => parseErasurePeriodBackfillArgs(["--all-tenants", "--schema", "x;y"])).toThrow();
    expect(() => parseErasurePeriodBackfillArgs(["--all-tenants", "--format", "xml"])).toThrow();
    expect(() => parseErasurePeriodBackfillArgs(["--all-tenants", "--apply"])).toThrow(/unknown/);
  });
});

function report(over: Partial<ErasurePeriodBackfillReport>): ErasurePeriodBackfillReport {
  return {
    mode: "apply",
    refusal: null,
    tenants: [],
    examined: 0,
    recorded: 0,
    undetermined: 0,
    changed: 0,
    ok: true,
    ...over,
  };
}

describe("erasurePeriodBackfillCommand (ADR-0648)", () => {
  it("exits 2 on a usage error, 0 when everything was decided, 1 when a row was left", async () => {
    const out: string[] = [];
    const deps = (r: ErasurePeriodBackfillReport) => ({
      run: async () => r,
      stdout: (t: string) => void out.push(t),
      stderr: (t: string) => void out.push(t),
    });
    expect(await erasurePeriodBackfillCommand([], deps(report({})))).toBe(2);
    expect(await erasurePeriodBackfillCommand(["--all-tenants"], deps(report({})))).toBe(0);
    expect(
      await erasurePeriodBackfillCommand(
        ["--all-tenants"],
        deps(report({ undetermined: 1, ok: false })),
      ),
    ).toBe(1);
    expect(await erasurePeriodBackfillCommand(["--help"], deps(report({})))).toBe(0);
  });
});

interface Captured {
  readonly sql: string;
  readonly params: readonly unknown[];
}

function fakeConn(rows: {
  schedule: readonly Record<string, unknown>[];
  erasures: readonly Record<string, unknown>[];
  changes: readonly Record<string, unknown>[];
  updateCount?: number;
}) {
  const captured: Captured[] = [];
  const query = async <R = Record<string, unknown>>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<R>> => {
    assertBindArity(sql, params);
    captured.push({ sql, params });
    const answer = (r: readonly unknown[], n?: number) =>
      ({ rows: r as R[], rowCount: n ?? r.length }) as PgQueryResult<R>;
    if (/set_config/.test(sql)) return answer([], 1);
    if (/FROM meta\.subject_erasure_retentions/.test(sql)) return answer(rows.schedule);
    if (/entity = 'SubjectAccessRequest'/.test(sql)) return answer(rows.erasures);
    if (/entity = 'SubjectErasureRetentionPeriod'/.test(sql)) return answer(rows.changes);
    if (/^\s*UPDATE meta\.subject_erasure_retentions/.test(sql)) {
      return answer([], rows.updateCount ?? 1);
    }
    throw new Error(`unscripted statement: ${sql}`);
  };
  const conn = {
    query,
    transaction: async <X>(fn: (tx: PgConnection) => Promise<X>): Promise<X> =>
      fn(conn as unknown as PgConnection),
    close: async () => undefined,
  } as unknown as PgConnection;
  return { conn, captured };
}

describe("runErasurePeriodBackfill (ADR-0648)", () => {
  const ROWS = {
    schedule: [
      {
        id: "00000000-0000-7000-8000-00000000000a",
        request_id: "sar_aaaaaaaa",
        obligation: "tax_records_7y",
        retain_until: new Date(erasureRetentionEndsAfter(9, ERASED)),
      },
      {
        id: "00000000-0000-7000-8000-00000000000b",
        request_id: "sar_bbbbbbbb",
        obligation: "tax_records_7y",
        retain_until: new Date("2031-07-01T00:00:00.000Z"),
      },
    ],
    erasures: [
      { request_id: "sar_aaaaaaaa", occurred_at: new Date(ERASED) },
      { request_id: "sar_bbbbbbbb", occurred_at: new Date(ERASED) },
    ],
    changes: [
      {
        obligation: "tax_records_7y",
        operation: SET_OP,
        occurred_at: new Date("2026-01-01T00:00:00.000Z"),
        after: { years: 9, previousYears: null },
      },
    ],
  };
  const options = {
    tenant: T,
    allTenants: false,
    plan: false,
    schema: null,
    format: "human" as const,
    help: false,
  };

  it("records the decided row under the tenant, guarded, and names the one it leaves", async () => {
    const { conn, captured } = fakeConn(ROWS);
    const r = await runErasurePeriodBackfill(options, {}, () => conn);
    expect(r).toMatchObject({ examined: 2, recorded: 1, undetermined: 1, changed: 0, ok: false });
    expect(r.tenants[0]?.determined).toEqual([
      { scheduleId: "00000000-0000-7000-8000-00000000000a", years: 9, erasedAt: ERASED },
    ]);
    expect(r.tenants[0]?.undetermined).toEqual([
      { scheduleId: "00000000-0000-7000-8000-00000000000b", reason: "date_matches_no_erasure" },
    ]);
    expect(captured[0]?.sql).toMatch(/set_config/);
    const updates = captured.filter((c) => /^\s*UPDATE/.test(c.sql));
    expect(updates).toHaveLength(1);
    // Re-asserts the NULL and the date it read, so a re-date that landed since is not overwritten.
    expect(updates[0]?.sql).toMatch(/period_years IS NULL AND retain_until = \$4::timestamptz/);
    expect(updates[0]?.params).toEqual([
      T,
      "00000000-0000-7000-8000-00000000000a",
      9,
      erasureRetentionEndsAfter(9, ERASED),
    ]);
    // Only the rows a re-date moves.
    const read = captured.find((c) => /FROM meta\.subject_erasure_retentions/.test(c.sql));
    expect(read?.sql).toMatch(/action = 'delete'/);
    expect(read?.sql).toMatch(/status IN \('scheduled', 'failed'\) AND period_years IS NULL/);
  });

  it("writes nothing under --plan", async () => {
    const { conn, captured } = fakeConn(ROWS);
    const r = await runErasurePeriodBackfill({ ...options, plan: true }, {}, () => conn);
    expect(r.mode).toBe("plan");
    expect(r.recorded).toBe(1);
    expect(captured.some((c) => /^\s*UPDATE/.test(c.sql))).toBe(false);
  });

  it("counts a row that changed between the read and the write, and leaves it", async () => {
    const { conn } = fakeConn({ ...ROWS, updateCount: 0 });
    const r = await runErasurePeriodBackfill(options, {}, () => conn);
    expect(r.changed).toBe(1);
    expect(r.recorded).toBe(0);
    expect(r.tenants[0]?.changed).toEqual(["00000000-0000-7000-8000-00000000000a"]);
  });

  it("refuses an all-tenant run on a session RLS confines on the tenant list", async () => {
    const conn = {
      query: async () => ({ rows: [{ confined: true }], rowCount: 1 }),
      transaction: async () => {
        throw new Error("no transaction expected");
      },
      close: async () => undefined,
    } as unknown as PgConnection;
    const r = await runErasurePeriodBackfill({ ...options, tenant: null, allTenants: true }, {}, () => conn);
    expect(r).toMatchObject({ refusal: "read_confined", ok: false, examined: 0 });
  });
});
