import { cronNextAfter, type JobDeclaration } from "@crossengin/jobs";
import type { PgConnection } from "@crossengin/kernel-pg";
import { enqueueScheduledJobs, type EnqueuedJobRun } from "@crossengin/workflow-runtime-pg";

import type { IntervalHandle, IntervalScheduler } from "./jwks.js";

const DEFAULT_SCHEDULER: IntervalScheduler = {
  setInterval(handler, ms) {
    const h = setInterval(handler, ms);
    (h as { unref?: () => void }).unref?.(); // don't keep the process alive
    return h;
  },
  clearInterval(handle) {
    clearInterval(handle as ReturnType<typeof setInterval>);
  },
};

/**
 * Where the scheduler learns which tenants a cron job fires for. This is the explicit seam the
 * serving app fills — a cron job installed for a pack fires per tenant that has it, and the server
 * has no tenant registry of its own. `StaticTenantSource` covers a fixed deployment; a dynamic
 * implementation (querying the tenant table) drops in without touching the scheduler.
 */
export interface TenantSource {
  activeTenantIds(): Promise<readonly string[]> | readonly string[];
}

export class StaticTenantSource implements TenantSource {
  constructor(private readonly ids: readonly string[]) {}
  activeTenantIds(): readonly string[] {
    return this.ids;
  }
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const DEFAULT_TENANT_STATUSES = ["active"] as const;

export interface PostgresTenantSourceOptions {
  readonly schema?: string;
  /** Tenant statuses treated as active (default `['active']`); a suspended/deleted tenant is skipped. */
  readonly statuses?: readonly string[];
}

/**
 * A `TenantSource` that enumerates the live tenants from `meta.tenants` — so the scheduler fires cron
 * jobs for every active tenant without a hand-maintained list. Reads `id` where `status` is one of the
 * configured active statuses (default `active`), bound as a parameter; the schema identifier is
 * validated. Platform-scoped (the tenant registry is not RLS-guarded). Re-queried each tick, so a
 * newly-provisioned or newly-suspended tenant is picked up on the next pass.
 */
export class PostgresTenantSource implements TenantSource {
  private readonly schema: string;
  private readonly statuses: readonly string[];

  constructor(
    private readonly conn: PgConnection,
    options: PostgresTenantSourceOptions = {},
  ) {
    this.schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(this.schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(this.schema)}`);
    this.statuses = options.statuses ?? DEFAULT_TENANT_STATUSES;
  }

  async activeTenantIds(): Promise<readonly string[]> {
    const result = await this.conn.query<{ id: unknown }>(
      `SELECT id FROM ${this.schema}.tenants WHERE status = ANY($1::text[]) ORDER BY id`,
      [this.statuses],
    );
    return result.rows
      .map((r) =>
        typeof r.id === "string"
          ? r.id
          : r.id instanceof Object
            ? String(r.id)
            : String(r.id ?? ""),
      )
      .filter((id) => id.length > 0);
  }
}

/** What one tenant's tick enqueued (for metrics / logging). */
export interface SchedulerTickResult {
  readonly tenantId: string;
  readonly enqueued: readonly EnqueuedJobRun[];
}

export interface JobSchedulerOptions {
  /**
   * The current `traceparent` (ADR-0640), stored on each run enqueued so its execution continues this
   * trace. Absent, runs carry no origin.
   */
  readonly originTraceparent?: () => string | null;
  /**
   * Wraps each tick (ADR-0623) — the serving process runs it inside a background trace. Must call
   * `run` once and return its result.
   */
  readonly aroundPass?: (run: () => Promise<void>) => Promise<void>;
  readonly conn: PgConnection;
  /**
   * The job declarations to enqueue; only `scheduled`-trigger jobs are enqueued (the rest ignored).
   * A function is asked **per tenant** each tick (ADR-0541): a company served an industry pack, or its
   * own design, declares jobs the deployment's manifest does not, and must not get jobs its own
   * manifest does not declare.
   */
  readonly jobs:
    | readonly JobDeclaration[]
    | ((tenantId: string) => Promise<readonly JobDeclaration[] | ScheduledJobsAnswer>);
  readonly tenants: TenantSource;
  readonly intervalMs: number;
  readonly schema?: string;
  readonly now?: () => Date;
  readonly scheduler?: IntervalScheduler;
  /** Run one tick immediately on start (default true; the deterministic run id makes it safe). */
  readonly runOnStart?: boolean;
  readonly onError?: (err: unknown) => void;
  readonly onTick?: (result: SchedulerTickResult) => void;
  /**
   * Skip a tenant until its next cron tick (ADR-0632). When set, a tenant whose last visit enqueued (or
   * found already enqueued) the latest tick of every scheduled job it runs is not visited again until
   * the earliest next tick of those jobs comes round, or until `revalidateMs` has passed since its
   * declarations were last read, or until `invalidate` is called for it. Absent, every tenant is visited
   * on every tick, as before.
   */
  readonly revalidateMs?: number;
}

/**
 * A company's declarations with whether they are **settled** (ADR-0632): `false` when the answer is a
 * stand-in for a read that failed and may succeed next time (an unservable company whose serving could
 * not be read). An unsettled answer is used for this tick and never memoised, so the next tick asks
 * again — as every tick did before the memo.
 */
export interface ScheduledJobsAnswer {
  readonly jobs: readonly JobDeclaration[];
  readonly settled: boolean;
}

/**
 * How long the serving process trusts a tenant's next-fire memo before reading its declarations again
 * (ADR-0632), when nothing told it they changed. An in-process activation or pack change, and the
 * cross-replica manifest poller, invalidate the memo at once; this bounds the case neither reaches —
 * another replica changing what a company is served with no poller mounted.
 */
export const SCHEDULE_REVALIDATE_MS = 10 * 60 * 1000;

/** A tenant's next-fire memo: when its next tick is due, and when its declarations are read again. */
interface NextFireMemo {
  readonly nextDueMs: number;
  /** When the declarations are read again with nothing invalidating them (ADR-0650). */
  readonly revalidateAtMs: number;
  /** The scheduled declarations the enqueue ran over, as `scheduledJobsKey` renders them. */
  readonly jobsKey: string;
}

/**
 * Where in the revalidation window a tenant's **first** memo in this process expires (ADR-0650), as a
 * fraction in `[0, 1)` derived from its id. Every memo used to be written by the first tick after
 * boot and so to expire on one tick together, ten minutes later and every ten minutes after: about
 * 5,000 transactions per 1,000 tenants per replica in one minute. Expiring the first memo at a
 * tenant-specific point in the window, and every later one a whole window after the read, spreads the
 * revalidations evenly across the window for good, at the same average rate. Deterministic, so a
 * test can name the phase; FNV-1a, which is enough to spread uuids and needs no crypto.
 */
export function revalidationPhase(tenantId: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < tenantId.length; i += 1) {
    h ^= tenantId.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h / 0x1_0000_0000;
}

/**
 * When a memo written at `nowMs` is next revalidated (ADR-0650): a whole window after a read that
 * replaced an earlier memo, and the tenant's phase of the window after its first read in this process.
 * At least one millisecond, so the answer is always in the future.
 */
export function nextRevalidationMs(
  tenantId: string,
  nowMs: number,
  windowMs: number,
  first: boolean,
): number {
  if (!first) return nowMs + windowMs;
  return nowMs + Math.max(1, Math.ceil(windowMs * (1 - revalidationPhase(tenantId))));
}

/**
 * What the enqueue reads from a company's declarations, rendered so two reads can be compared
 * (ADR-0650): the scheduled, non-deprecated declarations in id order. A run is identified by its job
 * id and its cron tick, so a revalidation whose declarations render the same — and whose next tick has
 * not come — would only re-insert rows that exist, and is skipped.
 */
export function scheduledJobsKey(jobs: readonly JobDeclaration[]): string {
  return JSON.stringify(
    jobs
      .filter((j) => j.deprecated !== true && j.trigger.kind === "scheduled")
      .map((j) => [j.id, j.trigger])
      .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0)),
  );
}

function isAnswer(
  value: readonly JobDeclaration[] | ScheduledJobsAnswer,
): value is ScheduledJobsAnswer {
  return !Array.isArray(value);
}

/**
 * The earliest instant after `now` at which one of `jobs`' scheduled triggers fires next, or
 * `Infinity` when none does. Deprecated declarations are skipped, as `scheduledJobsDue` skips them.
 */
export function nextScheduledFireMs(jobs: readonly JobDeclaration[], now: Date): number {
  let next = Number.POSITIVE_INFINITY;
  for (const job of jobs) {
    if (job.deprecated === true || job.trigger.kind !== "scheduled") continue;
    const at = cronNextAfter(job.trigger.cron, now, job.trigger.timezone);
    if (at !== null && at.getTime() < next) next = at.getTime();
  }
  return next;
}

/**
 * Periodically fires the manifest's `scheduled` (cron) jobs into the durable `job_runs` queue for
 * each active tenant, so the distributed worker fleet picks them up — the producer side of the loop
 * living inside the serving app. Each tick calls `enqueueScheduledJobs` per tenant; because that
 * enqueue is idempotent (a deterministic `run_id` per cron tick + `ON CONFLICT DO NOTHING`), running
 * this on every replica and firing an extra tick on start are both safe. The timer is `unref`'d so it
 * never holds the process open; a per-tenant enqueue error is routed to `onError` and the loop
 * continues (one tenant's failure never blocks the others). Mirrors `JwksRefreshPoller`.
 */
export class JobScheduler {
  private handle: IntervalHandle | null = null;
  /**
   * Per tenant, when its next scheduled tick is due (ADR-0632). Why a memo and not an owner probe like
   * the workers': whether a tick is due is decided by the cron expressions a company's **served
   * manifest** declares, evaluated by this binary, and none of that is in a table a database function
   * could read. What is in the table — `meta.job_runs` — says which ticks were enqueued, not which ones
   * a company owes.
   */
  private readonly memo = new Map<string, NextFireMemo>();
  /** Tenants this process has memoised at least once: only a first memo takes the tenant's phase. */
  private readonly phased = new Set<string>();

  constructor(private readonly opts: JobSchedulerOptions) {
    const r = opts.revalidateMs;
    if (r !== undefined && (!Number.isInteger(r) || r < 1_000))
      throw new Error(`revalidateMs must be a whole number of at least 1000: ${String(r)}`);
  }

  /** Forgets one tenant's next-fire memo (or every tenant's), so its next tick visits it. */
  invalidate(tenantId?: string): void {
    if (tenantId === undefined) this.memo.clear();
    else this.memo.delete(tenantId);
  }

  start(): void {
    if (this.handle !== null) return;
    if (this.opts.runOnStart !== false) void this.tick();
    this.handle = this.scheduler().setInterval(() => void this.tick(), this.opts.intervalMs);
  }

  stop(): void {
    if (this.handle === null) return;
    this.scheduler().clearInterval(this.handle);
    this.handle = null;
  }

  async tick(): Promise<void> {
    const around = this.opts.aroundPass;
    return around !== undefined ? around(() => this.tickOnce()) : this.tickOnce();
  }

  private async tickOnce(): Promise<void> {
    const nowDate = (this.opts.now ?? (() => new Date()))();
    const now = nowDate.toISOString();
    const nowMs = nowDate.getTime();
    const schemaOpt = this.opts.schema !== undefined ? { schema: this.opts.schema } : {};
    let tenantIds: readonly string[];
    try {
      tenantIds = await this.opts.tenants.activeTenantIds();
    } catch (err) {
      this.opts.onError?.(err);
      return;
    }
    const revalidateMs = this.opts.revalidateMs;
    if (revalidateMs !== undefined) {
      // A tenant no longer listed (suspended, deleted) keeps no memo: if it returns it is read afresh.
      const listed = new Set(tenantIds);
      for (const id of [...this.memo.keys()]) if (!listed.has(id)) this.memo.delete(id);
    }
    for (const tenantId of tenantIds) {
      if (revalidateMs !== undefined) {
        const m = this.memo.get(tenantId);
        if (m !== undefined && nowMs < m.nextDueMs && nowMs < m.revalidateAtMs) continue;
      }
      const previous = revalidateMs !== undefined ? this.memo.get(tenantId) : undefined;
      try {
        const answer =
          typeof this.opts.jobs === "function" ? await this.opts.jobs(tenantId) : this.opts.jobs;
        const jobs = isAnswer(answer) ? answer.jobs : answer;
        const settled = isAnswer(answer) ? answer.settled : true;
        const jobsKey = scheduledJobsKey(jobs);
        // ADR-0650: a revalidation that found the same declarations before their next tick owes
        // nothing — every tick due by now was enqueued at the read the memo records — so the
        // re-insert, which answered `ON CONFLICT DO NOTHING` for every one of its rows, is not made.
        const unchanged =
          revalidateMs !== undefined &&
          settled &&
          previous !== undefined &&
          nowMs < previous.nextDueMs &&
          previous.jobsKey === jobsKey;
        if (unchanged) {
          this.opts.onTick?.({ tenantId, enqueued: [] });
        } else if (jobs.length === 0) {
          this.opts.onTick?.({ tenantId, enqueued: [] });
        } else {
          const enqueued = await enqueueScheduledJobs(this.opts.conn, {
            jobs,
            tenantId,
            now,
            ...schemaOpt,
            originTraceparent: this.opts.originTraceparent?.() ?? null,
          });
          this.opts.onTick?.({ tenantId, enqueued });
        }
        // Only after the enqueue succeeded: every tick due by `now` is now a row, so nothing is owed
        // until the earliest next tick.
        if (revalidateMs !== undefined && settled) {
          const first = !this.phased.has(tenantId);
          this.phased.add(tenantId);
          this.memo.set(tenantId, {
            nextDueMs:
              unchanged && previous !== undefined
                ? previous.nextDueMs
                : nextScheduledFireMs(jobs, nowDate),
            revalidateAtMs: nextRevalidationMs(tenantId, nowMs, revalidateMs, first),
            jobsKey,
          });
        } else this.memo.delete(tenantId);
      } catch (err) {
        this.memo.delete(tenantId);
        this.opts.onError?.(err);
      }
    }
  }

  private scheduler(): IntervalScheduler {
    return this.opts.scheduler ?? DEFAULT_SCHEDULER;
  }
}
