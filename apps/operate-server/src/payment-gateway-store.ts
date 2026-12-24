import { requireIsoInstant, type PgConnection } from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

import {
  openGatewayKey,
  PAYMENT_GATEWAY_ENVIRONMENTS,
  PAYMENT_GATEWAY_PROVIDERS,
  PAYMENT_GATEWAY_STATUSES,
  type PaymentGatewayEnvironment,
  type PaymentGatewayProvider,
  type PaymentGatewayStatus,
  type StripeCharge,
  type StripeChargeReader,
} from "./payment-gateway.js";

const SCHEMA_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/** A company's connection to its payment gateway (ADR-0604), as stored — the key still sealed. */
export interface PaymentGatewayConnection {
  readonly tenantId: string;
  readonly provider: PaymentGatewayProvider;
  readonly environment: PaymentGatewayEnvironment;
  readonly keySealed: string;
  readonly keyHint: string;
  readonly status: PaymentGatewayStatus;
  readonly syncedThrough: string | null;
  readonly lastSyncedAt: string | null;
  readonly lastSyncError: string | null;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface PaymentGatewayRow {
  readonly tenant_id: unknown;
  readonly provider: unknown;
  readonly environment: unknown;
  readonly key_sealed: unknown;
  readonly key_hint: unknown;
  readonly status: unknown;
  readonly synced_through: unknown;
  readonly last_synced_at: unknown;
  readonly last_sync_error: unknown;
  readonly created_by: unknown;
  readonly created_at: unknown;
  readonly updated_at: unknown;
}

/** A stored row this binary cannot read, named by its field and never by a value. */
export class PaymentGatewayRowUnreadable extends Error {
  constructor(readonly field: string) {
    super(`meta.tenant_payment_gateways row is unreadable at ${field}`);
    this.name = "PaymentGatewayRowUnreadable";
  }
}

function member<T extends string>(field: string, domain: readonly T[], value: unknown): T {
  if (typeof value === "string" && (domain as readonly string[]).includes(value)) return value as T;
  throw new PaymentGatewayRowUnreadable(field);
}

function text(field: string, value: unknown): string {
  if (typeof value === "string") return value;
  throw new PaymentGatewayRowUnreadable(field);
}

function optionalInstant(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : requireIsoInstant(value, field);
}

function rowToConnection(row: PaymentGatewayRow): PaymentGatewayConnection {
  return {
    tenantId: text("tenant_id", row.tenant_id),
    provider: member("provider", PAYMENT_GATEWAY_PROVIDERS, row.provider),
    environment: member("environment", PAYMENT_GATEWAY_ENVIRONMENTS, row.environment),
    keySealed: text("key_sealed", row.key_sealed),
    keyHint: text("key_hint", row.key_hint),
    status: member("status", PAYMENT_GATEWAY_STATUSES, row.status),
    syncedThrough: optionalInstant(row.synced_through, "synced_through"),
    lastSyncedAt: optionalInstant(row.last_synced_at, "last_synced_at"),
    lastSyncError: typeof row.last_sync_error === "string" ? row.last_sync_error : null,
    createdBy: typeof row.created_by === "string" ? row.created_by : null,
    createdAt: requireIsoInstant(row.created_at, "created_at"),
    updatedAt: requireIsoInstant(row.updated_at, "updated_at"),
  };
}

const COLUMNS =
  "tenant_id, provider, environment, key_sealed, key_hint, status, synced_through, last_synced_at, last_sync_error, created_by, created_at, updated_at";

/** What connecting writes. A reconnection replaces the key and keeps the watermark unless one is given. */
export interface PaymentGatewayUpsert {
  readonly tenantId: string;
  readonly provider: PaymentGatewayProvider;
  readonly environment: PaymentGatewayEnvironment;
  readonly keySealed: string;
  readonly keyHint: string;
  /** Where the first sync starts; null keeps a reconnected row's watermark (and starts a new one now). */
  readonly syncedThrough: string | null;
  readonly createdBy: string | null;
}

/** What one sync learned: the new watermark, and a refusal sentence or null when it went through. */
export interface PaymentGatewaySyncRecord {
  readonly tenantId: string;
  readonly provider: PaymentGatewayProvider;
  readonly syncedThrough: string | null;
  readonly lastSyncError: string | null;
}

/**
 * `meta.tenant_payment_gateways` (ADR-0604). Every statement runs under the row's own tenant context,
 * because the table's isolation policy is its only arm and the confined serving role could otherwise
 * neither read nor write a row (ADR-0335's class).
 */
export class PostgresPaymentGatewayStore {
  private readonly conn: PgConnection;
  private readonly table: string;

  constructor(conn: PgConnection, opts: { readonly schema?: string } = {}) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.conn = conn;
    this.table = `${schema}.tenant_payment_gateways`;
  }

  async upsert(input: PaymentGatewayUpsert): Promise<PaymentGatewayConnection> {
    return withTenantContext(this.conn, input.tenantId, async (tx) => {
      const r = await tx.query<PaymentGatewayRow>(
        `INSERT INTO ${this.table} AS g
           (tenant_id, provider, environment, key_sealed, key_hint, status, synced_through, created_by)
         VALUES ($1, $2, $3, $4, $5, 'active', COALESCE($6::timestamptz, now()), $7)
         ON CONFLICT (tenant_id, provider) DO UPDATE SET
           environment = EXCLUDED.environment, key_sealed = EXCLUDED.key_sealed, key_hint = EXCLUDED.key_hint,
           status = 'active', last_sync_error = NULL,
           synced_through = COALESCE($6::timestamptz, g.synced_through), updated_at = now()
         RETURNING ${COLUMNS}`,
        [
          input.tenantId,
          input.provider,
          input.environment,
          input.keySealed,
          input.keyHint,
          input.syncedThrough,
          input.createdBy,
        ],
      );
      const row = r.rows[0];
      if (row === undefined) throw new Error("the payment gateway connection was not written");
      return rowToConnection(row);
    });
  }

  async get(
    tenantId: string,
    provider: PaymentGatewayProvider,
  ): Promise<PaymentGatewayConnection | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<PaymentGatewayRow>(
        `SELECT ${COLUMNS} FROM ${this.table} WHERE tenant_id = $1 AND provider = $2`,
        [tenantId, provider],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToConnection(row);
    });
  }

  async setStatus(
    tenantId: string,
    provider: PaymentGatewayProvider,
    status: PaymentGatewayStatus,
  ): Promise<PaymentGatewayConnection | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<PaymentGatewayRow>(
        `UPDATE ${this.table} SET status = $3, updated_at = now() WHERE tenant_id = $1 AND provider = $2 RETURNING ${COLUMNS}`,
        [tenantId, provider, status],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToConnection(row);
    });
  }

  /**
   * Records a run's outcome. The watermark only moves forward (`GREATEST`), so a slow run finishing after
   * a faster later one cannot pull it back and re-read a window twice for nothing.
   */
  async recordSync(input: PaymentGatewaySyncRecord): Promise<void> {
    await withTenantContext(this.conn, input.tenantId, async (tx) => {
      await tx.query(
        `UPDATE ${this.table}
            SET synced_through = GREATEST(synced_through, $3::timestamptz), last_synced_at = now(),
                last_sync_error = $4, updated_at = now()
          WHERE tenant_id = $1 AND provider = $2`,
        [input.tenantId, input.provider, input.syncedThrough, input.lastSyncError],
      );
    });
  }
}

// ── What the sync job reads ───────────────────────────────────────────────────────────────────────

/** A company's open connection, ready to be read with: the key opened, the watermark as stored. */
export interface OpenedPaymentGateway {
  readonly key: string;
  readonly environment: PaymentGatewayEnvironment;
  readonly syncedThrough: string | null;
}

/** The sync job's view of the gateway layer (ADR-0604), so its tests can hold it in memory. */
export interface PaymentGatewaySource {
  /** The company's active Stripe connection with its key opened, or null when none is connected or it is disabled. */
  open(tenantId: string): Promise<OpenedPaymentGateway | null>;
  charges(key: string, createdGte: number): Promise<readonly StripeCharge[]>;
  record(
    tenantId: string,
    outcome: { readonly syncedThrough: string | null; readonly lastSyncError: string | null },
  ): Promise<void>;
}

export function buildPaymentGatewaySource(input: {
  readonly store: Pick<PostgresPaymentGatewayStore, "get" | "recordSync">;
  readonly secret: Uint8Array;
  readonly reader: StripeChargeReader;
}): PaymentGatewaySource {
  return {
    async open(tenantId) {
      const c = await input.store.get(tenantId, "stripe");
      if (c === null || c.status !== "active") return null;
      return {
        key: openGatewayKey(input.secret, tenantId, "stripe", c.keySealed),
        environment: c.environment,
        syncedThrough: c.syncedThrough,
      };
    },
    charges: (key, createdGte) => input.reader.chargesSince(key, createdGte),
    record: (tenantId, outcome) =>
      input.store.recordSync({ tenantId, provider: "stripe", ...outcome }),
  };
}
