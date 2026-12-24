import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import type { ClaimedTimer } from "@crossengin/workflow-worker";
import { describe, expect, it } from "vitest";

import type { ClaimRenewer } from "@crossengin/workflow-worker";

import {
  buildTimerClaimer,
  buildTimerProcessor,
  buildWorkflowTimerWorker,
  type TimerFiringEngine,
} from "./timer-worker.js";
import { currentWorkflowTenant } from "./workflow-tenant-scope.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const NOW = "2026-05-17T12:00:00.000Z";

function unexpected(failure: unknown): never {
  throw new Error(`unexpected tenant claim failure: ${JSON.stringify(failure)}`);
}

function claimStatement(capture: Array<{ sql: string; params: readonly unknown[] | undefined }>): {
  sql: string;
  params: readonly unknown[] | undefined;
} {
  const found = capture.find((c) => c.sql.includes("FOR UPDATE SKIP LOCKED"));
  if (found === undefined) throw new Error("no claim statement was issued");
  return found;
}

function claimRow(id = "wft_tim00001"): Record<string, unknown> {
  return {
    timer_id: id,
    instance_id: "00000000-0000-4000-8000-000000000123",
    tenant_id: TENANT,
    timer_name: "deadline",
    fire_at: "2026-05-17T11:59:00.000Z",
    transition_to_trigger: "escalate",
    claim_expires_at: "2026-05-17T12:00:30.000Z",
  };
}

function mockConn(
  rowsForClaim: readonly Record<string, unknown>[],
  capture?: Array<{ sql: string; params: readonly unknown[] | undefined }>,
): PgConnection {
  const conn: PgConnection = {
    query: (async (sql: string, params?: readonly unknown[]): Promise<PgQueryResult> => {
      if (capture !== undefined) capture.push({ sql, params });
      // Each poll lists the tenants it claims for, then claims per tenant under its context.
      if (/FROM [a-z_]+\.tenants WHERE status/.test(sql))
        return { rows: [{ id: TENANT }], rowCount: 1 };
      if (sql.includes("set_config")) return { rows: [], rowCount: 1 };
      // The pre-start reaffirmation: the claim this fake handed out is still this worker's.
      if (sql.includes("SET claim_expires_at = $3"))
        return { rows: [], rowCount: rowsForClaim.length > 0 ? 1 : 0 };
      // The claim is the only statement that RETURNs rows.
      return sql.includes("RETURNING")
        ? { rows: rowsForClaim, rowCount: rowsForClaim.length }
        : { rows: [], rowCount: 0 };
    }) as PgConnection["query"],
    // Runs its callback: the release and renew run inside the row's tenant context now, and a fake
    // that discarded the callback would make both unobservable (ADR-0389).
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return conn;
}

function recordingEngine(): {
  engine: TimerFiringEngine;
  fired: Array<{ instanceId: string; nowMs: number }>;
} {
  const fired: Array<{ instanceId: string; nowMs: number }> = [];
  return {
    fired,
    engine: {
      fireDueTimersForInstance: async (instanceId, nowMs) => {
        fired.push({ instanceId, nowMs });
        return { firedTimerIds: ["wft_tim00001"], affectedInstanceIds: [instanceId] };
      },
    },
  };
}

describe("buildTimerClaimer", () => {
  it("claims via claimDueTimers (mapping rows) and passes the schema through", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const claimer = buildTimerClaimer(mockConn([claimRow()], capture), {
      schema: "tenant_wf",
      onTenantClaimFailed: unexpected,
    });
    const claimed = await claimer.claim({ workerId: "w", now: NOW, limit: 5, leaseMs: 30_000 });
    expect(claimed[0]?.timerId).toBe("wft_tim00001");
    // Tenants first, then that tenant's context, then a claim confined to it (ADR-0611): the
    // confined serving role sees no rows on an unscoped claim, so a fleet of one read empty forever.
    expect(capture[0]!.sql).toContain("FROM tenant_wf.tenants");
    expect(capture[1]!.sql).toContain("set_config('app.current_tenant_id'");
    expect(capture[1]!.params).toEqual([TENANT]);
    const claim = claimStatement(capture);
    expect(claim.sql).toContain("tenant_wf.workflow_timers");
    expect(claim.sql).toContain("AND tenant_id = $5::uuid");
    expect(claim.params?.[4]).toBe(TENANT);
  });

  it("releases via releaseTimerClaim", async () => {
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    await buildTimerClaimer(mockConn([], capture), { onTenantClaimFailed: unexpected }).release({
      timerId: "wft_tim00001",
      workerId: "w",
      tenantId: "00000000-0000-4000-8000-000000000001",
    });
    expect(capture[0]!.sql).toContain("set_config('app.current_tenant_id'");
    expect(capture[1]!.sql).toContain("SET claimed_by = NULL");
  });
});

describe("buildTimerProcessor", () => {
  it("fires the claimed timer's instance from the log at the injected clock", async () => {
    const { engine, fired } = recordingEngine();
    const processor = buildTimerProcessor(engine, { now: () => new Date(NOW) });
    const timer: ClaimedTimer = {
      timerId: "wft_tim00001",
      instanceId: "inst-123",
      tenantId: TENANT,
      timerName: "deadline",
      fireAt: "2026-05-17T11:59:00.000Z",
      transitionToTrigger: null,
      claimExpiresAt: "2026-05-17T12:00:30.000Z",
    };
    await processor.process(timer);
    expect(fired).toEqual([{ instanceId: "inst-123", nowMs: Date.parse(NOW) }]);
  });

  it("fires inside the timer's own tenant scope, so the engine's reads are scoped (ADR-0611)", async () => {
    const seen: Array<string | null> = [];
    const processor = buildTimerProcessor(
      {
        fireDueTimersForInstance: async (instanceId) => {
          seen.push(currentWorkflowTenant());
          return { firedTimerIds: [], affectedInstanceIds: [instanceId] };
        },
      },
      { now: () => new Date(NOW) },
    );
    await processor.process({
      timerId: "wft_tim00001",
      instanceId: "inst-123",
      tenantId: TENANT,
      timerName: "deadline",
      fireAt: "2026-05-17T11:59:00.000Z",
      transitionToTrigger: null,
      claimExpiresAt: "2026-05-17T12:00:30.000Z",
    });
    expect(seen).toEqual([TENANT]);
    expect(currentWorkflowTenant()).toBeNull();
  });
});

describe("buildTimerProcessor — lease renewal during a slow fire", () => {
  it("heartbeats the claim while the fire is in flight", async () => {
    const renews: string[] = [];
    const renewer: ClaimRenewer = {
      renew: async ({ timerId }) => {
        renews.push(timerId);
        return true;
      },
    };
    // Sleep gate the test controls, so we can drive exactly one heartbeat mid-fire.
    let releaseSleep!: () => void;
    const sleep = (): Promise<void> => new Promise((r) => (releaseSleep = r));

    // A fire that blocks until we let it finish — the "slow" advance.
    let finishFire!: () => void;
    const engine: TimerFiringEngine = {
      fireDueTimersForInstance: () =>
        new Promise((r) => (finishFire = () => r({ firedTimerIds: [], affectedInstanceIds: [] }))),
    };

    const processor = buildTimerProcessor(engine, {
      now: () => new Date(NOW),
      renewal: { renewer, workerId: "worker-A", intervalMs: 50, sleep },
    });

    const done = processor.process({
      timerId: "wft_tim00001",
      instanceId: "inst-1",
      tenantId: TENANT,
      timerName: "deadline",
      fireAt: "2026-05-17T11:59:00.000Z",
      transitionToTrigger: null,
      claimExpiresAt: "2026-05-17T12:00:30.000Z",
    });

    releaseSleep(); // fire still running → one heartbeat renews the claim
    await new Promise((r) => setTimeout(r, 0));
    expect(renews).toEqual(["wft_tim00001"]);

    finishFire();
    releaseSleep(); // unpark the heartbeat so it observes completion + stops
    await done;
  });
});

describe("buildWorkflowTimerWorker — end to end", () => {
  it("runOnce claims a due timer and fires its instance (claim → process → fire)", async () => {
    const { engine, fired } = recordingEngine();
    const worker = buildWorkflowTimerWorker({
      conn: mockConn([claimRow()]),
      engine,
      workerId: "worker-A",
      now: () => new Date(NOW),
      onTenantClaimFailed: unexpected,
    });
    const result = await worker.runOnce();
    expect(result.claimed).toBe(1);
    expect(result.succeeded).toEqual(["wft_tim00001"]);
    // The claimed timer's instance was advanced from the log.
    expect(fired).toEqual([
      { instanceId: "00000000-0000-4000-8000-000000000123", nowMs: Date.parse(NOW) },
    ]);
  });

  it("reaffirms the claim under the timer's tenant before firing, and skips a timer it lost", async () => {
    const { engine, fired } = recordingEngine();
    const capture: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const base = mockConn([claimRow()], capture);
    // Another worker took the timer between the claim and its turn in the batch.
    const conn: PgConnection = {
      ...base,
      query: (async (sql: string, params?: readonly unknown[]) =>
        sql.includes("SET claim_expires_at = $3")
          ? (capture.push({ sql, params }), { rows: [], rowCount: 0 })
          : base.query(sql, params)) as PgConnection["query"],
      transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> =>
        fn(conn)) as PgConnection["transaction"],
    };
    const worker = buildWorkflowTimerWorker({
      conn,
      engine,
      workerId: "worker-A",
      now: () => new Date(NOW),
      onTenantClaimFailed: unexpected,
    });
    const result = await worker.runOnce();
    expect(result.skipped).toEqual([{ timerId: "wft_tim00001", reason: "lease_lost" }]);
    expect(fired).toEqual([]);
    const renew = capture.find((c) => c.sql.includes("SET claim_expires_at = $3"))!;
    expect(renew.params).toEqual(["wft_tim00001", "worker-A", "2026-05-17T12:00:30.000Z", TENANT]);
  });

  it("reports an empty poll when the queue is drained", async () => {
    const { engine } = recordingEngine();
    const worker = buildWorkflowTimerWorker({
      conn: mockConn([]),
      engine,
      workerId: "w",
      now: () => new Date(NOW),
      onTenantClaimFailed: unexpected,
    });
    expect((await worker.runOnce()).claimed).toBe(0);
  });
});
