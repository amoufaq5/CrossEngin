import type { PgConnection } from "@crossengin/kernel-pg";
import { RelocationRefused } from "@crossengin/operate-runtime-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import { buildIndustryPackService, type IndustryPackChangeEvent } from "./industry-pack-service.js";
import type { IndustryPackStorage, Residence } from "./industry-pack-storage.js";
import type { IndustryPackWrite } from "./industry-pack-store.js";
import { buildIndustryPackCatalog, type IndustryPackAssignment, type IndustryPackCatalog } from "./industry-packs.js";
import { BUILTIN_PACK_NAMES, builtinPackAncestry, builtinPackSlug, loadBuiltinPack } from "./manifest-source.js";

const TENANT = "22222222-2222-4222-8222-222222222222";
let catalogPromise: Promise<IndustryPackCatalog> | null = null;

function coreCatalog(): Promise<IndustryPackCatalog> {
  catalogPromise ??= (async () =>
    buildIndustryPackCatalog({
      deploymentManifest: await loadBuiltinPack("erp-core"),
      aliases: BUILTIN_PACK_NAMES,
      slugOf: builtinPackSlug,
      ancestryOf: builtinPackAncestry,
      load: loadBuiltinPack,
    }))();
  return catalogPromise;
}

interface Harness {
  readonly rows: Map<string, IndustryPackAssignment>;
  readonly events: IndustryPackChangeEvent[];
  readonly relocations: { from: Residence; to: Residence }[];
  readonly changed: string[];
  readonly statements: string[];
}

function fakeConn(h: Harness): PgConnection {
  const conn: PgConnection = {
    async query(sql, params = []) {
      assertBindArity(sql, params);
      h.statements.push(sql);
      return { rows: [], rowCount: 0 } as never;
    },
    async transaction(fn) {
      return fn(conn);
    },
    async withAdvisoryLock(_k, fn) {
      return fn();
    },
    async close() {},
  };
  return conn;
}

async function harness(opts: {
  current?: IndustryPackAssignment | null;
  held?: Record<string, number>;
  design?: Record<string, unknown> | null;
  tenantStatus?: string | null;
  recordFails?: boolean;
  relocateRefuses?: boolean;
  raceOnLock?: boolean;
} = {}) {
  const h: Harness = { rows: new Map(), events: [], relocations: [], changed: [], statements: [] };
  if (opts.current != null) h.rows.set(TENANT, opts.current);
  let revision = opts.current?.revision ?? 0;
  const write = (w: IndustryPackWrite): IndustryPackAssignment => {
    revision += 1;
    const row: IndustryPackAssignment = {
      tenantId: w.tenantId,
      pack: w.pack,
      status: w.status,
      source: w.source,
      changedBy: w.changedBy,
      reason: w.reason,
      assignedAt: "2026-12-16T00:00:00.000Z",
      updatedAt: "2026-12-16T00:00:00.000Z",
      revision,
    };
    h.rows.set(w.tenantId, row);
    return row;
  };
  const storage: IndustryPackStorage = {
    kind: "column",
    async heldRecords(_t, _r, entities) {
      return new Map(entities.map((e) => [e, opts.held?.[e] ?? 0] as const));
    },
    async prepare() {},
    async relocateWithin(_tx, _t, from, to) {
      if (opts.relocateRefuses === true) throw new RelocationRefused("shape_differs_and_holds_rows", [{ table: "sales_order", rows: 2 }]);
      h.relocations.push({ from, to });
      return { moved: [{ table: "ledger_account", rows: 21 }], movedRows: 21 };
    },
    async sweep() {
      return null;
    },
  };
  const service = buildIndustryPackService({
    catalog: await coreCatalog(),
    store: {
      get: async (t) => h.rows.get(t) ?? null,
      getWithin: async (_tx, t) => {
        const row = h.rows.get(t) ?? null;
        return opts.raceOnLock === true && row === null ? write({ tenantId: t, pack: "erp-retail", status: "active", source: "billing", changedBy: null, reason: "x" }) : row;
      },
      writeWithin: async (_tx, w) => write(w),
    },
    conn: fakeConn(h),
    storage,
    tenantStatus: async () => (opts.tenantStatus === undefined ? "active" : opts.tenantStatus),
    activeDesign: async () => opts.design ?? null,
    record: async (event) => {
      if (opts.recordFails === true) throw new Error("emitter down");
      h.events.push(event);
    },
    onChanged: (t) => h.changed.push(t),
  });
  return { h, service };
}

const OPERATOR = { source: "operator" as const, personId: "op-1", reason: "sold the retail add-on" };
const BILLING = { source: "billing" as const, personId: null, reason: "stripe line si_1" };

function row(over: Partial<IndustryPackAssignment> = {}): IndustryPackAssignment {
  return {
    tenantId: TENANT,
    pack: "erp-retail",
    status: "active",
    source: "billing",
    changedBy: null,
    reason: "x",
    assignedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    revision: 1,
    ...over,
  };
}

describe("IndustryPackService.assign", () => {
  it("records, moves the company's rows to its own residence, writes and invalidates — in that order", async () => {
    const { h, service } = await harness();
    const result = await service.assign(TENANT, "erp-retail", OPERATOR);
    expect(result).toMatchObject({ kind: "changed", outcome: "assigned", relocated: { movedRows: 21 } });
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ outcome: "assigned", pack: "erp-retail", fromStatus: null, toStatus: "active" });
    expect(h.relocations[0]?.from).toEqual({ kind: "shared" });
    expect(h.relocations[0]?.to.kind).toBe("own");
    expect(h.rows.get(TENANT)).toMatchObject({ status: "active", source: "operator", changedBy: "op-1" });
    expect(h.changed).toEqual([TENANT]);
    // The write's transaction carries the tenant's context before anything else.
    expect(h.statements[0]).toContain("set_config");
  });

  it("refuses an unrecordable change and writes nothing", async () => {
    const { h, service } = await harness({ recordFails: true });
    expect(await service.assign(TENANT, "erp-retail", BILLING)).toMatchObject({ error: "audit_unavailable" });
    expect(h.rows.size).toBe(0);
    expect(h.changed).toEqual([]);
  });

  it("refuses when the company holds records of an entity the pack redefines", async () => {
    const { h, service } = await harness({ held: { SalesOrder: 4 } });
    expect(await service.assign(TENANT, "erp-retail", OPERATOR)).toMatchObject({
      error: "industry_pack_replaces_held_records",
      held: { SalesOrder: 4 },
    });
    expect(h.events).toEqual([]);
  });

  it("names rows that cannot move, and writes nothing", async () => {
    const { h, service } = await harness({ relocateRefuses: true });
    expect(await service.assign(TENANT, "erp-healthcare", OPERATOR)).toMatchObject({
      error: "industry_pack_records_not_relocatable",
      held: { sales_order: 2 },
    });
    expect(h.rows.size).toBe(0);
  });

  it("answers a concurrent writer with concurrent_change rather than overwriting it", async () => {
    const { service } = await harness({ raceOnLock: true });
    expect(await service.assign(TENANT, "erp-healthcare", OPERATOR)).toMatchObject({ error: "concurrent_change" });
  });

  it("leaves an active assignment unchanged and reactivates a lapsed one without moving rows", async () => {
    const same = await harness({ current: row() });
    expect(await same.service.assign(TENANT, "erp-retail", BILLING)).toMatchObject({ kind: "unchanged", outcome: "already_assigned" });
    const lapsed = await harness({ current: row({ status: "lapsed" }) });
    expect(await lapsed.service.assign(TENANT, "erp-retail", BILLING)).toMatchObject({ outcome: "reactivated", relocated: null });
    expect(lapsed.h.relocations).toEqual([]);
    expect(lapsed.h.rows.get(TENANT)).toMatchObject({ status: "active", source: "billing", changedBy: null });
  });
});

describe("IndustryPackService.assign by billing over an operator's assignment (ADR-0527)", () => {
  it("adopts the operator's pack when billing names the same one: recorded, source billing, nothing moved", async () => {
    const { h, service } = await harness({ current: row({ source: "operator", changedBy: "op-1" }) });
    const result = await service.assign(TENANT, "erp-retail", BILLING);
    expect(result).toMatchObject({ kind: "changed", outcome: "adopted", relocated: null });
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({ outcome: "adopted", fromStatus: "active", toStatus: "active" });
    expect(h.rows.get(TENANT)).toMatchObject({ status: "active", source: "billing", changedBy: null });
    expect(h.relocations).toEqual([]);
    expect(h.changed).toEqual([TENANT]);
    // Adopted once: billing naming it again changes nothing.
    expect(await service.assign(TENANT, "erp-retail", BILLING)).toMatchObject({ kind: "unchanged", outcome: "already_assigned" });
  });

  it("does not let an operator re-asserting a billed pack take it from billing", async () => {
    const { h, service } = await harness({ current: row() });
    expect(await service.assign(TENANT, "erp-retail", OPERATOR)).toMatchObject({ kind: "unchanged", outcome: "already_assigned" });
    expect(h.rows.get(TENANT)?.source).toBe("billing");
    expect(h.events).toEqual([]);
  });
});

describe("IndustryPackService.remove", () => {
  it("detaches when the company holds nothing the pack contributed, moving its rows back", async () => {
    const { h, service } = await harness({ current: row() });
    const result = await service.remove(TENANT, BILLING);
    expect(result).toMatchObject({ kind: "changed", outcome: "detached" });
    expect(h.rows.get(TENANT)?.status).toBe("removed");
    expect(h.relocations[0]?.from.kind).toBe("own");
    expect(h.relocations[0]?.to).toEqual({ kind: "shared" });
  });

  it("retains the pack read-only while the company holds its records, and does not move anything", async () => {
    const { h, service } = await harness({ current: row(), held: { Product: 7 } });
    const result = await service.remove(TENANT, BILLING);
    expect(result).toMatchObject({ kind: "changed", outcome: "retained_read_only", held: { Product: 7 } });
    expect(h.rows.get(TENANT)?.status).toBe("lapsed");
    expect(h.relocations).toEqual([]);
    expect(await service.remove(TENANT, BILLING)).toMatchObject({ kind: "unchanged", outcome: "already_retained" });
  });

  it("answers not_assigned when there is nothing to remove", async () => {
    const { service } = await harness();
    expect(await service.remove(TENANT, BILLING)).toMatchObject({ kind: "unchanged", outcome: "not_assigned" });
  });
});
