import type { Entity } from "@crossengin/types/meta-schema";

/*
 * The pharmaceutical distributor's back office (ADR-0533), as **companions** of the core entities
 * rather than redefinitions of them. A pack that redefines a core entity cannot be assigned to a
 * company already holding records in it (ADR-0523), and every distributor that buys this add-on
 * already holds items, customers and stock movements. So nothing here changes `Item`, `Account`,
 * `StockMovement`, `Shipment` or `SalesOrder`: a pharmaceutical item is an `Item` with a
 * `PharmaProduct` beside it, a licensed customer is an `Account` with a `PharmaCustomer` and its
 * `CustomerLicence`s beside it, and which batch left on which shipment is a `ShipmentLot` beside the
 * shipment — the document lines carry no lot (ADR-0522 open question 1).
 */

const AUDITABLE = ["auditable"] as const;

/** The authorities a registration or a licence is issued by, in the markets this pack serves first. */
export const PHARMA_AUTHORITIES = [
  "sfda",
  "mohap",
  "dha",
  "doh_abu_dhabi",
  "eda",
  "other",
] as const;

/** How a product must be stored. GDP storage conditions, in the order a label states them. */
export const PHARMA_STORAGE_CLASSES = [
  "ambient",
  "controlled_room",
  "cold_chain",
  "frozen",
] as const;

/** A controlled drug's schedule; `none` for an ordinary medicine. */
export const CONTROLLED_SCHEDULES = ["none", "narcotic", "psychotropic", "precursor"] as const;

/** A batch's quality status. Only `released` stock may be sold or moved to a sellable location. */
export const PHARMA_LOT_QA_STATUSES = [
  "quarantine",
  "released",
  "rejected",
  "recalled",
  "expired",
] as const;

/** Why stock came back from a customer. */
export const PHARMA_RETURN_REASONS = [
  "damaged",
  "expired",
  "short_dated",
  "recalled",
  "wrong_item",
  "excess_stock",
  "temperature_excursion",
  "other",
] as const;

const authority = (name: string, required: boolean): Entity["fields"][number] => ({
  name,
  type: { kind: "enum", values: [...PHARMA_AUTHORITIES] },
  ...(required ? { required: true } : {}),
  indexed: true,
});

export const PHARMA_PRODUCT_ENTITY: Entity = {
  name: "PharmaProduct",
  traits: [...AUDITABLE],
  fields: [
    // The core item this product describes: one product per item, so the item's stock, cost and
    // price stay where the rest of the ERP reads them.
    { name: "item_id", type: { kind: "reference", target: "Item" }, required: true, unique: true },
    // GS1 GTIN-14 as scanned from AI (01); GTIN-8/12/13 are left-padded with zeros to 14 digits.
    { name: "gtin", type: { kind: "text", maxLength: 14 }, required: true, unique: true },
    { name: "generic_name", type: { kind: "text", maxLength: 200 }, indexed: true },
    { name: "dosage_form", type: { kind: "text", maxLength: 64 }, required: true },
    { name: "strength", type: { kind: "text", maxLength: 64 } },
    { name: "pack_size", type: { kind: "text", maxLength: 64 } },
    { name: "manufacturer", type: { kind: "text", maxLength: 200 } },
    { name: "marketing_authorisation_holder", type: { kind: "text", maxLength: 200 } },
    {
      name: "storage_class",
      type: { kind: "enum", values: [...PHARMA_STORAGE_CLASSES] },
      required: true,
      default: { kind: "literal", value: "ambient" },
      indexed: true,
    },
    {
      name: "controlled_schedule",
      type: { kind: "enum", values: [...CONTROLLED_SCHEDULES] },
      required: true,
      default: { kind: "literal", value: "none" },
      indexed: true,
    },
    {
      name: "prescription_status",
      type: { kind: "enum", values: ["otc", "prescription_only", "hospital_only"] },
      required: true,
      default: { kind: "literal", value: "prescription_only" },
    },
    // Lot-level or unit-level traceability. Must agree with the item's own `tracking`, and the item
    // must track expiry — the guard refuses a product whose item says otherwise.
    {
      name: "tracking_level",
      type: { kind: "enum", values: ["lot", "serial"] },
      required: true,
      default: { kind: "literal", value: "lot" },
    },
    // The length of the GS1 company prefix inside the GTIN (6–12 digits), which an SGTIN — the pack's
    // identity in a track-and-trace message — splits the GTIN on. Not derivable from the GTIN itself
    // (ADR-0543); required once a registration mandates serialisation.
    { name: "gs1_company_prefix_length", type: { kind: "integer", min: 6, max: 12 } },
    {
      name: "status",
      type: { kind: "enum", values: ["active", "suspended", "discontinued"] },
      required: true,
      default: { kind: "literal", value: "active" },
      indexed: true,
    },
  ],
  indexes: [{ fields: ["controlled_schedule", "status"] }],
};

export const PRODUCT_REGISTRATION_ENTITY: Entity = {
  name: "ProductRegistration",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "pharma_product_id",
      type: { kind: "reference", target: "PharmaProduct" },
      required: true,
      indexed: true,
    },
    authority("authority", true),
    // The market the marketing authorisation is valid in; one registration per product per market.
    {
      name: "market",
      type: { kind: "country_code" },
      required: true,
      unique: { scope: ["pharma_product_id"] },
    },
    {
      name: "registration_number",
      type: { kind: "text", maxLength: 64 },
      required: true,
      unique: { scope: ["authority"] },
    },
    { name: "registered_on", type: { kind: "date" } },
    { name: "expires_on", type: { kind: "date" }, required: true, indexed: true },
    // The regulated public (consumer) price for one pack in this market, in `currency`. A
    // distributor may not invoice above it without an approved PriceException. Money in the
    // record's own currency (ADR-0528), so a Kuwaiti or Bahraini price is held in fils; the field
    // is named `currency` because that is the one name the money guard reads an amount's currency
    // from on every pack entity.
    {
      name: "public_price",
      type: { kind: "decimal", precision: 15, scale: 3, money: "transaction", min: 0 },
    },
    {
      name: "wholesale_price",
      type: { kind: "decimal", precision: 15, scale: 3, money: "transaction", min: 0 },
    },
    { name: "currency", type: { kind: "text", maxLength: 3 } },
    // The market mandates pack-level serialisation for this product (Saudi RSD, UAE Tatmeen, Egypt's
    // track-and-trace): the product must then be serial-tracked, and every pack received, shipped,
    // returned or decommissioned names its serials and is reported (ADR-0543).
    {
      name: "serialisation_required",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "status",
      type: { kind: "enum", values: ["active", "suspended", "cancelled"] },
      required: true,
      default: { kind: "literal", value: "active" },
      indexed: true,
    },
  ],
};

export const PHARMA_LOT_ENTITY: Entity = {
  name: "PharmaLot",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "pharma_product_id",
      type: { kind: "reference", target: "PharmaProduct" },
      required: true,
      indexed: true,
    },
    // The product's item, held here too so a lot can be listed by item; the guard holds it equal to
    // the product's.
    { name: "item_id", type: { kind: "reference", target: "Item" }, required: true, indexed: true },
    // GS1 AI (10). One batch number per product.
    {
      name: "lot_number",
      type: { kind: "text", maxLength: 64 },
      required: true,
      unique: { scope: ["pharma_product_id"] },
    },
    { name: "manufactured_on", type: { kind: "date" } },
    // GS1 AI (17). The guard holds every stock movement of this lot to this date.
    { name: "expires_on", type: { kind: "date" }, required: true, indexed: true },
    { name: "manufacturer", type: { kind: "text", maxLength: 200 } },
    { name: "supplier_id", type: { kind: "reference", target: "Vendor" }, indexed: true },
    {
      name: "qa_status",
      type: { kind: "enum", values: [...PHARMA_LOT_QA_STATUSES] },
      required: true,
      default: { kind: "literal", value: "quarantine" },
      indexed: true,
    },
    { name: "qa_note", type: { kind: "text", maxLength: 500 } },
  ],
  indexes: [{ fields: ["item_id", "expires_on"] }, { fields: ["qa_status", "expires_on"] }],
};

export const PHARMA_CUSTOMER_ENTITY: Entity = {
  name: "PharmaCustomer",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "account_id",
      type: { kind: "reference", target: "Account" },
      required: true,
      unique: true,
    },
    {
      name: "customer_type",
      type: {
        kind: "enum",
        values: ["pharmacy", "hospital", "clinic", "wholesaler", "government", "other"],
      },
      required: true,
      indexed: true,
    },
    // The market whose registrations and regulated prices apply to sales to this customer.
    { name: "market", type: { kind: "country_code" }, required: true, indexed: true },
    // Stock with less remaining shelf life than this is not sold to this customer (tender and
    // hospital contracts commonly require 6–12 months).
    {
      name: "minimum_shelf_life_days",
      type: { kind: "integer", min: 0, max: 3650 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
  ],
};

export const CUSTOMER_LICENCE_ENTITY: Entity = {
  name: "CustomerLicence",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "account_id",
      type: { kind: "reference", target: "Account" },
      required: true,
      indexed: true,
    },
    {
      name: "licence_type",
      type: {
        kind: "enum",
        values: ["pharmacy", "hospital", "clinic", "wholesale", "controlled_substances"],
      },
      required: true,
    },
    {
      name: "licence_number",
      type: { kind: "text", maxLength: 64 },
      required: true,
      indexed: true,
    },
    authority("authority", true),
    { name: "valid_from", type: { kind: "date" } },
    { name: "expires_on", type: { kind: "date" }, required: true, indexed: true },
    // Which controlled schedules this licence authorises the holder to buy.
    {
      name: "authorises_narcotics",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "authorises_psychotropics",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "authorises_precursors",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "status",
      type: { kind: "enum", values: ["active", "suspended", "revoked"] },
      required: true,
      default: { kind: "literal", value: "active" },
      indexed: true,
    },
  ],
  indexes: [{ fields: ["account_id", "expires_on"] }],
};

export const PHARMA_STORAGE_PROFILE_ENTITY: Entity = {
  name: "PharmaStorageProfile",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "warehouse_id",
      type: { kind: "reference", target: "Warehouse" },
      required: true,
      unique: true,
    },
    // A quarantine area: returns go here, and nothing is sold or issued from it.
    {
      name: "is_quarantine",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "supports_ambient",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: true },
    },
    {
      name: "supports_controlled_room",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: true },
    },
    {
      name: "supports_cold_chain",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    {
      name: "supports_frozen",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
    // A locked controlled-drug store; a controlled product is received only into one.
    {
      name: "controlled_drug_vault",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: false },
    },
  ],
};

export const SHIPMENT_LOT_ENTITY: Entity = {
  name: "ShipmentLot",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "shipment_id",
      type: { kind: "reference", target: "Shipment" },
      required: true,
      indexed: true,
    },
    {
      name: "sales_order_line_id",
      type: { kind: "reference", target: "SalesOrderLine" },
      required: true,
      indexed: true,
    },
    {
      name: "pharma_lot_id",
      type: { kind: "reference", target: "PharmaLot" },
      required: true,
      indexed: true,
    },
    {
      name: "quantity",
      type: { kind: "decimal", precision: 16, scale: 3, min: 0 },
      required: true,
    },
  ],
};

export const RECEIPT_LOT_ENTITY: Entity = {
  name: "ReceiptLot",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "goods_receipt_id",
      type: { kind: "reference", target: "GoodsReceipt" },
      required: true,
      indexed: true,
    },
    {
      name: "purchase_order_line_id",
      type: { kind: "reference", target: "PurchaseOrderLine" },
      required: true,
      indexed: true,
    },
    {
      name: "pharma_lot_id",
      type: { kind: "reference", target: "PharmaLot" },
      required: true,
      indexed: true,
    },
    {
      name: "quantity",
      type: { kind: "decimal", precision: 16, scale: 3, min: 0 },
      required: true,
    },
  ],
};

export const CONTROLLED_DRUG_APPROVAL_ENTITY: Entity = {
  name: "ControlledDrugApproval",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "sales_order_id",
      type: { kind: "reference", target: "SalesOrder" },
      required: true,
      unique: true,
    },
    { name: "justification", type: { kind: "text", maxLength: 500 }, required: true },
    {
      name: "state",
      type: { kind: "enum", values: ["requested", "approved", "rejected"] },
      required: true,
      default: { kind: "literal", value: "requested" },
      indexed: true,
    },
    { name: "decision_note", type: { kind: "text", maxLength: 500 } },
  ],
};

export const PRICE_EXCEPTION_ENTITY: Entity = {
  name: "PriceException",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "account_id",
      type: { kind: "reference", target: "Account" },
      required: true,
      indexed: true,
    },
    {
      name: "pharma_product_id",
      type: { kind: "reference", target: "PharmaProduct" },
      required: true,
      indexed: true,
    },
    {
      name: "max_unit_price",
      type: { kind: "decimal", precision: 14, scale: 4, min: 0 },
      required: true,
    },
    { name: "currency", type: { kind: "text", maxLength: 3 }, required: true },
    { name: "reason", type: { kind: "text", maxLength: 500 }, required: true },
    { name: "valid_until", type: { kind: "date" }, required: true },
    {
      name: "state",
      type: { kind: "enum", values: ["requested", "approved", "rejected", "withdrawn"] },
      required: true,
      default: { kind: "literal", value: "requested" },
      indexed: true,
    },
  ],
};

export const RECALL_ENTITY: Entity = {
  name: "Recall",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "recall_number",
      type: { kind: "text", maxLength: 50 },
      required: true,
      unique: true,
      default: {
        kind: "sequence",
        sequence: "erp.pharma_recall",
        format: "RCL-{YYYY}-{SEQ:4}",
        resetPeriod: "yearly",
      },
    },
    {
      name: "recall_class",
      type: { kind: "enum", values: ["class_i", "class_ii", "class_iii"] },
      required: true,
    },
    {
      name: "depth",
      type: { kind: "enum", values: ["wholesale", "retail", "patient"] },
      required: true,
      default: { kind: "literal", value: "retail" },
    },
    authority("authority", false),
    { name: "authority_reference", type: { kind: "text", maxLength: 120 } },
    { name: "reason", type: { kind: "text", maxLength: 500 }, required: true },
    {
      name: "state",
      type: { kind: "enum", values: ["draft", "initiated", "closed"] },
      required: true,
      default: { kind: "literal", value: "draft" },
      indexed: true,
    },
  ],
};

export const RECALL_LOT_ENTITY: Entity = {
  name: "RecallLot",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "recall_id",
      type: { kind: "reference", target: "Recall" },
      required: true,
      indexed: true,
    },
    {
      name: "pharma_lot_id",
      type: { kind: "reference", target: "PharmaLot" },
      required: true,
      unique: { scope: ["recall_id"] },
    },
  ],
};

/** One row per customer, lot and shipment a recall reaches, written when the recall is initiated. */
export const RECALL_IMPACT_ENTITY: Entity = {
  name: "RecallImpact",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "recall_id",
      type: { kind: "reference", target: "Recall" },
      required: true,
      indexed: true,
    },
    {
      name: "pharma_lot_id",
      type: { kind: "reference", target: "PharmaLot" },
      required: true,
      indexed: true,
    },
    {
      name: "account_id",
      type: { kind: "reference", target: "Account" },
      required: true,
      indexed: true,
    },
    {
      name: "shipment_id",
      type: { kind: "reference", target: "Shipment" },
      required: true,
      indexed: true,
    },
    {
      name: "quantity",
      type: { kind: "decimal", precision: 16, scale: 3, min: 0 },
      required: true,
    },
    {
      name: "status",
      type: { kind: "enum", values: ["open", "returned", "closed"] },
      required: true,
      default: { kind: "literal", value: "open" },
      indexed: true,
    },
  ],
};

export const PHARMA_RETURN_ENTITY: Entity = {
  name: "PharmaReturn",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "return_number",
      type: { kind: "text", maxLength: 50 },
      required: true,
      unique: true,
      default: {
        kind: "sequence",
        sequence: "erp.pharma_return",
        format: "PRT-{YYYY}-{SEQ:5}",
        resetPeriod: "yearly",
      },
    },
    {
      name: "account_id",
      type: { kind: "reference", target: "Account" },
      required: true,
      indexed: true,
    },
    {
      name: "pharma_lot_id",
      type: { kind: "reference", target: "PharmaLot" },
      required: true,
      indexed: true,
    },
    {
      name: "quantity",
      type: { kind: "decimal", precision: 16, scale: 3, min: 0 },
      required: true,
    },
    { name: "reason", type: { kind: "enum", values: [...PHARMA_RETURN_REASONS] }, required: true },
    { name: "reason_detail", type: { kind: "text", maxLength: 500 } },
    {
      name: "quarantine_warehouse_id",
      type: { kind: "reference", target: "Warehouse" },
      required: true,
      indexed: true,
    },
    { name: "recall_id", type: { kind: "reference", target: "Recall" }, indexed: true },
    {
      name: "state",
      type: {
        kind: "enum",
        values: ["quarantined", "restocked", "destroyed", "returned_to_supplier"],
      },
      required: true,
      default: { kind: "literal", value: "quarantined" },
      indexed: true,
    },
  ],
};

export const TEMPERATURE_EXCURSION_ENTITY: Entity = {
  name: "TemperatureExcursion",
  traits: [...AUDITABLE],
  fields: [
    { name: "warehouse_id", type: { kind: "reference", target: "Warehouse" }, indexed: true },
    { name: "shipment_id", type: { kind: "reference", target: "Shipment" }, indexed: true },
    {
      name: "storage_class",
      type: { kind: "enum", values: [...PHARMA_STORAGE_CLASSES] },
      required: true,
    },
    { name: "min_recorded_c", type: { kind: "decimal", precision: 6, scale: 2 } },
    { name: "max_recorded_c", type: { kind: "decimal", precision: 6, scale: 2 } },
    { name: "started_at", type: { kind: "datetime" }, required: true, indexed: true },
    { name: "ended_at", type: { kind: "datetime" } },
    {
      name: "source",
      type: { kind: "enum", values: ["manual", "data_logger_import"] },
      required: true,
      default: { kind: "literal", value: "manual" },
    },
    { name: "description", type: { kind: "text", maxLength: 500 } },
    {
      name: "state",
      type: { kind: "enum", values: ["open", "assessed"] },
      required: true,
      default: { kind: "literal", value: "open" },
      indexed: true,
    },
    {
      name: "disposition",
      type: {
        kind: "enum",
        values: ["no_impact", "lots_quarantined", "lots_rejected", "lots_destroyed"],
      },
    },
    { name: "assessment_note", type: { kind: "text", maxLength: 500 } },
  ],
};

export const EXCURSION_LOT_ENTITY: Entity = {
  name: "ExcursionLot",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "excursion_id",
      type: { kind: "reference", target: "TemperatureExcursion" },
      required: true,
      indexed: true,
    },
    {
      name: "pharma_lot_id",
      type: { kind: "reference", target: "PharmaLot" },
      required: true,
      unique: { scope: ["excursion_id"] },
    },
  ],
};

const MODULE = "Pharma Distribution";

export const ERP_PHARMA_ENTITIES: readonly Entity[] = [
  PHARMA_PRODUCT_ENTITY,
  PRODUCT_REGISTRATION_ENTITY,
  PHARMA_LOT_ENTITY,
  PHARMA_CUSTOMER_ENTITY,
  CUSTOMER_LICENCE_ENTITY,
  PHARMA_STORAGE_PROFILE_ENTITY,
  SHIPMENT_LOT_ENTITY,
  RECEIPT_LOT_ENTITY,
  CONTROLLED_DRUG_APPROVAL_ENTITY,
  PRICE_EXCEPTION_ENTITY,
  RECALL_ENTITY,
  RECALL_LOT_ENTITY,
  RECALL_IMPACT_ENTITY,
  PHARMA_RETURN_ENTITY,
  TEMPERATURE_EXCURSION_ENTITY,
  EXCURSION_LOT_ENTITY,
].map((e) => ({ ...e, module: MODULE }));
