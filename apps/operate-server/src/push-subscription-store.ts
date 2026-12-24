import {
  readRows,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

/**
 * Where a person's browsers wait for push notifications (ADR-0579): `meta.notification_push_subscriptions`,
 * one row per browser a person turned notifications on in, per tenant.
 *
 * A row is a `PushSubscription` as the browser hands it over — the push service endpoint, the
 * browser's P-256 public key and its 16-byte authentication secret — and none of it is sealed, on a
 * stated argument: every subscription here is made with this deployment's VAPID public key as its
 * `applicationServerKey`, so the push service accepts a message for it only under a JWT signed with
 * the matching private key, which is an environment secret and never in the database. A reader of
 * this table can therefore not push to anybody; what the rows disclose is that a person has turned
 * notifications on in some browser, which the row's existence says however it is stored.
 *
 * Every statement runs under the row's own tenant context (`withTenantContext`), because the table's
 * only policy is tenant isolation and an unscoped read matches nothing with no error (ADR-0389).
 */

export interface PushSubscriptionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly endpoint: string;
  readonly p256dh: string;
  readonly authSecret: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PushSubscriptionInput {
  readonly endpoint: string;
  readonly p256dh: string;
  readonly authSecret: string;
}

export const PUSH_SUBSCRIBE_OUTCOMES = [
  /** A browser not seen before in this tenant. */
  "subscribed",
  /** The same browser again — its keys refreshed, and its owner set to the caller. */
  "refreshed",
] as const;
export type PushSubscribeOutcome = (typeof PUSH_SUBSCRIBE_OUTCOMES)[number];

export interface PushSubscribeResult {
  readonly outcome: PushSubscribeOutcome;
  /** How many of the caller's oldest subscriptions were removed to stay within the limit. */
  readonly evicted: number;
}

/**
 * The most browsers one person keeps subscribed in one tenant. A new subscription past it removes the
 * person's least recently refreshed one: a browser that has not renewed its subscription in the
 * longest time is the likeliest to be a laptop that was wiped or a phone that was replaced, and the
 * drain sends to every row, so an unbounded list is an unbounded fan-out per notice.
 */
export const MAX_PUSH_SUBSCRIPTIONS_PER_PERSON = 10;

/** What the drain's sender reads and writes. `PostgresPushSubscriptionStore` satisfies it. */
export interface PushSubscriptionSource {
  listFor(tenantId: string, userId: string): Promise<readonly PushSubscriptionRecord[]>;
  /** Removes one row the push service said is gone; `true` when a row was removed. */
  removeGone(tenantId: string, id: string, endpoint: string): Promise<boolean>;
}

/** What the person's own routes read and write. */
export interface OwnPushSubscriptionStore {
  countFor(tenantId: string, userId: string): Promise<number>;
  subscribe(
    tenantId: string,
    userId: string,
    input: PushSubscriptionInput,
  ): Promise<PushSubscribeResult>;
  /** Removes the caller's own row for an endpoint; `true` when one was removed. */
  unsubscribe(tenantId: string, userId: string, endpoint: string): Promise<boolean>;
}

export interface PushSubscriptionStoreOptions {
  readonly schema?: string;
  /** Required: a row this read cannot represent is reported, never silently dropped (ADR-0373). */
  readonly onUnreadable: UnreadableRowReporter;
  readonly maxPerPerson?: number;
}

interface PushSubscriptionRow {
  readonly id: unknown;
  readonly tenant_id: unknown;
  readonly user_id: unknown;
  readonly endpoint: unknown;
  readonly p256dh: unknown;
  readonly auth_secret: unknown;
  readonly created_at: unknown;
  readonly updated_at: unknown;
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const COLUMNS = "id, tenant_id, user_id, endpoint, p256dh, auth_secret, created_at, updated_at";

function text(row: PushSubscriptionRow, column: keyof PushSubscriptionRow): string {
  const value = row[column];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${column} is not a non-empty string`);
  }
  return value;
}

function instant(row: PushSubscriptionRow, column: "created_at" | "updated_at"): string {
  const value = row[column];
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  if (date === null || Number.isNaN(date.getTime())) throw new Error(`${column} is not an instant`);
  return date.toISOString();
}

function rowToSubscription(row: PushSubscriptionRow): PushSubscriptionRecord {
  return {
    id: text(row, "id"),
    tenantId: text(row, "tenant_id"),
    userId: text(row, "user_id"),
    endpoint: text(row, "endpoint"),
    p256dh: text(row, "p256dh"),
    authSecret: text(row, "auth_secret"),
    createdAt: instant(row, "created_at"),
    updatedAt: instant(row, "updated_at"),
  };
}

export class PostgresPushSubscriptionStore
  implements OwnPushSubscriptionStore, PushSubscriptionSource
{
  private readonly table: string;
  private readonly onUnreadable: UnreadableRowReporter;
  private readonly maxPerPerson: number;

  constructor(
    private readonly conn: PgConnection,
    options: PushSubscriptionStoreOptions,
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.table = `"${schema}"."notification_push_subscriptions"`;
    this.onUnreadable = options.onUnreadable;
    this.maxPerPerson = options.maxPerPerson ?? MAX_PUSH_SUBSCRIPTIONS_PER_PERSON;
  }

  async listFor(tenantId: string, userId: string): Promise<readonly PushSubscriptionRecord[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<PushSubscriptionRow>(
        `SELECT ${COLUMNS} FROM ${this.table} WHERE tenant_id = $1::uuid AND user_id = $2::uuid ORDER BY updated_at DESC, id DESC`,
        [tenantId, userId],
      );
      return readRows(
        r.rows,
        rowToSubscription,
        (row) => textIdentity(row, "id"),
        this.onUnreadable,
      );
    });
  }

  async countFor(tenantId: string, userId: string): Promise<number> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<{ readonly n: unknown }>(
        `SELECT count(*) AS n FROM ${this.table} WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
        [tenantId, userId],
      );
      return Number(r.rows[0]?.n ?? 0);
    });
  }

  /**
   * Records one browser for the caller. One statement decides new-versus-refreshed (`xmax = 0` is
   * Postgres's own answer for "this row was inserted by this statement"), and the endpoint is unique
   * per tenant, so a browser shared by two people in turn follows whoever turned notifications on in
   * it last — the earlier person stops receiving notices on a device they no longer use, which is the
   * direction that discloses nothing. The eviction runs in the same transaction, so the limit holds
   * against two tabs subscribing at once.
   */
  async subscribe(
    tenantId: string,
    userId: string,
    input: PushSubscriptionInput,
  ): Promise<PushSubscribeResult> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const upserted = await tx.query<{ readonly inserted: unknown }>(
        `INSERT INTO ${this.table} (tenant_id, user_id, endpoint, p256dh, auth_secret)` +
          " VALUES ($1::uuid, $2::uuid, $3, $4, $5)" +
          " ON CONFLICT (tenant_id, endpoint) DO UPDATE SET user_id = EXCLUDED.user_id," +
          " p256dh = EXCLUDED.p256dh, auth_secret = EXCLUDED.auth_secret, updated_at = now()" +
          " RETURNING (xmax = 0) AS inserted",
        [tenantId, userId, input.endpoint, input.p256dh, input.authSecret],
      );
      const evicted = await tx.query(
        `DELETE FROM ${this.table} WHERE tenant_id = $1::uuid AND user_id = $2::uuid AND id NOT IN (` +
          `SELECT id FROM ${this.table} WHERE tenant_id = $1::uuid AND user_id = $2::uuid` +
          " ORDER BY updated_at DESC, id DESC LIMIT $3)",
        [tenantId, userId, this.maxPerPerson],
      );
      return {
        outcome: upserted.rows[0]?.inserted === true ? "subscribed" : "refreshed",
        evicted: evicted.rowCount ?? 0,
      };
    });
  }

  async unsubscribe(tenantId: string, userId: string, endpoint: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query(
        `DELETE FROM ${this.table} WHERE tenant_id = $1::uuid AND user_id = $2::uuid AND endpoint = $3`,
        [tenantId, userId, endpoint],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }

  /**
   * The endpoint is in the predicate beside the id so that a row whose browser was re-subscribed
   * between the send and this delete — same id is impossible, but the guard costs nothing — is never
   * removed on the strength of an answer about a different endpoint.
   */
  async removeGone(tenantId: string, id: string, endpoint: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query(
        `DELETE FROM ${this.table} WHERE tenant_id = $1::uuid AND id = $2::uuid AND endpoint = $3`,
        [tenantId, id, endpoint],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }
}
