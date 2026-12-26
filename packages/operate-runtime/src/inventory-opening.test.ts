import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import {
  inventoryOpeningEntryNumber,
  inventoryOpeningWired,
  openingStockQuantity,
  openingStockValue,
} from "./inventory.js";
import { routeFromSpec } from "./operations.js";
import { InMemorySettingsStore, type TenantSettings } from "./settings.js";
import { InMemoryEntityStore, type EntityRecord } from "./store.js";

// Opening stock (ADR-0594): stock that predates inventory posting gets its value once, through the
// gateway, Dr inventory / Cr opening balance equity, and never twice.

const TENANT = "00000000-0000-4000-8000-000000000001";
const manifest = buildErpCorePack();
const NOW = "2026-06-15T12:00:00.000Z";
const FINANCE = {
  inventoryAccountCode: "1200",
  openingBalanceEquityAccountCode: "3900",
  inventoryVarianceAccountCode: "5100",
};

function principal(role: string): ResolvedPrincipal {
  return {
    principalId: "00000000-0000-4000-8000-0000000000aa",
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "api_key_header",
    grantedScopes: [role],
    abacAttributes: {},
    mfaProofAgeSeconds: null,
    resolvedAt: NOW,
  };
}

type Opts = { params?: Record<string, string>; body?: Record<string, unknown>; role?: string };

async function harness(finance: Record<string, string> = FINANCE) {
  const store = new InMemoryEntityStore();
  const settingsStore = new InMemorySettingsStore();
  await settingsStore.put(TENANT, { finance } as TenantSettings);
  const server = compileOperateServer(manifest, {
    store,
    clock: { now: () => new Date(NOW) },
    settingsStore,
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous" }),
  });
  for (const [code, type] of [
    ["1200", "asset"],
    ["3900", "equity"],
    ["5100", "expense"],
  ] as const) {
    await store.create(TENANT, "LedgerAccount", {
      account_code: code,
      name: `Account ${code}`,
      account_type: type,
      status: "active",
      is_postable: true,
    });
  }
  const call = async (opId: string, opts: Opts = {}): Promise<HandlerOutput> => {
    const spec = server.routeSpecs.find((s) => s.operationId === opId);
    if (spec === undefined) throw new Error(`no route ${opId}`);
    const handler = server.handlers.resolve(opId);
    if (handler === undefined || handler === null) throw new Error(`no handler for ${opId}`);
    return handler({
      request: buildIncomingRequest({
        id: "req_open00000001",
        receivedAt: NOW,
        method: spec.method,
        path: "/v1/x",
        headers: {},
        host: "api.example.com",
        scheme: "https",
        bodyBytes: null,
        clientIp: "203.0.113.1",
        edgeTrust: "untrusted",
      }),
      route: routeFromSpec(spec),
      principal: principal(opts.role ?? "erp_admin"),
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
  const refused = async (opId: string, opts?: Opts): Promise<{ status: number; error: string }> => {
    const out = await call(opId, opts);
    if (out.kind !== "json" || out.status < 400)
      throw new Error(`${opId} was not refused: ${JSON.stringify(out)}`);
    return { status: out.status, error: String((out.body as Record<string, unknown>)["error"]) };
  };
  const accountId = async (code: string): Promise<string> =>
    String(
      (await store.list(TENANT, "LedgerAccount")).find((a) => a["account_code"] === code)?.["id"],
    );
  /** Net debit − credit on one account, in thousandths. */
  const balance = async (code: string): Promise<number> => {
    const id = await accountId(code);
    let net = 0;
    for (const l of await store.list(TENANT, "JournalLine")) {
      if (l["ledger_account_id"] === id)
        net += Math.round(Number(l["debit"]) * 1000) - Math.round(Number(l["credit"]) * 1000);
    }
    return net;
  };
  /** An item and warehouse, with `typed` units of stock written straight to the level: no movement, no value. */
  const preexisting = async (typed: string, std: string | null = "10.0000") => {
    const item = await ok("item.create", {
      body: {
        sku: "SKU-1",
        name: "Widget",
        item_type: "stock",
        ...(std === null ? {} : { standard_cost: std }),
      },
    });
    const wh = await ok("warehouse.create", { body: { code: "WH1", name: "Main" } });
    const itemId = String(item["id"]);
    const warehouseId = String(wh["id"]);
    await store.create(TENANT, "StockLevel", {
      item_id: itemId,
      warehouse_id: warehouseId,
      quantity_on_hand: typed,
    });
    return { itemId, warehouseId };
  };
  return { store, call, ok, refused, balance, preexisting };
}

describe("openingStockQuantity", () => {
  it("is what is on hand less what the movements explain", () => {
    expect(openingStockQuantity(70_000n, [{ movement_type: "issue", quantity: "30" }])).toBe(
      100_000n,
    );
    expect(openingStockQuantity(150_000n, [{ movement_type: "receipt", quantity: "50" }])).toBe(
      100_000n,
    );
    expect(openingStockQuantity(40_000n, [{ movement_type: "receipt", quantity: "40" }])).toBe(0n);
    expect(openingStockQuantity(5_000n, [{ movement_type: "adjustment", quantity: "-2" }])).toBe(
      7_000n,
    );
  });

  it("values at the currency's minor unit", () => {
    expect(openingStockValue(123_456n, 3_000n, "USD")).toBe(37_040n); // 12.3456 × 3 = 37.0368 → 37.04
    expect(openingStockValue(123_456n, 3_000n, "KWD")).toBe(37_037n);
    expect(openingStockValue(123_456n, 3_000n, "JPY")).toBe(37_000n);
  });

  it("is wired on erp-core", () => {
    expect(inventoryOpeningWired(manifest)).toBe(true);
  });
});

describe("an opening stock value through the gateway", () => {
  it("values what predates inventory posting, not what the movements already valued", async () => {
    const h = await harness();
    const { itemId, warehouseId } = await h.preexisting("100");
    // Thirty shipped since the upgrade: a direct movement posts its own value.
    await h.ok("stockMovement.create", {
      body: {
        item_id: itemId,
        warehouse_id: warehouseId,
        movement_type: "issue",
        quantity: "30",
        occurred_at: NOW,
      },
    });
    expect(await h.balance("1200")).toBe(-300_000);
    const created = await h.ok("inventoryOpeningBalance.create", {
      body: { item_id: itemId, warehouse_id: warehouseId },
    });
    const stored = await h.store.get(TENANT, "InventoryOpeningBalance", String(created["id"]));
    expect(stored).toMatchObject({
      opening_quantity: "100.000",
      standard_cost: "10.0000",
      opening_value: "1000.000",
      currency: "USD",
    });
    const entry = await h.store.get(TENANT, "JournalEntry", String(stored?.["journal_entry_id"]));
    expect(entry).toMatchObject({
      entry_number: inventoryOpeningEntryNumber(String(created["id"])),
      state: "posted",
      entry_date: "2026-06-15",
    });
    // The inventory account now reads on hand × standard: 70 × 10.
    expect(await h.balance("1200")).toBe(700_000);
    expect(await h.balance("3900")).toBe(-1_000_000);
  });

  it("is refused by name the second time, writing nothing", async () => {
    const h = await harness();
    const { itemId, warehouseId } = await h.preexisting("5");
    await h.ok("inventoryOpeningBalance.create", {
      body: { item_id: itemId, warehouse_id: warehouseId },
    });
    const entries = (await h.store.list(TENANT, "JournalEntry")).length;
    expect(
      await h.refused("inventoryOpeningBalance.create", {
        body: { item_id: itemId, warehouse_id: warehouseId },
      }),
    ).toEqual({
      status: 409,
      error: "inventory_opening_balance_exists",
    });
    expect((await h.store.list(TENANT, "JournalEntry")).length).toBe(entries);
    expect((await h.store.list(TENANT, "InventoryOpeningBalance")).length).toBe(1);
  });

  it("posts once when two are created at the same moment", async () => {
    const h = await harness();
    const { itemId, warehouseId } = await h.preexisting("5");
    const outs = await Promise.all(
      [0, 1].map(() =>
        h.call("inventoryOpeningBalance.create", {
          body: { item_id: itemId, warehouse_id: warehouseId },
        }),
      ),
    );
    const statuses = outs.map((o) => (o.kind === "json" ? o.status : 0)).sort();
    expect(statuses).toEqual([201, 409]);
    // What the store then holds is not asserted here: the in-memory store rolls a refused transaction
    // back by restoring a snapshot of the whole store, which also undoes a concurrent commit. The
    // race's outcome in the database was measured on Postgres (ADR-0594).
  });

  it("is refused when the equity account setting is unset", async () => {
    const h = await harness({ inventoryAccountCode: "1200" });
    const { itemId, warehouseId } = await h.preexisting("5");
    expect(
      await h.refused("inventoryOpeningBalance.create", {
        body: { item_id: itemId, warehouse_id: warehouseId },
      }),
    ).toEqual({
      status: 422,
      error: "inventory_opening_account_unset",
    });
    expect(await h.store.list(TENANT, "InventoryOpeningBalance")).toEqual([]);
    expect(await h.store.list(TENANT, "JournalEntry")).toEqual([]);
  });

  it("is refused when the equity code names no account", async () => {
    const h = await harness({ ...FINANCE, openingBalanceEquityAccountCode: "3999" });
    const { itemId, warehouseId } = await h.preexisting("5");
    expect(
      (
        await h.refused("inventoryOpeningBalance.create", {
          body: { item_id: itemId, warehouse_id: warehouseId },
        })
      ).error,
    ).toBe("inventory_opening_account_unresolved");
  });

  it("is refused when the item has no standard cost", async () => {
    const h = await harness();
    const { itemId, warehouseId } = await h.preexisting("5", null);
    expect(
      (
        await h.refused("inventoryOpeningBalance.create", {
          body: { item_id: itemId, warehouse_id: warehouseId },
        })
      ).error,
    ).toBe("inventory_opening_standard_cost_unset");
  });

  it("is refused when the period is locked", async () => {
    const h = await harness();
    const { itemId, warehouseId } = await h.preexisting("5");
    await h.store.create(TENANT, "FiscalPeriod", {
      start_date: "2026-06-01",
      end_date: "2026-06-30",
      status: "closed",
    });
    expect(
      (
        await h.refused("inventoryOpeningBalance.create", {
          body: { item_id: itemId, warehouse_id: warehouseId },
        })
      ).error,
    ).toBe("period_locked");
    expect(await h.store.list(TENANT, "InventoryOpeningBalance")).toEqual([]);
  });

  it("is refused when the movement ledger explains everything on hand", async () => {
    const h = await harness();
    const item = await h.ok("item.create", {
      body: { sku: "S2", name: "W2", item_type: "stock", standard_cost: "2.0000" },
    });
    const wh = await h.ok("warehouse.create", { body: { code: "W2", name: "Two" } });
    await h.ok("stockMovement.create", {
      body: {
        item_id: item["id"],
        warehouse_id: wh["id"],
        movement_type: "receipt",
        quantity: "4",
        occurred_at: NOW,
      },
    });
    expect(
      (
        await h.refused("inventoryOpeningBalance.create", {
          body: { item_id: item["id"], warehouse_id: wh["id"] },
        })
      ).error,
    ).toBe("inventory_opening_nothing_to_value");
  });

  it("is refused once the item's standard cost has been revalued", async () => {
    const h = await harness();
    const { itemId, warehouseId } = await h.preexisting("5");
    await h.ok("item.update", { params: { id: itemId }, body: { standard_cost: "12.0000" } });
    expect(
      (
        await h.refused("inventoryOpeningBalance.create", {
          body: { item_id: itemId, warehouse_id: warehouseId },
        })
      ).error,
    ).toBe("inventory_opening_item_revalued");
  });

  it("posts a revalued item's opening stock at the standard cost it carried before its first revaluation (ADR-0599)", async () => {
    const h = await harness();
    const { itemId, warehouseId } = await h.preexisting("5");
    // The revaluation multiplies the change by everything on hand, the unvalued five included.
    await h.ok("item.update", { params: { id: itemId }, body: { standard_cost: "12.0000" } });
    expect(await h.balance("1200")).toBe(10_000);
    const created = await h.ok("inventoryOpeningBalance.create", {
      body: {
        item_id: itemId,
        warehouse_id: warehouseId,
        pre_revaluation_standard_cost: "10.0000",
      },
    });
    const stored = await h.store.get(TENANT, "InventoryOpeningBalance", String(created["id"]));
    expect(stored).toMatchObject({
      opening_quantity: "5.000",
      standard_cost: "10.0000",
      opening_value: "50.000",
    });
    const entry = await h.store.get(TENANT, "JournalEntry", String(stored?.["journal_entry_id"]));
    expect(String(entry?.["memo"])).toMatch(/before the first revaluation/);
    // Five on hand at today's standard: the opening value and the revaluation, each counted once.
    expect(await h.balance("1200")).toBe(60_000);
  });

  it("refuses a pre-revaluation cost for an item never revalued, and a zero one for an item that was", async () => {
    const h = await harness();
    const { itemId, warehouseId } = await h.preexisting("5");
    expect(
      await h.refused("inventoryOpeningBalance.create", {
        body: {
          item_id: itemId,
          warehouse_id: warehouseId,
          pre_revaluation_standard_cost: "9.0000",
        },
      }),
    ).toEqual({ status: 422, error: "inventory_opening_cost_basis_not_applicable" });
    expect(await h.store.list(TENANT, "JournalEntry")).toEqual([]);
    await h.ok("item.update", { params: { id: itemId }, body: { standard_cost: "12.0000" } });
    expect(
      (
        await h.refused("inventoryOpeningBalance.create", {
          body: { item_id: itemId, warehouse_id: warehouseId, pre_revaluation_standard_cost: "0" },
        })
      ).error,
    ).toBe("inventory_opening_nothing_to_value");
    expect(await h.store.list(TENANT, "InventoryOpeningBalance")).toEqual([]);
  });

  it("does not take the figures from the caller", async () => {
    const h = await harness();
    const { itemId, warehouseId } = await h.preexisting("5");
    expect(
      (
        await h.refused("inventoryOpeningBalance.create", {
          body: { item_id: itemId, warehouse_id: warehouseId, opening_value: "1.000" },
        })
      ).error,
    ).toBe("field_server_owned");
  });

  it("is fixed once written", async () => {
    const h = await harness();
    const { itemId, warehouseId } = await h.preexisting("5");
    const created = await h.ok("inventoryOpeningBalance.create", {
      body: { item_id: itemId, warehouse_id: warehouseId },
    });
    const id = String(created["id"]);
    expect((await h.refused("inventoryOpeningBalance.delete", { params: { id } })).error).toBe(
      "inventory_opening_balance_fixed",
    );
  });

  it("is posted by the administrator only", async () => {
    const h = await harness();
    const { itemId, warehouseId } = await h.preexisting("5");
    expect(
      (
        await h.refused("inventoryOpeningBalance.create", {
          role: "inventory_manager",
          body: { item_id: itemId, warehouse_id: warehouseId },
        })
      ).status,
    ).toBe(403);
  });
});

describe("a bank statement's stated balances", () => {
  it("is held to the account's currency and fixed once written", async () => {
    const h = await harness();
    const acct = await h.ok("bankAccount.create", { body: { name: "Main", currency: "USD" } });
    const body = {
      bank_account_id: acct["id"],
      statement_reference: "S-1",
      file_format: "camt053",
      closing_date: "2026-06-14",
      closing_balance: "100.00",
      currency: "EUR",
    };
    expect((await h.refused("bankStatementBalance.create", { body })).error).toBe(
      "bank_statement_currency_mismatch",
    );
    expect(
      (
        await h.refused("bankStatementBalance.create", {
          body: { ...body, currency: "USD", opening_date: "2026-06-20" },
        })
      ).error,
    ).toBe("bank_statement_dates_invalid");
    const stmt = await h.ok("bankStatementBalance.create", { body: { ...body, currency: "USD" } });
    expect(
      (
        await h.refused("bankStatementBalance.update", {
          params: { id: String(stmt["id"]) },
          body: { closing_balance: "90.00" },
        })
      ).error,
    ).toBe("bank_statement_fixed");
  });

  it("is a closing balance unless it says otherwise, and keeps its type (ADR-0619)", async () => {
    const h = await harness();
    const acct = await h.ok("bankAccount.create", { body: { name: "Main", currency: "USD" } });
    const base = {
      bank_account_id: acct["id"],
      file_format: "open_banking",
      closing_date: "2026-06-14",
      closing_balance: "100.00",
      currency: "USD",
    };
    const closing = await h.ok("bankStatementBalance.create", {
      body: { ...base, statement_reference: "S-1" },
    });
    expect(closing["balance_type"]).toBe("closing_booked");
    const interim = await h.ok("bankStatementBalance.create", {
      body: {
        ...base,
        statement_reference: "tl:interim_available:2026-06-14",
        balance_type: "interim_available",
      },
    });
    expect(interim["balance_type"]).toBe("interim_available");
    expect(
      (
        await h.refused("bankStatementBalance.update", {
          params: { id: String(interim["id"]) },
          body: { balance_type: "closing_booked" },
        })
      ).error,
    ).toBe("bank_statement_fixed");
  });

  it("lets an interim reading's balance be refreshed, and nothing else (ADR-0631)", async () => {
    const h = await harness();
    const acct = await h.ok("bankAccount.create", { body: { name: "Main", currency: "USD" } });
    const base = {
      bank_account_id: acct["id"],
      file_format: "open_banking",
      closing_date: "2026-06-14",
      closing_balance: "100.00",
      currency: "USD",
    };
    const interim = await h.ok("bankStatementBalance.create", {
      body: {
        ...base,
        statement_reference: "tl:interim_booked:2026-06-14",
        balance_type: "interim_booked",
      },
    });
    const id = String(interim["id"]);
    const refreshed = await h.ok("bankStatementBalance.update", {
      params: { id },
      body: { closing_balance: "125.50" },
    });
    expect(String(refreshed["closing_balance"])).toMatch(/^125\.5/);
    // Its day and its type stay fixed, even beside a balance change.
    expect(
      (
        await h.refused("bankStatementBalance.update", {
          params: { id },
          body: { closing_balance: "130.00", closing_date: "2026-06-15" },
        })
      ).error,
    ).toBe("bank_statement_fixed");
    expect(
      (
        await h.refused("bankStatementBalance.update", {
          params: { id },
          body: { closing_balance: "130.00", balance_type: "closing_booked" },
        })
      ).error,
    ).toBe("bank_statement_fixed");
    // A closing balance is still fixed.
    const closing = await h.ok("bankStatementBalance.create", {
      body: { ...base, statement_reference: "S-1" },
    });
    expect(
      (
        await h.refused("bankStatementBalance.update", {
          params: { id: String(closing["id"]) },
          body: { closing_balance: "90.00" },
        })
      ).error,
    ).toBe("bank_statement_fixed");
  });
});
