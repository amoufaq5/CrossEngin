import { randomUUID } from "node:crypto";

import type { RawHttpRequest, RawHttpResponse } from "./http.js";
import {
  applyGroupChange,
  groupResourceType,
  groupSchema,
  membersExcluded,
  readGroupBody,
  readGroupFilter,
  readGroupPatch,
  renderScimGroup,
  SCIM_GROUP_SCHEMA,
  ScimGroupAuditRefused,
  ScimGroupNameTaken,
  type ScimGroupAuditPlan,
  type ScimGroupChange,
} from "./scim-groups.js";
import {
  applyScimPatch,
  desiredFromMember,
  linkChanges,
  memberIsActive,
  readPage,
  readUserBody,
  readUserFilter,
  renderListResponse,
  renderScimUser,
  SCIM_BASE_PATH,
  SCIM_CONTENT_TYPE,
  SCIM_SCHEMA,
  scimError,
  scimErrorBody,
  serviceProviderConfig,
  userLevelChanges,
  userGroupsExcluded,
  userResourceType,
  userSchema,
  type ScimDesired,
  type ScimError,
  type ScimMember,
} from "./scim-protocol.js";
import {
  digestsEqual,
  parseScimToken,
  ScimUniquenessConflict,
  scimTokenDigest,
  type PostgresScimStore,
  type ScimWritePlan,
} from "./scim-store.js";

/**
 * SCIM 2.0 user provisioning for a company's identity provider (ADR-0575): `/scim/v2/Users` and the
 * three discovery documents, mounted ahead of the gateway because a provider presents a SCIM token as
 * `Authorization: Bearer`, which the gateway would read as a JWT.
 *
 * ## What a provider may do, and what it may not
 *
 * It may create a person, find them by `userName` / `externalId` / address, change the address, name
 * and `externalId` it manages, deactivate them (`active: false`) and delete them. Every act lands in
 * **this company only**: a person is a `meta.users` row and a membership, and deactivating or deleting
 * revokes the membership here and nowhere else — the person and every other company's membership are
 * untouched, and the row is never deleted.
 *
 * Three refusals carry the rules that keep one company's directory from reaching another's people:
 *
 *  - **An address held by a person in another company, who has no membership here, is not taken
 *    over** (409 `uniqueness`). ADR-0490 decided that a sign-in matches a person and never makes one a
 *    member, because an address match is a much weaker statement than a grant an operator made. A
 *    provisioning token is a delegated grant — but only of this company's authority, and whether a
 *    person another company holds should also join this one is not this company's directory's to
 *    decide. An operator grants that membership; afterwards the provider adopts it like any other.
 *    An address whose person holds no membership in any company, in any status, is linked and
 *    granted, since no company holds them. A membership revoked here by hand is not revived either: it
 *    would restore whatever role it held, which may be more than this token may grant.
 *  - **A person who also belongs to another company keeps the address and name they have** (403):
 *    `meta.users` is one row per person, so changing it here changes how every other company sees them
 *    and the address they sign in with there. Only a person whose every membership is in this company
 *    has a row this company's directory may rewrite. Activation and the provider's own fields
 *    (`userName`, `externalId`, given and family names, which live on this company's link row) are
 *    always this company's.
 *  - **A person the platform operator suspended or retired cannot be switched back on** (403): the
 *    platform's hold outranks a company's directory.
 *
 * Every write is recorded in `meta.audit_log` at this company's scope **before** it is made, and an
 * unrecordable one is a 503 — the house rule for a privileged write (ADR-0313). A refusal changes
 * nothing and is a log line, the login's rule.
 *
 * Groups are served since ADR-0580 (`/Groups`, its resource type and schema): a group is stored with
 * its members and grants nothing until a company administrator maps it to a role in Settings → SCIM;
 * a person in a mapped group then holds that role as a secondary role here. `scim-groups.ts` holds the
 * rules; every group write runs under the company's provisioning lock and is recorded first.
 */

export interface ScimAuthenticated {
  readonly tenantId: string;
  readonly connectionId: string;
  readonly defaultRole: string;
}

export type ScimAuditOperation =
  | "scim.user_provisioned"
  | "scim.user_linked"
  | "scim.user_updated"
  | "scim.user_deactivated"
  | "scim.user_reactivated"
  | "scim.user_deprovisioned"
  | "scim.user_roles_changed"
  | "scim.group_created"
  | "scim.group_updated"
  | "scim.group_deleted";

export interface ScimAuditEvent {
  readonly operation: ScimAuditOperation;
  readonly tenantId: string;
  readonly connectionId: string;
  /** The person, when known before the write; a new person's id is minted by the write itself. */
  readonly userId: string | null;
  /** The group a group act is about (ADR-0580); absent for a user act. */
  readonly groupId?: string | null;
  /** Names of what changed and the resulting state — never an address or a name (the trail outlives an erasure). */
  readonly after: Readonly<Record<string, unknown>>;
}

export interface ScimInterceptorContext {
  readonly store: Pick<
    PostgresScimStore,
    | "connection"
    | "touch"
    | "listMembers"
    | "member"
    | "memberByUserName"
    | "userByEmail"
    | "membership"
    | "apply"
    | "inGroupTransaction"
    | "listGroups"
    | "group"
  >;
  /** `meta.tenants.status`, or `null` for no such tenant. */
  readonly tenantStatus: (tenantId: string) => Promise<string | null>;
  /** Whether a state refuses writes, and whether it refuses reads — `@crossengin/tenant-lifecycle`'s. */
  readonly blocksWrites: (status: string) => boolean;
  readonly blocksReads: (status: string) => boolean;
  /** The roles this company is served, or `null` when that cannot be named right now. */
  readonly rolesFor: (tenantId: string) => Promise<ReadonlySet<string> | null>;
  /** Roles no company may grant: the platform's own authorities (H-04). */
  readonly platformAuthorityRoles: ReadonlySet<string>;
  /** How many companies other than `tenantId` hold a membership for this person, in any status. */
  readonly otherCompanyMemberships: (userId: string, tenantId: string) => Promise<number>;
  /** Records an act; a throw means it was not recorded and must not be made. */
  readonly audit: (event: ScimAuditEvent) => Promise<void>;
  /**
   * Consulted on a request whose credential did not authenticate; a non-null answer (a 429) is sent
   * instead of the 401. Bounds guessing without throttling a provider that does authenticate.
   */
  readonly onAuthFailure?: (raw: RawHttpRequest) => RawHttpResponse | null;
  /** `http` or `https`, for the absolute `meta.location` a resource carries. */
  readonly scheme: "http" | "https";
  readonly onMembershipActivated?: (tenantId: string) => void;
  readonly onUserIdentityChanged?: (userId: string) => void;
  /**
   * A group change took a role away and advanced the person's session generation (ADR-0580): drop
   * this process's cached session standing so the old session stops here at once, not after its TTL.
   */
  readonly onSessionsEnded?: (userId: string) => void;
  readonly onRefusal?: (info: {
    readonly tenantId: string | null;
    readonly status: number;
    readonly detail: string;
  }) => void;
  readonly onError?: (err: unknown) => void;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 256 * 1024;

function scimJson(
  status: number,
  body: unknown,
  extra: Readonly<Record<string, string>> = {},
): RawHttpResponse {
  return {
    status,
    headers: { "content-type": SCIM_CONTENT_TYPE, "cache-control": "no-store", ...extra },
    body: new TextEncoder().encode(JSON.stringify(body)),
  };
}

function errorResponse(
  err: ScimError,
  extra: Readonly<Record<string, string>> = {},
): RawHttpResponse {
  return scimJson(err.status, scimErrorBody(err), extra);
}

function header(raw: RawHttpRequest, name: string): string | null {
  const v = raw.headers[name];
  if (Array.isArray(v)) return v.length === 1 ? (v[0] ?? null) : null;
  return v ?? null;
}

/** Whether a request's path is under the SCIM base — the interceptor answers only those. */
export function isScimPath(url: string): boolean {
  const path = url.split("?")[0] ?? "";
  return path === SCIM_BASE_PATH || path.startsWith(`${SCIM_BASE_PATH}/`);
}

type ScimRoute =
  | { readonly kind: "service_provider_config" }
  | { readonly kind: "resource_types" }
  | { readonly kind: "resource_type_user" }
  | { readonly kind: "resource_type_group" }
  | { readonly kind: "schemas" }
  | { readonly kind: "schema_user" }
  | { readonly kind: "schema_group" }
  | { readonly kind: "users" }
  | { readonly kind: "user"; readonly id: string }
  | { readonly kind: "groups" }
  | { readonly kind: "group"; readonly id: string }
  | { readonly kind: "unsupported"; readonly what: string };

function route(path: string): ScimRoute {
  const rest = path.slice(SCIM_BASE_PATH.length).replace(/\/+$/, "");
  let segments: string[];
  try {
    segments = rest
      .split("/")
      .filter((s) => s !== "")
      .map((s) => decodeURIComponent(s));
  } catch {
    // A malformed escape names no endpoint: a 404 rather than the catch-all 500.
    return { kind: "unsupported", what: rest.replace(/^\/+/, "") };
  }
  const first = (segments[0] ?? "").toLowerCase();
  if (segments.length === 1 && first === "serviceproviderconfig")
    return { kind: "service_provider_config" };
  if (first === "resourcetypes") {
    if (segments.length === 1) return { kind: "resource_types" };
    if (segments.length === 2 && segments[1] === "User") return { kind: "resource_type_user" };
    if (segments.length === 2 && segments[1] === "Group") return { kind: "resource_type_group" };
  }
  if (first === "schemas") {
    if (segments.length === 1) return { kind: "schemas" };
    if (segments.length === 2 && segments[1] === SCIM_SCHEMA.user) return { kind: "schema_user" };
    if (segments.length === 2 && segments[1] === SCIM_GROUP_SCHEMA) return { kind: "schema_group" };
  }
  if (first === "users") {
    if (segments.length === 1) return { kind: "users" };
    if (segments.length === 2) return { kind: "user", id: segments[1] as string };
  }
  if (first === "groups") {
    if (segments.length === 1) return { kind: "groups" };
    if (segments.length === 2) return { kind: "group", id: segments[1] as string };
  }
  return { kind: "unsupported", what: segments.join("/") || "/" };
}

function readJson(
  body: Uint8Array | null,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly err: ScimError } {
  if (body === null || body.length === 0) {
    return { ok: false, err: scimError(400, "invalidSyntax", "the request needs a JSON body") };
  }
  if (body.length > MAX_BODY_BYTES) {
    return { ok: false, err: scimError(413, null, "the request body is too large") };
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(body)) as unknown };
  } catch {
    return { ok: false, err: scimError(400, "invalidSyntax", "the request body is not JSON") };
  }
}

export function buildScimInterceptor(
  ctx: ScimInterceptorContext,
): (raw: RawHttpRequest, body: Uint8Array | null) => Promise<RawHttpResponse | null> {
  const refuse = (tenantId: string | null, err: ScimError): RawHttpResponse => {
    ctx.onRefusal?.({ tenantId, status: err.status, detail: err.detail });
    return errorResponse(err);
  };

  const authenticate = async (raw: RawHttpRequest): Promise<ScimAuthenticated | null> => {
    const authorization = header(raw, "authorization");
    if (authorization === null) return null;
    const m = /^Bearer\s+(\S+)\s*$/i.exec(authorization.trim());
    if (m === null) return null;
    const token = m[1] as string;
    const named = parseScimToken(token);
    if (named === null) return null;
    const connection = await ctx.store.connection(named.tenantId);
    if (connection === null || connection.tokenSha256 === null) return null;
    if (!digestsEqual(scimTokenDigest(token), connection.tokenSha256)) return null;
    return {
      tenantId: connection.tenantId,
      connectionId: connection.id,
      defaultRole: connection.defaultRole,
    };
  };

  const record = async (event: ScimAuditEvent): Promise<RawHttpResponse | null> => {
    try {
      await ctx.audit(event);
      return null;
    } catch (err) {
      ctx.onError?.(err);
      return errorResponse(
        scimError(503, null, "the change could not be recorded, so it was not made; try again"),
      );
    }
  };

  /** The default role, checked again at the moment it is granted: the company's manifest may have moved. */
  const grantableRole = async (auth: ScimAuthenticated): Promise<string | ScimError> => {
    const roles = await ctx.rolesFor(auth.tenantId);
    if (roles === null)
      return scimError(503, null, "this company's roles cannot be read right now; try again");
    if (!roles.has(auth.defaultRole) || ctx.platformAuthorityRoles.has(auth.defaultRole)) {
      return scimError(
        409,
        null,
        `the default role ${JSON.stringify(auth.defaultRole)} is no longer one this company may grant;` +
          " an administrator must choose another in Settings → SCIM",
      );
    }
    return auth.defaultRole;
  };

  const origin = (raw: RawHttpRequest): string => {
    const host = header(raw, "host") ?? "localhost";
    return `${ctx.scheme}://${host}`;
  };

  const readMember = async (
    tenantId: string,
    id: string,
    withGroups: boolean,
  ): Promise<ScimMember | null> =>
    UUID_RE.test(id) ? ctx.store.member(tenantId, id.toLowerCase(), withGroups) : null;

  const notFound = (tenantId: string): RawHttpResponse =>
    refuse(tenantId, scimError(404, null, "no such user in this company"));

  /* ------------------------------------------------------------------------------- create */

  const create = async (
    raw: RawHttpRequest,
    auth: ScimAuthenticated,
    body: unknown,
  ): Promise<RawHttpResponse> => {
    const desired = readUserBody(body);
    if ("status" in desired) return refuse(auth.tenantId, desired);
    const role = await grantableRole(auth);
    if (typeof role !== "string") return refuse(auth.tenantId, role);
    // A member the company added by hand answers a userName lookup by their address, so a create
    // naming that same address is the provider adopting them (handled below) and not a duplicate.
    const sameName = await ctx.store.memberByUserName(auth.tenantId, desired.userName);
    if (sameName !== null && (sameName.linked || sameName.email !== desired.email)) {
      return refuse(
        auth.tenantId,
        scimError(409, "uniqueness", "a member of this company already has this userName"),
      );
    }
    const existing = await ctx.store.userByEmail(desired.email);
    let plan: ScimWritePlan;
    let operation: ScimAuditOperation;
    if (existing === null) {
      plan = { kind: "create_user", desired, role };
      operation = "scim.user_provisioned";
    } else {
      if (existing.status !== "active") {
        return refuse(
          auth.tenantId,
          scimError(
            409,
            "uniqueness",
            "this address belongs to an account the platform operator suspended or retired",
          ),
        );
      }
      const here = await ctx.store.membership(auth.tenantId, existing.id);
      if (here !== null) {
        const member = await ctx.store.member(auth.tenantId, existing.id, false);
        if (member === null) {
          // Revoked here by hand and never adopted: reviving it would restore whatever role it held,
          // which may be more than the default role this token is allowed to grant.
          return refuse(
            auth.tenantId,
            scimError(
              409,
              "uniqueness",
              "this person's membership in this workspace was revoked; an administrator must restore it" +
                " here, after which the provider can manage it",
            ),
          );
        }
        if (member.linked) {
          return refuse(
            auth.tenantId,
            scimError(
              409,
              "uniqueness",
              "this address belongs to a member the provider already manages under another userName",
            ),
          );
        }
        const refusal = await sharedPersonRefusal(auth.tenantId, member, desired);
        if (refusal !== null) return refuse(auth.tenantId, refusal);
        plan = {
          kind: "adopt",
          userId: existing.id,
          desired,
          grantRole: null,
          writeUserFields: userLevelChanges(member, desired).length > 0,
        };
      } else {
        const others = await ctx.otherCompanyMemberships(existing.id, auth.tenantId);
        if (others > 0) {
          return refuse(
            auth.tenantId,
            scimError(
              409,
              "uniqueness",
              "this address belongs to a person in another workspace; a platform operator must grant them" +
                " a membership here, after which the provider can manage it",
            ),
          );
        }
        plan = {
          kind: "adopt",
          userId: existing.id,
          desired,
          grantRole: role,
          writeUserFields: true,
        };
      }
      operation = "scim.user_linked";
    }
    const refused = await record({
      operation,
      tenantId: auth.tenantId,
      connectionId: auth.connectionId,
      userId: plan.kind === "adopt" ? plan.userId : null,
      after: {
        role: plan.kind === "adopt" && plan.grantRole === null ? null : role,
        active: desired.active,
      },
    });
    if (refused !== null) return refused;
    return write(raw, auth, plan, 201);
  };

  /** A person who also belongs to another company keeps the address and name they have. */
  const sharedPersonRefusal = async (
    tenantId: string,
    member: ScimMember,
    desired: ScimDesired,
  ): Promise<ScimError | null> => {
    const changes = userLevelChanges(member, desired);
    if (changes.length === 0) return null;
    if ((await ctx.otherCompanyMemberships(member.userId, tenantId)) === 0) return null;
    return scimError(
      403,
      null,
      `this person also belongs to another workspace, so their ${changes.join(" and ")} cannot be changed` +
        " from this company's directory; align it in the provider, or ask a platform operator",
    );
  };

  const write = async (
    raw: RawHttpRequest,
    auth: ScimAuthenticated,
    plan: ScimWritePlan,
    status: number,
  ): Promise<RawHttpResponse> => {
    let outcome: { readonly userId: string; readonly activated: boolean };
    try {
      outcome = await ctx.store.apply(auth.tenantId, plan);
    } catch (err) {
      if (err instanceof ScimUniquenessConflict)
        return refuse(auth.tenantId, scimError(409, "uniqueness", err.message));
      throw err;
    }
    if (outcome.activated) ctx.onMembershipActivated?.(auth.tenantId);
    if (plan.kind !== "deprovision") ctx.onUserIdentityChanged?.(outcome.userId);
    if (status === 204)
      return { status: 204, headers: { "cache-control": "no-store" }, body: null };
    const member = await ctx.store.member(auth.tenantId, outcome.userId);
    if (member === null)
      return errorResponse(scimError(500, null, "the user was written and cannot be read back"));
    const resource = renderScimUser(member, origin(raw));
    const location = (resource["meta"] as { location: string }).location;
    return scimJson(status, resource, status === 201 ? { location } : {});
  };

  /* ------------------------------------------------------------------------- replace/patch */

  const update = async (
    raw: RawHttpRequest,
    auth: ScimAuthenticated,
    member: ScimMember,
    desired: ScimDesired,
  ): Promise<RawHttpResponse> => {
    const wasActive = memberIsActive(member);
    if (desired.active && member.userStatus !== "active") {
      return refuse(
        auth.tenantId,
        scimError(
          403,
          null,
          "the platform operator suspended or retired this person, so this company cannot switch them on",
        ),
      );
    }
    const userChanges = userLevelChanges(member, desired);
    const refusal = await sharedPersonRefusal(auth.tenantId, member, desired);
    if (refusal !== null) return refuse(auth.tenantId, refusal);
    if (userChanges.includes("email")) {
      const holder = await ctx.store.userByEmail(desired.email);
      if (holder !== null && holder.id !== member.userId) {
        return refuse(
          auth.tenantId,
          scimError(409, "uniqueness", "another person already holds this email address"),
        );
      }
    }
    const linkFields = linkChanges(member, desired);
    if (linkFields.includes("userName")) {
      const holder = await ctx.store.memberByUserName(auth.tenantId, desired.userName);
      if (holder !== null && holder.userId !== member.userId) {
        return refuse(
          auth.tenantId,
          scimError(409, "uniqueness", "another member of this company already has this userName"),
        );
      }
    }
    const activeChange = desired.active !== wasActive;
    const changed = [...userChanges, ...linkFields, ...(activeChange ? ["active"] : [])];
    if (changed.length === 0 && member.linked) {
      return scimJson(200, renderScimUser(member, origin(raw)));
    }
    const operation: ScimAuditOperation = activeChange
      ? desired.active
        ? "scim.user_reactivated"
        : "scim.user_deactivated"
      : member.linked
        ? "scim.user_updated"
        : "scim.user_linked";
    const refused = await record({
      operation,
      tenantId: auth.tenantId,
      connectionId: auth.connectionId,
      userId: member.userId,
      after: { changed, active: desired.active },
    });
    if (refused !== null) return refused;
    return write(
      raw,
      auth,
      {
        kind: "adopt",
        userId: member.userId,
        desired,
        grantRole: null,
        writeUserFields: userChanges.length > 0,
      },
      200,
    );
  };

  /* -------------------------------------------------------------------------------- groups */

  /** Every audit row a group change owes, recorded before its first write (ADR-0580). */
  const recordGroupPlan = async (
    auth: ScimAuthenticated,
    plan: ScimGroupAuditPlan,
  ): Promise<void> => {
    if (plan.event !== null) {
      await ctx.audit({
        operation: plan.event.kind as ScimAuditOperation,
        tenantId: auth.tenantId,
        connectionId: auth.connectionId,
        userId: null,
        groupId: plan.event.groupId,
        after: plan.event.after,
      });
    }
    for (const c of plan.roleChanges) {
      await ctx.audit({
        operation: "scim.user_roles_changed",
        tenantId: auth.tenantId,
        connectionId: auth.connectionId,
        userId: c.userId,
        after: {
          added: c.added,
          removed: c.removed,
          sessionsEnded: c.removed.length > 0,
          groupId: plan.event?.groupId ?? null,
        },
      });
    }
  };

  /**
   * Runs a group change under the company's lock. PATCH and DELETE answer 204, as Entra ID and Okta
   * both accept; a create answers 201 with the group, a PUT 200.
   */
  const groupChange = async (
    raw: RawHttpRequest,
    auth: ScimAuthenticated,
    change: ScimGroupChange,
    status: 200 | 201 | 204,
  ): Promise<RawHttpResponse> => {
    const served = await ctx.rolesFor(auth.tenantId);
    if (served === null)
      return refuse(
        auth.tenantId,
        scimError(503, null, "this company's roles cannot be read right now; try again"),
      );
    const grantable = new Set([...served].filter((role) => !ctx.platformAuthorityRoles.has(role)));
    let outcome;
    try {
      outcome = await ctx.store.inGroupTransaction(auth.tenantId, (tx) =>
        applyGroupChange(tx, change, { grantable, audit: (plan) => recordGroupPlan(auth, plan) }),
      );
    } catch (err) {
      if (err instanceof ScimGroupAuditRefused) {
        ctx.onError?.(err.refusal);
        return errorResponse(
          scimError(503, null, "the change could not be recorded, so it was not made; try again"),
        );
      }
      if (err instanceof ScimGroupNameTaken)
        return refuse(auth.tenantId, scimError(409, "uniqueness", err.message));
      throw err;
    }
    if (!outcome.ok) return refuse(auth.tenantId, outcome.error);
    for (const c of outcome.roleChanges) {
      ctx.onUserIdentityChanged?.(c.userId);
      if (c.removed.length > 0) ctx.onSessionsEnded?.(c.userId);
    }
    if (status === 204 || outcome.group === null)
      return { status: 204, headers: { "cache-control": "no-store" }, body: null };
    const resource = renderScimGroup(outcome.group, outcome.members, origin(raw));
    const location = (resource["meta"] as { location: string }).location;
    return scimJson(status, resource, status === 201 ? { location } : {});
  };

  /* ------------------------------------------------------------------------------ dispatch */

  return async (raw, body) => {
    if (!isScimPath(raw.url)) return null;
    try {
      const auth = await authenticate(raw);
      if (auth === null) {
        const limited = ctx.onAuthFailure?.(raw) ?? null;
        if (limited !== null) return limited;
        ctx.onRefusal?.({
          tenantId: null,
          status: 401,
          detail: "SCIM credential did not authenticate",
        });
        return errorResponse(scimError(401, null, "a valid SCIM bearer token is required"), {
          "www-authenticate": 'Bearer realm="scim"',
        });
      }
      const status = await ctx.tenantStatus(auth.tenantId);
      if (status === null || ctx.blocksReads(status)) {
        return errorResponse(scimError(401, null, "a valid SCIM bearer token is required"), {
          "www-authenticate": 'Bearer realm="scim"',
        });
      }
      // Fire-and-forget: the provider's last visit is a convenience the console shows, never a reason
      // to fail the provider's request.
      ctx.store.touch(auth.tenantId).catch((err: unknown) => ctx.onError?.(err));

      const [path = "", query = ""] = raw.url.split("?", 2);
      const params = new URLSearchParams(query);
      const method = raw.method.toUpperCase();
      const r = route(path);
      const writing =
        method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
      if (writing && ctx.blocksWrites(status)) {
        return refuse(
          auth.tenantId,
          scimError(
            403,
            null,
            `this company is ${status.replaceAll("_", " ")}, so its people cannot be changed`,
          ),
        );
      }
      const o = origin(raw);
      const onlyGet = (doc: () => unknown): RawHttpResponse =>
        method === "GET"
          ? scimJson(200, doc())
          : refuse(auth.tenantId, scimError(405, null, `${method} is not supported here`));

      switch (r.kind) {
        case "service_provider_config":
          return onlyGet(() => serviceProviderConfig(o));
        case "resource_types":
          return onlyGet(() =>
            renderListResponse([userResourceType(o), groupResourceType(o)], 2, 1),
          );
        case "resource_type_user":
          return onlyGet(() => userResourceType(o));
        case "resource_type_group":
          return onlyGet(() => groupResourceType(o));
        case "schemas":
          return onlyGet(() => renderListResponse([userSchema(o), groupSchema(o)], 2, 1));
        case "schema_user":
          return onlyGet(() => userSchema(o));
        case "schema_group":
          return onlyGet(() => groupSchema(o));
        case "unsupported":
          return refuse(
            auth.tenantId,
            scimError(
              404,
              null,
              `${SCIM_BASE_PATH}/${r.what} is not a SCIM endpoint this service serves`,
            ),
          );
        case "groups": {
          if (method === "GET") {
            const filter = readGroupFilter(params.get("filter"));
            if (filter !== null && "status" in filter) return refuse(auth.tenantId, filter);
            const page = readPage(params.get("startIndex"), params.get("count"));
            const result = await ctx.store.listGroups(
              auth.tenantId,
              filter,
              page.startIndex - 1,
              page.count,
              !membersExcluded(params),
            );
            return scimJson(
              200,
              renderListResponse(
                result.groups.map((g) => renderScimGroup(g.group, g.members, o)),
                result.total,
                page.startIndex,
              ),
            );
          }
          if (method === "POST") {
            const parsed = readJson(body);
            if (!parsed.ok) return refuse(auth.tenantId, parsed.err);
            const desired = readGroupBody(parsed.value);
            if ("status" in desired) return refuse(auth.tenantId, desired);
            return await groupChange(raw, auth, { kind: "create", id: randomUUID(), desired }, 201);
          }
          return refuse(
            auth.tenantId,
            scimError(405, null, `${method} is not supported on /Groups`),
          );
        }
        case "group": {
          if (!UUID_RE.test(r.id))
            return refuse(auth.tenantId, scimError(404, null, "no such group in this company"));
          const id = r.id.toLowerCase();
          if (method === "GET") {
            const found = await ctx.store.group(auth.tenantId, id, !membersExcluded(params));
            if (found === null)
              return refuse(auth.tenantId, scimError(404, null, "no such group in this company"));
            return scimJson(200, renderScimGroup(found.group, found.members, o));
          }
          if (method === "DELETE")
            return await groupChange(raw, auth, { kind: "delete", groupId: id }, 204);
          if (method === "PUT" || method === "PATCH") {
            const parsed = readJson(body);
            if (!parsed.ok) return refuse(auth.tenantId, parsed.err);
            if (method === "PUT") {
              const desired = readGroupBody(parsed.value);
              if ("status" in desired) return refuse(auth.tenantId, desired);
              return await groupChange(raw, auth, { kind: "replace", groupId: id, desired }, 200);
            }
            const ops = readGroupPatch(parsed.value);
            if ("status" in ops) return refuse(auth.tenantId, ops);
            return await groupChange(raw, auth, { kind: "patch", groupId: id, ops }, 204);
          }
          return refuse(
            auth.tenantId,
            scimError(405, null, `${method} is not supported on a group`),
          );
        }
        case "users": {
          if (method === "GET") {
            const filter = readUserFilter(params.get("filter"));
            if (filter !== null && "status" in filter) return refuse(auth.tenantId, filter);
            const page = readPage(params.get("startIndex"), params.get("count"));
            const result = await ctx.store.listMembers(
              auth.tenantId,
              filter,
              page.startIndex - 1,
              page.count,
              !userGroupsExcluded(params),
            );
            return scimJson(
              200,
              renderListResponse(
                result.members.map((m) => renderScimUser(m, o)),
                result.total,
                page.startIndex,
              ),
            );
          }
          if (method === "POST") {
            const parsed = readJson(body);
            if (!parsed.ok) return refuse(auth.tenantId, parsed.err);
            return await create(raw, auth, parsed.value);
          }
          return refuse(
            auth.tenantId,
            scimError(405, null, `${method} is not supported on /Users`),
          );
        }
        case "user": {
          // A User carries its read-only groups (ADR-0602) unless the provider asked for them to be
          // left out; a DELETE answers no body, so it does not read them.
          const withGroups = method !== "DELETE" && !userGroupsExcluded(params);
          const member = await readMember(auth.tenantId, r.id, withGroups);
          if (member === null) return notFound(auth.tenantId);
          if (method === "GET") return scimJson(200, renderScimUser(member, o));
          if (method === "DELETE") {
            const refused = await record({
              operation: "scim.user_deprovisioned",
              tenantId: auth.tenantId,
              connectionId: auth.connectionId,
              userId: member.userId,
              after: { active: false, rolesRemoved: member.groupRoles },
            });
            if (refused !== null) return refused;
            return await write(raw, auth, { kind: "deprovision", userId: member.userId }, 204);
          }
          if (method === "PUT" || method === "PATCH") {
            const parsed = readJson(body);
            if (!parsed.ok) return refuse(auth.tenantId, parsed.err);
            const desired =
              method === "PUT"
                ? readUserBody(parsed.value)
                : applyScimPatch(desiredFromMember(member), parsed.value);
            if ("status" in desired) return refuse(auth.tenantId, desired);
            return await update(raw, auth, member, desired);
          }
          return refuse(
            auth.tenantId,
            scimError(405, null, `${method} is not supported on a user`),
          );
        }
      }
    } catch (err) {
      ctx.onError?.(err);
      return errorResponse(scimError(500, null, "the request could not be completed"));
    }
  };
}
