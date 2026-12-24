import type { Entity } from "@crossengin/types/meta-schema";

const AUDITABLE = ["auditable"] as const;

export const TAX_CODE_ENTITY: Entity = {
  name: "TaxCode",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "code",
      type: { kind: "text", maxLength: 32 },
      required: true,
      unique: true,
      indexed: true,
    },
    { name: "name", type: { kind: "text", maxLength: 200 }, required: true },
    {
      name: "rate_pct",
      type: { kind: "decimal", precision: 6, scale: 3, min: 0, max: 100 },
      required: true,
      default: { kind: "literal", value: 0 },
    },
    {
      name: "kind",
      type: { kind: "enum", values: ["sales", "purchase", "vat", "gst", "withholding", "exempt"] },
      required: true,
      default: { kind: "literal", value: "sales" },
    },
    { name: "jurisdiction", type: { kind: "text", maxLength: 120 } },
    // Optional GL liability/asset account this code's tax posts to (a LedgerAccount
    // account_code). When set, recognition posts this code's tax line to that account
    // instead of the document's default tax-payable / tax-input account.
    { name: "gl_account_code", type: { kind: "text", maxLength: 32 } },
    // The VAT category an e-invoice states for this code (ADR-0530, ADR-0531): S standard, Z zero
    // rated, E exempt, O out of scope, AE reverse charge (UAE only); and, for Z, E and O, the
    // authority's exemption reason code (e.g. VATEX-SA-32).
    { name: "vat_category", type: { kind: "enum", values: ["S", "Z", "E", "O", "AE"] } },
    { name: "exemption_code", type: { kind: "text", maxLength: 40 } },
    // The tax type and subtype an Egyptian e-document states for this code (ADR-0545): T1 VAT with
    // V001..V010, T4 withholding with W001..W016. Absent on a positive-rate VAT code reads T1/V009
    // (general sales); a withholding or zero-rate code must name its subtype.
    {
      name: "eta_tax_type",
      type: {
        kind: "enum",
        values: [
          "T1",
          "T2",
          "T3",
          "T4",
          "T5",
          "T6",
          "T7",
          "T8",
          "T9",
          "T10",
          "T11",
          "T12",
          "T13",
          "T14",
          "T15",
          "T16",
          "T17",
          "T18",
          "T19",
          "T20",
        ],
      },
    },
    { name: "eta_tax_subtype", type: { kind: "text", maxLength: 10 } },
    {
      name: "is_active",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: true },
    },
  ],
  indexes: [{ fields: ["kind", "is_active"] }],
};

export const PRICE_LIST_ENTITY: Entity = {
  name: "PriceList",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "code",
      type: { kind: "text", maxLength: 32 },
      required: true,
      unique: true,
      indexed: true,
    },
    { name: "name", type: { kind: "text", maxLength: 200 }, required: true },
    {
      name: "currency",
      type: { kind: "text", maxLength: 3 },
      required: true,
      default: { kind: "literal", value: "USD" },
    },
    { name: "valid_from", type: { kind: "date" } },
    { name: "valid_to", type: { kind: "date" } },
    {
      name: "is_active",
      type: { kind: "boolean" },
      required: true,
      default: { kind: "literal", value: true },
    },
  ],
  indexes: [{ fields: ["is_active"] }],
};

export const PRICE_LIST_ITEM_ENTITY: Entity = {
  name: "PriceListItem",
  traits: [...AUDITABLE],
  fields: [
    {
      name: "price_list_id",
      type: { kind: "reference", target: "PriceList" },
      required: true,
      indexed: true,
    },
    { name: "item_id", type: { kind: "reference", target: "Item" }, required: true, indexed: true },
    {
      name: "unit_price",
      type: { kind: "decimal", precision: 14, scale: 4, min: 0 },
      required: true,
    },
    {
      name: "min_quantity",
      type: { kind: "decimal", precision: 16, scale: 3, min: 0 },
      required: true,
      default: { kind: "literal", value: 1 },
    },
  ],
  indexes: [{ fields: ["price_list_id", "item_id"] }],
};

export const ERP_CORE_PRICING_ENTITIES: readonly Entity[] = [
  TAX_CODE_ENTITY,
  PRICE_LIST_ENTITY,
  PRICE_LIST_ITEM_ENTITY,
];
