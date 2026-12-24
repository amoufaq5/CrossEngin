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
  displayNameKey,
  GroupGraph,
  ScimGroupNameTaken,
  userGroupsOf,
  type MemberRoles,
  type GroupEdge,
  type ScimGroupFilter,
  type ScimGroupMembers,
  type ScimGroupRoleMapping,
  type ScimGroupTx,
  type StoredScimGroup,
} from "./scim-groups.js";
import type { ScimDesired, ScimMember, ScimUserFilter, ScimUserGroup } from "./scim-protocol.js";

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

export function mintScimToken(tenantId: string): {
  readonly token: string;
  readonly sha256: string;
} {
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
  return typeof err === "object" &&
    err !== null &&
    typeof (err as { code?: unknown }).code === "string"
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
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean")
    return String(value);
  return JSON.stringify(value);
}

/** The later of the instants that can move a member's SCIM view, so `meta.lastModified` moves with it. */
function latest(...instants: (string | null)[]): string {
  return (
    instants
      .filter((i): i is string => i !== null)
      .sort()
      .at(-1) ?? new Date(0).toISOString()
  );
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
      | "provisionWithin"
      | "grantMembershipWithin"
      | "transitionMembershipStatusWithin"
      | "membershipFor"
    >,
    options: PostgresScimStoreOptions = {},
  ) {
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema))
      throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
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
  async revokeToken(input: {
    readonly tenantId: string;
    readonly updatedBy: string;
  }): Promise<ScimConnection | null> {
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
    const membershipUpdated = requireIsoInstant(
      row["membership_updated_at"],
      "user_tenant_membership.updated_at",
    );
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
      createdAt: requireIsoInstant(
        row["membership_created_at"],
        "user_tenant_membership.created_at",
      ),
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

  private filterClause(filter: ScimUserFilter | null): {
    readonly sql: string;
    readonly params: unknown[];
  } {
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
    withGroups = true,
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
      const members = readRows(
        page.rows,
        (row) => this.rowToMember(row),
        (row) => textIdentity(row, "id"),
        this.onUnreadable,
      );
      if (!withGroups) return { total, members };
      const groups = await this.userGroupsWithin(
        tx,
        tenantId,
        members.map((m) => m.userId),
      );
      return { total, members: members.map((m) => ({ ...m, groups: groups.get(m.userId) ?? [] })) };
    });
  }

  async member(tenantId: string, userId: string, withGroups = true): Promise<ScimMember | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const row = (
        await tx.query<Record<string, unknown>>(`${this.memberSelect(" AND u.id = $2::uuid")}`, [
          tenantId,
          userId,
        ])
      ).rows[0];
      if (row === undefined) return null;
      const member = this.rowToMember(row);
      if (!withGroups) return member;
      const groups = await this.userGroupsWithin(tx, tenantId, [member.userId]);
      return { ...member, groups: groups.get(member.userId) ?? [] };
    });
  }

  /** The member this company's provider already calls `userName`, if any — linked or by address. */
  async memberByUserName(tenantId: string, userName: string): Promise<ScimMember | null> {
    const page = await this.listMembers(
      tenantId,
      { attribute: "userName", value: userName },
      0,
      1,
      false,
    );
    return page.members[0] ?? null;
  }

  /** A `meta.users` row by address, with no tenant scope (the table carries none). */
  async userByEmail(
    email: string,
  ): Promise<{ readonly id: string; readonly status: string } | null> {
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
      return await withTenantContext(this.conn, tenantId, (tx) =>
        this.applyWithin(tx, tenantId, plan),
      );
    } catch (err) {
      if (err instanceof ScimUniquenessConflict) throw err;
      if (pgCode(err) === "23505") {
        const constraint = constraintOf(err);
        if (constraint.includes("scim_users")) {
          throw new ScimUniquenessConflict(
            "userName",
            "another member of this company already has this userName",
          );
        }
        throw new ScimUniquenessConflict(
          "email",
          "another person already holds this email address",
        );
      }
      if (err instanceof Error && err.name === "DuplicateUserError") {
        throw new ScimUniquenessConflict(
          "email",
          "another person already holds this email address",
        );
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
      await tx.query(
        `DELETE FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
        [tenantId, plan.userId],
      );
      await this.moveMembership(tx, tenantId, plan.userId, "revoked");
      await tx.query(
        `DELETE FROM ${this.links} WHERE tenant_id = $1::uuid AND user_id = $2::uuid`,
        [tenantId, plan.userId],
      );
      return { userId: plan.userId, activated: false };
    }
    const { desired } = plan;
    const status: MembershipStatus = desired.active ? "active" : "revoked";
    if (plan.kind === "create_user") {
      const created = await this.userStore.provisionWithin(
        tx,
        {
          email: desired.email,
          ...(desired.displayName !== null ? { displayName: desired.displayName } : {}),
        },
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
    const from: MembershipStatus[] =
      to === "active" ? ["invited", "revoked"] : ["active", "invited"];
    const moved = await this.userStore.transitionMembershipStatusWithin(
      tx,
      tenantId,
      userId,
      to,
      from,
    );
    return moved !== null && to === "active";
  }

  private async writeLink(
    tx: PgConnection,
    tenantId: string,
    userId: string,
    desired: ScimDesired,
  ): Promise<void> {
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
    const result = await tx.query(
      `SELECT id FROM ${this.connections} WHERE tenant_id = $1::uuid FOR UPDATE`,
      [tenantId],
    );
    return result.rows.length > 0;
  }

  /** Removes from a person's membership the secondary roles groups gave, and forgets that they did. */
  private async dropGroupRolesWithin(
    tx: PgConnection,
    tenantId: string,
    userId: string,
  ): Promise<void> {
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
      removingSince:
        row["removing_since"] === null || row["removing_since"] === undefined
          ? null
          : instantText(row["removing_since"]),
    };
  }

  /**
   * The groups of these people in this company, direct and indirect (ADR-0602), read under the
   * caller's tenant context: their memberships, the company's group graph, and the names of every
   * group reached. Each query carries the tenant predicate beside row-level security, so nothing of
   * another company can be listed even on an owner connection.
   */
  private async userGroupsWithin(
    tx: PgConnection,
    tenantId: string,
    userIds: readonly string[],
  ): Promise<ReadonlyMap<string, readonly ScimUserGroup[]>> {
    if (userIds.length === 0) return new Map();
    const rows = await tx.query<{ readonly user_id: unknown; readonly group_id: unknown }>(
      `SELECT user_id, group_id FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND user_id = ANY($2::uuid[])`,
      [tenantId, [...userIds]],
    );
    const direct = new Map<string, string[]>(userIds.map((u) => [u, []]));
    for (const r of rows.rows) {
      const u = String(r.user_id);
      direct.set(u, [...(direct.get(u) ?? []), String(r.group_id)]);
    }
    const anyGroups = [...direct.values()].some((g) => g.length > 0);
    if (!anyGroups) return new Map([...direct.keys()].map((u) => [u, []]));
    const edges = await tx.query<{
      readonly parent_group_id: unknown;
      readonly child_group_id: unknown;
    }>(
      `SELECT parent_group_id, child_group_id FROM ${this.groupChildren} WHERE tenant_id = $1::uuid`,
      [tenantId],
    );
    const graph = GroupGraph.of(
      edges.rows.map((r) => ({
        parentGroupId: String(r.parent_group_id),
        childGroupId: String(r.child_group_id),
      })),
    );
    const reached = graph.ancestors([...direct.values()].flat());
    const named = await tx.query<{ readonly id: unknown; readonly display_name: unknown }>(
      `SELECT id, display_name FROM ${this.groups} WHERE tenant_id = $1::uuid AND id = ANY($2::uuid[])`,
      [tenantId, [...reached]],
    );
    const names = new Map(named.rows.map((r) => [String(r.id), String(r.display_name)]));
    return userGroupsOf(direct, graph, names);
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
      if (pgCode(err) === "23505" && constraintOf(err).includes("scim_groups"))
        throw new ScimGroupNameTaken();
      throw err;
    }
  }

  private groupTx(tx: PgConnection, tenantId: string): ScimGroupTx {
    const groupColumns = "id, display_name, external_id, created_at, updated_at";
    const mappingColumns =
      "id, match_kind, match_value, role, created_by, updated_by, created_at, updated_at, removing_since";
    const one = async (sql: string, params: unknown[]): Promise<StoredScimGroup | null> => {
      const row = (await tx.query<Record<string, unknown>>(sql, params)).rows[0];
      return row === undefined ? null : this.rowToGroup(row);
    };
    return {
      lock: () => this.lockConnectionWithin(tx, tenantId),
      groupById: (id) =>
        one(
          `SELECT ${groupColumns} FROM ${this.groups} WHERE tenant_id = $1::uuid AND id = $2::uuid`,
          [tenantId, id],
        ),
      backfillDisplayNameKeys: async () => {
        const missing = await tx.query<{ readonly id: unknown; readonly display_name: unknown }>(
          `SELECT id, display_name FROM ${this.groups} WHERE tenant_id = $1::uuid AND display_name_key IS NULL ORDER BY created_at, id`,
          [tenantId],
        );
        if (missing.rows.length === 0) return;
        const named = missing.rows.map((r) => ({
          id: String(r["id"]),
          name: String(r["display_name"]),
        }));
        const wanted = named.map((n) => ({ id: n.id, key: displayNameKey(n.name) }));
        const held = await tx.query<{ readonly display_name_key: unknown }>(
          `SELECT display_name_key FROM ${this.groups} WHERE tenant_id = $1::uuid AND display_name_key = ANY($2::text[])`,
          [tenantId, [...new Set(wanted.map((w) => w.key))]],
        );
        const taken = new Set(held.rows.map((r) => String(r["display_name_key"])));
        // The oldest group keeps a key; a later one whose name differs only in case stays without.
        const fill: { id: string; key: string }[] = [];
        for (const w of wanted) {
          if (taken.has(w.key)) continue;
          taken.add(w.key);
          fill.push(w);
        }
        if (fill.length === 0) return;
        await tx.query(
          `UPDATE ${this.groups} g SET display_name_key = v.k FROM unnest($2::uuid[], $3::text[]) AS v(id, k)` +
            " WHERE g.tenant_id = $1::uuid AND g.id = v.id AND g.display_name_key IS NULL",
          [tenantId, fill.map((f) => f.id), fill.map((f) => f.key)],
        );
      },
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
            `INSERT INTO ${this.groups} (id, tenant_id, display_name, external_id, display_name_key)` +
              ` VALUES ($1::uuid, $2::uuid, $3, $4, $5) RETURNING ${groupColumns}`,
            [
              input.id,
              tenantId,
              input.displayName,
              input.externalId,
              displayNameKey(input.displayName),
            ],
          )
        ).rows[0];
        if (row === undefined) throw new Error("INSERT INTO scim_groups did not return a row");
        return this.rowToGroup(row);
      },
      updateGroup: async (id, input) => {
        const row = (
          await tx.query<Record<string, unknown>>(
            // A legacy case-twin keeps no key while the older group holds it (ADR-0602): writing the
            // key would break the unique constraint on an update that did not change the name.
            `UPDATE ${this.groups} SET display_name = $3, external_id = $4, updated_at = now(),` +
              ` display_name_key = CASE WHEN EXISTS (SELECT 1 FROM ${this.groups} o` +
              ` WHERE o.tenant_id = $1::uuid AND o.display_name_key = $5 AND o.id <> $2::uuid) THEN NULL ELSE $5 END` +
              ` WHERE tenant_id = $1::uuid AND id = $2::uuid RETURNING ${groupColumns}`,
            [tenantId, id, input.displayName, input.externalId, displayNameKey(input.displayName)],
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
        await tx.query(
          `DELETE FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND group_id = $2::uuid`,
          [tenantId, id],
        );
        await tx.query(`DELETE FROM ${this.groups} WHERE tenant_id = $1::uuid AND id = $2::uuid`, [
          tenantId,
          id,
        ]);
      },
      addMembers: async (groupId, userIds) => {
        if (userIds.length === 0) return;
        await tx.query(
          `INSERT INTO ${this.groupMembers} (tenant_id, group_id, user_id)` +
            " SELECT $1::uuid, $2::uuid, u FROM unnest($3::uuid[]) AS u ON CONFLICT DO NOTHING",
          [tenantId, groupId, [...userIds]],
        );
        await tx.query(
          `UPDATE ${this.groups} SET updated_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`,
          [tenantId, groupId],
        );
      },
      removeMembers: async (groupId, userIds) => {
        if (userIds.length === 0) return;
        await tx.query(
          `DELETE FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND group_id = $2::uuid AND user_id = ANY($3::uuid[])`,
          [tenantId, groupId, [...userIds]],
        );
        await tx.query(
          `UPDATE ${this.groups} SET updated_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`,
          [tenantId, groupId],
        );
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
        const result = await tx.query<{
          readonly parent_group_id: unknown;
          readonly child_group_id: unknown;
        }>(
          `SELECT parent_group_id, child_group_id FROM ${this.groupChildren} WHERE tenant_id = $1::uuid ORDER BY parent_group_id, child_group_id`,
          [tenantId],
        );
        return result.rows.map((r) => ({
          parentGroupId: String(r.parent_group_id),
          childGroupId: String(r.child_group_id),
        }));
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
          throw new Error(
            "a nested group link named a group that is not this company's, or one already linked",
          );
        }
        await tx.query(
          `UPDATE ${this.groups} SET updated_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`,
          [tenantId, parentId],
        );
      },
      removeChildGroups: async (parentId, childIds) => {
        if (childIds.length === 0) return;
        await tx.query(
          `DELETE FROM ${this.groupChildren} WHERE tenant_id = $1::uuid AND parent_group_id = $2::uuid AND child_group_id = ANY($3::uuid[])`,
          [tenantId, parentId, [...childIds]],
        );
        await tx.query(
          `UPDATE ${this.groups} SET updated_at = now() WHERE tenant_id = $1::uuid AND id = $2::uuid`,
          [tenantId, parentId],
        );
      },
      visibleMembers: async (userIds) => {
        if (userIds.length === 0) return new Map();
        const result = await tx.query<Record<string, unknown>>(
          `${this.memberSelect(" AND u.id = ANY($2::uuid[])")}`,
          [tenantId, [...userIds]],
        );
        const out = new Map<string, { readonly linked: boolean; readonly email: string }>();
        for (const row of result.rows) {
          out.set(String(row["id"]), {
            linked: row["user_name"] !== null && row["user_name"] !== undefined,
            email: String(row["email"]),
          });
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
      membersOfGroupsPage: async (groupIds, afterUserId, limit) => {
        if (groupIds.length === 0 || limit <= 0) return [];
        const result = await tx.query<{ readonly user_id: unknown }>(
          `SELECT DISTINCT user_id FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND group_id = ANY($2::uuid[])` +
            " AND ($3::uuid IS NULL OR user_id > $3::uuid) ORDER BY user_id LIMIT $4",
          [tenantId, [...groupIds], afterUserId, limit],
        );
        return result.rows.map((r) => String(r["user_id"]));
      },
      countMembersOfGroups: async (groupIds) => {
        if (groupIds.length === 0) return 0;
        const result = await tx.query<{ readonly n: unknown }>(
          `SELECT count(DISTINCT user_id)::int AS n FROM ${this.groupMembers} WHERE tenant_id = $1::uuid AND group_id = ANY($2::uuid[])`,
          [tenantId, [...groupIds]],
        );
        return Number(result.rows[0]?.n ?? 0);
      },
      markMappingsRemoving: async (match, values) => {
        if (values.length === 0) return;
        await tx.query(
          `UPDATE ${this.groupRoles} SET removing_since = COALESCE(removing_since, now()), updated_at = now()` +
            " WHERE tenant_id = $1::uuid AND match_kind = $2 AND match_value = ANY($3::text[])",
          [tenantId, match, [...values]],
        );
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
              " updated_by = EXCLUDED.updated_by, removing_since = NULL, updated_at = now()" +
              ` RETURNING ${mappingColumns}`,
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
        await tx.query(
          `UPDATE ${this.users} SET session_epoch = session_epoch + 1, updated_at = now() WHERE id = $1::uuid`,
          [userId],
        );
      },
    };
  }

  private groupFilterClause(filter: ScimGroupFilter | null): {
    readonly sql: string;
    readonly params: unknown[];
  } {
    if (filter === null) return { sql: "", params: [] };
    switch (filter.attribute) {
      case "displayName":
        // Ignoring case (ADR-0602), by the key the uniqueness is enforced over. A group stored before
        // the key existed and not yet given one is matched by Postgres's lower() meanwhile.
        return {
          sql: " AND (g.display_name_key = $2 OR (g.display_name_key IS NULL AND lower(g.display_name) = lower($3)))",
          params: [displayNameKey(filter.value), filter.value],
        };
      case "externalId":
        return { sql: " AND g.external_id = $2", params: [filter.value] };
      case "id":
        return filter.value === ""
          ? { sql: " AND false", params: [] }
          : { sql: " AND g.id = $2::uuid", params: [filter.value] };
    }
  }

  /** A page of the company's groups, each with its member ids unless `withMembers` is false. */
  async listGroups(
    tenantId: string,
    filter: ScimGroupFilter | null,
    offset: number,
    limit: number,
    withMembers: boolean,
  ): Promise<{
    readonly total: number;
    readonly groups: readonly {
      readonly group: StoredScimGroup;
      readonly members: ScimGroupMembers | null;
    }[];
  }> {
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
        const nested = await tx.query<{
          readonly parent_group_id: unknown;
          readonly child_group_id: unknown;
        }>(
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
          members: withMembers
            ? { users: members.get(group.id) ?? [], groups: children.get(group.id) ?? [] }
            : null,
        })),
      };
    });
  }

  /** One group with its members (or `null` members when not wanted); `null` for no such group here. */
  async group(
    tenantId: string,
    id: string,
    withMembers: boolean,
  ): Promise<{
    readonly group: StoredScimGroup;
    readonly members: ScimGroupMembers | null;
  } | null> {
    const page = await this.listGroups(tenantId, { attribute: "id", value: id }, 0, 1, withMembers);
    return page.groups[0] ?? null;
  }

  /** The company's groups with these ids, in id order; the overview's ancestors off the page. */
  private async groupsByIdWithin(
    tx: PgConnection,
    tenantId: string,
    ids: readonly string[],
  ): Promise<readonly StoredScimGroup[]> {
    if (ids.length === 0) return [];
    const result = await tx.query<Record<string, unknown>>(
      `SELECT id, display_name, external_id, created_at, updated_at FROM ${this.groups}` +
        " WHERE tenant_id = $1::uuid AND id = ANY($2::uuid[]) ORDER BY id",
      [tenantId, [...ids]],
    );
    return result.rows.map((r) => this.rowToGroup(r));
  }

  /**
   * One page of the console's picture (ADR-0602): the company's groups in display-name order after
   * `page.after`, each with its member count; every mapping; every group-inside-group link; the
   * groups above the page's groups that are not on it (so a group's inherited role is resolved
   * whatever page its ancestor is on); how many groups each mapping names, counted over the whole
   * company; and where the next page starts.
   */
  async groupOverview(
    tenantId: string,
    page: {
      readonly after: { readonly displayName: string; readonly id: string } | null;
      readonly limit: number;
    },
  ): Promise<{
    readonly groups: readonly { readonly group: StoredScimGroup; readonly memberCount: number }[];
    readonly mappings: readonly ScimGroupRoleMapping[];
    readonly edges: readonly GroupEdge[];
    readonly related: readonly StoredScimGroup[];
    readonly matchedCounts: ReadonlyMap<string, number>;
    readonly next: { readonly displayName: string; readonly id: string } | null;
  }> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const rows = await tx.query<Record<string, unknown>>(
        `SELECT g.id, g.display_name, g.external_id, g.created_at, g.updated_at,` +
          ` (SELECT count(*)::int FROM ${this.groupMembers} gm WHERE gm.tenant_id = g.tenant_id AND gm.group_id = g.id) AS member_count` +
          ` FROM ${this.groups} g WHERE g.tenant_id = $1::uuid` +
          " AND ($2::text IS NULL OR (g.display_name, g.id) > ($2::text, $3::uuid))" +
          " ORDER BY g.display_name, g.id LIMIT $4",
        [tenantId, page.after?.displayName ?? null, page.after?.id ?? null, page.limit + 1],
      );
      const pageRows = rows.rows.slice(0, page.limit);
      const groups = pageRows.map((r) => ({
        group: this.rowToGroup(r),
        memberCount: Number(r["member_count"] ?? 0),
      }));
      const last = groups[groups.length - 1];
      const next =
        rows.rows.length > page.limit && last !== undefined
          ? { displayName: last.group.displayName, id: last.group.id }
          : null;

      const groupTx = this.groupTx(tx, tenantId);
      const mappings = await groupTx.mappings();
      const edges = await groupTx.groupEdges();
      const onPage = new Set(groups.map((g) => g.group.id));
      const above = [...GroupGraph.of(edges).ancestors(onPage)].filter((id) => !onPage.has(id));
      const related = await this.groupsByIdWithin(tx, tenantId, above);

      // How many groups each mapping names, over the whole company rather than this page.
      const externalIds = [
        ...new Set(mappings.filter((m) => m.match === "external_id").map((m) => m.value)),
      ];
      const names = mappings.filter((m) => m.match === "display_name").map((m) => m.value);
      const byExternal = new Map<string, number>();
      const byKey = new Map<string, number>();
      const byLower = new Map<string, number>();
      if (externalIds.length > 0) {
        const r = await tx.query<{ readonly v: unknown; readonly n: unknown }>(
          `SELECT external_id AS v, count(*)::int AS n FROM ${this.groups} WHERE tenant_id = $1::uuid AND external_id = ANY($2::text[]) GROUP BY external_id`,
          [tenantId, externalIds],
        );
        for (const row of r.rows) byExternal.set(String(row.v), Number(row.n));
      }
      if (names.length > 0) {
        const r = await tx.query<{ readonly v: unknown; readonly n: unknown }>(
          `SELECT display_name_key AS v, count(*)::int AS n FROM ${this.groups} WHERE tenant_id = $1::uuid AND display_name_key = ANY($2::text[]) GROUP BY display_name_key`,
          [tenantId, [...new Set(names.map(displayNameKey))]],
        );
        for (const row of r.rows) byKey.set(String(row.v), Number(row.n));
        // A group stored before the key existed and not yet given one, counted by lower() meanwhile.
        const legacy = await tx.query<{ readonly v: unknown; readonly n: unknown }>(
          `SELECT x AS v, count(g.id)::int AS n FROM unnest($2::text[]) AS x JOIN ${this.groups} g` +
            " ON g.tenant_id = $1::uuid AND g.display_name_key IS NULL AND lower(g.display_name) = lower(x) GROUP BY x",
          [tenantId, [...new Set(names)]],
        );
        for (const row of legacy.rows) byLower.set(String(row.v), Number(row.n));
      }
      const matchedCounts = new Map<string, number>();
      for (const m of mappings) {
        matchedCounts.set(
          m.id,
          m.match === "external_id"
            ? (byExternal.get(m.value) ?? 0)
            : (byKey.get(displayNameKey(m.value)) ?? 0) + (byLower.get(m.value) ?? 0),
        );
      }
      return { groups, mappings, edges, related, matchedCounts, next };
    });
  }
}
