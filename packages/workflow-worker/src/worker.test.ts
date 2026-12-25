import { describe, expect, it } from "vitest";

import type { ClaimOptions, ClaimedTimer, TimerClaimer, TimerProcessor } from "./types.js";
import { WorkflowTimerWorker } from "./worker.js";

function timer(id: string): ClaimedTimer {
  return {
    timerId: id,
    instanceId: "inst-1",
    tenantId: "00000000-0000-4000-8000-000000000001",
    timerName: "deadline",
    fireAt: "2026-05-17T11:59:00.000Z",
    transitionToTrigger: null,
    claimExpiresAt: "2026-05-17T12:00:30.000Z",
  };
}

const noopProcessor: TimerProcessor = { process: async () => undefined };

describe("WorkflowTimerWorker.runOnce", () => {
  it("claims with the worker id / now / limit / lease and processes the batch", async () => {
    let seen: ClaimOptions | null = null;
    const claimer: TimerClaimer = {
      claim: async (o) => {
        seen = o;
        return [timer("a")];
      },
      release: async () => undefined,
    };
    const processed: string[] = [];
    const worker = new WorkflowTimerWorker({
      claimRenewer: null,
      workerId: "worker-A",
      claimer,
      processor: { process: async (t) => void processed.push(t.timerId) },
      batchLimit: 7,
      leaseMs: 15_000,
      now: () => new Date("2026-05-17T12:00:00.000Z"),
    });
    const result = await worker.runOnce();
    expect(seen).toEqual({
      workerId: "worker-A",
      now: "2026-05-17T12:00:00.000Z",
      limit: 7,
      leaseMs: 15_000,
    });
    expect(processed).toEqual(["a"]);
    expect(result.succeeded).toEqual(["a"]);
  });
});

describe("WorkflowTimerWorker — per-item reaffirm and the poll gate", () => {
  it("passes its claim renewer to the batch, so a queued timer is reaffirmed before it fires", async () => {
    const asked: string[] = [];
    const fired: string[] = [];
    const worker = new WorkflowTimerWorker({
      claimRenewer: {
        renew: async (o) => {
          asked.push(o.timerId);
          return false;
        },
      },
      workerId: "w",
      claimer: { claim: async () => [timer("a")], release: async () => undefined },
      processor: { process: async (t) => void fired.push(t.timerId) },
    });
    const result = await worker.runOnce();
    expect(asked).toEqual(["a"]);
    expect(fired).toEqual([]);
    expect(result.skipped).toEqual([{ timerId: "a", reason: "lease_lost" }]);
  });

  it("backs off to the idle delay after a batch that claimed timers and fired none of them", async () => {
    const sleeps: number[] = [];
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    const worker = new WorkflowTimerWorker({
      claimRenewer: null,
      workerId: "w",
      claimer: { claim: async () => [timer("poison")], release: async () => undefined },
      processor: {
        process: async () => {
          throw new Error("deterministic bug");
        },
      },
      idlePollMs: 1_000,
      activePollMs: 0,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 2) resolveDone();
      },
    });
    worker.start();
    await done;
    await worker.stop();
    expect(sleeps).toEqual([1_000, 1_000]);
  });
});

describe("WorkflowTimerWorker loop", () => {
  it("drains work with the active delay then backs off idle, until stop()", async () => {
    const batches: readonly ClaimedTimer[][] = [[timer("a")], [], []];
    let call = 0;
    const claimer: TimerClaimer = {
      claim: async () => batches[Math.min(call++, batches.length - 1)] ?? [],
      release: async () => undefined,
    };
    const processed: string[] = [];
    const sleeps: number[] = [];
    let ticks = 0;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));

    const worker = new WorkflowTimerWorker({
      claimRenewer: null,
      workerId: "w",
      claimer,
      processor: { process: async (t) => void processed.push(t.timerId) },
      idlePollMs: 1_000,
      activePollMs: 5,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      sleep: async (ms) => {
        sleeps.push(ms);
        if (++ticks === 3) resolveDone();
      },
    });

    worker.start();
    expect(worker.isRunning).toBe(true);
    await done;
    await worker.stop();

    expect(worker.isRunning).toBe(false);
    expect(processed).toEqual(["a"]); // only the first poll had work
    expect(sleeps[0]).toBe(5); // first batch found work → active delay
    expect(sleeps).toContain(1_000); // later empty polls → idle backoff
  });

  it("runs each loop poll inside aroundPoll, and a direct runOnce() outside it (ADR-0623)", async () => {
    const wrapped: string[] = [];
    let inside = false;
    const seenInside: boolean[] = [];
    let ticks = 0;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    const worker = new WorkflowTimerWorker({
      claimRenewer: null,
      workerId: "w",
      claimer: {
        claim: async () => {
          seenInside.push(inside);
          return [];
        },
        release: async () => undefined,
      },
      processor: noopProcessor,
      idlePollMs: 0,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      sleep: async () => {
        if (++ticks === 2) resolveDone();
      },
      aroundPoll: async (run) => {
        inside = true;
        try {
          wrapped.push("poll");
          return await run();
        } finally {
          inside = false;
        }
      },
    });
    await worker.runOnce();
    expect(seenInside).toEqual([false]);
    worker.start();
    await done;
    await worker.stop();
    expect(wrapped.length).toBeGreaterThanOrEqual(2);
    expect(seenInside.slice(1).every((v) => v)).toBe(true);
  });

  it("reports a claim error via onError and keeps polling", async () => {
    let call = 0;
    const errors: unknown[] = [];
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    const claimer: TimerClaimer = {
      claim: async () => {
        call += 1;
        if (call === 1) throw new Error("db blip");
        return [];
      },
      release: async () => undefined,
    };
    const worker = new WorkflowTimerWorker({
      claimRenewer: null,
      workerId: "w",
      claimer,
      processor: noopProcessor,
      idlePollMs: 0,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      sleep: async () => {
        if (call >= 2) resolveDone();
      },
      onError: (e) => errors.push(e),
    });
    worker.start();
    await done;
    await worker.stop();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("db blip");
    expect(call).toBeGreaterThanOrEqual(2); // survived the error and polled again
  });

  it("start() is idempotent and stop() is safe when never started", async () => {
    const worker = new WorkflowTimerWorker({
      claimRenewer: null,
      workerId: "w",
      claimer: { claim: async () => [], release: async () => undefined },
      processor: noopProcessor,
      sleep: async () => undefined,
    });
    await worker.stop(); // never started → no-op
    expect(worker.isRunning).toBe(false);
  });
  it("stop() releases the rest of the in-flight batch instead of firing it", async () => {
    const released: string[] = [];
    const processed: string[] = [];
    const skipped: string[] = [];
    let firstStarted!: () => void;
    const started = new Promise<void>((r) => (firstStarted = r));
    let finishFirst!: () => void;
    const held = new Promise<void>((r) => (finishFirst = r));
    const worker = new WorkflowTimerWorker({
      claimRenewer: null,
      workerId: "w",
      claimer: {
        claim: async () => [timer("a"), timer("b"), timer("c")],
        release: async ({ timerId }) => void released.push(timerId),
      },
      processor: {
        process: async (t) => {
          processed.push(t.timerId);
          if (t.timerId === "a") {
            firstStarted();
            await held; // the fire is in flight while the stop lands
          }
        },
      },
      idlePollMs: 0,
      activePollMs: 0,
      now: () => new Date("2026-01-01T00:00:00.000Z"),
      sleep: async () => undefined,
      onSkipped: (t, reason) => void skipped.push(`${t.timerId}:${reason}`),
    });
    worker.start();
    await started;
    const stopping = worker.stop();
    finishFirst();
    await stopping;
    // The item already in flight is awaited; the two that had not started are handed back, so
    // another replica re-claims them at once rather than waiting out the lease.
    expect(processed).toEqual(["a"]);
    expect(skipped).toEqual(["b:worker_stopping", "c:worker_stopping"]);
    expect(released).toEqual(["b", "c"]);
  });

  it("runOnce() on a worker that was never started is not fenced", async () => {
    const processed: string[] = [];
    const worker = new WorkflowTimerWorker({
      claimRenewer: null,
      workerId: "w",
      claimer: { claim: async () => [timer("a")], release: async () => undefined },
      processor: { process: async (t) => void processed.push(t.timerId) },
      sleep: async () => undefined,
    });
    const result = await worker.runOnce();
    expect(result.skipped).toEqual([]);
    expect(processed).toEqual(["a"]);
  });
});
