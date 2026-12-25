import type { PostgresDataKeyStore } from "@crossengin/crypto-pg";
import {
  SNAPSHOT_READ_ONLY,
  type PgConnection,
  type PgQueryResult,
  type PgTransactionOptions,
} from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import { AmbientTransactions } from "./ambient-transaction.js";
import { fenceColumnKeyGeneration } from "./column-key-fence.js";
import { ColumnKeyLedger } from "./data-key-envelope.js";

/** A connection that records the options each `transaction` was opened with. */
function recordingConn(seen: (PgTransactionOptions | undefined)[]): PgConnection {
  const conn: PgConnection = {
    query: (async (): Promise<PgQueryResult> => ({
      rows: [],
      rowCount: 0,
    })) as PgConnection["query"],
    transaction: (async <T>(
      fn: (tx: PgConnection) => Promise<T>,
      options?: PgTransactionOptions,
    ) => {
      seen.push(options);
      return fn(conn);
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async <T>(_k: bigint, fn: () => Promise<T>) =>
      fn()) as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return conn;
}

/**
 * The serving connection is wrapped twice before a store sees it (the ambient transaction tracker,
 * and on the column store the key-generation fence). A wrapper that dropped `transaction`'s options
 * ran every read snapshot as an ordinary read-committed transaction — found live, not by a test
 * (ADR-0620) — so each is held to forwarding them, and to forwarding nothing it was not given.
 */
describe("the serving connection's wrappers forward transaction options (ADR-0620)", () => {
  it("the ambient transaction tracker", async () => {
    const seen: (PgTransactionOptions | undefined)[] = [];
    const wrapped = new AmbientTransactions().wrap(recordingConn(seen));
    await wrapped.transaction(async () => 1, SNAPSHOT_READ_ONLY);
    await wrapped.transaction(async () => 1);
    expect(seen).toEqual([SNAPSHOT_READ_ONLY, undefined]);
  });

  it("the column-key generation fence", async () => {
    const seen: (PgTransactionOptions | undefined)[] = [];
    const wrapped = fenceColumnKeyGeneration(recordingConn(seen), {
      store: {} as unknown as PostgresDataKeyStore,
      ledger: new ColumnKeyLedger(),
    });
    await wrapped.transaction(async () => 1, SNAPSHOT_READ_ONLY);
    await wrapped.transaction(async () => 1);
    expect(seen).toEqual([SNAPSHOT_READ_ONLY, undefined]);
  });
});
