import { isoInstant, type PgConnection } from "@crossengin/kernel-pg";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const DEFAULT_SCHEMA = "meta";
const WORKER_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

/**
 * A job worker's heartbeat (ADR-0639), in `meta.job_worker_heartbeats`.
 *
 * Before this, "is some worker serving this job" was answered from the last time a run was
 * **claimed** (ADR-0630): evidence that a worker existed once, not that one exists now. A worker that
 * died ten minutes ago still read as serving the job for up to four scheduled ticks. The heartbeat is
 * written by the worker's own poll loop, at most once per `beatEveryMs`, so a fresh row means the loop
 * that claims runs is turning, and a row older than {@link HEARTBEAT_STALE_BEATS} beats is a worker
 * that stopped, whatever it claimed before.
 *
 * The row carries its own cadence, so a reader on another replica does not have to know how often
 * that worker polls; and freshness is judged on the **database's** clock (`now() - beat_at`), never
 * the reader's, so two replicas whose clocks disagree still agree about which worker is alive.
 */

/** How many missed beats make a worker stopped: one late poll does not count, three do. */
export const HEARTBEAT_STALE_BEATS = 3;
/** The floor and ceiling on a beat's cadence; the table's CHECK holds the same bounds. */
export const HEARTBEAT_MIN_EVERY_MS = 1_000;
export const HEARTBEAT_MAX_EVERY_MS = 86_400_000;
/** A row whose last beat is older than this is a crashed worker's, and is swept by the next beat. */
export const HEARTBEAT_SWEEP_AFTER_MS = 86_400_000;

export interface JobWorkerHeartbeatOptions {
  readonly schema?: string;
}

function checkSchema(schema: string): void {
  if (!SCHEMA_RE.test(schema))
    throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
}

export interface JobWorkerBeat {
  readonly workerId: string;
  readonly jobIds: readonly string[];
  readonly beatEveryMs: number;
}

/**
 * Records that this worker's poll loop is turning and which jobs it executes. An upsert on the
 * worker id, so the row's `started_at` is the first beat and `beat_at` the latest; the same
 * statement's transaction also sweeps rows a crashed worker left a day ago. The table is
 * platform-wide (no `tenant_id`, no row-level security), so no tenant context is set.
 */
export async function recordJobWorkerHeartbeat(
  conn: PgConnection,
  beat: JobWorkerBeat,
  options: JobWorkerHeartbeatOptions = {},
): Promise<void> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  checkSchema(schema);
  if (!WORKER_ID_RE.test(beat.workerId))
    throw new Error("a job worker heartbeat needs a worker id of letters, digits and _.:-");
  if (
    !Number.isSafeInteger(beat.beatEveryMs) ||
    beat.beatEveryMs < HEARTBEAT_MIN_EVERY_MS ||
    beat.beatEveryMs > HEARTBEAT_MAX_EVERY_MS
  )
    throw new Error("a job worker heartbeat's cadence must be between 1 second and 1 day");
  await conn.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO ${schema}.job_worker_heartbeats (worker_id, job_ids, beat_every_ms, started_at, beat_at)
       VALUES ($1, $2::text[], $3::integer, now(), now())
       ON CONFLICT (worker_id) DO UPDATE SET
         job_ids = EXCLUDED.job_ids, beat_every_ms = EXCLUDED.beat_every_ms, beat_at = now()`,
      [beat.workerId, [...beat.jobIds], beat.beatEveryMs],
    );
    await tx.query(
      `DELETE FROM ${schema}.job_worker_heartbeats WHERE beat_at < now() - ($1::bigint * interval '1 millisecond')`,
      [HEARTBEAT_SWEEP_AFTER_MS],
    );
  });
}

/** Deletes this worker's row when it stops, so it reads as stopped at once rather than after three beats. */
export async function forgetJobWorkerHeartbeat(
  conn: PgConnection,
  workerId: string,
  options: JobWorkerHeartbeatOptions = {},
): Promise<void> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  checkSchema(schema);
  await conn.query(`DELETE FROM ${schema}.job_worker_heartbeats WHERE worker_id = $1`, [workerId]);
}

/** The freshest live worker executing a job, as the database judges it. */
export interface LiveJobWorker {
  readonly workerId: string;
  readonly beatAt: string;
  /** How long ago it beat, by the database's clock. */
  readonly ageMs: number;
}

/**
 * The most recently beating worker whose poll loop executes `jobId` and whose last beat is within
 * {@link HEARTBEAT_STALE_BEATS} of its own cadence, or null when none is. `excludeWorkerId` leaves out
 * the asking process, which answers for itself from what it knows at boot.
 */
export async function liveJobWorker(
  conn: PgConnection,
  jobId: string,
  options: JobWorkerHeartbeatOptions & { readonly excludeWorkerId?: string | null } = {},
): Promise<LiveJobWorker | null> {
  const schema = options.schema ?? DEFAULT_SCHEMA;
  checkSchema(schema);
  const r = await conn.query<{ worker_id: unknown; beat_at: unknown; age_ms: unknown }>(
    `SELECT worker_id, beat_at,
            (EXTRACT(EPOCH FROM (now() - beat_at)) * 1000)::bigint AS age_ms
       FROM ${schema}.job_worker_heartbeats
      WHERE $1 = ANY (job_ids)
        AND ($2::text IS NULL OR worker_id <> $2::text)
        AND beat_at >= now() - ($3::integer * beat_every_ms * interval '1 millisecond')
      ORDER BY beat_at DESC, worker_id
      LIMIT 1`,
    [jobId, options.excludeWorkerId ?? null, HEARTBEAT_STALE_BEATS],
  );
  const row = r.rows[0];
  if (row === undefined) return null;
  const beatAt = isoInstant(row.beat_at);
  const age = typeof row.age_ms === "string" ? Number(row.age_ms) : row.age_ms;
  if (typeof row.worker_id !== "string" || beatAt === null || typeof age !== "number") return null;
  return { workerId: row.worker_id, beatAt, ageMs: Math.max(0, age) };
}

/**
 * A heartbeat writer for one worker, throttled so a poll loop can call {@link beat} on every turn and
 * the table is written at most once per `beatEveryMs`. A failed write is handed to `onError` and the
 * next turn tries again; it never stops the poll loop, because the heartbeat is evidence for a reader
 * and not a condition of claiming work.
 */
export function buildJobWorkerHeartbeat(input: {
  readonly conn: PgConnection;
  readonly beat: JobWorkerBeat;
  readonly options?: JobWorkerHeartbeatOptions;
  readonly onError: (err: unknown) => void;
  readonly nowMs?: () => number;
}): { beat(): Promise<void>; stop(): Promise<void> } {
  const nowMs = input.nowMs ?? Date.now;
  let last: number | null = null;
  let inFlight: Promise<void> | null = null;
  let stopped = false;
  return {
    async beat() {
      if (stopped || inFlight !== null) return;
      const at = nowMs();
      if (last !== null && at - last < input.beat.beatEveryMs) return;
      last = at;
      inFlight = recordJobWorkerHeartbeat(input.conn, input.beat, input.options)
        .catch((err: unknown) => {
          // A failed beat is retried on the next turn rather than after a whole cadence.
          last = null;
          input.onError(err);
        })
        .finally(() => {
          inFlight = null;
        });
      await inFlight;
    },
    async stop() {
      stopped = true;
      if (inFlight !== null) await inFlight;
      try {
        await forgetJobWorkerHeartbeat(input.conn, input.beat.workerId, input.options);
      } catch (err) {
        input.onError(err);
      }
    },
  };
}
