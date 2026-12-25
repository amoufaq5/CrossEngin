import { AsyncLocalStorage } from "node:async_hooks";

import {
  isAssociationReader,
  isAssociationWriter,
  type AssociationReader,
  type AssociationWriter,
} from "./association.js";
import type { EntityAggregator } from "./entity-aggregate.js";
import { isReadSnapshotStore } from "./read-snapshot.js";
import { isTransactional, type EntityStore, type TransactionalEntityStore } from "./store.js";

/**
 * Several handler writes that must commit together or not at all (ADR-0511).
 *
 * Every write handler already runs its guard → write → effect sequence in one transaction
 * (`writeTxn` → `store.withTransaction`). What it cannot do is share that transaction with the next
 * handler a route calls: each opens its own, so a route that records three payments against one bank
 * line through three handler calls commits three times, and a refusal on the third leaves the first
 * two standing. ADR-0510's combine route was exactly that, and said so.
 *
 * A unit is the missing scope. While `unit.run(tenantId, fn)` is running, every operation the
 * wrapped store is asked for that tenant — the handlers' reads, their `withTransaction`, their
 * row locks — joins **one** transaction the unit opened, so the handlers keep their own code and
 * their own checks and simply stop committing separately. The unit commits when `fn` resolves and
 * rolls back when it throws.
 *
 * Joining is not nesting: there is no savepoint per handler. That is safe because a handler whose
 * transaction body throws would have rolled back its own writes, and inside a unit the only way to
 * undo them is to undo the unit — so a throw from a joined body **poisons** the unit, and the unit
 * then rolls back even if `fn` goes on to return normally (`EntityUnitAborted`). A handler that
 * *answers* a refusal without throwing wrote nothing, so it does not poison; the caller decides
 * what that refusal means, and a caller wanting all-or-nothing throws.
 *
 * Reads join too, deliberately: a handler reads the record it is about to change before its own
 * transaction opens, and inside a unit that read has to see the unit's earlier writes — and must not
 * borrow a second pooled connection while the unit holds one, which is ADR-0422's measured deadlock.
 *
 * Another tenant's operation inside a unit is not joined; `run` refuses to start a unit for a second
 * tenant inside the first.
 */
export interface EntityUnitOfWork {
  run<T>(tenantId: string, fn: () => Promise<T>): Promise<T>;
}

/** A unit rolled back because a write inside it threw, though the unit's own callback returned. */
export class EntityUnitAborted extends Error {
  constructor(readonly failure: unknown) {
    super("a write inside the unit failed, so the whole unit was rolled back");
    this.name = "EntityUnitAborted";
  }
}

interface HeldUnit {
  readonly tenantId: string;
  readonly tx: EntityStore;
  poisoned: { readonly cause: unknown } | null;
}

/**
 * Wraps a store so units can be run over it. A store that cannot open a transaction gets no unit
 * (`null`), because a unit over it would claim an atomicity nothing provides.
 */
export function withEntityUnitOfWork<S extends EntityStore>(
  store: S,
): {
  readonly store: S;
  readonly unit: EntityUnitOfWork | null;
  /**
   * Runs `fn` with every operation for the tenant joined to one **read-only snapshot** (ADR-0620),
   * the way a unit joins one transaction: the handlers' list pages and record reads, and the
   * aggregates of the store-bound aggregator `fn` is handed, all read the same moment. `null` when the
   * store cannot open one. It throws `ReadSnapshotUnavailable` (from the store, before `fn` runs)
   * when the store serving this tenant cannot, and refuses to open inside a unit or another snapshot.
   */
  readonly readSnapshot:
    | (<T>(tenantId: string, fn: (aggregator: EntityAggregator) => Promise<T>) => Promise<T>)
    | null;
} {
  if (!isTransactional(store)) return { store, unit: null, readSnapshot: null };
  const base: TransactionalEntityStore = store;
  const scope = new AsyncLocalStorage<HeldUnit>();
  const target = (tenantId: string): EntityStore => {
    const held = scope.getStore();
    return held !== undefined && held.tenantId === tenantId ? held.tx : base;
  };

  // `Object.create` keeps every interface the store implements beyond these (associations,
  // `ensureSchema`), as the wire-type decorators do.
  const overrides: TransactionalEntityStore = {
    list: (t, e) => target(t).list(t, e),
    listPage: (t, e, q) => target(t).listPage(t, e, q),
    get: (t, e, id) => target(t).get(t, e, id),
    create: (t, e, r) => target(t).create(t, e, r),
    update: (t, e, id, p) => target(t).update(t, e, id, p),
    updateIf: (t, e, id, p, x) => target(t).updateIf(t, e, id, p, x),
    remove: (t, e, id) => target(t).remove(t, e, id),
    removeIf: (t, e, id, x) => target(t).removeIf(t, e, id, x),
    getLocked: (t, e, id, l) => target(t).getLocked(t, e, id, l),
    async withTransaction<T>(tenantId: string, fn: (tx: EntityStore) => Promise<T>): Promise<T> {
      const held = scope.getStore();
      if (held === undefined || held.tenantId !== tenantId)
        return base.withTransaction(tenantId, fn);
      try {
        return await fn(held.tx);
      } catch (err) {
        held.poisoned ??= { cause: err };
        throw err;
      }
    },
  };

  // Forwarded only where the store has one, so a store with no key lock stays without one and the
  // caller that needs it refuses (`EntityStore.lockKey`'s rule) instead of locking nothing.
  if (typeof base.lockKey === "function") {
    overrides.lockKey = (t, key) => {
      const store = target(t);
      if (typeof store.lockKey !== "function") {
        return Promise.reject(new Error("the transaction store has no key lock"));
      }
      return store.lockKey(t, key);
    };
  }

  // The association calls join the unit too (ADR-0621) when the transaction-bound store offers them:
  // a per-person erasure unlinks inside its unit, and an unlink on its own connection would commit
  // even when the unit rolls back — and would borrow a second pooled connection while the unit holds
  // one, which is the deadlock above. A bound store without them keeps the store's own call.
  const associations: Partial<AssociationReader & AssociationWriter> = {};
  if (isAssociationReader(store)) {
    const own = store;
    associations.listLinks = (t, l, r, opts) => {
      const tx = target(t);
      return tx !== base && isAssociationReader(tx)
        ? tx.listLinks(t, l, r, opts)
        : own.listLinks(t, l, r, opts);
    };
  }
  if (isAssociationWriter(store)) {
    const own = store;
    associations.link = (t, l, r, li, ri) => {
      const tx = target(t);
      return tx !== base && isAssociationWriter(tx)
        ? tx.link(t, l, r, li, ri)
        : own.link(t, l, r, li, ri);
    };
    associations.unlink = (t, l, r, li, ri) => {
      const tx = target(t);
      return tx !== base && isAssociationWriter(tx)
        ? tx.unlink(t, l, r, li, ri)
        : own.unlink(t, l, r, li, ri);
    };
  }

  const unit: EntityUnitOfWork = {
    async run<T>(tenantId: string, fn: () => Promise<T>): Promise<T> {
      const outer = scope.getStore();
      if (outer !== undefined) {
        if (outer.tenantId !== tenantId) {
          throw new Error("a unit of work for one tenant cannot contain another tenant's unit");
        }
        return fn();
      }
      return base.withTransaction(tenantId, async (tx) => {
        const held: HeldUnit = { tenantId, tx, poisoned: null };
        const result = await scope.run(held, fn);
        if (held.poisoned !== null) throw new EntityUnitAborted(held.poisoned.cause);
        return result;
      });
    },
  };

  const snapshotBase = isReadSnapshotStore(store) ? store : null;
  const readSnapshot =
    snapshotBase === null
      ? null
      : async <T>(
          tenantId: string,
          fn: (aggregator: EntityAggregator) => Promise<T>,
        ): Promise<T> => {
          if (scope.getStore() !== undefined) {
            // A snapshot inside a unit would read a different moment from the unit's own writes, and
            // one inside another would hold a second connection; neither is a snapshot of anything.
            throw new Error(
              "a read snapshot cannot open inside a unit of work or another snapshot",
            );
          }
          return snapshotBase.withReadSnapshot(tenantId, (tx) => {
            const held: HeldUnit = { tenantId, tx, poisoned: null };
            return scope.run(held, () => fn(tx));
          });
        };

  return {
    store: Object.assign(Object.create(store) as S, overrides, associations),
    unit,
    readSnapshot,
  };
}
