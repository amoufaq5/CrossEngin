import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import { principalUserId } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import { parseSamlCertificate, parseSamlIdpMetadata, type SamlCertificateInfo } from "@crossengin/sso";
import { z } from "zod";

import { isAcceptableOidcUrl } from "./oidc-client.js";
import type { PostgresSamlProviderStore, SamlProviderRecord } from "./saml-provider-store.js";
import type { SamlServiceProvider } from "./saml-env.js";

/**
 * A tenant's own administrators configuring its SAML identity provider (ADR-0576):
 * `GET`, `PUT` and `DELETE /v1/admin/saml-provider`, and `GET /v1/admin/saml-provider/service-provider`
 * for the two URLs their identity provider is configured with.
 *
 * Tenant-scoped gateway routes — the tenant is the caller's session's, never a path parameter — behind
 * `--saml-admin-role`, a grant of its own and not the settings grant, for ADR-0490's reason: whoever
 * controls the configured identity provider can sign in as any member of the tenant whose address it
 * vouches for. So a deployment decides deliberately who holds that, and the routes are not mounted
 * when nobody does. The person changing it must be a person (an api-key or an agent is refused),
 * and every write is recorded before it lands and refused 503 if it cannot be (ADR-0313).
 *
 * A `PUT` takes either the identity provider's metadata XML — read for its entity ID, its
 * HTTP-Redirect SSO URL and its signing certificates — or the three fields given directly; either way
 * every certificate is parsed and refused unless it is an unexpired X.509 certificate with an RSA key
 * of 2048 bits or more, so a configuration nothing could verify under is a 422 here rather than a
 * sign-in that fails for everybody.
 */

export const SAML_PROVIDER_SET_OPERATION = "admin.tenant_saml_provider_set";
export const SAML_PROVIDER_REMOVED_OPERATION = "admin.tenant_saml_provider_removed";

export const SAML_ADMIN_REFUSALS = [
  "tenant_required",
  "principal_names_no_person",
  "forbidden",
  "invalid_request",
  "provider_absent",
  "metadata_unreadable",
  "certificate_unusable",
  "sso_url_not_acceptable",
  "unrecordable",
] as const;
export type SamlAdminRefusal = (typeof SAML_ADMIN_REFUSALS)[number];

export const SAML_ADMIN_REFUSAL_STATUS: Readonly<Record<SamlAdminRefusal, number>> = Object.freeze({
  tenant_required: 401,
  principal_names_no_person: 403,
  forbidden: 403,
  invalid_request: 400,
  provider_absent: 404,
  metadata_unreadable: 422,
  certificate_unusable: 422,
  sso_url_not_acceptable: 422,
  unrecordable: 503,
});

const DOMAIN_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

const PutBodySchema = z
  .object({
    metadataXml: z.string().min(1).max(512 * 1024).optional(),
    idpEntityId: z.string().min(1).max(1024).optional(),
    ssoUrl: z.string().min(8).max(2048).optional(),
    certificates: z.array(z.string().min(1).max(16 * 1024)).min(1).max(8).optional(),
    allowedEmailDomains: z
      .array(z.string().regex(DOMAIN_RE, "a lower-case domain name such as example.com"))
      .min(1)
      .max(64),
    enabled: z.boolean().optional(),
  })
  .strict();

export interface SamlAdminAuditEvent {
  readonly operation: string;
  readonly tenantId: string;
  readonly principalId: string;
  readonly roles: readonly string[];
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface SamlAdminRoutesContext {
  readonly sp: SamlServiceProvider;
  readonly providers: Pick<PostgresSamlProviderStore, "get" | "put" | "remove">;
  readonly principalRoles: (principal: ResolvedPrincipal | null) => PrincipalRoles;
  /** Fail-closed: empty means the routes are not mounted at all. */
  readonly adminRoles: ReadonlySet<string>;
  /** Required: the record goes before the write (ADR-0313). */
  readonly audit: (event: SamlAdminAuditEvent) => Promise<void>;
  readonly clock?: () => Date;
}

const json = (status: number, body: unknown): HandlerOutput => ({ kind: "json", status, body });

function refuse(refusal: SamlAdminRefusal, detail: string): HandlerOutput {
  return json(SAML_ADMIN_REFUSAL_STATUS[refusal], { error: refusal, detail });
}

function certificateInfos(provider: SamlProviderRecord, now: Date): ReadonlyArray<SamlCertificateInfo | { readonly unusable: string }> {
  return provider.certificates.map((der) => {
    const parsed = parseSamlCertificate(der, now);
    return parsed.ok ? parsed.info : { unusable: parsed.detail };
  });
}

/** What a reader is shown: the configuration, each certificate's fingerprint and validity, and the SP. */
export function describeSamlProvider(provider: SamlProviderRecord, sp: SamlServiceProvider, now: Date): Record<string, unknown> {
  return {
    tenantId: provider.tenantId,
    idpEntityId: provider.idpEntityId,
    ssoUrl: provider.ssoUrl,
    certificates: certificateInfos(provider, now),
    allowedEmailDomains: [...provider.allowedEmailDomains],
    enabled: provider.enabled,
    updatedAt: provider.updatedAt,
    updatedBy: provider.updatedBy,
    serviceProvider: serviceProviderOf(sp, provider.tenantId),
  };
}

function serviceProviderOf(sp: SamlServiceProvider, tenantId: string): Record<string, string> {
  return { entityId: sp.entityIdFor(tenantId), acsUrl: sp.acsUrlFor(tenantId), metadataUrl: sp.entityIdFor(tenantId) };
}

type Admitted =
  | { readonly ok: true; readonly tenantId: string; readonly personId: string; readonly roles: readonly string[] }
  | { readonly ok: false; readonly output: HandlerOutput };

function admit(ctx: SamlAdminRoutesContext, principal: ResolvedPrincipal | null): Admitted {
  const tenantId = principal?.tenantId ?? null;
  if (principal === null || tenantId === null) {
    return { ok: false, output: refuse("tenant_required", "request principal has no tenant") };
  }
  const personId = principalUserId(principal);
  if (personId === null) {
    return { ok: false, output: refuse("principal_names_no_person", "only a person may configure single sign-on") };
  }
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  const roles = [primaryRole, ...(secondaryRoles ?? [])];
  if (!roles.some((r) => ctx.adminRoles.has(r))) {
    return { ok: false, output: refuse("forbidden", "configuring SAML needs a --saml-admin-role role") };
  }
  return { ok: true, tenantId, personId, roles };
}

async function record(ctx: SamlAdminRoutesContext, event: SamlAdminAuditEvent): Promise<HandlerOutput | null> {
  try {
    await ctx.audit(event);
    return null;
  } catch {
    return refuse("unrecordable", "a workspace's identity provider cannot be changed while the change cannot be recorded");
  }
}

interface ResolvedIdp {
  readonly idpEntityId: string;
  readonly ssoUrl: string;
  readonly certificates: readonly string[];
  readonly infos: readonly SamlCertificateInfo[];
}

function resolveIdp(body: z.infer<typeof PutBodySchema>, now: Date): ResolvedIdp | HandlerOutput {
  let idpEntityId: string;
  let ssoUrl: string;
  let certificates: readonly string[];
  if (body.metadataXml !== undefined) {
    if (body.idpEntityId !== undefined || body.ssoUrl !== undefined || body.certificates !== undefined) {
      return refuse("invalid_request", "send metadataXml, or idpEntityId, ssoUrl and certificates — not both");
    }
    const parsed = parseSamlIdpMetadata(body.metadataXml);
    if (!parsed.ok) return refuse("metadata_unreadable", parsed.detail);
    ({ entityId: idpEntityId, ssoUrl, certificates } = parsed.metadata);
  } else {
    if (body.idpEntityId === undefined || body.ssoUrl === undefined || body.certificates === undefined) {
      return refuse("invalid_request", "send metadataXml, or all of idpEntityId, ssoUrl and certificates");
    }
    idpEntityId = body.idpEntityId.trim();
    ssoUrl = body.ssoUrl;
    certificates = body.certificates;
  }
  if (!isAcceptableOidcUrl(ssoUrl)) {
    return refuse("sso_url_not_acceptable", "the SSO URL must be an https URL (http only to a loopback host)");
  }
  if (certificates.length > 8) return refuse("invalid_request", "at most 8 signing certificates");
  const ders: string[] = [];
  const infos: SamlCertificateInfo[] = [];
  for (const [i, c] of certificates.entries()) {
    const parsed = parseSamlCertificate(c, now);
    if (!parsed.ok) return refuse("certificate_unusable", `certificate ${(i + 1).toString()}: ${parsed.detail}`);
    if (!ders.includes(parsed.info.der)) {
      ders.push(parsed.info.der);
      infos.push(parsed.info);
    }
  }
  return { idpEntityId, ssoUrl, certificates: ders, infos };
}

function buildGetHandler(ctx: SamlAdminRoutesContext, now: () => Date): Handler {
  return async ({ principal }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const provider = await ctx.providers.get(a.tenantId);
    if (provider === null) return refuse("provider_absent", "this workspace has no SAML identity provider");
    return json(200, describeSamlProvider(provider, ctx.sp, now()));
  };
}

function buildServiceProviderHandler(ctx: SamlAdminRoutesContext): Handler {
  return ({ principal }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    return json(200, serviceProviderOf(ctx.sp, a.tenantId));
  };
}

function buildPutHandler(ctx: SamlAdminRoutesContext, now: () => Date): Handler {
  return async ({ principal, parsedBody }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const parsed = PutBodySchema.safeParse(parsedBody);
    if (!parsed.success) {
      const where = parsed.error.issues.map((i) => i.path.join(".")).join(", ");
      return refuse("invalid_request", `body rejected at: ${where === "" ? "(root)" : where}`);
    }
    const idp = resolveIdp(parsed.data, now());
    if ("kind" in idp) return idp;
    const existing = await ctx.providers.get(a.tenantId);
    const enabled = parsed.data.enabled ?? true;
    const refused = await record(ctx, {
      operation: SAML_PROVIDER_SET_OPERATION,
      tenantId: a.tenantId,
      principalId: a.personId,
      roles: a.roles,
      detail: {
        idpEntityId: idp.idpEntityId,
        ssoUrl: idp.ssoUrl,
        certificateFingerprints: idp.infos.map((c) => c.sha256Fingerprint),
        allowedEmailDomains: parsed.data.allowedEmailDomains,
        enabled,
        previousIdpEntityId: existing?.idpEntityId ?? null,
      },
    });
    if (refused !== null) return refused;
    const stored = await ctx.providers.put({
      tenantId: a.tenantId,
      idpEntityId: idp.idpEntityId,
      ssoUrl: idp.ssoUrl,
      certificates: idp.certificates,
      allowedEmailDomains: parsed.data.allowedEmailDomains,
      enabled,
      updatedBy: a.personId,
    });
    return json(existing === null ? 201 : 200, describeSamlProvider(stored, ctx.sp, now()));
  };
}

function buildDeleteHandler(ctx: SamlAdminRoutesContext): Handler {
  return async ({ principal }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const existing = await ctx.providers.get(a.tenantId);
    if (existing === null) return refuse("provider_absent", "this workspace has no SAML identity provider");
    const refused = await record(ctx, {
      operation: SAML_PROVIDER_REMOVED_OPERATION,
      tenantId: a.tenantId,
      principalId: a.personId,
      roles: a.roles,
      detail: { idpEntityId: existing.idpEntityId },
    });
    if (refused !== null) return refused;
    await ctx.providers.remove(a.tenantId);
    return { kind: "empty", status: 204 };
  };
}

function route(operationId: string, method: RouteDefinition["method"], segments: readonly string[]): RouteDefinition {
  const pathSegments: PathSegment[] = segments.map((value) => ({ kind: "literal", value }));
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
    // A replayed PUT stores the same configuration and a replayed DELETE answers 404.
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

const BASE = ["v1", "admin", "saml-provider"] as const;

export function buildSamlAdminRoutes(ctx: SamlAdminRoutesContext): readonly ExtraGatewayRoute[] {
  if (ctx.adminRoles.size === 0) return [];
  const now = ctx.clock ?? (() => new Date());
  return [
    { route: route("admin.saml_provider.read", "GET", BASE), handler: buildGetHandler(ctx, now) },
    { route: route("admin.saml_provider.set", "PUT", BASE), handler: buildPutHandler(ctx, now) },
    { route: route("admin.saml_provider.remove", "DELETE", BASE), handler: buildDeleteHandler(ctx) },
    {
      route: route("admin.saml_provider.service_provider", "GET", [...BASE, "service-provider"]),
      handler: buildServiceProviderHandler(ctx),
    },
  ];
}
