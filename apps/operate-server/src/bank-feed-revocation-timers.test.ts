import { describe, expect, it } from "vitest";

import {
  armPendingRevocations,
  BankFeedRevocationTimers,
  REVOCATION_TIMER_MIN_DELAY_MS,
} from "./bank-feed-revocation-timers.js";

const T0 = Date.parse("2026-12-20T10:00:00Z");

function harness(extra: { maxArmed?: number; retry?: (t: string) => Promise<unknown> } = {}) {
  const scheduled: { fn: () => void; ms: number; handle: number; cleared: boolean }[] = [];
  const retried: string[] = [];
  const errors: unknown[] = [];
  const capacity: number[] = [];
  const timers = new BankFeedRevocationTimers({
    retry:
      extra.retry ??
      (async (t) => {
        retried.push(t);
      }),
    onError: (_t, e) => void errors.push(e),
    onCapacity: (n) => void capacity.push(n),
    now: () => T0,
    jitterMs: 0,
    random: () => 0,
    ...(extra.maxArmed !== undefined ? { maxArmed: extra.maxArmed } : {}),
    setTimer: (fn, ms) => {
      const handle = scheduled.length;
      scheduled.push({ fn, ms, handle, cleared: false });
      return handle;
    },
    clearTimer: (h) => {
      const s = scheduled[h as number];
      if (s !== undefined) s.cleared = true;
    },
  });
  return { timers, scheduled, retried, errors, capacity };
}

const at = (ms: number) => new Date(T0 + ms).toISOString();

describe("BankFeedRevocationTimers", () => {
  it("fires at the attempt's due time, never sooner than the floor", () => {
    const h = harness();
    h.timers.arm("t1", "c1", at(5 * 60_000));
    h.timers.arm("t1", "c2", at(1000));
    h.timers.arm("t1", "c3", at(-3_600_000));
    expect(h.scheduled.map((s) => s.ms)).toEqual([
      5 * 60_000,
      REVOCATION_TIMER_MIN_DELAY_MS,
      REVOCATION_TIMER_MIN_DELAY_MS,
    ]);
    expect(h.timers.size).toBe(3);
  });

  it("keeps an earlier timer and moves a later one earlier", () => {
    const h = harness();
    h.timers.arm("t1", "c1", at(10 * 60_000));
    h.timers.arm("t1", "c1", at(20 * 60_000));
    expect(h.scheduled).toHaveLength(1);
    h.timers.arm("t1", "c1", at(2 * 60_000));
    expect(h.scheduled).toHaveLength(2);
    expect(h.scheduled[0]?.cleared).toBe(true);
    expect(h.scheduled[1]?.ms).toBe(2 * 60_000);
  });

  it("caps a far-future wait at the largest delay setTimeout takes", () => {
    const h = harness();
    h.timers.arm("t1", "c1", at(90 * 86_400_000));
    expect(h.scheduled[0]?.ms).toBe(2_147_483_647);
  });

  it("ignores an unreadable instant", () => {
    const h = harness();
    h.timers.arm("t1", "c1", "not a date");
    expect(h.timers.size).toBe(0);
  });

  it("retries the company when a timer fires, and reports a thrown retry", async () => {
    const h = harness();
    h.timers.arm("t1", "c1", at(120_000));
    h.scheduled[0]!.fn();
    await Promise.resolve();
    expect(h.retried).toEqual(["t1"]);
    expect(h.timers.size).toBe(0);
    const failing = harness({
      retry: async () => {
        throw new Error("down");
      },
    });
    failing.timers.arm("t1", "c1", at(120_000));
    failing.scheduled[0]!.fn();
    await new Promise((r) => setImmediate(r));
    expect(failing.errors).toHaveLength(1);
  });

  it("drops a disarmed timer and every timer on stop, and arms nothing after", () => {
    const h = harness();
    h.timers.arm("t1", "c1", at(120_000));
    h.timers.arm("t1", "c2", at(120_000));
    h.timers.disarm("c1");
    expect(h.scheduled[0]?.cleared).toBe(true);
    h.timers.stop();
    expect(h.scheduled[1]?.cleared).toBe(true);
    h.timers.arm("t1", "c3", at(120_000));
    expect(h.timers.size).toBe(0);
  });

  it("stops arming at the bound and says so once", () => {
    const h = harness({ maxArmed: 2 });
    for (const id of ["c1", "c2", "c3", "c4"]) h.timers.arm("t1", id, at(120_000));
    expect(h.timers.size).toBe(2);
    expect(h.capacity).toEqual([2]);
  });
});

describe("armPendingRevocations", () => {
  it("arms every tenant's pending revocations and skips a tenant whose read fails", async () => {
    const armed: string[] = [];
    const errors: (string | null)[] = [];
    const n = await armPendingRevocations(
      {
        tenantIds: async () => ["t1", "t2", "t3"],
        pending: async (t) => {
          if (t === "t2") throw new Error("confined");
          return t === "t1"
            ? [
                { connectionId: "a", nextAt: at(60_000) },
                { connectionId: "b", nextAt: at(90_000) },
              ]
            : [{ connectionId: "c", nextAt: at(60_000) }];
        },
      },
      { arm: (t, id) => void armed.push(`${t}:${id}`) },
      (t) => void errors.push(t),
    );
    expect(n).toBe(3);
    expect(armed).toEqual(["t1:a", "t1:b", "t3:c"]);
    expect(errors).toEqual(["t2"]);
  });

  it("reports a tenant list that cannot be read and arms nothing", async () => {
    const errors: (string | null)[] = [];
    const n = await armPendingRevocations(
      {
        tenantIds: async () => {
          throw new Error("down");
        },
        pending: async () => [],
      },
      { arm: () => undefined },
      (t) => void errors.push(t),
    );
    expect(n).toBe(0);
    expect(errors).toEqual([null]);
  });
});
