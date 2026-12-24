import { COMPLIANCE_PACKS, PLAN_TIERS, PackCompatibilitySchema, TENANT_FACTS, checkCompatibility } from "@crossengin/marketplace";
import type { TenantResidencyDirectory } from "@crossengin/residency-runtime";
import { describe, expect, it } from "vitest";

import {
  ENTITLEMENT_STATUS_PLAN_TIER,
  MARKETPLACE_COMPLIANCE_MANIFEST_IDS,
  MARKETPLACE_FACT_REMEDIES,
  MARKETPLACE_LIVE_TENANT_STATUSES,
  buildMarketplaceTenantContext,
  formatMarketplaceTenantFacts,
  marketplaceCompliancePacksOf,
  marketplaceFactStandings,
  type MarketplaceTenantFactSources,
} from "./marketplace-tenant-context.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

function directory(resolve: TenantResidencyDirectory["resolve"]): TenantResidencyDirectory {
  return { resolve } as TenantResidencyDirectory;
}

/** Every source answering "not known", so each test turns on exactly the source it is about. */
function sources(overrides: Partial<MarketplaceTenantFactSources> = {}): MarketplaceTenantFactSources {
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
            return { primaryRegion: "eu-central" } as Awaited<ReturnType<TenantResidencyDirectory["resolve"]>>;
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
      sources({ deploymentRegion: "us-east", residency: () => directory(async () => Promise.reject(new Error("down"))) }),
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
          return { meta: { compliancePacks: ["uae-moh", "pci", "hipaa"] } };
        },
      }),
    )(TENANT);
    expect(asked).toEqual([TENANT]);
    expect(ctx.compliancePacks).toEqual(["hipaa", "uae_moh"]);
  });

  it("a manifest declaring none is known and empty, not unknown", async () => {
    const ctx = await buildMarketplaceTenantContext(sources({ servedManifest: async () => ({ meta: {} }) }))(TENANT);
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
    for (const id of COMPLIANCE_PACKS) expect(MARKETPLACE_COMPLIANCE_MANIFEST_IDS[id]).toContain(id);
    expect(marketplaceCompliancePacksOf({ meta: { compliancePacks: ["uae_moh", "iso-27001"] } })).toEqual([
      "uae_moh",
      "iso_27001",
    ]);
  });
});

describe("planTier — the module-billing subscription", () => {
  it("is unknown for every company without module billing", async () => {
    expect((await buildMarketplaceTenantContext(sources())(TENANT)).planTier).toBeNull();
  });

  it("is trial for a trialing subscription, and decides any requirement above trial", async () => {
    const ctx = await buildMarketplaceTenantContext(sources({ entitlement: async () => ({ status: "trialing" }) }))(TENANT);
    expect(ctx.planTier).toBe("trial");
    const r = checkCompatibility(
      PackCompatibilitySchema.parse({ minPlatformVersion: "0.0.0", requiredPlanTier: "base" }),
      ctx,
    );
    expect(r.definite).toEqual(["plan tier 'trial' is below required 'base'"]);
  });

  it("is unknown for a paid subscription, because no user band names a plan tier", async () => {
    for (const status of ["active", "past_due", "paused", "canceled", "unpaid", "incomplete"] as const) {
      const ctx = await buildMarketplaceTenantContext(sources({ entitlement: async () => ({ status }) }))(TENANT);
      expect(ctx.planTier).toBeNull();
    }
  });

  it("is unknown with no stored subscription or a failed read", async () => {
    expect((await buildMarketplaceTenantContext(sources({ entitlement: async () => null }))(TENANT)).planTier).toBeNull();
    const failed = await buildMarketplaceTenantContext(
      sources({ entitlement: async () => Promise.reject(new Error("down")) }),
    )(TENANT);
    expect(failed.planTier).toBeNull();
  });

  it("maps only trialing, and only to the bottom tier", () => {
    const mapped = Object.entries(ENTITLEMENT_STATUS_PLAN_TIER).filter(([, tier]) => tier !== null);
    expect(mapped).toEqual([["trialing", "trial"]]);
    expect(PLAN_TIERS).toContain("trial");
  });
});

describe("isDedicatedTenant — the operator's declaration, checked", () => {
  it("is unknown with no declaration and does not read the tenant list", async () => {
    expect((await buildMarketplaceTenantContext(sources())(TENANT)).isDedicatedTenant).toBeNull();
  });

  it("is false when declared shared", async () => {
    expect((await buildMarketplaceTenantContext(sources({ tenancy: "shared" }))(TENANT)).isDedicatedTenant).toBe(false);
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
      sources({ tenancy: "dedicated", liveTenantIds: async () => Promise.reject(new Error("down")) }),
    )(TENANT);
    expect(ctx.isDedicatedTenant).toBeNull();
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
    for (const fact of TENANT_FACTS) expect(MARKETPLACE_FACT_REMEDIES[fact].length).toBeGreaterThan(20);
  });
});

describe("formatMarketplaceTenantFacts", () => {
  it("says every fact is unknown on a deployment that declares nothing, and what refuses", () => {
    const out = formatMarketplaceTenantFacts(
      { platformVersion: null, deploymentRegion: null, residencyConfigured: false, moduleBilling: false, tenancy: null },
      [],
    );
    const facts = out.split("\n")[0] ?? "";
    expect(facts).toContain("known: none");
    expect(facts).toContain("platformVersion (no --marketplace-platform-version)");
    expect(facts).toContain("planTier (no --module-billing)");
    expect(facts).toContain("isDedicatedTenant (no --marketplace-tenancy)");
    expect(facts).toContain("refused compatibility_fact_unknown");
    expect(out).toContain("deployment manifest declares compliance packs: none");
  });

  it("puts each fact in exactly one bucket", () => {
    const standings = marketplaceFactStandings({
      platformVersion: "1.4.0",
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
      { platformVersion: "1.4.0", deploymentRegion: "us-east", residencyConfigured: true, moduleBilling: true, tenancy: "dedicated" },
      ["hipaa", "pci", "uae-moh"],
    );
    expect(out).toContain("unknown: none");
    expect(out).not.toContain("refused compatibility_fact_unknown");
    expect(out).toContain("1 the marketplace vocabulary cannot name, so they satisfy no requirement: pci");
  });
});
