import type {
  AddSubscriptionItemInput,
  CreateCustomerInput,
  CreateMeterEventInput,
  CreateModuleSubscriptionInput,
  StripeCustomer,
  StripePriceSummary,
  StripeSubscription,
  UpdateSubscriptionItemPriceInput,
} from "@crossengin/billing-stripe";
import { ACCEPTED_MODULE_CATALOG, type SubscriptionLine } from "@crossengin/operate-runtime";
import type {
  BillingSnapshot,
  SubscriptionUpsertRow,
  TrialStartRecord,
} from "@crossengin/operate-runtime-pg";
import { describe, expect, it } from "vitest";

import type { DispatchInput } from "./notification-store.js";
import {
  AiCeilingResolver,
  AiOverageReporter,
  BandReconciler,
  DEFAULT_AI_OVERAGE_CEILING_USD,
  StripePriceDirectory,
  TrialStarter,
  aiBillingTerms,
  aiOverageCents,
  buildBillingSummaryHandler,
  catalogLookupKeys,
  formatBandResult,
  formatModuleBillingSurvey,
  trialBackoffMs,
  type BandReconcileResult,
  type ModuleBillingStripe,
  type TrialStore,
} from "./module-billing.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const NOW = new Date("2026-12-16T12:00:00.000Z");
const catalog = ACCEPTED_MODULE_CATALOG;

function line(
  module: "erp_core" | "erp_industry_pack" | "crm_pharma",
  band: "u10" | "u25" | "u200",
  over: Partial<SubscriptionLine> = {},
): SubscriptionLine {
  return {
    itemId: `si_${module}`,
    priceId: `price_${module}_${band}`,
    lookupKey: catalog.lookupKey(module, band, "month"),
    kind: "module",
    module,
    band,
    interval: "month",
    quantity: 1,
    maxUsers: catalog.band(module, band)?.maxUsers ?? null,
    currentPeriodEnd: "2027-01-10T00:00:00.000Z",
    ...over,
  };
}

function snap(
  status: BillingSnapshot["entitlement"]["status"],
  lines: SubscriptionLine[],
  extra: Partial<BillingSnapshot["entitlement"]> = {},
): BillingSnapshot {
  return {
    entitlement: { status, lines, ...extra },
    stripeSubscriptionId: "sub_1",
    stripeCustomerId: "cus_1",
  };
}

class FakeStripe implements ModuleBillingStripe {
  readonly updates: UpdateSubscriptionItemPriceInput[] = [];
  readonly customers: CreateCustomerInput[] = [];
  readonly subscriptions: CreateModuleSubscriptionInput[] = [];
  readonly meterEvents: CreateMeterEventInput[] = [];
  readonly added: AddSubscriptionItemInput[] = [];
  readonly metadataUpdates: { id: string; metadata: Readonly<Record<string, string>> }[] = [];
  /** Customers a search finds, keyed `<metadata key>:<value>`. */
  readonly searchable = new Map<string, StripeCustomer[]>();
  /** Subscriptions that already exist (the CRM's, say), by customer. */
  readonly existing: StripeSubscription[] = [];
  failNext = 0;
  constructor(private readonly prices: StripePriceSummary[] = allPrices()) {}

  private maybeFail(): void {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error("stripe unreachable");
    }
  }
  async listPricesByLookupKeys(keys: readonly string[]): Promise<readonly StripePriceSummary[]> {
    return this.prices.filter((p) => p.lookupKey !== null && keys.includes(p.lookupKey));
  }
  async updateSubscriptionItemPrice(input: UpdateSubscriptionItemPriceInput): Promise<void> {
    this.maybeFail();
    this.updates.push(input);
  }
  async retrieveSubscriptionWithPrices(id: string): Promise<StripeSubscription> {
    return this.existing.find((x) => x.id === id) ?? subscription(id, "active");
  }
  async listSubscriptionsForCustomer(customerId: string): Promise<readonly StripeSubscription[]> {
    this.maybeFail();
    return this.existing.filter((x) => x.customerId === customerId);
  }
  async addSubscriptionItem(input: AddSubscriptionItemInput): Promise<void> {
    this.maybeFail();
    this.added.push(input);
    const i = this.existing.findIndex((x) => x.id === input.subscriptionId);
    const sub = this.existing[i];
    if (sub === undefined) throw new Error("no such subscription");
    const key = input.priceId.replace(/^price_/, "");
    this.existing[i] = {
      ...sub,
      items: [
        ...sub.items,
        {
          id: `si_${sub.items.length}`,
          priceId: input.priceId,
          lookupKey: key,
          recurringInterval: key.endsWith("_year") ? "year" : "month",
          priceMetadata: {},
          metadata: {},
          quantity: input.metered === true ? null : 1,
          currentPeriodEnd: null,
        },
      ],
    };
  }
  async updateSubscriptionMetadata(
    id: string,
    metadata: Readonly<Record<string, string>>,
  ): Promise<void> {
    this.metadataUpdates.push({ id, metadata });
  }
  async createCustomer(input: CreateCustomerInput): Promise<StripeCustomer> {
    this.maybeFail();
    this.customers.push(input);
    return { id: "cus_new", email: input.email, name: input.name ?? null };
  }
  async searchCustomersByMetadata(key: string, value: string): Promise<readonly StripeCustomer[]> {
    return this.searchable.get(`${key}:${value}`) ?? [];
  }
  async createModuleSubscription(
    input: CreateModuleSubscriptionInput,
  ): Promise<StripeSubscription> {
    this.maybeFail();
    this.subscriptions.push(input);
    return subscription("sub_trial", "trialing", input.metadata);
  }
  async createMeterEvent(input: CreateMeterEventInput): Promise<void> {
    this.maybeFail();
    this.meterEvents.push(input);
  }
}

function allPrices(): StripePriceSummary[] {
  return catalogLookupKeys(catalog).map((k) => ({
    id: `price_${k}`,
    lookupKey: k,
    productId: null,
    unitAmount: 1,
    currency: "usd",
    recurringInterval: k.endsWith("_year") ? "year" : "month",
    usageType: null,
    active: true,
  }));
}

function subscription(
  id: string,
  status: StripeSubscription["status"],
  metadata: Readonly<Record<string, string>> = { tenant_id: TENANT },
): StripeSubscription {
  return {
    id,
    customerId: "cus_new",
    status,
    rawStatus: status,
    priceId: "price_crossengin_erp_core_u10_month",
    currentPeriodStart: null,
    currentPeriodEnd: null,
    trialEnd: Math.floor(NOW.getTime() / 1000) + 30 * 86400,
    cancelAtPeriodEnd: false,
    canceledAt: null,
    endedAt: null,
    items: [
      {
        id: "si_new",
        priceId: "price_crossengin_erp_core_u10_month",
        lookupKey: "crossengin_erp_core_u10_month",
        recurringInterval: "month",
        priceMetadata: {},
        metadata: {},
        quantity: 1,
        currentPeriodEnd: null,
      },
    ],
    metadata,
  };
}

class Writer {
  readonly rows: SubscriptionUpsertRow[] = [];
  async insert(row: SubscriptionUpsertRow): Promise<boolean> {
    this.rows.push(row);
    return true;
  }
}

class Notices {
  readonly recorded: DispatchInput[] = [];
  async record(d: DispatchInput): Promise<boolean> {
    if (this.recorded.some((r) => r.idempotencyKey === d.idempotencyKey)) return false;
    this.recorded.push(d);
    return true;
  }
}

function reconciler(
  s: BillingSnapshot | null,
  users: number,
  stripe: FakeStripe | null,
  results: BandReconcileResult[] = [],
) {
  const notices = new Notices();
  const writer = new Writer();
  const r = new BandReconciler({
    catalog,
    snapshots: { snapshot: async () => s },
    counter: { activeMemberships: async () => users },
    stripe,
    prices:
      stripe === null
        ? null
        : new StripePriceDirectory(stripe, catalogLookupKeys(catalog), () => NOW),
    writer,
    notices,
    now: () => NOW,
    onResult: (res) => results.push(res),
  });
  return { r, notices, writer, results };
}

describe("BandReconciler", () => {
  it("moves ERP Core and the industry pack up a band at once, prorated, on the 11th active user", async () => {
    const stripe = new FakeStripe();
    const { r, notices, writer } = reconciler(
      snap("active", [line("erp_core", "u10"), line("erp_industry_pack", "u10")]),
      11,
      stripe,
    );
    const result = await r.reconcile(TENANT);
    expect(
      result.kind === "reconciled"
        ? result.lines.map((l) => [l.module, l.outcome, l.target])
        : null,
    ).toEqual([
      ["erp_core", "moved_up", "u25"],
      ["erp_industry_pack", "moved_up", "u25"],
    ]);
    expect(stripe.updates).toEqual([
      {
        itemId: "si_erp_core",
        priceId: "price_crossengin_erp_core_u25_month",
        prorationBehavior: "always_invoice",
        idempotencyKey: "crossengin-band-up-si_erp_core-u25",
      },
      expect.objectContaining({
        itemId: "si_erp_industry_pack",
        priceId: "price_crossengin_erp_industry_pack_u25_month",
      }),
    ]);
    expect(notices.recorded.map((n) => [n.templateId, n.correlationId])).toEqual([
      ["automation.billing_band", "moved_up:erp_core:u10:u25:11"],
      ["automation.billing_band", "moved_up:erp_industry_pack:u10:u25:11"],
    ]);
    expect(notices.recorded[0]?.audienceJson).toEqual({ kind: "tenant_admins", tenantId: TENANT });
    expect(writer.rows).toHaveLength(1);
  });

  it("never counts or moves the CRM line, whose users the CRM counts", async () => {
    const stripe = new FakeStripe();
    const { r } = reconciler(
      snap("active", [line("erp_core", "u25"), line("crm_pharma", "u10")]),
      11,
      stripe,
    );
    const result = await r.reconcile(TENANT);
    expect(result.kind === "reconciled" ? result.lines.map((l) => l.module) : null).toEqual([
      "erp_core",
    ]);
    expect(stripe.updates).toEqual([]);
  });

  it("calls nothing and reports the move when no Stripe API key is configured", async () => {
    const { r, notices } = reconciler(snap("active", [line("erp_core", "u10")]), 11, null);
    const result = await r.reconcile(TENANT);
    expect(result.kind === "reconciled" ? result.lines[0]?.outcome : null).toBe(
      "move_up_not_configured",
    );
    expect(notices.recorded).toEqual([]);
    expect(formatBandResult(result)).toContain("move_up_not_configured");
  });

  it("does not move a trial, and tells the administrators it moves at conversion", async () => {
    const stripe = new FakeStripe();
    const { r, notices } = reconciler(snap("trialing", [line("erp_core", "u10")]), 12, stripe);
    const result = await r.reconcile(TENANT);
    expect(result.kind === "reconciled" ? result.lines[0]?.outcome : null).toBe("over_trial_cap");
    expect(stripe.updates).toEqual([]);
    expect(notices.recorded[0]?.correlationId).toBe("over_trial_cap:erp_core:u10:u25:12");
  });

  it("does not move a lapsed subscription", async () => {
    const stripe = new FakeStripe();
    const { r } = reconciler(snap("past_due", [line("erp_core", "u10")]), 12, stripe);
    const result = await r.reconcile(TENANT);
    expect(result.kind === "reconciled" ? result.lines[0]?.outcome : null).toBe("lapsed_not_moved");
  });

  it("asks for a quote past the largest band, and never refuses anyone", async () => {
    const stripe = new FakeStripe();
    const { r, notices } = reconciler(snap("active", [line("erp_core", "u200")]), 201, stripe);
    const result = await r.reconcile(TENANT);
    expect(result.kind === "reconciled" ? result.lines[0]?.outcome : null).toBe("needs_quote");
    expect(stripe.updates).toEqual([]);
    expect(notices.recorded[0]?.correlationId).toBe("needs_quote:erp_core:u200:quoted:201");
  });

  it("reports a failed move rather than throwing, so the hourly pass retries it", async () => {
    const stripe = new FakeStripe();
    stripe.failNext = 1;
    const { r, notices } = reconciler(snap("active", [line("erp_core", "u10")]), 11, stripe);
    const result = await r.reconcile(TENANT);
    expect(result.kind === "reconciled" ? result.lines[0] : null).toMatchObject({
      outcome: "move_up_failed",
      detail: "stripe unreachable",
    });
    expect(notices.recorded).toEqual([]);
  });

  it("names a missing price rather than moving to a guess", async () => {
    const stripe = new FakeStripe([]);
    const { r } = reconciler(snap("active", [line("erp_core", "u10")]), 11, stripe);
    const result = await r.reconcile(TENANT);
    expect(result.kind === "reconciled" ? result.lines[0] : null).toMatchObject({
      outcome: "price_missing",
      detail: "crossengin_erp_core_u25_month",
    });
  });

  it("lets a move down wait for renewal, and makes it in the last day with no proration", async () => {
    const stripe = new FakeStripe();
    const far = reconciler(snap("active", [line("erp_core", "u25")]), 5, stripe);
    const waits = await far.r.reconcile(TENANT);
    expect(waits.kind === "reconciled" ? waits.lines[0]?.outcome : null).toBe("downgrade_waits");
    expect(stripe.updates).toEqual([]);
    const near = reconciler(
      snap("active", [line("erp_core", "u25", { currentPeriodEnd: "2026-12-17T06:00:00.000Z" })]),
      5,
      stripe,
    );
    const moved = await near.r.reconcile(TENANT);
    expect(moved.kind === "reconciled" ? moved.lines[0]?.outcome : null).toBe("moved_down");
    expect(stripe.updates[0]).toMatchObject({
      priceId: "price_crossengin_erp_core_u10_month",
      prorationBehavior: "none",
    });
  });

  it("answers no_subscription and not_module_priced without counting", async () => {
    const results: BandReconcileResult[] = [];
    await reconciler(null, 3, new FakeStripe(), results).r.reconcile(TENANT);
    const single = {
      ...line("erp_core", "u10"),
      kind: "unknown" as const,
      module: null,
      band: null,
      interval: null,
    };
    await reconciler(snap("active", [single]), 30, new FakeStripe(), results).r.reconcile(TENANT);
    expect(results.map((x) => x.kind)).toEqual(["no_subscription", "not_module_priced"]);
  });

  it("runs one more pass for a membership activated while a pass is running", async () => {
    let users = 10;
    let passes = 0;
    const stripe = new FakeStripe();
    const r = new BandReconciler({
      catalog,
      snapshots: { snapshot: async () => snap("active", [line("erp_core", "u10")]) },
      counter: {
        activeMemberships: async () => {
          passes += 1;
          await new Promise((res) => setTimeout(res, 5));
          return users;
        },
      },
      stripe,
      prices: new StripePriceDirectory(stripe, catalogLookupKeys(catalog), () => NOW),
      writer: new Writer(),
      notices: null,
      now: () => NOW,
      onResult: () => undefined,
    });
    const first = r.reconcile(TENANT);
    users = 11;
    const second = r.reconcile(TENANT);
    await Promise.all([first, second]);
    expect(passes).toBe(2);
    // The fake's snapshot does not move, so both passes ask; Stripe's idempotency key makes them one move.
    expect(new Set(stripe.updates.map((u) => u.idempotencyKey))).toEqual(
      new Set(["crossengin-band-up-si_erp_core-u25"]),
    );
  });
});

class MemTrials implements TrialStore {
  readonly rows = new Map<string, TrialStartRecord>();
  async enqueue(input: { erpTenantId: string; contactUserId: string }): Promise<boolean> {
    if (this.rows.has(input.erpTenantId)) return false;
    this.rows.set(input.erpTenantId, {
      erpTenantId: input.erpTenantId,
      contactUserId: input.contactUserId,
      status: "pending",
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      attempts: 0,
      lastError: null,
      nextAttemptAt: NOW.toISOString(),
    });
    return true;
  }
  async get(id: string): Promise<TrialStartRecord | null> {
    return this.rows.get(id) ?? null;
  }
  async due(now: Date): Promise<readonly TrialStartRecord[]> {
    return [...this.rows.values()].filter(
      (r) => r.status !== "started" && Date.parse(r.nextAttemptAt) <= now.getTime(),
    );
  }
  async unstartedCount(): Promise<number> {
    return [...this.rows.values()].filter((r) => r.status !== "started").length;
  }
  async markCustomerCreated(id: string, customerId: string): Promise<void> {
    const r = this.rows.get(id)!;
    this.rows.set(id, { ...r, status: "customer_created", stripeCustomerId: customerId });
  }
  async markStarted(id: string, customerId: string, subId: string): Promise<void> {
    const r = this.rows.get(id)!;
    this.rows.set(id, {
      ...r,
      status: "started",
      stripeCustomerId: customerId,
      stripeSubscriptionId: subId,
      lastError: null,
    });
  }
  async markFailed(id: string, error: string, next: Date): Promise<void> {
    const r = this.rows.get(id)!;
    this.rows.set(id, {
      ...r,
      attempts: r.attempts + 1,
      lastError: error,
      nextAttemptAt: next.toISOString(),
    });
  }
}

function starter(stripe: FakeStripe | null, trials = new MemTrials(), clock = { now: NOW }) {
  const writer = new Writer();
  const steps: string[] = [];
  const s = new TrialStarter({
    catalog,
    stripe,
    prices:
      stripe === null
        ? null
        : new StripePriceDirectory(stripe, catalogLookupKeys(catalog), () => clock.now),
    trials,
    identities: { identity: async () => ({ companyName: "Acme", email: "owner@acme.test" }) },
    writer,
    now: () => clock.now,
    onStep: (e) => steps.push(`${e.outcome}`),
    onUnreadable: () => undefined,
  });
  return { s, writer, trials, steps };
}

describe("TrialStarter", () => {
  it("creates the customer and a 30-day ERP Core trial at the 10-user band, and records the snapshot", async () => {
    const stripe = new FakeStripe();
    const { s, writer, trials } = starter(stripe);
    const answer = await s.start({ tenantId: TENANT, userId: USER });
    expect(answer.outcome).toBe("started");
    expect(stripe.customers[0]).toMatchObject({
      email: "owner@acme.test",
      name: "Acme",
      metadata: { erp_tenant_id: TENANT },
      idempotencyKey: `crossengin-trial-customer-${TENANT}`,
    });
    expect(stripe.subscriptions[0]).toMatchObject({
      customerId: "cus_new",
      trialPeriodDays: 30,
      trialEndWithoutPaymentMethod: "cancel",
      lines: [
        { priceId: "price_crossengin_erp_core_u10_month" },
        { priceId: "price_crossengin_ai_overage_month", metered: true },
      ],
      metadata: { tenant_id: TENANT, erp_tenant_id: TENANT },
    });
    expect(writer.rows[0]).toMatchObject({ tenantId: TENANT, status: "trialing" });
    expect((await trials.get(TENANT))?.status).toBe("started");
  });

  it("records the step as pending when Stripe is down, and the retry starts it later", async () => {
    const stripe = new FakeStripe();
    stripe.failNext = 1;
    const clock = { now: NOW };
    const { s, trials } = starter(stripe, new MemTrials(), clock);
    const answer = await s.start({ tenantId: TENANT, userId: USER });
    expect(answer).toMatchObject({
      outcome: "pending",
      reason: "stripe unreachable",
      nextAttemptAt: "2026-12-16T12:01:00.000Z",
    });
    expect(await trials.get(TENANT)).toMatchObject({ status: "pending", attempts: 1 });
    expect(await s.retryDue()).toEqual([]);
    clock.now = new Date(NOW.getTime() + 61_000);
    const retried = await s.retryDue();
    expect(retried.map((a) => a.outcome)).toEqual(["started"]);
    expect(stripe.customers).toHaveLength(1);
  });

  it("reuses the customer it already created when the subscription step failed", async () => {
    const stripe = new FakeStripe();
    const { s, trials } = starter(stripe);
    const original = stripe.createModuleSubscription.bind(stripe);
    let first = true;
    stripe.createModuleSubscription = async (input) => {
      if (first) {
        first = false;
        throw new Error("stripe 500");
      }
      return original(input);
    };
    await s.start({ tenantId: TENANT, userId: USER });
    expect(await trials.get(TENANT)).toMatchObject({
      status: "customer_created",
      stripeCustomerId: "cus_new",
    });
    await s.retryDue(); // not yet due
    expect(stripe.customers).toHaveLength(1);
  });

  /** A subscription the Pharma CRM made first: one customer, a CRM line, all three tenant keys. */
  function crmFirst(
    stripe: FakeStripe,
    interval: "month" | "year" = "month",
    status: StripeSubscription["status"] = "trialing",
    meta: Record<string, string> = {
      tenant_id: TENANT,
      erp_tenant_id: TENANT,
      crm_tenant_id: TENANT,
    },
  ): void {
    stripe.searchable.set(`crm_tenant_id:${TENANT}`, [
      { id: "cus_crm", email: "owner@acme.test", name: "Acme" },
    ]);
    const key = catalog.lookupKey("crm_pharma", "u10", interval);
    stripe.existing.push({
      ...subscription("sub_crm", status, meta),
      customerId: "cus_crm",
      items: [
        {
          id: "si_crm",
          priceId: `price_${key}`,
          lookupKey: key,
          recurringInterval: interval,
          priceMetadata: {},
          metadata: {},
          quantity: 1,
          currentPeriodEnd: null,
        },
      ],
    });
  }

  it("joins the CRM's subscription found by crm_tenant_id: no second customer or subscription (ADR-0527)", async () => {
    const stripe = new FakeStripe();
    crmFirst(stripe);
    const { s, writer, trials } = starter(stripe);
    const answer = await s.start({ tenantId: TENANT, userId: USER });
    expect(answer).toMatchObject({ outcome: "started", joined: true });
    expect(stripe.customers).toEqual([]);
    expect(stripe.subscriptions).toEqual([]);
    expect(stripe.added).toEqual([
      expect.objectContaining({
        subscriptionId: "sub_crm",
        priceId: "price_crossengin_erp_core_u10_month",
        prorationBehavior: "none",
      }),
      expect.objectContaining({
        subscriptionId: "sub_crm",
        priceId: "price_crossengin_ai_overage_month",
        metered: true,
      }),
    ]);
    expect(stripe.metadataUpdates).toEqual([]);
    expect(writer.rows[0]?.lines?.map((l) => l.module ?? l.kind)).toEqual([
      "crm_pharma",
      "erp_core",
      "ai_overage",
    ]);
    expect(await trials.get(TENANT)).toMatchObject({
      status: "started",
      stripeCustomerId: "cus_crm",
      stripeSubscriptionId: "sub_crm",
    });
  });

  it("adds nothing twice when a retry finds the lines already there", async () => {
    const stripe = new FakeStripe();
    crmFirst(stripe);
    const trials = new MemTrials();
    const first = starter(stripe, trials);
    // The first attempt added both lines and then lost the answer before recording the step.
    const original = trials.markStarted.bind(trials);
    let fail = true;
    trials.markStarted = async (...args) => {
      if (fail) {
        fail = false;
        throw new Error("database blip");
      }
      return original(...args);
    };
    expect((await first.s.start({ tenantId: TENANT, userId: USER })).outcome).toBe("pending");
    expect(stripe.added).toHaveLength(2);
    const clock = { now: new Date(NOW.getTime() + 120_000) };
    const again = starter(stripe, trials, clock);
    expect((await again.s.retryDue()).map((a) => a.outcome)).toEqual(["started"]);
    expect(stripe.added).toHaveLength(2);
    expect(stripe.customers).toEqual([]);
    expect(stripe.subscriptions).toEqual([]);
  });

  it("joins an annual active subscription at the yearly prices, prorated now", async () => {
    const stripe = new FakeStripe();
    crmFirst(stripe, "year", "active");
    const { s } = starter(stripe);
    await s.start({ tenantId: TENANT, userId: USER });
    expect(stripe.added.map((a) => [a.priceId, a.prorationBehavior])).toEqual([
      ["price_crossengin_erp_core_u10_year", "always_invoice"],
      ["price_crossengin_ai_overage_year", "none"],
    ]);
  });

  it("sets only the missing tenant keys on a joined subscription, and never joins one naming another company", async () => {
    const stripe = new FakeStripe();
    crmFirst(stripe, "month", "active", { crm_tenant_id: TENANT });
    await starter(stripe).s.start({ tenantId: TENANT, userId: USER });
    expect(stripe.metadataUpdates).toEqual([
      { id: "sub_crm", metadata: { tenant_id: TENANT, erp_tenant_id: TENANT } },
    ]);

    const other = new FakeStripe();
    crmFirst(other, "month", "active", { tenant_id: "99999999-9999-4999-8999-999999999999" });
    const answer = await starter(other).s.start({ tenantId: TENANT, userId: USER });
    expect(answer.outcome).toBe("started");
    expect(other.added).toEqual([]);
    expect(other.subscriptions).toHaveLength(1);
    expect(other.customers).toEqual([]);
  });

  it("does not join a canceled subscription", async () => {
    const stripe = new FakeStripe();
    crmFirst(stripe, "month", "canceled");
    await starter(stripe).s.start({ tenantId: TENANT, userId: USER });
    expect(stripe.added).toEqual([]);
    expect(stripe.subscriptions).toHaveLength(1);
  });

  it("calls nothing and records nothing with no Stripe configured", async () => {
    const { s, trials } = starter(null);
    expect(await s.start({ tenantId: TENANT, userId: USER })).toEqual({
      outcome: "not_configured",
    });
    expect(trials.rows.size).toBe(0);
  });

  it("backs off from a minute, doubling, to an hour", () => {
    expect(trialBackoffMs(0)).toBe(60_000);
    expect(trialBackoffMs(3)).toBe(480_000);
    expect(trialBackoffMs(20)).toBe(3_600_000);
  });
});

describe("AI allowance, ceiling and overage", () => {
  it("gives the allowance by ERP Core band and the default ceiling past it", () => {
    const terms = aiBillingTerms(
      catalog,
      snap("active", [line("erp_core", "u25")]),
      DEFAULT_AI_OVERAGE_CEILING_USD,
    );
    expect(terms).toEqual({
      allowanceUsd: 25,
      ceilingUsd: 225,
      billsOverage: true,
      reason: "module_billed",
    });
    expect(DEFAULT_AI_OVERAGE_CEILING_USD).toBe(200);
  });

  it("bills no overage on a trial (no card) and stops it at the allowance", () => {
    expect(aiBillingTerms(catalog, snap("trialing", [line("erp_core", "u10")]), 200)).toEqual({
      allowanceUsd: 10,
      ceilingUsd: 10,
      billsOverage: false,
      reason: "trial",
    });
  });

  it("gives a bring-your-own-key company no allowance and no charges", () => {
    expect(
      aiBillingTerms(catalog, snap("active", [line("erp_core", "u10")], { aiByok: true }), 200),
    ).toMatchObject({
      allowanceUsd: 0,
      ceilingUsd: null,
      billsOverage: false,
      reason: "byok",
    });
  });

  it("charges cost plus 20%, rounded down to the cent", () => {
    expect(aiOverageCents(12.5, 10)).toBe(300);
    expect(aiOverageCents(10.3, 10)).toBe(36);
    expect(aiOverageCents(9, 10)).toBe(0);
  });

  it("reports only the difference since the last report, keyed by the month's total", async () => {
    const stripe = new FakeStripe();
    const billed = { cents: 120 };
    const reporter = new AiOverageReporter({
      catalog,
      snapshots: { snapshot: async () => snap("active", [line("erp_core", "u10")]) },
      ledger: {
        state: async () => ({ dollarsUsed: 12.5, overageBilledCents: billed.cents }),
        recordBilled: async (_t, _p, cents) => {
          billed.cents = cents;
        },
      },
      stripe,
      overageCeilingUsd: 200,
      periodKeyFor: () => "2026-12",
      now: () => NOW,
    });
    expect(await reporter.report(TENANT)).toEqual({
      tenantId: TENANT,
      outcome: "reported",
      deltaCents: 180,
      billedCents: 300,
    });
    expect(stripe.meterEvents[0]).toMatchObject({
      eventName: "crossengin_ai_overage",
      customerId: "cus_1",
      value: 180,
      identifier: `crossengin-ai-overage-${TENANT}-2026-12-300`,
    });
    expect(await reporter.report(TENANT)).toMatchObject({
      outcome: "already_reported",
      billedCents: 300,
    });
  });

  it("caches the per-tenant ceiling briefly", async () => {
    let reads = 0;
    const resolver = new AiCeilingResolver(
      catalog,
      {
        snapshot: async () => {
          reads += 1;
          return snap("active", [line("erp_core", "u10")]);
        },
      },
      200,
      30_000,
      () => NOW,
    );
    expect(await resolver.limitFor(TENANT)).toBe(210);
    expect(await resolver.limitFor(TENANT)).toBe(210);
    expect(reads).toBe(1);
  });
});

describe("the [billing] boot line", () => {
  it("says it is off when it is off", () => {
    expect(
      formatModuleBillingSurvey({
        enabled: false,
        stripeApiKey: true,
        webhook: true,
        notices: true,
        overageCeilingUsd: 200,
        unstartedTrials: null,
      }),
    ).toMatchObject({
      level: "info",
      line: expect.stringContaining("module billing: off"),
    });
  });

  it("warns when there is no API key, no webhook or a trial still waiting", () => {
    const out = formatModuleBillingSurvey({
      enabled: true,
      stripeApiKey: false,
      webhook: true,
      notices: true,
      overageCeilingUsd: 200,
      unstartedTrials: 2,
    });
    expect(out.level).toBe("warn");
    expect(out.line).toContain("no band is moved");
    expect(out.line).toContain("2 approved compan(ies)");
  });
});

describe("GET /v1/meta/billing", () => {
  const ctx = (over: Partial<Parameters<typeof buildBillingSummaryHandler>[0]> = {}) =>
    buildBillingSummaryHandler({
      catalog,
      snapshots: {
        snapshot: async () =>
          snap("active", [line("erp_core", "u10"), line("crm_pharma", "u25")], {
            trialEnd: "2026-12-20T00:00:00.000Z",
          }),
      },
      counter: { activeMemberships: async () => 11 },
      ledger: {
        state: async () => ({ dollarsUsed: 4.256, overageBilledCents: 0 }),
        recordBilled: async () => undefined,
      },
      trials: null,
      overageCeilingUsd: 200,
      periodKeyFor: () => "2026-12",
      now: () => NOW,
      onError: () => undefined,
      ...over,
    });
  const input = (tenantId: string | null) =>
    ({
      principal: tenantId === null ? null : { tenantId },
      request: {},
      route: {},
      params: {},
    }) as unknown as Parameters<ReturnType<typeof ctx>>[0];

  it("shows the lines, the user count against each ERP cap, the access and the AI allowance", async () => {
    const out = await ctx()(input(TENANT));
    expect(out.status).toBe(200);
    const body = (out as { body: Record<string, unknown> }).body;
    expect(body).toMatchObject({
      status: "active",
      access: "full",
      activeUsers: 11,
      modulePriced: true,
      trialEnd: "2026-12-20T00:00:00.000Z",
      ai: { allowanceUsd: 10, usedUsd: 4.26, ceilingUsd: 210, billsOverage: true },
    });
    expect(body["modules"]).toEqual([
      expect.objectContaining({
        module: "erp_core",
        band: "u10",
        maxUsers: 10,
        users: 11,
        overBand: true,
        countedHere: true,
      }),
      expect.objectContaining({
        module: "crm_pharma",
        band: "u25",
        users: null,
        countedHere: false,
        overBand: false,
      }),
    ]);
  });

  it("answers 401 with no workspace and 503 when a read fails", async () => {
    expect((await ctx()(input(null))).status).toBe(401);
    const failing = ctx({
      counter: {
        activeMemberships: async () => {
          throw new Error("db down");
        },
      },
    });
    const out = await failing(input(TENANT));
    expect(out.status).toBe(503);
    expect((out as { body: { error: string } }).body.error).toBe("billing_unavailable");
  });
});
