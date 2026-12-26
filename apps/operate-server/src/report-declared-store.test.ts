import type { PgConnection } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import {
  DECLARED_SLOT_ABANDONED_AFTER_MS,
  declaredDeliveryExpiry,
  declaredDeliveryId,
  declaredSlotExpiry,
  InMemoryDeclaredReportStore,
  PostgresDeclaredReportStore,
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
    if (sql.startsWith("SELECT DISTINCT d.destination FROM meta.declared_report_deliveries"))
      return { rows: [], rowCount: 0 };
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
    await store.expiredObjectKeys(TENANT, NOW, 10);
    await store.sweep(TENANT, NOW, null);
    await store.sweep(TENANT, NOW, ["k"]);
    expect(
      statements
        .filter((s) => !s.startsWith("SELECT set_config"))
        .every((s) => s.includes("tenant_id")),
    ).toBe(true);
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
        resultJson: null,
        expiresAt,
      });
    };
    await stored("2026-12-01T00:00:00.000Z", "p/shared.csv", "2027-01-01T00:00:00.000Z");
    await stored("2026-12-08T00:00:00.000Z", "p/shared.csv", "2027-01-08T00:00:00.000Z");
    await stored("2026-12-02T00:00:00.000Z", "p/own.csv", "2027-01-01T00:00:00.000Z");
    const t = "2027-01-03T00:00:00.000Z";
    // `shared` is still named by the second slot's live row; `own` is not.
    expect(await store.expiredObjectKeys(TENANT, t, 10)).toEqual(["p/own.csv"]);
    expect(await store.expiredObjectKeys(OTHER, t, 10)).toEqual([]);
    // Nothing released: every expired storage row is kept, and so is its slot.
    await store.sweep(TENANT, t, []);
    expect(store.deliveries).toHaveLength(3);
    expect(store.slots).toHaveLength(3);
    await store.sweep(TENANT, t, ["p/own.csv"]);
    expect(store.deliveries.map((d) => d.destination)).toEqual(["p/shared.csv", "p/shared.csv"]);
    expect(store.slots).toHaveLength(2);
    // Released as a whole (no storage): everything expired goes.
    await store.sweep(TENANT, "2027-01-09T00:00:00.000Z", null);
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
