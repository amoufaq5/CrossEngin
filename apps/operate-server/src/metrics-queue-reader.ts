import type { PgConnection } from "@crossengin/kernel-pg";
import { setTenantContextWithin } from "@crossengin/operate-runtime-pg";

import { QUEUE_DISPATCH_STATUSES, QUEUE_JOB_STATUSES, type QueueSnapshot } from "./metrics.js";

/**
 * Reads the job queue and the notification drain backlog for the metrics surface (ADR-0597).
 *
 * Both tables carry one isolation policy and no platform read arm, so the answer depends on the
 * session. The obvious read — one `count(*)` — is right for an owner or a `BYPASSRLS` role and is
 * **0 on the shipped confined role whatever the queue holds**, which is ADR-0333's silent zero in a
 * gauge an operator would alert on. So the confinement is asked of Postgres (`row_security_active`,
 * ADR-0362), and a confined session counts each tenant under that tenant's own context and sums.
 *
 * The per-tenant read walks **every** tenant (ADR-0603), in pages of `pageSize` by id (keyset, so a
 * tenant created mid-walk can neither repeat nor shift a page), one transaction per page with the
 * tenant context re-set before each tenant's count. It used to stop at 500 tenants and report
 * `complete 0`, which on a larger deployment made the gauge permanently a lower bound. The cost is
 * stated rather than hidden: two round trips per tenant per read (`set_config`, then the count),
 * plus one tenant-list read and one transaction per page — `crossengin_queue_read_duration_seconds`
 * reports what a read took. A walk that outlasts the interval makes the next tick a no-op (the
 * scheduler's in-flight guard), so a very large deployment reads less often rather than stacking
 * reads. `maxTenants` remains for a caller that wants a ceiling; past it the sums are a lower bound
 * and `complete` is false. It runs on a timer, never on a scrape, so a scraper cannot multiply the
 * work. No new privileged object is involved: the confined role reads its own `meta.tenants` (no row
 * security there) and each tenant's rows through that tenant's own policy.
 *
 * Nothing it returns names a tenant: the tenant ids are read to set each context and dropped.
 */

export const DEFAULT_QUEUE_READ_INTERVAL_MS = 60_000;
/** Tenants counted per page (one transaction each, one tenant-list read each). */
export const DEFAULT_QUEUE_READ_PAGE_SIZE = 500;

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export interface QueueGaugeReaderOptions {
  readonly conn: PgConnection;
  readonly schema?: string;
  /** A ceiling on tenants counted; absent walks them all. */
  readonly maxTenants?: number;
  readonly pageSize?: number;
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
  if (!SCHEMA_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
  const maxTenants = opts.maxTenants;
  const pageSize = opts.pageSize ?? DEFAULT_QUEUE_READ_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1)
    throw new Error("queue gauges: pageSize must be a positive integer");
  const now = opts.nowMs ?? Date.now;
  const startedAt = now();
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
    const readAtMs = now();
    return {
      mode: "aggregate",
      complete: true,
      tenantsRead: 0,
      jobs,
      dispatches,
      readAtMs,
      durationMs: readAtMs - startedAt,
    };
  }

  // Confined on at least one of the two: count per tenant. `meta.tenants` carries no row security,
  // so the confined role can enumerate it.
  const jobs = zeroJobs();
  const dispatches = zeroDispatches();
  let cursor: string | null = null;
  let counted = 0;
  let complete = true;
  for (;;) {
    const page: { rows: readonly { id: unknown }[] } = await opts.conn.query<{ id: unknown }>(
      cursor === null
        ? `SELECT id::text AS id FROM ${schema}.tenants ORDER BY id LIMIT $1`
        : `SELECT id::text AS id FROM ${schema}.tenants WHERE id > $2::uuid ORDER BY id LIMIT $1`,
      cursor === null ? [pageSize] : [pageSize, cursor],
    );
    const ids = page.rows
      .map((r) => (typeof r.id === "string" ? r.id : ""))
      .filter((id) => id.length > 0);
    if (ids.length === 0) break;
    let batch = ids;
    if (maxTenants !== undefined && counted + ids.length > maxTenants) {
      batch = ids.slice(0, Math.max(0, maxTenants - counted));
      complete = false;
    }
    if (batch.length > 0) {
      await opts.conn.transaction(async (tx) => {
        for (const tenantId of batch) {
          // Re-set per tenant inside one transaction: `set_config(…, true)` is transaction-local, so
          // the next call simply replaces it. The `tenant_id` predicate sits beside the policy rather
          // than relying on it (ADR-0333): a role confined on one table and not the other would
          // otherwise count every tenant's rows once per tenant on the unconfined one.
          await setTenantContextWithin(tx, tenantId);
          const result = await tx.query<{ kind: unknown; status: unknown; n: unknown }>(
            `SELECT 'job' AS kind, status, count(*)::bigint AS n FROM ${jobsTable}` +
              ` WHERE tenant_id = $1::uuid AND status = ANY($2::text[]) GROUP BY status` +
              ` UNION ALL SELECT 'dispatch' AS kind, status, count(*)::bigint AS n FROM ${dispatchTable}` +
              ` WHERE tenant_id = $1::uuid AND status = ANY($3::text[]) GROUP BY status`,
            [tenantId, jobStatuses, dispatchStatuses],
          );
          accumulate(result.rows, jobs, dispatches);
        }
      });
    }
    counted += batch.length;
    if (!complete || ids.length < pageSize) break;
    cursor = ids[ids.length - 1]!;
  }
  const readAtMs = now();
  return {
    mode: "per_tenant",
    complete,
    tenantsRead: counted,
    jobs,
    dispatches,
    readAtMs,
    durationMs: readAtMs - startedAt,
  };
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
    this.timer = setInterval(
      () => void this.runOnce(),
      this.opts.intervalMs ?? DEFAULT_QUEUE_READ_INTERVAL_MS,
    );
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
}
