import type { PgConnection } from "@crossengin/kernel-pg";
import type { SubscriptionLine } from "@crossengin/operate-runtime";

import { withTenantContext } from "./tenant-context.js";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

/** A subscription snapshot to persist to `billing_subscriptions`. */
export interface SubscriptionUpsertRow {
  readonly tenantId: string;
  readonly planId: string | null;
  readonly status: string;
  /** ISO 8601 or null. */
  readonly currentPeriodEnd: string | null;
  readonly trialEnd: string | null;
  readonly maxRecordsPerEntity: number | null;
  readonly features: readonly string[] | null;
  /** The Stripe subscription id; when present the row upserts in place (else it appends). */
  readonly stripeSubscriptionId: string | null;
  /** The Stripe customer id — read back to open a Billing Portal session for the tenant. */
  readonly stripeCustomerId: string | null;
  /**
   * Every line of the subscription (ADR-0524). `null` is a row written by a path that has no lines
   * to state (a licence or a manual row); `[]` is a subscription Stripe described with none.
   */
  readonly lines: readonly SubscriptionLine[] | null;
  /** When access stopped being full, for a lapsed status; null for a healthy one (ADR-0524). */
  readonly lapsedAt: string | null;
  /** When Stripe described this snapshot; an older one never overwrites a newer one. Null for a non-Stripe row. */
  readonly stripeEventAt: string | null;
  /** The company brings its own AI key: no allowance and no AI charges (ADR-0526). */
  readonly aiByok: boolean;
}

export interface PostgresSubscriptionStoreOptions {
  /** Schema holding `billing_subscriptions` (default `meta`). */
  readonly schema?: string;
}

/**
 * Writes subscription snapshots to `meta.billing_subscriptions` under RLS (via
 * `withTenantContext`, so a row can only be written for the context tenant). When a row
 * carries a `stripeSubscriptionId`, `insert` **upserts in place** on
 * `(tenant_id, stripe_subscription_id)` — repeated events for the same Stripe subscription
 * update the one row rather than piling up snapshots. A row with a `null`
 * `stripeSubscriptionId` (offline license / manual) appends, since NULLs are distinct in the
 * unique index — preserving an audit trail for the non-Stripe path.
 * `PostgresEntitlementResolver` still reads the most-recently-updated row per tenant.
 */
export class PostgresSubscriptionStore {
  private readonly schema: string;

  constructor(
    private readonly conn: PgConnection,
    opts: PostgresSubscriptionStoreOptions = {},
  ) {
    this.schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(this.schema)) {
      throw new Error(`invalid schema identifier: ${JSON.stringify(this.schema)}`);
    }
  }

  /**
   * Writes the snapshot and answers whether it landed. An upsert over an existing Stripe
   * subscription is applied only when the incoming snapshot is at least as new as the stored one
   * (`stripe_event_at`), because Stripe does not deliver events in order: a `past_due` event retried
   * an hour late must not overwrite the `active` that followed it. A refused stale snapshot answers
   * `false` and changes nothing.
   *
   * `lapsed_at` keeps the **earliest** lapse while the subscription stays lapsed and clears when it
   * recovers, so the read-only grace is counted from when access first stopped (ADR-0524).
   */
  /**
   * `within` runs in the same transaction, after the row was written and only when it was (an older
   * snapshot that changed nothing calls nothing), so an event queued for the change commits or rolls
   * back with it (ADR-0574's `billing.subscription_changed`). A throw from it rolls the row back.
   */
  async insert(
    row: SubscriptionUpsertRow,
    within?: (tx: PgConnection) => Promise<void>,
  ): Promise<boolean> {
    return withTenantContext(this.conn, row.tenantId, async (tx) => {
      const result = await tx.query(
        `INSERT INTO ${this.schema}.billing_subscriptions
           (tenant_id, plan_id, status, current_period_end, trial_end, max_records_per_entity, features, stripe_subscription_id, stripe_customer_id, lines, lapsed_at, stripe_event_at, ai_byok, created_at, updated_at)
         VALUES ($1::uuid, $2, $3, $4::timestamptz, $5::timestamptz, $6, $7::jsonb, $8, $9, $10::jsonb, $11::timestamptz, $12::timestamptz, $13, now(), now())
         ON CONFLICT (tenant_id, stripe_subscription_id) DO UPDATE SET
           plan_id = EXCLUDED.plan_id,
           status = EXCLUDED.status,
           current_period_end = EXCLUDED.current_period_end,
           trial_end = EXCLUDED.trial_end,
           max_records_per_entity = EXCLUDED.max_records_per_entity,
           features = EXCLUDED.features,
           stripe_customer_id = EXCLUDED.stripe_customer_id,
           lines = EXCLUDED.lines,
           lapsed_at = CASE
             WHEN EXCLUDED.lapsed_at IS NULL THEN NULL
             WHEN billing_subscriptions.lapsed_at IS NULL THEN EXCLUDED.lapsed_at
             ELSE LEAST(billing_subscriptions.lapsed_at, EXCLUDED.lapsed_at)
           END,
           stripe_event_at = EXCLUDED.stripe_event_at,
           ai_byok = EXCLUDED.ai_byok,
           updated_at = now()
         WHERE billing_subscriptions.stripe_event_at IS NULL
            OR EXCLUDED.stripe_event_at IS NULL
            OR EXCLUDED.stripe_event_at >= billing_subscriptions.stripe_event_at`,
        [
          row.tenantId,
          row.planId,
          row.status,
          row.currentPeriodEnd,
          row.trialEnd,
          row.maxRecordsPerEntity,
          row.features === null ? null : JSON.stringify(row.features),
          row.stripeSubscriptionId,
          row.stripeCustomerId,
          row.lines === null ? null : JSON.stringify(row.lines),
          row.lapsedAt,
          row.stripeEventAt,
          row.aiByok,
        ],
      );
      const written = (result.rowCount ?? 0) > 0;
      if (written && within !== undefined) await within(tx);
      return written;
    });
  }

  /**
   * The tenant's most-recent non-null Stripe customer id, for opening a Billing Portal
   * session. Runs under `withTenantContext` (RLS), so it only ever reads the caller tenant's
   * rows. Returns `null` when the tenant has no Stripe-linked subscription.
   */
  async resolveCustomerId(tenantId: string): Promise<string | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const res = await tx.query<{ stripe_customer_id: unknown }>(
        `SELECT stripe_customer_id
           FROM ${this.schema}.billing_subscriptions
          WHERE tenant_id = $1::uuid AND stripe_customer_id IS NOT NULL
          ORDER BY updated_at DESC
          LIMIT 1`,
        [tenantId],
      );
      const raw = res.rows[0]?.stripe_customer_id;
      return typeof raw === "string" && raw.length > 0 ? raw : null;
    });
  }
}
