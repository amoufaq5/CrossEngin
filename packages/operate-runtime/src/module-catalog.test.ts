import { describe, expect, it } from "vitest";

import {
  ACCEPTED_MODULE_CATALOG,
  ACCEPTED_MODULE_CATALOG_DOCUMENT,
  ANNUAL_PRICE_MONTHS,
  BILLING_INTERVALS,
  DEFAULT_MARKETPLACE_PLAN_TIER_BY_ERP_CORE_BAND,
  INDUSTRY_PACK_ITEM_METADATA_KEY,
  MARKETPLACE_PAID_PLAN_TIERS,
  ModuleCatalog,
  SubscriptionLineSchema,
  USER_BAND_IDS,
  buildModuleCatalog,
  industryPackNamedBy,
  type ModuleCatalogDocument,
} from "./module-catalog.js";

const facts = (over: Partial<Parameters<ModuleCatalog["resolvePrice"]>[0]> = {}) => ({
  priceId: null,
  lookupKey: null,
  recurringInterval: null,
  metadata: {},
  ...over,
});

describe("the accepted module catalog", () => {
  it("states the accepted price table, in US dollars per month", () => {
    const table = ACCEPTED_MODULE_CATALOG.modules.map((m) => [
      m.id,
      m.bands.map((b) => b.monthlyUsd),
    ]);
    expect(table).toEqual([
      ["erp_core", [149, 299, 499, 899, 1490, null]],
      ["erp_industry_pack", [99, 179, 249, 399, 590, null]],
      ["crm_pharma", [199, 399, 699, 1199, 1990, null]],
    ]);
  });

  it("caps each band at its user count and leaves only the quoted band uncapped", () => {
    for (const m of ACCEPTED_MODULE_CATALOG.modules) {
      expect(m.bands.map((b) => b.maxUsers)).toEqual([10, 25, 50, 100, 200, null]);
    }
  });

  it("prices a year at ten months of the monthly price", () => {
    expect(ANNUAL_PRICE_MONTHS).toBe(10);
    expect(ACCEPTED_MODULE_CATALOG.unitAmountCents("erp_core", "u10", "month")).toBe(14_900);
    expect(ACCEPTED_MODULE_CATALOG.unitAmountCents("erp_core", "u10", "year")).toBe(149_000);
    expect(ACCEPTED_MODULE_CATALOG.unitAmountCents("crm_pharma", "u200", "year")).toBe(1_990_000);
    expect(ACCEPTED_MODULE_CATALOG.unitAmountCents("erp_core", "quoted", "month")).toBeNull();
  });

  it("has thirty listed module × band × interval prices", () => {
    let n = 0;
    for (const m of ACCEPTED_MODULE_CATALOG.modules) {
      for (const b of m.bands) {
        for (const i of BILLING_INTERVALS)
          if (ACCEPTED_MODULE_CATALOG.unitAmountCents(m.id, b.id, i) !== null) n += 1;
      }
    }
    expect(n).toBe(30);
  });

  it("gives an AI allowance by ERP Core band, the largest for the quoted band", () => {
    expect(
      ["u10", "u25", "u50", "u100", "u200"].map((b) =>
        ACCEPTED_MODULE_CATALOG.aiAllowanceUsd(b as never),
      ),
    ).toEqual([10, 25, 50, 100, 200]);
    expect(ACCEPTED_MODULE_CATALOG.aiAllowanceUsd("quoted")).toBe(200);
  });

  it("states the trial and the non-profit coupon", () => {
    expect(ACCEPTED_MODULE_CATALOG.trial).toEqual({ days: 30, module: "erp_core", band: "u10" });
    expect(ACCEPTED_MODULE_CATALOG.nonProfitCoupon).toEqual({
      id: "crossengin_nonprofit_30",
      percentOff: 30,
    });
  });

  it("counts ERP modules' users in the ERP and the CRM's in the CRM", () => {
    expect(ACCEPTED_MODULE_CATALOG.module("erp_core")?.counts).toBe("erp");
    expect(ACCEPTED_MODULE_CATALOG.module("erp_industry_pack")?.counts).toBe("erp");
    expect(ACCEPTED_MODULE_CATALOG.module("erp_industry_pack")?.requires).toBe("erp_core");
    expect(ACCEPTED_MODULE_CATALOG.module("crm_pharma")?.counts).toBe("crm");
  });
});

describe("bandForUsers", () => {
  it("answers the smallest band whose cap admits the count", () => {
    const c = ACCEPTED_MODULE_CATALOG;
    expect(c.bandForUsers("erp_core", 0)).toBe("u10");
    expect(c.bandForUsers("erp_core", 10)).toBe("u10");
    expect(c.bandForUsers("erp_core", 11)).toBe("u25");
    expect(c.bandForUsers("erp_core", 26)).toBe("u50");
    expect(c.bandForUsers("erp_core", 200)).toBe("u200");
    expect(c.bandForUsers("erp_core", 201)).toBe("quoted");
  });

  it("orders bands as USER_BAND_IDS does", () => {
    expect(ACCEPTED_MODULE_CATALOG.bandIsAbove("u25", "u10")).toBe(true);
    expect(ACCEPTED_MODULE_CATALOG.bandIsAbove("u10", "u25")).toBe(false);
    expect(ACCEPTED_MODULE_CATALOG.bandIsAbove("quoted", "u200")).toBe(true);
    expect(USER_BAND_IDS[0]).toBe("u10");
  });
});

describe("resolvePrice", () => {
  const c = ACCEPTED_MODULE_CATALOG;

  it("recognises a catalogued lookup key", () => {
    expect(
      c.resolvePrice(
        facts({ lookupKey: "crossengin_erp_core_u25_year", recurringInterval: "year" }),
      ),
    ).toEqual({
      kind: "module",
      module: "erp_core",
      band: "u25",
      interval: "year",
      maxUsers: 25,
    });
  });

  it("does not believe a lookup key whose interval the price's recurrence contradicts", () => {
    expect(
      c.resolvePrice(
        facts({ lookupKey: "crossengin_erp_core_u25_month", recurringInterval: "year" }),
      ),
    ).toEqual({
      kind: "unknown",
    });
  });

  it("recognises the AI overage price in either interval", () => {
    expect(
      c.resolvePrice(
        facts({ lookupKey: "crossengin_ai_overage_month", recurringInterval: "month" }),
      ),
    ).toEqual({
      kind: "ai_overage",
      interval: "month",
    });
    expect(c.resolvePrice(facts({ lookupKey: "crossengin_ai_overage_year" }))).toEqual({
      kind: "ai_overage",
      interval: "year",
    });
  });

  it("reads a quoted price from its metadata, with its own cap", () => {
    expect(
      c.resolvePrice(
        facts({
          priceId: "price_custom",
          recurringInterval: "month",
          metadata: {
            crossengin_module: "erp_core",
            crossengin_band: "quoted",
            crossengin_max_users: "350",
          },
        }),
      ),
    ).toEqual({
      kind: "module",
      module: "erp_core",
      band: "quoted",
      interval: "month",
      maxUsers: 350,
    });
  });

  it("leaves a quoted price with no stated cap uncapped", () => {
    const line = c.resolvePrice(
      facts({
        recurringInterval: "year",
        metadata: { crossengin_module: "crm_pharma", crossengin_band: "quoted" },
      }),
    );
    expect(line).toEqual({
      kind: "module",
      module: "crm_pharma",
      band: "quoted",
      interval: "year",
      maxUsers: null,
    });
  });

  it("does not read a metadata line with no recurring interval", () => {
    expect(
      c.resolvePrice(
        facts({ metadata: { crossengin_module: "erp_core", crossengin_band: "u10" } }),
      ),
    ).toEqual({
      kind: "unknown",
    });
  });

  it("answers unknown for a price it does not catalogue (a single-plan deployment's price)", () => {
    expect(
      c.resolvePrice(
        facts({ priceId: "price_pro", lookupKey: "pro_monthly", recurringInterval: "month" }),
      ),
    ).toEqual({
      kind: "unknown",
    });
  });

  it("prefers the deployment's explicit price id map", () => {
    const doc: ModuleCatalogDocument = {
      ...ACCEPTED_MODULE_CATALOG_DOCUMENT,
      priceIds: { price_legacy_core: "erp_core:u50:month" },
    };
    const own = buildModuleCatalog(doc);
    expect(
      own.resolvePrice(facts({ priceId: "price_legacy_core", recurringInterval: "month" })),
    ).toEqual({
      kind: "module",
      module: "erp_core",
      band: "u50",
      interval: "month",
      maxUsers: 50,
    });
  });
});

describe("buildModuleCatalog refuses an incoherent document", () => {
  const base = ACCEPTED_MODULE_CATALOG_DOCUMENT;

  it("refuses bands listed out of order", () => {
    const doc = {
      ...base,
      modules: [
        {
          ...base.modules[0]!,
          bands: [
            { id: "u25", maxUsers: 25, monthlyUsd: 1 },
            { id: "u10", maxUsers: 10, monthlyUsd: 1 },
          ],
        },
      ],
    };
    expect(() => buildModuleCatalog(doc)).toThrow(/smallest cap first/);
  });

  it("refuses a capped quoted band", () => {
    const doc = {
      ...base,
      modules: [{ ...base.modules[0]!, bands: [{ id: "quoted", maxUsers: 5, monthlyUsd: null }] }],
    };
    expect(() => buildModuleCatalog(doc)).toThrow(/quoted band/);
  });

  it("refuses an add-on whose base is undeclared", () => {
    const doc = { ...base, modules: [base.modules[1]!] };
    expect(() => buildModuleCatalog(doc)).toThrow(/requires erp_core/);
  });

  it("refuses a trial on the quoted band", () => {
    const doc = { ...base, trial: { days: 30, module: "erp_core", band: "quoted" } };
    expect(() => buildModuleCatalog(doc)).toThrow(/trial/);
  });
});

describe("an industry-pack line's pack (ADR-0527)", () => {
  const line = {
    itemId: "si_p",
    priceId: "price_p",
    lookupKey: "crossengin_erp_industry_pack_u10_month",
    kind: "module",
    module: "erp_industry_pack",
    band: "u10",
    interval: "month",
    quantity: 1,
    maxUsers: 10,
    currentPeriodEnd: null,
  } as const;

  it("reads a stored line with a pack, with null, and with none (written before the field)", () => {
    expect(SubscriptionLineSchema.safeParse({ ...line, pack: "erp-retail" }).success).toBe(true);
    expect(SubscriptionLineSchema.safeParse({ ...line, pack: null }).success).toBe(true);
    expect(SubscriptionLineSchema.safeParse(line).success).toBe(true);
  });

  it("refuses a pack on any other line", () => {
    expect(
      SubscriptionLineSchema.safeParse({ ...line, module: "erp_core", pack: "erp-retail" }).success,
    ).toBe(false);
  });

  it("reads the name from the line's metadata key, trimmed, and nothing else", () => {
    expect(industryPackNamedBy({ [INDUSTRY_PACK_ITEM_METADATA_KEY]: " erp-retail " })).toBe(
      "erp-retail",
    );
    expect(industryPackNamedBy({ crossengin_module: "erp-retail" })).toBeNull();
    expect(industryPackNamedBy(undefined)).toBeNull();
  });
});

// ADR-0536: coupons beyond the non-profit one, limited to modules' products.
describe("the catalog's coupons", () => {
  it("lists the non-profit coupon first, then the Pharma CRM's first month free, limited to the CRM product", () => {
    expect(ACCEPTED_MODULE_CATALOG.coupons.map((c) => c.id)).toEqual([
      "crossengin_nonprofit_30",
      "crossengin_crm_pharma_first_month_free",
    ]);
    const [nonProfit, crm] = ACCEPTED_MODULE_CATALOG.coupons;
    expect(nonProfit).toMatchObject({ percentOff: 30, duration: "forever", metadata: {} });
    expect(ACCEPTED_MODULE_CATALOG.couponProductIds(nonProfit!)).toBeNull();
    expect(crm).toMatchObject({
      percentOff: 100,
      duration: "once",
      appliesToModules: ["crm_pharma"],
    });
    expect(crm?.metadata).toEqual({
      crossengin_module: "crm_pharma",
      crossengin_offer: "first_month_free",
    });
    expect(ACCEPTED_MODULE_CATALOG.couponProductIds(crm!)).toEqual([
      ACCEPTED_MODULE_CATALOG.productId("crm_pharma"),
    ]);
  });

  const withCoupons = (coupons: unknown[]): unknown => ({
    ...ACCEPTED_MODULE_CATALOG_DOCUMENT,
    coupons,
  });

  it("refuses a coupon applied to a module the catalog does not declare, and a duplicate id", () => {
    const onlyErp = {
      ...ACCEPTED_MODULE_CATALOG_DOCUMENT,
      modules: ACCEPTED_MODULE_CATALOG_DOCUMENT.modules.filter((m) => m.id === "erp_core"),
      coupons: [
        { id: "c", name: "C", percentOff: 10, duration: "once", appliesToModules: ["crm_pharma"] },
      ],
    };
    expect(() => buildModuleCatalog(onlyErp)).toThrow(/applies to crm_pharma/);
    expect(() =>
      buildModuleCatalog(
        withCoupons([
          { id: "crossengin_nonprofit_30", name: "Again", percentOff: 10, duration: "once" },
        ]),
      ),
    ).toThrow(/declared twice/);
  });

  it("holds durationInMonths to a repeating coupon, and a name to Stripe's 40 characters", () => {
    expect(() =>
      buildModuleCatalog(
        withCoupons([{ id: "r", name: "R", percentOff: 10, duration: "repeating" }]),
      ),
    ).toThrow();
    expect(() =>
      buildModuleCatalog(
        withCoupons([
          { id: "o", name: "O", percentOff: 10, duration: "once", durationInMonths: 3 },
        ]),
      ),
    ).toThrow();
    expect(
      buildModuleCatalog(
        withCoupons([
          { id: "r", name: "R", percentOff: 10, duration: "repeating", durationInMonths: 3 },
        ]),
      ).coupons[1],
    ).toMatchObject({ durationInMonths: 3, metadata: {} });
    expect(() =>
      buildModuleCatalog(
        withCoupons([{ id: "n", name: "x".repeat(41), percentOff: 10, duration: "once" }]),
      ),
    ).toThrow();
  });
});

describe("the marketplace plan tier an ERP Core band grants (ADR-0601)", () => {
  it("is the product default, by band size, on the accepted catalog", () => {
    expect(USER_BAND_IDS.map((b) => [b, ACCEPTED_MODULE_CATALOG.marketplacePlanTier(b)])).toEqual([
      ["u10", "base"],
      ["u25", "base"],
      ["u50", "professional"],
      ["u100", "professional"],
      ["u200", "enterprise"],
      ["quoted", "enterprise"],
    ]);
  });

  it("never grants trial or non_profit from a band", () => {
    for (const b of USER_BAND_IDS) {
      expect(MARKETPLACE_PAID_PLAN_TIERS).toContain(
        DEFAULT_MARKETPLACE_PLAN_TIER_BY_ERP_CORE_BAND[b],
      );
    }
    expect([...MARKETPLACE_PAID_PLAN_TIERS]).toEqual(["base", "professional", "enterprise"]);
  });

  it("applies the default to a catalog document written before the field existed", () => {
    const { marketplacePlanTierByErpCoreBand: _dropped, ...older } =
      ACCEPTED_MODULE_CATALOG_DOCUMENT;
    void _dropped;
    expect(buildModuleCatalog(older).marketplacePlanTier("u50")).toBe("professional");
  });

  it("reads a catalog's own mapping", () => {
    const doc = {
      ...ACCEPTED_MODULE_CATALOG_DOCUMENT,
      marketplacePlanTierByErpCoreBand: {
        ...DEFAULT_MARKETPLACE_PLAN_TIER_BY_ERP_CORE_BAND,
        u10: "enterprise",
      },
    };
    expect(buildModuleCatalog(doc).marketplacePlanTier("u10")).toBe("enterprise");
  });

  it("refuses a mapping that leaves a band out, or grants a tier a band cannot", () => {
    const { u10: _u10, ...missing } = DEFAULT_MARKETPLACE_PLAN_TIER_BY_ERP_CORE_BAND;
    void _u10;
    expect(() =>
      buildModuleCatalog({
        ...ACCEPTED_MODULE_CATALOG_DOCUMENT,
        marketplacePlanTierByErpCoreBand: missing,
      }),
    ).toThrow();
    expect(() =>
      buildModuleCatalog({
        ...ACCEPTED_MODULE_CATALOG_DOCUMENT,
        marketplacePlanTierByErpCoreBand: {
          ...DEFAULT_MARKETPLACE_PLAN_TIER_BY_ERP_CORE_BAND,
          u10: "non_profit",
        },
      }),
    ).toThrow();
  });
});
