import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";

import { gtinCheckDigitValid, normaliseGtin } from "./gs1.js";
import { QTY_SCALE, renderUnits, toUnits } from "./inventory.js";
import { pharmaDistributionWired, PHARMA_ENTITY } from "./pharma-distribution.js";
import type { EntityRecord, EntityStore, ListFilter } from "./store.js";
import { attributedToTrigger, type WriteEffect, type WriteEffectInput } from "./write-effects.js";
import type { WriteGuard, WriteGuardBlock, WriteGuardInput } from "./write-guards.js";
import type { EffectStamp } from "./write-surface.js";

/**
 * Pack-level serialisation for a pharmaceutical distributor (ADR-0543), over `pack-erp-pharma`'s
 * `PackSerial`, `TrackTraceLocation` and `TrackTraceParty`.
 *
 * Saudi Arabia's RSD, the UAE's Tatmeen and Egypt's track-and-trace system follow a medicine **pack by
 * pack**: GTIN + serial, with its batch and expiry, between stakeholders identified by GLN. ADR-0533
 * recorded the batch a document moved, beside the document; this records the packs, the same way —
 * a `PackSerial` names the receipt lot it was scanned into, the shipment lot it is picked onto, the
 * customer return it came back on — and the document's own state change moves them:
 *
 * | trigger | packs | to |
 * |---|---|---|
 * | goods receipt `posted` | expected on its receipt lots | `in_stock` at the receipt's warehouse |
 * | posted goods receipt `cancelled` | in stock from its receipt lots | `expected` again, in no warehouse (ADR-0562) |
 * | shipment `shipped` | picked on its shipment lots | `shipped` to the order's customer |
 * | open shipment `cancelled` | picked on its shipment lots | `in_stock`, off the shipment (ADR-0562) |
 * | `PharmaReturn` restocked / destroyed / returned to supplier | returned on it | `in_stock` / `decommissioned` |
 * | a direct `StockMovement` naming serials | named | created, returned, moved or `decommissioned` |
 * | `Recall` initiated | in stock, picked or returned of its batches | `decommissioned` (recalled) |
 *
 * A pack's state fields are **effect stamps**: a client names where a pack goes, never what state it
 * is in. The guards hold each step to the pack's state (a serial not received, or already shipped, is
 * not shipped), and a document of a serial-tracked product does not post until every unit is a pack
 * on record (`pharma_serials_not_captured`).
 *
 * **What is reported** is a separate question the server answers (`pharmaSupplyChainEvents`): this
 * module says which supply-chain events a write produced, with everything a scheme's message needs —
 * the packs, the location's GLN and market, the partner's GLN — and the serving layer decides, per
 * the tenant's configured authorities, what to queue.
 *
 * **A market that mandates serialisation** is declared on the product's registration there
 * (`serialisation_required`). Such a product must be serial-tracked and carry its GS1 company-prefix
 * length, and its packs move only at a warehouse with a GLN (`TrackTraceLocation`) and only to or from
 * a partner with one — because without them no message the scheme accepts can be written.
 */

// ---- vocabulary -----------------------------------------------------------------------------------

export const SERIAL_ENTITY = Object.freeze({
  serial: "PackSerial",
  location: "TrackTraceLocation",
  party: "TrackTraceParty",
} as const);

export const PHARMA_SERIAL_REFUSAL_STATUS = Object.freeze({
  pharma_serial_not_serialised: 422,
  pharma_serial_malformed: 422,
  pharma_serial_lot_mismatch: 422,
  pharma_serial_receipt_required: 422,
  pharma_serial_identity_fixed: 409,
  pharma_serial_not_removable: 409,
  pharma_serial_unknown: 409,
  pharma_serial_not_available: 409,
  pharma_serial_already_registered: 409,
  pharma_serial_return_mismatch: 409,
  pharma_serial_movement_unsupported: 422,
  pharma_serial_document_locked: 409,
  pharma_serials_exceed_allocation: 409,
  pharma_serials_attached: 409,
  pharma_serials_not_captured: 409,
  pharma_serialisation_tracking_required: 422,
  pharma_trace_location_required: 409,
  pharma_trace_party_required: 409,
  pharma_gln_invalid: 422,
  pharma_trace_party_ambiguous: 422,
  // ADR-0562: a posted goods receipt is cancelled only while everything it received is still where it put it.
  pharma_receipt_not_reversible: 409,
} as const);

export type PharmaSerialRefusal = keyof typeof PHARMA_SERIAL_REFUSAL_STATUS;

function refuse(
  code: PharmaSerialRefusal,
  detail: string,
  facts?: Readonly<Record<string, unknown>>,
): WriteGuardBlock {
  return facts === undefined
    ? { status: PHARMA_SERIAL_REFUSAL_STATUS[code], error: code, detail }
    : { status: PHARMA_SERIAL_REFUSAL_STATUS[code], error: code, detail, facts };
}

/** The fields this module reads, beyond the distribution rules' own. */
export const PHARMA_SERIALISATION_REQUIREMENTS = Object.freeze({
  PackSerial: [
    "pharma_product_id",
    "serial_number",
    "pharma_lot_id",
    "receipt_lot_id",
    "shipment_lot_id",
    "pharma_return_id",
    "status",
    "warehouse_id",
    "account_id",
    "decommission_reason",
    "last_event_ref",
  ],
  TrackTraceLocation: ["warehouse_id", "gln", "gs1_company_prefix_length", "market"],
  TrackTraceParty: ["account_id", "vendor_id", "gln", "gs1_company_prefix_length"],
  ProductRegistration: ["serialisation_required"],
  PharmaProduct: ["gs1_company_prefix_length"],
  PharmaReturn: ["account_id", "quarantine_warehouse_id", "quantity"],
  StockMovement: ["serial_numbers", "transfer_out_movement_id"],
  PurchaseOrder: ["vendor_id"],
} satisfies Record<string, readonly string[]>);

/** Whether this manifest carries the pack with its serialisation entities. */
export function pharmaSerialisationWired(manifest: Manifest): boolean {
  if (!pharmaDistributionWired(manifest)) return false;
  const fieldsOf = new Map<string, Set<string>>();
  for (const e of manifest.entities ?? []) {
    fieldsOf.set(e.name, new Set(resolvedFields(e, manifest.traits ?? []).map((f) => f.name)));
  }
  return Object.entries(PHARMA_SERIALISATION_REQUIREMENTS).every(([entity, fields]) => {
    const present = fieldsOf.get(entity);
    return present !== undefined && (fields as readonly string[]).every((f) => present.has(f));
  });
}

/** What a client may not write on a pack: the server moves it (ADR-0421's effect stamps). */
export const PACK_SERIAL_STAMPED_FIELDS = [
  "status",
  "warehouse_id",
  "account_id",
  "decommission_reason",
  "last_event_ref",
] as const;

export function pharmaSerialisationStamps(manifest: Manifest): readonly EffectStamp[] {
  return pharmaSerialisationWired(manifest)
    ? PACK_SERIAL_STAMPED_FIELDS.map((field) => ({ entity: SERIAL_ENTITY.serial, field }))
    : [];
}

export interface PharmaSerialisationConfig {
  readonly clock?: { now(): Date };
}

// ---- small readers ------------------------------------------------------------------------------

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

/** A pack count as a quantity: a serial is one unit. */
function asUnits(count: number): bigint {
  return BigInt(count) * 10n ** BigInt(QTY_SCALE);
}

function serialsOf(v: unknown): string[] {
  return Array.isArray(v)
    ? v.map((s) => (typeof s === "string" ? s.trim() : String(s))).filter((s) => s.length > 0)
    : [];
}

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
    `pharma serialisation: more than 100,000 ${entity} rows answer one key; refusing to decide from a prefix`,
  );
}

const eq = (field: string, value: string): ListFilter => ({ field, op: "eq", value });

/** GS1 AI (21): character set 82, 1–20 characters. */
const SERIAL_PATTERN = /^[!%-?A-Z_a-z"]{1,20}$/;

export function serialNumberValid(serial: string): boolean {
  return SERIAL_PATTERN.test(serial);
}

/** A GLN is 13 digits whose last is the GS1 mod-10 check digit — the same arithmetic as a GTIN-13. */
export function glnValid(gln: string): boolean {
  return /^\d{13}$/.test(gln) && gtinCheckDigitValid(gln);
}

class Facts {
  private readonly cache = new Map<string, Promise<EntityRecord | null>>();
  constructor(
    readonly store: EntityStore,
    readonly tenantId: string,
  ) {}

  get(entity: string, id: string | null): Promise<EntityRecord | null> {
    if (id === null) return Promise.resolve(null);
    const key = `${entity}/${id}`;
    let p = this.cache.get(key);
    if (p === undefined) {
      p = this.store.get(this.tenantId, entity, id);
      this.cache.set(key, p);
    }
    return p;
  }

  async productForItem(itemId: string | null): Promise<EntityRecord | null> {
    if (itemId === null) return null;
    return (
      (await all(this.store, this.tenantId, PHARMA_ENTITY.product, [eq("item_id", itemId)]))[0] ??
      null
    );
  }

  async productOfLot(lot: EntityRecord | null): Promise<EntityRecord | null> {
    return this.get(PHARMA_ENTITY.product, text(lot, "pharma_product_id"));
  }

  async location(warehouseId: string | null): Promise<EntityRecord | null> {
    if (warehouseId === null) return null;
    return (
      (
        await all(this.store, this.tenantId, SERIAL_ENTITY.location, [
          eq("warehouse_id", warehouseId),
        ])
      )[0] ?? null
    );
  }

  async party(field: "account_id" | "vendor_id", id: string | null): Promise<EntityRecord | null> {
    if (id === null) return null;
    return (await all(this.store, this.tenantId, SERIAL_ENTITY.party, [eq(field, id)]))[0] ?? null;
  }

  async serial(productId: string, serial: string): Promise<EntityRecord | null> {
    return (
      (
        await all(this.store, this.tenantId, SERIAL_ENTITY.serial, [
          eq("pharma_product_id", productId),
          eq("serial_number", serial),
        ])
      )[0] ?? null
    );
  }

  serialsBy(field: string, value: string): Promise<EntityRecord[]> {
    return all(this.store, this.tenantId, SERIAL_ENTITY.serial, [eq(field, value)]);
  }

  /** Whether any active registration of this product, in any market, mandates serialisation. */
  async mandated(productId: string): Promise<boolean> {
    const regs = await all(this.store, this.tenantId, PHARMA_ENTITY.registration, [
      eq("pharma_product_id", productId),
    ]);
    return regs.some(
      (r) => r["serialisation_required"] === true && (text(r, "status") ?? "active") === "active",
    );
  }
}

function serialTracked(product: EntityRecord | null): boolean {
  return product !== null && text(product, "tracking_level") === "serial";
}

const OPEN_SHIPMENT_STATES = new Set(["pending", "picked", "packed"]);
const RETURN_DECISIONS = new Set(["restocked", "destroyed", "returned_to_supplier"]);

function entered(input: WriteGuardInput, field: string, state: string): boolean {
  return (
    input.operation !== "delete" &&
    text(input.before, field) !== state &&
    text(input.after, field) === state
  );
}

function enteredAny(
  input: WriteGuardInput,
  field: string,
  states: ReadonlySet<string>,
): string | null {
  const to = text(input.after, field);
  if (
    input.operation === "delete" ||
    to === null ||
    !states.has(to) ||
    text(input.before, field) === to
  )
    return null;
  return to;
}

/** The location and partner a mandated product's packs need at a warehouse, refused by name. */
async function traceIdentityRefusal(
  facts: Facts,
  product: EntityRecord,
  warehouseId: string | null,
  partner: {
    readonly field: "account_id" | "vendor_id";
    readonly id: string | null;
    readonly label: string;
  } | null,
): Promise<WriteGuardBlock | null> {
  if (!(await facts.mandated(String(product["id"])))) return null;
  if ((await facts.location(warehouseId)) === null) {
    return refuse(
      "pharma_trace_location_required",
      "this product's registration mandates serialisation, and its packs move only at a warehouse with a GLN; record the warehouse's TrackTraceLocation (GLN, company-prefix length and market) first",
      { warehouseId },
    );
  }
  if (partner !== null && (await facts.party(partner.field, partner.id)) === null) {
    return refuse(
      "pharma_trace_party_required",
      `this product's registration mandates serialisation, and its packs are reported with ${partner.label}'s GLN; record their TrackTraceParty first`,
      { [partner.field === "account_id" ? "accountId" : "vendorId"]: partner.id },
    );
  }
  return null;
}

function countRefusal(
  lineLabel: string,
  expected: bigint,
  captured: number,
  facts: Record<string, unknown>,
): WriteGuardBlock | null {
  if (asUnits(captured) === expected) return null;
  return refuse(
    "pharma_serials_not_captured",
    `${lineLabel} carries ${renderUnits(expected, QTY_SCALE)} serialised packs and ${captured.toString()} are scanned; scan every pack (PackSerial) before it moves`,
    { ...facts, expected: renderUnits(expected, QTY_SCALE), captured },
  );
}

// ---- guards -------------------------------------------------------------------------------------

/** Registrations, products and the GLN records: the data a scheme's message is written from. */
function masterDataGuard(): WriteGuard {
  return async (input) => {
    if (input.operation === "delete") return null;
    const facts = new Facts(input.store, input.tenantId);
    const a = input.after;
    if (input.entity === PHARMA_ENTITY.registration && a["serialisation_required"] === true) {
      const product = await facts.get(PHARMA_ENTITY.product, text(a, "pharma_product_id"));
      if (
        product !== null &&
        (!serialTracked(product) || product["gs1_company_prefix_length"] == null)
      ) {
        return refuse(
          "pharma_serialisation_tracking_required",
          "a market that mandates serialisation needs the product tracked by serial (tracking_level 'serial') and its GS1 company-prefix length recorded",
        );
      }
      return null;
    }
    if (
      input.entity === PHARMA_ENTITY.product &&
      input.operation === "update" &&
      input.id !== null
    ) {
      if (serialTracked(a) && a["gs1_company_prefix_length"] != null) return null;
      if (await facts.mandated(input.id)) {
        return refuse(
          "pharma_serialisation_tracking_required",
          "a registration of this product mandates serialisation, so it stays serial-tracked with its GS1 company-prefix length",
        );
      }
      return null;
    }
    if (input.entity === SERIAL_ENTITY.location || input.entity === SERIAL_ENTITY.party) {
      const gln = text(a, "gln") ?? "";
      if (!glnValid(gln))
        return refuse("pharma_gln_invalid", "a GLN is 13 digits with a valid GS1 check digit", {
          gln,
        });
      if (
        input.entity === SERIAL_ENTITY.party &&
        (text(a, "account_id") === null) === (text(a, "vendor_id") === null)
      ) {
        return refuse(
          "pharma_trace_party_ambiguous",
          "a track-and-trace party is either a customer (account_id) or a supplier (vendor_id), and exactly one",
        );
      }
    }
    return null;
  };
}

const PACK_IDENTITY = [
  "pharma_product_id",
  "serial_number",
  "pharma_lot_id",
  "receipt_lot_id",
] as const;

/** A pack scanned into a receipt, picked onto a shipment or taken back on a return. */
function packSerialGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== SERIAL_ENTITY.serial) return null;
    const facts = new Facts(input.store, input.tenantId);
    const b = input.before;
    const a = input.after;
    if (input.operation === "delete") {
      if (text(b, "status") !== "expected") {
        return refuse(
          "pharma_serial_not_removable",
          "only a pack scanned into a receipt not yet posted can be removed; a pack on record stays",
          {
            status: text(b, "status"),
          },
        );
      }
      const rl = await facts.get(PHARMA_ENTITY.receiptLot, text(b, "receipt_lot_id"));
      const gr = await facts.get("GoodsReceipt", text(rl, "goods_receipt_id"));
      if (gr !== null && text(gr, "status") !== "draft") {
        return refuse(
          "pharma_serial_document_locked",
          `the receipt is ${text(gr, "status") ?? "?"}; the packs scanned into it are a record`,
        );
      }
      return null;
    }
    if (input.operation === "create") {
      const product = await facts.get(PHARMA_ENTITY.product, text(a, "pharma_product_id"));
      if (product === null) return null;
      if (!serialTracked(product)) {
        return refuse(
          "pharma_serial_not_serialised",
          "this product is tracked by batch, not by pack; a pack serial is recorded only for a serial-tracked product",
        );
      }
      const serial = text(a, "serial_number") ?? "";
      if (!serialNumberValid(serial)) {
        return refuse(
          "pharma_serial_malformed",
          "a GS1 serial (AI 21) is 1–20 characters of the GS1 character set",
          { serialNumber: serial },
        );
      }
      const lot = await facts.get(PHARMA_ENTITY.lot, text(a, "pharma_lot_id"));
      if (lot === null || text(lot, "pharma_product_id") !== String(product["id"])) {
        return refuse(
          "pharma_serial_lot_mismatch",
          "the pack's batch is a batch of the pack's product",
        );
      }
      const receiptLotId = text(a, "receipt_lot_id");
      if (receiptLotId === null) {
        return refuse(
          "pharma_serial_receipt_required",
          "a pack is recorded when it is received: scan it into the receipt lot (receipt_lot_id), or receive it with a stock movement naming its serial",
        );
      }
      const rl = await facts.get(PHARMA_ENTITY.receiptLot, receiptLotId);
      if (rl === null) return null;
      if (text(rl, "pharma_lot_id") !== String(lot["id"])) {
        return refuse(
          "pharma_serial_lot_mismatch",
          "the pack's batch is the batch its receipt lot received",
          { receiptLotId },
        );
      }
      const gr = await facts.get("GoodsReceipt", text(rl, "goods_receipt_id"));
      if (gr !== null && text(gr, "status") !== "draft") {
        return refuse(
          "pharma_serial_document_locked",
          "this goods receipt is posted; scan packs into a receipt that is still a draft",
        );
      }
      const already = await facts.serialsBy("receipt_lot_id", receiptLotId);
      if (asUnits(already.length + 1) > units(rl["quantity"])) {
        return refuse(
          "pharma_serials_exceed_allocation",
          `this receipt lot received ${renderUnits(units(rl["quantity"]), QTY_SCALE)} packs and ${already.length.toString()} are already scanned`,
          {
            receiptLotId,
            quantity: renderUnits(units(rl["quantity"]), QTY_SCALE),
            scanned: already.length,
          },
        );
      }
      return null;
    }
    if (b === null) return null;
    const reReceipt = await reReceiptRefusal(facts, input.id, b, a);
    if (reReceipt !== null && reReceipt !== "allowed") return reReceipt;
    for (const f of PACK_IDENTITY) {
      if (f === "receipt_lot_id" && reReceipt === "allowed") continue;
      if (text(a, f) !== text(b, f)) {
        return refuse("pharma_serial_identity_fixed", `a pack's ${f} is fixed once recorded`, {
          field: f,
        });
      }
    }
    const status = text(b, "status") ?? "expected";
    const fromShipmentLot = text(b, "shipment_lot_id");
    const toShipmentLot = text(a, "shipment_lot_id");
    if (fromShipmentLot !== toShipmentLot) {
      if (fromShipmentLot !== null) {
        const sl = await facts.get(PHARMA_ENTITY.shipmentLot, fromShipmentLot);
        const shipment = await facts.get("Shipment", text(sl, "shipment_id"));
        if (
          status !== "picked" ||
          (shipment !== null && !OPEN_SHIPMENT_STATES.has(text(shipment, "state") ?? "pending"))
        ) {
          return refuse(
            "pharma_serial_document_locked",
            "this pack has left on its shipment; the shipment it carried is a record",
            { status },
          );
        }
      }
      if (toShipmentLot !== null) {
        if (status !== "in_stock" && !(status === "picked" && fromShipmentLot !== null)) {
          return refuse(
            "pharma_serial_not_available",
            `this pack is ${status}; only a pack in stock is picked`,
            { status },
          );
        }
        const sl = await facts.get(PHARMA_ENTITY.shipmentLot, toShipmentLot);
        if (sl === null) return null;
        const shipment = await facts.get("Shipment", text(sl, "shipment_id"));
        if (shipment === null || !OPEN_SHIPMENT_STATES.has(text(shipment, "state") ?? "pending")) {
          return refuse(
            "pharma_serial_document_locked",
            "this shipment has left; pick onto an open shipment",
          );
        }
        if (text(sl, "pharma_lot_id") !== text(b, "pharma_lot_id")) {
          return refuse(
            "pharma_serial_lot_mismatch",
            "a pack is picked onto the shipment lot of its own batch",
          );
        }
        if (text(shipment, "warehouse_id") !== text(b, "warehouse_id")) {
          return refuse(
            "pharma_serial_not_available",
            "this pack is in another warehouse than the shipment ships from",
            {
              packWarehouseId: text(b, "warehouse_id"),
              shipmentWarehouseId: text(shipment, "warehouse_id"),
            },
          );
        }
        const picked = (await facts.serialsBy("shipment_lot_id", toShipmentLot)).filter(
          (s) => String(s["id"]) !== input.id,
        );
        if (asUnits(picked.length + 1) > units(sl["quantity"])) {
          return refuse(
            "pharma_serials_exceed_allocation",
            `this shipment lot ships ${renderUnits(units(sl["quantity"]), QTY_SCALE)} packs and ${picked.length.toString()} are already picked`,
            {
              shipmentLotId: toShipmentLot,
              quantity: renderUnits(units(sl["quantity"]), QTY_SCALE),
              scanned: picked.length,
            },
          );
        }
      }
    }
    const fromReturn = text(b, "pharma_return_id");
    const toReturn = text(a, "pharma_return_id");
    if (fromReturn !== toReturn) {
      const ret = await facts.get(PHARMA_ENTITY.return, toReturn ?? fromReturn);
      if (ret !== null && text(ret, "state") !== "quarantined") {
        return refuse(
          "pharma_serial_document_locked",
          "this return is decided; the packs it took back are a record",
        );
      }
      if (fromReturn !== null && status !== "returned") {
        return refuse(
          "pharma_serial_document_locked",
          `this pack is ${status}; it is no longer on the return`,
          { status },
        );
      }
      if (toReturn !== null) {
        if (status !== "shipped" || fromReturn !== null) {
          return refuse(
            "pharma_serial_not_available",
            `this pack is ${status}; only a pack shipped to a customer comes back on a return`,
            { status },
          );
        }
        if (ret === null) return null;
        if (
          text(ret, "pharma_lot_id") !== text(b, "pharma_lot_id") ||
          text(ret, "account_id") !== text(b, "account_id")
        ) {
          return refuse(
            "pharma_serial_return_mismatch",
            "a returned pack is of the return's batch and was shipped to the customer returning it",
          );
        }
        const on = (await facts.serialsBy("pharma_return_id", toReturn)).filter(
          (s) => String(s["id"]) !== input.id,
        );
        if (asUnits(on.length + 1) > units(ret["quantity"])) {
          return refuse(
            "pharma_serials_exceed_allocation",
            `this return takes back ${renderUnits(units(ret["quantity"]), QTY_SCALE)} packs and ${on.length.toString()} are already scanned`,
            {
              pharmaReturnId: toReturn,
              quantity: renderUnits(units(ret["quantity"]), QTY_SCALE),
              scanned: on.length,
            },
          );
        }
      }
    }
    return null;
  };
}

/**
 * Whether a write moves a pack off a cancelled goods receipt onto a draft one (ADR-0562): the one change
 * of `receipt_lot_id` allowed. A cancelled receipt's packs are `expected` again, and one serial is one
 * pack for good, so the goods arriving again are scanned by naming the new receipt lot on the pack
 * already on record. Null when the write does not change the receipt lot; `"allowed"` when it may;
 * a refusal otherwise.
 */
export async function reReceiptRefusal(
  facts: Facts,
  packId: string | null,
  b: EntityRecord,
  a: EntityRecord,
): Promise<WriteGuardBlock | "allowed" | null> {
  const from = text(b, "receipt_lot_id");
  const to = text(a, "receipt_lot_id");
  if (from === to || from === null || to === null) return null;
  const fromGr = await facts.get(
    "GoodsReceipt",
    text(await facts.get(PHARMA_ENTITY.receiptLot, from), "goods_receipt_id"),
  );
  if (text(fromGr, "status") !== "cancelled" || text(b, "status") !== "expected") {
    return refuse(
      "pharma_serial_identity_fixed",
      "a pack's receipt_lot_id is fixed once recorded, unless its goods receipt was cancelled",
      { field: "receipt_lot_id" },
    );
  }
  const rl = await facts.get(PHARMA_ENTITY.receiptLot, to);
  if (rl === null) return null; // the reference check names a missing receipt lot
  if (text(rl, "pharma_lot_id") !== text(b, "pharma_lot_id")) {
    return refuse(
      "pharma_serial_lot_mismatch",
      "the pack's batch is the batch its receipt lot received",
      { receiptLotId: to },
    );
  }
  const gr = await facts.get("GoodsReceipt", text(rl, "goods_receipt_id"));
  if (gr !== null && text(gr, "status") !== "draft") {
    return refuse(
      "pharma_serial_document_locked",
      "this goods receipt is posted; scan packs into a receipt that is still a draft",
    );
  }
  const already = (await facts.serialsBy("receipt_lot_id", to)).filter(
    (s) => String(s["id"]) !== packId,
  );
  if (asUnits(already.length + 1) > units(rl["quantity"])) {
    return refuse(
      "pharma_serials_exceed_allocation",
      `this receipt lot received ${renderUnits(units(rl["quantity"]), QTY_SCALE)} packs and ${already.length.toString()} are already scanned`,
      {
        receiptLotId: to,
        quantity: renderUnits(units(rl["quantity"]), QTY_SCALE),
        scanned: already.length,
      },
    );
  }
  return "allowed";
}

/** A receipt lot, shipment lot or return carrying packs keeps a quantity at least what they cover. */
function allocationGuard(): WriteGuard {
  return async (input) => {
    const link =
      input.entity === PHARMA_ENTITY.receiptLot
        ? "receipt_lot_id"
        : input.entity === PHARMA_ENTITY.shipmentLot
          ? "shipment_lot_id"
          : input.entity === PHARMA_ENTITY.return
            ? "pharma_return_id"
            : null;
    if (
      link === null ||
      input.id === null ||
      input.operation === "create" ||
      input.operation === "transition"
    )
      return null;
    const facts = new Facts(input.store, input.tenantId);
    const attached = await facts.serialsBy(link, input.id);
    if (attached.length === 0) return null;
    if (input.operation === "delete") {
      return refuse(
        "pharma_serials_attached",
        `${attached.length.toString()} scanned packs name this record; take them off it first`,
        {
          scanned: attached.length,
        },
      );
    }
    const lotChanged = text(input.after, "pharma_lot_id") !== text(input.before, "pharma_lot_id");
    if (lotChanged || units(input.after["quantity"]) < asUnits(attached.length)) {
      return refuse(
        "pharma_serials_attached",
        `${attached.length.toString()} scanned packs name this record; its batch stays and its quantity covers them`,
        { scanned: attached.length },
      );
    }
    return null;
  };
}

/** A posted goods receipt being cancelled (ADR-0562): the one way a receipt's stock is taken back. */
export function receiptCancelled(input: {
  readonly operation: string;
  readonly before: EntityRecord | null;
  readonly after: EntityRecord;
}): boolean {
  return (
    input.operation !== "delete" &&
    text(input.before, "status") === "posted" &&
    text(input.after, "status") === "cancelled"
  );
}

/** An open shipment being cancelled (ADR-0562): nothing on it leaves, so what was picked onto it goes back. */
function shipmentCancelled(input: {
  readonly operation: string;
  readonly before: EntityRecord | null;
  readonly after: EntityRecord;
}): boolean {
  return (
    input.operation !== "delete" &&
    input.operation !== "create" &&
    OPEN_SHIPMENT_STATES.has(text(input.before, "state") ?? "pending") &&
    text(input.after, "state") === "cancelled"
  );
}

/** The refusal a goods receipt's cancellation answers, shared with the logistic-unit rules (ADR-0562). */
export function receiptNotReversible(
  detail: string,
  facts: Readonly<Record<string, unknown>>,
): WriteGuardBlock {
  return refuse("pharma_receipt_not_reversible", detail, facts);
}

/**
 * Cancelling a posted receipt takes its packs back out of stock (ADR-0562), which is honest only while
 * every pack it received is still in stock where it put it: a pack since picked, shipped, returned,
 * decommissioned or transferred has a history the cancellation cannot undo, so the cancellation is
 * refused naming the first such pack — before anything is written, and never by skipping it.
 */
async function receiptPacksRefusal(
  facts: Facts,
  goodsReceiptId: string,
  warehouseId: string | null,
): Promise<WriteGuardBlock | null> {
  for (const rl of await all(facts.store, facts.tenantId, PHARMA_ENTITY.receiptLot, [
    eq("goods_receipt_id", goodsReceiptId),
  ])) {
    for (const s of await facts.serialsBy("receipt_lot_id", String(rl["id"]))) {
      const status = text(s, "status") ?? "expected";
      // A pack still `expected` was never put in stock by this receipt: there is nothing to take back.
      if (status === "expected") continue;
      const here = text(s, "warehouse_id") === warehouseId;
      if (status !== "in_stock" || !here || text(s, "shipment_lot_id") !== null) {
        return receiptNotReversible(
          status !== "in_stock"
            ? `pack ${text(s, "serial_number") ?? "?"} this receipt received is ${status}; the receipt is cancelled only while every pack it received is still in stock — undo what moved it first`
            : `pack ${text(s, "serial_number") ?? "?"} this receipt received is now in another warehouse; transfer it back before cancelling the receipt`,
          {
            goodsReceiptId,
            serialNumber: text(s, "serial_number"),
            status,
            warehouseId: text(s, "warehouse_id"),
          },
        );
      }
    }
  }
  return null;
}

/** The documents that move packs post only when every unit is a pack on record. */
function documentGuard(): WriteGuard {
  return async (input) => {
    const facts = new Facts(input.store, input.tenantId);
    if (
      input.entity === "GoodsReceipt" &&
      input.id !== null &&
      entered(input, "status", "posted")
    ) {
      for (const rl of await all(facts.store, facts.tenantId, PHARMA_ENTITY.receiptLot, [
        eq("goods_receipt_id", input.id),
      ])) {
        const lot = await facts.get(PHARMA_ENTITY.lot, text(rl, "pharma_lot_id"));
        const product = await facts.productOfLot(lot);
        if (!serialTracked(product) || product === null) continue;
        const scanned = (await facts.serialsBy("receipt_lot_id", String(rl["id"]))).filter(
          (s) => text(s, "status") === "expected",
        );
        const counted = countRefusal(
          `receipt lot ${text(lot, "lot_number") ?? "?"}`,
          units(rl["quantity"]),
          scanned.length,
          {
            receiptLotId: String(rl["id"]),
          },
        );
        if (counted !== null) return counted;
        const identity = await traceIdentityRefusal(
          facts,
          product,
          text(input.after, "warehouse_id"),
          null,
        );
        if (identity !== null) return identity;
      }
      return null;
    }
    if (input.entity === "GoodsReceipt" && input.id !== null && receiptCancelled(input)) {
      return receiptPacksRefusal(
        facts,
        input.id,
        text(input.before, "warehouse_id") ?? text(input.after, "warehouse_id"),
      );
    }
    if (input.entity === "Shipment" && input.id !== null && entered(input, "state", "shipped")) {
      const order = await facts.get("SalesOrder", text(input.after, "sales_order_id"));
      for (const sl of await all(facts.store, facts.tenantId, PHARMA_ENTITY.shipmentLot, [
        eq("shipment_id", input.id),
      ])) {
        const lot = await facts.get(PHARMA_ENTITY.lot, text(sl, "pharma_lot_id"));
        const product = await facts.productOfLot(lot);
        if (!serialTracked(product) || product === null) continue;
        const picked = (await facts.serialsBy("shipment_lot_id", String(sl["id"]))).filter(
          (s) => text(s, "status") === "picked",
        );
        const counted = countRefusal(
          `shipment lot ${text(lot, "lot_number") ?? "?"}`,
          units(sl["quantity"]),
          picked.length,
          {
            shipmentLotId: String(sl["id"]),
          },
        );
        if (counted !== null) return counted;
        const identity = await traceIdentityRefusal(
          facts,
          product,
          text(input.after, "warehouse_id"),
          {
            field: "account_id",
            id: text(order, "account_id"),
            label: "the customer",
          },
        );
        if (identity !== null) return identity;
      }
      return null;
    }
    if (input.entity === PHARMA_ENTITY.return && input.id !== null) {
      const to = enteredAny(input, "state", RETURN_DECISIONS);
      if (to === null) return null;
      const lot = await facts.get(PHARMA_ENTITY.lot, text(input.after, "pharma_lot_id"));
      const product = await facts.productOfLot(lot);
      if (!serialTracked(product) || product === null) return null;
      const scanned = (await facts.serialsBy("pharma_return_id", input.id)).filter(
        (s) => text(s, "status") === "returned",
      );
      const counted = countRefusal("this return", units(input.after["quantity"]), scanned.length, {
        pharmaReturnId: input.id,
      });
      if (counted !== null) return counted;
      return traceIdentityRefusal(
        facts,
        product,
        text(input.after, "quarantine_warehouse_id"),
        to === "returned_to_supplier"
          ? { field: "vendor_id", id: text(lot, "supplier_id"), label: "the batch's supplier" }
          : null,
      );
    }
    return null;
  };
}

/** Which state a directly written movement needs its packs in, and in which warehouse. */
const MOVEMENT_PRECONDITION: Readonly<
  Record<string, { readonly from: ReadonlySet<string> | "new"; readonly here: boolean }>
> = Object.freeze({
  receipt: { from: "new", here: false },
  return: { from: new Set(["shipped"]), here: false },
  issue: { from: new Set(["in_stock"]), here: true },
  sample_disbursement: { from: new Set(["in_stock"]), here: true },
  destruction: { from: new Set(["in_stock", "returned"]), here: true },
  transfer_out: { from: new Set(["in_stock"]), here: true },
  transfer_in: { from: new Set(["in_stock"]), here: false },
});

/** A stock movement of a serial-tracked medicine names packs that are where it says they are. */
function movementGuard(): WriteGuard {
  return async (input) => {
    if (input.entity !== "StockMovement" || input.operation !== "create") return null;
    const m = input.after;
    const facts = new Facts(input.store, input.tenantId);
    const product = await facts.productForItem(text(m, "item_id"));
    if (!serialTracked(product) || product === null) return null;
    const type = text(m, "movement_type") ?? "";
    const rule = MOVEMENT_PRECONDITION[type];
    if (rule === undefined) {
      return refuse(
        "pharma_serial_movement_unsupported",
        `a serialised pack is received, returned, transferred, issued, disbursed as a sample or destroyed; a '${type}' of one is not recorded`,
        { movementType: type },
      );
    }
    const lotNumber = text(m, "lot_number");
    const lot =
      lotNumber === null
        ? null
        : ((
            await all(facts.store, facts.tenantId, PHARMA_ENTITY.lot, [
              eq("pharma_product_id", String(product["id"])),
              eq("lot_number", lotNumber),
            ])
          )[0] ?? null);
    if (lot === null) return null; // ADR-0533's movement guard names the missing batch.
    const warehouseId = text(m, "warehouse_id");
    for (const serial of serialsOf(m["serial_numbers"])) {
      if (!serialNumberValid(serial)) {
        return refuse(
          "pharma_serial_malformed",
          "a GS1 serial (AI 21) is 1–20 characters of the GS1 character set",
          { serialNumber: serial },
        );
      }
      const pack = await facts.serial(String(product["id"]), serial);
      if (rule.from === "new") {
        if (pack !== null) {
          return refuse(
            "pharma_serial_already_registered",
            `pack ${serial} of this product is already on record (${text(pack, "status") ?? "?"})`,
            {
              serialNumber: serial,
              status: text(pack, "status"),
            },
          );
        }
        continue;
      }
      if (pack === null) {
        return refuse(
          "pharma_serial_unknown",
          `pack ${serial} of this product was never received here`,
          { serialNumber: serial },
        );
      }
      if (text(pack, "pharma_lot_id") !== String(lot["id"])) {
        return refuse(
          "pharma_serial_lot_mismatch",
          `pack ${serial} is of another batch than ${lotNumber ?? "?"}`,
          { serialNumber: serial },
        );
      }
      const status = text(pack, "status") ?? "expected";
      if (!rule.from.has(status)) {
        return refuse(
          "pharma_serial_not_available",
          `pack ${serial} is ${status}; a '${type}' of it is refused`,
          {
            serialNumber: serial,
            status,
            movementType: type,
          },
        );
      }
      if (rule.here && text(pack, "warehouse_id") !== warehouseId) {
        return refuse("pharma_serial_not_available", `pack ${serial} is in another warehouse`, {
          serialNumber: serial,
          status,
        });
      }
    }
    // A transfer between this distributor's own warehouses is not reported, so needs no GLN.
    if (type !== "transfer_out" && type !== "transfer_in")
      return traceIdentityRefusal(facts, product, warehouseId, null);
    return null;
  };
}

/** The guards, in the order they are asked. Wired after ADR-0533's own. */
export function pharmaSerialisationGuards(
  _config: PharmaSerialisationConfig = {},
): readonly WriteGuard[] {
  return [
    masterDataGuard(),
    packSerialGuard(),
    allocationGuard(),
    documentGuard(),
    movementGuard(),
  ];
}

// ---- effects ------------------------------------------------------------------------------------

function nowIso(config: PharmaSerialisationConfig): string {
  return (config.clock?.now() ?? new Date()).toISOString();
}

async function move(
  input: WriteEffectInput,
  config: PharmaSerialisationConfig,
  id: string,
  patch: EntityRecord,
): Promise<void> {
  const by = attributedToTrigger(input.after)["updated_by"];
  await input.store.update(input.tenantId, SERIAL_ENTITY.serial, id, {
    ...patch,
    updated_at: nowIso(config),
    ...(by !== undefined ? { updated_by: by } : {}),
  });
}

const DECOMMISSION_BY_MOVEMENT: Readonly<Record<string, string>> = Object.freeze({
  issue: "issued",
  sample_disbursement: "sample",
  destruction: "destroyed",
});

/** The pack-moving half: what each document's state change does to the packs it names. */
function serialStateEffect(config: PharmaSerialisationConfig): WriteEffect {
  return async (input) => {
    const facts = new Facts(input.store, input.tenantId);
    const a = input.after;
    const ref = (entity: string, id: string): string => `${entity}:${id}`;
    // A pack picked, unpicked, returned or taken back off a return: the client set the link.
    if (
      input.entity === SERIAL_ENTITY.serial &&
      input.operation === "update" &&
      input.before !== null &&
      input.id !== null
    ) {
      const b = input.before;
      if (text(b, "shipment_lot_id") !== text(a, "shipment_lot_id")) {
        await move(input, config, input.id, {
          status: text(a, "shipment_lot_id") === null ? "in_stock" : "picked",
        });
      }
      if (text(b, "pharma_return_id") !== text(a, "pharma_return_id")) {
        const ret = await facts.get(PHARMA_ENTITY.return, text(a, "pharma_return_id"));
        await move(
          input,
          config,
          input.id,
          ret === null
            ? { status: "shipped", warehouse_id: null }
            : {
                status: "returned",
                warehouse_id: text(ret, "quarantine_warehouse_id"),
                last_event_ref: ref(PHARMA_ENTITY.return, String(ret["id"])),
              },
        );
      }
      return;
    }
    if (
      input.entity === "GoodsReceipt" &&
      input.id !== null &&
      entered(input, "status", "posted")
    ) {
      for (const rl of await all(facts.store, facts.tenantId, PHARMA_ENTITY.receiptLot, [
        eq("goods_receipt_id", input.id),
      ])) {
        for (const s of await facts.serialsBy("receipt_lot_id", String(rl["id"]))) {
          if (text(s, "status") !== "expected") continue;
          await move(input, config, String(s["id"]), {
            status: "in_stock",
            warehouse_id: text(a, "warehouse_id"),
            last_event_ref: ref("GoodsReceipt", input.id),
          });
        }
      }
      return;
    }
    if (input.entity === "GoodsReceipt" && input.id !== null && receiptCancelled(input)) {
      // The receipt did not happen: its packs leave stock and are, again, what the supplier said it
      // sent. They stay on record, scanned into the cancelled receipt's lots (ADR-0562).
      for (const rl of await all(facts.store, facts.tenantId, PHARMA_ENTITY.receiptLot, [
        eq("goods_receipt_id", input.id),
      ])) {
        for (const s of await facts.serialsBy("receipt_lot_id", String(rl["id"]))) {
          if (text(s, "status") !== "in_stock") continue;
          await move(input, config, String(s["id"]), {
            status: "expected",
            warehouse_id: null,
            last_event_ref: ref("GoodsReceipt", input.id),
          });
        }
      }
      return;
    }
    if (input.entity === "Shipment" && input.id !== null && shipmentCancelled(input)) {
      // Nothing on a cancelled shipment leaves: every pack picked onto it, by hand or in a unit, goes
      // back in stock off it (ADR-0562). A unit's own effect clears the unit; both skip a pack already back.
      for (const sl of await all(facts.store, facts.tenantId, PHARMA_ENTITY.shipmentLot, [
        eq("shipment_id", input.id),
      ])) {
        for (const s of await facts.serialsBy("shipment_lot_id", String(sl["id"]))) {
          if (text(s, "status") !== "picked") continue;
          await move(input, config, String(s["id"]), {
            status: "in_stock",
            shipment_lot_id: null,
            last_event_ref: ref("Shipment", input.id),
          });
        }
      }
      return;
    }
    if (input.entity === "Shipment" && input.id !== null && entered(input, "state", "shipped")) {
      const order = await facts.get("SalesOrder", text(a, "sales_order_id"));
      for (const sl of await all(facts.store, facts.tenantId, PHARMA_ENTITY.shipmentLot, [
        eq("shipment_id", input.id),
      ])) {
        for (const s of await facts.serialsBy("shipment_lot_id", String(sl["id"]))) {
          if (text(s, "status") !== "picked") continue;
          await move(input, config, String(s["id"]), {
            status: "shipped",
            warehouse_id: null,
            account_id: text(order, "account_id"),
            last_event_ref: ref("Shipment", input.id),
          });
        }
      }
      return;
    }
    if (input.entity === PHARMA_ENTITY.return && input.id !== null) {
      const to = enteredAny(input, "state", RETURN_DECISIONS);
      if (to === null) return;
      for (const s of await facts.serialsBy("pharma_return_id", input.id)) {
        if (text(s, "status") !== "returned") continue;
        await move(
          input,
          config,
          String(s["id"]),
          to === "restocked"
            ? { status: "in_stock", last_event_ref: ref(PHARMA_ENTITY.return, input.id) }
            : {
                status: "decommissioned",
                decommission_reason: to === "destroyed" ? "destroyed" : "returned_to_supplier",
                last_event_ref: ref(PHARMA_ENTITY.return, input.id),
              },
        );
      }
      return;
    }
    if (
      input.entity === PHARMA_ENTITY.recall &&
      input.id !== null &&
      entered(input, "state", "initiated")
    ) {
      for (const link of await all(facts.store, facts.tenantId, PHARMA_ENTITY.recallLot, [
        eq("recall_id", input.id),
      ])) {
        for (const s of await facts.serialsBy("pharma_lot_id", text(link, "pharma_lot_id") ?? "")) {
          const status = text(s, "status");
          if (status !== "in_stock" && status !== "picked" && status !== "returned") continue;
          await move(input, config, String(s["id"]), {
            status: "decommissioned",
            decommission_reason: "recalled",
            shipment_lot_id: null,
            last_event_ref: ref(PHARMA_ENTITY.recall, input.id),
          });
        }
      }
      return;
    }
    if (input.entity === "StockMovement" && input.operation === "create" && input.id !== null) {
      const product = await facts.productForItem(text(a, "item_id"));
      if (!serialTracked(product) || product === null) return;
      const type = text(a, "movement_type") ?? "";
      const lotNumber = text(a, "lot_number");
      const lot =
        lotNumber === null
          ? null
          : ((
              await all(facts.store, facts.tenantId, PHARMA_ENTITY.lot, [
                eq("pharma_product_id", String(product["id"])),
                eq("lot_number", lotNumber),
              ])
            )[0] ?? null);
      if (lot === null) return;
      const warehouseId = text(a, "warehouse_id");
      const at = ref("StockMovement", input.id);
      for (const serial of serialsOf(a["serial_numbers"])) {
        if (type === "receipt") {
          await input.store.create(input.tenantId, SERIAL_ENTITY.serial, {
            pharma_product_id: String(product["id"]),
            serial_number: serial,
            pharma_lot_id: String(lot["id"]),
            status: "in_stock",
            warehouse_id: warehouseId,
            last_event_ref: at,
            created_at: nowIso(config),
            updated_at: nowIso(config),
            ...attributedToTrigger(a),
          });
          continue;
        }
        const pack = await facts.serial(String(product["id"]), serial);
        if (pack === null) continue;
        const id = String(pack["id"]);
        if (type === "return")
          await move(input, config, id, {
            status: "returned",
            warehouse_id: warehouseId,
            last_event_ref: at,
          });
        else if (type === "transfer_out") {
          const dest = text(a, "destination_warehouse_id");
          if (dest !== null)
            await move(input, config, id, { warehouse_id: dest, last_event_ref: at });
        } else if (type === "transfer_in")
          await move(input, config, id, { warehouse_id: warehouseId, last_event_ref: at });
        else {
          const reason = DECOMMISSION_BY_MOVEMENT[type];
          if (reason !== undefined)
            await move(input, config, id, {
              status: "decommissioned",
              decommission_reason: reason,
              last_event_ref: at,
            });
        }
      }
    }
  };
}

export function pharmaSerialisationEffects(
  config: PharmaSerialisationConfig = {},
): readonly WriteEffect[] {
  return [serialStateEffect(config)];
}

// ---- what a write reports -----------------------------------------------------------------------

/**
 * The supply-chain events a distributor reports, in the words every scheme shares. `aggregate` and
 * `disaggregate` are a case or pallet being closed and reopened (ADR-0555): its packing and unpacking,
 * reported where the scheme has a word for it.
 */
export const SUPPLY_CHAIN_EVENT_KINDS = [
  "receive",
  "dispatch",
  "return_receive",
  "return_dispatch",
  "decommission",
  "aggregate",
  "disaggregate",
] as const;
export type SupplyChainEventKind = (typeof SUPPLY_CHAIN_EVENT_KINDS)[number];

export interface SupplyChainPack {
  readonly gtin: string;
  readonly companyPrefixLength: number | null;
  readonly serial: string;
  readonly lotNumber: string;
  readonly expiresOn: string | null;
}

export interface SupplyChainGln {
  readonly gln: string;
  readonly companyPrefixLength: number;
}

export interface SupplyChainEvent {
  readonly kind: SupplyChainEventKind;
  /** Unique per tenant and kind: the document and, where one write moves packs at several places, the place. */
  readonly dedupeKey: string;
  readonly occurredAt: string;
  readonly sourceEntity: string;
  readonly sourceId: string;
  /** A document number a scheme can carry as a business transaction (the shipment, the receipt). */
  readonly reference: string | null;
  readonly warehouseId: string;
  /** The place the event happened, or null when the warehouse has no GLN on record. */
  readonly location: (SupplyChainGln & { readonly market: string }) | null;
  /** The other side: the customer shipped to or returning, the supplier returned to. */
  readonly partner: SupplyChainGln | null;
  readonly decommissionReason: string | null;
  readonly packs: readonly SupplyChainPack[];
  /**
   * Cases and pallets (SSCC), cases before their pallet. An `aggregate` or `disaggregate` carries the one
   * unit closed or reopened (ADR-0555); a goods receipt's `receive` carries the units received on it, as
   * observed at the dock; a shipment's `dispatch` carries only units loaded before closing a unit was
   * what reported its packing (ADR-0549's units, still open when loaded). Absent otherwise.
   */
  readonly aggregations?: readonly SupplyChainAggregation[];
}

/** One logistic unit (GS1 SSCC) on a dispatch, and what it directly holds (ADR-0549). */
export interface SupplyChainAggregation {
  readonly sscc: string;
  readonly companyPrefixLength: number | null;
  readonly level: string;
  /** The pallet this case is on, or null for a top-level unit. */
  readonly parentSscc: string | null;
  /** The packs directly in this unit, as `gtin|serial` keys matching the event's packs. */
  readonly packKeys: readonly string[];
  /** The SSCCs of the cases directly on this pallet. */
  readonly childSsccs: readonly string[];
  /**
   * Those cases with their company-prefix lengths, for an event that names a case without reporting it
   * as a unit of its own (a pallet closed over cases closed earlier, ADR-0555). Absent when every case
   * in `childSsccs` is itself one of the event's aggregations.
   */
  readonly childUnits?: readonly SupplyChainUnitRef[];
}

/** A case or pallet named by its SSCC and the length of its GS1 company prefix. */
export interface SupplyChainUnitRef {
  readonly sscc: string;
  readonly companyPrefixLength: number | null;
}

function prefixLength(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isInteger(n) && n >= 6 && n <= 12 ? n : null;
}

async function glnOf(party: EntityRecord | null): Promise<SupplyChainGln | null> {
  const gln = text(party, "gln");
  const len = prefixLength(party?.["gs1_company_prefix_length"]);
  return gln === null || len === null ? null : { gln, companyPrefixLength: len };
}

/** Packs as a scheme names them: GTIN, serial, batch and expiry. Only serial-tracked products' packs. */
export async function describeSupplyChainPacks(
  store: EntityStore,
  tenantId: string,
  serials: readonly EntityRecord[],
): Promise<SupplyChainPack[]> {
  const facts = new Facts(store, tenantId);
  const packs: SupplyChainPack[] = [];
  for (const s of serials) {
    const product = await facts.get(PHARMA_ENTITY.product, text(s, "pharma_product_id"));
    const lot = await facts.get(PHARMA_ENTITY.lot, text(s, "pharma_lot_id"));
    if (!serialTracked(product) || product === null || lot === null) continue;
    packs.push({
      gtin: normaliseGtin(text(product, "gtin") ?? ""),
      companyPrefixLength: prefixLength(product["gs1_company_prefix_length"]),
      serial: text(s, "serial_number") ?? "",
      lotNumber: text(lot, "lot_number") ?? "",
      expiresOn: day(lot["expires_on"]),
    });
  }
  return packs;
}

/** A warehouse's GLN and market, or null when it has no `TrackTraceLocation` that names both. */
export async function describeSupplyChainLocation(
  store: EntityStore,
  tenantId: string,
  warehouseId: string,
): Promise<(SupplyChainGln & { readonly market: string }) | null> {
  const loc = await new Facts(store, tenantId).location(warehouseId);
  const gln = await glnOf(loc);
  return gln === null || text(loc, "market") === null
    ? null
    : { ...gln, market: (text(loc, "market") ?? "").toUpperCase() };
}

/**
 * The events a write produced, read **after** the pack-moving effect ran in the same transaction —
 * so the serving layer, whose effect runs after the runtime's, sees each pack where it now is. A pack
 * is identified by the link the document holds (its receipt lot, shipment lot, return, the serials a
 * movement names, the recall that decommissioned it), never by its status, so a pack the same write
 * moved twice is not counted twice. Only serial-tracked products' packs appear; a write moving none
 * answers no event.
 */
export async function pharmaSupplyChainEvents(
  input: WriteEffectInput,
  config: PharmaSerialisationConfig = {},
): Promise<readonly SupplyChainEvent[]> {
  const facts = new Facts(input.store, input.tenantId);
  const a = input.after;
  const occurred = a["occurred_at"];
  const at =
    input.entity === "StockMovement" &&
    typeof occurred === "string" &&
    !Number.isNaN(Date.parse(occurred))
      ? new Date(occurred).toISOString()
      : nowIso(config);
  const out: SupplyChainEvent[] = [];

  async function push(
    kind: SupplyChainEventKind,
    sourceEntity: string,
    sourceId: string,
    warehouseId: string | null,
    partner: SupplyChainGln | null,
    serials: readonly EntityRecord[],
    extra: {
      readonly reference?: string | null;
      readonly reason?: string | null;
      readonly suffix?: string;
    } = {},
  ): Promise<void> {
    if (warehouseId === null || serials.length === 0) return;
    const packs = await describeSupplyChainPacks(facts.store, facts.tenantId, serials);
    if (packs.length === 0) return;
    const location = await describeSupplyChainLocation(facts.store, facts.tenantId, warehouseId);
    out.push({
      kind,
      dedupeKey: `${kind}:${sourceEntity}:${sourceId}${extra.suffix !== undefined ? `:${extra.suffix}` : ""}`,
      occurredAt: at,
      sourceEntity,
      sourceId,
      reference: extra.reference ?? null,
      warehouseId,
      location,
      partner,
      decommissionReason: extra.reason ?? null,
      packs,
    });
  }

  if (input.entity === "GoodsReceipt" && input.id !== null && entered(input, "status", "posted")) {
    const serials: EntityRecord[] = [];
    for (const rl of await all(facts.store, facts.tenantId, PHARMA_ENTITY.receiptLot, [
      eq("goods_receipt_id", input.id),
    ])) {
      serials.push(...(await facts.serialsBy("receipt_lot_id", String(rl["id"]))));
    }
    const po = await facts.get("PurchaseOrder", text(a, "purchase_order_id"));
    const supplier = await glnOf(await facts.party("vendor_id", text(po, "vendor_id")));
    await push("receive", "GoodsReceipt", input.id, text(a, "warehouse_id"), supplier, serials, {
      reference: text(a, "grn_number") ?? input.id,
    });
  } else if (
    input.entity === "Shipment" &&
    input.id !== null &&
    entered(input, "state", "shipped")
  ) {
    const order = await facts.get("SalesOrder", text(a, "sales_order_id"));
    const serials: EntityRecord[] = [];
    for (const sl of await all(facts.store, facts.tenantId, PHARMA_ENTITY.shipmentLot, [
      eq("shipment_id", input.id),
    ])) {
      serials.push(...(await facts.serialsBy("shipment_lot_id", String(sl["id"]))));
    }
    const customer = await glnOf(await facts.party("account_id", text(order, "account_id")));
    await push("dispatch", "Shipment", input.id, text(a, "warehouse_id"), customer, serials, {
      reference: text(a, "shipment_number") ?? input.id,
    });
  } else if (input.entity === PHARMA_ENTITY.return && input.id !== null) {
    const to = enteredAny(input, "state", RETURN_DECISIONS);
    if (to !== null) {
      const serials = await facts.serialsBy("pharma_return_id", input.id);
      const warehouseId = text(a, "quarantine_warehouse_id");
      const customer = await glnOf(await facts.party("account_id", text(a, "account_id")));
      const reference = text(a, "return_number") ?? input.id;
      await push("return_receive", PHARMA_ENTITY.return, input.id, warehouseId, customer, serials, {
        reference,
      });
      if (to === "destroyed") {
        await push("decommission", PHARMA_ENTITY.return, input.id, warehouseId, null, serials, {
          reference,
          reason: "destroyed",
        });
      } else if (to === "returned_to_supplier") {
        const lot = await facts.get(PHARMA_ENTITY.lot, text(a, "pharma_lot_id"));
        const supplier = await glnOf(await facts.party("vendor_id", text(lot, "supplier_id")));
        await push(
          "return_dispatch",
          PHARMA_ENTITY.return,
          input.id,
          warehouseId,
          supplier,
          serials,
          { reference },
        );
      }
    }
  } else if (
    input.entity === PHARMA_ENTITY.recall &&
    input.id !== null &&
    entered(input, "state", "initiated")
  ) {
    const byWarehouse = new Map<string, EntityRecord[]>();
    for (const s of await facts.serialsBy(
      "last_event_ref",
      `${PHARMA_ENTITY.recall}:${input.id}`,
    )) {
      const w = text(s, "warehouse_id");
      if (w === null) continue;
      byWarehouse.set(w, [...(byWarehouse.get(w) ?? []), s]);
    }
    for (const [w, serials] of byWarehouse) {
      await push("decommission", PHARMA_ENTITY.recall, input.id, w, null, serials, {
        reference: text(a, "recall_number") ?? input.id,
        reason: "recalled",
        suffix: w,
      });
    }
  } else if (
    input.entity === "StockMovement" &&
    input.operation === "create" &&
    input.id !== null
  ) {
    const product = await facts.productForItem(text(a, "item_id"));
    if (serialTracked(product) && product !== null) {
      const type = text(a, "movement_type") ?? "";
      const serials: EntityRecord[] = [];
      for (const serial of serialsOf(a["serial_numbers"])) {
        const pack = await facts.serial(String(product["id"]), serial);
        if (pack !== null) serials.push(pack);
      }
      const warehouseId = text(a, "warehouse_id");
      const reference = text(a, "reference") ?? input.id;
      if (type === "receipt")
        await push("receive", "StockMovement", input.id, warehouseId, null, serials, { reference });
      else if (type === "return") {
        const accountId = serials.map((s) => text(s, "account_id")).find((x) => x !== null) ?? null;
        const customer = await glnOf(await facts.party("account_id", accountId));
        await push("return_receive", "StockMovement", input.id, warehouseId, customer, serials, {
          reference,
        });
      } else {
        const reason = DECOMMISSION_BY_MOVEMENT[type];
        if (reason !== undefined)
          await push("decommission", "StockMovement", input.id, warehouseId, null, serials, {
            reference,
            reason,
          });
      }
    }
  }
  return out;
}

export { Facts as PharmaSerialFacts };
