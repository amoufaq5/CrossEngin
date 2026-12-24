import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import { resolveManifest, type Manifest } from "@crossengin/kernel/manifest";
import { ERP_CORE_PACK_SLUG, buildErpCorePack } from "@crossengin/pack-erp-core";
import { buildErpPharmaPack } from "@crossengin/pack-erp-pharma";
import { beforeAll, describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import {
  monthsToExpiry,
  PHARMA_REFUSAL_STATUS,
  pharmaDistributionWired,
} from "./pharma-distribution.js";
import { PHARMA_SCAN_OPERATION_ID } from "./pharma-scan-handler.js";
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
        id: "req_pharma0000001",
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
const GTIN_B = "06291100012350";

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

describe("wiring", () => {
  it("is wired on the resolved pack and not on core alone", () => {
    expect(pharmaDistributionWired(manifest)).toBe(true);
    expect(pharmaDistributionWired(buildErpCorePack())).toBe(false);
  });

  it("answers every refusal with a 4xx status", () => {
    for (const status of Object.values(PHARMA_REFUSAL_STATUS)) expect([409, 422]).toContain(status);
  });

  it("counts whole months to expiry, negative once expired", () => {
    expect(monthsToExpiry("2026-12-31", "2026-06-15")).toBe(6);
    expect(monthsToExpiry("2026-07-14", "2026-06-15")).toBe(0);
    expect(monthsToExpiry("2026-05-01", "2026-06-15")).toBe(-2);
    // The cases `apps/operate-web/lib/pharma.test.ts` pins on the console's copy.
    for (const [exp, on, m] of [
      ["2026-06-15", "2026-03-15", 3],
      ["2026-06-14", "2026-03-15", 2],
      ["2027-03-15", "2026-03-15", 12],
      ["2026-02-28", "2026-03-15", -1],
    ] as const) {
      expect(monthsToExpiry(exp, on)).toBe(m);
    }
  });
});

describe("products and batches", () => {
  it("refuses a product whose item is not lot-tracked with expiry, and a GTIN with a bad check digit", async () => {
    const h = harness();
    const plain = id(await h.ok("item.create", { body: { sku: "X", name: "X" } }));
    expect(
      (
        await h.refused("pharmaProduct.create", {
          as: "ra",
          body: { item_id: plain, gtin: GTIN_A, dosage_form: "tablet" },
        })
      ).error,
    ).toBe("pharma_item_tracking_mismatch");
    expect(
      (
        await h.refused("pharmaProduct.create", {
          as: "ra",
          body: { item_id: plain, gtin: "06291100012348", dosage_form: "tablet" },
        })
      ).error,
    ).toBe("pharma_gtin_invalid");
  });

  it("refuses changing a pharma item's tracking, and changing a batch's expiry", async () => {
    const h = harness();
    const c = await catalogue(h);
    expect(
      (
        await h.refused("item.update", {
          params: { id: c.item },
          body: { tracking: "none", expiry_tracked: false },
        })
      ).error,
    ).toBe("pharma_item_tracking_mismatch");
    const lot = await c.lot("L1", "2026-12-31");
    expect(
      (
        await h.refused("pharmaLot.update", {
          as: "qp",
          params: { id: lot },
          body: { expires_on: "2027-12-31" },
        })
      ).error,
    ).toBe("pharma_lot_identity_fixed");
  });

  it("refuses a movement naming no registered batch, or the batch's wrong expiry", async () => {
    const h = harness();
    const c = await catalogue(h);
    expect(
      (
        await h.refused("stockMovement.create", {
          as: "clerk",
          body: {
            item_id: c.item,
            warehouse_id: c.main,
            movement_type: "receipt",
            quantity: "5",
            occurred_at: AT,
            lot_number: "NOPE",
            expiry_date: "2026-12-31",
          },
        })
      ).error,
    ).toBe("pharma_lot_unknown");
    await c.lot("L1", "2026-12-31");
    expect(
      (
        await h.refused("stockMovement.create", {
          as: "clerk",
          body: {
            item_id: c.item,
            warehouse_id: c.main,
            movement_type: "receipt",
            quantity: "5",
            occurred_at: AT,
            lot_number: "L1",
            expiry_date: "2027-01-31",
          },
        })
      ).error,
    ).toBe("pharma_lot_expiry_mismatch");
  });

  it("is released by a person other than the one who received it", async () => {
    const h = harness();
    const c = await catalogue(h);
    const lot = await c.lot("L1", "2026-12-31");
    await c.receive("L1", "2026-12-31", "10");
    // The receiving clerk holding the QP role is still the receiver.
    const same = await h.refused("pharmaLot.release", {
      as: "clerk",
      role: "qualified_person",
      params: { id: lot },
    });
    expect(same.error).toBe("pharma_four_eyes");
    const released = await h.ok("pharmaLot.release", { as: "qp", params: { id: lot } });
    expect(released["qa_status"]).toBe("released");
  });

  it("does not issue a batch in quarantine, and issues the earliest-expiring released batch first", async () => {
    const h = harness();
    const c = await catalogue(h);
    const early = await c.lot("EARLY", "2026-12-31");
    const late = await c.lot("LATE", "2027-06-30");
    await c.receive("EARLY", "2026-12-31", "10");
    await c.receive("LATE", "2027-06-30", "10");
    const issue = (lot: string, exp: string, qty = "4") => ({
      as: "clerk" as const,
      body: {
        item_id: c.item,
        warehouse_id: c.main,
        movement_type: "issue",
        quantity: qty,
        occurred_at: AT,
        lot_number: lot,
        expiry_date: exp,
      },
    });
    expect((await h.refused("stockMovement.create", issue("LATE", "2027-06-30"))).error).toBe(
      "pharma_lot_not_released",
    );
    await h.ok("pharmaLot.release", { as: "qp", params: { id: early } });
    await h.ok("pharmaLot.release", { as: "qp", params: { id: late } });
    const fefo = await h.refused("stockMovement.create", issue("LATE", "2027-06-30"));
    expect(fefo.error).toBe("pharma_fefo_violation");
    expect(fefo.body["earlierLotNumber"]).toBe("EARLY");
    await h.ok("stockMovement.create", issue("EARLY", "2026-12-31", "10"));
    // EARLY is exhausted, so LATE is now first.
    await h.ok("stockMovement.create", issue("LATE", "2027-06-30"));
    expect((await h.refused("stockMovement.create", issue("LATE", "2027-06-30", "50"))).error).toBe(
      "pharma_lot_insufficient",
    );
  });

  it("receives a customer return only into a quarantine area", async () => {
    const h = harness();
    const c = await catalogue(h);
    const lot = await c.lot("L1", "2026-12-31");
    await c.receive("L1", "2026-12-31", "10");
    await h.ok("pharmaLot.release", { as: "qp", params: { id: lot } });
    const ret = (warehouse: string) => ({
      as: "clerk" as const,
      body: {
        item_id: c.item,
        warehouse_id: warehouse,
        movement_type: "return",
        quantity: "2",
        occurred_at: AT,
        lot_number: "L1",
        expiry_date: "2026-12-31",
      },
    });
    expect((await h.refused("stockMovement.create", ret(c.main))).error).toBe(
      "pharma_return_not_quarantined",
    );
    await h.ok("stockMovement.create", ret(c.quarantine));
    // Nothing is issued from quarantine.
    expect(
      (
        await h.refused("stockMovement.create", {
          as: "clerk",
          body: {
            item_id: c.item,
            warehouse_id: c.quarantine,
            movement_type: "issue",
            quantity: "1",
            occurred_at: AT,
            lot_number: "L1",
            expiry_date: "2026-12-31",
          },
        })
      ).error,
    ).toBe("pharma_quarantine_location");
  });

  it("refuses a cold-chain product into a warehouse not equipped for it", async () => {
    const h = harness();
    const item = id(
      await h.ok("item.create", {
        body: { sku: "INS", name: "Insulin", tracking: "lot", expiry_tracked: true },
      }),
    );
    const product = id(
      await h.ok("pharmaProduct.create", {
        as: "ra",
        body: {
          item_id: item,
          gtin: GTIN_B,
          dosage_form: "injection",
          storage_class: "cold_chain",
        },
      }),
    );
    const wh = id(await h.ok("warehouse.create", { body: { code: "W", name: "W" } }));
    await h.ok("pharmaStorageProfile.create", { body: { warehouse_id: wh } });
    await h.ok("pharmaLot.create", {
      as: "clerk",
      body: {
        pharma_product_id: product,
        item_id: item,
        lot_number: "C1",
        expires_on: "2027-01-01",
      },
    });
    const out = await h.refused("stockMovement.create", {
      as: "clerk",
      body: {
        item_id: item,
        warehouse_id: wh,
        movement_type: "receipt",
        quantity: "1",
        occurred_at: AT,
        lot_number: "C1",
        expiry_date: "2027-01-01",
      },
    });
    expect(out.error).toBe("pharma_storage_class_unsupported");
  });
});

describe("selling", () => {
  it("refuses an order line to a customer with an expired licence", async () => {
    const h = harness();
    const c = await catalogue(h);
    await register(h, c.product);
    const account = await customer(h, { licenceExpires: "2026-01-31" });
    const so = id(
      await h.ok("salesOrder.create", {
        body: { account_id: account, order_date: "2026-06-15", currency: "SAR" },
      }),
    );
    const out = await h.refused("salesOrderLine.create", {
      body: {
        sales_order_id: so,
        item_id: c.item,
        description: "x",
        quantity: "1",
        unit_price: "40",
      },
    });
    expect(out.error).toBe("pharma_licence_missing");
  });

  it("refuses a product not registered in the customer's market, and a price above the registered one without an approved exception", async () => {
    const h = harness();
    const c = await catalogue(h);
    const account = await customer(h);
    const so = id(
      await h.ok("salesOrder.create", {
        body: { account_id: account, order_date: "2026-06-15", currency: "SAR" },
      }),
    );
    const line = (price: string) => ({
      body: {
        sales_order_id: so,
        item_id: c.item,
        description: "x",
        quantity: "1",
        unit_price: price,
      },
    });
    expect((await h.refused("salesOrderLine.create", line("40"))).error).toBe(
      "pharma_registration_missing",
    );
    await register(h, c.product, "50.00");
    expect((await h.refused("salesOrderLine.create", line("60"))).error).toBe(
      "pharma_price_above_registered",
    );
    const exception = id(
      await h.ok("priceException.create", {
        as: "admin",
        body: {
          account_id: account,
          pharma_product_id: c.product,
          max_unit_price: "65",
          currency: "SAR",
          reason: "tender contract",
          valid_until: "2026-12-31",
        },
      }),
    );
    // The requester may not approve it.
    expect(
      (
        await h.refused("priceException.approve", {
          as: "admin",
          role: "regulatory_affairs",
          params: { id: exception },
        })
      ).error,
    ).toBe("pharma_four_eyes");
    await h.ok("priceException.approve", { as: "ra", params: { id: exception } });
    await h.ok("salesOrderLine.create", line("60"));
  });

  it("needs a licence authorising the schedule and a qualified person's approval for a controlled drug", async () => {
    const h = harness();
    const c = await catalogue(h, { controlled: "narcotic" });
    await register(h, c.product);
    const plain = await customer(h);
    const so1 = id(
      await h.ok("salesOrder.create", {
        body: { account_id: plain, order_date: "2026-06-15", currency: "SAR" },
      }),
    );
    expect(
      (
        await h.refused("salesOrderLine.create", {
          body: {
            sales_order_id: so1,
            item_id: c.item,
            description: "x",
            quantity: "1",
            unit_price: "40",
          },
        })
      ).error,
    ).toBe("pharma_controlled_not_authorised");
    const authorised = await customer(h, { narcotics: true });
    const { so } = await order(h, authorised, c.item, "1");
    expect((await h.refused("salesOrder.confirm", { params: { id: so } })).error).toBe(
      "pharma_controlled_approval_required",
    );
    const approval = id(
      await h.ok("controlledDrugApproval.create", {
        as: "admin",
        body: { sales_order_id: so, justification: "hospital pain clinic" },
      }),
    );
    expect(
      (
        await h.refused("controlledDrugApproval.approve", {
          as: "admin",
          role: "qualified_person",
          params: { id: approval },
        })
      ).error,
    ).toBe("pharma_four_eyes");
    await h.ok("controlledDrugApproval.approve", { as: "qp", params: { id: approval } });
    expect((await h.ok("salesOrder.confirm", { params: { id: so } }))["state"]).toBe("confirmed");
  });
});

describe("shipping by batch", () => {
  async function shipment(h: H) {
    const c = await catalogue(h);
    await register(h, c.product);
    const early = await c.lot("EARLY", "2026-12-31");
    const late = await c.lot("LATE", "2027-06-30");
    const unreleased = await c.lot("HOLD", "2027-09-30");
    await c.receive("EARLY", "2026-12-31", "5");
    await c.receive("LATE", "2027-06-30", "20");
    await c.receive("HOLD", "2027-09-30", "20");
    await h.ok("pharmaLot.release", { as: "qp", params: { id: early } });
    await h.ok("pharmaLot.release", { as: "qp", params: { id: late } });
    const account = await customer(h);
    const { so, line } = await order(h, account, c.item, "8");
    await h.ok("salesOrder.confirm", { params: { id: so } });
    const sh = id(
      await h.ok("shipment.create", { body: { sales_order_id: so, warehouse_id: c.main } }),
    );
    return { c, early, late, unreleased, account, so, line, sh };
  }

  it("refuses to ship before the batches are picked, an unreleased batch, and a later batch before an earlier one", async () => {
    const h = harness();
    const s = await shipment(h);
    await h.ok("shipment.pick", { params: { id: s.sh } });
    await h.ok("shipment.pack", { params: { id: s.sh } });
    expect((await h.refused("shipment.ship", { params: { id: s.sh } })).error).toBe(
      "pharma_shipment_not_allocated",
    );
    const pick = (lot: string, qty: string) => ({
      as: "clerk" as const,
      body: { shipment_id: s.sh, sales_order_line_id: s.line, pharma_lot_id: lot, quantity: qty },
    });
    expect((await h.refused("shipmentLot.create", pick(s.unreleased, "8"))).error).toBe(
      "pharma_lot_not_released",
    );
    expect((await h.refused("shipmentLot.create", pick(s.late, "8"))).error).toBe(
      "pharma_fefo_violation",
    );
    await h.ok("shipmentLot.create", pick(s.early, "5"));
    expect((await h.refused("shipmentLot.create", pick(s.late, "4"))).error).toBe(
      "pharma_allocation_exceeds_line",
    );
    await h.ok("shipmentLot.create", pick(s.late, "3"));
    expect((await h.ok("shipment.ship", { params: { id: s.sh } }))["state"]).toBe("shipped");
    expect((await h.refused("shipmentLot.create", pick(s.late, "1"))).error).toBe(
      "pharma_allocation_locked",
    );
  });

  it("refuses a batch shorter-dated than the customer accepts, and skips it in FEFO", async () => {
    const h = harness();
    const c = await catalogue(h);
    await register(h, c.product);
    const early = await c.lot("EARLY", "2026-09-30");
    const late = await c.lot("LATE", "2027-06-30");
    await c.receive("EARLY", "2026-09-30", "10");
    await c.receive("LATE", "2027-06-30", "10");
    await h.ok("pharmaLot.release", { as: "qp", params: { id: early } });
    await h.ok("pharmaLot.release", { as: "qp", params: { id: late } });
    const account = await customer(h, { minShelfDays: 180 });
    const { so, line } = await order(h, account, c.item, "2");
    const sh = id(
      await h.ok("shipment.create", { body: { sales_order_id: so, warehouse_id: c.main } }),
    );
    const pick = (lot: string) => ({
      as: "clerk" as const,
      body: { shipment_id: sh, sales_order_line_id: line, pharma_lot_id: lot, quantity: "2" },
    });
    expect((await h.refused("shipmentLot.create", pick(early))).error).toBe(
      "pharma_shelf_life_insufficient",
    );
    // The short-dated batch is not one this customer could take, so it does not stand in LATE's way.
    await h.ok("shipmentLot.create", pick(late));
  });

  it("refuses a batch under an open excursion, and an assessed quarantining excursion moves it back to quarantine", async () => {
    const h = harness();
    const s = await shipment(h);
    const ex = id(
      await h.ok("temperatureExcursion.create", {
        as: "clerk",
        body: {
          warehouse_id: s.c.main,
          storage_class: "ambient",
          max_recorded_c: "31.5",
          started_at: AT,
        },
      }),
    );
    await h.ok("excursionLot.create", {
      as: "clerk",
      body: { excursion_id: ex, pharma_lot_id: s.early },
    });
    const pick = {
      as: "clerk" as const,
      body: {
        shipment_id: s.sh,
        sales_order_line_id: s.line,
        pharma_lot_id: s.early,
        quantity: "5",
      },
    };
    expect((await h.refused("shipmentLot.create", pick)).error).toBe("pharma_lot_under_excursion");
    expect(
      (await h.refused("temperatureExcursion.assess", { as: "qp", params: { id: ex } })).error,
    ).toBe("pharma_excursion_disposition_required");
    await h.ok("temperatureExcursion.update", {
      as: "qp",
      params: { id: ex },
      body: { disposition: "lots_quarantined" },
    });
    await h.ok("temperatureExcursion.assess", { as: "qp", params: { id: ex } });
    expect((await h.store.get(TENANT, "PharmaLot", s.early))?.["qa_status"]).toBe("quarantine");
  });

  it("a recall marks its batches recalled, lists the customers who received them, and stops their sale", async () => {
    const h = harness();
    const s = await shipment(h);
    await h.ok("shipmentLot.create", {
      as: "clerk",
      body: {
        shipment_id: s.sh,
        sales_order_line_id: s.line,
        pharma_lot_id: s.early,
        quantity: "5",
      },
    });
    await h.ok("shipmentLot.create", {
      as: "clerk",
      body: {
        shipment_id: s.sh,
        sales_order_line_id: s.line,
        pharma_lot_id: s.late,
        quantity: "3",
      },
    });
    await h.ok("shipment.pick", { params: { id: s.sh } });
    await h.ok("shipment.pack", { params: { id: s.sh } });
    await h.ok("shipment.ship", { params: { id: s.sh } });
    const recall = id(
      await h.ok("recall.create", {
        as: "qp",
        body: { recall_class: "class_ii", reason: "out-of-specification dissolution" },
      }),
    );
    expect((await h.refused("recall.initiate", { as: "qp", params: { id: recall } })).error).toBe(
      "pharma_recall_has_no_lots",
    );
    await h.ok("recallLot.create", {
      as: "qp",
      body: { recall_id: recall, pharma_lot_id: s.late },
    });
    await h.ok("recall.initiate", { as: "qp", params: { id: recall } });
    expect((await h.store.get(TENANT, "PharmaLot", s.late))?.["qa_status"]).toBe("recalled");
    const impacts = await h.store.list(TENANT, "RecallImpact");
    expect(impacts.map((i) => [i["account_id"], i["shipment_id"], i["quantity"]])).toEqual([
      [s.account, s.sh, "3.000"],
    ]);
    expect(
      (
        await h.refused("recallLot.create", {
          as: "qp",
          body: { recall_id: recall, pharma_lot_id: s.early },
        })
      ).error,
    ).toBe("pharma_recall_locked");
    // The recalled batch is no longer issued, but comes back into quarantine.
    const move = (type: string, warehouse: string) => ({
      as: "clerk" as const,
      body: {
        item_id: s.c.item,
        warehouse_id: warehouse,
        movement_type: type,
        quantity: "1",
        occurred_at: AT,
        lot_number: "LATE",
        expiry_date: "2027-06-30",
      },
    });
    expect((await h.refused("stockMovement.create", move("issue", s.c.main))).error).toBe(
      "pharma_lot_not_released",
    );
    await h.ok("stockMovement.create", move("return", s.c.quarantine));
  });

  it("refuses shipping a batch recalled after it was picked", async () => {
    const h = harness();
    const s = await shipment(h);
    await h.ok("shipmentLot.create", {
      as: "clerk",
      body: {
        shipment_id: s.sh,
        sales_order_line_id: s.line,
        pharma_lot_id: s.early,
        quantity: "5",
      },
    });
    await h.ok("shipmentLot.create", {
      as: "clerk",
      body: {
        shipment_id: s.sh,
        sales_order_line_id: s.line,
        pharma_lot_id: s.late,
        quantity: "3",
      },
    });
    await h.ok("shipment.pick", { params: { id: s.sh } });
    await h.ok("shipment.pack", { params: { id: s.sh } });
    await h.ok("pharmaLot.recall", { as: "qp", params: { id: s.late } });
    expect((await h.refused("shipment.ship", { params: { id: s.sh } })).error).toBe(
      "pharma_lot_not_released",
    );
  });
});

describe("destruction and the scan", () => {
  it("destroys an expired batch with a witness and posts the write-off", async () => {
    const h = harness();
    const c = await catalogue(h);
    const lot = await c.lot("OLD", "2026-03-31");
    await c.receive("OLD", "2026-03-31", "4");
    await h.ok("pharmaLot.expire", { as: "qp", params: { id: lot } });
    const responsible = id(
      await h.ok("employee.create", {
        body: {
          employee_number: "E1",
          given_name: "A",
          family_name: "One",
          work_email: "a@x.test",
          hire_date: "2026-01-01",
        },
      }),
    );
    const witness = id(
      await h.ok("employee.create", {
        body: {
          employee_number: "E2",
          given_name: "B",
          family_name: "Two",
          work_email: "b@x.test",
          hire_date: "2026-01-01",
        },
      }),
    );
    const moved = await h.ok("stockMovement.create", {
      as: "clerk",
      body: {
        item_id: c.item,
        warehouse_id: c.main,
        movement_type: "destruction",
        quantity: "4",
        occurred_at: AT,
        lot_number: "OLD",
        expiry_date: "2026-03-31",
        responsible_employee_id: responsible,
        witness_employee_id: witness,
      },
    });
    const lines = (await h.store.list(TENANT, "JournalLine")).map((l) => [
      l["ledger_account_id"],
      String(l["debit"]),
      String(l["credit"]),
    ]);
    expect(lines).toEqual(
      expect.arrayContaining(
        [
          ["inventory_write_off", "8", "0"],
          ["inventory", "0", "8"],
        ].map(([a, d, cr]) => [
          a,
          expect.stringMatching(new RegExp(`^${d}(\\.0+)?$`)),
          expect.stringMatching(new RegExp(`^${cr}(\\.0+)?$`)),
        ]),
      ),
    );
    expect(moved["movement_type"]).toBe("destruction");
  });

  it("reads a scanned DataMatrix into a receipt", async () => {
    const h = harness();
    const c = await catalogue(h);
    await c.lot("B123", "2027-06-30");
    const out = await h.call(PHARMA_SCAN_OPERATION_ID, {
      as: "clerk",
      body: { code: `]d201${GTIN_A}17270630` + "10B123\u001d21SN0001" },
    });
    expect(out.kind === "json" ? out.status : 0).toBe(200);
    const body = (out as { body: Record<string, unknown> }).body;
    expect(body["receipt"]).toEqual({
      item_id: c.item,
      movement_type: "receipt",
      lot_number: "B123",
      expiry_date: "2027-06-30",
      serial_numbers: ["SN0001"],
    });
    expect(body["warnings"]).toEqual([]);
    const bad = await h.call(PHARMA_SCAN_OPERATION_ID, {
      as: "clerk",
      body: { code: "(01)06291100012348" },
    });
    expect(bad.kind === "json" ? (bad.body as Record<string, unknown>)["error"] : null).toBe(
      "gs1_gtin_check_digit",
    );
  });
});
