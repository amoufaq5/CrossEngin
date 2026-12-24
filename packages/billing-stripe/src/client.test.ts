import { describe, expect, it } from "vitest";

import { StripeClient, type FetchLike, encodeForm } from "./client.js";
import { StripeError } from "./errors.js";

const API_KEY = "sk_test_key";

interface CapturedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function buildFetch(opts: {
  status?: number;
  responseBody?: string;
  capture?: CapturedCall[];
  throwErr?: Error;
}): FetchLike {
  const status = opts.status ?? 200;
  return async (url, init) => {
    if (opts.capture !== undefined) {
      opts.capture.push({ url, method: init.method, headers: init.headers, body: init.body });
    }
    if (opts.throwErr !== undefined) {
      throw opts.throwErr;
    }
    return {
      ok: status >= 200 && status < 300,
      status,
      text: async () => opts.responseBody ?? "{}",
    };
  };
}

const SUBSCRIPTION_JSON = JSON.stringify({
  id: "sub_abc",
  object: "subscription",
  customer: "cus_abc",
  status: "active",
  cancel_at_period_end: false,
  current_period_start: 1_700_000_000,
  current_period_end: 1_702_592_000,
  trial_end: null,
  items: { data: [{ price: { id: "price_gold" } }] },
});

describe("encodeForm", () => {
  it("form-encodes flat and nested (metadata) fields", () => {
    const encoded = encodeForm({
      customer: "cus_1",
      "items[0][price]": "price_1",
      metadata: { tenant: "t-1", plan: "gold" },
    });
    expect(encoded).toContain("customer=cus_1");
    expect(encoded).toContain("items%5B0%5D%5Bprice%5D=price_1");
    expect(encoded).toContain("metadata%5Btenant%5D=t-1");
    expect(encoded).toContain("metadata%5Bplan%5D=gold");
  });
});

describe("StripeClient constructor", () => {
  it("rejects an empty apiKey", () => {
    expect(() => new StripeClient({ apiKey: "" })).toThrow(/apiKey is required/);
  });
});

describe("StripeClient.createSubscription", () => {
  it("posts a form-encoded body and maps the response", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ responseBody: SUBSCRIPTION_JSON, capture }),
    });
    const sub = await client.createSubscription({
      customerId: "cus_abc",
      priceId: "price_gold",
      trialPeriodDays: 14,
    });

    expect(sub.id).toBe("sub_abc");
    expect(sub.status).toBe("active");
    expect(sub.priceId).toBe("price_gold");

    const call = capture[0]!;
    expect(call.method).toBe("POST");
    expect(call.url).toBe("https://api.stripe.com/v1/subscriptions");
    expect(call.headers["authorization"]).toBe(`Bearer ${API_KEY}`);
    expect(call.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(call.body).toContain("customer=cus_abc");
    expect(call.body).toContain("items%5B0%5D%5Bprice%5D=price_gold");
    expect(call.body).toContain("trial_period_days=14");
  });
});

describe("StripeClient.getSubscription", () => {
  it("issues a GET without a body", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ responseBody: SUBSCRIPTION_JSON, capture }),
    });
    const sub = await client.getSubscription("sub_abc");
    expect(sub.id).toBe("sub_abc");
    const call = capture[0]!;
    expect(call.method).toBe("GET");
    expect(call.url).toBe("https://api.stripe.com/v1/subscriptions/sub_abc");
    expect(call.body).toBeUndefined();
    expect(call.headers["content-type"]).toBeUndefined();
  });
});

describe("StripeClient.cancelSubscription", () => {
  it("DELETEs by default", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ responseBody: SUBSCRIPTION_JSON, capture }),
    });
    await client.cancelSubscription("sub_abc");
    expect(capture[0]!.method).toBe("DELETE");
    expect(capture[0]!.body).toBeUndefined();
  });

  it("POSTs cancel_at_period_end when atPeriodEnd is set", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ responseBody: SUBSCRIPTION_JSON, capture }),
    });
    await client.cancelSubscription("sub_abc", { atPeriodEnd: true });
    expect(capture[0]!.method).toBe("POST");
    expect(capture[0]!.body).toContain("cancel_at_period_end=true");
  });
});

describe("StripeClient.createCustomer", () => {
  it("maps the created customer", async () => {
    const capture: CapturedCall[] = [];
    const body = JSON.stringify({ id: "cus_new", email: "a@b.co", name: "Acme" });
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ responseBody: body, capture }),
    });
    const c = await client.createCustomer({
      email: "a@b.co",
      name: "Acme",
      metadata: { tenant: "t-1" },
    });
    expect(c.id).toBe("cus_new");
    expect(capture[0]!.body).toContain("email=a%40b.co");
    expect(capture[0]!.body).toContain("metadata%5Btenant%5D=t-1");
  });
});

describe("StripeClient error handling", () => {
  it("throws a StripeError on a 402 card error", async () => {
    const body = JSON.stringify({
      error: { type: "card_error", code: "card_declined", message: "declined" },
    });
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ status: 402, responseBody: body }),
    });
    await expect(
      client.createSubscription({ customerId: "cus_1", priceId: "price_1" }),
    ).rejects.toMatchObject({
      name: "StripeError",
      type: "card_error",
      code: "card_declined",
      httpStatus: 402,
    });
  });

  it("throws a StripeError on a 400 invalid request", async () => {
    const body = JSON.stringify({
      error: { type: "invalid_request_error", message: "no such price" },
    });
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ status: 400, responseBody: body }),
    });
    await expect(client.getSubscription("sub_x")).rejects.toBeInstanceOf(StripeError);
  });

  it("marks a 500 error as retryable", async () => {
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ status: 500, responseBody: "" }),
    });
    try {
      await client.getSubscription("sub_x");
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(StripeError);
      expect((err as StripeError).isRetryable()).toBe(true);
    }
  });

  it("normalizes a thrown network error", async () => {
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ throwErr: new Error("ECONNRESET") }),
    });
    await expect(client.getSubscription("sub_x")).rejects.toMatchObject({
      name: "StripeError",
      type: "network_error",
    });
  });
});

describe("createBillingPortalSession", () => {
  it("POSTs customer + return_url and maps the session url", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({
        capture,
        responseBody: JSON.stringify({
          id: "bps_1",
          object: "billing_portal.session",
          customer: "cus_abc",
          return_url: "https://app.example.com/admin/billing",
          url: "https://billing.stripe.com/session/xyz",
        }),
      }),
    });
    const session = await client.createBillingPortalSession({
      customerId: "cus_abc",
      returnUrl: "https://app.example.com/admin/billing",
    });
    expect(session.url).toBe("https://billing.stripe.com/session/xyz");
    expect(session.customerId).toBe("cus_abc");
    const call = capture[0]!;
    expect(call.method).toBe("POST");
    expect(call.url).toContain("/v1/billing_portal/sessions");
    expect(call.body).toContain("customer=cus_abc");
    expect(call.body).toContain("return_url=https%3A%2F%2Fapp.example.com%2Fadmin%2Fbilling");
  });

  it("throws a StripeError on a non-2xx response", async () => {
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({
        status: 400,
        responseBody: JSON.stringify({ error: { message: "no such customer" } }),
      }),
    });
    await expect(
      client.createBillingPortalSession({ customerId: "cus_missing", returnUrl: "https://x/" }),
    ).rejects.toBeInstanceOf(StripeError);
  });
});

// ── Module billing (ADR-0524 – ADR-0526) ──────────────────────────────────────────────────────────

const MODULE_SUBSCRIPTION_JSON = JSON.stringify({
  id: "sub_mod",
  object: "subscription",
  customer: "cus_mod",
  status: "trialing",
  cancel_at_period_end: false,
  current_period_end: 1_800_000_000,
  trial_end: 1_800_000_000,
  metadata: { tenant_id: "t1", erp_tenant_id: "t1" },
  items: {
    data: [
      {
        id: "si_core",
        quantity: 1,
        price: {
          id: "price_core",
          lookup_key: "crossengin_erp_core_u10_month",
          recurring: { interval: "month" },
        },
      },
      {
        id: "si_ai",
        price: {
          id: "price_ai",
          lookup_key: "crossengin_ai_overage_month",
          recurring: { interval: "month" },
        },
      },
    ],
  },
});

describe("StripeClient module billing", () => {
  it("creates a module subscription with a quantity on licensed lines only, a trial and an idempotency key", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ responseBody: MODULE_SUBSCRIPTION_JSON, capture }),
    });
    const sub = await client.createModuleSubscription({
      customerId: "cus_mod",
      lines: [{ priceId: "price_core" }, { priceId: "price_ai", metered: true }],
      trialPeriodDays: 30,
      trialEndWithoutPaymentMethod: "cancel",
      metadata: { tenant_id: "t1" },
      idempotencyKey: "crossengin-trial-subscription-t1",
    });
    const body = decodeURIComponent(capture[0]!.body ?? "");
    expect(body).toContain("items[0][price]=price_core");
    expect(body).toContain("items[0][quantity]=1");
    expect(body).toContain("items[1][price]=price_ai");
    expect(body).not.toContain("items[1][quantity]");
    expect(body).toContain("trial_period_days=30");
    expect(body).toContain("trial_settings[end_behavior][missing_payment_method]=cancel");
    expect(capture[0]!.headers["idempotency-key"]).toBe("crossengin-trial-subscription-t1");
    expect(sub.items.map((i) => i.lookupKey)).toEqual([
      "crossengin_erp_core_u10_month",
      "crossengin_ai_overage_month",
    ]);
    expect(sub.metadata["erp_tenant_id"]).toBe("t1");
  });

  it("changes one line's price with the proration it is told", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ responseBody: "{}", capture }),
    });
    await client.updateSubscriptionItemPrice({
      itemId: "si_core",
      priceId: "price_u25",
      prorationBehavior: "always_invoice",
      idempotencyKey: "crossengin-band-up-si_core-u25",
    });
    expect(capture[0]!.url).toBe("https://api.stripe.com/v1/subscription_items/si_core");
    expect(capture[0]!.body).toContain("price=price_u25");
    expect(capture[0]!.body).toContain("proration_behavior=always_invoice");
  });

  it("adds a line to an existing subscription, with no quantity on a metered price (ADR-0527)", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ responseBody: "{}", capture }),
    });
    await client.addSubscriptionItem({
      subscriptionId: "sub_crm",
      priceId: "price_core",
      prorationBehavior: "none",
      idempotencyKey: "k1",
    });
    await client.addSubscriptionItem({
      subscriptionId: "sub_crm",
      priceId: "price_ai",
      metered: true,
      prorationBehavior: "none",
    });
    expect(capture[0]!.url).toBe("https://api.stripe.com/v1/subscription_items");
    expect(capture[0]!.body).toBe(
      "subscription=sub_crm&price=price_core&quantity=1&proration_behavior=none",
    );
    expect(capture[1]!.body).not.toContain("quantity");
  });

  it("lists a customer's subscriptions of every status with prices expanded, and sets metadata", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ responseBody: `{"data":[${MODULE_SUBSCRIPTION_JSON}]}`, capture }),
    });
    const subs = await client.listSubscriptionsForCustomer("cus_1");
    expect(decodeURIComponent(capture[0]!.url)).toContain(
      "/v1/subscriptions?customer=cus_1&status=all&limit=20&expand[]=data.items.data.price",
    );
    expect(subs[0]?.items).toHaveLength(2);
    await client.updateSubscriptionMetadata("sub_1", { tenant_id: "t" });
    expect(decodeURIComponent(capture[1]!.body ?? "")).toBe("metadata[tenant_id]=t");
  });

  it("reads a subscription back with each line's price expanded", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ responseBody: MODULE_SUBSCRIPTION_JSON, capture }),
    });
    const sub = await client.retrieveSubscriptionWithPrices("sub_mod");
    expect(decodeURIComponent(capture[0]!.url)).toContain(
      "/v1/subscriptions/sub_mod?expand[]=items.data.price",
    );
    expect(sub.items).toHaveLength(2);
  });

  it("searches customers by one metadata key, quoting out a stray quote", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({
        responseBody: JSON.stringify({ data: [{ id: "cus_1", email: "a@b.test" }] }),
        capture,
      }),
    });
    const found = await client.searchCustomersByMetadata("erp_tenant_id", "t'1");
    expect(found.map((c) => c.id)).toEqual(["cus_1"]);
    expect(decodeURIComponent(capture[0]!.url)).toContain("query=metadata['erp_tenant_id']:'t1'");
  });

  it("asks for prices ten lookup keys at a time", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ responseBody: JSON.stringify({ data: [] }), capture }),
    });
    await client.listPricesByLookupKeys(Array.from({ length: 25 }, (_, i) => `k${i.toString()}`));
    expect(capture).toHaveLength(3);
  });

  it("reports a meter event with its identifier and the customer in the payload", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({ responseBody: "{}", capture }),
    });
    await client.createMeterEvent({
      eventName: "crossengin_ai_overage",
      customerId: "cus_mod",
      value: 1800,
      identifier: "id-1800",
    });
    const body = decodeURIComponent(capture[0]!.body ?? "");
    expect(capture[0]!.url).toBe("https://api.stripe.com/v1/billing/meter_events");
    expect(body).toContain("event_name=crossengin_ai_overage");
    expect(body).toContain("identifier=id-1800");
    expect(body).toContain("payload[stripe_customer_id]=cus_mod");
    expect(body).toContain("payload[value]=1800");
  });
});

// ADR-0536: a coupon may be limited to products and carry metadata, and is read back with its
// restriction expanded so a product-limited coupon is not mistaken for one that discounts every line.
describe("StripeClient coupons", () => {
  it("creates a once, product-limited coupon with metadata, form-encoded", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({ apiKey: API_KEY, fetchImpl: buildFetch({ capture }) });
    await client.createCoupon({
      id: "crossengin_crm_pharma_first_month_free",
      name: "Pharma CRM: first month free",
      percentOff: 100,
      duration: "once",
      appliesToProducts: ["crossengin_crm_pharma"],
      metadata: { crossengin_module: "crm_pharma" },
    });
    const body = new URLSearchParams(capture[0]?.body ?? "");
    expect(body.get("percent_off")).toBe("100");
    expect(body.get("duration")).toBe("once");
    expect(body.get("applies_to[products][0]")).toBe("crossengin_crm_pharma");
    expect(body.get("metadata[crossengin_module]")).toBe("crm_pharma");
    expect(body.has("duration_in_months")).toBe(false);
    expect(capture[0]?.headers["idempotency-key"]).toBe(
      "crossengin-coupon-crossengin_crm_pharma_first_month_free",
    );
  });

  it("keeps a coupon created with no options forever and unrestricted, as before", async () => {
    const capture: CapturedCall[] = [];
    const client = new StripeClient({ apiKey: API_KEY, fetchImpl: buildFetch({ capture }) });
    await client.createCoupon({ id: "c", name: "C", percentOff: 30 });
    const body = new URLSearchParams(capture[0]?.body ?? "");
    expect(body.get("duration")).toBe("forever");
    expect(
      [...body.keys()].some((k) => k.startsWith("applies_to") || k.startsWith("metadata")),
    ).toBe(false);
  });

  it("reads a coupon with applies_to expanded, and null products when it is unrestricted", async () => {
    const capture: CapturedCall[] = [];
    const limited = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({
        capture,
        responseBody: JSON.stringify({
          id: "c1",
          name: "Free month",
          percent_off: 100,
          duration: "once",
          duration_in_months: null,
          applies_to: { products: ["prod_a"] },
          metadata: { crossengin_module: "crm_pharma" },
        }),
      }),
    });
    expect(await limited.retrieveCoupon("c1")).toEqual({
      id: "c1",
      name: "Free month",
      percentOff: 100,
      duration: "once",
      durationInMonths: null,
      appliesToProducts: ["prod_a"],
      metadata: { crossengin_module: "crm_pharma" },
    });
    expect(new URL(capture[0]?.url ?? "").searchParams.getAll("expand[]")).toEqual(["applies_to"]);
    const open = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({
        responseBody: JSON.stringify({ id: "c2", percent_off: 30, duration: "forever" }),
      }),
    });
    expect((await open.retrieveCoupon("c2"))?.appliesToProducts).toBeNull();
    const missing = new StripeClient({
      apiKey: API_KEY,
      fetchImpl: buildFetch({
        status: 404,
        responseBody: JSON.stringify({ error: { type: "invalid_request_error" } }),
      }),
    });
    expect(await missing.retrieveCoupon("nope")).toBeNull();
  });
});
