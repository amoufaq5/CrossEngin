import { processActivityBatch, type ActivityBatchResult } from "./activity-batch.js";
import type { ClaimRenewer } from "./renew.js";
import type { ActivityClaimer, ActivityProcessor, ClaimedActivity } from "./activity-types.js";
import type { BatchSkipReason } from "./batch.js";

export interface WorkflowActivityWorkerOptions {
  /** Stable id recorded on claimed rows; distinct per process for lease ownership + observability. */
  readonly workerId: string;
  readonly claimer: ActivityClaimer;
  readonly processor: ActivityProcessor;
  /**
   * Renews each claimed item just before it starts, so an item queued behind a slow one is not run
   * on a lease another worker has since taken. **Required**, and `null` is the explicit claim that
   * this worker runs without it — optional-and-absent would be the defect kept as a default.
   */
  readonly claimRenewer: ClaimRenewer | null;
  /** Max activities claimed per poll (default 20). */
  readonly batchLimit?: number;
  /** Lease each claim holds before another worker may steal it (default 30_000 ms). */
  readonly leaseMs?: number;
  /** Sleep after an empty poll (default 1_000 ms). */
  readonly idlePollMs?: number;
  /** Sleep after a poll that found work — short, to drain a backlog fast (default 0 ms). */
  readonly activePollMs?: number;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Notified when a poll cycle throws (claim error); the loop keeps running. */
  readonly onError?: (err: unknown) => void;
  /** Notified with each completed batch result (metrics / logging). */
  readonly onBatch?: (result: ActivityBatchResult) => void;
  /**
   * Wraps each poll cycle the loop runs — claim, process and release — so a caller can run it inside
   * a context of its own (the serving process opens one background trace per poll, ADR-0623). Must
   * call `run` exactly once and return its result; a throw is reported through `onError` like a
   * claim error. Not applied to a direct `runOnce()`.
   */
  readonly aroundPoll?: (run: () => Promise<ActivityBatchResult>) => Promise<ActivityBatchResult>;
  /** Notified for each claimed activity handed back instead of executed (shutdown). */
  readonly onSkipped?: (activity: ClaimedActivity, reason: BatchSkipReason) => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t === "object" && t !== null && "unref" in t) (t as { unref(): void }).unref();
  });
}

/**
 * Polls a durable activity queue and executes due activities, forever, until `stop()`. Many instances
 * run concurrently against the same queue — `claimDueActivities`' `FOR UPDATE SKIP LOCKED` gives each a
 * disjoint batch, so the fleet scales horizontally with no coordination. After a poll that found
 * work it re-polls almost immediately (drain the backlog); after an empty poll it backs off to
 * `idlePollMs`. A claim error is reported via `onError` and the loop continues (transient DB blips
 * shouldn't kill a worker).
 */
export class WorkflowActivityWorker {
  private readonly workerId: string;
  private readonly claimer: ActivityClaimer;
  private readonly processor: ActivityProcessor;
  private readonly claimRenewer: ClaimRenewer | null;
  private readonly batchLimit: number;
  private readonly leaseMs: number;
  private readonly idlePollMs: number;
  private readonly activePollMs: number;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly onError: ((err: unknown) => void) | undefined;
  private readonly onBatch: ((result: ActivityBatchResult) => void) | undefined;
  private readonly aroundPoll: ((run: () => Promise<ActivityBatchResult>) => Promise<ActivityBatchResult>) | undefined;
  private readonly onSkipped:
    | ((activity: ClaimedActivity, reason: BatchSkipReason) => void)
    | undefined;

  private running = false;
  /**
   * Distinct from `running`: it gates the *batch*, not the loop, and stays false for a direct
   * `runOnce()` so a caller driving single cycles is not told the worker is shutting down.
   */
  private stopping = false;
  private loop: Promise<void> | null = null;

  constructor(opts: WorkflowActivityWorkerOptions) {
    this.workerId = opts.workerId;
    this.claimer = opts.claimer;
    this.processor = opts.processor;
    this.claimRenewer = opts.claimRenewer;
    this.batchLimit = opts.batchLimit ?? 20;
    this.leaseMs = opts.leaseMs ?? 30_000;
    this.idlePollMs = opts.idlePollMs ?? 1_000;
    this.activePollMs = opts.activePollMs ?? 0;
    this.now = opts.now ?? (() => new Date());
    this.sleep = opts.sleep ?? defaultSleep;
    this.onError = opts.onError;
    this.onBatch = opts.onBatch;
    this.aroundPoll = opts.aroundPoll;
    this.onSkipped = opts.onSkipped;
  }

  /** Runs a single poll cycle (claim → process → release-failures) and returns its result. */
  async runOnce(): Promise<ActivityBatchResult> {
    return processActivityBatch(
      this.claimer,
      this.processor,
      {
        workerId: this.workerId,
        now: this.now().toISOString(),
        limit: this.batchLimit,
        leaseMs: this.leaseMs,
      },
      {
        ...(this.onSkipped !== undefined ? { onSkipped: this.onSkipped } : {}),
        shouldContinue: () => !this.stopping,
        claimRenewer: this.claimRenewer,
      },
    );
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Starts the poll loop (idempotent). Returns immediately; use `stop()` to await a clean halt. */
  start(): void {
    if (this.running) return;
    this.stopping = false;
    this.running = true;
    this.loop = (async () => {
      while (this.running) {
        let result: ActivityBatchResult | null = null;
        try {
          result =
            this.aroundPoll !== undefined
              ? await this.aroundPoll(() => this.runOnce())
              : await this.runOnce();
          this.onBatch?.(result);
        } catch (err) {
          this.onError?.(err);
        }
        if (!this.running) break;
        // The short sleep is for draining a backlog, so it needs a batch that made progress. A batch
        // that claimed and finished nothing — every item threw, or was skipped — used to re-poll at
        // `activePollMs` (0 by default) and re-claim the same failing items at round-trip speed.
        await this.sleep(
          result !== null && result.succeeded.length > 0 ? this.activePollMs : this.idlePollMs,
        );
      }
    })();
  }

  /**
   * Signals the loop to stop and awaits the in-flight cycle. The in-flight *batch* stops too: its
   * remaining claims are released rather than executed, so a shutdown hands them straight back to
   * the fleet instead of leaving them leased to a process that is going away.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    this.running = false;
    const loop = this.loop;
    this.loop = null;
    if (loop !== null) await loop;
  }
}
