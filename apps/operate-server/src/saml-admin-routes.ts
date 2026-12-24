import type { PathSegment, ResolvedPrincipal, RouteDefinition } from "@crossengin/api-gateway";
import { principalUserId } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput, PrincipalRoles } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import {
  generateSamlServiceProviderCredential,
  parseSamlCertificate,
  parseSamlIdpMetadata,
  type SamlCertificateInfo,
  type SamlServiceProviderCredential,
} from "@crossengin/sso";
import { z } from "zod";

import { isAcceptableOidcUrl } from "./oidc-client.js";
import type { PostgresSamlProviderStore, SamlProviderRecord } from "./saml-provider-store.js";
import type { SamlServiceProvider } from "./saml-env.js";
import { sealSpPrivateKey } from "./saml-sp-keys.js";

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
 *
 * ADR-0581 adds the service provider's own credentials: `POST /v1/admin/saml-provider/sp-keys`
 * generates (or rotates) a signing key and an encryption key, each with a self-signed certificate the
 * identity provider imports from the metadata, sealed under `SAML_SSO_SECRET`; `DELETE
 * /v1/admin/saml-provider/sp-keys/previous` retires the encryption key a rotation kept. A `PUT` may set
 * `requireEncryptedAssertions` (refused until an encryption key exists) and `sloUrl`, the identity
 * provider's HTTP-Redirect SingleLogoutService (read from the metadata when one is sent).
 */

export const SAML_PROVIDER_SET_OPERATION = "admin.tenant_saml_provider_set";
export const SAML_PROVIDER_REMOVED_OPERATION = "admin.tenant_saml_provider_removed";
export const SAML_SP_KEYS_GENERATED_OPERATION = "admin.tenant_saml_sp_keys_generated";
export const SAML_SP_KEY_RETIRED_OPERATION = "admin.tenant_saml_sp_previous_key_retired";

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
  "slo_url_not_acceptable",
  "encryption_key_absent",
  "keys_unavailable",
  "previous_key_absent",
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
  slo_url_not_acceptable: 422,
  encryption_key_absent: 409,
  keys_unavailable: 503,
  previous_key_absent: 404,
});

const DOMAIN_RE =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

const PutBodySchema = z
  .object({
    metadataXml: z
      .string()
      .min(1)
      .max(512 * 1024)
      .optional(),
    idpEntityId: z.string().min(1).max(1024).optional(),
    ssoUrl: z.string().min(8).max(2048).optional(),
    certificates: z
      .array(
        z
          .string()
          .min(1)
          .max(16 * 1024),
      )
      .min(1)
      .max(8)
      .optional(),
    allowedEmailDomains: z
      .array(z.string().regex(DOMAIN_RE, "a lower-case domain name such as example.com"))
      .min(1)
      .max(64),
    enabled: z.boolean().optional(),
    requireEncryptedAssertions: z.boolean().optional(),
    sloUrl: z.string().min(8).max(2048).nullable().optional(),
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
  readonly providers: Pick<
    PostgresSamlProviderStore,
    "get" | "put" | "remove" | "setSpKeys" | "retirePreviousEncryptionKey"
  >;
  /** `SAML_SSO_SECRET`, validated, or `null`: without it no key can be generated (ADR-0581). */
  readonly keySealing: Uint8Array | null;
  /** Injectable so a test need not wait for RSA-3072 generation. */
  readonly generateCredential?: (input: {
    readonly commonName: string;
    readonly now: Date;
  }) => SamlServiceProviderCredential;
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

function certificateInfos(
  provider: SamlProviderRecord,
  now: Date,
): ReadonlyArray<SamlCertificateInfo | { readonly unusable: string }> {
  return provider.certificates.map((der) => {
    const parsed = parseSamlCertificate(der, now);
    return parsed.ok ? parsed.info : { unusable: parsed.detail };
  });
}

/** What a reader is shown: the configuration, each certificate's fingerprint and validity, and the SP. */
export function describeSamlProvider(
  provider: SamlProviderRecord,
  sp: SamlServiceProvider,
  now: Date,
): Record<string, unknown> {
  return {
    tenantId: provider.tenantId,
    idpEntityId: provider.idpEntityId,
    ssoUrl: provider.ssoUrl,
    certificates: certificateInfos(provider, now),
    allowedEmailDomains: [...provider.allowedEmailDomains],
    enabled: provider.enabled,
    updatedAt: provider.updatedAt,
    updatedBy: provider.updatedBy,
    requireEncryptedAssertions: provider.requireEncryptedAssertions,
    sloUrl: provider.sloUrl,
    spKeys: spKeysOf(provider, now),
    serviceProvider: serviceProviderOf(sp, provider.tenantId),
  };
}

/** The service provider's certificates — never a private key, sealed or not. */
function spKeysOf(provider: SamlProviderRecord, now: Date): Record<string, unknown> | null {
  const keys = provider.spKeys;
  if (keys === null) return null;
  const info = (der: string): SamlCertificateInfo | { readonly unusable: string } => {
    const parsed = parseSamlCertificate(der, now);
    return parsed.ok ? parsed.info : { unusable: parsed.detail };
  };
  return {
    signing: info(keys.spSigningCertificate),
    encryption: info(keys.spEncryptionCertificate),
    previousEncryption:
      keys.spPreviousEncryptionCertificate === null
        ? null
        : info(keys.spPreviousEncryptionCertificate),
    generatedAt: keys.spKeysGeneratedAt,
  };
}

function serviceProviderOf(sp: SamlServiceProvider, tenantId: string): Record<string, string> {
  return {
    entityId: sp.entityIdFor(tenantId),
    acsUrl: sp.acsUrlFor(tenantId),
    metadataUrl: sp.entityIdFor(tenantId),
    sloUrl: sp.sloUrlFor(tenantId),
  };
}

type Admitted =
  | {
      readonly ok: true;
      readonly tenantId: string;
      readonly personId: string;
      readonly roles: readonly string[];
    }
  | { readonly ok: false; readonly output: HandlerOutput };

function admit(ctx: SamlAdminRoutesContext, principal: ResolvedPrincipal | null): Admitted {
  const tenantId = principal?.tenantId ?? null;
  if (principal === null || tenantId === null) {
    return { ok: false, output: refuse("tenant_required", "request principal has no tenant") };
  }
  const personId = principalUserId(principal);
  if (personId === null) {
    return {
      ok: false,
      output: refuse("principal_names_no_person", "only a person may configure single sign-on"),
    };
  }
  const { primaryRole, secondaryRoles } = ctx.principalRoles(principal);
  const roles = [primaryRole, ...(secondaryRoles ?? [])];
  if (!roles.some((r) => ctx.adminRoles.has(r))) {
    return {
      ok: false,
      output: refuse("forbidden", "configuring SAML needs a --saml-admin-role role"),
    };
  }
  return { ok: true, tenantId, personId, roles };
}

async function record(
  ctx: SamlAdminRoutesContext,
  event: SamlAdminAuditEvent,
): Promise<HandlerOutput | null> {
  try {
    await ctx.audit(event);
    return null;
  } catch {
    return refuse(
      "unrecordable",
      "a workspace's identity provider cannot be changed while the change cannot be recorded",
    );
  }
}

interface ResolvedIdp {
  readonly idpEntityId: string;
  readonly ssoUrl: string;
  /** From the metadata when it was sent; `undefined` when the body gave the fields directly. */
  readonly sloUrlFromMetadata: string | null | undefined;
  readonly certificates: readonly string[];
  readonly infos: readonly SamlCertificateInfo[];
}

function resolveIdp(body: z.infer<typeof PutBodySchema>, now: Date): ResolvedIdp | HandlerOutput {
  let idpEntityId: string;
  let ssoUrl: string;
  let certificates: readonly string[];
  let sloUrlFromMetadata: string | null | undefined;
  if (body.metadataXml !== undefined) {
    if (
      body.idpEntityId !== undefined ||
      body.ssoUrl !== undefined ||
      body.certificates !== undefined
    ) {
      return refuse(
        "invalid_request",
        "send metadataXml, or idpEntityId, ssoUrl and certificates — not both",
      );
    }
    const parsed = parseSamlIdpMetadata(body.metadataXml);
    if (!parsed.ok) return refuse("metadata_unreadable", parsed.detail);
    ({ entityId: idpEntityId, ssoUrl, certificates } = parsed.metadata);
    sloUrlFromMetadata = parsed.metadata.sloUrl;
  } else {
    if (
      body.idpEntityId === undefined ||
      body.ssoUrl === undefined ||
      body.certificates === undefined
    ) {
      return refuse(
        "invalid_request",
        "send metadataXml, or all of idpEntityId, ssoUrl and certificates",
      );
    }
    idpEntityId = body.idpEntityId.trim();
    ssoUrl = body.ssoUrl;
    certificates = body.certificates;
  }
  if (!isAcceptableOidcUrl(ssoUrl)) {
    return refuse(
      "sso_url_not_acceptable",
      "the SSO URL must be an https URL (http only to a loopback host)",
    );
  }
  if (certificates.length > 8) return refuse("invalid_request", "at most 8 signing certificates");
  const ders: string[] = [];
  const infos: SamlCertificateInfo[] = [];
  for (const [i, c] of certificates.entries()) {
    const parsed = parseSamlCertificate(c, now);
    if (!parsed.ok)
      return refuse("certificate_unusable", `certificate ${(i + 1).toString()}: ${parsed.detail}`);
    if (!ders.includes(parsed.info.der)) {
      ders.push(parsed.info.der);
      infos.push(parsed.info);
    }
  }
  return { idpEntityId, ssoUrl, sloUrlFromMetadata, certificates: ders, infos };
}

function buildGetHandler(ctx: SamlAdminRoutesContext, now: () => Date): Handler {
  return async ({ principal }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const provider = await ctx.providers.get(a.tenantId);
    if (provider === null)
      return refuse("provider_absent", "this workspace has no SAML identity provider");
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
    // Omitted keeps what was stored, so an older client's PUT cannot quietly drop either setting.
    const requireEncryptedAssertions =
      parsed.data.requireEncryptedAssertions ?? existing?.requireEncryptedAssertions ?? false;
    if (requireEncryptedAssertions && existing?.spKeys == null) {
      return refuse(
        "encryption_key_absent",
        "generate service-provider keys first (POST /v1/admin/saml-provider/sp-keys): an encrypted assertion needs a key to decrypt it",
      );
    }
    const sloUrl =
      parsed.data.sloUrl !== undefined
        ? parsed.data.sloUrl
        : idp.sloUrlFromMetadata !== undefined
          ? idp.sloUrlFromMetadata
          : (existing?.sloUrl ?? null);
    if (sloUrl !== null && !isAcceptableOidcUrl(sloUrl)) {
      return refuse(
        "slo_url_not_acceptable",
        "the logout URL must be an https URL (http only to a loopback host)",
      );
    }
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
        requireEncryptedAssertions,
        sloUrl,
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
      requireEncryptedAssertions,
      sloUrl,
    });
    return json(existing === null ? 201 : 200, describeSamlProvider(stored, ctx.sp, now()));
  };
}

function buildDeleteHandler(ctx: SamlAdminRoutesContext): Handler {
  return async ({ principal }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const existing = await ctx.providers.get(a.tenantId);
    if (existing === null)
      return refuse("provider_absent", "this workspace has no SAML identity provider");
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

function buildGenerateKeysHandler(ctx: SamlAdminRoutesContext, now: () => Date): Handler {
  return async ({ principal }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    if (ctx.keySealing === null) {
      return refuse(
        "keys_unavailable",
        "this deployment holds no SAML_SSO_SECRET, so service-provider keys cannot be sealed",
      );
    }
    const existing = await ctx.providers.get(a.tenantId);
    if (existing === null)
      return refuse("provider_absent", "configure the identity provider before generating keys");
    const at = now();
    const generate = ctx.generateCredential ?? generateSamlServiceProviderCredential;
    // Two keys rather than one: an identity provider rejecting one use should not cost the other, and
    // a signing key rotated for a suspected leak should not also strand every encrypted assertion.
    const signing = generate({ commonName: spKeyCommonName("signing", a.tenantId), now: at });
    const encryption = generate({ commonName: spKeyCommonName("encryption", a.tenantId), now: at });
    const refused = await record(ctx, {
      operation: SAML_SP_KEYS_GENERATED_OPERATION,
      tenantId: a.tenantId,
      principalId: a.personId,
      roles: a.roles,
      detail: {
        rotation: existing.spKeys !== null,
        signingFingerprint: fingerprintOf(signing.certificate, at),
        encryptionFingerprint: fingerprintOf(encryption.certificate, at),
      },
    });
    if (refused !== null) return refused;
    const stored = await ctx.providers.setSpKeys(a.tenantId, {
      spSigningCertificate: signing.certificate,
      spSigningKeySealed: sealSpPrivateKey(
        ctx.keySealing,
        a.tenantId,
        "signing",
        signing.privateKeyPem,
      ),
      spEncryptionCertificate: encryption.certificate,
      spEncryptionKeySealed: sealSpPrivateKey(
        ctx.keySealing,
        a.tenantId,
        "encryption",
        encryption.privateKeyPem,
      ),
      updatedBy: a.personId,
    });
    if (stored === null)
      return refuse("provider_absent", "this workspace's identity provider was removed meanwhile");
    return json(200, describeSamlProvider(stored, ctx.sp, now()));
  };
}

function buildRetirePreviousHandler(ctx: SamlAdminRoutesContext, now: () => Date): Handler {
  return async ({ principal }) => {
    const a = admit(ctx, principal);
    if (!a.ok) return a.output;
    const existing = await ctx.providers.get(a.tenantId);
    if (existing === null)
      return refuse("provider_absent", "this workspace has no SAML identity provider");
    const previous = existing.spKeys?.spPreviousEncryptionCertificate ?? null;
    if (previous === null)
      return refuse("previous_key_absent", "there is no previous encryption key to retire");
    const refused = await record(ctx, {
      operation: SAML_SP_KEY_RETIRED_OPERATION,
      tenantId: a.tenantId,
      principalId: a.personId,
      roles: a.roles,
      detail: { fingerprint: fingerprintOf(previous, now()) },
    });
    if (refused !== null) return refused;
    const stored = await ctx.providers.retirePreviousEncryptionKey(a.tenantId, a.personId);
    if (stored === null)
      return refuse("provider_absent", "this workspace's identity provider was removed meanwhile");
    return json(200, describeSamlProvider(stored, ctx.sp, now()));
  };
}

/**
 * The common name a generated certificate carries. X.509 bounds it at 64 characters, so it names the
 * tenant by id rather than by entity ID (a URL, which a base URL can make arbitrarily long — the first
 * draft used it and every live generation failed).
 */
export function spKeyCommonName(use: "signing" | "encryption", tenantId: string): string {
  return `CrossEngin SAML ${use} ${tenantId}`;
}

function fingerprintOf(der: string, now: Date): string | null {
  const parsed = parseSamlCertificate(der, now);
  return parsed.ok ? parsed.info.sha256Fingerprint : null;
}

function route(
  operationId: string,
  method: RouteDefinition["method"],
  segments: readonly string[],
): RouteDefinition {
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
    {
      route: route("admin.saml_provider.remove", "DELETE", BASE),
      handler: buildDeleteHandler(ctx),
    },
    {
      route: route("admin.saml_provider.service_provider", "GET", [...BASE, "service-provider"]),
      handler: buildServiceProviderHandler(ctx),
    },
    {
      route: route("admin.saml_provider.sp_keys.generate", "POST", [...BASE, "sp-keys"]),
      handler: buildGenerateKeysHandler(ctx, now),
    },
    {
      route: route("admin.saml_provider.sp_keys.retire_previous", "DELETE", [
        ...BASE,
        "sp-keys",
        "previous",
      ]),
      handler: buildRetirePreviousHandler(ctx, now),
    },
  ];
}
