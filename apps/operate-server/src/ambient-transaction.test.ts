import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import { AmbientTransactions } from "./ambient-transaction.js";

/** A pool and its transactions, recording which connection ran each statement. */
function fakePool(fail?: RegExp): {
  readonly conn: PgConnection;
  readonly log: string[];
  readonly transactions: () => number;
} {
  const log: string[] = [];
  let opened = 0;
  const ok = <T>(): PgQueryResult<T> => ({ rows: [], rowCount: 0 }) as unknown as PgQueryResult<T>;
  const run = async <T>(who: string, sql: string): Promise<PgQueryResult<T>> => {
    log.push(`${who}: ${sql}`);
    if (fail !== undefined && fail.test(sql)) throw new Error("read failed");
    return ok<T>();
  };
  const conn: PgConnection = {
    query: (sql) => run("pool", sql),
    transaction: async (fn) => {
      opened += 1;
      const tx: PgConnection = {
        query: (sql) => run(`tx${opened.toString()}`, sql),
        transaction: () => Promise.reject(new Error("no nested transaction on a pg client")),
        withAdvisoryLock: () => Promise.reject(new Error("unused")),
        close: async () => undefined,
      };
      return fn(tx);
    },
    withAdvisoryLock: (_key, fn) => fn(),
    close: async () => undefined,
  };
  return { conn, log, transactions: () => opened };
}

describe("AmbientTransactions.joining (ADR-0633)", () => {
  it("is the plain connection outside every transaction", async () => {
    const pool = fakePool();
    const ambient = new AmbientTransactions();
    const joined = ambient.joining(ambient.wrap(pool.conn));
    await joined.query("SELECT 1");
    await joined.transaction(async (tx) => tx.query("SELECT 2"));
    expect(pool.log).toEqual(["pool: SELECT 1", "tx1: SELECT 2"]);
  });

  it("reads on the write's own transaction, opening no second one, each read in a savepoint", async () => {
    const pool = fakePool();
    const ambient = new AmbientTransactions();
    const conn = ambient.wrap(pool.conn);
    const joined = ambient.joining(conn);
    await conn.transaction(async (tx) => {
      await tx.query("UPDATE profile");
      await joined.query("SELECT user");
      await joined.transaction(async (inner) => inner.query("SELECT membership"));
    });
    expect(pool.transactions()).toBe(1);
    expect(pool.log).toEqual([
      "tx1: UPDATE profile",
      "tx1: SAVEPOINT ce_join_1",
      "tx1: SELECT user",
      "tx1: RELEASE SAVEPOINT ce_join_1",
      "tx1: SAVEPOINT ce_join_2",
      "tx1: SELECT membership",
      "tx1: RELEASE SAVEPOINT ce_join_2",
    ]);
  });

  it("rolls a failed read back to its savepoint and rethrows, leaving the write's transaction usable", async () => {
    const pool = fakePool(/^SELECT user$/);
    const ambient = new AmbientTransactions();
    const conn = ambient.wrap(pool.conn);
    const joined = ambient.joining(conn);
    await conn.transaction(async () => {
      await expect(joined.query("SELECT user")).rejects.toThrow("read failed");
    });
    expect(pool.log).toEqual([
      "tx1: SAVEPOINT ce_join_1",
      "tx1: SELECT user",
      "tx1: ROLLBACK TO SAVEPOINT ce_join_1",
      "tx1: RELEASE SAVEPOINT ce_join_1",
    ]);
  });
});
