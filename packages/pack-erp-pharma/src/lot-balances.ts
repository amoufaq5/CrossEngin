import type { EntityPermissions } from "@crossengin/auth";
import type { Entity } from "@crossengin/types/meta-schema";

import { PHARMA_READERS } from "./permissions.js";

/*
 * A batch's stock in one warehouse, stored (ADR-0542). One row per (batch, warehouse): what is on
 * hand and how much of it is already picked onto shipments not yet shipped.
 *
 * ADR-0533 derived this from three sources on every read — the lot-naming movements, the receipt
 * lots of posted receipts and the shipment lots of shipped shipments — because core's postings move
 * stock with no lot and ADR-0522 had declined a per-lot balance for that reason. For an item that
 * has a `PharmaProduct` every stock path is now lot-covered (a receipt and a shipment are refused
 * until their batches are recorded, a movement must name its batch, and a stock level set by hand is
 * refused), so the balance can be kept by the server, in the transaction of the write that moved
 * it, under a lock on the batch — which is what refuses two concurrent picks of the last units.
 *
 * Written by the server alone: no role may create, edit or delete a row through the API. The
 * derived balance is kept as the reconciliation the stored one is checked against.
 */

export const PHARMA_LOT_BALANCE_ENTITY: Entity = {
  name: "PharmaLotBalance",
  module: "Pharma Distribution",
  traits: ["auditable"],
  fields: [
    {
      name: "pharma_lot_id",
      type: { kind: "reference", target: "PharmaLot" },
      required: true,
      indexed: true,
      unique: { scope: ["warehouse_id"] },
    },
    {
      name: "warehouse_id",
      type: { kind: "reference", target: "Warehouse" },
      required: true,
      indexed: true,
    },
    // The batch's identity, held here too so a balance can be listed and ordered without reading the
    // batch: a batch's product, item, number and expiry never change (`pharma_lot_identity_fixed`).
    {
      name: "pharma_product_id",
      type: { kind: "reference", target: "PharmaProduct" },
      required: true,
      indexed: true,
    },
    { name: "item_id", type: { kind: "reference", target: "Item" }, required: true, indexed: true },
    { name: "lot_number", type: { kind: "text", maxLength: 64 }, required: true },
    { name: "expires_on", type: { kind: "date" }, required: true, indexed: true },
    {
      name: "quantity_on_hand",
      type: { kind: "decimal", precision: 16, scale: 3 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    {
      name: "quantity_allocated",
      type: { kind: "decimal", precision: 16, scale: 3 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
  ],
  indexes: [{ fields: ["pharma_product_id", "warehouse_id", "expires_on"] }],
};

/** Read like the batch it counts; written by no role (the server maintains it). */
export const PHARMA_LOT_BALANCE_PERMISSIONS: Readonly<Record<string, EntityPermissions>> = {
  PharmaLotBalance: { list: { roles: [...PHARMA_READERS] }, read: { roles: [...PHARMA_READERS] } },
};
