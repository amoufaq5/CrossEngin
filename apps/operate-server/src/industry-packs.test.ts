import { describe, expect, it } from "vitest";

import {
  INDUSTRY_PACK_REFUSALS,
  INDUSTRY_PACK_STATUSES,
  INDUSTRY_PACK_STATUS_SERVES_PACK,
  IndustryPackUnservable,
  buildIndustryPackCatalog,
  contributedEntities,
  decideAssignment,
  decideRemoval,
  designParents,
  formatIndustryPackCatalog,
  tenantServingFor,
  type IndustryPackAssignment,
  type IndustryPackCatalog,
} from "./industry-packs.js";
import {
  BUILTIN_PACK_NAMES,
  builtinPackAncestry,
  builtinPackSlug,
  loadBuiltinPack,
} from "./manifest-source.js";
import { buildTenantManifestLineage } from "./tenant-manifest-lineage.js";

const TENANT = "11111111-1111-4111-8111-111111111111";

async function catalogOver(alias: string): Promise<IndustryPackCatalog> {
  return buildIndustryPackCatalog({
    deploymentManifest: await loadBuiltinPack(alias),
    aliases: BUILTIN_PACK_NAMES,
    slugOf: builtinPackSlug,
    ancestryOf: builtinPackAncestry,
    load: loadBuiltinPack,
  });
}

function assignment(over: Partial<IndustryPackAssignment> = {}): IndustryPackAssignment {
  return {
    tenantId: TENANT,
    pack: "erp-retail",
    status: "active",
    source: "operator",
    changedBy: "op-1",
    reason: "bought the add-on",
    assignedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    revision: 1,
    ...over,
  };
}

describe("builtinPackAncestry — read off the unresolved builders", () => {
  it("walks to core, nearest parent first, including grocery's three-level lineage", () => {
    expect(builtinPackAncestry("erp-core")).toEqual([]);
    expect(builtinPackAncestry("erp-retail")).toEqual(["operate-erp/core"]);
    expect(builtinPackAncestry("erp-grocery")).toEqual(["operate-erp/retail", "operate-erp/core"]);
    expect(builtinPackAncestry("no-such-pack")).toEqual([]);
  });
});

describe("buildIndustryPackCatalog — what a deployment can sell", () => {
  it("sells all seven vertical packs on an erp-core deployment, with the measured redefinitions", async () => {
    const catalog = await catalogOver("erp-core");
    expect(catalog.deploymentSlug).toBe("operate-erp/core");
    expect([...catalog.packs.keys()].sort()).toEqual([
      "erp-construction",
      "erp-education",
      "erp-government",
      "erp-grocery",
      "erp-healthcare",
      "erp-pharma",
      "erp-retail",
    ]);
    expect(catalog.unassignable).toEqual([]);
    const overridden = Object.fromEntries(
      [...catalog.packs.values()].map((p) => [p.alias, p.overriddenEntities]),
    );
    expect(overridden).toEqual({
      "erp-retail": ["SalesOrder"],
      "erp-healthcare": [],
      "erp-grocery": ["SalesOrder"],
      "erp-government": [],
      "erp-education": [],
      "erp-construction": ["WorkOrder", "Project"],
      // Pharma redefines nothing (ADR-0533), so it can be sold to a company holding core records.
      "erp-pharma": [],
    });
    expect(catalog.packs.get("erp-pharma")?.addedRoles).toEqual([
      "qualified_person",
      "regulatory_affairs",
      "pharmacovigilance_officer",
    ]);
    expect(catalog.packs.get("erp-retail")?.addedEntities).toEqual([
      "Product",
      "Store",
      "OrderLine",
    ]);
    expect(catalog.packs.get("erp-retail")?.addedRoles).toEqual([
      "retail_admin",
      "store_manager",
      "cashier",
      "retail_analyst",
    ]);
  });

  it("sells only what extends the deployment: grocery on retail, and names why the others cannot", async () => {
    const catalog = await catalogOver("erp-retail");
    expect([...catalog.packs.keys()]).toEqual(["erp-grocery"]);
    expect(catalog.unassignable.map((u) => u.alias).sort()).toEqual([
      "erp-construction",
      "erp-core",
      "erp-education",
      "erp-government",
      "erp-healthcare",
      "erp-pharma",
    ]);
    expect(catalog.unassignable[0]?.reason).toContain("does not extend 'operate-erp/retail'");
  });
});

describe("buildIndustryPackCatalog — a pack the deployment cannot serve", () => {
  it("lists a pack unassignable with the deployment's own reason, and sells the rest", async () => {
    const cat = await buildIndustryPackCatalog({
      deploymentManifest: await loadBuiltinPack("erp-core"),
      aliases: BUILTIN_PACK_NAMES,
      slugOf: builtinPackSlug,
      ancestryOf: builtinPackAncestry,
      load: loadBuiltinPack,
      cannotServe: (alias) => (alias === "erp-government" ? "no key" : null),
    });
    expect(cat.packs.has("erp-government")).toBe(false);
    expect(cat.unassignable).toEqual([
      { alias: "erp-government", slug: "operate-erp/government", reason: "no key" },
    ]);
    expect(cat.packs.has("erp-retail")).toBe(true);
    expect(
      formatIndustryPackCatalog(cat, "column").some(
        (l) => l === "erp-government cannot be sold here: no key",
      ),
    ).toBe(true);
  });
});

describe("decideAssignment", () => {
  it("assigns a pack to a company with nothing held in the entities it redefines", async () => {
    const catalog = await catalogOver("erp-core");
    const d = decideAssignment({
      catalog,
      requested: "erp-retail",
      current: null,
      tenantStatus: "active",
      designExtends: null,
      heldInOverridden: new Map([["SalesOrder", 0]]),
    });
    expect(d.kind).toBe("assign");
  });

  it("refuses while the company holds records of an entity the pack redefines, naming them", async () => {
    const catalog = await catalogOver("erp-core");
    const d = decideAssignment({
      catalog,
      requested: "erp-retail",
      current: null,
      tenantStatus: "active",
      designExtends: null,
      heldInOverridden: new Map([["SalesOrder", 3]]),
    });
    expect(d).toMatchObject({
      kind: "refused",
      error: "industry_pack_replaces_held_records",
      held: { SalesOrder: 3 },
    });
  });

  it("refuses an unknown pack and a pack that does not extend the deployment, differently", async () => {
    const core = await catalogOver("erp-core");
    expect(
      decideAssignment({
        catalog: core,
        requested: "erp-nope",
        current: null,
        tenantStatus: "active",
        designExtends: null,
        heldInOverridden: new Map(),
      }),
    ).toMatchObject({ error: "industry_pack_unknown" });
    const retail = await catalogOver("erp-retail");
    expect(
      decideAssignment({
        catalog: retail,
        requested: "erp-healthcare",
        current: null,
        tenantStatus: "active",
        designExtends: null,
        heldInOverridden: new Map(),
      }),
    ).toMatchObject({ error: "industry_pack_not_assignable" });
  });

  it("refuses a tenant that does not exist or is on its way out", async () => {
    const catalog = await catalogOver("erp-core");
    const base = {
      catalog,
      requested: "erp-retail",
      current: null,
      designExtends: null,
      heldInOverridden: new Map(),
    };
    expect(decideAssignment({ ...base, tenantStatus: null })).toMatchObject({
      error: "tenant_not_found",
    });
    expect(decideAssignment({ ...base, tenantStatus: "pending_deletion" })).toMatchObject({
      error: "tenant_not_assignable",
    });
    expect(decideAssignment({ ...base, tenantStatus: "deleted" })).toMatchObject({
      error: "tenant_not_assignable",
    });
  });

  it("refuses a second pack, reactivates a lapsed one and leaves an active one unchanged", async () => {
    const catalog = await catalogOver("erp-core");
    const base = {
      catalog,
      tenantStatus: "active",
      designExtends: null,
      heldInOverridden: new Map(),
    };
    expect(
      decideAssignment({ ...base, requested: "erp-healthcare", current: assignment() }),
    ).toMatchObject({
      error: "industry_pack_already_assigned",
    });
    expect(decideAssignment({ ...base, requested: "erp-retail", current: assignment() }).kind).toBe(
      "unchanged",
    );
    expect(
      decideAssignment({
        ...base,
        requested: "erp-retail",
        current: assignment({ status: "lapsed" }),
      }).kind,
    ).toBe("reactivate");
    expect(
      decideAssignment({
        ...base,
        requested: "erp-healthcare",
        current: assignment({ status: "removed" }),
      }).kind,
    ).toBe("assign");
  });

  it("refuses a company whose active design extends another parent, which would stop resolving", async () => {
    const catalog = await catalogOver("erp-core");
    const d = decideAssignment({
      catalog,
      requested: "erp-retail",
      current: null,
      tenantStatus: "active",
      designExtends: ["operate-erp/core"],
      heldInOverridden: new Map(),
    });
    expect(d).toMatchObject({ error: "active_design_extends_other_parent" });
  });
});

describe("decideRemoval", () => {
  it("detaches when nothing the pack contributed is held and no design extends it", async () => {
    const catalog = await catalogOver("erp-core");
    const d = decideRemoval({
      catalog,
      current: assignment(),
      designExtends: null,
      heldInContributed: new Map([["Product", 0]]),
    });
    expect(d.kind).toBe("detach");
  });

  it("retains read-only while records are held, never refusing — billing must be able to stop selling", async () => {
    const catalog = await catalogOver("erp-core");
    const d = decideRemoval({
      catalog,
      current: assignment(),
      designExtends: null,
      heldInContributed: new Map([
        ["Product", 2],
        ["Store", 0],
      ]),
    });
    expect(d).toMatchObject({
      kind: "retain_read_only",
      held: { Product: 2 },
      designExtendsPack: false,
    });
  });

  it("retains read-only while an active design extends the pack", async () => {
    const catalog = await catalogOver("erp-core");
    const d = decideRemoval({
      catalog,
      current: assignment(),
      designExtends: ["operate-erp/retail"],
      heldInContributed: new Map(),
    });
    expect(d).toMatchObject({ kind: "retain_read_only", designExtendsPack: true });
  });

  it("answers not_assigned for no row and for a removed one", async () => {
    const catalog = await catalogOver("erp-core");
    expect(
      decideRemoval({ catalog, current: null, designExtends: null, heldInContributed: new Map() })
        .kind,
    ).toBe("not_assigned");
    expect(
      decideRemoval({
        catalog,
        current: assignment({ status: "removed" }),
        designExtends: null,
        heldInContributed: new Map(),
      }).kind,
    ).toBe("not_assigned");
  });
});

describe("tenantServingFor — what a company is served", () => {
  it("serves the deployment's manifest, or the company's design, when no pack is served", async () => {
    const catalog = await catalogOver("erp-core");
    const deploymentLineage = buildTenantManifestLineage({
      slug: catalog.deploymentSlug,
      manifest: catalog.deploymentManifest,
    });
    const none = tenantServingFor({
      tenantId: TENANT,
      assignment: null,
      design: null,
      catalog,
      deploymentLineage,
    });
    expect(none).toMatchObject({ stored: null, pack: null });
    expect(none.lineage).toBe(deploymentLineage);
    const removed = tenantServingFor({
      tenantId: TENANT,
      assignment: assignment({ status: "removed" }),
      design: { meta: {} },
      catalog,
      deploymentLineage,
    });
    expect(removed.stored).toEqual({ meta: {} });
    expect(removed.pack).toBeNull();
  });

  it("serves the pack, its lineage permitting only the pack, and read-only entities when lapsed", async () => {
    const catalog = await catalogOver("erp-core");
    const deploymentLineage = buildTenantManifestLineage({
      slug: catalog.deploymentSlug,
      manifest: catalog.deploymentManifest,
    });
    const active = tenantServingFor({
      tenantId: TENANT,
      assignment: assignment(),
      design: null,
      catalog,
      deploymentLineage,
    });
    expect(active.pack).toEqual({
      alias: "erp-retail",
      slug: "operate-erp/retail",
      status: "active",
    });
    expect(active.lineage.permittedParentSlug).toBe("operate-erp/retail");
    expect(await active.lineage.registry.getManifest("operate-erp/core")).toBeNull();
    expect(active.readOnlyEntities.size).toBe(0);
    const lapsed = tenantServingFor({
      tenantId: TENANT,
      assignment: assignment({ status: "lapsed" }),
      design: null,
      catalog,
      deploymentLineage,
    });
    expect([...lapsed.readOnlyEntities].sort()).toEqual([
      "OrderLine",
      "Product",
      "SalesOrder",
      "Store",
    ]);
  });

  it("refuses by name an assignment naming a pack this deployment does not sell", async () => {
    const catalog = await catalogOver("erp-core");
    const deploymentLineage = buildTenantManifestLineage({
      slug: catalog.deploymentSlug,
      manifest: catalog.deploymentManifest,
    });
    expect(() =>
      tenantServingFor({
        tenantId: TENANT,
        assignment: assignment({ pack: "erp-gone" }),
        design: null,
        catalog,
        deploymentLineage,
      }),
    ).toThrow(IndustryPackUnservable);
  });
});

describe("the vocabulary", () => {
  it("serves the pack for active and lapsed alone", () => {
    expect(INDUSTRY_PACK_STATUSES.filter((s) => INDUSTRY_PACK_STATUS_SERVES_PACK[s])).toEqual([
      "active",
      "lapsed",
    ]);
  });

  it("maps every refusal to a client or server status", () => {
    for (const status of Object.values(INDUSTRY_PACK_REFUSALS))
      expect([404, 409, 422, 503]).toContain(status);
  });

  it("reads a design's parents, and none for no design", () => {
    expect(designParents(null)).toBeNull();
    expect(designParents({ meta: { extends: ["a"] } })).toEqual(["a"]);
    expect(designParents({ meta: {} })).toEqual([]);
  });

  it("names every contributed entity: added and redefined", async () => {
    const catalog = await catalogOver("erp-core");
    const pack = catalog.packs.get("erp-construction");
    expect(pack).toBeDefined();
    if (pack === undefined) return;
    expect([...contributedEntities(pack)].sort()).toEqual([
      "Project",
      "Subcontractor",
      "WorkOrder",
    ]);
  });

  it("says where records go, on each store, and what cannot be sold", async () => {
    const core = await catalogOver("erp-core");
    expect(formatIndustryPackCatalog(core, "document")[0]).toContain("7 pack(s) can be sold");
    expect(formatIndustryPackCatalog(core, "column").at(-1)).toContain("own schema");
    const retail = await catalogOver("erp-retail");
    expect(
      formatIndustryPackCatalog(retail, "document").some((l) =>
        l.startsWith("erp-healthcare cannot be sold"),
      ),
    ).toBe(true);
  });
});
