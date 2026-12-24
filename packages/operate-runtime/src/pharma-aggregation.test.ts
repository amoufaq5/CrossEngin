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
  pharmaAggregationEvents,
  pharmaAggregationWired,
  receiptAggregation,
  shipmentAggregation,
  ssccValid,
  withLogisticUnits,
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
const ROLE_OF: Readonly<Record<Person, string>> = {
  clerk: "warehouse_clerk",
  qp: "qualified_person",
  ra: "regulatory_affairs",
  admin: "erp_admin",
};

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
    events.push(
      ...(await pharmaSupplyChainEvents(input, { clock })),
      ...(await pharmaAggregationEvents(input, { clock })),
    );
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
    if (out.kind !== "json" || out.status >= 300)
      throw new Error(
        `${opId} → ${out.kind === "json" ? `${out.status} ${JSON.stringify(out.body)}` : out.kind}`,
      );
    return out.body as EntityRecord;
  };
  const refused = async (
    opId: string,
    opts?: Opts,
  ): Promise<{ status: number; error: string; body: Record<string, unknown> }> => {
    const out = await call(opId, opts);
    if (out.kind !== "json" || out.status < 400)
      throw new Error(`${opId} was not refused: ${JSON.stringify(out)}`);
    const body = out.body as Record<string, unknown>;
    return { status: out.status, error: String(body["error"]), body };
  };
  const del = async (opId: string, opts?: Opts): Promise<void> => {
    const out = await call(opId, opts);
    if (out.kind === "json" && out.status >= 300)
      throw new Error(`${opId} → ${out.status} ${JSON.stringify(out.body)}`);
  };
  return { store, ok, refused, del, events };
}

type H = ReturnType<typeof harness>;
const id = (r: EntityRecord): string => String(r["id"]);

async function serialPack(h: H) {
  const item = id(
    await h.ok("item.create", {
      body: {
        sku: "INS-1",
        name: "Insulin pen",
        tracking: "serial",
        expiry_tracked: true,
        standard_cost: "10.0000",
      },
    }),
  );
  const product = id(
    await h.ok("pharmaProduct.create", {
      as: "ra",
      body: {
        item_id: item,
        gtin: GTIN,
        dosage_form: "injection",
        tracking_level: "serial",
        gs1_company_prefix_length: 7,
      },
    }),
  );
  const main = id(await h.ok("warehouse.create", { body: { code: "RUH-1", name: "Riyadh main" } }));
  const quarantine = id(
    await h.ok("warehouse.create", { body: { code: "RUH-Q", name: "Riyadh quarantine" } }),
  );
  await h.ok("pharmaStorageProfile.create", { body: { warehouse_id: main } });
  await h.ok("pharmaStorageProfile.create", {
    body: { warehouse_id: quarantine, is_quarantine: true },
  });
  await h.ok("trackTraceLocation.create", {
    as: "ra",
    body: { warehouse_id: main, gln: GLN_RUH, gs1_company_prefix_length: 7, market: "SA" },
  });
  await h.ok("trackTraceLocation.create", {
    as: "ra",
    body: {
      warehouse_id: quarantine,
      gln: "6291100000036",
      gs1_company_prefix_length: 7,
      market: "SA",
    },
  });
  await h.ok("productRegistration.create", {
    as: "ra",
    body: {
      pharma_product_id: product,
      authority: "sfda",
      market: "SA",
      registration_number: "SFDA-1",
      expires_on: "2028-01-01",
      public_price: "90.00",
      currency: "SAR",
      serialisation_required: true,
    },
  });
  const vendor = id(await h.ok("vendor.create", { body: { vendor_code: "V1", name: "Maker" } }));
  await h.ok("trackTraceParty.create", {
    as: "ra",
    body: { vendor_id: vendor, gln: GLN_SUPPLIER, gs1_company_prefix_length: 7 },
  });
  const lot = id(
    await h.ok("pharmaLot.create", {
      as: "clerk",
      body: {
        pharma_product_id: product,
        item_id: item,
        lot_number: "B1",
        expires_on: "2027-12-31",
        supplier_id: vendor,
      },
    }),
  );
  return { item, product, main, quarantine, vendor, lot };
}

async function goodsReceipt(h: H, c: Awaited<ReturnType<typeof serialPack>>, qty: string) {
  const po = id(
    await h.ok("purchaseOrder.create", { body: { vendor_id: c.vendor, order_date: "2026-06-01" } }),
  );
  const line = id(
    await h.ok("purchaseOrderLine.create", {
      body: { purchase_order_id: po, item_id: c.item, quantity: qty, unit_price: "8.00" },
    }),
  );
  await h.ok("purchaseOrder.submit", { params: { id: po } });
  await h.ok("purchaseOrder.approve", { params: { id: po } });
  const gr = id(
    await h.ok("goodsReceipt.create", {
      body: {
        purchase_order_id: po,
        warehouse_id: c.main,
        received_date: "2026-06-15",
        status: "draft",
      },
    }),
  );
  const rl = id(
    await h.ok("receiptLot.create", {
      as: "clerk",
      body: {
        goods_receipt_id: gr,
        purchase_order_line_id: line,
        pharma_lot_id: c.lot,
        quantity: qty,
      },
    }),
  );
  return { gr, rl };
}

const scan = (h: H, c: { product: string; lot: string }, rl: string, serial: string) =>
  h.ok("packSerial.create", {
    as: "clerk",
    body: {
      pharma_product_id: c.product,
      pharma_lot_id: c.lot,
      receipt_lot_id: rl,
      serial_number: serial,
    },
  });

async function stocked(h: H, qty = 3) {
  const c = await serialPack(h);
  const r = await goodsReceipt(h, c, String(qty));
  for (let i = 1; i <= qty; i++) await scan(h, c, r.rl, `SN${i.toString()}`);
  await h.ok("goodsReceipt.update", { params: { id: r.gr }, body: { status: "posted" } });
  await h.ok("pharmaLot.release", { as: "qp", params: { id: c.lot } });
  const packs = new Map(
    ((await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[]).map((p) => [
      String(p["serial_number"]),
      id(p),
    ]),
  );
  return { ...c, packs };
}

async function pharmacy(h: H, withGln = true) {
  const account = id(
    await h.ok("account.create", {
      body: {
        name: "Al Shifa",
        billing_email: "ap@alshifa.example",
        country: "SA",
        status: "active",
      },
    }),
  );
  await h.ok("pharmaCustomer.create", {
    as: "ra",
    body: { account_id: account, customer_type: "pharmacy", market: "SA" },
  });
  await h.ok("customerLicence.create", {
    as: "ra",
    body: {
      account_id: account,
      licence_type: "pharmacy",
      licence_number: "PH-1",
      authority: "sfda",
      expires_on: "2027-12-31",
    },
  });
  if (withGln)
    await h.ok("trackTraceParty.create", {
      as: "ra",
      body: { account_id: account, gln: GLN_PHARMACY, gs1_company_prefix_length: 7 },
    });
  return account;
}

async function shipmentOf(
  h: H,
  c: Awaited<ReturnType<typeof stocked>>,
  account: string,
  qty: string,
) {
  const so = id(
    await h.ok("salesOrder.create", {
      body: { account_id: account, order_date: "2026-06-15", currency: "SAR" },
    }),
  );
  const line = id(
    await h.ok("salesOrderLine.create", {
      body: {
        sales_order_id: so,
        item_id: c.item,
        description: "Insulin",
        quantity: qty,
        unit_price: "80.00",
      },
    }),
  );
  const sh = id(
    await h.ok("shipment.create", { body: { sales_order_id: so, warehouse_id: c.main } }),
  );
  const sl = id(
    await h.ok("shipmentLot.create", {
      as: "clerk",
      body: { shipment_id: sh, sales_order_line_id: line, pharma_lot_id: c.lot, quantity: qty },
    }),
  );
  await h.ok("shipment.pick", { params: { id: sh } });
  await h.ok("shipment.pack", { params: { id: sh } });
  return { sh, sl };
}

/** An SSCC with extension digit 0, company prefix 6291100 and the given serial reference. */
function sscc(ref: number): string {
  const body = `06291100${String(ref).padStart(9, "0")}`;
  for (let d = 0; d <= 9; d++)
    if (ssccCheckDigitValid(`${body}${String(d)}`)) return `${body}${String(d)}`;
  throw new Error("no check digit");
}

async function unit(
  h: H,
  c: { main: string },
  ref: number,
  level: "case" | "pallet",
  parent?: string,
) {
  return id(
    await h.ok("logisticUnit.create", {
      as: "clerk",
      body: {
        sscc: sscc(ref),
        level,
        warehouse_id: c.main,
        gs1_company_prefix_length: 7,
        ...(parent !== undefined ? { parent_unit_id: parent } : {}),
      },
    }),
  );
}

const pack = (h: H, packId: string, unitId: string | null) =>
  h.ok("packSerial.update", {
    as: "clerk",
    params: { id: packId },
    body: { logistic_unit_id: unitId },
  });
const close = (h: H, unitId: string, closed = true) =>
  h.ok("logisticUnit.update", { as: "clerk", params: { id: unitId }, body: { closed } });

describe("vocabulary", () => {
  it("is wired on the resolved pack and not on core, and answers every refusal with a 4xx", () => {
    expect(pharmaAggregationWired(manifest)).toBe(true);
    expect(pharmaAggregationWired(buildErpCorePack())).toBe(false);
    for (const status of Object.values(PHARMA_AGGREGATION_REFUSAL_STATUS))
      expect([409, 422]).toContain(status);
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
    expect(
      (
        await h.refused("logisticUnit.create", {
          as: "clerk",
          body: { sscc: bad, level: "case", warehouse_id: c.main, gs1_company_prefix_length: 7 },
        })
      ).error,
    ).toBe("pharma_sscc_invalid");
    const pallet = await unit(h, c, 1, "pallet");
    const out = await h.refused("logisticUnit.create", {
      as: "clerk",
      body: {
        sscc: sscc(2),
        level: "pallet",
        warehouse_id: c.main,
        gs1_company_prefix_length: 7,
        parent_unit_id: pallet,
      },
    });
    expect(out.error).toBe("pharma_logistic_unit_nesting");
    // Status is the server's.
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: pallet },
          body: { status: "shipped" },
        })
      ).error,
    ).toBe("field_server_owned");
    // A label is fixed once it is printed.
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: pallet },
          body: { sscc: sscc(3) },
        })
      ).error,
    ).toBe("pharma_logistic_unit_identity_fixed");
  });

  it("packs a pack into one unit at a time, and refuses packing a pack that is not in stock", async () => {
    const h = harness();
    const c = await stocked(h, 2);
    const a = await unit(h, c, 1, "case");
    const b = await unit(h, c, 2, "case");
    await pack(h, c.packs.get("SN1") ?? "", a);
    const twice = await h.refused("packSerial.update", {
      as: "clerk",
      params: { id: c.packs.get("SN1") ?? "" },
      body: { logistic_unit_id: b },
    });
    expect(twice.error).toBe("pharma_pack_aggregated");
    // Unpacked, it may be packed elsewhere.
    await pack(h, c.packs.get("SN1") ?? "", null);
    await pack(h, c.packs.get("SN1") ?? "", b);
    // A case holding a pack is not deleted.
    expect((await h.refused("logisticUnit.delete", { as: "clerk", params: { id: b } })).error).toBe(
      "pharma_logistic_unit_not_empty",
    );
    // A packed pack is not moved on its own: picked straight onto a shipment line, it would leave its case.
    const account = await pharmacy(h);
    const s = await shipmentOf(h, c, account, "1");
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: c.packs.get("SN1") ?? "" },
          body: { shipment_lot_id: s.sl },
        })
      ).error,
    ).toBe("pharma_pack_aggregated");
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
    // ADR-0555: only a closed unit is loaded, so its packing has been reported before it leaves.
    const small = await shipmentOf(h, c, account, "2");
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: pallet },
          body: { shipment_id: small.sh },
        })
      ).error,
    ).toBe("pharma_logistic_unit_open");
    await close(h, caseA);
    await close(h, caseB);
    await close(h, pallet);
    // A shipment with room for two packs of the batch cannot take a pallet of three.
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: pallet },
          body: { shipment_id: small.sh },
        })
      ).error,
    ).toBe("pharma_logistic_unit_exceeds_allocation");
    // A case on a pallet ships with its pallet.
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: caseA },
          body: { shipment_id: small.sh },
        })
      ).error,
    ).toBe("pharma_logistic_unit_nesting");
    const s = await shipmentOf(h, c, account, "3");
    await h.ok("logisticUnit.update", {
      as: "clerk",
      params: { id: pallet },
      body: { shipment_id: s.sh },
    });
    const picked = (
      (await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[]
    ).filter((p) => p["shipment_lot_id"] === s.sl);
    expect(picked.map((p) => [p["serial_number"], p["status"]]).sort()).toEqual([
      ["SN1", "picked"],
      ["SN2", "picked"],
      ["SN3", "picked"],
    ]);
    // Loaded, its contents are fixed.
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: c.packs.get("SN1") ?? "" },
          body: { logistic_unit_id: null },
        })
      ).error,
    ).toBe("pharma_logistic_unit_loaded");
    // Every unit was closed, so its packing was reported then: the dispatch names none of it again.
    expect(await shipmentAggregation(h.store, TENANT, s.sh)).toEqual([]);
    await h.ok("shipment.ship", { params: { id: s.sh } });
    const units = (await h.ok("logisticUnit.list", { as: "clerk" }))["data"] as EntityRecord[];
    expect(
      units
        .filter((u) => [pallet, caseA, caseB].includes(id(u)))
        .every((u) => u["status"] === "shipped"),
    ).toBe(true);
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: pallet },
          body: { shipment_id: null },
        })
      ).error,
    ).toBe("pharma_logistic_unit_shipped");
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: c.packs.get("SN3") ?? "" },
          body: { logistic_unit_id: null },
        })
      ).error,
    ).toBe("pharma_logistic_unit_shipped");
    const dispatch = h.events.filter((e) => e.kind === "dispatch");
    const withUnits = await withLogisticUnits(h.store, TENANT, dispatch);
    expect(withUnits[0]?.aggregations).toBeUndefined();
    // Three units closed, three packings reported, once each: cases with their packs, the pallet with its cases.
    const packed = h.events.filter((e) => e.kind === "aggregate");
    expect(
      packed.map((e) => [e.reference, e.packs.length, e.aggregations?.[0]?.childSsccs.length]),
    ).toEqual([
      [sscc(11), 2, 0],
      [sscc(12), 1, 0],
      [sscc(10), 0, 2],
    ]);
  });

  it("unloading a unit, or cancelling its shipment, puts its packs back in stock", async () => {
    const h = harness();
    const c = await stocked(h, 1);
    const account = await pharmacy(h);
    const box = await unit(h, c, 20, "case");
    await pack(h, c.packs.get("SN1") ?? "", box);
    await close(h, box);
    const s = await shipmentOf(h, c, account, "1");
    await h.ok("logisticUnit.update", {
      as: "clerk",
      params: { id: box },
      body: { shipment_id: s.sh },
    });
    await h.ok("logisticUnit.update", {
      as: "clerk",
      params: { id: box },
      body: { shipment_id: null },
    });
    const back = await h.ok("packSerial.read", {
      as: "clerk",
      params: { id: c.packs.get("SN1") ?? "" },
    });
    expect([back["status"], back["shipment_lot_id"] ?? null]).toEqual(["in_stock", null]);
    await h.ok("logisticUnit.update", {
      as: "clerk",
      params: { id: box },
      body: { shipment_id: s.sh },
    });
    await h.ok("shipment.cancel", { params: { id: s.sh } });
    expect(
      (await h.ok("packSerial.read", { as: "clerk", params: { id: c.packs.get("SN1") ?? "" } }))[
        "status"
      ],
    ).toBe("in_stock");
    expect(
      (await h.ok("logisticUnit.read", { as: "clerk", params: { id: box } }))["shipment_id"] ??
        null,
    ).toBeNull();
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
    expect(out["unit"]).toMatchObject({
      id: box,
      sscc: sscc(30),
      level: "case",
      status: "open",
      origin: "packed_here",
      closed: false,
      packs: 2,
      cases: 0,
    });
    const none = await h.ok("pharma.scan", { as: "clerk", body: { code: `(00)${sscc(31)}` } });
    expect(none["unit"]).toBeNull();
  });
});

describe("closing a unit (ADR-0555)", () => {
  it("closes only a unit with packs in it and every case on it closed, and then fixes its contents", async () => {
    const h = harness();
    const c = await stocked(h, 3);
    const pallet = await unit(h, c, 40, "pallet");
    const caseA = await unit(h, c, 41, "case", pallet);
    const caseB = await unit(h, c, 42, "case");
    // Nothing in it yet, and a new label is never born closed.
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: caseA },
          body: { closed: true },
        })
      ).error,
    ).toBe("pharma_logistic_unit_empty");
    expect(
      (
        await h.refused("logisticUnit.create", {
          as: "clerk",
          body: {
            sscc: sscc(43),
            level: "case",
            warehouse_id: c.main,
            gs1_company_prefix_length: 7,
            closed: true,
          },
        })
      ).error,
    ).toBe("pharma_logistic_unit_empty");
    await pack(h, c.packs.get("SN1") ?? "", caseA);
    // A pallet closes over closed cases only.
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: pallet },
          body: { closed: true },
        })
      ).error,
    ).toBe("pharma_logistic_unit_open");
    await close(h, caseA);
    // A closed case's contents are fixed: nothing in, nothing out.
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: c.packs.get("SN2") ?? "" },
          body: { logistic_unit_id: caseA },
        })
      ).error,
    ).toBe("pharma_logistic_unit_closed");
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: c.packs.get("SN1") ?? "" },
          body: { logistic_unit_id: null },
        })
      ).error,
    ).toBe("pharma_logistic_unit_closed");
    await close(h, pallet);
    // A closed pallet takes no case, gives none up, and a case on it is not reopened under it.
    await pack(h, c.packs.get("SN2") ?? "", caseB);
    await close(h, caseB);
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: caseB },
          body: { parent_unit_id: pallet },
        })
      ).error,
    ).toBe("pharma_logistic_unit_closed");
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: caseA },
          body: { parent_unit_id: null },
        })
      ).error,
    ).toBe("pharma_logistic_unit_closed");
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: caseA },
          body: { closed: false },
        })
      ).error,
    ).toBe("pharma_logistic_unit_closed");
    // A closed unit is reopened before it is deleted, so its unpacking is reported.
    expect(
      (await h.refused("logisticUnit.delete", { as: "clerk", params: { id: caseB } })).error,
    ).toBe("pharma_logistic_unit_closed");
    // Reopened top down, the case gives up its pack.
    await close(h, pallet, false);
    await close(h, caseA, false);
    await pack(h, c.packs.get("SN1") ?? "", null);
    const reported = h.events
      .filter((e) => e.kind === "aggregate" || e.kind === "disaggregate")
      .map((e) => [e.kind, e.reference]);
    expect(reported).toEqual([
      ["aggregate", sscc(41)],
      ["aggregate", sscc(40)],
      ["aggregate", sscc(42)],
      ["disaggregate", sscc(40)],
      ["disaggregate", sscc(41)],
    ]);
  });

  it("reports a closing with what the unit holds, and each closing of the same unit as its own event", async () => {
    const h = harness();
    const c = await stocked(h, 2);
    const pallet = await unit(h, c, 50, "pallet");
    const box = await unit(h, c, 51, "case", pallet);
    await pack(h, c.packs.get("SN1") ?? "", box);
    await pack(h, c.packs.get("SN2") ?? "", pallet);
    await close(h, box);
    await close(h, pallet);
    const [caseEvent, palletEvent] = h.events.filter((e) => e.kind === "aggregate");
    expect(caseEvent).toMatchObject({
      sourceEntity: "LogisticUnit",
      sourceId: box,
      warehouseId: c.main,
      partner: null,
    });
    expect(caseEvent?.location).toMatchObject({ gln: GLN_RUH, market: "SA" });
    expect(caseEvent?.packs.map((p) => p.serial)).toEqual(["SN1"]);
    expect(caseEvent?.aggregations).toEqual([
      {
        sscc: sscc(51),
        companyPrefixLength: 7,
        level: "case",
        parentSscc: sscc(50),
        packKeys: [`${GTIN}|SN1`],
        childSsccs: [],
        childUnits: [],
      },
    ]);
    // The pallet names its case (reported by its own closing) with its prefix length, and its loose pack.
    expect(palletEvent?.packs.map((p) => p.serial)).toEqual(["SN2"]);
    expect(palletEvent?.aggregations?.[0]).toMatchObject({
      sscc: sscc(50),
      childSsccs: [sscc(51)],
      childUnits: [{ sscc: sscc(51), companyPrefixLength: 7 }],
    });
    // A write that does not move `closed` reports nothing.
    expect(
      await pharmaAggregationEvents({
        entity: "LogisticUnit",
        operation: "update",
        id: box,
        before: { closed: true },
        after: { closed: true },
        store: h.store,
        tenantId: TENANT,
      } as never),
    ).toEqual([]);
    expect(
      new Set(h.events.filter((e) => e.kind === "aggregate").map((e) => e.dedupeKey)).size,
    ).toBe(2);
  });

  it("a dispatch carries the packing of a unit loaded open (before closing existed), and only that", async () => {
    const h = harness();
    const c = await stocked(h, 2);
    const account = await pharmacy(h);
    const box = await unit(h, c, 60, "case");
    await pack(h, c.packs.get("SN1") ?? "", box);
    await pack(h, c.packs.get("SN2") ?? "", box);
    const s = await shipmentOf(h, c, account, "2");
    // An ADR-0549 deployment loaded units open; what it stored is what this reads after the upgrade.
    await h.store.update(TENANT, "LogisticUnit", box, { shipment_id: s.sh });
    expect(
      (await shipmentAggregation(h.store, TENANT, s.sh)).map((u) => [u.sscc, u.packKeys.length]),
    ).toEqual([[sscc(60), 2]]);
    const legacyDispatch: SupplyChainEvent = {
      ...(h.events[0] as SupplyChainEvent),
      kind: "dispatch",
      sourceEntity: "Shipment",
      sourceId: s.sh,
    };
    expect(
      (await withLogisticUnits(h.store, TENANT, [legacyDispatch]))[0]?.aggregations?.map(
        (u) => u.sscc,
      ),
    ).toEqual([sscc(60)]);
  });
});

async function draftReceipt(h: H, qty = 3) {
  const c = await serialPack(h);
  const r = await goodsReceipt(h, c, String(qty));
  return { ...c, ...r };
}

async function inbound(
  h: H,
  c: { main: string; gr: string },
  ref: number,
  level: "case" | "pallet",
  parent?: string,
) {
  return id(
    await h.ok("logisticUnit.create", {
      as: "clerk",
      body: {
        sscc: sscc(ref),
        level,
        warehouse_id: c.main,
        gs1_company_prefix_length: 7,
        origin: "received",
        goods_receipt_id: c.gr,
        ...(parent !== undefined ? { parent_unit_id: parent } : {}),
      },
    }),
  );
}

const scanInto = (
  h: H,
  c: { product: string; lot: string; rl: string },
  serial: string,
  unitId: string,
) =>
  h.ok("packSerial.create", {
    as: "clerk",
    body: {
      pharma_product_id: c.product,
      pharma_lot_id: c.lot,
      receipt_lot_id: c.rl,
      serial_number: serial,
      logistic_unit_id: unitId,
    },
  });

describe("receiving a supplier's cases and pallets (ADR-0555)", () => {
  it("records a received pallet with its cases and packs on a draft receipt, and closes them when it posts", async () => {
    const h = harness();
    const c = await draftReceipt(h, 3);
    // A received unit names its receipt; a unit packed here names none.
    expect(
      (
        await h.refused("logisticUnit.create", {
          as: "clerk",
          body: {
            sscc: sscc(70),
            level: "pallet",
            warehouse_id: c.main,
            gs1_company_prefix_length: 7,
            origin: "received",
          },
        })
      ).error,
    ).toBe("pharma_logistic_unit_origin_invalid");
    expect(
      (
        await h.refused("logisticUnit.create", {
          as: "clerk",
          body: {
            sscc: sscc(70),
            level: "pallet",
            warehouse_id: c.main,
            gs1_company_prefix_length: 7,
            goods_receipt_id: c.gr,
          },
        })
      ).error,
    ).toBe("pharma_logistic_unit_origin_invalid");
    // In the warehouse the receipt receives into.
    expect(
      (
        await h.refused("logisticUnit.create", {
          as: "clerk",
          body: {
            sscc: sscc(70),
            level: "pallet",
            warehouse_id: c.quarantine,
            gs1_company_prefix_length: 7,
            origin: "received",
            goods_receipt_id: c.gr,
          },
        })
      ).error,
    ).toBe("pharma_logistic_unit_warehouse_mismatch");
    const pallet = await inbound(h, c, 70, "pallet");
    const caseA = await inbound(h, c, 71, "case", pallet);
    const caseB = await inbound(h, c, 72, "case", pallet);
    // A case packed here does not go on a pallet still arriving.
    const local = await unit(h, c, 73, "case");
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: local },
          body: { parent_unit_id: pallet },
        })
      ).error,
    ).toBe("pharma_logistic_unit_receipt_mismatch");
    await h.del("logisticUnit.delete", { as: "clerk", params: { id: local } });
    await scanInto(h, c, "SN1", caseA);
    await scanInto(h, c, "SN2", caseA);
    await scanInto(h, c, "SN3", caseB);
    // A unit arriving on a receipt is closed by posting the receipt, not by hand.
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: caseA },
          body: { closed: true },
        })
      ).error,
    ).toBe("pharma_logistic_unit_inbound_pending");
    // A label scanned with nothing in it is not a unit the receipt received.
    const empty = await inbound(h, c, 74, "case", pallet);
    expect(
      (await h.refused("goodsReceipt.update", { params: { id: c.gr }, body: { status: "posted" } }))
        .error,
    ).toBe("pharma_logistic_unit_empty");
    await h.del("logisticUnit.delete", { as: "clerk", params: { id: empty } });
    await h.ok("goodsReceipt.update", { params: { id: c.gr }, body: { status: "posted" } });
    const packs = (await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[];
    expect(packs.map((p) => [p["serial_number"], p["status"]]).sort()).toEqual([
      ["SN1", "in_stock"],
      ["SN2", "in_stock"],
      ["SN3", "in_stock"],
    ]);
    const units = (await h.ok("logisticUnit.list", { as: "clerk" }))["data"] as EntityRecord[];
    expect(
      units.filter((u) => [pallet, caseA, caseB].includes(id(u))).map((u) => u["closed"]),
    ).toEqual([true, true, true]);
    // The receipt's receive carries the units it received, as they arrived; closing by posting reports no packing.
    expect(h.events.some((e) => e.kind === "aggregate")).toBe(false);
    const receive = h.events.filter((e) => e.kind === "receive");
    const withUnits = await withLogisticUnits(h.store, TENANT, receive);
    expect(
      withUnits[0]?.aggregations?.map((u) => [
        u.sscc,
        u.parentSscc,
        u.packKeys.length,
        u.childSsccs.length,
      ]),
    ).toEqual([
      [sscc(71), sscc(70), 2, 0],
      [sscc(72), sscc(70), 1, 0],
      [sscc(70), null, 0, 2],
    ]);
    expect(await receiptAggregation(h.store, TENANT, c.gr)).toHaveLength(3);
    // No received unit is recorded on a receipt once it is posted.
    expect(
      (
        await h.refused("logisticUnit.create", {
          as: "clerk",
          body: {
            sscc: sscc(75),
            level: "case",
            warehouse_id: c.main,
            gs1_company_prefix_length: 7,
            origin: "received",
            goods_receipt_id: c.gr,
          },
        })
      ).error,
    ).toBe("pharma_logistic_unit_receipt_locked");
  });

  it("keeps a unit on its own receipt while it arrives, and loads a received pallet intact once posted", async () => {
    const h = harness();
    const c = await draftReceipt(h, 2);
    const box = await inbound(h, c, 80, "case");
    await scanInto(h, c, "SN1", box);
    await scanInto(h, c, "SN2", box);
    // A pack of another receipt does not go into it.
    const other = await goodsReceipt(h, c, "1");
    const otherBox = id(
      await h.ok("logisticUnit.create", {
        as: "clerk",
        body: {
          sscc: sscc(81),
          level: "case",
          warehouse_id: c.main,
          gs1_company_prefix_length: 7,
          origin: "received",
          goods_receipt_id: other.gr,
        },
      }),
    );
    expect(
      (
        await h.refused("packSerial.create", {
          as: "clerk",
          body: {
            pharma_product_id: c.product,
            pharma_lot_id: c.lot,
            receipt_lot_id: other.rl,
            serial_number: "SN9",
            logistic_unit_id: box,
          },
        })
      ).error,
    ).toBe("pharma_logistic_unit_receipt_mismatch");
    // A pack being received goes only into a unit arriving with it: not into one packed here.
    const local = await unit(h, c, 82, "case");
    expect(
      (
        await h.refused("packSerial.create", {
          as: "clerk",
          body: {
            pharma_product_id: c.product,
            pharma_lot_id: c.lot,
            receipt_lot_id: other.rl,
            serial_number: "SN9",
            logistic_unit_id: local,
          },
        })
      ).error,
    ).toBe("pharma_logistic_unit_receipt_mismatch");
    await h.del("logisticUnit.delete", { as: "clerk", params: { id: otherBox } });
    await h.ok("goodsReceipt.update", { params: { id: c.gr }, body: { status: "posted" } });
    await h.ok("pharmaLot.release", { as: "qp", params: { id: c.lot } });
    const account = await pharmacy(h);
    const so = id(
      await h.ok("salesOrder.create", {
        body: { account_id: account, order_date: "2026-06-15", currency: "SAR" },
      }),
    );
    const line = id(
      await h.ok("salesOrderLine.create", {
        body: {
          sales_order_id: so,
          item_id: c.item,
          description: "Insulin",
          quantity: "2",
          unit_price: "80.00",
        },
      }),
    );
    const sh = id(
      await h.ok("shipment.create", { body: { sales_order_id: so, warehouse_id: c.main } }),
    );
    await h.ok("shipmentLot.create", {
      as: "clerk",
      body: { shipment_id: sh, sales_order_line_id: line, pharma_lot_id: c.lot, quantity: "2" },
    });
    await h.ok("logisticUnit.update", {
      as: "clerk",
      params: { id: box },
      body: { shipment_id: sh },
    });
    const picked = (
      (await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[]
    ).filter((p) => p["status"] === "picked");
    expect(picked.map((p) => p["serial_number"]).sort()).toEqual(["SN1", "SN2"]);
  });

  it("leaves a cancelled receipt's units as they arrived and frozen, and refuses the cancellation while one has moved (ADR-0562)", async () => {
    const h = harness();
    const c = await draftReceipt(h, 2);
    const pallet = await inbound(h, c, 100, "pallet");
    const box = await inbound(h, c, 101, "case", pallet);
    await scanInto(h, c, "SN1", box);
    await scanInto(h, c, "SN2", box);
    await h.ok("goodsReceipt.update", { params: { id: c.gr }, body: { status: "posted" } });
    await h.ok("pharmaLot.release", { as: "qp", params: { id: c.lot } });
    // Loaded on a shipment, the received pallet has moved: the receipt is not cancelled.
    const account = await pharmacy(h);
    const so = id(
      await h.ok("salesOrder.create", {
        body: { account_id: account, order_date: "2026-06-15", currency: "SAR" },
      }),
    );
    const line = id(
      await h.ok("salesOrderLine.create", {
        body: {
          sales_order_id: so,
          item_id: c.item,
          description: "Insulin",
          quantity: "2",
          unit_price: "80.00",
        },
      }),
    );
    const sh = id(
      await h.ok("shipment.create", { body: { sales_order_id: so, warehouse_id: c.main } }),
    );
    await h.ok("shipmentLot.create", {
      as: "clerk",
      body: { shipment_id: sh, sales_order_line_id: line, pharma_lot_id: c.lot, quantity: "2" },
    });
    await h.ok("logisticUnit.update", {
      as: "clerk",
      params: { id: pallet },
      body: { shipment_id: sh },
    });
    expect(
      (
        await h.refused("goodsReceipt.update", {
          params: { id: c.gr },
          body: { status: "cancelled" },
        })
      ).error,
    ).toBe("pharma_receipt_not_reversible");
    await h.ok("logisticUnit.update", {
      as: "clerk",
      params: { id: pallet },
      body: { shipment_id: null },
    });
    await h.ok("shipment.cancel", { params: { id: sh } });
    // A pack packed into a unit made here is unpacked first.
    await close(h, pallet, false);
    await close(h, box, false);
    const sn2 = id(
      ((await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[]).find(
        (p) => p["serial_number"] === "SN2",
      ) as EntityRecord,
    );
    await pack(h, sn2, null);
    const local = await unit(h, c, 102, "case");
    await pack(h, sn2, local);
    const foreign = await h.refused("goodsReceipt.update", {
      params: { id: c.gr },
      body: { status: "cancelled" },
    });
    expect([foreign.error, foreign.body["serialNumber"], foreign.body["sscc"]]).toEqual([
      "pharma_receipt_not_reversible",
      "SN2",
      sscc(102),
    ]);
    await pack(h, sn2, null);
    await pack(h, sn2, box);
    await h.ok("goodsReceipt.update", { params: { id: c.gr }, body: { status: "cancelled" } });
    // The units stay as they arrived; nothing reopens, unpacks or repacks them.
    const packs = (await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[];
    expect(
      packs.map((p) => [p["serial_number"], p["status"], p["logistic_unit_id"]]).sort(),
    ).toEqual([
      ["SN1", "expected", box],
      ["SN2", "expected", box],
    ]);
    expect(
      (
        await h.refused("logisticUnit.update", {
          as: "clerk",
          params: { id: box },
          body: { closed: true },
        })
      ).error,
    ).toBe("pharma_logistic_unit_receipt_cancelled");
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: sn2 },
          body: { logistic_unit_id: null },
        })
      ).error,
    ).toBe("pharma_logistic_unit_receipt_cancelled");
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: sn2 },
          body: { logistic_unit_id: local },
        })
      ).error,
    ).toBe("pharma_pack_aggregated");
  });

  it("receives a cancelled receipt's packs again, each leaving the frozen unit as it is scanned onto the new receipt (ADR-0562)", async () => {
    const h = harness();
    const c = await draftReceipt(h, 2);
    const box = await inbound(h, c, 110, "case");
    await scanInto(h, c, "SN1", box);
    await scanInto(h, c, "SN2", box);
    await h.ok("goodsReceipt.update", { params: { id: c.gr }, body: { status: "posted" } });
    await h.ok("goodsReceipt.update", { params: { id: c.gr }, body: { status: "cancelled" } });
    const byNumber = new Map(
      ((await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[]).map((p) => [
        String(p["serial_number"]),
        id(p),
      ]),
    );
    const again = await goodsReceipt(h, c, "2");
    const box2 = id(
      await h.ok("logisticUnit.create", {
        as: "clerk",
        body: {
          sscc: sscc(111),
          level: "case",
          warehouse_id: c.main,
          gs1_company_prefix_length: 7,
          origin: "received",
          goods_receipt_id: again.gr,
        },
      }),
    );
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: byNumber.get("SN2") ?? "" },
          body: { receipt_lot_id: again.rl },
        })
      ).error,
    ).toBe("pharma_logistic_unit_receipt_cancelled");
    await h.ok("packSerial.update", {
      as: "clerk",
      params: { id: byNumber.get("SN1") ?? "" },
      body: { receipt_lot_id: again.rl, logistic_unit_id: box2 },
    });
    await h.ok("packSerial.update", {
      as: "clerk",
      params: { id: byNumber.get("SN2") ?? "" },
      body: { receipt_lot_id: again.rl, logistic_unit_id: null },
    });
    await h.ok("goodsReceipt.update", { params: { id: again.gr }, body: { status: "posted" } });
    const after = (await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[];
    expect(
      after.map((p) => [p["serial_number"], p["status"], p["logistic_unit_id"] ?? null]).sort(),
    ).toEqual([
      ["SN1", "in_stock", box2],
      ["SN2", "in_stock", null],
    ]);
  });

  it("unpacks a received case once it is reopened, which reports the unpacking", async () => {
    const h = harness();
    const c = await draftReceipt(h, 1);
    const box = await inbound(h, c, 90, "case");
    await scanInto(h, c, "SN1", box);
    await h.ok("goodsReceipt.update", { params: { id: c.gr }, body: { status: "posted" } });
    const packId = id(
      (
        (await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[]
      )[0] as EntityRecord,
    );
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: packId },
          body: { logistic_unit_id: null },
        })
      ).error,
    ).toBe("pharma_logistic_unit_closed");
    await close(h, box, false);
    await pack(h, packId, null);
    expect(
      h.events
        .filter((e) => e.kind === "disaggregate")
        .map((e) => [e.reference, e.packs.map((p) => p.serial)]),
    ).toEqual([[sscc(90), ["SN1"]]]);
  });
});
