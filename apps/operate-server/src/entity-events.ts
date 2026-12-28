import type { JobDeclaration } from "@crossengin/jobs";
import type { PgConnection } from "@crossengin/kernel-pg";
import type { EntityEvent, EntityEventSink } from "@crossengin/operate-runtime";
import { enqueueJobsForEvent, enqueueJobsForEventWithin } from "@crossengin/workflow-runtime-pg";

export interface PostgresEntityEventSinkOptions {
  /**
   * The transaction the write that raised the event is running in (`AmbientTransactions.current`,
   * ADR-0652), or undefined outside one. **Required**: the sink runs as a write effect, and an
   * omitted reader would enqueue on the pool while the write holds its connection — ADR-0422's
   * deadlock shape, restated as a default.
   */
  readonly currentTransaction: () => PgConnection | undefined;
  /**
   * The current `traceparent` (ADR-0640), stored on each run enqueued so its execution continues this
   * trace. Absent, runs carry no origin.
   */
  readonly originTraceparent?: () => string | null;
  readonly schema?: string;
  readonly now?: () => Date;
  /** Notified if an enqueue throws — emission is best-effort and must not fail the originating write. */
  readonly onError?: (err: unknown) => void;
  /** Notified after a successful enqueue (metrics / logging). */
  readonly onEnqueue?: (event: EntityEvent, enqueuedRunIds: readonly string[]) => void;
}

/**
 * An `EntityEventSink` that turns a served entity write into `pending` job runs: it maps the
 * `EntityEvent` to a `DomainEvent` and calls `enqueueJobsForEvent`, so every event-triggered (and
 * delayed) job whose `eventName` matches the write fires through the durable queue the worker fleet
 * drains. Idempotent by the producer's deterministic `run_id` + `ON CONFLICT DO NOTHING` (keyed on the
 * event's `idempotencyKey`). The connection is platform-scoped; the event's tenant rides on each row.
 * Failures are swallowed (routed to `onError`) — emitting jobs must never fail the user's write.
 *
 * **Inside the write's own transaction** (ADR-0652). It used to enqueue on the pool from inside the
 * write effect: a second pooled connection while the write held the first (ADR-0422's deadlock shape,
 * which with every pooled connection held by a write waits for ever), and a run committed whether or
 * not the write did — so a worker could claim a run for a record that rolled back, or before the
 * record it names was visible. Now, inside a transaction, the runs are inserted on that transaction,
 * in a savepoint: a failed enqueue rolls back to the savepoint and is reported, so the write goes on
 * exactly as healthy as before (the best-effort contract is unchanged), and a run exists iff the write
 * committed. Outside every transaction (a store that writes without one) it enqueues as before.
 */
export class PostgresEntityEventSink implements EntityEventSink {
  constructor(
    private readonly conn: PgConnection,
    /** Fixed, or asked per event's tenant (ADR-0541): a company's served manifest decides its jobs. */
    private readonly jobs:
      | readonly JobDeclaration[]
      | ((tenantId: string) => Promise<readonly JobDeclaration[]>),
    private readonly options: PostgresEntityEventSinkOptions,
  ) {}

  async emit(event: EntityEvent): Promise<void> {
    const now = (this.options.now ?? (() => new Date()))().toISOString();
    const schemaOpt = this.options.schema !== undefined ? { schema: this.options.schema } : {};
    try {
      const jobs = typeof this.jobs === "function" ? await this.jobs(event.tenantId) : this.jobs;
      if (jobs.length === 0) {
        this.options.onEnqueue?.(event, []);
        return;
      }
      const input = {
        event: {
          name: event.name,
          tenantId: event.tenantId,
          data: event.data,
          idempotencyKey: event.idempotencyKey,
          occurredAt: now,
        },
        jobs,
        now,
        ...schemaOpt,
        originTraceparent: this.options.originTraceparent?.() ?? null,
      };
      const tx = this.options.currentTransaction();
      const enqueued =
        tx === undefined
          ? await enqueueJobsForEvent(this.conn, input)
          : await inSavepoint(tx, () => enqueueJobsForEventWithin(tx, input));
      this.options.onEnqueue?.(
        event,
        enqueued.map((e) => e.runId),
      );
    } catch (err) {
      this.options.onError?.(err);
    }
  }
}

/**
 * Runs `fn` on the held transaction inside a savepoint: released when it succeeds, rolled back to and
 * released when it throws, so a failed enqueue leaves the write's transaction usable (no
 * `25P02 current transaction is aborted` for the statements after it) and rethrows for `onError`.
 */
async function inSavepoint<T>(tx: PgConnection, fn: () => Promise<T>): Promise<T> {
  await tx.query("SAVEPOINT ce_entity_event");
  try {
    const out = await fn();
    await tx.query("RELEASE SAVEPOINT ce_entity_event");
    return out;
  } catch (err) {
    await tx.query("ROLLBACK TO SAVEPOINT ce_entity_event");
    await tx.query("RELEASE SAVEPOINT ce_entity_event");
    throw err;
  }
}
