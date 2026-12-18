import type { JobDeclaration } from "@crossengin/jobs";
import { ManifestSchema, resolveManifest, type Manifest } from "@crossengin/kernel/manifest";

import type { DesignParentPack } from "./ai-design.js";
import {
  tenantServingFor,
  type IndustryPackAssignment,
  type IndustryPackCatalog,
  type TenantServing,
} from "./industry-packs.js";
import type { TenantServingSource } from "./tenant-gateway-cache.js";
import type { TenantManifestLineage } from "./tenant-manifest-lineage.js";

/**
 * The one answer to *what is this company served* (ADR-0523), read by every surface that used to
 * read the deployment's manifest for a per-company question: the gateway cache, the role directory
 * behind the membership fence, the activation check, the designer's parent and agent management.
 *
 * One object, because they must agree. Before industry packs the answer was the same for every
 * company — the deployment's manifest, or the company's design over it — so each surface could read
 * the boot manifest directly and be right. With a pack assigned, a surface that kept reading the boot
 * manifest would tell a retail company that `store_manager` is not a role, or design it a manifest
 * extending the wrong parent, while its gateway served retail.
 */
export interface TenantServingResolver extends TenantServingSource {
  /** The lineage a design of this company's resolves against. */
  lineageFor(tenantId: string): Promise<TenantManifestLineage>;
  /**
   * The company's served manifest, resolved: its design over its pack or the deployment's manifest,
   * else its pack, else the deployment's manifest. `null` when the stored design cannot be
   * resolved — the gateway will refuse it, and no set of entities or roles describes the company.
   */
  effectiveManifestFor(tenantId: string): Promise<Manifest | null>;
  /**
   * The serving and the resolved manifest together, from one read of the assignment and the design,
   * so a caller deciding from both (the company's jobs, ADR-0541) cannot read them at two moments.
   */
  servedManifestFor(tenantId: string): Promise<{ readonly serving: TenantServing; readonly manifest: Manifest | null }>;
  /** The parent a design for this company extends: its pack, else the deployment's manifest. */
  parentPackFor(tenantId: string): Promise<DesignParentPack | null>;
}

export interface TenantServingResolverInput {
  readonly deploymentManifest: Manifest;
  readonly deploymentLineage: TenantManifestLineage;
  /** `null` when this deployment sells no industry pack; every company is then served as before. */
  readonly catalog: IndustryPackCatalog | null;
  readonly assignments: { get(tenantId: string): Promise<IndustryPackAssignment | null> } | null;
  /** The company's active design, or `null` when per-tenant manifests are off. */
  readonly designs: { activeManifestFor(tenantId: string): Promise<Record<string, unknown> | null> } | null;
  /**
   * The declarations of one manifest this binary runs for a company served it — the jobs a design
   * over it may redeclare (ADR-0548). Required: the designer's prompt and its corrective check are
   * built from it, and an omitted answer would read as *the parent runs no job*.
   */
  readonly runnableJobsOf: (manifest: Manifest) => readonly JobDeclaration[];
}

export function buildTenantServingResolver(input: TenantServingResolverInput): TenantServingResolver {
  const parentOf = (manifest: Manifest): DesignParentPack => ({
    slug: manifest.meta.slug,
    entityNames: (manifest.entities ?? []).map((e) => e.name),
    jobs: input.runnableJobsOf(manifest),
  });
  const manifestOf = async (serving: TenantServing): Promise<Manifest | null> => {
    if (serving.stored === null) return input.deploymentManifest;
    // A pack served as it is (no design over it) is the catalog's manifest, already resolved: parsing
    // and resolving it again per call would only re-derive the object in hand.
    const pack = serving.pack === null ? undefined : input.catalog?.packs.get(serving.pack.alias);
    if (pack !== undefined && serving.stored === pack.manifest) return pack.manifest;
    const parsed = ManifestSchema.safeParse(serving.stored);
    if (!parsed.success) return null;
    try {
      return await resolveManifest(parsed.data, { registry: serving.lineage.registry });
    } catch {
      return null;
    }
  };
  const servingFor = async (tenantId: string): Promise<TenantServing> => {
    const [assignment, design] = await Promise.all([
      input.assignments === null || input.catalog === null ? Promise.resolve(null) : input.assignments.get(tenantId),
      input.designs === null ? Promise.resolve(null) : input.designs.activeManifestFor(tenantId),
    ]);
    return tenantServingFor({
      tenantId,
      assignment,
      design,
      catalog: input.catalog,
      deploymentLineage: input.deploymentLineage,
    });
  };
  return {
    servingFor,
    async lineageFor(tenantId) {
      return (await servingFor(tenantId)).lineage;
    },
    async effectiveManifestFor(tenantId) {
      return manifestOf(await servingFor(tenantId));
    },
    async servedManifestFor(tenantId) {
      const serving = await servingFor(tenantId);
      return { serving, manifest: await manifestOf(serving) };
    },
    async parentPackFor(tenantId) {
      const serving = await servingFor(tenantId);
      if (serving.pack === null) return parentOf(input.deploymentManifest);
      const pack = input.catalog?.packs.get(serving.pack.alias);
      return pack === undefined ? parentOf(input.deploymentManifest) : parentOf(pack.manifest);
    },
  };
}
