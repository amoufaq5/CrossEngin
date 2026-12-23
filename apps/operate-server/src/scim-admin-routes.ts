import { principalUserId, type PathSegment, type ResolvedPrincipal, type RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import { z } from "zod";

import { roleNameIsScopeSafe } from "./platform-users.js";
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
 */

export const SCIM_ADMIN_AUDIT_OPERATIONS = [
  "admin.scim_settings_changed",
  "admin.scim_token_issued",
  "admin.scim_token_revoked",
] as const;
export type ScimAdminAuditOperation = (typeof SCIM_ADMIN_AUDIT_OPERATIONS)[number];

export interface ScimAdminAuditEvent {
  readonly operation: ScimAdminAuditOperation;
  readonly tenantId: string;
  readonly principalId: string;
  readonly roles: readonly string[];
  readonly after: Readonly<Record<string, unknown>>;
}

export interface ScimAdminRoutesContext {
  readonly store: Pick<PostgresScimStore, "connection" | "saveSettings" | "issueToken" | "revokeToken" | "linkedCount">;
  readonly adminRoles: ReadonlySet<string>;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** The roles this company is served, or `null` when that cannot be named right now. */
  readonly rolesFor: (tenantId: string) => Promise<ReadonlySet<string> | null>;
  readonly platformAuthorityRoles: ReadonlySet<string>;
  /** Records an event; a throw means it was not recorded and the change must not happen. */
  readonly audit: (event: ScimAdminAuditEvent) => Promise<void>;
}

type Admitted =
  | { readonly ok: true; readonly tenantId: string; readonly personId: string; readonly roles: readonly string[] }
  | { readonly ok: false; readonly output: HandlerOutput };

function json(status: number, body: unknown, headers?: Readonly<Record<string, string>>): HandlerOutput {
  return headers === undefined ? { kind: "json", status, body } : { kind: "json", status, body, headers };
}

const NO_STORE = { "cache-control": "no-store" } as const;

const SettingsBody = z.object({ defaultRole: z.string().min(1).max(200) }).strict();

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
    groupsSupported: false,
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

  return [
    { route: route("admin.scim.read", "GET", ["v1", "admin", "scim"]), handler: read },
    { route: route("admin.scim.save", "PUT", ["v1", "admin", "scim"]), handler: save },
    { route: route("admin.scim.issue_token", "POST", ["v1", "admin", "scim", "token"]), handler: issue },
    { route: route("admin.scim.revoke_token", "POST", ["v1", "admin", "scim", "token", "revoke"]), handler: revoke },
  ];
}
