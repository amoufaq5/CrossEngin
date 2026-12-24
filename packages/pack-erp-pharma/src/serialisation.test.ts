import { describe, expect, it } from "vitest";

import { PRODUCT_REGISTRATION_ENTITY, PHARMA_PRODUCT_ENTITY } from "./entities.js";
import {
  ERP_PHARMA_SERIALISATION_PERMISSIONS,
  LOGISTIC_UNIT_ENTITY,
  PACK_SERIAL_ENTITY,
  PACK_SERIAL_STATUSES,
  TRACK_TRACE_LOCATION_ENTITY,
  TRACK_TRACE_PARTY_ENTITY,
} from "./serialisation.js";

const field = (e: { fields: readonly { name: string }[] }, name: string) =>
  e.fields.find((f) => f.name === name);

describe("pack serialisation (ADR-0543)", () => {
  it("identifies a pack by its product and serial, unique per product", () => {
    expect(field(PACK_SERIAL_ENTITY, "serial_number")).toMatchObject({
      required: true,
      unique: { scope: ["pharma_product_id"] },
    });
  });

  it("starts a pack as expected and names every state the documents move it through", () => {
    expect(field(PACK_SERIAL_ENTITY, "status")).toMatchObject({
      default: { kind: "literal", value: "expected" },
    });
    expect(PACK_SERIAL_STATUSES).toEqual([
      "expected",
      "in_stock",
      "picked",
      "shipped",
      "returned",
      "decommissioned",
    ]);
  });

  it("gives a location and a party a unique GLN and the company-prefix length an EPC URN splits it on", () => {
    for (const e of [TRACK_TRACE_LOCATION_ENTITY, TRACK_TRACE_PARTY_ENTITY]) {
      expect(field(e, "gln")).toMatchObject({ required: true, unique: true });
      expect(field(e, "gs1_company_prefix_length")).toMatchObject({
        type: { kind: "integer", min: 6, max: 12 },
      });
    }
    expect(field(TRACK_TRACE_LOCATION_ENTITY, "market")).toMatchObject({ required: true });
  });

  it("lets a registration mandate serialisation, off by default, and a product name its company prefix", () => {
    expect(field(PRODUCT_REGISTRATION_ENTITY, "serialisation_required")).toMatchObject({
      default: { kind: "literal", value: false },
    });
    expect(field(PHARMA_PRODUCT_ENTITY, "gs1_company_prefix_length")).toBeDefined();
  });

  it("lets the warehouse scan packs and only an administrator delete a location", () => {
    expect(ERP_PHARMA_SERIALISATION_PERMISSIONS["PackSerial"]?.create?.roles).toContain(
      "warehouse_clerk",
    );
    expect(ERP_PHARMA_SERIALISATION_PERMISSIONS["TrackTraceLocation"]?.delete?.roles).toEqual([
      "erp_admin",
    ]);
  });

  it("identifies a case or pallet by a unique SSCC, open until it ships, and a pack by at most one unit (ADR-0549)", () => {
    expect(field(LOGISTIC_UNIT_ENTITY, "sscc")).toMatchObject({
      required: true,
      unique: true,
      type: { kind: "text", maxLength: 18 },
    });
    expect(field(LOGISTIC_UNIT_ENTITY, "status")).toMatchObject({
      default: { kind: "literal", value: "open" },
    });
    expect(field(LOGISTIC_UNIT_ENTITY, "parent_unit_id")).toMatchObject({
      type: { kind: "reference", target: "LogisticUnit" },
    });
    // ADR-0555: a unit is packed here unless it was received, and is open until it is closed.
    expect(field(LOGISTIC_UNIT_ENTITY, "origin")).toMatchObject({
      required: true,
      default: { kind: "literal", value: "packed_here" },
    });
    expect(field(LOGISTIC_UNIT_ENTITY, "goods_receipt_id")).toMatchObject({
      type: { kind: "reference", target: "GoodsReceipt" },
    });
    expect(field(LOGISTIC_UNIT_ENTITY, "closed")).toMatchObject({
      required: true,
      type: { kind: "boolean" },
      default: { kind: "literal", value: false },
    });
    // One reference field, so a pack names one unit and no more.
    expect(field(PACK_SERIAL_ENTITY, "logistic_unit_id")).toMatchObject({
      type: { kind: "reference", target: "LogisticUnit" },
    });
    expect(ERP_PHARMA_SERIALISATION_PERMISSIONS["LogisticUnit"]?.update?.roles).toContain(
      "warehouse_clerk",
    );
  });
});
