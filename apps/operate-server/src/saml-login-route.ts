import { X509Certificate } from "node:crypto";

import {
  SAML_REQUEST_ID_RE,
  buildSamlRedirectUrl,
  buildSamlSpMetadata,
  newSamlRequestId,
  strictBase64,
  verifySamlResponse,
} from "@crossengin/sso";

import type { LoginOutcome, MembershipRoleResolver, MintedToken } from "./auth-token-route.js";
import type { TenantRef } from "./credential-store.js";
import type { RawHttpRequest, RawHttpResponse } from "./http.js";
import { BINDING_HASH_RE, BINDING_RE, bindingHashOf } from "./oidc-state.js";
import type { PostgresSamlProviderStore, SamlProviderRecord } from "./saml-provider-store.js";
import { samlProviderFingerprint, type SamlServiceProvider } from "./saml-env.js";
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
 * - `GET /v1/auth/saml/metadata/<tenantId>` is the SP metadata an identity provider imports.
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
 * to trust that identity provider and named the domains it may speak for.
 *
 * Every refusal of the ACS is one 401 body, the reason in the log.
 */

export const SAML_START_PATH = "/v1/auth/saml/start";
export const SAML_ACS_PATH = "/v1/auth/saml/acs";
export const SAML_METADATA_PATH_PREFIX = "/v1/auth/saml/metadata/";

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
] as const;
export type SamlSignInRefusal = (typeof SAML_SIGNIN_REFUSALS)[number];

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
}

export interface SamlLoginRouteContext {
  readonly sp: SamlServiceProvider;
  readonly resolveTenant: (ref: string) => Promise<TenantRef | null>;
  /** The password login's predicate, so one tenant state cannot admit one door and not the other. */
  readonly tenantBlocksAccess: (status: string) => boolean;
  readonly providers: Pick<
    PostgresSamlProviderStore,
    "get" | "linkedUser" | "linkSubject" | "recordRequest" | "issuedRequest" | "consumeRequest"
  >;
  readonly findUserByEmail: (email: string) => Promise<SamlUserRecord | null>;
  readonly findUserById: (userId: string) => Promise<SamlUserRecord | null>;
  readonly roleFor: MembershipRoleResolver;
  readonly mint: (outcome: SamlSignedIn) => MintedToken;
  /** Stamps `last_login_at` only — a federated sign-in says nothing about password guessing. */
  readonly onSuccess: (userId: string) => Promise<void>;
  /** Required; `null` is the claim that this deployment has no audit table. */
  readonly audit: SamlLoginAudit | null;
  readonly clock: () => Date;
  readonly clockSkewSeconds: number;
  readonly maxAssertionAgeSeconds: number;
  readonly newRequestId?: () => string;
  readonly onRefusal?: (info: { readonly refusal: SamlSignInRefusal; readonly detail: string }) => void;
  readonly onError?: (err: unknown) => void;
}

function json(status: number, body: unknown, extra: Record<string, string> = {}): RawHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra },
    body: new TextEncoder().encode(JSON.stringify(body)),
  };
}

const unavailable = (detail: string): RawHttpResponse =>
  json(
    503,
    { type: "https://crossengin.io/errors/sso-unavailable", title: "Single sign-on unavailable", status: 503, detail },
    { "retry-after": "5" },
  );

const malformed = (detail: string): RawHttpResponse =>
  json(400, { type: "https://crossengin.io/errors/malformed-request", title: "Malformed request", status: 400, detail });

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
  return path === SAML_START_PATH || path === SAML_ACS_PATH || path.startsWith(SAML_METADATA_PATH_PREFIX);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Decision =
  | { readonly ok: true; readonly outcome: SamlSignedIn; readonly idpEntityId: string }
  | { readonly ok: false; readonly refusal: SamlSignInRefusal; readonly detail: string };

const no = (refusal: SamlSignInRefusal, detail: string): Decision => ({ ok: false, refusal, detail });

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
    if (typeof samlResponse !== "string" || samlResponse.length === 0 || samlResponse.length > SAML_RESPONSE_MAX_BASE64) {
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
      if (Number.isFinite(notAfter) && notAfter > now.getTime() && (!Number.isFinite(notBefore) || notBefore <= now.getTime() + 300_000)) {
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
  if (ctx.tenantBlocksAccess(tenant.status)) return no("tenant_blocks_access", `tenant ${tenant.tenantId} is ${tenant.status}`);
  const provider = await ctx.providers.get(tenant.tenantId);
  if (provider === null || !provider.enabled) {
    return no("provider_absent", `tenant ${tenant.tenantId} has no enabled SAML identity provider`);
  }

  const now = ctx.clock();
  const issued = await ctx.providers.issuedRequest(tenant.tenantId, body.relayState);
  if (issued === null) return no("request_unknown", `no request ${body.relayState} was issued for tenant ${tenant.tenantId}`);
  if (issued.consumedAt !== null) return no("request_used", `request ${body.relayState} was already answered`);
  if (Date.parse(issued.expiresAt) <= now.getTime()) return no("request_expired", `request ${body.relayState} expired`);
  if (bindingHashOf(body.binding) !== issued.bindingHash) {
    return no("binding_mismatch", "the browser binding is not the one this sign-in was started with");
  }
  if (samlProviderFingerprint(provider.idpEntityId, provider.ssoUrl) !== issued.providerFingerprint) {
    return no("provider_changed", `tenant ${tenant.tenantId}'s identity provider changed after this sign-in started`);
  }
  const certificates = usableCertificates(provider, now);
  if (certificates.length === 0) {
    return no("certificate_unusable", `every signing certificate configured for tenant ${tenant.tenantId} has expired or does not parse`);
  }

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
    return no("email_domain_not_allowed", `domain ${domain} is not in tenant ${tenant.tenantId}'s allowed domains`);
  }

  const linkedUserId = await ctx.providers.linkedUser(tenant.tenantId, provider.idpEntityId, verified.nameId);
  const user = linkedUserId !== null ? await ctx.findUserById(linkedUserId) : await ctx.findUserByEmail(email);
  if (user === null) {
    return no(
      "user_unknown",
      linkedUserId !== null
        ? "the user this NameID was linked to no longer exists"
        : `no user holds the asserted address at domain ${domain}; nobody is provisioned by a sign-in`,
    );
  }
  if (user.status !== "active") return no("user_not_active", `user ${user.userId} is ${user.status}`);
  const roles = await ctx.roleFor(tenant.tenantId, user.userId);
  if (roles === null || roles.primaryRole === "") {
    return no("no_active_membership", `user ${user.userId} has no active membership in tenant ${tenant.tenantId}`);
  }
  const unusable = [roles.primaryRole, ...roles.secondaryRoles].find((r) => !roleNameIsScopeSafe(r));
  if (unusable !== undefined) {
    return no("membership_role_unusable", `user ${user.userId}'s membership names role ${JSON.stringify(unusable)}`);
  }
  // Enrolled last, once everything else admitted the person (ADR-0490's ordering).
  if (linkedUserId === null) {
    const link = await ctx.providers.linkSubject(tenant.tenantId, provider.idpEntityId, verified.nameId, user.userId);
    if (link.kind === "user_linked_elsewhere") {
      return no(
        "subject_conflict",
        `user ${user.userId} already signs in as a different NameID at this identity provider; an address` +
          " that moved between accounts does not move the account",
      );
    }
  }
  return {
    ok: true,
    idpEntityId: provider.idpEntityId,
    outcome: { ok: true, userId: user.userId, tenantId: tenant.tenantId, roles, rehash: null, sessionEpoch: user.sessionEpoch },
  };
}

async function start(ctx: SamlLoginRouteContext, raw: RawHttpRequest): Promise<RawHttpResponse> {
  const query = new URLSearchParams(raw.url.includes("?") ? raw.url.slice(raw.url.indexOf("?") + 1) : "");
  const tenantRef = query.get("tenant") ?? "";
  const bindingHash = query.get("binding_hash") ?? "";
  if (tenantRef.trim() === "" || tenantRef.length > 200 || !BINDING_HASH_RE.test(bindingHash)) {
    return malformed(`${SAML_START_PATH} expects ?tenant=<slug>&binding_hash=<base64url sha256>`);
  }
  try {
    const tenant = await ctx.resolveTenant(tenantRef);
    // One answer for an unknown tenant, a blocked one and one with no enabled provider.
    const provider =
      tenant === null || ctx.tenantBlocksAccess(tenant.status) ? null : await ctx.providers.get(tenant.tenantId);
    if (tenant === null || provider === null || !provider.enabled) return json(404, SAML_NOT_AVAILABLE_PROBLEM);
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
    return json(200, { redirectUrl, tenantId: tenant.tenantId, expiresAt: expiresAt.toISOString() });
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
    if (tenant === null || ctx.tenantBlocksAccess(tenant.status)) return json(404, SAML_NOT_AVAILABLE_PROBLEM);
    const xml = buildSamlSpMetadata({ entityId: ctx.sp.entityIdFor(tenant.tenantId), acsUrl: ctx.sp.acsUrlFor(tenant.tenantId) });
    return {
      status: 200,
      headers: { "content-type": "application/samlmetadata+xml; charset=utf-8", "cache-control": "public, max-age=300" },
      body: new TextEncoder().encode(xml),
    };
  } catch (err) {
    ctx.onError?.(err);
    return unavailable("The service provider's metadata could not be read. Retry shortly.");
  }
}

/** The three interceptors, as one: answers for any SAML path, `null` for every other request. */
export function buildSamlLoginInterceptor(
  ctx: SamlLoginRouteContext,
): (raw: RawHttpRequest, body: Uint8Array | null) => Promise<RawHttpResponse | null> {
  return async (raw, body) => {
    const path = pathOf(raw.url);
    const method = raw.method.toUpperCase();
    if (path === SAML_START_PATH) return method === "GET" ? start(ctx, raw) : methodNotAllowed(path, "GET");
    if (path.startsWith(SAML_METADATA_PATH_PREFIX)) {
      return method === "GET" ? metadata(ctx, path) : methodNotAllowed(path, "GET");
    }
    if (path !== SAML_ACS_PATH) return null;
    if (method !== "POST") return methodNotAllowed(path, "POST");
    const parsed = readAcsBody(body);
    if (parsed === null) {
      ctx.onRefusal?.({ refusal: "malformed_request", detail: "ACS body did not parse" });
      return malformed(`${SAML_ACS_PATH} expects {tenantId, samlResponse (base64), relayState, binding}`);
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
