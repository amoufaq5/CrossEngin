import { describe, expect, it } from "vitest";
import { rateLimitedWarning, withJobHeartbeat } from "./job-heartbeat-loop.js";

function fakeTimers() {
  const live = new Map<number, () => void>();
  let next = 1;
  return {
    live,
    tick: () => {
      for (const fn of live.values()) fn();
    },
    timers: {
      setInterval: (fn: () => void) => {
        const id = next++;
        live.set(id, fn);
        return id;
      },
      clearInterval: (handle: unknown) => {
        live.delete(handle as number);
      },
    },
  };
}

describe("withJobHeartbeat", () => {
  it("beats as the poll starts and while it runs, and stops when it settles", async () => {
    let beats = 0;
    const hb = {
      beat: async () => {
        beats += 1;
      },
    };
    const t = fakeTimers();
    let finish: (v: string) => void = () => {};
    const polled = withJobHeartbeat(hb, 1000, () => new Promise<string>((r) => (finish = r)), t.timers);
    expect(beats).toBe(1);
    t.tick();
    t.tick();
    expect(beats).toBe(3);
    finish("done");
    await expect(polled).resolves.toBe("done");
    expect(t.live.size).toBe(0);
    t.tick();
    expect(beats).toBe(3);
  });

  it("clears the timer when the poll throws, and passes the error through", async () => {
    const t = fakeTimers();
    await expect(
      withJobHeartbeat({ beat: async () => {} }, 1000, () => Promise.reject(new Error("poll")), t.timers),
    ).rejects.toThrow("poll");
    expect(t.live.size).toBe(0);
  });

  it("does not wait for a slow beat before polling", async () => {
    const t = fakeTimers();
    let polled = false;
    await withJobHeartbeat(
      { beat: () => new Promise<void>(() => {}) },
      1000,
      async () => {
        polled = true;
      },
      t.timers,
    );
    expect(polled).toBe(true);
  });

});

describe("rateLimitedWarning", () => {
  it("prints the first failure, holds the next ones, and reports the count when it prints again", () => {
    const out: string[] = [];
    let now = 0;
    const warn = rateLimitedWarning(60_000, "hb failed", (m) => out.push(m), () => now);
    warn(new Error("a"));
    now = 1_000;
    warn(new Error("b"));
    now = 2_000;
    warn(new Error("c"));
    now = 61_000;
    warn(new Error("d"));
    expect(out).toEqual(["hb failed", "hb failed (2 more since the last report)"]);
  });
});
