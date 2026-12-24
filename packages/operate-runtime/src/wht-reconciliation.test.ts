import { describe, expect, it } from "vitest";

import { computeWhtReconciliation } from "./wht-reconciliation.js";

describe("computeWhtReconciliation", () => {
  const invoices = [
    { id: "i1", invoice_number: "INV-1", currency: "USD", withholding_total: 100 },
    { id: "i2", invoice_number: "INV-2", currency: "USD", withholding_total: 50 },
    { id: "i3", invoice_number: "INV-3", currency: "EUR", withholding_total: 30 },
    { id: "i4", invoice_number: "INV-4", currency: "USD", withholding_total: 0 }, // excluded
    { id: "i5", invoice_number: "INV-5", currency: "USD" }, // no withholding → excluded
  ];

  it("classifies certified / partial / uncertified and sums totals", () => {
    const certified = new Map([
      ["i1", 100], // fully certified
      ["i2", 20], // partial
      // i3 → uncertified
    ]);
    const r = computeWhtReconciliation({
      voidedStates: [],
      invoices,
      certifiedByInvoice: certified,
    });
    expect(r.totals).toEqual({ withheld: 180, certified: 120, uncertified: 60 });
    const byId = new Map(r.rows.map((row) => [row.invoiceId, row]));
    expect(byId.get("i1")).toMatchObject({
      withheld: 100,
      certified: 100,
      gap: 0,
      status: "certified",
    });
    expect(byId.get("i2")).toMatchObject({
      withheld: 50,
      certified: 20,
      gap: 30,
      status: "partial",
    });
    expect(byId.get("i3")).toMatchObject({
      withheld: 30,
      certified: 0,
      gap: 30,
      status: "uncertified",
    });
  });

  it("excludes invoices with no positive withholding", () => {
    const r = computeWhtReconciliation({
      voidedStates: [],
      invoices,
      certifiedByInvoice: new Map(),
    });
    expect(r.rows.map((row) => row.invoiceId).sort()).toEqual(["i1", "i2", "i3"]);
  });

  it("orders rows by the largest open gap first", () => {
    const r = computeWhtReconciliation({
      voidedStates: [],
      invoices,
      certifiedByInvoice: new Map([["i1", 100]]),
    });
    // i2 (gap 50) and i3 (gap 30) outrank the certified i1 (gap 0).
    expect(r.rows.map((row) => row.invoiceId)).toEqual(["i2", "i3", "i1"]);
  });

  it("groups per-currency subtotals ordered by descending uncertified then currency", () => {
    // USD: withheld 150, certified 120 → uncertified 30. EUR: withheld 30, certified 0 → 30.
    // GBP: withheld 200, certified 0 → 200. Order: GBP (200), then EUR/USD tie at 30 → EUR < USD.
    const r = computeWhtReconciliation({
      voidedStates: [],
      invoices: [
        { id: "i1", invoice_number: "INV-1", currency: "USD", withholding_total: 100 },
        { id: "i2", invoice_number: "INV-2", currency: "USD", withholding_total: 50 },
        { id: "i3", invoice_number: "INV-3", currency: "EUR", withholding_total: 30 },
        { id: "i6", invoice_number: "INV-6", currency: "GBP", withholding_total: 200 },
      ],
      certifiedByInvoice: new Map([
        ["i1", 100],
        ["i2", 20],
      ]),
    });
    expect(r.byCurrency).toEqual([
      { currency: "GBP", withheld: 200, certified: 0, uncertified: 200 },
      { currency: "EUR", withheld: 30, certified: 0, uncertified: 30 },
      { currency: "USD", withheld: 150, certified: 120, uncertified: 30 },
    ]);
  });

  it("groups a null currency under the empty-string key", () => {
    const r = computeWhtReconciliation({
      voidedStates: [],
      invoices: [
        { id: "i1", invoice_number: "INV-1", withholding_total: 40 }, // no currency → null
        { id: "i2", invoice_number: "INV-2", currency: "USD", withholding_total: 10 },
      ],
      certifiedByInvoice: new Map(),
    });
    const keys = r.byCurrency.map((c) => c.currency).sort();
    expect(keys).toEqual(["", "USD"]);
    expect(r.byCurrency.find((c) => c.currency === "")).toEqual({
      currency: "",
      withheld: 40,
      certified: 0,
      uncertified: 40,
    });
  });

  it("sums per-currency subtotals exactly, keeping a KWD figure's fils (ADR-0528)", () => {
    const r = computeWhtReconciliation({
      voidedStates: [],
      invoices: [
        { id: "i1", invoice_number: "INV-1", currency: "KWD", withholding_total: "10.005" },
        { id: "i2", invoice_number: "INV-2", currency: "KWD", withholding_total: "20.004" },
        { id: "i3", invoice_number: "INV-3", currency: "USD", withholding_total: "7.10" },
      ],
      certifiedByInvoice: new Map([["i1", 5.006]]),
    });
    // A two-place round would have answered 30.01 / 5.01 / 25.00 for the KWD pair — a fils off each.
    expect(r.byCurrency.find((c) => c.currency === "KWD")).toEqual({
      currency: "KWD",
      withheld: 30.009,
      certified: 5.006,
      uncertified: 25.003,
    });
    expect(r.byCurrency.find((c) => c.currency === "USD")).toEqual({
      currency: "USD",
      withheld: 7.1,
      certified: 0,
      uncertified: 7.1,
    });
  });

  it("treats over-certification as fully certified (no negative gap surfaced as open)", () => {
    const r = computeWhtReconciliation({
      voidedStates: [],
      invoices: [{ id: "x", invoice_number: "INV-X", currency: "USD", withholding_total: 40 }],
      certifiedByInvoice: new Map([["x", 50]]),
    });
    expect(r.rows[0]).toMatchObject({ gap: -10, status: "certified" });
    expect(r.totals).toEqual({ withheld: 40, certified: 50, uncertified: -10 });
  });
});

describe("computeWhtReconciliation — money", () => {
  it("sums withholding exactly across many invoices", () => {
    const invoices = Array.from({ length: 1000 }, (_, i) => ({
      id: `i${String(i)}`,
      invoice_number: `I-${String(i)}`,
      withholding_total: "0.10",
      currency: "USD",
    }));
    const r = computeWhtReconciliation({
      voidedStates: [],
      invoices,
      certifiedByInvoice: new Map(invoices.map((inv) => [inv.id, 0.1])),
    });
    expect(r.totals).toEqual({ withheld: 100, certified: 100, uncertified: 0 });
    expect(r.rows.every((row) => row.status === "certified")).toBe(true);
  });

  it("calls a one-cent gap partial rather than rounding it away", () => {
    const r = computeWhtReconciliation({
      voidedStates: [],
      invoices: [{ id: "a", invoice_number: "A", withholding_total: "5.00", currency: "USD" }],
      certifiedByInvoice: new Map([["a", 4.99]]),
    });
    expect(r.rows.map((row) => [row.gap, row.status])).toEqual([[0.01, "partial"]]);
  });
});
