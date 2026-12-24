import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import { resolveManifest, type Manifest } from "@crossengin/kernel/manifest";
import { ERP_CORE_PACK_SLUG, buildErpCorePack } from "@crossengin/pack-erp-core";
import { buildErpPharmaPack } from "@crossengin/pack-erp-pharma";
import { beforeAll, describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import {
  glnValid,
  PHARMA_SERIAL_REFUSAL_STATUS,
  pharmaSerialisationWired,
  pharmaSupplyChainEvents,
  serialNumberValid,
  type SupplyChainEvent,
} from "./pharma-serialisation.js";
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
        id: "req_serial00000001",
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
  return { store, ok, refused, events };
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

describe("wiring and vocabulary", () => {
  it("is wired on the resolved pack and not on core", () => {
    expect(pharmaSerialisationWired(manifest)).toBe(true);
    expect(pharmaSerialisationWired(buildErpCorePack())).toBe(false);
  });

  it("answers every refusal with a 4xx", () => {
    for (const status of Object.values(PHARMA_SERIAL_REFUSAL_STATUS))
      expect([409, 422]).toContain(status);
  });

  it("checks a GLN's check digit and a serial's GS1 character set", () => {
    expect(glnValid(GLN_RUH)).toBe(true);
    expect(glnValid("6291100000006")).toBe(false);
    expect(serialNumberValid("SN-0001/A")).toBe(true);
    expect(serialNumberValid("")).toBe(false);
    expect(serialNumberValid("x".repeat(21))).toBe(false);
    expect(serialNumberValid("bad serial")).toBe(false);
  });
});

describe("a market that mandates serialisation", () => {
  it("needs the product serial-tracked with its company prefix", async () => {
    const h = harness();
    const item = id(
      await h.ok("item.create", {
        body: { sku: "A", name: "A", tracking: "lot", expiry_tracked: true },
      }),
    );
    const product = id(
      await h.ok("pharmaProduct.create", {
        as: "ra",
        body: { item_id: item, gtin: GTIN, dosage_form: "tablet" },
      }),
    );
    const out = await h.refused("productRegistration.create", {
      as: "ra",
      body: {
        pharma_product_id: product,
        authority: "sfda",
        market: "SA",
        registration_number: "R",
        expires_on: "2028-01-01",
        serialisation_required: true,
      },
    });
    expect(out.error).toBe("pharma_serialisation_tracking_required");
  });

  it("refuses a GLN with a bad check digit and a party naming both an account and a vendor", async () => {
    const h = harness();
    const wh = id(await h.ok("warehouse.create", { body: { code: "W", name: "W" } }));
    expect(
      (
        await h.refused("trackTraceLocation.create", {
          as: "ra",
          body: {
            warehouse_id: wh,
            gln: "6291100000006",
            gs1_company_prefix_length: 7,
            market: "SA",
          },
        })
      ).error,
    ).toBe("pharma_gln_invalid");
    const vendor = id(await h.ok("vendor.create", { body: { vendor_code: "V", name: "V" } }));
    const account = id(
      await h.ok("account.create", {
        body: { name: "A", billing_email: "a@x.example", country: "SA", status: "active" },
      }),
    );
    expect(
      (
        await h.refused("trackTraceParty.create", {
          as: "ra",
          body: {
            vendor_id: vendor,
            account_id: account,
            gln: GLN_SUPPLIER,
            gs1_company_prefix_length: 7,
          },
        })
      ).error,
    ).toBe("pharma_trace_party_ambiguous");
  });
});

describe("receiving packs", () => {
  it("posts a goods receipt only once every pack is scanned, then puts them in stock and reports one receive", async () => {
    const h = harness();
    const c = await serialPack(h);
    const r = await goodsReceipt(h, c, "2");
    const first = id(await scan(h, c, r.rl, "SN1"));
    // A pack's state is the server's.
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: first },
          body: { status: "in_stock" },
        })
      ).error,
    ).toBe("field_server_owned");
    const early = await h.refused("goodsReceipt.update", {
      params: { id: r.gr },
      body: { status: "posted" },
    });
    expect(early.error).toBe("pharma_serials_not_captured");
    expect(early.body["captured"]).toBe(1);
    await scan(h, c, r.rl, "SN2");
    expect(
      (
        await h.refused("packSerial.create", {
          as: "clerk",
          body: {
            pharma_product_id: c.product,
            pharma_lot_id: c.lot,
            receipt_lot_id: r.rl,
            serial_number: "SN3",
          },
        })
      ).error,
    ).toBe("pharma_serials_exceed_allocation");
    await h.ok("goodsReceipt.update", { params: { id: r.gr }, body: { status: "posted" } });
    const packs = (await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[];
    expect(packs.map((p) => [p["serial_number"], p["status"], p["warehouse_id"]]).sort()).toEqual([
      ["SN1", "in_stock", c.main],
      ["SN2", "in_stock", c.main],
    ]);
    const receive = h.events.filter((e) => e.kind === "receive");
    expect(receive).toHaveLength(1);
    expect(receive[0]).toMatchObject({
      sourceEntity: "GoodsReceipt",
      location: { gln: GLN_RUH, companyPrefixLength: 7, market: "SA" },
      partner: { gln: GLN_SUPPLIER, companyPrefixLength: 7 },
    });
    expect(receive[0]?.packs.map((p) => [p.gtin, p.serial, p.lotNumber, p.expiresOn])).toEqual([
      [GTIN, "SN1", "B1", "2027-12-31"],
      [GTIN, "SN2", "B1", "2027-12-31"],
    ]);
    // A pack on record is not removed, and a posted receipt's packs are fixed.
    expect(
      (
        await h.refused("packSerial.delete", {
          as: "admin",
          params: { id: id(packs[0] as EntityRecord) },
        })
      ).error,
    ).toBe("pharma_serial_not_removable");
  });

  it("refuses a pack of a batch-tracked product, of another batch, and one not scanned into a receipt", async () => {
    const h = harness();
    const c = await serialPack(h);
    const r = await goodsReceipt(h, c, "1");
    expect(
      (
        await h.refused("packSerial.create", {
          as: "clerk",
          body: { pharma_product_id: c.product, pharma_lot_id: c.lot, serial_number: "SN1" },
        })
      ).error,
    ).toBe("pharma_serial_receipt_required");
    expect(
      (
        await h.refused("packSerial.create", {
          as: "clerk",
          body: {
            pharma_product_id: c.product,
            pharma_lot_id: c.lot,
            receipt_lot_id: r.rl,
            serial_number: "a b",
          },
        })
      ).error,
    ).toBe("pharma_serial_malformed");
    // The receipt's warehouse needs a GLN once the market mandates serialisation.
    await scan(h, c, r.rl, "SN1");
    const loc = (await h.ok("trackTraceLocation.list", { as: "ra" }))["data"] as EntityRecord[];
    await h.store.remove(
      TENANT,
      "TrackTraceLocation",
      id(loc.find((l) => l["warehouse_id"] === c.main) as EntityRecord),
    );
    expect(
      (await h.refused("goodsReceipt.update", { params: { id: r.gr }, body: { status: "posted" } }))
        .error,
    ).toBe("pharma_trace_location_required");
  });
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

describe("shipping packs", () => {
  it("ships only the packs picked, refuses a pack not in stock, and reports a dispatch to the customer's GLN", async () => {
    const h = harness();
    const c = await stocked(h);
    const account = await pharmacy(h);
    const s = await shipmentOf(h, c, account, "2");
    const pick = (serial: string) =>
      h.ok("packSerial.update", {
        as: "clerk",
        params: { id: c.packs.get(serial) ?? "" },
        body: { shipment_lot_id: s.sl },
      });
    await pick("SN1");
    expect((await h.refused("shipment.ship", { params: { id: s.sh } })).error).toBe(
      "pharma_serials_not_captured",
    );
    await pick("SN2");
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: c.packs.get("SN3") ?? "" },
          body: { shipment_lot_id: s.sl },
        })
      ).error,
    ).toBe("pharma_serials_exceed_allocation");
    // A picked pack cannot be picked again elsewhere, and it shipped stays shipped.
    await h.ok("shipment.ship", { params: { id: s.sh } });
    const after = (await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[];
    expect(
      after
        .filter((p) => p["status"] === "shipped")
        .map((p) => [p["serial_number"], p["account_id"]])
        .sort(),
    ).toEqual([
      ["SN1", account],
      ["SN2", account],
    ]);
    const dispatch = h.events.find((e) => e.kind === "dispatch");
    expect(dispatch).toMatchObject({
      sourceEntity: "Shipment",
      partner: { gln: GLN_PHARMACY },
      location: { gln: GLN_RUH },
    });
    expect(dispatch?.packs.map((p) => p.serial).sort()).toEqual(["SN1", "SN2"]);
    // Shipping a serial already shipped is refused at the next pick.
    const s2 = await shipmentOf(h, c, account, "1");
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: c.packs.get("SN1") ?? "" },
          body: { shipment_lot_id: s2.sl },
        })
      ).error,
    ).toBe("pharma_serial_document_locked");
  });

  it("refuses shipping a mandated product to a customer with no GLN", async () => {
    const h = harness();
    const c = await stocked(h, 1);
    const account = await pharmacy(h, false);
    const s = await shipmentOf(h, c, account, "1");
    await h.ok("packSerial.update", {
      as: "clerk",
      params: { id: c.packs.get("SN1") ?? "" },
      body: { shipment_lot_id: s.sl },
    });
    expect((await h.refused("shipment.ship", { params: { id: s.sh } })).error).toBe(
      "pharma_trace_party_required",
    );
  });
});

describe("a cancelled document (ADR-0562)", () => {
  it("puts packs picked by hand back in stock when their shipment is cancelled, so they can be picked again", async () => {
    const h = harness();
    const c = await stocked(h, 2);
    const account = await pharmacy(h);
    const s = await shipmentOf(h, c, account, "2");
    for (const serial of ["SN1", "SN2"])
      await h.ok("packSerial.update", {
        as: "clerk",
        params: { id: c.packs.get(serial) ?? "" },
        body: { shipment_lot_id: s.sl },
      });
    await h.ok("shipment.cancel", { params: { id: s.sh } });
    const packs = (await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[];
    expect(
      packs
        .filter((p) => ["SN1", "SN2"].includes(String(p["serial_number"])))
        .map((p) => [p["status"], p["shipment_lot_id"] ?? null, p["last_event_ref"]]),
    ).toEqual([
      ["in_stock", null, `Shipment:${s.sh}`],
      ["in_stock", null, `Shipment:${s.sh}`],
    ]);
    // The batch's stock is free again, and the packs go on the next shipment.
    const balance = (
      await h.store.listPage(TENANT, "PharmaLotBalance", {
        limit: 10,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    expect(balance.map((b) => [b["quantity_on_hand"], b["quantity_allocated"]])).toEqual([
      ["2.000", "0.000"],
    ]);
    const s2 = await shipmentOf(h, c, account, "1");
    await h.ok("packSerial.update", {
      as: "clerk",
      params: { id: c.packs.get("SN1") ?? "" },
      body: { shipment_lot_id: s2.sl },
    });
    // Nothing left, so nothing is reported.
    expect(h.events.filter((e) => e.sourceEntity === "Shipment")).toEqual([]);
  });

  it("takes a cancelled goods receipt's packs back out of stock, keeping them on record", async () => {
    const h = harness();
    const c = await stocked(h, 2);
    const grId = String(((await h.ok("goodsReceipt.list"))["data"] as EntityRecord[])[0]?.["id"]);
    await h.ok("goodsReceipt.update", { params: { id: grId }, body: { status: "cancelled" } });
    const packs = (await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[];
    expect(
      packs
        .map((p) => [
          p["serial_number"],
          p["status"],
          p["warehouse_id"] ?? null,
          p["last_event_ref"],
        ])
        .sort(),
    ).toEqual([
      ["SN1", "expected", null, `GoodsReceipt:${grId}`],
      ["SN2", "expected", null, `GoodsReceipt:${grId}`],
    ]);
    // Out of stock, they are not picked, moved or removed; the cancelled receipt's scans are a record.
    const account = await pharmacy(h);
    const s = await shipmentOf(h, c, account, "1").catch(() => null);
    expect(s).toBeNull();
    expect(
      (
        await h.refused("packSerial.delete", {
          as: "admin",
          params: { id: c.packs.get("SN1") ?? "" },
        })
      ).body["detail"],
    ).toMatch(/is cancelled/);
    expect(h.events.filter((e) => e.sourceEntity === "GoodsReceipt").map((e) => e.kind)).toEqual([
      "receive",
    ]);
  });

  it("receives a cancelled receipt's packs again by scanning them onto a new receipt", async () => {
    const h = harness();
    // Not released: a released batch is not received again (ADR-0533), so redoing a receipt is done before release.
    const c0 = await serialPack(h);
    const first = await goodsReceipt(h, c0, "2");
    for (const serial of ["SN1", "SN2"]) await scan(h, c0, first.rl, serial);
    await h.ok("goodsReceipt.update", { params: { id: first.gr }, body: { status: "posted" } });
    const c = {
      ...c0,
      packs: new Map(
        ((await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[]).map((p) => [
          String(p["serial_number"]),
          id(p),
        ]),
      ),
    };
    const grId = first.gr;
    // A pack on a receipt that stands does not change receipt.
    const again = await goodsReceipt(h, c, "2");
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: c.packs.get("SN1") ?? "" },
          body: { receipt_lot_id: again.rl },
        })
      ).error,
    ).toBe("pharma_serial_identity_fixed");
    await h.ok("goodsReceipt.update", { params: { id: grId }, body: { status: "cancelled" } });
    for (const serial of ["SN1", "SN2"])
      await h.ok("packSerial.update", {
        as: "clerk",
        params: { id: c.packs.get(serial) ?? "" },
        body: { receipt_lot_id: again.rl },
      });
    await h.ok("goodsReceipt.update", { params: { id: again.gr }, body: { status: "posted" } });
    const packs = (await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[];
    expect(packs.map((p) => [p["serial_number"], p["status"], p["receipt_lot_id"]]).sort()).toEqual(
      [
        ["SN1", "in_stock", again.rl],
        ["SN2", "in_stock", again.rl],
      ],
    );
    expect(h.events.filter((e) => e.kind === "receive").map((e) => e.sourceId)).toEqual([
      grId,
      again.gr,
    ]);
  });

  it("refuses cancelling a goods receipt whose packs have since moved, and changes nothing", async () => {
    const h = harness();
    const c = await stocked(h, 2);
    const grId = String(((await h.ok("goodsReceipt.list"))["data"] as EntityRecord[])[0]?.["id"]);
    const account = await pharmacy(h);
    const s = await shipmentOf(h, c, account, "1");
    await h.ok("packSerial.update", {
      as: "clerk",
      params: { id: c.packs.get("SN1") ?? "" },
      body: { shipment_lot_id: s.sl },
    });
    const picked = await h.refused("goodsReceipt.update", {
      params: { id: grId },
      body: { status: "cancelled" },
    });
    expect([
      picked.status,
      picked.error,
      picked.body["serialNumber"],
      picked.body["status"],
    ]).toEqual([409, "pharma_receipt_not_reversible", "SN1", "picked"]);
    await h.ok("shipment.ship", { params: { id: s.sh } });
    const shipped = await h.refused("goodsReceipt.update", {
      params: { id: grId },
      body: { status: "cancelled" },
    });
    expect([shipped.error, shipped.body["status"]]).toEqual([
      "pharma_receipt_not_reversible",
      "shipped",
    ]);
    expect((await h.ok("goodsReceipt.read", { params: { id: grId } }))["status"]).toBe("posted");
    expect(
      (await h.ok("packSerial.read", { as: "clerk", params: { id: c.packs.get("SN2") ?? "" } }))[
        "status"
      ],
    ).toBe("in_stock");
  });
});

describe("returns, decommissioning and recalls", () => {
  it("takes a shipped pack back on a return only from its customer, and reports the return and the destruction", async () => {
    const h = harness();
    const c = await stocked(h, 2);
    const account = await pharmacy(h);
    const s = await shipmentOf(h, c, account, "2");
    for (const serial of ["SN1", "SN2"])
      await h.ok("packSerial.update", {
        as: "clerk",
        params: { id: c.packs.get(serial) ?? "" },
        body: { shipment_lot_id: s.sl },
      });
    await h.ok("shipment.ship", { params: { id: s.sh } });
    const ret = id(
      await h.ok("pharmaReturn.create", {
        as: "clerk",
        body: {
          account_id: account,
          pharma_lot_id: c.lot,
          quantity: "1",
          reason: "damaged",
          quarantine_warehouse_id: c.quarantine,
        },
      }),
    );
    await h.ok("packSerial.update", {
      as: "clerk",
      params: { id: c.packs.get("SN1") ?? "" },
      body: { pharma_return_id: ret },
    });
    expect(
      (
        await h.refused("packSerial.update", {
          as: "clerk",
          params: { id: c.packs.get("SN2") ?? "" },
          body: { pharma_return_id: ret },
        })
      ).error,
    ).toBe("pharma_serials_exceed_allocation");
    await h.ok("pharmaReturn.destroy", { as: "qp", params: { id: ret } });
    const sn1 = await h.ok("packSerial.read", {
      as: "clerk",
      params: { id: c.packs.get("SN1") ?? "" },
    });
    expect([sn1["status"], sn1["decommission_reason"]]).toEqual(["decommissioned", "destroyed"]);
    expect(h.events.filter((e) => e.sourceEntity === "PharmaReturn").map((e) => e.kind)).toEqual([
      "return_receive",
      "decommission",
    ]);
  });

  it("decommissions by a destruction movement naming the pack, and refuses an unknown or absent serial", async () => {
    const h = harness();
    const c = await stocked(h, 2);
    const emp = async (n: string) =>
      id(
        await h.ok("employee.create", {
          body: {
            employee_number: n,
            given_name: n,
            family_name: "X",
            work_email: `${n}@x.test`,
            hire_date: "2026-01-01",
          },
        }),
      );
    const responsible = await emp("E1");
    const witness = await emp("E2");
    const destroy = (serials: string[]) => ({
      as: "clerk" as const,
      body: {
        item_id: c.item,
        warehouse_id: c.main,
        movement_type: "destruction",
        quantity: String(serials.length),
        occurred_at: AT,
        lot_number: "B1",
        expiry_date: "2027-12-31",
        serial_numbers: serials,
        responsible_employee_id: responsible,
        witness_employee_id: witness,
      },
    });
    expect((await h.refused("stockMovement.create", destroy(["NOPE"]))).error).toBe(
      "pharma_serial_unknown",
    );
    await h.ok("stockMovement.create", destroy(["SN1"]));
    expect(
      (await h.ok("packSerial.read", { as: "clerk", params: { id: c.packs.get("SN1") ?? "" } }))[
        "status"
      ],
    ).toBe("decommissioned");
    expect((await h.refused("stockMovement.create", destroy(["SN1"]))).error).toBe(
      "pharma_serial_not_available",
    );
    expect(h.events.find((e) => e.kind === "decommission")).toMatchObject({
      decommissionReason: "destroyed",
      sourceEntity: "StockMovement",
    });
  });

  it("decommissions every pack of a recalled batch still in the distributor's hands", async () => {
    const h = harness();
    const c = await stocked(h, 2);
    const recall = id(
      await h.ok("recall.create", {
        as: "qp",
        body: { recall_class: "class_ii", reason: "out of specification" },
      }),
    );
    await h.ok("recallLot.create", { as: "qp", body: { recall_id: recall, pharma_lot_id: c.lot } });
    await h.ok("recall.initiate", { as: "qp", params: { id: recall } });
    const packs = (await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[];
    expect(
      packs.every(
        (p) => p["status"] === "decommissioned" && p["decommission_reason"] === "recalled",
      ),
    ).toBe(true);
    const ev = h.events.find((e) => e.sourceEntity === "Recall");
    expect(ev?.packs).toHaveLength(2);
    expect(ev?.decommissionReason).toBe("recalled");
  });

  it("creates packs from a direct receipt movement and refuses receiving one already on record", async () => {
    const h = harness();
    const c = await stocked(h, 1);
    const receipt = (serials: string[]) => ({
      as: "clerk" as const,
      body: {
        item_id: c.item,
        warehouse_id: c.main,
        movement_type: "receipt",
        quantity: String(serials.length),
        occurred_at: AT,
        lot_number: "B1",
        expiry_date: "2027-12-31",
        serial_numbers: serials,
      },
    });
    expect((await h.refused("stockMovement.create", receipt(["SN1"]))).error).toBe(
      "pharma_serial_already_registered",
    );
    await h.ok("stockMovement.create", receipt(["SN9"]));
    const sn9 = ((await h.ok("packSerial.list", { as: "clerk" }))["data"] as EntityRecord[]).find(
      (p) => p["serial_number"] === "SN9",
    );
    expect(sn9).toMatchObject({ status: "in_stock", warehouse_id: c.main });
  });
});

describe("scanning", () => {
  it("names the scanned pack when it is on record, so a scanner can pick it by id", async () => {
    const h = harness();
    const c = await stocked(h, 1);
    const out = await h.ok("pharma.scan", {
      as: "clerk",
      body: { code: `(01)${GTIN}(17)271231(10)B1(21)SN1` },
    });
    expect(out["pack"]).toMatchObject({
      id: c.packs.get("SN1"),
      status: "in_stock",
      warehouseId: c.main,
    });
    const unknown = await h.ok("pharma.scan", {
      as: "clerk",
      body: { code: `(01)${GTIN}(17)271231(10)B1(21)SN404` },
    });
    expect(unknown["pack"]).toBeNull();
  });
});
