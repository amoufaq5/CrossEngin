import {
  mapStripeSubscription,
  verifyStripeWebhook,
  type StripeSubscription,
  type StripeWebhookReason,
} from "@crossengin/billing-stripe";
import type { PgConnection } from "@crossengin/kernel-pg";
import {
  industryPackNamedBy,
  type ModuleCatalog,
  type PlanLimitsLookup,
  type SubscriptionLine,
} from "@crossengin/operate-runtime";

import type { PostgresSubscriptionStore, SubscriptionUpsertRow } from "./subscription-store.js";

/** Deployment-supplied plan catalog: maps a plan/price id to its entitlement limits. */
export type { PlanLimitsLookup } from "@crossengin/operate-runtime";

/** The subscription metadata key that marks a company as bringing its own AI key (ADR-0526). */
export const AI_BILLING_METADATA_KEY = "crossengin_ai";
export const AI_BYOK_METADATA_VALUE = "byok";

export interface StripeSubscriptionEventOptions {
  readonly planLimits?: PlanLimitsLookup;
  /** Metadata key on the Stripe subscription carrying the CrossEngin tenant id. */
  readonly tenantMetadataKey?: string;
  /**
   * The module catalog a line's price is read against (ADR-0524). Absent, every line is recorded
   * with `kind: "unknown"`, which is what a single-plan deployment's lines are.
   */
  readonly moduleCatalog?: ModuleCatalog;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object";
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function isoFromUnix(seconds: number | null): string | null {
  return seconds === null ? null : new Date(seconds * 1000).toISOString();
}

/**
 * When access stopped being full, for a status that admits the read-only grace (ADR-0524), or null
 * for one that does not. A cancellation carries its own instant (`ended_at`, else `canceled_at`);
 * `past_due` and `unpaid` carry none, so the instant the event was created stands for it. The store
 * keeps the **earliest** across events, so a company that went past due and was then canceled is
 * counted from the first.
 */
export function lapseInstant(sub: StripeSubscription, observedAt: Date): string | null {
  if (sub.status === "canceled") {
    return isoFromUnix(sub.endedAt ?? sub.canceledAt) ?? observedAt.toISOString();
  }
  if (sub.status === "past_due" || sub.status === "unpaid") return observedAt.toISOString();
  return null;
}

/** Each line of the subscription as the catalog reads it, in Stripe's order. */
export function subscriptionLinesOf(
  sub: StripeSubscription,
  catalog: ModuleCatalog | undefined,
): SubscriptionLine[] {
  return sub.items.map((item): SubscriptionLine => {
    const resolved =
      catalog === undefined
        ? ({ kind: "unknown" } as const)
        : catalog.resolvePrice({
            priceId: item.priceId,
            lookupKey: item.lookupKey,
            recurringInterval: item.recurringInterval,
            metadata: item.priceMetadata,
          });
    const quantity =
      item.quantity !== null && Number.isInteger(item.quantity) && item.quantity >= 0
        ? item.quantity
        : null;
    const base = {
      itemId: item.id,
      priceId: item.priceId,
      lookupKey: item.lookupKey,
      quantity,
      currentPeriodEnd: isoFromUnix(item.currentPeriodEnd),
    };
    if (resolved.kind === "module") {
      return {
        ...base,
        kind: "module",
        module: resolved.module,
        band: resolved.band,
        interval: resolved.interval,
        maxUsers: resolved.maxUsers,
        // The industry-pack line names its pack on the line itself (ADR-0527).
        ...(resolved.module === "erp_industry_pack"
          ? { pack: industryPackNamedBy(item.metadata) }
          : {}),
      };
    }
    return {
      ...base,
      kind: resolved.kind,
      module: null,
      band: null,
      interval: resolved.kind === "ai_overage" ? resolved.interval : null,
      maxUsers: null,
    };
  });
}

/**
 * The subscription metadata keys that name the company, in the order they are read (ADR-0527):
 * `tenant_id`, which the ERP's trial writes, then `erp_tenant_id`, then the Pharma CRM's
 * `crm_tenant_id` — every CRM tenant id is the ERP tenant id, and a subscription made by hand in the
 * dashboard may carry only one of them.
 */
export const SUBSCRIPTION_TENANT_METADATA_KEYS = [
  "tenant_id",
  "erp_tenant_id",
  "crm_tenant_id",
] as const;

export type SubscriptionTenantAttribution =
  | { readonly kind: "tenant"; readonly tenantId: string }
  | { readonly kind: "none" }
  /** Two keys name different companies: refused rather than guessed at. */
  | { readonly kind: "disagrees"; readonly values: readonly string[] };

/** Which company a subscription's metadata names. Pure. */
export function subscriptionTenantAttribution(
  metadata: Readonly<Record<string, unknown>>,
  tenantMetadataKey?: string,
): SubscriptionTenantAttribution {
  // A deployment that names its own key reads that key alone, as before.
  if (tenantMetadataKey !== undefined) {
    const v = asString(metadata[tenantMetadataKey]);
    return v === null ? { kind: "none" } : { kind: "tenant", tenantId: v };
  }
  const values = [
    ...new Set(
      SUBSCRIPTION_TENANT_METADATA_KEYS.map((k) => asString(metadata[k])).filter(
        (v): v is string => v !== null,
      ),
    ),
  ];
  if (values.length === 0) return { kind: "none" };
  if (values.length > 1) return { kind: "disagrees", values };
  return { kind: "tenant", tenantId: values[0] as string };
}

/**
 * Pure: a mapped Stripe subscription to the snapshot row, or `null` when it carries no tenant id
 * (in `metadata.<tenantMetadataKey>`, default `tenant_id`). `observedAt` is when Stripe described
 * the subscription — an event's `created`, or the moment a read was answered — and it is what the
 * store orders snapshots by, so an older event arriving late does not overwrite a newer one.
 */
export function subscriptionRowFromSubscription(
  sub: StripeSubscription,
  observedAt: Date,
  opts: StripeSubscriptionEventOptions = {},
): SubscriptionUpsertRow | null {
  const metadata = sub.metadata;
  const attribution = subscriptionTenantAttribution(metadata, opts.tenantMetadataKey);
  if (attribution.kind !== "tenant") return null;
  const tenantId = attribution.tenantId;

  const planId = sub.priceId ?? asString(metadata["plan_id"]);
  const limits =
    planId !== null && opts.planLimits !== undefined ? opts.planLimits(planId) : undefined;
  const lines = subscriptionLinesOf(sub, opts.moduleCatalog);

  const metaCap = coerceInt(metadata["max_records_per_entity"]);
  const maxRecordsPerEntity = limits?.maxRecordsPerEntity ?? metaCap ?? null;

  const metaFeatures = coerceFeatures(metadata["features"]);
  const planFeatures = limits?.features ?? metaFeatures ?? null;
  // A module line grants its module's features, merged with whatever the plan or metadata grants.
  const moduleFeatures = lines.flatMap((l) =>
    l.module === null ? [] : (opts.moduleCatalog?.module(l.module)?.features ?? []),
  );
  const features =
    moduleFeatures.length === 0
      ? planFeatures
      : [...new Set([...(planFeatures ?? []), ...moduleFeatures])];

  return {
    tenantId,
    planId,
    status: sub.status,
    currentPeriodEnd: isoFromUnix(sub.currentPeriodEnd),
    trialEnd: isoFromUnix(sub.trialEnd),
    maxRecordsPerEntity,
    features,
    stripeSubscriptionId: sub.id,
    stripeCustomerId: sub.customerId.length > 0 ? sub.customerId : null,
    lines,
    lapsedAt: lapseInstant(sub, observedAt),
    stripeEventAt: observedAt.toISOString(),
    aiByok: metadata[AI_BILLING_METADATA_KEY] === AI_BYOK_METADATA_VALUE,
  };
}

/**
 * Pure: maps a parsed Stripe event to a subscription snapshot row, or `null` when the event
 * isn't a `customer.subscription.*` event, isn't a valid subscription, or carries no tenant
 * id. Plan limits (record cap + features) come from the deployment's `planLimits` catalog,
 * falling back to the subscription metadata (`max_records_per_entity`, comma-separated
 * `features`). Every line of the subscription is recorded (ADR-0524).
 */
export function subscriptionRowFromStripeEvent(
  event: unknown,
  opts: StripeSubscriptionEventOptions = {},
  now: Date = new Date(),
): SubscriptionUpsertRow | null {
  if (!isRecord(event)) return null;
  const type = asString(event["type"]);
  if (type === null || !type.startsWith("customer.subscription.")) return null;
  const data = event["data"];
  if (!isRecord(data)) return null;
  const raw = data["object"];
  if (!isRecord(raw)) return null;

  let mapped: StripeSubscription;
  try {
    mapped = mapStripeSubscription(raw);
  } catch {
    return null;
  }
  const created = event["created"];
  const observedAt =
    typeof created === "number" && Number.isFinite(created) && created > 0
      ? new Date(created * 1000)
      : now;
  return subscriptionRowFromSubscription(mapped, observedAt, opts);
}

/** A subscription event's `data.object.metadata`, or null for any other shape. */
function subscriptionMetadataOf(event: unknown): Record<string, unknown> | null {
  if (!isRecord(event)) return null;
  const type = asString(event["type"]);
  if (type === null || !type.startsWith("customer.subscription.")) return null;
  const data = event["data"];
  const obj = isRecord(data) ? data["object"] : null;
  const meta = isRecord(obj) ? obj["metadata"] : null;
  return isRecord(meta) ? meta : null;
}

function coerceInt(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

function coerceFeatures(v: unknown): readonly string[] | undefined {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v === "string" && v.trim() !== "") {
    return v
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }
  return undefined;
}

export interface IngestStripeWebhookInput {
  readonly payload: string;
  readonly signatureHeader: string;
  readonly secret: string;
  readonly store: Pick<PostgresSubscriptionStore, "insert">;
  readonly planLimits?: PlanLimitsLookup;
  readonly tenantMetadataKey?: string;
  readonly moduleCatalog?: ModuleCatalog;
  readonly now?: Date;
  readonly toleranceSeconds?: number;
  /**
   * Runs in the transaction that wrote the subscription row, and only when it did, with the row and
   * the Stripe event's id — so an outbound `billing.subscription_changed` is queued exactly when the
   * stored subscription changed (ADR-0574). A throw rolls the row back and the webhook answers an
   * error, so Stripe retries.
   */
  readonly onSubscriptionWritten?: (
    tx: PgConnection,
    row: SubscriptionUpsertRow,
    eventId: string | null,
  ) => Promise<void>;
  /**
   * Called with a verified event that is not a subscription event (an `invoice.*`, say), before the
   * answer is given. A throw is an error answer, so Stripe retries the event (ADR-0574).
   */
  readonly onOtherEvent?: (event: Readonly<Record<string, unknown>>) => Promise<void>;
}

export type IngestStripeWebhookResult =
  | { readonly ok: false; readonly reason: StripeWebhookReason }
  | {
      readonly ok: true;
      readonly applied: false;
      /** Set when the subscription's metadata names two different companies (ADR-0527). */
      readonly attributionDisagrees?: readonly string[];
    }
  | {
      readonly ok: true;
      readonly applied: true;
      readonly tenantId: string;
      readonly status: string;
      /** False when the store already held a newer snapshot of this subscription, so nothing changed. */
      readonly written: boolean;
      readonly lines: readonly SubscriptionLine[];
    };

/**
 * The Stripe webhook → `billing_subscriptions` connector: verifies the signature, and when
 * the event is an attributable subscription event, persists a snapshot the
 * `PostgresEntitlementResolver` will read (closing the Stripe → row → gate loop). A verified
 * event that isn't a subscription event, or one with no tenant attribution, is `applied:false`.
 */
export async function ingestStripeWebhook(
  input: IngestStripeWebhookInput,
): Promise<IngestStripeWebhookResult> {
  const verified = verifyStripeWebhook(input.payload, input.signatureHeader, input.secret, {
    ...(input.now !== undefined ? { now: input.now } : {}),
    ...(input.toleranceSeconds !== undefined ? { toleranceSeconds: input.toleranceSeconds } : {}),
  });
  if (!verified.valid) return { ok: false, reason: verified.reason ?? "signature_mismatch" };

  const row = subscriptionRowFromStripeEvent(
    verified.event,
    {
      ...(input.planLimits !== undefined ? { planLimits: input.planLimits } : {}),
      ...(input.tenantMetadataKey !== undefined
        ? { tenantMetadataKey: input.tenantMetadataKey }
        : {}),
      ...(input.moduleCatalog !== undefined ? { moduleCatalog: input.moduleCatalog } : {}),
    },
    input.now ?? new Date(),
  );
  if (row === null) {
    if (input.onOtherEvent !== undefined && isRecord(verified.event)) {
      const type = asString(verified.event["type"]);
      if (type === null || !type.startsWith("customer.subscription."))
        await input.onOtherEvent(verified.event);
    }
    const meta = subscriptionMetadataOf(verified.event);
    const attribution =
      meta === null ? null : subscriptionTenantAttribution(meta, input.tenantMetadataKey);
    return attribution?.kind === "disagrees"
      ? { ok: true, applied: false, attributionDisagrees: attribution.values }
      : { ok: true, applied: false };
  }

  const onWritten = input.onSubscriptionWritten;
  const eventId = isRecord(verified.event) ? asString(verified.event["id"]) : null;
  const written =
    onWritten === undefined
      ? await input.store.insert(row)
      : await input.store.insert(row, (tx) => onWritten(tx, row, eventId));
  return {
    ok: true,
    applied: true,
    tenantId: row.tenantId,
    status: row.status,
    written,
    lines: row.lines ?? [],
  };
}
