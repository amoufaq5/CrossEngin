import type { Manifest } from "@crossengin/kernel";
import { documentUniqueIndexName, planDocumentIntegrity } from "@crossengin/operate-runtime-pg";
import { describe, expect, it } from "vitest";

import { buildIndustryPackCatalog } from "./industry-packs.js";
import {
  BUILTIN_PACK_NAMES,
  builtinPackAncestry,
  builtinPackSlug,
  loadBuiltinPack,
} from "./manifest-source.js";
import {
  formatPackUniqueIndexes,
  packUniqueIndexNames,
  planSellablePackUniqueIndexes,
  type SellablePackManifest,
} from "./pack-document-indexes.js";

const TABLE = "meta.operate_entity_records";

async function sellableOn(
  alias: string,
): Promise<{ deployment: Manifest; packs: SellablePackManifest[] }> {
  const deployment = await loadBuiltinPack(alias);
  const catalog = await buildIndustryPackCatalog({
    deploymentManifest: deployment,
    aliases: BUILTIN_PACK_NAMES,
    slugOf: builtinPackSlug,
    ancestryOf: builtinPackAncestry,
    load: loadBuiltinPack,
  });
  return {
    deployment,
    packs: [...catalog.packs.values()].map((p) => ({ alias: p.alias, manifest: p.manifest })),
  };
}

/** A manifest with one entity carrying `field` as declared, for the conflict rule's two arms. */
function withEntity(slug: string, field: Record<string, unknown>): Manifest {
  return {
    manifestVersion: "1.0",
    meta: { slug, name: slug, version: "1.0.0" },
    entities: [{ name: "Widget", fields: [{ name: "code", type: { kind: "text" }, ...field }] }],
  } as unknown as Manifest;
}

// ADR-0534: `document-indexes` builds the sellable packs' unique indexes beside the deployment's.
describe("planSellablePackUniqueIndexes", () => {
  it("plans the pharma pack's own unique fields on an erp-core deployment, GTIN among them", async () => {
    const { deployment, packs } = await sellableOn("erp-core");
    expect(packs.map((p) => p.alias)).toContain("erp-pharma");
    const plan = planSellablePackUniqueIndexes(deployment, packs, TABLE);
    const pharma = plan.indexes
      .filter((i) => i.pack === "erp-pharma")
      .map((i) => `${i.entity}.${i.field}`);
    expect(pharma).toContain("PharmaProduct.gtin");
    // None of them is one the deployment already builds, so the one-shot never builds an index twice.
    const own = new Set(planDocumentIntegrity(deployment, TABLE).uniqueIndexes.map((i) => i.name));
    for (const i of plan.indexes) expect(own.has(i.name), i.name).toBe(false);
  });

  it("names each index once even where two packs declare it, and is the same in any order", async () => {
    const { deployment, packs } = await sellableOn("erp-core");
    const a = planSellablePackUniqueIndexes(deployment, packs, TABLE);
    const b = planSellablePackUniqueIndexes(deployment, [...packs].reverse(), TABLE);
    const names = a.indexes.map((i) => i.name);
    expect(new Set(names).size).toBe(names.length);
    expect(b.indexes.map((i) => [i.name, i.pack])).toEqual(a.indexes.map((i) => [i.name, i.pack]));
  });

  it("measures the shipped catalog: nothing withheld on erp-core, nothing sellable on grocery", async () => {
    const core = await sellableOn("erp-core");
    expect(planSellablePackUniqueIndexes(core.deployment, core.packs, TABLE).withheld).toEqual([]);
    const grocery = await sellableOn("erp-grocery");
    expect(grocery.packs).toEqual([]);
    expect(planSellablePackUniqueIndexes(grocery.deployment, grocery.packs, TABLE).indexes).toEqual(
      [],
    );
  });

  it("builds a pack index where no other manifest carries the field, or carries it equally unique", () => {
    const deployment = withEntity("d/base", {});
    deployment.entities![0]!.fields = [{ name: "label", type: { kind: "text" } }] as never;
    const pack = { alias: "p", manifest: withEntity("d/pack", { unique: true }) };
    const same = { alias: "q", manifest: withEntity("d/other", { unique: true }) };
    const plan = planSellablePackUniqueIndexes(deployment, [pack, same], TABLE);
    expect(plan.withheld).toEqual([]);
    expect(plan.indexes.map((i) => [i.pack, i.name])).toEqual([
      ["p", documentUniqueIndexName("Widget", "code", [])],
    ]);
  });

  it("withholds a pack index another manifest carries without that uniqueness, naming it", () => {
    const deployment = withEntity("d/base", {});
    const pack = { alias: "p", manifest: withEntity("d/pack", { unique: true }) };
    const plan = planSellablePackUniqueIndexes(deployment, [pack], TABLE);
    expect(plan.indexes).toEqual([]);
    expect(plan.withheld).toEqual([
      { pack: "p", entity: "Widget", field: "code", scope: [], conflictsWith: "d/base" },
    ]);
    // A different scope is a different rule, so it conflicts too.
    const scoped = { alias: "p", manifest: withEntity("d/pack", { unique: { scope: ["label"] } }) };
    const other = { alias: "q", manifest: withEntity("d/other", { unique: true }) };
    const base = withEntity("d/base", {});
    base.entities![0]!.fields = [] as never;
    expect(
      planSellablePackUniqueIndexes(base, [scoped, other], TABLE).withheld.map(
        (w) => w.conflictsWith,
      ),
    ).toEqual(["d/other", "d/pack"]);
  });

  it("says how many are enforced, which are not, and why one is withheld", async () => {
    const { deployment, packs } = await sellableOn("erp-core");
    const plan = planSellablePackUniqueIndexes(deployment, packs, TABLE);
    const names = packUniqueIndexNames(plan);
    const all = formatPackUniqueIndexes(plan, names, "run document-indexes");
    expect(all).toHaveLength(1);
    expect(all[0]).toContain(`${plan.indexes.length.toString()} enforced`);
    const none = formatPackUniqueIndexes(plan, new Set(), "run document-indexes");
    expect(none[1]).toContain("erp-pharma:PharmaProduct.gtin");
    expect(none[1]).toContain("run document-indexes");
    const withheld = formatPackUniqueIndexes(
      {
        indexes: [],
        withheld: [
          { pack: "p", entity: "Widget", field: "code", scope: [], conflictsWith: "d/base" },
        ],
      },
      new Set(),
      "x",
    );
    expect(withheld[0]).toContain("1 withheld");
    expect(withheld[1]).toContain("'d/base' carries that field");
  });
});
