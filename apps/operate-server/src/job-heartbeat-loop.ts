/**
 * Wiring the job worker's heartbeat (ADR-0639) into its poll loop.
 *
 * The heartbeat is the evidence the payment re-sync route reads to decide whether another replica
 * is serving the sync job right now. It is beaten at the start of every job poll, which covers an
 * idle loop, and on a timer while a poll is running, which covers a poll that spends minutes inside
 * one handler. A loop that has stopped polling stops beating, and after a few missed beats the
 * reader treats the worker as gone — which a claim timestamp could never say.
 */

/** How often a job worker beats: a reader treats three missed beats (90 s) as a stopped worker. */
export const JOB_HEARTBEAT_EVERY_MS = 30_000;

export interface JobHeartbeatWriter {
  beat(): Promise<void>;
}

/**
 * Runs one poll with the heartbeat kept: a beat as the poll starts, and another every `everyMs`
 * until it settles. The beats are never awaited by the poll and a failed beat never fails it, since
 * the writer reports its own errors; the timer is unref'd so a pending beat cannot hold the process.
 */
export async function withJobHeartbeat<T>(
  heartbeat: JobHeartbeatWriter,
  everyMs: number,
  poll: () => Promise<T>,
  timers: {
    readonly setInterval: (fn: () => void, ms: number) => unknown;
    readonly clearInterval: (handle: unknown) => void;
  } = {
    setInterval: (fn, ms) => {
      const handle = setInterval(fn, ms);
      handle.unref();
      return handle;
    },
    clearInterval: (handle) => {
      clearInterval(handle as ReturnType<typeof setInterval>);
    },
  },
): Promise<T> {
  void heartbeat.beat();
  const handle = timers.setInterval(() => {
    void heartbeat.beat();
  }, everyMs);
  try {
    return await poll();
  } finally {
    timers.clearInterval(handle);
  }
}

/**
 * A warning that prints at most once per `everyMs`, with the count of the ones it held back. The
 * job loop polls every second when idle, so a database outage would otherwise print a heartbeat
 * failure every second for as long as it lasted.
 */
export function rateLimitedWarning(
  everyMs: number,
  message: string,
  warn: (message: string, err: unknown) => void = (m, err) => {
    console.warn(m, err);
  },
  nowMs: () => number = Date.now,
): (err: unknown) => void {
  let lastAt: number | null = null;
  let held = 0;
  return (err) => {
    const at = nowMs();
    if (lastAt !== null && at - lastAt < everyMs) {
      held += 1;
      return;
    }
    const suffix = held > 0 ? ` (${String(held)} more since the last report)` : "";
    lastAt = at;
    held = 0;
    warn(`${message}${suffix}`, err);
  };
}
