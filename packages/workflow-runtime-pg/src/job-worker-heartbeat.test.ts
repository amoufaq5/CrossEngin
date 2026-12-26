import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import {
  buildJobWorkerHeartbeat,
  forgetJobWorkerHeartbeat,
  HEARTBEAT_STALE_BEATS,
  liveJobWorker,
  recordJobWorkerHeartbeat,
} from "./job-worker-heartbeat.js";

interface Call {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** A fake that runs its transaction callback and records every statement (ADR-0389's lesson). */
function fake(rows: (sql: string) => readonly Record<string, unknown>[] = () => []): {
  conn: PgConnection;
  calls: Call[];
} {
  const calls: Call[] = [];
  const conn: PgConnection = {
    async query<T>(sql: string, params: readonly unknown[] = []): Promise<PgQueryResult<T>> {
      assertBindArity(sql, params);
      calls.push({ sql, params });
      const r = rows(sql) as unknown as T[];
      return { rows: r, rowCount: r.length };
    },
    async transaction<T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> {
      return fn(conn);
    },
    async close() {},
  } as PgConnection;
  return { conn, calls };
}

const BEAT = { workerId: "api-1:4242", jobIds: ["erp-core-payment-gateway-sync"], beatEveryMs: 30_000 };

describe("recordJobWorkerHeartbeat", () => {
  it("upserts the worker's row on the database clock and sweeps day-old rows in one transaction", async () => {
    const { conn, calls } = fake();
    await recordJobWorkerHeartbeat(conn, BEAT);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.sql).toContain("INSERT INTO meta.job_worker_heartbeats");
    expect(calls[0]!.sql).toContain("ON CONFLICT (worker_id) DO UPDATE");
    expect(calls[0]!.sql).toContain("beat_at = now()");
    expect(calls[0]!.params).toEqual(["api-1:4242", ["erp-core-payment-gateway-sync"], 30_000]);
    expect(calls[1]!.sql).toContain("DELETE FROM meta.job_worker_heartbeats WHERE beat_at <");
    // No tenant context: the table is platform-wide.
    expect(calls.some((c) => c.sql.includes("set_config"))).toBe(false);
  });

  it("refuses a worker id or a cadence the table would refuse", async () => {
    const { conn } = fake();
    await expect(recordJobWorkerHeartbeat(conn, { ...BEAT, workerId: "a b" })).rejects.toThrow(
      /worker id/,
    );
    await expect(recordJobWorkerHeartbeat(conn, { ...BEAT, beatEveryMs: 500 })).rejects.toThrow(
      /cadence/,
    );
    await expect(
      recordJobWorkerHeartbeat(conn, BEAT, { schema: "bad schema" }),
    ).rejects.toThrow(/schema/);
  });
});

describe("liveJobWorker", () => {
  it("asks for a worker executing the job whose last beat is within three of its own beats", async () => {
    const { conn, calls } = fake(() => [
      { worker_id: "api-2:7", beat_at: new Date("2026-12-26T10:00:00Z"), age_ms: "4100" },
    ]);
    const w = await liveJobWorker(conn, "erp-core-payment-gateway-sync", {
      excludeWorkerId: "api-1:4242",
    });
    expect(w).toEqual({ workerId: "api-2:7", beatAt: "2026-12-26T10:00:00.000Z", ageMs: 4100 });
    expect(calls[0]!.sql).toContain("$1 = ANY (job_ids)");
    expect(calls[0]!.sql).toContain("now() - ($3::integer * beat_every_ms");
    expect(calls[0]!.params).toEqual([
      "erp-core-payment-gateway-sync",
      "api-1:4242",
      HEARTBEAT_STALE_BEATS,
    ]);
  });

  it("answers null when no worker beats recently enough", async () => {
    const { conn } = fake(() => []);
    expect(await liveJobWorker(conn, "x")).toBeNull();
  });
});

describe("buildJobWorkerHeartbeat", () => {
  it("writes at most once per cadence however often the poll loop calls it", async () => {
    const { conn, calls } = fake();
    let now = 1_000_000;
    const hb = buildJobWorkerHeartbeat({ conn, beat: BEAT, onError: () => {}, nowMs: () => now });
    await hb.beat();
    await hb.beat();
    now += 29_999;
    await hb.beat();
    expect(calls.filter((c) => c.sql.startsWith("INSERT"))).toHaveLength(1);
    now += 1;
    await hb.beat();
    expect(calls.filter((c) => c.sql.startsWith("INSERT"))).toHaveLength(2);
  });

  it("retries a failed beat on the next turn and never throws into the poll loop", async () => {
    let fail = true;
    const errors: unknown[] = [];
    const calls: string[] = [];
    const conn = {
      async query(sql: string) {
        calls.push(sql);
        if (fail && sql.startsWith("INSERT")) throw new Error("down");
        return { rows: [], rowCount: 0 };
      },
      async transaction<T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> {
        return fn(conn as unknown as PgConnection);
      },
      async close() {},
    } as unknown as PgConnection;
    const hb = buildJobWorkerHeartbeat({ conn, beat: BEAT, onError: (e) => errors.push(e), nowMs: () => 5 });
    await hb.beat();
    expect(errors).toHaveLength(1);
    fail = false;
    await hb.beat();
    expect(calls.filter((c) => c.startsWith("INSERT"))).toHaveLength(2);
  });

  it("deletes its row when it stops, and beats no more", async () => {
    const { conn, calls } = fake();
    const hb = buildJobWorkerHeartbeat({ conn, beat: BEAT, onError: () => {}, nowMs: () => 1 });
    await hb.stop();
    await hb.beat();
    expect(calls.map((c) => c.sql.split(" ")[0])).toEqual(["DELETE"]);
    expect(calls[0]!.params).toEqual(["api-1:4242"]);
  });

  it("forgetJobWorkerHeartbeat deletes by worker id", async () => {
    const { conn, calls } = fake();
    await forgetJobWorkerHeartbeat(conn, "api-1:4242");
    expect(calls[0]!.sql).toBe("DELETE FROM meta.job_worker_heartbeats WHERE worker_id = $1");
  });
});
