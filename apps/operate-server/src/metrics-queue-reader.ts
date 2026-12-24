import type { PgConnection } from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

import {
  QUEUE_DISPATCH_STATUSES,
  QUEUE_JOB_STATUSES,
  type QueueSnapshot,
} from "./metrics.js";

/**
 * Reads the job queue and the notification drain backlog for the metrics surface (ADR-0597).
 *
 * Both tables carry one isolation policy and no platform read arm, so the answer depends on the
 * session. The obvious read — one `count(*)` — is right for an owner or a `BYPASSRLS` role and is
 * **0 on the shipped confined role whatever the queue holds**, which is ADR-0333's silent zero in a
 * gauge an operator would alert on. So the confinement is asked of Postgres (`row_security_active`,
 * ADR-0362), and a confined session counts each tenant under that tenant's own context and sums.
 *
 * The per-tenant read is bounded by `maxTenants` (tenants are read in id order); past it the sums are
 * a lower bound and `complete` is false, rendered as `crossengin_queue_read_complete 0` rather than
 * silently narrower. It runs on a timer, never on a scrape, so a scraper cannot multiply the work.
 *
 * Nothing it returns names a tenant: the tenant ids are read to set each context and dropped.
 */

export const DEFAULT_QUEUE_READ_INTERVAL_MS = 60_000;
/** One transaction per tenant per interval; at the default that is ~8 small reads a second at most. */
export const DEFAULT_QUEUE_READ_MAX_TENANTS = 500;

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export interface QueueGaugeReaderOptions {
  readonly conn: PgConnection;
  readonly schema?: string;
  readonly maxTenants?: number;
  readonly nowMs?: () => number;
}

type JobCounts = Record<(typeof QUEUE_JOB_STATUSES)[number], number>;
type DispatchCounts = Record<(typeof QUEUE_DISPATCH_STATUSES)[number], number>;

function zeroJobs(): JobCounts {
  return { pending: 0, running: 0, "dead-lettered": 0 };
}
function zeroDispatches(): DispatchCounts {
  return { queued: 0, rendering: 0, rendered: 0, sending: 0 };
}

/** Coerces a `count(*)::bigint`, which node-postgres returns as a string. */
function countOf(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export async function readQueueSnapshot(opts: QueueGaugeReaderOptions): Promise<QueueSnapshot> {
  const schema = opts.schema ?? "meta";
  if (!SCHEMA_RE.test(schema)) throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
  const maxTenants = opts.maxTenants ?? DEFAULT_QUEUE_READ_MAX_TENANTS;
  const now = opts.nowMs ?? Date.now;
  const jobsTable = `${schema}.job_runs`;
  const dispatchTable = `${schema}.notification_dispatches`;

  const verdict = await opts.conn.query<{ jobs: unknown; dispatches: unknown }>(
    `SELECT pg_catalog.row_security_active('${jobsTable}'::regclass) AS jobs, ` +
      `pg_catalog.row_security_active('${dispatchTable}'::regclass) AS dispatches`,
  );
  const row = verdict.rows[0];
  if (row === undefined || typeof row.jobs !== "boolean" || typeof row.dispatches !== "boolean") {
    // An unreadable verdict must not read as "not confined": that is the branch whose answer is 0.
    throw new Error("queue gauges: row_security_active returned no boolean verdict");
  }
  const jobStatuses = [...QUEUE_JOB_STATUSES];
  const dispatchStatuses = [...QUEUE_DISPATCH_STATUSES];

  if (!row.jobs && !row.dispatches) {
    const jobs = zeroJobs();
    const dispatches = zeroDispatches();
    const result = await opts.conn.query<{ kind: unknown; status: unknown; n: unknown }>(
      `SELECT 'job' AS kind, status, count(*)::bigint AS n FROM ${jobsTable}` +
        ` WHERE status = ANY($1::text[]) GROUP BY status` +
        ` UNION ALL SELECT 'dispatch' AS kind, status, count(*)::bigint AS n FROM ${dispatchTable}` +
        ` WHERE status = ANY($2::text[]) GROUP BY status`,
      [jobStatuses, dispatchStatuses],
    );
    accumulate(result.rows, jobs, dispatches);
    return { mode: "aggregate", complete: true, tenantsRead: 0, jobs, dispatches, readAtMs: now() };
  }

  // Confined on at least one of the two: count per tenant. `meta.tenants` carries no row security,
  // so the confined role can enumerate it; one row past the ceiling says whether it was reached.
  const tenants = await opts.conn.query<{ id: unknown }>(
    `SELECT id::text AS id FROM ${schema}.tenants ORDER BY id LIMIT $1`,
    [maxTenants + 1],
  );
  const ids = tenants.rows
    .map((r) => (typeof r.id === "string" ? r.id : ""))
    .filter((id) => id.length > 0);
  const complete = ids.length <= maxTenants;
  const counted = complete ? ids : ids.slice(0, maxTenants);
  const jobs = zeroJobs();
  const dispatches = zeroDispatches();
  for (const tenantId of counted) {
    // The `tenant_id` predicate sits beside the policy rather than relying on it (ADR-0333): a role
    // confined on one table and not the other would otherwise count every tenant's rows once per
    // tenant on the unconfined one.
    const result = await withTenantContext(opts.conn, tenantId, (tx) =>
      tx.query<{ kind: unknown; status: unknown; n: unknown }>(
        `SELECT 'job' AS kind, status, count(*)::bigint AS n FROM ${jobsTable}` +
          ` WHERE tenant_id = $1::uuid AND status = ANY($2::text[]) GROUP BY status` +
          ` UNION ALL SELECT 'dispatch' AS kind, status, count(*)::bigint AS n FROM ${dispatchTable}` +
          ` WHERE tenant_id = $1::uuid AND status = ANY($3::text[]) GROUP BY status`,
        [tenantId, jobStatuses, dispatchStatuses],
      ),
    );
    accumulate(result.rows, jobs, dispatches);
  }
  return { mode: "per_tenant", complete, tenantsRead: counted.length, jobs, dispatches, readAtMs: now() };
}

function accumulate(
  rows: readonly { kind: unknown; status: unknown; n: unknown }[],
  jobs: JobCounts,
  dispatches: DispatchCounts,
): void {
  for (const r of rows) {
    if (r.kind === "job" && typeof r.status === "string" && r.status in jobs) {
      jobs[r.status as keyof JobCounts] += countOf(r.n);
    } else if (r.kind === "dispatch" && typeof r.status === "string" && r.status in dispatches) {
      dispatches[r.status as keyof DispatchCounts] += countOf(r.n);
    }
  }
}

export interface QueueGaugeSchedulerOptions extends QueueGaugeReaderOptions {
  readonly intervalMs?: number;
  readonly onSnapshot: (snapshot: QueueSnapshot) => void;
  readonly onError: (err: unknown) => void;
}

/**
 * Reads the snapshot once at start and then every interval. A read in flight makes the next tick a
 * no-op rather than stacking reads on a slow database.
 */
export class QueueGaugeScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;

  constructor(private readonly opts: QueueGaugeSchedulerOptions) {}

  async runOnce(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    try {
      this.opts.onSnapshot(await readQueueSnapshot(this.opts));
    } catch (err) {
      this.opts.onError(err);
    } finally {
      this.inFlight = false;
    }
  }

  start(): void {
    if (this.timer !== null) return;
    void this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), this.opts.intervalMs ?? DEFAULT_QUEUE_READ_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
}
