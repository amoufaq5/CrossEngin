import {
  InMemoryEntityStore,
  InMemorySettingsStore,
  type TenantSettings,
} from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import type { RawHttpRequest } from "./http.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { parseApiKeySpec } from "./principals.js";
import { buildOperateHttpServer, type OperateHttpServer } from "./server.js";

// Opening stock (ADR-0594): the plan says what each stock level would be valued at, and posting it
// writes one InventoryOpeningBalance per item and warehouse, as the person who asked.

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const NOW = new Date("2026-12-13T10:00:00.000Z");

function send(server: OperateHttpServer, method: string, url: string, key: string, body?: unknown) {
  const raw: RawHttpRequest = {
    method,
    url,
    headers: {
      "x-api-key": key,
      host: "api.example.com",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    remoteAddress: "203.0.113.1",
  };
  return server
    .dispatch(raw, body === undefined ? null : new TextEncoder().encode(JSON.stringify(body)))
    .then((res) => ({
      status: res.status,
      json:
        res.body === null || res.body.length === 0
          ? {}
          : (JSON.parse(new TextDecoder().decode(res.body)) as Record<string, unknown>),
    }));
}

async function harness(
  finance: Record<string, string> = {
    inventoryAccountCode: "1200",
    openingBalanceEquityAccountCode: "3900",
  },
) {
  const store = new InMemoryEntityStore();
  const settingsStore = new InMemorySettingsStore();
  await settingsStore.put(TENANT, { finance } as TenantSettings);
  const manifest = await loadBuiltinPack("erp-core");
  const { httpServer } = buildOperateHttpServer({
    edgeTrust: "untrusted",
    manifest,
    store,
    settingsStore,
    apiKeys: [
      parseApiKeySpec(`key-admin:erp_admin:${TENANT}:00000000-0000-4000-8000-0000000000c1`),
      parseApiKeySpec(`key-inv:inventory_manager:${TENANT}:00000000-0000-4000-8000-0000000000c2`),
    ],
    now: () => NOW,
  });
  for (const [code, type] of [
    ["1200", "asset"],
    ["3900", "equity"],
  ] as const) {
    expect(
      (
        await send(httpServer, "POST", "/v1/ledger-accounts", "key-admin", {
          account_code: code,
          name: `A ${code}`,
          account_type: type,
        })
      ).status,
    ).toBe(201);
  }
  const level = async (sku: string, std: string | null, onHand: string) => {
    const item = await send(httpServer, "POST", "/v1/items", "key-admin", {
      sku,
      name: sku,
      item_type: "stock",
      ...(std === null ? {} : { standard_cost: std }),
    });
    const wh = await send(httpServer, "POST", "/v1/warehouses", "key-admin", {
      code: `WH-${sku}`,
      name: "Main",
    });
    const itemId = String(item.json["id"]);
    const warehouseId = String(wh.json["id"]);
    await store.create(TENANT, "StockLevel", {
      item_id: itemId,
      warehouse_id: warehouseId,
      quantity_on_hand: onHand,
    });
    return { itemId, warehouseId };
  };
  return { server: httpServer, store, level };
}

describe("opening stock routes (ADR-0594)", () => {
  it("plans, posts once, and refuses a second posting by name", async () => {
    const h = await harness();
    const a = await h.level("SKU-A", "10.0000", "100");
    await h.level("SKU-B", null, "5");
    const plan = await send(h.server, "GET", "/v1/inventory/opening-balances/plan", "key-admin");
    expect(plan.status).toBe(200);
    expect(plan.json["counts"]).toMatchObject({ ready: 1, no_standard_cost: 1, posted: 0 });
    expect(plan.json["readyTotals"]).toEqual([{ currency: "USD", openingValue: "1000.00" }]);

    const posted = await send(
      h.server,
      "POST",
      "/v1/inventory/opening-balances/post",
      "key-admin",
      {},
    );
    expect(posted.status).toBe(200);
    expect(posted.json["posted"]).toEqual([
      expect.objectContaining({
        itemId: a.itemId,
        warehouseId: a.warehouseId,
        openingQuantity: "100.000",
        openingValue: "1000.000",
      }),
    ]);
    const entries = (await h.store.list(TENANT, "JournalEntry")).filter((e) =>
      String(e["entry_number"]).startsWith("INV-OPEN-"),
    );
    expect(entries).toHaveLength(1);

    // Posting again posts nothing: the plan holds it as posted, and naming it is refused by name.
    expect(
      await send(h.server, "POST", "/v1/inventory/opening-balances/post", "key-admin", {}),
    ).toMatchObject({
      status: 200,
      json: { posted: [], refused: [] },
    });
    const named = await send(h.server, "POST", "/v1/inventory/opening-balances/post", "key-admin", {
      pairs: [{ itemId: a.itemId, warehouseId: a.warehouseId }],
    });
    expect(named.status).toBe(207);
    expect(named.json["refused"]).toEqual([
      expect.objectContaining({ error: "inventory_opening_balance_exists" }),
    ]);
    expect(
      (await h.store.list(TENANT, "JournalEntry")).filter((e) =>
        String(e["entry_number"]).startsWith("INV-OPEN-"),
      ),
    ).toHaveLength(1);
  });

  it("refuses a person without the admin grant once, and an unreadable body", async () => {
    const h = await harness();
    await h.level("SKU-A", "10.0000", "100");
    expect(
      await send(h.server, "POST", "/v1/inventory/opening-balances/post", "key-inv", {}),
    ).toMatchObject({ status: 403 });
    expect(
      await send(h.server, "POST", "/v1/inventory/opening-balances/post", "key-admin", {
        pairs: [],
      }),
    ).toMatchObject({
      status: 400,
      json: { error: "invalid_request" },
    });
  });

  it("posts a revalued item's opening stock at the cost the poster names, and offers no value for it (ADR-0599)", async () => {
    const h = await harness();
    const a = await h.level("SKU-R", "10.0000", "5");
    expect(
      (
        await send(h.server, "PATCH", `/v1/items/${a.itemId}`, "key-admin", {
          standard_cost: "12.0000",
        })
      ).status,
    ).toBe(200);
    const plan = await send(h.server, "GET", "/v1/inventory/opening-balances/plan", "key-admin");
    const rows = plan.json["data"] as Record<string, unknown>[];
    expect(rows).toEqual([
      expect.objectContaining({
        itemId: a.itemId,
        status: "revalued",
        standardCost: "12.0000",
        openingValue: null,
      }),
    ]);
    const bare = await send(h.server, "POST", "/v1/inventory/opening-balances/post", "key-admin", {
      pairs: [{ itemId: a.itemId, warehouseId: a.warehouseId }],
    });
    expect(bare.json["refused"]).toEqual([
      expect.objectContaining({ error: "inventory_opening_item_revalued" }),
    ]);
    expect(
      (
        await send(h.server, "POST", "/v1/inventory/opening-balances/post", "key-admin", {
          pairs: [
            {
              itemId: a.itemId,
              warehouseId: a.warehouseId,
              preRevaluationStandardCost: "10.12345",
            },
          ],
        })
      ).status,
    ).toBe(400);
    const named = await send(h.server, "POST", "/v1/inventory/opening-balances/post", "key-admin", {
      pairs: [
        { itemId: a.itemId, warehouseId: a.warehouseId, preRevaluationStandardCost: "10.0000" },
      ],
    });
    expect(named.status).toBe(200);
    expect(named.json["posted"]).toEqual([
      expect.objectContaining({
        itemId: a.itemId,
        standardCost: "10.0000",
        openingQuantity: "5.000",
        openingValue: "50.000",
      }),
    ]);
  });

  it("refuses by name when the opening balance equity account is not set", async () => {
    const h = await harness({ inventoryAccountCode: "1200" });
    const a = await h.level("SKU-A", "10.0000", "100");
    const out = await send(h.server, "POST", "/v1/inventory/opening-balances/post", "key-admin", {
      pairs: [{ itemId: a.itemId, warehouseId: a.warehouseId }],
    });
    expect(out.status).toBe(207);
    expect(out.json["refused"]).toEqual([
      expect.objectContaining({ error: "inventory_opening_account_unset" }),
    ]);
  });
});
