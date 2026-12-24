import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import { moneyFieldIndexFromManifest, moneyMinorUnitGuard } from "./money-fields.js";
import { InMemoryEntityStore } from "./store.js";
import type { WriteGuardInput } from "./write-guards.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const index = moneyFieldIndexFromManifest(buildErpCorePack());

function input(
  over: Partial<WriteGuardInput> & Pick<WriteGuardInput, "entity" | "after">,
): WriteGuardInput {
  return {
    operation: "create",
    tenantId: TENANT,
    id: null,
    before: null,
    store: new InMemoryEntityStore(),
    ...over,
  };
}

describe("the money field index (ADR-0528)", () => {
  it("reads the manifest's money marker, splitting transaction from functional fields", () => {
    const invoice = index.get("Invoice")!;
    expect(invoice.ownCurrency).toBe(true);
    expect(invoice.transaction).toEqual(expect.arrayContaining(["subtotal", "tax_total", "total"]));
    expect(invoice.functional).toEqual([]);
    const line = index.get("InvoiceLine")!;
    expect(line.ownCurrency).toBe(false);
    expect(line.parents).toContainEqual({ field: "invoice_id", target: "Invoice" });
  });

  it("leaves out an entity with no money field", () => {
    expect(index.has("Currency")).toBe(false);
  });
});

describe("moneyMinorUnitGuard (ADR-0528)", () => {
  const guard = moneyMinorUnitGuard({ index, resolveFunctionalCurrency: async () => "KWD" });

  it("admits a fils in KWD, a cent in USD and a whole yen in JPY", async () => {
    for (const [currency, total] of [
      ["KWD", "10.005"],
      ["USD", "10.05"],
      ["JPY", "1005"],
    ] as const) {
      expect(
        await guard(input({ entity: "Invoice", after: { currency, total } })),
        currency,
      ).toBeNull();
    }
  });

  it("refuses a fils in USD and a fraction of a yen by name, rather than rounding", async () => {
    const usd = await guard(
      input({ entity: "Invoice", after: { currency: "USD", total: "10.005" } }),
    );
    expect(usd).toMatchObject({ status: 422, error: "amount_finer_than_currency" });
    expect(usd?.detail).toContain("USD's 2 decimal places");
    const yen = await guard(input({ entity: "Invoice", after: { currency: "JPY", total: "1.5" } }));
    expect(yen).toMatchObject({ status: 422, error: "amount_finer_than_currency" });
    expect(yen?.detail).toContain("send it as a whole unit");
  });

  it("refuses an amount finer than even the ledger holds, in any currency", async () => {
    expect(
      await guard(input({ entity: "Invoice", after: { currency: "KWD", total: "10.0005" } })),
    ).toMatchObject({
      error: "amount_finer_than_currency",
    });
  });

  it("reads a line's currency off its document, and only for an amount with a fraction", async () => {
    const store = new InMemoryEntityStore();
    await store.create(TENANT, "Invoice", { id: "inv", currency: "USD", total: "10.00" });
    const fils = await guard(
      input({ entity: "InvoiceLine", store, after: { invoice_id: "inv", line_total: "1.005" } }),
    );
    expect(fils).toMatchObject({ error: "amount_finer_than_currency" });
    await store.update(TENANT, "Invoice", "inv", { currency: "KWD" });
    expect(
      await guard(
        input({ entity: "InvoiceLine", store, after: { invoice_id: "inv", line_total: "1.005" } }),
      ),
    ).toBeNull();
  });

  it("checks an update only when a money field or the currency changed", async () => {
    const before = { currency: "KWD", total: "10.005" };
    expect(
      await guard(
        input({
          entity: "Invoice",
          operation: "update",
          id: "x",
          before,
          after: { ...before, memo: "y" },
        }),
      ),
    ).toBeNull();
    expect(
      await guard(
        input({
          entity: "Invoice",
          operation: "update",
          id: "x",
          before,
          after: { ...before, currency: "USD" },
        }),
      ),
    ).toMatchObject({ error: "amount_finer_than_currency" });
  });

  it("holds a functional field to the tenant's functional currency, and to two places when none is known", async () => {
    const functional = [...index].find(([, f]) => f.functional.length > 0);
    expect(functional).toBeDefined();
    const [entity, f] = functional!;
    const after = { [f.functional[0]!]: "1.005" };
    expect(await guard(input({ entity, after }))).toBeNull();
    const unknown = moneyMinorUnitGuard({ index });
    expect(await unknown(input({ entity, after }))).toMatchObject({
      error: "amount_finer_than_currency",
    });
  });

  it("does nothing on a transition or a delete", async () => {
    expect(
      await guard(
        input({
          entity: "Invoice",
          operation: "delete",
          after: { currency: "USD", total: "1.005" },
        }),
      ),
    ).toBeNull();
  });
});
