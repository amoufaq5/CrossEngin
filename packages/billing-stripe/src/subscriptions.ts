import type { SubscriptionStatus } from "@crossengin/billing";

export const STRIPE_SUBSCRIPTION_STATUSES = [
  "active",
  "trialing",
  "past_due",
  "canceled",
  "unpaid",
  "paused",
  "incomplete",
  "incomplete_expired",
] as const;
export type StripeSubscriptionStatus = (typeof STRIPE_SUBSCRIPTION_STATUSES)[number];

export const STRIPE_TO_SUBSCRIPTION_STATUS: Readonly<
  Record<StripeSubscriptionStatus, SubscriptionStatus>
> = Object.freeze({
  active: "active",
  trialing: "trialing",
  past_due: "past_due",
  canceled: "canceled",
  unpaid: "unpaid",
  paused: "paused",
  incomplete: "incomplete",
  incomplete_expired: "incomplete",
});

export function mapStripeSubscriptionStatus(raw: string): SubscriptionStatus {
  if ((STRIPE_SUBSCRIPTION_STATUSES as readonly string[]).includes(raw)) {
    return STRIPE_TO_SUBSCRIPTION_STATUS[raw as StripeSubscriptionStatus];
  }
  throw new Error(`Unknown Stripe subscription status: ${raw}`);
}

export interface StripeSubscription {
  readonly id: string;
  readonly customerId: string;
  readonly status: SubscriptionStatus;
  readonly rawStatus: string;
  readonly priceId: string | null;
  readonly currentPeriodStart: number | null;
  readonly currentPeriodEnd: number | null;
  readonly trialEnd: number | null;
  readonly cancelAtPeriodEnd: boolean;
  readonly canceledAt: number | null;
  /** When the subscription ended (Unix seconds), for a canceled one; null otherwise. */
  readonly endedAt: number | null;
  /** Every line, in Stripe's order (ADR-0524). `priceId` above is the first line's, kept for single-plan readers. */
  readonly items: readonly StripeSubscriptionItem[];
  readonly metadata: Readonly<Record<string, string>>;
}

/** One line (subscription item) of a Stripe subscription, as far as billing needs it. */
export interface StripeSubscriptionItem {
  readonly id: string;
  readonly priceId: string | null;
  readonly lookupKey: string | null;
  /** `price.recurring.interval` (`month`, `year`, …), or null for a price that is not recurring. */
  readonly recurringInterval: string | null;
  /** The price's own metadata: how a quoted price names its module and cap. */
  readonly priceMetadata: Readonly<Record<string, string>>;
  /**
   * The line's own metadata (the subscription item's, not its price's): how an industry-pack line
   * names the pack it sells (ADR-0527). It survives a change of the line's price, so a band move
   * keeps it.
   */
  readonly metadata: Readonly<Record<string, string>>;
  readonly quantity: number | null;
  /** Unix seconds; newer API versions put the period on the item rather than the subscription. */
  readonly currentPeriodEnd: number | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A metadata object's string values; anything else Stripe never sends there is dropped. */
export function stringMetadata(value: unknown): Readonly<Record<string, string>> {
  const rec = asRecord(value);
  if (rec === null) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) if (typeof v === "string") out[k] = v;
  return out;
}

/**
 * Maps every line of a subscription. A line with no id is dropped rather than invented: a
 * subscription item always has one, so its absence is a payload this binary does not understand.
 */
export function mapStripeSubscriptionItems(
  json: Record<string, unknown>,
): readonly StripeSubscriptionItem[] {
  const items = asRecord(json["items"]);
  const data = items?.["data"];
  if (!Array.isArray(data)) return [];
  const out: StripeSubscriptionItem[] = [];
  for (const raw of data) {
    const item = asRecord(raw);
    if (item === null) continue;
    const id = asString(item["id"]);
    if (id === null || id.length === 0) continue;
    const price = asRecord(item["price"]) ?? asRecord(item["plan"]);
    const recurring = asRecord(price?.["recurring"]);
    out.push({
      id,
      priceId: asString(price?.["id"]),
      lookupKey: asString(price?.["lookup_key"]),
      recurringInterval: asString(recurring?.["interval"]) ?? asString(price?.["interval"]),
      priceMetadata: stringMetadata(price?.["metadata"]),
      metadata: stringMetadata(item["metadata"]),
      quantity: asNumber(item["quantity"]),
      currentPeriodEnd:
        asNumber(item["current_period_end"]) ?? asNumber(json["current_period_end"]),
    });
  }
  return out;
}

function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractPriceId(json: Record<string, unknown>): string | null {
  const items = json["items"];
  if (items !== null && typeof items === "object") {
    const data = (items as Record<string, unknown>)["data"];
    if (Array.isArray(data) && data.length > 0) {
      const first = data[0] as Record<string, unknown> | undefined;
      const price = first?.["price"];
      if (price !== null && typeof price === "object") {
        const priceId = asString((price as Record<string, unknown>)["id"]);
        if (priceId !== null) return priceId;
      }
    }
  }
  return null;
}

function extractPeriod(
  json: Record<string, unknown>,
  key: "current_period_start" | "current_period_end",
): number | null {
  const top = asNumber(json[key]);
  if (top !== null) return top;
  // Newer Stripe API versions expose the period on the first item.
  const items = json["items"];
  if (items !== null && typeof items === "object") {
    const data = (items as Record<string, unknown>)["data"];
    if (Array.isArray(data) && data.length > 0) {
      const first = data[0] as Record<string, unknown> | undefined;
      if (first !== undefined) {
        return asNumber(first[key]);
      }
    }
  }
  return null;
}

export function mapStripeSubscription(json: unknown): StripeSubscription {
  if (json === null || typeof json !== "object") {
    throw new Error("Stripe subscription response was not an object");
  }
  const obj = json as Record<string, unknown>;
  const id = asString(obj["id"]);
  if (id === null) {
    throw new Error("Stripe subscription response missing id");
  }
  const rawStatus = asString(obj["status"]);
  if (rawStatus === null) {
    throw new Error("Stripe subscription response missing status");
  }
  const customerId = asString(obj["customer"]) ?? "";
  return {
    id,
    customerId,
    status: mapStripeSubscriptionStatus(rawStatus),
    rawStatus,
    priceId: extractPriceId(obj),
    currentPeriodStart: extractPeriod(obj, "current_period_start"),
    currentPeriodEnd: extractPeriod(obj, "current_period_end"),
    trialEnd: asNumber(obj["trial_end"]),
    cancelAtPeriodEnd: obj["cancel_at_period_end"] === true,
    canceledAt: asNumber(obj["canceled_at"]),
    endedAt: asNumber(obj["ended_at"]),
    items: mapStripeSubscriptionItems(obj),
    metadata: stringMetadata(obj["metadata"]),
  };
}
