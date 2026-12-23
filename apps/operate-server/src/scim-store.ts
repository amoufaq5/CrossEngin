import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import {
  isoInstant,
  readRows,
  requireIsoInstant,
  textIdentity,
  type PgConnection,
  type UnreadableRowReporter,
} from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

import type { MembershipRecord, MembershipStatus, PostgresUserStore } from "./platform-users.js";
import type { ScimDesired, ScimMember, ScimUserFilter } from "./scim-protocol.js";

/**
 * The Postgres half of SCIM provisioning (ADR-0575): a company's connection (its token digest and
 * default role) and the link between a member and the identity provider that manages them.
 *
 * ## The token
 *
 * `ces_<tenant uuid>_<secret>`, the secret 32 random bytes — ADR-0501's agent token, for its reasons:
 * the token names its own tenant, so the lookup runs under that tenant's row-level context and the
 * table needs no cross-tenant read arm; the stored value is the SHA-256 of the **whole** token, so a
 * secret cannot be moved onto another tenant's id; and a plain digest rather than a password hash,
 * because the input is uniformly random and the check runs on every request a provider makes.
 */

export const SCIM_TOKEN_PREFIX = "ces_";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const TOKEN_RE = new RegExp(`^${SCIM_TOKEN_PREFIX}(${UUID})_([A-Za-z0-9_-]{43})$`);
const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

export function scimTokenDigest(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function mintScimToken(tenantId: string): { readonly token: string; readonly sha256: string } {
  const token = `${SCIM_TOKEN_PREFIX}${tenantId.toLowerCase()}_${randomBytes(32).toString("base64url")}`;
  return { token, sha256: scimTokenDigest(token) };
}

/** The tenant a token names, or `null` when it is not a well-formed SCIM token. */
export function parseScimToken(token: string): { readonly tenantId: string } | null {
  const m = TOKEN_RE.exec(token);
  return m === null ? null : { tenantId: m[1] as string };
}

/** A constant-time comparison of two hex digests of equal length. */
export function digestsEqual(a: string, b: string): boolean {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === 32 && y.length === 32 && timingSafeEqual(x, y);
}

export interface ScimConnection {
  readonly id: string;
  readonly tenantId: string;
  readonly tokenSha256: string | null;
  readonly tokenIssuedAt: string | null;
  readonly tokenRevokedAt: string | null;
  readonly defaultRole: string;
  readonly lastUsedAt: string | null;
  readonly createdBy: string;
  readonly updatedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const CONNECTION_COLUMNS =
  "id, tenant_id, token_sha256, token_issued_at, token_revoked_at, default_role, last_used_at," +
  " created_by, updated_by, created_at, updated_at";

/** Thrown when a write meets another holder of a unique value; the route answers 409 `uniqueness`. */
export class ScimUniquenessConflict extends Error {
  constructor(
    readonly field: "userName" | "email",
    message: string,
  ) {
    super(message);
    this.name = "ScimUniquenessConflict";
  }
}

/**
 * The write a provisioning act performs, in one transaction under the tenant's context: the user row
 * (created, or its address and name changed), the membership (granted or moved) and the link.
 */
export type ScimWritePlan =
  | {
      readonly kind: "create_user";
      readonly desired: ScimDesired;
      readonly role: string;
    }
  | {
      readonly kind: "adopt";
      readonly userId: string;
      readonly desired: ScimDesired;
      /** Grant a membership in this tenant (the person had none here), with this role. */
      readonly grantRole: string | null;
      /** Rewrite the person's address and name, which only a company owning the row may do. */
      readonly writeUserFields: boolean;
    }
  | { readonly kind: "deprovision"; readonly userId: string };

export interface PostgresScimStoreOptions {
  readonly schema?: string;
  readonly onUnreadable?: UnreadableRowReporter;
}

function pgCode(err: unknown): string | null {
  return typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : null;
}

function constraintOf(err: unknown): string {
  if (typeof err !== "object" || err === null) return "";
  const constraint = (err as { constraint?: unknown }).constraint;
  // node-postgres sets `constraint` to the constraint's name, a string; anything else names none.
  return typeof constraint === "string" ? constraint : "";
}

function nullableText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  // Text columns come back as strings; a Date (timestamptz) or a number is rendered as itself, and an
  // object — which no column this reads holds — as JSON rather than "[object Object]".
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

/** The later of the instants that can move a member's SCIM view, so `meta.lastModified` moves with it. */
function latest(...instants: (string | null)[]): string {
  return instants.filter((i): i is string => i !== null).sort().at(-1) ?? new Date(0).toISOString();
}

export class PostgresScimStore {
  private readonly connections: string;
  private readonly links: string;
  private readonly users: string;
  private readonly memberships: string;
  private readonly onUnreadable: UnreadableRowReporter;

  constructor(
    private readonly conn: PgConnection,
    private readonly userStore: Pick<
      PostgresUserStore,
      "provisionWithin" | "grantMembershipWithin" | "transitionMembershipStatusWithin" | "membershipFor"
    >,
    options: PostgresScimStoreOptions = {},
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema)) throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.connections = `${schema}.scim_connections`;
    this.links = `${schema}.scim_users`;
    this.users = `${schema}.users`;
    this.memberships = `${schema}.user_tenant_membership`;
    this.onUnreadable = options.onUnreadable ?? (() => undefined);
  }

  private rowToConnection(row: Record<string, unknown>): ScimConnection {
    return {
      id: String(row["id"]),
      tenantId: String(row["tenant_id"]),
      tokenSha256: nullableText(row["token_sha256"]),
      tokenIssuedAt: isoInstant(row["token_issued_at"]),
      tokenRevokedAt: isoInstant(row["token_revoked_at"]),
      defaultRole: String(row["default_role"]),
      lastUsedAt: isoInstant(row["last_used_at"]),
      createdBy: String(row["created_by"]),
      updatedBy: String(row["updated_by"]),
      createdAt: requireIsoInstant(row["created_at"], "scim_connections.created_at"),
      updatedAt: requireIsoInstant(row["updated_at"], "scim_connections.updated_at"),
    };
  }

  async connection(tenantId: string): Promise<ScimConnection | null> {
    const result = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<Record<string, unknown>>(
        `SELECT ${CONNECTION_COLUMNS} FROM ${this.connections} WHERE tenant_id = $1::uuid`,
        [tenantId],
      ),
    );
    const row = result.rows[0];
    return row === undefined ? null : this.rowToConnection(row);
  }

  /** Creates the connection or changes its default role; the token is untouched. */
  async saveSettings(input: {
    readonly tenantId: string;
    readonly defaultRole: string;
    readonly createdBy: string;
    readonly updatedBy: string;
  }): Promise<ScimConnection> {
    const result = await withTenantContext(this.conn, input.tenantId, (tx) =>
      tx.query<Record<string, unknown>>(
        `INSERT INTO ${this.connections} (tenant_id, default_role, created_by, updated_by)` +
          " VALUES ($1::uuid, $2, $3, $4)" +
          " ON CONFLICT (tenant_id) DO UPDATE SET default_role = EXCLUDED.default_role," +
          " updated_by = EXCLUDED.updated_by, updated_at = now()" +
          ` RETURNING ${CONNECTION_COLUMNS}`,
        [input.tenantId, input.defaultRole, input.createdBy, input.updatedBy],
      ),
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("INSERT INTO scim_connections did not return a row");
    return this.rowToConnection(row);
  }

  /** Issues (or replaces) the token. `null` when the connection has not been set up. */
  async issueToken(input: {
    readonly tenantId: string;
    readonly tokenSha256: string;
    readonly updatedBy: string;
  }): Promise<ScimConnection | null> {
    const result = await withTenantContext(this.conn, input.tenantId, (tx) =>
      tx.query<Record<string, unknown>>(
        `UPDATE ${this.connections} SET token_sha256 = $2, token_issued_at = now(),` +
          " token_revoked_at = NULL, updated_by = $3, updated_at = now()" +
          ` WHERE tenant_id = $1::uuid RETURNING ${CONNECTION_COLUMNS}`,
        [input.tenantId, input.tokenSha256, input.updatedBy],
      ),
    );
    const row = result.rows[0];
    return row === undefined ? null : this.rowToConnection(row);
  }

  /** Revokes the token. `null` when there was no live token to revoke. */
  async revokeToken(input: { readonly tenantId: string; readonly updatedBy: string }): Promise<ScimConnection | null> {
    const result = await withTenantContext(this.conn, input.tenantId, (tx) =>
      tx.query<Record<string, unknown>>(
        `UPDATE ${this.connections} SET token_sha256 = NULL, token_revoked_at = now(),` +
          " updated_by = $2, updated_at = now()" +
          ` WHERE tenant_id = $1::uuid AND token_sha256 IS NOT NULL RETURNING ${CONNECTION_COLUMNS}`,
        [input.tenantId, input.updatedBy],
      ),
    );
    const row = result.rows[0];
    return row === undefined ? null : this.rowToConnection(row);
  }

  /** Stamps the provider's last visit, at most once every five minutes so it is not a write per request. */
  async touch(tenantId: string): Promise<void> {
    await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query(
        `UPDATE ${this.connections} SET last_used_at = now()` +
          " WHERE tenant_id = $1::uuid AND (last_used_at IS NULL OR last_used_at < now() - interval '5 minutes')",
        [tenantId],
      ),
    );
  }

  /** How many members the provider manages, for the console. */
  async linkedCount(tenantId: string): Promise<number> {
    const result = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<{ readonly n: unknown }>(
        `SELECT count(*)::int AS n FROM ${this.links} WHERE tenant_id = $1::uuid`,
        [tenantId],
      ),
    );
    return Number(result.rows[0]?.n ?? 0);
  }

  /* ------------------------------------------------------------------------------- members */

  private rowToMember(row: Record<string, unknown>): ScimMember {
    const linked = row["user_name"] !== null && row["user_name"] !== undefined;
    const membershipUpdated = requireIsoInstant(row["membership_updated_at"], "user_tenant_membership.updated_at");
    const userUpdated = requireIsoInstant(row["user_updated_at"], "users.updated_at");
    return {
      userId: String(row["id"]),
      email: String(row["email"]),
      displayName: nullableText(row["display_name"]),
      userStatus: String(row["user_status"]),
      membershipStatus: String(row["membership_status"]),
      userName: linked ? String(row["user_name"]) : null,
      externalId: nullableText(row["external_id"]),
      givenName: nullableText(row["given_name"]),
      familyName: nullableText(row["family_name"]),
      linked,
      createdAt: requireIsoInstant(row["membership_created_at"], "user_tenant_membership.created_at"),
      lastModified: latest(membershipUpdated, userUpdated, isoInstant(row["link_updated_at"])),
    };
  }

  /**
   * The members a provider sees: every member the provider has adopted, plus every member whose
   * membership is not revoked — so a person the company added by hand can be matched and adopted,
   * and a person the provider deleted (membership revoked, link removed) stops being a resource.
   */
  private memberSelect(where: string): string {
    return (
      "SELECT u.id, u.email, u.display_name, u.status AS user_status, u.updated_at AS user_updated_at," +
      " m.status AS membership_status, m.created_at AS membership_created_at," +
      " m.updated_at AS membership_updated_at, s.user_name, s.external_id, s.given_name, s.family_name," +
      " s.updated_at AS link_updated_at" +
      ` FROM ${this.memberships} m JOIN ${this.users} u ON u.id = m.user_id` +
      ` LEFT JOIN ${this.links} s ON s.tenant_id = m.tenant_id AND s.user_id = m.user_id` +
      ` WHERE m.tenant_id = $1::uuid AND (s.user_id IS NOT NULL OR m.status <> 'revoked')${where}`
    );
  }

  private filterClause(filter: ScimUserFilter | null): { readonly sql: string; readonly params: unknown[] } {
    if (filter === null) return { sql: "", params: [] };
    switch (filter.attribute) {
      case "userName":
        return { sql: " AND COALESCE(s.user_name, u.email) = $2", params: [filter.value] };
      case "externalId":
        return { sql: " AND s.external_id = $2", params: [filter.value] };
      case "email":
        return { sql: " AND u.email = $2", params: [filter.value] };
      case "id":
        // A non-uuid id was already turned into "" by the reader: it names nobody.
        return filter.value === ""
          ? { sql: " AND false", params: [] }
          : { sql: " AND u.id = $2::uuid", params: [filter.value] };
    }
  }

  async listMembers(
    tenantId: string,
    filter: ScimUserFilter | null,
    offset: number,
    limit: number,
  ): Promise<{ readonly total: number; readonly members: readonly ScimMember[] }> {
    const clause = this.filterClause(filter);
    const n = clause.params.length;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const count = await tx.query<{ readonly n: unknown }>(
        `SELECT count(*)::int AS n FROM (${this.memberSelect(clause.sql)}) AS visible`,
        [tenantId, ...clause.params],
      );
      const total = Number(count.rows[0]?.n ?? 0);
      if (limit === 0) return { total, members: [] };
      const page = await tx.query<Record<string, unknown>>(
        `${this.memberSelect(clause.sql)} ORDER BY m.created_at, m.id` +
          ` LIMIT $${(n + 2).toString()} OFFSET $${(n + 3).toString()}`,
        [tenantId, ...clause.params, limit, offset],
      );
      const members = readRows(page.rows, (row) => this.rowToMember(row), (row) => textIdentity(row, "id"), this.onUnreadable);
      return { total, members };
    });
  }

  async member(tenantId: string, userId: string): Promise<ScimMember | null> {
    const result = await withTenantContext(this.conn, tenantId, (tx) =>
      tx.query<Record<string, unknown>>(`${this.memberSelect(" AND u.id = $2::uuid")}`, [tenantId, userId]),
    );
    const row = result.rows[0];
    return row === undefined ? null : this.rowToMember(row);
  }

  /** The member this company's provider already calls `userName`, if any — linked or by address. */
  async memberByUserName(tenantId: string, userName: string): Promise<ScimMember | null> {
    const page = await this.listMembers(tenantId, { attribute: "userName", value: userName }, 0, 1);
    return page.members[0] ?? null;
  }

  /** A `meta.users` row by address, with no tenant scope (the table carries none). */
  async userByEmail(email: string): Promise<{ readonly id: string; readonly status: string } | null> {
    const result = await this.conn.query<{ readonly id: unknown; readonly status: unknown }>(
      `SELECT id, status FROM ${this.users} WHERE email = $1`,
      [email],
    );
    const row = result.rows[0];
    return row === undefined ? null : { id: String(row.id), status: String(row.status) };
  }

  async membership(tenantId: string, userId: string): Promise<MembershipRecord | null> {
    return this.userStore.membershipFor(tenantId, userId);
  }

  /* -------------------------------------------------------------------------------- writes */

  /**
   * Performs one provisioning act in one transaction under the tenant's context, and answers the
   * affected user's id plus whether a membership in this tenant became active (module billing counts
   * active members, ADR-0525). A unique violation on the address or the `userName` is a
   * `ScimUniquenessConflict`; anything else propagates and the transaction rolls back.
   */
  async apply(
    tenantId: string,
    plan: ScimWritePlan,
  ): Promise<{ readonly userId: string; readonly activated: boolean }> {
    try {
      return await withTenantContext(this.conn, tenantId, (tx) => this.applyWithin(tx, tenantId, plan));
    } catch (err) {
      if (err instanceof ScimUniquenessConflict) throw err;
      if (pgCode(err) === "23505") {
        const constraint = constraintOf(err);
        if (constraint.includes("scim_users")) {
          throw new ScimUniquenessConflict("userName", "another member of this company already has this userName");
        }
        throw new ScimUniquenessConflict("email", "another person already holds this email address");
      }
      if (err instanceof Error && err.name === "DuplicateUserError") {
        throw new ScimUniquenessConflict("email", "another person already holds this email address");
      }
      throw err;
    }
  }

  private async applyWithin(
    tx: PgConnection,
    tenantId: string,
    plan: ScimWritePlan,
  ): Promise<{ readonly userId: string; readonly activated: boolean }> {
    if (plan.kind === "deprovision") {
      await this.moveMembership(tx, tenantId, plan.userId, "revoked");
      await tx.query(`DELETE FROM ${this.links} WHERE tenant_id = $1::uuid AND user_id = $2::uuid`, [
        tenantId,
        plan.userId,
      ]);
      return { userId: plan.userId, activated: false };
    }
    const { desired } = plan;
    const status: MembershipStatus = desired.active ? "active" : "revoked";
    if (plan.kind === "create_user") {
      const created = await this.userStore.provisionWithin(
        tx,
        { email: desired.email, ...(desired.displayName !== null ? { displayName: desired.displayName } : {}) },
        { tenantId, primaryRole: plan.role, secondaryRoles: [], abacAttributes: {}, status },
      );
      await this.writeLink(tx, tenantId, created.user.id, desired);
      return { userId: created.user.id, activated: desired.active };
    }
    let activated: boolean;
    if (plan.grantRole !== null) {
      await this.userStore.grantMembershipWithin(tx, {
        userId: plan.userId,
        tenantId,
        primaryRole: plan.grantRole,
        secondaryRoles: [],
        abacAttributes: {},
        status,
      });
      activated = desired.active;
    } else {
      activated = await this.moveMembership(tx, tenantId, plan.userId, status);
    }
    if (plan.writeUserFields) {
      await tx.query(
        `UPDATE ${this.users} SET email = $2, display_name = $3, updated_at = now()` +
          " WHERE id = $1::uuid AND (email IS DISTINCT FROM $2 OR display_name IS DISTINCT FROM $3::text)",
        [plan.userId, desired.email, desired.displayName],
      );
    }
    await this.writeLink(tx, tenantId, plan.userId, desired);
    return { userId: plan.userId, activated };
  }

  /** Moves this tenant's membership to `to` when it is not already there; true when it became active. */
  private async moveMembership(
    tx: PgConnection,
    tenantId: string,
    userId: string,
    to: MembershipStatus,
  ): Promise<boolean> {
    const from: MembershipStatus[] = to === "active" ? ["invited", "revoked"] : ["active", "invited"];
    const moved = await this.userStore.transitionMembershipStatusWithin(tx, tenantId, userId, to, from);
    return moved !== null && to === "active";
  }

  private async writeLink(tx: PgConnection, tenantId: string, userId: string, desired: ScimDesired): Promise<void> {
    const link = {
      tenantId,
      userId,
      userName: desired.userName,
      externalId: desired.externalId,
      givenName: desired.givenName,
      familyName: desired.familyName,
    };
    await tx.query(
      `INSERT INTO ${this.links} (tenant_id, user_id, user_name, external_id, given_name, family_name)` +
        " VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)" +
        " ON CONFLICT (tenant_id, user_id) DO UPDATE SET user_name = EXCLUDED.user_name," +
        " external_id = EXCLUDED.external_id, given_name = EXCLUDED.given_name," +
        " family_name = EXCLUDED.family_name, updated_at = now()",
      [link.tenantId, link.userId, link.userName, link.externalId, link.givenName, link.familyName],
    );
  }
}
