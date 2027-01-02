import type { PgConnection } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import {
  DECLARED_SLOT_ABANDONED_AFTER_MS,
  declaredDeliveryExpiry,
  declaredDeliveryId,
  declaredSlotExpiry,
  DeclaredObjectLockBusy,
  InMemoryDeclaredReportStore,
  PostgresDeclaredReportStore,
  decodeDeclaredDeliveryCursor,
  encodeDeclaredDeliveryCursor,
  type DeclaredDeliveryWrite,
} from "./report-declared-store.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000a2";
const SLOT = "2026-12-21T02:00:00.000Z";
const NOW = "2026-12-21T02:10:00.000Z";

interface SlotRow {
  id: string;
  tenant: string;
  report: string;
  slot: string;
  status: string;
  claimedBy: string;
  claimedAt: string;
}

/**
 * A connection holding the two tables as the database would for these statements: one slot per
 * (tenant, report, slot), one delivery per (slot, key), every statement under a tenant context. It
 * throws on any statement it does not model.
 */
function fakeConn() {
  const slots: SlotRow[] = [];
  const deliveries = new Map<string, { tenant: string; key: string; id: string }>();
  const statements: string[] = [];
  let context: string | null = null;
  let n = 0;
  const query = async (sql: string, params: readonly unknown[] = []) => {
    assertBindArity(sql, params);
    statements.push(sql);
    if (sql.startsWith("SELECT set_config('app.current_tenant_id'")) {
      context = String(params[0]);
      return { rows: [], rowCount: 1 };
    }
    if (context === null) throw new Error("a statement ran with no tenant context");
    const p = params.map(String);
    if (sql.startsWith("INSERT INTO meta.declared_report_slots")) {
      if (slots.some((s) => s.tenant === p[0] && s.report === p[1] && s.slot === p[2]))
        return { rows: [], rowCount: 0 };
      n += 1;
      const id = `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
      slots.push({
        id,
        tenant: p[0]!,
        report: p[1]!,
        slot: p[2]!,
        status: "running",
        claimedBy: p[3]!,
        claimedAt: p[4]!,
      });
      return { rows: [{ id }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE meta.declared_report_slots SET status = 'running'")) {
      const s = slots.find((x) => x.tenant === p[0] && x.report === p[1] && x.slot === p[2]);
      if (
        s === undefined ||
        !(s.status === "released" || (s.status === "running" && s.claimedAt < p[6]!))
      )
        return { rows: [], rowCount: 0 };
      s.status = "running";
      s.claimedBy = p[3]!;
      s.claimedAt = p[4]!;
      return { rows: [{ id: s.id }], rowCount: 1 };
    }
    if (sql.startsWith("UPDATE meta.declared_report_slots SET status = 'released'")) {
      const s = slots.find((x) => x.tenant === p[0] && x.id === p[1] && x.claimedBy === p[2]);
      if (s?.status === "running") s.status = "released";
      return { rows: [], rowCount: s === undefined ? 0 : 1 };
    }
    if (sql.startsWith("UPDATE meta.declared_report_slots SET status = 'finished'")) {
      const s = slots.find((x) => x.tenant === p[0] && x.id === p[1] && x.claimedBy === p[2]);
      if (s?.status === "running") s.status = "finished";
      return { rows: [], rowCount: s === undefined ? 0 : 1 };
    }
    if (sql.startsWith("INSERT INTO meta.declared_report_deliveries")) {
      const key = `${p[1]!}:${p[5]!}`;
      if (deliveries.has(key)) return { rows: [], rowCount: 0 };
      deliveries.set(key, { tenant: p[0]!, key: p[5]!, id: p[17]! });
      return { rows: [{ id: p[17] }], rowCount: 1 };
    }
    if (sql.startsWith("SELECT delivery_key FROM meta.declared_report_deliveries")) {
      return {
        rows: [...deliveries.entries()]
          .filter(([k, v]) => v.tenant === p[0] && k.startsWith(`${p[1]!}:`))
          .map(([, v]) => ({ delivery_key: v.key })),
        rowCount: 0,
      };
    }
    if (sql.startsWith("SELECT DISTINCT COALESCE(d.object_bucket, $3) AS bucket"))
      return { rows: [], rowCount: 0 };
    if (sql.startsWith("SELECT count(*) FILTER"))
      return { rows: [{ other_bucket: "0", outside_prefix: "0" }], rowCount: 1 };
    if (sql.startsWith("SELECT EXISTS (SELECT 1 FROM meta.declared_report_deliveries k"))
      return { rows: [{ live: false }], rowCount: 1 };
    if (sql.startsWith("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))"))
      return { rows: [{}], rowCount: 1 };
    if (sql.startsWith("SELECT id, slot_id, report_id")) return { rows: [], rowCount: 0 };
    if (sql.startsWith("DELETE FROM meta.declared_report_")) return { rows: [], rowCount: 2 };
    throw new Error(`unexpected statement: ${sql}`);
  };
  const conn = {
    query,
    transaction: async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> => {
      try {
        return await fn(conn);
      } finally {
        context = null;
      }
    },
  } as unknown as PgConnection;
  return { conn, slots, statements };
}

function write(slotId: string, key: string): DeclaredDeliveryWrite {
  return {
    id: declaredDeliveryId(TENANT, slotId, key),
    slotId,
    reportId: "r1",
    slot: SLOT,
    channel: "person",
    deliveryKey: key,
    recipientId: "00000000-0000-4000-8000-0000000000c3",
    destination: null,
    objectBucket: null,
    status: "delivered",
    reason: null,
    resultJson: "{}",
    rowsTotal: 1,
    truncated: false,
    columnsShown: ["a"],
    columnsWithheld: [],
    locale: "en",
    expiresAt: "2027-01-20T00:00:00.000Z",
  };
}

const onUnreadable = (): void => undefined;

describe("the declared report store (ADR-0628)", () => {
  const claim = (claimedBy: string, now = NOW) => ({
    reportId: "r1",
    slot: SLOT,
    claimedBy,
    now,
    expiresAt: "2027-01-20T00:00:00.000Z",
  });

  for (const kind of ["postgres", "memory"] as const) {
    const make = () => {
      const fake = fakeConn();
      const store =
        kind === "postgres"
          ? new PostgresDeclaredReportStore(fake.conn, { onUnreadable })
          : new InMemoryDeclaredReportStore();
      return { store, fake };
    };

    it(`${kind}: claims a slot once, and a second replica finds it taken`, async () => {
      const { store } = make();
      const first = await store.claimSlot(TENANT, claim("a"));
      expect(first).toMatchObject({ kind: "claimed", retaken: false });
      expect(await store.claimSlot(TENANT, claim("b"))).toEqual({ kind: "taken" });
      // Another company's slot of the same report is its own.
      expect(await store.claimSlot(OTHER, claim("b"))).toMatchObject({ kind: "claimed" });
    });

    it(`${kind}: retakes a released claim, and one abandoned for an hour, but not a live one`, async () => {
      const { store } = make();
      const first = await store.claimSlot(TENANT, claim("a"));
      if (first.kind !== "claimed") throw new Error("not claimed");
      await store.releaseSlot(TENANT, first.slotId, "someone-else");
      expect(await store.claimSlot(TENANT, claim("b"))).toEqual({ kind: "taken" });
      await store.releaseSlot(TENANT, first.slotId, "a");
      expect(await store.claimSlot(TENANT, claim("b"))).toEqual({
        kind: "claimed",
        slotId: first.slotId,
        retaken: true,
      });
      const later = new Date(
        Date.parse(NOW) + DECLARED_SLOT_ABANDONED_AFTER_MS + 1000,
      ).toISOString();
      expect(await store.claimSlot(TENANT, claim("c", later))).toMatchObject({ retaken: true });
      await store.finishSlot(TENANT, first.slotId, {
        claimedBy: "c",
        delivered: 1,
        skipped: 0,
        now: later,
      });
      const muchLater = new Date(
        Date.parse(later) + 2 * DECLARED_SLOT_ABANDONED_AFTER_MS,
      ).toISOString();
      // A finished slot is never run again.
      expect(await store.claimSlot(TENANT, claim("d", muchLater))).toEqual({ kind: "taken" });
    });

    it(`${kind}: records a destination once per slot, under the id derived for it`, async () => {
      const { store } = make();
      const c = await store.claimSlot(TENANT, claim("a"));
      if (c.kind !== "claimed") throw new Error("not claimed");
      const w = write(c.slotId, "person:x");
      expect(await store.recordDelivery(TENANT, w)).toBe(w.id);
      expect(await store.recordDelivery(TENANT, w)).toBeNull();
      expect([...(await store.deliveryKeys(TENANT, c.slotId))]).toEqual(["person:x"]);
    });
  }

  it("runs every statement under the row's tenant context and names the tenant", async () => {
    const { conn, statements } = fakeConn();
    const store = new PostgresDeclaredReportStore(conn, { onUnreadable });
    await store.claimSlot(TENANT, claim("a"));
    const scope = { buckets: ["b1"], legacyBucket: "b1", ownPrefixes: [`t_${TENANT}/reports/`] };
    await store.expiredObjects(TENANT, NOW, scope, 10);
    await store.expiredObjects(TENANT, NOW, null, 10);
    await store.objectLive(TENANT, { bucket: "b1", key: "k" }, "b1", NOW);
    await store.deliveriesOf(TENANT, "r1", "u", 10, {
      createdAt: NOW,
      id: "00000000-0000-4000-8000-000000000001",
    });
    await store.sweep(TENANT, NOW, null, null);
    await store.sweep(TENANT, NOW, [{ bucket: "b1", key: "k" }], "b1");
    const lockSeen = await store.withObjectLock(TENANT, { bucket: "b1", key: "k" }, () =>
      Promise.resolve(statements.at(-1)),
    );
    // The lock is taken under the tenant's context, in the transaction `fn` runs in.
    expect(lockSeen).toBe("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))");
    expect(
      statements
        .filter((s) => !s.startsWith("SELECT set_config") && !s.startsWith("SELECT pg_advisory"))
        .every((s) => s.includes("tenant_id")),
    ).toBe(true);
  });

  it("pg: treats a write refused as timed out as one that may hold an object, and only that refusal (ADR-0663)", async () => {
    const { conn, statements } = fakeConn();
    const store = new PostgresDeclaredReportStore(conn, { onUnreadable });
    const scope = { buckets: ["b1"], legacyBucket: "b1", ownPrefixes: [`t_${TENANT}/reports/`] };
    await store.expiredObjects(TENANT, NOW, scope, 10);
    await store.sweep(TENANT, NOW, [{ bucket: "b1", key: "k" }], "b1");
    await store.objectLive(TENANT, { bucket: "b1", key: "k" }, "b1", NOW);
    const maybeHolds =
      "(d.status = 'delivered' OR (d.status = 'refused' AND d.reason = 'r2_put_timed_out'))";
    const reads = statements.filter((s) => s.includes("SELECT DISTINCT COALESCE(d.object_bucket"));
    const sweep = statements.filter((s) => /^DELETE FROM \S+ d WHERE/.test(s));
    expect(reads.length).toBeGreaterThan(0);
    expect(sweep).toHaveLength(1);
    for (const s of [...reads, ...sweep]) expect(s).toContain(maybeHolds);
    // Whether a key is still in use is asked of delivered rows alone: a refused write serves nobody.
    const live = statements.find((s) => s.includes(" AS live"));
    expect(live).toBeDefined();
    expect(live).not.toContain("r2_put_timed_out");
  });

  it("pg: bounds the lock wait with a transaction-local lock_timeout and names a timeout (ADR-0657)", async () => {
    const { conn, statements } = fakeConn();
    const seen: unknown[][] = [];
    const wrapped = {
      ...conn,
      query: async (sql: string, params: readonly unknown[] = []) => {
        seen.push([sql, ...params]);
        if (sql.startsWith("SELECT set_config('lock_timeout'")) return { rows: [], rowCount: 1 };
        return (conn as unknown as { query: typeof conn.query }).query(sql, params);
      },
      transaction: async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> =>
        conn.transaction(() => fn(wrapped as unknown as PgConnection)),
    } as unknown as PgConnection;
    const store = new PostgresDeclaredReportStore(wrapped, { onUnreadable: () => undefined });
    expect(
      await store.withObjectLock(TENANT, { bucket: "b1", key: "k" }, () => Promise.resolve(1), {
        waitMs: 250,
      }),
    ).toBe(1);
    const at = seen.findIndex((q) => q[0] === "SELECT set_config('lock_timeout', $1, true)");
    expect(seen[at]?.[1]).toBe("250ms");
    expect(String(seen[at + 1]?.[0])).toContain("pg_advisory_xact_lock");
    expect(statements.length).toBeGreaterThan(0);
    const busy = {
      ...wrapped,
      query: async (sql: string, params: readonly unknown[] = []) => {
        if (sql.includes("pg_advisory_xact_lock"))
          throw Object.assign(new Error("canceling statement due to lock timeout"), {
            code: "55P03",
          });
        return (wrapped as unknown as { query: typeof conn.query }).query(sql, params);
      },
      transaction: async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> =>
        conn.transaction(() => fn(busy as unknown as PgConnection)),
    } as unknown as PgConnection;
    let ran = false;
    await expect(
      new PostgresDeclaredReportStore(busy, { onUnreadable: () => undefined }).withObjectLock(
        TENANT,
        { bucket: "b1", key: "k" },
        () => {
          ran = true;
          return Promise.resolve();
        },
        { waitMs: 250 },
      ),
    ).rejects.toBeInstanceOf(DeclaredObjectLockBusy);
    expect(ran).toBe(false);
  });

  it("memory: a waiter past its wait gives up without jumping the holder (ADR-0657)", async () => {
    const store = new InMemoryDeclaredReportStore();
    const ref = { bucket: "b1", key: "k" };
    let release!: () => void;
    const order: string[] = [];
    const holder = store.withObjectLock(TENANT, ref, async () => {
      order.push("holder");
      await new Promise<void>((r) => (release = r));
    });
    await expect(
      store.withObjectLock(TENANT, ref, () => Promise.resolve(order.push("waiter")), { waitMs: 5 }),
    ).rejects.toBeInstanceOf(DeclaredObjectLockBusy);
    const third = store.withObjectLock(TENANT, ref, () => Promise.resolve(order.push("third")));
    release();
    await holder;
    await third;
    expect(order).toEqual(["holder", "third"]);
    await expect(
      store.withObjectLock(TENANT, ref, () => Promise.resolve(), { waitMs: 0 }),
    ).rejects.toThrow(/positive integer/);
  });

  it("memory: offers an expired object's key only when no live delivery names it (ADR-0637)", async () => {
    const store = new InMemoryDeclaredReportStore();
    const stored = async (slot: string, key: string, expiresAt: string) => {
      const c = await store.claimSlot(TENANT, {
        reportId: "r1",
        slot,
        claimedBy: "a",
        now: NOW,
        expiresAt,
      });
      if (c.kind !== "claimed") throw new Error("not claimed");
      await store.finishSlot(TENANT, c.slotId, {
        claimedBy: "a",
        delivered: 1,
        skipped: 0,
        now: NOW,
      });
      await store.recordDelivery(TENANT, {
        ...write(c.slotId, `r2:0:csv:${key}`),
        channel: "r2",
        destination: key,
        objectBucket: "b1",
        resultJson: null,
        expiresAt,
      });
    };
    await stored("2026-12-01T00:00:00.000Z", "p/shared.csv", "2027-01-01T00:00:00.000Z");
    await stored("2026-12-08T00:00:00.000Z", "p/shared.csv", "2027-01-08T00:00:00.000Z");
    await stored("2026-12-02T00:00:00.000Z", "p/own.csv", "2027-01-01T00:00:00.000Z");
    const t = "2027-01-03T00:00:00.000Z";
    const scope = { buckets: ["b1"], legacyBucket: "b1", ownPrefixes: ["p/"] };
    // `shared` is still named by the second slot's live row; `own` is not.
    expect(await store.expiredObjects(TENANT, t, scope, 10)).toEqual({
      reachable: [{ bucket: "b1", key: "p/own.csv" }],
      otherBucket: 0,
      outsidePrefix: 0,
    });
    expect((await store.expiredObjects(OTHER, t, scope, 10)).reachable).toEqual([]);
    // Nothing released: `own`'s expired row is kept, and so is its slot. The first `shared` row goes
    // (ADR-0647): the second slot's live row names the same object, so it stays in sight, and a key
    // that repeats across slots does not leave one kept row per slot behind.
    await store.sweep(TENANT, t, [], "b1");
    expect(store.deliveries.map((d) => d.destination).sort()).toEqual([
      "p/own.csv",
      "p/shared.csv",
    ]);
    expect(store.slots).toHaveLength(2);
    await store.sweep(TENANT, t, [{ bucket: "b1", key: "p/own.csv" }], "b1");
    expect(store.deliveries.map((d) => d.destination)).toEqual(["p/shared.csv"]);
    expect(store.deliveries[0]!.expiresAt).toBe("2027-01-08T00:00:00.000Z");
    expect(store.slots).toHaveLength(1);
    // Released as a whole (no storage): everything expired goes.
    await store.sweep(TENANT, "2027-01-09T00:00:00.000Z", null, null);
    expect(store.deliveries).toEqual([]);
    expect(store.slots).toEqual([]);
  });

  it("derives a stable, well-formed id per tenant, slot and destination", () => {
    const a = declaredDeliveryId(TENANT, "s1", "person:x");
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(declaredDeliveryId(TENANT, "s1", "person:x")).toBe(a);
    expect(declaredDeliveryId(OTHER, "s1", "person:x")).not.toBe(a);
    expect(declaredDeliveryId(TENANT, "s2", "person:x")).not.toBe(a);
    expect(declaredDeliveryId(TENANT, "s1", "person:y")).not.toBe(a);
  });

  it("keeps a slot at least past the one-day look-back, and a delivery for the retention", () => {
    const now = new Date(NOW);
    expect(declaredSlotExpiry(now, 0)).toBe(
      new Date(Date.parse(NOW) + 2 * 86_400_000).toISOString(),
    );
    expect(declaredSlotExpiry(now, 30)).toBe(
      new Date(Date.parse(NOW) + 30 * 86_400_000).toISOString(),
    );
    expect(declaredDeliveryExpiry(now, 30)).toBe(
      new Date(Date.parse(NOW) + 30 * 86_400_000).toISOString(),
    );
  });
});

describe("stored objects across buckets and prefixes (ADR-0647)", () => {
  const T = "2027-01-03T00:00:00.000Z";
  async function seeded(
    rows: readonly { key: string; bucket: string | null; expiresAt?: string }[],
  ): Promise<InMemoryDeclaredReportStore> {
    const store = new InMemoryDeclaredReportStore();
    let i = 0;
    for (const r of rows) {
      i += 1;
      const c = await store.claimSlot(TENANT, {
        reportId: "r1",
        slot: `2026-12-${String(i).padStart(2, "0")}T00:00:00.000Z`,
        claimedBy: "a",
        now: NOW,
        expiresAt: "2027-01-01T00:00:00.000Z",
      });
      if (c.kind !== "claimed") throw new Error("not claimed");
      await store.finishSlot(TENANT, c.slotId, {
        claimedBy: "a",
        delivered: 1,
        skipped: 0,
        now: NOW,
      });
      await store.recordDelivery(TENANT, {
        ...write(c.slotId, `r2:0:csv:${r.key}`),
        channel: "r2",
        destination: r.key,
        objectBucket: r.bucket,
        resultJson: null,
        expiresAt: r.expiresAt ?? "2027-01-01T00:00:00.000Z",
      });
    }
    return store;
  }
  const own = `t_${TENANT}/reports/`;
  const scope = {
    buckets: ["now-bucket", "old-bucket"],
    legacyBucket: "now-bucket",
    ownPrefixes: [`new/${own}`, `old/${own}`],
  };

  it("offers an own key in a declared bucket, reads a row naming no bucket as the configured one, and counts the rest", async () => {
    const store = await seeded([
      { key: `new/${own}a.csv`, bucket: "now-bucket" },
      { key: `old/${own}b.csv`, bucket: "old-bucket" },
      { key: `new/${own}legacy.csv`, bucket: null },
      { key: `new/${own}c.csv`, bucket: "gone-bucket" },
      { key: `elsewhere/${own}d.csv`, bucket: "now-bucket" },
      { key: `new/${own}../e.csv`, bucket: "now-bucket" },
    ]);
    const out = await store.expiredObjects(TENANT, T, scope, 10);
    expect(out.reachable).toEqual([
      { bucket: "now-bucket", key: `new/${own}a.csv` },
      { bucket: "now-bucket", key: `new/${own}legacy.csv` },
      { bucket: "old-bucket", key: `old/${own}b.csv` },
    ]);
    expect(out.otherBucket).toBe(1);
    expect(out.outsidePrefix).toBe(2);
    // An unreachable object never fills the page: a limit of 1 still offers a reachable one.
    expect((await store.expiredObjects(TENANT, T, scope, 1)).reachable).toHaveLength(1);
    // Released are the three reached; the unreachable three keep their rows.
    await store.sweep(TENANT, T, out.reachable, "now-bucket");
    expect(store.deliveries.map((d) => d.destination).sort()).toEqual(
      [`elsewhere/${own}d.csv`, `new/${own}../e.csv`, `new/${own}c.csv`].sort(),
    );
  });

  it("tells one key in two buckets apart: a live row in one bucket does not keep the other's", async () => {
    const store = await seeded([
      { key: `new/${own}x.csv`, bucket: "old-bucket" },
      { key: `new/${own}x.csv`, bucket: "now-bucket", expiresAt: "2027-02-01T00:00:00.000Z" },
    ]);
    expect((await store.expiredObjects(TENANT, T, scope, 10)).reachable).toEqual([
      { bucket: "old-bucket", key: `new/${own}x.csv` },
    ]);
    expect(
      await store.objectLive(
        TENANT,
        { bucket: "now-bucket", key: `new/${own}x.csv` },
        "now-bucket",
        T,
      ),
    ).toBe(true);
    expect(
      await store.objectLive(
        TENANT,
        { bucket: "old-bucket", key: `new/${own}x.csv` },
        "now-bucket",
        T,
      ),
    ).toBe(false);
  });

  it("serialises work on one object and not on two", async () => {
    const store = new InMemoryDeclaredReportStore();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const a = store.withObjectLock(TENANT, { bucket: "b", key: "k" }, async () => {
      order.push("a:start");
      await gate;
      order.push("a:end");
    });
    const b = store.withObjectLock(TENANT, { bucket: "b", key: "k" }, () => {
      order.push("b");
      return Promise.resolve();
    });
    const other = store.withObjectLock(TENANT, { bucket: "b", key: "other" }, () => {
      order.push("other");
      return Promise.resolve();
    });
    await other;
    expect(order).toEqual(["a:start", "other"]);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(["a:start", "other", "a:end", "b"]);
  });

  it("pages a person's deliveries by cursor, newest first, with no row twice or missed", async () => {
    const store = new InMemoryDeclaredReportStore();
    const c = await store.claimSlot(TENANT, {
      reportId: "r1",
      slot: SLOT,
      claimedBy: "a",
      now: NOW,
      expiresAt: "2027-01-20T00:00:00.000Z",
    });
    if (c.kind !== "claimed") throw new Error("not claimed");
    for (let i = 0; i < 5; i += 1)
      await store.recordDelivery(TENANT, write(c.slotId, `person:${i}`));
    const recipient = "00000000-0000-4000-8000-0000000000c3";
    const first = await store.deliveriesOf(TENANT, "r1", recipient, 2);
    const last = first.at(-1)!;
    const second = await store.deliveriesOf(TENANT, "r1", recipient, 2, {
      createdAt: last.createdAt,
      id: last.id,
    });
    const third = await store.deliveriesOf(TENANT, "r1", recipient, 2, {
      createdAt: second.at(-1)!.createdAt,
      id: second.at(-1)!.id,
    });
    const all = [...first, ...second, ...third].map((d) => d.id);
    expect(all).toHaveLength(5);
    expect(new Set(all).size).toBe(5);
  });

  it("reads back only a cursor it issued", () => {
    const cur = {
      createdAt: "2026-12-21T02:10:00.123Z",
      id: "00000000-0000-4000-8000-000000000001",
    };
    expect(decodeDeclaredDeliveryCursor(encodeDeclaredDeliveryCursor(cur))).toEqual(cur);
    for (const bad of [
      "",
      "not base64!",
      Buffer.from("[1,2]").toString("base64url"),
      Buffer.from('["2026-12-21T02:10:00Z","00000000-0000-4000-8000-000000000001"]').toString(
        "base64url",
      ),
      Buffer.from('["2026-12-21T02:10:00.123Z","x"]').toString("base64url"),
    ])
      expect(decodeDeclaredDeliveryCursor(bad)).toBeNull();
  });
});
