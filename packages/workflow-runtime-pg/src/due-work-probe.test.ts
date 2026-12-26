import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import { claimDueActivities } from "./activity-claim.js";
import {
  DEFINITION_FINGERPRINT_FUNCTION,
  DUE_WORK_FUNCTION,
  DUE_WORK_KINDS,
  DUE_WORK_PREDICATES,
  EXPECTED_PROBE_BODIES,
  WORK_PROBE_FUNCTIONS_SQL,
  dueWorkTenantSource,
  formatWorkProbeAvailability,
  listTenantsWithDueWork,
  probeWorkProbeFunctions,
  readDefinitionFingerprints,
} from "./due-work-probe.js";
import { reapCancelledJobRuns } from "./job-cancellation.js";
import { claimDueJobs } from "./job-claim.js";
import { claimDueTimers } from "./timer-claim.js";

const T = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function recording(
  answer: (sql: string, params: readonly unknown[] | undefined) => PgQueryResult = () => ({
    rows: [],
    rowCount: 0,
  }),
): { conn: PgConnection; sql: string[] } {
  const sql: string[] = [];
  const conn: PgConnection = {
    query: (async (text: string, params?: readonly unknown[]) => {
      sql.push(text);
      return answer(text, params);
    }) as PgConnection["query"],
    transaction: (async <R>(fn: (tx: PgConnection) => Promise<R>): Promise<R> =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, sql };
}

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();
/** A probe predicate as the claim spells it: no table alias, `$1::timestamptz` for `p_now`. */
const asClaimSpells = (predicate: string): string =>
  squash(predicate.replace(/\b[rwa]\./g, "").replace(/p_now/g, "$1::timestamptz"));

describe("the due-work probe's predicates are the claims' own (ADR-0623)", () => {
  const now = "2026-12-25T00:00:00.000Z";
  it("job: the claim's due predicate, before the per-poll filters", async () => {
    const { conn, sql } = recording();
    await claimDueJobs(conn, { workerId: "w", now, tenantId: T(1) });
    expect(squash(sql.join("\n"))).toContain(asClaimSpells(DUE_WORK_PREDICATES.job));
  });
  it("job reap: the cancellation reaper's predicate", async () => {
    const { conn, sql } = recording();
    // Without a tenant: the per-tenant form splices its predicate between two conjuncts.
    await reapCancelledJobRuns(conn, { now });
    expect(squash(sql.join("\n"))).toContain(asClaimSpells(DUE_WORK_PREDICATES.job_reap));
  });
  it("timer: claimDueTimers' predicate", async () => {
    const { conn, sql } = recording();
    await claimDueTimers(conn, { workerId: "w", now, tenantId: T(1) });
    expect(squash(sql.join("\n"))).toContain(asClaimSpells(DUE_WORK_PREDICATES.timer));
  });
  it("activity: claimDueActivities' predicate", async () => {
    const { conn, sql } = recording();
    await claimDueActivities(conn, { workerId: "w", now, tenantId: T(1) });
    expect(squash(sql.join("\n"))).toContain(asClaimSpells(DUE_WORK_PREDICATES.activity));
  });
  it("the function body carries every predicate, and both job arms", () => {
    for (const p of Object.values(DUE_WORK_PREDICATES)) {
      expect(EXPECTED_PROBE_BODIES.dueWork).toContain(p);
    }
    for (const kind of DUE_WORK_KINDS) expect(EXPECTED_PROBE_BODIES.dueWork).toContain(`'${kind}'`);
  });
});

describe("WORK_PROBE_FUNCTIONS_SQL", () => {
  it("defines both functions SECURITY DEFINER with a pinned search_path and no PUBLIC execute", () => {
    const sql = WORK_PROBE_FUNCTIONS_SQL;
    expect(sql.match(/STABLE SECURITY DEFINER/g)).toHaveLength(2);
    expect(sql.match(/SET search_path = pg_catalog, pg_temp/g)).toHaveLength(2);
    expect(sql).toContain(
      `REVOKE ALL ON FUNCTION ${DUE_WORK_FUNCTION}(text, timestamptz) FROM PUBLIC`,
    );
    expect(sql).toContain(
      `REVOKE ALL ON FUNCTION ${DEFINITION_FINGERPRINT_FUNCTION}() FROM PUBLIC`,
    );
    // The body Postgres stores is exactly what the availability probe compares against.
    expect(sql).toContain(`$fn$${EXPECTED_PROBE_BODIES.dueWork}$fn$`);
    expect(sql).toContain(`$fn$${EXPECTED_PROBE_BODIES.fingerprints}$fn$`);
  });
  it("names every table schema-qualified, so the pinned search_path cannot redirect one", () => {
    const tables = [...WORK_PROBE_FUNCTIONS_SQL.matchAll(/\bFROM\s+([a-z_.]+)/g)].map((m) => m[1]);
    expect(tables.length).toBeGreaterThan(4);
    for (const t of tables) expect(t).toMatch(/^meta\./);
  });
  it("returns tenant ids and digests only — no column of the work itself", () => {
    expect(WORK_PROBE_FUNCTIONS_SQL).toContain("RETURNS SETOF uuid");
    expect(WORK_PROBE_FUNCTIONS_SQL).toContain("RETURNS TABLE (tenant_id uuid, fingerprint text)");
  });
});

describe("probeWorkProbeFunctions", () => {
  const row = (
    which: string,
    present: boolean,
    executable: boolean | null,
    body: string | null,
  ) => ({
    which,
    present,
    executable,
    body,
  });
  it("answers available for a present, executable function with the expected body", async () => {
    const { conn } = recording(() => ({
      rows: [
        row("dueWork", true, true, EXPECTED_PROBE_BODIES.dueWork),
        row("fingerprints", true, true, EXPECTED_PROBE_BODIES.fingerprints),
      ],
      rowCount: 2,
    }));
    expect(await probeWorkProbeFunctions(conn)).toEqual({
      dueWork: "available",
      fingerprints: "available",
    });
  });
  it("tells absent, not executable and stale apart", async () => {
    const { conn } = recording(() => ({
      rows: [
        row("dueWork", true, true, "\nBEGIN RETURN; END\n"),
        row("fingerprints", true, false, "x"),
      ],
      rowCount: 2,
    }));
    expect(await probeWorkProbeFunctions(conn)).toEqual({
      dueWork: "stale",
      fingerprints: "not_executable",
    });
    const { conn: none } = recording(() => ({
      rows: [row("dueWork", false, null, null), row("fingerprints", false, null, null)],
      rowCount: 2,
    }));
    expect(await probeWorkProbeFunctions(none)).toEqual({
      dueWork: "absent",
      fingerprints: "absent",
    });
  });
  it("answers unreadable, never throws, when the catalog read fails", async () => {
    const { conn } = recording(() => {
      throw new Error("connection reset");
    });
    expect(await probeWorkProbeFunctions(conn)).toEqual({
      dueWork: "unreadable",
      fingerprints: "unreadable",
    });
  });
  it("says at boot which path the workers take", () => {
    expect(
      formatWorkProbeAvailability({ dueWork: "available", fingerprints: "available" }),
    ).toMatch(/only tenants with due work/);
    expect(formatWorkProbeAvailability({ dueWork: "absent", fingerprints: "stale" })).toMatch(
      /visit every tenant on every pass.*re-reads every tenant's definitions/,
    );
  });
  it("names only the readers this process mounts (ADR-0632)", () => {
    const both = { dueWork: "available", fingerprints: "available" } as const;
    expect(
      formatWorkProbeAvailability(both, { workers: false, drain: true, definitions: false }),
    ).toBe(
      "[workflow] the notification drain visits only tenants with due work (one statement per pass)",
    );
    const line = formatWorkProbeAvailability(both, {
      workers: true,
      drain: true,
      definitions: true,
    });
    expect(line).toMatch(/the workers and the notification drain visit only/);
    expect(line).toMatch(/definition changes are detected/);
  });
});

describe("dueWorkTenantSource", () => {
  it("answers the probe's tenants in order", async () => {
    const { conn, sql } = recording((text) =>
      text.includes(DUE_WORK_FUNCTION)
        ? { rows: [{ t: T(2) }, { t: T(5) }], rowCount: 2 }
        : { rows: [], rowCount: 0 },
    );
    const source = dueWorkTenantSource(conn, "timer", { onProbeFailed: () => undefined });
    expect(await source("2026-12-25T00:00:00.000Z")).toEqual([T(2), T(5)]);
    expect(sql).toHaveLength(1);
  });
  it("falls back to every tenant for that poll when the probe fails, and says so", async () => {
    const failures: unknown[] = [];
    const { conn } = recording((text) => {
      if (text.includes(DUE_WORK_FUNCTION)) throw new Error("function does not exist");
      return { rows: [{ id: T(1) }, { id: T(2) }, { id: T(3) }], rowCount: 3 };
    });
    const source = dueWorkTenantSource(conn, "job", { onProbeFailed: (e) => failures.push(e) });
    expect(await source("2026-12-25T00:00:00.000Z")).toEqual([T(1), T(2), T(3)]);
    expect(failures).toHaveLength(1);
  });
  it("refuses an id that is not a tenant uuid rather than claiming under it", async () => {
    const { conn } = recording(() => ({ rows: [{ t: "not-a-uuid" }], rowCount: 1 }));
    await expect(listTenantsWithDueWork(conn, "job", "2026-12-25T00:00:00.000Z")).rejects.toThrow();
  });
});

describe("readDefinitionFingerprints", () => {
  it("reads the platform scope as null", async () => {
    const { conn } = recording(() => ({
      rows: [
        { tenant_id: null, fingerprint: "aa" },
        { tenant_id: T(1), fingerprint: "bb" },
      ],
      rowCount: 2,
    }));
    expect(await readDefinitionFingerprints(conn)).toEqual([
      { tenantId: null, fingerprint: "aa" },
      { tenantId: T(1), fingerprint: "bb" },
    ]);
  });
});
