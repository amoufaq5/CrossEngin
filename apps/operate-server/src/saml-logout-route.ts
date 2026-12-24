import type { PathSegment, RouteDefinition } from "@crossengin/api-gateway";
import { principalUserId } from "@crossengin/api-gateway";
import type { Handler, HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { ExtraGatewayRoute } from "@crossengin/operate-runtime";
import {
  buildSamlLogoutRequestXml,
  buildSignedRedirectUrl,
  newSamlRequestId,
} from "@crossengin/sso";

import type { SamlServiceProvider } from "./saml-env.js";
import type { SamlLoginAudit } from "./saml-login-route.js";
import type { PostgresSamlProviderStore } from "./saml-provider-store.js";
import { SamlSpKeyUnopenable, openSpPrivateKey } from "./saml-sp-keys.js";

/**
 * Service-provider-initiated Single Logout (ADR-0581): `POST /v1/account/saml-logout`.
 *
 * The web app's sign-out calls this first. When the caller's tenant has an identity provider with a
 * SingleLogoutService and service-provider keys, the caller's sessions end here — exactly as
 * `/v1/account/logout` ends them, through `session_epoch` — and the answer carries a signed
 * HTTP-Redirect `LogoutRequest` for the browser to follow to the identity provider, naming the NameID
 * and session index the person's latest sign-in asserted. The identity provider's `LogoutResponse`
 * comes back to the SingleLogoutService, which only reports it: the sessions are already over, so an
 * identity provider that refuses or never answers costs a confirmation and never a session left open.
 *
 * When logout cannot reach the identity provider — no provider, no logout URL, no keys, no
 * `SAML_SSO_SECRET`, or a person who has never signed in through it — nothing is ended and the answer
 * says why (`redirectUrl: null`), so the web app falls back to the ordinary sign-out. A refusal
 * (`error`) is kept for the two cases where no sign-out at all could be meant.
 */

export const SAML_LOGOUT_OPERATION = "account.saml_logout";

export const SAML_LOGOUT_NOT_REACHED_REASONS = [
  "provider_absent",
  "logout_not_configured",
  "keys_unavailable",
  "not_linked",
  "key_unopenable",
] as const;
export type SamlLogoutNotReached = (typeof SAML_LOGOUT_NOT_REACHED_REASONS)[number];

export interface SamlLogoutRouteContext {
  readonly sp: SamlServiceProvider;
  readonly providers: Pick<PostgresSamlProviderStore, "get" | "subjectSession">;
  readonly keySealing: Uint8Array | null;
  /** Ends every session the person holds and drops this process's cached standing. */
  readonly endSessions: (userId: string) => Promise<boolean>;
  readonly audit: SamlLoginAudit | null;
  readonly clock?: () => Date;
  readonly newRequestId?: () => string;
  readonly onError?: (err: unknown) => void;
}

const json = (status: number, body: unknown): HandlerOutput => ({ kind: "json", status, body });

const notReached = (reason: SamlLogoutNotReached): HandlerOutput =>
  json(200, { redirectUrl: null, reason });

export function buildSamlLogoutHandler(ctx: SamlLogoutRouteContext): Handler {
  return async ({ principal }): Promise<HandlerOutput> => {
    if (principal === null || principal.tenantId === null) {
      return json(401, {
        error: "authentication_required",
        detail: "sign-out needs a signed-in session",
      });
    }
    const userId = principalUserId(principal);
    if (userId === null) {
      return json(403, {
        error: "principal_names_no_person",
        detail: "only a person's session can be signed out",
      });
    }
    const tenantId = principal.tenantId;
    const provider = await ctx.providers.get(tenantId);
    if (provider === null) return notReached("provider_absent");
    if (provider.sloUrl === null || provider.spKeys === null)
      return notReached("logout_not_configured");
    if (ctx.keySealing === null) return notReached("keys_unavailable");
    const subject = await ctx.providers.subjectSession(tenantId, provider.idpEntityId, userId);
    if (subject === null) return notReached("not_linked");
    let signingKey;
    try {
      signingKey = openSpPrivateKey(
        ctx.keySealing,
        tenantId,
        "signing",
        provider.spKeys.spSigningKeySealed,
      );
    } catch (err) {
      if (!(err instanceof SamlSpKeyUnopenable)) throw err;
      ctx.onError?.(err);
      return notReached("key_unopenable");
    }
    // The signing key is opened before anything ends, so a request this server cannot sign never
    // costs the person a session they would then have to end a second way.
    const ended = await ctx.endSessions(userId);
    if (!ended)
      return json(401, {
        error: "authentication_required",
        detail: "this session names a user that no longer exists",
      });
    if (ctx.audit !== null) {
      try {
        await ctx.audit.loggedOut({
          userId,
          tenantId,
          idpEntityId: provider.idpEntityId,
          initiatedBy: "service_provider",
        });
      } catch (err) {
        // The sessions have ended; a lost record must not make the sign-out look as if it failed.
        ctx.onError?.(err);
      }
    }
    const requestId = (ctx.newRequestId ?? newSamlRequestId)();
    const now = (ctx.clock ?? (() => new Date()))();
    const xml = buildSamlLogoutRequestXml({
      requestId,
      issueInstant: now,
      issuer: ctx.sp.entityIdFor(tenantId),
      destination: provider.sloUrl,
      nameId: subject.nameId,
      nameIdFormat: subject.nameIdFormat,
      sessionIndex: subject.sessionIndex,
      notOnOrAfter: new Date(now.getTime() + 10 * 60_000),
    });
    const redirectUrl = buildSignedRedirectUrl({
      endpoint: provider.sloUrl,
      parameter: "SAMLRequest",
      xml,
      relayState: null,
      signingKey,
    });
    return json(200, { redirectUrl, sessionsEnded: true });
  };
}

function route(): RouteDefinition {
  const pathSegments: PathSegment[] = ["v1", "account", "saml-logout"].map((value) => ({
    kind: "literal",
    value,
  }));
  return {
    id: "rt_account_saml_logout",
    operationId: SAML_LOGOUT_OPERATION,
    method: "POST",
    pathSegments,
    apiVersion: "v1",
    isDeprecated: false,
    deprecatedSince: null,
    sunsetAt: null,
    successorOperationId: null,
    requiredScopes: [],
    rateLimitPolicyId: null,
    // A replay finds the session already ended and is refused at the gateway's auth stage.
    idempotencyRequired: false,
    requestSchemaSha256: null,
    responseSchemaSha256: null,
  };
}

export function buildSamlLogoutRoutes(ctx: SamlLogoutRouteContext): readonly ExtraGatewayRoute[] {
  return [{ route: route(), handler: buildSamlLogoutHandler(ctx) }];
}
