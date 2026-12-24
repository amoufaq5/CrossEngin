import type { PgConnection } from "@crossengin/kernel-pg";
import { isoInstant } from "@crossengin/kernel-pg";
import {
  SubscriptionLineSchema,
  type Entitlement,
  type EntitlementResolver,
  type EntitlementStatus,
  type SubscriptionLine,
} from "@crossengin/operate-runtime";

import { withTenantContext } from "./tenant-context.js";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

const ENTITLEMENT_STATUSES: readonly EntitlementStatus[] = [
  "trialing",
  "active",
  "past_due",
  "paused",
  "canceled",
  "unpaid",
  "incomplete",
];

interface SubscriptionRow {
  readonly plan_id: unknown;
  readonly status: unknown;
  readonly max_records_per_entity: unknown;
  readonly features: unknown;
  readonly lines: unknown;
  readonly lapsed_at: unknown;
  readonly trial_end: unknown;
  readonly current_period_end: unknown;
  readonly ai_byok: unknown;
  readonly stripe_subscription_id: unknown;
  readonly stripe_customer_id: unknown;
}

/** The newest snapshot with the Stripe identities beside the entitlement, for the module billing reader. */
export interface BillingSnapshot {
  readonly entitlement: Entitlement;
  readonly stripeSubscriptionId: string | null;
  readonly stripeCustomerId: string | null;
}

/**
 * Raised when a snapshot's recorded lines are not lines this binary can read. Thrown rather than read
 * as "no lines", because a module-priced subscription read as single-plan would admit a company that
 * bought only the CRM into the ERP (ADR-0524).
 */
export class SubscriptionLinesUnreadable extends Error {
  constructor(detail: string) {
    super(`billing_subscriptions.lines could not be read: ${detail}`);
    this.name = "SubscriptionLinesUnreadable";
  }
}

export interface PostgresEntitlementResolverOptions {
  /** Schema holding `billing_subscriptions` (default `meta`). */
  readonly schema?: string;
}

/**
 * `EntitlementResolver` backed by `meta.billing_subscriptions`. Reads the tenant's
 * most-recently-updated subscription row under RLS (via `withTenantContext`) and maps
 * it to an `Entitlement`. A tenant with no subscription row resolves to `null`, which
 * the subscription gate treats as "no entitlement" (blocks everything).
 */
export class PostgresEntitlementResolver implements EntitlementResolver {
  private readonly schema: string;

  constructor(
    private readonly conn: PgConnection,
    opts: PostgresEntitlementResolverOptions = {},
  ) {
    this.schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(this.schema)) {
      throw new Error(`invalid schema identifier: ${JSON.stringify(this.schema)}`);
    }
  }

  async resolve(tenantId: string): Promise<Entitlement | null> {
    return (await this.snapshot(tenantId))?.entitlement ?? null;
  }

  /** The tenant's newest snapshot with its Stripe identities, or null when it has none. */
  async snapshot(tenantId: string): Promise<BillingSnapshot | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<SubscriptionRow>(
        `SELECT plan_id, status, max_records_per_entity, features, lines, lapsed_at, trial_end,
                current_period_end, ai_byok, stripe_subscription_id, stripe_customer_id
           FROM ${this.schema}.billing_subscriptions
          WHERE tenant_id = $1::uuid
          ORDER BY updated_at DESC
          LIMIT 1`,
        [tenantId],
      );
      const row = res.rows[0];
      if (row === undefined) return null;
      return {
        entitlement: rowToEntitlement(row),
        stripeSubscriptionId:
          typeof row.stripe_subscription_id === "string" ? row.stripe_subscription_id : null,
        stripeCustomerId:
          typeof row.stripe_customer_id === "string" ? row.stripe_customer_id : null,
      };
    });
  }
}

function rowToEntitlement(row: SubscriptionRow): Entitlement {
  const status = coerceStatus(row.status);
  const entitlement: {
    status: EntitlementStatus;
    planId?: string;
    maxRecordsPerEntity?: number;
    features?: readonly string[];
  } = { status };

  if (typeof row.plan_id === "string" && row.plan_id.length > 0) {
    entitlement.planId = row.plan_id;
  }

  const cap = coerceInt(row.max_records_per_entity);
  if (cap !== undefined) {
    entitlement.maxRecordsPerEntity = cap;
  }

  const features = coerceFeatures(row.features);
  if (features !== undefined) {
    entitlement.features = features;
  }

  const lines = coerceLines(row.lines);
  const lapsedAt = isoInstant(row.lapsed_at);
  const trialEnd = isoInstant(row.trial_end);
  const currentPeriodEnd = isoInstant(row.current_period_end);
  return {
    ...entitlement,
    ...(lines !== undefined ? { lines } : {}),
    ...(lapsedAt !== null ? { lapsedAt } : {}),
    ...(trialEnd !== null ? { trialEnd } : {}),
    ...(currentPeriodEnd !== null ? { currentPeriodEnd } : {}),
    ...(row.ai_byok === true ? { aiByok: true } : {}),
  };
}

function coerceLines(value: unknown): readonly SubscriptionLine[] | undefined {
  if (value === null || value === undefined) return undefined;
  const raw = typeof value === "string" ? safeJsonParse(value) : value;
  const parsed = SubscriptionLineSchema.array().safeParse(raw);
  if (!parsed.success) {
    throw new SubscriptionLinesUnreadable(
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.code}`).join("; "),
    );
  }
  return parsed.data;
}

function coerceStatus(value: unknown): EntitlementStatus {
  return typeof value === "string" && (ENTITLEMENT_STATUSES as readonly string[]).includes(value)
    ? (value as EntitlementStatus)
    : "incomplete";
}

function coerceInt(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function coerceFeatures(value: unknown): readonly string[] | undefined {
  const raw = typeof value === "string" ? safeJsonParse(value) : value;
  if (!Array.isArray(raw)) return undefined;
  const strings = raw.filter((v): v is string => typeof v === "string");
  return strings.length > 0 ? strings : undefined;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
