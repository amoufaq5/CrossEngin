import {
  ManifestSchema,
  manifestClassifiedFields,
  resolveManifest,
  tryValidateManifest,
  type Manifest,
  type ManifestRegistry,
} from "@crossengin/kernel/manifest";
import { ERP_CORE_PACK_SLUG, buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import { ERP_PHARMA_PV_ENTITIES } from "./pharmacovigilance.js";
import { ERP_PHARMA_PACK_SLUG, ERP_PHARMA_PACK_VERSION, buildErpPharmaPack } from "./pack.js";
import { ERP_PHARMA_SERIALISATION_ENTITIES } from "./serialisation.js";

function coreRegistry(): ManifestRegistry {
  const core = buildErpCorePack();
  return {
    async getManifest(id: string): Promise<Manifest | null> {
      return id === ERP_CORE_PACK_SLUG ? core : null;
    },
  };
}

const resolved = (): Promise<Manifest> =>
  resolveManifest(buildErpPharmaPack(), { registry: coreRegistry() });

describe("buildErpPharmaPack — shape", () => {
  it("parses against the kernel ManifestSchema", () => {
    expect(() => ManifestSchema.parse(buildErpPharmaPack())).not.toThrow();
  });

  it("names its slug, version and core lineage", () => {
    const m = buildErpPharmaPack();
    expect(m.meta.slug).toBe(ERP_PHARMA_PACK_SLUG);
    expect(m.meta.version).toBe(ERP_PHARMA_PACK_VERSION);
    expect(m.meta.extends).toEqual([ERP_CORE_PACK_SLUG]);
  });

  it("names no compliance pack by default, because none defines GDP", () => {
    expect(buildErpPharmaPack().meta.compliancePacks).toEqual([]);
    expect(buildErpPharmaPack({ compliancePacks: ["gdp"] }).meta.compliancePacks).toEqual(["gdp"]);
  });

  it("does not cross-validate alone, because it references core entities", () => {
    expect(tryValidateManifest(buildErpPharmaPack()).ok).toBe(false);
  });
});

describe("buildErpPharmaPack — resolved against core", () => {
  it("resolves and cross-validates", async () => {
    const result = tryValidateManifest(await resolved());
    if (!result.ok) throw new Error(JSON.stringify(result.errors));
    expect(result.ok).toBe(true);
  });

  it("adds its entities and redefines no core entity, so it can be sold to a company holding core records", async () => {
    const core = buildErpCorePack();
    const coreByName = new Map((core.entities ?? []).map((e) => [e.name, JSON.stringify(e)]));
    const m = await resolved();
    const added: string[] = [];
    for (const e of m.entities ?? []) {
      const base = coreByName.get(e.name);
      if (base === undefined) added.push(e.name);
      else expect(JSON.stringify(e)).toBe(base);
    }
    // Every entity the pack itself declares, and nothing else: the sixteen companions of ADR-0533, the
    // stored batch balance of ADR-0542, the three serialisation entities of ADR-0543 (with the
    // logistic unit of ADR-0549) and the three pharmacovigilance entities of ADR-0544.
    expect(added.sort()).toEqual((buildErpPharmaPack().entities ?? []).map((e) => e.name).sort());
    expect(added).toContain("PharmaLotBalance");
    expect(added).toEqual(
      expect.arrayContaining(ERP_PHARMA_SERIALISATION_ENTITIES.map((e) => e.name)),
    );
    expect(added).toEqual(expect.arrayContaining(ERP_PHARMA_PV_ENTITIES.map((e) => e.name)));
    expect(added).toHaveLength(24);
  });

  it("keeps every core role and adds the qualified person and regulatory affairs", async () => {
    const roles = Object.keys((await resolved()).roles ?? {});
    for (const r of ["erp_admin", "warehouse_clerk", "sales_manager", "controller"])
      expect(roles).toContain(r);
    expect(roles).toContain("qualified_person");
    expect(roles).toContain("regulatory_affairs");
  });

  it("classifies no field it adds phi or regulated, so it is sellable on the shipped --store pg without an at-rest key", async () => {
    const m = await resolved();
    const own = new Set((buildErpPharmaPack().entities ?? []).map((e) => e.name));
    const classified = manifestClassifiedFields(m).filter((f) => own.has(f.entity));
    // The distribution entities classify nothing; pharmacovigilance holds personal data as `pii`
    // and identifies no patient (ADR-0544), so nothing here needs a column-encryption key.
    expect(
      classified.filter((f) => !ERP_PHARMA_PV_ENTITIES.some((e) => e.name === f.entity)),
    ).toEqual([]);
    expect(
      classified.filter((f) => f.classification === "phi" || f.classification === "regulated"),
    ).toEqual([]);
  });

  it("gives every entity it adds a permission set, and every lifecycle transition a grant", async () => {
    const m = await resolved();
    for (const e of buildErpPharmaPack().entities ?? [])
      expect(m.permissions?.[e.name]).toBeDefined();
    for (const wf of Object.values(m.workflows ?? {})) {
      if (
        wf.kind !== "entityLifecycle" ||
        !(buildErpPharmaPack().entities ?? []).some((e) => e.name === wf.entity)
      )
        continue;
      const granted = m.permissions?.[wf.entity]?.transitions ?? {};
      for (const t of wf.transitions) expect(Object.keys(granted)).toContain(t.name);
    }
  });

  it("starts every batch in quarantine", async () => {
    const wf = (await resolved()).workflows?.["pharma_lot_qa"];
    expect(wf?.kind === "entityLifecycle" ? wf.initialState : null).toBe("quarantine");
  });

  it("declares five alerts, a batch-balance reconciliation and three track-and-trace reports", async () => {
    const ids = Object.keys((await resolved()).jobs ?? {})
      .filter((id) => id.startsWith("erp-pharma-"))
      .sort();
    expect(ids).toEqual([
      "erp-pharma-eda-reporting",
      "erp-pharma-licence-expiry-alert",
      "erp-pharma-lot-balance-reconciliation",
      "erp-pharma-lot-expiry-alert",
      "erp-pharma-pv-deadlines",
      "erp-pharma-recall-follow-up",
      "erp-pharma-registration-expiry-alert",
      "erp-pharma-rsd-reporting",
      "erp-pharma-tatmeen-reporting",
    ]);
  });
});
