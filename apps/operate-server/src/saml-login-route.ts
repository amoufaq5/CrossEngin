import { X509Certificate, type KeyObject } from "node:crypto";

import {
  SAML_REQUEST_ID_RE,
  SAML_STATUS_SUCCESS_URI,
  buildSamlLogoutResponseXml,
  buildSamlRedirectUrl,
  buildSamlSpMetadata,
  buildSignedRedirectUrl,
  newSamlRequestId,
  readRedirectQuery,
  readSamlLogoutRequest,
  readSamlLogoutResponse,
  strictBase64,
  verifyRedirectSignature,
  verifySamlResponse,
} from "@crossengin/sso";

import type { LoginOutcome, MembershipRoleResolver, MintedToken } from "./auth-token-route.js";
import type { TenantRef } from "./credential-store.js";
import type { RawHttpRequest, RawHttpResponse } from "./http.js";
import { BINDING_HASH_RE, BINDING_RE, bindingHashOf } from "./oidc-state.js";
import type { PostgresSamlProviderStore, SamlProviderRecord } from "./saml-provider-store.js";
import { samlProviderFingerprint, type SamlServiceProvider } from "./saml-env.js";
import { SamlSpKeyUnopenable, openSpPrivateKey } from "./saml-sp-keys.js";
import { dedupedSessionRoles, roleNameIsScopeSafe } from "./token-mint.js";

/**
 * SAML 2.0 Web Browser SSO, service-provider initiated, exchanged for **this deployment's own**
 * session token (ADR-0576) — ADR-0490's design with SAML's messages.
 *
 * Three out-of-registry interceptors, in front of the gateway where the password login sits, because
 * none carries a credential:
 *
 * - `GET /v1/auth/saml/start?tenant=<slug>&binding_hash=…` records an `AuthnRequest` and answers the
 *   identity provider's URL with the request deflated into it (HTTP-Redirect binding). `RelayState` is
 *   the request's ID — 41 bytes, inside SAML's 80-byte limit, and secret-free because everything it
 *   could vouch for is in the recorded row.
 * - `POST /v1/auth/saml/acs {tenantId, samlResponse, relayState, binding}` is what the web app's ACS
 *   forwards after the identity provider posts to it. The response must answer a request this server
 *   recorded for that tenant, from the browser that started it, and is accepted once.
 * - `GET /v1/auth/saml/metadata/<tenantId>` is the SP metadata an identity provider imports — since
 *   ADR-0581 with the tenant's signing and encryption certificates and its SingleLogoutService.
 * - `GET /v1/auth/saml/slo/<tenantId>?<HTTP-Redirect query>` (ADR-0581) is what the web app's
 *   SingleLogoutService relays: an identity provider's signed `LogoutRequest` ends the named person's
 *   sessions and is answered with a signed `LogoutResponse` for the browser to carry back; an
 *   identity provider's `LogoutResponse` to a logout this service provider started is read and
 *   reported.
 *
 * ## One use per response
 *
 * Unlike an OIDC code, a SAML response is a signed document the browser carries, so nothing at the
 * identity provider stops it being posted twice. The recorded request is the one-time token: the
 * signed assertion must name it in `InResponseTo`, and it is consumed by a conditional `UPDATE` after
 * the signature verifies and before anything else — so a captured response is refused the second time
 * however valid its signature, and two concurrent posts of one response have one winner.
 *
 * ## Who may sign in
 *
 * Exactly ADR-0490's rule: nobody is provisioned. A `NameID` already linked decides the user; a new
 * one is matched once through the address the assertion carries, which must be in the tenant's
 * allowed domains, and the user must be active with an active membership. SAML has no
 * `email_verified`: an assertion's address is the identity provider's statement, and the tenant chose
 * to trust that identity provider and named the domains it may speak for. That trust reaches only
 * the tenant's own authority: a member whose membership carries a platform-authority role is refused
 * (ADR-0589), since the provider is configured by the tenant's administrators and could assert them.
 *
 * Every refusal of the ACS is one 401 body, the reason in the log.
 */

export const SAML_START_PATH = "/v1/auth/saml/start";
export const SAML_ACS_PATH = "/v1/auth/saml/acs";
export const SAML_METADATA_PATH_PREFIX = "/v1/auth/saml/metadata/";
/** ADR-0581: the identity provider's logout messages, relayed by the web app's SingleLogoutService. */
export const SAML_SLO_PATH_PREFIX = "/v1/auth/saml/slo/";

/** How long a sign-in may take between the redirect and the response. */
export const SAML_REQUEST_TTL_SECONDS = 600;
/** The largest `SAMLResponse` accepted, base64. Signed responses are a few KiB. */
export const SAML_RESPONSE_MAX_BASE64 = 256 * 1024;

export const SAML_SIGNIN_REFUSALS = [
  "malformed_request",
  "tenant_unknown",
  "tenant_blocks_access",
  "provider_absent",
  "request_unknown",
  "request_expired",
  "request_used",
  "binding_mismatch",
  "provider_changed",
  "certificate_unusable",
  "response_refused",
  "email_absent",
  "email_domain_not_allowed",
  "user_unknown",
  "user_not_active",
  "subject_conflict",
  "no_active_membership",
  "membership_role_unusable",
  "platform_authority_not_federated",
] as const;
export type SamlSignInRefusal = (typeof SAML_SIGNIN_REFUSALS)[number];

/** Why a logout message to the SingleLogoutService was not acted on (ADR-0581). Logged; the client sees one 401. */
export const SAML_LOGOUT_ROUTE_REFUSALS = [
  "tenant_unknown",
  "logout_not_configured",
  "certificate_unusable",
  "message_refused",
] as const;
export type SamlLogoutRouteRefusal = (typeof SAML_LOGOUT_ROUTE_REFUSALS)[number];

/** A clock skew and an age for logout messages, the assertion's figures. */
const LOGOUT_MAX_MESSAGE_AGE_SECONDS = 600;

export const SAML_SIGNIN_REFUSED_PROBLEM = Object.freeze({
  type: "https://crossengin.io/errors/sso-refused",
  title: "Single sign-on refused",
  status: 401,
  detail: "The single sign-on could not be completed for this workspace.",
});

export const SAML_NOT_AVAILABLE_PROBLEM = Object.freeze({
  type: "https://crossengin.io/errors/sso-not-available",
  title: "Single sign-on not available",
  status: 404,
  detail: "This workspace does not offer SAML single sign-on.",
});

export interface SamlUserRecord {
  readonly userId: string;
  readonly status: string;
  readonly sessionEpoch: number;
}

export type SamlSignedIn = Extract<LoginOutcome, { ok: true }>;

export interface SamlLoginAudit {
  succeeded(input: {
    readonly userId: string;
    readonly tenantId: string;
    readonly roles: readonly string[];
    readonly idpEntityId: string;
  }): Promise<void>;
  /** A person's sessions ended by Single Logout (ADR-0581). Recorded after the act and best-effort. */
  loggedOut(input: {
    readonly userId: string;
    readonly tenantId: string;
    readonly idpEntityId: string;
    readonly initiatedBy: "identity_provider" | "service_provider";
  }): Promise<void>;
}

export interface SamlLoginRouteContext {
  readonly sp: SamlServiceProvider;
  readonly resolveTenant: (ref: string) => Promise<TenantRef | null>;
  /** The password login's predicate, so one tenant state cannot admit one door and not the other. */
  readonly tenantBlocksAccess: (status: string) => boolean;
  readonly providers: Pick<
    PostgresSamlProviderStore,
    | "get"
    | "linkedUser"
    | "linkSubject"
    | "recordRequest"
    | "issuedRequest"
    | "consumeRequest"
    | "recordSubjectSession"
  >;
  /**
   * `SAML_SSO_SECRET`, validated, or `null` when the deployment has none (ADR-0581): without it no
   * service-provider key can be opened, so an encrypted assertion is refused and the SingleLogoutService
   * answers "not available".
   */
  readonly keySealing: Uint8Array | null;
  /**
   * Ends every session the person holds — the password routes' `session_epoch` mechanism — and drops
   * this process's cached standing. `false` when no user row matched.
   */
  readonly endSessions: (userId: string) => Promise<boolean>;
  readonly findUserByEmail: (email: string) => Promise<SamlUserRecord | null>;
  readonly findUserById: (userId: string) => Promise<SamlUserRecord | null>;
  readonly roleFor: MembershipRoleResolver;
  /**
   * The roles this deployment's flags hand a platform authority (`platformAuthorityRoles`, H-04).
   * Required: a SAML sign-in whose session would carry one is refused (ADR-0589), because the
   * identity provider is configured by the tenant's own `--saml-admin-role` holders, who could
   * otherwise assert the address of any member — the operator's included — and receive their
   * platform authority. Empty is the claim that no role is a platform authority here.
   */
  readonly platformAuthorityRoles: ReadonlySet<string>;
  readonly mint: (outcome: SamlSignedIn) => MintedToken;
  /** Stamps `last_login_at` only — a federated sign-in says nothing about password guessing. */
  readonly onSuccess: (userId: string) => Promise<void>;
  /** Required; `null` is the claim that this deployment has no audit table. */
  readonly audit: SamlLoginAudit | null;
  readonly clock: () => Date;
  readonly clockSkewSeconds: number;
  readonly maxAssertionAgeSeconds: number;
  readonly newRequestId?: () => string;
  readonly onRefusal?: (info: {
    readonly refusal: SamlSignInRefusal;
    readonly detail: string;
  }) => void;
  readonly onLogoutRefusal?: (info: {
    readonly refusal: SamlLogoutRouteRefusal;
    readonly detail: string;
  }) => void;
  readonly onError?: (err: unknown) => void;
}

function json(status: number, body: unknown, extra: Record<string, string> = {}): RawHttpResponse {
  return {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...extra,
    },
    body: new TextEncoder().encode(JSON.stringify(body)),
  };
}

const unavailable = (detail: string): RawHttpResponse =>
  json(
    503,
    {
      type: "https://crossengin.io/errors/sso-unavailable",
      title: "Single sign-on unavailable",
      status: 503,
      detail,
    },
    { "retry-after": "5" },
  );

const malformed = (detail: string): RawHttpResponse =>
  json(400, {
    type: "https://crossengin.io/errors/malformed-request",
    title: "Malformed request",
    status: 400,
    detail,
  });

const methodNotAllowed = (path: string, method: string): RawHttpResponse =>
  json(405, {
    type: "https://crossengin.io/errors/method-not-allowed",
    title: "Method not allowed",
    status: 405,
    detail: `${path} accepts ${method}`,
  });

const pathOf = (url: string): string => url.split("?")[0] ?? "";

export function isSamlPath(url: string): boolean {
  const path = pathOf(url);
  return (
    path === SAML_START_PATH ||
    path === SAML_ACS_PATH ||
    path.startsWith(SAML_METADATA_PATH_PREFIX) ||
    path.startsWith(SAML_SLO_PATH_PREFIX)
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Decision =
  | { readonly ok: true; readonly outcome: SamlSignedIn; readonly idpEntityId: string }
  | { readonly ok: false; readonly refusal: SamlSignInRefusal; readonly detail: string };

const no = (refusal: SamlSignInRefusal, detail: string): Decision => ({
  ok: false,
  refusal,
  detail,
});

interface AcsBody {
  readonly tenantId: string;
  readonly xml: string;
  readonly relayState: string;
  readonly binding: string;
}

function readAcsBody(body: Uint8Array | null): AcsBody | null {
  try {
    const parsed: unknown = JSON.parse(body === null ? "" : new TextDecoder().decode(body));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    const allowed = new Set(["tenantId", "samlResponse", "relayState", "binding"]);
    if (Object.keys(o).some((k) => !allowed.has(k))) return null;
    const { tenantId, samlResponse, relayState, binding } = o;
    if (typeof tenantId !== "string" || !UUID_RE.test(tenantId)) return null;
    if (typeof relayState !== "string" || !SAML_REQUEST_ID_RE.test(relayState)) return null;
    if (typeof binding !== "string" || !BINDING_RE.test(binding)) return null;
    if (
      typeof samlResponse !== "string" ||
      samlResponse.length === 0 ||
      samlResponse.length > SAML_RESPONSE_MAX_BASE64
    ) {
      return null;
    }
    const raw = strictBase64(samlResponse);
    if (raw === null) return null;
    // A response that is not UTF-8 is not one this reader can canonicalise as the IdP did.
    const xml = new TextDecoder("utf-8", { fatal: true }).decode(raw);
    return { tenantId, xml, relayState, binding };
  } catch {
    return null;
  }
}

function usableCertificates(provider: SamlProviderRecord, now: Date): X509Certificate[] {
  const out: X509Certificate[] = [];
  for (const der of provider.certificates) {
    try {
      const cert = new X509Certificate(Buffer.from(der, "base64"));
      // A certificate past its validity is no longer anybody's statement; the admin route refuses
      // to store one, and one that expired since is skipped here.
      const notAfter = Date.parse(cert.validTo);
      const notBefore = Date.parse(cert.validFrom);
      if (
        Number.isFinite(notAfter) &&
        notAfter > now.getTime() &&
        (!Number.isFinite(notBefore) || notBefore <= now.getTime() + 300_000)
      ) {
        out.push(cert);
      }
    } catch {
      // A stored value that no longer parses is skipped, not trusted.
    }
  }
  return out;
}

async function decideAcs(ctx: SamlLoginRouteContext, body: AcsBody): Promise<Decision> {
  const tenant = await ctx.resolveTenant(body.tenantId);
  if (tenant === null) return no("tenant_unknown", `tenant ${body.tenantId} does not exist`);
  if (ctx.tenantBlocksAccess(tenant.status))
    return no("tenant_blocks_access", `tenant ${tenant.tenantId} is ${tenant.status}`);
  const provider = await ctx.providers.get(tenant.tenantId);
  if (provider === null || !provider.enabled) {
    return no("provider_absent", `tenant ${tenant.tenantId} has no enabled SAML identity provider`);
  }

  const now = ctx.clock();
  const issued = await ctx.providers.issuedRequest(tenant.tenantId, body.relayState);
  if (issued === null)
    return no(
      "request_unknown",
      `no request ${body.relayState} was issued for tenant ${tenant.tenantId}`,
    );
  if (issued.consumedAt !== null)
    return no("request_used", `request ${body.relayState} was already answered`);
  if (Date.parse(issued.expiresAt) <= now.getTime())
    return no("request_expired", `request ${body.relayState} expired`);
  if (bindingHashOf(body.binding) !== issued.bindingHash) {
    return no(
      "binding_mismatch",
      "the browser binding is not the one this sign-in was started with",
    );
  }
  if (
    samlProviderFingerprint(provider.idpEntityId, provider.ssoUrl) !== issued.providerFingerprint
  ) {
    return no(
      "provider_changed",
      `tenant ${tenant.tenantId}'s identity provider changed after this sign-in started`,
    );
  }
  const certificates = usableCertificates(provider, now);
  if (certificates.length === 0) {
    return no(
      "certificate_unusable",
      `every signing certificate configured for tenant ${tenant.tenantId} has expired or does not parse`,
    );
  }

  const decryptionKeys = decryptionKeysOf(ctx, provider);
  const verified = verifySamlResponse({
    xml: body.xml,
    certificates,
    expected: {
      idpEntityId: provider.idpEntityId,
      spEntityId: ctx.sp.entityIdFor(tenant.tenantId),
      acsUrl: ctx.sp.acsUrlFor(tenant.tenantId),
      requestId: body.relayState,
    },
    now,
    clockSkewSeconds: ctx.clockSkewSeconds,
    maxAssertionAgeSeconds: ctx.maxAssertionAgeSeconds,
    decryptionKeys,
    requireEncryptedAssertion: provider.requireEncryptedAssertions,
  });
  if (!verified.ok) return no("response_refused", `${verified.refusal}: ${verified.detail}`);

  // Consumed here — after the signature holds, so only a valid answer can spend a request, and before
  // any directory read, so a response is accepted once whatever the rest of the decision says.
  if (!(await ctx.providers.consumeRequest(tenant.tenantId, body.relayState))) {
    return no("request_used", `request ${body.relayState} was answered concurrently, or expired`);
  }

  const email = verified.email;
  if (email === null) return no("email_absent", "the assertion carries no address");
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (!provider.allowedEmailDomains.includes(domain)) {
    return no(
      "email_domain_not_allowed",
      `domain ${domain} is not in tenant ${tenant.tenantId}'s allowed domains`,
    );
  }

  const linkedUserId = await ctx.providers.linkedUser(
    tenant.tenantId,
    provider.idpEntityId,
    verified.nameId,
  );
  const user =
    linkedUserId !== null ? await ctx.findUserById(linkedUserId) : await ctx.findUserByEmail(email);
  if (user === null) {
    return no(
      "user_unknown",
      linkedUserId !== null
        ? "the user this NameID was linked to no longer exists"
        : `no user holds the asserted address at domain ${domain}; nobody is provisioned by a sign-in`,
    );
  }
  if (user.status !== "active")
    return no("user_not_active", `user ${user.userId} is ${user.status}`);
  const roles = await ctx.roleFor(tenant.tenantId, user.userId);
  if (roles === null || roles.primaryRole === "") {
    return no(
      "no_active_membership",
      `user ${user.userId} has no active membership in tenant ${tenant.tenantId}`,
    );
  }
  const unusable = [roles.primaryRole, ...roles.secondaryRoles].find(
    (r) => !roleNameIsScopeSafe(r),
  );
  if (unusable !== undefined) {
    return no(
      "membership_role_unusable",
      `user ${user.userId}'s membership names role ${JSON.stringify(unusable)}`,
    );
  }
  // A tenant-configured identity provider vouches only for tenant authority (ADR-0589). Checked on
  // every sign-in, a linked NameID included: whoever controls the provider can assert the NameID a
  // member linked earlier as easily as their address. Refused rather than stripped, because a session
  // quietly missing roles the membership grants would look like a broken grant; the person signs in
  // with their password for platform work.
  const platformRoles = [roles.primaryRole, ...roles.secondaryRoles].filter((r) =>
    ctx.platformAuthorityRoles.has(r),
  );
  if (platformRoles.length > 0) {
    return no(
      "platform_authority_not_federated",
      `user ${user.userId}'s membership in tenant ${tenant.tenantId} carries platform authority (${[...new Set(platformRoles)].sort().join(", ")}),` +
        " which a tenant-configured identity provider cannot confer; sign in with the password",
    );
  }
  // Enrolled last, once everything else admitted the person (ADR-0490's ordering).
  if (linkedUserId === null) {
    const link = await ctx.providers.linkSubject(
      tenant.tenantId,
      provider.idpEntityId,
      verified.nameId,
      user.userId,
    );
    if (link.kind === "user_linked_elsewhere") {
      return no(
        "subject_conflict",
        `user ${user.userId} already signs in as a different NameID at this identity provider; an address` +
          " that moved between accounts does not move the account",
      );
    }
  }
  // What this sign-in asserted, for a LogoutRequest to name later (ADR-0581). Best-effort: a sign-in
  // is not refused because the logout half could not be prepared — sign-out then stays local.
  try {
    await ctx.providers.recordSubjectSession({
      tenantId: tenant.tenantId,
      idpEntityId: provider.idpEntityId,
      nameId: verified.nameId,
      userId: user.userId,
      nameIdFormat: verified.nameIdFormat,
      sessionIndex: verified.sessionIndex,
    });
  } catch (err) {
    ctx.onError?.(err);
  }
  return {
    ok: true,
    idpEntityId: provider.idpEntityId,
    outcome: {
      ok: true,
      userId: user.userId,
      tenantId: tenant.tenantId,
      roles,
      rehash: null,
      sessionEpoch: user.sessionEpoch,
    },
  };
}

/**
 * This tenant's decryption keys, current first (ADR-0581). None when the tenant generated none or the
 * deployment holds no `SAML_SSO_SECRET`; a sealed key that no longer opens is reported and skipped, so
 * an unencrypted sign-in keeps working while an encrypted one is refused by name.
 */
function decryptionKeysOf(ctx: SamlLoginRouteContext, provider: SamlProviderRecord): KeyObject[] {
  const keys = provider.spKeys;
  if (keys === null || ctx.keySealing === null) return [];
  const sealed = [keys.spEncryptionKeySealed, keys.spPreviousEncryptionKeySealed].filter(
    (k): k is string => k !== null,
  );
  const out: KeyObject[] = [];
  for (const value of sealed) {
    try {
      out.push(openSpPrivateKey(ctx.keySealing, provider.tenantId, "encryption", value));
    } catch (err) {
      if (!(err instanceof SamlSpKeyUnopenable)) throw err;
      ctx.onError?.(err);
    }
  }
  return out;
}

async function start(ctx: SamlLoginRouteContext, raw: RawHttpRequest): Promise<RawHttpResponse> {
  const query = new URLSearchParams(
    raw.url.includes("?") ? raw.url.slice(raw.url.indexOf("?") + 1) : "",
  );
  const tenantRef = query.get("tenant") ?? "";
  const bindingHash = query.get("binding_hash") ?? "";
  if (tenantRef.trim() === "" || tenantRef.length > 200 || !BINDING_HASH_RE.test(bindingHash)) {
    return malformed(`${SAML_START_PATH} expects ?tenant=<slug>&binding_hash=<base64url sha256>`);
  }
  try {
    const tenant = await ctx.resolveTenant(tenantRef);
    // One answer for an unknown tenant, a blocked one and one with no enabled provider.
    const provider =
      tenant === null || ctx.tenantBlocksAccess(tenant.status)
        ? null
        : await ctx.providers.get(tenant.tenantId);
    if (tenant === null || provider === null || !provider.enabled)
      return json(404, SAML_NOT_AVAILABLE_PROBLEM);
    const now = ctx.clock();
    const requestId = (ctx.newRequestId ?? newSamlRequestId)();
    const expiresAt = new Date(now.getTime() + SAML_REQUEST_TTL_SECONDS * 1000);
    await ctx.providers.recordRequest({
      tenantId: tenant.tenantId,
      requestId,
      bindingHash,
      providerFingerprint: samlProviderFingerprint(provider.idpEntityId, provider.ssoUrl),
      expiresAt,
    });
    const redirectUrl = buildSamlRedirectUrl({
      requestId,
      issueInstant: now,
      spEntityId: ctx.sp.entityIdFor(tenant.tenantId),
      acsUrl: ctx.sp.acsUrlFor(tenant.tenantId),
      idpSsoUrl: provider.ssoUrl,
      relayState: requestId,
    });
    return json(200, {
      redirectUrl,
      tenantId: tenant.tenantId,
      expiresAt: expiresAt.toISOString(),
    });
  } catch (err) {
    ctx.onError?.(err);
    return unavailable("SAML single sign-on could not be started. Retry shortly.");
  }
}

async function metadata(ctx: SamlLoginRouteContext, path: string): Promise<RawHttpResponse> {
  const tenantId = path.slice(SAML_METADATA_PATH_PREFIX.length);
  if (!UUID_RE.test(tenantId)) return json(404, SAML_NOT_AVAILABLE_PROBLEM);
  try {
    const tenant = await ctx.resolveTenant(tenantId);
    // Served for any tenant that exists and is not deleted, provider or not: an administrator imports
    // the SP into their identity provider before they can upload that provider's metadata here.
    if (tenant === null || ctx.tenantBlocksAccess(tenant.status))
      return json(404, SAML_NOT_AVAILABLE_PROBLEM);
    const provider = await ctx.providers.get(tenant.tenantId);
    const keys = provider?.spKeys ?? null;
    const xml = buildSamlSpMetadata({
      entityId: ctx.sp.entityIdFor(tenant.tenantId),
      acsUrl: ctx.sp.acsUrlFor(tenant.tenantId),
      signingCertificate: keys?.spSigningCertificate ?? null,
      encryptionCertificates:
        keys === null
          ? []
          : [
              keys.spEncryptionCertificate,
              ...(keys.spPreviousEncryptionCertificate === null
                ? []
                : [keys.spPreviousEncryptionCertificate]),
            ],
      // Logout is offered only where this server can sign its answer: keys, and the secret to open them.
      sloUrl: keys !== null && ctx.keySealing !== null ? ctx.sp.sloUrlFor(tenant.tenantId) : null,
    });
    return {
      status: 200,
      headers: {
        "content-type": "application/samlmetadata+xml; charset=utf-8",
        "cache-control": "public, max-age=300",
      },
      body: new TextEncoder().encode(xml),
    };
  } catch (err) {
    ctx.onError?.(err);
    return unavailable("The service provider's metadata could not be read. Retry shortly.");
  }
}

type LogoutDecision =
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly status: 401 | 404;
      readonly refusal: SamlLogoutRouteRefusal;
      readonly detail: string;
    };

async function decideLogout(
  ctx: SamlLoginRouteContext,
  tenantId: string,
  rawQuery: string,
): Promise<LogoutDecision> {
  const refused = (
    refusal: SamlLogoutRouteRefusal,
    detail: string,
    status: 401 | 404 = 401,
  ): LogoutDecision => ({
    ok: false,
    status,
    refusal,
    detail,
  });
  const tenant = await ctx.resolveTenant(tenantId);
  if (tenant === null) return refused("tenant_unknown", `tenant ${tenantId} does not exist`, 404);
  // A blocked tenant can still be logged out of: ending a session is never something to refuse.
  const provider = await ctx.providers.get(tenant.tenantId);
  const keys = provider?.spKeys ?? null;
  if (provider === null || keys === null || provider.sloUrl === null || ctx.keySealing === null) {
    return refused(
      "logout_not_configured",
      `tenant ${tenant.tenantId} has no identity provider with a logout URL and service-provider keys, or SAML_SSO_SECRET is unset`,
      404,
    );
  }
  const now = ctx.clock();
  const read = readRedirectQuery(rawQuery);
  if (!read.ok) return refused("message_refused", `${read.refusal}: ${read.detail}`);
  const certificates = usableCertificates(provider, now);
  if (certificates.length === 0) {
    return refused(
      "certificate_unusable",
      `every signing certificate configured for tenant ${tenant.tenantId} has expired or does not parse`,
    );
  }
  const signature = verifyRedirectSignature(read.message, certificates);
  if (!signature.ok) return refused("message_refused", `${signature.refusal}: ${signature.detail}`);
  const expected = {
    idpEntityId: provider.idpEntityId,
    destination: ctx.sp.sloUrlFor(tenant.tenantId),
    now,
    clockSkewSeconds: ctx.clockSkewSeconds,
    maxMessageAgeSeconds: LOGOUT_MAX_MESSAGE_AGE_SECONDS,
  };

  if (read.message.parameter === "SAMLResponse") {
    const response = readSamlLogoutResponse(read.message.xml, {
      ...expected,
      inResponseToPattern: SAML_REQUEST_ID_RE,
    });
    if (!response.ok) return refused("message_refused", `${response.refusal}: ${response.detail}`);
    return {
      ok: true,
      body: {
        kind: "logout_response",
        completed: response.success,
        statusCode: response.statusCode,
      },
    };
  }

  const request = readSamlLogoutRequest(read.message.xml, expected);
  if (!request.ok) return refused("message_refused", `${request.refusal}: ${request.detail}`);
  // Opened before anything is ended, so an unopenable key cannot leave sessions ended with no answer
  // the identity provider would recognise; it surfaces as unavailable (`SamlSpKeyUnopenable` thrown).
  const signingKey = openSpPrivateKey(
    ctx.keySealing,
    tenant.tenantId,
    "signing",
    keys.spSigningKeySealed,
  );
  const userId = await ctx.providers.linkedUser(
    tenant.tenantId,
    provider.idpEntityId,
    request.nameId,
  );
  let sessionsEnded = false;
  if (userId !== null) {
    // Every session the person holds ends (`session_epoch`), not only this tenant's or this
    // SessionIndex's: a counter has no finer grain, the same stated cost as signing out here.
    sessionsEnded = await ctx.endSessions(userId);
    if (sessionsEnded && ctx.audit !== null) {
      try {
        await ctx.audit.loggedOut({
          userId,
          tenantId: tenant.tenantId,
          idpEntityId: provider.idpEntityId,
          initiatedBy: "identity_provider",
        });
      } catch (err) {
        // The sessions have ended; a lost record must not turn that into a failure (the logout route's rule).
        ctx.onError?.(err);
      }
    }
  }
  // A NameID linked to nobody here still answers Success: there is no session here to end, and a refusal
  // would tell the sender which NameIDs are linked.
  const xml = buildSamlLogoutResponseXml({
    responseId: (ctx.newRequestId ?? newSamlRequestId)(),
    issueInstant: now,
    issuer: ctx.sp.entityIdFor(tenant.tenantId),
    destination: provider.sloUrl,
    inResponseTo: request.id,
    statusCode: SAML_STATUS_SUCCESS_URI,
  });
  const redirectUrl = buildSignedRedirectUrl({
    endpoint: provider.sloUrl,
    parameter: "SAMLResponse",
    xml,
    relayState: read.message.relayState,
    signingKey,
  });
  return { ok: true, body: { kind: "logout_request", redirectUrl, sessionsEnded } };
}

async function slo(
  ctx: SamlLoginRouteContext,
  raw: RawHttpRequest,
  path: string,
): Promise<RawHttpResponse> {
  const tenantId = path.slice(SAML_SLO_PATH_PREFIX.length);
  if (!UUID_RE.test(tenantId)) return json(404, SAML_NOT_AVAILABLE_PROBLEM);
  const rawQuery = raw.url.includes("?") ? raw.url.slice(raw.url.indexOf("?") + 1) : "";
  let decision: LogoutDecision;
  try {
    decision = await decideLogout(ctx, tenantId, rawQuery);
  } catch (err) {
    ctx.onError?.(err);
    return unavailable("SAML single logout could not be completed. Retry shortly.");
  }
  if (!decision.ok) {
    ctx.onLogoutRefusal?.({ refusal: decision.refusal, detail: decision.detail });
    return json(
      decision.status,
      decision.status === 404 ? SAML_NOT_AVAILABLE_PROBLEM : SAML_SIGNIN_REFUSED_PROBLEM,
    );
  }
  return json(200, decision.body);
}

/** The four interceptors, as one: answers for any SAML path, `null` for every other request. */
export function buildSamlLoginInterceptor(
  ctx: SamlLoginRouteContext,
): (raw: RawHttpRequest, body: Uint8Array | null) => Promise<RawHttpResponse | null> {
  return async (raw, body) => {
    const path = pathOf(raw.url);
    const method = raw.method.toUpperCase();
    if (path === SAML_START_PATH)
      return method === "GET" ? start(ctx, raw) : methodNotAllowed(path, "GET");
    if (path.startsWith(SAML_METADATA_PATH_PREFIX)) {
      return method === "GET" ? metadata(ctx, path) : methodNotAllowed(path, "GET");
    }
    if (path.startsWith(SAML_SLO_PATH_PREFIX)) {
      return method === "GET" ? slo(ctx, raw, path) : methodNotAllowed(path, "GET");
    }
    if (path !== SAML_ACS_PATH) return null;
    if (method !== "POST") return methodNotAllowed(path, "POST");
    const parsed = readAcsBody(body);
    if (parsed === null) {
      ctx.onRefusal?.({ refusal: "malformed_request", detail: "ACS body did not parse" });
      return malformed(
        `${SAML_ACS_PATH} expects {tenantId, samlResponse (base64), relayState, binding}`,
      );
    }
    let decision: Decision;
    try {
      decision = await decideAcs(ctx, parsed);
    } catch (err) {
      ctx.onError?.(err);
      return unavailable("SAML single sign-on could not be completed. Retry shortly.");
    }
    if (!decision.ok) {
      ctx.onRefusal?.({ refusal: decision.refusal, detail: decision.detail });
      return json(401, SAML_SIGNIN_REFUSED_PROBLEM);
    }
    const outcome = decision.outcome;
    let minted: MintedToken;
    try {
      minted = ctx.mint(outcome);
    } catch (err) {
      ctx.onError?.(err);
      return unavailable("The session token could not be minted. Retry shortly.");
    }
    const sessionRoles = dedupedSessionRoles(outcome.roles);
    if (ctx.audit !== null) {
      try {
        await ctx.audit.succeeded({
          userId: outcome.userId,
          tenantId: outcome.tenantId,
          roles: [sessionRoles.primaryRole, ...sessionRoles.secondaryRoles],
          idpEntityId: decision.idpEntityId,
        });
      } catch (err) {
        // The password login's rule: a session nobody can account for is not handed out.
        ctx.onError?.(err);
        return unavailable("The sign-in could not be recorded. Retry shortly.");
      }
    }
    try {
      await ctx.onSuccess(outcome.userId);
    } catch (err) {
      ctx.onError?.(err);
    }
    return json(200, {
      token: minted.token,
      expiresAt: minted.expiresAt,
      tenantId: outcome.tenantId,
      role: sessionRoles.primaryRole,
      secondaryRoles: sessionRoles.secondaryRoles,
    });
  };
}
