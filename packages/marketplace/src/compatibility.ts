import { z } from "zod";
import { RegionSchema, type Region } from "@crossengin/residency";
import { compareSemver, type PackManifest } from "./packs.js";

const SEMVER_REGEX =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export const PLAN_TIERS = ["trial", "base", "professional", "enterprise", "non_profit"] as const;
export type PlanTier = (typeof PLAN_TIERS)[number];
export const PlanTierSchema = z.enum(PLAN_TIERS);

/**
 * The compliance regimes a pack may require. A requirement is satisfied by the installing company's
 * served manifest **declaring** the regime in `meta.compliancePacks` (ADR-0593, ADR-0601): a
 * declaration is what the deployment states about the company, and nothing applies a compliance
 * pack's contributions in the serving path, so it is not evidence that the regime's controls are
 * installed. The last five are the regimes the shipped industry packs declare (retail `pci`, grocery
 * `haccp`, construction `osha`, education `ferpa`, government `nist-800-53`), spelled in this
 * vocabulary's snake case; a manifest's own spelling is translated by the deployment.
 */
export const COMPLIANCE_PACKS = [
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
] as const;
export type CompliancePackId = (typeof COMPLIANCE_PACKS)[number];

export const PackCompatibilitySchema = z
  .object({
    minPlatformVersion: z.string().regex(SEMVER_REGEX),
    maxPlatformVersion: z.string().regex(SEMVER_REGEX).optional(),
    allowedRegions: z.array(RegionSchema).default([]),
    blockedRegions: z.array(RegionSchema).default([]),
    requiredPlanTier: PlanTierSchema.optional(),
    requiredCompliancePacks: z.array(z.enum(COMPLIANCE_PACKS)).default([]),
    requiresDedicatedTenant: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    if (
      v.maxPlatformVersion !== undefined &&
      compareSemver(v.maxPlatformVersion, v.minPlatformVersion) <= 0
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["maxPlatformVersion"],
        message: "maxPlatformVersion must be strictly greater than minPlatformVersion",
      });
    }
    const allowed = new Set(v.allowedRegions);
    for (const r of v.blockedRegions) {
      if (allowed.has(r)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["blockedRegions"],
          message: `region '${r}' cannot appear in both allowedRegions and blockedRegions`,
        });
      }
    }
    const allowedDup = new Set<Region>();
    v.allowedRegions.forEach((r, i) => {
      if (allowedDup.has(r)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["allowedRegions", i],
          message: `duplicate region '${r}'`,
        });
      }
      allowedDup.add(r);
    });
    const blockedDup = new Set<Region>();
    v.blockedRegions.forEach((r, i) => {
      if (blockedDup.has(r)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["blockedRegions", i],
          message: `duplicate region '${r}'`,
        });
      }
      blockedDup.add(r);
    });
    const compDup = new Set<CompliancePackId>();
    v.requiredCompliancePacks.forEach((c, i) => {
      if (compDup.has(c)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["requiredCompliancePacks", i],
          message: `duplicate compliance pack '${c}'`,
        });
      }
      compDup.add(c);
    });
  });
export type PackCompatibility = z.infer<typeof PackCompatibilitySchema>;

/**
 * What a deployment knows about the installing tenant. Every fact is nullable and `null` means *this
 * deployment does not know*, which is a different statement from any value: a fabricated default is
 * the defect this shape exists to make unrepresentable, because a guessed `region` or `planTier`
 * admits an install the real value would refuse.
 */
export interface TenantContext {
  readonly platformVersion: string | null;
  readonly region: Region | null;
  readonly planTier: PlanTier | null;
  readonly compliancePacks: readonly CompliancePackId[] | null;
  readonly isDedicatedTenant: boolean | null;
}

export const TENANT_FACTS = [
  "platformVersion",
  "region",
  "planTier",
  "compliancePacks",
  "isDedicatedTenant",
] as const;
export type TenantFact = (typeof TENANT_FACTS)[number];

export const PLAN_TIER_RANK: Readonly<Record<PlanTier, number>> = Object.freeze({
  trial: 0,
  non_profit: 1,
  base: 2,
  professional: 3,
  enterprise: 4,
});

export interface CompatibilityResult {
  readonly compatible: boolean;
  /** Every reason the pack does not install: `definite` first, then one per `undetermined` fact. */
  readonly reasons: readonly string[];
  /**
   * The reasons decided from a fact this deployment knows. A definite refusal outranks an unknown
   * fact: supplying the missing fact cannot make the pack install, so naming it as the remedy would
   * send an operator to a change that does not help.
   */
  readonly definite: readonly string[];
  /** Facts the pack constrains and the deployment could not supply; each is also a reason. */
  readonly undetermined: readonly TenantFact[];
}

/**
 * Whether a pack's envelope constrains each fact at all. An unknown fact refuses only where it is
 * constrained, so a pack that names no region installs on a deployment with no region, and one that
 * blocks a region does not install on a deployment that cannot say which region it is.
 */
function constrainedFacts(compat: PackCompatibility): ReadonlySet<TenantFact> {
  const out = new Set<TenantFact>();
  if (
    compareSemver(compat.minPlatformVersion, "0.0.0") > 0 ||
    compat.maxPlatformVersion !== undefined
  ) {
    out.add("platformVersion");
  }
  if (compat.allowedRegions.length > 0 || compat.blockedRegions.length > 0) out.add("region");
  if (compat.requiredPlanTier !== undefined && PLAN_TIER_RANK[compat.requiredPlanTier] > 0)
    out.add("planTier");
  if (compat.requiredCompliancePacks.length > 0) out.add("compliancePacks");
  if (compat.requiresDedicatedTenant) out.add("isDedicatedTenant");
  return out;
}

export function checkCompatibility(
  compat: PackCompatibility,
  context: TenantContext,
): CompatibilityResult {
  const reasons: string[] = [];
  const undetermined: TenantFact[] = [];
  const constrained = constrainedFacts(compat);
  for (const fact of TENANT_FACTS) {
    if (context[fact] === null && constrained.has(fact)) undetermined.push(fact);
  }
  const { platformVersion, region, planTier, compliancePacks, isDedicatedTenant } = context;
  if (platformVersion !== null) {
    if (compareSemver(platformVersion, compat.minPlatformVersion) < 0) {
      reasons.push(
        `platform version ${platformVersion} is below minPlatformVersion ${compat.minPlatformVersion}`,
      );
    }
    if (
      compat.maxPlatformVersion !== undefined &&
      compareSemver(platformVersion, compat.maxPlatformVersion) > 0
    ) {
      reasons.push(
        `platform version ${platformVersion} exceeds maxPlatformVersion ${compat.maxPlatformVersion}`,
      );
    }
  }
  if (region !== null) {
    if (compat.blockedRegions.includes(region)) {
      reasons.push(`region '${region}' is blocked`);
    }
    if (compat.allowedRegions.length > 0 && !compat.allowedRegions.includes(region)) {
      reasons.push(`region '${region}' is not in allowedRegions`);
    }
  }
  if (compat.requiredPlanTier !== undefined && planTier !== null) {
    const required = PLAN_TIER_RANK[compat.requiredPlanTier];
    const have = PLAN_TIER_RANK[planTier];
    if (have < required) {
      reasons.push(`plan tier '${planTier}' is below required '${compat.requiredPlanTier}'`);
    }
  }
  if (compliancePacks !== null) {
    const installedCompliance = new Set(compliancePacks);
    for (const c of compat.requiredCompliancePacks) {
      if (!installedCompliance.has(c)) {
        reasons.push(`compliance pack '${c}' is required but not installed`);
      }
    }
  }
  if (compat.requiresDedicatedTenant && isDedicatedTenant === false) {
    reasons.push("pack requires a dedicated tenant (single-tenant deployment)");
  }
  return compatibilityResult(reasons, undetermined);
}

function compatibilityResult(
  definite: readonly string[],
  undetermined: readonly TenantFact[],
): CompatibilityResult {
  const reasons = [
    ...definite,
    ...undetermined.map(
      (fact) => `the pack constrains ${fact}, which this deployment does not know for the tenant`,
    ),
  ];
  return { compatible: reasons.length === 0, reasons, definite, undetermined };
}

/**
 * The whole install-time compatibility question: the catalog entry's envelope **and** the platform
 * range the pack's own signed manifest declares. The two are separate declarations of overlapping
 * facts — the envelope is the catalog's, the manifest's range is the publisher's and is inside the
 * signed release — so a pack whose manifest says it needs platform 2.0 is not admitted on 1.4 because
 * the catalog entry happened to say 1.0. An unknown platform version refuses when **either** constrains it.
 */
export function checkPackCompatibility(
  manifest: PackManifest,
  compat: PackCompatibility,
  context: TenantContext,
): CompatibilityResult {
  const envelope = checkCompatibility(compat, context);
  const definite = [...envelope.definite];
  const undetermined = [...envelope.undetermined];
  const manifestConstrains =
    compareSemver(manifest.minPlatformVersion, "0.0.0") > 0 ||
    manifest.maxPlatformVersion !== undefined;
  if (manifestConstrains) {
    if (context.platformVersion === null) {
      if (!undetermined.includes("platformVersion")) {
        // Kept in TENANT_FACTS order, so the list reads the same whichever declaration constrained it.
        undetermined.push("platformVersion");
        undetermined.sort((a, b) => TENANT_FACTS.indexOf(a) - TENANT_FACTS.indexOf(b));
      }
    } else if (!packMatchesPlatform(manifest, context.platformVersion)) {
      const range =
        manifest.maxPlatformVersion !== undefined
          ? `${manifest.minPlatformVersion} to ${manifest.maxPlatformVersion}`
          : `${manifest.minPlatformVersion} or later`;
      definite.push(
        `platform version ${context.platformVersion} is outside the pack manifest's declared range (${range})`,
      );
    }
  }
  return compatibilityResult(definite, undetermined);
}

export function packMatchesPlatform(manifest: PackManifest, platformVersion: string): boolean {
  if (compareSemver(platformVersion, manifest.minPlatformVersion) < 0) return false;
  if (
    manifest.maxPlatformVersion !== undefined &&
    compareSemver(platformVersion, manifest.maxPlatformVersion) > 0
  ) {
    return false;
  }
  return true;
}
