import {
  readRows,
  requireIsoInstant,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";

import { withTenantContext } from "./tenant-context.js";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where a company's trial start has got to (ADR-0525). */
export const TRIAL_START_STATUSES = ["pending", "customer_created", "started"] as const;
export type TrialStartStatus = (typeof TRIAL_START_STATUSES)[number];

export interface TrialStartRecord {
  readonly erpTenantId: string;
  readonly contactUserId: string;
  readonly status: TrialStartStatus;
  readonly stripeCustomerId: string | null;
  readonly stripeSubscriptionId: string | null;
  readonly attempts: number;
  readonly lastError: string | null;
  readonly nextAttemptAt: string;
}

interface TrialStartRow {
  readonly erp_tenant_id: unknown;
  readonly contact_user_id: unknown;
  readonly status: unknown;
  readonly stripe_customer_id: unknown;
  readonly stripe_subscription_id: unknown;
  readonly attempts: unknown;
  readonly last_error: unknown;
  readonly next_attempt_at: unknown;
}

const COLUMNS =
  "erp_tenant_id, contact_user_id, status, stripe_customer_id, stripe_subscription_id, attempts, last_error, next_attempt_at";

function textOrNull(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

/** Throws on a row it cannot represent, so `readRows` reports it rather than retrying a malformed step. */
export function trialStartFromRow(row: TrialStartRow): TrialStartRecord {
  const erpTenantId = textOrNull(row.erp_tenant_id);
  const contactUserId = textOrNull(row.contact_user_id);
  if (erpTenantId === null || contactUserId === null)
    throw new Error("a trial start carries no tenant or contact");
  const status = row.status;
  if (status !== "pending" && status !== "customer_created" && status !== "started") {
    throw new Error("a trial start carries a status outside pending, customer_created and started");
  }
  const attempts = typeof row.attempts === "number" ? row.attempts : Number(row.attempts);
  if (!Number.isInteger(attempts) || attempts < 0)
    throw new Error("a trial start carries no readable attempt count");
  return {
    erpTenantId,
    contactUserId,
    status,
    stripeCustomerId: textOrNull(row.stripe_customer_id),
    stripeSubscriptionId: textOrNull(row.stripe_subscription_id),
    attempts,
    lastError: textOrNull(row.last_error),
    nextAttemptAt: requireIsoInstant(row.next_attempt_at, "billing_trial_starts.next_attempt_at"),
  };
}

/** Bounded to the column's CHECK, so a long provider message cannot refuse the write that records it. */
function boundedError(message: string): string {
  const flat = message.replace(/\s+/g, " ").trim();
  if (flat.length === 0) return "unstated";
  return flat.length <= 500 ? flat : `${flat.slice(0, 497)}...`;
}

export interface PostgresBillingTrialStoreOptions {
  readonly schema?: string;
}

/**
 * The record of each company's trial start (ADR-0525): written when a sign-up is approved, advanced
 * as each Stripe step succeeds, and read by the retry. `meta.billing_trial_starts` is platform-wide,
 * so every statement here runs without a tenant context, and the retry can see every company's step.
 */
export class PostgresBillingTrialStore {
  private readonly table: string;

  constructor(
    private readonly conn: PgConnection,
    opts: PostgresBillingTrialStoreOptions = {},
  ) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.table = `${schema}.billing_trial_starts`;
  }

  /** Records a trial to start; answers false when the company already has one recorded. */
  async enqueue(input: {
    readonly erpTenantId: string;
    readonly contactUserId: string;
  }): Promise<boolean> {
    if (!UUID_RE.test(input.erpTenantId) || !UUID_RE.test(input.contactUserId)) {
      throw new Error("enqueue: the tenant and the contact must be uuids");
    }
    const result = await this.conn.query(
      `INSERT INTO ${this.table} (erp_tenant_id, contact_user_id) VALUES ($1::uuid, $2::uuid)` +
        " ON CONFLICT (erp_tenant_id) DO NOTHING",
      [input.erpTenantId, input.contactUserId],
    );
    return (result.rowCount ?? 0) > 0;
  }

  async get(erpTenantId: string): Promise<TrialStartRecord | null> {
    const result = await this.conn.query<TrialStartRow>(
      `SELECT ${COLUMNS} FROM ${this.table} WHERE erp_tenant_id = $1::uuid`,
      [erpTenantId],
    );
    const row = result.rows[0];
    return row === undefined ? null : trialStartFromRow(row);
  }

  /** The steps not yet started whose next attempt is due, oldest first. */
  async due(
    now: Date,
    limit: number,
    onUnreadable: UnreadableRowReporter,
  ): Promise<readonly TrialStartRecord[]> {
    const result = await this.conn.query<TrialStartRow>(
      `SELECT ${COLUMNS} FROM ${this.table}` +
        " WHERE status <> 'started' AND next_attempt_at <= $1::timestamptz" +
        " ORDER BY next_attempt_at, erp_tenant_id LIMIT $2",
      [now.toISOString(), limit],
    );
    return readRows(
      result.rows,
      trialStartFromRow,
      (row) => textIdentity(row, "erp_tenant_id"),
      onUnreadable,
    );
  }

  /** How many companies' trials have not started yet: the figure the boot line and each pass say. */
  async unstartedCount(): Promise<number> {
    const result = await this.conn.query<{ n: unknown }>(
      `SELECT count(*) AS n FROM ${this.table} WHERE status <> 'started'`,
      [],
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  async markCustomerCreated(erpTenantId: string, stripeCustomerId: string): Promise<void> {
    await this.conn.query(
      `UPDATE ${this.table} SET status = 'customer_created', stripe_customer_id = $2, updated_at = now()` +
        " WHERE erp_tenant_id = $1::uuid AND status = 'pending'",
      [erpTenantId, stripeCustomerId],
    );
  }

  async markStarted(
    erpTenantId: string,
    stripeCustomerId: string,
    stripeSubscriptionId: string,
  ): Promise<void> {
    await this.conn.query(
      `UPDATE ${this.table} SET status = 'started', stripe_customer_id = $2, stripe_subscription_id = $3,` +
        " last_error = NULL, updated_at = now() WHERE erp_tenant_id = $1::uuid",
      [erpTenantId, stripeCustomerId, stripeSubscriptionId],
    );
  }

  /** Records a failed attempt and when to try next. */
  async markFailed(erpTenantId: string, error: string, nextAttemptAt: Date): Promise<void> {
    await this.conn.query(
      `UPDATE ${this.table} SET attempts = attempts + 1, last_error = $2, next_attempt_at = $3::timestamptz,` +
        " updated_at = now() WHERE erp_tenant_id = $1::uuid AND status <> 'started'",
      [erpTenantId, boundedError(error), nextAttemptAt.toISOString()],
    );
  }
}

/**
 * How many active memberships a company has: the ERP's user count for its bands (ADR-0525). Invited,
 * suspended and revoked memberships do not count, and agents are not memberships at all, so neither
 * an ERP agent nor the CRM's connection to the ERP (itself an agent) is ever counted.
 */
export class PostgresActiveMembershipCounter {
  private readonly membershipTable: string;

  constructor(
    private readonly conn: PgConnection,
    opts: PostgresBillingTrialStoreOptions = {},
  ) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.membershipTable = `${schema}.user_tenant_membership`;
  }

  /** Under the company's own context, so it reads correctly on the confined serving role. */
  async activeMemberships(tenantId: string): Promise<number> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<{ n: unknown }>(
        `SELECT count(*) AS n FROM ${this.membershipTable} WHERE tenant_id = $1::uuid AND status = 'active'`,
        [tenantId],
      );
      return Number(result.rows[0]?.n ?? 0);
    });
  }
}
