import { describe, expect, it } from "vitest";

import type { EntityAggregateResult, EntityAggregator } from "./entity-aggregate.js";
import { transactionSettingsScope } from "./settings-snapshot.js";
import { InMemorySettingsStore } from "./settings.js";
import { InMemoryEntityStore, type EntityStore, type TransactionalEntityStore } from "./store.js";
import { EntityUnitAborted, withEntityUnitOfWork } from "./unit-of-work.js";

const T = "t1";
const OTHER = "t2";

function wrapped() {
  const base = new InMemoryEntityStore();
  const { store, unit } = withEntityUnitOfWork(base);
  if (unit === null) throw new Error("the in-memory store is transactional");
  return { base, store: store as TransactionalEntityStore, unit };
}

describe("withEntityUnitOfWork (ADR-0511)", () => {
  it("offers no unit over a store that cannot open a transaction", () => {
    const base = new InMemoryEntityStore();
    const plain: EntityStore = {
      list: (t, e) => base.list(t, e),
      listPage: (t, e, q) => base.listPage(t, e, q),
      get: (t, e, id) => base.get(t, e, id),
      create: (t, e, r) => base.create(t, e, r),
      update: (t, e, id, p) => base.update(t, e, id, p),
      updateIf: (t, e, id, p, x) => base.updateIf(t, e, id, p, x),
      remove: (t, e, id) => base.remove(t, e, id),
      removeIf: (t, e, id, x) => base.removeIf(t, e, id, x),
      getLocked: (t, e, id, l) => base.getLocked(t, e, id, l),
    };
    const out = withEntityUnitOfWork(plain);
    expect(out.unit).toBeNull();
    expect(out.store).toBe(plain);
  });

  it("commits every write a unit makes, through separate handler-style transactions", async () => {
    const { store, unit } = wrapped();
    await unit.run(T, async () => {
      await store.withTransaction(T, (tx) => tx.create(T, "A", { id: "a1" }));
      await store.withTransaction(T, (tx) => tx.create(T, "A", { id: "a2" }));
      // A read outside a `withTransaction`, as a handler makes before its own unit opens, sees them.
      expect(await store.get(T, "A", "a1")).not.toBeNull();
    });
    expect((await store.list(T, "A")).map((r) => r["id"]).sort()).toEqual(["a1", "a2"]);
  });

  it("rolls every write back when the unit's callback throws", async () => {
    const { store, unit } = wrapped();
    await expect(
      unit.run(T, async () => {
        await store.withTransaction(T, (tx) => tx.create(T, "A", { id: "a1" }));
        await store.create(T, "A", { id: "a2" });
        throw new Error("refused later");
      }),
    ).rejects.toThrow("refused later");
    expect(await store.list(T, "A")).toEqual([]);
  });

  it("rolls back a unit whose joined write threw, even though the callback swallowed it", async () => {
    const { store, unit } = wrapped();
    const run = unit.run(T, async () => {
      await store.withTransaction(T, (tx) => tx.create(T, "A", { id: "a1" }));
      // The way `writeTxn` turns a thrown write into a 500 answer and carries on.
      await store
        .withTransaction(T, async (tx) => {
          await tx.create(T, "A", { id: "a2" });
          throw new Error("effect failed");
        })
        .catch(() => undefined);
      return "answered";
    });
    await expect(run).rejects.toBeInstanceOf(EntityUnitAborted);
    expect(await store.list(T, "A")).toEqual([]);
  });

  it("joins a nested unit for the same tenant and refuses another tenant's", async () => {
    const { store, unit } = wrapped();
    await expect(
      unit.run(T, async () => {
        await unit.run(T, () => store.create(T, "A", { id: "a1" }));
        throw new Error("outer refused");
      }),
    ).rejects.toThrow("outer refused");
    expect(await store.list(T, "A")).toEqual([]);
    await expect(unit.run(T, () => unit.run(OTHER, async () => undefined))).rejects.toThrow(
      "cannot contain another tenant's unit",
    );
  });

  it("does not join another tenant's operations, which commit on their own", async () => {
    const { store, unit } = wrapped();
    await unit.run(T, async () => {
      await store.withTransaction(OTHER, (tx) => tx.create(OTHER, "A", { id: "o1" }));
    });
    expect(await store.list(OTHER, "A")).toHaveLength(1);
  });

  it("outside a unit, every operation reaches the store as before", async () => {
    const { base, store } = wrapped();
    await store.withTransaction(T, (tx) => tx.create(T, "A", { id: "a1" }));
    await expect(
      store.withTransaction(T, async (tx) => {
        await tx.create(T, "A", { id: "a2" });
        throw new Error("one write's own rollback");
      }),
    ).rejects.toThrow();
    expect((await base.list(T, "A")).map((r) => r["id"])).toEqual(["a1"]);
  });
});

describe("association calls inside a unit (ADR-0621)", () => {
  /** A store whose transaction hands out a bound store that also links, recording which one ran. */
  function linking() {
    const calls: string[] = [];
    const inner = new InMemoryEntityStore();
    const boundLinks = {
      link: async () => void calls.push("tx.link"),
      unlink: async () => {
        calls.push("tx.unlink");
        return true;
      },
      listLinks: async () => {
        calls.push("tx.listLinks");
        return [];
      },
    };
    const base = Object.assign(Object.create(inner) as InMemoryEntityStore, {
      withTransaction: <R>(t: string, fn: (tx: EntityStore) => Promise<R>): Promise<R> =>
        inner.withTransaction(t, (tx) =>
          fn(Object.assign(Object.create(tx) as EntityStore, boundLinks)),
        ),
      link: async () => void calls.push("own.link"),
      unlink: async () => {
        calls.push("own.unlink");
        return true;
      },
      listLinks: async () => {
        calls.push("own.listLinks");
        return [];
      },
    });
    const { store, unit } = withEntityUnitOfWork(base);
    if (unit === null) throw new Error("transactional");
    return {
      calls,
      unit,
      store: store as unknown as {
        link(t: string, l: string, r: string, a: string, b: string): Promise<void>;
        unlink(t: string, l: string, r: string, a: string, b: string): Promise<boolean>;
        listLinks(t: string, l: string, r: string, o: object): Promise<unknown>;
      },
    };
  }

  it("runs them on the unit's transaction, so an unlink rolls back with the unit", async () => {
    const { calls, unit, store } = linking();
    await unit.run(T, async () => {
      await store.unlink(T, "A", "B", "a", "b");
      await store.listLinks(T, "A", "B", {});
    });
    expect(calls).toEqual(["tx.unlink", "tx.listLinks"]);
  });

  it("keeps the store's own call outside a unit and for another tenant", async () => {
    const { calls, unit, store } = linking();
    await store.link(T, "A", "B", "a", "b");
    await unit.run(T, async () => {
      await store.link(OTHER, "A", "B", "a", "b");
    });
    expect(calls).toEqual(["own.link", "own.link"]);
  });
});

describe("transactionSettingsScope inside a unit (ADR-0511)", () => {
  it("reads the tenant's settings once for a scope nested in a scope", async () => {
    const inner = new InMemorySettingsStore();
    let reads = 0;
    const counting = {
      get: (t: string) => {
        reads += 1;
        return inner.get(t);
      },
      put: inner.put.bind(inner),
      replaceIfRevision: inner.replaceIfRevision.bind(inner),
    };
    const scope = transactionSettingsScope(counting);
    await scope.run(T, () => scope.run(T, () => scope.run(T, async () => undefined)));
    expect(reads).toBe(1);
    await scope.run(T, () => scope.run(OTHER, async () => undefined));
    expect(reads).toBe(3);
  });
});

describe("readSnapshot (ADR-0620)", () => {
  /** A transactional store whose snapshot is a copy of the rows taken when it opens. */
  function snapshotting() {
    const base = new InMemoryEntityStore();
    let opened = 0;
    const store = Object.assign(Object.create(base) as InMemoryEntityStore, {
      async withReadSnapshot<T>(
        tenantId: string,
        fn: (tx: EntityStore & EntityAggregator) => Promise<T>,
      ): Promise<T> {
        opened += 1;
        const frozen = new InMemoryEntityStore();
        for (const r of await base.list(tenantId, "A")) await frozen.create(tenantId, "A", r);
        const tx = Object.assign(frozen, {
          aggregateRecords: async (): Promise<EntityAggregateResult> => ({
            groups: [
              {
                keys: [],
                parts: [
                  {
                    currency: null,
                    count: (await frozen.list(tenantId, "A")).length,
                    measures: [],
                    bucketUnreadable: [],
                  },
                ],
              },
            ],
            groupCount: 1,
          }),
        });
        return fn(tx);
      },
    });
    return { base, store, opened: () => opened };
  }

  it("is offered only over a store that can open one", () => {
    expect(withEntityUnitOfWork(new InMemoryEntityStore()).readSnapshot).toBeNull();
    expect(withEntityUnitOfWork(snapshotting().store).readSnapshot).not.toBeNull();
  });

  it("joins every read for the tenant to the snapshot, so a write made meanwhile is not seen", async () => {
    const s = snapshotting();
    await s.base.create(T, "A", { id: "a1" });
    const { store, readSnapshot } = withEntityUnitOfWork(s.store);
    const seen = await readSnapshot!(T, async (agg) => {
      // A write by somebody else, after the snapshot opened, straight to the store.
      await s.base.create(T, "A", { id: "a2" });
      const count = (
        await agg.aggregateRecords(T, "A", {
          filters: [],
          groups: [],
          measures: [],
          currencyField: null,
          groupCeiling: 1,
        })
      ).groups[0]!.parts[0]!.count;
      const page = await store.listPage(T, "A", { limit: 10, cursor: null, sort: [], filters: [] });
      return { count, rows: page.records.map((r) => r["id"]) };
    });
    expect(seen).toEqual({ count: 1, rows: ["a1"] });
    expect(s.opened()).toBe(1);
    // Outside it, the store reads the moment it is asked.
    expect((await store.list(T, "A")).length).toBe(2);
  });

  it("refuses to open inside a unit of work", async () => {
    const s = snapshotting();
    const { unit, readSnapshot } = withEntityUnitOfWork(s.store);
    await expect(unit!.run(T, () => readSnapshot!(T, async () => 1))).rejects.toThrow(
      "cannot open inside a unit of work",
    );
  });
});
