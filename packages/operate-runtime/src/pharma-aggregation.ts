import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";

import { normaliseGtin, ssccCheckDigitValid } from "./gs1.js";
import { QTY_SCALE, renderUnits, toUnits } from "./inventory.js";
import { PHARMA_ENTITY } from "./pharma-distribution.js";
import {
  describeSupplyChainLocation,
  describeSupplyChainPacks,
  pharmaSerialisationWired,
  receiptCancelled,
  receiptNotReversible,
  SERIAL_ENTITY,
  type SupplyChainAggregation,
  type SupplyChainEvent,
} from "./pharma-serialisation.js";
import { PostingRefused } from "./posting-period.js";
import type { EntityRecord, EntityStore, ListFilter } from "./store.js";
import { attributedToTrigger, type WriteEffect, type WriteEffectInput } from "./write-effects.js";
import type { WriteGuard, WriteGuardBlock } from "./write-guards.js";
import type { EffectStamp } from "./write-surface.js";

/**
 * SSCC aggregation for serialised packs (ADR-0549), over `pack-erp-pharma`'s `LogisticUnit` and
 * `PackSerial.logistic_unit_id`.
 *
 * ADR-0543 follows a medicine pack by pack. A warehouse does not ship packs one by one: it packs them
 * into a **case** and stacks cases on a **pallet**, each labelled with an SSCC (GS1 AI 00), and the
 * scanner at the dock reads the pallet's label, not two hundred DataMatrix codes. This records that:
 *
 * | write | what it means |
 * |---|---|
 * | `PackSerial.logistic_unit_id` set / cleared | pack the pack into a case or pallet / unpack it |
 * | `LogisticUnit.parent_unit_id` set / cleared | stack a case on a pallet / take it off |
 * | `LogisticUnit.shipment_id` set | load a top-level unit onto a shipment: **every pack in it is picked** |
 * | `LogisticUnit.shipment_id` cleared | unload it while the shipment is open: its packs go back in stock |
 * | the shipment ships | the unit and every unit on it become `shipped`, and never change again |
 * | the shipment is cancelled | its units come off it and their packs go back in stock |
 * | the goods receipt a unit was received on is cancelled | the unit stays as it arrived, and never changes again (ADR-0562) |
 *
 * The rules, each a refusal by name: a pack is in **at most one** unit (one reference field, and a pack
 * already in an open unit is unpacked before it is packed elsewhere); only an in-stock pack in the
 * unit's own warehouse is packed; a case goes on a pallet and nothing else nests; a unit loaded on a
 * shipment, or shipped, does not change; a pack in a unit is not picked, returned or moved on its own —
 * it moves with its unit, or is unpacked first. Loading picks under the shipment's row lock, so two units
 * loaded at once cannot over-pick a batch's shipment lot.
 *
 * **Closing and receiving** (ADR-0555). A unit is *closed* once its contents are final: closing reports
 * its packing (`aggregate`), reopening reports its unpacking (`disaggregate`), and a closed unit's
 * contents and the pallet it is stacked on do not change; only a closed unit is loaded. A unit
 * *received* from a supplier names the goods receipt it arrived on: while that receipt is a draft, its
 * packs are scanned into it as they are recorded, it holds only that receipt's packs and cases, and it
 * is not closed by hand; posting the receipt closes it, so it is loaded intact or reopened and unpacked.
 *
 * What is reported ({@link pharmaAggregationEvents}, {@link withLogisticUnits}): a closed or reopened
 * unit is an event of its own, a posted receipt's `receive` carries the units it received, and a
 * dispatch carries only units loaded while still open (ADR-0549's, before closing existed) — so no
 * packing is reported twice. The serving layer writes these as EPCIS `AggregationEvent`s where the
 * authority's format has them.
 */

export const AGGREGATION_ENTITY = Object.freeze({ unit: "LogisticUnit" } as const);

export const PHARMA_AGGREGATION_REFUSAL_STATUS = Object.freeze({
  pharma_sscc_invalid: 422,
  pharma_logistic_unit_identity_fixed: 409,
  pharma_logistic_unit_shipped: 409,
  pharma_logistic_unit_loaded: 409,
  pharma_logistic_unit_not_empty: 409,
  pharma_logistic_unit_empty: 409,
  pharma_logistic_unit_nesting: 422,
  pharma_logistic_unit_warehouse_mismatch: 409,
  pharma_logistic_unit_contents_unavailable: 409,
  pharma_logistic_unit_exceeds_allocation: 409,
  pharma_pack_not_packable: 409,
  pharma_pack_aggregated: 409,
  // ADR-0555: closing a unit, and units received on a goods receipt.
  pharma_logistic_unit_open: 409,
  pharma_logistic_unit_closed: 409,
  pharma_logistic_unit_origin_invalid: 422,
  pharma_logistic_unit_receipt_locked: 409,
  pharma_logistic_unit_receipt_mismatch: 409,
  pharma_logistic_unit_inbound_pending: 409,
  // ADR-0562: a unit received on a goods receipt that was then cancelled.
  pharma_logistic_unit_receipt_cancelled: 409,
} as const);

export type PharmaAggregationRefusal = keyof typeof PHARMA_AGGREGATION_REFUSAL_STATUS;

function refuse(
  code: PharmaAggregationRefusal,
  detail: string,
  facts?: Readonly<Record<string, unknown>>,
): WriteGuardBlock {
  return facts === undefined
    ? { status: PHARMA_AGGREGATION_REFUSAL_STATUS[code], error: code, detail }
    : { status: PHARMA_AGGREGATION_REFUSAL_STATUS[code], error: code, detail, facts };
}

export const PHARMA_AGGREGATION_REQUIREMENTS = Object.freeze({
  LogisticUnit: [
    "sscc",
    "level",
    "gs1_company_prefix_length",
    "warehouse_id",
    "parent_unit_id",
    "shipment_id",
    "status",
    "last_event_ref",
    "origin",
    "goods_receipt_id",
    "closed",
  ],
  PackSerial: ["logistic_unit_id"],
} satisfies Record<string, readonly string[]>);

/** Whether this manifest carries serialisation with logistic units. */
export function pharmaAggregationWired(manifest: Manifest): boolean {
  if (!pharmaSerialisationWired(manifest)) return false;
  const fieldsOf = new Map<string, Set<string>>();
  for (const e of manifest.entities ?? [])
    fieldsOf.set(e.name, new Set(resolvedFields(e, manifest.traits ?? []).map((f) => f.name)));
  return Object.entries(PHARMA_AGGREGATION_REQUIREMENTS).every(([entity, fields]) => {
    const present = fieldsOf.get(entity);
    return present !== undefined && (fields as readonly string[]).every((f) => present.has(f));
  });
}

/** What a client may not write on a unit: the server moves it (ADR-0421's effect stamps). */
export const LOGISTIC_UNIT_STAMPED_FIELDS = ["status", "last_event_ref"] as const;

export function pharmaAggregationStamps(manifest: Manifest): readonly EffectStamp[] {
  return pharmaAggregationWired(manifest)
    ? LOGISTIC_UNIT_STAMPED_FIELDS.map((field) => ({ entity: AGGREGATION_ENTITY.unit, field }))
    : [];
}

export interface PharmaAggregationConfig {
  readonly clock?: { now(): Date };
}

// ---- small readers ------------------------------------------------------------------------------

function text(r: EntityRecord | null | undefined, field: string): string | null {
  const v = r?.[field];
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function units(v: unknown): bigint {
  return toUnits(v, QTY_SCALE) ?? 0n;
}

const ONE = 10n ** BigInt(QTY_SCALE);

/** A unit received from a supplier on a goods receipt (ADR-0555); absent is packed here (ADR-0549's units). */
function received(u: EntityRecord | null | undefined): boolean {
  return text(u, "origin") === "received";
}

/** Whether a unit's contents are final (ADR-0555). Absent is open: ADR-0549's units had no such field. */
export function logisticUnitClosed(u: EntityRecord | null | undefined): boolean {
  const v = u?.["closed"];
  return v === true || v === "true";
}

/**
 * The goods receipt a received unit is still arriving on: its id while the receipt is not posted, null
 * once it is (or for a unit packed here). Until then the unit belongs to that receipt alone.
 */
async function arrivingOn(
  store: EntityStore,
  tenantId: string,
  u: EntityRecord | null,
): Promise<string | null> {
  if (!received(u)) return null;
  const grId = text(u, "goods_receipt_id");
  if (grId === null) return null;
  const gr = await store.get(tenantId, "GoodsReceipt", grId);
  return gr !== null && text(gr, "status") === "draft" ? grId : null;
}

/** The goods receipt a pack is being received on, while the receipt is a draft. */
async function packArrivingOn(
  store: EntityStore,
  tenantId: string,
  pack: EntityRecord,
): Promise<string | null> {
  const rl = await (text(pack, "receipt_lot_id") === null
    ? null
    : store.get(tenantId, PHARMA_ENTITY.receiptLot, text(pack, "receipt_lot_id") ?? ""));
  const grId = text(rl, "goods_receipt_id");
  if (grId === null) return null;
  const gr = await store.get(tenantId, "GoodsReceipt", grId);
  return gr !== null && text(gr, "status") === "draft" ? grId : null;
}
const eq = (field: string, value: string): ListFilter => ({ field, op: "eq", value });

async function all(
  store: EntityStore,
  tenantId: string,
  entity: string,
  filters: readonly ListFilter[],
): Promise<EntityRecord[]> {
  const out: EntityRecord[] = [];
  let cursor: string | null = null;
  for (let pages = 0; pages < 500; pages++) {
    const page = await store.listPage(tenantId, entity, { limit: 200, cursor, sort: [], filters });
    out.push(...page.records);
    if (page.nextCursor === null || page.nextCursor === cursor) return out;
    cursor = page.nextCursor;
  }
  throw new Error(
    `pharma aggregation: more than 100,000 ${entity} rows answer one key; refusing to decide from a prefix`,
  );
}

const OPEN_SHIPMENT_STATES = new Set(["pending", "picked", "packed"]);

/** A GS1 SSCC: 18 digits, the last the mod-10 check digit of the others. */
export function ssccValid(sscc: string): boolean {
  return ssccCheckDigitValid(sscc);
}

/** A unit and every unit nested in it (a pallet's cases), the unit first. Depth is at most two. */
async function unitTree(
  store: EntityStore,
  tenantId: string,
  unit: EntityRecord,
): Promise<EntityRecord[]> {
  return [
    unit,
    ...(await all(store, tenantId, AGGREGATION_ENTITY.unit, [
      eq("parent_unit_id", String(unit["id"])),
    ])),
  ];
}

/** Every pack in a unit or in a unit nested in it. */
async function packsInTree(
  store: EntityStore,
  tenantId: string,
  tree: readonly EntityRecord[],
): Promise<EntityRecord[]> {
  const out: EntityRecord[] = [];
  for (const u of tree)
    out.push(
      ...(await all(store, tenantId, SERIAL_ENTITY.serial, [
        eq("logistic_unit_id", String(u["id"])),
      ])),
    );
  return out;
}

/** How many packs and cases a unit directly holds. */
async function contentsOf(store: EntityStore, tenantId: string, unitId: string): Promise<number> {
  return (
    (await all(store, tenantId, SERIAL_ENTITY.serial, [eq("logistic_unit_id", unitId)])).length +
    (await all(store, tenantId, AGGREGATION_ENTITY.unit, [eq("parent_unit_id", unitId)])).length
  );
}

/** Whether a received unit's goods receipt was cancelled (ADR-0562): the unit then never arrived. */
async function receiptCancelledFor(
  store: EntityStore,
  tenantId: string,
  u: EntityRecord,
): Promise<boolean> {
  if (!received(u)) return false;
  const grId = text(u, "goods_receipt_id");
  if (grId === null) return false;
  return text(await store.get(tenantId, "GoodsReceipt", grId), "status") === "cancelled";
}

/**
 * Why a unit (or the pallet it is on) is no longer open to change: shipped, loaded on a shipment, or
 * received on a goods receipt since cancelled — whose packs left stock with it, so reopening, unpacking
 * or repacking the unit would report packing of goods that never arrived (ADR-0562).
 */
async function lockedReason(
  store: EntityStore,
  tenantId: string,
  unit: EntityRecord,
): Promise<WriteGuardBlock | null> {
  const parentId = text(unit, "parent_unit_id");
  const parent =
    parentId === null ? null : await store.get(tenantId, AGGREGATION_ENTITY.unit, parentId);
  for (const u of [unit, parent]) {
    if (u === null) continue;
    if (await receiptCancelledFor(store, tenantId, u)) {
      return refuse(
        "pharma_logistic_unit_receipt_cancelled",
        `unit ${text(u, "sscc") ?? "?"} was received on a goods receipt that has been cancelled; it stays a record of what arrived and does not change`,
        { sscc: text(u, "sscc"), goodsReceiptId: text(u, "goods_receipt_id") },
      );
    }
    if (text(u, "status") === "shipped") {
      return refuse(
        "pharma_logistic_unit_shipped",
        `unit ${text(u, "sscc") ?? "?"} has shipped; what it carried is a record and does not change`,
        {
          sscc: text(u, "sscc"),
        },
      );
    }
    if (text(u, "shipment_id") !== null) {
      return refuse(
        "pharma_logistic_unit_loaded",
        `unit ${text(u, "sscc") ?? "?"} is loaded on a shipment; unload it from the shipment first (clear its shipment_id)`,
        { sscc: text(u, "sscc"), shipmentId: text(u, "shipment_id") },
      );
    }
  }
  return null;
}

type Placement =
  | { readonly ok: true; readonly lotOf: ReadonlyMap<string, string> }
  | { readonly ok: false; readonly lotId: string; readonly room: bigint; readonly needed: bigint };

/**
 * Which shipment lot each pack of a load goes onto: a lot of the pack's batch on that shipment with
 * room (its quantity less the packs already picked onto it). Not ok, naming the batch, when the
 * shipment's lots of a batch have no room for every pack of it.
 */
async function placements(
  store: EntityStore,
  tenantId: string,
  shipmentId: string,
  packs: readonly EntityRecord[],
): Promise<Placement> {
  const lots = await all(store, tenantId, PHARMA_ENTITY.shipmentLot, [
    eq("shipment_id", shipmentId),
  ]);
  const room = new Map<string, bigint>();
  for (const sl of lots) {
    const picked = (
      await all(store, tenantId, SERIAL_ENTITY.serial, [eq("shipment_lot_id", String(sl["id"]))])
    ).length;
    room.set(String(sl["id"]), units(sl["quantity"]) - BigInt(picked) * ONE);
  }
  const byBatch = new Map<string, EntityRecord[]>();
  for (const p of packs) {
    const batch = text(p, "pharma_lot_id") ?? "";
    byBatch.set(batch, [...(byBatch.get(batch) ?? []), p]);
  }
  const lotOf = new Map<string, string>();
  for (const [batch, group] of byBatch) {
    const candidates = lots
      .filter((sl) => text(sl, "pharma_lot_id") === batch)
      .map((sl) => String(sl["id"]))
      .sort();
    const total = candidates.reduce((s, c) => s + (room.get(c) ?? 0n), 0n);
    let i = 0;
    for (const p of group) {
      while (i < candidates.length && (room.get(candidates[i] as string) ?? 0n) < ONE) i++;
      const target = candidates[i];
      if (target === undefined)
        return {
          ok: false,
          lotId: batch,
          room: total < 0n ? 0n : total,
          needed: BigInt(group.length) * ONE,
        };
      room.set(target, (room.get(target) ?? 0n) - ONE);
      lotOf.set(String(p["id"]), target);
    }
  }
  return { ok: true, lotOf };
}

// ---- guards -------------------------------------------------------------------------------------

const UNIT_IDENTITY = ["sscc", "level", "gs1_company_prefix_length", "goods_receipt_id"] as const;

/** A unit's origin, with ADR-0549's units (no such field) read as packed here. */
function originOf(u: EntityRecord | null | undefined): string {
  return text(u, "origin") ?? "packed_here";
}

/**
 * Where a unit is not to be changed because it is closed (ADR-0555): its own contents when `self` is
 * asked, the pallet it is on when a case on a closed pallet is reopened.
 */
function closedRefusal(u: EntityRecord, what: string): WriteGuardBlock {
  return refuse(
    "pharma_logistic_unit_closed",
    `unit ${text(u, "sscc") ?? "?"} is closed; ${what}`,
    { sscc: text(u, "sscc") },
  );
}

/**
 * Two units, or a unit and a pack, that may sit together while a goods receipt is still a draft: a
 * unit arriving on a receipt holds only that receipt's packs and cases, and goes on nothing but a
 * pallet of the same receipt (ADR-0555). Null when the pairing is allowed.
 */
function receiptPairing(
  left: string | null,
  right: string | null,
  what: string,
): WriteGuardBlock | null {
  if (left === right) return null;
  return refuse(
    "pharma_logistic_unit_receipt_mismatch",
    `${what}: a unit received on a goods receipt holds only that receipt's packs and cases, and goes only on a pallet of that receipt, until the receipt is posted`,
    { goodsReceiptId: left ?? right },
  );
}

/** A case goes on an open pallet in its own warehouse, and nothing else nests. */
async function nestingRefusal(
  store: EntityStore,
  tenantId: string,
  unit: EntityRecord,
  selfId: string | null,
): Promise<WriteGuardBlock | null> {
  const parentId = text(unit, "parent_unit_id");
  if (parentId === null) return null;
  if (parentId === selfId)
    return refuse("pharma_logistic_unit_nesting", "a unit is not stacked on itself");
  const parent = await store.get(tenantId, AGGREGATION_ENTITY.unit, parentId);
  if (parent === null) return null; // the reference check names a missing unit
  if (
    text(unit, "level") !== "case" ||
    text(parent, "level") !== "pallet" ||
    text(parent, "parent_unit_id") !== null
  ) {
    return refuse(
      "pharma_logistic_unit_nesting",
      "a case is stacked on a pallet; a pallet is stacked on nothing",
      {
        level: text(unit, "level"),
        parentLevel: text(parent, "level"),
      },
    );
  }
  if (text(parent, "warehouse_id") !== text(unit, "warehouse_id")) {
    return refuse(
      "pharma_logistic_unit_warehouse_mismatch",
      "a case is stacked on a pallet in its own warehouse",
    );
  }
  const locked = await lockedReason(store, tenantId, parent);
  if (locked !== null) return locked;
  if (logisticUnitClosed(parent))
    return closedRefusal(parent, "reopen the pallet before stacking a case on it");
  return receiptPairing(
    await arrivingOn(store, tenantId, unit),
    await arrivingOn(store, tenantId, parent),
    "this case and this pallet arrive on different receipts",
  );
}

/** What closing a unit needs (ADR-0555): something in it, every case on it closed, and its receipt posted. */
async function closingRefusal(
  store: EntityStore,
  tenantId: string,
  unit: EntityRecord,
  selfId: string,
): Promise<WriteGuardBlock | null> {
  if ((await arrivingOn(store, tenantId, unit)) !== null) {
    return refuse(
      "pharma_logistic_unit_inbound_pending",
      `unit ${text(unit, "sscc") ?? "?"} is arriving on a goods receipt that is not posted yet; posting the receipt closes it`,
      { sscc: text(unit, "sscc"), goodsReceiptId: text(unit, "goods_receipt_id") },
    );
  }
  const cases = await all(store, tenantId, AGGREGATION_ENTITY.unit, [eq("parent_unit_id", selfId)]);
  const open = cases.find((c) => !logisticUnitClosed(c));
  if (open !== undefined) {
    return refuse(
      "pharma_logistic_unit_open",
      `case ${text(open, "sscc") ?? "?"} on this pallet is open; close it first`,
      { sscc: text(open, "sscc") },
    );
  }
  const packs = await packsInTree(store, tenantId, [unit, ...cases]);
  if (packs.length === 0)
    return refuse(
      "pharma_logistic_unit_empty",
      "this unit holds no packs; pack it before closing it",
    );
  // What a closed unit reports holding is stock here: not packs still expected on a receipt that never posted.
  const stray = packs.find((p) => text(p, "status") !== "in_stock");
  if (stray !== undefined) {
    return refuse(
      "pharma_logistic_unit_contents_unavailable",
      `pack ${text(stray, "serial_number") ?? "?"} in this unit is ${text(stray, "status") ?? "?"}; only a unit of packs in stock is closed — unpack it first`,
      { serialNumber: text(stray, "serial_number"), status: text(stray, "status") },
    );
  }
  return null;
}

/** A case or pallet: its SSCC, where it came from, closing it, its nesting, and loading it onto a shipment. */
function logisticUnitGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== AGGREGATION_ENTITY.unit) return null;
    const { store, tenantId } = input;
    const b = input.before;
    const a = input.after;
    if (input.operation === "delete") {
      if (b === null || input.id === null) return null;
      if (text(b, "status") === "shipped")
        return refuse(
          "pharma_logistic_unit_shipped",
          "a shipped unit is a record and is never deleted",
        );
      if (text(b, "shipment_id") !== null)
        return refuse(
          "pharma_logistic_unit_loaded",
          "this unit is loaded on a shipment; unload it first",
        );
      // Its packing was reported when it closed; reopening it is what reports the unpacking.
      if (logisticUnitClosed(b)) return closedRefusal(b, "reopen it before deleting it");
      const n = await contentsOf(store, tenantId, input.id);
      if (n > 0)
        return refuse(
          "pharma_logistic_unit_not_empty",
          "this unit still holds packs or cases; unpack it first",
          { contents: n },
        );
      return null;
    }
    if (input.operation === "create") {
      const sscc = text(a, "sscc") ?? "";
      if (!ssccValid(sscc))
        return refuse(
          "pharma_sscc_invalid",
          "an SSCC (GS1 AI 00) is 18 digits with a valid GS1 check digit",
          { sscc },
        );
      if (text(a, "shipment_id") !== null) {
        return refuse(
          "pharma_logistic_unit_empty",
          "a new unit holds nothing yet; pack it, then load it onto the shipment",
        );
      }
      if (logisticUnitClosed(a))
        return refuse(
          "pharma_logistic_unit_empty",
          "a new unit holds nothing yet; pack it, then close it",
        );
      const grId = text(a, "goods_receipt_id");
      if (received(a) !== (grId !== null)) {
        return refuse(
          "pharma_logistic_unit_origin_invalid",
          received(a)
            ? "a unit received from a supplier names the goods receipt it arrived on (goods_receipt_id)"
            : "only a unit received from a supplier (origin received) names a goods receipt",
          { origin: originOf(a) },
        );
      }
      if (grId !== null) {
        const gr = await store.get(tenantId, "GoodsReceipt", grId);
        if (gr === null) return null; // the reference check names a missing receipt
        if (text(gr, "status") !== "draft") {
          return refuse(
            "pharma_logistic_unit_receipt_locked",
            "this goods receipt is not a draft; a received unit is recorded on a receipt still being received",
            {
              receiptStatus: text(gr, "status"),
            },
          );
        }
        if (text(gr, "warehouse_id") !== text(a, "warehouse_id")) {
          return refuse(
            "pharma_logistic_unit_warehouse_mismatch",
            "a received unit is in the warehouse its goods receipt receives into",
            {
              unitWarehouseId: text(a, "warehouse_id"),
              receiptWarehouseId: text(gr, "warehouse_id"),
            },
          );
        }
      }
      return nestingRefusal(store, tenantId, a, null);
    }
    if (b === null || input.id === null) return null;
    const unitId = input.id;
    if (text(b, "status") === "shipped") {
      return refuse(
        "pharma_logistic_unit_shipped",
        `unit ${text(b, "sscc") ?? "?"} has shipped; it is a record and does not change`,
        { sscc: text(b, "sscc") },
      );
    }
    if (originOf(a) !== originOf(b)) {
      return refuse(
        "pharma_logistic_unit_identity_fixed",
        "a unit's origin is fixed once it is labelled; label a new unit instead",
        { field: "origin" },
      );
    }
    for (const f of UNIT_IDENTITY) {
      if (String(a[f] ?? "") !== String(b[f] ?? "")) {
        return refuse(
          "pharma_logistic_unit_identity_fixed",
          `a unit's ${f} is fixed once it is labelled; label a new unit instead`,
          { field: f },
        );
      }
    }
    const arriving = await arrivingOn(store, tenantId, b);
    if (text(a, "warehouse_id") !== text(b, "warehouse_id")) {
      if (arriving !== null)
        return receiptPairing(
          arriving,
          null,
          "a unit arriving on a goods receipt stays in the warehouse the receipt receives into",
        );
      const n = await contentsOf(store, tenantId, unitId);
      if (n > 0)
        return refuse(
          "pharma_logistic_unit_not_empty",
          "a unit holding packs or cases stays in its warehouse; move the stock, not the label",
          { contents: n },
        );
    }
    const wasClosed = logisticUnitClosed(b);
    const closes = !wasClosed && logisticUnitClosed(a);
    const reopens = wasClosed && !logisticUnitClosed(a);
    if (reopens) {
      const locked = await lockedReason(store, tenantId, b);
      if (locked !== null) return locked;
      const parentId = text(b, "parent_unit_id");
      const parent =
        parentId === null ? null : await store.get(tenantId, AGGREGATION_ENTITY.unit, parentId);
      if (parent !== null && logisticUnitClosed(parent) && text(a, "parent_unit_id") === parentId) {
        return closedRefusal(parent, "reopen the pallet before reopening a case on it");
      }
    }
    const fromShipment = text(b, "shipment_id");
    const toShipment = text(a, "shipment_id");
    if (text(a, "parent_unit_id") !== text(b, "parent_unit_id")) {
      if (fromShipment !== null || toShipment !== null) {
        return refuse(
          "pharma_logistic_unit_loaded",
          "a unit loaded on a shipment is not stacked or unstacked; unload it first",
        );
      }
      const oldParentId = text(b, "parent_unit_id");
      const oldParent =
        oldParentId === null
          ? null
          : await store.get(tenantId, AGGREGATION_ENTITY.unit, oldParentId);
      if (oldParent !== null) {
        const locked = await lockedReason(store, tenantId, oldParent);
        if (locked !== null) return locked;
        if (logisticUnitClosed(oldParent))
          return closedRefusal(oldParent, "reopen the pallet before taking a case off it");
      }
      const nesting = await nestingRefusal(store, tenantId, a, unitId);
      if (nesting !== null) return nesting;
    }
    if (closes) {
      const locked = await lockedReason(store, tenantId, b);
      if (locked !== null) return locked;
      const closing = await closingRefusal(store, tenantId, a, unitId);
      if (closing !== null) return closing;
    }
    if (fromShipment === toShipment) return null;
    if (fromShipment !== null && toShipment !== null) {
      return refuse(
        "pharma_logistic_unit_loaded",
        "this unit is loaded on another shipment; unload it first",
      );
    }
    if (text(a, "parent_unit_id") !== null) {
      return refuse(
        "pharma_logistic_unit_nesting",
        "a case on a pallet ships with its pallet; load the pallet, or take the case off it first",
      );
    }
    const shipment = await store.get(tenantId, "Shipment", toShipment ?? fromShipment ?? "");
    if (shipment === null) return null; // the reference check names a missing shipment
    if (!OPEN_SHIPMENT_STATES.has(text(shipment, "state") ?? "pending")) {
      return refuse(
        "pharma_logistic_unit_shipped",
        `the shipment is ${text(shipment, "state") ?? "?"}; a unit is loaded onto and unloaded from an open shipment only`,
        { shipmentState: text(shipment, "state") },
      );
    }
    if (toShipment === null) return null; // unloading from an open shipment: the effect puts the packs back
    if (text(shipment, "warehouse_id") !== text(b, "warehouse_id")) {
      return refuse(
        "pharma_logistic_unit_warehouse_mismatch",
        "this unit is in another warehouse than the shipment ships from",
        {
          unitWarehouseId: text(b, "warehouse_id"),
          shipmentWarehouseId: text(shipment, "warehouse_id"),
        },
      );
    }
    // The unit as this write leaves it, then the cases on it as stored.
    const tree = [a, ...(await unitTree(store, tenantId, b)).slice(1)];
    const unclosed = tree.find((u) => !logisticUnitClosed(u));
    if (unclosed !== undefined) {
      return refuse(
        "pharma_logistic_unit_open",
        `unit ${text(unclosed, "sscc") ?? "?"} is open; close every case and the pallet before loading, so their packing is reported first`,
        { sscc: text(unclosed, "sscc") },
      );
    }
    const packs = await packsInTree(store, tenantId, tree);
    if (packs.length === 0)
      return refuse(
        "pharma_logistic_unit_empty",
        "this unit holds no packs; there is nothing to load",
      );
    const stray = packs.find(
      (p) =>
        text(p, "status") !== "in_stock" || text(p, "warehouse_id") !== text(b, "warehouse_id"),
    );
    if (stray !== undefined) {
      return refuse(
        "pharma_logistic_unit_contents_unavailable",
        `pack ${text(stray, "serial_number") ?? "?"} in this unit is ${text(stray, "status") ?? "?"}; only packs in stock in this warehouse are loaded — unpack it first`,
        { serialNumber: text(stray, "serial_number"), status: text(stray, "status") },
      );
    }
    const placed = await placements(store, tenantId, toShipment, packs);
    if (!placed.ok) {
      const lot = await store.get(tenantId, PHARMA_ENTITY.lot, placed.lotId);
      return refuse(
        "pharma_logistic_unit_exceeds_allocation",
        `the shipment has room for ${renderUnits(placed.room, QTY_SCALE)} more packs of batch ${text(lot, "lot_number") ?? "?"} and this unit holds ${renderUnits(placed.needed, QTY_SCALE)}; pick the batch onto the shipment (ShipmentLot) for at least that many first`,
        {
          lotNumber: text(lot, "lot_number"),
          room: renderUnits(placed.room, QTY_SCALE),
          needed: renderUnits(placed.needed, QTY_SCALE),
        },
      );
    }
    return null;
  };
}

/**
 * Packing a pack into a unit. A pack is packed once it is in stock in the unit's warehouse — or, while
 * its goods receipt is a draft, into a unit received on that same receipt (ADR-0555), so a supplier's
 * case is scanned with what is in it.
 */
async function packingRefusal(
  store: EntityStore,
  tenantId: string,
  pack: EntityRecord,
  unit: EntityRecord,
): Promise<WriteGuardBlock | null> {
  const locked = await lockedReason(store, tenantId, unit);
  if (locked !== null) return locked;
  if (logisticUnitClosed(unit)) return closedRefusal(unit, "reopen it before packing into it");
  const packReceipt =
    text(pack, "status") === "expected" ? await packArrivingOn(store, tenantId, pack) : null;
  const unitReceipt = await arrivingOn(store, tenantId, unit);
  if (packReceipt !== null || unitReceipt !== null) {
    return receiptPairing(
      packReceipt,
      unitReceipt,
      packReceipt === null
        ? "this pack is not being received on that unit's receipt"
        : "this pack is being received on another receipt than that unit",
    );
  }
  const status = text(pack, "status");
  if (status !== "in_stock") {
    return refuse(
      "pharma_pack_not_packable",
      `this pack is ${status ?? "?"}; only a pack in stock is packed, or one being received into a unit received on its receipt`,
      { status },
    );
  }
  if (text(pack, "warehouse_id") !== text(unit, "warehouse_id")) {
    return refuse(
      "pharma_logistic_unit_warehouse_mismatch",
      "a pack is packed into a unit in its own warehouse",
      {
        packWarehouseId: text(pack, "warehouse_id"),
        unitWarehouseId: text(unit, "warehouse_id"),
      },
    );
  }
  return null;
}

/**
 * Cancelling a posted goods receipt (ADR-0562) leaves the units it received as they arrived — so it is
 * refused, before anything is written, while any of them has since been loaded or shipped, holds a pack
 * or a case that did not arrive on this receipt, or sits on a pallet that did not; and while any pack
 * the receipt received is packed in a unit of this warehouse's own making. Each is undone first.
 */
async function receiptUnitsRefusal(
  store: EntityStore,
  tenantId: string,
  goodsReceiptId: string,
): Promise<WriteGuardBlock | null> {
  const units = (
    await all(store, tenantId, AGGREGATION_ENTITY.unit, [eq("goods_receipt_id", goodsReceiptId)])
  ).filter(received);
  const unitIds = new Set(units.map((u) => String(u["id"])));
  const receiptLotIds = new Set(
    (
      await all(store, tenantId, PHARMA_ENTITY.receiptLot, [eq("goods_receipt_id", goodsReceiptId)])
    ).map((rl) => String(rl["id"])),
  );
  for (const u of units) {
    const sscc = text(u, "sscc");
    if (text(u, "status") === "shipped" || text(u, "shipment_id") !== null) {
      return receiptNotReversible(
        `unit ${sscc ?? "?"} this receipt received is ${text(u, "status") === "shipped" ? "shipped" : "loaded on a shipment"}; unload it (or undo the shipment) before cancelling the receipt`,
        { goodsReceiptId, sscc },
      );
    }
    const parentId = text(u, "parent_unit_id");
    if (parentId !== null && !unitIds.has(parentId)) {
      return receiptNotReversible(
        `unit ${sscc ?? "?"} this receipt received is on a pallet that did not arrive on it; take it off first`,
        { goodsReceiptId, sscc },
      );
    }
    const foreignCase = (
      await all(store, tenantId, AGGREGATION_ENTITY.unit, [eq("parent_unit_id", String(u["id"]))])
    ).find((c) => !unitIds.has(String(c["id"])));
    if (foreignCase !== undefined) {
      return receiptNotReversible(
        `unit ${sscc ?? "?"} this receipt received now holds case ${text(foreignCase, "sscc") ?? "?"}, which did not arrive on it; take it off first`,
        {
          goodsReceiptId,
          sscc,
        },
      );
    }
    const foreignPack = (
      await all(store, tenantId, SERIAL_ENTITY.serial, [eq("logistic_unit_id", String(u["id"]))])
    ).find((p) => !receiptLotIds.has(text(p, "receipt_lot_id") ?? ""));
    if (foreignPack !== undefined) {
      return receiptNotReversible(
        `unit ${sscc ?? "?"} this receipt received now holds pack ${text(foreignPack, "serial_number") ?? "?"}, which did not arrive on it; unpack it first`,
        {
          goodsReceiptId,
          sscc,
        },
      );
    }
  }
  for (const rlId of receiptLotIds) {
    for (const p of await all(store, tenantId, SERIAL_ENTITY.serial, [
      eq("receipt_lot_id", rlId),
    ])) {
      const unitId = text(p, "logistic_unit_id");
      if (unitId === null || unitIds.has(unitId)) continue;
      const unit = await store.get(tenantId, AGGREGATION_ENTITY.unit, unitId);
      if (unit === null) continue;
      return receiptNotReversible(
        `pack ${text(p, "serial_number") ?? "?"} this receipt received is packed in unit ${text(unit, "sscc") ?? "?"}; unpack it before cancelling the receipt`,
        {
          goodsReceiptId,
          serialNumber: text(p, "serial_number"),
          sscc: text(unit, "sscc"),
        },
      );
    }
  }
  return null;
}

/** Packing and unpacking a pack, and a packed pack refused moving on its own. */
function packAggregationGuard(): WriteGuard {
  return async (input) => {
    const { store, tenantId } = input;
    if (input.entity === SERIAL_ENTITY.serial) {
      const a = input.after;
      const b = input.before;
      if (input.operation === "create") {
        const unitId = text(a, "logistic_unit_id");
        if (unitId === null) return null;
        const unit = await store.get(tenantId, AGGREGATION_ENTITY.unit, unitId);
        if (unit === null) return null; // the reference check names a missing unit
        // A new pack is `expected` on its receipt lot; only a unit arriving on that receipt takes it.
        return packingRefusal(store, tenantId, { ...a, status: "expected" }, unit);
      }
      if (input.operation !== "update" || b === null) return null;
      const fromUnitId = text(b, "logistic_unit_id");
      const toUnitId = text(a, "logistic_unit_id");
      const fromUnit =
        fromUnitId === null ? null : await store.get(tenantId, AGGREGATION_ENTITY.unit, fromUnitId);
      // A pack whose unit has shipped and that came back on its own (a return) is in no live unit.
      const inLiveUnit = fromUnit !== null && text(fromUnit, "status") !== "shipped";
      if (
        text(a, "receipt_lot_id") !== text(b, "receipt_lot_id") &&
        fromUnit !== null &&
        fromUnitId === toUnitId &&
        (await receiptCancelledFor(store, tenantId, fromUnit))
      ) {
        return refuse(
          "pharma_logistic_unit_receipt_cancelled",
          `this pack is in unit ${text(fromUnit, "sscc") ?? "?"}, received on the cancelled receipt; take it out of that unit (logistic_unit_id) in the same write that scans it onto the new receipt`,
          { sscc: text(fromUnit, "sscc") },
        );
      }
      if (fromUnitId !== toUnitId) {
        // A pack that shipped in a unit stays recorded in it while it is out with the customer; only a
        // pack that has come back (a return) leaves a shipped unit, to be packed again.
        if (fromUnit !== null && !inLiveUnit && text(b, "status") === "shipped") {
          return refuse(
            "pharma_logistic_unit_shipped",
            `this pack shipped in unit ${text(fromUnit, "sscc") ?? "?"}; what the unit carried is a record and does not change`,
            {
              sscc: text(fromUnit, "sscc"),
            },
          );
        }
        // A pack scanned again onto a new receipt after its receipt was cancelled (ADR-0562; the serial
        // rules decide whether it may be) leaves the cancelled receipt's unit as it goes: that unit stays
        // frozen to every other change.
        const reReceived =
          text(a, "receipt_lot_id") !== text(b, "receipt_lot_id") &&
          fromUnit !== null &&
          (await receiptCancelledFor(store, tenantId, fromUnit));
        if (inLiveUnit && toUnitId !== null && !reReceived) {
          return refuse(
            "pharma_pack_aggregated",
            `this pack is in unit ${text(fromUnit, "sscc") ?? "?"}; unpack it before packing it elsewhere`,
            {
              sscc: text(fromUnit, "sscc"),
            },
          );
        }
        if (inLiveUnit && !reReceived) {
          const locked = await lockedReason(store, tenantId, fromUnit);
          if (locked !== null) return locked;
          if (logisticUnitClosed(fromUnit))
            return closedRefusal(fromUnit, "reopen it before unpacking from it");
        }
        if (toUnitId !== null) {
          const unit = await store.get(tenantId, AGGREGATION_ENTITY.unit, toUnitId);
          if (unit === null) return null; // the reference check names a missing unit
          // Packed as the write leaves it: a pack moving onto a new receipt is being received on that one.
          const refused = await packingRefusal(
            store,
            tenantId,
            { ...b, receipt_lot_id: a["receipt_lot_id"] ?? null },
            unit,
          );
          if (refused !== null) return refused;
        }
      }
      // A packed pack moves with its unit: it is not picked, unpicked or returned on its own.
      const stillIn = toUnitId !== null && toUnitId === fromUnitId && inLiveUnit;
      const moves =
        text(a, "shipment_lot_id") !== text(b, "shipment_lot_id") ||
        text(a, "pharma_return_id") !== text(b, "pharma_return_id");
      if (stillIn && moves) {
        return refuse(
          "pharma_pack_aggregated",
          `this pack is packed in unit ${text(fromUnit, "sscc") ?? "?"}; load the unit onto the shipment, or unpack the pack first`,
          { sscc: text(fromUnit, "sscc") },
        );
      }
      return null;
    }
    if (
      input.entity === "GoodsReceipt" &&
      input.id !== null &&
      input.operation !== "delete" &&
      text(input.before, "status") !== "posted" &&
      text(input.after, "status") === "posted"
    ) {
      // A label scanned with nothing in it is not a unit the receipt received (ADR-0555).
      for (const u of await all(store, tenantId, AGGREGATION_ENTITY.unit, [
        eq("goods_receipt_id", input.id),
      ])) {
        if (!received(u)) continue;
        const packs = await packsInTree(store, tenantId, await unitTree(store, tenantId, u));
        if (packs.length === 0) {
          return refuse(
            "pharma_logistic_unit_empty",
            `received unit ${text(u, "sscc") ?? "?"} holds no packs; scan the packs it holds, or delete its label, before posting the receipt`,
            { sscc: text(u, "sscc") },
          );
        }
      }
      return null;
    }
    if (input.entity === "GoodsReceipt" && input.id !== null && receiptCancelled(input)) {
      return receiptUnitsRefusal(store, tenantId, input.id);
    }
    if (input.entity === "StockMovement" && input.operation === "create") {
      const raw = input.after["serial_numbers"];
      const serials = Array.isArray(raw)
        ? raw.map((x) => String(x).trim()).filter((x) => x.length > 0)
        : [];
      if (serials.length === 0) return null;
      const product = (
        await all(store, tenantId, PHARMA_ENTITY.product, [
          eq("item_id", text(input.after, "item_id") ?? ""),
        ])
      )[0];
      if (product === undefined) return null;
      for (const serial of serials) {
        const pack = (
          await all(store, tenantId, SERIAL_ENTITY.serial, [
            eq("pharma_product_id", String(product["id"])),
            eq("serial_number", serial),
          ])
        )[0];
        const unitId = text(pack, "logistic_unit_id");
        if (unitId === null) continue;
        const unit = await store.get(tenantId, AGGREGATION_ENTITY.unit, unitId);
        if (unit !== null && text(unit, "status") !== "shipped") {
          return refuse(
            "pharma_pack_aggregated",
            `pack ${serial} is packed in unit ${text(unit, "sscc") ?? "?"}; unpack it before moving it on its own`,
            {
              serialNumber: serial,
              sscc: text(unit, "sscc"),
            },
          );
        }
      }
    }
    return null;
  };
}

/** The guards, in the order they are asked. Wired after ADR-0543's own. */
export function pharmaAggregationGuards(
  _config: PharmaAggregationConfig = {},
): readonly WriteGuard[] {
  return [logisticUnitGuard(), packAggregationGuard()];
}

// ---- effects ------------------------------------------------------------------------------------

function stampsFor(input: WriteEffectInput, config: PharmaAggregationConfig): EntityRecord {
  const by = attributedToTrigger(input.after)["updated_by"];
  return {
    updated_at: (config.clock?.now() ?? new Date()).toISOString(),
    ...(by !== undefined ? { updated_by: by } : {}),
  };
}

async function unload(
  store: EntityStore,
  tenantId: string,
  tree: readonly EntityRecord[],
  ref: string,
  stamp: EntityRecord,
): Promise<void> {
  for (const p of await packsInTree(store, tenantId, tree)) {
    if (text(p, "status") !== "picked") continue;
    await store.update(tenantId, SERIAL_ENTITY.serial, String(p["id"]), {
      shipment_lot_id: null,
      status: "in_stock",
      last_event_ref: ref,
      ...stamp,
    });
  }
}

/**
 * Loading and unloading a unit, a shipment shipping or being cancelled with units on it, and a goods
 * receipt posting with the supplier's units on it (ADR-0555): those close, as they arrived — so they are
 * loaded intact, or reopened (which reports the unpacking) and unpacked.
 */
function aggregationEffect(config: PharmaAggregationConfig): WriteEffect {
  return async (input) => {
    const { store, tenantId } = input;
    if (
      input.entity === "GoodsReceipt" &&
      input.id !== null &&
      input.operation !== "delete" &&
      text(input.before, "status") !== "posted" &&
      text(input.after, "status") === "posted"
    ) {
      const stamp = stampsFor(input, config);
      for (const u of await all(store, tenantId, AGGREGATION_ENTITY.unit, [
        eq("goods_receipt_id", input.id),
      ])) {
        if (!received(u) || logisticUnitClosed(u)) continue;
        await store.update(tenantId, AGGREGATION_ENTITY.unit, String(u["id"]), {
          closed: true,
          last_event_ref: `GoodsReceipt:${input.id}`,
          ...stamp,
        });
      }
      return;
    }
    if (
      input.entity === AGGREGATION_ENTITY.unit &&
      input.operation === "update" &&
      input.id !== null &&
      input.before !== null
    ) {
      const from = text(input.before, "shipment_id");
      const to = text(input.after, "shipment_id");
      if (from === to) return;
      const tree = await unitTree(store, tenantId, input.after);
      const ref = `${AGGREGATION_ENTITY.unit}:${input.id}`;
      const stamp = stampsFor(input, config);
      if (to === null) {
        await unload(store, tenantId, tree, ref, stamp);
        return;
      }
      // The shipment's row lock first, then a fresh count: a concurrent load of another unit onto the
      // same shipment reads the picks this one commits, so the two cannot over-pick a batch.
      await store.getLocked(tenantId, "Shipment", to, "exclusive");
      const packs = await packsInTree(store, tenantId, tree);
      const placed = await placements(store, tenantId, to, packs);
      if (!placed.ok) {
        throw new PostingRefused(
          409,
          "pharma_logistic_unit_exceeds_allocation",
          "another write picked onto this shipment first, and its batches have no room left for every pack in this unit; nothing was loaded",
          {
            room: renderUnits(placed.room, QTY_SCALE),
            needed: renderUnits(placed.needed, QTY_SCALE),
          },
        );
      }
      for (const p of packs) {
        await store.update(tenantId, SERIAL_ENTITY.serial, String(p["id"]), {
          shipment_lot_id: placed.lotOf.get(String(p["id"])) ?? null,
          status: "picked",
          last_event_ref: ref,
          ...stamp,
        });
      }
      return;
    }
    if (
      input.entity === "Shipment" &&
      input.id !== null &&
      input.operation !== "delete" &&
      input.operation !== "create"
    ) {
      const fromState = text(input.before, "state") ?? "pending";
      const toState = text(input.after, "state") ?? "pending";
      if (
        !OPEN_SHIPMENT_STATES.has(fromState) ||
        (toState !== "shipped" && toState !== "cancelled")
      )
        return;
      const ref = `Shipment:${input.id}`;
      const stamp = stampsFor(input, config);
      for (const top of await all(store, tenantId, AGGREGATION_ENTITY.unit, [
        eq("shipment_id", input.id),
      ])) {
        const tree = await unitTree(store, tenantId, top);
        if (toState === "shipped") {
          for (const u of tree)
            await store.update(tenantId, AGGREGATION_ENTITY.unit, String(u["id"]), {
              status: "shipped",
              last_event_ref: ref,
              ...stamp,
            });
        } else {
          // A cancelled shipment ships nothing: its units come off it and their packs go back in stock.
          await unload(store, tenantId, tree, ref, stamp);
          await store.update(tenantId, AGGREGATION_ENTITY.unit, String(top["id"]), {
            shipment_id: null,
            last_event_ref: ref,
            ...stamp,
          });
        }
      }
    }
  };
}

export function pharmaAggregationEffects(
  config: PharmaAggregationConfig = {},
): readonly WriteEffect[] {
  return [aggregationEffect(config)];
}

// ---- what is reported ---------------------------------------------------------------------------

/** The key a pack is matched to an aggregation by: its product's GTIN-14 and its serial. */
export function aggregationPackKey(gtin: string, serial: string): string {
  return `${gtin}|${serial}`;
}

function prefixLength(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 6 && n <= 12 ? n : null;
}

const bySscc = (x: EntityRecord, y: EntityRecord): number =>
  String(x["sscc"]).localeCompare(String(y["sscc"]));

/** Reads each pack's `gtin|serial` key, caching a product's GTIN. */
function packKeyReader(
  store: EntityStore,
  tenantId: string,
): (unitId: string) => Promise<string[]> {
  const gtinOf = new Map<string, string>();
  const packKeyOf = async (pack: EntityRecord): Promise<string> => {
    const productId = text(pack, "pharma_product_id") ?? "";
    let gtin = gtinOf.get(productId);
    if (gtin === undefined) {
      gtin = normaliseGtin(
        text(await store.get(tenantId, PHARMA_ENTITY.product, productId), "gtin") ?? "",
      );
      gtinOf.set(productId, gtin);
    }
    return aggregationPackKey(gtin, text(pack, "serial_number") ?? "");
  };
  return async (unitId) =>
    (
      await Promise.all(
        (await all(store, tenantId, SERIAL_ENTITY.serial, [eq("logistic_unit_id", unitId)])).map(
          packKeyOf,
        ),
      )
    ).sort();
}

/** One unit as an aggregation: what it directly holds, naming its cases with their prefix lengths. */
function asAggregation(
  unit: EntityRecord,
  parent: EntityRecord | null,
  children: readonly EntityRecord[],
  packKeys: readonly string[],
): SupplyChainAggregation {
  return {
    sscc: text(unit, "sscc") ?? "",
    companyPrefixLength: prefixLength(unit["gs1_company_prefix_length"]),
    level: text(unit, "level") ?? (parent === null ? "pallet" : "case"),
    parentSscc: parent === null ? null : text(parent, "sscc"),
    packKeys,
    childSsccs: children.map((c) => text(c, "sscc") ?? ""),
    childUnits: children.map((c) => ({
      sscc: text(c, "sscc") ?? "",
      companyPrefixLength: prefixLength(c["gs1_company_prefix_length"]),
    })),
  };
}

/**
 * Top-level units and the cases on them as aggregations, cases before their pallet (the order an
 * aggregation is built in), keeping only the units `include` admits.
 */
async function treeAggregations(
  store: EntityStore,
  tenantId: string,
  tops: readonly EntityRecord[],
  include: (u: EntityRecord) => boolean,
): Promise<readonly SupplyChainAggregation[]> {
  const out: SupplyChainAggregation[] = [];
  const packKeys = packKeyReader(store, tenantId);
  for (const top of [...tops].sort(bySscc)) {
    const children = (
      await all(store, tenantId, AGGREGATION_ENTITY.unit, [eq("parent_unit_id", String(top["id"]))])
    ).sort(bySscc);
    for (const child of children)
      if (include(child))
        out.push(asAggregation(child, top, [], await packKeys(String(child["id"]))));
    if (include(top))
      out.push(asAggregation(top, null, children, await packKeys(String(top["id"]))));
  }
  return out;
}

/**
 * The units loaded on a shipment whose packing nothing has reported yet: those still **open** — loaded
 * before closing a unit was what reported its packing (ADR-0549's, ADR-0555). Cases before their pallet.
 * Empty for a shipment picked pack by pack, and for one loaded with closed units only: their packing went
 * to the authority when each closed, so a dispatch that named it again would report it twice.
 */
export async function shipmentAggregation(
  store: EntityStore,
  tenantId: string,
  shipmentId: string,
): Promise<readonly SupplyChainAggregation[]> {
  const tops = await all(store, tenantId, AGGREGATION_ENTITY.unit, [eq("shipment_id", shipmentId)]);
  return treeAggregations(store, tenantId, tops, (u) => !logisticUnitClosed(u));
}

/** The units received on a goods receipt (ADR-0555) and what each held when it arrived, cases before their pallet. */
export async function receiptAggregation(
  store: EntityStore,
  tenantId: string,
  goodsReceiptId: string,
): Promise<readonly SupplyChainAggregation[]> {
  const units = (
    await all(store, tenantId, AGGREGATION_ENTITY.unit, [eq("goods_receipt_id", goodsReceiptId)])
  ).filter(received);
  const ids = new Set(units.map((u) => String(u["id"])));
  const tops = units.filter((u) => !ids.has(text(u, "parent_unit_id") ?? ""));
  return treeAggregations(store, tenantId, tops, (u) => ids.has(String(u["id"])));
}

/**
 * The event a unit closing or reopening owes (ADR-0555): `aggregate` when it closes — its packing, with
 * what it directly holds — and `disaggregate` when it reopens. One unit per event; a pallet names the
 * cases on it, each reported by its own closing. Empty for any other write, and for a unit closed by a
 * goods receipt posting (an effect's write, which reaches no write effect): a supplier's unit arrives
 * packed, and the receipt's `receive` reports what it held.
 */
export async function pharmaAggregationEvents(
  input: WriteEffectInput,
  config: PharmaAggregationConfig = {},
): Promise<readonly SupplyChainEvent[]> {
  if (
    input.entity !== AGGREGATION_ENTITY.unit ||
    input.operation !== "update" ||
    input.id === null ||
    input.before === null
  )
    return [];
  const wasClosed = logisticUnitClosed(input.before);
  const isClosed = logisticUnitClosed(input.after);
  if (wasClosed === isClosed) return [];
  const kind = isClosed ? "aggregate" : "disaggregate";
  const { store, tenantId } = input;
  const unit = input.after;
  const warehouseId = text(unit, "warehouse_id");
  if (warehouseId === null) return [];
  const serials = await all(store, tenantId, SERIAL_ENTITY.serial, [
    eq("logistic_unit_id", input.id),
  ]);
  const children = (
    await all(store, tenantId, AGGREGATION_ENTITY.unit, [eq("parent_unit_id", input.id)])
  ).sort(bySscc);
  if (serials.length === 0 && children.length === 0) return [];
  const parentId = text(unit, "parent_unit_id");
  const parent =
    parentId === null ? null : await store.get(tenantId, AGGREGATION_ENTITY.unit, parentId);
  const occurredAt = (config.clock?.now() ?? new Date()).toISOString();
  // A unit closes and reopens more than once: the write's own stamp keeps each report its own.
  const stamp = text(unit, "updated_at") ?? occurredAt;
  return [
    {
      kind,
      dedupeKey: `${kind}:${AGGREGATION_ENTITY.unit}:${input.id}:${stamp}`,
      occurredAt,
      sourceEntity: AGGREGATION_ENTITY.unit,
      sourceId: input.id,
      reference: text(unit, "sscc"),
      warehouseId,
      location: await describeSupplyChainLocation(store, tenantId, warehouseId),
      partner: null,
      decommissionReason: null,
      packs: await describeSupplyChainPacks(store, tenantId, serials),
      aggregations: [
        asAggregation(unit, parent, children, await packKeyReader(store, tenantId)(input.id)),
      ],
    },
  ];
}

/**
 * The events a write produced, with the units each carries. A step of its own, after
 * `pharmaSupplyChainEvents`, so a manifest with serialisation and no logistic units reports exactly as
 * before. A goods receipt's `receive` carries the units received on it (ADR-0555); a shipment's
 * `dispatch` carries only units loaded while open ({@link shipmentAggregation}).
 */
export async function withLogisticUnits(
  store: EntityStore,
  tenantId: string,
  events: readonly SupplyChainEvent[],
): Promise<readonly SupplyChainEvent[]> {
  const out: SupplyChainEvent[] = [];
  for (const e of events) {
    const aggregations =
      e.kind === "dispatch" && e.sourceEntity === "Shipment"
        ? await shipmentAggregation(store, tenantId, e.sourceId)
        : e.kind === "receive" && e.sourceEntity === "GoodsReceipt"
          ? await receiptAggregation(store, tenantId, e.sourceId)
          : [];
    out.push(aggregations.length === 0 ? e : { ...e, aggregations });
  }
  return out;
}
