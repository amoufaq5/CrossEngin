import { PostgresIdempotencyStore } from "@crossengin/api-gateway-pg";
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
import { PostgresDeclaredReportStore } from "./report-declared-store.js";
import { PostgresSubjectAccessRequestStore } from "./subject-access-request-store.js";
import { PostgresTrackTraceStore } from "./track-trace-store.js";
import { TrackTraceDrainScheduler } from "./track-trace-wiring.js";
import {
  SUBJECT_ACCESS_STATUSES,
  UNANSWERED_SUBJECT_ACCESS_STATUSES,
} from "@crossengin/data-lineage";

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
    // The first memo expires at the tenant's phase of the window (ADR-0650): about 114s for T(1).
    now = new Date(NOW.getTime() + 60 * 1000);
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
    // Before T(1)'s phase of the first window (about 11 minutes of 60, ADR-0650).
    now = new Date("2026-12-23T08:10:30Z");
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
    const next = nextDeclaredVisitMs({
      tenantId: T(1),
      schedules,
      runs: [run({})],
      now: NOW,
      seen,
    });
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

// ── ADR-0650: the three hourly sweeps and the track-and-trace drain ─────────────────────────────

describe("the ADR-0650 due-work predicates are the sweeps' own deletes and reads", () => {
  it("report retention: the saved store's delivery delete, the declared store's delivery and slot deletes", async () => {
    const saved = recording();
    await new PostgresReportScheduleStore(saved.conn, { onUnreadable: () => undefined }).sweep(
      T(1),
      "2026-12-25T00:00:00.000Z",
      30,
    );
    const savedSql = squash(saved.sql.join("\n"));
    expect(savedSql).toContain(
      "DELETE FROM meta.saved_report_deliveries WHERE tenant_id = $1::uuid AND expires_at < $2::timestamptz",
    );
    expect(DUE_WORK_PREDICATES.report_retention_saved).toBe("d.expires_at < p_now");
    const declared = recording();
    await new PostgresDeclaredReportStore(declared.conn, { onUnreadable: () => undefined }).sweep(
      T(1),
      "2026-12-25T00:00:00.000Z",
      null,
      null,
    );
    const declaredSql = squash(declared.sql.join("\n"));
    // ADR-0647 narrowed the delete (a stored object not yet released, or still named by a live row,
    // keeps its row); the probe's `d.expires_at < p_now` is still the wider condition.
    expect(declaredSql).toContain(
      "DELETE FROM meta.declared_report_deliveries d WHERE d.tenant_id = $1::uuid AND d.expires_at < $2::timestamptz",
    );
    expect(declaredSql).toContain("s.expires_at < $2::timestamptz AND s.status <> 'running'");
    expect(declaredSql).toContain("d.slot_id = s.id");
    expect(DUE_WORK_PREDICATES.report_retention_declared_delivery).toBe("d.expires_at < p_now");
    const slot = squash(DUE_WORK_PREDICATES.report_retention_declared_slot);
    expect(slot).toContain("s.expires_at < p_now AND s.status <> 'running'");
    expect(slot).toContain("FROM meta.declared_report_deliveries d");
    expect(slot).toContain("d.slot_id = s.id");
  });

  it("report run retention: the saved run delete, asked with the cutoff in p_now", async () => {
    const { conn, sql } = recording();
    await new PostgresReportScheduleStore(conn, { onUnreadable: () => undefined }).sweep(
      T(1),
      "2026-12-25T00:00:00.000Z",
      30,
    );
    expect(squash(sql.join("\n"))).toContain(
      "r.status <> 'running' AND r.started_at < $2::timestamptz - make_interval(days => $3::int) AND NOT EXISTS (SELECT 1 FROM meta.saved_report_deliveries d WHERE d.tenant_id = r.tenant_id AND d.run_id = r.id)",
    );
    expect(squash(DUE_WORK_PREDICATES.report_run_retention)).toBe(
      "r.status <> 'running' AND r.started_at < p_now AND NOT EXISTS (SELECT 1 FROM meta.saved_report_deliveries d WHERE d.tenant_id = r.tenant_id AND d.run_id = r.id)",
    );
  });

  it("webhook retention: sweepFinished's statuses and age", async () => {
    const { conn, sql } = recording();
    await new PostgresIntegrationStore(conn).sweepFinished(T(1), "2026-12-01T00:00:00.000Z", 500);
    const store = squash(sql.join("\n"));
    expect(store).toContain("d.status IN ('delivered', 'failed', 'dropped')");
    expect(store).toContain(
      "COALESCE(d.delivered_at, d.failed_at, d.created_at) < $2::timestamptz",
    );
    expect(squash(DUE_WORK_PREDICATES.webhook_retention)).toBe(
      "w.status IN ('delivered', 'failed', 'dropped') AND COALESCE(w.delivered_at, w.failed_at, w.created_at) < p_now",
    );
  });

  it("subject access deadline: every status but the two answers, and an answer after the deadline", async () => {
    // The probe spells "not answered" as "not one of the two answers", which must be the derived list.
    expect([...UNANSWERED_SUBJECT_ACCESS_STATUSES].sort()).toEqual(
      SUBJECT_ACCESS_STATUSES.filter((x) => x !== "complete" && x !== "rejected").sort(),
    );
    const { conn, sql } = recording();
    await new PostgresSubjectAccessRequestStore(conn).answeredLate(T(1), 10);
    const store = squash(sql.join("\n"));
    expect(store).toContain("(status = 'complete' AND completed_at > deadline_at)");
    expect(store).toContain("(status = 'rejected' AND rejected_at > deadline_at)");
    // ADR-0659: a late answer already reported is in neither the read nor the probe.
    expect(store).toContain("AND late_answer_reported_at IS NULL");
    const p = squash(DUE_WORK_PREDICATES.subject_access_deadline);
    expect(p).toContain("s.status NOT IN ('complete', 'rejected')");
    expect(p).toContain(
      "OR (s.late_answer_reported_at IS NULL AND ((s.status = 'complete' AND s.completed_at > s.deadline_at)",
    );
    expect(p).toContain("OR (s.status = 'rejected' AND s.rejected_at > s.deadline_at))))");
    // The mark writes only a late, unmarked answer: the same predicate, guarded the same way.
    const marked = recording(() => ({ rows: [], rowCount: 1 }));
    await new PostgresSubjectAccessRequestStore(marked.conn).markLateAnswersReported(
      T(1),
      ["sar_a"],
      new Date("2026-12-01T00:00:00.000Z"),
    );
    const update = squash(marked.sql.find((q) => q.includes("UPDATE")) ?? "");
    expect(update).toContain("SET late_answer_reported_at = $3::timestamptz");
    expect(update).toContain("AND late_answer_reported_at IS NULL");
    expect(update).toContain("(status = 'complete' AND completed_at > deadline_at)");
    expect(update).toContain("(status = 'rejected' AND rejected_at > deadline_at)");
  });

  it("idempotency retention: deleteExpired's lapsed-TTL test, against the later of both clocks", async () => {
    const { conn, sql } = recording();
    await new PostgresIdempotencyStore(conn).deleteExpired(new Date(), T(1));
    const store = squash(sql.join("\n"));
    expect(store).toContain("WHERE tenant_id = $1 AND expires_at < $2");
    expect(squash(DUE_WORK_PREDICATES.idempotency_retention)).toBe(
      "i.expires_at < GREATEST(p_now, now())",
    );
  });

  it("track and trace: claimDue's pending, due and lapsed-claim test, against the later of both clocks", async () => {
    const { conn, sql } = recording();
    await new PostgresTrackTraceStore(conn, { onUnreadable: () => undefined }).claimDue(
      T(1),
      10,
      30_000,
    );
    const store = squash(sql.join("\n"));
    expect(store).toContain("e.status = 'pending' AND e.next_attempt_at <= now()");
    expect(store).toContain("(e.claimed_until IS NULL OR e.claimed_until < now())");
    const p = squash(DUE_WORK_PREDICATES.track_trace);
    expect(p).toContain("e.status = 'pending' AND e.next_attempt_at <= GREATEST(p_now, now())");
    expect(p).toContain("(e.claimed_until IS NULL OR e.claimed_until < GREATEST(p_now, now()))");
  });
});

describe("the report scheduler's retention sweep visits only tenants with something to delete", () => {
  it("sweeps a listed tenant, counts the others' hour as swept, and asks again only when an hour comes", async () => {
    const swept: string[] = [];
    let now = NOW;
    let asked = 0;
    let answer: ReadonlySet<string> | null = new Set([T(2)]);
    const deps = {
      ...reportDeps({ due: [], runnerFor: [], schedules: [], now: () => now }),
      schedules: {
        sweep: (tenantId: string) => (swept.push(tenantId), Promise.resolve(0)),
        due: () => Promise.resolve([]),
      },
    } as unknown as ReportScheduleRunnerDeps;
    const scheduler = new ReportScheduleScheduler({
      deps,
      tenants: { activeTenantIds: () => Promise.resolve([T(1), T(2), T(3)]) },
      dueRetentionTenants: () => (asked++, Promise.resolve(answer)),
      onError: () => undefined,
    });
    await scheduler.tick();
    expect(swept).toEqual([T(2)]);
    expect(asked).toBe(1);
    // Within the hour no tenant's sweep is due, so the probe is not asked at all.
    now = new Date(NOW.getTime() + 30 * 60 * 1000);
    await scheduler.tick();
    expect(asked).toBe(1);
    // An hour on, a probe that cannot answer sweeps every tenant, as before.
    answer = null;
    now = new Date(NOW.getTime() + 61 * 60 * 1000);
    await scheduler.tick();
    expect(asked).toBe(2);
    expect(swept).toEqual([T(2), T(1), T(2), T(3)]);
  });

  it("a probe that throws is reported and sweeps every tenant whose hour has come", async () => {
    const swept: string[] = [];
    const errors: unknown[] = [];
    const deps = {
      ...reportDeps({ due: [], runnerFor: [], schedules: [], now: () => NOW }),
      schedules: {
        sweep: (tenantId: string) => (swept.push(tenantId), Promise.resolve(0)),
        due: () => Promise.resolve([]),
      },
    } as unknown as ReportScheduleRunnerDeps;
    const scheduler = new ReportScheduleScheduler({
      deps,
      tenants: { activeTenantIds: () => Promise.resolve([T(1), T(2)]) },
      dueRetentionTenants: () => Promise.reject(new Error("down")),
      onError: (e) => errors.push(e),
    });
    await scheduler.tick();
    expect(swept).toEqual([T(1), T(2)]);
    expect(errors).toHaveLength(1);
  });
});

describe("the access-request deadline sweep visits only companies holding a request", () => {
  function plan(asked: string[], dueTenants: () => Promise<ReadonlySet<string> | null>) {
    return {
      tenants: { activeTenantIds: () => [T(1), T(2), T(3)] },
      source: {
        unanswered: (tenantId: string) => (
          asked.push(tenantId),
          Promise.resolve({ records: [], unreadable: [] })
        ),
        answeredLate: () => Promise.resolve({ records: [], unreadable: [] }),
        markLateAnswersReported: () => Promise.resolve(0),
      },
      warningDays: 7,
      everyMs: 60 * 60 * 1000,
      onReport: () => undefined,
      notifyRoles: [],
      recipients: { usersHolding: () => Promise.resolve([]) },
      dueTenants,
    };
  }

  it("reads a listed company, counts the others' hour as swept, and asks the probe only when an hour comes", async () => {
    const asked: string[] = [];
    let probes = 0;
    let now = NOW;
    const scheduler = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [] },
      notices: { record: () => Promise.resolve(true) },
      failures: null,
      scan: null,
      subjectAccessDeadlines: plan(asked, () => (probes++, Promise.resolve(new Set([T(3)])))),
      now: () => now,
      onError: () => undefined,
    });
    await scheduler.tick();
    expect(asked).toEqual([T(3)]);
    expect(probes).toBe(1);
    now = new Date(NOW.getTime() + 10 * 60 * 1000);
    await scheduler.tick();
    expect(probes).toBe(1);
    expect(asked).toEqual([T(3)]);
  });

  it("sweeps every company whose hour has come when the probe cannot answer", async () => {
    const asked: string[] = [];
    const scheduler = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [] },
      notices: { record: () => Promise.resolve(true) },
      failures: null,
      scan: null,
      subjectAccessDeadlines: plan(asked, () => Promise.resolve(null)),
      now: () => NOW,
      onError: () => undefined,
    });
    await scheduler.tick();
    expect(asked).toEqual([T(1), T(2), T(3)]);
  });
});

describe("the webhook delivery-log sweep visits only tenants with a finished delivery past the shortest retention", () => {
  it("asks with now minus the shortest retention plus a minute, and passes the set to sweepAll", async () => {
    const seen: (ReadonlySet<string> | null)[] = [];
    const cutoffs: string[] = [];
    const service = {
      sweepAll: (
        _days: unknown,
        _onError: unknown,
        _events: unknown,
        only: ReadonlySet<string> | null = null,
      ) => {
        seen.push(only);
        return Promise.resolve([]);
      },
    } as unknown as ConstructorParameters<typeof IntegrationsDrainScheduler>[0];
    const at = Date.parse("2026-12-28T00:00:00.000Z");
    const logs: string[] = [];
    const drain = new IntegrationsDrainScheduler(
      service,
      5000,
      (l) => logs.push(l),
      30,
      { "invoice.paid": 7, "invoice.created": 45 },
      null,
      null,
      () => at,
    );
    expect(drain.sweepProbeCutoff()).toBe(
      new Date(at - 7 * 86_400_000 + 60_000).toISOString(),
    );
    drain.dueSweepTenants = (cutoff) => (cutoffs.push(cutoff), Promise.resolve(new Set([T(2)])));
    await drain.sweepOnce();
    drain.dueSweepTenants = () => Promise.reject(new Error("down"));
    await drain.sweepOnce();
    drain.dueSweepTenants = null;
    await drain.sweepOnce();
    expect(seen.map((x) => (x === null ? null : [...x]))).toEqual([[T(2)], null, null]);
    expect(cutoffs).toEqual([drain.sweepProbeCutoff()]);
    expect(logs.some((l) => l.includes("due-work probe failed"))).toBe(true);
  });
});

describe("the track-and-trace drain visits only tenants with an event due", () => {
  it("passes the probe's set to drainAll, and null when the probe throws", async () => {
    const seen: (ReadonlySet<string> | null)[] = [];
    const service = {
      drainAll: (_onError: unknown, only: ReadonlySet<string> | null = null) => {
        seen.push(only);
        return Promise.resolve([]);
      },
    } as unknown as ConstructorParameters<typeof TrackTraceDrainScheduler>[0];
    const logs: string[] = [];
    const drain = new TrackTraceDrainScheduler(service, 5000, (l) => logs.push(l));
    drain.dueTenants = () => Promise.resolve(new Set([T(1)]));
    await drain.runOnce();
    drain.dueTenants = () => Promise.reject(new Error("down"));
    await drain.runOnce();
    drain.dueTenants = null;
    await drain.runOnce();
    expect(seen.map((x) => (x === null ? null : [...x]))).toEqual([[T(1)], null, null]);
    expect(logs.some((l) => l.includes("due-work probe failed"))).toBe(true);
  });
});
