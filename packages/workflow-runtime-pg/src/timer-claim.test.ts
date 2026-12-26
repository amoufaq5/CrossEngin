import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import {
  claimDueTimers,
  claimDueTimersPerTenant,
  releaseTimerClaim,
  renewTimerClaim,
} from "./timer-claim.js";
import { SET_TENANT_CONTEXT_SQL } from "./tenant-context.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const NOW = "2026-05-17T12:00:00.000Z";

function mockConnection(
  rows: readonly Record<string, unknown>[],
  capture?: Array<{ sql: string; params: readonly unknown[] | undefined }>,
): PgConnection {
  const conn: PgConnection = {
    query: (async (sql: string, params?: readonly unknown[]): Promise<PgQueryResult> => {
      // The tenant context is recorded nowhere else, so it is kept out of `capture[0]` by design and
      // asserted separately; the claim statements stay at the index the claim tests read.
      if (sql === SET_TENANT_CONTEXT_SQL) {
        contexts.push(String(params?.[0]));
        return { rows: [], rowCount: 1 };
      }
      if (capture !== undefined) capture.push({ sql, params });
      return { rows, rowCount: rows.length };
    }) as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return conn;
}

const contexts: string[] = [];

describe("claimDueTimers", () => {
  const timerRow = {
    timer_id: "wft_tim00001",
    // `meta.workflow_instances.instance_id`, joined in — the engine resolves by this TEXT id, and
    // handing back the timer row's UUID made every claim a silent no-op.
    instance_id: "wfi_inst0001",
    tenant_id: TENANT,
    timer_name: "approval_deadline",
    fire_at: "2026-05-17T11:59:00.000Z",
    transition_to_trigger: "escalate",
    claim_expires_at: "2026-05-17T12:00:30.000Z",
  };

  it("claims with FOR UPDATE SKIP LOCKED over due scheduled timers, binding worker/now/limit", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const conn = mockConnection([timerRow], capture);
    const claimed = await claimDueTimers(conn, {
      workerId: "worker-A",
      now: NOW,
      limit: 5,
      leaseMs: 30_000,
    });

    const { sql, params } = capture[0]!;
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql).toContain("status = 'scheduled'");
    expect(sql).toContain("fire_at <= $1::timestamptz");
    // A lapsed lease is re-claimable.
    expect(sql).toContain(
      "claimed_by IS NULL OR claim_expires_at IS NULL OR claim_expires_at < $1",
    );
    expect(params?.[0]).toBe(NOW);
    expect(params?.[1]).toBe(5);
    expect(params?.[2]).toBe("worker-A");
    // Lease expiry = now + leaseMs, precomputed (not SQL interval math).
    expect(params?.[3]).toBe("2026-05-17T12:00:30.000Z");

    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({
      timerId: "wft_tim00001",
      tenantId: TENANT,
      timerName: "approval_deadline",
      transitionToTrigger: "escalate",
    });
  });

  it("joins meta.workflow_instances so the claimed id is the one the engine resolves", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const conn = mockConnection([timerRow], capture);
    const [c] = await claimDueTimers(conn, { workerId: "w", now: NOW });
    expect(capture[0]!.sql).toContain("meta.workflow_instances i");
    expect(capture[0]!.sql).toContain("i.id = t.instance_id");
    // `i.instance_id`, never `t.instance_id`: the timer row's column is the instances table's UUID
    // primary key, and `WorkflowInstanceIdResolver` matches the TEXT `instance_id` instead.
    expect(capture[0]!.sql).toContain("RETURNING t.timer_id, i.instance_id");
    expect(capture[0]!.sql).not.toContain("t.instance_id, t.tenant_id");
    expect(c?.instanceId).toBe("wfi_inst0001");
    expect(c?.instanceId).toMatch(/^wfi_[a-z0-9]{8,40}$/);
  });

  it("returns an empty batch when nothing is due (another worker took them / SKIP LOCKED)", async () => {
    expect(await claimDueTimers(mockConnection([]), { workerId: "w", now: NOW })).toEqual([]);
  });

  it("maps a null transition_to_trigger to null", async () => {
    const conn = mockConnection([{ ...timerRow, transition_to_trigger: null }]);
    const [c] = await claimDueTimers(conn, { workerId: "w", now: NOW });
    expect(c?.transitionToTrigger).toBeNull();
  });

  it("defaults limit + leaseMs and rejects invalid values", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    await claimDueTimers(mockConnection([], capture), { workerId: "w", now: NOW });
    expect(capture[0]!.params?.[1]).toBe(20); // default limit
    await expect(
      claimDueTimers(mockConnection([]), { workerId: "w", now: NOW, limit: 0 }),
    ).rejects.toThrow(/invalid limit/);
    await expect(
      claimDueTimers(mockConnection([]), { workerId: "w", now: NOW, leaseMs: -1 }),
    ).rejects.toThrow(/invalid leaseMs/);
  });

  it("rejects an unsafe schema identifier", async () => {
    await expect(
      claimDueTimers(mockConnection([]), { workerId: "w", now: NOW, schema: "meta; DROP" }),
    ).rejects.toThrow(/invalid schema/);
  });
});

describe("releaseTimerClaim", () => {
  it("clears the claim only for this worker + a still-scheduled timer, under its own tenant", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    contexts.length = 0;
    await releaseTimerClaim(mockConnection([], capture), {
      timerId: "wft_tim00001",
      workerId: "worker-A",
      tenantId: TENANT,
    });
    const { sql, params } = capture[0]!;
    expect(sql).toContain("SET claimed_by = NULL, claim_expires_at = NULL");
    expect(sql).toContain("claimed_by = $2 AND status = 'scheduled' AND tenant_id = $3::uuid");
    expect(params).toEqual(["wft_tim00001", "worker-A", TENANT]);
    expect(contexts).toEqual([TENANT]);
  });
});

describe("renewTimerClaim", () => {
  it("extends the lease only while still owned + scheduled, returning true on a row update", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    // one row updated ⇒ rowCount 1 ⇒ renewed
    contexts.length = 0;
    const renewed = await renewTimerClaim(mockConnection([{}], capture), {
      timerId: "wft_tim00001",
      workerId: "worker-A",
      tenantId: TENANT,
      now: NOW,
      leaseMs: 30_000,
    });
    expect(renewed).toBe(true);
    const { sql, params } = capture[0]!;
    expect(sql).toContain("SET claim_expires_at = $3::timestamptz");
    expect(sql).toContain("claimed_by = $2 AND status = 'scheduled' AND tenant_id = $4::uuid");
    expect(params).toEqual(["wft_tim00001", "worker-A", "2026-05-17T12:00:30.000Z", TENANT]);
    expect(contexts).toEqual([TENANT]);
  });

  it("returns false when the lease was lost (no row updated)", async () => {
    const lost = await renewTimerClaim(mockConnection([]), {
      timerId: "wft_tim00001",
      workerId: "worker-A",
      tenantId: TENANT,
      now: NOW,
    });
    expect(lost).toBe(false);
  });

  it("rejects an invalid leaseMs / schema", async () => {
    await expect(
      renewTimerClaim(mockConnection([]), {
        timerId: "t",
        workerId: "w",
        tenantId: TENANT,
        now: NOW,
        leaseMs: 0,
      }),
    ).rejects.toThrow(/invalid leaseMs/);
    await expect(
      renewTimerClaim(mockConnection([]), {
        timerId: "t",
        workerId: "w",
        tenantId: TENANT,
        now: NOW,
        schema: "x; DROP",
      }),
    ).rejects.toThrow(/invalid schema/);
  });
});

describe("claimDueTimers — confined to one tenant (ADR-0611)", () => {
  const OTHER = "00000000-0000-4000-8000-000000000002";
  const row = (tenantId: string): Record<string, unknown> => ({
    timer_id: "wft_tim00001",
    instance_id: "wfi_inst0001",
    tenant_id: tenantId,
    timer_name: "approval_deadline",
    fire_at: "2026-05-17T11:59:00.000Z",
    transition_to_trigger: null,
    claim_expires_at: "2026-05-17T12:00:30.000Z",
  });

  it("adds the tenant to the due predicate when one is named, bound as the fifth parameter", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    await claimDueTimers(mockConnection([row(TENANT)], capture), {
      workerId: "w",
      now: NOW,
      tenantId: TENANT,
    });
    expect(capture[0]!.sql).toContain("AND tenant_id = $5::uuid");
    expect(capture[0]!.params?.[4]).toBe(TENANT);
  });

  it("issues the unconfined form unchanged when no tenant is named", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    await claimDueTimers(mockConnection([], capture), { workerId: "w", now: NOW });
    expect(capture[0]!.sql).not.toContain("$5");
    expect(capture[0]!.params).toHaveLength(4);
  });

  it("refuses a malformed tenant id before any SQL", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    await expect(
      claimDueTimers(mockConnection([], capture), { workerId: "w", now: NOW, tenantId: "x'; --" }),
    ).rejects.toThrow(/invalid tenantId/);
    expect(capture).toHaveLength(0);
  });

  it("claims per tenant, each under its own context, and reports a failing tenant without losing the rest", async () => {
    contexts.length = 0;
    const failures: string[] = [];
    let call = 0;
    const base = mockConnection([]);
    const conn: PgConnection = {
      ...base,
      query: (async (sql: string, params?: readonly unknown[]) => {
        if (sql === SET_TENANT_CONTEXT_SQL) return base.query(sql, params);
        call += 1;
        if (params?.[4] === OTHER) throw new Error("boom");
        return { rows: [row(String(params?.[4]))], rowCount: 1 };
      }) as PgConnection["query"],
      transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> =>
        fn(conn)) as PgConnection["transaction"],
    };
    const result = await claimDueTimersPerTenant(conn, {
      workerId: "w",
      now: NOW,
      limit: 10,
      tenantIds: [TENANT, OTHER],
      onTenantClaimFailed: (f) => failures.push(f.tenantId),
    });
    expect(result.claimed.map((c) => c.tenantId)).toEqual([TENANT]);
    expect(failures).toEqual([OTHER]);
    expect(contexts).toEqual([TENANT, OTHER]);
    expect(call).toBe(2);
  });
});

describe("the held-definition filter (ADR-0640)", () => {
  it("claims only items whose instance's definition the engine holds, bound after the tenant", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    await claimDueTimers(mockConnection([], capture), {
      workerId: "w",
      now: NOW,
      tenantId: TENANT,
      heldDefinitionIds: ["wfd_a", "wfd_b"],
    });
    const { sql, params } = capture[0]!;
    const due = sql.slice(0, sql.indexOf("UPDATE"));
    expect(due).toContain("JOIN meta.workflow_definitions hd ON hd.id = hi.definition_id");
    expect(due).toContain("hi.id = workflow_timers.instance_id");
    expect(due).toContain("hd.definition_id = ANY($6::text[])");
    expect(params?.[4]).toBe(TENANT);
    expect(params?.[5]).toEqual(["wfd_a", "wfd_b"]);
  });

  it("binds at $5 without a tenant, and filters nothing when absent", async () => {
    const withIds: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    await claimDueTimers(mockConnection([], withIds), {
      workerId: "w",
      now: NOW,
      heldDefinitionIds: [],
    });
    expect(withIds[0]!.sql).toContain("ANY($5::text[])");
    expect(withIds[0]!.params).toHaveLength(5);
    const without: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    await claimDueTimers(mockConnection([], without), { workerId: "w", now: NOW });
    expect(without[0]!.sql).not.toContain("workflow_definitions");
    expect(without[0]!.params).toHaveLength(4);
  });

  it("passes through the per-tenant claim", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    await claimDueTimersPerTenant(mockConnection([], capture), {
      workerId: "w",
      now: NOW,
      tenantIds: [TENANT],
      onTenantClaimFailed: () => undefined,
      heldDefinitionIds: ["wfd_a"],
    });
    expect(capture[0]!.params?.[5]).toEqual(["wfd_a"]);
  });
});
