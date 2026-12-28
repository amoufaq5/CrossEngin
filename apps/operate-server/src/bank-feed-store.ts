import { randomBytes } from "node:crypto";

import {
  readRows,
  requireIsoInstant,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

import {
  BANK_FEED_CONNECTION_STATUSES,
  BANK_FEED_LINK_STATUSES,
  BANK_FEED_PROVIDERS,
  BANK_FEED_REVOCATION_STATUSES,
  type BankFeedConnectionStatus,
  type BankFeedRevocationStatus,
  type BankFeedWebhookDedupProvider,
  type BankFeedLinkStatus,
  type BankFeedProviderName,
} from "./bank-feed-model.js";

/**
 * `meta.bank_feed_connections` and `meta.bank_feed_accounts` (ADR-0616).
 *
 * Every statement runs under the row's own tenant context, because each table's isolation policy is
 * its only arm, so the confined serving role could otherwise neither read nor write a row (ADR-0335's
 * class). Nothing here asks a cross-company question: a webhook is routed to its company before it
 * reaches the store, by a token only this deployment can open.
 */

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

const CONNECTION_COLUMNS =
  "tenant_id, connection_id, provider, status, credentials_sealed, lookup_digest, consent_expires_at, status_reason," +
  " status_changed_at, created_by, created_at, updated_at, consent_reconfirm_by, consent_stated_at, revocation_status," +
  " revocation_attempts, revocation_next_at, revocation_last_error";

const LINK_COLUMNS =
  "tenant_id, link_id, connection_id, bank_account_id, provider_account_digest, provider_account_sealed, currency, status," +
  " stop_reason, sync_state, sync_lease_until, last_synced_at, last_result, created_by, created_at, updated_at," +
  " sync_interval_minutes";

interface BankFeedConnectionRow {
  readonly tenant_id: unknown;
  readonly connection_id: unknown;
  readonly provider: unknown;
  readonly status: unknown;
  readonly credentials_sealed: unknown;
  readonly lookup_digest: unknown;
  readonly consent_expires_at: unknown;
  readonly status_reason: unknown;
  readonly status_changed_at: unknown;
  readonly created_by: unknown;
  readonly created_at: unknown;
  readonly updated_at: unknown;
  readonly consent_reconfirm_by: unknown;
  readonly consent_stated_at: unknown;
  readonly revocation_status: unknown;
  readonly revocation_attempts: unknown;
  readonly revocation_next_at: unknown;
  readonly revocation_last_error: unknown;
}

interface BankFeedAccountRow {
  readonly tenant_id: unknown;
  readonly link_id: unknown;
  readonly connection_id: unknown;
  readonly bank_account_id: unknown;
  readonly provider_account_digest: unknown;
  readonly provider_account_sealed: unknown;
  readonly currency: unknown;
  readonly status: unknown;
  readonly stop_reason: unknown;
  readonly sync_state: unknown;
  readonly sync_lease_until: unknown;
  readonly last_synced_at: unknown;
  readonly last_result: unknown;
  readonly created_by: unknown;
  readonly created_at: unknown;
  readonly updated_at: unknown;
  readonly sync_interval_minutes: unknown;
}

export interface BankFeedConnection {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly provider: BankFeedProviderName;
  readonly status: BankFeedConnectionStatus;
  readonly credentialsSealed: string;
  readonly lookupDigest: string | null;
  readonly consentExpiresAt: string | null;
  readonly statusReason: string | null;
  readonly statusChangedAt: string | null;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** When the bank asks for the consent to be reconfirmed (ADR-0631); null when none is stated. */
  readonly consentReconfirmBy: string | null;
  /**
   * When the provider last stated both consent dates (ADR-0652); null when it never has on this row —
   * a Yapily row stored before ADR-0631, whose expiry column may hold the reconfirm-by date.
   */
  readonly consentStatedAt: string | null;
  /** A revocation owed at the provider after a disconnect (ADR-0631); null when none is. */
  readonly revocationStatus: BankFeedRevocationStatus | null;
  readonly revocationAttempts: number;
  readonly revocationNextAt: string | null;
  readonly revocationLastError: string | null;
}

export interface BankFeedLink {
  readonly tenantId: string;
  readonly linkId: string;
  readonly connectionId: string;
  readonly bankAccountId: string;
  readonly providerAccountDigest: string;
  readonly providerAccountSealed: string;
  readonly currency: string;
  readonly status: BankFeedLinkStatus;
  readonly stopReason: string | null;
  readonly syncState: string | null;
  readonly syncLeaseUntil: string | null;
  readonly lastSyncedAt: string | null;
  readonly lastResult: Readonly<Record<string, unknown>> | null;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** The least minutes between two scheduled syncs (ADR-0619); null syncs on every run of the job. */
  readonly syncIntervalMinutes: number | null;
}

/** A stored row this binary cannot read, named by the field and never by a value. */
export class BankFeedRowUnreadable extends Error {
  constructor(
    readonly table: string,
    readonly field: string,
  ) {
    super(`meta.${table} row is unreadable at ${field}`);
    this.name = "BankFeedRowUnreadable";
  }
}

/** A link refused by one of the two uniqueness rules: one feed per bank account, one bank account per feed. */
export class BankFeedLinkTaken extends Error {
  constructor(readonly which: "bank_account" | "provider_account") {
    super(
      which === "bank_account"
        ? "that bank account already has a feed"
        : "that feed account is already linked",
    );
    this.name = "BankFeedLinkTaken";
  }
}

function member<T extends string>(
  table: string,
  field: string,
  domain: readonly T[],
  value: unknown,
): T {
  if (typeof value === "string" && (domain as readonly string[]).includes(value)) return value as T;
  throw new BankFeedRowUnreadable(table, field);
}

function text(table: string, field: string, value: unknown): string {
  if (typeof value === "string") return value;
  throw new BankFeedRowUnreadable(table, field);
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function optionalInstant(value: unknown, field: string): string | null {
  return value === null || value === undefined ? null : requireIsoInstant(value, field);
}

function rowToConnection(row: BankFeedConnectionRow): BankFeedConnection {
  const t = "bank_feed_connections";
  return {
    tenantId: text(t, "tenant_id", row.tenant_id),
    connectionId: text(t, "connection_id", row.connection_id),
    provider: member(t, "provider", BANK_FEED_PROVIDERS, row.provider),
    status: member(t, "status", BANK_FEED_CONNECTION_STATUSES, row.status),
    credentialsSealed: text(t, "credentials_sealed", row.credentials_sealed),
    lookupDigest: optionalText(row.lookup_digest),
    consentExpiresAt: optionalInstant(row.consent_expires_at, "consent_expires_at"),
    statusReason: optionalText(row.status_reason),
    statusChangedAt: optionalInstant(row.status_changed_at, "status_changed_at"),
    createdBy: optionalText(row.created_by),
    createdAt: requireIsoInstant(row.created_at, "created_at"),
    updatedAt: requireIsoInstant(row.updated_at, "updated_at"),
    consentReconfirmBy: optionalInstant(row.consent_reconfirm_by, "consent_reconfirm_by"),
    consentStatedAt: optionalInstant(row.consent_stated_at, "consent_stated_at"),
    revocationStatus:
      row.revocation_status === null || row.revocation_status === undefined
        ? null
        : member(t, "revocation_status", BANK_FEED_REVOCATION_STATUSES, row.revocation_status),
    revocationAttempts: optionalInteger(t, "revocation_attempts", row.revocation_attempts) ?? 0,
    revocationNextAt: optionalInstant(row.revocation_next_at, "revocation_next_at"),
    revocationLastError: optionalText(row.revocation_last_error),
  };
}

function rowToLink(row: BankFeedAccountRow): BankFeedLink {
  const t = "bank_feed_accounts";
  const result = row.last_result;
  if (
    result !== null &&
    result !== undefined &&
    (typeof result !== "object" || Array.isArray(result))
  ) {
    throw new BankFeedRowUnreadable(t, "last_result");
  }
  return {
    tenantId: text(t, "tenant_id", row.tenant_id),
    linkId: text(t, "link_id", row.link_id),
    connectionId: text(t, "connection_id", row.connection_id),
    bankAccountId: text(t, "bank_account_id", row.bank_account_id),
    providerAccountDigest: text(t, "provider_account_digest", row.provider_account_digest),
    providerAccountSealed: text(t, "provider_account_sealed", row.provider_account_sealed),
    currency: text(t, "currency", row.currency),
    status: member(t, "status", BANK_FEED_LINK_STATUSES, row.status),
    stopReason: optionalText(row.stop_reason),
    syncState: optionalText(row.sync_state),
    syncLeaseUntil: optionalInstant(row.sync_lease_until, "sync_lease_until"),
    lastSyncedAt: optionalInstant(row.last_synced_at, "last_synced_at"),
    lastResult:
      result === null || result === undefined ? null : (result as Record<string, unknown>),
    createdBy: optionalText(row.created_by),
    createdAt: requireIsoInstant(row.created_at, "created_at"),
    updatedAt: requireIsoInstant(row.updated_at, "updated_at"),
    syncIntervalMinutes: optionalInteger(t, "sync_interval_minutes", row.sync_interval_minutes),
  };
}

function optionalInteger(table: string, field: string, value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  throw new BankFeedRowUnreadable(table, field);
}

export function newBankFeedConnectionId(): string {
  return `bfc_${randomBytes(16).toString("hex")}`;
}

export function newBankFeedLinkId(): string {
  return `bfl_${randomBytes(16).toString("hex")}`;
}

export interface BankFeedConnectionInsert {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly provider: BankFeedProviderName;
  readonly status: BankFeedConnectionStatus;
  readonly credentialsSealed: string;
  readonly lookupDigest: string | null;
  readonly createdBy: string | null;
}

export interface BankFeedConnectionPatch {
  readonly status?: BankFeedConnectionStatus;
  readonly credentialsSealed?: string;
  readonly lookupDigest?: string | null;
  readonly consentExpiresAt?: string | null;
  /** Set with a status change; null clears it. */
  readonly statusReason?: string | null;
  readonly consentReconfirmBy?: string | null;
  /** The provider has just stated both consent dates: stamps `consent_stated_at` (ADR-0652). */
  readonly consentStated?: true;
  readonly revocationStatus?: BankFeedRevocationStatus | null;
  readonly revocationAttempts?: number;
  readonly revocationNextAt?: string | null;
  readonly revocationLastError?: string | null;
  /**
   * Applies the patch only while a revocation is still pending (ADR-0631), so an attempt that ends
   * after a person stopped the retries cannot put the credentials back or reopen the retry.
   */
  readonly onlyWhileRevocationPending?: boolean;
}

export interface BankFeedLinkInsert {
  readonly tenantId: string;
  readonly linkId: string;
  readonly connectionId: string;
  readonly bankAccountId: string;
  readonly providerAccountDigest: string;
  readonly providerAccountSealed: string;
  readonly currency: string;
  readonly createdBy: string | null;
}

/** What one sync run leaves on its link when it gives the lease back. */
export interface BankFeedLinkRelease {
  /** The cursor to keep; undefined leaves it as it was. */
  readonly syncState?: string | null;
  readonly lastResult: Readonly<Record<string, unknown>>;
  readonly synced: boolean;
  readonly status?: BankFeedLinkStatus;
  readonly stopReason?: string | null;
}

/** What the service needs of a store, so its tests can hold the rows in memory. */
export interface BankFeedStorePort {
  insertConnection(input: BankFeedConnectionInsert): Promise<BankFeedConnection>;
  connection(tenantId: string, connectionId: string): Promise<BankFeedConnection | null>;
  connections(tenantId: string): Promise<readonly BankFeedConnection[]>;
  connectionByDigest(
    tenantId: string,
    provider: BankFeedProviderName,
    digest: string,
  ): Promise<BankFeedConnection | null>;
  updateConnection(
    tenantId: string,
    connectionId: string,
    patch: BankFeedConnectionPatch,
  ): Promise<BankFeedConnection | null>;
  insertLink(input: BankFeedLinkInsert): Promise<BankFeedLink>;
  link(tenantId: string, linkId: string): Promise<BankFeedLink | null>;
  links(tenantId: string): Promise<readonly BankFeedLink[]>;
  deleteLink(tenantId: string, linkId: string): Promise<boolean>;
  setLinksStatus(
    tenantId: string,
    connectionId: string,
    status: BankFeedLinkStatus,
    stopReason: string | null,
  ): Promise<number>;
  /** Takes the link's sync lease, or null when another run holds it (or the link is gone). */
  claimLink(tenantId: string, linkId: string, leaseMs: number): Promise<BankFeedLink | null>;
  /** Keeps the lease a little longer while a long sync is still writing; false when it was lost. */
  renewLink(tenantId: string, linkId: string, leaseMs: number): Promise<boolean>;
  releaseLink(tenantId: string, linkId: string, release: BankFeedLinkRelease): Promise<void>;
  /**
   * Takes a pending revocation that is due (ADR-0631): moves its next attempt a lease ahead and answers
   * the connection, or null when it is not pending, not yet due, or another run took it first.
   */
  claimRevocation(
    tenantId: string,
    connectionId: string,
    leaseMs: number,
  ): Promise<BankFeedConnection | null>;
  /** Sets the least minutes between scheduled syncs, or null; null when the link is gone. */
  setLinkSyncInterval(
    tenantId: string,
    linkId: string,
    syncIntervalMinutes: number | null,
  ): Promise<BankFeedLink | null>;
}

export class PostgresBankFeedStore implements BankFeedStorePort {
  private readonly conn: PgConnection;
  private readonly schema: string;
  private readonly onUnreadable: UnreadableRowReporter;

  constructor(
    conn: PgConnection,
    opts: { readonly schema?: string; readonly onUnreadable: UnreadableRowReporter },
  ) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.conn = conn;
    this.schema = schema;
    this.onUnreadable = opts.onUnreadable;
  }

  private get connectionsTable(): string {
    return `${this.schema}.bank_feed_connections`;
  }

  private get accountsTable(): string {
    return `${this.schema}.bank_feed_accounts`;
  }

  async insertConnection(input: BankFeedConnectionInsert): Promise<BankFeedConnection> {
    return withTenantContext(this.conn, input.tenantId, async (tx) => {
      const r = await tx.query<BankFeedConnectionRow>(
        `INSERT INTO ${this.connectionsTable}
           (tenant_id, connection_id, provider, status, credentials_sealed, lookup_digest, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING ${CONNECTION_COLUMNS}`,
        [
          input.tenantId,
          input.connectionId,
          input.provider,
          input.status,
          input.credentialsSealed,
          input.lookupDigest,
          input.createdBy,
        ],
      );
      const row = r.rows[0];
      if (row === undefined) throw new Error("connecting the bank feed wrote no row");
      return rowToConnection(row);
    });
  }

  async connection(tenantId: string, connectionId: string): Promise<BankFeedConnection | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<BankFeedConnectionRow>(
        `SELECT ${CONNECTION_COLUMNS} FROM ${this.connectionsTable} WHERE tenant_id = $1 AND connection_id = $2`,
        [tenantId, connectionId],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToConnection(row);
    });
  }

  async connections(tenantId: string): Promise<readonly BankFeedConnection[]> {
    const result = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<BankFeedConnectionRow>(
        `SELECT ${CONNECTION_COLUMNS} FROM ${this.connectionsTable} WHERE tenant_id = $1 ORDER BY created_at, connection_id`,
        [tenantId],
      ),
    );
    return readRows(
      result.rows,
      rowToConnection,
      (r) => textIdentity(r, "connection_id"),
      this.onUnreadable,
    );
  }

  async connectionByDigest(
    tenantId: string,
    provider: BankFeedProviderName,
    digest: string,
  ): Promise<BankFeedConnection | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<BankFeedConnectionRow>(
        `SELECT ${CONNECTION_COLUMNS} FROM ${this.connectionsTable}
         WHERE tenant_id = $1 AND provider = $2 AND lookup_digest = $3 AND status <> 'disabled'
         ORDER BY created_at DESC LIMIT 1`,
        [tenantId, provider, digest],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToConnection(row);
    });
  }

  async updateConnection(
    tenantId: string,
    connectionId: string,
    patch: BankFeedConnectionPatch,
  ): Promise<BankFeedConnection | null> {
    // One statement whatever the patch holds: each column is replaced only when its flag says the
    // patch names it, so a field the patch leaves out keeps its value and a null it names clears it.
    const given = (v: unknown): boolean => v !== undefined;
    const params: unknown[] = [
      tenantId,
      connectionId,
      given(patch.status),
      patch.status ?? null,
      given(patch.credentialsSealed),
      patch.credentialsSealed ?? null,
      given(patch.lookupDigest),
      patch.lookupDigest ?? null,
      given(patch.consentExpiresAt),
      patch.consentExpiresAt ?? null,
      given(patch.statusReason),
      patch.statusReason ?? null,
      given(patch.consentReconfirmBy),
      patch.consentReconfirmBy ?? null,
      given(patch.revocationStatus),
      patch.revocationStatus ?? null,
      given(patch.revocationAttempts),
      patch.revocationAttempts ?? 0,
      given(patch.revocationNextAt),
      patch.revocationNextAt ?? null,
      given(patch.revocationLastError),
      patch.revocationLastError ?? null,
      patch.onlyWhileRevocationPending === true,
      patch.consentStated === true,
    ];
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<BankFeedConnectionRow>(
        `UPDATE ${this.connectionsTable} SET
           status = CASE WHEN $3::boolean THEN $4 ELSE status END,
           status_changed_at = CASE WHEN $3::boolean THEN now() ELSE status_changed_at END,
           credentials_sealed = CASE WHEN $5::boolean THEN $6 ELSE credentials_sealed END,
           lookup_digest = CASE WHEN $7::boolean THEN $8 ELSE lookup_digest END,
           consent_expires_at = CASE WHEN $9::boolean THEN $10::timestamptz ELSE consent_expires_at END,
           status_reason = CASE WHEN $11::boolean THEN $12 ELSE status_reason END,
           consent_reconfirm_by = CASE WHEN $13::boolean THEN $14::timestamptz ELSE consent_reconfirm_by END,
           revocation_status = CASE WHEN $15::boolean THEN $16 ELSE revocation_status END,
           revocation_attempts = CASE WHEN $17::boolean THEN $18::integer ELSE revocation_attempts END,
           revocation_next_at = CASE WHEN $19::boolean THEN $20::timestamptz ELSE revocation_next_at END,
           revocation_last_error = CASE WHEN $21::boolean THEN $22 ELSE revocation_last_error END,
           consent_stated_at = CASE WHEN $24::boolean THEN now() ELSE consent_stated_at END,
           updated_at = now()
         WHERE tenant_id = $1 AND connection_id = $2
           AND (NOT $23::boolean OR revocation_status = 'pending')
         RETURNING ${CONNECTION_COLUMNS}`,
        params,
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToConnection(row);
    });
  }

  async claimRevocation(
    tenantId: string,
    connectionId: string,
    leaseMs: number,
  ): Promise<BankFeedConnection | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      // One conditional statement: two runs that both find the revocation due cannot both take it,
      // and the clock it is due by is the database's, as the link lease's is.
      const r = await tx.query<BankFeedConnectionRow>(
        `UPDATE ${this.connectionsTable}
            SET revocation_next_at = now() + ($3::bigint * interval '1 millisecond'), updated_at = now()
          WHERE tenant_id = $1 AND connection_id = $2 AND revocation_status = 'pending'
            AND revocation_next_at IS NOT NULL AND revocation_next_at <= now()
          RETURNING ${CONNECTION_COLUMNS}`,
        [tenantId, connectionId, leaseMs],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToConnection(row);
    });
  }

  async insertLink(input: BankFeedLinkInsert): Promise<BankFeedLink> {
    try {
      return await withTenantContext(this.conn, input.tenantId, async (tx) => {
        const r = await tx.query<BankFeedAccountRow>(
          `INSERT INTO ${this.accountsTable}
             (tenant_id, link_id, connection_id, bank_account_id, provider_account_digest, provider_account_sealed, currency, status, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8)
           RETURNING ${LINK_COLUMNS}`,
          [
            input.tenantId,
            input.linkId,
            input.connectionId,
            input.bankAccountId,
            input.providerAccountDigest,
            input.providerAccountSealed,
            input.currency,
            input.createdBy,
          ],
        );
        const row = r.rows[0];
        if (row === undefined) throw new Error("linking the bank feed wrote no row");
        return rowToLink(row);
      });
    } catch (err) {
      const e = err as { code?: unknown; constraint?: unknown };
      if (e.code === "23505") {
        throw new BankFeedLinkTaken(
          e.constraint === "bank_feed_accounts_provider_account_key"
            ? "provider_account"
            : "bank_account",
        );
      }
      throw err;
    }
  }

  async link(tenantId: string, linkId: string): Promise<BankFeedLink | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<BankFeedAccountRow>(
        `SELECT ${LINK_COLUMNS} FROM ${this.accountsTable} WHERE tenant_id = $1 AND link_id = $2`,
        [tenantId, linkId],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToLink(row);
    });
  }

  async links(tenantId: string): Promise<readonly BankFeedLink[]> {
    const result = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<BankFeedAccountRow>(
        `SELECT ${LINK_COLUMNS} FROM ${this.accountsTable} WHERE tenant_id = $1 ORDER BY created_at, link_id`,
        [tenantId],
      ),
    );
    return readRows(result.rows, rowToLink, (r) => textIdentity(r, "link_id"), this.onUnreadable);
  }

  async deleteLink(tenantId: string, linkId: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query(
        `DELETE FROM ${this.accountsTable} WHERE tenant_id = $1 AND link_id = $2`,
        [tenantId, linkId],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }

  async setLinksStatus(
    tenantId: string,
    connectionId: string,
    status: BankFeedLinkStatus,
    stopReason: string | null,
  ): Promise<number> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query(
        `UPDATE ${this.accountsTable} SET status = $3, stop_reason = $4, updated_at = now()
         WHERE tenant_id = $1 AND connection_id = $2`,
        [tenantId, connectionId, status, stopReason],
      );
      return r.rowCount ?? 0;
    });
  }

  async claimLink(tenantId: string, linkId: string, leaseMs: number): Promise<BankFeedLink | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<BankFeedAccountRow>(
        `UPDATE ${this.accountsTable}
            SET sync_lease_until = now() + ($3::bigint * interval '1 millisecond')
          WHERE tenant_id = $1 AND link_id = $2 AND (sync_lease_until IS NULL OR sync_lease_until < now())
          RETURNING ${LINK_COLUMNS}`,
        [tenantId, linkId, leaseMs],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToLink(row);
    });
  }

  async renewLink(tenantId: string, linkId: string, leaseMs: number): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query(
        `UPDATE ${this.accountsTable}
            SET sync_lease_until = now() + ($3::bigint * interval '1 millisecond')
          WHERE tenant_id = $1 AND link_id = $2 AND sync_lease_until IS NOT NULL`,
        [tenantId, linkId, leaseMs],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }

  async releaseLink(tenantId: string, linkId: string, release: BankFeedLinkRelease): Promise<void> {
    const params: unknown[] = [
      tenantId,
      linkId,
      JSON.stringify(release.lastResult),
      release.synced,
      release.syncState !== undefined,
      release.syncState ?? null,
      release.status !== undefined,
      release.status ?? null,
      release.stopReason !== undefined,
      release.stopReason ?? null,
    ];
    await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query(
        `UPDATE ${this.accountsTable} SET
           sync_lease_until = NULL,
           last_result = $3::jsonb,
           last_synced_at = CASE WHEN $4::boolean THEN now() ELSE last_synced_at END,
           sync_state = CASE WHEN $5::boolean THEN $6 ELSE sync_state END,
           status = CASE WHEN $7::boolean THEN $8 ELSE status END,
           stop_reason = CASE WHEN $9::boolean THEN $10 ELSE stop_reason END,
           updated_at = now()
         WHERE tenant_id = $1 AND link_id = $2`,
        params,
      ),
    );
  }

  async setLinkSyncInterval(
    tenantId: string,
    linkId: string,
    syncIntervalMinutes: number | null,
  ): Promise<BankFeedLink | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<BankFeedAccountRow>(
        `UPDATE ${this.accountsTable} SET sync_interval_minutes = $3, updated_at = now()
          WHERE tenant_id = $1 AND link_id = $2 RETURNING ${LINK_COLUMNS}`,
        [tenantId, linkId, syncIntervalMinutes],
      );
      const row = r.rows[0];
      return row === undefined ? null : rowToLink(row);
    });
  }
}

/** How long a remembered webhook delivery is kept: longer than either provider's replay window. */
export const BANK_FEED_WEBHOOK_DELIVERY_RETENTION_MS = 24 * 60 * 60 * 1000;
/** How often the receiver sweeps deliveries past their retention, at most. */
export const BANK_FEED_WEBHOOK_SWEEP_EVERY_MS = 10 * 60 * 1000;

/** Remembers which webhook deliveries were acted on (ADR-0619), so a retry or a replay is answered and dropped. */
export interface BankFeedWebhookDeliveryPort {
  /** True when this delivery was not seen before and is now remembered; false for a repeat. */
  rememberOnce(provider: BankFeedWebhookDedupProvider, deliveryDigest: string): Promise<boolean>;
}

/**
 * `meta.bank_feed_webhook_deliveries` (ADR-0619). Platform-wide and without RLS: a delivery is
 * recognised before it is routed to a company, and a row holds only a keyed digest and an instant, so
 * there is no tenant to confine it to. The sweep runs at most every ten minutes, from the receiver
 * itself, so no scheduler is needed for a table only the receiver writes.
 */
export class PostgresBankFeedWebhookDeliveries implements BankFeedWebhookDeliveryPort {
  private readonly conn: PgConnection;
  private readonly schema: string;
  private readonly now: () => Date;
  private lastSweep = 0;

  constructor(
    conn: PgConnection,
    opts: { readonly schema?: string; readonly now?: () => Date } = {},
  ) {
    const schema = opts.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.conn = conn;
    this.schema = schema;
    this.now = opts.now ?? (() => new Date());
  }

  private get table(): string {
    return `${this.schema}.bank_feed_webhook_deliveries`;
  }

  async rememberOnce(
    provider: BankFeedWebhookDedupProvider,
    deliveryDigest: string,
  ): Promise<boolean> {
    if (!/^[0-9a-f]{64}$/.test(deliveryDigest))
      throw new Error("a delivery digest is 64 hex digits");
    const at = this.now().getTime();
    if (at - this.lastSweep >= BANK_FEED_WEBHOOK_SWEEP_EVERY_MS) {
      this.lastSweep = at;
      // The sweep only bounds the table's size: a failed one is retried at the next sweep and must
      // not turn this delivery into a refusal.
      await this.conn
        .query(`DELETE FROM ${this.table} WHERE received_at < $1::timestamptz`, [
          new Date(at - BANK_FEED_WEBHOOK_DELIVERY_RETENTION_MS).toISOString(),
        ])
        .catch(() => undefined);
    }
    const r = await this.conn.query(
      `INSERT INTO ${this.table} (provider, delivery_digest) VALUES ($1, $2)
       ON CONFLICT (provider, delivery_digest) DO NOTHING`,
      [provider, deliveryDigest],
    );
    return (r.rowCount ?? 0) > 0;
  }
}
