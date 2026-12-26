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
  buildCarrierClientsFromEnv,
  buildDhlTrackingClient,
  buildFedexTrackingClient,
  buildUpsTrackingClient,
  dhlAnswer,
  fedexAnswer,
  upsActivityTime,
  upsAnswer,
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
  type StripeDispute,
  type StripeGatewayEvent,
  type StripeRefund,
  type StripeRefundEvent,
} from "./payment-gateway.js";
import type {
  AdyenGatewaySource,
  OpenedAdyenGateway,
  OpenedPaymentGateway,
  PaymentDisputeLedger,
  PaymentDisputeRecord,
  PaymentDisputeUpsert,
  PaymentGatewaySource,
  StripeSyncOutcome,
} from "./payment-gateway-store.js";
import {
  ADYEN_REQUIRED_COLUMNS,
  buildAdyenReportReader,
  parseAdyenSettlementReport,
  type AdyenSettlementBatch,
} from "./payment-gateway-adyen.js";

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
      opts.carrierTracking !== undefined && opts.carrierTracking !== null
        ? opts.carrierTracking.clients.map((c) => c.carrier)
        : null,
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

/** The dispute ledger in memory, with `meta.payment_gateway_disputes`' never-reopen rule. */
class FakeDisputeLedger implements PaymentDisputeLedger {
  readonly rows = new Map<string, PaymentDisputeRecord>();
  private key(t: string, p: string, d: string): string {
    return `${t}|${p}|${d}`;
  }
  async get(t: string, p: PaymentDisputeRecord["provider"], d: string) {
    return this.rows.get(this.key(t, p, d)) ?? null;
  }
  async upsert(input: PaymentDisputeUpsert): Promise<PaymentDisputeRecord> {
    const k = this.key(input.tenantId, input.provider, input.disputeRef);
    const prior = this.rows.get(k);
    const next: PaymentDisputeRecord = {
      tenantId: input.tenantId,
      provider: input.provider,
      disputeRef: input.disputeRef,
      paymentRef: input.paymentRef,
      status: prior === undefined || prior.status === "open" ? input.status : prior.status,
      feeJournalEntryId: prior?.feeJournalEntryId ?? null,
    };
    this.rows.set(k, next);
    return next;
  }
  async setFeeEntry(t: string, p: PaymentDisputeRecord["provider"], d: string, entryId: string) {
    const k = this.key(t, p, d);
    const prior = this.rows.get(k);
    if (prior === undefined) return null;
    if (prior.feeJournalEntryId === null) this.rows.set(k, { ...prior, feeJournalEntryId: entryId });
    return this.rows.get(k)?.feeJournalEntryId ?? null;
  }
}

class FakeGateway implements PaymentGatewaySource {
  recorded: StripeSyncOutcome[] = [];
  eventList: readonly StripeGatewayEvent[] = [];
  refundList: readonly StripeRefund[] = [];
  disputeList: readonly StripeDispute[] = [];
  /** `GET /v1/charges/{id}` answers, by id; a charge not here answers null (not found). */
  current = new Map<string, StripeCharge>();
  readonly reads = { events: [] as number[], refunds: 0, disputes: 0, charges: [] as string[] };
  adyen: AdyenGatewaySource | null = null;
  disputeLedger: PaymentDisputeLedger | null = new FakeDisputeLedger();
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
  async events(_k: string, from: number): Promise<readonly StripeGatewayEvent[]> {
    this.reads.events.push(from);
    return this.eventList;
  }
  async refunds(): Promise<readonly StripeRefund[]> {
    this.reads.refunds += 1;
    return this.refundList;
  }
  async disputes(): Promise<readonly StripeDispute[]> {
    this.reads.disputes += 1;
    return this.disputeList;
  }
  async charge(_k: string, id: string): Promise<StripeCharge | null> {
    this.reads.charges.push(id);
    return this.current.get(id) ?? null;
  }
  async record(_t: string, o: StripeSyncOutcome): Promise<void> {
    this.recorded.push(o);
  }
}

/** The charge watermark a run recorded, and its error, as the original assertions read them. */
const chargeMark = (o: StripeSyncOutcome | undefined) => ({
  syncedThrough: o?.syncedThrough?.to ?? null,
  lastSyncError: o?.lastSyncError ?? null,
});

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
    expect(chargeMark(gateway.recorded.at(-1))).toEqual({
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
    expect(gateway.recorded.at(-1)?.syncedThrough?.to).toBe(
      new Date((base + 10) * 1000).toISOString(),
    );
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
    expect(down.recorded).toEqual([{ lastSyncError: "Stripe answered 503" }]);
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
    const h = harness({ carrierTracking: { clients: [client], perRun: 10 } });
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

  it("records a carrier's zone-less local time as local, and clears it once an instant arrives (ADR-0630)", async () => {
    const answers: Record<string, TrackingAnswer> = {
      "111": {
        kind: "found",
        status: "in_transit",
        statusAt: null,
        statusLocalTime: "2026-03-01T10:15:00",
      },
    };
    const client = fakeCarrier(answers);
    const h = harness({ carrierTracking: { clients: [client], perRun: 10 } });
    const s = await h.seed("Shipment", {
      sales_order_id: "so1",
      shipped_at: instant(-48),
      shipment_number: "S1",
      state: "shipped",
      carrier: "DHL",
      tracking_number: "111",
    });
    await h.run("erp-core-shipment-tracking-sync");
    const first = await h.store.get(TENANT, "Shipment", s["id"] as string);
    expect(first).toMatchObject({
      tracking_status: "in_transit",
      tracking_status_local_time: "2026-03-01T10:15:00",
    });
    expect(first?.["tracking_status_at"] ?? null).toBeNull();
    answers["111"] = {
      kind: "found",
      status: "in_transit",
      statusAt: "2026-03-01T15:15:00.000Z",
      statusLocalTime: null,
    };
    await h.run("erp-core-shipment-tracking-sync");
    const second = await h.store.get(TENANT, "Shipment", s["id"] as string);
    expect(second).toMatchObject({ tracking_status_at: "2026-03-01T15:15:00.000Z" });
    expect(second?.["tracking_status_local_time"] ?? null).toBeNull();
  });

  it("asks at most perRun shipments and stops retryably on a quota answer", async () => {
    const client = fakeCarrier({
      a: { kind: "unavailable", retryable: true, detail: "DHL answered 429" },
    });
    const h = harness({ carrierTracking: { clients: [client], perRun: 1 } });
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

// ── refunds, Adyen, FedEx and UPS (ADR-0622) ──

const listPayments = async (h: ReturnType<typeof harness>) =>
  (await h.store.listPage(TENANT, "Payment", { limit: 50, cursor: null, sort: [], filters: [] }))
    .records;

function refundEvent(
  id: string,
  created: number,
  chargeId: string,
  amountRefunded: number,
): StripeRefundEvent {
  return {
    kind: "refund",
    id,
    created,
    livemode: false,
    charge: charge({ id: chargeId, amountRefunded, fee: null }),
  };
}

const INVOICE_120 = {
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
};

describe("erp-core-payment-gateway-sync: refunds (ADR-0622)", () => {
  const GW: OpenedPaymentGateway = {
    key: "rk_test_xxxxxxxxxxxxxxxx",
    environment: "test",
    syncedThrough: "2026-03-01T00:00:00.000Z",
    refundsSyncedThrough: "2026-03-01T00:00:00.000Z",
  };
  const T = Math.floor(Date.parse(FIRE) / 1000);

  it("a partial refund records what the charge kept and refunds the rest, once; a full one refunds it all", async () => {
    let charges: readonly StripeCharge[] = [];
    const gateway = new FakeGateway(GW, async () => charges);
    const h = harness({ paymentGateway: gateway });
    const invoice = await h.seed("Invoice", INVOICE_120);
    charges = [charge({ id: "ch_r1", metadata: { crossengin_invoice_id: invoice["id"] as string } })];
    await h.run("erp-core-payment-gateway-sync");
    expect(await listPayments(h)).toHaveLength(1);

    // Partial: 50.00 of 120.00 refunded.
    charges = [];
    gateway.eventList = [refundEvent("evt_1", T - 30, "ch_r1", 5000)];
    const partial = await h.run("erp-core-payment-gateway-sync");
    expect(partial).toMatchObject({
      status: "completed",
      output: { refund_events_read: 1, refund_replacements_created: 1, refunds_applied: 1 },
    });
    let payments = await listPayments(h);
    const byRef = (ref: string) => payments.find((p) => p["reference"] === ref);
    expect(byRef("ch_r1")).toMatchObject({ state: "refunded", amount: "120.000" });
    expect(byRef("ch_r1~r5000")).toMatchObject({
      state: "completed",
      amount: "70.000",
      fee_amount: "3.780",
      invoice_id: invoice["id"],
    });
    expect(gateway.recorded.at(-1)?.refundsSyncedThrough).toEqual({
      to: new Date((T - 30) * 1000).toISOString(),
      readFrom: GW.refundsSyncedThrough,
    });

    // The same event again, and a stale one carrying a smaller total, change nothing.
    gateway.eventList = [
      refundEvent("evt_0", T - 40, "ch_r1", 2000),
      refundEvent("evt_1", T - 30, "ch_r1", 5000),
    ];
    const again = await h.run("erp-core-payment-gateway-sync");
    expect((again as { output: Record<string, number> }).output["refund_already_applied"]).toBe(1);
    gateway.eventList = [refundEvent("evt_0", T - 40, "ch_r1", 2000)];
    const stale = await h.run("erp-core-payment-gateway-sync");
    expect((stale as { output: Record<string, number> }).output["refund_already_applied"]).toBe(1);
    expect(await listPayments(h)).toHaveLength(2);

    // Full: the rest refunded, no replacement for zero.
    gateway.eventList = [refundEvent("evt_2", T - 20, "ch_r1", 12_000)];
    const full = await h.run("erp-core-payment-gateway-sync");
    expect(full).toMatchObject({ status: "completed", output: { refunds_applied: 1 } });
    payments = await listPayments(h);
    expect(payments).toHaveLength(2);
    expect(payments.every((p) => p["state"] === "refunded")).toBe(true);
    // Refunded total never exceeds what Stripe refunded: the ERP holds nothing, Stripe kept nothing.
  });

  it("counts a refund on a charge it never recorded, and a refund from the other environment", async () => {
    const gateway = new FakeGateway(GW, async () => []);
    gateway.eventList = [
      refundEvent("evt_x", T - 10, "ch_unknown", 100),
      { ...refundEvent("evt_live", T - 5, "ch_unknown2", 100), livemode: true },
    ];
    const out = await harness({ paymentGateway: gateway }).run("erp-core-payment-gateway-sync");
    expect(out).toMatchObject({
      status: "completed",
      output: { refund_charge_not_recorded: 1, refund_livemode_mismatch: 1 },
    });
  });

  it("holds the refund watermark at a refused charge's earliest event, though Stripe lists newest first", async () => {
    const gateway = new FakeGateway(GW, async () => []);
    const h = harness({ paymentGateway: gateway });
    const invoice = await h.seed("Invoice", INVOICE_120);
    // A payment the replacement cannot copy: its currency is not the invoice's, so the allocation
    // guard refuses the replacement and this charge's refund is not applied this run.
    await h.seed("Payment", {
      direction: "inbound",
      method: "card",
      account_id: "acc1",
      invoice_id: invoice["id"],
      amount: "120.000",
      currency: "EUR",
      reference: "ch_held",
      state: "completed",
    });
    gateway.eventList = [
      refundEvent("evt_other", T - 5, "ch_unknown", 100),
      refundEvent("evt_b", T - 10, "ch_held", 5000),
      refundEvent("evt_a", T - 50, "ch_held", 2000),
    ];
    await h.run("erp-core-payment-gateway-sync");
    expect(gateway.recorded.at(-1)?.refundsSyncedThrough).toEqual({
      to: new Date((T - 50) * 1000).toISOString(),
      readFrom: GW.refundsSyncedThrough,
    });
  });

  it("fails retryably and keeps the refund watermark when Stripe's events cannot be read", async () => {
    const gateway = new FakeGateway(GW, async () => []);
    gateway.events = async () => {
      throw new StripeUnavailable("Stripe answered 503", true);
    };
    expect(
      await harness({ paymentGateway: gateway }).run("erp-core-payment-gateway-sync"),
    ).toMatchObject({
      status: "failed",
      retryable: true,
      error: { code: "payment_gateway_refunds_unavailable" },
    });
    expect(gateway.recorded.at(-1)?.refundsSyncedThrough).toBeUndefined();
    expect(gateway.recorded.at(-1)?.syncedThrough).toBeDefined();
  });

  it("reads refund events from every page, oldest first", async () => {
    const event = (id: string, created: number) => ({
      id,
      type: "charge.refunded",
      created,
      livemode: false,
      data: {
        object: {
          id: "ch_a",
          created: 1,
          amount: 100,
          amount_captured: 100,
          amount_refunded: 40,
          currency: "usd",
          status: "succeeded",
          paid: true,
          metadata: {},
        },
      },
    });
    const calls: string[] = [];
    const reader = buildStripeChargeReader({
      baseUrl: "http://127.0.0.1:9",
      fetch: async (url) => {
        calls.push(url);
        const body = url.includes("starting_after")
          ? { data: [event("evt_a", 10)], has_more: false }
          : { data: [event("evt_c", 30), event("evt_b", 20)], has_more: true };
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      },
    });
    const got = await reader.eventsSince("rk_test_k", 5);
    expect(calls[0]).toContain("/v1/events?");
    expect(decodeURIComponent(calls[0]!)).toContain("types[]=charge.refunded");
    expect(decodeURIComponent(calls[0]!)).toContain("types[]=charge.dispute.closed");
    expect(got.map((e) => e.id)).toEqual(["evt_a", "evt_b", "evt_c"]);
    const first = got[0]!;
    expect(first.kind === "refund" && first.charge.amountRefunded).toBe(40);
  });
});

// ── disputes and the refund list (ADR-0630) ──

function dispute(over: Partial<StripeDispute> = {}): StripeDispute {
  return {
    id: "dp_1",
    chargeId: "ch_d1",
    created: 1_772_000_000,
    amount: 12_000,
    currency: "usd",
    status: "needs_response",
    livemode: false,
    fee: 1500,
    ...over,
  };
}

function disputeEvent(id: string, created: number, d: StripeDispute): StripeGatewayEvent {
  return { kind: "dispute", id, created, livemode: false, dispute: d };
}

async function financeAccounts(h: ReturnType<typeof harness>) {
  const charges = await h.seed("LedgerAccount", {
    account_code: "6100",
    name: "Bank charges",
    account_type: "expense",
  });
  const cash = await h.seed("LedgerAccount", {
    account_code: "1000",
    name: "Cash",
    account_type: "asset",
  });
  await h.settings.put(TENANT, {
    finance: { bankChargesAccountCode: "6100", cashAccountCode: "1000" },
  });
  return { charges: charges["id"] as string, cash: cash["id"] as string };
}

const listAll = async (h: ReturnType<typeof harness>, entity: string) =>
  (await h.store.listPage(TENANT, entity, { limit: 50, cursor: null, sort: [], filters: [] }))
    .records;

describe("erp-core-payment-gateway-sync: disputes (ADR-0630)", () => {
  const GW: OpenedPaymentGateway = {
    key: "rk_test_xxxxxxxxxxxxxxxx",
    environment: "test",
    syncedThrough: "2026-03-01T00:00:00.000Z",
    refundsSyncedThrough: "2026-03-01T00:00:00.000Z",
  };
  const T = Math.floor(Date.parse(FIRE) / 1000);

  it("an open dispute tells finance and moves no money; a lost one reverses the payment and books its fee once", async () => {
    let charges: readonly StripeCharge[] = [];
    const gateway = new FakeGateway(GW, async () => charges);
    const notices = new RecordingNotices();
    const h = harness({ paymentGateway: gateway, notices });
    const accounts = await financeAccounts(h);
    const invoice = await h.seed("Invoice", INVOICE_120);
    const ch = charge({ id: "ch_d1", metadata: { crossengin_invoice_id: invoice["id"] as string } });
    charges = [ch];
    await h.run("erp-core-payment-gateway-sync");
    charges = [];

    // Opened: the charge is read as it stands, nothing moves, finance is told once.
    const open = dispute();
    gateway.current.set("ch_d1", { ...ch, disputed: true, dispute: open });
    gateway.eventList = [disputeEvent("evt_d1", T - 30, open)];
    const opened = await h.run("erp-core-payment-gateway-sync");
    expect(opened).toMatchObject({
      status: "completed",
      output: { dispute_events_read: 1, disputes_open: 1, charges_reread: 1, notices_raised: 2 },
    });
    expect(await listPayments(h)).toHaveLength(1);
    expect((await listPayments(h))[0]).toMatchObject({ state: "completed", reference: "ch_d1" });
    expect(notices.recorded.map((n) => n.correlationId)).toEqual([
      `stripe:opened:dp_1:${invoice["id"] as string}`,
      `stripe:opened:dp_1:${invoice["id"] as string}`,
    ]);
    // The same event again tells nobody twice.
    const again = await h.run("erp-core-payment-gateway-sync");
    expect((again as { output: Record<string, number> }).output["notices_raised"]).toBeUndefined();

    // Lost: the whole charge is taken back; the payment is refunded, no replacement for zero, and
    // the dispute fee is booked Dr bank charges / Cr cash.
    const lost = dispute({ status: "lost" });
    gateway.current.set("ch_d1", { ...ch, disputed: true, dispute: lost });
    gateway.eventList = [disputeEvent("evt_d2", T - 20, lost)];
    const closed = await h.run("erp-core-payment-gateway-sync");
    expect(closed).toMatchObject({
      status: "completed",
      output: { disputes_lost: 1, refunds_applied: 1, dispute_fees_booked: 1 },
    });
    const payments = await listPayments(h);
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ state: "refunded" });
    const feeEntries = (await listAll(h, "JournalEntry")).filter((e) =>
      String(e["memo"] ?? "").includes("[gateway-dispute-fee:stripe:dp_1]"),
    );
    expect(feeEntries).toHaveLength(1);
    expect(feeEntries[0]).toMatchObject({ state: "posted" });
    const feeLines = (await listAll(h, "JournalLine")).filter(
      (l) => l["journal_entry_id"] === feeEntries[0]!["id"],
    );
    expect(feeLines.map((l) => [l["ledger_account_id"], l["debit"], l["credit"]]).sort()).toEqual(
      [
        [accounts.charges, "15.000", "0.000"],
        [accounts.cash, "0.000", "15.000"],
      ].sort(),
    );
    expect(notices.recorded.filter((n) => (n.correlationId ?? "").startsWith("stripe:lost:"))).toHaveLength(2);

    // Retried, and a stale "open" read after it: nothing more moves, nothing is reopened.
    gateway.eventList = [disputeEvent("evt_d1", T - 30, open), disputeEvent("evt_d2", T - 20, lost)];
    const retried = await h.run("erp-core-payment-gateway-sync");
    expect(retried).toMatchObject({ status: "completed" });
    const out = (retried as { output: Record<string, number> }).output;
    expect(out["dispute_fees_booked"]).toBeUndefined();
    expect(out["dispute_fee_already_booked"]).toBe(1);
    expect(
      (await listAll(h, "JournalEntry")).filter((e) =>
        String(e["memo"] ?? "").includes("[gateway-dispute-fee:"),
      ),
    ).toHaveLength(1);
    expect(await listPayments(h)).toHaveLength(1);
  });

  it("a partly disputed charge keeps the rest; a won dispute moves nothing and books no zero fee", async () => {
    let charges: readonly StripeCharge[] = [];
    const gateway = new FakeGateway(GW, async () => charges);
    const notices = new RecordingNotices();
    const h = harness({ paymentGateway: gateway, notices });
    await financeAccounts(h);
    const invoice = await h.seed("Invoice", INVOICE_120);
    const ch = charge({ id: "ch_d1", metadata: { crossengin_invoice_id: invoice["id"] as string } });
    charges = [ch];
    await h.run("erp-core-payment-gateway-sync");
    charges = [];
    // Won, with the fee returned (net zero): the payment stands, finance is told it is over.
    const won = dispute({ status: "won", fee: 0 });
    gateway.current.set("ch_d1", { ...ch, disputed: true, dispute: won });
    gateway.eventList = [disputeEvent("evt_w", T - 10, won)];
    const out = await h.run("erp-core-payment-gateway-sync");
    expect(out).toMatchObject({ status: "completed", output: { disputes_won: 1 } });
    expect((out as { output: Record<string, number> }).output["dispute_fees_booked"]).toBeUndefined();
    expect((await listPayments(h))[0]).toMatchObject({ state: "completed", reference: "ch_d1" });
    expect(notices.recorded.map((n) => n.correlationId)[0]).toMatch(/^stripe:won:dp_1:/);

    // A second charge partly disputed and lost: 40.00 of 120.00 taken back, 80.00 kept.
    const ch2 = charge({ id: "ch_d2", metadata: { crossengin_invoice_id: invoice["id"] as string } });
    charges = [ch2];
    await h.run("erp-core-payment-gateway-sync");
    charges = [];
    const part = dispute({ id: "dp_2", chargeId: "ch_d2", amount: 4000, status: "lost", fee: 1500 });
    gateway.current.set("ch_d2", { ...ch2, disputed: true, dispute: part });
    gateway.eventList = [disputeEvent("evt_p", T - 5, part)];
    const lost = await h.run("erp-core-payment-gateway-sync");
    expect(lost).toMatchObject({
      status: "completed",
      output: { refund_replacements_created: 1, disputes_lost: 1, dispute_fees_booked: 1 },
    });
    const kept = (await listPayments(h)).find((p) => p["reference"] === "ch_d2~r0~l4000");
    expect(kept).toMatchObject({ state: "completed", amount: "80.000" });
  });

  it("a run with no dispute ledger books no fee and says so", async () => {
    const gateway = new FakeGateway(GW, async () => []);
    gateway.disputeLedger = null;
    const notices = new RecordingNotices();
    const h = harness({ paymentGateway: gateway, notices });
    await financeAccounts(h);
    const invoice = await h.seed("Invoice", INVOICE_120);
    await h.seed("Payment", {
      direction: "inbound",
      method: "card",
      account_id: "acc1",
      invoice_id: invoice["id"],
      amount: "120.000",
      currency: "USD",
      reference: "ch_d1",
      state: "completed",
    });
    const lost = dispute({ status: "lost" });
    gateway.current.set("ch_d1", charge({ id: "ch_d1", disputed: true, dispute: lost }));
    gateway.eventList = [disputeEvent("evt_x", T - 5, lost)];
    const out = await h.run("erp-core-payment-gateway-sync");
    expect(out).toMatchObject({
      status: "completed",
      output: { dispute_ledger_unavailable: 1, dispute_fee_not_booked: 1, disputes_lost: 1 },
    });
  });

  it("reads refunds and disputes from the lists when the window is older than Stripe keeps events", async () => {
    const old = new Date(Date.parse(FIRE) - 40 * 86_400_000).toISOString();
    const gateway = new FakeGateway({ ...GW, refundsSyncedThrough: old }, async () => []);
    const h = harness({ paymentGateway: gateway, notices: new RecordingNotices() });
    const invoice = await h.seed("Invoice", INVOICE_120);
    await h.seed("Payment", {
      direction: "inbound",
      method: "card",
      account_id: "acc1",
      invoice_id: invoice["id"],
      amount: "120.000",
      currency: "USD",
      reference: "ch_old",
      state: "completed",
    });
    // The refund's event is gone; the refund list still names it, and the charge as it stands now
    // carries the refunded total.
    gateway.refundList = [
      { id: "re_1", created: T - 35 * 86_400, chargeId: "ch_old" },
      { id: "re_2", created: T - 34 * 86_400, chargeId: "" },
    ];
    gateway.current.set("ch_old", charge({ id: "ch_old", amountRefunded: 2000, fee: null }));
    const out = await h.run("erp-core-payment-gateway-sync");
    expect(out).toMatchObject({
      status: "completed",
      output: {
        listed_beyond_event_retention: 1,
        refunds_listed: 2,
        refund_names_no_charge: 1,
        refund_replacements_created: 1,
        refunds_applied: 1,
      },
    });
    expect(gateway.reads.refunds).toBe(1);
    expect(gateway.reads.disputes).toBe(1);
    expect(gateway.reads.events[0]).toBe(Math.floor(Date.parse(old) / 1000) - 300);
    // With no event read, the watermark still moves to where Stripe's event retention starts, so the
    // next run reads events alone rather than listing the same old window again.
    expect(gateway.recorded.at(-1)?.refundsSyncedThrough).toEqual({
      to: new Date((T - 29 * 86_400) * 1000).toISOString(),
      readFrom: old,
    });
    expect((await listPayments(h)).find((p) => p["reference"] === "ch_old~r2000")).toMatchObject({
      state: "completed",
      amount: "100.000",
    });
    // Read again (the same refund now also arriving as an event): nothing more happens.
    gateway.eventList = [refundEvent("evt_late", T - 5, "ch_old", 2000)];
    const again = await h.run("erp-core-payment-gateway-sync");
    expect((again as { output: Record<string, number> }).output["refund_already_applied"]).toBe(1);
    expect(await listPayments(h)).toHaveLength(2);
  });

  it("a window within Stripe's event retention does not read the lists", async () => {
    const gateway = new FakeGateway(GW, async () => []);
    await harness({ paymentGateway: gateway }).run("erp-core-payment-gateway-sync");
    expect(gateway.reads.refunds).toBe(0);
    expect(gateway.reads.disputes).toBe(0);
  });

  it("reads a dispute's net fee from its balance transactions, in its own currency", async () => {
    const reader = buildStripeChargeReader({
      baseUrl: "http://127.0.0.1:9",
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            data: [
              {
                id: "dp_a",
                charge: "ch_a",
                created: 10,
                amount: 5000,
                currency: "usd",
                status: "won",
                livemode: false,
                balance_transactions: [
                  { amount: -5000, fee: 1500, currency: "usd" },
                  { amount: 5000, fee: -1500, currency: "usd" },
                ],
              },
              {
                id: "dp_b",
                charge: "ch_b",
                created: 11,
                amount: 5000,
                currency: "usd",
                status: "lost",
                livemode: false,
                balance_transactions: [{ amount: -4600, fee: 1400, currency: "eur" }],
              },
            ],
            has_more: false,
          }),
      }),
    });
    const got = await reader.disputesSince("rk_test_k", 5);
    expect(got.map((d) => [d.id, d.fee])).toEqual([
      ["dp_a", 0],
      ["dp_b", null],
    ]);
  });
});

class FakeAdyen implements AdyenGatewaySource {
  recorded: unknown[] = [];
  constructor(
    private readonly gw: OpenedAdyenGateway | null,
    private readonly batches: Readonly<Record<number, AdyenSettlementBatch>>,
  ) {}
  async open(): Promise<OpenedAdyenGateway | null> {
    return this.gw;
  }
  async batch(_c: unknown, _e: unknown, n: number): Promise<AdyenSettlementBatch | null> {
    return this.batches[n] ?? null;
  }
  async record(_t: string, o: unknown): Promise<void> {
    this.recorded.push(o);
  }
}

describe("erp-core-payment-gateway-sync: Adyen (ADR-0622)", () => {
  it("records a settled row naming an invoice, applies its refund by modification reference, once", async () => {
    const gateway = new FakeGateway(null, async () => []);
    const adyen = new FakeAdyen(
      {
        credentials: { apiKey: "k".repeat(40), merchantAccount: "AcmeECOM" },
        environment: "test",
        settledBatchThrough: 4,
      },
      {
        5: {
          batch: 5,
          rows: [
            {
              kind: "settled",
              pspReference: "PSP0001",
              merchantReference: "INV-9",
              currency: "USD",
              amount: "120.00",
              fee: "1.20",
            },
            { kind: "other", type: "MerchantPayout" },
          ],
        },
        6: {
          batch: 6,
          rows: [
            {
              kind: "refunded",
              pspReference: "PSP0001",
              modificationReference: "MOD0001",
              currency: "USD",
              amount: "20.00",
            },
          ],
        },
      },
    );
    gateway.adyen = adyen;
    const h = harness({ paymentGateway: gateway });
    await h.seed("Invoice", INVOICE_120);
    const first = await h.run("erp-core-payment-gateway-sync");
    expect(first).toMatchObject({
      status: "completed",
      output: {
        adyen_batches_read: 2,
        adyen_settled_rows: 1,
        adyen_refunded_rows: 1,
        adyen_other_rows: 1,
        refunds_applied: 1,
      },
    });
    const payments = await listPayments(h);
    expect(payments.find((p) => p["reference"] === "PSP0001")).toMatchObject({
      state: "refunded",
      fee_amount: "1.200",
    });
    expect(payments.find((p) => p["reference"] === "PSP0001~MOD0001")).toMatchObject({
      state: "completed",
      amount: "100.000",
    });
    expect(adyen.recorded.at(-1)).toEqual({
      settledBatchThrough: { to: 6, readFrom: 4 },
      lastSyncError: null,
    });
    // The same batches again (the cursor was not moved by the fake): nothing new.
    const again = await h.run("erp-core-payment-gateway-sync");
    expect((again as { output: Record<string, number> }).output["already_recorded"]).toBe(1);
    expect(await listPayments(h)).toHaveLength(2);
  });

  it("a chargeback reverses the payment at once and books its fee; a reversal records the money again (ADR-0630)", async () => {
    const gateway = new FakeGateway(null, async () => []);
    const adyen = new FakeAdyen(
      {
        credentials: { apiKey: "k".repeat(40), merchantAccount: "AcmeECOM" },
        environment: "test",
        settledBatchThrough: 4,
      },
      {
        5: {
          batch: 5,
          rows: [
            {
              kind: "settled",
              pspReference: "PSP0001",
              merchantReference: "INV-9",
              currency: "USD",
              amount: "120.00",
              fee: "1.20",
            },
          ],
        },
        6: {
          batch: 6,
          rows: [
            {
              kind: "chargeback",
              second: false,
              pspReference: "PSP0001",
              modificationReference: "CB0001",
              currency: "USD",
              amount: "120.00",
              fee: "15.00",
            },
          ],
        },
        7: {
          batch: 7,
          rows: [
            {
              kind: "chargeback_reversed",
              pspReference: "PSP0001",
              modificationReference: "CR0001",
              currency: "USD",
              amount: "120.00",
            },
          ],
        },
      },
    );
    gateway.adyen = adyen;
    const notices = new RecordingNotices();
    const h = harness({ paymentGateway: gateway, notices });
    await financeAccounts(h);
    await h.seed("Invoice", INVOICE_120);
    const first = await h.run("erp-core-payment-gateway-sync");
    expect(first).toMatchObject({
      status: "completed",
      output: {
        adyen_chargeback_rows: 1,
        adyen_chargeback_reversed_rows: 1,
        disputes_open: 1,
        disputes_won: 1,
        dispute_fees_booked: 1,
      },
    });
    const payments = await listPayments(h);
    expect(payments.find((p) => p["reference"] === "PSP0001")).toMatchObject({ state: "refunded" });
    expect(payments.find((p) => p["reference"] === "PSP0001~CR0001")).toMatchObject({
      state: "completed",
      amount: "120.000",
    });
    expect(notices.recorded.map((n) => (n.correlationId ?? "").split(":").slice(0, 3).join(":"))).toEqual([
      "adyen:opened:PSP0001~CB0001",
      "adyen:opened:PSP0001~CB0001",
      "adyen:won:PSP0001~CR0001",
      "adyen:won:PSP0001~CR0001",
    ]);
    // The same batches again: nothing new is recorded, nothing booked twice.
    const again = await h.run("erp-core-payment-gateway-sync");
    const out = (again as { output: Record<string, number> }).output;
    expect(out["dispute_fees_booked"]).toBeUndefined();
    // The settled row and the reversal are both found by their references and counted.
    expect(out["already_recorded"]).toBe(2);
    // The chargeback row read again does not take the reversed money back a second time.
    expect(out["adyen_chargeback_already_applied"]).toBe(1);
    expect(await listPayments(h)).toHaveLength(2);
    expect(
      (await listAll(h, "JournalEntry")).filter((e) =>
        String(e["memo"] ?? "").includes("[gateway-dispute-fee:adyen:PSP0001~CB0001]"),
      ),
    ).toHaveLength(1);
  });

  it("does not record a chargeback reversal the ERP never booked the chargeback for", async () => {
    const gateway = new FakeGateway(null, async () => []);
    gateway.adyen = new FakeAdyen(
      {
        credentials: { apiKey: "k".repeat(40), merchantAccount: "AcmeECOM" },
        environment: "test",
        settledBatchThrough: 4,
      },
      {
        5: {
          batch: 5,
          rows: [
            {
              kind: "settled",
              pspReference: "PSP0002",
              merchantReference: "INV-9",
              currency: "USD",
              amount: "120.00",
              fee: "0.00",
            },
            {
              kind: "chargeback_reversed",
              pspReference: "PSP0002",
              modificationReference: "CR0009",
              currency: "USD",
              amount: "120.00",
            },
          ],
        },
      },
    );
    const h = harness({ paymentGateway: gateway, notices: new RecordingNotices() });
    await h.seed("Invoice", INVOICE_120);
    const out = await h.run("erp-core-payment-gateway-sync");
    expect(out).toMatchObject({
      status: "completed",
      output: { adyen_chargeback_reversal_not_applicable: 1 },
    });
    expect(await listPayments(h)).toHaveLength(1);
  });

  it("parses the settlement report strictly", () => {
    const header = ADYEN_REQUIRED_COLUMNS.join(",");
    const row = (type: string, gross: string, debit = "") =>
      [
        "AcmeECOM",
        "PSP0001",
        "INV-9",
        type,
        type === "Refunded" ? "MOD0001" : "",
        "USD",
        debit,
        gross,
        "USD",
        "0.80",
        "0.10",
        "0.20",
        "0.10",
        "7",
      ].join(",");
    const ok = parseAdyenSettlementReport(
      [header, row("Settled", "120.00"), row("Refunded", "", "20.00"), row("Fee", "")].join("\n"),
      "AcmeECOM",
      7,
    );
    expect(ok).toMatchObject({
      ok: true,
      rows: [
        { kind: "settled", amount: "120.00", fee: "1.20" },
        { kind: "refunded", amount: "20.00", modificationReference: "MOD0001" },
        { kind: "other", type: "Fee" },
      ],
    });
    const chargebacks = parseAdyenSettlementReport(
      [
        header,
        row("Chargeback", "", "120.00").replace(",,USD", ",CB0001,USD"),
        row("SecondChargeback", "", "120.00").replace(",,USD", ",CB0002,USD"),
        row("ChargebackReversed", "120.00").replace(",,USD", ",CR0001,USD"),
      ].join("\n"),
      "AcmeECOM",
      7,
    );
    expect(chargebacks).toMatchObject({
      ok: true,
      rows: [
        { kind: "chargeback", second: false, modificationReference: "CB0001", amount: "120.00", fee: "1.20" },
        { kind: "chargeback", second: true, modificationReference: "CB0002" },
        { kind: "chargeback_reversed", modificationReference: "CR0001", amount: "120.00" },
      ],
    });
    // A chargeback names its modification reference and debits the merchant; anything else refuses.
    expect(
      parseAdyenSettlementReport([header, row("Chargeback", "", "120.00")].join("\n"), "AcmeECOM", 7),
    ).toMatchObject({ ok: false, detail: expect.stringMatching(/Modification Reference/) });
    expect(parseAdyenSettlementReport([header, row("Settled", "1.001")].join("\n"), "AcmeECOM", 7))
      .toMatchObject({ ok: false });
    expect(
      parseAdyenSettlementReport([header, row("Settled", "1.00")].join("\n"), "OtherECOM", 7),
    ).toMatchObject({ ok: false, detail: expect.stringMatching(/another merchant account/) });
    expect(parseAdyenSettlementReport("Type\nSettled", "AcmeECOM", 7)).toMatchObject({
      ok: false,
      detail: expect.stringMatching(/lacks the column/),
    });
  });

  it("downloads a batch with the report key, and reads a 404 as not generated yet", async () => {
    let seen: { url: string; headers: Record<string, string> } | null = null;
    const reader = buildAdyenReportReader({
      baseUrl: "http://127.0.0.1:9",
      fetch: async (url, init) => {
        seen = { url, headers: init.headers };
        return { ok: false, status: 404, text: async () => "" };
      },
    });
    expect(
      await reader.batch({ apiKey: "a".repeat(40), merchantAccount: "AcmeECOM" }, "test", 12),
    ).toBeNull();
    expect(seen!.url).toBe(
      "http://127.0.0.1:9/reports/download/MerchantAccount/AcmeECOM/settlement_detail_report_batch_12.csv",
    );
    expect(seen!.headers["x-API-key"]).toBe("a".repeat(40));
  });
});

describe("FedEx and UPS tracking clients (ADR-0622)", () => {
  it("FedEx: mints a token once, tracks, and maps the documented codes", async () => {
    const calls: { url: string; body?: string; headers: Record<string, string> }[] = [];
    const client = buildFedexTrackingClient({
      clientId: "fx-id",
      clientSecret: "fx-secret",
      baseUrl: "http://127.0.0.1:9",
      now: () => 0,
      fetch: async (url, init) => {
        calls.push({ url, headers: init.headers, ...(init.body !== undefined ? { body: init.body } : {}) });
        if (url.endsWith("/oauth/token"))
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ access_token: "tok", expires_in: 3600 }),
          };
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              output: {
                completeTrackResults: [
                  {
                    trackResults: [
                      {
                        latestStatusDetail: { code: "DL" },
                        dateAndTimes: [
                          { type: "ACTUAL_DELIVERY", dateTime: "2026-03-01T10:00:00-05:00" },
                        ],
                      },
                    ],
                  },
                ],
              },
            }),
        };
      },
    });
    expect(await client.track("794843185271")).toEqual({
      kind: "found",
      status: "delivered",
      statusAt: "2026-03-01T15:00:00.000Z",
    });
    await client.track("794843185272");
    expect(calls.filter((c) => c.url.endsWith("/oauth/token"))).toHaveLength(1);
    expect(calls[0]!.body).toContain("client_id=fx-id");
    expect(calls[1]!.headers["authorization"]).toBe("Bearer tok");
    expect(JSON.parse(calls[1]!.body!)).toMatchObject({
      trackingInfo: [{ trackingNumberInfo: { trackingNumber: "794843185271" } }],
    });
    expect(
      fedexAnswer({
        output: {
          completeTrackResults: [
            { trackResults: [{ error: { code: "TRACKING.TRACKINGNUMBER.NOTFOUND" } }] },
          ],
        },
      }),
    ).toEqual({ kind: "not_found" });
    expect(client.matches("FedEx Ground")).toBe(true);
    expect(client.matches("Fed Ex")).toBe(true);
    expect(client.matches("DHL")).toBe(false);
  });

  it("FedEx: refused client credentials are not retryable", async () => {
    const client = buildFedexTrackingClient({
      clientId: "x",
      clientSecret: "y",
      fetch: async () => ({ ok: false, status: 401, text: async () => "{}" }),
    });
    expect(await client.track("1")).toMatchObject({ kind: "unavailable", retryable: false });
  });

  it("UPS: basic-auth token, then a GET with transId; a local time with no zone is kept as local", async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    const client = buildUpsTrackingClient({
      clientId: "ups-id",
      clientSecret: "ups-secret",
      baseUrl: "http://127.0.0.1:9",
      transactionId: () => "t1",
      fetch: async (url, init) => {
        calls.push({ url, headers: init.headers });
        if (url.endsWith("/security/v1/oauth/token"))
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ access_token: "u-tok", expires_in: "14399" }),
          };
        if (url.includes("NOPE")) return { ok: false, status: 404, text: async () => "{}" };
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              trackResponse: {
                shipment: [
                  {
                    package: [
                      {
                        currentStatus: { type: "D", code: "011" },
                        activity: [{ date: "20260301", time: "101500", status: { type: "D" } }],
                      },
                    ],
                  },
                ],
              },
            }),
        };
      },
    });
    expect(await client.track("1Z999AA10123456784")).toEqual({
      kind: "found",
      status: "delivered",
      statusAt: null,
      statusLocalTime: "2026-03-01T10:15:00",
    });
    expect(calls[0]!.headers["authorization"]).toBe(
      `Basic ${Buffer.from("ups-id:ups-secret").toString("base64")}`,
    );
    expect(calls[1]!.url).toBe(
      "http://127.0.0.1:9/api/track/v1/details/1Z999AA10123456784?locale=en_US&returnSignature=false",
    );
    expect(calls[1]!.headers["transId"]).toBe("t1");
    expect(await client.track("NOPE")).toEqual({ kind: "not_found" });
    expect(upsAnswer({ trackResponse: { shipment: [{ package: [{ currentStatus: { type: "X" } }] }] } }))
      .toMatchObject({ status: "exception" });
    expect(client.matches("UPS Ground")).toBe(true);
    expect(client.matches("groups")).toBe(false);
  });

  it("UPS: a GMT date and time is an instant; a local one is local; neither invents the other (ADR-0630)", () => {
    expect(
      upsActivityTime({ date: "20260301", time: "101500", gmtDate: "20260301", gmtTime: "15:15:00" }),
    ).toEqual({ statusAt: "2026-03-01T15:15:00.000Z", statusLocalTime: null });
    expect(upsActivityTime({ date: "20260301", time: "101500" })).toEqual({
      statusAt: null,
      statusLocalTime: "2026-03-01T10:15:00",
    });
    expect(upsActivityTime({ date: "20260230", time: "101500" })).toEqual({
      statusAt: null,
      statusLocalTime: null,
    });
    expect(upsActivityTime({ date: "20260301", time: "246000" })).toEqual({
      statusAt: null,
      statusLocalTime: null,
    });
    expect(upsActivityTime(undefined)).toEqual({ statusAt: null, statusLocalTime: null });
  });

  it("asks each shipment of the carrier its text names", async () => {
    const dhl = fakeCarrier({ d1: { kind: "found", status: "in_transit", statusAt: null } });
    const fedexAsked: string[] = [];
    const fedex: CarrierTrackingClient = {
      carrier: "fedex",
      matches: (t) => /fedex/i.test(t),
      track: async (n) => {
        fedexAsked.push(n);
        return { kind: "found", status: "awaiting_pickup", statusAt: null };
      },
    };
    const h = harness({ carrierTracking: { clients: [dhl, fedex], perRun: 10 } });
    await h.seed("Shipment", {
      sales_order_id: "so",
      shipment_number: "S1",
      state: "shipped",
      carrier: "DHL",
      tracking_number: "d1",
    });
    await h.seed("Shipment", {
      sales_order_id: "so",
      shipment_number: "S2",
      state: "shipped",
      carrier: "FedEx",
      tracking_number: "f1",
    });
    expect(await h.run("erp-core-shipment-tracking-sync")).toMatchObject({
      status: "completed",
      output: { status_in_transit: 1, status_awaiting_pickup: 1 },
    });
    expect(dhl.asked).toEqual(["d1"]);
    expect(fedexAsked).toEqual(["f1"]);
  });

  it("refuses a named carrier without its credentials, by the variable's name", () => {
    expect(() => buildCarrierClientsFromEnv(["fedex"], { FEDEX_CLIENT_ID: "x" }, fetch)).toThrow(
      /FEDEX_CLIENT_SECRET/,
    );
    expect(() =>
      buildCarrierClientsFromEnv(
        ["ups"],
        { UPS_CLIENT_ID: "a", UPS_CLIENT_SECRET: "b", UPS_API_BASE_URL: "http://example.com" },
        fetch,
      ),
    ).toThrow(/UPS_API_BASE_URL/);
    const built = buildCarrierClientsFromEnv(
      ["dhl", "ups"],
      { DHL_API_KEY: "k", UPS_CLIENT_ID: "a", UPS_CLIENT_SECRET: "b" },
      fetch,
    );
    expect(built.clients.map((c) => c.carrier)).toEqual(["dhl", "ups"]);
  });
});
