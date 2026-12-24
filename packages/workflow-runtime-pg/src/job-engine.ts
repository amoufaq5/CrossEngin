import type { PgConnection } from "@crossengin/kernel-pg";
import {
  jobCancellationDisposition,
  nextRetryAt,
  type DeadLetterReason,
  type OnFailure,
  type RetryPolicy,
} from "@crossengin/jobs";

import { finalizeCancelledJobRun } from "./job-cancellation.js";
import { withTenantContext } from "./tenant-context.js";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const DEFAULT_SCHEMA = "meta";

/** A structured job failure — a stable code plus an optional human message, stored on the run. */
export interface JobError {
  readonly code: string;
  readonly message?: string;
}

/**
 * What a job handler returns. `completed` finishes the run (with an optional redactable output);
 * `failed` records the error and — depending on `retryable` and the attempt ceiling — either retries
 * or dead-letters. A handler that *throws* is a retryable failure (`handler_threw`) counted against
 * the same ceiling and backoff: it used to leave the run `pending` with no attempt consumed, so a
 * handler with a deterministic bug was re-claimed at poll speed for ever (R15-04).
 */
export type JobHandlerResult =
  | { readonly status: "completed"; readonly output?: unknown }
  | { readonly status: "failed"; readonly error: JobError; readonly retryable?: boolean };

/** The claimed run's context handed to a handler at execution time. */
export interface JobHandlerContext {
  readonly runId: string;
  readonly tenantId: string;
  readonly jobDefinitionId: string;
  readonly jobKind: string;
  readonly attempts: number;
  readonly trigger: unknown;
  readonly input: unknown;
  /**
   * Aborted when a cancellation is observed while this handler runs. The *only* way a running handler
   * stops: nothing preempts it, so a handler that never reads this signal runs to completion. Honour
   * it by throwing (or returning `failed`) — either lands the run as `cancelled`, never as a retry.
   */
  readonly signal: AbortSignal;
}

export type JobHandler = (ctx: JobHandlerContext) => Promise<JobHandlerResult>;

/**
 * A registered handler plus its retry configuration (from the job definition). The ceiling is
 * `retry.maxAttempts` when a `retry` policy is supplied, else `maxAttempts`, else 1 (no retry). A
 * `retry.backoff` defers each re-attempt via `due_at` (see `executeJobRun`); without one, retries
 * are immediate. An optional `jitterRng` (`[0,1)` sampler) enables jitter on the backoff.
 */
export interface JobHandlerRegistration {
  readonly handler: JobHandler;
  readonly maxAttempts?: number;
  readonly retry?: RetryPolicy;
  readonly jitterRng?: () => number;
  /**
   * The declaration's `onFailure`, which decides whether a terminal failure is written to
   * `meta.dead_letter_jobs`. Optional because a caller may register a handler without a declaration
   * in hand; absent means the default, which is to record — a dead letter is a record of work that
   * did not happen, and `swallow-and-log` is the one strategy that asks for silence, so it has to be
   * *stated* rather than inferred from a missing field.
   */
  readonly onFailure?: OnFailure;
  /**
   * The governance this run's **company** declared for the job, when it may differ per company
   * (ADR-0548). A company's own activated design can redeclare a job this binary serves — another
   * cron, another retry ceiling, another failure strategy — while one registration is shared by
   * every company. Asked once per run, before the handler; `null` means *this company declares the
   * job's governance as registered*, and the fields above apply. A throw is a retryable failure
   * under the registered ceiling (`job_governance_unresolved`) and the handler is not run, because
   * running it under a policy the company did not declare is the defect this field exists to end.
   */
  readonly governanceFor?: (tenantId: string) => Promise<JobRunGovernance | null>;
}

/** The part of a registration a company's own declaration decides (ADR-0548). */
export type JobRunGovernance = Pick<
  JobHandlerRegistration,
  "maxAttempts" | "retry" | "jitterRng" | "onFailure"
>;

/**
 * Resolves a job run to a handler: an exact `job_id` (definition) match wins, else a per-`job_kind`
 * fallback. Mirrors the activity `ActivityRegistry`'s specific-then-kind resolution so the two work
 * types register handlers the same way.
 */
export class JobHandlerRegistry {
  private readonly byDefinition = new Map<string, JobHandlerRegistration>();
  private readonly byKind = new Map<string, JobHandlerRegistration>();

  register(jobDefinitionId: string, registration: JobHandlerRegistration): this {
    this.byDefinition.set(jobDefinitionId, registration);
    return this;
  }

  registerForKind(jobKind: string, registration: JobHandlerRegistration): this {
    this.byKind.set(jobKind, registration);
    return this;
  }

  resolve(jobDefinitionId: string, jobKind: string): JobHandlerRegistration | undefined {
    return this.byDefinition.get(jobDefinitionId) ?? this.byKind.get(jobKind);
  }
}

export interface PostgresJobRunEngineOptions {
  readonly schema?: string;
  readonly now?: () => Date;
  /**
   * Reported when the dead-letter row could not be written. The terminal status has already
   * committed by then, so the failure is handed over rather than raised — raising would turn a
   * recorded failure into a thrown one to protect a projection of it (ADR-0333's rule for the
   * integrity verdict row, same shape).
   */
  readonly onDeadLetterError?: (err: unknown, detail: { readonly runId: string }) => void;
}

/**
 * What became of the dead-letter row for a terminal failure.
 *
 * `suppressed` is the declaration's own `swallow-and-log` strategy, not an error. `already_recorded`
 * is the unique `(tenant_id, run_id)` constraint doing its job on a re-finalize. `failed` means the
 * run's status committed and its dead-letter row did not — the one outcome an operator has to see,
 * which is why it is on the result and not only in a log line.
 */
export const JOB_DEAD_LETTER_OUTCOMES = [
  "recorded",
  "already_recorded",
  "suppressed",
  "failed",
] as const;
export type JobDeadLetterOutcome = (typeof JOB_DEAD_LETTER_OUTCOMES)[number];

/**
 * How a terminal disposition maps to the catalog's `reason` CHECK.
 *
 * A total map over the two terminal failure dispositions, derived rather than chosen at the call
 * site: `dead-lettered` is reached only when a *retryable* error exhausted its attempt ceiling, and
 * `failed` only when the error was not retryable, so the reason is a fact about the path taken.
 * `cancelled` and `timeout` are the other two members of `DeadLetterReasonSchema` and neither is
 * reachable from here — a cancellation is terminal by request and finalized by
 * `finalizeCancelledJobRun`, and nothing in this engine imposes a timeout.
 */
export const JOB_DEAD_LETTER_REASONS: Readonly<
  Record<"failed" | "dead-lettered", DeadLetterReason>
> = Object.freeze({
  "dead-lettered": "max-retries-exceeded",
  failed: "permanent-error",
});

/** The terminal disposition of an `executeJobRun` call. */
export type JobRunDisposition =
  | "completed"
  | "failed"
  | "dead-lettered"
  | "retry_scheduled"
  | "cancelled"
  | "not_claimable";

export interface ExecuteJobRunResult {
  readonly runId: string;
  /** `false` when the handler never ran: the run was not `pending`, or a cancellation preceded it. */
  readonly executed: boolean;
  readonly disposition: JobRunDisposition;
  readonly attempts?: number;
  /** Which checkpoint honoured a cancellation (`cancelled` dispositions only). */
  readonly cancelledAt?: "before_handler" | "cooperative_abort";
  /** Present on `failed` / `dead-lettered` only: what became of the dead-letter row. */
  readonly deadLetter?: JobDeadLetterOutcome;
}

/** Per-execution inputs. `signal` is the cooperative cancellation channel handed to the handler. */
export interface ExecuteJobRunOptions {
  readonly signal?: AbortSignal;
  /**
   * The worker that holds the run's claim — the fencing token. **Required**, and `null` is the
   * explicit claim that this call holds none. With a worker id, the read and every finalizing
   * `UPDATE` carry `claimed_by = <worker>`, so a worker whose lease lapsed and was taken by another
   * neither starts the run nor writes its outcome over the new holder's — before this, a stale
   * worker's retry path set `claimed_by = NULL` on a run another worker was executing, letting a
   * third start it (R15-03). Optional-with-no-fence would be the defect kept as a default.
   */
  readonly claimedBy: string | null;
}

/** A thrown handler's message, bounded before it is stored on the run. */
const THROWN_MESSAGE_BUDGET = 500;

/** `AND claimed_by = $n` when the caller holds a claim, nothing when it declared it holds none. */
function fenceClause(claimedBy: string | null, position: number): string {
  return claimedBy === null ? "" : ` AND claimed_by = $${position.toString()}`;
}

/**
 * The fence's bind value, spread **last** into an array literal: a spread is the one shape the
 * workspace's binding rules cannot see past, so it must follow every positional value they check.
 */
function fenceParam(claimedBy: string | null): readonly string[] {
  return claimedBy === null ? [] : [claimedBy];
}

/** A signal that is never aborted — the default when no cancellation watcher is wired. */
const NEVER_ABORTED: AbortSignal = new AbortController().signal;

interface RunRow {
  readonly job_id: unknown;
  readonly job_kind: unknown;
  readonly attempts: unknown;
  readonly trigger: unknown;
  readonly input_redacted: unknown;
  readonly cancel_requested_at: unknown;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v instanceof Date ? v.toISOString() : String(v ?? "");
}
function int(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v)
    ? v
    : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))
      ? Number(v)
      : fallback;
}
function parseJson(v: unknown): unknown {
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  }
  return v ?? null;
}

/**
 * Executes a single claimed job run: dispatches to the registered handler (by definition, then kind),
 * and finalizes the run's status from the handler's result. Crash-safe by design — the run stays
 * `pending` through execution (mutual exclusion is the worker's lease, not a `running` status), so a
 * crashed worker's run is re-claimed once its lease lapses; the finalizing `UPDATE` is guarded by
 * `status = 'pending'`, so a duplicate execution is a no-op (`rowCount = 0`). This is the job analog
 * of the activity engine's `executeScheduledActivity`. Every query is scoped by both `tenant_id`
 * and `run_id` in its predicate **and** runs inside the run's own tenant RLS context, each in its
 * own short transaction. The comment this replaces said the connection was "platform-scoped
 * (RLS-bypassing, like the rest of `workflow-runtime-pg`)", which was the false premise behind the
 * defect: a worker's connection is whatever role the deployment configured, and only a table's
 * *owner* bypasses RLS — so on a least-privilege serving role every statement here read or wrote
 * zero rows (ADR-0389).
 *
 * Terminal mapping: `completed` → completed; `failed` retryable with attempts remaining → back to
 * `pending` (attempts + 1, claim cleared, immediately due); `failed` non-retryable → `failed`;
 * `failed` retryable but ceiling reached → `dead-lettered`. An unresolved handler is a non-retryable
 * `failed` (`handler_not_found`) rather than an infinite re-claim.
 */
export class PostgresJobRunEngine {
  private readonly schema: string;
  private readonly now: () => Date;
  private readonly onDeadLetterError:
    | ((err: unknown, detail: { readonly runId: string }) => void)
    | undefined;

  constructor(
    private readonly conn: PgConnection,
    private readonly registry: JobHandlerRegistry,
    options: PostgresJobRunEngineOptions = {},
  ) {
    this.schema = options.schema ?? DEFAULT_SCHEMA;
    if (!SCHEMA_RE.test(this.schema)) {
      throw new Error(`invalid schema identifier: ${JSON.stringify(this.schema)}`);
    }
    this.now = options.now ?? (() => new Date());
    this.onDeadLetterError = options.onDeadLetterError;
  }

  async executeJobRun(
    runId: string,
    tenantId: string,
    options: ExecuteJobRunOptions,
  ): Promise<ExecuteJobRunResult> {
    const execStart = this.now().getTime();
    const signal = options.signal ?? NEVER_ABORTED;
    const claimedBy = options.claimedBy;

    // **One short transaction per statement, and deliberately not one across the handler.**
    // `registration.handler(...)` below is arbitrary deployment code that may run for minutes; a
    // transaction held open across it is an idle-in-transaction connection holding its locks and a
    // pool slot for the handler's whole duration. So this read is scoped here and each finalizing
    // `UPDATE` is scoped at its own call site — the instinct to hoist one wrapper around the method
    // is the thing to resist.
    //
    // Unscoped, this `SELECT` matched **0 rows** as any role but the table's owner, because
    // `meta.job_runs` carries one `ALL`-scope isolation policy and with no context its predicate is
    // `tenant_id = NULL` — so `executeJobRun` answered `not_claimable` for a run that exists, which
    // is a queue able to enqueue rows it can never execute. Softer than the enqueue's 42501 and the
    // same defect: a silent zero reads exactly like an empty queue. The scope is a fact about the
    // *row*, not about the worker's connection, which stays cross-tenant for the claim
    // (`tenant-context.ts`).
    const read = await withTenantContext(this.conn, tenantId, async (tx) =>
      tx.query<RunRow>(
        `SELECT job_id, job_kind, attempts, trigger, input_redacted, cancel_requested_at
         FROM ${this.schema}.job_runs
        WHERE run_id = $1 AND tenant_id = $2::uuid AND status = 'pending'${fenceClause(claimedBy, 3)}`,
        [runId, tenantId, ...fenceParam(claimedBy)],
      ),
    );
    const row = read.rows[0];
    if (row === undefined) {
      return { runId, executed: false, disposition: "not_claimable" };
    }

    // A cancellation that landed between the claim and here. Checked before the handler is resolved,
    // let alone invoked, so the strongest promise the engine can make — the handler never ran — holds
    // even when the worker's own pre-flight check missed the window.
    if (row.cancel_requested_at !== null && row.cancel_requested_at !== undefined) {
      return this.finalizeCancellation(runId, tenantId, claimedBy, "before_handler", null);
    }

    const jobDefinitionId = str(row.job_id);
    const jobKind = str(row.job_kind);
    const attempts = int(row.attempts, 1);
    const registration = this.registry.resolve(jobDefinitionId, jobKind);

    if (registration === undefined) {
      // Recorded as a dead letter with no `onFailure` to consult: a run this process cannot execute
      // is exactly what the dead-letter queue is for, and the declaration that would have asked for
      // silence is the thing that is missing. With `claimDueJobs`' `serves` filter in place this is
      // reachable only when a handler is deregistered between the claim and the execute.
      return this.finalizeFailure(
        runId,
        tenantId,
        claimedBy,
        execStart,
        "failed",
        {
          code: "handler_not_found",
          message: `no handler for job ${jobDefinitionId} (kind ${jobKind})`,
        },
        { jobDefinitionId, attempts, input: row.input_redacted },
      );
    }

    // The company's own governance, when the registration varies it per company (ADR-0548). Asked
    // before the handler so the handler never runs under a ceiling or strategy the company did not
    // declare; the handler and every field the company did not redeclare stay the registration's.
    let governed: JobHandlerRegistration = registration;
    let governanceUnresolved = false;
    if (registration.governanceFor !== undefined) {
      try {
        const g = await registration.governanceFor(tenantId);
        if (g !== null) governed = { handler: registration.handler, ...g };
      } catch {
        governanceUnresolved = true;
      }
    }

    let settlement: { readonly outcome: "completed" | "failed"; readonly result: JobHandlerResult };
    if (governanceUnresolved) {
      settlement = {
        outcome: "failed",
        result: {
          status: "failed",
          retryable: true,
          error: {
            code: "job_governance_unresolved",
            message:
              "the retry policy this company declares for the job could not be read; the handler was not run",
          },
        },
      };
    } else {
      // `started_at` is when this attempt's handler began (ADR-0611), so it is written here and
      // nowhere else: after the run was read, its handler resolved and its governance asked, and
      // immediately before the call. Its own short transaction for the read's reason above. The same
      // fence as every finalize, so a worker whose lease was taken does not stamp another worker's
      // attempt — and a stamp that matches nothing is that lost lease, answered as the finalizes do.
      const startedAt = this.now().toISOString();
      const stamped = await withTenantContext(this.conn, tenantId, async (tx) =>
        tx.query(
          `UPDATE ${this.schema}.job_runs
              SET started_at = $3::timestamptz
            WHERE run_id = $1 AND tenant_id = $2::uuid AND status = 'pending'${fenceClause(claimedBy, 4)}`,
          [runId, tenantId, startedAt, ...fenceParam(claimedBy)],
        ),
      );
      if ((stamped.rowCount ?? 0) === 0)
        return { runId, executed: false, disposition: "not_claimable" };
      try {
        const handled = await governed.handler({
          runId,
          tenantId,
          jobDefinitionId,
          jobKind,
          attempts,
          trigger: parseJson(row.trigger),
          input: parseJson(row.input_redacted),
          signal,
        });
        settlement = {
          outcome: handled.status === "completed" ? "completed" : "failed",
          result: handled,
        };
      } catch (err) {
        // An aborted throw is a cancellation, and it is terminal: re-claiming it would restart the
        // work someone stopped. An *unaborted* throw used to propagate and leave the run `pending`
        // with no attempt consumed — "transient infra trouble" — and the batch released it and the
        // loop re-claimed it at once, so a handler with a deterministic bug ran for ever at poll speed
        // with nothing recorded on the row. It is a retryable failure now, under the declared ceiling
        // and backoff, so a transient fault is retried and a permanent one is dead-lettered.
        if (signal.aborted) {
          return this.finalizeCancellation(
            runId,
            tenantId,
            claimedBy,
            "cooperative_abort",
            execStart,
            attempts,
          );
        }
        const message = err instanceof Error ? err.message : String(err);
        settlement = {
          outcome: "failed",
          result: {
            status: "failed",
            retryable: true,
            error: { code: "handler_threw", message: message.slice(0, THROWN_MESSAGE_BUDGET) },
          },
        };
      }
    }

    if (
      jobCancellationDisposition({
        handlerOutcome: settlement.outcome,
        cancelRequested: signal.aborted,
      }) === "cancelled"
    ) {
      return this.finalizeCancellation(
        runId,
        tenantId,
        claimedBy,
        "cooperative_abort",
        execStart,
        attempts,
      );
    }

    const result = settlement.result;

    if (result.status === "completed") {
      const completedAt = this.now();
      const durationMs = Math.max(0, completedAt.getTime() - execStart);
      // Its own transaction, opened after the handler returned: an `UPDATE` refused by RLS matches
      // zero rows *silently*, so unscoped this reported `not_claimable` for work that succeeded.
      const updated = await withTenantContext(this.conn, tenantId, async (tx) =>
        tx.query(
          `UPDATE ${this.schema}.job_runs
            SET status = 'completed', completed_at = $3::timestamptz, duration_ms = $4,
                output_redacted = $5::jsonb, claimed_by = NULL, claim_expires_at = NULL
          WHERE run_id = $1 AND tenant_id = $2::uuid AND status = 'pending'${fenceClause(claimedBy, 6)}`,
          [
            runId,
            tenantId,
            completedAt.toISOString(),
            durationMs,
            JSON.stringify(result.output ?? null),
            ...fenceParam(claimedBy),
          ],
        ),
      );
      if ((updated.rowCount ?? 0) === 0)
        return { runId, executed: false, disposition: "not_claimable" };
      return { runId, executed: true, disposition: "completed", attempts };
    }

    const ceiling =
      governed.retry?.maxAttempts ??
      (governed.maxAttempts !== undefined ? governed.maxAttempts : 1);
    const maxAttempts = ceiling >= 1 ? Math.floor(ceiling) : 1;
    const willRetry = result.retryable === true && attempts < maxAttempts;

    if (willRetry) {
      // Defer the re-claim by the policy's backoff: due_at = now + delay (>= now = immediate).
      const dueAt = nextRetryAt(
        governed.retry,
        attempts,
        this.now().toISOString(),
        governed.jitterRng,
      );
      const updated = await withTenantContext(this.conn, tenantId, async (tx) =>
        tx.query(
          `UPDATE ${this.schema}.job_runs
            SET attempts = attempts + 1, error = $3::jsonb, due_at = $4::timestamptz,
                claimed_by = NULL, claim_expires_at = NULL
          WHERE run_id = $1 AND tenant_id = $2::uuid AND status = 'pending'${fenceClause(claimedBy, 5)}`,
          [runId, tenantId, JSON.stringify(result.error), dueAt, ...fenceParam(claimedBy)],
        ),
      );
      if ((updated.rowCount ?? 0) === 0)
        return { runId, executed: false, disposition: "not_claimable" };
      return { runId, executed: true, disposition: "retry_scheduled", attempts: attempts + 1 };
    }

    const disposition: "failed" | "dead-lettered" =
      result.retryable === true ? "dead-lettered" : "failed";
    return this.finalizeFailure(runId, tenantId, claimedBy, execStart, disposition, result.error, {
      jobDefinitionId,
      attempts,
      input: row.input_redacted,
      ...(governed.onFailure !== undefined ? { onFailure: governed.onFailure } : {}),
    });
  }

  /**
   * Writes the `meta.dead_letter_jobs` row for a terminal failure — the first writer this table has
   * ever had. It was declared in Phase 1 and referenced by nothing in the workspace, so a run that
   * exhausted its retries flipped a status column and left no record anywhere of *what* did not
   * happen; the one question a dead-letter queue exists to answer ("what needs a human") had no
   * data behind it. ADR-0300's class, in the job subsystem.
   *
   * Three things are deliberate. The write is **after** the status update and its outcome is
   * reported rather than thrown, because the terminal status has committed and a throw here would
   * turn a recorded failure into an unrecorded exception. `reprocessable` is left to the catalog's
   * `DEFAULT true`, because whether this run can be re-driven is a property of the job rather than
   * of this engine, and a default of `true` is the recoverable direction. And the `ON CONFLICT`
   * target is the declared `(tenant_id, run_id)` unique constraint, so a re-finalize after a lost
   * race is `already_recorded` rather than a second row for one failure.
   *
   * A **fourth** thing is deliberate and is why the statement is wrapped: `meta.dead_letter_jobs`
   * carries one `ALL`-scope isolation policy with a NULL `WITH CHECK`, so as any role but the
   * table's owner this `INSERT` was refused 42501 — and because the outcome here is reported rather
   * than thrown, the refusal surfaced as `"failed"` through `onDeadLetterError` and the run stayed
   * terminal with no record of what did not happen. That is softer than the enqueue's 42501, which
   * escapes to the caller, and it is the same defect: the one question a dead-letter queue exists to
   * answer had no data behind it *again*, one layer in. The scope is `input.tenantId` — a fact about
   * the row being written, not about the worker's connection, which stays deliberately cross-tenant
   * for the claim (`tenant-context.ts`).
   */
  private async recordDeadLetter(input: {
    readonly runId: string;
    readonly tenantId: string;
    readonly jobDefinitionId: string;
    readonly disposition: "failed" | "dead-lettered";
    readonly attempts: number;
    readonly error: JobError;
    readonly inputRedacted: unknown;
    readonly onFailure?: OnFailure;
  }): Promise<JobDeadLetterOutcome> {
    if (input.onFailure?.strategy === "swallow-and-log") return "suppressed";
    // `DeadLetterRecord.finalError` is `{kind, message}` with `message` non-empty, while a
    // `JobHandlerResult` failure carries `{code, message?}` — so the code is the message when the
    // handler gave none. The kind follows the path: `dead-lettered` is only reached from a
    // retryable error, `failed` only from a non-retryable one.
    const finalError = {
      kind: input.disposition === "dead-lettered" ? "retryable" : "permanent",
      message:
        input.error.message !== undefined && input.error.message !== ""
          ? input.error.message
          : input.error.code,
      code: input.error.code,
    };
    try {
      const inserted = await withTenantContext(this.conn, input.tenantId, async (tx) =>
        tx.query(
          `INSERT INTO ${this.schema}.dead_letter_jobs
           (tenant_id, job_id, run_id, reason, attempt_count, final_error, input_redacted)
         VALUES ($1::uuid, $2, $3::uuid, $4, $5, $6::jsonb, $7::jsonb)
         ON CONFLICT (tenant_id, run_id) DO NOTHING`,
          [
            input.tenantId,
            input.jobDefinitionId,
            input.runId,
            JOB_DEAD_LETTER_REASONS[input.disposition],
            Math.max(1, Math.floor(input.attempts)),
            JSON.stringify(finalError),
            JSON.stringify(input.inputRedacted ?? null),
          ],
        ),
      );
      return (inserted.rowCount ?? 0) > 0 ? "recorded" : "already_recorded";
    } catch (err) {
      this.onDeadLetterError?.(err, { runId: input.runId });
      return "failed";
    }
  }

  /**
   * Writes the terminal `cancelled` and reports which checkpoint honoured it. `execStart === null`
   * means the handler never ran, so the row carries no duration. A `false` from the store means the
   * run was no longer cancellable — reported as `not_claimable`, the same idempotent no-op every
   * other finalize path uses when it loses the row.
   */
  private async finalizeCancellation(
    runId: string,
    tenantId: string,
    claimedBy: string | null,
    checkpoint: "before_handler" | "cooperative_abort",
    execStart: number | null,
    attempts?: number,
  ): Promise<ExecuteJobRunResult> {
    const completedAt = this.now();
    const honoured = await finalizeCancelledJobRun(this.conn, {
      runId,
      tenantId,
      checkpoint,
      now: completedAt.toISOString(),
      durationMs: execStart === null ? null : Math.max(0, completedAt.getTime() - execStart),
      schema: this.schema,
      claimedBy,
    });
    const executed = checkpoint === "cooperative_abort";
    const withAttempts = attempts !== undefined ? { attempts } : {};
    if (!honoured) {
      return { runId, executed, disposition: "not_claimable", ...withAttempts };
    }
    return { runId, executed, disposition: "cancelled", cancelledAt: checkpoint, ...withAttempts };
  }

  private async finalizeFailure(
    runId: string,
    tenantId: string,
    claimedBy: string | null,
    execStart: number,
    disposition: "failed" | "dead-lettered",
    error: JobError,
    deadLetter: {
      readonly jobDefinitionId: string;
      readonly attempts: number;
      readonly input: unknown;
      readonly onFailure?: OnFailure;
    },
  ): Promise<ExecuteJobRunResult> {
    const completedAt = this.now();
    const durationMs = Math.max(0, completedAt.getTime() - execStart);
    // Its own transaction, and this is the one that makes `recordDeadLetter`'s own scoping reachable
    // at all: unscoped, this `UPDATE` matched zero rows as a non-owner, so the `rowCount === 0` guard
    // below returned `not_claimable` **before** the dead-letter write was ever attempted — the fence
    // one layer down could never fire, and a terminal failure left no record of what did not happen.
    const updated = await withTenantContext(this.conn, tenantId, async (tx) =>
      tx.query(
        `UPDATE ${this.schema}.job_runs
          SET status = $3, completed_at = $4::timestamptz, duration_ms = $5,
              error = $6::jsonb, claimed_by = NULL, claim_expires_at = NULL
        WHERE run_id = $1 AND tenant_id = $2::uuid AND status = 'pending'${fenceClause(claimedBy, 7)}`,
        [
          runId,
          tenantId,
          disposition,
          completedAt.toISOString(),
          durationMs,
          JSON.stringify(error),
          ...fenceParam(claimedBy),
        ],
      ),
    );
    // A lost guard means another worker already finalized this run — and wrote (or suppressed) its
    // own dead letter. Writing one here would attribute the failure to an execution that did not
    // settle it, so the row is left alone exactly as the status is.
    if ((updated.rowCount ?? 0) === 0)
      return { runId, executed: false, disposition: "not_claimable" };
    const recorded = await this.recordDeadLetter({
      runId,
      tenantId,
      jobDefinitionId: deadLetter.jobDefinitionId,
      disposition,
      attempts: deadLetter.attempts,
      error,
      inputRedacted: parseJson(deadLetter.input),
      ...(deadLetter.onFailure !== undefined ? { onFailure: deadLetter.onFailure } : {}),
    });
    return {
      runId,
      executed: true,
      disposition,
      attempts: deadLetter.attempts,
      deadLetter: recorded,
    };
  }
}
