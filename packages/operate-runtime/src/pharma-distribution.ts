import { resolvedFields } from "@crossengin/kernel/ddl";
import type { Manifest } from "@crossengin/kernel/manifest";

import { gtinCheckDigitValid } from "./gs1.js";
import { movementDelta, QTY_SCALE, renderUnits, toUnits } from "./inventory.js";
import type { EntityRecord, EntityStore, ListFilter } from "./store.js";
import { attributedToTrigger, type WriteEffect, type WriteEffectInput } from "./write-effects.js";
import type { WriteGuard, WriteGuardBlock, WriteGuardInput } from "./write-guards.js";

/**
 * Good Distribution Practice for a pharmaceutical distributor, as guards and effects over the
 * `pack-erp-pharma` companions of the core entities (ADR-0533).
 *
 * Every rule is about one of five facts a distributor must be able to prove to a regulator: that a
 * batch was released by someone other than the person who received it; that what left was the
 * earliest-expiring released batch the customer could take; that the customer was licensed for it on
 * the day; that the price was not above the one registered for the market; and, when a batch is
 * recalled, which customers received how much of it.
 *
 * **Which writes these see.** Guards run on writes that pass the gateway — a person, an agent, or a
 * job through the system writer. The core document postings (a goods receipt, a shipment) write their
 * stock movements through the store and carry no lot, so for a pharmaceutical item the batch that
 * moved is recorded beside the document (`ReceiptLot`, `ShipmentLot`) and the document is refused
 * until those cover it. A batch's quantity in a warehouse is therefore derived from three sources: the
 * lot-naming movements written directly, the receipt lots of posted receipts and the shipment lots of
 * shipped shipments — never from `StockLevel`, which counts the item across every batch.
 *
 * **Wired only where the manifest has the pack's entities**, so a company not sold the pack is not
 * refused over them, and none of this reaches an item with no `PharmaProduct`.
 */

// ---- vocabulary -----------------------------------------------------------------------------------

export const PHARMA_ENTITY = Object.freeze({
  product: "PharmaProduct",
  registration: "ProductRegistration",
  lot: "PharmaLot",
  customer: "PharmaCustomer",
  licence: "CustomerLicence",
  storage: "PharmaStorageProfile",
  shipmentLot: "ShipmentLot",
  receiptLot: "ReceiptLot",
  controlledApproval: "ControlledDrugApproval",
  priceException: "PriceException",
  recall: "Recall",
  recallLot: "RecallLot",
  recallImpact: "RecallImpact",
  return: "PharmaReturn",
  excursion: "TemperatureExcursion",
  excursionLot: "ExcursionLot",
} as const);

/** Every refusal these rules answer, with its status. Keys are the codes a body carries. */
export const PHARMA_REFUSAL_STATUS = Object.freeze({
  pharma_item_tracking_mismatch: 422,
  pharma_gtin_invalid: 422,
  pharma_lot_product_mismatch: 422,
  pharma_lot_identity_fixed: 409,
  pharma_lot_dates_invalid: 422,
  pharma_lot_required: 422,
  pharma_lot_unknown: 422,
  pharma_lot_expiry_mismatch: 422,
  pharma_lot_not_released: 409,
  pharma_lot_expired: 409,
  pharma_lot_under_excursion: 409,
  pharma_lot_insufficient: 409,
  pharma_fefo_violation: 409,
  pharma_shelf_life_insufficient: 409,
  pharma_storage_class_unsupported: 422,
  pharma_controlled_storage_required: 422,
  pharma_return_not_quarantined: 422,
  pharma_quarantine_location: 409,
  pharma_licence_missing: 409,
  pharma_controlled_not_authorised: 409,
  pharma_controlled_approval_required: 409,
  pharma_registration_missing: 409,
  pharma_customer_market_unknown: 422,
  pharma_price_above_registered: 422,
  pharma_price_currency_mismatch: 422,
  pharma_shipment_warehouse_unset: 422,
  pharma_shipment_not_allocated: 409,
  pharma_receipt_not_allocated: 409,
  pharma_receipt_lot_not_quarantined: 409,
  pharma_allocation_mismatch: 422,
  pharma_allocation_exceeds_line: 422,
  pharma_allocation_locked: 409,
  pharma_four_eyes: 422,
  pharma_actor_unattributed: 422,
  pharma_recall_has_no_lots: 422,
  pharma_recall_locked: 409,
  pharma_excursion_disposition_required: 422,
} as const);

export type PharmaRefusal = keyof typeof PHARMA_REFUSAL_STATUS;

function refuse(
  code: PharmaRefusal,
  detail: string,
  facts?: Readonly<Record<string, unknown>>,
): WriteGuardBlock {
  return facts === undefined
    ? { status: PHARMA_REFUSAL_STATUS[code], error: code, detail }
    : { status: PHARMA_REFUSAL_STATUS[code], error: code, detail, facts };
}

/** The fields each rule reads, so a tenant's own manifest lacking one is not wired over it. */
export const PHARMA_DISTRIBUTION_REQUIREMENTS = Object.freeze({
  PharmaProduct: ["item_id", "gtin", "storage_class", "controlled_schedule", "tracking_level"],
  ProductRegistration: [
    "pharma_product_id",
    "market",
    "expires_on",
    "public_price",
    "currency",
    "status",
  ],
  PharmaLot: [
    "pharma_product_id",
    "item_id",
    "lot_number",
    "manufactured_on",
    "expires_on",
    "qa_status",
  ],
  PharmaCustomer: ["account_id", "market", "minimum_shelf_life_days"],
  CustomerLicence: [
    "account_id",
    "licence_type",
    "valid_from",
    "expires_on",
    "status",
    "authorises_narcotics",
    "authorises_psychotropics",
    "authorises_precursors",
  ],
  PharmaStorageProfile: [
    "warehouse_id",
    "is_quarantine",
    "supports_ambient",
    "supports_controlled_room",
    "supports_cold_chain",
    "supports_frozen",
    "controlled_drug_vault",
  ],
  ShipmentLot: ["shipment_id", "sales_order_line_id", "pharma_lot_id", "quantity"],
  ReceiptLot: ["goods_receipt_id", "purchase_order_line_id", "pharma_lot_id", "quantity"],
  ControlledDrugApproval: ["sales_order_id", "state"],
  PriceException: [
    "account_id",
    "pharma_product_id",
    "max_unit_price",
    "currency",
    "valid_until",
    "state",
  ],
  Recall: ["state"],
  RecallLot: ["recall_id", "pharma_lot_id"],
  RecallImpact: ["recall_id", "pharma_lot_id", "account_id", "shipment_id", "quantity", "status"],
  PharmaReturn: ["pharma_lot_id", "state"],
  TemperatureExcursion: ["state", "disposition"],
  ExcursionLot: ["excursion_id", "pharma_lot_id"],
  Item: ["tracking", "expiry_tracked"],
  StockMovement: [
    "item_id",
    "warehouse_id",
    "movement_type",
    "quantity",
    "lot_number",
    "expiry_date",
    "destination_warehouse_id",
  ],
  Shipment: ["sales_order_id", "warehouse_id", "state"],
  SalesOrder: ["account_id", "currency", "state"],
  SalesOrderLine: ["sales_order_id", "item_id", "quantity", "fulfilled_quantity", "unit_price"],
  GoodsReceipt: ["purchase_order_id", "warehouse_id", "status"],
  PurchaseOrderLine: ["purchase_order_id", "item_id", "quantity", "received_quantity"],
  Invoice: ["account_id"],
  Account: ["country"],
} satisfies Record<string, readonly string[]>);

/** Whether this manifest carries the pack: every entity and field the rules read. */
export function pharmaDistributionWired(manifest: Manifest): boolean {
  const fieldsOf = new Map<string, Set<string>>();
  for (const e of manifest.entities ?? []) {
    fieldsOf.set(e.name, new Set(resolvedFields(e, manifest.traits ?? []).map((f) => f.name)));
  }
  return Object.entries(PHARMA_DISTRIBUTION_REQUIREMENTS).every(([entity, fields]) => {
    const present = fieldsOf.get(entity);
    return present !== undefined && (fields as readonly string[]).every((f) => present.has(f));
  });
}

export interface PharmaDistributionConfig {
  /** The clock "today" is read from; a licence or a batch is judged on the server's date. */
  readonly clock?: { now(): Date };
  /**
   * Whether the manifest declares the stored batch balance (`PharmaLotBalance`, ADR-0542). When it
   * does, a balance is read from its row and derived only for a (batch, warehouse) no row exists for
   * yet; when it does not, every balance is derived as ADR-0533 shipped.
   */
  readonly storedLotBalances?: boolean;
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

function today(config: PharmaDistributionConfig): string {
  return (config.clock?.now() ?? new Date()).toISOString().slice(0, 10);
}

function addDays(isoDay: string, days: number): string {
  const d = new Date(`${isoDay}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function units(v: unknown): bigint | null {
  return toUnits(v, QTY_SCALE);
}

/** Every row a filtered list answers, page by page. A pharmaceutical fact set is small per key. */
async function all(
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

const eq = (field: string, value: string): ListFilter => ({ field, op: "eq", value });

/** Reads cached for one guard call, so a rule asking about one batch twice reads it once. */
class Facts {
  private readonly cache = new Map<string, Promise<EntityRecord | null>>();
  constructor(
    readonly store: EntityStore,
    readonly tenantId: string,
    /** Read a batch's balance from its stored row where one exists (ADR-0542). */
    readonly storedBalances: boolean = false,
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
    const rows = await all(this.store, this.tenantId, PHARMA_ENTITY.product, [
      eq("item_id", itemId),
    ]);
    return rows[0] ?? null;
  }

  async lotByNumber(productId: string, lotNumber: string): Promise<EntityRecord | null> {
    const rows = await all(this.store, this.tenantId, PHARMA_ENTITY.lot, [
      eq("pharma_product_id", productId),
      eq("lot_number", lotNumber),
    ]);
    return rows[0] ?? null;
  }

  async storageProfile(warehouseId: string | null): Promise<EntityRecord | null> {
    if (warehouseId === null) return null;
    const rows = await all(this.store, this.tenantId, PHARMA_ENTITY.storage, [
      eq("warehouse_id", warehouseId),
    ]);
    return rows[0] ?? null;
  }

  async customer(accountId: string | null): Promise<EntityRecord | null> {
    if (accountId === null) return null;
    const rows = await all(this.store, this.tenantId, PHARMA_ENTITY.customer, [
      eq("account_id", accountId),
    ]);
    return rows[0] ?? null;
  }
}

// ---- batches ------------------------------------------------------------------------------------

/** Movement types that take stock out of a sellable location. */
const OUTBOUND_TYPES = new Set(["issue", "transfer_out", "sample_disbursement"]);

/**
 * What each QA status lets a directly written movement do. A batch that is not released may still
 * be received (into quarantine), returned, destroyed and moved into a quarantine location; nothing
 * else. Only `released` stock is sold, issued, disbursed as a sample or moved to a sellable place.
 */
const STATUS_PERMITS: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  released: new Set([
    "receipt",
    "issue",
    "transfer_in",
    "transfer_out",
    "adjustment",
    "return",
    "sample_disbursement",
    "destruction",
  ]),
  quarantine: new Set(["receipt", "adjustment", "return", "destruction"]),
  rejected: new Set(["return", "destruction"]),
  recalled: new Set(["return", "destruction"]),
  expired: new Set(["return", "destruction"]),
});

function isQuarantineArea(profile: EntityRecord | null): boolean {
  return profile?.["is_quarantine"] === true;
}

const STORAGE_SUPPORT_FIELD: Readonly<Record<string, string>> = Object.freeze({
  ambient: "supports_ambient",
  controlled_room: "supports_controlled_room",
  cold_chain: "supports_cold_chain",
  frozen: "supports_frozen",
});

function storageRefusal(
  product: EntityRecord,
  profile: EntityRecord | null,
  warehouseLabel: string,
): WriteGuardBlock | null {
  if (profile === null) return null;
  const storageClass = text(product, "storage_class") ?? "ambient";
  const field = STORAGE_SUPPORT_FIELD[storageClass];
  if (field !== undefined && profile[field] !== true) {
    return refuse(
      "pharma_storage_class_unsupported",
      `this product must be stored ${storageClass.replace(/_/g, " ")}, and ${warehouseLabel} is not equipped for it`,
      { storageClass },
    );
  }
  const schedule = text(product, "controlled_schedule") ?? "none";
  if (
    schedule !== "none" &&
    profile["controlled_drug_vault"] !== true &&
    !isQuarantineArea(profile)
  ) {
    return refuse(
      "pharma_controlled_storage_required",
      `this product is a controlled drug (${schedule}), and ${warehouseLabel} is not a controlled-drug store`,
      { controlledSchedule: schedule },
    );
  }
  return null;
}

/** A batch's quantity in one warehouse, and how much of it is picked onto shipments not yet shipped. */
export interface LotBalance {
  readonly onHand: bigint;
  readonly allocated: bigint;
}

const SHIPPED_STATES = new Set(["shipped", "delivered"]);
const OPEN_SHIPMENT_STATES = new Set(["pending", "picked", "packed"]);

/**
 * A batch's balance in one warehouse: its stored row (ADR-0542) where the manifest keeps one and a row
 * exists, else derived. `excludeShipmentLotId` leaves one pick out of `allocated` — the pick being
 * written, so it is not counted against itself.
 */
export async function lotBalance(
  facts: Facts,
  lot: EntityRecord,
  warehouseId: string,
  excludeShipmentLotId: string | null = null,
): Promise<LotBalance> {
  if (!facts.storedBalances)
    return derivedLotBalance(facts, lot, warehouseId, excludeShipmentLotId);
  const lotId = String(lot["id"]);
  const rows = await all(facts.store, facts.tenantId, "PharmaLotBalance", [
    eq("pharma_lot_id", lotId),
    eq("warehouse_id", warehouseId),
  ]);
  const row = rows.length === 1 ? rows[0]! : null;
  if (row === null) return derivedLotBalance(facts, lot, warehouseId, excludeShipmentLotId);
  const onHand = units(row["quantity_on_hand"]) ?? 0n;
  let allocated = units(row["quantity_allocated"]) ?? 0n;
  if (excludeShipmentLotId !== null) {
    const self = await facts.get(PHARMA_ENTITY.shipmentLot, excludeShipmentLotId);
    const shipment = self === null ? null : await facts.get("Shipment", text(self, "shipment_id"));
    if (
      self !== null &&
      text(self, "pharma_lot_id") === lotId &&
      text(shipment, "warehouse_id") === warehouseId &&
      OPEN_SHIPMENT_STATES.has(text(shipment, "state") ?? "pending")
    ) {
      allocated -= units(self["quantity"]) ?? 0n;
    }
  }
  return { onHand, allocated };
}

/**
 * Derived from the sources (ADR-0533): the lot-naming movements written directly, plus the receipt
 * lots of posted receipts into the warehouse, less the shipment lots of shipped shipments from it.
 * `allocated` is the shipment lots of open shipments from it — stock already promised to a customer.
 * The stored balance is checked against this ({@link reconcilePharmaLotBalances}).
 */
export async function derivedLotBalance(
  facts: Facts,
  lot: EntityRecord,
  warehouseId: string,
  excludeShipmentLotId: string | null = null,
): Promise<LotBalance> {
  const lotId = String(lot["id"]);
  const itemId = text(lot, "item_id");
  const lotNumber = text(lot, "lot_number");
  let onHand = 0n;
  let allocated = 0n;
  if (itemId !== null && lotNumber !== null) {
    const moves = await all(facts.store, facts.tenantId, "StockMovement", [
      eq("item_id", itemId),
      eq("warehouse_id", warehouseId),
      eq("lot_number", lotNumber),
    ]);
    for (const m of moves) onHand += movementDelta(m) ?? 0n;
  }
  for (const r of await all(facts.store, facts.tenantId, PHARMA_ENTITY.receiptLot, [
    eq("pharma_lot_id", lotId),
  ])) {
    const gr = await facts.get("GoodsReceipt", text(r, "goods_receipt_id"));
    if (
      gr !== null &&
      text(gr, "status") === "posted" &&
      text(gr, "warehouse_id") === warehouseId
    ) {
      onHand += units(r["quantity"]) ?? 0n;
    }
  }
  for (const s of await all(facts.store, facts.tenantId, PHARMA_ENTITY.shipmentLot, [
    eq("pharma_lot_id", lotId),
  ])) {
    if (excludeShipmentLotId !== null && String(s["id"]) === excludeShipmentLotId) continue;
    const shipment = await facts.get("Shipment", text(s, "shipment_id"));
    if (shipment === null || text(shipment, "warehouse_id") !== warehouseId) continue;
    const state = text(shipment, "state") ?? "pending";
    const q = units(s["quantity"]) ?? 0n;
    if (SHIPPED_STATES.has(state)) onHand -= q;
    else if (OPEN_SHIPMENT_STATES.has(state)) allocated += q;
  }
  return { onHand, allocated };
}

async function underOpenExcursion(facts: Facts, lotId: string): Promise<boolean> {
  for (const link of await all(facts.store, facts.tenantId, PHARMA_ENTITY.excursionLot, [
    eq("pharma_lot_id", lotId),
  ])) {
    const ex = await facts.get(PHARMA_ENTITY.excursion, text(link, "excursion_id"));
    if (ex !== null && text(ex, "state") === "open") return true;
  }
  return false;
}

/** Why a batch may not leave a sellable location today, or null. */
async function saleabilityRefusal(
  facts: Facts,
  lot: EntityRecord,
  on: string,
): Promise<WriteGuardBlock | null> {
  const lotNumber = text(lot, "lot_number");
  const status = text(lot, "qa_status") ?? "quarantine";
  if (status !== "released") {
    return refuse(
      "pharma_lot_not_released",
      `batch ${lotNumber ?? "?"} is ${status}; only a batch a qualified person has released may be sold or issued`,
      { lotNumber, qaStatus: status },
    );
  }
  const expires = day(lot["expires_on"]);
  if (expires !== null && expires < on) {
    return refuse("pharma_lot_expired", `batch ${lotNumber ?? "?"} expired on ${expires}`, {
      lotNumber,
      expiresOn: expires,
    });
  }
  if (await underOpenExcursion(facts, String(lot["id"]))) {
    return refuse(
      "pharma_lot_under_excursion",
      `batch ${lotNumber ?? "?"} is named by a temperature excursion a qualified person has not yet assessed`,
      { lotNumber },
    );
  }
  return null;
}

/**
 * The first-expiry-first-out rule: an earlier-expiring batch of the same item that this customer
 * could take and that still has stock not yet promised elsewhere in this warehouse. **Refused, with no
 * override**: the exceptions GDP admits — the earlier batch is too short-dated for this customer, is
 * held, is under an excursion, or is all picked already — are exactly the batches this excludes, so a
 * refusal names a batch that really could have gone instead.
 */
async function fefoRefusal(
  facts: Facts,
  lot: EntityRecord,
  warehouseId: string,
  on: string,
  minimumExpiry: string,
  excludeShipmentLotId: string | null,
): Promise<WriteGuardBlock | null> {
  const productId = text(lot, "pharma_product_id");
  const chosenExpiry = day(lot["expires_on"]);
  if (productId === null || chosenExpiry === null) return null;
  const candidates = await all(facts.store, facts.tenantId, PHARMA_ENTITY.lot, [
    eq("pharma_product_id", productId),
    eq("qa_status", "released"),
  ]);
  const earlier = candidates
    .filter((c) => String(c["id"]) !== String(lot["id"]))
    .map((c) => ({ c, expires: day(c["expires_on"]) }))
    .filter(
      (x): x is { c: EntityRecord; expires: string } =>
        x.expires !== null &&
        x.expires < chosenExpiry &&
        x.expires >= minimumExpiry &&
        x.expires >= on,
    )
    .sort((a, b) => (a.expires < b.expires ? -1 : a.expires > b.expires ? 1 : 0));
  for (const { c, expires } of earlier) {
    if (await underOpenExcursion(facts, String(c["id"]))) continue;
    const b = await lotBalance(facts, c, warehouseId, excludeShipmentLotId);
    const free = b.onHand - b.allocated;
    if (free > 0n) {
      return refuse(
        "pharma_fefo_violation",
        `batch ${text(c, "lot_number") ?? "?"} expires earlier (${expires}) and ${renderUnits(free, QTY_SCALE)} of it is free in this warehouse; take it first (first expiry, first out)`,
        {
          earlierLotId: String(c["id"]),
          earlierLotNumber: text(c, "lot_number"),
          earlierExpiresOn: expires,
          available: renderUnits(free, QTY_SCALE),
        },
      );
    }
  }
  return null;
}

// ---- customers ----------------------------------------------------------------------------------

const GENERAL_LICENCE_TYPES = new Set(["pharmacy", "hospital", "clinic", "wholesale"]);

const SCHEDULE_AUTHORISATION: Readonly<Record<string, string>> = Object.freeze({
  narcotic: "authorises_narcotics",
  psychotropic: "authorises_psychotropics",
  precursor: "authorises_precursors",
});

async function validLicences(facts: Facts, accountId: string, on: string): Promise<EntityRecord[]> {
  const rows = await all(facts.store, facts.tenantId, PHARMA_ENTITY.licence, [
    eq("account_id", accountId),
  ]);
  return rows.filter((l) => {
    if (text(l, "status") !== "active") return false;
    const from = day(l["valid_from"]);
    const until = day(l["expires_on"]);
    return (from === null || from <= on) && until !== null && until >= on;
  });
}

/** Why this account may not be sold this product today, or null. */
async function licenceRefusal(
  facts: Facts,
  accountId: string | null,
  product: EntityRecord | null,
  on: string,
): Promise<WriteGuardBlock | null> {
  if (accountId === null) return null;
  const licences = await validLicences(facts, accountId, on);
  if (!licences.some((l) => GENERAL_LICENCE_TYPES.has(text(l, "licence_type") ?? ""))) {
    return refuse(
      "pharma_licence_missing",
      `this customer holds no pharmacy, hospital, clinic or wholesale licence valid on ${on}; record a current licence before selling medicines to them`,
      { accountId, on },
    );
  }
  const schedule = product === null ? "none" : (text(product, "controlled_schedule") ?? "none");
  const flag = SCHEDULE_AUTHORISATION[schedule];
  if (flag !== undefined && !licences.some((l) => l[flag] === true)) {
    return refuse(
      "pharma_controlled_not_authorised",
      `this product is a controlled drug (${schedule}) and no licence of this customer valid on ${on} authorises that schedule`,
      { accountId, controlledSchedule: schedule },
    );
  }
  return null;
}

async function marketOf(facts: Facts, accountId: string): Promise<string | null> {
  const profile = await facts.customer(accountId);
  const market = text(profile, "market");
  if (market !== null) return market.toUpperCase();
  const account = await facts.get("Account", accountId);
  return text(account, "country")?.toUpperCase() ?? null;
}

/** The registration and the regulated price check for one order line. */
async function registrationAndPriceRefusal(
  facts: Facts,
  accountId: string,
  product: EntityRecord,
  unitPrice: unknown,
  currency: string | null,
  on: string,
): Promise<WriteGuardBlock | null> {
  const market = await marketOf(facts, accountId);
  if (market === null) {
    return refuse(
      "pharma_customer_market_unknown",
      "this customer's market is unknown, so neither the product's registration nor its regulated price can be checked; set the market on the customer's pharma profile or the account's country",
      { accountId },
    );
  }
  const regs = await all(facts.store, facts.tenantId, PHARMA_ENTITY.registration, [
    eq("pharma_product_id", String(product["id"])),
  ]);
  const reg = regs.find(
    (r) =>
      text(r, "market")?.toUpperCase() === market &&
      text(r, "status") === "active" &&
      (day(r["expires_on"]) ?? "") >= on,
  );
  if (reg === undefined) {
    return refuse(
      "pharma_registration_missing",
      `this product has no active marketing authorisation for ${market} valid on ${on}, so it may not be sold into that market`,
      { market, on },
    );
  }
  const publicPrice = toUnits(reg["public_price"], 4);
  const price = toUnits(unitPrice, 4);
  if (publicPrice === null || price === null) return null;
  const regCurrency = text(reg, "currency")?.toUpperCase() ?? null;
  if (regCurrency !== null && currency !== null && regCurrency !== currency.toUpperCase()) {
    return refuse(
      "pharma_price_currency_mismatch",
      `the regulated price for ${market} is in ${regCurrency} and this order is in ${currency}, so the price cannot be checked against it`,
      { market, registeredCurrency: regCurrency, orderCurrency: currency },
    );
  }
  if (price <= publicPrice) return null;
  const exceptions = await all(facts.store, facts.tenantId, PHARMA_ENTITY.priceException, [
    eq("account_id", accountId),
    eq("pharma_product_id", String(product["id"])),
    eq("state", "approved"),
  ]);
  const covered = exceptions.some((x) => {
    const max = toUnits(x["max_unit_price"], 4);
    return (
      max !== null &&
      price <= max &&
      (day(x["valid_until"]) ?? "") >= on &&
      (currency === null || text(x, "currency")?.toUpperCase() === currency.toUpperCase())
    );
  });
  if (covered) return null;
  return refuse(
    "pharma_price_above_registered",
    `the unit price is above the regulated public price for ${market} (${renderUnits(publicPrice, 4)} ${regCurrency ?? ""}); lower it, or have an approved price exception for this customer and product`,
    { market, registeredPrice: renderUnits(publicPrice, 4), currency: regCurrency },
  );
}

// ---- four eyes ----------------------------------------------------------------------------------

/**
 * The person firing a transition, and the people who must not be them. The actor is the record's
 * `updated_by` as the handler stamps it for this transition (ADR-0421); a write naming no person —
 * an api-key, a job — cannot show it was someone else, so it is refused rather than assumed.
 */
function fourEyesRefusal(
  input: WriteGuardInput,
  forbidden: readonly (string | null)[],
  act: string,
): WriteGuardBlock | null {
  const actor = text(input.after, "updated_by");
  if (actor === null) {
    return refuse(
      "pharma_actor_unattributed",
      `${act} must be done by a named person, so that it can be shown to be a different person from the one who raised it`,
    );
  }
  if (forbidden.some((f) => f !== null && f === actor)) {
    return refuse(
      "pharma_four_eyes",
      `${act} must be done by a different person from the one who raised or received it`,
    );
  }
  return null;
}

// ---- the guards ---------------------------------------------------------------------------------

/** A product's item must be traced the way the product says, and its GTIN must be a GTIN. */
function productGuard(): WriteGuard {
  return async (input) => {
    if (input.operation !== "create" && input.operation !== "update") return null;
    const facts = new Facts(input.store, input.tenantId);
    if (input.entity === PHARMA_ENTITY.product) {
      const a = input.after;
      const b = input.before;
      if (
        b !== null &&
        text(a, "gtin") === text(b, "gtin") &&
        text(a, "item_id") === text(b, "item_id") &&
        text(a, "tracking_level") === text(b, "tracking_level")
      ) {
        return null;
      }
      const gtin = text(a, "gtin");
      if (gtin === null || !/^\d{14}$/.test(gtin) || !gtinCheckDigitValid(gtin)) {
        return refuse(
          "pharma_gtin_invalid",
          "gtin is the 14-digit GS1 GTIN with a valid check digit (pad a GTIN-13 with a leading zero)",
          { gtin },
        );
      }
      const item = await facts.get("Item", text(a, "item_id"));
      if (item === null) return null;
      const level = text(a, "tracking_level") ?? "lot";
      if (text(item, "tracking") !== level || item["expiry_tracked"] !== true) {
        return refuse(
          "pharma_item_tracking_mismatch",
          `a pharmaceutical product traced by ${level} needs its item tracked by ${level} with expiry tracked; set the item's tracking to '${level}' and expiry_tracked to true first`,
          {
            trackingLevel: level,
            itemTracking: text(item, "tracking"),
            itemExpiryTracked: item["expiry_tracked"] === true,
          },
        );
      }
      return null;
    }
    if (input.entity === "Item" && input.operation === "update" && input.before !== null) {
      const changed =
        text(input.after, "tracking") !== text(input.before, "tracking") ||
        input.after["expiry_tracked"] !== input.before["expiry_tracked"];
      if (!changed || input.id === null) return null;
      const product = await facts.productForItem(input.id);
      if (product === null) return null;
      const level = text(product, "tracking_level") ?? "lot";
      if (text(input.after, "tracking") !== level || input.after["expiry_tracked"] !== true) {
        return refuse(
          "pharma_item_tracking_mismatch",
          `this item is a pharmaceutical product traced by ${level}; its tracking stays '${level}' with expiry tracked`,
          { trackingLevel: level },
        );
      }
    }
    return null;
  };
}

/** A batch belongs to its product's item, its identity never changes, and only another person releases it. */
function lotGuard(config: PharmaDistributionConfig): WriteGuard {
  return async (input) => {
    if (input.entity !== PHARMA_ENTITY.lot) return null;
    const facts = new Facts(input.store, input.tenantId);
    const a = input.after;
    if (input.operation === "create") {
      const product = await facts.get(PHARMA_ENTITY.product, text(a, "pharma_product_id"));
      if (product !== null && text(product, "item_id") !== text(a, "item_id")) {
        return refuse("pharma_lot_product_mismatch", "a batch's item_id is its product's item", {
          productItemId: text(product, "item_id"),
        });
      }
      const made = day(a["manufactured_on"]);
      const expires = day(a["expires_on"]);
      if (made !== null && expires !== null && made >= expires) {
        return refuse("pharma_lot_dates_invalid", "a batch expires after it is manufactured", {
          manufacturedOn: made,
          expiresOn: expires,
        });
      }
      return null;
    }
    const b = input.before;
    if (b === null) return null;
    if (input.operation === "update") {
      for (const f of [
        "pharma_product_id",
        "item_id",
        "lot_number",
        "expires_on",
        "manufactured_on",
      ]) {
        const before = f.endsWith("_on") ? day(b[f]) : text(b, f);
        const after = f.endsWith("_on") ? day(a[f]) : text(a, f);
        if (before !== after) {
          return refuse(
            "pharma_lot_identity_fixed",
            `a batch's ${f} is what its stock movements, shipments and recalls were recorded against, so it is never changed; register the correct batch instead`,
            { field: f },
          );
        }
      }
      return null;
    }
    if (
      input.operation === "transition" &&
      text(a, "qa_status") === "released" &&
      text(b, "qa_status") !== "released"
    ) {
      const receivers = new Set<string | null>([text(b, "created_by")]);
      const lotNumber = text(b, "lot_number");
      const itemId = text(b, "item_id");
      if (lotNumber !== null && itemId !== null) {
        for (const m of await all(facts.store, facts.tenantId, "StockMovement", [
          eq("item_id", itemId),
          eq("lot_number", lotNumber),
          eq("movement_type", "receipt"),
        ])) {
          receivers.add(text(m, "created_by"));
        }
      }
      for (const r of await all(facts.store, facts.tenantId, PHARMA_ENTITY.receiptLot, [
        eq("pharma_lot_id", String(b["id"])),
      ])) {
        receivers.add(text(r, "created_by"));
      }
      const fourEyes = fourEyesRefusal(input, [...receivers], "Releasing a batch");
      if (fourEyes !== null) return fourEyes;
      const expires = day(b["expires_on"]);
      if (expires !== null && expires < today(config)) {
        return refuse(
          "pharma_lot_expired",
          `batch ${lotNumber ?? "?"} expired on ${expires}; it can only be destroyed`,
          { expiresOn: expires },
        );
      }
    }
    return null;
  };
}

/** A directly written movement of a pharmaceutical item: the batch, its status, the place and FEFO. */
function movementGuard(config: PharmaDistributionConfig): WriteGuard {
  return async (input) => {
    if (input.entity !== "StockMovement" || input.operation !== "create") return null;
    const m = input.after;
    const facts = new Facts(input.store, input.tenantId, config.storedLotBalances === true);
    const product = await facts.productForItem(text(m, "item_id"));
    if (product === null) return null;
    const type = text(m, "movement_type") ?? "";
    const lotNumber = text(m, "lot_number");
    if (lotNumber === null) {
      return refuse(
        "pharma_lot_required",
        "every stock movement of a pharmaceutical product names its batch (lot_number)",
      );
    }
    const lot = await facts.lotByNumber(String(product["id"]), lotNumber);
    if (lot === null) {
      return refuse(
        "pharma_lot_unknown",
        `batch ${lotNumber} of this product is not registered; register the batch (PharmaLot) with its expiry first`,
        { lotNumber },
      );
    }
    const lotExpiry = day(lot["expires_on"]);
    const movedExpiry = day(m["expiry_date"]);
    if (movedExpiry !== null && movedExpiry !== lotExpiry) {
      return refuse(
        "pharma_lot_expiry_mismatch",
        `batch ${lotNumber} expires on ${lotExpiry ?? "?"}, not ${movedExpiry}`,
        {
          lotNumber,
          expiresOn: lotExpiry,
        },
      );
    }
    const warehouseId = text(m, "warehouse_id");
    const here = await facts.storageProfile(warehouseId);
    const destination = await facts.storageProfile(text(m, "destination_warehouse_id"));
    // Into a quarantine area is always allowed: that is where stock that may not be sold goes.
    const intoQuarantine =
      (type === "transfer_in" && isQuarantineArea(here)) ||
      (type === "transfer_out" && isQuarantineArea(destination));
    const status = text(lot, "qa_status") ?? "quarantine";
    if (!intoQuarantine && !(STATUS_PERMITS[status]?.has(type) ?? false)) {
      return refuse(
        "pharma_lot_not_released",
        `batch ${lotNumber} is ${status}; a '${type}' of it is refused — a batch that is not released may only be received into quarantine, returned, moved into a quarantine area or destroyed`,
        { lotNumber, qaStatus: status, movementType: type },
      );
    }
    if (type === "return" && !isQuarantineArea(here)) {
      return refuse(
        "pharma_return_not_quarantined",
        "a customer return is received into a quarantine area (a warehouse whose pharma storage profile is_quarantine), never back into saleable stock",
      );
    }
    if ((type === "receipt" || type === "transfer_in") && !isQuarantineArea(here)) {
      const storage = storageRefusal(product, here, "this warehouse");
      if (storage !== null) return storage;
    }
    const on = today(config);
    const outbound = OUTBOUND_TYPES.has(type) && !intoQuarantine;
    if (outbound) {
      if ((type === "issue" || type === "sample_disbursement") && isQuarantineArea(here)) {
        return refuse(
          "pharma_quarantine_location",
          "nothing is issued from a quarantine area; restock it to a saleable location after a qualified person decides",
        );
      }
      const saleable = await saleabilityRefusal(facts, lot, on);
      if (saleable !== null) return saleable;
    }
    const delta = movementDelta(m);
    if (delta !== null && delta < 0n && warehouseId !== null) {
      const balance = await lotBalance(facts, lot, warehouseId);
      const free =
        type === "destruction" || type === "return"
          ? balance.onHand
          : balance.onHand - balance.allocated;
      if (free < -delta) {
        return refuse(
          "pharma_lot_insufficient",
          `batch ${lotNumber} has ${renderUnits(free < 0n ? 0n : free, QTY_SCALE)} free in this warehouse and this movement takes ${renderUnits(-delta, QTY_SCALE)}`,
          {
            lotNumber,
            available: renderUnits(free < 0n ? 0n : free, QTY_SCALE),
            requested: renderUnits(-delta, QTY_SCALE),
          },
        );
      }
      if (type === "issue" && warehouseId !== null) {
        const fefo = await fefoRefusal(facts, lot, warehouseId, on, on, null);
        if (fefo !== null) return fefo;
      }
    }
    return null;
  };
}

async function lineContext(
  facts: Facts,
  lineId: string | null,
): Promise<{ line: EntityRecord; order: EntityRecord; product: EntityRecord | null } | null> {
  const line = await facts.get("SalesOrderLine", lineId);
  if (line === null) return null;
  const order = await facts.get("SalesOrder", text(line, "sales_order_id"));
  if (order === null) return null;
  return { line, order, product: await facts.productForItem(text(line, "item_id")) };
}

function remainderOf(line: EntityRecord): bigint {
  return (units(line["quantity"]) ?? 0n) - (units(line["fulfilled_quantity"]) ?? 0n);
}

/** A batch picked onto a shipment: the right batch, from released stock, FEFO, to a licensed customer. */
function shipmentLotGuard(config: PharmaDistributionConfig): WriteGuard {
  return async (input) => {
    if (input.entity !== PHARMA_ENTITY.shipmentLot) return null;
    const facts = new Facts(input.store, input.tenantId, config.storedLotBalances === true);
    const rec = input.operation === "delete" ? (input.before ?? input.after) : input.after;
    const shipment = await facts.get("Shipment", text(rec, "shipment_id"));
    if (shipment === null) return null;
    const shipmentState = text(shipment, "state") ?? "pending";
    if (!OPEN_SHIPMENT_STATES.has(shipmentState)) {
      return refuse(
        "pharma_allocation_locked",
        `this shipment is ${shipmentState}; the batches it carried are a record and no longer change`,
        {
          shipmentState,
        },
      );
    }
    if (input.before !== null && input.operation !== "delete") {
      const moved = text(input.before, "shipment_id") !== text(rec, "shipment_id");
      const prior = await facts.get("Shipment", text(input.before, "shipment_id"));
      if (moved && prior !== null && !OPEN_SHIPMENT_STATES.has(text(prior, "state") ?? "pending")) {
        return refuse(
          "pharma_allocation_locked",
          "a batch picked onto a shipped shipment stays on it",
        );
      }
    }
    if (input.operation === "delete") return null;
    const ctx = await lineContext(facts, text(rec, "sales_order_line_id"));
    const lot = await facts.get(PHARMA_ENTITY.lot, text(rec, "pharma_lot_id"));
    if (ctx === null || lot === null) return null;
    if (
      text(ctx.line, "sales_order_id") !== text(shipment, "sales_order_id") ||
      text(lot, "item_id") !== text(ctx.line, "item_id")
    ) {
      return refuse(
        "pharma_allocation_mismatch",
        "a picked batch is of the order line's item, and the order line is on the shipment's sales order",
      );
    }
    const warehouseId = text(shipment, "warehouse_id");
    if (warehouseId === null) {
      return refuse(
        "pharma_shipment_warehouse_unset",
        "set the shipment's warehouse before picking batches onto it",
      );
    }
    const on = today(config);
    const saleable = await saleabilityRefusal(facts, lot, on);
    if (saleable !== null) return saleable;
    const accountId = text(ctx.order, "account_id");
    const licence = await licenceRefusal(facts, accountId, ctx.product, on);
    if (licence !== null) return licence;
    const profile = await facts.customer(accountId);
    const minDays = Number(profile?.["minimum_shelf_life_days"] ?? 0);
    const minimumExpiry = addDays(on, Number.isFinite(minDays) && minDays > 0 ? minDays : 0);
    const expires = day(lot["expires_on"]);
    if (expires !== null && expires < minimumExpiry) {
      return refuse(
        "pharma_shelf_life_insufficient",
        `batch ${text(lot, "lot_number") ?? "?"} expires on ${expires}; this customer takes stock expiring no earlier than ${minimumExpiry}`,
        { expiresOn: expires, minimumExpiry, minimumShelfLifeDays: minDays },
      );
    }
    const qty = units(rec["quantity"]) ?? 0n;
    const self = input.id;
    let pickedForLine = 0n;
    for (const other of await all(facts.store, facts.tenantId, PHARMA_ENTITY.shipmentLot, [
      eq("sales_order_line_id", String(ctx.line["id"])),
    ])) {
      if (self !== null && String(other["id"]) === self) continue;
      const sh = await facts.get("Shipment", text(other, "shipment_id"));
      if (sh !== null && OPEN_SHIPMENT_STATES.has(text(sh, "state") ?? "pending"))
        pickedForLine += units(other["quantity"]) ?? 0n;
    }
    const remainder = remainderOf(ctx.line);
    if (pickedForLine + qty > remainder) {
      return refuse(
        "pharma_allocation_exceeds_line",
        `the order line has ${renderUnits(remainder, QTY_SCALE)} left to ship and ${renderUnits(pickedForLine, QTY_SCALE)} is already picked`,
        {
          remaining: renderUnits(remainder, QTY_SCALE),
          picked: renderUnits(pickedForLine, QTY_SCALE),
        },
      );
    }
    const balance = await lotBalance(facts, lot, warehouseId, self);
    const free = balance.onHand - balance.allocated;
    if (free < qty) {
      return refuse(
        "pharma_lot_insufficient",
        `batch ${text(lot, "lot_number") ?? "?"} has ${renderUnits(free < 0n ? 0n : free, QTY_SCALE)} free in this warehouse`,
        {
          lotNumber: text(lot, "lot_number"),
          available: renderUnits(free < 0n ? 0n : free, QTY_SCALE),
          requested: renderUnits(qty, QTY_SCALE),
        },
      );
    }
    return fefoRefusal(facts, lot, warehouseId, on, minimumExpiry, self);
  };
}

/** A shipment of pharmaceutical lines ships only the batches picked for it, all still saleable. */
function shipmentGuard(config: PharmaDistributionConfig): WriteGuard {
  return async (input) => {
    if (input.entity !== "Shipment" || input.operation === "delete" || input.operation === "create")
      return null;
    // A stored batch balance counts a pick against the warehouse its shipment ships from (ADR-0542), so
    // that warehouse is fixed once batches are picked: moving it would leave the picks counted where
    // the stock is not. Unpick, change the warehouse, pick again.
    if (
      config.storedLotBalances === true &&
      input.id !== null &&
      text(input.before, "warehouse_id") !== text(input.after, "warehouse_id") &&
      (
        await all(input.store, input.tenantId, PHARMA_ENTITY.shipmentLot, [
          eq("shipment_id", input.id),
        ])
      ).length > 0
    ) {
      return refuse(
        "pharma_allocation_locked",
        "batches are picked onto this shipment from its warehouse; remove the picks before changing the warehouse",
      );
    }
    if (text(input.after, "state") !== "shipped" || text(input.before, "state") === "shipped")
      return null;
    const facts = new Facts(input.store, input.tenantId);
    const shipmentId = input.id;
    const orderId = text(input.after, "sales_order_id");
    if (shipmentId === null || orderId === null) return null;
    const order = await facts.get("SalesOrder", orderId);
    const picks = await all(facts.store, facts.tenantId, PHARMA_ENTITY.shipmentLot, [
      eq("shipment_id", shipmentId),
    ]);
    const on = today(config);
    for (const line of await all(facts.store, facts.tenantId, "SalesOrderLine", [
      eq("sales_order_id", orderId),
    ])) {
      const product = await facts.productForItem(text(line, "item_id"));
      if (product === null) continue;
      const remainder = remainderOf(line);
      if (remainder <= 0n) continue;
      const mine = picks.filter((p) => text(p, "sales_order_line_id") === String(line["id"]));
      const picked = mine.reduce((s, p) => s + (units(p["quantity"]) ?? 0n), 0n);
      if (picked !== remainder) {
        return refuse(
          "pharma_shipment_not_allocated",
          `order line '${text(line, "description") ?? String(line["id"])}' ships ${renderUnits(remainder, QTY_SCALE)} and ${renderUnits(picked, QTY_SCALE)} is picked by batch; pick the batches (ShipmentLot) for the whole line first`,
          {
            salesOrderLineId: String(line["id"]),
            remaining: renderUnits(remainder, QTY_SCALE),
            picked: renderUnits(picked, QTY_SCALE),
          },
        );
      }
      const licence = await licenceRefusal(facts, text(order, "account_id"), product, on);
      if (licence !== null) return licence;
      for (const p of mine) {
        const lot = await facts.get(PHARMA_ENTITY.lot, text(p, "pharma_lot_id"));
        if (lot === null) continue;
        const saleable = await saleabilityRefusal(facts, lot, on);
        if (saleable !== null) return saleable;
      }
    }
    return null;
  };
}

/** A goods receipt of pharmaceutical lines posts only with the batches it received recorded. */
function receiptGuard(): WriteGuard {
  return async (input) => {
    const facts = new Facts(input.store, input.tenantId);
    if (input.entity === PHARMA_ENTITY.receiptLot) {
      const rec = input.operation === "delete" ? (input.before ?? input.after) : input.after;
      const gr = await facts.get("GoodsReceipt", text(rec, "goods_receipt_id"));
      if (gr === null) return null;
      if (text(gr, "status") !== "draft") {
        return refuse(
          "pharma_allocation_locked",
          `this goods receipt is ${text(gr, "status") ?? "?"}; the batches it received are a record and no longer change`,
        );
      }
      if (input.operation === "delete") return null;
      const line = await facts.get("PurchaseOrderLine", text(rec, "purchase_order_line_id"));
      const lot = await facts.get(PHARMA_ENTITY.lot, text(rec, "pharma_lot_id"));
      if (line === null || lot === null) return null;
      if (
        text(line, "purchase_order_id") !== text(gr, "purchase_order_id") ||
        text(lot, "item_id") !== text(line, "item_id")
      ) {
        return refuse(
          "pharma_allocation_mismatch",
          "a received batch is of the order line's item, and the order line is on the receipt's purchase order",
        );
      }
      if (text(lot, "qa_status") !== "quarantine") {
        return refuse(
          "pharma_receipt_lot_not_quarantined",
          `batch ${text(lot, "lot_number") ?? "?"} is ${text(lot, "qa_status") ?? "?"}; goods are received into quarantine and released afterwards, so receive a batch that is still in quarantine`,
        );
      }
      const product = await facts.productForItem(text(line, "item_id"));
      const profile = await facts.storageProfile(text(gr, "warehouse_id"));
      if (product !== null && !isQuarantineArea(profile))
        return storageRefusal(product, profile, "the receipt's warehouse");
      return null;
    }
    if (input.entity !== "GoodsReceipt" || input.operation === "delete") return null;
    if (
      text(input.after, "status") !== "posted" ||
      text(input.before, "status") === "posted" ||
      input.id === null
    )
      return null;
    const poId = text(input.after, "purchase_order_id");
    if (poId === null) return null;
    const picks = await all(facts.store, facts.tenantId, PHARMA_ENTITY.receiptLot, [
      eq("goods_receipt_id", input.id),
    ]);
    for (const line of await all(facts.store, facts.tenantId, "PurchaseOrderLine", [
      eq("purchase_order_id", poId),
    ])) {
      if ((await facts.productForItem(text(line, "item_id"))) === null) continue;
      const outstanding =
        (units(line["quantity"]) ?? 0n) - (units(line["received_quantity"]) ?? 0n);
      if (outstanding <= 0n) continue;
      const received = picks
        .filter((p) => text(p, "purchase_order_line_id") === String(line["id"]))
        .reduce((s, p) => s + (units(p["quantity"]) ?? 0n), 0n);
      if (received !== outstanding) {
        return refuse(
          "pharma_receipt_not_allocated",
          `order line '${text(line, "description") ?? String(line["id"])}' receives ${renderUnits(outstanding, QTY_SCALE)} and ${renderUnits(received, QTY_SCALE)} is recorded by batch; record the batches (ReceiptLot) for the whole line first`,
          {
            purchaseOrderLineId: String(line["id"]),
            outstanding: renderUnits(outstanding, QTY_SCALE),
            recorded: renderUnits(received, QTY_SCALE),
          },
        );
      }
    }
    return null;
  };
}

/** Selling: a licensed customer, a registered product, a regulated price, and a controlled-drug approval. */
function salesGuard(config: PharmaDistributionConfig): WriteGuard {
  return async (input) => {
    const facts = new Facts(input.store, input.tenantId);
    const on = today(config);
    if (
      input.entity === "SalesOrderLine" &&
      (input.operation === "create" || input.operation === "update")
    ) {
      const a = input.after;
      const b = input.before;
      if (
        b !== null &&
        text(a, "item_id") === text(b, "item_id") &&
        toUnits(a["unit_price"], 4) === toUnits(b["unit_price"], 4) &&
        a["unit_price"] !== undefined &&
        text(a, "sales_order_id") === text(b, "sales_order_id")
      ) {
        return null;
      }
      const product = await facts.productForItem(text(a, "item_id"));
      if (product === null) return null;
      const order = await facts.get("SalesOrder", text(a, "sales_order_id"));
      const accountId = text(order, "account_id");
      if (accountId === null) return null;
      const licence = await licenceRefusal(facts, accountId, product, on);
      if (licence !== null) return licence;
      return registrationAndPriceRefusal(
        facts,
        accountId,
        product,
        a["unit_price"],
        text(order, "currency"),
        on,
      );
    }
    if (
      input.entity === "SalesOrder" &&
      input.operation === "transition" &&
      text(input.after, "state") === "confirmed"
    ) {
      if (input.id === null) return null;
      const accountId = text(input.after, "account_id");
      let controlled = false;
      for (const line of await all(facts.store, facts.tenantId, "SalesOrderLine", [
        eq("sales_order_id", input.id),
      ])) {
        const product = await facts.productForItem(text(line, "item_id"));
        if (product === null) continue;
        const licence = await licenceRefusal(facts, accountId, product, on);
        if (licence !== null) return licence;
        if ((text(product, "controlled_schedule") ?? "none") !== "none") controlled = true;
      }
      if (controlled) {
        const approvals = await all(facts.store, facts.tenantId, PHARMA_ENTITY.controlledApproval, [
          eq("sales_order_id", input.id),
        ]);
        if (!approvals.some((x) => text(x, "state") === "approved")) {
          return refuse(
            "pharma_controlled_approval_required",
            "this order carries a controlled drug, so a qualified person approves it (ControlledDrugApproval) before it is confirmed",
          );
        }
      }
      return null;
    }
    if (
      input.entity === "Invoice" &&
      (input.operation === "create" ||
        (input.operation === "transition" && text(input.after, "state") === "sent"))
    ) {
      const accountId = text(input.after, "account_id");
      if (accountId === null || (await facts.customer(accountId)) === null) return null;
      return licenceRefusal(facts, accountId, null, on);
    }
    return null;
  };
}

/** Approvals and dispositions, each by a person other than the one who raised the record. */
function decisionGuard(): WriteGuard {
  return async (input) => {
    const facts = new Facts(input.store, input.tenantId);
    const b = input.before;
    if (input.entity === PHARMA_ENTITY.recallLot) {
      const rec = input.operation === "delete" ? (b ?? input.after) : input.after;
      const recall = await facts.get(PHARMA_ENTITY.recall, text(rec, "recall_id"));
      if (recall !== null && text(recall, "state") !== "draft") {
        return refuse(
          "pharma_recall_locked",
          "the batches of a recall are fixed once it is initiated; open a further recall for more batches",
        );
      }
      return null;
    }
    if (input.operation !== "transition" || b === null) return null;
    const to = text(input.after, input.entity === PHARMA_ENTITY.lot ? "qa_status" : "state");
    switch (input.entity) {
      case PHARMA_ENTITY.controlledApproval: {
        const order = await facts.get("SalesOrder", text(b, "sales_order_id"));
        return fourEyesRefusal(
          input,
          [text(b, "created_by"), text(order, "created_by")],
          "Deciding a controlled-drug order",
        );
      }
      case PHARMA_ENTITY.priceException:
        return to === "approved" || to === "rejected"
          ? fourEyesRefusal(input, [text(b, "created_by")], "Deciding a price exception")
          : null;
      case PHARMA_ENTITY.return: {
        const fourEyes = fourEyesRefusal(
          input,
          [text(b, "created_by")],
          "Deciding a customer return",
        );
        if (fourEyes !== null) return fourEyes;
        if (to === "restocked") {
          const lot = await facts.get(PHARMA_ENTITY.lot, text(b, "pharma_lot_id"));
          if (lot !== null && text(lot, "qa_status") !== "released") {
            return refuse(
              "pharma_lot_not_released",
              `batch ${text(lot, "lot_number") ?? "?"} is ${text(lot, "qa_status") ?? "?"}; returned stock is restocked only into a released batch`,
            );
          }
        }
        return null;
      }
      case PHARMA_ENTITY.excursion: {
        if (text(input.after, "disposition") === null) {
          return refuse(
            "pharma_excursion_disposition_required",
            "set the excursion's disposition before assessing it",
          );
        }
        return fourEyesRefusal(input, [text(b, "created_by")], "Assessing a temperature excursion");
      }
      case PHARMA_ENTITY.recall: {
        if (to !== "initiated" || input.id === null) return null;
        const lots = await all(facts.store, facts.tenantId, PHARMA_ENTITY.recallLot, [
          eq("recall_id", input.id),
        ]);
        if (lots.length === 0)
          return refuse(
            "pharma_recall_has_no_lots",
            "name the recalled batches (RecallLot) before initiating the recall",
          );
        return null;
      }
      default:
        return null;
    }
  };
}

/** The guards, in the order they are asked. Wired by `compileOperateServer` when the pack is present. */
export function pharmaDistributionGuards(
  config: PharmaDistributionConfig = {},
): readonly WriteGuard[] {
  return [
    productGuard(),
    lotGuard(config),
    movementGuard(config),
    receiptGuard(),
    shipmentLotGuard(config),
    shipmentGuard(config),
    salesGuard(config),
    decisionGuard(),
  ];
}

// ---- effects ------------------------------------------------------------------------------------

function stampFor(input: WriteEffectInput, config: PharmaDistributionConfig): EntityRecord {
  const now = (config.clock?.now() ?? new Date()).toISOString();
  return { created_at: now, updated_at: now, ...attributedToTrigger(input.after) };
}

function entered(input: WriteEffectInput, field: string, state: string): boolean {
  return (
    input.operation !== "delete" && input.before?.[field] !== state && input.after[field] === state
  );
}

/**
 * A recall initiated marks its batches recalled and writes who received them: one `RecallImpact` per
 * batch and shipped shipment, with the customer and the quantity, so returns can be planned from a
 * list rather than reconstructed. Stock a person moved directly (an `issue` naming the batch) has no
 * customer on record and is not listed; the batch's movements are where to look for it.
 */
function recallEffect(config: PharmaDistributionConfig): WriteEffect {
  return async (input) => {
    if (
      input.entity !== PHARMA_ENTITY.recall ||
      !entered(input, "state", "initiated") ||
      input.id === null
    )
      return;
    const facts = new Facts(input.store, input.tenantId);
    const stamp = stampFor(input, config);
    for (const link of await all(facts.store, facts.tenantId, PHARMA_ENTITY.recallLot, [
      eq("recall_id", input.id),
    ])) {
      const lotId = text(link, "pharma_lot_id");
      const lot = await facts.get(PHARMA_ENTITY.lot, lotId);
      if (lot === null || lotId === null) continue;
      const status = text(lot, "qa_status");
      if (status === "quarantine" || status === "released") {
        await input.store.update(input.tenantId, PHARMA_ENTITY.lot, lotId, {
          qa_status: "recalled",
          updated_at: stamp["updated_at"],
          ...(stamp["updated_by"] !== undefined ? { updated_by: stamp["updated_by"] } : {}),
        });
      }
      const byShipment = new Map<string, bigint>();
      for (const pick of await all(facts.store, facts.tenantId, PHARMA_ENTITY.shipmentLot, [
        eq("pharma_lot_id", lotId),
      ])) {
        const shipmentId = text(pick, "shipment_id");
        const shipment = await facts.get("Shipment", shipmentId);
        if (
          shipment === null ||
          shipmentId === null ||
          !SHIPPED_STATES.has(text(shipment, "state") ?? "")
        )
          continue;
        byShipment.set(
          shipmentId,
          (byShipment.get(shipmentId) ?? 0n) + (units(pick["quantity"]) ?? 0n),
        );
      }
      for (const [shipmentId, qty] of byShipment) {
        const shipment = await facts.get("Shipment", shipmentId);
        const order = await facts.get("SalesOrder", text(shipment, "sales_order_id"));
        const accountId = text(order, "account_id");
        if (accountId === null) continue;
        await input.store.create(input.tenantId, PHARMA_ENTITY.recallImpact, {
          recall_id: input.id,
          pharma_lot_id: lotId,
          account_id: accountId,
          shipment_id: shipmentId,
          quantity: renderUnits(qty, QTY_SCALE),
          status: "open",
          ...stamp,
        });
      }
    }
  };
}

const EXCURSION_DISPOSITION_STATUS: Readonly<
  Record<string, { from: readonly string[]; to: string }>
> = Object.freeze({
  lots_quarantined: { from: ["released"], to: "quarantine" },
  lots_rejected: { from: ["quarantine", "released"], to: "rejected" },
});

/** An assessed excursion that quarantines or rejects its batches moves their QA status with it. */
function excursionEffect(config: PharmaDistributionConfig): WriteEffect {
  return async (input) => {
    if (
      input.entity !== PHARMA_ENTITY.excursion ||
      !entered(input, "state", "assessed") ||
      input.id === null
    )
      return;
    const rule = EXCURSION_DISPOSITION_STATUS[text(input.after, "disposition") ?? ""];
    if (rule === undefined) return;
    const stamp = stampFor(input, config);
    for (const link of await all(input.store, input.tenantId, PHARMA_ENTITY.excursionLot, [
      eq("excursion_id", input.id),
    ])) {
      const lotId = text(link, "pharma_lot_id");
      if (lotId === null) continue;
      const lot = await input.store.get(input.tenantId, PHARMA_ENTITY.lot, lotId);
      if (lot === null || !rule.from.includes(text(lot, "qa_status") ?? "")) continue;
      await input.store.update(input.tenantId, PHARMA_ENTITY.lot, lotId, {
        qa_status: rule.to,
        updated_at: stamp["updated_at"],
        ...(stamp["updated_by"] !== undefined ? { updated_by: stamp["updated_by"] } : {}),
      });
    }
  };
}

export function pharmaDistributionEffects(
  config: PharmaDistributionConfig = {},
): readonly WriteEffect[] {
  return [recallEffect(config), excursionEffect(config)];
}

// ---- for the expiry and recall pages and the jobs ------------------------------------------------

/** Months from `on` to a batch's expiry, floored; negative once expired. */
export function monthsToExpiry(expiresOn: string, on: string): number {
  const [ey, em, ed] = expiresOn.split("-").map(Number) as [number, number, number];
  const [oy, om, od] = on.split("-").map(Number) as [number, number, number];
  let months = (ey - oy) * 12 + (em - om);
  if (ed < od) months -= 1;
  return months;
}

export { Facts as PharmaFacts };
