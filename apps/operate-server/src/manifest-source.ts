import {
  resolveManifest,
  tryValidateManifest,
  ManifestSchema,
  type Manifest,
  type ManifestRegistry,
} from "@crossengin/kernel/manifest";
import { ERP_CORE_PACK_SLUG, buildErpCorePack } from "@crossengin/pack-erp-core";
import { ERP_RETAIL_PACK_SLUG, buildErpRetailPack } from "@crossengin/pack-erp-retail";
import { ERP_HEALTHCARE_PACK_SLUG, buildErpHealthcarePack } from "@crossengin/pack-erp-healthcare";
import { ERP_GROCERY_PACK_SLUG, buildErpGroceryPack } from "@crossengin/pack-erp-grocery";
import { ERP_GOVERNMENT_PACK_SLUG, buildErpGovernmentPack } from "@crossengin/pack-erp-government";
import { ERP_EDUCATION_PACK_SLUG, buildErpEducationPack } from "@crossengin/pack-erp-education";
import {
  ERP_CONSTRUCTION_PACK_SLUG,
  buildErpConstructionPack,
} from "@crossengin/pack-erp-construction";
import { ERP_PHARMA_PACK_SLUG, buildErpPharmaPack } from "@crossengin/pack-erp-pharma";

/** Builders for every pack slug, used both as the boot catalog and the resolve registry. */
const PACK_BUILDERS: Record<string, () => Manifest> = {
  [ERP_CORE_PACK_SLUG]: () => buildErpCorePack(),
  [ERP_RETAIL_PACK_SLUG]: () => buildErpRetailPack(),
  [ERP_HEALTHCARE_PACK_SLUG]: () => buildErpHealthcarePack(),
  [ERP_GROCERY_PACK_SLUG]: () => buildErpGroceryPack(),
  [ERP_GOVERNMENT_PACK_SLUG]: () => buildErpGovernmentPack(),
  [ERP_EDUCATION_PACK_SLUG]: () => buildErpEducationPack(),
  [ERP_CONSTRUCTION_PACK_SLUG]: () => buildErpConstructionPack(),
  [ERP_PHARMA_PACK_SLUG]: () => buildErpPharmaPack(),
};

/** Short `--pack <name>` aliases mapped to their canonical slugs. */
export const PACK_ALIASES: Record<string, string> = {
  "erp-core": ERP_CORE_PACK_SLUG,
  "erp-retail": ERP_RETAIL_PACK_SLUG,
  "erp-healthcare": ERP_HEALTHCARE_PACK_SLUG,
  "erp-grocery": ERP_GROCERY_PACK_SLUG,
  "erp-government": ERP_GOVERNMENT_PACK_SLUG,
  "erp-education": ERP_EDUCATION_PACK_SLUG,
  "erp-construction": ERP_CONSTRUCTION_PACK_SLUG,
  "erp-pharma": ERP_PHARMA_PACK_SLUG,
};

export const BUILTIN_PACK_NAMES: readonly string[] = Object.keys(PACK_ALIASES);

const registry: ManifestRegistry = {
  async getManifest(id: string): Promise<Manifest | null> {
    const build = PACK_BUILDERS[id];
    return build === undefined ? null : build();
  },
};

/** The canonical slug a `--pack` alias names, or `null` for an alias no built-in pack carries. */
export function builtinPackSlug(alias: string): string | null {
  return PACK_ALIASES[alias] ?? null;
}

/**
 * The slugs a built-in pack inherits from, nearest parent first (ADR-0523).
 *
 * Read off the **unresolved** builders, because resolution strips `meta.extends` from the composed
 * meta — a resolved pack cannot say what it extends, and that is exactly the fact an industry-pack
 * assignment needs: a pack may be sold on a deployment only when the deployment's own manifest is an
 * ancestor of it, so a company given the pack loses nothing the deployment serves.
 *
 * A cycle or an unknown parent ends the walk rather than throwing; `loadBuiltinPack` is where a
 * broken lineage is refused, and every shipped pack resolves.
 */
export function builtinPackAncestry(alias: string): readonly string[] {
  const out: string[] = [];
  let slug = PACK_ALIASES[alias];
  const seen = new Set<string>();
  while (slug !== undefined && !seen.has(slug)) {
    seen.add(slug);
    const build = PACK_BUILDERS[slug];
    if (build === undefined) break;
    const parent = build().meta.extends?.[0];
    if (parent === undefined) break;
    out.push(parent);
    slug = parent;
  }
  return out;
}

/**
 * Builds a built-in vertical pack and fully resolves its `meta.extends` lineage
 * against the registry of all packs (so retail → core, grocery → retail → core
 * merge before the server interprets it). Throws on an unknown alias or a pack
 * that doesn't cross-validate after resolution.
 */
export async function loadBuiltinPack(alias: string): Promise<Manifest> {
  const slug = PACK_ALIASES[alias];
  if (slug === undefined) {
    throw new Error(`unknown pack '${alias}'; known: ${BUILTIN_PACK_NAMES.join(", ")}`);
  }
  const build = PACK_BUILDERS[slug];
  if (build === undefined) {
    throw new Error(`no builder registered for slug '${slug}'`);
  }
  const resolved = await resolveManifest(build(), { registry });
  assertValid(resolved, `pack '${alias}'`);
  return resolved;
}

/**
 * Parses + validates a resolved-manifest JSON document. The document is assumed
 * already resolved (no `meta.extends` to follow); it must cross-validate
 * standalone.
 */
export function loadManifestFromJson(text: string): Manifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`manifest is not valid JSON: ${(err as Error).message}`);
  }
  const manifest = ManifestSchema.parse(parsed);
  assertValid(manifest, "manifest");
  return manifest;
}

function assertValid(manifest: Manifest, label: string): void {
  const result = tryValidateManifest(manifest);
  if (!result.ok) {
    const detail = result.errors.map((e) => e.message).join("; ");
    throw new Error(`${label} failed validation: ${detail}`);
  }
}
