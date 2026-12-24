import type { PgConnection } from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

import {
  EMAIL_IDENTITY_STATUSES,
  EMAIL_SENDER_MODES,
  SMS_SENDER_MODES,
  type EmailIdentityStatus,
  type EmailSenderMode,
  type MessageSenderConfig,
  type SmsSenderMode,
} from "./message-sender-model.js";

/**
 * `meta.tenant_message_senders` (ADR-0587): one row per company saying where its notices come from.
 *
 * Every statement runs under the row's own tenant context, because the table's only policy is tenant
 * isolation and an unscoped statement matches nothing with no error (ADR-0389). The platform
 * operator's number assignment is no exception: it names the company it assigns to, so it runs under
 * that company's context rather than under a platform grant (ADR-0333's *the scope is a fact about
 * the row*).
 *
 * A row is created on first change and never deleted by these routes; "back to the platform" is a
 * mode, so the trail of what a company configured survives in `revision` and the audit log.
 */

export class SenderDomainClaimed extends Error {
  constructor() {
    super("another company has already claimed this domain");
    this.name = "SenderDomainClaimed";
  }
}

export class SenderNumberAssignedElsewhere extends Error {
  constructor() {
    super("this number is already assigned to another company");
    this.name = "SenderNumberAssignedElsewhere";
  }
}

interface SenderRow {
  readonly tenant_id: unknown;
  readonly email_mode: unknown;
  readonly email_domain: unknown;
  readonly email_from_address: unknown;
  readonly email_from_name: unknown;
  readonly email_reply_to: unknown;
  readonly email_identity_status: unknown;
  readonly email_dkim_tokens: unknown;
  readonly email_claimed_at: unknown;
  readonly email_checked_at: unknown;
  readonly sms_mode: unknown;
  readonly sms_assigned_number: unknown;
  readonly sms_subaccount_sid: unknown;
  readonly sms_subaccount_token_sealed: unknown;
  readonly sms_subaccount_from_number: unknown;
  readonly sms_subaccount_checked_at: unknown;
  readonly revision: unknown;
  readonly updated_by: unknown;
  readonly updated_at: unknown;
}

const COLUMNS =
  "tenant_id, email_mode, email_domain, email_from_address, email_from_name, email_reply_to, " +
  "email_identity_status, email_dkim_tokens, email_claimed_at, email_checked_at, sms_mode, " +
  "sms_assigned_number, sms_subaccount_sid, sms_subaccount_token_sealed, sms_subaccount_from_number, " +
  "sms_subaccount_checked_at, revision, updated_by, updated_at";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

function str(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function instant(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : typeof v === "string" ? new Date(v) : null;
  if (d === null || Number.isNaN(d.getTime()))
    throw new Error("a timestamp column is not an instant");
  return d.toISOString();
}

function oneOf<T extends string>(v: unknown, set: readonly T[], column: string): T {
  if (typeof v === "string" && (set as readonly string[]).includes(v)) return v as T;
  throw new Error(`${column} holds a value this binary does not recognise`);
}

function tokensOf(v: unknown): readonly string[] {
  if (v === null || v === undefined) return [];
  const arr: unknown = typeof v === "string" ? JSON.parse(v) : v;
  if (!Array.isArray(arr) || arr.some((t) => typeof t !== "string"))
    throw new Error("email_dkim_tokens is not a list of strings");
  return arr as string[];
}

/**
 * A row the contract refuses throws, naming the column and never a value: this is a single-row read
 * the drain and the console both act on, so a row that cannot be represented must not be served past
 * (ADR-0289), and a sealed token or an address in an error message would end up in a log line.
 */
export function rowToSenderConfig(row: SenderRow): MessageSenderConfig {
  const tenantId = str(row.tenant_id);
  if (tenantId === null) throw new Error("tenant_id is empty");
  const status = row.email_identity_status;
  const revision = Number(row.revision);
  if (!Number.isInteger(revision) || revision < 1)
    throw new Error("revision is not a positive integer");
  return {
    tenantId,
    emailMode: oneOf(row.email_mode, EMAIL_SENDER_MODES, "email_mode"),
    emailDomain: str(row.email_domain),
    emailFromAddress: str(row.email_from_address),
    emailFromName: str(row.email_from_name),
    emailReplyTo: str(row.email_reply_to),
    emailIdentityStatus:
      status === null || status === undefined
        ? null
        : oneOf(status, EMAIL_IDENTITY_STATUSES, "email_identity_status"),
    emailDkimTokens: tokensOf(row.email_dkim_tokens),
    emailClaimedAt: instant(row.email_claimed_at),
    emailCheckedAt: instant(row.email_checked_at),
    smsMode: oneOf(row.sms_mode, SMS_SENDER_MODES, "sms_mode"),
    smsAssignedNumber: str(row.sms_assigned_number),
    smsSubaccountSid: str(row.sms_subaccount_sid),
    smsSubaccountTokenSealed: str(row.sms_subaccount_token_sealed),
    smsSubaccountFromNumber: str(row.sms_subaccount_from_number),
    smsSubaccountCheckedAt: instant(row.sms_subaccount_checked_at),
    revision,
    updatedBy: str(row.updated_by),
    updatedAt: instant(row.updated_at) ?? new Date(0).toISOString(),
  };
}

function uniqueViolationOn(err: unknown, constraint: string): boolean {
  if (typeof err !== "object" || err === null) return false;
  const e = err as { readonly code?: unknown; readonly constraint?: unknown };
  return e.code === "23505" && e.constraint === constraint;
}

const DOMAIN_INDEX = "idx_tenant_message_senders_email_domain";
const NUMBER_INDEX = "idx_tenant_message_senders_assigned_number";

export interface EmailDomainClaim {
  readonly emailDomain: string;
  readonly emailFromAddress: string;
  readonly emailFromName: string | null;
  readonly emailReplyTo: string | null;
  readonly updatedBy: string;
}

export interface EmailFromUpdate {
  readonly emailFromAddress: string;
  readonly emailFromName: string | null;
  readonly emailReplyTo: string | null;
  readonly updatedBy: string;
}

export interface EmailIdentityObservation {
  readonly emailDomain: string;
  readonly emailIdentityStatus: EmailIdentityStatus;
  readonly emailDkimTokens: readonly string[];
}

export interface SubaccountConfig {
  readonly smsSubaccountSid: string;
  readonly smsSubaccountTokenSealed: string;
  readonly smsSubaccountFromNumber: string;
  readonly updatedBy: string;
}

export interface MessageSenderStoreOptions {
  readonly schema?: string;
}

export class PostgresMessageSenderStore {
  private readonly table: string;

  constructor(
    private readonly conn: PgConnection,
    options: MessageSenderStoreOptions = {},
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.table = `"${schema}"."tenant_message_senders"`;
  }

  async get(tenantId: string): Promise<MessageSenderConfig | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => this.read(tx, tenantId));
  }

  private async read(tx: PgConnection, tenantId: string): Promise<MessageSenderConfig | null> {
    const r = await tx.query<SenderRow>(
      `SELECT ${COLUMNS} FROM ${this.table} WHERE tenant_id = $1::uuid`,
      [tenantId],
    );
    const row = r.rows[0];
    return row === undefined ? null : rowToSenderConfig(row);
  }

  private async ensureRow(tx: PgConnection, tenantId: string): Promise<void> {
    await tx.query(
      `INSERT INTO ${this.table} (tenant_id) VALUES ($1::uuid) ON CONFLICT (tenant_id) DO NOTHING`,
      [tenantId],
    );
  }

  /**
   * Claims a domain for the company and provisions its SES identity **in the same transaction**: the
   * row reserves the domain (the unique index decides a race between two companies), and `provision`
   * is called before commit, so an identity SES refused to create leaves no claim behind. The one
   * window that is not closed is SES having created the identity and the commit then failing, which
   * leaves an identity with no claim; claiming again answers SES's "already exists", which the route
   * refuses by name rather than adopting an identity nobody proved.
   */
  async claimDomain(
    tenantId: string,
    claim: EmailDomainClaim,
    provision: () => Promise<{
      readonly status: EmailIdentityStatus;
      readonly tokens: readonly string[];
    }>,
  ): Promise<MessageSenderConfig> {
    try {
      return await withTenantContext(this.conn, tenantId, async (tx) => {
        await this.ensureRow(tx, tenantId);
        await tx.query(
          `UPDATE ${this.table} SET email_domain = $2, email_from_address = $3, email_from_name = $4, email_reply_to = $5,` +
            " email_identity_status = NULL, email_dkim_tokens = NULL, email_claimed_at = now(), email_checked_at = NULL," +
            " email_mode = 'platform', updated_by = $6, revision = revision + 1, updated_at = now()" +
            " WHERE tenant_id = $1::uuid",
          [
            tenantId,
            claim.emailDomain,
            claim.emailFromAddress,
            claim.emailFromName,
            claim.emailReplyTo,
            claim.updatedBy,
          ],
        );
        const provisioned = await provision();
        const observed: EmailIdentityObservation = {
          emailDomain: claim.emailDomain,
          emailIdentityStatus: provisioned.status,
          emailDkimTokens: provisioned.tokens,
        };
        await this.writeObservation(tx, tenantId, observed);
        const after = await this.read(tx, tenantId);
        if (after === null) throw new Error("the claimed row is not readable");
        return after;
      });
    } catch (err) {
      if (uniqueViolationOn(err, DOMAIN_INDEX)) throw new SenderDomainClaimed();
      throw err;
    }
  }

  async updateEmailFrom(
    tenantId: string,
    update: EmailFromUpdate,
  ): Promise<MessageSenderConfig | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query(
        `UPDATE ${this.table} SET email_from_address = $2, email_from_name = $3, email_reply_to = $4, updated_by = $5,` +
          " revision = revision + 1, updated_at = now() WHERE tenant_id = $1::uuid AND email_domain IS NOT NULL",
        [
          tenantId,
          update.emailFromAddress,
          update.emailFromName,
          update.emailReplyTo,
          update.updatedBy,
        ],
      );
      return (r.rowCount ?? 0) === 0 ? null : this.read(tx, tenantId);
    });
  }

  private async writeObservation(
    tx: PgConnection,
    tenantId: string,
    observed: EmailIdentityObservation,
  ): Promise<number> {
    const r = await tx.query(
      `UPDATE ${this.table} SET email_identity_status = $3, email_dkim_tokens = $4::jsonb, email_checked_at = now()` +
        " WHERE tenant_id = $1::uuid AND email_domain = $2",
      [
        tenantId,
        observed.emailDomain,
        observed.emailIdentityStatus,
        JSON.stringify(observed.emailDkimTokens),
      ],
    );
    return r.rowCount ?? 0;
  }

  /**
   * Records what SES said about the domain, only while the company still claims that domain. Not a
   * revision: an observation is not a change anybody made. A domain that stopped being verified while
   * the company sends from it leaves `email_mode` alone on purpose — the drain then refuses to send
   * rather than falling back to the platform's address (ADR-0587).
   */
  async recordIdentityStatus(
    tenantId: string,
    observed: EmailIdentityObservation,
  ): Promise<MessageSenderConfig | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const n = await this.writeObservation(tx, tenantId, observed);
      return n === 0 ? null : this.read(tx, tenantId);
    });
  }

  /**
   * Gives the domain up: the email fields cleared and the mode back to the platform, and `release`
   * (deleting the SES identity) called before commit, so a domain whose identity could not be deleted
   * stays claimed rather than leaving a verified identity another company could inherit.
   */
  async releaseDomain(
    tenantId: string,
    updatedBy: string,
    release: (domain: string) => Promise<void>,
  ): Promise<MessageSenderConfig | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const before = await this.read(tx, tenantId);
      if (before === null || before.emailDomain === null) return null;
      await tx.query(
        `UPDATE ${this.table} SET email_mode = 'platform', email_domain = NULL, email_from_address = NULL, email_from_name = NULL,` +
          " email_reply_to = NULL, email_identity_status = NULL, email_dkim_tokens = NULL, email_claimed_at = NULL," +
          " email_checked_at = NULL, updated_by = $2, revision = revision + 1, updated_at = now() WHERE tenant_id = $1::uuid",
        [tenantId, updatedBy],
      );
      await release(before.emailDomain);
      return this.read(tx, tenantId);
    });
  }

  /**
   * Chooses where email comes from. `own_domain` lands only while the identity is verified, decided in
   * the statement's own predicate so a concurrent release or a failed check cannot be raced past.
   * `null` when the predicate refused (no row, no domain, or not verified).
   */
  async setEmailMode(
    tenantId: string,
    change: { readonly emailMode: EmailSenderMode; readonly updatedBy: string },
  ): Promise<MessageSenderConfig | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await this.ensureRow(tx, tenantId);
      const r = await tx.query(
        `UPDATE ${this.table} SET email_mode = $2, updated_by = $3, revision = revision + 1, updated_at = now()` +
          " WHERE tenant_id = $1::uuid AND ($2 = 'platform' OR (email_domain IS NOT NULL AND email_identity_status = 'verified'))",
        [tenantId, change.emailMode, change.updatedBy],
      );
      return (r.rowCount ?? 0) === 0 ? null : this.read(tx, tenantId);
    });
  }

  async setSubaccount(tenantId: string, sub: SubaccountConfig): Promise<MessageSenderConfig> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await this.ensureRow(tx, tenantId);
      await tx.query(
        `UPDATE ${this.table} SET sms_subaccount_sid = $2, sms_subaccount_token_sealed = $3, sms_subaccount_from_number = $4,` +
          " sms_subaccount_checked_at = now(), updated_by = $5, revision = revision + 1, updated_at = now() WHERE tenant_id = $1::uuid",
        [
          tenantId,
          sub.smsSubaccountSid,
          sub.smsSubaccountTokenSealed,
          sub.smsSubaccountFromNumber,
          sub.updatedBy,
        ],
      );
      const after = await this.read(tx, tenantId);
      if (after === null) throw new Error("the subaccount row is not readable");
      return after;
    });
  }

  /** Removes the subaccount and its sealed token; a company sending through it goes back to the platform. */
  async clearSubaccount(tenantId: string, updatedBy: string): Promise<MessageSenderConfig | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const r = await tx.query(
        `UPDATE ${this.table} SET sms_subaccount_sid = NULL, sms_subaccount_token_sealed = NULL, sms_subaccount_from_number = NULL,` +
          " sms_subaccount_checked_at = NULL, sms_mode = CASE WHEN sms_mode = 'subaccount' THEN 'platform' ELSE sms_mode END," +
          " updated_by = $2, revision = revision + 1, updated_at = now() WHERE tenant_id = $1::uuid AND sms_subaccount_sid IS NOT NULL",
        [tenantId, updatedBy],
      );
      return (r.rowCount ?? 0) === 0 ? null : this.read(tx, tenantId);
    });
  }

  /** Chooses where SMS comes from; the mode lands only when what it names is configured. */
  async setSmsMode(
    tenantId: string,
    change: { readonly smsMode: SmsSenderMode; readonly updatedBy: string },
  ): Promise<MessageSenderConfig | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await this.ensureRow(tx, tenantId);
      const r = await tx.query(
        `UPDATE ${this.table} SET sms_mode = $2, updated_by = $3, revision = revision + 1, updated_at = now()` +
          " WHERE tenant_id = $1::uuid AND ($2 = 'platform' OR ($2 = 'assigned_number' AND sms_assigned_number IS NOT NULL)" +
          " OR ($2 = 'subaccount' AND sms_subaccount_sid IS NOT NULL))",
        [tenantId, change.smsMode, change.updatedBy],
      );
      return (r.rowCount ?? 0) === 0 ? null : this.read(tx, tenantId);
    });
  }

  /**
   * The platform operator assigns one of the platform account's numbers to a company, or takes it
   * back (`null`), which moves a company sending from it back to the platform's default.
   */
  async assignNumber(
    tenantId: string,
    change: { readonly smsAssignedNumber: string | null; readonly updatedBy: string },
  ): Promise<MessageSenderConfig> {
    try {
      return await withTenantContext(this.conn, tenantId, async (tx) => {
        await this.ensureRow(tx, tenantId);
        await tx.query(
          `UPDATE ${this.table} SET sms_assigned_number = $2,` +
            " sms_mode = CASE WHEN $2::text IS NULL AND sms_mode = 'assigned_number' THEN 'platform' ELSE sms_mode END," +
            " updated_by = $3, revision = revision + 1, updated_at = now() WHERE tenant_id = $1::uuid",
          [tenantId, change.smsAssignedNumber, change.updatedBy],
        );
        const after = await this.read(tx, tenantId);
        if (after === null) throw new Error("the assigned row is not readable");
        return after;
      });
    } catch (err) {
      if (uniqueViolationOn(err, NUMBER_INDEX)) throw new SenderNumberAssignedElsewhere();
      throw err;
    }
  }
}
