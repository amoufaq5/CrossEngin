import { describe, expect, it } from "vitest";
import {
  COMPLIANCE_PACKS,
  PLAN_TIERS,
  PLAN_TIER_RANK,
  PackCompatibilitySchema,
  checkCompatibility,
  checkPackCompatibility,
  packMatchesPlatform,
  type PackCompatibility,
  type TenantContext,
} from "./compatibility.js";

describe("constants", () => {
  it("PLAN_TIERS has 5 entries", () => {
    expect(PLAN_TIERS).toContain("trial");
    expect(PLAN_TIERS).toContain("enterprise");
  });

  it("PLAN_TIER_RANK orders enterprise > professional > base > non_profit > trial", () => {
    expect(PLAN_TIER_RANK.enterprise).toBeGreaterThan(PLAN_TIER_RANK.professional);
    expect(PLAN_TIER_RANK.professional).toBeGreaterThan(PLAN_TIER_RANK.base);
    expect(PLAN_TIER_RANK.base).toBeGreaterThan(PLAN_TIER_RANK.non_profit);
    expect(PLAN_TIER_RANK.non_profit).toBeGreaterThan(PLAN_TIER_RANK.trial);
  });

  it("COMPLIANCE_PACKS names the original five and the five regimes the shipped industry packs declare", () => {
    expect([...COMPLIANCE_PACKS]).toEqual([
      "hipaa",
      "gdpr",
      "uae_moh",
      "soc2",
      "iso_27001",
      "pci",
      "haccp",
      "osha",
      "ferpa",
      "nist_800_53",
    ]);
  });

  it("a requirement on one of the new regimes is decided like any other", () => {
    const compat = PackCompatibilitySchema.parse({
      minPlatformVersion: "0.0.0",
      requiredCompliancePacks: ["pci"],
    });
    const known = { platformVersion: null, region: null, planTier: null, isDedicatedTenant: null };
    expect(checkCompatibility(compat, { ...known, compliancePacks: ["pci"] }).compatible).toBe(
      true,
    );
    expect(checkCompatibility(compat, { ...known, compliancePacks: ["hipaa"] }).definite).toEqual([
      "compliance pack 'pci' is required but not installed",
    ]);
  });
});

describe("PackCompatibilitySchema", () => {
  const base: PackCompatibility = {
    minPlatformVersion: "1.0.0",
    allowedRegions: ["eu-central"],
    blockedRegions: [],
    requiredCompliancePacks: ["hipaa"],
    requiresDedicatedTenant: false,
  };

  it("accepts a valid spec", () => {
    expect(() => PackCompatibilitySchema.parse(base)).not.toThrow();
  });

  it("rejects maxPlatformVersion <= minPlatformVersion", () => {
    expect(() =>
      PackCompatibilitySchema.parse({
        ...base,
        minPlatformVersion: "2.0.0",
        maxPlatformVersion: "1.0.0",
      }),
    ).toThrow(/strictly greater than minPlatformVersion/);
  });

  it("rejects region appearing in both allowed and blocked", () => {
    expect(() =>
      PackCompatibilitySchema.parse({
        ...base,
        blockedRegions: ["eu-central"],
      }),
    ).toThrow(/cannot appear in both/);
  });

  it("rejects duplicate compliance packs", () => {
    expect(() =>
      PackCompatibilitySchema.parse({
        ...base,
        requiredCompliancePacks: ["hipaa", "hipaa"],
      }),
    ).toThrow(/duplicate compliance pack/);
  });
});

describe("checkCompatibility", () => {
  const tenant: TenantContext = {
    platformVersion: "1.2.0",
    region: "eu-central",
    planTier: "professional",
    compliancePacks: ["hipaa", "gdpr"],
    isDedicatedTenant: false,
  };

  it("returns compatible when all checks pass", () => {
    const r = checkCompatibility(
      {
        minPlatformVersion: "1.0.0",
        allowedRegions: ["eu-central"],
        blockedRegions: [],
        requiredCompliancePacks: ["hipaa"],
        requiresDedicatedTenant: false,
      },
      tenant,
    );
    expect(r.compatible).toBe(true);
    expect(r.reasons).toEqual([]);
  });

  it("flags platform version too old", () => {
    const r = checkCompatibility(
      {
        minPlatformVersion: "2.0.0",
        allowedRegions: [],
        blockedRegions: [],
        requiredCompliancePacks: [],
        requiresDedicatedTenant: false,
      },
      tenant,
    );
    expect(r.compatible).toBe(false);
    expect(r.reasons[0]).toContain("below minPlatformVersion");
  });

  it("flags platform version too new", () => {
    const r = checkCompatibility(
      {
        minPlatformVersion: "1.0.0",
        maxPlatformVersion: "1.1.0",
        allowedRegions: [],
        blockedRegions: [],
        requiredCompliancePacks: [],
        requiresDedicatedTenant: false,
      },
      tenant,
    );
    expect(r.compatible).toBe(false);
    expect(r.reasons[0]).toContain("exceeds maxPlatformVersion");
  });

  it("flags blocked region", () => {
    const r = checkCompatibility(
      {
        minPlatformVersion: "1.0.0",
        allowedRegions: [],
        blockedRegions: ["eu-central"],
        requiredCompliancePacks: [],
        requiresDedicatedTenant: false,
      },
      tenant,
    );
    expect(r.compatible).toBe(false);
    expect(r.reasons[0]).toContain("blocked");
  });

  it("flags region not in allowed list", () => {
    const r = checkCompatibility(
      {
        minPlatformVersion: "1.0.0",
        allowedRegions: ["us-east"],
        blockedRegions: [],
        requiredCompliancePacks: [],
        requiresDedicatedTenant: false,
      },
      tenant,
    );
    expect(r.compatible).toBe(false);
    expect(r.reasons[0]).toContain("not in allowedRegions");
  });

  it("flags plan tier too low", () => {
    const r = checkCompatibility(
      {
        minPlatformVersion: "1.0.0",
        allowedRegions: [],
        blockedRegions: [],
        requiredPlanTier: "enterprise",
        requiredCompliancePacks: [],
        requiresDedicatedTenant: false,
      },
      tenant,
    );
    expect(r.compatible).toBe(false);
    expect(r.reasons[0]).toContain("below required 'enterprise'");
  });

  it("flags missing compliance pack", () => {
    const r = checkCompatibility(
      {
        minPlatformVersion: "1.0.0",
        allowedRegions: [],
        blockedRegions: [],
        requiredCompliancePacks: ["uae_moh"],
        requiresDedicatedTenant: false,
      },
      tenant,
    );
    expect(r.compatible).toBe(false);
    expect(r.reasons[0]).toContain("uae_moh");
  });

  it("flags requiresDedicatedTenant on shared tenant", () => {
    const r = checkCompatibility(
      {
        minPlatformVersion: "1.0.0",
        allowedRegions: [],
        blockedRegions: [],
        requiredCompliancePacks: [],
        requiresDedicatedTenant: true,
      },
      tenant,
    );
    expect(r.compatible).toBe(false);
    expect(r.reasons[0]).toContain("dedicated tenant");
  });

  it("collects multiple reasons", () => {
    const r = checkCompatibility(
      {
        minPlatformVersion: "2.0.0",
        allowedRegions: [],
        blockedRegions: ["eu-central"],
        requiredCompliancePacks: ["uae_moh"],
        requiresDedicatedTenant: false,
      },
      tenant,
    );
    expect(r.compatible).toBe(false);
    expect(r.reasons.length).toBeGreaterThanOrEqual(3);
  });
});

describe("checkCompatibility over unknown facts", () => {
  const unknown: TenantContext = {
    platformVersion: null,
    region: null,
    planTier: null,
    compliancePacks: null,
    isDedicatedTenant: null,
  };
  const unconstrained: PackCompatibility = PackCompatibilitySchema.parse({
    minPlatformVersion: "0.0.0",
  });

  it("admits a pack that constrains nothing the deployment does not know", () => {
    const r = checkCompatibility(unconstrained, unknown);
    expect(r).toEqual({ compatible: true, reasons: [], definite: [], undetermined: [] });
  });

  it("refuses a region-blocking pack when the tenant's region is unknown, rather than guessing one", () => {
    const r = checkCompatibility(
      PackCompatibilitySchema.parse({
        minPlatformVersion: "0.0.0",
        blockedRegions: ["eu-central"],
      }),
      unknown,
    );
    expect(r.compatible).toBe(false);
    expect(r.undetermined).toEqual(["region"]);
  });

  it("names every constrained unknown fact and only those", () => {
    const r = checkCompatibility(
      PackCompatibilitySchema.parse({
        minPlatformVersion: "1.0.0",
        requiredPlanTier: "professional",
        requiredCompliancePacks: ["hipaa"],
        requiresDedicatedTenant: true,
      }),
      unknown,
    );
    expect(r.undetermined).toEqual([
      "platformVersion",
      "planTier",
      "compliancePacks",
      "isDedicatedTenant",
    ]);
    expect(r.reasons).toHaveLength(4);
  });

  it("treats a trial plan requirement as unconstrained, since every tier meets it", () => {
    const r = checkCompatibility(
      PackCompatibilitySchema.parse({ minPlatformVersion: "0.0.0", requiredPlanTier: "trial" }),
      unknown,
    );
    expect(r.compatible).toBe(true);
  });

  it("treats a declared maxPlatformVersion as a constraint even from a 0.0.0 minimum", () => {
    const r = checkCompatibility(
      PackCompatibilitySchema.parse({ minPlatformVersion: "0.0.0", maxPlatformVersion: "9.0.0" }),
      unknown,
    );
    expect(r.undetermined).toEqual(["platformVersion"]);
  });

  it("still applies the known facts beside an unknown one", () => {
    const r = checkCompatibility(
      PackCompatibilitySchema.parse({
        minPlatformVersion: "0.0.0",
        blockedRegions: ["eu-central"],
      }),
      { ...unknown, region: "eu-central" },
    );
    expect(r.undetermined).toEqual([]);
    expect(r.reasons).toEqual(["region 'eu-central' is blocked"]);
  });
});

describe("packMatchesPlatform", () => {
  const minOnly = {
    id: "com.crossengin.x" as const,
    name: "x",
    description: "x",
    kind: "ai_tool" as const,
    author: {
      kind: "crossengin_official" as const,
      name: "x",
      verifiedAt: "2026-01-01T00:00:00Z",
    },
    license: "MIT" as const,
    keywords: [],
    requiredScopes: [],
    optionalScopes: [],
    dependencies: [],
    minPlatformVersion: "1.0.0",
    requiresNetworkAccess: false,
    requiresPhiAccess: false,
    handlesUserData: false,
  };

  it("returns true when platform >= min", () => {
    expect(packMatchesPlatform(minOnly, "1.5.0")).toBe(true);
  });

  it("returns false when platform < min", () => {
    expect(packMatchesPlatform(minOnly, "0.9.0")).toBe(false);
  });

  it("returns false when platform > max", () => {
    expect(packMatchesPlatform({ ...minOnly, maxPlatformVersion: "1.5.0" }, "2.0.0")).toBe(false);
  });
});

/**
 * Each fact's two arms against `checkCompatibility`: known (the pack's constraint is decided, either
 * way) and unknown (refused by name, never admitted). The deployment-side sources live in
 * operate-server; this is the contract they feed.
 */
describe("each tenant fact, known and unknown (ADR-0593)", () => {
  const known: TenantContext = {
    platformVersion: "1.4.0",
    region: "eu-central",
    planTier: "trial",
    compliancePacks: ["hipaa"],
    isDedicatedTenant: false,
  };
  const envelopes: Readonly<
    Record<
      string,
      { compat: PackCompatibility; admits: TenantContext; refuses: TenantContext; fact: string }
    >
  > = {
    platformVersion: {
      compat: PackCompatibilitySchema.parse({ minPlatformVersion: "1.2.0" }),
      admits: known,
      refuses: { ...known, platformVersion: "1.1.0" },
      fact: "platformVersion",
    },
    planTier: {
      compat: PackCompatibilitySchema.parse({
        minPlatformVersion: "0.0.0",
        requiredPlanTier: "base",
      }),
      admits: { ...known, planTier: "enterprise" },
      refuses: known,
      fact: "planTier",
    },
    compliancePacks: {
      compat: PackCompatibilitySchema.parse({
        minPlatformVersion: "0.0.0",
        requiredCompliancePacks: ["hipaa"],
      }),
      admits: known,
      refuses: { ...known, compliancePacks: [] },
      fact: "compliancePacks",
    },
    isDedicatedTenant: {
      compat: PackCompatibilitySchema.parse({
        minPlatformVersion: "0.0.0",
        requiresDedicatedTenant: true,
      }),
      admits: { ...known, isDedicatedTenant: true },
      refuses: known,
      fact: "isDedicatedTenant",
    },
  };
  for (const [name, e] of Object.entries(envelopes)) {
    it(`${name}: known and satisfying admits`, () => {
      expect(checkCompatibility(e.compat, e.admits)).toMatchObject({
        compatible: true,
        definite: [],
        undetermined: [],
      });
    });
    it(`${name}: known and failing refuses definitely`, () => {
      const r = checkCompatibility(e.compat, e.refuses);
      expect(r.compatible).toBe(false);
      expect(r.definite).toHaveLength(1);
      expect(r.undetermined).toEqual([]);
    });
    it(`${name}: unknown refuses by name and never definitely`, () => {
      const r = checkCompatibility(e.compat, { ...known, [e.fact]: null });
      expect(r.compatible).toBe(false);
      expect(r.definite).toEqual([]);
      expect(r.undetermined).toEqual([e.fact]);
    });
  }

  it("a known trial tier is refused for any tier above it, so a trialing company is decided", () => {
    for (const tier of ["non_profit", "base", "professional", "enterprise"] as const) {
      const r = checkCompatibility(
        PackCompatibilitySchema.parse({ minPlatformVersion: "0.0.0", requiredPlanTier: tier }),
        known,
      );
      expect(r.definite).toEqual([`plan tier 'trial' is below required '${tier}'`]);
    }
  });

  it("puts definite reasons before the unknown facts' reasons", () => {
    const r = checkCompatibility(
      PackCompatibilitySchema.parse({
        minPlatformVersion: "0.0.0",
        blockedRegions: ["eu-central"],
        requiresDedicatedTenant: true,
      }),
      { ...known, isDedicatedTenant: null },
    );
    expect(r.definite).toEqual(["region 'eu-central' is blocked"]);
    expect(r.undetermined).toEqual(["isDedicatedTenant"]);
    expect(r.reasons[0]).toBe("region 'eu-central' is blocked");
  });
});

describe("checkPackCompatibility (the envelope and the signed manifest's range)", () => {
  const manifest = {
    id: "com.crossengin.x" as const,
    name: "x",
    description: "x",
    kind: "ai_tool" as const,
    author: { kind: "crossengin_official" as const, name: "x", verifiedAt: "2026-01-01T00:00:00Z" },
    license: "MIT" as const,
    keywords: [],
    requiredScopes: [],
    optionalScopes: [],
    dependencies: [],
    minPlatformVersion: "2.0.0",
    requiresNetworkAccess: false,
    requiresPhiAccess: false,
    handlesUserData: false,
  };
  const envelope = PackCompatibilitySchema.parse({ minPlatformVersion: "1.0.0" });
  const context: TenantContext = {
    platformVersion: "1.4.0",
    region: null,
    planTier: null,
    compliancePacks: null,
    isDedicatedTenant: null,
  };

  it("refuses when the manifest's range excludes the platform though the envelope admits it", () => {
    expect(checkCompatibility(envelope, context).compatible).toBe(true);
    const r = checkPackCompatibility(manifest, envelope, context);
    expect(r.definite).toEqual([
      "platform version 1.4.0 is outside the pack manifest's declared range (2.0.0 or later)",
    ]);
  });

  it("names the max as well when the manifest declares one", () => {
    const r = checkPackCompatibility(
      { ...manifest, minPlatformVersion: "1.0.0", maxPlatformVersion: "1.2.0" },
      envelope,
      context,
    );
    expect(r.definite).toEqual([
      "platform version 1.4.0 is outside the pack manifest's declared range (1.0.0 to 1.2.0)",
    ]);
  });

  it("admits when both admit", () => {
    expect(
      checkPackCompatibility({ ...manifest, minPlatformVersion: "1.0.0" }, envelope, context)
        .compatible,
    ).toBe(true);
  });

  it("an unknown platform version is undetermined when only the manifest constrains it, once", () => {
    const loose = PackCompatibilitySchema.parse({ minPlatformVersion: "0.0.0" });
    const r = checkPackCompatibility(manifest, loose, { ...context, platformVersion: null });
    expect(r.undetermined).toEqual(["platformVersion"]);
    expect(r.definite).toEqual([]);
    const both = checkPackCompatibility(manifest, envelope, { ...context, platformVersion: null });
    expect(both.undetermined).toEqual(["platformVersion"]);
    expect(both.reasons).toHaveLength(1);
  });

  it("keeps undetermined facts in TENANT_FACTS order when the manifest adds platformVersion", () => {
    const r = checkPackCompatibility(
      manifest,
      PackCompatibilitySchema.parse({
        minPlatformVersion: "0.0.0",
        blockedRegions: ["eu-central"],
      }),
      { ...context, platformVersion: null },
    );
    expect(r.undetermined).toEqual(["platformVersion", "region"]);
  });

  it("a manifest with a 0.0.0 floor and no max does not constrain", () => {
    const r = checkPackCompatibility(
      { ...manifest, minPlatformVersion: "0.0.0" },
      PackCompatibilitySchema.parse({ minPlatformVersion: "0.0.0" }),
      { ...context, platformVersion: null },
    );
    expect(r.compatible).toBe(true);
  });
});
