import type { Entity } from "@crossengin/types/meta-schema";

const AUDITABLE = ["auditable"] as const;

export const ITEM_ENTITY: Entity = {
  name: "Item",
  traits: [...AUDITABLE],
  fields: [
    { name: "sku", type: { kind: "text", maxLength: 64 }, required: true, unique: true },
    { name: "name", type: { kind: "text", maxLength: 200 }, required: true, indexed: true },
    { name: "description", type: { kind: "long_text" } },
    {
      name: "item_type",
      type: {
        kind: "enum",
        values: ["stock", "service", "kit", "raw_material", "finished_good", "consumable"],
      },
      required: true,
      default: { kind: "literal", value: "stock" },
      indexed: true,
    },
    {
      name: "unit_of_measure",
      type: {
        kind: "enum",
        values: ["each", "kg", "g", "l", "ml", "m", "cm", "box", "pallet", "hour"],
      },
      required: true,
      default: { kind: "literal", value: "each" },
    },
    { name: "category", type: { kind: "text", maxLength: 100 }, indexed: true },
    { name: "barcode", type: { kind: "text", maxLength: 64 } },
    {
      name: "tracking",
      type: { kind: "enum", values: ["none", "lot", "serial"] },
      required: true,
      default: { kind: "literal", value: "none" },
    },
    // Whether a movement of this item names the expiry of what moved. Separate from `tracking`
    // because expiry is a property of a lot or a unit, not a third way of identifying one: a
    // serial-tracked drug sample expires, and a lot-tracked bulk chemical may not (ADR-0522).
    {
      name: "expiry_tracked",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "standard_cost",
      type: { kind: "decimal", precision: 14, scale: 4, min: 0 },
      classification: "commercial_sensitive",
    },
    {
      name: "list_price",
      type: { kind: "decimal", precision: 15, scale: 3, money: "transaction", min: 0 },
    },
    {
      name: "currency",
      type: { kind: "text", maxLength: 3 },
      required: true,
      default: { kind: "literal", value: "USD" },
    },
    { name: "reorder_point", type: { kind: "decimal", precision: 14, scale: 3, min: 0 } },
    { name: "reorder_quantity", type: { kind: "decimal", precision: 14, scale: 3, min: 0 } },
    { name: "weight_kg", type: { kind: "decimal", precision: 12, scale: 3, min: 0 } },
    {
      name: "status",
      type: { kind: "enum", values: ["draft", "active", "discontinued"] },
      required: true,
      default: { kind: "literal", value: "active" },
      indexed: true,
    },
  ],
  indexes: [{ fields: ["item_type", "status"] }, { fields: ["category"] }],
};

export const WAREHOUSE_ENTITY: Entity = {
  name: "Warehouse",
  traits: [...AUDITABLE],
  fields: [
    { name: "code", type: { kind: "text", maxLength: 32 }, required: true, unique: true },
    { name: "name", type: { kind: "text", maxLength: 200 }, required: true, indexed: true },
    {
      name: "warehouse_type",
      // `field_custody` is a person's own stock: a sales rep's bag of samples. It is a warehouse so
      // that issuing to a rep is the transfer the ERP already records (ADR-0522).
      type: {
        kind: "enum",
        values: ["distribution", "retail", "transit", "manufacturing", "virtual", "field_custody"],
      },
      required: true,
      default: { kind: "literal", value: "distribution" },
    },
    // The employee whose custody a `field_custody` location is; required for that type and refused
    // for any other. At most one active custody location per employee.
    {
      name: "custodian_employee_id",
      type: { kind: "reference", target: "Employee" },
      indexed: true,
    },
    { name: "address_line1", type: { kind: "text", maxLength: 200 } },
    { name: "city", type: { kind: "text", maxLength: 120 } },
    { name: "country", type: { kind: "country_code" } },
    {
      name: "status",
      type: { kind: "enum", values: ["active", "inactive", "closed"] },
      required: true,
      default: { kind: "literal", value: "active" },
      indexed: true,
    },
  ],
  indexes: [{ fields: ["warehouse_type", "status"] }],
};

export const STOCK_LEVEL_ENTITY: Entity = {
  name: "StockLevel",
  traits: [...AUDITABLE],
  fields: [
    { name: "item_id", type: { kind: "reference", target: "Item" }, required: true, indexed: true },
    {
      name: "warehouse_id",
      type: { kind: "reference", target: "Warehouse" },
      required: true,
      indexed: true,
    },
    {
      name: "quantity_on_hand",
      type: { kind: "decimal", precision: 16, scale: 3 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    {
      name: "quantity_reserved",
      type: { kind: "decimal", precision: 16, scale: 3 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    {
      name: "quantity_incoming",
      type: { kind: "decimal", precision: 16, scale: 3 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    { name: "bin_location", type: { kind: "text", maxLength: 64 } },
    { name: "last_counted_at", type: { kind: "datetime" } },
  ],
  indexes: [{ fields: ["item_id", "warehouse_id"] }],
};

export const STOCK_MOVEMENT_ENTITY: Entity = {
  name: "StockMovement",
  traits: [...AUDITABLE],
  fields: [
    { name: "item_id", type: { kind: "reference", target: "Item" }, required: true, indexed: true },
    {
      name: "warehouse_id",
      type: { kind: "reference", target: "Warehouse" },
      required: true,
      indexed: true,
    },
    {
      name: "movement_type",
      type: {
        kind: "enum",
        values: [
          "receipt",
          "issue",
          "transfer_in",
          "transfer_out",
          "adjustment",
          "return",
          "sample_disbursement",
          "destruction",
        ],
      },
      required: true,
      indexed: true,
    },
    { name: "quantity", type: { kind: "decimal", precision: 16, scale: 3 }, required: true },
    { name: "reference", type: { kind: "text", maxLength: 120 } },
    { name: "reason", type: { kind: "text", maxLength: 200 } },
    { name: "occurred_at", type: { kind: "datetime" }, required: true, indexed: true },
    // What moved, for a tracked item (ADR-0522): the lot, its expiry, and for a serial-tracked item
    // one serial per unit. Required or refused by the item's `tracking` and `expiry_tracked`.
    { name: "lot_number", type: { kind: "text", maxLength: 64 }, indexed: true },
    { name: "expiry_date", type: { kind: "date" } },
    { name: "serial_numbers", type: { kind: "array", element: { kind: "text", maxLength: 64 } } },
    // A `transfer_in` names the `transfer_out` it receives, which must be the same item, quantity,
    // lot, expiry and serials from another warehouse, received once. A `transfer_out` may name where
    // it is going, so stock in transit to a person's custody is visible before it arrives.
    {
      name: "transfer_out_movement_id",
      type: { kind: "reference", target: "StockMovement" },
      indexed: true,
    },
    {
      name: "destination_warehouse_id",
      type: { kind: "reference", target: "Warehouse" },
      indexed: true,
    },
    // A sample handed to a prescriber names the recipient by an opaque reference from the system that
    // knows them (a CRM's prescriber id); it identifies a person, so it is classified.
    { name: "recipient_reference", type: { kind: "text", maxLength: 120 }, classification: "pii" },
    // Who is accountable for a disbursement or a destruction, and who witnessed a destruction — two
    // different employees.
    {
      name: "responsible_employee_id",
      type: { kind: "reference", target: "Employee" },
      indexed: true,
    },
    { name: "witness_employee_id", type: { kind: "reference", target: "Employee" }, indexed: true },
  ],
  indexes: [{ fields: ["item_id", "occurred_at"] }],
};

/**
 * The opening value of the stock one warehouse held of one item before inventory posting began
 * (ADR-0594): Dr inventory, Cr opening balance equity, at the item's standard cost. Written once per
 * (item, warehouse) through the gateway, and the figures are the server's: `opening_quantity` is
 * what is on hand less what the movement ledger already explains — every movement since ADR-0431
 * posted its own value — so stock received after the upgrade is not valued twice. Fixed once written.
 */
export const INVENTORY_OPENING_BALANCE_ENTITY: Entity = {
  name: "InventoryOpeningBalance",
  traits: [...AUDITABLE],
  fields: [
    { name: "item_id", type: { kind: "reference", target: "Item" }, required: true, indexed: true },
    {
      name: "warehouse_id",
      type: { kind: "reference", target: "Warehouse" },
      required: true,
      indexed: true,
      unique: { scope: ["item_id"] },
    },
    { name: "opening_quantity", type: { kind: "decimal", precision: 16, scale: 3 } },
    {
      name: "standard_cost",
      type: { kind: "decimal", precision: 14, scale: 4, min: 0 },
      classification: "commercial_sensitive",
    },
    // Supplied by the administrator for an item revalued since inventory posting began (ADR-0599):
    // the standard cost it carried before its first revaluation, which the opening value is posted
    // at. Refused for an item never revalued, whose opening stock is valued at its current standard.
    {
      name: "pre_revaluation_standard_cost",
      type: { kind: "decimal", precision: 14, scale: 4, min: 0 },
      classification: "commercial_sensitive",
    },
    {
      name: "opening_value",
      type: { kind: "decimal", precision: 17, scale: 3, money: "transaction", min: 0 },
      classification: "commercial_sensitive",
    },
    { name: "currency", type: { kind: "text", maxLength: 3 } },
    {
      name: "journal_entry_id",
      type: { kind: "reference", target: "JournalEntry" },
      indexed: true,
    },
  ],
};

export const ERP_CORE_INVENTORY_ENTITIES: readonly Entity[] = [
  ITEM_ENTITY,
  WAREHOUSE_ENTITY,
  STOCK_LEVEL_ENTITY,
  STOCK_MOVEMENT_ENTITY,
  INVENTORY_OPENING_BALANCE_ENTITY,
];
