import { createHash } from "node:crypto";

import { type PgConnection } from "@crossengin/kernel-pg";
import {
  planJobRunsForEvent,
  planUserInvokedJobRuns,
  scheduledJobsDue,
  type DomainEvent,
  type JobDeclaration,
  type JobKind,
  type PlannedJobRun,
  type UserInvocation,
} from "@crossengin/jobs";

import { withTenantContext } from "./tenant-context.js";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const DEFAULT_SCHEMA = "meta";

/** A fixed CrossEngin namespace UUID for deriving deterministic v5 run ids from an idempotency key. */
const RUN_ID_NAMESPACE = "8b1a9953-c461-4b6d-9f3e-0c5a2f7d41aa";

function uuidToBytes(uuid: string): Buffer {
  return Buffer.from(uuid.replace(/-/g, ""), "hex");
}

function bytesToUuid(bytes: Buffer): string {
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * A deterministic RFC 4122 v5 UUID over `(namespace, name)` — the same idempotency key always yields
 * the same run id, so a re-delivered event's `INSERT` collides on `(tenant_id, run_id)` and is a
 * no-op rather than a duplicate run.
 */
export function deterministicRunId(name: string, namespace: string = RUN_ID_NAMESPACE): string {
  const hash = createHash("sha1")
    .update(Buffer.concat([uuidToBytes(namespace), Buffer.from(name, "utf8")]))
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x50; // version 5
  bytes[8] = (bytes[8]! & 0x3f) | 0x80; // RFC 4122 variant
  return bytesToUuid(bytes);
}

/**
 * The shape `meta.job_runs.origin_traceparent`'s CHECK admits (ADR-0640). A value outside it is stored
 * as NULL rather than handed to the CHECK, because a run whose origin cannot be named must still be
 * enqueued: the trace is an observation and never a reason to refuse work.
 */
const TRACEPARENT_RE = /^00-[0-9a-f]{32}-[0-9a-f]{16}-0[01]$/;

/** The origin as the column stores it: the value when well formed, otherwise NULL. */
export function storableTraceparent(value: string | null | undefined): string | null {
  return typeof value === "string" && TRACEPARENT_RE.test(value) ? value : null;
}

/** One planned run resolved to its deterministic run id (what actually hits the table). */
export interface EnqueuedJobRun {
  readonly jobId: string;
  readonly runId: string;
  /** `false` when the row already existed (a re-delivered event) — an idempotent no-op. */
  readonly inserted: boolean;
}

export interface EnqueueJobsForEventOptions {
  readonly event: DomainEvent;
  readonly jobs: readonly JobDeclaration[];
  /** Enqueue time; becomes `due_at`, so event runs are immediately claimable. */
  readonly now: string;
  /**
   * The `traceparent` of the request or pass enqueuing the run (ADR-0640), stored so its execution
   * continues that trace. Absent or malformed, the run carries no origin.
   */
  readonly originTraceparent?: string | null;
  readonly schema?: string;
}

/**
 * The producer half of the distributed job loop: for every job an event triggers (pure
 * `planJobRunsForEvent`), inserts a `pending` `job_runs` row a worker will then claim + execute. The
 * `run_id` is derived deterministically from the plan's idempotency key, so the insert is
 * `ON CONFLICT (tenant_id, run_id) DO NOTHING` — a re-delivered event never enqueues a duplicate run
 * (`inserted: false`). `due_at` is set to `now`, so the run is immediately due. All values are
 * bound; the validated schema is the only interpolated identifier.
 *
 * The clause this replaced claimed "the connection is platform-scoped (RLS-bypassing), with
 * `tenant_id` bound from the event on each row", and it was the premise that made a bare
 * `conn.query` here read as correct. It is false twice: the caller passes the ordinary serving
 * connection (`PostgresEntityEventSink`'s own `this.conn`), and *RLS-bypassing* is a property of the
 * **role**, true only for the table's owner. `meta.job_runs` carries one `ALL`-scope isolation
 * policy with a NULL `WITH CHECK`, so as any other role the write check is
 * `tenant_id = NULL` — never true. The tenant context is established in `insertPlannedRuns` now;
 * see `tenant-context.ts` for the live measurement and for why a platform write arm cannot serve
 * this table.
 */
export async function enqueueJobsForEvent(
  conn: PgConnection,
  options: EnqueueJobsForEventOptions,
): Promise<readonly EnqueuedJobRun[]> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  if (!SCHEMA_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);

  const planned = planJobRunsForEvent(options.event, options.jobs);
  return insertPlannedRuns(
    conn,
    schema,
    options.event.tenantId,
    options.now,
    planned,
    storableTraceparent(options.originTraceparent),
  );
}

/** The held transaction is not scoped to the tenant the event names (ADR-0652). */
export class EnqueueTenantMismatch extends Error {
  constructor(readonly eventTenantId: string) {
    super(
      "the transaction the event was raised in is not scoped to the event's tenant, so its job runs were not enqueued on it",
    );
    this.name = "EnqueueTenantMismatch";
  }
}

/**
 * `enqueueJobsForEvent` inside a transaction the caller already holds (ADR-0652): the write that raised
 * the event, so a run is queued exactly when that write commits and a write that rolls back leaves no
 * run for a record that does not exist. It opens no transaction and takes no second connection, which
 * is the point — the sink calling it runs as a write effect, and a pool read there while the write
 * holds its connection is ADR-0422's deadlock shape.
 *
 * It sets no tenant context. It **asks** the held transaction which tenant it is scoped to and refuses
 * (`EnqueueTenantMismatch`) unless it is the event's own: setting it instead would re-scope the rest of
 * the caller's write, so a caller in some other tenant's transaction is a bug to refuse, not to adopt.
 */
export async function enqueueJobsForEventWithin(
  tx: PgConnection,
  options: EnqueueJobsForEventOptions,
): Promise<readonly EnqueuedJobRun[]> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  if (!SCHEMA_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
  const planned = planJobRunsForEvent(options.event, options.jobs);
  if (planned.length === 0) return [];
  const scope = await tx.query<{ tenant: unknown }>(
    "SELECT current_setting('app.current_tenant_id', true) AS tenant",
  );
  const held = scope.rows[0]?.tenant;
  if (typeof held !== "string" || held.toLowerCase() !== options.event.tenantId.toLowerCase())
    throw new EnqueueTenantMismatch(options.event.tenantId);
  return insertPlannedRunsWithin(
    tx,
    schema,
    options.event.tenantId,
    options.now,
    planned,
    storableTraceparent(options.originTraceparent),
  );
}

/**
 * Inserts a `pending` `job_runs` row per planned run (shared by the event / delayed / userInvoked
 * producers). The `run_id` is deterministic from the plan's `runKey`, so the insert is
 * `ON CONFLICT (tenant_id, run_id) DO NOTHING` — a duplicate producer pass is a no-op
 * (`inserted: false`). `due_at` is `now + delayMs` (a delayed trigger defers past the enqueue
 * time; every other kind has `delayMs 0` → `now`, immediately due). All values are bound; the caller
 * has already validated the schema identifier.
 *
 * The whole batch runs inside **one** tenant-scoped transaction, which is where both of its callers
 * get their RLS context — one place rather than two, because the scope is the same fact for both
 * (`options.event.tenantId` and `options.invocation.tenantId` are each the tenant being enqueued
 * for). `enqueueScheduledJobs` does **not** come through here: it has its own statement, which is
 * why it carries its own wrapper, and a fix applied to this function alone would have left the one
 * producer `--schedule-ms` drives still raising 42501.
 */
async function insertPlannedRuns(
  conn: PgConnection,
  schema: string,
  tenantId: string,
  now: string,
  planned: readonly PlannedJobRun[],
  originTraceparent: string | null,
): Promise<readonly EnqueuedJobRun[]> {
  if (planned.length === 0) return [];
  return withTenantContext(conn, tenantId, async (tx) =>
    insertPlannedRunsWithin(tx, schema, tenantId, now, planned, originTraceparent),
  );
}

/** The statements themselves, inside a caller's tenant-scoped transaction. */
async function insertPlannedRunsWithin(
  conn: PgConnection,
  schema: string,
  tenantId: string,
  now: string,
  planned: readonly PlannedJobRun[],
  originTraceparent: string | null,
): Promise<readonly EnqueuedJobRun[]> {
  const results: EnqueuedJobRun[] = [];
  for (const plan of planned) {
    const runId = deterministicRunId(plan.runKey);
    const dueAt =
      plan.delayMs > 0 ? new Date(new Date(now).getTime() + plan.delayMs).toISOString() : now;
    const result = await conn.query<{ run_id: unknown }>(
      `INSERT INTO ${schema}.job_runs
         (tenant_id, job_id, job_kind, run_id, trigger, due_at, status,
          input_redacted, input_data_class, output_data_class, attempts, origin_traceparent)
       VALUES ($1::uuid, $2, $3, $4::uuid, $5::jsonb, $6::timestamptz, 'pending',
               $7::jsonb, $8, $9, 1, $10)
       ON CONFLICT (tenant_id, run_id) DO NOTHING
       RETURNING run_id`,
      [
        tenantId,
        plan.jobId,
        plan.jobKind,
        runId,
        JSON.stringify(plan.trigger),
        dueAt,
        JSON.stringify(plan.input),
        plan.inputDataClass,
        plan.outputDataClass,
        originTraceparent,
      ],
    );
    results.push({ jobId: plan.jobId, runId, inserted: (result.rowCount ?? 0) > 0 });
  }
  return results;
}

export interface EnqueueUserInvokedJobOptions {
  readonly invocation: UserInvocation;
  readonly jobs: readonly JobDeclaration[];
  readonly now: string;
  /**
   * The `traceparent` of the request or pass enqueuing the run (ADR-0640), stored so its execution
   * continues that trace. Absent or malformed, the run carries no origin.
   */
  readonly originTraceparent?: string | null;
  readonly schema?: string;
}

/**
 * The on-demand producer: for every `userInvoked`-trigger job whose `action` matches a user/API
 * invocation (pure `planUserInvokedJobRuns`), inserts a `pending` `job_runs` row a worker claims +
 * executes. Idempotent by the same deterministic-`run_id` + `ON CONFLICT DO NOTHING` mechanism as the
 * event producer, so a re-submitted invocation (same `idempotencyKey` / payload) never double-runs.
 */
export async function enqueueUserInvokedJob(
  conn: PgConnection,
  options: EnqueueUserInvokedJobOptions,
): Promise<readonly EnqueuedJobRun[]> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  if (!SCHEMA_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
  const planned = planUserInvokedJobRuns(options.invocation, options.jobs);
  return insertPlannedRuns(
    conn,
    schema,
    options.invocation.tenantId,
    options.now,
    planned,
    storableTraceparent(options.originTraceparent),
  );
}

export interface EnqueueScheduledJobsOptions {
  readonly jobs: readonly JobDeclaration[];
  readonly tenantId: string;
  /** The scheduler's current wall-clock; each due job resolves to its current cron tick. */
  readonly now: string;
  /**
   * The `traceparent` of the request or pass enqueuing the run (ADR-0640), stored so its execution
   * continues that trace. Absent or malformed, the run carries no origin.
   */
  readonly originTraceparent?: string | null;
  readonly schema?: string;
}

/**
 * The scheduled (cron) producer: for every scheduled job due as of `now` (pure `scheduledJobsDue` →
 * the current cron tick), inserts a `pending` `job_runs` row a worker will claim + execute. The
 * `run_id` is derived deterministically from `(tenant, job, fireAt)`, so every scheduler pass within
 * the same tick window computes the same id — the `ON CONFLICT (tenant_id, run_id) DO NOTHING` insert
 * fires the tick exactly once with no last-fired state table (the row *is* the state). `due_at`
 * is the tick instant (≤ now), so the run is immediately due for the claim. Overlapping schedulers /
 * multiple replicas are safe: they race on the same run id and only one wins.
 *
 * Its own statement rather than `insertPlannedRuns`', so it carries its own tenant context — and
 * that separation is the whole reason this producer is named here: it is the one `--schedule-ms`
 * drives, so a scope fix applied to the shared helper would have closed the two producers that are
 * off by default and missed the one an operator turns on.
 */
export async function enqueueScheduledJobs(
  conn: PgConnection,
  options: EnqueueScheduledJobsOptions,
): Promise<readonly EnqueuedJobRun[]> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  if (!SCHEMA_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);

  const byId = new Map(options.jobs.map((j) => [j.id, j]));
  const due = scheduledJobsDue(options.jobs, { now: options.now });
  if (due.length === 0) return [];
  return withTenantContext(conn, options.tenantId, async (tx) =>
    insertDueScheduledRuns(tx, schema, options, byId, due),
  );
}

/** The statements themselves, inside the caller's tenant-scoped transaction. */
async function insertDueScheduledRuns(
  conn: PgConnection,
  schema: string,
  options: EnqueueScheduledJobsOptions,
  byId: ReadonlyMap<string, JobDeclaration>,
  due: readonly { readonly jobId: string; readonly fireAt: string }[],
): Promise<readonly EnqueuedJobRun[]> {
  const results: EnqueuedJobRun[] = [];

  for (const { jobId, fireAt } of due) {
    const job = byId.get(jobId);
    if (job === undefined || job.trigger.kind !== "scheduled") continue;
    const runKey = `scheduled::${options.tenantId}::${jobId}::${fireAt}`;
    const runId = deterministicRunId(runKey);
    const trigger = { kind: "scheduled", cron: job.trigger.cron, fireAt };
    // The tick is the run's due instant; `started_at` stays NULL until a handler begins (ADR-0611).
    const dueAt = fireAt;
    const result = await conn.query<{ run_id: unknown }>(
      `INSERT INTO ${schema}.job_runs
         (tenant_id, job_id, job_kind, run_id, trigger, due_at, status,
          input_redacted, input_data_class, output_data_class, attempts, origin_traceparent)
       VALUES ($1::uuid, $2, 'scheduled', $3::uuid, $4::jsonb, $5::timestamptz, 'pending',
               '{}'::jsonb, $6, $7, 1, $8)
       ON CONFLICT (tenant_id, run_id) DO NOTHING
       RETURNING run_id`,
      [
        options.tenantId,
        jobId,
        runId,
        JSON.stringify(trigger),
        dueAt,
        job.inputDataClass,
        job.outputDataClass,
        storableTraceparent(options.originTraceparent),
      ],
    );
    results.push({ jobId, runId, inserted: (result.rowCount ?? 0) > 0 });
  }

  return results;
}

export interface EnqueueJobRunNowOptions {
  readonly job: JobDeclaration;
  readonly tenantId: string;
  /** The enqueue time; the run's `due_at`, so it is claimable at once. */
  readonly now: string;
  /**
   * What makes this run distinct, e.g. a console re-sync's own id (ADR-0622): the run id is derived
   * from it, so a retried request enqueues the same run rather than a second one.
   */
  readonly requestKey: string;
  /**
   * The `traceparent` of the request or pass enqueuing the run (ADR-0640), stored so its execution
   * continues that trace. Absent or malformed, the run carries no origin.
   */
  readonly originTraceparent?: string | null;
  readonly schema?: string;
}

/**
 * Enqueues one run of a declared job, due now, on a person's request rather than its schedule
 * (ADR-0622: "re-sync now" for the payment-gateway sync). The row is exactly the scheduled producer's —
 * `job_kind` and the trigger are the declaration's own kind with `fireAt` = `now` — so the worker
 * claims it under the job's own concurrency and rate limits (ADR-0554) and the handler cannot tell it
 * from a tick. Idempotent by the deterministic run id over `(tenant, job, requestKey)`.
 */
/** The one row a requested run inserts, named as its columns are (ADR-0622). */
interface RequestedJobRun {
  readonly jobId: string;
  readonly jobKind: JobKind;
  readonly runId: string;
  readonly dueAt: string;
}

export async function enqueueJobRunNow(
  conn: PgConnection,
  options: EnqueueJobRunNowOptions,
): Promise<EnqueuedJobRun> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  if (!SCHEMA_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
  const job = options.job;
  const run: RequestedJobRun = {
    jobId: job.id,
    jobKind: job.trigger.kind,
    runId: deterministicRunId(`now::${options.tenantId}::${job.id}::${options.requestKey}`),
    dueAt: options.now,
  };
  const trigger =
    job.trigger.kind === "scheduled"
      ? { kind: "scheduled", cron: job.trigger.cron, fireAt: options.now }
      : { kind: job.trigger.kind, fireAt: options.now };
  return withTenantContext(conn, options.tenantId, async (tx) => {
    const result = await tx.query<{ run_id: unknown }>(
      `INSERT INTO ${schema}.job_runs
         (tenant_id, job_id, job_kind, run_id, trigger, due_at, status,
          input_redacted, input_data_class, output_data_class, attempts, origin_traceparent)
       VALUES ($1::uuid, $2, $3, $4::uuid, $5::jsonb, $6::timestamptz, 'pending',
               '{}'::jsonb, $7, $8, 1, $9)
       ON CONFLICT (tenant_id, run_id) DO NOTHING
       RETURNING run_id`,
      [
        options.tenantId,
        run.jobId,
        run.jobKind,
        run.runId,
        JSON.stringify(trigger),
        run.dueAt,
        job.inputDataClass,
        job.outputDataClass,
        storableTraceparent(options.originTraceparent),
      ],
    );
    return { jobId: run.jobId, runId: run.runId, inserted: (result.rowCount ?? 0) > 0 };
  });
}

// `latestJobClaimAt` (ADR-0630) answered "is some worker serving this job" from the last claim. It is
// gone: a claim is evidence a worker existed once, and ADR-0639's heartbeat
// (`job-worker-heartbeat.ts`) answers whether one is turning now.
