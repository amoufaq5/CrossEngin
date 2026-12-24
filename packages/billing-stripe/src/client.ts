import { mapBillingPortalSession, type StripeBillingPortalSession } from "./billing-portal.js";
import { StripeError, stripeErrorFromHttpResponse, stripeErrorFromNetworkError } from "./errors.js";
import { mapStripeCustomer, type StripeCustomer } from "./customers.js";
import { mapStripeSubscription, type StripeSubscription } from "./subscriptions.js";
import {
  mapStripeUsageRecord,
  type CreateUsageRecordInput,
  type StripeUsageRecord,
} from "./usage-records.js";

export const STRIPE_API_BASE_URL = "https://api.stripe.com";

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

export interface StripeClientOptions {
  readonly apiKey: string;
  readonly fetchImpl?: FetchLike;
  readonly baseUrl?: string;
}

export type FormValue = string | number | boolean;
export interface FormLike {
  readonly [key: string]: FormValue | FormLike | undefined;
}

export function encodeForm(form: FormLike): string {
  const parts: string[] = [];
  const walk = (prefix: string, value: FormValue | FormLike | undefined): void => {
    if (value === undefined) return;
    if (value !== null && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        walk(prefix === "" ? k : `${prefix}[${k}]`, v);
      }
      return;
    }
    parts.push(`${encodeURIComponent(prefix)}=${encodeURIComponent(String(value))}`);
  };
  walk("", form);
  return parts.join("&");
}

export interface CreateCustomerInput {
  readonly email: string;
  readonly name?: string;
  readonly metadata?: Readonly<Record<string, string>>;
  /** Sent as `Idempotency-Key`, so a retried creation within Stripe's window returns the first. */
  readonly idempotencyKey?: string;
}

/** A module-priced subscription: several lines, optional trial, and the company's metadata (ADR-0525). */
export interface CreateModuleSubscriptionInput {
  readonly customerId: string;
  /** One price per line, in order; a metered price carries no quantity. */
  readonly lines: readonly { readonly priceId: string; readonly metered?: boolean }[];
  readonly trialPeriodDays?: number;
  /** What happens when the trial ends with no payment method on file. */
  readonly trialEndWithoutPaymentMethod?: "cancel" | "pause" | "create_invoice";
  readonly metadata?: Readonly<Record<string, string>>;
  readonly idempotencyKey?: string;
}

export interface UpdateSubscriptionItemPriceInput {
  readonly itemId: string;
  readonly priceId: string;
  /** `always_invoice` bills the prorated difference now; `none` changes the price for the next period only. */
  readonly prorationBehavior: "always_invoice" | "create_prorations" | "none";
  readonly idempotencyKey?: string;
}

/** Adds one line to an existing subscription (ADR-0527): how the ERP joins a subscription the CRM made. */
export interface AddSubscriptionItemInput {
  readonly subscriptionId: string;
  readonly priceId: string;
  /** A metered price carries no quantity. */
  readonly metered?: boolean;
  readonly prorationBehavior: "always_invoice" | "create_prorations" | "none";
  readonly idempotencyKey?: string;
}

/** A Stripe price, as the catalog set-up and the band mover read one. */
export interface StripePriceSummary {
  readonly id: string;
  readonly lookupKey: string | null;
  readonly productId: string | null;
  readonly unitAmount: number | null;
  readonly currency: string | null;
  readonly recurringInterval: string | null;
  readonly usageType: string | null;
  readonly active: boolean;
}

/** The coupon durations Stripe offers. */
export const STRIPE_COUPON_DURATIONS = ["once", "repeating", "forever"] as const;
export type StripeCouponDuration = (typeof STRIPE_COUPON_DURATIONS)[number];

/**
 * A coupon as Stripe holds it, read with `applies_to` expanded. `appliesToProducts` is null when the
 * coupon is not limited to products (it then discounts every line), never an empty list.
 */
export interface StripeCouponSummary {
  readonly id: string;
  readonly name: string | null;
  readonly percentOff: number | null;
  readonly duration: string | null;
  readonly durationInMonths: number | null;
  readonly appliesToProducts: readonly string[] | null;
  readonly metadata: Readonly<Record<string, string>>;
}

export interface CreateCouponInput {
  readonly id: string;
  readonly name: string;
  readonly percentOff: number;
  /** Absent: `forever`, which is what every coupon this client created before ADR-0536 was. */
  readonly duration?: StripeCouponDuration;
  /** Required by Stripe for `repeating`, refused for the others. */
  readonly durationInMonths?: number;
  /** Limits the discount to these products (`applies_to[products]`); absent, it applies to every line. */
  readonly appliesToProducts?: readonly string[];
  readonly metadata?: Readonly<Record<string, string>>;
}

export function mapStripeCoupon(json: unknown): StripeCouponSummary | null {
  const o = recordOf(json);
  const id = stringOrNull(o["id"]);
  if (id === null) return null;
  const appliesTo = recordOf(o["applies_to"])["products"];
  const metadata: Record<string, string> = {};
  for (const [k, v] of Object.entries(recordOf(o["metadata"])))
    if (typeof v === "string") metadata[k] = v;
  return {
    id,
    name: stringOrNull(o["name"]),
    percentOff: typeof o["percent_off"] === "number" ? o["percent_off"] : null,
    duration: stringOrNull(o["duration"]),
    durationInMonths: typeof o["duration_in_months"] === "number" ? o["duration_in_months"] : null,
    appliesToProducts: Array.isArray(appliesTo)
      ? appliesTo.filter((p): p is string => typeof p === "string")
      : null,
    metadata,
  };
}

export interface CreatePriceInput {
  readonly productId: string;
  readonly currency: string;
  readonly lookupKey: string;
  readonly interval: "month" | "year";
  /** A licensed price's amount in the smallest currency unit; for a metered price, the per-unit amount. */
  readonly unitAmount: number;
  /** The meter a metered price bills from; absent for a licensed (flat) price. */
  readonly meterId?: string;
  readonly nickname?: string;
  readonly metadata?: Readonly<Record<string, string>>;
}

export interface CreateMeterEventInput {
  readonly eventName: string;
  readonly customerId: string;
  /** A whole number: Stripe meters sum integers. */
  readonly value: number;
  /** Stripe de-duplicates meter events by identifier, so a retried report is counted once. */
  readonly identifier: string;
  /** Unix seconds; omit for now. */
  readonly timestamp?: number;
}

export interface StripeMeterSummary {
  readonly id: string;
  readonly eventName: string;
  readonly status: string | null;
}

function recordOf(json: unknown): Record<string, unknown> {
  return json !== null && typeof json === "object" && !Array.isArray(json)
    ? (json as Record<string, unknown>)
    : {};
}

function stringOrNull(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

export function mapStripePrice(json: unknown): StripePriceSummary {
  const o = recordOf(json);
  const id = stringOrNull(o["id"]);
  if (id === null) throw new Error("Stripe price response missing id");
  const recurring = recordOf(o["recurring"]);
  const product = o["product"];
  return {
    id,
    lookupKey: stringOrNull(o["lookup_key"]),
    productId: typeof product === "string" ? product : stringOrNull(recordOf(product)["id"]),
    unitAmount: typeof o["unit_amount"] === "number" ? o["unit_amount"] : null,
    currency: stringOrNull(o["currency"]),
    recurringInterval: stringOrNull(recurring["interval"]),
    usageType: stringOrNull(recurring["usage_type"]),
    active: o["active"] !== false,
  };
}

function listData(json: unknown): readonly unknown[] {
  const data = recordOf(json)["data"];
  return Array.isArray(data) ? data : [];
}

export interface CreateSubscriptionInput {
  readonly customerId: string;
  readonly priceId: string;
  readonly trialPeriodDays?: number;
}

export interface CancelSubscriptionOptions {
  readonly atPeriodEnd?: boolean;
}

export interface CreateBillingPortalSessionInput {
  readonly customerId: string;
  readonly returnUrl: string;
}

export class StripeClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(opts: StripeClientOptions) {
    if (opts.apiKey.length === 0) {
      throw new Error("StripeClient: apiKey is required");
    }
    this.apiKey = opts.apiKey;
    this.baseUrl = opts.baseUrl ?? STRIPE_API_BASE_URL;
    this.fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  }

  async createCustomer(input: CreateCustomerInput): Promise<StripeCustomer> {
    const form: FormLike = {
      email: input.email,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };
    const json = await this.request("POST", "/v1/customers", form, input.idempotencyKey);
    return mapStripeCustomer(json);
  }

  /**
   * Customers whose metadata `key` equals `value`, through Stripe's search API. Search is eventually
   * consistent (a customer created moments ago may not be found yet), so a caller uses it to find a
   * customer an earlier attempt may have created, never as proof that none exists.
   */
  async searchCustomersByMetadata(key: string, value: string): Promise<readonly StripeCustomer[]> {
    const query = `metadata['${key.replace(/'/g, "")}']:'${value.replace(/'/g, "")}'`;
    const json = await this.request(
      "GET",
      `/v1/customers/search?query=${encodeURIComponent(query)}&limit=10`,
    );
    return listData(json).map(mapStripeCustomer);
  }

  async createModuleSubscription(
    input: CreateModuleSubscriptionInput,
  ): Promise<StripeSubscription> {
    const items: Record<string, FormLike> = {};
    input.lines.forEach((line, i) => {
      items[String(i)] = { price: line.priceId, ...(line.metered === true ? {} : { quantity: 1 }) };
    });
    const form: FormLike = {
      customer: input.customerId,
      items,
      ...(input.trialPeriodDays !== undefined ? { trial_period_days: input.trialPeriodDays } : {}),
      ...(input.trialEndWithoutPaymentMethod !== undefined
        ? {
            trial_settings: {
              end_behavior: { missing_payment_method: input.trialEndWithoutPaymentMethod },
            },
          }
        : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };
    const json = await this.request("POST", "/v1/subscriptions", form, input.idempotencyKey);
    return mapStripeSubscription(json);
  }

  /** Changes one subscription line's price. Answers nothing: read the subscription back for its new state. */
  async updateSubscriptionItemPrice(input: UpdateSubscriptionItemPriceInput): Promise<void> {
    await this.request(
      "POST",
      `/v1/subscription_items/${encodeURIComponent(input.itemId)}`,
      { price: input.priceId, proration_behavior: input.prorationBehavior },
      input.idempotencyKey,
    );
  }

  /**
   * A customer's subscriptions, every status, with each line's price expanded so a line's lookup key
   * and metadata are present (ADR-0527).
   */
  async listSubscriptionsForCustomer(customerId: string): Promise<readonly StripeSubscription[]> {
    const json = await this.request(
      "GET",
      `/v1/subscriptions?customer=${encodeURIComponent(customerId)}&status=all&limit=20&expand[]=data.items.data.price`,
    );
    return listData(json).map((o) => mapStripeSubscription(o));
  }

  /** Adds a line to an existing subscription. Answers nothing: read the subscription back for its new state. */
  async addSubscriptionItem(input: AddSubscriptionItemInput): Promise<void> {
    await this.request(
      "POST",
      "/v1/subscription_items",
      {
        subscription: input.subscriptionId,
        price: input.priceId,
        ...(input.metered === true ? {} : { quantity: 1 }),
        proration_behavior: input.prorationBehavior,
      },
      input.idempotencyKey,
    );
  }

  /** Sets metadata keys on a subscription; keys not named are left as they are. */
  async updateSubscriptionMetadata(
    id: string,
    metadata: Readonly<Record<string, string>>,
    idempotencyKey?: string,
  ): Promise<void> {
    await this.request(
      "POST",
      `/v1/subscriptions/${encodeURIComponent(id)}`,
      { metadata },
      idempotencyKey,
    );
  }

  /** Active prices carrying any of these lookup keys (Stripe answers at most 100 per call). */
  async listPricesByLookupKeys(keys: readonly string[]): Promise<readonly StripePriceSummary[]> {
    const out: StripePriceSummary[] = [];
    for (let i = 0; i < keys.length; i += 10) {
      const chunk = keys.slice(i, i + 10);
      const qs = chunk.map((k) => `lookup_keys[]=${encodeURIComponent(k)}`).join("&");
      const json = await this.request("GET", `/v1/prices?${qs}&active=true&limit=100`);
      out.push(...listData(json).map(mapStripePrice));
    }
    return out;
  }

  /** Reports usage to a Stripe Billing Meter (the current API for usage-based prices). */
  async createMeterEvent(input: CreateMeterEventInput): Promise<void> {
    await this.request("POST", "/v1/billing/meter_events", {
      event_name: input.eventName,
      identifier: input.identifier,
      payload: { stripe_customer_id: input.customerId, value: String(input.value) },
      ...(input.timestamp !== undefined ? { timestamp: input.timestamp } : {}),
    });
  }

  /** A product by id, or null when Stripe has none. */
  async retrieveProduct(
    id: string,
  ): Promise<{ readonly id: string; readonly name: string | null } | null> {
    try {
      const o = recordOf(await this.request("GET", `/v1/products/${encodeURIComponent(id)}`));
      const got = stringOrNull(o["id"]);
      return got === null ? null : { id: got, name: stringOrNull(o["name"]) };
    } catch (err) {
      if (err instanceof StripeError && err.httpStatus === 404) return null;
      throw err;
    }
  }

  async createProduct(input: {
    readonly id: string;
    readonly name: string;
    readonly metadata?: Readonly<Record<string, string>>;
  }): Promise<void> {
    await this.request(
      "POST",
      "/v1/products",
      {
        id: input.id,
        name: input.name,
        ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      },
      `crossengin-product-${input.id}`,
    );
  }

  async createPrice(input: CreatePriceInput): Promise<StripePriceSummary> {
    const form: FormLike = {
      product: input.productId,
      currency: input.currency,
      lookup_key: input.lookupKey,
      recurring:
        input.meterId !== undefined
          ? { interval: input.interval, usage_type: "metered", meter: input.meterId }
          : { interval: input.interval, usage_type: "licensed" },
      unit_amount: input.unitAmount,
      ...(input.nickname !== undefined ? { nickname: input.nickname } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };
    return mapStripePrice(
      await this.request("POST", "/v1/prices", form, `crossengin-price-${input.lookupKey}`),
    );
  }

  /**
   * A coupon by id with its product restriction expanded, or null when Stripe has none. `applies_to`
   * is an expandable field, so without the expand a coupon limited to one product would read as
   * applying to every line.
   */
  async retrieveCoupon(id: string): Promise<StripeCouponSummary | null> {
    try {
      return mapStripeCoupon(
        await this.request("GET", `/v1/coupons/${encodeURIComponent(id)}?expand[]=applies_to`),
      );
    } catch (err) {
      if (err instanceof StripeError && err.httpStatus === 404) return null;
      throw err;
    }
  }

  async createCoupon(input: CreateCouponInput): Promise<void> {
    const products = input.appliesToProducts ?? [];
    await this.request(
      "POST",
      "/v1/coupons",
      {
        id: input.id,
        name: input.name,
        percent_off: input.percentOff,
        duration: input.duration ?? "forever",
        ...(input.durationInMonths !== undefined
          ? { duration_in_months: input.durationInMonths }
          : {}),
        // Indexed rather than `[]`: `encodeForm` walks an object, and Stripe reads both spellings.
        ...(products.length > 0
          ? { applies_to: { products: Object.fromEntries(products.map((p, i) => [String(i), p])) } }
          : {}),
        ...(input.metadata !== undefined && Object.keys(input.metadata).length > 0
          ? { metadata: input.metadata }
          : {}),
      },
      `crossengin-coupon-${input.id}`,
    );
  }

  async listMeters(): Promise<readonly StripeMeterSummary[]> {
    const json = await this.request("GET", "/v1/billing/meters?limit=100");
    return listData(json).map((m) => {
      const o = recordOf(m);
      return {
        id: stringOrNull(o["id"]) ?? "",
        eventName: stringOrNull(o["event_name"]) ?? "",
        status: stringOrNull(o["status"]),
      };
    });
  }

  async createMeter(input: {
    readonly displayName: string;
    readonly eventName: string;
  }): Promise<StripeMeterSummary> {
    const o = recordOf(
      await this.request(
        "POST",
        "/v1/billing/meters",
        {
          display_name: input.displayName,
          event_name: input.eventName,
          default_aggregation: { formula: "sum" },
          customer_mapping: { type: "by_id", event_payload_key: "stripe_customer_id" },
          value_settings: { event_payload_key: "value" },
        },
        `crossengin-meter-${input.eventName}`,
      ),
    );
    return {
      id: stringOrNull(o["id"]) ?? "",
      eventName: stringOrNull(o["event_name"]) ?? "",
      status: stringOrNull(o["status"]),
    };
  }

  async createSubscription(input: CreateSubscriptionInput): Promise<StripeSubscription> {
    const form: FormLike = {
      customer: input.customerId,
      "items[0][price]": input.priceId,
      ...(input.trialPeriodDays !== undefined ? { trial_period_days: input.trialPeriodDays } : {}),
    };
    const json = await this.request("POST", "/v1/subscriptions", form);
    return mapStripeSubscription(json);
  }

  /** Reads a subscription with its lines' prices expanded, so each line's lookup key and metadata are present. */
  async retrieveSubscriptionWithPrices(id: string): Promise<StripeSubscription> {
    const json = await this.request(
      "GET",
      `/v1/subscriptions/${encodeURIComponent(id)}?expand[]=items.data.price`,
    );
    return mapStripeSubscription(json);
  }

  async getSubscription(id: string): Promise<StripeSubscription> {
    const json = await this.request("GET", `/v1/subscriptions/${encodeURIComponent(id)}`);
    return mapStripeSubscription(json);
  }

  async cancelSubscription(
    id: string,
    opts: CancelSubscriptionOptions = {},
  ): Promise<StripeSubscription> {
    const path = `/v1/subscriptions/${encodeURIComponent(id)}`;
    const json =
      opts.atPeriodEnd === true
        ? await this.request("POST", path, { cancel_at_period_end: true })
        : await this.request("DELETE", path);
    return mapStripeSubscription(json);
  }

  /**
   * Creates a Billing Portal session for a customer and returns its hosted `url`. The tenant
   * is redirected there to update payment methods / cancel / switch plans, then bounced back
   * to `returnUrl`.
   */
  async createBillingPortalSession(
    input: CreateBillingPortalSessionInput,
  ): Promise<StripeBillingPortalSession> {
    const json = await this.request("POST", "/v1/billing_portal/sessions", {
      customer: input.customerId,
      return_url: input.returnUrl,
    });
    return mapBillingPortalSession(json);
  }

  /**
   * Reports metered usage to a Stripe subscription item (legacy usage-records
   * API). The `idempotencyKey` rides as Stripe's `Idempotency-Key` header, so a
   * retried report is de-duplicated by Stripe.
   */
  async createUsageRecord(input: CreateUsageRecordInput): Promise<StripeUsageRecord> {
    const form: FormLike = {
      quantity: input.quantity,
      action: input.action ?? "increment",
      ...(input.timestamp !== undefined ? { timestamp: input.timestamp } : {}),
    };
    const json = await this.request(
      "POST",
      `/v1/subscription_items/${encodeURIComponent(input.subscriptionItemId)}/usage_records`,
      form,
      input.idempotencyKey,
    );
    return mapStripeUsageRecord(json);
  }

  private async request(
    method: string,
    path: string,
    form?: FormLike,
    idempotencyKey?: string,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
    };
    if (idempotencyKey !== undefined) {
      headers["idempotency-key"] = idempotencyKey;
    }
    let body: string | undefined;
    if (form !== undefined) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = encodeForm(form);
    }
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, { method, headers, body });
    } catch (err) {
      throw stripeErrorFromNetworkError(err);
    }
    const text = await response.text();
    if (!response.ok) {
      throw stripeErrorFromHttpResponse({ status: response.status, body: text });
    }
    try {
      return JSON.parse(text) as unknown;
    } catch (err) {
      throw new StripeError({
        type: "api_error",
        message: `failed to parse Stripe response: ${err instanceof Error ? err.message : String(err)}`,
        httpStatus: response.status,
      });
    }
  }
}
