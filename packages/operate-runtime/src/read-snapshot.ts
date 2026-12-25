import type { EntityAggregator } from "./entity-aggregate.js";
import type { EntityStore } from "./store.js";

/**
 * Reads that must describe one moment of a tenant's rows (ADR-0620).
 *
 * A report computed by the database reads more than once: a detail report's totals and row count are
 * one aggregate statement and its rows are pages of the entity's own list; a grouped report cut at its
 * group ceiling is its groups and then its totals. Each read used to open its own transaction, and a
 * bare `BEGIN` is READ COMMITTED besides (ADR-0612), so a write between two of them made a report's
 * row count and its rows disagree by that write.
 *
 * A store that can offer one snapshot implements {@link ReadSnapshotStore}: it opens
 * `REPEATABLE READ READ ONLY` under the tenant's context and hands the body a store bound to that one
 * transaction, which reads list pages, records and aggregates from the same snapshot. A write inside
 * it is refused by Postgres (`25006`), so the scope cannot be used to change anything.
 *
 * A store that cannot (the in-memory store, a router whose routed store cannot) does not implement it,
 * or throws {@link ReadSnapshotUnavailable} before the body runs, and the caller reads as before and
 * says that its reads were separate. Never a wrong answer: only a claim the caller does not make.
 */
export interface ReadSnapshotStore {
  withReadSnapshot<T>(
    tenantId: string,
    fn: (tx: EntityStore & EntityAggregator) => Promise<T>,
  ): Promise<T>;
}

export function isReadSnapshotStore(store: unknown): store is ReadSnapshotStore {
  return (
    typeof store === "object" &&
    store !== null &&
    typeof (store as Partial<ReadSnapshotStore>).withReadSnapshot === "function"
  );
}

/** The store this tenant is served from cannot open one snapshot; thrown before the body runs. */
export class ReadSnapshotUnavailable extends Error {
  constructor(readonly tenantId: string) {
    super(`the store serving tenant ${tenantId} cannot open a read snapshot`);
    this.name = "ReadSnapshotUnavailable";
  }
}

/**
 * Runs `fn` with every entity read it makes for the tenant — list pages through the handlers, records,
 * and the aggregates of the `EntityAggregator` it is handed — inside one read-only snapshot. `null` on
 * a compiled server whose store offers none.
 */
export type ReadSnapshotRunner = <T>(
  tenantId: string,
  fn: (aggregator: EntityAggregator) => Promise<T>,
) => Promise<T>;
