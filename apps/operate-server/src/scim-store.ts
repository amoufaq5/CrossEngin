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
import {
  ScimGroupNameTaken,
  type MemberRoles,
  type GroupEdge,
  type ScimGroupFilter,
  type ScimGroupMembers,
  type ScimGroupRoleMapping,
  type ScimGroupTx,
  type StoredScimGroup,
} from "./scim-groups.js";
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

/**
 * A `TIMESTAMPTZ` as text, totally: node-postgres hands back a `Date` (ADR-0331). For the group
 * reads, which must not drop a row inside a change's transaction; the columns are NOT NULL and
 * range-checked in the catalog, so the fallback `String` arm is never the shape a row has.
 */
function instantText(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function textArray(value: unknown): readonly string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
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
  private readonly groups: string;
  private readonly groupMembers: string;
  private readonly groupRoles: string;
  private readonly groupChildren: string;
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
    this.groups = `${schema}.scim_groups`;
    this.groupMembers = `${schema}.scim_group_members`;
    this.groupRoles = `${schema}.scim_group_roles`;
    this.groupChildren = `${schema}.scim_group_children`;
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
      groupRoles: textArray(row["group_roles"]),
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
      " s.group_roles, s.updated_at AS link_updated_at" +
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
      // Under the company's provisioning lock, as a group change is (ADR-0580): the person leaves
      // every group here and loses the roles groups gave them, beside the membership revocation.
      await this.lockConnectionWithin(tx, tenantId);
      await this.dropGroupRolesWithin(tx, tenantId, plan.userId);
      await tx.query(`DELETE FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND user_id = $2::uuid`, [
        tenantId,
        plan.userId,
      ]);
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

  /* -------------------------------------------------------------------------------- groups */

  /** Takes the company's provisioning lock: its connection row. `false` when it has none. */
  private async lockConnectionWithin(tx: PgConnection, tenantId: string): Promise<boolean> {
    const result = await tx.query(`SELECT id FROM ${this.connections} WHERE tenant_id = $1::uuid FOR UPDATE`, [tenantId]);
    return result.rows.length > 0;
  }

  /** Removes from a person's membership the secondary roles groups gave, and forgets that they did. */
  private async dropGroupRolesWithin(tx: PgConnection, tenantId: string, userId: string): Promise<void> {
    const roles = await this.memberRolesWithin(tx, tenantId, [userId]);
    const current = roles.get(userId);
    if (current === undefined || current.groupRoles.length === 0) return;
    const owned = new Set(current.groupRoles);
    await this.setMemberRolesWithin(tx, tenantId, userId, {
      secondaryRoles: current.secondaryRoles.filter((r) => !owned.has(r)),
      groupRoles: [],
    });
  }

  private rowToGroup(row: Record<string, unknown>): StoredScimGroup {
    // Total: the reads inside a change's transaction must not drop a group, which would move roles
    // on a partial picture. The timestamps are NOT NULL and range-checked in the catalog.
    return {
      id: String(row["id"]),
      displayName: String(row["display_name"]),
      externalId: nullableText(row["external_id"]),
      createdAt: instantText(row["created_at"]),
      updatedAt: instantText(row["updated_at"]),
    };
  }

  private rowToMapping(row: Record<string, unknown>): ScimGroupRoleMapping {
    return {
      id: String(row["id"]),
      match: String(row["match_kind"]) === "external_id" ? "external_id" : "display_name",
      value: String(row["match_value"]),
      role: String(row["role"]),
      createdBy: String(row["created_by"]),
      updatedBy: String(row["updated_by"]),
      createdAt: instantText(row["created_at"]),
      updatedAt: instantText(row["updated_at"]),
    };
  }

  private async memberRolesWithin(
    tx: PgConnection,
    tenantId: string,
    userIds: readonly string[],
  ): Promise<ReadonlyMap<string, MemberRoles>> {
    if (userIds.length === 0) return new Map();
    const result = await tx.query<Record<string, unknown>>(
      `SELECT m.user_id, m.primary_role, m.secondary_roles, s.group_roles FROM ${this.memberships} m` +
        ` LEFT JOIN ${this.links} s ON s.tenant_id = m.tenant_id AND s.user_id = m.user_id` +
        " WHERE m.tenant_id = $1::uuid AND m.user_id = ANY($2::uuid[]) ORDER BY m.user_id FOR UPDATE OF m",
      [tenantId, [...userIds]],
    );
    const out = new Map<string, MemberRoles>();
    for (const row of result.rows) {
      out.set(String(row["user_id"]), {
        primaryRole: String(row["primary_role"]),
        secondaryRoles: textArray(row["secondary_roles"]),
        groupRoles: textArray(row["group_roles"]),
      });
    }
    return out;
  }

  private async setMemberRolesWithin(
    tx: PgConnection,
    tenantId: string,
    userId: string,
    roles: { readonly secondaryRoles: readonly string[]; readonly groupRoles: readonly string[] },
  ): Promise<void> {
    await tx.query(
      `UPDATE ${this.memberships} SET secondary_roles = $3::text[], updated_at = now()` +
        " WHERE tenant_id = $1::uuid AND user_id = $2::uuid",
      [tenantId, userId, [...roles.secondaryRoles]],
    );
    await tx.query(
      `UPDATE ${this.links} SET group_roles = $3::text[], updated_at = now()` +
        " WHERE tenant_id = $1::uuid AND user_id = $2::uuid",
      [tenantId, userId, [...roles.groupRoles]],
    );
  }

  /**
   * Runs a group change (ADR-0580) in one transaction under the company's context. The change itself
   * is `applyGroupChange` in `scim-groups.ts`; this supplies its reads and writes. A display name
   * another group took in the meantime is `ScimGroupNameTaken` (the unique index decided it).
   */
  async inGroupTransaction<T>(tenantId: string, fn: (tx: ScimGroupTx) => Promise<T>): Promise<T> {
    try {
      return await withTenantContext(this.conn, tenantId, (tx) => fn(this.groupTx(tx, tenantId)));
    } catch (err) {
      if (pgCode(err) === "23505" && constraintOf(err).includes("scim_groups")) throw new ScimGroupNameTaken();
      throw err;
    }
  }

  private groupTx(tx: PgConnection, tenantId: string): ScimGroupTx {
    const groupColumns = "id, display_name, external_id, created_at, updated_at";
    const mappingColumns = "id, match_kind, match_value, role, created_by, updated_by, created_at, updated_at";
    const one = async (sql: string, params: unknown[]): Promise<StoredScimGroup | null> => {
      const row = (await tx.query<Record<string, unknown>>(sql, params)).rows[0];
      return row === undefined ? null : this.rowToGroup(row);
    };
    return {
      lock: () => this.lockConnectionWithin(tx, tenantId),
      groupById: (id) =>
        one(`SELECT ${groupColumns} FROM ${this.groups} WHERE tenant_id = $1::uuid AND id = $2::uuid`, [tenantId, id]),
      groupByDisplayName: (displayName) =>
        one(`SELECT ${groupColumns} FROM ${this.groups} WHERE tenant_id = $1::uuid AND display_name = $2`, [tenantId, displayName]),
      groupMembers: async (groupId) => {
        const result = await tx.query<Record<string, unknown>>(
          `SELECT user_id FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND group_id = $2::uuid ORDER BY user_id`,
          [tenantId, groupId],
        );
        return result.rows.map((r) => String(r["user_id"]));
      },
      insertGroup: async (input) => {
        const row = (
          await tx.query<Record<string, unknown>>(
            `INSERT INTO ${this.groups} (id, tenant_id, display_name, external_id) VALUES ($1::uuid, $2::uuid, $3, $4)` +
              ` RETURNING ${groupColumns}`,
            [input.id, tenantId, input.displayName, input.externalId],
          )
        ).rows[0];
        if (row === undefined) throw new Error("INSERT INTO scim_groups did not return a row");
        return this.rowToGroup(row);
      },
      updateGroup: async (id, input) => {
        const row = (
          await tx.query<Record<string, unknown>>(
            `UPDATE ${this.groups} SET display_name = $3, external_id = $4, updated_at = now()` +
              ` WHERE tenant_id = $1::uuid AND id = $2::uuid RETURNING ${groupColumns}`,
            [tenantId, id, input.displayName, input.externalId],
          )
        ).rows[0];
        if (row === undefined) throw new Error("UPDATE scim_groups matched no row");
        return this.rowToGroup(row);
      },
      deleteGroup: async (id) => {
        await tx.query(
          `DELETE FROM ${this.groupChildren} WHERE tenant_id = $1::uuid AND (parent_group_id = $2::uuid OR child_group_id = $2::uuid)`,
          [tenantId, id],
        );
        await tx.query(`DELETE FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND group_id = $2::uuid`, [tenantId, id]);
        await tx.query(`DELETE FROM ${this.groups} WHERE tenant_id = $1::uuid AND id = $2::uuid`, [tenantId, id]);
      },
      addMembers: async (groupId, userIds) => {
        if (userIds.length === 0) return;
        await tx.query(
          `INSERT INTO ${this.groupMembers} (tenant_id, group_id, user_id)` +
            " SELECT $1::uuid, $2::uuid, u FROM unnest($3::uuid[]) AS u ON CONFLICT DO NOTHING",
          [tenantId, groupId, [...userIds]],
        );
        await tx.query(`UPDATE ${this.groups} SET updated_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`, [
          tenantId,
          groupId,
        ]);
      },
      removeMembers: async (groupId, userIds) => {
        if (userIds.length === 0) return;
        await tx.query(
          `DELETE FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND group_id = $2::uuid AND user_id = ANY($3::uuid[])`,
          [tenantId, groupId, [...userIds]],
        );
        await tx.query(`UPDATE ${this.groups} SET updated_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`, [
          tenantId,
          groupId,
        ]);
      },
      groupsByIds: async (ids) => {
        if (ids.length === 0) return new Set<string>();
        const result = await tx.query<{ readonly id: unknown }>(
          `SELECT id FROM ${this.groups} WHERE tenant_id = $1::uuid AND id = ANY($2::uuid[])`,
          [tenantId, [...ids]],
        );
        return new Set(result.rows.map((r) => String(r.id)));
      },
      groupEdges: async () => {
        const result = await tx.query<{ readonly parent_group_id: unknown; readonly child_group_id: unknown }>(
          `SELECT parent_group_id, child_group_id FROM ${this.groupChildren} WHERE tenant_id = $1::uuid ORDER BY parent_group_id, child_group_id`,
          [tenantId],
        );
        return result.rows.map((r) => ({ parentGroupId: String(r.parent_group_id), childGroupId: String(r.child_group_id) }));
      },
      addChildGroups: async (parentId, childIds) => {
        if (childIds.length === 0) return;
        // Both ends are read from this company's groups, so a link to another company's group cannot
        // be written even if a caller skipped the check `applyGroupChange` makes (the foreign keys
        // alone would accept it: a reference check does not apply row-level security).
        const inserted = await tx.query(
          `INSERT INTO ${this.groupChildren} (tenant_id, parent_group_id, child_group_id)` +
            ` SELECT $1::uuid, p.id, c.id FROM ${this.groups} p JOIN ${this.groups} c ON c.tenant_id = p.tenant_id` +
            " WHERE p.tenant_id = $1::uuid AND p.id = $2::uuid AND c.id = ANY($3::uuid[]) AND c.id <> p.id" +
            " ON CONFLICT DO NOTHING",
          [tenantId, parentId, [...childIds]],
        );
        if ((inserted.rowCount ?? 0) !== childIds.length) {
          throw new Error("a nested group link named a group that is not this company's, or one already linked");
        }
        await tx.query(`UPDATE ${this.groups} SET updated_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`, [
          tenantId,
          parentId,
        ]);
      },
      removeChildGroups: async (parentId, childIds) => {
        if (childIds.length === 0) return;
        await tx.query(
          `DELETE FROM ${this.groupChildren} WHERE tenant_id = $1::uuid AND parent_group_id = $2::uuid AND child_group_id = ANY($3::uuid[])`,
          [tenantId, parentId, [...childIds]],
        );
        await tx.query(`UPDATE ${this.groups} SET updated_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`, [
          tenantId,
          parentId,
        ]);
      },
      visibleMembers: async (userIds) => {
        if (userIds.length === 0) return new Map();
        const result = await tx.query<Record<string, unknown>>(
          `${this.memberSelect(" AND u.id = ANY($2::uuid[])")}`,
          [tenantId, [...userIds]],
        );
        const out = new Map<string, { readonly linked: boolean; readonly email: string }>();
        for (const row of result.rows) {
          out.set(String(row["id"]), { linked: row["user_name"] !== null && row["user_name"] !== undefined, email: String(row["email"]) });
        }
        return out;
      },
      linkMember: async (userId, userName) => {
        await tx.query(
          `INSERT INTO ${this.links} (tenant_id, user_id, user_name) VALUES ($1::uuid, $2::uuid, $3)` +
            " ON CONFLICT (tenant_id, user_id) DO NOTHING",
          [tenantId, userId, userName],
        );
      },
      allGroups: async () => {
        const result = await tx.query<Record<string, unknown>>(
          `SELECT ${groupColumns} FROM ${this.groups} WHERE tenant_id = $1::uuid ORDER BY id`,
          [tenantId],
        );
        return result.rows.map((r) => this.rowToGroup(r));
      },
      groupsOf: async (userIds) => {
        const out = new Map<string, string[]>();
        if (userIds.length === 0) return out;
        const result = await tx.query<{ readonly user_id: unknown; readonly group_id: unknown }>(
          `SELECT user_id, group_id FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND user_id = ANY($2::uuid[])`,
          [tenantId, [...userIds]],
        );
        for (const r of result.rows) {
          const u = String(r.user_id);
          out.set(u, [...(out.get(u) ?? []), String(r.group_id)]);
        }
        return out;
      },
      membersOfGroups: async (groupIds) => {
        if (groupIds.length === 0) return [];
        const result = await tx.query<Record<string, unknown>>(
          `SELECT DISTINCT user_id FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND group_id = ANY($2::uuid[])`,
          [tenantId, [...groupIds]],
        );
        return result.rows.map((r) => String(r["user_id"]));
      },
      mappings: async () => {
        const result = await tx.query<Record<string, unknown>>(
          `SELECT ${mappingColumns} FROM ${this.groupRoles} WHERE tenant_id = $1::uuid ORDER BY match_kind, match_value`,
          [tenantId],
        );
        return result.rows.map((r) => this.rowToMapping(r));
      },
      upsertMapping: async (input) => {
        const matchKind = input.match;
        const matchValue = input.value;
        const role = input.role;
        // The actor both created a new mapping and last changed it; on a conflict only `updated_by` moves.
        const createdBy = input.actor;
        const updatedBy = input.actor;
        const row = (
          await tx.query<Record<string, unknown>>(
            `INSERT INTO ${this.groupRoles} (tenant_id, match_kind, match_value, role, created_by, updated_by)` +
              " VALUES ($1::uuid, $2, $3, $4, $5, $6)" +
              " ON CONFLICT (tenant_id, match_kind, match_value) DO UPDATE SET role = EXCLUDED.role," +
              ` updated_by = EXCLUDED.updated_by, updated_at = now() RETURNING ${mappingColumns}`,
            [tenantId, matchKind, matchValue, role, createdBy, updatedBy],
          )
        ).rows[0];
        if (row === undefined) throw new Error("INSERT INTO scim_group_roles did not return a row");
        return this.rowToMapping(row);
      },
      deleteMapping: async (match, value) => {
        const result = await tx.query(
          `DELETE FROM ${this.groupRoles} WHERE tenant_id = $1::uuid AND match_kind = $2 AND match_value = $3`,
          [tenantId, match, value],
        );
        return (result.rowCount ?? 0) > 0;
      },
      memberRoles: (userIds) => this.memberRolesWithin(tx, tenantId, userIds),
      setMemberRoles: (userId, roles) => this.setMemberRolesWithin(tx, tenantId, userId, roles),
      endSessions: async (userId) => {
        await tx.query(`UPDATE ${this.users} SET session_epoch = session_epoch + 1, updated_at = now() WHERE id = $1::uuid`, [
          userId,
        ]);
      },
    };
  }

  private groupFilterClause(filter: ScimGroupFilter | null): { readonly sql: string; readonly params: unknown[] } {
    if (filter === null) return { sql: "", params: [] };
    switch (filter.attribute) {
      case "displayName":
        return { sql: " AND g.display_name = $2", params: [filter.value] };
      case "externalId":
        return { sql: " AND g.external_id = $2", params: [filter.value] };
      case "id":
        return filter.value === "" ? { sql: " AND false", params: [] } : { sql: " AND g.id = $2::uuid", params: [filter.value] };
    }
  }

  /** A page of the company's groups, each with its member ids unless `withMembers` is false. */
  async listGroups(
    tenantId: string,
    filter: ScimGroupFilter | null,
    offset: number,
    limit: number,
    withMembers: boolean,
  ): Promise<{ readonly total: number; readonly groups: readonly { readonly group: StoredScimGroup; readonly members: ScimGroupMembers | null }[] }> {
    const clause = this.groupFilterClause(filter);
    const n = clause.params.length;
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const count = await tx.query<{ readonly n: unknown }>(
        `SELECT count(*)::int AS n FROM ${this.groups} g WHERE g.tenant_id = $1::uuid${clause.sql}`,
        [tenantId, ...clause.params],
      );
      const total = Number(count.rows[0]?.n ?? 0);
      if (limit === 0) return { total, groups: [] };
      const page = await tx.query<Record<string, unknown>>(
        `SELECT g.id, g.display_name, g.external_id, g.created_at, g.updated_at FROM ${this.groups} g` +
          ` WHERE g.tenant_id = $1::uuid${clause.sql} ORDER BY g.created_at, g.id` +
          ` LIMIT $${(n + 2).toString()} OFFSET $${(n + 3).toString()}`,
        [tenantId, ...clause.params, limit, offset],
      );
      const groups = page.rows.map((r) => this.rowToGroup(r));
      const members = new Map<string, string[]>();
      const children = new Map<string, string[]>();
      if (withMembers && groups.length > 0) {
        const rows = await tx.query<{ readonly group_id: unknown; readonly user_id: unknown }>(
          `SELECT group_id, user_id FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND group_id = ANY($2::uuid[])` +
            " ORDER BY group_id, user_id",
          [tenantId, groups.map((g) => g.id)],
        );
        for (const r of rows.rows) {
          const g = String(r.group_id);
          members.set(g, [...(members.get(g) ?? []), String(r.user_id)]);
        }
        // The groups inside each group, served back as members of type Group (ADR-0592).
        const nested = await tx.query<{ readonly parent_group_id: unknown; readonly child_group_id: unknown }>(
          `SELECT parent_group_id, child_group_id FROM ${this.groupChildren}` +
            " WHERE tenant_id = $1::uuid AND parent_group_id = ANY($2::uuid[]) ORDER BY parent_group_id, child_group_id",
          [tenantId, groups.map((g) => g.id)],
        );
        for (const r of nested.rows) {
          const g = String(r.parent_group_id);
          children.set(g, [...(children.get(g) ?? []), String(r.child_group_id)]);
        }
      }
      return {
        total,
        groups: groups.map((group) => ({
          group,
          members: withMembers ? { users: members.get(group.id) ?? [], groups: children.get(group.id) ?? [] } : null,
        })),
      };
    });
  }

  /** One group with its members (or `null` members when not wanted); `null` for no such group here. */
  async group(
    tenantId: string,
    id: string,
    withMembers: boolean,
  ): Promise<{ readonly group: StoredScimGroup; readonly members: ScimGroupMembers | null } | null> {
    const page = await this.listGroups(tenantId, { attribute: "id", value: id }, 0, 1, withMembers);
    return page.groups[0] ?? null;
  }

  /**
   * The console's picture: every group with its member count, every mapping, and every
   * group-inside-group link (ADR-0592), so the console can say which roles a group inherits.
   */
  async groupOverview(tenantId: string): Promise<{
    readonly groups: readonly { readonly group: StoredScimGroup; readonly memberCount: number }[];
    readonly mappings: readonly ScimGroupRoleMapping[];
    readonly edges: readonly GroupEdge[];
  }> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const groups = await tx.query<Record<string, unknown>>(
        `SELECT g.id, g.display_name, g.external_id, g.created_at, g.updated_at,` +
          ` (SELECT count(*)::int FROM ${this.groupMembers} gm WHERE gm.tenant_id = g.tenant_id AND gm.group_id = g.id) AS member_count` +
          ` FROM ${this.groups} g WHERE g.tenant_id = $1::uuid ORDER BY g.display_name, g.id LIMIT 1000`,
        [tenantId],
      );
      const groupTx = this.groupTx(tx, tenantId);
      const mappings = await groupTx.mappings();
      const edges = await groupTx.groupEdges();
      return {
        groups: groups.rows.map((r) => ({ group: this.rowToGroup(r), memberCount: Number(r["member_count"] ?? 0) })),
        mappings,
        edges,
      };
    });
  }
}
