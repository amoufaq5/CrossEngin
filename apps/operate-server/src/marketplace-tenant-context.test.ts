import {
  COMPLIANCE_PACKS,
  PLAN_TIERS,
  PackCompatibilitySchema,
  TENANT_FACTS,
  checkCompatibility,
} from "@crossengin/marketplace";
import {
  ACCEPTED_MODULE_CATALOG,
  MARKETPLACE_PAID_PLAN_TIERS,
  type EntitlementStatus,
  type SubscriptionLine,
  type UserBandId,
} from "@crossengin/operate-runtime";
import type { TenantResidencyDirectory } from "@crossengin/residency-runtime";
import { describe, expect, it } from "vitest";

import {
  ENTITLEMENT_STATUS_PLAN_TIER_SOURCE,
  MARKETPLACE_COMPLIANCE_MANIFEST_IDS,
  MARKETPLACE_FACT_REMEDIES,
  MARKETPLACE_LIVE_TENANT_STATUSES,
  buildMarketplaceTenantContext,
  dedicatedTenantFact,
  formatMarketplaceTenantFacts,
  marketplaceCompliancePacksOf,
  marketplaceFactStandings,
  type MarketplaceEntitlementSource,
  type MarketplaceTenantFactSources,
  type MarketplaceTenantFactSummary,
} from "./marketplace-tenant-context.js";

function moduleLine(module: SubscriptionLine["module"], band: UserBandId): SubscriptionLine {
  return {
    itemId: `si_${module ?? "x"}`,
    priceId: null,
    lookupKey: null,
    kind: "module",
    module,
    band,
    interval: "month",
    quantity: 1,
    maxUsers: null,
    currentPeriodEnd: null,
  };
}

function entitlement(
  status: EntitlementStatus,
  lines?: readonly SubscriptionLine[],
): MarketplaceEntitlementSource {
  return {
    resolve: async () => ({ status, ...(lines !== undefined ? { lines } : {}) }),
    planTierForBand: (band) => ACCEPTED_MODULE_CATALOG.marketplacePlanTier(band),
  };
}

const SUMMARY: MarketplaceTenantFactSummary = {
  buildVersion: null,
  platformVersionOverride: null,
  deploymentRegion: null,
  residencyConfigured: false,
  moduleBilling: false,
  tenancy: null,
};

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

function directory(resolve: TenantResidencyDirectory["resolve"]): TenantResidencyDirectory {
  return { resolve } as TenantResidencyDirectory;
}

/** Every source answering "not known", so each test turns on exactly the source it is about. */
function sources(
  overrides: Partial<MarketplaceTenantFactSources> = {},
): MarketplaceTenantFactSources {
  return {
    platformVersion: null,
    deploymentRegion: null,
    residency: () => undefined,
    servedManifest: async () => null,
    entitlement: null,
    tenancy: null,
    liveTenantIds: async () => {
      throw new Error("liveTenantIds must not be read without a dedicated declaration");
    },
    ...overrides,
  };
}

const ALL_UNKNOWN = {
  platformVersion: null,
  region: null,
  planTier: null,
  compliancePacks: null,
  isDedicatedTenant: null,
};

describe("buildMarketplaceTenantContext — nothing invented", () => {
  it("answers null for every fact when no source knows it", async () => {
    expect(await buildMarketplaceTenantContext(sources())(TENANT)).toEqual(ALL_UNKNOWN);
  });

  it("supplies the declared platform version as given", async () => {
    const ctx = await buildMarketplaceTenantContext(sources({ platformVersion: "1.4.0" }))(TENANT);
    expect(ctx.platformVersion).toBe("1.4.0");
  });
});

describe("region", () => {
  it("prefers the tenant's residency primary region over the deployment's, asking for that tenant", async () => {
    const asked: string[] = [];
    const ctx = await buildMarketplaceTenantContext(
      sources({
        deploymentRegion: "us-east",
        residency: () =>
          directory(async (id) => {
            asked.push(id);
            return { primaryRegion: "eu-central" } as Awaited<
              ReturnType<TenantResidencyDirectory["resolve"]>
            >;
          }),
      }),
    )(TENANT);
    expect(ctx.region).toBe("eu-central");
    expect(asked).toEqual([TENANT]);
  });

  it("falls back to the deployment's region for a tenant with no profile", async () => {
    const ctx = await buildMarketplaceTenantContext(
      sources({ deploymentRegion: "us-east", residency: () => directory(async () => null) }),
    )(TENANT);
    expect(ctx.region).toBe("us-east");
  });

  it("reads a failed residency lookup as unknown, never as the deployment's region", async () => {
    const ctx = await buildMarketplaceTenantContext(
      sources({
        deploymentRegion: "us-east",
        residency: () => directory(async () => Promise.reject(new Error("down"))),
      }),
    )(TENANT);
    expect(ctx.region).toBeNull();
  });
});

describe("compliancePacks — the company's served manifest", () => {
  it("reads the served manifest's declaration, translated into the marketplace vocabulary", async () => {
    const asked: string[] = [];
    const ctx = await buildMarketplaceTenantContext(
      sources({
        servedManifest: async (id) => {
          asked.push(id);
          return { meta: { compliancePacks: ["uae-moh", "pci", "hipaa", "made-up"] } };
        },
      }),
    )(TENANT);
    expect(asked).toEqual([TENANT]);
    expect(ctx.compliancePacks).toEqual(["hipaa", "uae_moh", "pci"]);
  });

  it("a manifest declaring none is known and empty, not unknown", async () => {
    const ctx = await buildMarketplaceTenantContext(
      sources({ servedManifest: async () => ({ meta: {} }) }),
    )(TENANT);
    expect(ctx.compliancePacks).toEqual([]);
  });

  it("an unresolvable or unreadable served manifest is unknown", async () => {
    expect((await buildMarketplaceTenantContext(sources())(TENANT)).compliancePacks).toBeNull();
    const throws = await buildMarketplaceTenantContext(
      sources({ servedManifest: async () => Promise.reject(new Error("store down")) }),
    )(TENANT);
    expect(throws.compliancePacks).toBeNull();
  });

  it("maps both spellings of a pack and every marketplace id has at least its own spelling", () => {
    for (const id of COMPLIANCE_PACKS)
      expect(MARKETPLACE_COMPLIANCE_MANIFEST_IDS[id]).toContain(id);
    expect(
      marketplaceCompliancePacksOf({ meta: { compliancePacks: ["uae_moh", "iso-27001"] } }),
    ).toEqual(["uae_moh", "iso_27001"]);
  });

  it("names every regime the shipped industry packs declare (ADR-0601)", () => {
    // The packs' own spellings, as `DEFAULT_*_COMPLIANCE_PACKS` declare them.
    const shipped = ["hipaa", "pci", "haccp", "osha", "ferpa", "nist-800-53"];
    expect(marketplaceCompliancePacksOf({ meta: { compliancePacks: shipped } })).toEqual([
      "hipaa",
      "pci",
      "haccp",
      "osha",
      "ferpa",
      "nist_800_53",
    ]);
  });
});

describe("planTier — the module-billing subscription", () => {
  it("is unknown for every company without module billing", async () => {
    expect((await buildMarketplaceTenantContext(sources())(TENANT)).planTier).toBeNull();
  });

  it("is trial for a trialing subscription, whatever its band, and decides any requirement above trial", async () => {
    const ctx = await buildMarketplaceTenantContext(
      sources({ entitlement: entitlement("trialing", [moduleLine("erp_core", "u200")]) }),
    )(TENANT);
    expect(ctx.planTier).toBe("trial");
    const r = checkCompatibility(
      PackCompatibilitySchema.parse({ minPlatformVersion: "0.0.0", requiredPlanTier: "base" }),
      ctx,
    );
    expect(r.definite).toEqual(["plan tier 'trial' is below required 'base'"]);
  });

  it("is the tier the module catalog grants the ERP Core band, for an active or past-due company (ADR-0601)", async () => {
    for (const status of ["active", "past_due"] as const) {
      for (const [band, tier] of [
        ["u10", "base"],
        ["u25", "base"],
        ["u50", "professional"],
        ["u100", "professional"],
        ["u200", "enterprise"],
        ["quoted", "enterprise"],
      ] as const) {
        const ctx = await buildMarketplaceTenantContext(
          sources({
            entitlement: entitlement(status, [
              moduleLine("crm_pharma", "u200"),
              moduleLine("erp_core", band),
            ]),
          }),
        )(TENANT);
        expect(ctx.planTier).toBe(tier);
      }
    }
  });

  it("decides a requirement from a paid company's band, in both directions", async () => {
    const compat = PackCompatibilitySchema.parse({
      minPlatformVersion: "0.0.0",
      requiredPlanTier: "professional",
    });
    const small = await buildMarketplaceTenantContext(
      sources({ entitlement: entitlement("active", [moduleLine("erp_core", "u10")]) }),
    )(TENANT);
    expect(checkCompatibility(compat, small).definite).toEqual([
      "plan tier 'base' is below required 'professional'",
    ]);
    const large = await buildMarketplaceTenantContext(
      sources({ entitlement: entitlement("active", [moduleLine("erp_core", "u100")]) }),
    )(TENANT);
    expect(checkCompatibility(compat, large).compatible).toBe(true);
  });

  it("is unknown for a paid company with no ERP Core line, or lines not recorded", async () => {
    const crmOnly = await buildMarketplaceTenantContext(
      sources({ entitlement: entitlement("active", [moduleLine("crm_pharma", "u50")]) }),
    )(TENANT);
    expect(crmOnly.planTier).toBeNull();
    const noLines = await buildMarketplaceTenantContext(
      sources({ entitlement: entitlement("active") }),
    )(TENANT);
    expect(noLines.planTier).toBeNull();
  });

  it("is unknown for a subscription the company is not paying on, whatever its band", async () => {
    for (const status of ["paused", "canceled", "unpaid", "incomplete"] as const) {
      const ctx = await buildMarketplaceTenantContext(
        sources({ entitlement: entitlement(status, [moduleLine("erp_core", "u200")]) }),
      )(TENANT);
      expect(ctx.planTier).toBeNull();
    }
  });

  it("is unknown with no stored subscription or a failed read", async () => {
    const none: MarketplaceEntitlementSource = {
      resolve: async () => null,
      planTierForBand: () => "base",
    };
    expect(
      (await buildMarketplaceTenantContext(sources({ entitlement: none }))(TENANT)).planTier,
    ).toBeNull();
    const down: MarketplaceEntitlementSource = {
      resolve: async () => Promise.reject(new Error("down")),
      planTierForBand: () => "base",
    };
    expect(
      (await buildMarketplaceTenantContext(sources({ entitlement: down }))(TENANT)).planTier,
    ).toBeNull();
  });

  it("never answers non_profit, and every tier a band grants is a marketplace tier", () => {
    expect(
      Object.entries(ENTITLEMENT_STATUS_PLAN_TIER_SOURCE).filter(([, s]) => s !== null),
    ).toEqual([
      ["trialing", "trial"],
      ["active", "erp_core_band"],
      ["past_due", "erp_core_band"],
    ]);
    for (const tier of MARKETPLACE_PAID_PLAN_TIERS) expect(PLAN_TIERS).toContain(tier);
    expect(MARKETPLACE_PAID_PLAN_TIERS).not.toContain("non_profit");
    expect(MARKETPLACE_PAID_PLAN_TIERS).not.toContain("trial");
  });
});

describe("isDedicatedTenant — the operator's declaration, checked", () => {
  it("is unknown with no declaration and does not read the tenant list", async () => {
    expect((await buildMarketplaceTenantContext(sources())(TENANT)).isDedicatedTenant).toBeNull();
  });

  it("is false when declared shared", async () => {
    expect(
      (await buildMarketplaceTenantContext(sources({ tenancy: "shared" }))(TENANT))
        .isDedicatedTenant,
    ).toBe(false);
  });

  it("is true when declared dedicated and the installing company is the only live tenant", async () => {
    const ctx = await buildMarketplaceTenantContext(
      sources({ tenancy: "dedicated", liveTenantIds: async () => [TENANT.toUpperCase()] }),
    )(TENANT);
    expect(ctx.isDedicatedTenant).toBe(true);
  });

  it("is false when declared dedicated and another live tenant exists — the measurement wins", async () => {
    const ctx = await buildMarketplaceTenantContext(
      sources({ tenancy: "dedicated", liveTenantIds: async () => [TENANT, OTHER] }),
    )(TENANT);
    expect(ctx.isDedicatedTenant).toBe(false);
  });

  it("is unknown when the tenant list cannot be read", async () => {
    const ctx = await buildMarketplaceTenantContext(
      sources({
        tenancy: "dedicated",
        liveTenantIds: async () => Promise.reject(new Error("down")),
      }),
    )(TENANT);
    expect(ctx.isDedicatedTenant).toBeNull();
  });

  it("is one rule for an install and for the revisit of it", () => {
    expect(dedicatedTenantFact(null, [TENANT, OTHER], TENANT)).toBeNull();
    expect(dedicatedTenantFact("shared", [TENANT], TENANT)).toBe(false);
    expect(dedicatedTenantFact("dedicated", [TENANT], TENANT)).toBe(true);
    expect(dedicatedTenantFact("dedicated", [], TENANT)).toBe(true);
    expect(dedicatedTenantFact("dedicated", [TENANT, OTHER], TENANT)).toBe(false);
  });

  it("counts every status but deleted as a company still on the deployment", () => {
    expect(MARKETPLACE_LIVE_TENANT_STATUSES).not.toContain("deleted");
    expect(MARKETPLACE_LIVE_TENANT_STATUSES).toEqual(
      expect.arrayContaining(["active", "suspended", "archived", "pending_deletion"]),
    );
  });
});

describe("remedies", () => {
  it("has a remedy for every fact", () => {
    for (const fact of TENANT_FACTS)
      expect(MARKETPLACE_FACT_REMEDIES[fact].length).toBeGreaterThan(20);
  });
});

describe("formatMarketplaceTenantFacts", () => {
  it("says every fact is unknown on a deployment that declares nothing, and what refuses", () => {
    const out = formatMarketplaceTenantFacts(SUMMARY, []);
    const facts = out.split("\n")[0] ?? "";
    expect(facts).toContain("known: none");
    expect(facts).toContain(
      "platformVersion (no --marketplace-platform-version and no build version)",
    );
    expect(facts).toContain("planTier (no --module-billing)");
    expect(facts).toContain("isDedicatedTenant (no --marketplace-tenancy)");
    expect(facts).toContain("refused compatibility_fact_unknown");
    expect(out).toContain("deployment manifest declares compliance packs: none");
  });

  it("puts each fact in exactly one bucket", () => {
    const standings = marketplaceFactStandings({
      ...SUMMARY,
      buildVersion: "0.4.0",
      deploymentRegion: "us-east",
      residencyConfigured: false,
      moduleBilling: true,
      tenancy: "shared",
    });
    expect(standings.map((s) => s.fact)).toEqual([...TENANT_FACTS]);
    expect(Object.fromEntries(standings.map((s) => [s.fact, s.known]))).toEqual({
      platformVersion: "yes",
      region: "yes",
      planTier: "per_company",
      compliancePacks: "per_company",
      isDedicatedTenant: "yes",
    });
  });

  it("omits the refusal clause when nothing is unknown", () => {
    const out = formatMarketplaceTenantFacts(
      {
        ...SUMMARY,
        buildVersion: "0.4.0",
        deploymentRegion: "us-east",
        residencyConfigured: true,
        moduleBilling: true,
        tenancy: "dedicated",
      },
      ["hipaa", "pci", "uae-moh", "made-up"],
    );
    expect(out).toContain("unknown: none");
    expect(out).not.toContain("refused compatibility_fact_unknown");
    expect(out).toContain(
      "1 the marketplace vocabulary cannot name, so they satisfy no requirement: made-up",
    );
  });

  it("names the build's version as the platform version, and says when the flag overrides it (ADR-0601)", () => {
    const built = formatMarketplaceTenantFacts({ ...SUMMARY, buildVersion: "0.4.0" }, []);
    expect(built).toContain("platformVersion (0.4.0, this build's version)");
    const overridden = formatMarketplaceTenantFacts(
      { ...SUMMARY, buildVersion: "0.4.0", platformVersionOverride: "1.4.0" },
      [],
    );
    expect(overridden).toContain(
      "platformVersion (1.4.0 from --marketplace-platform-version, overriding this build's 0.4.0)",
    );
    const same = formatMarketplaceTenantFacts(
      { ...SUMMARY, buildVersion: "0.4.0", platformVersionOverride: "0.4.0" },
      [],
    );
    expect(same).toContain("platformVersion (0.4.0 from --marketplace-platform-version)");
  });
});
