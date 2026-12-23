// SAML single sign-on, the browser half (ADR-0576). Pure: the three route handlers under
// `app/api/auth/saml/` hold the I/O. It reuses OIDC's browser binding, destination cookie and
// continue page (`lib/oidc.ts`) and differs in one fact, which is why this module exists.
//
// The identity provider returns the browser with a cross-site **POST** (the HTTP-POST binding), not a
// GET. A `SameSite=Lax` cookie is sent on a cross-site top-level GET and on nothing else cross-site,
// so OIDC's binding cookie would be absent at exactly the request that must read it. This one is
// `SameSite=None; Secure`, scoped by path to the ACS, and it carries only the binding and the
// destination — what lets a sign-in finish in the browser that started it and nowhere else.

import { OIDC_BINDING_MAX_AGE_SECONDS } from "@/lib/oidc";

export {
  bindingHash,
  continuePage,
  decodeBindingCookie,
  encodeBindingCookie,
  isNavigableAuthorizationUrl,
  newBinding,
  ssoReturnPath,
  type SsoOutcome,
} from "@/lib/oidc";

/** Separate from OIDC's: the two flows can be in flight in one browser and must not share a binding. */
export const SAML_BINDING_COOKIE = "operate_saml";

/** The API's request lifetime: a binding that outlives its request binds nothing. */
export const SAML_BINDING_MAX_AGE_SECONDS = OIDC_BINDING_MAX_AGE_SECONDS;

export interface SamlBindingCookieOptions {
  readonly httpOnly: true;
  readonly secure: true;
  readonly sameSite: "none";
  readonly path: string;
}

/**
 * `Secure` always, not only in production: a browser stores a `SameSite=None` cookie only when it is
 * `Secure`, and treats `http://localhost` as a secure context, so this is also what works in
 * development.
 */
export const SAML_BINDING_COOKIE_OPTIONS: SamlBindingCookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: "none",
  path: "/api/auth/saml",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether a path segment names a tenant the way the API's per-tenant SAML URLs do. */
export function isTenantIdSegment(value: string): boolean {
  return UUID_RE.test(value);
}

/** The largest form body the ACS reads: a `SAMLResponse` of 256 KiB, base64, plus the `RelayState`. */
export const SAML_ACS_MAX_BYTES = 300 * 1024;

/** `_` and 40 hex characters, the request IDs the API issues and sends as `RelayState`. */
export const SAML_RELAY_STATE_RE = /^_[0-9a-f]{40}$/;
