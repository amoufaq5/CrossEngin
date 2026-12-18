import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import { resolveManifest, type Manifest } from "@crossengin/kernel/manifest";
import { ERP_CORE_PACK_SLUG, buildErpCorePack } from "@crossengin/pack-erp-core";
import { buildErpPharmaPack } from "@crossengin/pack-erp-pharma";
import { beforeAll, describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import { ssccCheckDigitValid } from "./gs1.js";
import {
  PHARMA_AGGREGATION_REFUSAL_STATUS,
  pharmaAggregationWired,
  shipmentAggregation,
  ssccValid,
  withShipmentAggregation,
} from "./pharma-aggregation.js";
import { pharmaSupplyChainEvents, type SupplyChainEvent } from "./pharma-serialisation.js";
import { InMemorySettingsStore } from "./settings.js";
import { InMemoryEntityStore, type EntityRecord } from "./store.js";
import type { WriteEffect } from "./write-effects.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const AT = "2026-06-15T12:00:00.000Z";
const PEOPLE = {
  clerk: "00000000-0000-4000-8000-0000000000a1",
  qp: "00000000-0000-4000-8000-0000000000a2",
  ra: "00000000-0000-4000-8000-0000000000a3",
  admin: "00000000-0000-4000-8000-0000000000a4",
} as const;
type Person = keyof typeof PEOPLE;
const ROLE_OF: Readonly<Record<Person, string>> = { clerk: "warehouse_clerk", qp: "qualified_person", ra: "regulatory_affairs", admin: "erp_admin" };

/** GTIN 06291100012343: company prefix 6291100 (seven digits). GLNs with valid check digits. */
const GTIN = "06291100012343";
const GLN_RUH = "6291100000005";
const GLN_PHARMACY = "6291100000012";
const GLN_SUPPLIER = "6291100000029";

let manifest: Manifest;
beforeAll(async () => {
  const core = buildErpCorePack();
  manifest = await resolveManifest(buildErpPharmaPack(), {
    registry: { getManifest: async (id) => (id === ERP_CORE_PACK_SLUG ? core : null) },
  });
});

function principal(who: Person): ResolvedPrincipal {
  return {
    principalId: PEOPLE[who],
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [ROLE_OF[who]],
    abacAttributes: {},
    mfaProofAgeSeconds: null,
    resolvedAt: AT,
  };
}

interface Opts {
  readonly as?: Person;
  readonly params?: Record<string, string>;
  readonly body?: Record<string, unknown>;
}

function harness() {
  const store = new InMemoryEntityStore();
  const settingsStore = new InMemorySettingsStore();
  void settingsStore.put(TENANT, {});
  const clock = { now: () => new Date(AT) };
  const events: SupplyChainEvent[] = [];
  // What the serving layer does: read the events after the runtime's effects ran.
  const recorder: WriteEffect = async (input) => {
    events.push(...(await pharmaSupplyChainEvents(input, { clock })));
  };
  const server = compileOperateServer(manifest, {
    store,
    clock,
    settingsStore,
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous" }),
    additionalWriteEffects: [recorder],
  });
  const call = async (opId: string, opts: Opts = {}): Promise<HandlerOutput> => {
    const route = server.routes.list().find((r) => r.operationId === opId);
    if (route === undefined) throw new Error(`no route ${opId}`);
    const handler = server.handlers.resolve(opId);
    if (handler === undefined || handler === null) throw new Error(`no handler for ${opId}`);
    return handler({
      request: buildIncomingRequest({
        id: "req_aggreg00000001",
        receivedAt: AT,
        method: route.method,
        path: "/v1/x",
        headers: {},
        host: "api.example.com",
        scheme: "https",
        bodyBytes: null,
        clientIp: "203.0.113.1",
        edgeTrust: "untrusted",
      }),
      route,
      principal: principal(opts.as ?? "admin"),
      params: opts.params ?? {},
      parsedBody: opts.body ?? null,
    });
  };
  const ok = async (opId: string, opts?: Opts): Promise<EntityRecord> => {
    const out = await call(opId, opts);
    if (out.kind !== "json" || out.status >= 300) throw new Error(`${opId} → ${out.kind === "json" ? `${out.status} ${JSON.stringify(out.body)}` : out.kind}`);
    return out.body as EntityRecord;
  };
  const refused = async (opId: string, opts?: Opts): Promise<{ status: number; error: string; body: Record<string, unknown> }> => {
    const out = await call(opId, opts);
    if (out.kind !== "json" || out.status < 400) throw new Error(`${opId} was not refused: ${JSON.stringify(out)}`);
    const body = out.body as Record<string, unknown>;
    return { status: out.status, error: String(body["error"]), body };
  };
  return { store, ok, refused, events };
}

type H = ReturnType<typeof harness>;
const id = (r: EntityRecord): string => String(r["id"]);

async function serialPack(h: H) {
  const item = id(await h.ok("item.create", { body: { sku: "INS-1", name: "Insulin pen", tracking: "serial", expiry_tracked: true, standard_cost: "10.0000" } }));
  const product = id(
    await h.ok("pharmaProduct.create", {
      as: "ra",
      body: { item_id: item, gtin: GTIN, dosage_form: "injection", tracking_level: "serial", gs1_company_prefix_length: 7 },
    }),
  );
  const main = id(await h.ok("warehouse.create", { body: { code: "RUH-1", name: "Riyadh main" } }));
  const quarantine = id(await h.ok("warehouse.create", { body: { code: "RUH-Q", name: "Riyadh quarantine" } }));
  await h.ok("pharmaStorageProfile.create", { body: { warehouse_id: main } });
  await h.ok("pharmaStorageProfile.create", { body: { warehouse_id: quarantine, is_quarantine: true } });
  await h.ok("trackTraceLocation.create", { as: "ra", body: { warehouse_id: main, gln: GLN_RUH, gs1_company_prefix_length: 7, market: "SA" } });
  await h.ok("trackTraceLocation.create", { as: "ra", body: { warehouse_id: quarantine, gln: "6291100000036", gs1_company_prefix_length: 7, market: "SA" } });
  await h.ok("productRegistration.create", {
    as: "ra",
    body: { pharma_product_id: product, authority: "sfda", market: "SA", registration_number: "SFDA-1", expires_on: "2028-01-01", public_price: "90.00", currency: "SAR", serialisation_required: true },
  });
  const vendor = id(await h.ok("vendor.create", { body: { vendor_code: "V1", name: "Maker" } }));
  await h.ok("trackTraceParty.create", { as: "ra", body: { vendor_id: vendor, gln: GLN_SUPPLIER, gs1_company_prefix_length: 7 } });
  const lot = id(await h.ok("pharmaLot.create", { as: "clerk", body: { pharma_product_id: product, item_id: item, lot_number: "B1", expires_on: "2027-12-31", supplier_id: vendor } }));
  return { item, product, main, quarantine, vendor, lot };
}

async function goodsReceipt(h: H, c: Awaited<ReturnType<typeof serialPack>>, qty: string) {
  const po = id(await h.ok("purchaseOrder.create", { body: { vendor_id: c.vendor, order_date: "2026-06-01" } }));
  const line = id(await h.ok("purchaseOrderLine.create", { body: { purchase_order_id: po, item_id: c.item, quantity: qty, unit_price: "8.00" } }));
  await h.ok("purchaseOrder.submit", { params: { id: po } });
  await h.ok("purchaseOrder.approve", { params: { id: po } });
  const gr = id(await h.ok("goodsReceipt.create", { body: { purchase_order_id: po, warehouse_id: c.main, received_date: "2026-06-15", status: "draft" } }));
  const rl = id(await h.ok("receiptLot.create", { as: "clerk", body: { goods_receipt_id: gr, purchase_order_line_id: line, pharma_lot_id: c.lot, quantity: qty } }));
  return { gr, rl };
}

const scan = (h: H, c: { product: string; lot: string }, rl: string, serial: string) =>
  h.ok("packSerial.create", { as: "clerk", body: { pharma_product_id: c.product, pharma_lot_id: c.lot, receipt_lot_id: rl, serial_number: serial } });

async function stocked(h: H, qty = 3) {
  const c = await serialPack(h);
  const r = await goodsReceipt(h, c, String(qty));
  for (let i = 1; i <= qty; i++) await scan(h, c, r.rl, `SN${i.toString()}`);
  await h.ok("goodsReceipt.update", { params: { id: r.gr }, body: { status: "posted" } });
  await h.ok("pharmaLot.release", { as: "qp", params: { id: c.lot } });
  const packs = new Map(((await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[]).map((p) => [String(p["serial_number"]), id(p)]));
  return { ...c, packs };
}

async function pharmacy(h: H, withGln = true) {
  const account = id(await h.ok("account.create", { body: { name: "Al Shifa", billing_email: "ap@alshifa.example", country: "SA", status: "active" } }));
  await h.ok("pharmaCustomer.create", { as: "ra", body: { account_id: account, customer_type: "pharmacy", market: "SA" } });
  await h.ok("customerLicence.create", { as: "ra", body: { account_id: account, licence_type: "pharmacy", licence_number: "PH-1", authority: "sfda", expires_on: "2027-12-31" } });
  if (withGln) await h.ok("trackTraceParty.create", { as: "ra", body: { account_id: account, gln: GLN_PHARMACY, gs1_company_prefix_length: 7 } });
  return account;
}

async function shipmentOf(h: H, c: Awaited<ReturnType<typeof stocked>>, account: string, qty: string) {
  const so = id(await h.ok("salesOrder.create", { body: { account_id: account, order_date: "2026-06-15", currency: "SAR" } }));
  const line = id(await h.ok("salesOrderLine.create", { body: { sales_order_id: so, item_id: c.item, description: "Insulin", quantity: qty, unit_price: "80.00" } }));
  const sh = id(await h.ok("shipment.create", { body: { sales_order_id: so, warehouse_id: c.main } }));
  const sl = id(await h.ok("shipmentLot.create", { as: "clerk", body: { shipment_id: sh, sales_order_line_id: line, pharma_lot_id: c.lot, quantity: qty } }));
  await h.ok("shipment.pick", { params: { id: sh } });
  await h.ok("shipment.pack", { params: { id: sh } });
  return { sh, sl };
}


/** An SSCC with extension digit 0, company prefix 6291100 and the given serial reference. */
function sscc(ref: number): string {
  const body = `06291100${String(ref).padStart(9, "0")}`;
  for (let d = 0; d <= 9; d++) if (ssccCheckDigitValid(`${body}${String(d)}`)) return `${body}${String(d)}`;
  throw new Error("no check digit");
}

async function unit(h: H, c: { main: string }, ref: number, level: "case" | "pallet", parent?: string) {
  return id(
    await h.ok("logisticUnit.create", {
      as: "clerk",
      body: { sscc: sscc(ref), level, warehouse_id: c.main, gs1_company_prefix_length: 7, ...(parent !== undefined ? { parent_unit_id: parent } : {}) },
    }),
  );
}

const pack = (h: H, packId: string, unitId: string | null) => h.ok("packSerial.update", { as: "clerk", params: { id: packId }, body: { logistic_unit_id: unitId } });

describe("vocabulary", () => {
  it("is wired on the resolved pack and not on core, and answers every refusal with a 4xx", () => {
    expect(pharmaAggregationWired(manifest)).toBe(true);
    expect(pharmaAggregationWired(buildErpCorePack())).toBe(false);
    for (const status of Object.values(PHARMA_AGGREGATION_REFUSAL_STATUS)) expect([409, 422]).toContain(status);
  });

  it("checks an SSCC's length and GS1 check digit", () => {
    expect(ssccValid(sscc(1))).toBe(true);
    const bad = sscc(1).slice(0, 17) + String((Number(sscc(1)[17]) + 1) % 10);
    expect(ssccValid(bad)).toBe(false);
    expect(ssccValid("1234")).toBe(false);
  });
});

describe("labelling and packing units", () => {
  it("refuses a bad SSCC, a pallet stacked on a pallet, and a unit labelled already loaded", async () => {
    const h = harness();
    const c = await stocked(h, 1);
    const bad = sscc(1).slice(0, 17) + String((Number(sscc(1)[17]) + 1) % 10);
    expect((await h.refused("logisticUnit.create", { as: "clerk", body: { sscc: bad, level: "case", warehouse_id: c.main, gs1_company_prefix_length: 7 } })).error).toBe("pharma_sscc_invalid");
    const pallet = await unit(h, c, 1, "pallet");
    const out = await h.refused("logisticUnit.create", { as: "clerk", body: { sscc: sscc(2), level: "pallet", warehouse_id: c.main, gs1_company_prefix_length: 7, parent_unit_id: pallet } });
    expect(out.error).toBe("pharma_logistic_unit_nesting");
    // Status is the server's.
    expect((await h.refused("logisticUnit.update", { as: "clerk", params: { id: pallet }, body: { status: "shipped" } })).error).toBe("field_server_owned");
    // A label is fixed once it is printed.
    expect((await h.refused("logisticUnit.update", { as: "clerk", params: { id: pallet }, body: { sscc: sscc(3) } })).error).toBe("pharma_logistic_unit_identity_fixed");
  });

  it("packs a pack into one unit at a time, and refuses packing a pack that is not in stock", async () => {
    const h = harness();
    const c = await stocked(h, 2);
    const a = await unit(h, c, 1, "case");
    const b = await unit(h, c, 2, "case");
    await pack(h, c.packs.get("SN1") ?? "", a);
    const twice = await h.refused("packSerial.update", { as: "clerk", params: { id: c.packs.get("SN1") ?? "" }, body: { logistic_unit_id: b } });
    expect(twice.error).toBe("pharma_pack_aggregated");
    // Unpacked, it may be packed elsewhere.
    await pack(h, c.packs.get("SN1") ?? "", null);
    await pack(h, c.packs.get("SN1") ?? "", b);
    // A case holding a pack is not deleted.
    expect((await h.refused("logisticUnit.delete", { as: "clerk", params: { id: b } })).error).toBe("pharma_logistic_unit_not_empty");
    // A packed pack is not moved on its own: picked straight onto a shipment line, it would leave its case.
    const account = await pharmacy(h);
    const s = await shipmentOf(h, c, account, "1");
    expect((await h.refused("packSerial.update", { as: "clerk", params: { id: c.packs.get("SN1") ?? "" }, body: { shipment_lot_id: s.sl } })).error).toBe("pharma_pack_aggregated");
  });
});

describe("loading and shipping units", () => {
  it("loads a pallet of cases onto a shipment, picks every pack, ships, and freezes the units", async () => {
    const h = harness();
    // Five in stock: the first, too small, shipment holds two of them, leaving three for the second.
    const c = await stocked(h, 5);
    const account = await pharmacy(h);
    const pallet = await unit(h, c, 10, "pallet");
    const caseA = await unit(h, c, 11, "case", pallet);
    const caseB = await unit(h, c, 12, "case", pallet);
    await pack(h, c.packs.get("SN1") ?? "", caseA);
    await pack(h, c.packs.get("SN2") ?? "", caseA);
    await pack(h, c.packs.get("SN3") ?? "", caseB);
    // A shipment with room for two packs of the batch cannot take a pallet of three.
    const small = await shipmentOf(h, c, account, "2");
    expect((await h.refused("logisticUnit.update", { as: "clerk", params: { id: pallet }, body: { shipment_id: small.sh } })).error).toBe(
      "pharma_logistic_unit_exceeds_allocation",
    );
    // A case on a pallet ships with its pallet.
    expect((await h.refused("logisticUnit.update", { as: "clerk", params: { id: caseA }, body: { shipment_id: small.sh } })).error).toBe("pharma_logistic_unit_nesting");
    const s = await shipmentOf(h, c, account, "3");
    await h.ok("logisticUnit.update", { as: "clerk", params: { id: pallet }, body: { shipment_id: s.sh } });
    const picked = ((await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[]).filter((p) => p["shipment_lot_id"] === s.sl);
    expect(picked.map((p) => [p["serial_number"], p["status"]]).sort()).toEqual([
      ["SN1", "picked"],
      ["SN2", "picked"],
      ["SN3", "picked"],
    ]);
    // Loaded, its contents are fixed.
    expect((await h.refused("packSerial.update", { as: "clerk", params: { id: c.packs.get("SN1") ?? "" }, body: { logistic_unit_id: null } })).error).toBe(
      "pharma_logistic_unit_loaded",
    );
    const aggregation = await shipmentAggregation(h.store, TENANT, s.sh);
    expect(aggregation.map((u) => [u.level, u.sscc, u.parentSscc, u.packKeys.length, u.childSsccs.length])).toEqual([
      ["case", sscc(11), sscc(10), 2, 0],
      ["case", sscc(12), sscc(10), 1, 0],
      ["pallet", sscc(10), null, 0, 2],
    ]);
    await h.ok("shipment.ship", { params: { id: s.sh } });
    const units = (await h.ok("logisticUnit.list", { as: "clerk" }))["data"] as EntityRecord[];
    expect(units.filter((u) => [pallet, caseA, caseB].includes(id(u))).every((u) => u["status"] === "shipped")).toBe(true);
    expect((await h.refused("logisticUnit.update", { as: "clerk", params: { id: pallet }, body: { shipment_id: null } })).error).toBe("pharma_logistic_unit_shipped");
    expect((await h.refused("packSerial.update", { as: "clerk", params: { id: c.packs.get("SN3") ?? "" }, body: { logistic_unit_id: null } })).error).toBe(
      "pharma_logistic_unit_shipped",
    );
    // The dispatch carries the aggregation once the serving layer attaches it.
    const dispatch = h.events.filter((e) => e.kind === "dispatch");
    const withUnits = await withShipmentAggregation(h.store, TENANT, dispatch);
    expect(withUnits[0]?.aggregations?.map((u) => u.sscc)).toEqual([sscc(11), sscc(12), sscc(10)]);
  });

  it("unloading a unit, or cancelling its shipment, puts its packs back in stock", async () => {
    const h = harness();
    const c = await stocked(h, 1);
    const account = await pharmacy(h);
    const box = await unit(h, c, 20, "case");
    await pack(h, c.packs.get("SN1") ?? "", box);
    const s = await shipmentOf(h, c, account, "1");
    await h.ok("logisticUnit.update", { as: "clerk", params: { id: box }, body: { shipment_id: s.sh } });
    await h.ok("logisticUnit.update", { as: "clerk", params: { id: box }, body: { shipment_id: null } });
    const back = await h.ok("packSerial.read", { as: "clerk", params: { id: c.packs.get("SN1") ?? "" } });
    expect([back["status"], back["shipment_lot_id"] ?? null]).toEqual(["in_stock", null]);
    await h.ok("logisticUnit.update", { as: "clerk", params: { id: box }, body: { shipment_id: s.sh } });
    await h.ok("shipment.cancel", { params: { id: s.sh } });
    expect((await h.ok("packSerial.read", { as: "clerk", params: { id: c.packs.get("SN1") ?? "" } }))["status"]).toBe("in_stock");
    expect((await h.ok("logisticUnit.read", { as: "clerk", params: { id: box } }))["shipment_id"] ?? null).toBeNull();
  });
});

describe("scanning an SSCC", () => {
  it("names the unit and what it holds", async () => {
    const h = harness();
    const c = await stocked(h, 2);
    const box = await unit(h, c, 30, "case");
    await pack(h, c.packs.get("SN1") ?? "", box);
    await pack(h, c.packs.get("SN2") ?? "", box);
    const out = await h.ok("pharma.scan", { as: "clerk", body: { code: `(00)${sscc(30)}` } });
    expect(out["unit"]).toMatchObject({ id: box, sscc: sscc(30), level: "case", status: "open", packs: 2, cases: 0 });
    const none = await h.ok("pharma.scan", { as: "clerk", body: { code: `(00)${sscc(31)}` } });
    expect(none["unit"]).toBeNull();
  });
});
