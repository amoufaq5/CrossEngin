import { ListViewSchema, type ListView, type ViewDeclaration } from "@crossengin/views";

/*
 * One list view per entity a person works from. Labels are English strings held here so an Arabic
 * set can be added beside them (`label: { en, ar }`) without touching anything else.
 */

interface Column {
  readonly field: string;
  readonly label: string;
}

function listView(
  entity: string,
  label: string,
  sort: { field: string; direction: "asc" | "desc" },
  columns: readonly Column[],
): ListView {
  return ListViewSchema.parse({
    kind: "list",
    entity,
    label: { en: label },
    permissions: "inherit",
    sort: [sort],
    columns: columns.map((c) => ({ field: c.field, label: { en: c.label } })),
    pageSize: 100,
    exportFormats: ["csv"],
  });
}

export const ERP_PHARMA_VIEWS: Readonly<Record<string, ViewDeclaration>> = {
  "pharma_product.list": listView(
    "PharmaProduct",
    "Pharmaceutical products",
    { field: "generic_name", direction: "asc" },
    [
      { field: "item_id", label: "Item" },
      { field: "gtin", label: "GTIN" },
      { field: "generic_name", label: "Generic name" },
      { field: "dosage_form", label: "Form" },
      { field: "strength", label: "Strength" },
      { field: "storage_class", label: "Storage" },
      { field: "controlled_schedule", label: "Controlled" },
      { field: "status", label: "Status" },
    ],
  ),
  "product_registration.list": listView(
    "ProductRegistration",
    "Product registrations",
    { field: "expires_on", direction: "asc" },
    [
      { field: "pharma_product_id", label: "Product" },
      { field: "authority", label: "Authority" },
      { field: "market", label: "Market" },
      { field: "registration_number", label: "Registration no." },
      { field: "expires_on", label: "Expires" },
      { field: "public_price", label: "Public price" },
      { field: "currency", label: "Currency" },
      { field: "status", label: "Status" },
    ],
  ),
  "pharma_lot.list": listView("PharmaLot", "Batches", { field: "expires_on", direction: "asc" }, [
    { field: "lot_number", label: "Batch" },
    { field: "pharma_product_id", label: "Product" },
    { field: "item_id", label: "Item" },
    { field: "expires_on", label: "Expires" },
    { field: "qa_status", label: "QA status" },
    { field: "manufacturer", label: "Manufacturer" },
    { field: "created_at", label: "Received" },
  ]),
  "pharma_customer.list": listView(
    "PharmaCustomer",
    "Licensed customers",
    { field: "market", direction: "asc" },
    [
      { field: "account_id", label: "Account" },
      { field: "customer_type", label: "Type" },
      { field: "market", label: "Market" },
      { field: "minimum_shelf_life_days", label: "Min. shelf life (days)" },
    ],
  ),
  "customer_licence.list": listView(
    "CustomerLicence",
    "Customer licences",
    { field: "expires_on", direction: "asc" },
    [
      { field: "account_id", label: "Account" },
      { field: "licence_type", label: "Type" },
      { field: "licence_number", label: "Licence no." },
      { field: "authority", label: "Authority" },
      { field: "expires_on", label: "Expires" },
      { field: "status", label: "Status" },
    ],
  ),
  "shipment_lot.list": listView(
    "ShipmentLot",
    "Batches picked",
    { field: "created_at", direction: "desc" },
    [
      { field: "shipment_id", label: "Shipment" },
      { field: "sales_order_line_id", label: "Order line" },
      { field: "pharma_lot_id", label: "Batch" },
      { field: "quantity", label: "Qty" },
      { field: "created_at", label: "Picked" },
    ],
  ),
  "recall.list": listView("Recall", "Recalls", { field: "created_at", direction: "desc" }, [
    { field: "recall_number", label: "Recall" },
    { field: "recall_class", label: "Class" },
    { field: "depth", label: "Depth" },
    { field: "authority_reference", label: "Authority ref." },
    { field: "state", label: "State" },
    { field: "created_at", label: "Opened" },
  ]),
  "recall_impact.list": listView(
    "RecallImpact",
    "Recall impact",
    { field: "created_at", direction: "desc" },
    [
      { field: "recall_id", label: "Recall" },
      { field: "account_id", label: "Customer" },
      { field: "pharma_lot_id", label: "Batch" },
      { field: "shipment_id", label: "Shipment" },
      { field: "quantity", label: "Qty shipped" },
      { field: "status", label: "Status" },
      { field: "created_at", label: "Recorded" },
    ],
  ),
  "pharma_return.list": listView(
    "PharmaReturn",
    "Customer returns",
    { field: "created_at", direction: "desc" },
    [
      { field: "return_number", label: "Return" },
      { field: "account_id", label: "Customer" },
      { field: "pharma_lot_id", label: "Batch" },
      { field: "quantity", label: "Qty" },
      { field: "reason", label: "Reason" },
      { field: "state", label: "State" },
      { field: "created_at", label: "Received" },
    ],
  ),
  "temperature_excursion.list": listView(
    "TemperatureExcursion",
    "Temperature excursions",
    { field: "started_at", direction: "desc" },
    [
      { field: "warehouse_id", label: "Warehouse" },
      { field: "shipment_id", label: "Shipment" },
      { field: "storage_class", label: "Storage class" },
      { field: "min_recorded_c", label: "Min °C" },
      { field: "max_recorded_c", label: "Max °C" },
      { field: "started_at", label: "Started" },
      { field: "state", label: "State" },
      { field: "disposition", label: "Disposition" },
    ],
  ),
};
