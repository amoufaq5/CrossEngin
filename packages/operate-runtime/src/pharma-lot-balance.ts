import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";

import { movementDelta, QTY_SCALE, renderUnits, toUnits } from "./inventory.js";
import {
  derivedLotBalance,
  PHARMA_ENTITY,
  PharmaFacts,
  pharmaDistributionWired,
  type LotBalance,
} from "./pharma-distribution.js";
import { PostingRefused } from "./posting-period.js";
import { isTransactional, type EntityRecord, type EntityStore, type ListFilter } from "./store.js";
import { attributedToTrigger, type WriteEffect, type WriteEffectInput } from "./write-effects.js";
import type { WriteGuard } from "./write-guards.js";

/**
 * A pharmaceutical batch's stock per warehouse, **stored** (ADR-0542).
 *
 * ADR-0533 derived a batch's balance on every read from three sources — the lot-naming movements
 * written directly, the receipt lots of posted receipts, the shipment lots of shipped shipments —
 * because core's goods-receipt and shipment postings move stock with no lot. That made the balance
 * correct and two things hard: every FEFO decision re-derived every earlier batch, and two concurrent
 * picks of the last units each read the same free quantity and both passed, because a derivation has
 * nothing to lock.
 *
 * For an item with a `PharmaProduct` every path that moves stock is now covered by a batch: a receipt
 * and a shipment are refused until `ReceiptLot` / `ShipmentLot` cover them, a movement must name its
 * batch, and a stock level set by hand is refused ({@link pharmaStockLevelGuard}). So the balance can
 * be kept in the transaction of the write that moves it. Five events move it, and each is an effect
 * here: a lot-naming movement, a receipt entering `posted`, a posted receipt `cancelled`, a shipment
 * leaving an open state for `shipped` or `cancelled`, and a picked batch added, changed or removed.
 *
 * **The lock is the batch row.** Every change takes `PharmaLot` `FOR NO KEY UPDATE` first, in batch-id
 * order, then reads the balance row in a fresh statement — so under READ COMMITTED the second of two
 * concurrent writers reads what the first committed and is refused if the units are gone. The check
 * is made **here, under the lock**, and is the authority; the guards' earlier check is the friendly
 * one that names FEFO and shelf life before anything is written.
 *
 * **A missing row is not zero.** A batch moved before this existed has no row, so the first change of
 * a (batch, warehouse) creates it from the derived balance — computed after the write, so it already
 * includes the change — and every later change adds to it. The derived balance stays as the
 * reconciliation the stored one is checked against ({@link reconcilePharmaLotBalances}).
 */

export const PHARMA_LOT_BALANCE_ENTITY = "PharmaLotBalance";

const BALANCE_FIELDS = [
  "pharma_lot_id",
  "warehouse_id",
  "pharma_product_id",
  "item_id",
  "lot_number",
  "expires_on",
  "quantity_on_hand",
  "quantity_allocated",
] as const;

/** Whether the stored balance is kept: the pack's rules are wired and the manifest declares the row. */
export function pharmaLotBalanceWired(manifest: Manifest): boolean {
  if (!pharmaDistributionWired(manifest)) return false;
  const entity = (manifest.entities ?? []).find((e) => e.name === PHARMA_LOT_BALANCE_ENTITY);
  if (entity === undefined) return false;
  const names = new Set(resolvedFields(entity, manifest.traits ?? []).map((f) => f.name));
  return BALANCE_FIELDS.every((f) => names.has(f));
}

export interface PharmaLotBalanceConfig {
  readonly clock?: { now(): Date };
}

function text(r: EntityRecord | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function day(v: unknown): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  if (typeof v !== "string" || v.length < 10) return null;
  return v.slice(0, 10);
}

function units(v: unknown): bigint {
  return toUnits(v, QTY_SCALE) ?? 0n;
}

const eq = (field: string, value: string): ListFilter => ({ field, op: "eq", value });

async function listAll(
  store: EntityStore,
  tenantId: string,
  entity: string,
  filters: readonly ListFilter[],
): Promise<EntityRecord[]> {
  const out: EntityRecord[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 200; pages++) {
    const page = await store.listPage(tenantId, entity, { limit: 200, cursor, sort: [], filters });
    out.push(...page.records);
    if (page.nextCursor === null || page.nextCursor === cursor) return out;
    cursor = page.nextCursor;
  }
  throw new Error(
    `pharma: more than 40,000 ${entity} rows answer one key; refusing to decide from a prefix`,
  );
}

/** The stored row for one (batch, warehouse), or null when none has been written yet. */
export async function storedLotBalanceRow(
  store: EntityStore,
  tenantId: string,
  lotId: string,
  warehouseId: string,
): Promise<EntityRecord | null> {
  const rows = await listAll(store, tenantId, PHARMA_LOT_BALANCE_ENTITY, [
    eq("pharma_lot_id", lotId),
    eq("warehouse_id", warehouseId),
  ]);
  if (rows.length > 1) {
    // The unique index (pharma_lot_id, warehouse_id) and the batch lock make this unreachable; two rows
    // are refused rather than summed, because which one is right is not a question a sum answers.
    throw new PostingRefused(
      409,
      "pharma_lot_insufficient",
      "this batch has two stored balances in one warehouse; reconcile it before moving it",
    );
  }
  return rows[0] ?? null;
}

/** What one write does to one (batch, warehouse), and which floor a decrease is held to. */
interface BalanceChange {
  readonly lotId: string;
  readonly warehouseId: string;
  readonly onHand: bigint;
  readonly allocated: bigint;
  /** `free`: on hand less allocated stays ≥ 0; `on_hand`: on hand alone stays ≥ 0; `none`: no floor. */
  readonly floor: "free" | "on_hand" | "none";
}

const OPEN_SHIPMENT_STATES = new Set(["pending", "picked", "packed"]);
/** Movement types that take from on-hand stock whatever is promised (a destruction, a return out). */
const ON_HAND_FLOOR_TYPES = new Set(["destruction", "return"]);

function entersState(input: WriteEffectInput, field: string, state: string): boolean {
  return (
    input.operation !== "delete" && input.before?.[field] !== state && input.after[field] === state
  );
}

/** The changes one write makes, read from the write and the records it names. */
async function changesFor(input: WriteEffectInput): Promise<BalanceChange[]> {
  const facts = new PharmaFacts(input.store, input.tenantId);
  if (input.entity === "StockMovement" && input.operation === "create") {
    const m = input.after;
    const lotNumber = text(m, "lot_number");
    const warehouseId = text(m, "warehouse_id");
    const delta = movementDelta(m);
    if (lotNumber === null || warehouseId === null || delta === null || delta === 0n) return [];
    const product = await facts.productForItem(text(m, "item_id"));
    if (product === null) return [];
    const lot = await facts.lotByNumber(String(product["id"]), lotNumber);
    if (lot === null) return [];
    const type = text(m, "movement_type") ?? "";
    return [
      {
        lotId: String(lot["id"]),
        warehouseId,
        onHand: delta,
        allocated: 0n,
        floor: delta >= 0n ? "none" : ON_HAND_FLOOR_TYPES.has(type) ? "on_hand" : "free",
      },
    ];
  }
  if (input.entity === "GoodsReceipt" && input.id !== null && input.operation !== "delete") {
    const posting = entersState(input, "status", "posted");
    const cancelling =
      input.before?.["status"] === "posted" && input.after["status"] === "cancelled";
    if (!posting && !cancelling) return [];
    const warehouseId = text(input.after, "warehouse_id");
    if (warehouseId === null) return [];
    const lots = await listAll(input.store, input.tenantId, PHARMA_ENTITY.receiptLot, [
      eq("goods_receipt_id", input.id),
    ]);
    return lots.flatMap((r) => {
      const lotId = text(r, "pharma_lot_id");
      if (lotId === null) return [];
      const q = units(r["quantity"]);
      return [
        {
          lotId,
          warehouseId,
          onHand: posting ? q : -q,
          allocated: 0n,
          floor: posting ? "none" : "free",
        },
      ];
    });
  }
  if (
    input.entity === "Shipment" &&
    input.id !== null &&
    input.operation !== "delete" &&
    input.operation !== "create"
  ) {
    const from = text(input.before, "state") ?? "pending";
    const to = text(input.after, "state") ?? "pending";
    if (!OPEN_SHIPMENT_STATES.has(from) || (to !== "shipped" && to !== "cancelled")) return [];
    const warehouseId = text(input.before, "warehouse_id") ?? text(input.after, "warehouse_id");
    if (warehouseId === null) return [];
    const picks = await listAll(input.store, input.tenantId, PHARMA_ENTITY.shipmentLot, [
      eq("shipment_id", input.id),
    ]);
    return picks.flatMap((p) => {
      const lotId = text(p, "pharma_lot_id");
      if (lotId === null) return [];
      const q = units(p["quantity"]);
      return [
        to === "shipped"
          ? { lotId, warehouseId, onHand: -q, allocated: -q, floor: "on_hand" }
          : { lotId, warehouseId, onHand: 0n, allocated: -q, floor: "none" },
      ];
    });
  }
  if (input.entity === PHARMA_ENTITY.shipmentLot) {
    const out: BalanceChange[] = [];
    const contribution = async (rec: EntityRecord | null, sign: 1n | -1n): Promise<void> => {
      if (rec === null) return;
      const lotId = text(rec, "pharma_lot_id");
      const shipment = await facts.get("Shipment", text(rec, "shipment_id"));
      const warehouseId = text(shipment, "warehouse_id");
      if (
        lotId === null ||
        warehouseId === null ||
        !OPEN_SHIPMENT_STATES.has(text(shipment, "state") ?? "pending")
      )
        return;
      const q = units(rec["quantity"]);
      out.push({
        lotId,
        warehouseId,
        onHand: 0n,
        allocated: sign * q,
        floor: sign > 0n ? "free" : "none",
      });
    };
    if (input.operation !== "create") await contribution(input.before, -1n);
    if (input.operation !== "delete") await contribution(input.after, 1n);
    return out;
  }
  return [];
}

/** The strictest floor among the changes that reduce what is available, or `none`. */
function floorOf(changes: readonly BalanceChange[]): BalanceChange["floor"] {
  let floor: BalanceChange["floor"] = "none";
  for (const c of changes) {
    if (c.floor === "free") return "free";
    if (c.floor === "on_hand") floor = "on_hand";
  }
  return floor;
}

/** created/updated stamps for a row this effect writes, attributed to whoever triggered the write. */
function stampsFor(
  input: WriteEffectInput,
  config: PharmaLotBalanceConfig,
): { readonly created: EntityRecord; readonly updated: EntityRecord } {
  const now = (config.clock?.now() ?? new Date()).toISOString();
  const actor = attributedToTrigger(input.after);
  const updated: EntityRecord = {
    updated_at: now,
    ...("updated_by" in actor ? { updated_by: actor["updated_by"] } : {}),
  };
  return { created: { created_at: now, ...actor, ...updated }, updated };
}

function refusal(lot: EntityRecord, availableBefore: bigint, requested: bigint): PostingRefused {
  const available = renderUnits(availableBefore < 0n ? 0n : availableBefore, QTY_SCALE);
  return new PostingRefused(
    409,
    "pharma_lot_insufficient",
    `batch ${text(lot, "lot_number") ?? "?"} has ${available} free in this warehouse and this write takes ${renderUnits(requested, QTY_SCALE)}; nothing was written`,
    { lotNumber: text(lot, "lot_number"), available, requested: renderUnits(requested, QTY_SCALE) },
  );
}

/**
 * Applies the changes under each batch's lock, creating a missing row from the derived balance, and
 * refuses — throwing {@link PostingRefused}, which takes the whole write back — a decrease that would
 * leave a batch below its floor.
 */
async function applyChanges(
  input: WriteEffectInput,
  changes: readonly BalanceChange[],
  config: PharmaLotBalanceConfig,
): Promise<void> {
  const byKey = new Map<string, BalanceChange[]>();
  for (const c of changes) {
    const key = `${c.lotId}\u0000${c.warehouseId}`;
    byKey.set(key, [...(byKey.get(key) ?? []), c]);
  }
  const lotIds = [...new Set(changes.map((c) => c.lotId))].sort();
  for (const lotId of lotIds) {
    // The lock first, then every read: a fresh read after the lock sees what a concurrent writer
    // committed before releasing it.
    const lot = await input.store.getLocked(input.tenantId, PHARMA_ENTITY.lot, lotId, "exclusive");
    if (lot === null) continue;
    const keys = [...byKey.keys()].filter((k) => k.startsWith(`${lotId}\u0000`)).sort();
    for (const key of keys) {
      const group = byKey.get(key) ?? [];
      const warehouseId = group[0]!.warehouseId;
      const onHandDelta = group.reduce((s, c) => s + c.onHand, 0n);
      const allocatedDelta = group.reduce((s, c) => s + c.allocated, 0n);
      if (onHandDelta === 0n && allocatedDelta === 0n) continue;
      const row = await storedLotBalanceRow(input.store, input.tenantId, lotId, warehouseId);
      const result: LotBalance =
        row === null
          ? // Derived after the write, so it already includes this change: written as it is, not added to.
            await derivedLotBalance(new PharmaFacts(input.store, input.tenantId), lot, warehouseId)
          : {
              onHand: units(row["quantity_on_hand"]) + onHandDelta,
              allocated: units(row["quantity_allocated"]) + allocatedDelta,
            };
      // Checked before anything is written, so a refusal leaves the row as it was even on a store whose
      // transaction does not take a write back. Only a change that reduces what is available is held to
      // a floor: receiving stock onto a batch whose balance is already wrong must not be refused for it.
      if (onHandDelta < 0n || allocatedDelta > 0n) {
        const floor = floorOf(group);
        const requested = allocatedDelta > 0n ? allocatedDelta : -onHandDelta;
        if (floor === "free" && (result.onHand < 0n || result.onHand - result.allocated < 0n)) {
          throw refusal(lot, result.onHand - result.allocated + requested, requested);
        }
        if (floor === "on_hand" && result.onHand < 0n)
          throw refusal(lot, result.onHand + requested, requested);
      }
      const stamps = stampsFor(input, config);
      if (row === null) {
        await input.store.create(input.tenantId, PHARMA_LOT_BALANCE_ENTITY, {
          pharma_lot_id: lotId,
          warehouse_id: warehouseId,
          pharma_product_id: text(lot, "pharma_product_id"),
          item_id: text(lot, "item_id"),
          lot_number: text(lot, "lot_number"),
          expires_on: day(lot["expires_on"]),
          quantity_on_hand: renderUnits(result.onHand, QTY_SCALE),
          quantity_allocated: renderUnits(result.allocated, QTY_SCALE),
          ...stamps.created,
        });
      } else {
        await input.store.update(input.tenantId, PHARMA_LOT_BALANCE_ENTITY, String(row["id"]), {
          quantity_on_hand: renderUnits(result.onHand, QTY_SCALE),
          quantity_allocated: renderUnits(result.allocated, QTY_SCALE),
          ...stamps.updated,
        });
      }
    }
  }
}

/** Keeps every (batch, warehouse) balance in the transaction of the write that moves it. */
export function pharmaLotBalanceEffect(config: PharmaLotBalanceConfig = {}): WriteEffect {
  return async (input) => {
    const changes = await changesFor(input);
    if (changes.length > 0) await applyChanges(input, changes, config);
  };
}

/**
 * A stock level set by hand for a pharmaceutical item is refused: it writes an adjustment movement with
 * no batch, so the item's level and its batches would stop adding up — the one path that moved a
 * pharmaceutical item's stock with no batch after ADR-0533. A correction is an `adjustment` movement
 * naming the batch, which moves the level and the batch together.
 */
export function pharmaStockLevelGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== "StockLevel") return null;
    const beforeQty = input.operation === "create" ? 0n : units(input.before?.["quantity_on_hand"]);
    const afterQty = input.operation === "delete" ? 0n : units(input.after["quantity_on_hand"]);
    if (beforeQty === afterQty) return null;
    const source = input.operation === "delete" ? (input.before ?? {}) : input.after;
    const product = await new PharmaFacts(input.store, input.tenantId).productForItem(
      text(source, "item_id"),
    );
    if (product === null) return null;
    return {
      status: 422,
      error: "pharma_lot_required",
      detail:
        "a pharmaceutical product's stock level is not set by hand: it would move stock with no batch. Record an adjustment movement naming the batch (lot_number) instead, which moves the level and the batch together",
    };
  };
}

// ---- reconciliation -------------------------------------------------------------------------------

export interface LotBalanceDisagreement {
  readonly lotId: string;
  readonly lotNumber: string | null;
  readonly warehouseId: string;
  readonly stored: { readonly onHand: string; readonly allocated: string } | null;
  readonly derived: { readonly onHand: string; readonly allocated: string };
}

export interface LotBalanceReconciliation {
  readonly lotsChecked: number;
  readonly pairsChecked: number;
  readonly agree: number;
  /** A stored row that differs from the derived balance. */
  readonly disagree: readonly LotBalanceDisagreement[];
  /**
   * A (batch, warehouse) with derived stock and no stored row: moved before the row existed and not
   * moved since. Not a disagreement — the next change creates the row from the derived balance — but
   * listed, because a reader of stored rows alone would read it as empty.
   */
  readonly unmaterialised: readonly LotBalanceDisagreement[];
}

/** Every warehouse a batch has had stock or picks in, read from the three sources and the rows. */
async function warehousesOf(
  store: EntityStore,
  tenantId: string,
  lot: EntityRecord,
  facts: PharmaFacts,
): Promise<Set<string>> {
  const out = new Set<string>();
  const lotId = String(lot["id"]);
  for (const row of await listAll(store, tenantId, PHARMA_LOT_BALANCE_ENTITY, [
    eq("pharma_lot_id", lotId),
  ])) {
    const w = text(row, "warehouse_id");
    if (w !== null) out.add(w);
  }
  const itemId = text(lot, "item_id");
  const lotNumber = text(lot, "lot_number");
  if (itemId !== null && lotNumber !== null) {
    for (const m of await listAll(store, tenantId, "StockMovement", [
      eq("item_id", itemId),
      eq("lot_number", lotNumber),
    ])) {
      const w = text(m, "warehouse_id");
      if (w !== null) out.add(w);
    }
  }
  for (const r of await listAll(store, tenantId, PHARMA_ENTITY.receiptLot, [
    eq("pharma_lot_id", lotId),
  ])) {
    const w = text(await facts.get("GoodsReceipt", text(r, "goods_receipt_id")), "warehouse_id");
    if (w !== null) out.add(w);
  }
  for (const s of await listAll(store, tenantId, PHARMA_ENTITY.shipmentLot, [
    eq("pharma_lot_id", lotId),
  ])) {
    const w = text(await facts.get("Shipment", text(s, "shipment_id")), "warehouse_id");
    if (w !== null) out.add(w);
  }
  return out;
}

const render = (b: LotBalance): { onHand: string; allocated: string } => ({
  onHand: renderUnits(b.onHand, QTY_SCALE),
  allocated: renderUnits(b.allocated, QTY_SCALE),
});

/**
 * Compares every stored balance with the balance derived from the movements and the companion rows —
 * the check that the five effects above cover every event that moves a batch. Reads only. One batch
 * when `lotId` is given, the named batches when `lotIds` is (the scheduled job's bounded window,
 * ADR-0549; an id naming no batch is skipped), else every batch of the tenant.
 */
export async function reconcilePharmaLotBalances(
  store: EntityStore,
  tenantId: string,
  options: { readonly lotId?: string; readonly lotIds?: readonly string[] } = {},
): Promise<LotBalanceReconciliation> {
  const facts = new PharmaFacts(store, tenantId);
  const named = options.lotIds ?? (options.lotId !== undefined ? [options.lotId] : undefined);
  const lots =
    named !== undefined
      ? (await Promise.all(named.map((id) => store.get(tenantId, PHARMA_ENTITY.lot, id)))).filter(
          (l): l is EntityRecord => l !== null,
        )
      : await listAll(store, tenantId, PHARMA_ENTITY.lot, []);
  let pairs = 0;
  let agree = 0;
  const disagree: LotBalanceDisagreement[] = [];
  const unmaterialised: LotBalanceDisagreement[] = [];
  for (const lot of lots) {
    const lotId = String(lot["id"]);
    for (const warehouseId of [...(await warehousesOf(store, tenantId, lot, facts))].sort()) {
      pairs += 1;
      const derived = await derivedLotBalance(facts, lot, warehouseId);
      const row = await storedLotBalanceRow(store, tenantId, lotId, warehouseId);
      const entry = {
        lotId,
        lotNumber: text(lot, "lot_number"),
        warehouseId,
        derived: render(derived),
      };
      if (row === null) {
        if (derived.onHand !== 0n || derived.allocated !== 0n)
          unmaterialised.push({ ...entry, stored: null });
        else agree += 1;
        continue;
      }
      const stored = {
        onHand: units(row["quantity_on_hand"]),
        allocated: units(row["quantity_allocated"]),
      };
      if (stored.onHand === derived.onHand && stored.allocated === derived.allocated) agree += 1;
      else disagree.push({ ...entry, stored: render(stored) });
    }
  }
  return { lotsChecked: lots.length, pairsChecked: pairs, agree, disagree, unmaterialised };
}

/**
 * Rewrites one batch's stored balances from the derived ones, under the batch's lock, in one
 * transaction. The remedy {@link reconcilePharmaLotBalances} names: what it changed is returned, so a
 * repair is never silent.
 */
export async function rebuildPharmaLotBalances(
  store: EntityStore,
  tenantId: string,
  lotId: string,
  actor: { readonly updatedBy: string | null; readonly clock?: { now(): Date } },
): Promise<{ readonly found: boolean; readonly rewritten: readonly LotBalanceDisagreement[] }> {
  const run = async (tx: EntityStore) => {
    const lot = await tx.getLocked(tenantId, PHARMA_ENTITY.lot, lotId, "exclusive");
    if (lot === null) return { found: false, rewritten: [] };
    const facts = new PharmaFacts(tx, tenantId);
    const now = (actor.clock?.now() ?? new Date()).toISOString();
    const rewritten: LotBalanceDisagreement[] = [];
    for (const warehouseId of [...(await warehousesOf(tx, tenantId, lot, facts))].sort()) {
      const derived = await derivedLotBalance(facts, lot, warehouseId);
      const row = await storedLotBalanceRow(tx, tenantId, lotId, warehouseId);
      const by = actor.updatedBy !== null ? { updated_by: actor.updatedBy } : {};
      if (row === null) {
        if (derived.onHand === 0n && derived.allocated === 0n) continue;
        await tx.create(tenantId, PHARMA_LOT_BALANCE_ENTITY, {
          pharma_lot_id: lotId,
          warehouse_id: warehouseId,
          pharma_product_id: text(lot, "pharma_product_id"),
          item_id: text(lot, "item_id"),
          lot_number: text(lot, "lot_number"),
          expires_on: day(lot["expires_on"]),
          quantity_on_hand: renderUnits(derived.onHand, QTY_SCALE),
          quantity_allocated: renderUnits(derived.allocated, QTY_SCALE),
          created_at: now,
          updated_at: now,
          ...(actor.updatedBy !== null ? { created_by: actor.updatedBy } : {}),
          ...by,
        });
        rewritten.push({
          lotId,
          lotNumber: text(lot, "lot_number"),
          warehouseId,
          stored: null,
          derived: render(derived),
        });
        continue;
      }
      const stored = {
        onHand: units(row["quantity_on_hand"]),
        allocated: units(row["quantity_allocated"]),
      };
      if (stored.onHand === derived.onHand && stored.allocated === derived.allocated) continue;
      await tx.update(tenantId, PHARMA_LOT_BALANCE_ENTITY, String(row["id"]), {
        quantity_on_hand: renderUnits(derived.onHand, QTY_SCALE),
        quantity_allocated: renderUnits(derived.allocated, QTY_SCALE),
        updated_at: now,
        ...by,
      });
      rewritten.push({
        lotId,
        lotNumber: text(lot, "lot_number"),
        warehouseId,
        stored: render(stored),
        derived: render(derived),
      });
    }
    return { found: true, rewritten };
  };
  return isTransactional(store) ? store.withTransaction(tenantId, run) : run(store);
}
