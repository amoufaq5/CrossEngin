import type { JobDeclaration } from "@crossengin/jobs";
import type { Manifest } from "@crossengin/kernel/manifest";
import { TENANT_LIFECYCLE_STATES } from "@crossengin/tenant-lifecycle";
import { JOB_CLAIM_EXCLUDED_TENANT_STATUSES } from "@crossengin/workflow-runtime-pg";
import { describe, expect, it } from "vitest";

import { ERP_KNOWN_JOB_IDS, erpJobCoverage, unionErpJobCoverage } from "./erp-job-handlers.js";
import {
  buildIndustryPackCatalog,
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
import { buildTenantServingResolver } from "./tenant-serving.js";
import {
  buildTenantJobSource,
  compareJobDeclaration,
  formatConfinedJobClaimLine,
  formatDesignJobReport,
  formatPackJobCoverage,
  formatUnservableJobFinding,
  reportDesignJobs,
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
const PHARMA_SERVED = [
  ...PHARMA_ALERTS,
  "erp-pharma-lot-balance-reconciliation",
  "erp-pharma-pv-deadlines",
].sort();
const COVERAGE_OPTIONS = {
  segregationOfDuties: false,
  fxRatesSources: [],
  einvoicing: false,
} as const;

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

function assignment(
  tenantId: string,
  pack: string,
  status: IndustryPackAssignment["status"],
): IndustryPackAssignment {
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
  const union = unionErpJobCoverage(
    manifests.map((m) => erpJobCoverage(m, ["erp_admin"], COVERAGE_OPTIONS)),
  );
  const out = new Map<string, JobDeclaration>();
  for (const m of manifests)
    for (const j of Object.values(m.jobs ?? {})) if (union.handled.includes(j.id)) out.set(j.id, j);
  return out;
}

async function source(
  opts: {
    pharmaStatus?: IndustryPackAssignment["status"];
    design?: Record<string, unknown> | null;
    ttlMs?: number;
    now?: () => number;
    failingReads?: { count: number };
  } = {},
) {
  const { core, catalog } = await deployment();
  const rows = new Map<string, IndustryPackAssignment>([
    [PHARMA, assignment(PHARMA, "erp-pharma", opts.pharmaStatus ?? "active")],
  ]);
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
    runnableJobsOf: () => [],
  });
  const registered = registeredFor([core, ...[...catalog.packs.values()].map((p) => p.manifest)]);
  const withheldSeen: string[] = [];
  const src = buildTenantJobSource({
    served: (t) => resolver.servedManifestFor(t),
    deploymentManifest: core,
    catalog,
    handledFor: (m) => new Set(erpJobCoverage(m, ["erp_admin"], COVERAGE_OPTIONS).handled),
    registered: () => registered,
    knownJobIds: ERP_KNOWN_JOB_IDS,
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
    for (const id of PHARMA_ALERTS)
      expect(a.withheld).toContainEqual({ jobId: id, reason: "pack_lapsed" });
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

  it("runs a design's job on the design's own schedule and retry policy (ADR-0548)", async () => {
    const { core } = await deployment();
    const original = core.jobs!["erp-core-overdue-invoice-reminder"]!;
    const own = {
      ...original,
      description: `${original.description} (ours)`,
      trigger: { kind: "scheduled", cron: "*/5 * * * *", timezone: "Asia/Dubai" },
      retry: { maxAttempts: 7 },
    };
    const design = designOver(core, { "erp-core-overdue-invoice-reminder": own });
    const { src } = await source({ design });
    const a = await src.jobsFor(DESIGNED);
    if (a.kind !== "served") throw new Error("expected served");
    expect(a.source).toBe("design");
    expect(a.withheld.map((w) => w.jobId)).not.toContain("erp-core-overdue-invoice-reminder");
    expect(a.adapted).toContainEqual({
      jobId: "erp-core-overdue-invoice-reminder",
      adapted: ["description", "retry", "trigger.cron", "trigger.timezone"].sort(),
    });
    const ran = a.jobs.find((j) => j.id === "erp-core-overdue-invoice-reminder");
    expect(ran?.trigger).toEqual({
      kind: "scheduled",
      cron: "*/5 * * * *",
      timezone: "Asia/Dubai",
    });
    // What each run is governed by is the design's declaration, and another company keeps the registered one.
    expect(
      (await src.declarationFor(DESIGNED, "erp-core-overdue-invoice-reminder"))?.retry,
    ).toEqual({ maxAttempts: 7 });
    expect((await src.declarationFor(CORE, "erp-core-overdue-invoice-reminder"))?.retry).toEqual(
      original.retry,
    );
    expect(await src.declarationFor(CORE, "erp-pharma-lot-expiry-alert")).toBeNull();
  });

  it("withholds a design's job that changes its trigger, a lowered data class, and an invented id", async () => {
    const { core } = await deployment();
    const overdue = core.jobs!["erp-core-overdue-invoice-reminder"]!;
    const s2i = core.jobs!["erp-core-sales-order-to-invoice"]!;
    const design = designOver(core, {
      "erp-core-overdue-invoice-reminder": {
        ...overdue,
        trigger: { kind: "event", eventName: "invoice.sent" },
      },
      "erp-core-sales-order-to-invoice": { ...s2i, inputDataClass: "public" },
      "acme-nightly-export": { ...overdue, id: "acme-nightly-export", name: "Nightly export" },
    });
    const { src } = await source({ design });
    const a = await src.jobsFor(DESIGNED);
    if (a.kind !== "served") throw new Error("expected served");
    expect(a.withheld).toContainEqual({
      jobId: "erp-core-overdue-invoice-reminder",
      reason: "trigger_differs",
    });
    expect(a.withheld).toContainEqual({
      jobId: "erp-core-sales-order-to-invoice",
      reason: "data_class_lowered",
    });
    expect(a.withheld).toContainEqual({ jobId: "acme-nightly-export", reason: "unknown_job" });
    const admission = await src.admits(DESIGNED, "acme-nightly-export");
    expect(admission.kind === "not_served" && admission.reason).toContain(
      "names its work by id alone",
    );
  });

  it("answers unservable for a design that cannot resolve, and runs nothing for it", async () => {
    const { src, withheldSeen } = await source({
      design: { manifestVersion: "1.0", meta: { slug: "x" } },
    });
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
    expect((await src.declarationsFor(PHARMA)).map((j) => j.id)).toContain(
      "erp-pharma-lot-expiry-alert",
    );
    rows.set(PHARMA, assignment(PHARMA, "erp-pharma", "lapsed"));
    t = 500;
    expect((await src.declarationsFor(PHARMA)).map((j) => j.id)).toContain(
      "erp-pharma-lot-expiry-alert",
    );
    src.invalidate(PHARMA);
    expect((await src.declarationsFor(PHARMA)).map((j) => j.id)).not.toContain(
      "erp-pharma-lot-expiry-alert",
    );
    rows.set(PHARMA, assignment(PHARMA, "erp-pharma", "active"));
    t = 2000;
    expect((await src.declarationsFor(PHARMA)).map((j) => j.id)).toContain(
      "erp-pharma-lot-expiry-alert",
    );
  });

  it("serves nothing until handlers are registered", async () => {
    const { core, catalog } = await deployment();
    const resolver = buildTenantServingResolver({
      deploymentManifest: core,
      deploymentLineage: buildTenantManifestLineage({ slug: core.meta.slug, manifest: core }),
      catalog,
      assignments: { get: async () => null },
      designs: null,
      runnableJobsOf: () => [],
    });
    const src = buildTenantJobSource({
      served: (t) => resolver.servedManifestFor(t),
      deploymentManifest: core,
      catalog,
      handledFor: (m) => new Set(erpJobCoverage(m, ["erp_admin"], COVERAGE_OPTIONS).handled),
      registered: () => new Map(),
      knownJobIds: ERP_KNOWN_JOB_IDS,
    });
    expect(await src.declarationsFor(CORE)).toEqual([]);
  });

  it("explains every withheld reason", () => {
    for (const r of TENANT_JOB_WITHHELD_REASONS)
      expect(TENANT_JOB_WITHHELD_DETAIL[r].length).toBeGreaterThan(20);
  });
});

function designOver(core: Manifest, jobs: Record<string, unknown>): Record<string, unknown> {
  return {
    ...core,
    meta: { ...core.meta, slug: "acme/erp", name: "Acme", extends: [core.meta.slug] },
    entities: [],
    jobs,
  } as unknown as Record<string, unknown>;
}

describe("compareJobDeclaration — what a company may change about a job (ADR-0548)", () => {
  const base: JobDeclaration = {
    id: "x-sweep",
    name: "Sweep",
    trigger: { kind: "scheduled", cron: "0 6 * * *", timezone: "UTC" },
    onFailure: { strategy: "dead-letter" },
    idempotent: true,
    inputDataClass: "internal",
    outputDataClass: "internal",
  };

  it("runs an identical declaration with nothing adapted", () => {
    expect(compareJobDeclaration(base, { ...base })).toEqual({ kind: "runs", adapted: [] });
  });

  it("honours schedule, governance, claim limits, invoke roles and a raised data class (ADR-0554)", () => {
    const c = compareJobDeclaration(base, {
      ...base,
      trigger: { kind: "scheduled", cron: "0 7 * * *" },
      onFailure: { strategy: "swallow-and-log" },
      concurrency: { limit: 2, key: "event.data.tenant_id" },
      invokeRoles: ["boss"],
      outputDataClass: "pii",
    });
    expect(c).toEqual({
      kind: "runs",
      adapted: [
        "concurrency",
        "invokeRoles",
        "onFailure",
        "outputDataClass",
        "trigger.cron",
        "trigger.timezone",
      ].sort(),
    });
  });

  it("withholds a changed event, action or trigger kind, and names the field", () => {
    const ev: JobDeclaration = { ...base, trigger: { kind: "event", eventName: "invoice.sent" } };
    expect(
      compareJobDeclaration(ev, { ...ev, trigger: { kind: "event", eventName: "invoice.paid" } }),
    ).toEqual({
      kind: "withheld",
      reason: "trigger_differs",
      fields: ["trigger.eventName"],
    });
    const inv: JobDeclaration = { ...base, trigger: { kind: "userInvoked", action: "run" } };
    expect(
      compareJobDeclaration(inv, { ...inv, trigger: { kind: "userInvoked", action: "go" } }),
    ).toMatchObject({
      reason: "trigger_differs",
      fields: ["trigger.action"],
    });
    expect(compareJobDeclaration(base, ev)).toMatchObject({
      reason: "trigger_differs",
      fields: ["trigger.kind"],
    });
    const delayed: JobDeclaration = {
      ...base,
      trigger: { kind: "delayed", afterEvent: "a.b", delay: "PT5M" },
    };
    expect(
      compareJobDeclaration(delayed, {
        ...delayed,
        trigger: { kind: "delayed", afterEvent: "a.b", delay: "PT1H" },
      }),
    ).toEqual({
      kind: "runs",
      adapted: ["trigger.delay"],
    });
  });

  it("withholds a lowered data class", () => {
    expect(compareJobDeclaration({ ...base, inputDataClass: "pii" }, base)).toEqual({
      kind: "withheld",
      reason: "data_class_lowered",
      fields: ["inputDataClass"],
    });
  });
});

describe("reportDesignJobs — what a design does to its company's jobs (ADR-0548)", () => {
  it("reports only what the design contributes, with a sentence per job", async () => {
    const { core, catalog } = await deployment();
    const registered = registeredFor([core, ...[...catalog.packs.values()].map((p) => p.manifest)]);
    const overdue = core.jobs!["erp-core-overdue-invoice-reminder"]!;
    const resolved = {
      ...core,
      jobs: {
        ...core.jobs,
        "erp-core-overdue-invoice-reminder": {
          ...overdue,
          trigger: { kind: "scheduled", cron: "0 4 * * *", timezone: "UTC" },
        },
        "acme-nightly-export": { ...overdue, id: "acme-nightly-export" },
      },
    } as Manifest;
    const report = reportDesignJobs({
      manifest: resolved,
      parent: core,
      deploymentManifest: core,
      lapsed: false,
      handledFor: (m) => new Set(erpJobCoverage(m, ["erp_admin"], COVERAGE_OPTIONS).handled),
      registered,
      knownJobIds: ERP_KNOWN_JOB_IDS,
      declinedFor: () => null,
    });
    expect(report.runs).toEqual([
      { jobId: "erp-core-overdue-invoice-reminder", adapted: ["trigger.cron"] },
    ]);
    expect(report.withheld.map((w) => [w.jobId, w.reason])).toEqual([
      ["acme-nightly-export", "unknown_job"],
    ]);
    const lines = formatDesignJobReport(report);
    expect(lines).toContain("erp-core-overdue-invoice-reminder runs on its own trigger.cron");
    expect(
      lines.find((l) => l.startsWith("acme-nightly-export will not run (unknown_job)")),
    ).toBeDefined();
    // The inherited jobs the design does not touch — including ones this binary declines — are not its to report.
    expect(report.withheld.map((w) => w.jobId)).not.toContain("erp-core-payment-gateway-sync");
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
    expect(lines.find((l) => l.startsWith("erp-pharma "))).toContain(
      "6 run for each company holding it",
    );
    // Retail's low-stock reminder reads core entities erp_admin is granted, so it runs (ADR-0604).
    expect(lines.find((l) => l.startsWith("erp-retail "))).toContain(
      "1 run for each company holding it",
    );
    // A pack whose own jobs this actor role cannot reach still gets a line saying none of them run:
    // construction's milestone reminder reads entities only that pack's own roles are granted.
    expect(lines.find((l) => l.startsWith("erp-construction "))).toContain(
      "0 run for each company holding it",
    );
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

describe("a pack job this binary declines on purpose (ADR-0622)", () => {
  it("prints the pharma track-and-trace reporting jobs with their reason, not as a missing handler", async () => {
    const { core, catalog } = await deployment();
    const coverage = surveySellablePackJobs({
      catalog,
      handledFor: (m) => new Set(erpJobCoverage(m, ["erp_admin"], COVERAGE_OPTIONS).handled),
      registered: registeredFor([core, ...[...catalog.packs.values()].map((p) => p.manifest)]),
      producibleEventNames: () => [],
      mountedProducers: ["cron_scheduler"],
      servedOnlyProducers: ["cron_scheduler"],
      declinedFor: (m, jobId) =>
        erpJobCoverage(m, ["erp_admin"], COVERAGE_OPTIONS).declined.find((d) => d.jobId === jobId)
          ?.reason ?? null,
    });
    const pharma = coverage.find((c) => c.alias === "erp-pharma")!;
    const lines = pharma.survey.findings.map((f) => formatUnservableJobFinding(f, pharma.declined));
    for (const id of [
      "erp-pharma-rsd-reporting",
      "erp-pharma-tatmeen-reporting",
      "erp-pharma-eda-reporting",
    ]) {
      const line = lines.find((l) => l.startsWith(`${id} `));
      expect(line, id).toContain("declined by this binary, not a missing handler");
      expect(line, id).toContain("--track-trace");
      expect(line, id).not.toContain("registering");
    }
  });

  it("falls back to the survey's own sentence for a job nobody declined", () => {
    expect(
      formatUnservableJobFinding(
        { jobId: "x", verdict: "handler_missing", detail: "no handler" },
        new Map(),
      ),
    ).toBe("x (handler_missing): no handler");
  });
});

describe("the confined job claim's boot line (ADR-0586)", () => {
  it("names exactly the statuses the claim visits, derived from its own exclusion set", () => {
    const line = formatConfinedJobClaimLine("crossengin_app");
    // ADR-0440's clause said "non-deleted tenant" after the claim's behaviour had moved on; the
    // sentence is now built from the claim's constants, so it cannot say it again.
    expect(line).not.toContain("non-deleted");
    // ADR-0611 retired the savepoint-per-tenant claim; the line said so until ADR-0623.
    expect(line).not.toContain("savepoint");
    expect(line).toContain("each in its own transaction");
    expect(line).toContain("'crossengin_app'");
    expect(line).toContain("A suspended, archived or pending_deletion tenant is still claimed");
    expect(line).toContain("a deleted tenant is not visited");
    const excluded: readonly string[] = JOB_CLAIM_EXCLUDED_TENANT_STATUSES;
    for (const status of TENANT_LIFECYCLE_STATES) {
      if (status === "active") continue;
      // Each inactive status appears exactly once, on the side of the sentence the claim puts it.
      const claimedClause = line.slice(line.indexOf(" A "), line.indexOf("still claimed,"));
      expect(claimedClause.includes(status), status).toBe(!excluded.includes(status));
    }
  });
});
