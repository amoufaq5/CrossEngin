import type { Manifest } from "@crossengin/kernel/manifest";

import {
  buildTenantManifestLineage,
  type TenantManifestLineage,
} from "./tenant-manifest-lineage.js";

/**
 * Industry packs sold per company on one shared deployment (ADR-0523).
 *
 * A deployment serves one boot manifest. A company may be **assigned** one built-in industry pack
 * that extends that manifest (retail, healthcare, … on an `erp-core` deployment), and is then served
 * the pack — or its own activated design, which may extend the pack — instead of the boot manifest.
 * This module is the pure half: which packs a deployment can sell, what an assignment says, and the
 * decisions an assignment or a removal makes from facts the impure half measures.
 */

/**
 * The state of one company's assignment.
 *
 * - `active` — the company is served the pack.
 * - `lapsed` — the add-on was removed while the company still held records the pack contributed, or
 *   an active design extending it. The company is still served the pack so those records stay
 *   readable, and every write to a pack-contributed entity is refused: read-only retention, never a
 *   silent destruction and never a re-interpretation of a record under a shape it was not written in.
 * - `removed` — the add-on was removed and nothing the pack contributed was held; the company is
 *   served the deployment's manifest again. The row is kept, because the poller's watermark and the
 *   trail of who changed it are both read off it.
 */
export const INDUSTRY_PACK_STATUSES = ["active", "lapsed", "removed"] as const;
export type IndustryPackStatus = (typeof INDUSTRY_PACK_STATUSES)[number];

/**
 * Who made the last change. `billing` is the subscription line driving it (the add-on was bought or
 * lapsed); `operator` is a platform operator using the console or the route. Recorded on the row and
 * in the audit trail, so a pack that appeared or vanished can be attributed to one or the other.
 */
export const INDUSTRY_PACK_SOURCES = ["operator", "billing"] as const;
export type IndustryPackSource = (typeof INDUSTRY_PACK_SOURCES)[number];

/** Whether a status serves the pack. A total map so a fourth status has to say. */
export const INDUSTRY_PACK_STATUS_SERVES_PACK: Readonly<Record<IndustryPackStatus, boolean>> = {
  active: true,
  lapsed: true,
  removed: false,
};

/** One company's stored assignment. */
export interface IndustryPackAssignment {
  readonly tenantId: string;
  /** The `--pack` alias, e.g. `erp-retail`: the public name billing and the console use. */
  readonly pack: string;
  readonly status: IndustryPackStatus;
  readonly source: IndustryPackSource;
  /** The person who made the last change, or `null` when billing did. */
  readonly changedBy: string | null;
  readonly reason: string | null;
  readonly assignedAt: string;
  readonly updatedAt: string;
  /** Bumped on every write; a write carries the revision it read, so two writers cannot both win. */
  readonly revision: number;
}

/** A built-in pack this deployment can sell, resolved, with what it adds over the deployment. */
export interface IndustryPackDefinition {
  readonly alias: string;
  /** The `meta.slug` a design names in `meta.extends`, e.g. `operate-erp/retail`. */
  readonly slug: string;
  /** The resolved pack: the deployment's manifest plus everything the pack adds or replaces. */
  readonly manifest: Manifest;
  /** Entities the pack declares that the deployment's manifest does not. */
  readonly addedEntities: readonly string[];
  /**
   * Entities both declare and the pack **redefines** (`overrides: true`). Measured on an `erp-core`
   * deployment: retail and grocery replace `SalesOrder`, construction replaces `WorkOrder` and
   * `Project`; healthcare, government and education replace nothing. A record written under the
   * deployment's definition is not a record of the pack's, so neither direction re-reads one as the
   * other: an assignment is refused while the company holds such records, and a removal retains the
   * pack read-only while it holds records of the pack's.
   */
  readonly overriddenEntities: readonly string[];
  readonly addedRoles: readonly string[];
}

/** Every entity the pack contributes: added or redefined. Read-only while the pack is lapsed. */
export function contributedEntities(pack: IndustryPackDefinition): ReadonlySet<string> {
  return new Set([...pack.addedEntities, ...pack.overriddenEntities]);
}

/** Why a built-in pack cannot be sold on this deployment. */
export interface UnassignablePack {
  readonly alias: string;
  readonly slug: string;
  readonly reason: string;
}

/** What this deployment can sell, decided once at boot from its own manifest. */
export interface IndustryPackCatalog {
  readonly deploymentSlug: string;
  readonly deploymentManifest: Manifest;
  readonly packs: ReadonlyMap<string, IndustryPackDefinition>;
  readonly unassignable: readonly UnassignablePack[];
}

export interface IndustryPackCatalogInput {
  readonly deploymentManifest: Manifest;
  /** Every built-in pack alias. */
  readonly aliases: readonly string[];
  readonly slugOf: (alias: string) => string | null;
  /** The slugs a pack inherits from, nearest first. */
  readonly ancestryOf: (alias: string) => readonly string[];
  /** The resolved pack. */
  readonly load: (alias: string) => Promise<Manifest>;
  /**
   * Why this deployment cannot serve a pack it would otherwise sell, or `null`. The deployment's own
   * boot decisions apply to a pack as they do to its own manifest: a pack declaring `phi`/`regulated`
   * fields on a deployment with no column-encryption key would be served in the clear, or not at all
   * on the column store — measured live, assigning `erp-government` there was an unclassified 500
   * from `ColumnEncryptionUnavailable`. Such a pack is listed unassignable with this reason instead.
   */
  readonly cannotServe?: (alias: string, manifest: Manifest) => string | null;
}

/**
 * The packs a company on this deployment may be given: those whose lineage contains the deployment's
 * own manifest. That is the rule that makes a pack an *add-on*: the company keeps every entity, role
 * and workflow the deployment serves and gains the pack's. On an `erp-core` deployment all six
 * vertical packs qualify; on an `erp-retail` deployment only `erp-grocery` does, because healthcare
 * extends core and would take retail away.
 */
export async function buildIndustryPackCatalog(
  input: IndustryPackCatalogInput,
): Promise<IndustryPackCatalog> {
  const deploymentSlug = input.deploymentManifest.meta.slug;
  const deploymentEntities = new Map(
    (input.deploymentManifest.entities ?? []).map((e) => [e.name, JSON.stringify(e)] as const),
  );
  const deploymentRoles = new Set(Object.keys(input.deploymentManifest.roles ?? {}));
  const packs = new Map<string, IndustryPackDefinition>();
  const unassignable: UnassignablePack[] = [];
  for (const alias of input.aliases) {
    const slug = input.slugOf(alias);
    if (slug === null || slug === deploymentSlug) continue;
    if (!input.ancestryOf(alias).includes(deploymentSlug)) {
      unassignable.push({
        alias,
        slug,
        reason: `it does not extend '${deploymentSlug}', so a company given it would lose what this deployment serves`,
      });
      continue;
    }
    const manifest = await input.load(alias);
    const refusal = input.cannotServe?.(alias, manifest) ?? null;
    if (refusal !== null) {
      unassignable.push({ alias, slug, reason: refusal });
      continue;
    }
    const addedEntities: string[] = [];
    const overriddenEntities: string[] = [];
    for (const entity of manifest.entities ?? []) {
      const base = deploymentEntities.get(entity.name);
      if (base === undefined) addedEntities.push(entity.name);
      else if (base !== JSON.stringify(entity)) overriddenEntities.push(entity.name);
    }
    packs.set(alias, {
      alias,
      slug,
      manifest,
      addedEntities,
      overriddenEntities,
      addedRoles: Object.keys(manifest.roles ?? {}).filter((r) => !deploymentRoles.has(r)),
    });
  }
  return { deploymentSlug, deploymentManifest: input.deploymentManifest, packs, unassignable };
}

/** The lineage a company's own design resolves against: its pack, else the deployment's manifest. */
export function lineageForPack(
  pack: IndustryPackDefinition | null,
  deployment: TenantManifestLineage,
): TenantManifestLineage {
  return pack === null
    ? deployment
    : buildTenantManifestLineage({ slug: pack.slug, manifest: pack.manifest });
}

/** What a company is served, derived from its assignment and its active design. */
export interface TenantServing {
  /**
   * The manifest to compile, unresolved: the company's active design, else the pack it is served,
   * else `null` (the deployment's own gateway).
   */
  readonly stored: Record<string, unknown> | null;
  /** The lineage `stored` resolves against: the served pack's, else the deployment's. */
  readonly lineage: TenantManifestLineage;
  /** The pack served, or `null`. */
  readonly pack: {
    readonly alias: string;
    readonly slug: string;
    readonly status: IndustryPackStatus;
  } | null;
  /** Entities whose writes are refused: a lapsed pack's contributed entities, else empty. */
  readonly readOnlyEntities: ReadonlySet<string>;
}

/**
 * A stored assignment naming a pack this deployment no longer sells — its boot manifest changed, or
 * the pack left the build. The company cannot be served what it was assigned, and falling back to
 * the deployment's manifest would serve its records under rules it was never given, so the gateway
 * refuses it by name instead (`industry_pack_unservable`).
 */
export class IndustryPackUnservable extends Error {
  constructor(
    readonly tenantId: string,
    readonly pack: string,
  ) {
    super(
      `industry pack '${pack}' assigned to tenant ${tenantId} is not one this deployment serves`,
    );
    this.name = "IndustryPackUnservable";
  }
}

export function tenantServingFor(input: {
  readonly tenantId: string;
  readonly assignment: IndustryPackAssignment | null;
  readonly design: Record<string, unknown> | null;
  readonly catalog: IndustryPackCatalog | null;
  readonly deploymentLineage: TenantManifestLineage;
}): TenantServing {
  const assignment = input.assignment;
  if (assignment === null || !INDUSTRY_PACK_STATUS_SERVES_PACK[assignment.status]) {
    return {
      stored: input.design,
      lineage: input.deploymentLineage,
      pack: null,
      readOnlyEntities: new Set(),
    };
  }
  const pack = input.catalog?.packs.get(assignment.pack);
  if (pack === undefined) throw new IndustryPackUnservable(input.tenantId, assignment.pack);
  return {
    stored: input.design ?? pack.manifest,
    lineage: lineageForPack(pack, input.deploymentLineage),
    pack: { alias: pack.alias, slug: pack.slug, status: assignment.status },
    readOnlyEntities: assignment.status === "lapsed" ? contributedEntities(pack) : new Set(),
  };
}

/** The parent a design must name: `meta.extends` of the stored design, or `null` with none. */
export function designParents(design: Record<string, unknown> | null): readonly string[] | null {
  if (design === null) return null;
  const meta = design["meta"];
  if (typeof meta !== "object" || meta === null) return [];
  const ext = (meta as Record<string, unknown>)["extends"];
  return Array.isArray(ext) ? ext.filter((x): x is string => typeof x === "string") : [];
}

/** Every refusal an assignment or removal can answer, with the HTTP status the route maps it to. */
export const INDUSTRY_PACK_REFUSALS = {
  industry_pack_unknown: 404,
  industry_pack_not_assignable: 422,
  tenant_not_found: 404,
  tenant_not_assignable: 409,
  industry_pack_already_assigned: 409,
  active_design_extends_other_parent: 409,
  industry_pack_replaces_held_records: 409,
  industry_pack_records_not_relocatable: 409,
  concurrent_change: 409,
  audit_unavailable: 503,
  industry_pack_storage_unavailable: 503,
  // ADR-0547: the database refused a privilege the change needs. Measured on `--store pg-columns` as
  // the confined serving role with no per-tenant schema owner: `CREATE SCHEMA` raised `42501
  // permission denied for database` and the route answered an unclassified 500. 503 rather than 409:
  // nothing about the company's state conflicts — the deployment cannot do this until it is
  // reconfigured, and the sentence names how.
  tenant_schema_owner_unset: 503,
  industry_pack_storage_not_permitted: 503,
} as const;
export type IndustryPackRefusalCode = keyof typeof INDUSTRY_PACK_REFUSALS;

export interface IndustryPackRefusal {
  readonly kind: "refused";
  readonly error: IndustryPackRefusalCode;
  readonly detail: string;
  readonly held?: Readonly<Record<string, number>>;
  /**
   * The redacted cause of a refusal whose body deliberately names none (ADR-0474's line: SQLSTATE and
   * the names a schema chose, never a value). For the server log only: the route writes it under the
   * request id and leaves it out of the response.
   */
  readonly cause?: string;
}

function refused(
  error: IndustryPackRefusalCode,
  detail: string,
  held?: ReadonlyMap<string, number>,
): IndustryPackRefusal {
  return held === undefined
    ? { kind: "refused", error, detail }
    : { kind: "refused", error, detail, held: Object.fromEntries(held) };
}

function heldList(held: ReadonlyMap<string, number>): string {
  return [...held].map(([e, n]) => `${e} (${n.toString()})`).join(", ");
}

/** Tenant states a pack may be changed in: a tenant on its way out is not sold anything. */
const ASSIGNABLE_TENANT_STATUSES: ReadonlySet<string> = new Set([
  "active",
  "suspended",
  "archived",
]);

export type AssignmentDecision =
  | { readonly kind: "assign"; readonly pack: IndustryPackDefinition }
  | { readonly kind: "reactivate"; readonly pack: IndustryPackDefinition }
  | { readonly kind: "unchanged"; readonly pack: IndustryPackDefinition }
  | IndustryPackRefusal;

/**
 * Whether a company may be given `requested`, from facts the caller measured.
 *
 * `heldInOverridden` is the company's record count, **as currently served**, in each entity the pack
 * redefines. A record written under the deployment's `SalesOrder` is not a retail `SalesOrder`, and
 * serving it as one would be a wrong answer on every read and a refusal on every edit — so the
 * assignment is refused while any are held, naming them.
 */
export function decideAssignment(input: {
  readonly catalog: IndustryPackCatalog;
  readonly requested: string;
  readonly current: IndustryPackAssignment | null;
  readonly tenantStatus: string | null;
  readonly designExtends: readonly string[] | null;
  readonly heldInOverridden: ReadonlyMap<string, number>;
}): AssignmentDecision {
  const pack = input.catalog.packs.get(input.requested);
  if (pack === undefined) {
    const blocked = input.catalog.unassignable.find((p) => p.alias === input.requested);
    if (blocked !== undefined) {
      return refused(
        "industry_pack_not_assignable",
        `pack '${blocked.alias}' cannot be sold here: ${blocked.reason}`,
      );
    }
    return refused(
      "industry_pack_unknown",
      `no industry pack '${input.requested}' on this deployment; it sells: ${[...input.catalog.packs.keys()].join(", ") || "none"}`,
    );
  }
  if (input.tenantStatus === null) return refused("tenant_not_found", "no tenant with that id");
  if (!ASSIGNABLE_TENANT_STATUSES.has(input.tenantStatus)) {
    return refused(
      "tenant_not_assignable",
      `the tenant is ${input.tenantStatus}, so its pack cannot be changed`,
    );
  }
  const current = input.current;
  if (current !== null && INDUSTRY_PACK_STATUS_SERVES_PACK[current.status]) {
    if (current.pack !== pack.alias) {
      return refused(
        "industry_pack_already_assigned",
        `the tenant is served '${current.pack}' (${current.status}); remove it before assigning '${pack.alias}'`,
      );
    }
    return current.status === "active" ? { kind: "unchanged", pack } : { kind: "reactivate", pack };
  }
  if (
    input.designExtends !== null &&
    !(input.designExtends.length === 1 && input.designExtends[0] === pack.slug)
  ) {
    return refused(
      "active_design_extends_other_parent",
      `the tenant's active design extends ${JSON.stringify(input.designExtends)}, which a tenant given '${pack.alias}' ` +
        `may not extend; activate a design extending '${pack.slug}' or archive the design first`,
    );
  }
  const held = new Map([...input.heldInOverridden].filter(([, n]) => n > 0));
  if (held.size > 0) {
    return refused(
      "industry_pack_replaces_held_records",
      `'${pack.alias}' redefines entities the tenant already holds records of under this deployment's definition: ` +
        `${heldList(held)}. Those records would be served under a shape they were not written in; delete or ` +
        "export them first, or keep the tenant on this deployment's manifest",
      held,
    );
  }
  return { kind: "assign", pack };
}

export type RemovalDecision =
  | { readonly kind: "not_assigned" }
  | { readonly kind: "detach"; readonly pack: IndustryPackDefinition }
  | {
      readonly kind: "retain_read_only";
      readonly pack: IndustryPackDefinition;
      readonly held: Readonly<Record<string, number>>;
      readonly designExtendsPack: boolean;
    }
  | IndustryPackRefusal;

/**
 * What removing a company's pack does, from facts the caller measured. Never refused for holding
 * data, because billing calls this when the add-on lapses and the company must then stop being
 * *sold* the pack. Instead the data decides how it stops:
 *
 * - nothing the pack contributed is held, and no active design extends it → `detach`: the company is
 *   served the deployment's manifest again;
 * - otherwise → `retain_read_only`: the company keeps being served the pack so its records stay
 *   readable, and every write to a contributed entity is refused. Destroying the records would be
 *   silent loss; hiding them would leave a redefined entity (`SalesOrder`) served under the
 *   deployment's shape, which is a wrong answer rather than a hidden one.
 */
export function decideRemoval(input: {
  readonly catalog: IndustryPackCatalog;
  readonly current: IndustryPackAssignment | null;
  readonly designExtends: readonly string[] | null;
  readonly heldInContributed: ReadonlyMap<string, number>;
}): RemovalDecision {
  const current = input.current;
  if (current === null || !INDUSTRY_PACK_STATUS_SERVES_PACK[current.status])
    return { kind: "not_assigned" };
  const pack = input.catalog.packs.get(current.pack);
  if (pack === undefined) {
    // The assigned pack left the catalog: the company cannot be served it, so the only removal
    // available is the one that stops claiming it — the gateway already refuses this tenant.
    return refused(
      "industry_pack_unknown",
      `the tenant is assigned '${current.pack}', which this deployment no longer serves; restore it to the build or reassign`,
    );
  }
  const designExtendsPack = input.designExtends !== null && input.designExtends.includes(pack.slug);
  const held = new Map([...input.heldInContributed].filter(([, n]) => n > 0));
  if (held.size === 0 && !designExtendsPack) return { kind: "detach", pack };
  return { kind: "retain_read_only", pack, held: Object.fromEntries(held), designExtendsPack };
}

/** The audit operation an industry-pack change is recorded under, in the company's own scope. */
export const INDUSTRY_PACK_CHANGED_OPERATION = "platform.industry_pack_changed";

/**
 * The boot lines: what this deployment sells, what it cannot sell and why, and where a company's
 * records go when it is given a pack — said either way, including when nothing is sellable.
 */
export function formatIndustryPackCatalog(
  catalog: IndustryPackCatalog,
  storage: "document" | "column",
): readonly string[] {
  const lines: string[] = [];
  const packs = [...catalog.packs.values()];
  lines.push(
    packs.length === 0
      ? `no industry pack extends '${catalog.deploymentSlug}', so none can be sold on this deployment`
      : `${packs.length.toString()} pack(s) can be sold per company over '${catalog.deploymentSlug}': ` +
          packs
            .map(
              (p) =>
                `${p.alias} (+${p.addedEntities.length.toString()} entities` +
                (p.overriddenEntities.length > 0
                  ? `, redefines ${p.overriddenEntities.join(", ")}`
                  : "") +
                ")",
            )
            .join("; "),
  );
  for (const u of catalog.unassignable) lines.push(`${u.alias} cannot be sold here: ${u.reason}`);
  lines.push(
    storage === "document"
      ? "a company's records stay in place when it is given or loses a pack (one document table serves every manifest)"
      : "a company given a pack is served from its own schema; its records move there with the assignment, and back when a pack is detached",
  );
  return lines;
}
