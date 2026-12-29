/**
 * The bank-feed revocation retry, run at its own time rather than at the next hourly job (ADR-0641).
 *
 * ADR-0631 retried a revocation that failed at disconnect on the bank-feed job's scheduled run, which
 * is hourly — so an attempt due at 10:01 waited until the 11:00 run, and the credentials it is kept
 * for were held for up to an hour longer than the schedule said. This keeps one in-process timer per
 * pending revocation, set for the moment its next attempt is due; when it fires, the company's due
 * revocations are retried through the same conditional claim the job uses, so a replica and the job
 * racing the timer still call the provider once.
 *
 * **Why not a deployment-wide probe.** `meta.bank_feed_connections` carries one tenant-isolation
 * policy, so the confined serving role can only ask one tenant at a time. The timers are armed where
 * the facts already are: when a disconnect leaves a revocation pending, when a retry moves the next
 * attempt, and once at boot (`armPendingRevocations`, one short read per tenant) so a restart does not
 * leave a pending revocation waiting for the hourly job. The hourly job's retry stays as the backstop.
 *
 * **Not hammering the provider.** A timer never fires sooner than `minDelayMs` after it was set, the
 * claim holds a revocation for ten minutes once taken, and the waits between attempts double from an
 * hour (ADR-0631) — so a timer that fires early, or a clock a little ahead of the database's, costs a
 * claim that finds nothing due and one re-armed timer, never a second provider call. A small random
 * jitter keeps replicas from claiming in the same instant.
 *
 * **Bounded.** At most `maxArmed` timers; past that, a pending revocation waits for the hourly job
 * as before, and the first such one is reported. A pending revocation is a disconnect whose provider
 * was down, so the bound is far above anything a deployment holds.
 */

export interface RevocationTimerOptions {
  /** Retries the company's due revocations: `BankFeedService.retryRevocations`. */
  readonly retry: (tenantId: string) => Promise<unknown>;
  /** Told when a retry throws; the timer is not re-armed by a failure, the hourly job retries it. */
  readonly onError: (tenantId: string, error: unknown) => void;
  /** Told once when the bound is first reached. */
  readonly onCapacity?: (armed: number) => void;
  readonly now?: () => number;
  readonly minDelayMs?: number;
  readonly jitterMs?: number;
  readonly maxArmed?: number;
  readonly random?: () => number;
  readonly setTimer?: (fn: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

export const REVOCATION_TIMER_MIN_DELAY_MS = 60_000;
export const REVOCATION_TIMER_JITTER_MS = 30_000;
export const REVOCATION_TIMER_MAX_ARMED = 10_000;
/** Node's `setTimeout` takes a 32-bit delay; a longer one would fire at once. */
const MAX_TIMEOUT_MS = 2_147_483_647;

interface Armed {
  readonly tenantId: string;
  readonly at: number;
  readonly handle: unknown;
}

export class BankFeedRevocationTimers {
  private readonly armed = new Map<string, Armed>();
  private readonly now: () => number;
  private readonly minDelayMs: number;
  private readonly jitterMs: number;
  private readonly maxArmed: number;
  private readonly random: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private capacityReported = false;
  private stopped = false;

  constructor(private readonly o: RevocationTimerOptions) {
    this.now = o.now ?? Date.now;
    this.minDelayMs = o.minDelayMs ?? REVOCATION_TIMER_MIN_DELAY_MS;
    this.jitterMs = o.jitterMs ?? REVOCATION_TIMER_JITTER_MS;
    this.maxArmed = o.maxArmed ?? REVOCATION_TIMER_MAX_ARMED;
    this.random = o.random ?? Math.random;
    this.setTimer =
      o.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref();
        return t;
      });
    this.clearTimer = o.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** How many revocations have a timer. */
  get size(): number {
    return this.armed.size;
  }

  /**
   * Sets (or moves) the timer for one connection's revocation, due at `nextAt`. An earlier timer
   * already set for it is kept: the retry it fires reads every due revocation of the company and
   * re-arms what is still pending, so a later time is never lost.
   */
  arm(tenantId: string, connectionId: string, nextAt: string): void {
    if (this.stopped) return;
    const due = Date.parse(nextAt);
    if (!Number.isFinite(due)) return;
    const existing = this.armed.get(connectionId);
    if (existing !== undefined && existing.at <= due) return;
    if (existing === undefined && this.armed.size >= this.maxArmed) {
      if (!this.capacityReported) {
        this.capacityReported = true;
        this.o.onCapacity?.(this.armed.size);
      }
      return;
    }
    if (existing !== undefined) this.clearTimer(existing.handle);
    const wait = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(this.minDelayMs, due - this.now()) + Math.floor(this.random() * this.jitterMs),
    );
    const handle = this.setTimer(() => void this.fire(tenantId, connectionId), wait);
    this.armed.set(connectionId, { tenantId, at: due, handle });
  }

  /** Drops a connection's timer: its revocation ended, was given up or stopped. */
  disarm(connectionId: string): void {
    const existing = this.armed.get(connectionId);
    if (existing === undefined) return;
    this.clearTimer(existing.handle);
    this.armed.delete(connectionId);
  }

  stop(): void {
    this.stopped = true;
    for (const a of this.armed.values()) this.clearTimer(a.handle);
    this.armed.clear();
  }

  private async fire(tenantId: string, connectionId: string): Promise<void> {
    this.armed.delete(connectionId);
    if (this.stopped) return;
    try {
      await this.o.retry(tenantId);
    } catch (err) {
      this.o.onError(tenantId, err);
    }
  }
}

/** What the boot pass reads: the tenants to visit, and each one's pending revocations. */
export interface PendingRevocationSource {
  tenantIds(): Promise<readonly string[]>;
  pending(
    tenantId: string,
  ): Promise<readonly { readonly connectionId: string; readonly nextAt: string }[]>;
}

/**
 * Arms a timer for every pending revocation, one tenant at a time, so a restart does not leave one
 * waiting for the hourly job (ADR-0641). Every tenant that is not deleted is visited, whatever its
 * status: ending a consent at the bank writes no business record and only removes this deployment's
 * access, so a company suspended for billing does not keep a live bank consent it asked to end. A
 * tenant whose read fails is reported and skipped; the hourly job is still its backstop.
 */
export async function armPendingRevocations(
  source: PendingRevocationSource,
  timers: Pick<BankFeedRevocationTimers, "arm">,
  onError: (tenantId: string | null, error: unknown) => void,
): Promise<number> {
  let armed = 0;
  let tenants: readonly string[];
  try {
    tenants = await source.tenantIds();
  } catch (err) {
    onError(null, err);
    return 0;
  }
  for (const tenantId of tenants) {
    try {
      for (const p of await source.pending(tenantId)) {
        timers.arm(tenantId, p.connectionId, p.nextAt);
        armed += 1;
      }
    } catch (err) {
      onError(tenantId, err);
    }
  }
  return armed;
}

/**
 * The cross-replica net under the timers (ADR-0652). A timer lives in the process that armed it, so a
 * revocation another replica disconnected or last retried waited for the hourly job here. This sweep
 * asks the due-work probe (`bank_feed_revocation`, one statement for the deployment) every
 * `intervalMs` which companies have a revocation due, and retries those through the same conditional
 * claim — so whichever replica gets there first calls the provider, once, and the others' claims find
 * nothing. `retryRevocations` then arms this process's timers for whatever is still pending.
 *
 * A probe that fails skips that sweep and is reported; it does **not** fall back to visiting every
 * company, because the hourly job is that fallback already and a minute-by-minute visit of every
 * company is the cost the probe exists to avoid. One pass at a time: a tick that finds the previous
 * pass still running does nothing.
 */
export interface RevocationSweepOptions {
  /** The companies with a revocation due now, from the probe. Throws when it cannot say. */
  readonly dueTenants: () => Promise<readonly string[]>;
  /** `BankFeedService.retryRevocations`. */
  readonly retry: (tenantId: string) => Promise<unknown>;
  /** Told when the probe fails (`tenantId` null) or one company's retry throws. */
  readonly onError: (tenantId: string | null, error: unknown) => void;
  readonly intervalMs?: number;
  readonly setInterval?: (fn: () => void, ms: number) => unknown;
  readonly clearInterval?: (handle: unknown) => void;
}

/** Matches the timers' floor: a due attempt is picked up within about a minute on any replica. */
export const REVOCATION_SWEEP_INTERVAL_MS = 60_000;

/**
 * The range `--bank-feed-revocation-sweep-ms` accepts (ADR-0660). Ten seconds keeps the due-work probe
 * from running more often than that; an hour is the job that retries every pending revocation anyway,
 * so a slower sweep would only be a later backstop than the one already there.
 */
export const BANK_FEED_REVOCATION_SWEEP_MIN_MS = 10_000;
export const BANK_FEED_REVOCATION_SWEEP_MAX_MS = 3_600_000;

export class BankFeedRevocationSweep {
  private handle: unknown = null;
  private running: Promise<number> | null = null;
  private readonly intervalMs: number;
  private readonly setIntervalFn: (fn: () => void, ms: number) => unknown;
  private readonly clearIntervalFn: (handle: unknown) => void;

  constructor(private readonly o: RevocationSweepOptions) {
    this.intervalMs = o.intervalMs ?? REVOCATION_SWEEP_INTERVAL_MS;
    this.setIntervalFn =
      o.setInterval ??
      ((fn, ms) => {
        const t = setInterval(fn, ms);
        t.unref();
        return t;
      });
    this.clearIntervalFn =
      o.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  }

  start(): void {
    if (this.handle !== null) return;
    this.handle = this.setIntervalFn(() => void this.runOnce(), this.intervalMs);
  }

  stop(): void {
    if (this.handle !== null) this.clearIntervalFn(this.handle);
    this.handle = null;
  }

  /** One sweep: the companies retried, or 0 when the probe failed or a pass was already running. */
  runOnce(): Promise<number> {
    if (this.running !== null) return Promise.resolve(0);
    this.running = this.pass().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async pass(): Promise<number> {
    let tenants: readonly string[];
    try {
      tenants = await this.o.dueTenants();
    } catch (err) {
      this.o.onError(null, err);
      return 0;
    }
    let retried = 0;
    for (const tenantId of tenants) {
      try {
        await this.o.retry(tenantId);
        retried += 1;
      } catch (err) {
        this.o.onError(tenantId, err);
      }
    }
    return retried;
  }
}
