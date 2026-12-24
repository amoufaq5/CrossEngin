import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import { z } from "zod";

import type { TenantRef } from "./credential-store.js";
import {
  OidcProviderUnavailable,
  isAcceptableOidcUrl,
  type OidcIssuerDirectory,
} from "./oidc-client.js";
import type { OidcProviderRecord, PostgresOidcProviderStore } from "./oidc-provider-store.js";
import { sealClientSecret } from "./oidc-provider-secret.js";

/**
 * Configuring a tenant's OpenID Connect identity provider (ADR-0490):
 * `GET`, `PUT` and `DELETE /v1/platform/tenants/{id}/oidc-provider`.
 *
 * Gateway routes behind `--oidc-admin-role`, its own grant and not the tenant-administration one,
 * because pointing a tenant's sign-in at an issuer decides **who can become every person in that
 * tenant**: whoever controls the configured issuer can sign in as any member whose address it
 * vouches for. That is a larger privilege than suspending a tenant, and it deserves a grant an
 * operator hands out deliberately.
 *
 * Every write is recorded **before** it lands and an unrecordable one is refused (ADR-0313), and the
 * record carries the issuer, the client id, the client type, the domains and the scopes — never the
 * client secret, which is sealed on the way in and never returned by any route.
 *
 * A `PUT` asks the issuer for its discovery document before storing anything, so a mistyped issuer
 * is a 422 naming what was wrong rather than a configuration every sign-in then fails against.
 */

export const OIDC_PROVIDER_SET_OPERATION = "platform.tenant_oidc_provider_set";
export const OIDC_PROVIDER_REMOVED_OPERATION = "platform.tenant_oidc_provider_removed";

export const OIDC_ADMIN_REFUSALS = [
  "forbidden",
  "invalid_request",
  "tenant_unknown",
  "provider_absent",
  "issuer_not_acceptable",
  "discovery_failed",
  "client_secret_required",
  "unrecordable",
] as const;
export type OidcAdminRefusal = (typeof OIDC_ADMIN_REFUSALS)[number];

export const OIDC_ADMIN_REFUSAL_STATUS: Readonly<Record<OidcAdminRefusal, number>> = Object.freeze({
  forbidden: 403,
  invalid_request: 400,
  tenant_unknown: 404,
  provider_absent: 404,
  issuer_not_acceptable: 422,
  discovery_failed: 422,
  client_secret_required: 422,
  unrecordable: 503,
});

/** A DNS name in lower case: what an address's domain is compared against. */
const DOMAIN_RE =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** RFC 6749 §3.3 scope-token. */
const SCOPE_TOKEN_RE = /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/;

export const DEFAULT_OIDC_SCOPES: readonly string[] = ["openid", "email", "profile"];

const PutBodySchema = z
  .object({
    issuer: z.string().min(8).max(2048),
    clientId: z.string().min(1).max(512),
    /**
     * Absent keeps the stored secret, and only when the issuer and client are unchanged — a secret
     * belongs to one client at one issuer, so carrying it to another would send it somewhere it was
     * never issued for. `null` makes the client public (PKCE alone).
     */
    clientSecret: z.string().min(8).max(1024).nullable().optional(),
    allowedEmailDomains: z
      .array(z.string().regex(DOMAIN_RE, "a lower-case domain name such as example.com"))
      .min(1)
      .max(64),
    scopes: z.array(z.string().regex(SCOPE_TOKEN_RE)).max(32).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export interface OidcAdminAuditEvent {
  readonly operation: string;
  readonly tenantId: string;
  readonly principalId: string | null;
  readonly roles: readonly string[];
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface OidcAdminRoutesContext {
  readonly providers: Pick<PostgresOidcProviderStore, "get" | "put" | "remove">;
  readonly issuers: Pick<OidcIssuerDirectory, "discover">;
  readonly resolveTenant: (ref: string) => Promise<TenantRef | null>;
  readonly secret: Uint8Array;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Fail-closed: empty means the routes are not mounted at all. */
  readonly adminRoles: ReadonlySet<string>;
  /** Required: the record goes before the write (ADR-0313). */
  readonly audit: (event: OidcAdminAuditEvent) => Promise<void>;
}

function json(status: number, body: unknown): HandlerOutput {
  return { kind: "json", status, body };
}

function refuse(refusal: OidcAdminRefusal, detail: string): HandlerOutput {
  return json(OIDC_ADMIN_REFUSAL_STATUS[refusal], { error: refusal, detail });
}

/** What a reader is shown. The client secret appears only as whether there is one. */
export function describeProvider(p: OidcProviderRecord): Record<string, unknown> {
  return {
    tenantId: p.tenantId,
    issuer: p.issuer,
    clientId: p.clientId,
    clientType: p.clientSecretSealed === null ? "public" : "confidential",
    allowedEmailDomains: [...p.allowedEmailDomains],
    scopes: [...p.scopes],
    enabled: p.enabled,
    updatedAt: p.updatedAt,
    updatedBy: p.updatedBy,
  };
}

type Authorised =
  | {
      readonly ok: true;
      readonly tenantId: string;
      readonly principalId: string;
      readonly roles: readonly string[];
    }
  | { readonly ok: false; readonly output: HandlerOutput };

async function authorise(
  ctx: OidcAdminRoutesContext,
  principal: ResolvedPrincipal | null,
  params: Readonly<Record<string, string>>,
): Promise<Authorised> {
  if (principal === null)
    return { ok: false, output: json(401, { error: "authentication_required" }) };
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  const roles = [primaryRole, ...(secondaryRoles ?? [])];
  if (!roles.some((r) => ctx.adminRoles.has(r))) {
    return { ok: false, output: refuse("forbidden", "insufficient role") };
  }
  const id = params["id"] ?? "";
  if (!z.string().uuid().safeParse(id).success) {
    return {
      ok: false,
      output: refuse("invalid_request", "the tenant id in the path must be a uuid"),
    };
  }
  const tenant = await ctx.resolveTenant(id);
  if (tenant === null)
    return { ok: false, output: refuse("tenant_unknown", `no tenant with id ${id}`) };
  return { ok: true, tenantId: tenant.tenantId, principalId: principal.principalId, roles };
}

async function record(
  ctx: OidcAdminRoutesContext,
  event: OidcAdminAuditEvent,
): Promise<HandlerOutput | null> {
  try {
    await ctx.audit(event);
    return null;
  } catch {
    return refuse(
      "unrecordable",
      "a tenant's identity provider cannot be changed while the change cannot be recorded",
    );
  }
}

function buildGetHandler(ctx: OidcAdminRoutesContext): Handler {
  return async ({ principal, params }) => {
    const auth = await authorise(ctx, principal, params);
    if (!auth.ok) return auth.output;
    const provider = await ctx.providers.get(auth.tenantId);
    if (provider === null)
      return refuse("provider_absent", `tenant ${auth.tenantId} has no identity provider`);
    return json(200, describeProvider(provider));
  };
}

function buildPutHandler(ctx: OidcAdminRoutesContext): Handler {
  return async ({ principal, params, parsedBody }) => {
    const auth = await authorise(ctx, principal, params);
    if (!auth.ok) return auth.output;
    const parsed = PutBodySchema.safeParse(parsedBody);
    if (!parsed.success) {
      // Paths only, never a value: one of the fields is the client secret.
      const where = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
      return refuse("invalid_request", `body rejected at: ${where === "" ? "(root)" : where}`);
    }
    const body = parsed.data;
    if (!isAcceptableOidcUrl(body.issuer)) {
      return refuse(
        "issuer_not_acceptable",
        "the issuer must be an https URL (http only to a loopback host)",
      );
    }
    const scopes = body.scopes ?? DEFAULT_OIDC_SCOPES;
    // Both are needed by the flow itself — openid for an ID token at all, email for the address a
    // first sign-in is matched on — so a configuration without them is refused here rather than
    // failing every sign-in at the IdP.
    if (!scopes.includes("openid") || !scopes.includes("email")) {
      return refuse("invalid_request", "scopes must include openid and email");
    }
    try {
      await ctx.issuers.discover(body.issuer);
    } catch (err) {
      if (err instanceof OidcProviderUnavailable) {
        return refuse(
          "discovery_failed",
          `the issuer's discovery document could not be used: ${err.reason}`,
        );
      }
      throw err;
    }
    const existing = await ctx.providers.get(auth.tenantId);
    let sealed: string | null;
    if (body.clientSecret === undefined) {
      const sameClient =
        existing !== null && existing.issuer === body.issuer && existing.clientId === body.clientId;
      if (!sameClient) {
        return refuse(
          "client_secret_required",
          "clientSecret may be omitted only to keep the stored one for the same issuer and client;" +
            " send the secret, or null for a public client",
        );
      }
      sealed = existing.clientSecretSealed;
    } else {
      sealed =
        body.clientSecret === null
          ? null
          : sealClientSecret(ctx.secret, auth.tenantId, body.clientSecret);
    }
    const enabled = body.enabled ?? true;
    const refused = await record(ctx, {
      operation: OIDC_PROVIDER_SET_OPERATION,
      tenantId: auth.tenantId,
      principalId: auth.principalId,
      roles: auth.roles,
      detail: {
        issuer: body.issuer,
        clientId: body.clientId,
        clientType: sealed === null ? "public" : "confidential",
        clientSecretReplaced: body.clientSecret !== undefined,
        allowedEmailDomains: body.allowedEmailDomains,
        scopes,
        enabled,
        previousIssuer: existing?.issuer ?? null,
      },
    });
    if (refused !== null) return refused;
    const stored = await ctx.providers.put({
      tenantId: auth.tenantId,
      issuer: body.issuer,
      clientId: body.clientId,
      clientSecretSealed: sealed,
      allowedEmailDomains: body.allowedEmailDomains,
      scopes,
      enabled,
      updatedBy: auth.principalId,
    });
    return json(existing === null ? 201 : 200, describeProvider(stored));
  };
}

function buildDeleteHandler(ctx: OidcAdminRoutesContext): Handler {
  return async ({ principal, params }) => {
    const auth = await authorise(ctx, principal, params);
    if (!auth.ok) return auth.output;
    const existing = await ctx.providers.get(auth.tenantId);
    if (existing === null)
      return refuse("provider_absent", `tenant ${auth.tenantId} has no identity provider`);
    const refused = await record(ctx, {
      operation: OIDC_PROVIDER_REMOVED_OPERATION,
      tenantId: auth.tenantId,
      principalId: auth.principalId,
      roles: auth.roles,
      detail: { issuer: existing.issuer, clientId: existing.clientId },
    });
    if (refused !== null) return refused;
    await ctx.providers.remove(auth.tenantId);
    return { kind: "empty", status: 204 };
  };
}

function route(operationId: string, method: RouteDefinition["method"]): RouteDefinition {
  const pathSegments: PathSegment[] = [
    { kind: "literal", value: "v1" },
    { kind: "literal", value: "platform" },
    { kind: "literal", value: "tenants" },
    { kind: "parameter", name: "id", pattern: null },
    { kind: "literal", value: "oidc-provider" },
  ];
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
    // A replayed PUT lands the same configuration (a fresh nonce under the seal, the same secret),
    // and a replayed DELETE answers 404, so there is nothing a replay guard would protect.
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

export function buildOidcAdminRoutes(ctx: OidcAdminRoutesContext): readonly ExtraGatewayRoute[] {
  if (ctx.adminRoles.size === 0) return [];
  return [
    { route: route("platform.tenants.oidc_provider.read", "GET"), handler: buildGetHandler(ctx) },
    { route: route("platform.tenants.oidc_provider.set", "PUT"), handler: buildPutHandler(ctx) },
    {
      route: route("platform.tenants.oidc_provider.remove", "DELETE"),
      handler: buildDeleteHandler(ctx),
    },
  ];
}
