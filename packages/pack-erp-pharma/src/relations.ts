import type { Relation } from "@crossengin/types/meta-schema";

/*
 * The delete rule of each companion's reference. A child that only means something under its parent
 * (a picked lot under its shipment, a recalled lot under its recall) goes with it; a batch is never
 * deleted from under the stock and the documents that name it, so its references stay RESTRICT (the
 * default for a reference no relation names).
 */

const cascade = (from: string, field: string, to: string): Relation => ({
  kind: "one_to_many",
  from,
  field,
  to,
  onDelete: "cascade",
});

export const ERP_PHARMA_RELATIONS: readonly Relation[] = [
  cascade("PharmaProduct", "pharma_registrations", "ProductRegistration"),
  cascade("Account", "pharma_customer_profiles", "PharmaCustomer"),
  cascade("Account", "pharma_licences", "CustomerLicence"),
  cascade("Warehouse", "pharma_storage_profiles", "PharmaStorageProfile"),
  cascade("Shipment", "pharma_shipment_lots", "ShipmentLot"),
  cascade("GoodsReceipt", "pharma_receipt_lots", "ReceiptLot"),
  cascade("SalesOrder", "pharma_controlled_approvals", "ControlledDrugApproval"),
  cascade("Recall", "pharma_recall_lots", "RecallLot"),
  cascade("Recall", "pharma_recall_impacts", "RecallImpact"),
  cascade("TemperatureExcursion", "pharma_excursion_lots", "ExcursionLot"),
];
