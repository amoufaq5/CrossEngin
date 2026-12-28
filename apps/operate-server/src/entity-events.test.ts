import { JobDeclarationSchema, type JobDeclaration } from "@crossengin/jobs";
import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import type { EntityEvent } from "@crossengin/operate-runtime";
import { SET_TENANT_CONTEXT_SQL } from "@crossengin/workflow-runtime-pg";
import { describe, expect, it } from "vitest";

import { AmbientTransactions } from "./ambient-transaction.js";
import { PostgresEntityEventSink } from "./entity-events.js";

const TENANT = "00000000-0000-4000-8000-000000000001";

interface Call {
  readonly sql: string;
  readonly params: readonly unknown[] | undefined;
}

/** The two statement kinds this producer emits, selected by predicate rather than by index. */
const inserts = (calls: readonly Call[]): readonly Call[] =>
  calls.filter((c) => c.sql.includes("INSERT INTO meta.job_runs"));
const contexts = (calls: readonly Call[]): readonly Call[] =>
  calls.filter((c) => c.sql.includes(SET_TENANT_CONTEXT_SQL));

/**
 * `transaction` must RUN its callback, handing it this same recording connection, or the whole
 * producer body is unobservable: `enqueueJobsForEvent` wraps its batch in `withTenantContext`, so a
 * `transaction` that discarded its callback recorded nothing and the assertions read an empty array
 * — which does not read as "the fake skipped the work" (CLAUDE.md's `Tests` convention, seventh
 * member).
 *
 * The `set_config` branch is **first** and returns before the fault injection, for two reasons. It
 * begins with `SELECT`, so any later branch keying on that word would hand it another statement's
 * rows (ADR-0363); and `throws` exists to fail an *enqueue*, which is the INSERT — before the
 * producer became tenant-scoped the only statement it issued was that INSERT, so failing the context
 * statement instead would quietly change what the best-effort test is about.
 */
function mockConn(calls: Call[], opts: { throws?: boolean } = {}): PgConnection {
  const conn: PgConnection = {
    query: (async (sql: string, params?: readonly unknown[]): Promise<PgQueryResult> => {
      calls.push({ sql, params });
      if (sql.includes(SET_TENANT_CONTEXT_SQL)) return { rows: [], rowCount: 1 };
      if (opts.throws === true) throw new Error("db down");
      return { rows: [{ run_id: params?.[3] }], rowCount: 1 };
    }) as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return conn;
}

function event(name: string): EntityEvent {
  return {
    name,
    tenantId: TENANT,
    entity: "SalesOrder",
    operation: "transition",
    recordId: "rec_1",
    data: { id: "rec_1", state: "placed" },
    toState: "placed",
    idempotencyKey: "SalesOrder:transition:rec_1:2026",
  };
}

const orderPlacedJob: JobDeclaration = JobDeclarationSchema.parse({
  id: "decrement-inventory",
  name: "decrement-inventory",
  trigger: { kind: "event", eventName: "salesorder.placed" },
  onFailure: { strategy: "dead-letter" },
});

const NOW = () => new Date("2026-05-17T12:00:00.000Z");
/** A write that runs in no transaction: the sink enqueues on its own, as before ADR-0652. */
const noTransaction = (): PgConnection | undefined => undefined;

describe("PostgresEntityEventSink", () => {
  it("enqueues pending runs for jobs whose eventName matches the emitted event", async () => {
    const calls: Call[] = [];
    const enqueued: Array<{ name: string; ids: readonly string[] }> = [];
    const sink = new PostgresEntityEventSink(mockConn(calls), [orderPlacedJob], {
      now: NOW,
      currentTransaction: noTransaction,
      onEnqueue: (e, ids) => enqueued.push({ name: e.name, ids }),
    });

    await sink.emit(event("salesorder.placed"));

    const ins = inserts(calls);
    expect(ins).toHaveLength(1);
    expect(ins[0]!.params?.[0]).toBe(TENANT);
    // Nothing but that insert and its tenant context is issued.
    expect(calls).toHaveLength(ins.length + contexts(calls).length);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]!.name).toBe("salesorder.placed");
    expect(enqueued[0]!.ids).toHaveLength(1);
  });

  it("enqueues nothing when no job matches the event name", async () => {
    const calls: Call[] = [];
    const sink = new PostgresEntityEventSink(mockConn(calls), [orderPlacedJob], {
      now: NOW,
      currentTransaction: noTransaction,
    });
    await sink.emit(event("salesorder.returned"));
    // Not one statement, so no transaction is opened and no context is set when nothing is planned.
    expect(calls).toHaveLength(0);
  });

  it("establishes the tenant RLS context, with the tenant bound rather than interpolated", async () => {
    const calls: Call[] = [];
    const sink = new PostgresEntityEventSink(mockConn(calls), [orderPlacedJob], {
      now: NOW,
      currentTransaction: noTransaction,
    });
    await sink.emit(event("salesorder.placed"));

    // `meta.job_runs` carries exactly one ALL-scope isolation policy with a NULL WITH CHECK, so its
    // USING doubles as the write check: with no context the predicate is `tenant_id = NULL`, never
    // true, and the INSERT is refused 42501 as any role but the table's owner (ADR-0389). This sink
    // swallows its failures by design, so without the context every served entity write silently
    // enqueued nothing.
    const ctx = contexts(calls);
    expect(ctx).toHaveLength(1);
    expect(ctx[0]!.sql).toBe(SET_TENANT_CONTEXT_SQL);
    // Bound as `$1`, never interpolated — a tenant id must not reach SQL text.
    expect(ctx[0]!.params).toEqual([TENANT]);
    expect(ctx[0]!.sql).not.toContain(TENANT);
    expect(ctx[0]!.sql).toContain("$1");
    // And it precedes the insert it exists to admit.
    expect(calls.indexOf(ctx[0]!)).toBeLessThan(calls.indexOf(inserts(calls)[0]!));
  });

  it("is best-effort: an enqueue failure is routed to onError and never thrown", async () => {
    const errors: unknown[] = [];
    const sink = new PostgresEntityEventSink(mockConn([], { throws: true }), [orderPlacedJob], {
      now: NOW,
      currentTransaction: noTransaction,
      onError: (e) => errors.push(e),
    });
    await expect(sink.emit(event("salesorder.placed"))).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe("db down");
  });

  it("asks for the event's own tenant's jobs when given a function (ADR-0541)", async () => {
    const calls: Call[] = [];
    const asked: string[] = [];
    const sink = new PostgresEntityEventSink(
      mockConn(calls),
      async (tenantId) => {
        asked.push(tenantId);
        return [];
      },
      { now: NOW, currentTransaction: noTransaction },
    );
    await sink.emit(event("salesorder.placed"));
    expect(asked).toEqual([TENANT]);
    expect(calls).toHaveLength(0);
    const served = new PostgresEntityEventSink(mockConn(calls), async () => [orderPlacedJob], {
      now: NOW,
      currentTransaction: noTransaction,
    });
    await served.emit(event("salesorder.placed"));
    expect(inserts(calls)).toHaveLength(1);
  });
});

/**
 * A pool of **one** connection, which is what makes ADR-0422's shape visible in a unit test: a
 * transaction holds the only connection until its body returns, and a statement on the pool from inside
 * that body waits for a connection that is never given back.
 */
function onePool(opts: { scope?: string | null; failInsert?: boolean } = {}): {
  readonly conn: PgConnection;
  readonly log: string[];
} {
  const log: string[] = [];
  let held = false;
  const waiters: Array<() => void> = [];
  const acquire = async (): Promise<void> => {
    while (held) await new Promise<void>((r) => waiters.push(r));
    held = true;
  };
  const release = (): void => {
    held = false;
    waiters.shift()?.();
  };
  const run = async (
    who: string,
    sql: string,
    params?: readonly unknown[],
  ): Promise<PgQueryResult> => {
    log.push(`${who}: ${sql.replace(/\s+/g, " ").trim().slice(0, 40)}`);
    if (sql.includes("current_setting('app.current_tenant_id'"))
      return { rows: [{ tenant: opts.scope === undefined ? TENANT : opts.scope }], rowCount: 1 };
    if (opts.failInsert === true && sql.includes("INSERT INTO meta.job_runs"))
      throw new Error("insert refused");
    return { rows: [{ run_id: params?.[3] }], rowCount: 1 };
  };
  const conn: PgConnection = {
    query: (async (sql: string, params?: readonly unknown[]) => {
      await acquire();
      try {
        return await run("pool", sql, params);
      } finally {
        release();
      }
    }) as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) => {
      await acquire();
      const tx: PgConnection = {
        query: ((sql: string, params?: readonly unknown[]) =>
          run("tx", sql, params)) as PgConnection["query"],
        transaction: (async () => {
          throw new Error("no nested transaction on a pg client");
        }) as PgConnection["transaction"],
        withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
        close: (async () => undefined) as PgConnection["close"],
      };
      try {
        return await fn(tx);
      } finally {
        release();
      }
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return { conn, log };
}

const settlesWithin = async (p: Promise<unknown>, ms: number): Promise<boolean> =>
  Promise.race([p.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

describe("PostgresEntityEventSink inside the write's transaction (ADR-0652)", () => {
  it("before: enqueuing on the pool from inside a write on a one-connection pool never finishes", async () => {
    const pool = onePool();
    const ambient = new AmbientTransactions();
    const conn = ambient.wrap(pool.conn);
    // The sink as it was: it does not know the write's transaction, so it asks the pool.
    const sink = new PostgresEntityEventSink(conn, [orderPlacedJob], {
      now: NOW,
      currentTransaction: noTransaction,
    });
    const write = conn.transaction(async (tx) => {
      await tx.query("INSERT INTO meta.operate_entity_records");
      await sink.emit(event("salesorder.placed"));
    });
    expect(await settlesWithin(write, 150)).toBe(false);
  });

  it("after: enqueues on the write's own transaction, in a savepoint, with no second connection", async () => {
    const pool = onePool();
    const ambient = new AmbientTransactions();
    const conn = ambient.wrap(pool.conn);
    const enqueued: string[][] = [];
    const sink = new PostgresEntityEventSink(conn, [orderPlacedJob], {
      now: NOW,
      currentTransaction: () => ambient.current(),
      onEnqueue: (_e, ids) => enqueued.push([...ids]),
    });
    const write = conn.transaction(async (tx) => {
      await tx.query("INSERT INTO meta.operate_entity_records");
      await sink.emit(event("salesorder.placed"));
      await tx.query("INSERT INTO meta.audit_log");
    });
    expect(await settlesWithin(write, 1000)).toBe(true);
    expect(pool.log.every((l) => l.startsWith("tx: "))).toBe(true);
    expect(pool.log.map((l) => l.slice(4))).toEqual([
      "INSERT INTO meta.operate_entity_records",
      "SAVEPOINT ce_entity_event",
      "SELECT current_setting('app.current_tena",
      "INSERT INTO meta.job_runs (tenant_id, jo",
      "RELEASE SAVEPOINT ce_entity_event",
      "INSERT INTO meta.audit_log",
    ]);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toHaveLength(1);
  });

  it("a failed enqueue rolls back to its savepoint, is reported, and the write goes on", async () => {
    const pool = onePool({ failInsert: true });
    const ambient = new AmbientTransactions();
    const conn = ambient.wrap(pool.conn);
    const errors: unknown[] = [];
    const sink = new PostgresEntityEventSink(conn, [orderPlacedJob], {
      now: NOW,
      currentTransaction: () => ambient.current(),
      onError: (e) => errors.push(e),
    });
    await conn.transaction(async (tx) => {
      await sink.emit(event("salesorder.placed"));
      await tx.query("INSERT INTO meta.audit_log");
    });
    expect(errors.map((e) => (e as Error).message)).toEqual(["insert refused"]);
    expect(pool.log.map((l) => l.slice(4)).slice(-3)).toEqual([
      "ROLLBACK TO SAVEPOINT ce_entity_event",
      "RELEASE SAVEPOINT ce_entity_event",
      "INSERT INTO meta.audit_log",
    ]);
  });

  it("refuses a transaction scoped to another tenant and inserts nothing", async () => {
    const pool = onePool({ scope: "00000000-0000-4000-8000-000000000999" });
    const ambient = new AmbientTransactions();
    const conn = ambient.wrap(pool.conn);
    const errors: unknown[] = [];
    const sink = new PostgresEntityEventSink(conn, [orderPlacedJob], {
      now: NOW,
      currentTransaction: () => ambient.current(),
      onError: (e) => errors.push(e),
    });
    await conn.transaction(async () => {
      await sink.emit(event("salesorder.placed"));
    });
    expect((errors[0] as Error).name).toBe("EnqueueTenantMismatch");
    expect(pool.log.some((l) => l.includes("INSERT INTO meta.job_runs"))).toBe(false);
  });
});
