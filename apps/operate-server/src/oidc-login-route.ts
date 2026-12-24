import {
  emailDomainOf,
  verifiedEmailOf,
  verifyIdToken,
  type IdTokenVerification,
} from "@crossengin/sso";

import type { LoginOutcome, MembershipRoleResolver, MintedToken } from "./auth-token-route.js";
import type { TenantRef } from "./credential-store.js";
import type { RawHttpRequest, RawHttpResponse } from "./http.js";
import {
  OidcProviderUnavailable,
  OidcTokenRefused,
  type OidcDiscovery,
  type OidcIssuerDirectory,
} from "./oidc-client.js";
import type { OidcProviderRecord, PostgresOidcProviderStore } from "./oidc-provider-store.js";
import { openSealedClientSecret } from "./oidc-provider-secret.js";
import {
  BINDING_HASH_RE,
  BINDING_RE,
  OIDC_STATE_TTL_SECONDS,
  bindingHashOf,
  codeChallengeOf,
  newCodeVerifier,
  newNonce,
  openOidcState,
  providerFingerprint,
  sealOidcState,
} from "./oidc-state.js";
import { dedupedSessionRoles, roleNameIsScopeSafe } from "./token-mint.js";

/**
 * OpenID Connect sign-in: the authorization-code flow with PKCE, exchanged for **this deployment's
 * own** session token (ADR-0490).
 *
 * ## The exchange is the whole design
 *
 * The gateway verifies one kind of token — the EdDSA session token this binary mints — and that does
 * not change. An identity provider's ID token is verified here, once, at sign-in, and what the caller
 * leaves with is the same token `POST /v1/auth/token` issues, through the same mint, carrying the
 * same membership roles (ADR-0369) and the same session epoch. So revocation (ADR-0381), the session
 * standing check and sign-out (ADR-0448) apply to an SSO session exactly as to a password one, and
 * nothing on the request path learns to trust an IdP's key. The alternative — accepting RS256 IdP
 * tokens at the gateway — would make every issuer a deployment trusts a minter of requests, with
 * roles read out of a `scope` claim the issuer controls; ADR-0417 measured that path and refused it.
 *
 * ## Two interceptors, in front of the gateway
 *
 * Both carry no credential, so both sit where the password login sits and for its reason.
 * `GET /v1/auth/oidc/start` resolves the tenant's provider and answers the authorization URL; the
 * secrets the callback will need are sealed into the `state` (see `oidc-state.ts`). `POST
 * /v1/auth/oidc/callback` takes the code, the state and the browser binding back.
 *
 * ## Who may sign in
 *
 * Nobody is provisioned by a sign-in. The IdP's subject is resolved to an existing `meta.users` row —
 * through a recorded link when this subject has signed in before, and otherwise through its address,
 * which must be `email_verified: true` and in the tenant's allowed domains — and that user must be
 * active and hold an active membership in the tenant. Just-in-time provisioning is refused by
 * construction: a valid IdP account at an allowed domain that names no user here is
 * `user_unknown`, because an operator grants access and an identity provider only proves identity.
 *
 * ## Refusals look identical
 *
 * The password login's rule (ADR-0358): every refusal of the callback is one status and one body, and
 * the reason reaches the deployment's log. The person on the other end did authenticate at their IdP,
 * so the enumeration a uniform body prevents is narrower than at the password login — but "this
 * address has no account here" and "it has no membership in this workspace" are still facts about a
 * tenant's directory, and the IdP account an attacker holds is not evidence they may learn them.
 * Timing is not equalised, deliberately: every refusal past the state check is behind a round trip
 * to the identity provider the caller just completed, which dominates any directory read.
 */

export const OIDC_START_PATH = "/v1/auth/oidc/start";
export const OIDC_CALLBACK_PATH = "/v1/auth/oidc/callback";

export const OIDC_SIGNIN_REFUSALS = [
  "malformed_request",
  "state_invalid",
  "binding_mismatch",
  "tenant_unknown",
  "tenant_blocks_access",
  "provider_absent",
  "provider_changed",
  "code_refused",
  "id_token_refused",
  "email_unverified",
  "email_domain_not_allowed",
  "user_unknown",
  "user_not_active",
  "subject_conflict",
  "no_active_membership",
  "membership_role_unusable",
  "platform_authority_not_federated",
] as const;
export type OidcSignInRefusal = (typeof OIDC_SIGNIN_REFUSALS)[number];

export const OIDC_SIGNIN_REFUSED_PROBLEM = Object.freeze({
  type: "https://crossengin.io/errors/sso-refused",
  title: "Single sign-on refused",
  status: 401,
  detail: "The single sign-on could not be completed for this workspace.",
});

export const OIDC_NOT_AVAILABLE_PROBLEM = Object.freeze({
  type: "https://crossengin.io/errors/sso-not-available",
  title: "Single sign-on not available",
  status: 404,
  detail: "This workspace does not offer single sign-on.",
});

/** What the deployment knows about a person a sign-in resolved to. */
export interface OidcUserRecord {
  readonly userId: string;
  readonly status: string;
  readonly sessionEpoch: number;
}

/** The success arm the password login's mint already takes, so one mint serves both. */
export type OidcSignedIn = Extract<LoginOutcome, { ok: true }>;

export interface OidcLoginAudit {
  succeeded(input: {
    readonly userId: string;
    readonly tenantId: string;
    readonly roles: readonly string[];
    readonly issuer: string;
  }): Promise<void>;
}

export interface OidcLoginRouteContext {
  /** `OIDC_SSO_SECRET`, validated. Seals the state and opens the sealed client secret. */
  readonly secret: Uint8Array;
  /**
   * The web app's callback URL, which every tenant's provider registers. One per deployment, from
   * `--oidc-redirect-uri`, and never from the request: a redirect target a caller can name is an
   * open redirect for authorization codes.
   */
  readonly redirectUri: string;
  readonly resolveTenant: (ref: string) => Promise<TenantRef | null>;
  /** Mirrors the password login's predicate, so one tenant state cannot admit one and not the other. */
  readonly tenantBlocksAccess: (status: string) => boolean;
  readonly providers: Pick<PostgresOidcProviderStore, "get" | "linkedUser" | "linkSubject">;
  readonly issuers: Pick<OidcIssuerDirectory, "discover" | "jwks" | "exchangeCode">;
  readonly findUserByEmail: (email: string) => Promise<OidcUserRecord | null>;
  readonly findUserById: (userId: string) => Promise<OidcUserRecord | null>;
  readonly roleFor: MembershipRoleResolver;
  /**
   * The roles this deployment's flags hand a platform authority (`platformAuthorityRoles`, H-04).
   * Required: a sign-in vouched for by a company's own identity provider confers tenant authority
   * only (ADR-0589's SAML rule, applied here by ADR-0590).
   */
  readonly platformAuthorityRoles: ReadonlySet<string>;
  readonly mint: (outcome: OidcSignedIn) => MintedToken;
  /**
   * Stamps `last_login_at`. Deliberately not the password login's `recordSuccess`, which also
   * clears the password's failure counter and lock: a sign-in at an identity provider proves
   * nothing about who has been guessing the password, so it must not hand them a fresh allowance.
   */
  readonly onSuccess: (userId: string) => Promise<void>;
  /** Required, and `null` is the claim that this deployment has no audit table (the login's rule). */
  readonly audit: OidcLoginAudit | null;
  readonly clock: () => Date;
  readonly clockSkewSeconds: number;
  readonly maxIssuedAgeSeconds: number;
  /**
   * How many code exchanges may be in flight at once. Each is a round trip to a provider made on
   * behalf of an unauthenticated caller, so the bound is what stops a burst of callbacks from
   * holding the process on a slow provider. Required: an absent cap defaulting to none is the
   * exhaustion it exists to close.
   */
  readonly maxConcurrentExchanges: number;
  readonly onRefusal?: (info: {
    readonly refusal: OidcSignInRefusal;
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

const pathOf = (url: string): string => url.split("?")[0] ?? "";

export function isOidcPath(url: string): boolean {
  const path = pathOf(url);
  return path === OIDC_START_PATH || path === OIDC_CALLBACK_PATH;
}

type Decision =
  | { readonly ok: true; readonly outcome: OidcSignedIn; readonly issuer: string }
  | { readonly ok: false; readonly refusal: OidcSignInRefusal; readonly detail: string };

const no = (refusal: OidcSignInRefusal, detail: string): Decision => ({
  ok: false,
  refusal,
  detail,
});

async function verifyAgainstIssuer(
  ctx: OidcLoginRouteContext,
  discovery: OidcDiscovery,
  provider: OidcProviderRecord,
  idToken: string,
  accessToken: string | null,
  nonce: string,
): Promise<IdTokenVerification> {
  const verifyWith = async (refresh: boolean): Promise<IdTokenVerification> =>
    verifyIdToken({
      token: idToken,
      jwks: await ctx.issuers.jwks(discovery, refresh),
      expected: { issuer: provider.issuer, clientId: provider.clientId, nonce },
      now: ctx.clock(),
      clockSkewSeconds: ctx.clockSkewSeconds,
      maxIssuedAgeSeconds: ctx.maxIssuedAgeSeconds,
      accessToken,
    });
  const first = await verifyWith(false);
  // An unknown kid is what a key rotation at the issuer looks like, so it is asked once more against
  // a refetched JWKS — subject to the directory's refresh floor — and no other refusal is.
  return !first.ok && first.refusal === "key_not_found" ? verifyWith(true) : first;
}

/**
 * The callback's whole decision. Throws only for a condition that is not a statement about the
 * sign-in — an unreachable provider or store — which the interceptor answers 503.
 */
async function decideCallback(
  ctx: OidcLoginRouteContext,
  body: { readonly code: string; readonly state: string; readonly binding: string },
): Promise<Decision> {
  const opened = openOidcState(ctx.secret, body.state, ctx.clock());
  if (!opened.ok) return no("state_invalid", `the state is ${opened.reason}`);
  const state = opened.payload;
  if (bindingHashOf(body.binding) !== state.bindingHash) {
    return no(
      "binding_mismatch",
      "the browser binding is not the one this sign-in was started with",
    );
  }
  const tenant = await ctx.resolveTenant(state.tenantId);
  if (tenant === null) return no("tenant_unknown", `tenant ${state.tenantId} no longer exists`);
  if (ctx.tenantBlocksAccess(tenant.status)) {
    return no("tenant_blocks_access", `tenant ${tenant.tenantId} is ${tenant.status}`);
  }
  const provider = await ctx.providers.get(tenant.tenantId);
  if (provider === null || !provider.enabled) {
    return no("provider_absent", `tenant ${tenant.tenantId} has no enabled identity provider`);
  }
  if (providerFingerprint(provider.issuer, provider.clientId) !== state.providerFingerprint) {
    return no(
      "provider_changed",
      `tenant ${tenant.tenantId}'s provider changed after this sign-in started`,
    );
  }

  const discovery = await ctx.issuers.discover(provider.issuer);
  const clientSecret =
    provider.clientSecretSealed === null
      ? null
      : openSealedClientSecret(ctx.secret, tenant.tenantId, provider.clientSecretSealed);
  let tokens: { readonly idToken: string; readonly accessToken: string | null };
  try {
    tokens = await ctx.issuers.exchangeCode(discovery, {
      code: body.code,
      redirectUri: ctx.redirectUri,
      codeVerifier: state.codeVerifier,
      clientId: provider.clientId,
      clientSecret,
    });
  } catch (err) {
    if (err instanceof OidcTokenRefused) {
      return no("code_refused", `the token endpoint refused the code (${err.errorCode})`);
    }
    throw err;
  }

  const verified = await verifyAgainstIssuer(
    ctx,
    discovery,
    provider,
    tokens.idToken,
    tokens.accessToken,
    state.nonce,
  );
  if (!verified.ok) return no("id_token_refused", `${verified.refusal}: ${verified.detail}`);

  const email = verifiedEmailOf(verified.claims);
  if (email === null)
    return no("email_unverified", "the ID token carries no address the provider says it verified");
  const domain = emailDomainOf(email);
  if (!provider.allowedEmailDomains.includes(domain)) {
    return no(
      "email_domain_not_allowed",
      `domain ${domain} is not in tenant ${tenant.tenantId}'s allowed domains`,
    );
  }

  const linkedUserId = await ctx.providers.linkedUser(
    tenant.tenantId,
    provider.issuer,
    verified.subject,
  );
  const user =
    linkedUserId !== null ? await ctx.findUserById(linkedUserId) : await ctx.findUserByEmail(email);
  if (user === null) {
    return no(
      "user_unknown",
      linkedUserId !== null
        ? `the user this subject was linked to no longer exists`
        : `no user holds the verified address at domain ${domain}; nobody is provisioned by a sign-in`,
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
      `user ${user.userId}'s membership names role ${JSON.stringify(unusable)}, which the scope claim cannot carry`,
    );
  }
  // The identity provider is the company's own: whoever runs it can assert any verified address,
  // the platform operator's included, so it vouches for tenant authority only (ADR-0589, ADR-0590).
  // Checked on every sign-in, a linked subject included, and refused rather than stripped: a session
  // quietly missing roles the membership grants would read as a broken grant. Platform work signs in
  // with the password.
  const platformRoles = [roles.primaryRole, ...roles.secondaryRoles].filter((r) =>
    ctx.platformAuthorityRoles.has(r),
  );
  if (platformRoles.length > 0) {
    return no(
      "platform_authority_not_federated",
      `user ${user.userId}'s membership in tenant ${tenant.tenantId} carries platform authority (${[...new Set(platformRoles)].sort().join(", ")}),` +
        " which a company's identity provider cannot confer; sign in with the password",
    );
  }
  // Enrolled last, once everything else has admitted the person: a link is a statement that this
  // subject *is* this user here, and making it for a sign-in that was then refused would let a
  // refused attempt fix which subject the account answers to.
  if (linkedUserId === null) {
    const link = await ctx.providers.linkSubject(
      tenant.tenantId,
      provider.issuer,
      verified.subject,
      user.userId,
    );
    if (link.kind === "user_linked_elsewhere") {
      return no(
        "subject_conflict",
        `user ${user.userId} already signs in as a different subject at this issuer; an address that` +
          " moved between provider accounts does not move the account",
      );
    }
  }
  return {
    ok: true,
    issuer: provider.issuer,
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

function readCallbackBody(
  body: Uint8Array | null,
): { readonly code: string; readonly state: string; readonly binding: string } | null {
  try {
    const parsed: unknown = JSON.parse(body === null ? "" : new TextDecoder().decode(body));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const o = parsed as Record<string, unknown>;
    if (Object.keys(o).some((k) => k !== "code" && k !== "state" && k !== "binding")) return null;
    const { code, state, binding } = o;
    if (typeof code !== "string" || code.length === 0 || code.length > 4096) return null;
    if (typeof state !== "string" || state.length === 0 || state.length > 2048) return null;
    if (typeof binding !== "string" || !BINDING_RE.test(binding)) return null;
    return { code, state, binding };
  } catch {
    return null;
  }
}

/** The two interceptors, as one: answers for either path, `null` for every other request. */
export function buildOidcLoginInterceptor(
  ctx: OidcLoginRouteContext,
): (raw: RawHttpRequest, body: Uint8Array | null) => Promise<RawHttpResponse | null> {
  let inFlight = 0;
  return async (raw, body) => {
    const path = pathOf(raw.url);
    const method = raw.method.toUpperCase();
    if (path === OIDC_START_PATH) {
      if (method !== "GET") {
        return json(405, {
          type: "https://crossengin.io/errors/method-not-allowed",
          title: "Method not allowed",
          status: 405,
          detail: `${OIDC_START_PATH} accepts GET`,
        });
      }
      return start(ctx, raw);
    }
    if (path !== OIDC_CALLBACK_PATH) return null;
    if (method !== "POST") {
      return json(405, {
        type: "https://crossengin.io/errors/method-not-allowed",
        title: "Method not allowed",
        status: 405,
        detail: `${OIDC_CALLBACK_PATH} accepts POST`,
      });
    }
    const parsed = readCallbackBody(body);
    if (parsed === null) {
      ctx.onRefusal?.({ refusal: "malformed_request", detail: "callback body did not parse" });
      return malformed(`${OIDC_CALLBACK_PATH} expects {code, state, binding}`);
    }
    if (inFlight >= ctx.maxConcurrentExchanges) {
      return json(
        503,
        {
          type: "https://crossengin.io/errors/sso-busy",
          title: "Single sign-on busy",
          status: 503,
          detail: "Too many sign-ins are being completed right now. Retry shortly.",
        },
        { "retry-after": "1" },
      );
    }
    inFlight += 1;
    let decision: Decision;
    try {
      decision = await decideCallback(ctx, parsed);
    } catch (err) {
      ctx.onError?.(err);
      return unavailable(
        err instanceof OidcProviderUnavailable
          ? "The workspace's identity provider could not be used. Retry shortly."
          : "Single sign-on could not be completed. Retry shortly.",
      );
    } finally {
      inFlight -= 1;
    }
    if (!decision.ok) {
      ctx.onRefusal?.({ refusal: decision.refusal, detail: decision.detail });
      return json(401, OIDC_SIGNIN_REFUSED_PROBLEM);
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
          issuer: decision.issuer,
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

async function start(ctx: OidcLoginRouteContext, raw: RawHttpRequest): Promise<RawHttpResponse> {
  const query = new URLSearchParams(
    raw.url.includes("?") ? raw.url.slice(raw.url.indexOf("?") + 1) : "",
  );
  const tenantRef = query.get("tenant") ?? "";
  const bindingHash = query.get("binding_hash") ?? "";
  if (tenantRef.trim() === "" || tenantRef.length > 200 || !BINDING_HASH_RE.test(bindingHash)) {
    return malformed(`${OIDC_START_PATH} expects ?tenant=<slug>&binding_hash=<base64url sha256>`);
  }
  try {
    const tenant = await ctx.resolveTenant(tenantRef);
    // One answer for an unknown tenant, a blocked one and one with no enabled provider, so the start
    // route is not a directory of which workspaces exist.
    const provider =
      tenant === null || ctx.tenantBlocksAccess(tenant.status)
        ? null
        : await ctx.providers.get(tenant.tenantId);
    if (tenant === null || provider === null || !provider.enabled) {
      return json(404, OIDC_NOT_AVAILABLE_PROBLEM);
    }
    const discovery = await ctx.issuers.discover(provider.issuer);
    const nonce = newNonce();
    const codeVerifier = newCodeVerifier();
    const expiresAt = Math.floor(ctx.clock().getTime() / 1000) + OIDC_STATE_TTL_SECONDS;
    const state = sealOidcState(ctx.secret, {
      tenantId: tenant.tenantId,
      nonce,
      codeVerifier,
      bindingHash,
      providerFingerprint: providerFingerprint(provider.issuer, provider.clientId),
      expiresAt,
    });
    const url = new URL(discovery.authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", provider.clientId);
    url.searchParams.set("redirect_uri", ctx.redirectUri);
    url.searchParams.set("scope", provider.scopes.join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", codeChallengeOf(codeVerifier));
    url.searchParams.set("code_challenge_method", "S256");
    return json(200, {
      authorizationUrl: url.toString(),
      expiresAt: new Date(expiresAt * 1000).toISOString(),
    });
  } catch (err) {
    ctx.onError?.(err);
    return unavailable(
      err instanceof OidcProviderUnavailable
        ? "The workspace's identity provider could not be reached. Retry shortly."
        : "Single sign-on could not be started. Retry shortly.",
    );
  }
}
