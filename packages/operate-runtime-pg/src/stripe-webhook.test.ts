import { computeStripeSignatureHeader } from "@crossengin/billing-stripe";
import { ACCEPTED_MODULE_CATALOG } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import { ingestStripeWebhook, subscriptionRowFromStripeEvent } from "./stripe-webhook.js";
import type { SubscriptionUpsertRow } from "./subscription-store.js";

const TENANT = "11111111-1111-1111-1111-111111111111";
const SECRET = "whsec_test_secret_0123456789abcdef";
const TS = 1_780_000_000;
const NOW = new Date(TS * 1000);

function subscriptionEvent(overrides: Record<string, unknown> = {}, type = "customer.subscription.updated"): string {
  return JSON.stringify({
    type,
    data: {
      object: {
        id: "sub_123",
        customer: "cus_123",
        status: "active",
        items: { data: [{ price: { id: "price_pro" }, current_period_end: TS + 2_592_000 }] },
        metadata: { tenant_id: TENANT, ...(overrides["metadata"] as object ?? {}) },
        ...overrides,
      },
    },
  });
}

class FakeStore {
  readonly inserted: SubscriptionUpsertRow[] = [];
  async insert(row: SubscriptionUpsertRow): Promise<boolean> {
    this.inserted.push(row);
    return true;
  }
}

describe("subscriptionRowFromStripeEvent", () => {
  it("maps a subscription event to a row (tenant from metadata, plan from price, cap from metadata)", () => {
    const row = subscriptionRowFromStripeEvent(
      JSON.parse(subscriptionEvent({ metadata: { tenant_id: TENANT, max_records_per_entity: "500", features: "a,b" } })),
    );
    expect(row).toMatchObject({
      tenantId: TENANT,
      planId: "price_pro",
      status: "active",
      maxRecordsPerEntity: 500,
      features: ["a", "b"],
      stripeSubscriptionId: "sub_123",
      stripeCustomerId: "cus_123",
    });
    expect(row?.currentPeriodEnd).toBe(new Date((TS + 2_592_000) * 1000).toISOString());
  });

  it("prefers the planLimits catalog over metadata", () => {
    const row = subscriptionRowFromStripeEvent(JSON.parse(subscriptionEvent()), {
      planLimits: (planId) => (planId === "price_pro" ? { maxRecordsPerEntity: 10, features: ["x"] } : undefined),
    });
    expect(row).toMatchObject({ maxRecordsPerEntity: 10, features: ["x"] });
  });

  it("returns null for a non-subscription event", () => {
    expect(subscriptionRowFromStripeEvent(JSON.parse(JSON.stringify({ type: "invoice.paid", data: { object: {} } })))).toBeNull();
  });

  it("returns null when the subscription has no tenant metadata", () => {
    const noTenant = JSON.stringify({
      type: "customer.subscription.updated",
      data: { object: { id: "sub_1", status: "active", metadata: {} } },
    });
    expect(subscriptionRowFromStripeEvent(JSON.parse(noTenant))).toBeNull();
  });

  it("maps a deleted (canceled) subscription to a canceled row", () => {
    const row = subscriptionRowFromStripeEvent(
      JSON.parse(subscriptionEvent({ status: "canceled" }, "customer.subscription.deleted")),
    );
    expect(row?.status).toBe("canceled");
  });
});

describe("ingestStripeWebhook", () => {
  function signed(payload: string): string {
    return computeStripeSignatureHeader(payload, SECRET, TS);
  }

  it("verifies + persists a subscription snapshot", async () => {
    const payload = subscriptionEvent();
    const store = new FakeStore();
    const result = await ingestStripeWebhook({ payload, signatureHeader: signed(payload), secret: SECRET, store, now: NOW });
    expect(result).toMatchObject({ ok: true, applied: true, tenantId: TENANT, status: "active" });
    expect(store.inserted).toHaveLength(1);
    expect(store.inserted[0]).toMatchObject({ tenantId: TENANT, planId: "price_pro", status: "active" });
  });

  it("rejects an invalid signature without touching the store", async () => {
    const payload = subscriptionEvent();
    const store = new FakeStore();
    const result = await ingestStripeWebhook({ payload, signatureHeader: "t=1,v1=deadbeef", secret: SECRET, store, now: NOW });
    expect(result.ok).toBe(false);
    expect(store.inserted).toHaveLength(0);
  });

  it("is applied:false for a verified non-subscription event", async () => {
    const payload = JSON.stringify({ type: "invoice.paid", data: { object: {} } });
    const store = new FakeStore();
    const result = await ingestStripeWebhook({ payload, signatureHeader: signed(payload), secret: SECRET, store, now: NOW });
    expect(result).toEqual({ ok: true, applied: false });
    expect(store.inserted).toHaveLength(0);
  });

  it("is applied:false for a subscription event with no tenant attribution", async () => {
    const payload = JSON.stringify({
      type: "customer.subscription.updated",
      data: { object: { id: "sub_x", status: "active", metadata: {} } },
    });
    const store = new FakeStore();
    const result = await ingestStripeWebhook({ payload, signatureHeader: signed(payload), secret: SECRET, store, now: NOW });
    expect(result).toEqual({ ok: true, applied: false });
  });
});

describe("every module line is recorded (ADR-0530)", () => {
  const twoLines = (status = "active", extra: Record<string, unknown> = {}) => ({
    type: "customer.subscription.updated",
    created: TS,
    data: {
      object: {
        id: "sub_mod",
        customer: "cus_mod",
        status,
        metadata: { tenant_id: TENANT },
        items: {
          data: [
            {
              id: "si_core",
              quantity: 1,
              current_period_end: TS + 100,
              price: { id: "price_c", lookup_key: "crossengin_erp_core_u10_month", recurring: { interval: "month" } },
            },
            {
              id: "si_crm",
              quantity: 1,
              current_period_end: TS + 100,
              price: { id: "price_r", lookup_key: "crossengin_crm_pharma_u25_month", recurring: { interval: "month" } },
            },
            { id: "si_ai", price: { id: "price_ai", lookup_key: "crossengin_ai_overage_month", recurring: { interval: "month", usage_type: "metered" } } },
          ],
        },
        ...extra,
      },
    },
  });

  it("records each line's module, band, interval, quantity, cap and period end", () => {
    const row = subscriptionRowFromStripeEvent(twoLines(), { moduleCatalog: ACCEPTED_MODULE_CATALOG });
    expect(row?.lines).toEqual([
      {
        itemId: "si_core",
        priceId: "price_c",
        lookupKey: "crossengin_erp_core_u10_month",
        kind: "module",
        module: "erp_core",
        band: "u10",
        interval: "month",
        quantity: 1,
        maxUsers: 10,
        currentPeriodEnd: new Date((TS + 100) * 1000).toISOString(),
      },
      expect.objectContaining({ itemId: "si_crm", module: "crm_pharma", band: "u25", maxUsers: 25 }),
      expect.objectContaining({ itemId: "si_ai", kind: "ai_overage", module: null, interval: "month" }),
    ]);
    expect(row?.features).toEqual(["erp_core", "crm_pharma"]);
    expect(row?.stripeEventAt).toBe(NOW.toISOString());
    expect(row?.lapsedAt).toBeNull();
  });

  it("records lines as unknown when no module catalog is given", () => {
    const row = subscriptionRowFromStripeEvent(twoLines());
    expect(row?.lines?.map((l) => l.kind)).toEqual(["unknown", "unknown", "unknown"]);
  });

  it("dates a past_due lapse from the event and a cancellation from its own end", () => {
    expect(subscriptionRowFromStripeEvent(twoLines("past_due"))?.lapsedAt).toBe(NOW.toISOString());
    const ended = subscriptionRowFromStripeEvent(twoLines("canceled", { ended_at: TS - 50 }));
    expect(ended?.lapsedAt).toBe(new Date((TS - 50) * 1000).toISOString());
  });

  it("marks a bring-your-own-key company from its subscription metadata", () => {
    const byok = subscriptionRowFromStripeEvent(twoLines("active", { metadata: { tenant_id: TENANT, crossengin_ai: "byok" } }));
    expect(byok?.aiByok).toBe(true);
    expect(subscriptionRowFromStripeEvent(twoLines())?.aiByok).toBe(false);
  });

  it("hands the recorded lines back from ingest", async () => {
    const payload = JSON.stringify(twoLines());
    const store = new FakeStore();
    const result = await ingestStripeWebhook({
      payload,
      signatureHeader: computeStripeSignatureHeader(payload, SECRET, TS),
      secret: SECRET,
      store,
      now: NOW,
      moduleCatalog: ACCEPTED_MODULE_CATALOG,
    });
    expect(result).toMatchObject({ ok: true, applied: true, written: true });
    expect(result.ok && result.applied ? result.lines.map((l) => l.module) : null).toEqual(["erp_core", "crm_pharma", null]);
  });
});
