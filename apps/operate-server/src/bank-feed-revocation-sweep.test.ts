import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { DUE_WORK_PREDICATES, EXPECTED_PROBE_BODIES } from "@crossengin/workflow-runtime-pg";
import { describe, expect, it } from "vitest";

import { BankFeedRevocationSweep } from "./bank-feed-revocation-timers.js";
import { PostgresBankFeedStore } from "./bank-feed-store.js";

const T = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const squash = (s: string): string => s.replace(/\s+/g, " ").trim();

describe("the bank_feed_revocation due-work predicate is the revocation claim's own (ADR-0652)", () => {
  it("names the claim's statuses and due test, widened to the later of the two clocks", async () => {
    const sql: string[] = [];
    const conn: PgConnection = {
      query: (async (text: string) => {
        sql.push(text);
        return { rows: [], rowCount: 0 } as PgQueryResult;
      }) as PgConnection["query"],
      transaction: (async <R>(fn: (tx: PgConnection) => Promise<R>): Promise<R> =>
        fn(conn)) as PgConnection["transaction"],
      withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
      close: (async () => undefined) as PgConnection["close"],
    };
    await new PostgresBankFeedStore(conn, { onUnreadable: () => undefined }).claimRevocation(
      T(1),
      "bfc_00000000000000000000000000000001",
      600_000,
    );
    const claim = squash(sql.join("\n"));
    expect(claim).toContain("revocation_status = 'pending'");
    expect(claim).toContain("revocation_next_at IS NOT NULL AND revocation_next_at <= now()");
    const probe = squash(DUE_WORK_PREDICATES.bank_feed_revocation);
    expect(probe).toContain("c.revocation_status = 'pending'");
    expect(probe).toContain("c.revocation_next_at IS NOT NULL");
    // The probe never answers narrower than the claim: `now()` is one of the two clocks it compares to.
    expect(probe).toContain("c.revocation_next_at <= GREATEST(p_now, now())");
    expect(squash(EXPECTED_PROBE_BODIES.dueWork)).toContain(
      "SELECT c.tenant_id FROM meta.bank_feed_connections c",
    );
  });
});

describe("BankFeedRevocationSweep (ADR-0652)", () => {
  it("retries each company the probe names, and reports one that throws without stopping", async () => {
    const retried: string[] = [];
    const errors: Array<string | null> = [];
    const sweep = new BankFeedRevocationSweep({
      dueTenants: async () => [T(1), T(2), T(3)],
      retry: async (t) => {
        if (t === T(2)) throw new Error("provider down");
        retried.push(t);
      },
      onError: (t) => errors.push(t),
    });
    expect(await sweep.runOnce()).toBe(2);
    expect(retried).toEqual([T(1), T(3)]);
    expect(errors).toEqual([T(2)]);
  });

  it("skips a sweep whose probe failed, reporting it, and visits nobody", async () => {
    const retried: string[] = [];
    const errors: Array<string | null> = [];
    const sweep = new BankFeedRevocationSweep({
      dueTenants: async () => {
        throw new Error("probe absent");
      },
      retry: async (t) => {
        retried.push(t);
      },
      onError: (t) => errors.push(t),
    });
    expect(await sweep.runOnce()).toBe(0);
    expect(retried).toEqual([]);
    expect(errors).toEqual([null]);
  });

  it("runs one pass at a time", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let calls = 0;
    const sweep = new BankFeedRevocationSweep({
      dueTenants: async () => {
        calls += 1;
        await gate;
        return [];
      },
      retry: async () => undefined,
      onError: () => undefined,
    });
    const first = sweep.runOnce();
    expect(await sweep.runOnce()).toBe(0);
    release();
    await first;
    expect(calls).toBe(1);
  });

  it("starts one interval at the configured period and stops it", () => {
    const set: number[] = [];
    let cleared = 0;
    const sweep = new BankFeedRevocationSweep({
      dueTenants: async () => [],
      retry: async () => undefined,
      onError: () => undefined,
      intervalMs: 5_000,
      setInterval: (_fn, ms) => {
        set.push(ms);
        return "h";
      },
      clearInterval: () => {
        cleared += 1;
      },
    });
    sweep.start();
    sweep.start();
    expect(set).toEqual([5_000]);
    sweep.stop();
    expect(cleared).toBe(1);
  });
});
