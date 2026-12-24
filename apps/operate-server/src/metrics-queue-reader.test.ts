import type { PgConnection } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it, vi } from "vitest";

import { QueueGaugeScheduler, readQueueSnapshot } from "./metrics-queue-reader.js";

const T1 = "00000000-0000-4000-8000-000000000001";
const T2 = "00000000-0000-4000-8000-000000000002";
const T3 = "00000000-0000-4000-8000-000000000003";

interface Recorded {
  readonly sql: string;
  readonly params: readonly unknown[];
  readonly tenant: string | null;
}

/**
 * A fake that models the two facts the reader branches on: whether row security confines the
 * session, and, when it does, that a count outside a tenant's context sees nothing.
 */
function fakeConn(opts: {
  confined: boolean;
  tenants: readonly string[];
  /** Per tenant: rows of `{kind, status, n}`. */
  counts: Readonly<Record<string, readonly { kind: string; status: string; n: string }[]>>;
}): { conn: PgConnection; recorded: Recorded[] } {
  const recorded: Recorded[] = [];
  const answer = (sql: string, params: readonly unknown[], tenant: string | null): { rows: unknown[]; rowCount: number } => {
    assertBindArity(sql, params);
    recorded.push({ sql, params, tenant });
    if (sql.includes("row_security_active")) {
      return { rows: [{ jobs: opts.confined, dispatches: opts.confined }], rowCount: 1 };
    }
    if (sql.includes(".tenants")) {
      const limit = Number(params[0]);
      return { rows: opts.tenants.slice(0, limit).map((id) => ({ id })), rowCount: 0 };
    }
    if (sql.includes("count(*)")) {
      if (tenant === null) {
        if (opts.confined) return { rows: [], rowCount: 0 };
        // Unconfined: one aggregate over every tenant.
        const merged = new Map<string, number>();
        for (const rows of Object.values(opts.counts)) {
          for (const r of rows) merged.set(`${r.kind}|${r.status}`, (merged.get(`${r.kind}|${r.status}`) ?? 0) + Number(r.n));
        }
        return {
          rows: [...merged].map(([k, n]) => ({ kind: k.split("|")[0], status: k.split("|")[1], n: String(n) })),
          rowCount: 0,
        };
      }
      expect(params[0]).toBe(tenant);
      return { rows: [...(opts.counts[tenant] ?? [])], rowCount: 0 };
    }
    if (sql.includes("set_config")) return { rows: [], rowCount: 0 };
    throw new Error(`unexpected statement: ${sql}`);
  };
  const conn: PgConnection = {
    query: async (sql, params) => answer(sql, params ?? [], null) as never,
    transaction: async (fn) => {
      let tenant: string | null = null;
      const tx: PgConnection = {
        query: async (sql, params) => {
          if (sql.includes("set_config")) tenant = String((params ?? [])[0]);
          return answer(sql, params ?? [], tenant) as never;
        },
        transaction: () => Promise.reject(new Error("nested")),
        withAdvisoryLock: () => Promise.reject(new Error("unused")),
        close: () => Promise.resolve(),
      };
      return fn(tx);
    },
    withAdvisoryLock: () => Promise.reject(new Error("unused")),
    close: () => Promise.resolve(),
  };
  return { conn, recorded };
}

const COUNTS = {
  [T1]: [
    { kind: "job", status: "pending", n: "3" },
    { kind: "dispatch", status: "queued", n: "2" },
  ],
  [T2]: [
    { kind: "job", status: "pending", n: "1" },
    { kind: "job", status: "dead-lettered", n: "4" },
    { kind: "dispatch", status: "sending", n: "1" },
  ],
};

describe("readQueueSnapshot", () => {
  it("reads one platform-wide aggregate when row security does not confine the session", async () => {
    const { conn, recorded } = fakeConn({ confined: false, tenants: [T1, T2], counts: COUNTS });
    const s = await readQueueSnapshot({ conn, nowMs: () => 5 });
    expect(s).toEqual({
      mode: "aggregate",
      complete: true,
      tenantsRead: 0,
      jobs: { pending: 4, running: 0, "dead-lettered": 4 },
      dispatches: { queued: 2, rendering: 0, rendered: 0, sending: 1 },
      readAtMs: 5,
    });
    expect(recorded.some((r) => r.sql.includes(".tenants"))).toBe(false);
  });

  it("counts each tenant under its own context when the session is confined, and sums", async () => {
    const { conn, recorded } = fakeConn({ confined: true, tenants: [T1, T2], counts: COUNTS });
    const s = await readQueueSnapshot({ conn });
    expect(s.mode).toBe("per_tenant");
    expect(s.complete).toBe(true);
    expect(s.tenantsRead).toBe(2);
    expect(s.jobs).toEqual({ pending: 4, running: 0, "dead-lettered": 4 });
    expect(s.dispatches).toEqual({ queued: 2, rendering: 0, rendered: 0, sending: 1 });
    // Every count ran inside a tenant context and named that tenant beside the policy.
    const countStatements = recorded.filter((r) => r.sql.includes("count(*)"));
    expect(countStatements.map((r) => r.tenant)).toEqual([T1, T2]);
    for (const r of countStatements) expect(r.sql).toContain("tenant_id = $1::uuid");
  });

  it("says when a per-tenant read stopped at its ceiling", async () => {
    const { conn } = fakeConn({ confined: true, tenants: [T1, T2, T3], counts: COUNTS });
    const s = await readQueueSnapshot({ conn, maxTenants: 2 });
    expect(s.complete).toBe(false);
    expect(s.tenantsRead).toBe(2);
  });

  it("refuses an unreadable confinement verdict rather than taking the branch whose answer is 0", async () => {
    const conn: PgConnection = {
      query: async () => ({ rows: [{ jobs: "t", dispatches: null }], rowCount: 1 }) as never,
      transaction: () => Promise.reject(new Error("unused")),
      withAdvisoryLock: () => Promise.reject(new Error("unused")),
      close: () => Promise.resolve(),
    };
    await expect(readQueueSnapshot({ conn })).rejects.toThrow(/no boolean verdict/);
  });

  it("refuses a schema that is not an identifier", async () => {
    const { conn } = fakeConn({ confined: false, tenants: [], counts: {} });
    await expect(readQueueSnapshot({ conn, schema: "meta; drop" })).rejects.toThrow(/invalid schema/);
  });
});

describe("QueueGaugeScheduler", () => {
  it("hands a snapshot on and reports a failed read through onError", async () => {
    const { conn } = fakeConn({ confined: false, tenants: [], counts: {} });
    const onSnapshot = vi.fn();
    const onError = vi.fn();
    await new QueueGaugeScheduler({ conn, onSnapshot, onError }).runOnce();
    expect(onSnapshot).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    const broken: PgConnection = { ...conn, query: () => Promise.reject(new Error("down")) };
    await new QueueGaugeScheduler({ conn: broken, onSnapshot, onError }).runOnce();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
