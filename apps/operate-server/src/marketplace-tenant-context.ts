import { COMPLIANCE_PACKS, TENANT_FACTS, type CompliancePackId, type PlanTier, type TenantContext, type TenantFact } from "@crossengin/marketplace";
import type { EntitlementStatus } from "@crossengin/operate-runtime";
import type { Region } from "@crossengin/residency";
import type { TenantResidencyDirectory } from "@crossengin/residency-runtime";

import { TENANT_STATUSES } from "./platform-tenants.js";

/**
 * The statuses of a tenant that still occupies this deployment: everything but `deleted`, whose data
 * the Article 17 erasure has destroyed. An archived or pending-deletion company is still another
 * company on the deployment, so it still disproves a `dedicated` declaration.
 */
export const MARKETPLACE_LIVE_TENANT_STATUSES: readonly string[] = TENANT_STATUSES.filter((s) => s !== "deleted");

/**
 * Where each fact a pack's compatibility envelope can constrain comes from, for one deployment
 * (ADR-0452, ADR-0593). The rule for every fact is the same: **never invent one.** A fact this
 * deployment knows is read from its source, per company and per install; a fact it does not know is
 * `null`, which refuses a pack that constrains it by name (`compatibility_fact_unknown`) and admits
 * one that does not.
 */
export interface MarketplaceTenantFactSources {
  /**
   * `--marketplace-platform-version`. The binary has no version of its own to fall back to: the
   * package version and the `--version` string are both the placeholder `0.0.0`, and comparing a
   * pack's range against a placeholder would refuse or admit on a number nobody chose.
   */
  readonly platformVersion: string | null;
  /** `--region`: where a tenant's data lives when no residency profile says otherwise. */
  readonly deploymentRegion: Region | null;
  /** A tenant's residency profile, whose primary region outranks the deployment's. */
  readonly residency: () => TenantResidencyDirectory | undefined;
  /**
   * The company's served manifest — its design over its pack or the deployment's manifest, else its
   * pack, else the deployment's manifest (`tenant-serving.ts`). `null` when it cannot be resolved.
   */
  readonly servedManifest: (tenantId: string) => Promise<ServedComplianceDeclaration | null>;
  /**
   * The company's stored module-billing subscription (ADR-0524), or `null` as the whole source when
   * `--module-billing` is off — then the plan tier is unknown for every company.
   */
  readonly entitlement: ((tenantId: string) => Promise<{ readonly status: EntitlementStatus } | null>) | null;
  /** `--marketplace-tenancy`: the operator's declaration, or `null` when they made none. */
  readonly tenancy: MarketplaceTenancy | null;
  /**
   * The ids of every tenant on this deployment that is not `deleted`. Read only when the operator
   * declared `dedicated`, to check the declaration against the tenants the deployment actually holds.
   */
  readonly liveTenantIds: () => Promise<readonly string[]>;
}

/** The part of a served manifest this module reads. */
export interface ServedComplianceDeclaration {
  readonly meta: { readonly compliancePacks?: readonly string[] | undefined };
}

export const MARKETPLACE_TENANCIES = ["dedicated", "shared"] as const;
export type MarketplaceTenancy = (typeof MARKETPLACE_TENANCIES)[number];

/**
 * The spellings a manifest's `meta.compliancePacks` may use for each marketplace compliance id. A
 * total map, so a sixth marketplace id is a compile error until it says what a manifest calls it.
 * The two vocabularies were written apart — the compliance definitions spell `uae-moh` where the
 * marketplace spells `uae_moh` — and a manifest id with no entry here (`pci`, `haccp`, `osha`, …)
 * can satisfy no marketplace requirement, because no marketplace id means it.
 */
export const MARKETPLACE_COMPLIANCE_MANIFEST_IDS: Readonly<Record<CompliancePackId, readonly string[]>> = Object.freeze({
  hipaa: ["hipaa"],
  gdpr: ["gdpr"],
  uae_moh: ["uae_moh", "uae-moh"],
  soc2: ["soc2"],
  iso_27001: ["iso_27001", "iso-27001"],
});

/** The marketplace compliance ids a served manifest declares, in the marketplace's order. */
export function marketplaceCompliancePacksOf(declaration: ServedComplianceDeclaration): readonly CompliancePackId[] {
  const declared = new Set(declaration.meta.compliancePacks ?? []);
  return COMPLIANCE_PACKS.filter((id) => MARKETPLACE_COMPLIANCE_MANIFEST_IDS[id].some((spelling) => declared.has(spelling)));
}

/**
 * The marketplace plan tier a module-billing subscription status implies, or `null` when it implies
 * none. A total map over the statuses, so a new one is a compile error until it is decided.
 *
 * Only `trialing` has an answer. The module catalog prices a company by **module and user band**
 * (`u10` … `u200`, `quoted`) and the marketplace's `base` / `professional` / `enterprise` are feature
 * tiers; a band is a head count, so no band says which feature tier a company bought, and mapping
 * one would be a guess. `non_profit` is not a status either but a coupon, and `PLAN_TIER_RANK` ranks it
 * below `base`, so reading the coupon as the tier would refuse a non-profit company paying for 200
 * users a pack a 10-user `base` company installs. A trialing company is a trial whatever it later
 * buys, and `trial` is the bottom rank, which is what makes it useful: every requirement above it is
 * then decided rather than unknown.
 */
export const ENTITLEMENT_STATUS_PLAN_TIER: Readonly<Record<EntitlementStatus, PlanTier | null>> = Object.freeze({
  trialing: "trial",
  active: null,
  past_due: null,
  paused: null,
  canceled: null,
  unpaid: null,
  incomplete: null,
});

/**
 * What an operator does about each fact being unknown, sent beside a `compatibility_fact_unknown`
 * refusal and printed at boot. A total map over the facts.
 */
export const MARKETPLACE_FACT_REMEDIES: Readonly<Record<TenantFact, string>> = Object.freeze({
  platformVersion:
    "declare the platform version with --marketplace-platform-version <semver>; this binary carries no version of its own (its package version 0.0.0 is a placeholder)",
  region: "pass --region, or give the company a residency profile that names its primary region",
  planTier:
    "the plan tier is known only for a company whose module-billing subscription is trialing (--module-billing); a paid user band does not say which plan tier was bought",
  compliancePacks:
    "the company's served manifest could not be read; once it can, its meta.compliancePacks decides",
  isDedicatedTenant:
    "declare --marketplace-tenancy dedicated or shared; a dedicated declaration is checked against the tenants this deployment holds",
});

export function buildMarketplaceTenantContext(
  sources: MarketplaceTenantFactSources,
): (tenantId: string) => Promise<TenantContext> {
  return async (tenantId) => {
    const [region, compliancePacks, planTier, isDedicatedTenant] = await Promise.all([
      regionFor(sources, tenantId),
      compliancePacksFor(sources, tenantId),
      planTierFor(sources, tenantId),
      dedicatedFor(sources, tenantId),
    ]);
    return { platformVersion: sources.platformVersion, region, planTier, compliancePacks, isDedicatedTenant };
  };
}

// Each reader below answers `null` on a failed read rather than throwing: an unknown fact can only
// refuse a pack that constrains it, and an install that fails with a 500 for a fact the pack may not
// even constrain would refuse more than the honest answer does.

async function regionFor(sources: MarketplaceTenantFactSources, tenantId: string): Promise<Region | null> {
  const directory = sources.residency();
  if (directory !== undefined) {
    // A lookup that fails reads as *not known*, which can only refuse a region-constrained pack; it
    // must not fall through to the deployment's region, which is the guess this module exists to stop.
    try {
      const profile = await directory.resolve(tenantId);
      if (profile !== null) return profile.primaryRegion;
    } catch {
      return null;
    }
  }
  return sources.deploymentRegion;
}

async function compliancePacksFor(
  sources: MarketplaceTenantFactSources,
  tenantId: string,
): Promise<readonly CompliancePackId[] | null> {
  try {
    const served = await sources.servedManifest(tenantId);
    return served === null ? null : marketplaceCompliancePacksOf(served);
  } catch {
    return null;
  }
}

async function planTierFor(sources: MarketplaceTenantFactSources, tenantId: string): Promise<PlanTier | null> {
  if (sources.entitlement === null) return null;
  try {
    const entitlement = await sources.entitlement(tenantId);
    return entitlement === null ? null : ENTITLEMENT_STATUS_PLAN_TIER[entitlement.status];
  } catch {
    return null;
  }
}

async function dedicatedFor(sources: MarketplaceTenantFactSources, tenantId: string): Promise<boolean | null> {
  if (sources.tenancy === null) return null;
  if (sources.tenancy === "shared") return false;
  // A dedicated declaration is a claim the deployment can partly check: another live tenant on it
  // proves the claim false, so the measurement wins. No other tenant does not prove it true — only the
  // operator knows the deployment will stay single-company — which is why the declaration is needed.
  try {
    const self = tenantId.toLowerCase();
    const others = (await sources.liveTenantIds()).filter((id) => id.toLowerCase() !== self);
    return others.length === 0;
  } catch {
    return null;
  }
}

/** The summary the boot line is built from: the declarations, not any one company's answers. */
export interface MarketplaceTenantFactSummary {
  readonly platformVersion: string | null;
  readonly deploymentRegion: Region | null;
  readonly residencyConfigured: boolean;
  readonly moduleBilling: boolean;
  readonly tenancy: MarketplaceTenancy | null;
}

type FactStanding = { readonly fact: TenantFact; readonly known: "yes" | "per_company" | "no"; readonly detail: string };

/** How each fact stands on this deployment, in `TENANT_FACTS` order. */
export function marketplaceFactStandings(summary: MarketplaceTenantFactSummary): readonly FactStanding[] {
  const standing: Record<TenantFact, FactStanding> = {
    platformVersion:
      summary.platformVersion !== null
        ? { fact: "platformVersion", known: "yes", detail: summary.platformVersion }
        : { fact: "platformVersion", known: "no", detail: "no --marketplace-platform-version" },
    region: summary.residencyConfigured
      ? {
          fact: "region",
          known: "per_company",
          detail: `the company's residency primary region, else ${summary.deploymentRegion ?? "unknown"}`,
        }
      : summary.deploymentRegion !== null
        ? { fact: "region", known: "yes", detail: summary.deploymentRegion }
        : { fact: "region", known: "no", detail: "no --region and no residency profiles" },
    planTier: summary.moduleBilling
      ? { fact: "planTier", known: "per_company", detail: "trial for a trialing subscription, otherwise unknown" }
      : { fact: "planTier", known: "no", detail: "no --module-billing" },
    compliancePacks: {
      fact: "compliancePacks",
      known: "per_company",
      detail: "the company's served manifest's meta.compliancePacks (a declaration; nothing applies a compliance pack's contributions)",
    },
    isDedicatedTenant:
      summary.tenancy === null
        ? { fact: "isDedicatedTenant", known: "no", detail: "no --marketplace-tenancy" }
        : summary.tenancy === "shared"
          ? { fact: "isDedicatedTenant", known: "yes", detail: "shared (declared)" }
          : {
              fact: "isDedicatedTenant",
              known: "per_company",
              detail: "dedicated (declared), false while another live tenant exists",
            },
  };
  return TENANT_FACTS.map((f) => standing[f]);
}

/**
 * The `[marketplace]` boot lines: one naming which facts are known, known per company, and unknown
 * (with what would make each known), and one comparing the deployment manifest's declared compliance
 * ids with the marketplace's vocabulary — a declared id the vocabulary cannot name satisfies no
 * `requiredCompliancePacks`, which is worth seeing before the first refusal.
 */
export function formatMarketplaceTenantFacts(
  summary: MarketplaceTenantFactSummary,
  declaredCompliancePacks: readonly string[],
): string {
  const standings = marketplaceFactStandings(summary);
  const part = (known: FactStanding["known"]): string => {
    const members = standings.filter((s) => s.known === known);
    return members.length === 0 ? "none" : members.map((s) => `${s.fact} (${s.detail})`).join(", ");
  };
  const unknown = standings.filter((s) => s.known === "no");
  const spellings = new Set(Object.values(MARKETPLACE_COMPLIANCE_MANIFEST_IDS).flat());
  const outside = declaredCompliancePacks.filter((id) => !spellings.has(id));
  return [
    `[marketplace] tenant facts for pack compatibility — known: ${part("yes")}; known per company: ${part("per_company")}; unknown: ${part("no")}` +
      (unknown.length > 0 ? `. A pack constraining an unknown fact is refused compatibility_fact_unknown` : ""),
    `[marketplace]   deployment manifest declares compliance packs: ${declaredCompliancePacks.length === 0 ? "none" : declaredCompliancePacks.join(", ")}` +
      (outside.length > 0
        ? ` (${outside.length.toString()} the marketplace vocabulary cannot name, so they satisfy no requirement: ${outside.join(", ")})`
        : ""),
  ].join("\n");
}
