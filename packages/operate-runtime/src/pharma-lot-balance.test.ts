import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import { resolveManifest, type Manifest } from "@crossengin/kernel/manifest";
import { ERP_CORE_PACK_SLUG, buildErpCorePack } from "@crossengin/pack-erp-core";
import { buildErpPharmaPack } from "@crossengin/pack-erp-pharma";
import { beforeAll, describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import {
  PHARMA_LOT_BALANCE_REBUILD_OPERATION_ID,
  PHARMA_LOT_BALANCE_RECONCILE_OPERATION_ID,
} from "./pharma-lot-balance-handler.js";
import {
  PHARMA_LOT_BALANCE_ENTITY,
  pharmaLotBalanceWired,
  reconcilePharmaLotBalances,
} from "./pharma-lot-balance.js";
import { InMemorySettingsStore } from "./settings.js";
import { InMemoryEntityStore, type EntityRecord } from "./store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const AT = "2026-06-15T12:00:00.000Z";

/** Three people: the receiving clerk, the qualified person, and a second QA/RA person. */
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

let manifest: Manifest;
beforeAll(async () => {
  const core = buildErpCorePack();
  manifest = await resolveManifest(buildErpPharmaPack(), {
    registry: { getManifest: async (id) => (id === ERP_CORE_PACK_SLUG ? core : null) },
  });
});

function principal(who: Person, role = ROLE_OF[who]): ResolvedPrincipal {
  return {
    principalId: PEOPLE[who],
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "bearer_jwt",
    grantedScopes: [role],
    abacAttributes: {},
    mfaProofAgeSeconds: null,
    resolvedAt: AT,
  };
}

interface Opts {
  readonly as?: Person;
  readonly role?: string;
  readonly params?: Record<string, string>;
  readonly body?: Record<string, unknown>;
}

function harness() {
  const store = new InMemoryEntityStore();
  const settingsStore = new InMemorySettingsStore();
  void settingsStore.put(TENANT, {});
  const clock = { now: () => new Date(AT) };
  const server = compileOperateServer(manifest, {
    store,
    clock,
    settingsStore,
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous" }),
  });
  const call = async (opId: string, opts: Opts = {}): Promise<HandlerOutput> => {
    const route = server.routes.list().find((r) => r.operationId === opId);
    if (route === undefined) throw new Error(`no route ${opId}`);
    const handler = server.handlers.resolve(opId);
    if (handler === undefined || handler === null) throw new Error(`no handler for ${opId}`);
    return handler({
      request: buildIncomingRequest({
        id: "req_pharmabal0001",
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
      principal: principal(opts.as ?? "admin", opts.role),
      params: opts.params ?? {},
      parsedBody: opts.body ?? null,
    });
  };
  const ok = async (opId: string, opts?: Opts): Promise<EntityRecord> => {
    const out = await call(opId, opts);
    if (out.kind !== "json" || out.status >= 300) {
      throw new Error(
        `${opId} → ${out.kind === "json" ? `${out.status} ${JSON.stringify(out.body)}` : out.kind}`,
      );
    }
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
  return { store, call, ok, refused };
}

type H = ReturnType<typeof harness>;
const id = (r: EntityRecord): string => String(r["id"]);

/** GTINs with valid check digits. */
const GTIN_A = "06291100012343";

async function catalogue(h: H, opts: { controlled?: string } = {}) {
  const item = id(
    await h.ok("item.create", {
      body: {
        sku: "AMOX-500",
        name: "Amoxicillin 500mg",
        tracking: "lot",
        expiry_tracked: true,
        standard_cost: "2.0000",
      },
    }),
  );
  const product = id(
    await h.ok("pharmaProduct.create", {
      as: "ra",
      body: {
        item_id: item,
        gtin: GTIN_A,
        dosage_form: "capsule",
        storage_class: "ambient",
        controlled_schedule: opts.controlled ?? "none",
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
  const lot = async (lotNumber: string, expiresOn: string): Promise<string> =>
    id(
      await h.ok("pharmaLot.create", {
        as: "clerk",
        body: {
          pharma_product_id: product,
          item_id: item,
          lot_number: lotNumber,
          expires_on: expiresOn,
          manufactured_on: "2025-01-01",
        },
      }),
    );
  const receive = (lotNumber: string, expiresOn: string, qty: string, warehouse = main) =>
    h.ok("stockMovement.create", {
      as: "clerk",
      body: {
        item_id: item,
        warehouse_id: warehouse,
        movement_type: "receipt",
        quantity: qty,
        occurred_at: AT,
        lot_number: lotNumber,
        expiry_date: expiresOn,
      },
    });
  return { item, product, main, quarantine, lot, receive };
}

async function customer(
  h: H,
  opts: { licenceExpires?: string; minShelfDays?: number; narcotics?: boolean } = {},
) {
  const account = id(
    await h.ok("account.create", {
      body: {
        name: "Al Shifa Pharmacy",
        billing_email: "ap@alshifa.example",
        country: "SA",
        status: "active",
      },
    }),
  );
  await h.ok("pharmaCustomer.create", {
    as: "ra",
    body: {
      account_id: account,
      customer_type: "pharmacy",
      market: "SA",
      minimum_shelf_life_days: opts.minShelfDays ?? 0,
    },
  });
  await h.ok("customerLicence.create", {
    as: "ra",
    body: {
      account_id: account,
      licence_type: "pharmacy",
      licence_number: "PH-123",
      authority: "sfda",
      expires_on: opts.licenceExpires ?? "2027-12-31",
      authorises_narcotics: opts.narcotics ?? false,
    },
  });
  return account;
}

async function register(h: H, product: string, price = "50.00") {
  return h.ok("productRegistration.create", {
    as: "ra",
    body: {
      pharma_product_id: product,
      authority: "sfda",
      market: "SA",
      registration_number: `SFDA-${product}`,
      expires_on: "2028-01-01",
      public_price: price,
      currency: "SAR",
    },
  });
}

async function order(h: H, account: string, item: string, qty: string, price = "40.00") {
  const so = id(
    await h.ok("salesOrder.create", {
      body: { account_id: account, order_date: "2026-06-15", currency: "SAR" },
    }),
  );
  const line = id(
    await h.ok("salesOrderLine.create", {
      body: {
        sales_order_id: so,
        item_id: item,
        description: "Amoxicillin",
        quantity: qty,
        unit_price: price,
      },
    }),
  );
  return { so, line };
}

async function balances(h: H, lot: string): Promise<readonly EntityRecord[]> {
  const page = await h.store.listPage(TENANT, PHARMA_LOT_BALANCE_ENTITY, {
    limit: 50,
    cursor: null,
    sort: [],
    filters: [{ field: "pharma_lot_id", op: "eq", value: lot }],
  });
  return page.records;
}

const onHand = (r: EntityRecord | undefined): string => String(r?.["quantity_on_hand"]);
const allocated = (r: EntityRecord | undefined): string => String(r?.["quantity_allocated"]);

describe("the stored batch balance (ADR-0542)", () => {
  it("is wired on the resolved pack and not on core alone", () => {
    expect(pharmaLotBalanceWired(manifest)).toBe(true);
    expect(pharmaLotBalanceWired(buildErpCorePack())).toBe(false);
  });

  it("moves with every lot-naming movement and agrees with the derived balance", async () => {
    const h = harness();
    const c = await catalogue(h);
    const lot = await c.lot("L1", "2026-12-31");
    await c.receive("L1", "2026-12-31", "10");
    let rows = await balances(h, lot);
    expect(rows).toHaveLength(1);
    expect(Number(onHand(rows[0]))).toBe(10);
    expect(rows[0]?.["lot_number"]).toBe("L1");
    expect(rows[0]?.["expires_on"]).toBe("2026-12-31");
    await h.ok("pharmaLot.release", { as: "qp", params: { id: lot } });
    await h.ok("stockMovement.create", {
      as: "clerk",
      body: {
        item_id: c.item,
        warehouse_id: c.main,
        movement_type: "issue",
        quantity: "4",
        occurred_at: AT,
        lot_number: "L1",
        expiry_date: "2026-12-31",
      },
    });
    rows = await balances(h, lot);
    expect(Number(onHand(rows[0]))).toBe(6);
    const rec = await reconcilePharmaLotBalances(h.store, TENANT);
    expect(rec.disagree).toEqual([]);
    expect(rec.unmaterialised).toEqual([]);
    expect(rec.agree).toBe(1);
  });

  it("refuses taking more than is free, from the stored row", async () => {
    const h = harness();
    const c = await catalogue(h);
    const lot = await c.lot("L1", "2026-12-31");
    await c.receive("L1", "2026-12-31", "5");
    await h.ok("pharmaLot.release", { as: "qp", params: { id: lot } });
    const r = await h.refused("stockMovement.create", {
      as: "clerk",
      body: {
        item_id: c.item,
        warehouse_id: c.main,
        movement_type: "issue",
        quantity: "6",
        occurred_at: AT,
        lot_number: "L1",
        expiry_date: "2026-12-31",
      },
    });
    expect(r.error).toBe("pharma_lot_insufficient");
    expect(Number(onHand((await balances(h, lot))[0]))).toBe(5);
  });

  it("counts picks as allocated, takes them out of on-hand when shipped, and agrees throughout", async () => {
    const h = harness();
    const c = await catalogue(h);
    await register(h, c.product);
    const lot = await c.lot("L1", "2026-12-31");
    await c.receive("L1", "2026-12-31", "10");
    await h.ok("pharmaLot.release", { as: "qp", params: { id: lot } });
    const account = await customer(h);
    const { so, line } = await order(h, account, c.item, "4");
    await h.ok("salesOrder.confirm", { params: { id: so } });
    const sh = id(
      await h.ok("shipment.create", { body: { sales_order_id: so, warehouse_id: c.main } }),
    );
    const pick = id(
      await h.ok("shipmentLot.create", {
        as: "clerk",
        body: { shipment_id: sh, sales_order_line_id: line, pharma_lot_id: lot, quantity: "4" },
      }),
    );
    let row = (await balances(h, lot))[0];
    expect([Number(onHand(row)), Number(allocated(row))]).toEqual([10, 4]);
    // Changing a pick changes the allocation by the difference.
    await h.ok("shipmentLot.update", {
      as: "clerk",
      params: { id: pick },
      body: { quantity: "3" },
    });
    row = (await balances(h, lot))[0];
    expect(Number(allocated(row))).toBe(3);
    await h.ok("shipmentLot.update", {
      as: "clerk",
      params: { id: pick },
      body: { quantity: "4" },
    });
    // The warehouse a pick counts against is fixed while batches are picked.
    const other = id(await h.ok("warehouse.create", { body: { code: "JED-1", name: "Jeddah" } }));
    expect(
      (await h.refused("shipment.update", { params: { id: sh }, body: { warehouse_id: other } }))
        .error,
    ).toBe("pharma_allocation_locked");
    expect((await reconcilePharmaLotBalances(h.store, TENANT)).disagree).toEqual([]);
    await h.ok("shipment.pick", { params: { id: sh } });
    await h.ok("shipment.pack", { params: { id: sh } });
    await h.ok("shipment.ship", { params: { id: sh } });
    row = (await balances(h, lot))[0];
    expect([Number(onHand(row)), Number(allocated(row))]).toEqual([6, 0]);
    const rec = await reconcilePharmaLotBalances(h.store, TENANT);
    expect(rec.disagree).toEqual([]);
    expect(rec.unmaterialised).toEqual([]);
  });

  it("releases a cancelled shipment's picks", async () => {
    const h = harness();
    const c = await catalogue(h);
    await register(h, c.product);
    const lot = await c.lot("L1", "2026-12-31");
    await c.receive("L1", "2026-12-31", "10");
    await h.ok("pharmaLot.release", { as: "qp", params: { id: lot } });
    const { so, line } = await order(h, await customer(h), c.item, "4");
    await h.ok("salesOrder.confirm", { params: { id: so } });
    const sh = id(
      await h.ok("shipment.create", { body: { sales_order_id: so, warehouse_id: c.main } }),
    );
    await h.ok("shipmentLot.create", {
      as: "clerk",
      body: { shipment_id: sh, sales_order_line_id: line, pharma_lot_id: lot, quantity: "4" },
    });
    await h.ok("shipment.cancel", { params: { id: sh } });
    const row = (await balances(h, lot))[0];
    expect([Number(onHand(row)), Number(allocated(row))]).toEqual([10, 0]);
    expect((await reconcilePharmaLotBalances(h.store, TENANT)).disagree).toEqual([]);
  });

  it("creates a missing row from the derived balance the first time a batch moves, and reports it until then", async () => {
    const h = harness();
    const c = await catalogue(h);
    const lot = await c.lot("OLD", "2026-12-31");
    // Moved before the stored balance existed: written past the effects, as a pre-upgrade row.
    await h.store.create(TENANT, "StockMovement", {
      item_id: c.item,
      warehouse_id: c.main,
      movement_type: "receipt",
      quantity: "7.000",
      occurred_at: AT,
      lot_number: "OLD",
      expiry_date: "2026-12-31",
    });
    let rec = await reconcilePharmaLotBalances(h.store, TENANT);
    expect(rec.unmaterialised).toHaveLength(1);
    expect(rec.unmaterialised[0]?.derived.onHand).toBe("7.000");
    expect(await balances(h, lot)).toEqual([]);
    await c.receive("OLD", "2026-12-31", "3");
    // Derived after the write, so 7 + 3, not 3 and not 13.
    expect(Number(onHand((await balances(h, lot))[0]))).toBe(10);
    rec = await reconcilePharmaLotBalances(h.store, TENANT);
    expect(rec.unmaterialised).toEqual([]);
    expect(rec.disagree).toEqual([]);
  });

  it("names a drifted row on the reconciliation route and the rebuild route rewrites it", async () => {
    const h = harness();
    const c = await catalogue(h);
    const lot = await c.lot("L1", "2026-12-31");
    await c.receive("L1", "2026-12-31", "10");
    const row = (await balances(h, lot))[0]!;
    await h.store.update(TENANT, PHARMA_LOT_BALANCE_ENTITY, String(row["id"]), {
      quantity_on_hand: "99.000",
    });
    const rec = (await h.ok(PHARMA_LOT_BALANCE_RECONCILE_OPERATION_ID, {
      as: "clerk",
    })) as unknown as { disagree: unknown[] };
    expect(rec.disagree).toHaveLength(1);
    expect(
      (
        await h.refused(PHARMA_LOT_BALANCE_REBUILD_OPERATION_ID, {
          as: "clerk",
          role: "sales_rep",
          body: { lotId: lot },
        })
      ).status,
    ).toBe(403);
    expect(
      (await h.refused(PHARMA_LOT_BALANCE_REBUILD_OPERATION_ID, { as: "qp", body: {} })).status,
    ).toBe(400);
    expect(
      (
        await h.refused(PHARMA_LOT_BALANCE_REBUILD_OPERATION_ID, {
          as: "qp",
          body: { lotId: "nope" },
        })
      ).status,
    ).toBe(404);
    const rebuilt = (await h.ok(PHARMA_LOT_BALANCE_REBUILD_OPERATION_ID, {
      as: "qp",
      body: { lotId: lot },
    })) as unknown as {
      rewritten: { stored: { onHand: string }; derived: { onHand: string } }[];
    };
    expect(rebuilt.rewritten).toHaveLength(1);
    expect(rebuilt.rewritten[0]?.stored.onHand).toBe("99.000");
    expect(rebuilt.rewritten[0]?.derived.onHand).toBe("10.000");
    expect(Number(onHand((await balances(h, lot))[0]))).toBe(10);
    expect((await reconcilePharmaLotBalances(h.store, TENANT)).disagree).toEqual([]);
  });

  it("refuses setting a pharmaceutical item's stock level by hand and leaves another item's alone", async () => {
    const h = harness();
    const c = await catalogue(h);
    await c.lot("L1", "2026-12-31");
    await c.receive("L1", "2026-12-31", "10");
    const level = (
      await h.store.listPage(TENANT, "StockLevel", {
        limit: 5,
        cursor: null,
        sort: [],
        filters: [{ field: "item_id", op: "eq", value: c.item }],
      })
    ).records[0]!;
    expect(
      (
        await h.refused("stockLevel.update", {
          params: { id: String(level["id"]) },
          body: { quantity_on_hand: "12" },
        })
      ).error,
    ).toBe("pharma_lot_required");
    const plain = id(await h.ok("item.create", { body: { sku: "BOX", name: "Box" } }));
    await h.ok("stockLevel.create", {
      body: { item_id: plain, warehouse_id: c.main, quantity_on_hand: "3" },
    });
  });

  it("moves with a goods receipt posted by batch and with its cancellation", async () => {
    const h = harness();
    const c = await catalogue(h);
    const vendor = id(
      await h.ok("vendor.create", { body: { vendor_code: "V1", name: "Gulf Pharma" } }),
    );
    const po = id(
      await h.ok("purchaseOrder.create", { body: { vendor_id: vendor, order_date: "2026-06-01" } }),
    );
    const poLine = id(
      await h.ok("purchaseOrderLine.create", {
        body: { purchase_order_id: po, item_id: c.item, quantity: "10", unit_price: "2.0000" },
      }),
    );
    await h.ok("purchaseOrder.submit", { params: { id: po } });
    await h.ok("purchaseOrder.approve", { params: { id: po } });
    const lot = await c.lot("L1", "2026-12-31");
    const gr = id(
      await h.ok("goodsReceipt.create", {
        as: "clerk",
        body: {
          purchase_order_id: po,
          warehouse_id: c.quarantine,
          received_date: "2026-06-15",
          status: "draft",
        },
      }),
    );
    await h.ok("receiptLot.create", {
      as: "clerk",
      body: {
        goods_receipt_id: gr,
        purchase_order_line_id: poLine,
        pharma_lot_id: lot,
        quantity: "10",
      },
    });
    expect(await balances(h, lot)).toEqual([]);
    await h.ok("goodsReceipt.update", {
      as: "clerk",
      params: { id: gr },
      body: { status: "posted" },
    });
    let rows = await balances(h, lot);
    expect(rows.map((r) => [r["warehouse_id"], Number(onHand(r))])).toEqual([[c.quarantine, 10]]);
    expect((await reconcilePharmaLotBalances(h.store, TENANT)).disagree).toEqual([]);
    await h.ok("goodsReceipt.update", { params: { id: gr }, body: { status: "cancelled" } });
    rows = await balances(h, lot);
    expect(Number(onHand(rows[0]))).toBe(0);
    const rec = await reconcilePharmaLotBalances(h.store, TENANT);
    expect(rec.disagree).toEqual([]);
  });

  it("lets one of two concurrent takes of the last units through and refuses the other", async () => {
    const h = harness();
    const c = await catalogue(h);
    const lot = await c.lot("L1", "2026-12-31");
    await c.receive("L1", "2026-12-31", "10");
    // A second batch keeps the item's own stock level above both takes, so the refusal is the batch's.
    await c.lot("L2", "2027-06-30");
    await c.receive("L2", "2027-06-30", "10");
    await h.ok("pharmaLot.release", { as: "qp", params: { id: lot } });
    const take = () =>
      h.call("stockMovement.create", {
        as: "clerk",
        body: {
          item_id: c.item,
          warehouse_id: c.main,
          movement_type: "issue",
          quantity: "6",
          occurred_at: AT,
          lot_number: "L1",
          expiry_date: "2026-12-31",
        },
      });
    const results = await Promise.all([take(), take()]);
    const statuses = results.map((r) => (r.kind === "json" ? r.status : 0)).sort();
    expect(statuses).toEqual([201, 409]);
    const loser = results.find((r) => r.kind === "json" && r.status === 409);
    expect(loser?.kind === "json" ? (loser.body as Record<string, unknown>)["error"] : null).toBe(
      "pharma_lot_insufficient",
    );
    // The balance left behind is measured on Postgres (ADR-0542's live race): the in-memory store's
    // rollback restores a whole-store snapshot taken when the loser began, which predates the
    // winner's commit, so what it leaves says nothing about the effect.
  });

  it("refuses the losing take as the batch's shortfall even when the batch is the item's only stock (ADR-0549)", async () => {
    // With no second batch the item's own stock level runs out at the same moment the batch does, and
    // until ADR-0549 core's stock posting ran first and answered 422 stock_insufficient. The batch
    // balance runs before core's postings now, so a concurrent over-issue reads as the batch's.
    const h = harness();
    const c = await catalogue(h);
    const lot = await c.lot("L1", "2026-12-31");
    await c.receive("L1", "2026-12-31", "10");
    await h.ok("pharmaLot.release", { as: "qp", params: { id: lot } });
    const take = () =>
      h.call("stockMovement.create", {
        as: "clerk",
        body: {
          item_id: c.item,
          warehouse_id: c.main,
          movement_type: "issue",
          quantity: "6",
          occurred_at: AT,
          lot_number: "L1",
          expiry_date: "2026-12-31",
        },
      });
    const results = await Promise.all([take(), take()]);
    expect(results.map((r) => (r.kind === "json" ? r.status : 0)).sort()).toEqual([201, 409]);
    const loser = results.find((r) => r.kind === "json" && r.status === 409);
    expect(loser?.kind === "json" ? (loser.body as Record<string, unknown>)["error"] : null).toBe(
      "pharma_lot_insufficient",
    );
  });
});
