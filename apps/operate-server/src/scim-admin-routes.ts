import { principalUserId, type PathSegment, type ResolvedPrincipal, type RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import { SHARED_ROUTE_REFUSALS, type ExtraGatewayRoute, type OpenApiRouteRefusal } from "@crossengin/operate-runtime";
import { z } from "zod";

import { roleNameIsScopeSafe } from "./platform-users.js";
import {
  applyGroupChange,
  GroupGraph,
  mappedRoleOf,
  mappingNamesGroup,
  SCIM_GROUP_LIMITS,
  SCIM_GROUP_MATCH_KINDS,
  ScimGroupAuditRefused,
  type ScimGroupAuditPlan,
  type ScimGroupChange,
} from "./scim-groups.js";
import { SCIM_BASE_PATH } from "./scim-protocol.js";
import { mintScimToken, type PostgresScimStore, type ScimConnection } from "./scim-store.js";

/**
 * Settings → SCIM (ADR-0575): a company administrator chooses the role a provisioned person is
 * granted, issues the bearer token the company's identity provider presents, and revokes it.
 *
 * ## Who may, and what they may choose
 *
 * A **person** holding a `--scim-admin-role` role in the company. A credential naming nobody is
 * refused, as for agents (ADR-0501): a token that provisions people is a delegation, and a delegation
 * is made by somebody.
 *
 * The default role must be one the company is served, must **not** be a platform authority (H-04 —
 * no company's directory hands out the platform's own roles, whoever set it up), and must be one the
 * administrator holds (`scim_role_escalation`, ADR-0448's rule): nobody can delegate authority they
 * lack, and the token's every grant is that role. The role is checked again each time a person is
 * provisioned, since the company's manifest may change after it was chosen.
 *
 * The token is returned once, in the response that minted it, with `cache-control: no-store`. Every
 * change is recorded in `meta.audit_log` **before** it is made, and an unrecordable one is a 503.
 *
 * ## Group mappings (ADR-0580)
 *
 * The same administrator maps a group the provider pushes — by its `externalId` or its `displayName`
 * — to one role, under the default role's three rules (served, not a platform authority, held by the
 * administrator). A mapping takes effect at once: everyone already in a group it names gains or loses
 * the role in the same transaction, each person's change recorded beside the mapping's. Removing a
 * mapping never widens anything, so it is not bound by the remover's roles. Like the default role, a
 * mapping is the administrator's decision when it is made: an administrator who later loses the role
 * does not undo the mappings they made (a successor removes them here), while a role the company stops
 * serving stops being granted at the next recalculation.
 */

export const SCIM_ADMIN_AUDIT_OPERATIONS = [
  "admin.scim_settings_changed",
  "admin.scim_token_issued",
  "admin.scim_token_revoked",
  "admin.scim_group_role_mapped",
  "admin.scim_group_role_unmapped",
  "scim.user_roles_changed",
] as const;
export type ScimAdminAuditOperation = (typeof SCIM_ADMIN_AUDIT_OPERATIONS)[number];

export interface ScimAdminAuditEvent {
  readonly operation: ScimAdminAuditOperation;
  readonly tenantId: string;
  readonly principalId: string;
  readonly roles: readonly string[];
  /** The person a role change is about (`scim.user_roles_changed`); absent for a settings act. */
  readonly subjectUserId?: string;
  readonly after: Readonly<Record<string, unknown>>;
}

export interface ScimAdminRoutesContext {
  readonly store: Pick<
    PostgresScimStore,
    "connection" | "saveSettings" | "issueToken" | "revokeToken" | "linkedCount" | "inGroupTransaction" | "groupOverview"
  >;
  readonly adminRoles: ReadonlySet<string>;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** The roles this company is served, or `null` when that cannot be named right now. */
  readonly rolesFor: (tenantId: string) => Promise<ReadonlySet<string> | null>;
  readonly platformAuthorityRoles: ReadonlySet<string>;
  /** Records an event; a throw means it was not recorded and the change must not happen. */
  readonly audit: (event: ScimAdminAuditEvent) => Promise<void>;
  /** A mapping change took a role away and ended the person's sessions; drop cached standing. */
  readonly onSessionsEnded?: (userId: string) => void;
}

type Admitted =
  | { readonly ok: true; readonly tenantId: string; readonly personId: string; readonly roles: readonly string[] }
  | { readonly ok: false; readonly output: HandlerOutput };

function json(status: number, body: unknown, headers?: Readonly<Record<string, string>>): HandlerOutput {
  return headers === undefined ? { kind: "json", status, body } : { kind: "json", status, body, headers };
}

const NO_STORE = { "cache-control": "no-store" } as const;

const SettingsBody = z.object({ defaultRole: z.string().min(1).max(200) }).strict();

const MappingBody = z
  .object({
    match: z.enum(SCIM_GROUP_MATCH_KINDS),
    value: z.string().trim().min(1).max(SCIM_GROUP_LIMITS.externalId),
    role: z.string().min(1).max(200),
  })
  .strict();

const UnmapBody = z
  .object({ match: z.enum(SCIM_GROUP_MATCH_KINDS), value: z.string().trim().min(1).max(SCIM_GROUP_LIMITS.externalId) })
  .strict();

const SCIM_ROLES_UNAVAILABLE_REFUSAL: OpenApiRouteRefusal = {
  status: "503",
  code: "scim_roles_unavailable",
  sentence: "The company's roles cannot be read right now; nothing was changed.",
};

/** The one refusal the group overview answers beyond the shared auth answers. */
export const SCIM_GROUP_READ_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [SCIM_ROLES_UNAVAILABLE_REFUSAL];

/**
 * The refusals the two group-mapping writes answer (ADR-0580), declared in the API description.
 * The settings routes ADR-0575 added are not re-declared here: their 401 `tenant_required` is a
 * different body from the shared 400 one, and changing a shipped status is not this change's to make.
 */
export const SCIM_GROUP_ROLE_ROUTE_REFUSALS: readonly OpenApiRouteRefusal[] = [
  SHARED_ROUTE_REFUSALS.invalidRequest,
  {
    status: "409",
    code: "scim_not_configured",
    sentence: "SCIM is not set up for this company yet: choose the default role first. Nothing was changed.",
  },
  { status: "422", code: "scim_role_not_declared", sentence: "The company declares no role by that name." },
  { status: "422", code: "scim_role_platform", sentence: "That is a platform role, which no company's directory may grant." },
  {
    status: "422",
    code: "scim_role_escalation",
    sentence: "The caller does not hold that role, so cannot let the directory grant it.",
  },
  SCIM_ROLES_UNAVAILABLE_REFUSAL,
  { status: "404", code: "scim_group_mapping_absent", sentence: "No mapping names that group; nothing was changed." },
  {
    status: "409",
    code: "scim_group_mappings_full",
    sentence: `The company already maps ${SCIM_GROUP_LIMITS.mappings.toString()} groups, the most it may; remove one first.`,
  },
];

function admit(ctx: ScimAdminRoutesContext, principal: ResolvedPrincipal | null): Admitted {
  const tenantId = principal?.tenantId ?? null;
  if (tenantId === null) {
    return { ok: false, output: json(401, { error: "tenant_required", detail: "request principal has no tenant" }) };
  }
  const personId = principalUserId(principal);
  if (personId === null) {
    return {
      ok: false,
      output: json(403, { error: "principal_names_no_person", detail: "only a person may manage SCIM provisioning" }),
    };
  }
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  const roles = [primaryRole, ...(secondaryRoles ?? [])];
  if (!roles.some((r) => ctx.adminRoles.has(r))) {
    return {
      ok: false,
      output: json(403, { error: "forbidden", detail: "managing SCIM provisioning needs a --scim-admin-role role" }),
    };
  }
  return { ok: true, tenantId, personId, roles };
}

/**
 * The roles an administrator may choose as the default: served, not a platform authority, held by
 * them. Sorted, so the console lists them stably. `null` when the company's roles cannot be read.
 */
export async function assignableScimRoles(
  ctx: Pick<ScimAdminRoutesContext, "rolesFor" | "platformAuthorityRoles">,
  tenantId: string,
  heldRoles: readonly string[],
): Promise<readonly string[] | null> {
  const served = await ctx.rolesFor(tenantId);
  if (served === null) return null;
  const held = new Set(heldRoles);
  return [...served]
    .filter((r) => held.has(r) && !ctx.platformAuthorityRoles.has(r) && roleNameIsScopeSafe(r))
    .sort();
}

function view(connection: ScimConnection | null, linkedMembers: number, assignableRoles: readonly string[] | null): Record<string, unknown> {
  return {
    configured: connection !== null,
    defaultRole: connection?.defaultRole ?? null,
    tokenActive: connection !== null && connection.tokenSha256 !== null,
    tokenIssuedAt: connection?.tokenIssuedAt ?? null,
    tokenRevokedAt: connection?.tokenRevokedAt ?? null,
    lastUsedAt: connection?.lastUsedAt ?? null,
    linkedMembers,
    endpointPath: SCIM_BASE_PATH,
    groupsSupported: true,
    assignableRoles,
  };
}

function route(operationId: string, method: RouteDefinition["method"], segments: readonly string[]): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((s) => ({ kind: "literal", value: s }));
  return {
    id: `rt_${operationId.replace(/[^a-z0-9]+/gi, "_")}`,
    operationId,
    method,
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    // A token is shown once, so a replay must not hand back a second response.
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

export function buildScimAdminRoutes(ctx: ScimAdminRoutesContext): readonly ExtraGatewayRoute[] {
  const audited = async (
    a: { readonly tenantId: string; readonly personId: string; readonly roles: readonly string[] },
    operation: ScimAdminAuditOperation,
    after: Readonly<Record<string, unknown>>,
  ): Promise<HandlerOutput | null> => {
    try {
      await ctx.audit({ operation, tenantId: a.tenantId, principalId: a.personId, roles: a.roles, after });
      return null;
    } catch {
      return json(503, { error: "audit_unavailable", detail: "the change could not be recorded, so it was not made" });
    }
  };

  /**
   * Whether a role may be handed to the directory to grant, by the default role or a group mapping:
   * served by the company, not a platform authority, held by the administrator (ADR-0575 item 5).
   */
  const roleRefusal = async (
    a: { readonly tenantId: string; readonly roles: readonly string[] },
    role: string,
  ): Promise<HandlerOutput | null> => {
    const served = await ctx.rolesFor(a.tenantId);
    if (served === null) {
      return json(503, { error: "scim_roles_unavailable", detail: "this company's roles cannot be read right now" });
    }
    if (!served.has(role) || !roleNameIsScopeSafe(role)) {
      return json(422, { error: "scim_role_not_declared", detail: `this company declares no role ${JSON.stringify(role)}` });
    }
    if (ctx.platformAuthorityRoles.has(role)) {
      return json(422, {
        error: "scim_role_platform",
        detail: `${role} is a platform role, which no company's directory may grant`,
      });
    }
    if (!a.roles.includes(role)) {
      return json(422, {
        error: "scim_role_escalation",
        detail: `you may not let the directory grant a role you do not hold: ${role}`,
      });
    }
    return null;
  };

  const read: Handler = async ({ principal }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const connection = await ctx.store.connection(a.tenantId);
    const linked = connection === null ? 0 : await ctx.store.linkedCount(a.tenantId);
    return json(200, view(connection, linked, await assignableScimRoles(ctx, a.tenantId, a.roles)));
  };

  const save: Handler = async ({ principal, parsedBody }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const body = SettingsBody.safeParse(parsedBody ?? {});
    if (!body.success) {
      return json(400, { error: "invalid_request", detail: body.error.issues[0]?.message ?? "invalid body" });
    }
    const role = body.data.defaultRole;
    const refusal = await roleRefusal(a, role);
    if (refusal !== null) return refusal;
    const refused = await audited(a, "admin.scim_settings_changed", { defaultRole: role });
    if (refused !== null) return refused;
    const connection = await ctx.store.saveSettings({
      tenantId: a.tenantId,
      defaultRole: role,
      createdBy: a.personId,
      updatedBy: a.personId,
    });
    const linked = await ctx.store.linkedCount(a.tenantId);
    return json(200, view(connection, linked, await assignableScimRoles(ctx, a.tenantId, a.roles)));
  };

  const issue: Handler = async ({ principal }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const existing = await ctx.store.connection(a.tenantId);
    if (existing === null) {
      return json(409, {
        error: "scim_not_configured",
        detail: "choose the role provisioned people are granted before issuing a token",
      });
    }
    const minted = mintScimToken(a.tenantId);
    const refused = await audited(a, "admin.scim_token_issued", { replaced: existing.tokenSha256 !== null });
    if (refused !== null) return refused;
    const connection = await ctx.store.issueToken({ tenantId: a.tenantId, tokenSha256: minted.sha256, updatedBy: a.personId });
    if (connection === null) {
      return json(409, { error: "scim_not_configured", detail: "the SCIM connection was removed before the token landed" });
    }
    const linked = await ctx.store.linkedCount(a.tenantId);
    return json(
      200,
      { ...view(connection, linked, await assignableScimRoles(ctx, a.tenantId, a.roles)), token: minted.token },
      NO_STORE,
    );
  };

  const revoke: Handler = async ({ principal }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const existing = await ctx.store.connection(a.tenantId);
    if (existing === null || existing.tokenSha256 === null) {
      return json(409, { error: "scim_token_absent", detail: "there is no live SCIM token to revoke" });
    }
    const refused = await audited(a, "admin.scim_token_revoked", {});
    if (refused !== null) return refused;
    const connection = await ctx.store.revokeToken({ tenantId: a.tenantId, updatedBy: a.personId });
    if (connection === null) {
      return json(409, { error: "scim_token_absent", detail: "the token was already revoked" });
    }
    const linked = await ctx.store.linkedCount(a.tenantId);
    return json(200, view(connection, linked, await assignableScimRoles(ctx, a.tenantId, a.roles)));
  };

  /* ---------------------------------------------------------------------- group mappings */

  /** The console's picture of the company's groups and mappings, with what each group grants now. */
  const groupView = async (
    tenantId: string,
    heldRoles: readonly string[],
  ): Promise<Record<string, unknown> | HandlerOutput> => {
    const served = await ctx.rolesFor(tenantId);
    if (served === null) {
      return json(503, { error: "scim_roles_unavailable", detail: "this company's roles cannot be read right now" });
    }
    const grantable = (role: string): boolean => served.has(role) && !ctx.platformAuthorityRoles.has(role);
    const overview = await ctx.store.groupOverview(tenantId);
    // Groups inside groups (ADR-0592): a group's people also hold the role of every group it sits in.
    const graph = GroupGraph.of(overview.edges);
    const byId = new Map(overview.groups.map(({ group }) => [group.id, group]));
    return {
      groups: overview.groups.map(({ group, memberCount }) => {
        const mapped = mappedRoleOf(group, overview.mappings);
        const outer = [...graph.ancestors([group.id])].filter((id) => id !== group.id);
        const inherited = new Set<string>();
        for (const id of outer) {
          const g = byId.get(id);
          const role = g === undefined ? null : mappedRoleOf(g, overview.mappings);
          if (role !== null && grantable(role.role)) inherited.add(role.role);
        }
        return {
          id: group.id,
          displayName: group.displayName,
          externalId: group.externalId,
          memberCount,
          role: mapped?.role ?? null,
          mappedBy: mapped?.match ?? null,
          roleGrantable: mapped === null ? null : grantable(mapped.role),
          parentGroupIds: [...graph.parentsOf(group.id)].sort(),
          childGroupIds: [...graph.childrenOf(group.id)].sort(),
          inheritedRoles: [...inherited].sort(),
        };
      }),
      mappings: overview.mappings.map((m) => ({
        match: m.match,
        value: m.value,
        role: m.role,
        grantable: grantable(m.role),
        matchedGroups: overview.groups.filter(({ group }) => mappingNamesGroup(m, group)).length,
        updatedBy: m.updatedBy,
        updatedAt: m.updatedAt,
      })),
      assignableRoles: await assignableScimRoles(ctx, tenantId, heldRoles),
      mappingLimit: SCIM_GROUP_LIMITS.mappings,
    };
  };

  const isOutput = (v: Record<string, unknown> | HandlerOutput): v is HandlerOutput =>
    "kind" in v && (v as { kind: unknown }).kind === "json" && "status" in v;

  const readGroups: Handler = async ({ principal }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const v = await groupView(a.tenantId, a.roles);
    return isOutput(v) ? v : json(200, v);
  };

  /** Runs a mapping change under the company's lock, recording it and every role it moves first. */
  const mappingChange = async (
    a: { readonly tenantId: string; readonly personId: string; readonly roles: readonly string[] },
    change: ScimGroupChange,
  ): Promise<HandlerOutput> => {
    const served = await ctx.rolesFor(a.tenantId);
    if (served === null) {
      return json(503, { error: "scim_roles_unavailable", detail: "this company's roles cannot be read right now" });
    }
    const grantable = new Set([...served].filter((r) => !ctx.platformAuthorityRoles.has(r)));
    const record = async (plan: ScimGroupAuditPlan): Promise<void> => {
      const op = plan.event.kind === "admin.scim_group_role_unmapped" ? "admin.scim_group_role_unmapped" : "admin.scim_group_role_mapped";
      await ctx.audit({ operation: op, tenantId: a.tenantId, principalId: a.personId, roles: a.roles, after: plan.event.after });
      for (const c of plan.roleChanges) {
        await ctx.audit({
          operation: "scim.user_roles_changed",
          tenantId: a.tenantId,
          principalId: a.personId,
          roles: a.roles,
          subjectUserId: c.userId,
          after: { added: c.added, removed: c.removed, sessionsEnded: c.removed.length > 0, cause: op },
        });
      }
    };
    let outcome;
    try {
      outcome = await ctx.store.inGroupTransaction(a.tenantId, (tx) => applyGroupChange(tx, change, { grantable, audit: record }));
    } catch (err) {
      if (err instanceof ScimGroupAuditRefused) {
        return json(503, { error: "audit_unavailable", detail: "the change could not be recorded, so it was not made" });
      }
      throw err;
    }
    if (!outcome.ok) {
      if (outcome.reason === "not_configured") {
        return json(409, {
          error: "scim_not_configured",
          detail: "choose the role provisioned people are granted before mapping groups",
        });
      }
      if (outcome.reason === "mapping_absent") {
        return json(404, { error: "scim_group_mapping_absent", detail: "no mapping names that group" });
      }
      if (outcome.reason === "mappings_full") {
        return json(409, {
          error: "scim_group_mappings_full",
          detail: `this company already maps ${SCIM_GROUP_LIMITS.mappings.toString()} groups; remove one first`,
        });
      }
      return json(400, { error: "invalid_request", detail: outcome.error.detail });
    }
    for (const c of outcome.roleChanges) if (c.removed.length > 0) ctx.onSessionsEnded?.(c.userId);
    const v = await groupView(a.tenantId, a.roles);
    return isOutput(v) ? v : json(200, { ...v, rolesChanged: outcome.roleChanges.length });
  };

  const mapGroup: Handler = async ({ principal, parsedBody }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const body = MappingBody.safeParse(parsedBody ?? {});
    if (!body.success) {
      return json(400, { error: "invalid_request", detail: body.error.issues[0]?.message ?? "invalid body" });
    }
    if (body.data.match === "display_name" && body.data.value.length > SCIM_GROUP_LIMITS.displayName) {
      return json(400, {
        error: "invalid_request",
        detail: `a group's displayName is at most ${SCIM_GROUP_LIMITS.displayName.toString()} characters`,
      });
    }
    const refusal = await roleRefusal(a, body.data.role);
    if (refusal !== null) return refusal;
    return mappingChange(a, { kind: "map", match: body.data.match, value: body.data.value, role: body.data.role, actor: a.personId });
  };

  const unmapGroup: Handler = async ({ principal, parsedBody }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const body = UnmapBody.safeParse(parsedBody ?? {});
    if (!body.success) {
      return json(400, { error: "invalid_request", detail: body.error.issues[0]?.message ?? "invalid body" });
    }
    return mappingChange(a, { kind: "unmap", match: body.data.match, value: body.data.value });
  };

  return [
    { route: route("admin.scim.groups.read", "GET", ["v1", "admin", "scim", "groups"]), handler: readGroups, refusals: SCIM_GROUP_READ_ROUTE_REFUSALS },
    {
      route: route("admin.scim.group_roles.map", "POST", ["v1", "admin", "scim", "group-roles"]),
      handler: mapGroup,
      refusals: SCIM_GROUP_ROLE_ROUTE_REFUSALS,
    },
    {
      route: route("admin.scim.group_roles.unmap", "POST", ["v1", "admin", "scim", "group-roles", "remove"]),
      handler: unmapGroup,
      refusals: SCIM_GROUP_ROLE_ROUTE_REFUSALS,
    },
    { route: route("admin.scim.read", "GET", ["v1", "admin", "scim"]), handler: read },
    { route: route("admin.scim.save", "PUT", ["v1", "admin", "scim"]), handler: save },
    { route: route("admin.scim.issue_token", "POST", ["v1", "admin", "scim", "token"]), handler: issue },
    { route: route("admin.scim.revoke_token", "POST", ["v1", "admin", "scim", "token", "revoke"]), handler: revoke },
  ];
}
