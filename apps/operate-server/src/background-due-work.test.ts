import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import {
  DUE_WORK_PREDICATES,
  JOB_FAILURE_LOOKBACK_HOURS,
  JOB_FAILURE_NOTICE_KEY_PREFIX,
} from "@crossengin/workflow-runtime-pg";
import { describe, expect, it } from "vitest";

import { PostgresAgentRunStore } from "./agent-runs.js";
import {
  AUTOMATION_NOTICE_TEMPLATES,
  AutomationNoticeScheduler,
  JOB_FAILURE_LOOKBACK_MS,
  PostgresFailedJobRunSource,
  type FailedJobRun,
} from "./automation-notices.js";
import { IntegrationsDrainScheduler } from "./integrations-wiring.js";
import { PostgresIntegrationStore } from "./integrations-store.js";
import { dueTenantSet, dueTenantSource } from "./notification-due-work.js";
import { DECLARED_SCHEDULE_LOOKBACK_MS } from "./report-declared-schedule.js";
import { DECLARED_SLOT_ABANDONED_AFTER_MS } from "./report-declared-store.js";
import type { ReportBuilderRunner } from "./report-builder-routes.js";
import {
  DECLARED_LOOKBACK_MS,
  DECLARED_REASK_AFTER_MS,
  ReportScheduleScheduler,
  nextDeclaredVisitMs,
  type DeclaredScheduleRunLike,
  type ReportScheduleRunnerDeps,
} from "./report-schedule-runner.js";
import { PostgresReportScheduleStore } from "./report-schedule-store.js";

const T = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function recording(answer: (sql: string) => PgQueryResult = () => ({ rows: [], rowCount: 0 })): {
  conn: PgConnection;
  sql: string[];
} {
  const sql: string[] = [];
  const conn: PgConnection = {
    query: (async (text: string) => {
      sql.push(text);
      return answer(text);
    }) as PgConnection["query"],
    transaction: (async <R>(fn: (tx: PgConnection) => Promise<R>): Promise<R> =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, sql };
}

const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

describe("the ADR-0640 due-work predicates are the passes' own reads", () => {
  it("job failure: the failed-run read's statuses, look-back and notice key", async () => {
    const { conn, sql } = recording();
    await new PostgresFailedJobRunSource(conn, () => undefined).unannounced(
      T(1),
      "2026-12-25T00:00:00.000Z",
      100,
    );
    const store = squash(sql.join("\n"));
    expect(store).toContain("r.status IN ('failed', 'dead-lettered')");
    expect(store).toContain("d.idempotency_key = $3 || r.run_id::text");
    expect(squash(DUE_WORK_PREDICATES.job_failure)).toContain(
      "r.status IN ('failed', 'dead-lettered')",
    );
    // The two constants the probe spells as literals are the sweep's own.
    expect(JOB_FAILURE_NOTICE_KEY_PREFIX).toBe(`${AUTOMATION_NOTICE_TEMPLATES.jobFailed}:`);
    expect(JOB_FAILURE_LOOKBACK_HOURS * 60 * 60 * 1000).toBe(JOB_FAILURE_LOOKBACK_MS);
    expect(DUE_WORK_PREDICATES.job_failure).toContain(
      `d.idempotency_key = '${JOB_FAILURE_NOTICE_KEY_PREFIX}' || r.run_id::text`,
    );
  });

  it("report schedule: PostgresReportScheduleStore.due's predicate", async () => {
    const { conn, sql } = recording();
    await new PostgresReportScheduleStore(conn, { onUnreadable: () => undefined }).due(
      T(1),
      "2026-12-25T00:00:00.000Z",
      20,
    );
    expect(squash(sql.join("\n"))).toContain("enabled AND next_run_at <= $2::timestamptz");
    expect(DUE_WORK_PREDICATES.report_schedule).toBe("s.enabled AND s.next_run_at <= p_now");
  });

  it("agent run: the scheduler's cadence test over max(started_at)", async () => {
    const { conn, sql } = recording();
    await new PostgresAgentRunStore(conn, { onUnreadable: () => undefined }).lastStarted(T(1));
    expect(squash(sql.join("\n"))).toContain("max(started_at) AS last_started");
    const p = squash(DUE_WORK_PREDICATES.agent_run);
    expect(p).toContain("a.status = 'active'");
    expect(p).toContain("a.instructions IS NOT NULL");
    expect(p).toContain("a.run_every_minutes IS NOT NULL");
    expect(p).toContain("r.started_at > p_now - make_interval(mins => a.run_every_minutes)");
  });

  it("webhook delivery: claimDue's two arms, compared against the later of both clocks", async () => {
    const { conn, sql } = recording();
    await new PostgresIntegrationStore(conn).claimDue(T(1), 10, 30_000);
    const store = squash(sql.join("\n"));
    expect(store).toContain(
      "(d.status IN ('pending', 'retrying') AND (d.next_retry_at IS NULL OR d.next_retry_at <= now()))",
    );
    expect(store).toContain("(d.status = 'delivering' AND d.claimed_until < now())");
    const p = squash(DUE_WORK_PREDICATES.webhook_delivery);
    expect(p).toContain(
      "(w.status IN ('pending', 'retrying') AND (w.next_retry_at IS NULL OR w.next_retry_at <= GREATEST(p_now, now())))",
    );
    expect(p).toContain("(w.status = 'delivering' AND w.claimed_until < GREATEST(p_now, now()))");
  });

  it("the declared-schedule constants restated in the scheduler are the runner's own", () => {
    expect(DECLARED_REASK_AFTER_MS).toBe(DECLARED_SLOT_ABANDONED_AFTER_MS);
    expect(DECLARED_LOOKBACK_MS).toBe(DECLARED_SCHEDULE_LOOKBACK_MS);
  });
});

describe("dueTenantSource / dueTenantSet", () => {
  it("narrows the base list to the probe's tenants, in the base's order", async () => {
    const { conn } = recording(() => ({ rows: [{ t: T(3) }, { t: T(1) }], rowCount: 2 }));
    const src = dueTenantSource({
      conn,
      kind: "agent_run",
      base: { activeTenantIds: () => [T(1), T(2), T(3)] },
      onProbeFailed: () => undefined,
    });
    expect(await src.activeTenantIds()).toEqual([T(1), T(3)]);
  });

  it("falls back to the whole base list when the probe fails, and says so", async () => {
    const { conn } = recording(() => {
      throw new Error("boom");
    });
    const failures: unknown[] = [];
    const src = dueTenantSource({
      conn,
      kind: "agent_run",
      base: { activeTenantIds: () => [T(1), T(2)] },
      onProbeFailed: (e) => failures.push(e),
    });
    expect(await src.activeTenantIds()).toEqual([T(1), T(2)]);
    expect(failures).toHaveLength(1);
    expect((await dueTenantSet(conn, "report_schedule", "2026-12-25T00:00:00Z")).ok).toBe(false);
  });
});

describe("the automation notice sweep reads failures only where the probe lists them", () => {
  it("skips the failed-run read for a tenant the probe does not list", async () => {
    const asked: string[] = [];
    const failures = {
      unannounced: (tenantId: string): Promise<readonly FailedJobRun[]> => {
        asked.push(tenantId);
        return Promise.resolve([]);
      },
    };
    const scheduler = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [T(1), T(2), T(3)] },
      notices: { record: () => Promise.resolve(true) },
      failures,
      dueFailureTenants: () => Promise.resolve(new Set([T(2)])),
      scan: null,
      onError: () => undefined,
    });
    await scheduler.tick();
    expect(asked).toEqual([T(2)]);
  });

  it("reads every tenant's failures when the probe could not answer", async () => {
    const asked: string[] = [];
    const scheduler = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [T(1), T(2)] },
      notices: { record: () => Promise.resolve(true) },
      failures: {
        unannounced: (tenantId: string) => (asked.push(tenantId), Promise.resolve([])),
      },
      dueFailureTenants: () => Promise.resolve(null),
      scan: null,
      onError: () => undefined,
    });
    await scheduler.tick();
    expect(asked).toEqual([T(1), T(2)]);
  });
});

describe("the webhook drain visits only the tenants with a delivery due", () => {
  it("passes the probe's set to drainAll, and null when the probe throws", async () => {
    const seen: (ReadonlySet<string> | null)[] = [];
    const service = {
      drainAll: (_onError: unknown, only: ReadonlySet<string> | null = null) => {
        seen.push(only);
        return Promise.resolve([]);
      },
    } as unknown as ConstructorParameters<typeof IntegrationsDrainScheduler>[0];
    const logs: string[] = [];
    const drain = new IntegrationsDrainScheduler(service, 5000, (l) => logs.push(l));
    drain.dueTenants = () => Promise.resolve(new Set([T(1)]));
    await drain.runOnce();
    drain.dueTenants = () => Promise.reject(new Error("down"));
    await drain.runOnce();
    drain.dueTenants = null;
    await drain.runOnce();
    expect(seen.map((s) => (s === null ? null : [...s]))).toEqual([[T(1)], null, null]);
    expect(logs.some((l) => l.includes("due-work probe failed"))).toBe(true);
  });
});

// ── The report scheduler ──────────────────────────────────────────────────────────────────────────

const NOW = new Date("2026-12-23T08:00:30Z");

function reportDeps(input: {
  readonly due: string[];
  readonly runnerFor: string[];
  readonly schedules: readonly { reportId: string; cron: string; timezone: string }[];
  now: () => Date;
}): ReportScheduleRunnerDeps {
  const runner = {
    declaredSchedules: () =>
      input.schedules.map((s) => ({
        reportId: s.reportId,
        schedule: { cron: s.cron, timezone: s.timezone },
      })),
  } as unknown as ReportBuilderRunner;
  return {
    schedules: {
      sweep: () => Promise.resolve(0),
      due: (tenantId: string) => (input.due.push(tenantId), Promise.resolve([])),
    },
    runnerFor: (tenantId: string) => (
      input.runnerFor.push(tenantId),
      Promise.resolve({ kind: "runner", runner })
    ),
    retentionDays: 30,
    now: input.now,
  } as unknown as ReportScheduleRunnerDeps;
}

describe("the report scheduler skips tenants with nothing owed (ADR-0640)", () => {
  it("reads saved schedules only for a tenant the probe lists, every tenant when it cannot answer", async () => {
    const due: string[] = [];
    const deps = reportDeps({ due, runnerFor: [], schedules: [], now: () => NOW });
    let answer: ReadonlySet<string> | null = new Set([T(2)]);
    const scheduler = new ReportScheduleScheduler({
      deps,
      tenants: { activeTenantIds: () => Promise.resolve([T(1), T(2), T(3)]) },
      dueSavedTenants: () => Promise.resolve(answer),
      onError: () => undefined,
    });
    await scheduler.tick();
    expect(due).toEqual([T(2)]);
    answer = null;
    await scheduler.tick();
    expect(due).toEqual([T(2), T(1), T(2), T(3)]);
  });

  it("asks a tenant with no declared schedules again only after the revalidation window or an invalidation", async () => {
    const runnerFor: string[] = [];
    const runs: string[] = [];
    let now = NOW;
    const deps = reportDeps({ due: [], runnerFor, schedules: [], now: () => now });
    const scheduler = new ReportScheduleScheduler({
      deps,
      tenants: { activeTenantIds: () => Promise.resolve([T(1)]) },
      dueSavedTenants: () => Promise.resolve(new Set<string>()),
      declared: { runTenant: (t) => (runs.push(t), Promise.resolve([])) },
      declaredRevalidateMs: 10 * 60 * 1000,
      onError: () => undefined,
    });
    await scheduler.tick();
    expect(runnerFor).toEqual([T(1)]);
    // No declared schedule: the runner is not even asked to run.
    expect(runs).toEqual([]);
    now = new Date(NOW.getTime() + 5 * 60 * 1000);
    await scheduler.tick();
    expect(runnerFor).toHaveLength(1);
    scheduler.invalidate(T(1));
    await scheduler.tick();
    expect(runnerFor).toHaveLength(2);
    now = new Date(NOW.getTime() + 16 * 60 * 1000);
    await scheduler.tick();
    expect(runnerFor).toHaveLength(3);
  });

  it("remembers nothing when the tenant's runner is unavailable, so the next tick asks again", async () => {
    const asked: string[] = [];
    const runs: string[] = [];
    const deps = {
      ...reportDeps({ due: [], runnerFor: [], schedules: [], now: () => NOW }),
      runnerFor: (tenantId: string) => (
        asked.push(tenantId),
        Promise.resolve({ kind: "unavailable" as const, reason: "gateway refused" })
      ),
    } as unknown as ReportScheduleRunnerDeps;
    const scheduler = new ReportScheduleScheduler({
      deps,
      tenants: { activeTenantIds: () => Promise.resolve([T(1)]) },
      dueSavedTenants: () => Promise.resolve(new Set<string>()),
      declared: { runTenant: (t) => (runs.push(t), Promise.resolve([])) },
      declaredRevalidateMs: 10 * 60 * 1000,
      onError: () => undefined,
    });
    await scheduler.tick();
    await scheduler.tick();
    expect(asked).toEqual([T(1), T(1)]);
    expect(runs).toEqual([]);
  });

  it("runs a tenant's declared schedules and then waits for the next slot", async () => {
    const runnerFor: string[] = [];
    const runs: string[] = [];
    let now = new Date("2026-12-23T08:00:30Z");
    const schedules = [{ reportId: "daily", cron: "0 8 * * *", timezone: "UTC" }];
    const deps = reportDeps({ due: [], runnerFor, schedules, now: () => now });
    const scheduler = new ReportScheduleScheduler({
      deps,
      tenants: { activeTenantIds: () => Promise.resolve([T(1)]) },
      declared: {
        runTenant: (t) => {
          runs.push(t);
          return Promise.resolve([
            {
              tenantId: t,
              reportId: "daily",
              slot: "2026-12-23T08:00:00.000Z",
              claimedElsewhere: false,
              retaken: false,
              notified: 1,
              alreadyNotified: 0,
              suppressed: 0,
              notPeople: 0,
              refused: 0,
              stored: 0,
              webhooksQueued: 0,
              channelRefusals: [],
            },
          ]);
        },
      },
      declaredRevalidateMs: 60 * 60 * 1000,
      onError: () => undefined,
    });
    await scheduler.tick();
    expect(runs).toHaveLength(1);
    now = new Date("2026-12-23T08:30:30Z");
    await scheduler.tick();
    expect(runs).toHaveLength(1);
    // Past the revalidation window the tenant is asked again, as before the memo.
    now = new Date("2026-12-23T09:01:00Z");
    await scheduler.tick();
    expect(runs).toHaveLength(2);
  });

  it("forgets the memo when the declared runner throws, so the next tick asks again", async () => {
    const runs: string[] = [];
    let fail = true;
    const deps = reportDeps({
      due: [],
      runnerFor: [],
      schedules: [{ reportId: "r", cron: "0 8 * * *", timezone: "UTC" }],
      now: () => NOW,
    });
    const errors: unknown[] = [];
    const scheduler = new ReportScheduleScheduler({
      deps,
      tenants: { activeTenantIds: () => Promise.resolve([T(1)]) },
      declared: {
        runTenant: (t) => {
          runs.push(t);
          return fail ? Promise.reject(new Error("x")) : Promise.resolve([]);
        },
      },
      declaredRevalidateMs: 60 * 60 * 1000,
      onError: (e) => errors.push(e),
    });
    await scheduler.tick();
    fail = false;
    await scheduler.tick();
    expect(runs).toHaveLength(2);
    expect(errors).toHaveLength(1);
  });
});

describe("nextDeclaredVisitMs", () => {
  const schedules = [{ reportId: "daily", cron: "0 8 * * *", timezone: "UTC" }];
  const run = (over: Partial<DeclaredScheduleRunLike>): DeclaredScheduleRunLike => ({
    tenantId: T(1),
    reportId: "daily",
    slot: "2026-12-23T08:00:00.000Z",
    claimedElsewhere: false,
    retaken: false,
    notified: 0,
    alreadyNotified: 0,
    suppressed: 0,
    notPeople: 0,
    refused: 0,
    stored: 0,
    webhooksQueued: 0,
    channelRefusals: [],
    ...over,
  });

  it("answers the next slot once the live one was seen done", () => {
    const seen = new Map();
    const next = nextDeclaredVisitMs({ tenantId: T(1), schedules, runs: [run({})], now: NOW, seen });
    expect(new Date(next).toISOString()).toBe("2026-12-24T08:00:00.000Z");
    // A later visit that the runner skipped (its own memo) still trusts what was seen.
    const later = nextDeclaredVisitMs({
      tenantId: T(1),
      schedules,
      runs: [],
      now: new Date("2026-12-23T12:00:00Z"),
      seen,
    });
    expect(new Date(later).toISOString()).toBe("2026-12-24T08:00:00.000Z");
  });

  it("answers the re-ask hour for a slot held elsewhere", () => {
    const next = nextDeclaredVisitMs({
      tenantId: T(1),
      schedules,
      runs: [run({ claimedElsewhere: true })],
      now: NOW,
      seen: new Map(),
    });
    expect(next).toBe(NOW.getTime() + DECLARED_REASK_AFTER_MS);
  });

  it("answers now for a live slot with no run seen (released, or skipped for a reason it cannot see)", () => {
    expect(
      nextDeclaredVisitMs({ tenantId: T(1), schedules, runs: [], now: NOW, seen: new Map() }),
    ).toBe(NOW.getTime());
  });

  it("answers infinity with no declared schedule", () => {
    expect(
      nextDeclaredVisitMs({ tenantId: T(1), schedules: [], runs: [], now: NOW, seen: new Map() }),
    ).toBe(Number.POSITIVE_INFINITY);
  });
});
