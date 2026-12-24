import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import { currencyMinorUnits } from "./currency-minor-units.js";
import { multiplyDecimal, parseDecimal, withinOneUnitAtScale } from "./decimal.js";
import { moneyUnits, quantumOfCurrency, unitsToDecimal } from "./money.js";
import { routeFromSpec } from "./operations.js";
import { InMemorySettingsStore } from "./settings.js";
import { InMemoryEntityStore, type EntityRecord } from "./store.js";

/**
 * ADR-0528 end to end: a Kuwaiti dinar tenant posts, settles, refunds and ages in fils, and a
 * tenant whose functional currency is the dollar or the yen carries a dinar document at its own
 * minor unit. Every figure here is in ledger units (thousandths), which for KWD is the fils.
 */

const TENANT = "00000000-0000-4000-8000-000000000001";
const ACCOUNT = "00000000-0000-4000-8000-0000000000ac";
const manifest = buildErpCorePack();

function principal(): ResolvedPrincipal {
  return {
    principalId: "00000000-0000-4000-8000-0000000000aa",
    tenantId: TENANT,
    principalKind: "user",
    authScheme: "api_key_header",
    grantedScopes: ["erp_admin"],
    abacAttributes: {},
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-06-03T12:00:00.000Z",
  };
}

interface Harness {
  readonly store: InMemoryEntityStore;
  call(
    opId: string,
    opts?: { params?: Record<string, string>; body?: Record<string, unknown> },
  ): Promise<HandlerOutput>;
  ok(
    opId: string,
    opts?: { params?: Record<string, string>; body?: Record<string, unknown> },
  ): Promise<EntityRecord>;
}

function harness(functional: string): Harness {
  const store = new InMemoryEntityStore();
  const settingsStore = new InMemorySettingsStore();
  void settingsStore.put(TENANT, { defaults: { currency: functional } });
  const server = compileOperateServer(manifest, {
    store,
    clock: { now: () => new Date("2026-06-15T12:00:00.000Z") },
    settingsStore,
    principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous" }),
  });
  const call: Harness["call"] = async (opId, o = {}) => {
    const spec =
      server.routeSpecs.find((s) => s.operationId === opId) ??
      ({
        ...server.routeSpecs[0]!,
        operationId: opId,
        method: "GET",
      } as (typeof server.routeSpecs)[number]);
    const handler = server.handlers.resolve(opId);
    if (handler === undefined || handler === null) throw new Error(`no handler for ${opId}`);
    const request = buildIncomingRequest({
      id: "req_gulf00000001",
      receivedAt: "2026-06-15T12:00:00.000Z",
      method: spec.method,
      path: "/v1/x",
      headers: {},
      host: "api.example.com",
      scheme: "https",
      bodyBytes: null,
      clientIp: "203.0.113.1",
      edgeTrust: "untrusted",
    });
    return handler({
      request,
      route: routeFromSpec(spec),
      principal: principal(),
      params: o.params ?? {},
      parsedBody: o.body ?? null,
    });
  };
  const ok: Harness["ok"] = async (opId, o) => {
    const out = await call(opId, o);
    if (out.kind !== "json" || out.status >= 300) {
      throw new Error(
        `${opId} → ${out.kind === "json" ? `${out.status} ${JSON.stringify(out.body)}` : out.kind}`,
      );
    }
    return out.body as EntityRecord;
  };
  return { store, call, ok };
}

function errorOf(out: HandlerOutput): [number, string] | null {
  return out.kind === "json" ? [out.status, String((out.body as { error?: string }).error)] : null;
}

/** A money field in ledger units, refusing anything finer than the currency it is stated in. */
function units(v: unknown, currency: string): bigint {
  const n = moneyUnits(v) ?? 0n;
  if (n % quantumOfCurrency(currency) !== 0n)
    throw new Error(`${String(v)} is finer than ${currency} carries`);
  return n;
}

/**
 * Every posted entry balances per transaction currency and in the functional currency, to the
 * last unit, and every line's functional amount is its amount at its rate to one functional minor
 * unit — and is a whole functional minor unit, which is the property ADR-0528 adds.
 */
async function assertLedgerSound(h: Harness, functional: string): Promise<void> {
  const byEntry = new Map<string, EntityRecord[]>();
  for (const l of await h.store.list(TENANT, "JournalLine")) {
    const k = String(l["journal_entry_id"]);
    byEntry.set(k, [...(byEntry.get(k) ?? []), l]);
  }
  expect(byEntry.size).toBeGreaterThan(0);
  const places = currencyMinorUnits(functional);
  for (const [entry, lines] of byEntry) {
    const perCurrency = new Map<string, bigint>();
    let fn = 0n;
    for (const l of lines) {
      const cur = String(l["currency"]);
      perCurrency.set(
        cur,
        (perCurrency.get(cur) ?? 0n) + units(l["debit"], cur) - units(l["credit"], cur),
      );
      fn += units(l["functional_debit"], functional) - units(l["functional_credit"], functional);
      if (units(l["debit"], cur) === 0n && units(l["credit"], cur) === 0n) continue;
      const rate = parseDecimal(l["fx_rate"] ?? 1)!;
      for (const [amount, f] of [
        ["debit", "functional_debit"],
        ["credit", "functional_credit"],
      ] as const) {
        const exact = multiplyDecimal(unitsToDecimal(moneyUnits(l[amount]) ?? 0n), rate);
        expect(
          withinOneUnitAtScale(unitsToDecimal(moneyUnits(l[f]) ?? 0n), exact, places),
          `${entry} ${amount}`,
        ).toBe(true);
      }
    }
    for (const [cur, net] of perCurrency) expect(net, `${entry} in ${cur}`).toBe(0n);
    expect(fn, `${entry} functional`).toBe(0n);
  }
}

async function balances(
  h: Harness,
  field: "amount" | "functional",
  currency?: string,
): Promise<Record<string, bigint>> {
  const out: Record<string, bigint> = {};
  for (const l of await h.store.list(TENANT, "JournalLine")) {
    if (currency !== undefined && l["currency"] !== currency) continue;
    const a = String(l["ledger_account_id"]);
    const v =
      field === "amount"
        ? (moneyUnits(l["debit"]) ?? 0n) - (moneyUnits(l["credit"]) ?? 0n)
        : (moneyUnits(l["functional_debit"]) ?? 0n) - (moneyUnits(l["functional_credit"]) ?? 0n);
    out[a] = (out[a] ?? 0n) + v;
  }
  return out;
}

async function currencies(h: Harness, codes: readonly string[]): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  for (const code of codes) {
    const c = await h.ok("currency.create", {
      body: { code, name: code, decimal_places: currencyMinorUnits(code) },
    });
    ids[code] = String(c["id"]);
  }
  return ids;
}

async function taxCode(h: Harness, code: string, rate: string, kind: string): Promise<string> {
  return String(
    (await h.ok("taxCode.create", { body: { code, name: code, rate_pct: rate, kind } }))["id"],
  );
}

async function pay(h: Harness, body: Record<string, unknown>): Promise<string> {
  const p = await h.ok("payment.create", { body });
  const id = String(p["id"]);
  await h.ok("payment.submit", { params: { id } });
  await h.ok("payment.complete", { params: { id } });
  return id;
}

async function agingOpen(
  h: Harness,
): Promise<{ total: number; byCurrency: Record<string, number> }> {
  const out = await h.call("meta.aging.read");
  if (out.kind !== "json") throw new Error("aging");
  const ar = (
    out.body as {
      sections: { ar: { totalOpen: number; byCurrency?: Record<string, { totalOpen: number }> } };
    }
  ).sections.ar;
  return {
    total: ar.totalOpen,
    byCurrency: Object.fromEntries(
      Object.entries(ar.byCurrency ?? {}).map(([k, v]) => [k, v.totalOpen]),
    ),
  };
}

/**
 * A KWD invoice of two lines: 100.107 under VAT 5% (tax 5.00535, so 5.005) and 50.037 under
 * withholding 10% (5.0037, so 5.004). Neither rounding is a tie, so the figures do not depend on
 * the tie rule. Total 155.149; the customer owes 150.145 after withholding.
 */
async function kwdInvoice(h: Harness): Promise<string> {
  const vat = await taxCode(h, "VAT5", "5.000", "vat");
  const wht = await taxCode(h, "WHT10", "10.000", "withholding");
  const inv = await h.ok("invoice.create", {
    body: {
      account_id: ACCOUNT,
      currency: "KWD",
      subtotal: "150.144",
      tax_total: "5.005",
      total: "155.149",
      issue_date: "2026-06-05",
      due_date: "2026-07-15",
    },
  });
  const id = String(inv["id"]);
  let position = 1;
  for (const [net, code] of [
    ["100.107", vat],
    ["50.037", wht],
  ] as const) {
    await h.ok("invoiceLine.create", {
      body: {
        invoice_id: id,
        position: position++,
        description: "x",
        quantity: "1",
        unit_price: net,
        line_total: net,
        tax_code_id: code,
      },
    });
  }
  return id;
}

describe("a KWD-functional tenant posts, settles, refunds and ages to the fils (ADR-0528)", () => {
  it("recognition splits tax and withholding in fils, and the stored figures keep three places", async () => {
    const h = harness("KWD");
    await currencies(h, ["KWD"]);
    const inv = await kwdInvoice(h);
    await h.ok("invoice.send", { params: { id: inv } });
    expect(await balances(h, "amount", "KWD")).toEqual({
      accounts_receivable: 150145n,
      wht_receivable: 5004n,
      revenue: -150144n,
      tax_payable: -5005n,
    });
    expect(await balances(h, "functional")).toEqual(await balances(h, "amount", "KWD"));
    const stored = await h.store.get(TENANT, "Invoice", inv);
    expect(moneyUnits(stored?.["withholding_total"])).toBe(5004n);
    await assertLedgerSound(h, "KWD");
  });

  it("a part payment leaves the fils outstanding, a second settles it, and its refund reopens exactly that", async () => {
    const h = harness("KWD");
    await currencies(h, ["KWD"]);
    const inv = await kwdInvoice(h);
    await h.ok("invoice.send", { params: { id: inv } });

    await pay(h, { currency: "KWD", direction: "inbound", invoice_id: inv, amount: "50.045" });
    expect((await h.store.get(TENANT, "Invoice", inv))?.["state"]).toBe("sent");
    expect((await agingOpen(h)).total).toBe(100.1);
    expect((await balances(h, "amount", "KWD"))["accounts_receivable"]).toBe(100100n);

    // One fils short is not paid: coverage is exact, not within a cent.
    const short = await pay(h, {
      currency: "KWD",
      direction: "inbound",
      invoice_id: inv,
      amount: "100.099",
    });
    expect((await h.store.get(TENANT, "Invoice", inv))?.["state"]).toBe("sent");
    expect((await agingOpen(h)).total).toBe(0.001);
    await h.ok("payment.refund", { params: { id: short } });

    const rest = await pay(h, {
      currency: "KWD",
      direction: "inbound",
      invoice_id: inv,
      amount: "100.100",
    });
    expect((await h.store.get(TENANT, "Invoice", inv))?.["state"]).toBe("paid");
    expect((await agingOpen(h)).total).toBe(0);
    expect((await balances(h, "amount", "KWD"))["accounts_receivable"]).toBe(0n);

    await h.ok("payment.refund", { params: { id: rest } });
    expect((await h.store.get(TENANT, "Invoice", inv))?.["state"]).not.toBe("paid");
    expect((await agingOpen(h)).total).toBe(100.1);
    expect(await balances(h, "amount", "KWD")).toEqual({
      accounts_receivable: 100100n,
      wht_receivable: 5004n,
      revenue: -150144n,
      tax_payable: -5005n,
      cash: 50045n,
    });
    await assertLedgerSound(h, "KWD");
  });

  it("refuses an amount finer than its currency rather than rounding it, storing nothing", async () => {
    const h = harness("KWD");
    await currencies(h, ["KWD", "USD", "JPY"]);
    const usd = await h.call("invoice.create", {
      body: {
        account_id: ACCOUNT,
        currency: "USD",
        subtotal: "10.005",
        tax_total: "0.000",
        total: "10.005",
        issue_date: "2026-06-05",
        due_date: "2026-07-15",
      },
    });
    expect(errorOf(usd)).toEqual([422, "amount_finer_than_currency"]);
    const yen = await h.call("invoice.create", {
      body: {
        account_id: ACCOUNT,
        currency: "JPY",
        subtotal: "100.5",
        tax_total: "0",
        total: "100.5",
        issue_date: "2026-06-05",
        due_date: "2026-07-15",
      },
    });
    expect(errorOf(yen)).toEqual([422, "amount_finer_than_currency"]);
    expect(await h.store.list(TENANT, "Invoice")).toEqual([]);
    // The control: three places in KWD and none in JPY are the currencies' own.
    await h.ok("invoice.create", {
      body: {
        account_id: ACCOUNT,
        currency: "KWD",
        subtotal: "10.005",
        tax_total: "0.000",
        total: "10.005",
        issue_date: "2026-06-05",
        due_date: "2026-07-15",
      },
    });
    await h.ok("invoice.create", {
      body: {
        account_id: ACCOUNT,
        currency: "JPY",
        subtotal: "1005",
        tax_total: "0",
        total: "1005",
        issue_date: "2026-06-05",
        due_date: "2026-07-15",
      },
    });
  });
});

describe("a USD- or JPY-functional tenant carries a KWD document at its own minor unit (ADR-0528)", () => {
  async function kwdRates(
    h: Harness,
    functional: string,
    entries: { date: string; rate: string }[],
  ): Promise<void> {
    const ids = await currencies(h, ["KWD", functional]);
    for (const e of entries) {
      await h.ok("exchangeRate.create", {
        body: {
          from_currency_id: ids["KWD"],
          to_currency_id: ids[functional],
          rate_date: e.date,
          rate: e.rate,
        },
      });
    }
  }

  async function closeJune(h: Harness): Promise<EntityRecord[]> {
    const fy = await h.ok("fiscalYear.create", {
      body: { code: "FY26", name: "FY26", start_date: "2026-01-01", end_date: "2026-12-31" },
    });
    const per = await h.ok("fiscalPeriod.create", {
      body: {
        fiscal_year_id: fy["id"],
        period_number: 6,
        name: "2026-06",
        start_date: "2026-06-01",
        end_date: "2026-06-30",
      },
    });
    await h.ok("fiscalPeriod.close", { params: { id: String(per["id"]) } });
    const reval = (await h.store.list(TENANT, "JournalEntry")).find(
      (e) => e["entry_number"] === "2026-06-FXREVAL",
    );
    return reval === undefined
      ? []
      : (await h.store.list(TENANT, "JournalLine")).filter(
          (l) => l["journal_entry_id"] === reval["id"],
        );
  }

  it("books a KWD invoice in fils and in cents, and revalues it against the dollar in cents", async () => {
    const h = harness("USD");
    await kwdRates(h, "USD", [
      { date: "2026-06-01", rate: "3.2500000000" },
      { date: "2026-06-30", rate: "3.3000000000" },
    ]);
    const inv = await kwdInvoice(h);
    await h.ok("invoice.send", { params: { id: inv } });
    expect((await balances(h, "amount", "KWD"))["accounts_receivable"]).toBe(150145n);
    // 150.145 × 3.25 = 487.97125 → USD 487.97.
    expect((await balances(h, "functional"))["accounts_receivable"]).toBe(487970n);
    await assertLedgerSound(h, "USD");

    await pay(h, { currency: "KWD", direction: "inbound", invoice_id: inv, amount: "50.045" });
    expect((await balances(h, "amount", "KWD"))["accounts_receivable"]).toBe(100100n);
    // KWD 100.100 open, worth 330.33 at 3.30: carried at the booking rate as 325.33, a gain of 5.00.
    const reval = await closeJune(h);
    expect(
      reval
        .map((l) => [
          l["ledger_account_id"],
          (moneyUnits(l["functional_debit"]) ?? 0n) - (moneyUnits(l["functional_credit"]) ?? 0n),
        ])
        .sort(),
    ).toEqual(
      [
        ["accounts_receivable", 5000n],
        ["unrealized_fx_gain_loss", -5000n],
      ].sort(),
    );
    await assertLedgerSound(h, "USD");
  });

  it("books a KWD invoice in whole yen for a yen-functional tenant", async () => {
    const h = harness("JPY");
    await kwdRates(h, "JPY", [{ date: "2026-06-01", rate: "487.1234000000" }]);
    const inv = await kwdInvoice(h);
    await h.ok("invoice.send", { params: { id: inv } });
    const fn = await balances(h, "functional");
    for (const [account, v] of Object.entries(fn)) expect(v % 1000n, account).toBe(0n);
    // 150.145 × 487.1234 = 73139.14… → ¥73139 on the receivable.
    expect(fn["accounts_receivable"]).toBe(73139000n);
    await assertLedgerSound(h, "JPY");
  });
});
