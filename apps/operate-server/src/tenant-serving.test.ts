import { describe, expect, it } from "vitest";

import { buildIndustryPackCatalog, type IndustryPackAssignment } from "./industry-packs.js";
import { combinedWatermarkSource } from "./manifest-activation-poller.js";
import {
  BUILTIN_PACK_NAMES,
  builtinPackAncestry,
  builtinPackSlug,
  loadBuiltinPack,
} from "./manifest-source.js";
import { TenantGatewayCache } from "./tenant-gateway-cache.js";
import { buildTenantManifestLineage } from "./tenant-manifest-lineage.js";
import { buildTenantServingResolver } from "./tenant-serving.js";
import type { OperateHttpServer } from "./server.js";

const A = "66666666-6666-4666-8666-666666666666";
const B = "77777777-7777-4777-8777-777777777777";

async function resolver(
  opts: { design?: Record<string, unknown> | null; status?: IndustryPackAssignment["status"] } = {},
) {
  const core = await loadBuiltinPack("erp-core");
  const catalog = await buildIndustryPackCatalog({
    deploymentManifest: core,
    aliases: BUILTIN_PACK_NAMES,
    slugOf: builtinPackSlug,
    ancestryOf: builtinPackAncestry,
    load: loadBuiltinPack,
  });
  const rows = new Map<string, IndustryPackAssignment>([
    [
      A,
      {
        tenantId: A,
        pack: "erp-retail",
        status: opts.status ?? "active",
        source: "billing",
        changedBy: null,
        reason: "x",
        assignedAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        revision: 1,
      },
    ],
  ]);
  return buildTenantServingResolver({
    deploymentManifest: core,
    deploymentLineage: buildTenantManifestLineage({ slug: core.meta.slug, manifest: core }),
    catalog,
    assignments: { get: async (t) => rows.get(t) ?? null },
    designs: { activeManifestFor: async (t) => (t === A ? (opts.design ?? null) : null) },
    // Stands in for `erpJobCoverage`: the parent's scheduled jobs, so the parent pack carries a list.
    runnableJobsOf: (m) =>
      Object.values(m.jobs ?? {}).filter((j) => j.trigger.kind === "scheduled"),
  });
}

describe("buildTenantServingResolver — one answer to what a company is served", () => {
  it("serves company A the retail pack and company B the deployment's manifest", async () => {
    const r = await resolver();
    const a = await r.effectiveManifestFor(A);
    const b = await r.effectiveManifestFor(B);
    expect(a?.meta.slug).toBe("operate-erp/retail");
    expect(a?.entities?.some((e) => e.name === "Product")).toBe(true);
    expect(Object.keys(a?.roles ?? {})).toContain("store_manager");
    expect(b?.meta.slug).toBe("operate-erp/core");
    expect(b?.entities?.some((e) => e.name === "Product")).toBe(false);
    expect((await r.parentPackFor(A))?.slug).toBe("operate-erp/retail");
    expect((await r.parentPackFor(B))?.slug).toBe("operate-erp/core");
    // The parent's runnable jobs travel with it, for the designer's spec (ADR-0548).
    expect((await r.parentPackFor(B))?.jobs.map((j) => j.id)).toContain(
      "erp-core-overdue-invoice-reminder",
    );
    // And its labels, so a design over the pack it is sold is held to that pack's bundle (ADR-0558):
    // retail's own Arabic for its entities, which core's bundle does not carry.
    const retailAr = (await r.parentPackFor(A))?.labels.translations["ar"] ?? {};
    expect(retailAr["entity.Product"]).toMatch(/[\u0621-\u064A]/);
    expect(
      (await r.parentPackFor(B))?.labels.translations["ar"]?.["entity.Product"],
    ).toBeUndefined();
    expect((await r.lineageFor(A)).permittedParentSlug).toBe("operate-erp/retail");
    expect((await r.lineageFor(B)).permittedParentSlug).toBe("operate-erp/core");
  });

  it("resolves A's design over the pack, and answers null for a design naming another parent", async () => {
    const extendsRetail = {
      manifestVersion: "1.0",
      meta: { slug: "acme/shop", name: "Acme", version: "1.0.0", extends: ["operate-erp/retail"] },
      entities: [{ name: "Loyalty", fields: [{ name: "points", type: { kind: "integer" } }] }],
      roles: {},
      permissions: { Loyalty: { list: { roles: ["retail_admin"] } } },
    };
    const ok = await (await resolver({ design: extendsRetail })).effectiveManifestFor(A);
    expect(ok?.entities?.some((e) => e.name === "Loyalty")).toBe(true);
    expect(ok?.entities?.some((e) => e.name === "Product")).toBe(true);
    const wrong = {
      ...extendsRetail,
      meta: { ...extendsRetail.meta, extends: ["operate-erp/healthcare"] },
    };
    expect(await (await resolver({ design: wrong })).effectiveManifestFor(A)).toBeNull();
  });

  it("drives the gateway cache: A builds from the pack, B falls back to the deployment's gateway", async () => {
    const r = await resolver({ status: "lapsed" });
    const built: { tenant: string; slug: string; readOnly: string[] }[] = [];
    const cache = new TenantGatewayCache({
      serving: r,
      build: (manifest, tenantId, serving) => {
        built.push({
          tenant: tenantId,
          slug: manifest.meta.slug,
          readOnly: [...serving.readOnlyEntities].sort(),
        });
        return {} as OperateHttpServer;
      },
    });
    expect((await cache.serverFor(A)).kind).toBe("server");
    expect((await cache.serverFor(B)).kind).toBe("none");
    expect(built).toEqual([
      {
        tenant: A,
        slug: "operate-erp/retail",
        readOnly: ["OrderLine", "Product", "SalesOrder", "Store"],
      },
    ]);
  });
});

describe("combinedWatermarkSource", () => {
  it("moves a tenant's watermark when either source changes, and names a tenant in only one", async () => {
    let pack = new Map([[A, "erp-retail:active:1"]]);
    const source = combinedWatermarkSource([
      {
        label: "manifest",
        source: { activationWatermarks: async () => new Map([[B, "2026-12-01T00:00:00.000Z"]]) },
      },
      { label: "pack", source: { activationWatermarks: async () => pack } },
    ]);
    const first = await source.activationWatermarks();
    expect(first.get(A)).toBe("pack:erp-retail:active:1");
    expect(first.get(B)).toBe("manifest:2026-12-01T00:00:00.000Z");
    pack = new Map([[A, "erp-retail:lapsed:2"]]);
    expect((await source.activationWatermarks()).get(A)).not.toBe(first.get(A));
  });
});
