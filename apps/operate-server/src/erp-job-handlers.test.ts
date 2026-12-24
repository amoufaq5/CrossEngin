import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Manifest } from "@crossengin/kernel";
import {
  compileOperateServer,
  routeFromSpec,
  InMemoryEntityStore,
  InMemorySettingsStore,
  NO_TENANT_REGISTRY_STANDING,
  type EntityRecord,
  type EntityWriteAuditEvent,
  type TenantStandingReader,
} from "@crossengin/operate-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import type {
  JobHandlerContext,
  JobHandlerProvider,
  JobHandlerResult,
} from "@crossengin/workflow-runtime-pg";
import { describe, expect, it } from "vitest";

import {
  buildErpJobProviders,
  DEPRECIATION_CATCH_UP_PERIODS,
  depreciationCatchUpWindow,
  depreciationPeriod,
  depreciationPeriodFromKey,
  depreciationPeriodsDue,
  JOB_READ_CEILING,
  lotReconciliationWindow,
  ERP_JOB_ABSENCES,
  ERP_JOB_HANDLER_IDS,
  ERP_JOB_SOURCE_ABSENCES,
  erpJobCoverage,
  unionErpJobCoverage,
  renderUnits,
  straightLineCharge,
  units,
  type JobAccessResolver,
} from "./erp-job-handlers.js";
import {
  composeUsdPegs,
  FxRatesUnavailable,
  parseEcbDaily,
  parseOpenExchangeRates,
  type FxRatesPlan,
  type FxRatesSource,
} from "./fx-rates.js";
import { loadBuiltinPack } from "./manifest-source.js";
import { automationNoticeContent, type NoticeRecorder } from "./automation-notices.js";
import type { DispatchInput } from "./notification-store.js";

/** Every company is served every job: the per-company admission has its own tests (ADR-0541). */
const SERVED_EVERYWHERE = async (): Promise<{ readonly kind: "served" }> => ({ kind: "served" });

const TENANT = "11111111-1111-4111-8111-111111111111";
const FIRE = "2026-03-01T01:00:00.000Z";

function harness(
  opts: {
    roles?: readonly string[];
    manifest?: Manifest;
    segregationOfDuties?: boolean;
    tenantStanding?: TenantStandingReader;
    fxRates?: FxRatesSource | FxRatesPlan | null;
    notices?: NoticeRecorder | null;
  } = {},
) {
  const manifest = opts.manifest ?? buildErpCorePack();
  const store = new InMemoryEntityStore();
  const settings = new InMemorySettingsStore();
  const audited: EntityWriteAuditEvent[] = [];
  const compiled = compileOperateServer(manifest, {
    store,
    settingsStore: settings,
    principalRoles: (p: ResolvedPrincipal | null) => ({
      primaryRole: p?.grantedScopes[0] ?? "anonymous",
      secondaryRoles: p?.grantedScopes.slice(1) ?? [],
    }),
    entityAudit: { record: async (e) => void audited.push(e) },
    clock: { now: () => new Date(FIRE) },
    segregationOfDuties: opts.segregationOfDuties ?? false,
  });
  const given = opts.fxRates ?? null;
  const fxRates: FxRatesPlan | null =
    given === null ? null : "latest" in given ? { sources: [given], pegs: new Map() } : given;
  const coverage = erpJobCoverage(manifest, opts.roles ?? ["erp_admin"], {
    segregationOfDuties: opts.segregationOfDuties ?? false,
    fxRatesSources: fxRates === null ? [] : fxRates.sources.map((x) => x.name),
  });
  const resolveAccess: JobAccessResolver = async () => ({
    kind: "access",
    access: compiled.systemEntityAccess,
  });
  const providers = buildErpJobProviders({
    admits: SERVED_EVERYWHERE,
    coverage,
    resolveAccess,
    tenantStanding: opts.tenantStanding ?? NO_TENANT_REGISTRY_STANDING,
    settings,
    fxRates,
    notices: opts.notices ?? null,
    now: () => new Date(FIRE),
  });
  const seed = (entity: string, record: EntityRecord): Promise<EntityRecord> =>
    store.create(TENANT, entity, { created_at: FIRE, updated_at: FIRE, ...record });
  const run = (
    jobId: string,
    extra: Partial<JobHandlerContext> = {},
  ): Promise<JobHandlerResult> => {
    const provider = providers.find(
      (p): p is Extract<JobHandlerProvider, { serves: "job" }> =>
        p.serves === "job" && p.jobId === jobId,
    );
    if (provider === undefined) throw new Error(`no provider for ${jobId}`);
    return provider.handler({
      runId: "run-1",
      tenantId: TENANT,
      jobDefinitionId: jobId,
      jobKind: "scheduled",
      attempts: 1,
      trigger: { kind: "scheduled", cron: "0 1 1 * *", fireAt: FIRE },
      input: {},
      signal: new AbortController().signal,
      ...extra,
    });
  };
  return { manifest, store, settings, audited, compiled, coverage, providers, seed, run };
}

describe("erpJobCoverage", () => {
  it("serves the six erp-core jobs whose work the shipped entities express, and names why for the other nine", () => {
    const { coverage } = harness();
    // The pharma pack's ids (ADR-0533) are declared by `erp-pharma`, not by core, and each industry
    // pack's reminder (ADR-0604) by its own pack.
    const core = (id: string): boolean => id.startsWith("erp-core-");
    expect([...coverage.handled].sort()).toEqual(
      ERP_JOB_HANDLER_IDS.filter((id) => core(id) && ERP_JOB_SOURCE_ABSENCES[id] === undefined),
    );
    // Five until ADR-0565 added the activity due reminder; seven since ADR-0564 added the talent-pool
    // expiry sweep.
    expect(coverage.handled).toHaveLength(7);
    expect(coverage.declined.map((d) => d.jobId).sort()).toEqual(
      [...Object.keys(ERP_JOB_ABSENCES), ...Object.keys(ERP_JOB_SOURCE_ABSENCES)]
        .filter(core)
        .sort(),
    );
    expect(coverage.declined).toHaveLength(9);
    expect(coverage.declined.find((d) => d.jobId === "erp-core-fx-rate-refresh")?.reason).toMatch(
      /--fx-rates-source ecb/,
    );
    for (const d of coverage.declined) expect(d.reason.length).toBeGreaterThan(20);
  });

  it("says where a served handler does less than its declaration promises", () => {
    const { coverage } = harness();
    expect(coverage.partial.map((p) => p.jobId).sort()).toEqual([
      "erp-core-depreciation-run",
      "erp-core-overdue-invoice-reminder",
      "erp-core-sales-order-to-invoice",
      "erp-core-work-order-completion",
    ]);
    expect(
      coverage.partial.find((p) => p.jobId === "erp-core-overdue-invoice-reminder")?.reason,
    ).toMatch(/NOT sent/);
    expect(
      coverage.partial.find((p) => p.jobId === "erp-core-sales-order-to-invoice")?.reason,
    ).toMatch(/defaultPaymentTermsDays.*payment_terms_unconfigured/);
  });

  it("serves nothing when the actor role is not one the manifest declares, and says so per job", () => {
    const { coverage, providers } = harness({ roles: ["ghost_role"] });
    expect(coverage.handled).toEqual([]);
    expect(providers).toHaveLength(0);
    const roleRefusals = coverage.declined.filter((d) => /--job-actor-role/.test(d.reason));
    expect(roleRefusals).toHaveLength(7);
  });

  it("declines a handler by name when a pack replaces the entity it needs", async () => {
    const construction = await loadBuiltinPack("erp-construction");
    const coverage = erpJobCoverage(construction, ["erp_admin"], {
      segregationOfDuties: false,
      fxRatesSources: [],
    });
    const wo = coverage.declined.find((d) => d.jobId === "erp-core-work-order-completion");
    expect(wo?.reason).toMatch(/WorkOrder\.(completed_quantity|bom_id)/);
    expect(coverage.handled).not.toContain("erp-core-work-order-completion");
  });
});

// ── pack-erp-pharma (ADR-0533) ──
describe("erpJobCoverage over the pharma pack", () => {
  it("serves the four alerts and declines the three track-and-trace reports by name", async () => {
    const pharma = await loadBuiltinPack("erp-pharma");
    const coverage = erpJobCoverage(pharma, ["erp_admin"], {
      segregationOfDuties: false,
      fxRatesSources: [],
    });
    for (const id of [
      "erp-pharma-lot-expiry-alert",
      "erp-pharma-licence-expiry-alert",
      "erp-pharma-registration-expiry-alert",
      "erp-pharma-recall-follow-up",
    ]) {
      expect(coverage.handled).toContain(id);
    }
    for (const [id, scheme] of [
      ["erp-pharma-rsd-reporting", /RSD/],
      ["erp-pharma-tatmeen-reporting", /Tatmeen/],
      ["erp-pharma-eda-reporting", /EDA|Egypt/],
    ] as const) {
      expect(coverage.handled).not.toContain(id);
      expect(coverage.declined.find((d) => d.jobId === id)?.reason).toMatch(scheme);
    }
  });

  it("counts released batches near expiry and quarantined batches past it, writing nothing", async () => {
    const h = harness({ manifest: await loadBuiltinPack("erp-pharma") });
    await h.seed("PharmaLot", {
      id: "lot-soon",
      item_id: "i1",
      lot_number: "A",
      expires_on: "2026-04-15",
      qa_status: "released",
    });
    await h.seed("PharmaLot", {
      id: "lot-late",
      item_id: "i1",
      lot_number: "B",
      expires_on: "2027-12-31",
      qa_status: "released",
    });
    await h.seed("PharmaLot", {
      id: "lot-held",
      item_id: "i1",
      lot_number: "C",
      expires_on: "2026-01-31",
      qa_status: "quarantine",
    });
    expect(await h.run("erp-pharma-lot-expiry-alert")).toMatchObject({
      status: "completed",
      output: { released_expiring_within_90_days: 1, past_expiry_in_quarantine: 1 },
    });
    expect(h.audited).toHaveLength(0);
  });
});

// ── pharmacovigilance deadlines (ADR-0544) ──
describe("erp-pharma-pv-deadlines", () => {
  function ledger(): NoticeRecorder & { rows: DispatchInput[] } {
    const rows: DispatchInput[] = [];
    return {
      rows,
      record: async (d) => {
        if (rows.some((r) => r.idempotencyKey === d.idempotencyKey)) return false;
        rows.push(d);
        return true;
      },
    };
  }

  async function seeded(notices: NoticeRecorder | null) {
    const h = harness({ manifest: await loadBuiltinPack("erp-pharma"), notices });
    const kase = (id: string, over: EntityRecord) =>
      h.seed("SafetyCase", {
        id,
        case_number: id,
        case_kind: "adverse_event",
        country_of_occurrence: "SA",
        expectedness: "unknown",
        ...over,
      });
    // Serious SA case, nothing planned, day zero 2026-02-10 → SFDA 15 days → 2026-02-25: overdue.
    await kase("c1", { state: "received", day_zero: "2026-02-10", hospitalisation: true });
    // Serious AE case received yesterday → EDE 5 days → 2026-03-05: still pending.
    await kase("c2", {
      state: "triaged",
      day_zero: "2026-02-28",
      country_of_occurrence: "AE",
      life_threatening: true,
    });
    // A planned submission due tomorrow: due soon.
    await kase("c3", { state: "reviewed", day_zero: "2026-02-20" });
    await h.seed("SafetyCaseSubmission", {
      id: "s1",
      case_id: "c3",
      recipient_kind: "authority",
      authority: "sfda",
      due_on: "2026-03-02",
      state: "due",
    });
    // Reported, then reopened by a significant follow-up on 2026-02-01 → 15 days → 2026-02-16: overdue.
    await kase("c4", { state: "triaged", day_zero: "2026-01-05" });
    await h.seed("SafetyCaseSubmission", {
      id: "s2",
      case_id: "c4",
      recipient_kind: "authority",
      authority: "sfda",
      due_on: "2026-01-20",
      state: "submitted",
    });
    await h.seed("SafetyCaseFollowUp", {
      id: "f1",
      case_id: "c4",
      received_on: "2026-02-01",
      significant: true,
      information: "x",
    });
    // Reported and reopened with nothing new: no deadline to watch.
    await kase("c5", { state: "triaged", day_zero: "2026-01-05" });
    await h.seed("SafetyCaseSubmission", {
      id: "s3",
      case_id: "c5",
      recipient_kind: "authority",
      authority: "sfda",
      due_on: "2026-01-20",
      state: "acknowledged",
    });
    return h;
  }

  it("is served by the pharma pack", async () => {
    const coverage = erpJobCoverage(await loadBuiltinPack("erp-pharma"), ["erp_admin"], {
      segregationOfDuties: false,
      fxRatesSources: [],
    });
    expect(coverage.handled).toContain("erp-pharma-pv-deadlines");
  });

  it("raises a notice before and at a missed deadline, once, and writes no record", async () => {
    const notices = ledger();
    const h = await seeded(notices);
    const result = await h.run("erp-pharma-pv-deadlines");
    expect(result).toMatchObject({
      status: "completed",
      output: {
        submissions_due_soon: 1,
        unplanned_cases_overdue: 2,
        unplanned_cases_pending: 1,
        reopened_cases_without_new_information: 1,
        notices_raised: 5,
      },
    });
    expect(h.audited).toHaveLength(0);
    // Overdue reaches the officers and the administrators; due-soon the officers alone.
    const audiences = notices.rows
      .map((r) => `${(r.audienceJson as { kind: string }).kind}|${r.correlationId ?? ""}`)
      .sort();
    expect(audiences).toEqual([
      "role_in_tenant|due_soon:submission:s1:c3:2026-03-02",
      "role_in_tenant|overdue:case:c1:c1:2026-02-25",
      "role_in_tenant|overdue:case:c4:c4:2026-02-16",
      "tenant_admins|overdue:case:c1:c1:2026-02-25",
      "tenant_admins|overdue:case:c4:c4:2026-02-16",
    ]);
    // Nothing from the case reaches the ledger: ids and a date only.
    expect(JSON.stringify(notices.rows)).not.toMatch(/hospitalisation|adverse_event/);
    const shown = automationNoticeContent(
      notices.rows[0]!.templateId,
      notices.rows[0]!.correlationId ?? null,
      () => null,
    );
    expect(shown?.href).toMatch(/^\/pharmacovigilance\?case=c/);
    // A second run raises nothing new.
    const again = await h.run("erp-pharma-pv-deadlines");
    expect(again.status).toBe("completed");
    expect(again.status === "completed" ? again.output : null).not.toHaveProperty("notices_raised");
    expect(notices.rows).toHaveLength(5);
  });

  it("only counts when no notification store is configured", async () => {
    const h = await seeded(null);
    expect(await h.run("erp-pharma-pv-deadlines")).toMatchObject({
      status: "completed",
      output: { notices_not_configured: 3 },
    });
  });
});
// ── batch balance reconciliation (ADR-0549) ──
describe("erp-pharma-lot-balance-reconciliation", () => {
  function ledger(): NoticeRecorder & { rows: DispatchInput[] } {
    const rows: DispatchInput[] = [];
    return {
      rows,
      record: async (d) => {
        if (rows.some((r) => r.idempotencyKey === d.idempotencyKey)) return false;
        rows.push(d);
        return true;
      },
    };
  }

  async function drifted(notices: NoticeRecorder | null) {
    const h = harness({ manifest: await loadBuiltinPack("erp-pharma"), notices });
    await h.seed("Warehouse", { id: "w1", code: "W1", name: "Main" });
    await h.seed("PharmaLot", {
      id: "lot-a",
      item_id: "i1",
      lot_number: "A",
      expires_on: "2027-12-31",
      qa_status: "released",
    });
    await h.seed("PharmaLot", {
      id: "lot-b",
      item_id: "i1",
      lot_number: "B",
      expires_on: "2027-12-31",
      qa_status: "released",
    });
    // Batch A's stored balance says 5 on hand; nothing moved it, so the derived balance is 0.
    await h.seed("PharmaLotBalance", {
      id: "bal-a",
      pharma_lot_id: "lot-a",
      warehouse_id: "w1",
      lot_number: "A",
      expires_on: "2027-12-31",
      quantity_on_hand: "5.000",
      quantity_allocated: "0.000",
    });
    // Batch B's agrees with its (empty) movements.
    await h.seed("PharmaLotBalance", {
      id: "bal-b",
      pharma_lot_id: "lot-b",
      warehouse_id: "w1",
      lot_number: "B",
      expires_on: "2027-12-31",
      quantity_on_hand: "0.000",
      quantity_allocated: "0.000",
    });
    return h;
  }

  it("is served by the pharma pack", async () => {
    const coverage = erpJobCoverage(await loadBuiltinPack("erp-pharma"), ["erp_admin"], {
      segregationOfDuties: false,
      fxRatesSources: [],
    });
    expect(coverage.handled).toContain("erp-pharma-lot-balance-reconciliation");
  });

  it("names a disagreeing batch to the stock and quality roles once, and never rewrites the balance", async () => {
    const notices = ledger();
    const h = await drifted(notices);
    const result = await h.run("erp-pharma-lot-balance-reconciliation");
    expect(result).toMatchObject({
      status: "completed",
      output: {
        lots_total: 2,
        lots_checked: 2,
        pairs_checked: 2,
        pairs_agree: 1,
        pairs_disagree: 1,
        notices_raised: 2,
      },
    });
    expect(result.status === "completed" ? result.output : null).not.toHaveProperty(
      "lots_not_checked_this_run",
      1,
    );
    expect(h.audited).toHaveLength(0);
    expect((await h.store.get(TENANT, "PharmaLotBalance", "bal-a"))?.["quantity_on_hand"]).toBe(
      "5.000",
    );
    expect(
      notices.rows.map((r) => (r.audienceJson as { roleSlug?: string }).roleSlug).sort(),
    ).toEqual(["inventory_manager", "qualified_person"]);
    const shown = automationNoticeContent(
      notices.rows[0]!.templateId,
      notices.rows[0]!.correlationId ?? null,
      () => null,
    );
    expect(shown?.title).toMatch(/1 batch balance/);
    expect(shown?.href).toBe("/pharma");
    // The same disagreement is not raised twice.
    expect(await h.run("erp-pharma-lot-balance-reconciliation")).toMatchObject({
      status: "completed",
      output: { pairs_disagree: 1 },
    });
    expect(notices.rows).toHaveLength(2);
  });

  it("only counts when no notification store is configured", async () => {
    const h = await drifted(null);
    expect(await h.run("erp-pharma-lot-balance-reconciliation")).toMatchObject({
      status: "completed",
      output: { pairs_disagree: 1, notices_not_configured: 1 },
    });
  });

  it("checks at most one window a run, moving on each day so every batch is reached", () => {
    const ids = Array.from({ length: 1201 }, (_, i) => `lot-${String(i).padStart(4, "0")}`);
    const seen = new Set<string>();
    for (let day = 0; day < 3; day++) {
      const window = lotReconciliationWindow(ids, new Date(Date.UTC(2026, 0, 1 + day)), 500);
      expect(window.length).toBeLessThanOrEqual(500);
      for (const id of window) seen.add(id);
    }
    expect(seen.size).toBe(1201);
    expect(lotReconciliationWindow(["b", "a"], new Date(0), 500)).toEqual(["a", "b"]);
  });
});
// ── end pack-erp-pharma ──

describe("erpJobCoverage under --segregation-of-duties", () => {
  it("declines the job that would fire an approve-class transition itself, drafting nothing", () => {
    const { coverage, providers } = harness({ segregationOfDuties: true });
    expect(coverage.handled).not.toContain("erp-core-depreciation-run");
    expect(providers.map((p) => (p.serves === "job" ? p.jobId : ""))).not.toContain(
      "erp-core-depreciation-run",
    );
    const declined = coverage.declined.find((d) => d.jobId === "erp-core-depreciation-run");
    expect(declined?.reason).toMatch(/--segregation-of-duties refuses JournalEntry\.post/);
  });

  it("serves the jobs whose output a person approves, and says that a person cannot approve it", () => {
    const { coverage } = harness({ segregationOfDuties: true });
    expect([...coverage.handled].sort()).toEqual([
      "erp-core-activity-due-reminder",
      "erp-core-inventory-reorder",
      "erp-core-overdue-invoice-reminder",
      "erp-core-sales-order-to-invoice",
      "erp-core-talent-pool-expiry",
      "erp-core-work-order-completion",
    ]);
    const reorder = coverage.partial.find((p) => p.jobId === "erp-core-inventory-reorder");
    expect(reorder?.reason).toMatch(/PurchaseOrder\.approve refuses them for every person/);
    const invoice = coverage.partial.find((p) => p.jobId === "erp-core-sales-order-to-invoice");
    expect(invoice?.reason).toMatch(/Invoice\.mark_paid/);
    // Off, neither sentence is said: the rule it describes is not in force.
    const off = harness().coverage;
    expect(off.handled).toContain("erp-core-depreciation-run");
    expect(off.partial.map((p) => p.reason).join(" ")).not.toMatch(/segregation-of-duties/);
  });

  it("is right that a person cannot approve what a job drafted: the reorder PO cannot be approved", async () => {
    // The sentence above is a claim about the maker-checker rule, so it is pinned against the rule
    // rather than restated: a person holding every grant, firing `approve` on a job-drafted PO.
    const h = harness({ segregationOfDuties: true });
    const item = await h.seed("Item", {
      sku: "SKU-1",
      name: "Bolt",
      item_type: "stock",
      unit_of_measure: "each",
      tracking: "none",
      currency: "USD",
      status: "active",
      reorder_point: "10.000",
      reorder_quantity: "50.000",
    });
    const old = await h.seed("PurchaseOrder", {
      po_number: "PO-OLD",
      vendor_id: "v1",
      state: "closed",
      order_date: "2025-12-01",
      currency: "EUR",
      subtotal: "0",
      tax_total: "0",
      total: "0",
    });
    await h.seed("PurchaseOrderLine", {
      purchase_order_id: old["id"],
      item_id: item["id"],
      quantity: "1.000",
      unit_price: "2.5000",
      received_quantity: "1.000",
      line_total: "2.50",
    });
    expect(await h.run("erp-core-inventory-reorder")).toMatchObject({ status: "completed" });
    const draft = (
      await h.store.listPage(TENANT, "PurchaseOrder", {
        filters: [{ field: "state", value: "draft" }],
        sort: [],
        limit: 10,
        cursor: null,
      })
    ).records[0]!;
    const person = h.compiled.systemEntityAccess.forTenant(TENANT, {
      roles: ["erp_admin"],
      origin: { kind: "job", jobId: "x", runId: "y" },
      standing: NO_TENANT_REGISTRY_STANDING,
    });
    expect(await person.transition("PurchaseOrder", draft["id"] as string, "submit")).toMatchObject(
      { kind: "written" },
    );
    const spec = h.compiled.routeSpecs.find(
      (s) => s.entity === "PurchaseOrder" && s.transition?.name === "approve",
    )!;
    const out = await h.compiled.handlers.resolve(spec.operationId)!({
      request: {
        id: "r",
        receivedAt: FIRE,
        method: "POST",
        path: "/",
        query: {},
        headers: {},
        host: "h",
        scheme: "http",
        bodyBytes: 0,
        bodySha256: null,
        clientIp: "127.0.0.1",
        forwardedFor: [],
        forwardedProto: null,
        forwardedHost: null,
        userAgent: null,
        tlsVersion: null,
        tlsCipher: null,
        clientCertSha256: null,
        correlationId: null,
        traceparent: null,
        tenantHint: null,
        edgeRegion: null,
      },
      route: routeFromSpec(spec),
      principal: {
        principalId: "22222222-2222-4222-8222-222222222222",
        tenantId: TENANT,
        principalKind: "user",
        authScheme: "bearer_jwt",
        grantedScopes: ["erp_admin"],
        mfaProofAgeSeconds: null,
        resolvedAt: FIRE,
      },
      params: { id: draft["id"] as string },
      parsedBody: null,
    });
    expect(out.status).toBe(422);
    expect(out.kind === "json" ? (out.body as { error?: string }).error : null).toBe(
      "maker_checker_unverifiable",
    );
  });
});

describe("decimal helpers", () => {
  it("rounds half away from zero at the requested scale and renders padded", () => {
    expect(units("10.005", 2)).toBe(1001n);
    expect(units("10", 3)).toBe(10000n);
    expect(units(null, 2)).toBeNull();
    expect(units("abc", 2)).toBeNull();
    expect(renderUnits(5n, 2)).toBe("0.05");
    expect(renderUnits(-1250n, 2)).toBe("-12.50");
  });
});

describe("straight-line depreciation", () => {
  it("charges from the first full month for exactly the asset's life, summing to the depreciable amount", () => {
    const base = { acquisitionDate: "2026-01-15", cost: 100_000n, salvage: 0n, lifeMonths: 3 };
    const charges = [2, 3, 4, 5].map((month) => straightLineCharge({ ...base, year: 2026, month }));
    expect(charges).toEqual([33_333n, 33_333n, 33_334n, null]);
    expect(straightLineCharge({ ...base, year: 2026, month: 1 })).toBeNull();
  });

  it("never charges more than is left, and nothing once salvage is reached", () => {
    expect(
      straightLineCharge({
        acquisitionDate: "2025-12-01",
        cost: 7n,
        salvage: 0n,
        lifeMonths: 4,
        year: 2026,
        month: 4,
      }),
    ).toBe(1n);
    expect(
      straightLineCharge({
        acquisitionDate: "2025-12-01",
        cost: 500n,
        salvage: 500n,
        lifeMonths: 4,
        year: 2026,
        month: 1,
      }),
    ).toBeNull();
  });

  it("depreciates the month before the run, ending on that month's last day", () => {
    expect(depreciationPeriod(new Date("2026-03-01T01:00:00Z"))).toMatchObject({
      key: "2026-02",
      endDate: "2026-02-28",
    });
    expect(depreciationPeriod(new Date("2026-01-01T01:00:00Z"))).toMatchObject({
      key: "2025-12",
      endDate: "2025-12-31",
    });
  });
});

describe("talent pool expiry (ADR-0564)", () => {
  it("anonymises pooled candidates whose consent has lapsed, with their applications, and reports how many", async () => {
    const h = harness();
    const lapsed = await h.seed("Candidate", {
      given_name: "Mona",
      family_name: "Saleh",
      email: "mona@example.com",
      phone: "+971501234567",
      cv_text: "forklift",
      pool_status: "pooled",
      pool_consent: true,
      pool_consent_expires_on: "2026-02-28",
    });
    const current = await h.seed("Candidate", {
      given_name: "Omar",
      family_name: "Aziz",
      email: "omar@example.com",
      pool_status: "pooled",
      pool_consent: true,
      pool_consent_expires_on: "2026-09-01",
    });
    const opening = await h.seed("JobOpening", {
      title: "Driver",
      status: "open",
      employment_type: "full_time",
    });
    const app = await h.seed("JobApplication", {
      opening_id: opening["id"],
      candidate_id: lapsed["id"],
      stage: "talent_pool",
      source: "careers_page",
      cv_text: "forklift",
      cover_letter: "hello",
      consent_to_process: true,
    });
    const result = await h.run("erp-core-talent-pool-expiry");
    expect(result).toEqual({ status: "completed", output: { anonymised: 1, examined: 1 } });
    const gone = await h.store.get(TENANT, "Candidate", lapsed["id"] as string);
    expect(gone).toMatchObject({
      pool_status: "anonymised",
      given_name: "Anonymised",
      pool_consent: false,
    });
    expect([gone?.["email"] ?? null, gone?.["phone"] ?? null, gone?.["cv_text"] ?? null]).toEqual([
      null,
      null,
      null,
    ]);
    const appAfter = await h.store.get(TENANT, "JobApplication", app["id"] as string);
    expect([appAfter?.["cv_text"] ?? null, appAfter?.["cover_letter"] ?? null]).toEqual([
      null,
      null,
    ]);
    expect((await h.store.get(TENANT, "Candidate", current["id"] as string))?.["pool_status"]).toBe(
      "pooled",
    );
    expect(await h.run("erp-core-talent-pool-expiry")).toEqual({
      status: "completed",
      output: { examined: 0 },
    });
  });
});

describe("overdue invoice handler", () => {
  it("moves a past-due sent invoice to overdue through the transition, and leaves the rest", async () => {
    const h = harness();
    const late = await h.seed("Invoice", {
      account_id: "a1",
      invoice_number: "INV-1",
      state: "sent",
      currency: "USD",
      issue_date: "2026-01-01",
      due_date: "2026-02-01",
      subtotal: "10.00",
      tax_total: "0.00",
      total: "10.00",
      document_type: "invoice",
    });
    const notYet = await h.seed("Invoice", {
      account_id: "a1",
      invoice_number: "INV-2",
      state: "sent",
      currency: "USD",
      issue_date: "2026-01-01",
      due_date: "2026-03-05",
      subtotal: "10.00",
      tax_total: "0.00",
      total: "10.00",
      document_type: "invoice",
    });
    const draft = await h.seed("Invoice", {
      account_id: "a1",
      invoice_number: "INV-3",
      state: "draft",
      currency: "USD",
      issue_date: "2026-01-01",
      due_date: "2026-02-01",
      subtotal: "10.00",
      tax_total: "0.00",
      total: "10.00",
      document_type: "invoice",
    });
    const result = await h.run("erp-core-overdue-invoice-reminder");
    expect(result).toEqual({ status: "completed", output: { marked_overdue: 1, examined: 1 } });
    expect((await h.store.get(TENANT, "Invoice", late["id"] as string))?.["state"]).toBe("overdue");
    expect((await h.store.get(TENANT, "Invoice", notYet["id"] as string))?.["state"]).toBe("sent");
    expect((await h.store.get(TENANT, "Invoice", draft["id"] as string))?.["state"]).toBe("draft");
    const row = h.audited.find((e) => e.action === "transition");
    expect(row).toMatchObject({
      actorUserId: null,
      origin: { kind: "job", jobId: "erp-core-overdue-invoice-reminder", runId: "run-1" },
    });
    expect(await h.run("erp-core-overdue-invoice-reminder")).toEqual({
      status: "completed",
      output: { examined: 0 },
    });
  });

  it("is declined by name when the actor role lacks the transition, rather than failing every run", async () => {
    // Before ADR-0604 the coverage served it and every run failed `mark_overdue 403 forbidden`; the
    // grant is a fact about the manifest, so it is decided before a provider is built.
    const h = harness({ roles: ["erp_viewer"] });
    expect(h.coverage.handled).not.toContain("erp-core-overdue-invoice-reminder");
    expect(
      h.coverage.declined.find((d) => d.jobId === "erp-core-overdue-invoice-reminder")?.reason,
    ).toMatch(/holds no grant to fire Invoice\.mark_overdue/);
  });

  it("stops at a cancellation rather than finishing the sweep", async () => {
    const h = harness();
    await h.seed("Invoice", {
      account_id: "a1",
      invoice_number: "INV-1",
      state: "sent",
      currency: "USD",
      issue_date: "2026-01-01",
      due_date: "2026-02-01",
      subtotal: "1.00",
      tax_total: "0.00",
      total: "1.00",
      document_type: "invoice",
    });
    const ac = new AbortController();
    ac.abort();
    expect(await h.run("erp-core-overdue-invoice-reminder", { signal: ac.signal })).toMatchObject({
      status: "failed",
      error: { code: "cancelled" },
    });
  });
});

describe("depreciation handler", () => {
  async function asset(h: ReturnType<typeof harness>, over: EntityRecord = {}) {
    return h.seed("FixedAsset", {
      asset_tag: "FA-1",
      name: "Lathe",
      category: "equipment",
      acquisition_date: "2026-01-15",
      acquisition_cost: "1200.00",
      depreciation_method: "straight_line",
      useful_life_months: 12,
      salvage_value: "0.00",
      state: "in_service",
      ...over,
    });
  }

  it("refuses, posting nothing, until the tenant names both depreciation accounts", async () => {
    const h = harness();
    await asset(h);
    const result = await h.run("erp-core-depreciation-run");
    expect(result).toMatchObject({
      status: "failed",
      retryable: false,
      error: { code: "depreciation_accounts_unconfigured" },
    });
    expect(
      (
        await h.store.listPage(TENANT, "JournalEntry", {
          filters: [],
          sort: [],
          limit: 10,
          cursor: null,
        })
      ).records,
    ).toHaveLength(0);
  });

  it("posts one balanced entry per asset through the double-entry guard, once per period", async () => {
    const h = harness();
    await asset(h);
    await asset(h, { asset_tag: "FA-2", depreciation_method: "declining_balance" });
    const dr = await h.seed("LedgerAccount", {
      account_code: "6100",
      name: "Depreciation expense",
      account_type: "expense",
    });
    const cr = await h.seed("LedgerAccount", {
      account_code: "1590",
      name: "Accumulated depreciation",
      account_type: "asset",
    });
    await h.settings.put(TENANT, {
      finance: {
        depreciationExpenseAccountCode: "6100",
        accumulatedDepreciationAccountCode: "1590",
      },
    });
    const result = await h.run("erp-core-depreciation-run");
    expect(result).toEqual({
      status: "completed",
      output: { method_unsupported_declining_balance: 1, charges_due: 1, posted: 1 },
    });
    const entries = (
      await h.store.listPage(TENANT, "JournalEntry", {
        filters: [],
        sort: [],
        limit: 10,
        cursor: null,
      })
    ).records;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      state: "posted",
      source: "depreciation",
      entry_date: "2026-02-28",
    });
    const lines = (
      await h.store.listPage(TENANT, "JournalLine", {
        filters: [],
        sort: [],
        limit: 10,
        cursor: null,
      })
    ).records;
    expect(lines.map((l) => [l["ledger_account_id"], l["debit"], l["credit"]]).sort()).toEqual(
      [
        [cr["id"], "0.000", "100.000"],
        [dr["id"], "100.000", "0.000"],
      ].sort(),
    );
    expect(await h.run("erp-core-depreciation-run")).toEqual({
      status: "completed",
      output: { method_unsupported_declining_balance: 1, charges_due: 1, already_posted: 1 },
    });
  });

  it("finishes a draft a previous attempt left half-written rather than opening a second entry", async () => {
    const h = harness();
    const a = await asset(h);
    const dr = await h.seed("LedgerAccount", {
      account_code: "6100",
      name: "Dep",
      account_type: "expense",
    });
    await h.seed("LedgerAccount", { account_code: "1590", name: "Acc", account_type: "asset" });
    await h.settings.put(TENANT, {
      finance: {
        depreciationExpenseAccountCode: "6100",
        accumulatedDepreciationAccountCode: "1590",
      },
    });
    const je = await h.seed("JournalEntry", {
      entry_number: "JE-1",
      entry_date: "2026-02-28",
      source: "depreciation",
      state: "draft",
      memo: `x [depreciation:${a["id"] as string}:2026-02]`,
    });
    await h.seed("JournalLine", {
      journal_entry_id: je["id"],
      ledger_account_id: dr["id"],
      debit: "100.00",
      credit: "0.00",
      currency: "USD",
      fx_rate: "1",
      functional_debit: "0",
      functional_credit: "0",
    });
    expect(await h.run("erp-core-depreciation-run")).toEqual({
      status: "completed",
      output: { charges_due: 1, posted: 1 },
    });
    expect(
      (
        await h.store.listPage(TENANT, "JournalEntry", {
          filters: [],
          sort: [],
          limit: 10,
          cursor: null,
        })
      ).records,
    ).toHaveLength(1);
    expect(
      (
        await h.store.listPage(TENANT, "JournalLine", {
          filters: [],
          sort: [],
          limit: 10,
          cursor: null,
        })
      ).records,
    ).toHaveLength(2);
  });
});

describe("depreciation catch-up", () => {
  async function ready(h: ReturnType<typeof harness>, acquired: string) {
    const a = await h.seed("FixedAsset", {
      asset_tag: "FA-1",
      name: "Lathe",
      category: "equipment",
      acquisition_date: acquired,
      acquisition_cost: "1200.00",
      depreciation_method: "straight_line",
      useful_life_months: 12,
      salvage_value: "0.00",
      state: "in_service",
    });
    await h.seed("LedgerAccount", { account_code: "6100", name: "Dep", account_type: "expense" });
    await h.seed("LedgerAccount", { account_code: "1590", name: "Acc", account_type: "asset" });
    await h.settings.put(TENANT, {
      finance: {
        depreciationExpenseAccountCode: "6100",
        accumulatedDepreciationAccountCode: "1590",
      },
    });
    return a;
  }
  const entries = async (h: ReturnType<typeof harness>) =>
    (
      await h.store.listPage(TENANT, "JournalEntry", {
        filters: [],
        sort: [],
        limit: 50,
        cursor: null,
      })
    ).records;

  it("charges the run's period, every period after the latest posted one, and every draft — oldest first", () => {
    const current = depreciationPeriod(new Date(FIRE));
    expect(depreciationPeriodsDue(current, new Set(), new Set()).map((p) => p.key)).toEqual([
      "2026-02",
    ]);
    expect(
      depreciationPeriodsDue(current, new Set(["2025-11"]), new Set()).map((p) => p.key),
    ).toEqual(["2025-12", "2026-01", "2026-02"]);
    expect(
      depreciationPeriodsDue(current, new Set(), new Set(["2025-09"])).map((p) => p.key),
    ).toEqual(["2025-09", "2026-02"]);
    // Outside the window nothing is reached, so the read stays bounded.
    expect(
      depreciationPeriodsDue(current, new Set(["2024-01"]), new Set()).map((p) => p.key),
    ).toEqual(["2026-02"]);
  });

  it("narrows the catch-up window as assets grow, so the entry read stays under the ceiling", () => {
    // At a fixed twelve, 1,700 assets is 20,400 entries in the window: past JOB_READ_CEILING, and the
    // whole run would fail read_ceiling_exceeded where its one-period form worked.
    expect(depreciationCatchUpWindow(0)).toBe(DEPRECIATION_CATCH_UP_PERIODS);
    expect(depreciationCatchUpWindow(1_000)).toBe(DEPRECIATION_CATCH_UP_PERIODS);
    expect(depreciationCatchUpWindow(1_700)).toBe(11);
    expect(depreciationCatchUpWindow(1_700) * 1_700).toBeLessThanOrEqual(JOB_READ_CEILING);
    expect(depreciationCatchUpWindow(15_000)).toBe(1);
    expect(depreciationCatchUpWindow(50_000)).toBe(1);
    const current = depreciationPeriod(new Date(FIRE));
    // A one-period window is the run's own period for the catch-up; a draft outside it is still
    // charged, because drafts are found by their own unbounded read (ADR-0469) — this assertion used
    // to read `["2026-02"]`, which pinned the orphaned draft as the specification.
    expect(
      depreciationPeriodsDue(current, new Set(["2026-01"]), new Set(["2025-12"]), 1).map(
        (p) => p.key,
      ),
    ).toEqual(["2025-12", "2026-02"]);
    expect(
      depreciationPeriodsDue(current, new Set(["2025-12"]), new Set(), 3).map((p) => p.key),
    ).toEqual(["2026-01", "2026-02"]);
    // A posted month the narrowed window does not reach is not seen, so nothing is caught up.
    expect(
      depreciationPeriodsDue(current, new Set(["2025-11"]), new Set(), 3).map((p) => p.key),
    ).toEqual(["2026-02"]);
  });

  it("posts the months a failed run missed, after the asset's latest posted month", async () => {
    const h = harness();
    const a = await ready(h, "2025-10-15");
    await h.seed("JournalEntry", {
      entry_number: "JE-N",
      entry_date: "2025-11-30",
      source: "depreciation",
      state: "posted",
      memo: `x [depreciation:${a["id"] as string}:2025-11]`,
    });
    const result = await h.run("erp-core-depreciation-run");
    expect(result).toEqual({
      status: "completed",
      output: { charges_due: 3, posted: 3, caught_up: 2 },
    });
    const dated = (await entries(h)).map((e) => e["entry_date"]).sort();
    expect(dated).toEqual(["2025-11-30", "2025-12-31", "2026-01-31", "2026-02-28"]);
  });

  it("does not back-fill an asset that has no posted entry, because its history may be in another system", async () => {
    const h = harness();
    await ready(h, "2025-06-15");
    expect(await h.run("erp-core-depreciation-run")).toEqual({
      status: "completed",
      output: { charges_due: 1, posted: 1 },
    });
    expect((await entries(h)).map((e) => e["entry_date"])).toEqual(["2026-02-28"]);
  });

  it("re-dates a closed month's charge into the run's open month instead of leaving a draft behind", async () => {
    const h = harness();
    const a = await ready(h, "2025-10-15");
    await h.seed("JournalEntry", {
      entry_number: "JE-N",
      entry_date: "2025-12-31",
      source: "depreciation",
      state: "posted",
      memo: `x [depreciation:${a["id"] as string}:2025-12]`,
    });
    await h.seed("FiscalPeriod", {
      name: "Jan",
      start_date: "2026-01-01",
      end_date: "2026-01-31",
      status: "closed",
    });
    const result = await h.run("erp-core-depreciation-run");
    expect(result).toEqual({
      status: "completed",
      output: { charges_due: 2, caught_up_into_open_period: 1, posted: 2, caught_up: 1 },
    });
    const all = await entries(h);
    expect(all.filter((e) => e["state"] === "draft")).toHaveLength(0);
    const jan = all.find((e) => String(e["memo"]).includes(":2026-01]"));
    expect(jan).toMatchObject({ state: "posted", entry_date: "2026-02-28" });
  });

  it("resumes the draft a run in a closed month left behind, once that month's successor is open", async () => {
    const h = harness();
    await ready(h, "2025-12-15");
    await h.seed("FiscalPeriod", {
      name: "Feb",
      start_date: "2026-02-01",
      end_date: "2026-02-28",
      status: "closed",
    });
    const first = await h.run("erp-core-depreciation-run");
    expect(first).toMatchObject({ status: "failed", error: { code: "writes_refused" } });
    expect(first.status === "failed" ? first.error.message : "").toMatch(/period_locked/);
    expect((await entries(h)).map((e) => [e["state"], e["entry_date"]])).toEqual([
      ["draft", "2026-02-28"],
    ]);
    const next = await h.run("erp-core-depreciation-run", {
      trigger: { kind: "scheduled", cron: "0 1 1 * *", fireAt: "2026-04-01T01:00:00.000Z" },
    });
    expect(next).toEqual({
      status: "completed",
      output: { charges_due: 2, caught_up_into_open_period: 1, posted: 2, caught_up: 1 },
    });
    const all = await entries(h);
    expect(all).toHaveLength(2);
    expect(all.every((e) => e["state"] === "posted")).toBe(true);
  });
});

describe("depreciation drafts older than the catch-up window", () => {
  it("parses a marker period back to the period it names", () => {
    expect(depreciationPeriodFromKey("2025-03")).toEqual({
      key: "2025-03",
      year: 2025,
      month: 3,
      endDate: "2025-03-31",
    });
    expect(depreciationPeriodFromKey("2024-02")).toMatchObject({ endDate: "2024-02-29" });
    expect(depreciationPeriodFromKey("2025-12")).toMatchObject({
      key: "2025-12",
      endDate: "2025-12-31",
    });
  });

  it("charges a draft however far back it sits, oldest first, and no newer-than-current one", () => {
    const current = depreciationPeriod(new Date(FIRE));
    expect(
      depreciationPeriodsDue(current, new Set(), new Set(["2024-07", "2023-01"])).map((p) => p.key),
    ).toEqual(["2023-01", "2024-07", "2026-02"]);
    expect(
      depreciationPeriodsDue(current, new Set(), new Set(["2027-01"])).map((p) => p.key),
    ).toEqual(["2026-02"]);
  });

  it("resumes a refused run's draft whose period fell out of the window, rather than orphaning it", async () => {
    const h = harness();
    const a = await h.seed("FixedAsset", {
      asset_tag: "FA-1",
      name: "Lathe",
      category: "equipment",
      acquisition_date: "2024-01-15",
      acquisition_cost: "4800.00",
      depreciation_method: "straight_line",
      useful_life_months: 48,
      salvage_value: "0.00",
      state: "in_service",
    });
    await h.seed("LedgerAccount", { account_code: "6100", name: "Dep", account_type: "expense" });
    await h.seed("LedgerAccount", { account_code: "1590", name: "Acc", account_type: "asset" });
    await h.settings.put(TENANT, {
      finance: {
        depreciationExpenseAccountCode: "6100",
        accumulatedDepreciationAccountCode: "1590",
      },
    });
    // A draft for 2024-06, twenty months before the run's period and so outside any catch-up window.
    await h.seed("JournalEntry", {
      entry_number: "JE-OLD",
      entry_date: "2024-06-30",
      source: "depreciation",
      state: "draft",
      memo: `x [depreciation:${a["id"] as string}:2024-06]`,
    });
    const result = await h.run("erp-core-depreciation-run");
    expect(result).toEqual({
      status: "completed",
      output: { charges_due: 2, posted: 2, caught_up: 1 },
    });
    const all = (
      await h.store.listPage(TENANT, "JournalEntry", {
        filters: [],
        sort: [],
        limit: 50,
        cursor: null,
      })
    ).records;
    expect(all).toHaveLength(2);
    expect(all.every((e) => e["state"] === "posted")).toBe(true);
    expect(all.find((e) => e["entry_number"] === "JE-OLD")).toMatchObject({ state: "posted" });
  });
});

describe("a job writes nothing into a tenant whose state blocks writes", () => {
  const blocked =
    (status: string): TenantStandingReader =>
    async () => ({ kind: "blocked", status });

  it("finalizes the run as a non-retryable tenant_not_writable failure and writes no row", async () => {
    for (const status of ["pending_deletion", "suspended", "archived"]) {
      const h = harness({ tenantStanding: blocked(status) });
      await h.seed("Invoice", {
        account_id: "a1",
        invoice_number: "INV-1",
        state: "sent",
        currency: "USD",
        issue_date: "2026-01-01",
        due_date: "2026-02-01",
        subtotal: "10.00",
        tax_total: "0.00",
        total: "10.00",
        document_type: "invoice",
      });
      const result = await h.run("erp-core-overdue-invoice-reminder");
      expect(result).toEqual({
        status: "failed",
        error: { code: "tenant_not_writable", message: `tenant_not_writable:${status}` },
        retryable: false,
      });
      const inv = (
        await h.store.listPage(TENANT, "Invoice", {
          filters: [],
          sort: [],
          limit: 10,
          cursor: null,
        })
      ).records[0];
      expect(inv?.["state"]).toBe("sent");
      expect(h.audited).toEqual([]);
    }
  });

  it("refuses before the run reads anything, so a blocked tenant costs no sweep", async () => {
    const h = harness({ tenantStanding: blocked("pending_deletion") });
    const reads: string[] = [];
    const original = h.store.listPage.bind(h.store);
    h.store.listPage = async (...args) => {
      reads.push(args[1]);
      return original(...args);
    };
    await h.run("erp-core-depreciation-run");
    expect(reads).toEqual([]);
  });

  it("is retryable when the tenant's standing could not be read", async () => {
    const h = harness({
      tenantStanding: async () => {
        throw new Error("meta.tenants unreachable");
      },
    });
    expect(await h.run("erp-core-overdue-invoice-reminder")).toMatchObject({
      status: "failed",
      error: { code: "tenant_standing_unknown" },
      retryable: true,
    });
  });

  it("still writes for a writable tenant — the control arm", async () => {
    const h = harness({ tenantStanding: async () => ({ kind: "writable" }) });
    await h.seed("Invoice", {
      account_id: "a1",
      invoice_number: "INV-1",
      state: "sent",
      currency: "USD",
      issue_date: "2026-01-01",
      due_date: "2026-02-01",
      subtotal: "10.00",
      tax_total: "0.00",
      total: "10.00",
      document_type: "invoice",
    });
    expect(await h.run("erp-core-overdue-invoice-reminder")).toMatchObject({ status: "completed" });
  });
});

describe("inventory reorder handler", () => {
  it("drafts a purchase order from the last supplier for an item below its reorder point, once", async () => {
    const h = harness();
    const item = await h.seed("Item", {
      sku: "SKU-1",
      name: "Bolt",
      item_type: "stock",
      unit_of_measure: "each",
      tracking: "none",
      currency: "USD",
      status: "active",
      reorder_point: "10.000",
      reorder_quantity: "50.000",
    });
    await h.seed("Item", {
      sku: "SKU-2",
      name: "Nut",
      item_type: "stock",
      unit_of_measure: "each",
      tracking: "none",
      currency: "USD",
      status: "active",
      reorder_point: "10.000",
    });
    await h.seed("StockLevel", {
      item_id: item["id"],
      warehouse_id: "w1",
      quantity_on_hand: "3.000",
      quantity_reserved: "0.000",
      quantity_incoming: "0.000",
    });
    const old = await h.seed("PurchaseOrder", {
      po_number: "PO-OLD",
      vendor_id: "v1",
      state: "closed",
      order_date: "2025-12-01",
      currency: "EUR",
      subtotal: "0",
      tax_total: "0",
      total: "0",
    });
    await h.seed("PurchaseOrderLine", {
      purchase_order_id: old["id"],
      item_id: item["id"],
      quantity: "100.000",
      unit_price: "2.5000",
      received_quantity: "100.000",
      line_total: "250.00",
    });
    const result = await h.run("erp-core-inventory-reorder");
    expect(result).toEqual({
      status: "completed",
      output: {
        items_with_reorder_point: 2,
        below_reorder_point: 2,
        no_supplier_history: 1,
        purchase_orders_drafted: 1,
        lines_drafted: 1,
      },
    });
    const drafts = (
      await h.store.listPage(TENANT, "PurchaseOrder", {
        filters: [{ field: "state", value: "draft" }],
        sort: [],
        limit: 10,
        cursor: null,
      })
    ).records;
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ vendor_id: "v1", currency: "EUR", total: "125.000" });
    const line = (
      await h.store.listPage(TENANT, "PurchaseOrderLine", {
        filters: [{ field: "purchase_order_id", value: drafts[0]!["id"] as string }],
        sort: [],
        limit: 10,
        cursor: null,
      })
    ).records[0];
    expect(line).toMatchObject({ quantity: "50.000", unit_price: "2.5000", line_total: "125.000" });
    const again = await h.run("erp-core-inventory-reorder");
    expect(again).toMatchObject({
      status: "completed",
      output: { already_on_order: 1, no_supplier_history: 1 },
    });
  });
});

describe("sales order to invoice handler", () => {
  async function order(
    h: ReturnType<typeof harness>,
    lines: readonly [string, string][],
    tax = "0.00",
  ) {
    const so = await h.seed("SalesOrder", {
      so_number: "SO-1",
      account_id: "acc1",
      state: "fulfilled",
      order_date: "2026-02-10",
      currency: "USD",
      subtotal: "0",
      tax_total: tax,
      total: "0",
    });
    for (const [quantity, fulfilled] of lines) {
      await h.seed("SalesOrderLine", {
        sales_order_id: so["id"],
        description: "Widget",
        quantity,
        fulfilled_quantity: fulfilled,
        unit_price: "10.0000",
        line_total: "0",
      });
    }
    return so;
  }

  it("invoices the fulfilled quantities and advances the order to invoiced", async () => {
    const h = harness();
    await h.settings.put(TENANT, { finance: { defaultPaymentTermsDays: 30 } });
    const so = await order(
      h,
      [
        ["3.000", "3.000"],
        ["2.000", "2.000"],
      ],
      "5.00",
    );
    const result = await h.run("erp-core-sales-order-to-invoice", {
      jobKind: "event",
      input: { id: so["id"] },
    });
    expect(result).toEqual({
      status: "completed",
      output: { invoices_created: 1, lines_created: 2, sales_order_invoiced: 1 },
    });
    const inv = (
      await h.store.listPage(TENANT, "Invoice", { filters: [], sort: [], limit: 10, cursor: null })
    ).records[0];
    expect(inv).toMatchObject({
      state: "draft",
      subtotal: "50.000",
      tax_total: "5.000",
      total: "55.000",
      due_date: "2026-03-31",
    });
    expect((await h.store.get(TENANT, "SalesOrder", so["id"] as string))?.["state"]).toBe(
      "invoiced",
    );
    const again = await h.run("erp-core-sales-order-to-invoice", {
      jobKind: "event",
      input: { id: so["id"] },
    });
    expect(again).toEqual({ status: "completed", output: { already_invoiced: 1 } });
  });

  it("refuses to bill a quantity nobody recorded as delivered", async () => {
    const h = harness();
    const so = await order(h, [["3.000", "0.000"]]);
    expect(
      await h.run("erp-core-sales-order-to-invoice", { input: { id: so["id"] } }),
    ).toMatchObject({ status: "failed", retryable: false, error: { code: "nothing_fulfilled" } });
  });

  it("refuses to apportion header tax across a partial delivery", async () => {
    const h = harness();
    const so = await order(h, [["3.000", "1.000"]], "3.00");
    expect(
      await h.run("erp-core-sales-order-to-invoice", { input: { id: so["id"] } }),
    ).toMatchObject({ status: "failed", error: { code: "partial_fulfilment_tax_unallocable" } });
  });

  it("names the missing payment terms before writing anything, rather than meeting a bare 422", async () => {
    const h = harness();
    const so = await order(h, [["1.000", "1.000"]]);
    const result = await h.run("erp-core-sales-order-to-invoice", { input: { id: so["id"] } });
    expect(result).toMatchObject({
      status: "failed",
      retryable: false,
      error: { code: "payment_terms_unconfigured" },
    });
    expect(result.status === "failed" ? result.error.message : "").toMatch(
      /finance\.defaultPaymentTermsDays/,
    );
    expect(
      (
        await h.store.listPage(TENANT, "Invoice", {
          filters: [],
          sort: [],
          limit: 10,
          cursor: null,
        })
      ).records,
    ).toHaveLength(0);
    expect((await h.store.get(TENANT, "SalesOrder", so["id"] as string))?.["state"]).toBe(
      "fulfilled",
    );
    // Configured, the same order invoices: the refusal is the setting and nothing else.
    await h.settings.put(TENANT, { finance: { defaultPaymentTermsDays: 14 } });
    expect(
      await h.run("erp-core-sales-order-to-invoice", { input: { id: so["id"] } }),
    ).toMatchObject({ status: "completed" });
  });
});

describe("work order completion handler", () => {
  // The movements this handler writes go through the entity routes, so since H-14 they move each
  // StockLevel and are refused below zero — the items must exist and the component must be in stock.
  async function stocked(h: ReturnType<typeof harness>, steelOnHand: string | null) {
    await h.seed("Item", {
      id: "steel",
      sku: "STEEL",
      name: "Steel",
      item_type: "stock",
      standard_cost: "2.0000",
    });
    await h.seed("Item", {
      id: "fg",
      sku: "FG",
      name: "Finished good",
      item_type: "stock",
      standard_cost: "9.0000",
    });
    if (steelOnHand !== null)
      await h.seed("StockLevel", {
        item_id: "steel",
        warehouse_id: "w1",
        quantity_on_hand: steelOnHand,
      });
  }
  const onHand = async (h: ReturnType<typeof harness>, item: string): Promise<string | undefined> =>
    (
      await h.store.listPage(TENANT, "StockLevel", {
        filters: [{ field: "item_id", value: item }],
        sort: [],
        limit: 10,
        cursor: null,
      })
    ).records.map((l) => String(l["quantity_on_hand"]))[0];

  it("issues each component per the BOM with scrap and receives the finished good, once", async () => {
    const h = harness();
    await stocked(h, "20.000");
    const bom = await h.seed("BillOfMaterials", {
      bom_code: "B1",
      item_id: "fg",
      version: "1",
      output_quantity: "1.000",
      status: "active",
    });
    await h.seed("BomLine", {
      bom_id: bom["id"],
      component_item_id: "steel",
      quantity: "2.0000",
      scrap_pct: "10.00",
    });
    const wo = await h.seed("WorkOrder", {
      wo_number: "WO-1",
      item_id: "fg",
      bom_id: bom["id"],
      warehouse_id: "w1",
      quantity: "5.000",
      completed_quantity: "5.000",
      state: "completed",
    });
    const result = await h.run("erp-core-work-order-completion", { input: { id: wo["id"] } });
    expect(result).toEqual({
      status: "completed",
      output: { issue_movements: 1, receipt_movements: 1 },
    });
    const moves = (
      await h.store.listPage(TENANT, "StockMovement", {
        filters: [],
        sort: [],
        limit: 10,
        cursor: null,
      })
    ).records;
    expect(
      moves.map((m) => [m["movement_type"], m["item_id"], m["quantity"], m["reference"]]).sort(),
    ).toEqual([
      ["issue", "steel", "11.000", `WO:${wo["id"] as string}`],
      ["receipt", "fg", "5.000", `WO:${wo["id"] as string}`],
    ]);
    expect(await onHand(h, "steel")).toBe("9.000");
    expect(await onHand(h, "fg")).toBe("5.000");
    expect(await h.run("erp-core-work-order-completion", { input: { id: wo["id"] } })).toEqual({
      status: "completed",
      output: { already_moved: 2 },
    });
    expect(await onHand(h, "steel")).toBe("9.000");
  });

  it("refuses to consume a component that is not in stock, and leaves the level where it was", async () => {
    const h = harness();
    await stocked(h, "3.000");
    const bom = await h.seed("BillOfMaterials", {
      bom_code: "B1",
      item_id: "fg",
      version: "1",
      output_quantity: "1.000",
      status: "active",
    });
    await h.seed("BomLine", {
      bom_id: bom["id"],
      component_item_id: "steel",
      quantity: "2.0000",
      scrap_pct: "0.00",
    });
    const wo = await h.seed("WorkOrder", {
      wo_number: "WO-1",
      item_id: "fg",
      bom_id: bom["id"],
      warehouse_id: "w1",
      quantity: "5.000",
      completed_quantity: "5.000",
      state: "completed",
    });
    const r = await h.run("erp-core-work-order-completion", { input: { id: wo["id"] } });
    expect(r).toMatchObject({
      status: "failed",
      retryable: false,
      error: { code: "writes_refused" },
    });
    expect(JSON.stringify(r)).toContain("StockMovement issue|steel 422 stock_insufficient");
    expect(await onHand(h, "steel")).toBe("3.000");
    // Nothing was consumed, so nothing is produced: the finished good is not received either.
    expect(await onHand(h, "fg")).toBeUndefined();
    expect(JSON.stringify(r)).toContain("receipt_withheld");
    // Once the component is in stock, a later run writes both.
    await h.store.update(
      TENANT,
      "StockLevel",
      (
        await h.store.listPage(TENANT, "StockLevel", {
          filters: [{ field: "item_id", value: "steel" }],
          sort: [],
          limit: 1,
          cursor: null,
        })
      ).records[0]?.["id"] as string,
      { quantity_on_hand: "10.000" },
    );
    expect(await h.run("erp-core-work-order-completion", { input: { id: wo["id"] } })).toEqual({
      status: "completed",
      output: { issue_movements: 1, receipt_movements: 1 },
    });
    expect(await onHand(h, "steel")).toBe("0.000");
    expect(await onHand(h, "fg")).toBe("5.000");
  });

  it("issues a component named on two BOM lines as one movement, so a retry cannot skip the second", async () => {
    const h = harness();
    await stocked(h, "12.000");
    const bom = await h.seed("BillOfMaterials", {
      bom_code: "B1",
      item_id: "fg",
      version: "1",
      output_quantity: "1.000",
      status: "active",
    });
    await h.seed("BomLine", {
      bom_id: bom["id"],
      component_item_id: "steel",
      quantity: "2.0000",
      scrap_pct: "0.00",
    });
    await h.seed("BomLine", {
      bom_id: bom["id"],
      component_item_id: "steel",
      quantity: "1.0000",
      scrap_pct: "0.00",
    });
    const wo = await h.seed("WorkOrder", {
      wo_number: "WO-1",
      item_id: "fg",
      bom_id: bom["id"],
      warehouse_id: "w1",
      quantity: "4.000",
      completed_quantity: "4.000",
      state: "completed",
    });
    // A previous attempt wrote the receipt only; the issue must still be written, in full.
    await h.seed("StockMovement", {
      item_id: "fg",
      warehouse_id: "w1",
      movement_type: "receipt",
      quantity: "4.000",
      reference: `WO:${wo["id"] as string}`,
      occurred_at: FIRE,
    });
    expect(await h.run("erp-core-work-order-completion", { input: { id: wo["id"] } })).toEqual({
      status: "completed",
      output: { issue_movements: 1, already_moved: 1 },
    });
    const issues = (
      await h.store.listPage(TENANT, "StockMovement", {
        filters: [{ field: "movement_type", value: "issue" }],
        sort: [],
        limit: 10,
        cursor: null,
      })
    ).records;
    expect(issues.map((m) => [m["item_id"], m["quantity"]])).toEqual([["steel", "12.000"]]);
  });

  it("refuses a work order that names no bill of materials rather than choosing one", async () => {
    const h = harness();
    const wo = await h.seed("WorkOrder", {
      wo_number: "WO-1",
      item_id: "fg",
      warehouse_id: "w1",
      quantity: "5.000",
      completed_quantity: "5.000",
      state: "completed",
    });
    expect(
      await h.run("erp-core-work-order-completion", { input: { id: wo["id"] } }),
    ).toMatchObject({ status: "failed", error: { code: "work_order_has_no_bom" } });
  });
});

describe("per-company admission (ADR-0541)", () => {
  const ctx = (jobId: string) => ({
    runId: "r",
    tenantId: TENANT,
    jobDefinitionId: jobId,
    jobKind: "scheduled" as const,
    attempts: 1,
    trigger: null,
    input: null,
    signal: new AbortController().signal,
  });

  it("does nothing for a company the job does not run for, before resolving its gateway", async () => {
    const h = harness();
    let resolved = 0;
    const providers = buildErpJobProviders({
      admits: async () => ({
        kind: "not_served",
        reason: "erp-core-overdue-invoice-reminder does not run for this company: lapsed",
        retryable: false,
      }),
      coverage: h.coverage,
      resolveAccess: async () => {
        resolved += 1;
        return { kind: "unavailable", reason: "never asked", retryable: false };
      },
      settings: h.settings,
      tenantStanding: NO_TENANT_REGISTRY_STANDING,
      fxRates: null,
    });
    const p = providers.find(
      (x) => x.serves === "job" && x.jobId === "erp-core-overdue-invoice-reminder",
    ) as Extract<JobHandlerProvider, { serves: "job" }>;
    expect(await p.handler(ctx("erp-core-overdue-invoice-reminder"))).toMatchObject({
      status: "failed",
      retryable: false,
      error: { code: "job_not_served_for_tenant" },
    });
    expect(resolved).toBe(0);
  });

  it("retries when the company's jobs cannot be read", async () => {
    const h = harness();
    const p = buildErpJobProviders({
      admits: async () => {
        throw new Error("down");
      },
      coverage: h.coverage,
      resolveAccess: async () => ({ kind: "unavailable", reason: "x", retryable: false }),
      settings: h.settings,
      tenantStanding: NO_TENANT_REGISTRY_STANDING,
      fxRates: null,
    }).find(
      (x) => x.serves === "job" && x.jobId === "erp-core-overdue-invoice-reminder",
    ) as Extract<JobHandlerProvider, { serves: "job" }>;
    expect(await p.handler(ctx("erp-core-overdue-invoice-reminder"))).toMatchObject({
      status: "failed",
      retryable: true,
      error: { code: "tenant_jobs_unresolved" },
    });
  });

  it("unions coverage: a job some manifest serves is provided, and declined only where none serves it", async () => {
    const core = await loadBuiltinPack("erp-core");
    const pharma = await loadBuiltinPack("erp-pharma");
    const opts = { segregationOfDuties: false, fxRatesSources: [], einvoicing: false } as const;
    const u = unionErpJobCoverage([
      erpJobCoverage(core, ["erp_admin"], opts),
      erpJobCoverage(pharma, ["erp_admin"], opts),
    ]);
    expect(u.handled).toContain("erp-pharma-lot-expiry-alert");
    expect(u.handled).toContain("erp-core-overdue-invoice-reminder");
    expect(u.declined.map((d) => d.jobId)).toContain("erp-pharma-rsd-reporting");
    expect(u.declined.map((d) => d.jobId)).not.toContain("erp-pharma-lot-expiry-alert");
    expect(u.partial.find((p) => p.jobId === "erp-pharma-lot-expiry-alert")?.reason).toContain(
      "runs for each company holding the pack",
    );
    expect(() => unionErpJobCoverage([])).toThrow();
  });
});

describe("access resolution", () => {
  it("fails, carrying the resolver's retryability, when the tenant's gateway cannot be resolved", async () => {
    const h = harness();
    const providers = buildErpJobProviders({
      admits: SERVED_EVERYWHERE,
      coverage: h.coverage,
      resolveAccess: async () => ({
        kind: "unavailable",
        reason: "tenant gateway refused: lineage_cycle",
        retryable: false,
      }),
      settings: h.settings,
      tenantStanding: NO_TENANT_REGISTRY_STANDING,
      fxRates: null,
    });
    const p = providers.find(
      (x) => x.serves === "job" && x.jobId === "erp-core-overdue-invoice-reminder",
    );
    const r = await (p as Extract<JobHandlerProvider, { serves: "job" }>).handler({
      runId: "r",
      tenantId: TENANT,
      jobDefinitionId: "erp-core-overdue-invoice-reminder",
      jobKind: "scheduled",
      attempts: 1,
      trigger: null,
      input: null,
      signal: new AbortController().signal,
    });
    expect(r).toMatchObject({
      status: "failed",
      retryable: false,
      error: { code: "tenant_gateway_unavailable" },
    });
    const transient = buildErpJobProviders({
      admits: SERVED_EVERYWHERE,
      coverage: h.coverage,
      resolveAccess: async () => ({
        kind: "unavailable",
        reason: "tenant gateway refused: unknown",
        retryable: true,
      }),
      settings: h.settings,
      tenantStanding: NO_TENANT_REGISTRY_STANDING,
      fxRates: null,
    }).find(
      (x) => x.serves === "job" && x.jobId === "erp-core-overdue-invoice-reminder",
    ) as Extract<JobHandlerProvider, { serves: "job" }>;
    const r2 = await transient.handler({
      runId: "r",
      tenantId: TENANT,
      jobDefinitionId: "erp-core-overdue-invoice-reminder",
      jobKind: "scheduled",
      attempts: 1,
      trigger: null,
      input: null,
      signal: new AbortController().signal,
    });
    expect(r2).toMatchObject({
      status: "failed",
      retryable: true,
      error: { code: "tenant_gateway_unavailable" },
    });
  });
});

// ---- exchange rates (ADR-0503) ------------------------------------------------------------------

const ECB_XML = `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
  <Cube>
    <Cube time='2026-02-27'>
      <Cube currency='USD' rate='1.0820'/>
      <Cube currency='GBP' rate='0.83505'/>
      <Cube currency='JPY' rate='174.42'/>
    </Cube>
  </Cube>
</gesmes:Envelope>`;

function staticSource(xml = ECB_XML): FxRatesSource & { reads: number } {
  const src = {
    name: "ecb" as const,
    url: "https://rates.test/daily.xml",
    reads: 0,
    latest: async () => {
      src.reads += 1;
      return parseEcbDaily(xml);
    },
  };
  return src;
}

async function fxTenant(
  h: ReturnType<typeof harness>,
  codes: readonly string[],
  functional: string | null,
) {
  const ids: Record<string, string> = {};
  for (const code of codes) {
    const c = await h.seed("Currency", { code, name: code, decimal_places: 2, is_active: true });
    ids[code] = String(c["id"]);
  }
  if (functional !== null) await h.settings.put(TENANT, { defaults: { currency: functional } });
  return ids;
}

describe("erp-core-fx-rate-refresh", () => {
  it("is served only when a rates source is configured", () => {
    expect(harness().coverage.handled).not.toContain("erp-core-fx-rate-refresh");
    expect(harness({ fxRates: staticSource() }).coverage.handled).toContain(
      "erp-core-fx-rate-refresh",
    );
  });

  it("records each active currency into the functional one at the source's date, through the gateway", async () => {
    const h = harness({ fxRates: staticSource() });
    const ids = await fxTenant(h, ["USD", "EUR", "GBP"], "USD");
    const r = await h.run("erp-core-fx-rate-refresh");
    expect(r).toMatchObject({
      status: "completed",
      output: {
        recorded: 2,
        sources: ["ecb"],
        rateDates: { ecb: "2026-02-27" },
        bySource: { ecb: 2 },
        functional: "USD",
        unquoted: [],
        pegs: [],
        pegDrift: [],
      },
    });
    const rates = (
      await h.store.listPage(TENANT, "ExchangeRate", {
        limit: 50,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    const byFrom = new Map(rates.map((x) => [String(x["from_currency_id"]), x]));
    // 1 EUR = 1.0820 USD; 1 GBP = 1.0820 / 0.83505 USD = 1.29573079456320... at scale 10.
    expect(String(byFrom.get(ids["EUR"] ?? "")?.["rate"])).toMatch(/^1\.082(0+)?$/);
    expect(String(byFrom.get(ids["GBP"] ?? "")?.["rate"])).toMatch(/^1\.2957307946$/);
    for (const x of rates) {
      expect(x).toMatchObject({
        to_currency_id: ids["USD"],
        rate_type: "spot",
        rate_date: "2026-02-27",
        source: "ecb",
      });
    }
    expect(h.audited.filter((e) => e.entity === "ExchangeRate")).toHaveLength(2);
  });

  it("writes nothing twice, and leaves a rate a person already entered for the day alone", async () => {
    const h = harness({ fxRates: staticSource() });
    const ids = await fxTenant(h, ["USD", "EUR", "GBP"], "USD");
    await h.seed("ExchangeRate", {
      from_currency_id: ids["GBP"],
      to_currency_id: ids["USD"],
      rate_type: "spot",
      rate_date: "2026-02-27",
      rate: "1.3",
      source: "manual",
    });
    expect(await h.run("erp-core-fx-rate-refresh")).toMatchObject({
      output: { recorded: 1, already_recorded: 1 },
    });
    expect(await h.run("erp-core-fx-rate-refresh")).toMatchObject({
      output: { already_recorded: 2 },
    });
    const rates = (
      await h.store.listPage(TENANT, "ExchangeRate", {
        limit: 50,
        cursor: null,
        sort: [],
        filters: [],
      })
    ).records;
    expect(rates).toHaveLength(2);
    expect(rates.find((x) => x["from_currency_id"] === ids["GBP"])?.["source"]).toBe("manual");
  });

  it("reports a currency the source does not quote rather than deriving one", async () => {
    const h = harness({ fxRates: staticSource() });
    await fxTenant(h, ["USD", "AED", "EUR"], "USD");
    expect(await h.run("erp-core-fx-rate-refresh")).toMatchObject({
      status: "completed",
      output: { recorded: 1, unquoted: ["AED"] },
    });
  });

  it("refuses by name when the functional currency is unquoted, unset with several currencies, or has no record", async () => {
    const unquoted = harness({ fxRates: staticSource() });
    await fxTenant(unquoted, ["AED", "EUR"], "AED");
    expect(await unquoted.run("erp-core-fx-rate-refresh")).toMatchObject({
      status: "failed",
      retryable: false,
      error: { code: "functional_currency_unquoted" },
    });
    const unset = harness({ fxRates: staticSource() });
    await fxTenant(unset, ["USD", "EUR"], null);
    expect(await unset.run("erp-core-fx-rate-refresh")).toMatchObject({
      error: { code: "functional_currency_unset" },
    });
    const unrecorded = harness({ fxRates: staticSource() });
    await fxTenant(unrecorded, ["EUR", "GBP"], "USD");
    expect(await unrecorded.run("erp-core-fx-rate-refresh")).toMatchObject({
      error: { code: "functional_currency_unrecorded" },
    });
  });

  it("does nothing, and reads no rates, for a tenant with one currency", async () => {
    const src = staticSource();
    const h = harness({ fxRates: src });
    await fxTenant(h, ["USD"], "USD");
    expect(await h.run("erp-core-fx-rate-refresh")).toMatchObject({
      status: "completed",
      output: { nothing_to_rate: 1 },
    });
    expect(src.reads).toBe(0);
  });

  it("fails carrying the source's retryability when the rates cannot be read", async () => {
    const down: FxRatesSource = {
      name: "ecb",
      url: "https://rates.test/daily.xml",
      latest: async () => {
        throw new FxRatesUnavailable("the ECB rates document answered HTTP 503", true);
      },
    };
    const h = harness({ fxRates: down });
    await fxTenant(h, ["USD", "EUR"], "USD");
    expect(await h.run("erp-core-fx-rate-refresh")).toMatchObject({
      status: "failed",
      retryable: true,
      error: { code: "rates_unavailable" },
    });
  });
});

// ---- ADR-0529: Gulf and Middle East currencies ---------------------------------------------------

const OXR_DOC = (timestamp: number, rates: string) =>
  `{"disclaimer":"x","license":"y","timestamp":${String(timestamp)},"base":"USD","rates":{${rates}}}`;
/** A provider quoting EGP and KWD but not the pegged Gulf currencies, read 2026-06-17. */
const OXR_LIMITED = OXR_DOC(1781690400, `"EGP":48.6125,"EUR":0.924214,"KWD":0.307512,"USD":1`);

function jsonSource(name: "openexchangerates", text: string): FxRatesSource & { reads: number } {
  const src = {
    name,
    url: "https://oxr.test/latest.json",
    reads: 0,
    latest: async () => {
      src.reads += 1;
      return parseOpenExchangeRates(text);
    },
  };
  return src;
}

async function ratesInto(
  h: ReturnType<typeof harness>,
  ids: Record<string, string>,
  functional: string,
) {
  const all = (
    await h.store.listPage(TENANT, "ExchangeRate", {
      limit: 100,
      cursor: null,
      sort: [],
      filters: [],
    })
  ).records;
  const codeOf = new Map(Object.entries(ids).map(([code, id]) => [id, code]));
  return all
    .filter((x) => x["to_currency_id"] === ids[functional])
    .map((x) => ({
      from: codeOf.get(String(x["from_currency_id"])),
      rate: String(x["rate"]),
      source: x["source"],
      date: x["rate_date"],
      basis: String(x["basis"] ?? ""),
    }))
    .sort((a, b) =>
      `${a.from ?? ""}${String(a.source)}`.localeCompare(`${b.from ?? ""}${String(b.source)}`),
    );
}

describe("erp-core-fx-rate-refresh across sources and pegs (ADR-0529)", () => {
  const pegs = composeUsdPegs(true, []);

  it("gives an AED-functional tenant every currency, each marked with where it came from", async () => {
    const oxr = jsonSource("openexchangerates", OXR_LIMITED);
    const h = harness({ fxRates: { sources: [staticSource(), oxr], pegs } });
    const ids = await fxTenant(h, ["AED", "USD", "EUR", "SAR", "EGP", "GBP", "KWD", "JPY"], "AED");
    const r = await h.run("erp-core-fx-rate-refresh");
    expect(r).toMatchObject({
      status: "completed",
      output: {
        recorded: 7,
        sources: ["ecb", "openexchangerates"],
        rateDates: { ecb: "2026-02-27", openexchangerates: "2026-06-17" },
        bySource: { peg: 7 },
        functional: "AED",
        unquoted: [],
        pegs: ["AED", "BHD", "JOD", "OMR", "QAR", "SAR"],
      },
    });
    const got = await ratesInto(h, ids, "AED");
    expect(got.map(({ from, rate, source, date }) => [from, rate, source, date])).toEqual([
      ["EGP", "0.0755464130", "peg", "2026-06-17"],
      ["EUR", "3.9736450000", "peg", "2026-02-27"],
      ["GBP", "4.7585713430", "peg", "2026-02-27"],
      // 3.6725 × 1.0820 / 174.42
      ["JPY", "0.0227820491", "peg", "2026-02-27"],
      ["KWD", "11.9426233773", "peg", "2026-06-17"],
      ["SAR", "0.9793333333", "peg", "2026-02-27"],
      ["USD", "3.6725000000", "peg", "2026-02-27"],
    ]);
    for (const g of got)
      expect(g.basis).toContain("peg AED 3.6725 per USD (Central Bank of the UAE)");
    expect(got.find((g) => g.from === "EGP")?.basis).toContain(
      "openexchangerates 2026-06-17T10:00:00.000Z per USD: EGP 48.6125",
    );
    expect(await h.run("erp-core-fx-rate-refresh")).toMatchObject({
      output: { already_recorded: 7 },
    });
    expect(await ratesInto(h, ids, "AED")).toHaveLength(7);
  });

  it("gives an EGP-functional tenant market rates from the provider, and a peg only for what it lacks", async () => {
    const h = harness({
      fxRates: { sources: [staticSource(), jsonSource("openexchangerates", OXR_LIMITED)], pegs },
    });
    const ids = await fxTenant(h, ["EGP", "EUR", "USD", "AED", "GBP"], "EGP");
    expect(await h.run("erp-core-fx-rate-refresh")).toMatchObject({
      status: "completed",
      output: { recorded: 3, bySource: { provider: 2, peg: 1 }, unquoted: ["GBP"] },
    });
    expect(
      (await ratesInto(h, ids, "EGP")).map(({ from, rate, source }) => [from, rate, source]),
    ).toEqual([
      ["AED", "13.2368958475", "peg"],
      ["EUR", "52.5987487746", "provider"],
      ["USD", "48.6125000000", "provider"],
    ]);
  });

  it("adds a market rate beside a peg derivation for the same date, never a peg beside a market rate, and never touches a person's", async () => {
    const sameDayOxr = (aed: string) =>
      jsonSource("openexchangerates", OXR_DOC(1772193600, `"AED":${aed},"EUR":0.924214,"USD":1`));
    const pegOnly = harness({ fxRates: { sources: [staticSource()], pegs } });
    const ids = await fxTenant(pegOnly, ["AED", "USD", "SAR"], "AED");
    await pegOnly.seed("ExchangeRate", {
      from_currency_id: ids["SAR"],
      to_currency_id: ids["AED"],
      rate_type: "spot",
      rate_date: "2026-02-27",
      rate: "0.98",
      source: "manual",
    });
    expect(await pegOnly.run("erp-core-fx-rate-refresh")).toMatchObject({
      output: { recorded: 1, already_recorded: 1 },
    });
    // The same store, now read with a market source quoting AED on the ECB's own date.
    const withMarket = { sources: [staticSource(), sameDayOxr("3.6729")], pegs };
    const providers = buildErpJobProviders({
      admits: SERVED_EVERYWHERE,
      coverage: pegOnly.coverage,
      resolveAccess: async () => ({ kind: "access", access: pegOnly.compiled.systemEntityAccess }),
      tenantStanding: NO_TENANT_REGISTRY_STANDING,
      settings: pegOnly.settings,
      fxRates: withMarket,
      now: () => new Date(FIRE),
    });
    const provider = providers.find(
      (p): p is Extract<JobHandlerProvider, { serves: "job" }> =>
        p.serves === "job" && p.jobId === "erp-core-fx-rate-refresh",
    );
    const runWith = () =>
      provider!.handler({
        runId: "run-2",
        tenantId: TENANT,
        jobDefinitionId: "erp-core-fx-rate-refresh",
        jobKind: "scheduled",
        attempts: 1,
        trigger: { kind: "scheduled", cron: "0 4 * * *", fireAt: FIRE },
        input: {},
        signal: new AbortController().signal,
      });
    expect(await runWith()).toMatchObject({
      output: {
        recorded: 1,
        outranked_lower_source: 1,
        already_recorded: 1,
        bySource: { provider: 1 },
      },
    });
    expect(await runWith()).toMatchObject({ output: { already_recorded: 2 } });
    expect(
      (await ratesInto(pegOnly, ids, "AED")).map(({ from, rate, source }) => [from, rate, source]),
    ).toEqual([
      ["SAR", "0.98", "manual"],
      ["USD", "3.6725000000", "peg"],
      ["USD", "3.6729000000", "provider"],
    ]);
    // Back to pegs alone: a peg is not written beside the market rate already there.
    expect(await pegOnly.run("erp-core-fx-rate-refresh")).toMatchObject({
      output: { already_recorded: 2 },
    });
  });

  it("fails the whole run, writing nothing, when any configured source cannot be read", async () => {
    const down: FxRatesSource = {
      name: "openexchangerates",
      url: "https://oxr.test/latest.json",
      latest: async () => {
        throw new FxRatesUnavailable("the Open Exchange Rates document answered HTTP 503", true);
      },
    };
    const h = harness({ fxRates: { sources: [staticSource(), down], pegs } });
    const ids = await fxTenant(h, ["AED", "USD", "EUR"], "AED");
    expect(await h.run("erp-core-fx-rate-refresh")).toMatchObject({
      status: "failed",
      retryable: true,
      error: { code: "rates_unavailable", message: expect.stringMatching(/^openexchangerates: /) },
    });
    expect(await ratesInto(h, ids, "AED")).toEqual([]);
  });

  it("refuses an AED-functional tenant by name when no peg is declared and no source quotes AED", async () => {
    const h = harness({ fxRates: { sources: [staticSource()], pegs: new Map() } });
    await fxTenant(h, ["AED", "USD"], "AED");
    expect(await h.run("erp-core-fx-rate-refresh")).toMatchObject({
      error: {
        code: "functional_currency_unquoted",
        message: expect.stringMatching(/no declared peg/),
      },
    });
  });
});

// ── sales activities (ADR-0565) ──
describe("the activity due reminder", () => {
  const OWNER = "00000000-0000-4000-8000-0000000000c1";
  const CREATOR = "00000000-0000-4000-8000-0000000000c2";

  function recording() {
    const sent: DispatchInput[] = [];
    const keys = new Set<string>();
    const notices: NoticeRecorder = {
      record: async (d) => {
        if (keys.has(d.idempotencyKey)) return false;
        keys.add(d.idempotencyKey);
        sent.push(d);
        return true;
      },
    };
    return { sent, notices };
  }

  it("tells each open activity's owner once when it falls due, and the creator when it names no owner", async () => {
    const { sent, notices } = recording();
    const h = harness({ notices });
    await h.seed("Activity", {
      kind: "call",
      subject: "Call back",
      state: "open",
      due_at: "2026-03-01T15:00:00.000Z",
      owner_user_id: OWNER,
    });
    await h.seed("Activity", {
      kind: "task",
      subject: "Send quote",
      state: "open",
      due_at: "2026-02-27T09:00:00.000Z",
      created_by: CREATOR,
    });
    await h.seed("Activity", {
      kind: "task",
      subject: "Later",
      state: "open",
      due_at: "2026-03-05T09:00:00.000Z",
      owner_user_id: OWNER,
    });
    await h.seed("Activity", {
      kind: "task",
      subject: "Done",
      state: "done",
      due_at: "2026-02-20T09:00:00.000Z",
      owner_user_id: OWNER,
    });
    await h.seed("Activity", {
      kind: "note",
      subject: "No date",
      state: "open",
      owner_user_id: OWNER,
    });
    const first = await h.run("erp-core-activity-due-reminder");
    expect(first).toMatchObject({ status: "completed" });
    expect(sent.map((d) => [d.audienceJson, d.correlationId?.split(":")[0]])).toEqual(
      expect.arrayContaining([
        [{ kind: "specific_user", userId: OWNER }, "due_today"],
        [{ kind: "specific_user", userId: CREATOR }, "overdue"],
      ]),
    );
    expect(sent).toHaveLength(2);
    for (const d of sent)
      expect(automationNoticeContent(d.templateId, d.correlationId, () => null)?.href).toMatch(
        /^\/e\/activities\//,
      );
    await h.run("erp-core-activity-due-reminder");
    expect(sent).toHaveLength(2);
  });
});
