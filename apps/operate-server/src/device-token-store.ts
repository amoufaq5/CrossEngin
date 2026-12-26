import {
  readRows,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { isNativePushProvider, type NativePushProvider } from "@crossengin/notification-providers";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

/**
 * Where a person's phone apps wait for push notifications (ADR-0624):
 * `meta.notification_device_tokens`, one row per device token a signed-in app registered, per tenant.
 *
 * The shape is the Web Push subscription store's (ADR-0579) with a device token in place of a browser
 * subscription, and the same three rules:
 *
 * - **Every statement runs under the row's own tenant context**, because the table's only policy is
 *   tenant isolation and an unscoped statement matches nothing with no error (ADR-0389).
 * - **A token is unique per tenant and provider**, and registering one a different person holds moves
 *   it to the caller: a phone handed on follows whoever signed in on it last, which is the direction
 *   that discloses nothing to the previous holder. The previous holder is told (ADR-0633): the move
 *   hands the caller's hook the transaction it happened in, so the notice commits with it or not at
 *   all.
 * - **A person keeps at most `MAX_DEVICE_TOKENS_PER_PERSON`**, the least recently refreshed removed
 *   first, because the drain sends to every row and an unbounded list is an unbounded fan-out.
 *
 * Tokens are stored as the app hands them over, unsealed: a push service accepts a message for a
 * token only under this deployment's provider credential, which lives in the environment.
 */

export interface DeviceTokenRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly userId: string;
  readonly provider: NativePushProvider;
  readonly token: string;
  readonly label: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface DeviceTokenInput {
  readonly provider: NativePushProvider;
  readonly token: string;
  readonly label: string | null;
}

export const DEVICE_REGISTER_OUTCOMES = [
  /** A device not seen before in this tenant. */
  "registered",
  /** The same token again — its label refreshed, and its owner set to the caller. */
  "refreshed",
] as const;
export type DeviceRegisterOutcome = (typeof DEVICE_REGISTER_OUTCOMES)[number];

export interface DeviceRegisterResult {
  readonly outcome: DeviceRegisterOutcome;
  /** How many of the caller's oldest tokens were removed to stay within the limit. */
  readonly evicted: number;
  /**
   * Whether the token was registered to a different person until this call. Not said to the caller
   * (the route answers `refreshed` either way); it is what the takeover hook was called for.
   */
  readonly movedFromAnotherPerson: boolean;
}

/** A token that was registered to someone else in the tenant until this registration (ADR-0633). */
export interface DeviceTokenMove {
  readonly tenantId: string;
  /** The device row's id, which the move keeps. */
  readonly deviceId: string;
  readonly provider: NativePushProvider;
  readonly token: string;
  /** The person it was registered to; never told to the caller. */
  readonly previousUserId: string;
}

/**
 * Called inside the registration's transaction when the token moves from another person, with that
 * transaction — so whatever it records commits with the move, and a throw rolls the move back.
 */
export type DeviceTokenTakeoverHook = (tx: PgConnection, move: DeviceTokenMove) => Promise<void>;

/**
 * Prepares a takeover hook for one tenant **before** the registration's transaction opens (ADR-0641):
 * whatever the hook needs from the pool (the tenant's notice language, for the email copy) is read
 * here, because a read on the pool inside the held transaction is ADR-0422's deadlock. The hook it
 * answers then does no I/O but on the transaction it is handed.
 */
export type DeviceTokenTakeoverPreparer = (tenantId: string) => Promise<DeviceTokenTakeoverHook>;

/**
 * A registration that raced removals of the same token twice in one transaction (ADR-0641): the
 * insert found a row, the row was gone by the time it was read, twice. Nothing was written. A fresh
 * attempt normally settles it, so the route retries before answering.
 */
export class DeviceTokenContended extends Error {
  constructor() {
    super("the device token could not be settled against concurrent removals");
    this.name = "DeviceTokenContended";
  }
}

/** The most phone apps one person keeps registered in one tenant (Web Push's limit, ADR-0579). */
export const MAX_DEVICE_TOKENS_PER_PERSON = 10;

/** What the drain's sender reads and writes. `PostgresDeviceTokenStore` satisfies it. */
export interface DeviceTokenSource {
  listFor(
    tenantId: string,
    userId: string,
    provider: NativePushProvider,
  ): Promise<readonly DeviceTokenRecord[]>;
  /** Removes one token the provider reported gone; `true` when a row was removed. */
  removeInvalid(tenantId: string, id: string, token: string): Promise<boolean>;
}

/** What the person's own routes read and write. */
export interface OwnDeviceTokenStore {
  listFor(
    tenantId: string,
    userId: string,
    provider: NativePushProvider,
  ): Promise<readonly DeviceTokenRecord[]>;
  register(
    tenantId: string,
    userId: string,
    input: DeviceTokenInput,
    onTakenOver?: DeviceTokenTakeoverHook,
  ): Promise<DeviceRegisterResult>;
  /** Removes the caller's own row for a token; `true` when one was removed. */
  remove(
    tenantId: string,
    userId: string,
    provider: NativePushProvider,
    token: string,
  ): Promise<boolean>;
  /**
   * Removes the caller's own row by its id — what the console's device list sends, since a listing
   * shows only a token's last characters (ADR-0633). `null` when no row of the caller's has that id;
   * otherwise the provider of the row removed, for the audit row.
   */
  removeById(tenantId: string, userId: string, id: string): Promise<NativePushProvider | null>;
}

export interface DeviceTokenStoreOptions {
  readonly schema?: string;
  /** Required: a row this read cannot represent is reported, never silently dropped (ADR-0373). */
  readonly onUnreadable: UnreadableRowReporter;
  readonly maxPerPerson?: number;
}

interface DeviceTokenRow {
  readonly id: unknown;
  readonly tenant_id: unknown;
  readonly user_id: unknown;
  readonly provider: unknown;
  readonly token: unknown;
  readonly label: unknown;
  readonly created_at: unknown;
  readonly updated_at: unknown;
}

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;
const COLUMNS = "id, tenant_id, user_id, provider, token, label, created_at, updated_at";

function text(row: DeviceTokenRow, column: keyof DeviceTokenRow): string {
  const value = row[column];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`${column} is not a non-empty string`);
  }
  return value;
}

function instant(row: DeviceTokenRow, column: "created_at" | "updated_at"): string {
  const value = row[column];
  const date = value instanceof Date ? value : typeof value === "string" ? new Date(value) : null;
  if (date === null || Number.isNaN(date.getTime())) throw new Error(`${column} is not an instant`);
  return date.toISOString();
}

function rowToDeviceToken(row: DeviceTokenRow): DeviceTokenRecord {
  const provider = text(row, "provider");
  if (!isNativePushProvider(provider)) throw new Error("provider is not a native push provider");
  const label = row.label;
  if (label !== null && label !== undefined && typeof label !== "string") {
    throw new Error("label is not a string");
  }
  return {
    id: text(row, "id"),
    tenantId: text(row, "tenant_id"),
    userId: text(row, "user_id"),
    provider,
    token: text(row, "token"),
    label: typeof label === "string" && label.length > 0 ? label : null,
    createdAt: instant(row, "created_at"),
    updatedAt: instant(row, "updated_at"),
  };
}

export class PostgresDeviceTokenStore implements OwnDeviceTokenStore, DeviceTokenSource {
  private readonly table: string;
  private readonly onUnreadable: UnreadableRowReporter;
  private readonly maxPerPerson: number;

  constructor(
    private readonly conn: PgConnection,
    options: DeviceTokenStoreOptions,
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.table = `"${schema}"."notification_device_tokens"`;
    this.onUnreadable = options.onUnreadable;
    this.maxPerPerson = options.maxPerPerson ?? MAX_DEVICE_TOKENS_PER_PERSON;
  }

  async listFor(
    tenantId: string,
    userId: string,
    provider: NativePushProvider,
  ): Promise<readonly DeviceTokenRecord[]> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<DeviceTokenRow>(
        `SELECT ${COLUMNS} FROM ${this.table} WHERE tenant_id = $1::uuid AND user_id = $2::uuid AND provider = $3` +
          " ORDER BY updated_at DESC, id DESC",
        [tenantId, userId, provider],
      );
      return readRows(
        r.rows,
        rowToDeviceToken,
        (row) => textIdentity(row, "id"),
        this.onUnreadable,
      );
    });
  }

  /**
   * Records one device for the caller.
   *
   * The insert is `ON CONFLICT DO NOTHING`, and only when it inserts nothing is the existing row read
   * `FOR UPDATE` and then updated — so the person the token belonged to is known before the update,
   * which a single upsert cannot say (`RETURNING` answers with the new row, and Postgres 16 has no
   * `RETURNING OLD`). Under READ COMMITTED the `DO NOTHING` waits for a concurrent insert of the same
   * token to commit, and the following read is a new snapshot that sees it, so a takeover racing a
   * first registration is still seen. If the row vanished between the two (a concurrent removal), the
   * token is inserted again; that answers `registered`, which is what it now is.
   *
   * The eviction runs in the same transaction, so the limit holds against an app registering on two
   * threads at once. The limit is over every provider the person holds, because each row is a
   * destination the drain may reach.
   */
  async register(
    tenantId: string,
    userId: string,
    input: DeviceTokenInput,
    onTakenOver?: DeviceTokenTakeoverHook,
  ): Promise<DeviceRegisterResult> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      let outcome: DeviceRegisterOutcome = "registered";
      let movedFromAnotherPerson = false;
      let settled = false;
      for (let attempt = 0; attempt < 2 && !settled; attempt += 1) {
        const inserted = await tx.query<{ readonly id: unknown }>(
          `INSERT INTO ${this.table} (tenant_id, user_id, provider, token, label)` +
            " VALUES ($1::uuid, $2::uuid, $3, $4, $5)" +
            " ON CONFLICT (tenant_id, provider, token) DO NOTHING RETURNING id",
          [tenantId, userId, input.provider, input.token, input.label],
        );
        if (inserted.rows.length > 0) {
          settled = true;
          break;
        }
        const held = await tx.query<{ readonly id: unknown; readonly user_id: unknown }>(
          `SELECT id, user_id FROM ${this.table}` +
            " WHERE tenant_id = $1::uuid AND provider = $2 AND token = $3 FOR UPDATE",
          [tenantId, input.provider, input.token],
        );
        const row = held.rows[0];
        if (row === undefined) continue;
        const deviceId = String(row.id);
        const previousUserId = String(row.user_id).toLowerCase();
        await tx.query(
          `UPDATE ${this.table} SET user_id = $2::uuid, label = $3, updated_at = now()` +
            " WHERE tenant_id = $1::uuid AND id = $4::uuid",
          [tenantId, userId, input.label, deviceId],
        );
        outcome = "refreshed";
        settled = true;
        if (previousUserId !== userId.toLowerCase()) {
          movedFromAnotherPerson = true;
          if (onTakenOver !== undefined) {
            await onTakenOver(tx, {
              tenantId,
              deviceId,
              provider: input.provider,
              token: input.token,
              previousUserId,
            });
          }
        }
      }
      // Twice inserted nothing and twice found no row: removals racing this registration. Saying
      // `registered` here would claim a row that is not there.
      if (!settled) throw new DeviceTokenContended();
      const evicted = await tx.query(
        `DELETE FROM ${this.table} WHERE tenant_id = $1::uuid AND user_id = $2::uuid AND id NOT IN (` +
          `SELECT id FROM ${this.table} WHERE tenant_id = $1::uuid AND user_id = $2::uuid` +
          " ORDER BY updated_at DESC, id DESC LIMIT $3)",
        [tenantId, userId, this.maxPerPerson],
      );
      return { outcome, evicted: evicted.rowCount ?? 0, movedFromAnotherPerson };
    });
  }

  async removeById(
    tenantId: string,
    userId: string,
    id: string,
  ): Promise<NativePushProvider | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query<{ readonly provider: unknown }>(
        `DELETE FROM ${this.table} WHERE tenant_id = $1::uuid AND user_id = $2::uuid AND id = $3::uuid` +
          " RETURNING provider",
        [tenantId, userId, id],
      );
      const provider = r.rows[0]?.provider;
      return typeof provider === "string" && isNativePushProvider(provider) ? provider : null;
    });
  }

  async remove(
    tenantId: string,
    userId: string,
    provider: NativePushProvider,
    token: string,
  ): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query(
        `DELETE FROM ${this.table} WHERE tenant_id = $1::uuid AND user_id = $2::uuid AND provider = $3 AND token = $4`,
        [tenantId, userId, provider, token],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }

  /**
   * The token is in the predicate beside the id so a removal never acts on an answer about a
   * different token — the same guard Web Push's `removeGone` carries.
   */
  async removeInvalid(tenantId: string, id: string, token: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query(
        `DELETE FROM ${this.table} WHERE tenant_id = $1::uuid AND id = $2::uuid AND token = $3`,
        [tenantId, id, token],
      );
      return (r.rowCount ?? 0) > 0;
    });
  }
}
