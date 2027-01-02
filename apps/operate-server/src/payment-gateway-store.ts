import { requireIsoInstant, type PgConnection } from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

import {
  decodeAdyenCredentials,
  type AdyenCredentials,
  type AdyenReportReader,
  type AdyenSettlementBatch,
} from "./payment-gateway-adyen.js";
import {
  GatewayKeyUnopenable,
  openGatewayKey,
  PAYMENT_GATEWAY_ENVIRONMENTS,
  PAYMENT_GATEWAY_PROVIDERS,
  PAYMENT_GATEWAY_STATUSES,
  type PaymentGatewayEnvironment,
  type PaymentGatewayProvider,
  type PaymentGatewayStatus,
  PAYMENT_DISPUTE_STATUSES,
  type PaymentDisputeStatus,
  type StripeCharge,
  type StripeChargeReader,
  type StripeDispute,
  type StripeGatewayEvent,
  type StripePayout,
  type StripePayoutTransaction,
  type StripeRefund,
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
  /** Stripe: the creation time of the latest `charge.refunded` event examined (ADR-0622). */
  readonly refundsSyncedThrough: string | null;
  /** Adyen: the latest settlement batch read in full (ADR-0622). */
  readonly settledBatchThrough: number | null;
  /** Stripe: where the next payout read starts (ADR-0649); null until a run read payouts. */
  readonly payoutsSyncedThrough: string | null;
  /**
   * What a traced payout carried that the ERP could not act on yet (ADR-0658): a charge it never
   * recorded, a refund or dispute it had not applied. Each is looked at again on every run, so a
   * payment recorded later is marked paid out by the payout that really carried it.
   */
  readonly payoutItemsPending: readonly PendingPayoutItem[];
  readonly lastSyncedAt: string | null;
  readonly lastSyncError: string | null;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * One thing a traced payout carried that the ERP could not act on when the payout was read
 * (ADR-0658), kept on the connection row in `payout_items_pending`:
 *
 * - `charge`: the payout paid out a charge (a Stripe charge id, an Adyen PSP reference) the ERP holds
 *   no completed payment for yet — recorded later by the sync (its invoice did not exist yet) or by a
 *   person, it is then marked paid out by this payout;
 * - `deduction`: the payout deducted a refund or a dispute (`ref`) of a charge the ERP had paid out
 *   but not yet refunded — once it is, the refund leaves cash with this payout.
 */
export interface PendingPayoutItem {
  readonly payout: string;
  readonly kind: "charge" | "deduction";
  readonly charge: string;
  readonly ref: string | null;
  /** When the item was first left pending; one older than {@link PENDING_PAYOUT_ITEM_MAX_AGE_DAYS} is dropped. */
  readonly since: string;
}

/** How many pending items one connection keeps; the oldest beyond it are dropped and counted. */
export const PENDING_PAYOUT_ITEM_LIMIT = 1_000;
/**
 * How long a pending item is looked at again before it is dropped and counted: long enough for a
 * card dispute to be decided (Stripe's and the networks' timelines run to about four months).
 */
export const PENDING_PAYOUT_ITEM_MAX_AGE_DAYS = 180;

const PENDING_PAYOUT = /^(po_[A-Za-z0-9]{1,100}|adyen-batch-[0-9]{1,10})$/;
const PENDING_CHARGE = /^[A-Za-z0-9_]{1,200}$/;
const PENDING_REF = /^[A-Za-z0-9_~]{1,200}$/;

/** One pending item as stored, or null when it is not one this binary wrote. */
export function parsePendingPayoutItem(raw: unknown): PendingPayoutItem | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const payout = o["payout"];
  const kind = o["kind"];
  const charge = o["charge"];
  const ref = o["ref"] ?? null;
  const since = o["since"];
  if (typeof payout !== "string" || !PENDING_PAYOUT.test(payout)) return null;
  if (kind !== "charge" && kind !== "deduction") return null;
  if (typeof charge !== "string" || !PENDING_CHARGE.test(charge)) return null;
  if (ref !== null && (typeof ref !== "string" || !PENDING_REF.test(ref))) return null;
  if (typeof since !== "string" || Number.isNaN(Date.parse(since))) return null;
  return { payout, kind, charge, ref, since: new Date(since).toISOString() };
}

function pendingItems(value: unknown): readonly PendingPayoutItem[] {
  // node-postgres answers a JSONB column parsed; a column added by `crossengin apply` on a row
  // written before it holds its default, `[]`.
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new PaymentGatewayRowUnreadable("payout_items_pending");
  const out: PendingPayoutItem[] = [];
  for (const raw of value) {
    const item = parsePendingPayoutItem(raw);
    if (item === null) throw new PaymentGatewayRowUnreadable("payout_items_pending");
    out.push(item);
  }
  return out;
}

interface PaymentGatewayRow {
  readonly tenant_id: unknown;
  readonly provider: unknown;
  readonly environment: unknown;
  readonly key_sealed: unknown;
  readonly key_hint: unknown;
  readonly status: unknown;
  readonly synced_through: unknown;
  readonly refunds_synced_through: unknown;
  readonly settled_batch_through: unknown;
  readonly payouts_synced_through: unknown;
  readonly payout_items_pending: unknown;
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

/** An INTEGER column; node-postgres answers a number, and a string is accepted for safety. */
function optionalBatch(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) return n;
  throw new PaymentGatewayRowUnreadable("settled_batch_through");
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
    refundsSyncedThrough: optionalInstant(row.refunds_synced_through, "refunds_synced_through"),
    settledBatchThrough: optionalBatch(row.settled_batch_through),
    payoutsSyncedThrough: optionalInstant(row.payouts_synced_through, "payouts_synced_through"),
    payoutItemsPending: pendingItems(row.payout_items_pending),
    lastSyncedAt: optionalInstant(row.last_synced_at, "last_synced_at"),
    lastSyncError: typeof row.last_sync_error === "string" ? row.last_sync_error : null,
    createdBy: typeof row.created_by === "string" ? row.created_by : null,
    createdAt: requireIsoInstant(row.created_at, "created_at"),
    updatedAt: requireIsoInstant(row.updated_at, "updated_at"),
  };
}

const COLUMNS =
  "tenant_id, provider, environment, key_sealed, key_hint, status, synced_through, refunds_synced_through, settled_batch_through, payouts_synced_through, payout_items_pending, last_synced_at, last_sync_error, created_by, created_at, updated_at";

/** What connecting writes. A reconnection replaces the key and keeps the watermark unless one is given. */
export interface PaymentGatewayUpsert {
  readonly tenantId: string;
  readonly provider: PaymentGatewayProvider;
  readonly environment: PaymentGatewayEnvironment;
  readonly keySealed: string;
  readonly keyHint: string;
  /** Where the first sync starts; null keeps a reconnected row's watermark (and starts a new one now). */
  readonly syncedThrough: string | null;
  /** Adyen: the last batch already accounted for, so the first sync reads the one after; null keeps it. */
  readonly settledBatchThrough?: number | null;
  readonly createdBy: string | null;
}

/**
 * One watermark a run moves, with the value it read when it started. The move lands only if the
 * stored value is still the one read (ADR-0622): a person who re-synced from the console while the
 * run was under way has moved it back, and the run's later answer must not undo that.
 */
export interface WatermarkMove<T> {
  readonly to: T | null;
  readonly readFrom: T | null;
}

/** What one sync learned: the watermarks it moved, and a refusal sentence or null when it went through. */
export interface PaymentGatewaySyncRecord {
  readonly tenantId: string;
  readonly provider: PaymentGatewayProvider;
  readonly lastSyncError: string | null;
  readonly syncedThrough?: WatermarkMove<string>;
  readonly refundsSyncedThrough?: WatermarkMove<string>;
  readonly settledBatchThrough?: WatermarkMove<number>;
  readonly payoutsSyncedThrough?: WatermarkMove<string>;
  /**
   * The pending payout items as the run leaves them (ADR-0658), replacing what was stored; absent,
   * they are left as they are. One run at a time per company (the job's concurrency), so the list
   * the run read is the list it replaces.
   */
  readonly payoutItemsPending?: readonly PendingPayoutItem[];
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
           (tenant_id, provider, environment, key_sealed, key_hint, status, synced_through,
          refunds_synced_through, settled_batch_through, created_by)
         VALUES ($1, $2, $3, $4, $5, 'active', COALESCE($6::timestamptz, now()),
                 COALESCE($6::timestamptz, now()), $8::integer, $7)
         ON CONFLICT (tenant_id, provider) DO UPDATE SET
           environment = EXCLUDED.environment, key_sealed = EXCLUDED.key_sealed, key_hint = EXCLUDED.key_hint,
           status = 'active', last_sync_error = NULL,
           synced_through = COALESCE($6::timestamptz, g.synced_through),
           refunds_synced_through = COALESCE($6::timestamptz, g.refunds_synced_through),
           settled_batch_through = COALESCE($8::integer, g.settled_batch_through),
           updated_at = now()
         RETURNING ${COLUMNS}`,
        [
          input.tenantId,
          input.provider,
          input.environment,
          input.keySealed,
          input.keyHint,
          input.syncedThrough,
          input.createdBy,
          input.settledBatchThrough ?? null,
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
   * Every provider this company has connected, for the console (ADR-0622): one row per provider at
   * most, so this asks each provider in turn rather than reading a page — a row the contract refuses
   * then fails the request naming it, never a shorter list that reads as "not connected".
   */
  async list(tenantId: string): Promise<readonly PaymentGatewayConnection[]> {
    const found: PaymentGatewayConnection[] = [];
    for (const provider of PAYMENT_GATEWAY_PROVIDERS) {
      const c = await this.get(tenantId, provider);
      if (c !== null) found.push(c);
    }
    return found;
  }

  /**
   * Records a run's outcome. Each watermark moves forward only (`GREATEST`), and only if it still holds
   * the value the run read when it started — so a slow run finishing after a faster later one cannot
   * pull it back, and a run finishing after a person re-synced from the console cannot undo the
   * re-sync (ADR-0622). A watermark the run did not move is left as it is.
   */
  async recordSync(input: PaymentGatewaySyncRecord): Promise<void> {
    const t = input.syncedThrough;
    const r = input.refundsSyncedThrough;
    const b = input.settledBatchThrough;
    const po = input.payoutsSyncedThrough;
    await withTenantContext(this.conn, input.tenantId, async (tx) => {
      await tx.query(
        `UPDATE ${this.table}
            SET synced_through = CASE WHEN $4::boolean AND synced_through IS NOT DISTINCT FROM $6::timestamptz
                                      THEN GREATEST(synced_through, $5::timestamptz) ELSE synced_through END,
                refunds_synced_through = CASE WHEN $7::boolean AND refunds_synced_through IS NOT DISTINCT FROM $9::timestamptz
                                      THEN GREATEST(refunds_synced_through, $8::timestamptz) ELSE refunds_synced_through END,
                settled_batch_through = CASE WHEN $10::boolean AND settled_batch_through IS NOT DISTINCT FROM $12::integer
                                      THEN GREATEST(settled_batch_through, $11::integer) ELSE settled_batch_through END,
                payouts_synced_through = CASE WHEN $13::boolean AND payouts_synced_through IS NOT DISTINCT FROM $15::timestamptz
                                      THEN GREATEST(payouts_synced_through, $14::timestamptz) ELSE payouts_synced_through END,
                payout_items_pending = CASE WHEN $16::boolean THEN $17::jsonb ELSE payout_items_pending END,
                last_synced_at = now(), last_sync_error = $3, updated_at = now()
          WHERE tenant_id = $1 AND provider = $2`,
        [
          input.tenantId,
          input.provider,
          input.lastSyncError,
          t !== undefined,
          t?.to ?? null,
          t?.readFrom ?? null,
          r !== undefined,
          r?.to ?? null,
          r?.readFrom ?? null,
          b !== undefined,
          b?.to ?? null,
          b?.readFrom ?? null,
          po !== undefined,
          po?.to ?? null,
          po?.readFrom ?? null,
          input.payoutItemsPending !== undefined,
          JSON.stringify(input.payoutItemsPending ?? []),
        ],
      );
    });
  }

  /**
   * Moves a company's watermark **back** so the next run re-reads a window (ADR-0622): Stripe's charge
   * and refund watermarks to `since`, Adyen's batch cursor to the batch before `fromBatch`. The last
   * sync's refusal sentence is cleared, because the re-read is what answers it. Returns the row as it
   * now stands, or null when the company has no such connection.
   */
  async rewind(
    tenantId: string,
    provider: PaymentGatewayProvider,
    to: { readonly since: string } | { readonly fromBatch: number },
  ): Promise<PaymentGatewayConnection | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      let r: { readonly rows: readonly PaymentGatewayRow[] };
      if ("since" in to) {
        const back = { syncedThrough: to.since, refundsSyncedThrough: to.since };
        r = await tx.query<PaymentGatewayRow>(
          `UPDATE ${this.table}
              SET synced_through = $3::timestamptz, refunds_synced_through = $4::timestamptz,
                  last_sync_error = NULL, updated_at = now()
            WHERE tenant_id = $1 AND provider = $2
            RETURNING ${COLUMNS}`,
          [tenantId, provider, back.syncedThrough, back.refundsSyncedThrough],
        );
      } else {
        const back = { settledBatchThrough: to.fromBatch - 1 };
        r = await tx.query<PaymentGatewayRow>(
          `UPDATE ${this.table}
              SET settled_batch_through = $3::integer, last_sync_error = NULL, updated_at = now()
            WHERE tenant_id = $1 AND provider = $2
            RETURNING ${COLUMNS}`,
          [tenantId, provider, back.settledBatchThrough],
        );
      }
      const row = r.rows[0];
      return row === undefined ? null : rowToConnection(row);
    });
  }
}

// ── What the sync job reads ───────────────────────────────────────────────────────────────────────

/** A company's open Stripe connection, ready to be read with: the key opened, the watermarks as stored. */
export interface OpenedPaymentGateway {
  readonly key: string;
  readonly environment: PaymentGatewayEnvironment;
  readonly syncedThrough: string | null;
  /** Null on a row connected before ADR-0622; the refund pass then starts at `syncedThrough`. */
  readonly refundsSyncedThrough?: string | null;
  /** Null until a run read payouts (ADR-0649); the payout pass then starts a window back from now. */
  readonly payoutsSyncedThrough?: string | null;
  /** What earlier payout traces left pending (ADR-0658); absent reads as none. */
  readonly payoutItemsPending?: readonly PendingPayoutItem[];
}

/** A company's open Adyen connection (ADR-0622). */
export interface OpenedAdyenGateway {
  readonly credentials: AdyenCredentials;
  readonly environment: PaymentGatewayEnvironment;
  /** The last batch read in full; null when none was named at connect, and nothing can be read. */
  readonly settledBatchThrough: number | null;
  /** What earlier batch payout traces left pending (ADR-0658); absent reads as none. */
  readonly payoutItemsPending?: readonly PendingPayoutItem[];
}

/** What one Stripe run records: the new watermarks, as {@link PaymentGatewaySyncRecord} describes. */
export interface StripeSyncOutcome {
  readonly lastSyncError: string | null;
  readonly syncedThrough?: WatermarkMove<string>;
  readonly refundsSyncedThrough?: WatermarkMove<string>;
  readonly payoutsSyncedThrough?: WatermarkMove<string>;
  readonly payoutItemsPending?: readonly PendingPayoutItem[];
}

/** The sync job's view of the gateway layer (ADR-0604, ADR-0622), so its tests can hold it in memory. */
export interface PaymentGatewaySource {
  /** The company's active Stripe connection with its key opened, or null when none is connected or it is disabled. */
  open(tenantId: string): Promise<OpenedPaymentGateway | null>;
  charges(key: string, createdGte: number): Promise<readonly StripeCharge[]>;
  /** `charge.refunded` and `charge.dispute.*` events (ADR-0622, ADR-0630). */
  events(key: string, createdGte: number): Promise<readonly StripeGatewayEvent[]>;
  /** Refunds listed directly, for a window older than Stripe's event retention (ADR-0630). */
  refunds(key: string, createdGte: number): Promise<readonly StripeRefund[]>;
  /** Disputes listed directly, for a window older than Stripe's event retention (ADR-0630). */
  disputes(key: string, createdGte: number): Promise<readonly StripeDispute[]>;
  /** One charge as it stands now, its dispute expanded; null when Stripe has none (ADR-0630). */
  charge(key: string, chargeId: string): Promise<StripeCharge | null>;
  /** Payouts created since (ADR-0649), read only for a company keeping a gateway clearing account. */
  payouts(key: string, createdGte: number): Promise<readonly StripePayout[]>;
  /** What one automatic payout carried: its charges, refunds, disputes and failed payouts (ADR-0649, ADR-0658). */
  payoutTransactions(key: string, payoutId: string): Promise<readonly StripePayoutTransaction[]>;
  record(tenantId: string, outcome: StripeSyncOutcome): Promise<void>;
  /** Adyen, or null where the deployment reads Stripe alone. */
  readonly adyen: AdyenGatewaySource | null;
  /**
   * The disputes the sync has seen (ADR-0630): their state, and the journal entry a closed dispute's
   * fee was booked in, so the fee is booked once. Null where none is kept; the sync then books no
   * dispute fee and says so in its output.
   */
  readonly disputeLedger: PaymentDisputeLedger | null;
}

// ── Disputes (ADR-0630) ───────────────────────────────────────────────────────────────────────────

/** One dispute the sync has seen, as `meta.payment_gateway_disputes` holds it. */
export interface PaymentDisputeRecord {
  readonly tenantId: string;
  readonly provider: PaymentGatewayProvider;
  /** Stripe's dispute id (`dp_…`), or Adyen's `<psp>~<modification>` for one chargeback row. */
  readonly disputeRef: string;
  /** The reference of the payment it disputes: the Stripe charge id, or the Adyen PSP reference. */
  readonly paymentRef: string;
  readonly status: PaymentDisputeStatus;
  /** The journal entry the dispute's fee was booked in; null until one is made. */
  readonly feeJournalEntryId: string | null;
  /**
   * The journal entry reversing a fee the gateway returned after it was booked (ADR-0649); null
   * until one is made.
   */
  readonly feeReversalJournalEntryId: string | null;
  /**
   * What an Adyen chargeback row took, in ledger thousandths as a decimal string, and its currency
   * (ADR-0649); null on a Stripe dispute, a reversal, and a row recorded before the columns.
   */
  readonly chargebackAmount: string | null;
  readonly chargebackCurrency: string | null;
  /**
   * The gateway's own reference for the whole dispute (Adyen's `Dispute Reference`, ADR-0639), shared
   * by every stage of it; null when the gateway did not say.
   */
  readonly gatewayDisputeRef: string | null;
  /**
   * For an Adyen `ChargebackReversed` row (ADR-0639): the dispute it reverses, named once when the
   * reversal is first read so a later run settles the same one; null on a chargeback, a Stripe
   * dispute, and a reversal no chargeback could be matched to.
   */
  readonly reversesRef: string | null;
  /**
   * The journal entries that moved this dispute's fee between the gateway clearing account and cash
   * as gateway payouts carried it (ADR-0664), oldest first; empty until a payout carries it.
   */
  readonly feePayoutMoves: readonly DisputeFeePayoutMove[];
  readonly createdAt: string;
}

/**
 * One move of a dispute's fee with a gateway payout (ADR-0664): `out` when the payout carried the fee
 * out of the gateway's balance (so it left cash with the payout), `back` when that payout later failed
 * and the move was undone. At most one of each per payout.
 */
export interface DisputeFeePayoutMove {
  readonly payout: string;
  readonly direction: "out" | "back";
  /** The journal entry, named before its lines are written. */
  readonly entry: string;
}

/** How many fee payout moves one dispute keeps: a payout, its failure, and its re-payment, a few times. */
export const DISPUTE_FEE_PAYOUT_MOVE_LIMIT = 32;

const FEE_MOVE_PAYOUT = /^(po_[A-Za-z0-9]{1,100}|adyen-batch-[0-9]{1,10})$/;
const FEE_MOVE_ENTRY = /^[A-Za-z0-9_-]{1,64}$/;

/** A dispute's stored fee payout moves; a shape this binary did not write refuses the row. */
function feePayoutMoves(value: unknown): readonly DisputeFeePayoutMove[] {
  if (!Array.isArray(value)) throw new PaymentGatewayRowUnreadable("fee_payout_moves");
  const out: DisputeFeePayoutMove[] = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== "object")
      throw new PaymentGatewayRowUnreadable("fee_payout_moves");
    const o = raw as Record<string, unknown>;
    const payout = o["payout"];
    const direction = o["direction"];
    const entry = o["entry"];
    if (
      typeof payout !== "string" ||
      !FEE_MOVE_PAYOUT.test(payout) ||
      (direction !== "out" && direction !== "back") ||
      typeof entry !== "string" ||
      !FEE_MOVE_ENTRY.test(entry)
    )
      throw new PaymentGatewayRowUnreadable("fee_payout_moves");
    out.push({ payout, direction, entry });
  }
  return out;
}

/** What the sync writes about a dispute it has seen. */
export interface PaymentDisputeUpsert {
  readonly tenantId: string;
  readonly provider: PaymentGatewayProvider;
  readonly disputeRef: string;
  readonly paymentRef: string;
  readonly status: PaymentDisputeStatus;
  /** Kept once known: a later upsert carrying null leaves a stored reference in place. */
  readonly gatewayDisputeRef?: string | null;
  readonly reversesRef?: string | null;
  /** An Adyen chargeback's amount and currency (ADR-0649); kept once known, like the reference. */
  readonly chargebackAmount?: string | null;
  readonly chargebackCurrency?: string | null;
}

/**
 * Which status a stored dispute moves to when a run reports `next` (ADR-0630, ADR-0639). An open
 * dispute takes whatever is reported. A closed one keeps its outcome — a stale `open` read after the
 * close changes nothing — with one exception: `lost` moves to `won` when the gateway reports the
 * money given back after the loss (Stripe documents a late win, and Adyen a `ChargebackReversed`
 * after a `SecondChargeback`). `won` is final.
 */
/**
 * The most disputes {@link PaymentDisputeLedger.listForPayment} returns for one payment. A full page
 * may not be the whole set, so a caller deciding "exactly one candidate" from it must not decide.
 */
export const PAYMENT_DISPUTE_LIST_LIMIT = 50;

export function nextDisputeStatus(
  stored: PaymentDisputeStatus,
  next: PaymentDisputeStatus,
): PaymentDisputeStatus {
  if (stored === "open") return next;
  if (stored === "lost" && next === "won") return "won";
  return stored;
}

export interface PaymentDisputeLedger {
  get(
    tenantId: string,
    provider: PaymentGatewayProvider,
    disputeRef: string,
  ): Promise<PaymentDisputeRecord | null>;
  /** Records the dispute's current status by {@link nextDisputeStatus}: never reopened. */
  upsert(input: PaymentDisputeUpsert): Promise<PaymentDisputeRecord>;
  /** Every dispute the sync has seen on one payment reference, oldest first (ADR-0639). */
  listForPayment(
    tenantId: string,
    provider: PaymentGatewayProvider,
    paymentRef: string,
  ): Promise<readonly PaymentDisputeRecord[]>;
  /**
   * Names the journal entry the dispute's fee is booked in, only if none is named yet; the entry
   * named afterwards, which is this one unless another run named one first.
   */
  setFeeEntry(
    tenantId: string,
    provider: PaymentGatewayProvider,
    disputeRef: string,
    feeJournalEntryId: string,
  ): Promise<string | null>;
  /**
   * Names the journal entry reversing the dispute's returned fee (ADR-0649), only if none is named
   * yet; the entry named afterwards.
   */
  setFeeReversalEntry(
    tenantId: string,
    provider: PaymentGatewayProvider,
    disputeRef: string,
    journalEntryId: string,
  ): Promise<string | null>;
  /**
   * Names the journal entry moving the dispute's fee with one payout in one direction (ADR-0664),
   * only if none is named for that payout and direction yet, and only while the dispute keeps fewer
   * than {@link DISPUTE_FEE_PAYOUT_MOVE_LIMIT}; the entry named for them afterwards, which is this one
   * unless another run named one first, or null when none is (the row is gone, or the list is full).
   */
  addFeePayoutMove(
    tenantId: string,
    provider: PaymentGatewayProvider,
    disputeRef: string,
    move: DisputeFeePayoutMove,
  ): Promise<string | null>;
}

interface PaymentDisputeRow {
  readonly tenant_id: unknown;
  readonly provider: unknown;
  readonly dispute_ref: unknown;
  readonly payment_ref: unknown;
  readonly status: unknown;
  readonly fee_journal_entry_id: unknown;
  readonly gateway_dispute_ref: unknown;
  readonly reverses_ref: unknown;
  readonly fee_reversal_journal_entry_id: unknown;
  readonly chargeback_amount: unknown;
  readonly chargeback_currency: unknown;
  readonly fee_payout_moves: unknown;
  readonly created_at: unknown;
}

function rowToDispute(row: PaymentDisputeRow): PaymentDisputeRecord {
  return {
    tenantId: text("tenant_id", row.tenant_id),
    provider: member("provider", PAYMENT_GATEWAY_PROVIDERS, row.provider),
    disputeRef: text("dispute_ref", row.dispute_ref),
    paymentRef: text("payment_ref", row.payment_ref),
    status: member("status", PAYMENT_DISPUTE_STATUSES, row.status),
    feeJournalEntryId:
      typeof row.fee_journal_entry_id === "string" ? row.fee_journal_entry_id : null,
    gatewayDisputeRef: typeof row.gateway_dispute_ref === "string" ? row.gateway_dispute_ref : null,
    reversesRef: typeof row.reverses_ref === "string" ? row.reverses_ref : null,
    feeReversalJournalEntryId:
      typeof row.fee_reversal_journal_entry_id === "string"
        ? row.fee_reversal_journal_entry_id
        : null,
    chargebackAmount: disputeAmount(row.chargeback_amount),
    chargebackCurrency:
      typeof row.chargeback_currency === "string" ? row.chargeback_currency : null,
    feePayoutMoves: feePayoutMoves(row.fee_payout_moves),
    createdAt: requireIsoInstant(row.created_at, "created_at"),
  };
}

/**
 * A `NUMERIC` amount as node-postgres hands it back (a string), checked to be a plain decimal; null
 * when absent. A value of another shape refuses the row rather than being read as no amount.
 */
function disputeAmount(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const t = typeof value === "number" ? String(value) : value;
  if (typeof t === "string" && /^\d{1,15}(\.\d{1,3})?$/.test(t)) return t;
  throw new PaymentGatewayRowUnreadable("chargeback_amount");
}

const DISPUTE_COLUMNS =
  "tenant_id, provider, dispute_ref, payment_ref, status, fee_journal_entry_id, gateway_dispute_ref, reverses_ref, fee_reversal_journal_entry_id, chargeback_amount, chargeback_currency, fee_payout_moves, created_at";

/**
 * `meta.payment_gateway_disputes` (ADR-0630). Every statement runs under the row's own tenant
 * context, the table's isolation policy being its only arm, as for the connection table.
 */
export class PostgresPaymentDisputeLedger implements PaymentDisputeLedger {
  private readonly conn: PgConnection;
  private readonly disputesTable: string;

  constructor(conn: PgConnection, opts: { readonly schema?: string } = {}) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.conn = conn;
    this.disputesTable = `${schema}.payment_gateway_disputes`;
  }

  async get(
    tenantId: string,
    provider: PaymentGatewayProvider,
    disputeRef: string,
  ): Promise<PaymentDisputeRecord | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<PaymentDisputeRow>(
        `SELECT ${DISPUTE_COLUMNS} FROM ${this.disputesTable}
          WHERE tenant_id = $1 AND provider = $2 AND dispute_ref = $3`,
        [tenantId, provider, disputeRef],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToDispute(row);
    });
  }

  async upsert(input: PaymentDisputeUpsert): Promise<PaymentDisputeRecord> {
    return withTenantContext(this.conn, input.tenantId, async (tx) => {
      // The status moves by `nextDisputeStatus`, spelled in SQL so two runs racing one row decide
      // against what is stored rather than against what each read. A known reference is kept.
      const r = await tx.query<PaymentDisputeRow>(
        `INSERT INTO ${this.disputesTable} AS d
           (tenant_id, provider, dispute_ref, payment_ref, status, gateway_dispute_ref, reverses_ref,
            chargeback_amount, chargeback_currency)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::numeric, $9)
         ON CONFLICT (tenant_id, provider, dispute_ref) DO UPDATE SET
           status = CASE WHEN d.status = 'open' THEN EXCLUDED.status
                         WHEN d.status = 'lost' AND EXCLUDED.status = 'won' THEN 'won'
                         ELSE d.status END,
           gateway_dispute_ref = COALESCE(d.gateway_dispute_ref, EXCLUDED.gateway_dispute_ref),
           reverses_ref = COALESCE(d.reverses_ref, EXCLUDED.reverses_ref),
           chargeback_amount = COALESCE(d.chargeback_amount, EXCLUDED.chargeback_amount),
           chargeback_currency = COALESCE(d.chargeback_currency, EXCLUDED.chargeback_currency),
           updated_at = now()
         RETURNING ${DISPUTE_COLUMNS}`,
        [
          input.tenantId,
          input.provider,
          input.disputeRef,
          input.paymentRef,
          input.status,
          input.gatewayDisputeRef ?? null,
          input.reversesRef ?? null,
          input.chargebackAmount ?? null,
          input.chargebackCurrency ?? null,
        ],
      );
      const row = r.rows[0];
      if (row === undefined) throw new Error("the payment dispute was not written");
      return rowToDispute(row);
    });
  }

  async listForPayment(
    tenantId: string,
    provider: PaymentGatewayProvider,
    paymentRef: string,
  ): Promise<readonly PaymentDisputeRecord[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      // A payment carries one or two disputes at most in practice; the limit only bounds a row set
      // nothing in the sync could act on anyway, and a reversal facing more than one candidate is
      // left unmatched rather than matched to a guess.
      const r = await tx.query<PaymentDisputeRow>(
        `SELECT ${DISPUTE_COLUMNS} FROM ${this.disputesTable}
          WHERE tenant_id = $1 AND provider = $2 AND payment_ref = $3
          ORDER BY created_at, dispute_ref
          LIMIT ${String(PAYMENT_DISPUTE_LIST_LIMIT)}`,
        [tenantId, provider, paymentRef],
      );
      return r.rows.map(rowToDispute);
    });
  }

  async setFeeEntry(
    tenantId: string,
    provider: PaymentGatewayProvider,
    disputeRef: string,
    feeJournalEntryId: string,
  ): Promise<string | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `UPDATE ${this.disputesTable} SET fee_journal_entry_id = $4, updated_at = now()
          WHERE tenant_id = $1 AND provider = $2 AND dispute_ref = $3 AND fee_journal_entry_id IS NULL`,
        [tenantId, provider, disputeRef, feeJournalEntryId],
      );
      const r = await tx.query<PaymentDisputeRow>(
        `SELECT ${DISPUTE_COLUMNS} FROM ${this.disputesTable}
          WHERE tenant_id = $1 AND provider = $2 AND dispute_ref = $3`,
        [tenantId, provider, disputeRef],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToDispute(row).feeJournalEntryId;
    });
  }

  async setFeeReversalEntry(
    tenantId: string,
    provider: PaymentGatewayProvider,
    disputeRef: string,
    feeReversalJournalEntryId: string,
  ): Promise<string | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `UPDATE ${this.disputesTable} SET fee_reversal_journal_entry_id = $4, updated_at = now()
          WHERE tenant_id = $1 AND provider = $2 AND dispute_ref = $3
            AND fee_reversal_journal_entry_id IS NULL`,
        [tenantId, provider, disputeRef, feeReversalJournalEntryId],
      );
      const r = await tx.query<PaymentDisputeRow>(
        `SELECT ${DISPUTE_COLUMNS} FROM ${this.disputesTable}
          WHERE tenant_id = $1 AND provider = $2 AND dispute_ref = $3`,
        [tenantId, provider, disputeRef],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToDispute(row).feeReversalJournalEntryId;
    });
  }

  async addFeePayoutMove(
    tenantId: string,
    provider: PaymentGatewayProvider,
    disputeRef: string,
    move: DisputeFeePayoutMove,
  ): Promise<string | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      // Appended only when no move is named for this payout and direction, decided against what is
      // stored (the containment test), so two runs racing one dispute name one entry.
      await tx.query(
        `UPDATE ${this.disputesTable}
            SET fee_payout_moves = fee_payout_moves || $4::jsonb, updated_at = now()
          WHERE tenant_id = $1 AND provider = $2 AND dispute_ref = $3
            AND NOT (fee_payout_moves @> $5::jsonb)
            AND jsonb_array_length(fee_payout_moves) < ${String(DISPUTE_FEE_PAYOUT_MOVE_LIMIT)}`,
        [
          tenantId,
          provider,
          disputeRef,
          JSON.stringify([move]),
          JSON.stringify([{ payout: move.payout, direction: move.direction }]),
        ],
      );
      const r = await tx.query<PaymentDisputeRow>(
        `SELECT ${DISPUTE_COLUMNS} FROM ${this.disputesTable}
          WHERE tenant_id = $1 AND provider = $2 AND dispute_ref = $3`,
        [tenantId, provider, disputeRef],
      );
      const row = r.rows[0];
      if (row === undefined) return null;
      return (
        rowToDispute(row).feePayoutMoves.find(
          (m) => m.payout === move.payout && m.direction === move.direction,
        )?.entry ?? null
      );
    });
  }
}

export interface AdyenGatewaySource {
  open(tenantId: string): Promise<OpenedAdyenGateway | null>;
  batch(
    credentials: AdyenCredentials,
    environment: PaymentGatewayEnvironment,
    batch: number,
  ): Promise<AdyenSettlementBatch | null>;
  record(
    tenantId: string,
    outcome: {
      readonly lastSyncError: string | null;
      readonly settledBatchThrough?: WatermarkMove<number>;
      readonly payoutItemsPending?: readonly PendingPayoutItem[];
    },
  ): Promise<void>;
}

export function buildPaymentGatewaySource(input: {
  readonly store: Pick<PostgresPaymentGatewayStore, "get" | "recordSync">;
  readonly secret: Uint8Array;
  readonly reader: StripeChargeReader;
  readonly adyenReader?: AdyenReportReader | null;
  readonly disputeLedger?: PaymentDisputeLedger | null;
}): PaymentGatewaySource {
  const adyenReader = input.adyenReader ?? null;
  return {
    disputeLedger: input.disputeLedger ?? null,
    async open(tenantId) {
      const c = await input.store.get(tenantId, "stripe");
      if (c === null || c.status !== "active") return null;
      return {
        key: openGatewayKey(input.secret, tenantId, "stripe", c.keySealed),
        environment: c.environment,
        syncedThrough: c.syncedThrough,
        refundsSyncedThrough: c.refundsSyncedThrough,
        payoutsSyncedThrough: c.payoutsSyncedThrough,
        payoutItemsPending: c.payoutItemsPending,
      };
    },
    charges: (key, createdGte) => input.reader.chargesSince(key, createdGte),
    events: (key, createdGte) => input.reader.eventsSince(key, createdGte),
    refunds: (key, createdGte) => input.reader.refundsSince(key, createdGte),
    disputes: (key, createdGte) => input.reader.disputesSince(key, createdGte),
    charge: (key, chargeId) => input.reader.charge(key, chargeId),
    payouts: (key, createdGte) => input.reader.payoutsSince(key, createdGte),
    payoutTransactions: (key, payoutId) => input.reader.payoutTransactions(key, payoutId),
    record: (tenantId, outcome) =>
      input.store.recordSync({ tenantId, provider: "stripe", ...outcome }),
    adyen:
      adyenReader === null
        ? null
        : {
            async open(tenantId) {
              const c = await input.store.get(tenantId, "adyen");
              if (c === null || c.status !== "active") return null;
              const credentials = decodeAdyenCredentials(
                openGatewayKey(input.secret, tenantId, "adyen", c.keySealed),
              );
              if (credentials === null) throw new GatewayKeyUnopenable("adyen");
              return {
                credentials,
                environment: c.environment,
                settledBatchThrough: c.settledBatchThrough,
                payoutItemsPending: c.payoutItemsPending,
              };
            },
            batch: (credentials, environment, batch) =>
              adyenReader.batch(credentials, environment, batch),
            record: (tenantId, outcome) =>
              input.store.recordSync({ tenantId, provider: "adyen", ...outcome }),
          },
  };
}
