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
  /** The held transaction a `joiningForReads` step is running on, so a nested call joins it. */
  private readonly readStep = new AsyncLocalStorage<PgConnection>();
  /** The last read step queued on each held transaction, so steps on one connection run in turn. */
  private readonly readSteps = new WeakMap<PgConnection, Promise<void>>();
  private readSeq = 0;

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

  /**
   * A connection for **reads** made from inside a write (ADR-0652): it joins the transaction the caller
   * is in, as `joining` does, and then **rolls the step back** whether it succeeded or not, so it
   * leaves the held transaction exactly as it found it — including any `set_config(…, true)` the read
   * issued (a tenant context for another tenant, a platform-read grant), which `joining`'s `RELEASE`
   * would keep for the rest of the write. A read loses nothing by being rolled back.
   *
   * Steps on one held transaction run **one at a time**: two concurrent reads (a `Promise.all` over two
   * stores) would otherwise interleave their `SAVEPOINT`/`ROLLBACK TO` on one connection, and rolling
   * back the outer savepoint destroys the inner one mid-read. A call made from inside a step (a store
   * method that calls another through the same connection) runs within that step's savepoint rather
   * than queueing behind itself.
   *
   * Outside every transaction it is `conn` itself. Never use it for a write: the write is rolled back.
   */
  joiningForReads(conn: PgConnection): PgConnection {
    const step = async <T>(tx: PgConnection, fn: () => Promise<T>): Promise<T> => {
      if (this.readStep.getStore() === tx) return fn();
      const prior = this.readSteps.get(tx) ?? Promise.resolve();
      let done!: () => void;
      const mine = new Promise<void>((resolve) => {
        done = resolve;
      });
      this.readSteps.set(
        tx,
        prior.then(() => mine),
      );
      await prior;
      this.readSeq += 1;
      const name = `ce_read_${this.readSeq.toString()}`;
      try {
        await tx.query(`SAVEPOINT ${name}`);
        try {
          return await this.readStep.run(tx, fn);
        } finally {
          await tx.query(`ROLLBACK TO SAVEPOINT ${name}`);
          await tx.query(`RELEASE SAVEPOINT ${name}`);
        }
      } finally {
        done();
      }
    };
    return {
      query: (sql, params) => {
        const tx = this.current();
        return tx === undefined ? conn.query(sql, params) : step(tx, () => tx.query(sql, params));
      },
      transaction: (fn, options) => {
        const tx = this.current();
        if (tx === undefined) {
          return options === undefined ? conn.transaction(fn) : conn.transaction(fn, options);
        }
        return step(tx, () => fn(tx));
      },
      withAdvisoryLock: (key, fn) => conn.withAdvisoryLock(key, fn),
      close: () => conn.close(),
    };
  }
}
