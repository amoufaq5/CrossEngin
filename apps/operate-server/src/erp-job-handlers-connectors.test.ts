import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { Manifest } from "@crossengin/kernel";
import {
  compileOperateServer,
  InMemoryEntityStore,
  InMemorySettingsStore,
  NO_TENANT_REGISTRY_STANDING,
  type EntityRecord,
  type EntityWriteAuditEvent,
} from "@crossengin/operate-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import type {
  JobHandlerContext,
  JobHandlerProvider,
  JobHandlerResult,
} from "@crossengin/workflow-runtime-pg";
import { describe, expect, it } from "vitest";

import {
  automationNoticeContent,
  PACK_REMINDERS,
  type NoticeRecorder,
} from "./automation-notices.js";
import {
  buildDhlTrackingClient,
  dhlAnswer,
  type CarrierTrackingClient,
  type TrackingAnswer,
} from "./carrier-tracking.js";
import {
  buildErpJobProviders,
  caseSlaStage,
  ERP_JOB_ABSENCES,
  ERP_JOB_SOURCE_ABSENCES,
  erpJobCoverage,
  type CarrierTracking,
  type JobAccessResolver,
} from "./erp-job-handlers.js";
import { loadBuiltinPack } from "./manifest-source.js";
import type { DispatchInput } from "./notification-store.js";
import {
  buildStripeChargeReader,
  checkRestrictedKey,
  GatewayKeyUnopenable,
  openGatewayKey,
  sealGatewayKey,
  StripeUnavailable,
  stripeAmountToDecimal,
  type StripeCharge,
} from "./payment-gateway.js";
import type { OpenedPaymentGateway, PaymentGatewaySource } from "./payment-gateway-store.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const FIRE = "2026-03-01T12:00:00.000Z";
const SERVED_EVERYWHERE = async (): Promise<{ readonly kind: "served" }> => ({ kind: "served" });

class RecordingNotices implements NoticeRecorder {
  readonly recorded: DispatchInput[] = [];
  private readonly keys = new Set<string>();
  async record(dispatch: DispatchInput): Promise<boolean> {
    if (this.keys.has(dispatch.idempotencyKey)) return false;
    this.keys.add(dispatch.idempotencyKey);
    this.recorded.push(dispatch);
    return true;
  }
}

function harness(opts: {
  manifest?: Manifest;
  roles?: readonly string[];
  notices?: NoticeRecorder | null;
  paymentGateway?: PaymentGatewaySource | null;
  carrierTracking?: CarrierTracking | null;
}) {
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
    segregationOfDuties: false,
  });
  const coverage = erpJobCoverage(manifest, opts.roles ?? ["erp_admin"], {
    segregationOfDuties: false,
    fxRatesSources: [],
    paymentGatewaySync: opts.paymentGateway !== undefined && opts.paymentGateway !== null,
    shipmentTracking:
      opts.carrierTracking !== undefined && opts.carrierTracking !== null ? "dhl" : null,
  });
  const resolveAccess: JobAccessResolver = async () => ({
    kind: "access",
    access: compiled.systemEntityAccess,
  });
  const providers = buildErpJobProviders({
    admits: SERVED_EVERYWHERE,
    coverage,
    resolveAccess,
    tenantStanding: NO_TENANT_REGISTRY_STANDING,
    settings,
    fxRates: null,
    notices: opts.notices ?? null,
    paymentGateway: opts.paymentGateway ?? null,
    carrierTracking: opts.carrierTracking ?? null,
    now: () => new Date(FIRE),
  });
  const seed = (entity: string, record: EntityRecord): Promise<EntityRecord> =>
    store.create(TENANT, entity, { created_at: FIRE, updated_at: FIRE, ...record });
  const run = (jobId: string): Promise<JobHandlerResult> => {
    const provider = providers.find(
      (p): p is Extract<JobHandlerProvider, { serves: "job" }> =>
        p.serves === "job" && p.jobId === jobId,
    );
    if (provider === undefined) throw new Error(`no provider for ${jobId}`);
    const ctx: JobHandlerContext = {
      runId: "run-1",
      tenantId: TENANT,
      jobDefinitionId: jobId,
      jobKind: "scheduled",
      attempts: 1,
      trigger: { kind: "scheduled", cron: "0 * * * *", fireAt: FIRE },
      input: {},
      signal: new AbortController().signal,
    };
    return provider.handler(ctx);
  };
  return { store, settings, audited, coverage, run, seed };
}

const day = (offset: number): string =>
  new Date(Date.parse(FIRE) + offset * 86_400_000).toISOString().slice(0, 10);
const instant = (offsetHours: number): string =>
  new Date(Date.parse(FIRE) + offsetHours * 3_600_000).toISOString();

describe("industry pack jobs (ADR-0604)", () => {
  const PACK_ROLES: Readonly<Record<string, string>> = {
    "erp-construction": "project_manager",
    "erp-education": "registrar",
    "erp-government": "case_worker",
    "erp-grocery": "receiving_clerk",
    "erp-healthcare": "front_desk",
  };
  const REMINDER: Readonly<Record<string, string>> = {
    "erp-construction": "erp-construction-milestone-reminder",
    "erp-education": "erp-education-enrollment-reminder",
    "erp-government": "erp-government-case-sla-reminder",
    "erp-grocery": "erp-grocery-expiring-lots-reminder",
    "erp-healthcare": "erp-healthcare-appointment-reminder",
  };

  it.each(Object.keys(PACK_ROLES))(
    "%s: declined by grant under erp_admin alone, served once its pack role is added",
    async (pack) => {
      const manifest = await loadBuiltinPack(pack as never);
      const jobId = REMINDER[pack]!;
      const alone = erpJobCoverage(manifest, ["erp_admin"], {
        segregationOfDuties: false,
        fxRatesSources: [],
      });
      expect(alone.handled).not.toContain(jobId);
      expect(alone.declined.find((d) => d.jobId === jobId)?.reason).toMatch(
        /holds no grant to list /,
      );
      const withRole = erpJobCoverage(manifest, ["erp_admin", PACK_ROLES[pack]!], {
        segregationOfDuties: false,
        fxRatesSources: [],
      });
      expect(withRole.handled).toContain(jobId);
      expect(withRole.partial.find((p) => p.jobId === jobId)?.reason.length).toBeGreaterThan(40);
    },
  );

  it("serves retail's low-stock reminder under erp_admin, since it reads the inherited inventory items", async () => {
    const coverage = erpJobCoverage(await loadBuiltinPack("erp-retail"), ["erp_admin"], {
      segregationOfDuties: false,
      fxRatesSources: [],
    });
    expect(coverage.handled).toContain("erp-retail-low-stock-reminder");
  });

  it("declines every event-triggered industry job by name, and every shipped declaration has an answer", async () => {
    for (const id of [
      "erp-construction-inspection-completed-handler",
      "erp-education-grade-posted-handler",
      "erp-government-permit-issued-handler",
      "erp-healthcare-lab-result-received-handler",
      "erp-retail-order-placed-handler",
    ]) {
      expect(ERP_JOB_ABSENCES[id]?.length ?? 0).toBeGreaterThan(60);
    }
    // No declaration in any shipped pack is left with neither a handler nor a reason (the `continue`
    // that used to leave the industry jobs as `handler_missing`).
    for (const pack of [
      "erp-core",
      "erp-retail",
      "erp-grocery",
      "erp-healthcare",
      "erp-construction",
      "erp-education",
      "erp-government",
      "erp-pharma",
    ] as const) {
      const manifest = await loadBuiltinPack(pack);
      const coverage = erpJobCoverage(manifest, ["erp_admin", ...Object.values(PACK_ROLES)], {
        segregationOfDuties: false,
        fxRatesSources: [],
      });
      const answered = new Set([...coverage.handled, ...coverage.declined.map((d) => d.jobId)]);
      expect(Object.keys(manifest.jobs ?? {}).filter((id) => !answered.has(id))).toEqual([]);
    }
  });

  it("says why the tax and enrichment jobs stay declined, in their true state", () => {
    expect(ERP_JOB_ABSENCES["erp-core-tax-calculation"]).toMatch(/ADR-0432/);
    expect(ERP_JOB_ABSENCES["erp-core-crm-lead-enrichment"]).toMatch(/consent/);
    expect(ERP_JOB_SOURCE_ABSENCES["erp-core-payment-gateway-sync"]).toMatch(
      /--payment-gateway-sync/,
    );
    expect(ERP_JOB_SOURCE_ABSENCES["erp-core-shipment-tracking-sync"]).toMatch(
      /--shipment-tracking dhl/,
    );
  });

  it("construction: tells project managers about late and near projects and late work orders, once per set", async () => {
    const notices = new RecordingNotices();
    const h = harness({
      manifest: await loadBuiltinPack("erp-construction"),
      roles: ["erp_admin", "project_manager"],
      notices,
    });
    await h.seed("Project", {
      name: "Late",
      project_code: "P1",
      status: "active",
      target_completion_date: day(-1),
      account_id: "a1",
    });
    await h.seed("Project", {
      name: "Soon",
      project_code: "P2",
      status: "active",
      target_completion_date: day(10),
      account_id: "a1",
    });
    await h.seed("Project", {
      name: "Far",
      project_code: "P3",
      status: "active",
      target_completion_date: day(40),
      account_id: "a1",
    });
    await h.seed("Project", {
      name: "Held",
      project_code: "P4",
      status: "on_hold",
      target_completion_date: day(-5),
      account_id: "a1",
    });
    await h.seed("WorkOrder", {
      wo_number: "W1",
      description: "x",
      status: "scheduled",
      scheduled_date: day(-2),
      project_id: "p",
    });
    const first = await h.run("erp-construction-milestone-reminder");
    expect(first).toMatchObject({
      status: "completed",
      output: {
        projects_past_target_completion: 1,
        projects_due_within_14_days: 1,
        work_orders_past_scheduled_date: 1,
        found: 3,
        notices_raised: 1,
      },
    });
    expect(notices.recorded[0]?.audienceJson).toEqual({
      kind: "role_in_tenant",
      tenantId: TENANT,
      roleSlug: "project_manager",
    });
    const content = automationNoticeContent(
      notices.recorded[0]!.templateId,
      notices.recorded[0]!.correlationId,
      () => null,
    );
    expect(content?.title).toBe("3 projects and work orders to act on");
    expect(content?.href).toBe(PACK_REMINDERS.construction_schedule.href);
    const second = await h.run("erp-construction-milestone-reminder");
    expect((second as { output: Record<string, number> }).output["notices_raised"]).toBeUndefined();
  });

  it("government: counts overdue and near-SLA open cases and leaves the rest", async () => {
    const notices = new RecordingNotices();
    const h = harness({
      manifest: await loadBuiltinPack("erp-government"),
      roles: ["erp_admin", "case_worker"],
      notices,
    });
    const base = { citizen_id: "c1", category: "benefits", summary: "s", opened_at: instant(-100) };
    await h.seed("Case", { ...base, case_number: "C1", state: "intake", sla_due_at: instant(-1) });
    await h.seed("Case", {
      ...base,
      case_number: "C2",
      state: "under_review",
      sla_due_at: instant(5),
    });
    await h.seed("Case", { ...base, case_number: "C3", state: "intake", sla_due_at: instant(48) });
    await h.seed("Case", {
      ...base,
      case_number: "C4",
      state: "approved",
      sla_due_at: instant(-1),
    });
    await h.seed("Case", { ...base, case_number: "C5", state: "intake" });
    expect(await h.run("erp-government-case-sla-reminder")).toMatchObject({
      status: "completed",
      output: {
        cases_overdue: 1,
        cases_due_within_24h: 1,
        cases_without_sla: 1,
        found: 2,
        notices_raised: 1,
      },
    });
  });

  it("grocery: names expiring and expired lots and changes nothing", async () => {
    const notices = new RecordingNotices();
    const h = harness({
      manifest: await loadBuiltinPack("erp-grocery"),
      roles: ["erp_admin", "receiving_clerk"],
      notices,
    });
    const base = { product_id: "p1", supplier_id: "s1", quantity: "1", received_at: instant(-200) };
    const expired = await h.seed("PerishableLot", {
      ...base,
      lot_code: "L1",
      state: "on_shelf",
      expiration_date: day(-1),
    });
    await h.seed("PerishableLot", {
      ...base,
      lot_code: "L2",
      state: "received",
      expiration_date: day(2),
    });
    await h.seed("PerishableLot", {
      ...base,
      lot_code: "L3",
      state: "on_shelf",
      expiration_date: day(10),
    });
    await h.seed("PerishableLot", {
      ...base,
      lot_code: "L4",
      state: "depleted",
      expiration_date: day(-1),
    });
    expect(await h.run("erp-grocery-expiring-lots-reminder")).toMatchObject({
      status: "completed",
      output: { lots_expired: 1, lots_expiring_within_3_days: 1, found: 2, notices_raised: 1 },
    });
    expect((await h.store.get(TENANT, "PerishableLot", expired["id"] as string))?.["state"]).toBe(
      "on_shelf",
    );
  });

  it("healthcare: moves a day-old scheduled encounter to no_show through the transition, once", async () => {
    const h = harness({
      manifest: await loadBuiltinPack("erp-healthcare"),
      roles: ["erp_admin", "front_desk"],
    });
    const base = { patient_id: "pt1", encounter_type: "office_visit" };
    const stale = await h.seed("Encounter", {
      ...base,
      encounter_number: "E1",
      state: "scheduled",
      scheduled_at: instant(-30),
    });
    const recent = await h.seed("Encounter", {
      ...base,
      encounter_number: "E2",
      state: "scheduled",
      scheduled_at: instant(-2),
    });
    await h.seed("Encounter", {
      ...base,
      encounter_number: "E3",
      state: "scheduled",
      scheduled_at: instant(6),
    });
    expect(await h.run("erp-healthcare-appointment-reminder")).toEqual({
      status: "completed",
      output: { encounters_within_24_hours: 1, marked_no_show: 1 },
    });
    expect((await h.store.get(TENANT, "Encounter", stale["id"] as string))?.["state"]).toBe(
      "no_show",
    );
    expect((await h.store.get(TENANT, "Encounter", recent["id"] as string))?.["state"]).toBe(
      "scheduled",
    );
    expect(h.audited.find((e) => e.action === "transition")).toMatchObject({
      origin: { kind: "job", jobId: "erp-healthcare-appointment-reminder" },
    });
    expect(await h.run("erp-healthcare-appointment-reminder")).toEqual({
      status: "completed",
      output: { encounters_within_24_hours: 1 },
    });
  });

  it("education and retail: find pending enrollments and items below their reorder point", async () => {
    const edu = harness({
      manifest: await loadBuiltinPack("erp-education"),
      roles: ["erp_admin", "registrar"],
      notices: new RecordingNotices(),
    });
    await edu.seed("Enrollment", {
      student_id: "s1",
      course_id: "c1",
      enrollment_number: "N1",
      term: "fall",
      status: "enrolled",
      enrolled_at: instant(-5),
    });
    await edu.seed("Enrollment", {
      student_id: "s1",
      course_id: "c2",
      enrollment_number: "N2",
      term: "fall",
      status: "active",
      enrolled_at: instant(-5),
    });
    expect(await edu.run("erp-education-enrollment-reminder")).toMatchObject({
      output: { enrollments_not_activated: 1, notices_raised: 1 },
    });

    const retail = harness({ manifest: await loadBuiltinPack("erp-retail"), notices: null });
    const low = await retail.seed("Item", {
      sku: "A",
      name: "A",
      status: "active",
      reorder_point: "10",
    });
    const ok = await retail.seed("Item", {
      sku: "B",
      name: "B",
      status: "active",
      reorder_point: "1",
    });
    await retail.seed("StockLevel", {
      item_id: low["id"],
      warehouse_id: "w1",
      quantity_on_hand: "4",
    });
    await retail.seed("StockLevel", {
      item_id: low["id"],
      warehouse_id: "w2",
      quantity_on_hand: "5",
    });
    await retail.seed("StockLevel", {
      item_id: ok["id"],
      warehouse_id: "w1",
      quantity_on_hand: "3",
    });
    expect(await retail.run("erp-retail-low-stock-reminder")).toMatchObject({
      output: {
        items_with_reorder_point: 2,
        below_reorder_point: 1,
        found: 1,
        notices_not_configured: 1,
      },
    });
  });

  it("caseSlaStage reads the due instant against the run's time", () => {
    const at = new Date(FIRE);
    expect(caseSlaStage(instant(-1), at)).toBe("overdue");
    expect(caseSlaStage(instant(24), at)).toBe("due_within_24h");
    expect(caseSlaStage(instant(25), at)).toBeNull();
    expect(caseSlaStage("not a date", at)).toBeNull();
  });
});

// ── payment gateway (ADR-0604) ──

const SECRET = new TextEncoder().encode("crossengin-payment-gateway-secret-0123456789XYZ!");

function charge(over: Partial<StripeCharge> & { readonly id: string }): StripeCharge {
  return {
    created: Math.floor(Date.parse(FIRE) / 1000) - 60,
    amount: 12_000,
    amountCaptured: 12_000,
    amountRefunded: 0,
    currency: "usd",
    status: "succeeded",
    paid: true,
    livemode: false,
    metadata: {},
    fee: 378,
    ...over,
  };
}

class FakeGateway implements PaymentGatewaySource {
  recorded: { syncedThrough: string | null; lastSyncError: string | null }[] = [];
  constructor(
    private readonly gw: OpenedPaymentGateway | null,
    private readonly list: () => Promise<readonly StripeCharge[]>,
  ) {}
  async open(): Promise<OpenedPaymentGateway | null> {
    return this.gw;
  }
  charges(): Promise<readonly StripeCharge[]> {
    return this.list();
  }
  async record(
    _t: string,
    o: { syncedThrough: string | null; lastSyncError: string | null },
  ): Promise<void> {
    this.recorded.push(o);
  }
}

describe("erp-core-payment-gateway-sync (ADR-0604)", () => {
  const GW: OpenedPaymentGateway = {
    key: "rk_test_xxxxxxxxxxxxxxxx",
    environment: "test",
    syncedThrough: "2026-03-01T00:00:00.000Z",
  };

  it("records a settled charge naming an invoice as a completed payment, once, with Stripe's fee", async () => {
    let charges: readonly StripeCharge[] = [];
    const gateway = new FakeGateway(GW, async () => charges);
    const h = harness({ paymentGateway: gateway });
    expect(h.coverage.handled).toContain("erp-core-payment-gateway-sync");
    const invoice = await h.seed("Invoice", {
      account_id: "acc1",
      invoice_number: "INV-9",
      state: "sent",
      currency: "USD",
      issue_date: "2026-02-01",
      due_date: "2026-03-01",
      subtotal: "120.00",
      tax_total: "0.00",
      total: "120.00",
      document_type: "invoice",
    });
    charges = [
      charge({ id: "ch_paid1", metadata: { crossengin_invoice_id: invoice["id"] as string } }),
      charge({ id: "ch_nometa" }),
      charge({ id: "ch_eur", currency: "eur", metadata: { crossengin_invoice_number: "INV-9" } }),
      charge({
        id: "ch_fail",
        status: "failed",
        paid: false,
        metadata: { crossengin_invoice_number: "INV-9" },
      }),
      charge({ id: "ch_gone", metadata: { crossengin_invoice_number: "INV-404" } }),
    ];
    const first = await h.run("erp-core-payment-gateway-sync");
    expect(first).toMatchObject({
      status: "completed",
      output: {
        charges_read: 5,
        payments_created: 1,
        payments_completed: 1,
        skipped_no_invoice_named: 1,
        skipped_currency_mismatch: 1,
        skipped_not_settled: 1,
        skipped_invoice_not_found: 1,
      },
    });
    const payments = (
      await h.store.listPage(TENANT, "Payment", { limit: 10, cursor: null, sort: [], filters: [] })
    ).records;
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({
      reference: "ch_paid1",
      state: "completed",
      method: "card",
      direction: "inbound",
      amount: "120.000",
      fee_amount: "3.780",
      currency: "USD",
      invoice_id: invoice["id"],
    });
    expect(gateway.recorded.at(-1)).toEqual({
      syncedThrough: new Date(charges[0]!.created * 1000).toISOString(),
      lastSyncError: null,
    });
    const again = await h.run("erp-core-payment-gateway-sync");
    expect((again as { output: Record<string, number> }).output["already_recorded"]).toBe(1);
    expect(
      (
        await h.store.listPage(TENANT, "Payment", {
          limit: 10,
          cursor: null,
          sort: [],
          filters: [],
        })
      ).records,
    ).toHaveLength(1);
  });

  it("holds the watermark before a charge Stripe still reports pending, and not before a failed one", async () => {
    const base = Math.floor(Date.parse(FIRE) / 1000) - 600;
    const gateway = new FakeGateway(GW, async () => [
      charge({ id: "ch_failed", created: base, status: "failed", paid: false }),
      charge({
        id: "ch_pending",
        created: base + 10,
        status: "pending",
        paid: false,
        metadata: { crossengin_invoice_number: "INV-9" },
      }),
      charge({ id: "ch_later", created: base + 20 }),
    ]);
    const out = await harness({ paymentGateway: gateway }).run("erp-core-payment-gateway-sync");
    expect(out).toMatchObject({
      status: "completed",
      output: { skipped_not_settled: 2, skipped_no_invoice_named: 1 },
    });
    expect(gateway.recorded.at(-1)?.syncedThrough).toBe(new Date((base + 10) * 1000).toISOString());
  });

  it("does nothing for a company with no connection, and fails retryably when Stripe is down", async () => {
    expect(
      await harness({ paymentGateway: new FakeGateway(null, async () => []) }).run(
        "erp-core-payment-gateway-sync",
      ),
    ).toEqual({
      status: "completed",
      output: { not_connected: 1 },
    });
    const down = new FakeGateway(GW, async () => {
      throw new StripeUnavailable("Stripe answered 503", true);
    });
    expect(
      await harness({ paymentGateway: down }).run("erp-core-payment-gateway-sync"),
    ).toMatchObject({
      status: "failed",
      retryable: true,
      error: { code: "payment_gateway_unavailable" },
    });
    expect(down.recorded).toEqual([{ syncedThrough: null, lastSyncError: "Stripe answered 503" }]);
  });

  it("refuses a key sealed under another secret by name, not with a crash", async () => {
    const gw = new FakeGateway(GW, async () => []);
    gw.open = async () => {
      throw new GatewayKeyUnopenable("stripe");
    };
    expect(
      await harness({ paymentGateway: gw }).run("erp-core-payment-gateway-sync"),
    ).toMatchObject({
      status: "failed",
      retryable: false,
      error: { code: "payment_gateway_key_unopenable" },
    });
  });

  it("is declined by name without the flag", () => {
    const coverage = erpJobCoverage(buildErpCorePack(), ["erp_admin"], {
      segregationOfDuties: false,
      fxRatesSources: [],
    });
    expect(
      coverage.declined.find((d) => d.jobId === "erp-core-payment-gateway-sync")?.reason,
    ).toMatch(/PAYMENT_GATEWAY_SECRET/);
  });

  it("refuses under segregation of duties, since completing a payment is approve-class", () => {
    const coverage = erpJobCoverage(buildErpCorePack(), ["erp_admin"], {
      segregationOfDuties: true,
      fxRatesSources: [],
      paymentGatewaySync: true,
    });
    expect(coverage.handled).not.toContain("erp-core-payment-gateway-sync");
  });
});

describe("Stripe pieces (ADR-0604)", () => {
  it("accepts a restricted key and refuses a secret key by name", () => {
    // Assembled at run time so no live-key-shaped literal sits in the tree (the secret-value rule).
    const live = (prefix: string): string => `${prefix}_${"live"}_abcdefghijklmnop1234`;
    expect(checkRestrictedKey(live("rk"))).toEqual({ ok: true, environment: "live", hint: "1234" });
    expect(checkRestrictedKey(live("sk"))).toEqual({ ok: false, reason: "secret_key_refused" });
    expect(checkRestrictedKey("rk_test_short")).toEqual({
      ok: false,
      reason: "not_a_restricted_key",
    });
  });

  it("seals per tenant, so a row copied to another company does not open", () => {
    const sealed = sealGatewayKey(SECRET, TENANT, "stripe", "rk_test_abcdefghijklmnop");
    expect(sealed).not.toContain("rk_test");
    expect(openGatewayKey(SECRET, TENANT, "stripe", sealed)).toBe("rk_test_abcdefghijklmnop");
    expect(() =>
      openGatewayKey(SECRET, "22222222-2222-4222-8222-222222222222", "stripe", sealed),
    ).toThrow(GatewayKeyUnopenable);
  });

  it("turns a Stripe integer into the ledger's decimal exactly, and refuses an ambiguous exponent", () => {
    expect(stripeAmountToDecimal(12_345, "usd")).toBe("123.45");
    expect(stripeAmountToDecimal(5, "usd")).toBe("0.05");
    expect(stripeAmountToDecimal(1500, "jpy")).toBe("1500");
    expect(stripeAmountToDecimal(12_340, "kwd")).toBe("12.340");
    expect(stripeAmountToDecimal(100, "huf")).toBeNull();
  });

  it("reads every page of the window, oldest first, sending the key as a bearer token", async () => {
    const calls: string[] = [];
    const page = (ids: string[], more: boolean) => ({
      data: ids.map((id, i) => ({
        id,
        created: 1_000 + i,
        amount: 100,
        currency: "usd",
        status: "succeeded",
        paid: true,
        metadata: {},
        balance_transaction: { currency: "usd", fee: 3 },
      })),
      has_more: more,
    });
    const reader = buildStripeChargeReader({
      baseUrl: "http://127.0.0.1:9",
      fetch: async (url, init) => {
        calls.push(url);
        expect(init.headers["authorization"]).toBe("Bearer rk_test_k");
        const body = url.includes("starting_after")
          ? page(["ch_a"], false)
          : page(["ch_c", "ch_b"], true);
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      },
    });
    const got = await reader.chargesSince("rk_test_k", 900);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("starting_after=ch_b");
    expect(calls[0]).toContain("created%5Bgte%5D=900");
    // ch_c and ch_a share created 1000 (ties broken by id), ch_b is 1001.
    expect(got.map((c) => c.id)).toEqual(["ch_a", "ch_c", "ch_b"]);
    expect(got.every((c) => c.fee === 3)).toBe(true);
  });

  it("names a refused key as non-retryable and a rate limit as retryable", async () => {
    const answering = (status: number) =>
      buildStripeChargeReader({
        fetch: async () => ({ ok: false, status, text: async () => "{}" }),
      });
    await expect(answering(401).chargesSince("rk_test_k", 0)).rejects.toMatchObject({
      retryable: false,
    });
    await expect(answering(429).chargesSince("rk_test_k", 0)).rejects.toMatchObject({
      retryable: true,
    });
  });
});

// ── carrier tracking (ADR-0604) ──

function fakeCarrier(
  answers: Readonly<Record<string, TrackingAnswer>>,
): CarrierTrackingClient & { asked: string[] } {
  const asked: string[] = [];
  return {
    carrier: "dhl",
    asked,
    matches: (t) => /dhl/i.test(t),
    track: async (n) => {
      asked.push(n);
      return answers[n] ?? { kind: "not_found" };
    },
  };
}

describe("erp-core-shipment-tracking-sync (ADR-0604)", () => {
  it("records the carrier's status and delivers a delivered shipment through the transition", async () => {
    const client = fakeCarrier({
      "111": { kind: "found", status: "delivered", statusAt: "2026-03-01T09:00:00.000Z" },
      "222": { kind: "found", status: "in_transit", statusAt: "2026-02-28T20:00:00.000Z" },
    });
    const h = harness({ carrierTracking: { client, perRun: 10 } });
    expect(h.coverage.handled).toContain("erp-core-shipment-tracking-sync");
    const base = { sales_order_id: "so1", shipped_at: instant(-48) };
    const delivered = await h.seed("Shipment", {
      ...base,
      shipment_number: "S1",
      state: "shipped",
      carrier: "DHL Express",
      tracking_number: "111",
    });
    const moving = await h.seed("Shipment", {
      ...base,
      shipment_number: "S2",
      state: "shipped",
      carrier: "dhl",
      tracking_number: "222",
    });
    await h.seed("Shipment", {
      ...base,
      shipment_number: "S3",
      state: "shipped",
      carrier: "FedEx",
      tracking_number: "333",
    });
    await h.seed("Shipment", { ...base, shipment_number: "S4", state: "shipped", carrier: "DHL" });
    expect(await h.run("erp-core-shipment-tracking-sync")).toMatchObject({
      status: "completed",
      output: {
        other_carrier: 1,
        without_tracking_number: 1,
        status_delivered: 1,
        status_in_transit: 1,
        shipments_updated: 2,
        shipments_delivered: 1,
      },
    });
    expect(await h.store.get(TENANT, "Shipment", delivered["id"] as string)).toMatchObject({
      state: "delivered",
      tracking_status: "delivered",
      delivered_at: "2026-03-01T09:00:00.000Z",
    });
    expect(await h.store.get(TENANT, "Shipment", moving["id"] as string)).toMatchObject({
      state: "shipped",
      tracking_status: "in_transit",
    });
    expect(client.asked.sort()).toEqual(["111", "222"]);
  });

  it("asks at most perRun shipments and stops retryably on a quota answer", async () => {
    const client = fakeCarrier({
      a: { kind: "unavailable", retryable: true, detail: "DHL answered 429" },
    });
    const h = harness({ carrierTracking: { client, perRun: 1 } });
    await h.seed("Shipment", {
      sales_order_id: "so",
      shipment_number: "S1",
      state: "shipped",
      carrier: "DHL",
      tracking_number: "a",
    });
    await h.seed("Shipment", {
      sales_order_id: "so",
      shipment_number: "S2",
      state: "shipped",
      carrier: "DHL",
      tracking_number: "a",
    });
    expect(await h.run("erp-core-shipment-tracking-sync")).toMatchObject({
      status: "failed",
      retryable: true,
      error: { code: "carrier_unavailable" },
    });
    expect(client.asked).toHaveLength(1);
  });

  it("maps DHL's documented status codes and sends the key in its header", async () => {
    expect(
      dhlAnswer({
        shipments: [{ status: { statusCode: "transit", timestamp: "2026-03-01T08:00:00Z" } }],
      }),
    ).toEqual({
      kind: "found",
      status: "in_transit",
      statusAt: "2026-03-01T08:00:00.000Z",
    });
    expect(dhlAnswer({ shipments: [{ status: { statusCode: "failure" } }] })).toMatchObject({
      status: "exception",
      statusAt: null,
    });
    expect(dhlAnswer({ shipments: [] })).toEqual({ kind: "not_found" });
    let headers: Record<string, string> = {};
    const client = buildDhlTrackingClient({
      apiKey: "dhl-key",
      baseUrl: "http://127.0.0.1:9",
      fetch: async (url, init) => {
        headers = init.headers;
        expect(url).toBe("http://127.0.0.1:9/track/shipments?trackingNumber=JD014600006281230704");
        return { ok: false, status: 404, text: async () => "" };
      },
    });
    expect(await client.track("JD014600006281230704")).toEqual({ kind: "not_found" });
    expect(headers["DHL-API-Key"]).toBe("dhl-key");
    expect(client.matches("DHL Express")).toBe(true);
    expect(client.matches("Adhlbert Freight")).toBe(false);
  });
});
