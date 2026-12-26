import { AsyncLocalStorage } from "node:async_hooks";

import type { PgConnection } from "@crossengin/kernel-pg";

/**
 * Which Postgres transaction the current async context is running inside, for a writer that must
 * join it without being handed it.
 *
 * The entity stores open their own transaction (`withTransaction` → `withTenantContext` →
 * `conn.transaction`) and give the handler an `EntityStore` bound to it — deliberately not the
 * `PgConnection`, which `operate-runtime` must not know about. An entity write's audit row has to be
 * written on **that** connection or it cannot share the write's fate: a second transaction commits
 * independently (a write with no record, or a record of a write that rolled back), and it takes a
 * second pooled connection while the first is held, which is ADR-0422's measured pool deadlock.
 *
 * So the pool-level connection is wrapped once, and each transaction it opens runs its callback with
 * the transaction's own connection as the async context's store. The store does not hand out the
 * connection; it only answers "which transaction am I in", and only to code already running inside
 * the callback — exactly the code that could have been passed `tx` explicitly.
 *
 * `transaction` is the only method that changes: a query outside one has no transaction to report,
 * `withAdvisoryLock` holds a session and not a transaction, and the connection a callback receives
 * is node-postgres's own, which refuses a nested `transaction` — so there is no inner level to track.
 */
export class AmbientTransactions {
  private readonly storage = new AsyncLocalStorage<PgConnection>();

  wrap(conn: PgConnection): PgConnection {
    const storage = this.storage;
    return {
      query: (sql, params) => conn.query(sql, params),
      // The options are forwarded: a read-only snapshot (ADR-0612, ADR-0620) asked of the wrapper must
      // reach the `BEGIN`, and dropping them here ran every snapshot as an ordinary transaction.
      transaction: (fn, options) =>
        options === undefined
          ? conn.transaction((tx) => storage.run(tx, () => fn(tx)))
          : conn.transaction((tx) => storage.run(tx, () => fn(tx)), options),
      withAdvisoryLock: (key, fn) => conn.withAdvisoryLock(key, fn),
      close: () => conn.close(),
    };
  }

  /** The transaction the caller is running inside, or undefined outside every one. */
  current(): PgConnection | undefined {
    return this.storage.getStore();
  }

  /**
   * A connection that **joins** the transaction the caller is already inside, for a read a write
   * guard makes mid-write (ADR-0633). Outside every transaction it is `conn` itself.
   *
   * Inside one, a read on the pool would take a second pooled connection while the write holds the
   * first — ADR-0422's deadlock shape, and the reason ADR-0617's payroll sign-in lookup was an open
   * question. Joining reads on the write's own connection instead, and wraps every statement (and
   * every `transaction` body, which becomes a nested step rather than a second `BEGIN`) in a
   * **savepoint**, so a read that fails leaves the write's transaction exactly as healthy as a failed
   * read on another connection would have: the caller sees the same throw, and nothing after it meets
   * `25P02 current transaction is aborted`. A `set_config(…, true)` a joined body issues (tenant
   * context) lasts until the write's transaction ends — callers join only under the write's own
   * tenant, so the setting it re-asserts is the one already in force.
   */
  joining(conn: PgConnection): PgConnection {
    let seq = 0;
    const inSavepoint = async <T>(tx: PgConnection, fn: () => Promise<T>): Promise<T> => {
      seq += 1;
      const name = `ce_join_${seq.toString()}`;
      await tx.query(`SAVEPOINT ${name}`);
      try {
        const out = await fn();
        await tx.query(`RELEASE SAVEPOINT ${name}`);
        return out;
      } catch (err) {
        await tx.query(`ROLLBACK TO SAVEPOINT ${name}`);
        await tx.query(`RELEASE SAVEPOINT ${name}`);
        throw err;
      }
    };
    return {
      query: (sql, params) => {
        const tx = this.current();
        return tx === undefined
          ? conn.query(sql, params)
          : inSavepoint(tx, () => tx.query(sql, params));
      },
      transaction: (fn, options) => {
        const tx = this.current();
        if (tx === undefined) {
          return options === undefined ? conn.transaction(fn) : conn.transaction(fn, options);
        }
        // A joined body cannot have a snapshot of its own: it is one step of the write's transaction.
        return inSavepoint(tx, () => fn(tx));
      },
      withAdvisoryLock: (key, fn) => conn.withAdvisoryLock(key, fn),
      close: () => conn.close(),
    };
  }
}
