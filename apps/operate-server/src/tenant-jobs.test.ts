import type { JobDeclaration } from "@crossengin/jobs";
import type { Manifest } from "@crossengin/kernel/manifest";
import { describe, expect, it } from "vitest";

import { erpJobCoverage, unionErpJobCoverage } from "./erp-job-handlers.js";
import { buildIndustryPackCatalog, type IndustryPackAssignment, type IndustryPackCatalog } from "./industry-packs.js";
import { BUILTIN_PACK_NAMES, builtinPackAncestry, builtinPackSlug, loadBuiltinPack } from "./manifest-source.js";
import { buildTenantManifestLineage } from "./tenant-manifest-lineage.js";
import { buildTenantServingResolver } from "./tenant-serving.js";
import {
  buildTenantJobSource,
  formatPackJobCoverage,
  surveySellablePackJobs,
  TENANT_JOB_WITHHELD_DETAIL,
  TENANT_JOB_WITHHELD_REASONS,
} from "./tenant-jobs.js";

const PHARMA = "11111111-1111-4111-8111-111111111111";
const CORE = "22222222-2222-4222-8222-222222222222";
const DESIGNED = "33333333-3333-4333-8333-333333333333";
const PHARMA_ALERTS = [
  "erp-pharma-licence-expiry-alert",
  "erp-pharma-lot-expiry-alert",
  "erp-pharma-recall-follow-up",
  "erp-pharma-registration-expiry-alert",
];
// ADR-0544's safety-report deadline job is the pack's fifth served job, and ADR-0549's batch-balance
// reconciliation its sixth; both run per company too.
const PHARMA_SERVED = [...PHARMA_ALERTS, "erp-pharma-lot-balance-reconciliation", "erp-pharma-pv-deadlines"].sort();
const COVERAGE_OPTIONS = { segregationOfDuties: false, fxRatesSources: [], einvoicing: false } as const;

let catalogMemo: { core: Manifest; catalog: IndustryPackCatalog } | null = null;
async function deployment(): Promise<{ core: Manifest; catalog: IndustryPackCatalog }> {
  if (catalogMemo !== null) return catalogMemo;
  const core = await loadBuiltinPack("erp-core");
  const catalog = await buildIndustryPackCatalog({
    deploymentManifest: core,
    aliases: BUILTIN_PACK_NAMES,
    slugOf: builtinPackSlug,
    ancestryOf: builtinPackAncestry,
    load: loadBuiltinPack,
  });
  catalogMemo = { core, catalog };
  return catalogMemo;
}

function assignment(tenantId: string, pack: string, status: IndustryPackAssignment["status"]): IndustryPackAssignment {
  return {
    tenantId,
    pack,
    status,
    source: "operator",
    changedBy: null,
    reason: "test",
    assignedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    revision: 1,
  };
}

/** The registered declarations a binary on this deployment would hold: every handled job of every servable manifest. */
function registeredFor(manifests: readonly Manifest[]): Map<string, JobDeclaration> {
  const union = unionErpJobCoverage(manifests.map((m) => erpJobCoverage(m, ["erp_admin"], COVERAGE_OPTIONS)));
  const out = new Map<string, JobDeclaration>();
  for (const m of manifests) for (const j of Object.values(m.jobs ?? {})) if (union.handled.includes(j.id)) out.set(j.id, j);
  return out;
}

async function source(opts: {
  pharmaStatus?: IndustryPackAssignment["status"];
  design?: Record<string, unknown> | null;
  ttlMs?: number;
  now?: () => number;
  failingReads?: { count: number };
} = {}) {
  const { core, catalog } = await deployment();
  const rows = new Map<string, IndustryPackAssignment>([[PHARMA, assignment(PHARMA, "erp-pharma", opts.pharmaStatus ?? "active")]]);
  const resolver = buildTenantServingResolver({
    deploymentManifest: core,
    deploymentLineage: buildTenantManifestLineage({ slug: core.meta.slug, manifest: core }),
    catalog,
    assignments: {
      get: async (t) => {
        if (opts.failingReads !== undefined && opts.failingReads.count > 0) {
          opts.failingReads.count -= 1;
          throw new Error("connection reset");
        }
        return rows.get(t) ?? null;
      },
    },
    designs: { activeManifestFor: async (t) => (t === DESIGNED ? (opts.design ?? null) : null) },
  });
  const registered = registeredFor([core, ...[...catalog.packs.values()].map((p) => p.manifest)]);
  const withheldSeen: string[] = [];
  const src = buildTenantJobSource({
    served: (t) => resolver.servedManifestFor(t),
    deploymentManifest: core,
    catalog,
    handledFor: (m) => new Set(erpJobCoverage(m, ["erp_admin"], COVERAGE_OPTIONS).handled),
    registered: () => registered,
    ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    onWithheld: (a) => withheldSeen.push(a.tenantId),
  });
  return { src, rows, withheldSeen, core, catalog, registered };
}

describe("buildTenantJobSource — a job runs for a company iff its served manifest declares it (ADR-0541)", () => {
  it("runs the pharma alerts for a company holding the pack and not for a company on the deployment's manifest", async () => {
    const { src } = await source();
    const pharma = await src.jobsFor(PHARMA);
    const core = await src.jobsFor(CORE);
    expect(pharma.kind).toBe("served");
    expect(core.kind).toBe("served");
    if (pharma.kind !== "served" || core.kind !== "served") return;
    expect(pharma.source).toBe("pack");
    expect(pharma.pack).toEqual({ alias: "erp-pharma", status: "active" });
    const pharmaIds = pharma.jobs.map((j) => j.id);
    for (const id of PHARMA_ALERTS) expect(pharmaIds).toContain(id);
    expect(core.source).toBe("deployment");
    for (const id of PHARMA_ALERTS) expect(core.jobs.map((j) => j.id)).not.toContain(id);
    // The deployment's own served jobs run for both — the pack extends core and redefines no job.
    for (const j of core.jobs) expect(pharmaIds).toContain(j.id);
  });

  it("stops the pack's jobs while it is lapsed and keeps the deployment's", async () => {
    const { src } = await source({ pharmaStatus: "lapsed" });
    const a = await src.jobsFor(PHARMA);
    expect(a.kind).toBe("served");
    if (a.kind !== "served") return;
    const ids = a.jobs.map((j) => j.id);
    for (const id of PHARMA_ALERTS) expect(ids).not.toContain(id);
    expect(ids).toContain("erp-core-overdue-invoice-reminder");
    for (const id of PHARMA_ALERTS) expect(a.withheld).toContainEqual({ jobId: id, reason: "pack_lapsed" });
    // The declined reporting jobs are the pack's too, so they are withheld as lapsed, not as unhandled.
    expect(a.withheld).toContainEqual({ jobId: "erp-pharma-rsd-reporting", reason: "pack_lapsed" });
    expect(a.declared.map((j) => j.id)).not.toContain("erp-pharma-lot-expiry-alert");
    const admission = await src.admits(PHARMA, "erp-pharma-lot-expiry-alert");
    expect(admission.kind).toBe("not_served");
    if (admission.kind === "not_served") {
      expect(admission.retryable).toBe(false);
      expect(admission.reason).toContain("lapsed");
    }
  });

  it("a removed pack serves the company the deployment's manifest again", async () => {
    const { src } = await source({ pharmaStatus: "removed" });
    const a = await src.jobsFor(PHARMA);
    expect(a.kind === "served" && a.source).toBe("deployment");
    expect(await src.declarationsFor(PHARMA)).toEqual(await src.declarationsFor(CORE));
  });

  it("refuses a job the company's manifest does not declare, by name, non-retryably", async () => {
    const { src } = await source();
    const r = await src.admits(CORE, "erp-pharma-lot-expiry-alert");
    expect(r).toEqual({
      kind: "not_served",
      reason: "erp-pharma-lot-expiry-alert is not declared by the manifest this company is served",
      retryable: false,
    });
    expect(await src.admits(PHARMA, "erp-pharma-lot-expiry-alert")).toEqual({ kind: "served" });
  });

  it("withholds a declined job as not_handled and keeps it in what an invocation matches", async () => {
    const { src } = await source();
    const a = await src.jobsFor(PHARMA);
    if (a.kind !== "served") throw new Error("expected served");
    expect(a.withheld).toContainEqual({ jobId: "erp-pharma-rsd-reporting", reason: "not_handled" });
    expect(a.declared.map((j) => j.id)).toContain("erp-pharma-rsd-reporting");
    expect(await src.servedIdsFor(PHARMA)).toEqual(a.jobs.map((j) => j.id));
  });

  it("withholds a design's job declared differently from the registered declaration", async () => {
    const { core } = await deployment();
    const jobs = { ...(core.jobs ?? {}) };
    const original = jobs["erp-core-overdue-invoice-reminder"]!;
    jobs["erp-core-overdue-invoice-reminder"] = { ...original, description: `${original.description} (renamed)` };
    const design = {
      ...core,
      meta: { ...core.meta, slug: "acme/erp", name: "Acme", extends: [core.meta.slug] },
      entities: [],
      jobs: { "erp-core-overdue-invoice-reminder": jobs["erp-core-overdue-invoice-reminder"] },
    } as unknown as Record<string, unknown>;
    const { src } = await source({ design });
    const a = await src.jobsFor(DESIGNED);
    expect(a.kind).toBe("served");
    if (a.kind !== "served") return;
    expect(a.source).toBe("design");
    expect(a.withheld).toContainEqual({ jobId: "erp-core-overdue-invoice-reminder", reason: "declaration_differs" });
    expect(a.jobs.map((j) => j.id)).not.toContain("erp-core-overdue-invoice-reminder");
  });

  it("answers unservable for a design that cannot resolve, and runs nothing for it", async () => {
    const { src, withheldSeen } = await source({ design: { manifestVersion: "1.0", meta: { slug: "x" } } });
    const a = await src.jobsFor(DESIGNED);
    expect(a.kind).toBe("unservable");
    if (a.kind === "unservable") expect(a.retryable).toBe(false);
    expect(await src.declarationsFor(DESIGNED)).toEqual([]);
    expect(withheldSeen).toContain(DESIGNED);
  });

  it("does not remember a failed read, so the next ask reads again", async () => {
    const failing = { count: 1 };
    const { src } = await source({ failingReads: failing });
    const first = await src.jobsFor(PHARMA);
    expect(first).toMatchObject({ kind: "unservable", retryable: true });
    const second = await src.jobsFor(PHARMA);
    expect(second.kind).toBe("served");
  });

  it("reuses an answer within the TTL and sees a pack change after it, or at once when forgotten", async () => {
    let t = 0;
    const { src, rows } = await source({ ttlMs: 1000, now: () => t });
    expect((await src.declarationsFor(PHARMA)).map((j) => j.id)).toContain("erp-pharma-lot-expiry-alert");
    rows.set(PHARMA, assignment(PHARMA, "erp-pharma", "lapsed"));
    t = 500;
    expect((await src.declarationsFor(PHARMA)).map((j) => j.id)).toContain("erp-pharma-lot-expiry-alert");
    src.invalidate(PHARMA);
    expect((await src.declarationsFor(PHARMA)).map((j) => j.id)).not.toContain("erp-pharma-lot-expiry-alert");
    rows.set(PHARMA, assignment(PHARMA, "erp-pharma", "active"));
    t = 2000;
    expect((await src.declarationsFor(PHARMA)).map((j) => j.id)).toContain("erp-pharma-lot-expiry-alert");
  });

  it("serves nothing until handlers are registered", async () => {
    const { core, catalog } = await deployment();
    const resolver = buildTenantServingResolver({
      deploymentManifest: core,
      deploymentLineage: buildTenantManifestLineage({ slug: core.meta.slug, manifest: core }),
      catalog,
      assignments: { get: async () => null },
      designs: null,
    });
    const src = buildTenantJobSource({
      served: (t) => resolver.servedManifestFor(t),
      deploymentManifest: core,
      catalog,
      handledFor: (m) => new Set(erpJobCoverage(m, ["erp_admin"], COVERAGE_OPTIONS).handled),
      registered: () => new Map(),
    });
    expect(await src.declarationsFor(CORE)).toEqual([]);
  });

  it("explains every withheld reason", () => {
    for (const r of TENANT_JOB_WITHHELD_REASONS) expect(TENANT_JOB_WITHHELD_DETAIL[r].length).toBeGreaterThan(20);
  });
});

describe("surveySellablePackJobs — each sold pack's own jobs at boot (ADR-0541)", () => {
  it("names the pharma alerts as running for each company holding the pack", async () => {
    const { core, catalog } = await deployment();
    const registered = registeredFor([core, ...[...catalog.packs.values()].map((p) => p.manifest)]);
    const coverage = surveySellablePackJobs({
      catalog,
      handledFor: (m) => new Set(erpJobCoverage(m, ["erp_admin"], COVERAGE_OPTIONS).handled),
      registered,
      producibleEventNames: () => [],
      mountedProducers: ["cron_scheduler"],
      servedOnlyProducers: ["cron_scheduler"],
    });
    const pharma = coverage.find((c) => c.alias === "erp-pharma");
    expect(pharma?.added.length).toBe(9);
    expect([...(pharma?.survey.served ?? [])].sort()).toEqual(PHARMA_SERVED);
    expect(pharma?.survey.unservable.length).toBe(3);
    const lines = formatPackJobCoverage(coverage);
    expect(lines.find((l) => l.startsWith("erp-pharma "))).toContain("6 run for each company holding it");
    // A pack whose own jobs nothing here handles still gets a line saying none of them run.
    expect(lines.find((l) => l.startsWith("erp-retail "))).toContain("0 run for each company holding it");
  });

  it("says no pack job runs when no producer is mounted", async () => {
    const { core, catalog } = await deployment();
    const coverage = surveySellablePackJobs({
      catalog,
      handledFor: (m) => new Set(erpJobCoverage(m, ["erp_admin"], COVERAGE_OPTIONS).handled),
      registered: registeredFor([core, ...[...catalog.packs.values()].map((p) => p.manifest)]),
      producibleEventNames: () => [],
      mountedProducers: [],
      servedOnlyProducers: [],
    });
    expect(coverage.find((c) => c.alias === "erp-pharma")?.survey.served).toEqual([]);
  });
});
