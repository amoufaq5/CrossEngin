import type { EntityPermissions } from "@crossengin/auth";
import type { Entity } from "@crossengin/types/meta-schema";

import { PHARMA_READERS } from "./permissions.js";

/*
 * Pack-level serialisation and the identities track-and-trace reporting needs (ADR-0543).
 *
 * Saudi Arabia's RSD, the UAE's Tatmeen and Egypt's track-and-trace system follow a medicine by the
 * **pack**: GTIN + serial (+ batch + expiry), the four elements of its GS1 DataMatrix, and every
 * stakeholder by its GLN. ADR-0533 recorded which batch moved; this records which packs.
 *
 * A `PackSerial` is one serialised pack, created when it is scanned into a receipt (or by a direct
 * receipt movement naming it) and moved by the documents that move it: a posted goods receipt puts it
 * in stock, picking it onto a shipment reserves it, shipping ships it, a customer return takes it back
 * into quarantine, and a destruction, a sample, an issue, a recall or a return to the supplier
 * decommissions it. Its `status`, `warehouse_id`, `account_id`, `decommission_reason` and
 * `last_event_ref` are written by the server only — a client names *where* a pack goes (a receipt
 * lot, a shipment lot, a customer return), never what state it is in.
 *
 * `TrackTraceLocation` and `TrackTraceParty` give a warehouse and an account or a vendor its GLN, with
 * the length of its GS1 company prefix, which the EPC URNs every scheme uses split the number on.
 */

/** A serialised pack's life. Only `in_stock` packs are picked, and only `shipped` ones come back. */
export const PACK_SERIAL_STATUSES = [
  "expected",
  "in_stock",
  "picked",
  "shipped",
  "returned",
  "decommissioned",
] as const;

/** Why a pack left the supply chain for good — the reasons each scheme's decommission carries. */
export const PACK_SERIAL_DECOMMISSION_REASONS = [
  "destroyed",
  "sample",
  "issued",
  "recalled",
  "returned_to_supplier",
] as const;

const AUDITABLE = ["auditable"] as const;

const glnField = (): Entity["fields"][number] => ({
  name: "gln",
  // GS1 Global Location Number: 13 digits, the last a mod-10 check digit the guard verifies.
  type: { kind: "text", maxLength: 13 },
  required: true,
  unique: true,
});

const prefixField = (): Entity["fields"][number] => ({
  name: "gs1_company_prefix_length",
  type: { kind: "integer", min: 6, max: 12 },
  required: true,
});

export const PACK_SERIAL_ENTITY: Entity = {
  name: "PackSerial",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "pharma_product_id",
      type: { kind: "reference", target: "PharmaProduct" },
      required: true,
      indexed: true,
    },
    // GS1 AI (21): up to 20 characters of GS1 character set 82. One pack per product and serial.
    {
      name: "serial_number",
      type: { kind: "text", maxLength: 20 },
      required: true,
      unique: { scope: ["pharma_product_id"] },
    },
    {
      name: "pharma_lot_id",
      type: { kind: "reference", target: "PharmaLot" },
      required: true,
      indexed: true,
    },
    // Where the pack came in: the receipt lot it was scanned into. Fixed once written.
    { name: "receipt_lot_id", type: { kind: "reference", target: "ReceiptLot" }, indexed: true },
    // The shipment lot it is picked onto; cleared to unpick it while the shipment is open.
    { name: "shipment_lot_id", type: { kind: "reference", target: "ShipmentLot" }, indexed: true },
    // The customer return it came back on.
    {
      name: "pharma_return_id",
      type: { kind: "reference", target: "PharmaReturn" },
      indexed: true,
    },
    {
      name: "status",
      type: { kind: "enum", values: [...PACK_SERIAL_STATUSES] },
      required: true,
      default: { kind: "literal", value: "expected" },
      indexed: true,
    },
    { name: "warehouse_id", type: { kind: "reference", target: "Warehouse" }, indexed: true },
    // The customer it was last shipped to — what a return is checked against.
    { name: "account_id", type: { kind: "reference", target: "Account" }, indexed: true },
    {
      name: "decommission_reason",
      type: { kind: "enum", values: [...PACK_SERIAL_DECOMMISSION_REASONS] },
    },
    // `Entity:id` of the document that last moved it.
    { name: "last_event_ref", type: { kind: "text", maxLength: 200 } },
    // The case or pallet (SSCC) the pack is packed in (ADR-0549). Set to pack it, cleared to unpack
    // it; one field, so a pack is in at most one unit by construction.
    {
      name: "logistic_unit_id",
      type: { kind: "reference", target: "LogisticUnit" },
      indexed: true,
    },
  ],
  indexes: [{ fields: ["pharma_lot_id", "status"] }],
};

/** What a logistic unit is: a case of packs, or a pallet of cases (and loose packs). */
export const LOGISTIC_UNIT_LEVELS = ["case", "pallet"] as const;

/** A unit is open until the shipment it is on ships; a shipped unit is a record and never changes. */
export const LOGISTIC_UNIT_STATUSES = ["open", "shipped"] as const;

/**
 * Where a unit came from (ADR-0555): labelled and packed in this warehouse, or received from a
 * supplier already labelled, on a goods receipt.
 */
export const LOGISTIC_UNIT_ORIGINS = ["packed_here", "received"] as const;

/**
 * A logistic unit identified by its SSCC (GS1 AI 00, ADR-0549): a case the packs are packed into, or
 * a pallet the cases are stacked on. A pack names the unit it is in (`PackSerial.logistic_unit_id`),
 * a case names the pallet it is on (`parent_unit_id`), and a top-level unit names the shipment it is
 * loaded onto (`shipment_id`) — which picks every pack in it onto that shipment in one write. Its
 * `status` and `last_event_ref` are the server's.
 *
 * A unit is **closed** once its contents are final (ADR-0555): closing it is what reports its packing
 * (an EPCIS `AggregationEvent`) to the authority, reopening it reports the unpacking, and only a closed
 * unit is loaded. A unit **received** from a supplier names the goods receipt it arrived on; its
 * contents are scanned into it while that receipt is a draft, and posting the receipt closes it.
 */
export const LOGISTIC_UNIT_ENTITY: Entity = {
  name: "LogisticUnit",
  traits: [...AUDITABLE],
  fields: [
    // GS1 SSCC: 18 digits — extension digit, company prefix, serial reference, mod-10 check digit.
    { name: "sscc", type: { kind: "text", maxLength: 18 }, required: true, unique: true },
    { name: "level", type: { kind: "enum", values: [...LOGISTIC_UNIT_LEVELS] }, required: true },
    // The SSCC's company prefix length, which its EPC URN splits the number on.
    prefixField(),
    {
      name: "warehouse_id",
      type: { kind: "reference", target: "Warehouse" },
      required: true,
      indexed: true,
    },
    // The pallet a case is on. Only a case is ever on a pallet; a pallet is on nothing.
    { name: "parent_unit_id", type: { kind: "reference", target: "LogisticUnit" }, indexed: true },
    // The shipment a top-level unit is loaded onto; set while the shipment is open, fixed once it ships.
    { name: "shipment_id", type: { kind: "reference", target: "Shipment" }, indexed: true },
    {
      name: "status",
      type: { kind: "enum", values: [...LOGISTIC_UNIT_STATUSES] },
      required: true,
      default: { kind: "literal", value: "open" },
      indexed: true,
    },
    { name: "last_event_ref", type: { kind: "text", maxLength: 200 } },
    // Packed here, or received already labelled from a supplier (ADR-0555). Fixed once labelled.
    {
      name: "origin",
      type: { kind: "enum", values: [...LOGISTIC_UNIT_ORIGINS] },
      required: true,
      default: { kind: "literal", value: "packed_here" },
    },
    // The goods receipt a received unit arrived on; set for a received unit only, fixed once labelled.
    {
      name: "goods_receipt_id",
      type: { kind: "reference", target: "GoodsReceipt" },
      indexed: true,
    },
    // Whether the unit's contents are final. Closing reports its packing, reopening its unpacking.
    {
      name: "closed",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
  ],
};

export const TRACK_TRACE_LOCATION_ENTITY: Entity = {
  name: "TrackTraceLocation",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "warehouse_id",
      type: { kind: "reference", target: "Warehouse" },
      required: true,
      unique: true,
    },
    glnField(),
    prefixField(),
    // The market the location is in, which decides the authority its events go to (SA → RSD,
    // AE → Tatmeen, EG → EDA).
    { name: "market", type: { kind: "country_code" }, required: true, indexed: true },
  ],
};

export const TRACK_TRACE_PARTY_ENTITY: Entity = {
  name: "TrackTraceParty",
  traits: [...AUDITABLE],
  fields: [
    // Exactly one of the two: a customer or a supplier.
    { name: "account_id", type: { kind: "reference", target: "Account" }, unique: true },
    { name: "vendor_id", type: { kind: "reference", target: "Vendor" }, unique: true },
    glnField(),
    prefixField(),
  ],
};

const MODULE = "Pharma Distribution";

export const ERP_PHARMA_SERIALISATION_ENTITIES: readonly Entity[] = [
  PACK_SERIAL_ENTITY,
  TRACK_TRACE_LOCATION_ENTITY,
  TRACK_TRACE_PARTY_ENTITY,
  LOGISTIC_UNIT_ENTITY,
].map((e) => ({ ...e, module: MODULE }));

const ADMIN = "erp_admin";
const QP = "qualified_person";
const RA = "regulatory_affairs";
const WAREHOUSE = ["warehouse_clerk", "inventory_manager"];
const read = { list: { roles: PHARMA_READERS }, read: { roles: PHARMA_READERS } };
const roles = (...r: readonly string[]): { roles: string[] } => ({ roles: [...new Set(r)] });

export const ERP_PHARMA_SERIALISATION_PERMISSIONS: Readonly<Record<string, EntityPermissions>> = {
  // A pack is scanned in, picked and returned by the warehouse; its state is the server's.
  PackSerial: {
    ...read,
    create: roles(...WAREHOUSE, QP, ADMIN),
    update: roles(...WAREHOUSE, QP, ADMIN),
    delete: roles(...WAREHOUSE, ADMIN),
  },
  TrackTraceLocation: {
    ...read,
    create: roles(RA, "inventory_manager", ADMIN),
    update: roles(RA, "inventory_manager", ADMIN),
    delete: roles(ADMIN),
  },
  TrackTraceParty: {
    ...read,
    create: roles(RA, "sales_manager", ADMIN),
    update: roles(RA, "sales_manager", ADMIN),
    delete: roles(ADMIN),
  },
  // A case or pallet is built, loaded and broken down by the warehouse (ADR-0549).
  LogisticUnit: {
    ...read,
    create: roles(...WAREHOUSE, ADMIN),
    update: roles(...WAREHOUSE, ADMIN),
    delete: roles(...WAREHOUSE, ADMIN),
  },
};
