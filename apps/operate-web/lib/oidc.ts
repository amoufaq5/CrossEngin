// Single sign-on, the browser half (ADR-0490). Pure: the two route handlers under
// `app/api/auth/oidc/` hold the I/O, and everything they decide is here so it can be tested.
//
// The flow is the API's, and the one fact this app owns is the browser binding. `start` mints a
// random value, sends the API only its SHA-256 (sealed into the authorization state), and keeps the
// value in a cookie on the browser that pressed the button; `callback` sends the value back. A
// callback link an attacker completed at the identity provider *as themselves* and then sent to a
// victim therefore fails in the victim's browser, which never held the attacker's cookie — the
// login-CSRF hole the state alone cannot close, because the attacker's state is valid.

import { createHash, randomBytes } from "node:crypto";

import { safeNextPath } from "@/lib/session";

export {
  SSO_OUTCOMES,
  SSO_PARAM,
  ssoNotice,
  ssoReturnPath,
  type SsoOutcome,
} from "@/lib/oidc-notice";

/** The binding cookie. Separate from the session cookie, short-lived, and scoped to the callback. */
export const OIDC_BINDING_COOKIE = "operate_oidc";

/** Ten minutes, the API's state lifetime: a binding that outlives its state binds nothing. */
export const OIDC_BINDING_MAX_AGE_SECONDS = 600;

export interface OidcBindingCookieOptions {
  readonly httpOnly: true;
  readonly secure: boolean;
  readonly sameSite: "lax";
  readonly path: string;
}

/**
 * **`lax`, where the session cookie is `strict`, and that is the whole reason this is a second
 * cookie.** The identity provider sends the browser back with a top-level cross-site GET, and a
 * `strict` cookie is not sent on one — so a binding stored there would be absent at exactly the
 * request that must read it. `lax` is sent on a top-level GET navigation and on nothing else
 * cross-site, which is the one request this cookie exists for, and the path confines it to that
 * request.
 */
export const OIDC_BINDING_COOKIE_OPTIONS: OidcBindingCookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax",
  path: "/api/auth/oidc",
};

/** 32 random bytes as base64url. */
export function newBinding(): string {
  return randomBytes(32).toString("base64url");
}

/** What the API is sent: `sha256(binding)` as base64url, 43 characters. */
export function bindingHash(binding: string): string {
  return createHash("sha256").update(binding, "utf8").digest("base64url");
}

const BINDING_RE = /^[A-Za-z0-9_-]{22,128}$/;

/** `<binding>.<base64url(next)>`, so the destination survives the round trip to the IdP. */
export function encodeBindingCookie(binding: string, next: string): string {
  return `${binding}.${Buffer.from(safeNextPath(next), "utf8").toString("base64url")}`;
}

/**
 * The binding and destination a cookie carries, or `null`. The destination is re-checked through
 * `safeNextPath` on the way out as well as in: the cookie is the browser's to edit, and the one place
 * a value is used to navigate is where it must be judged.
 */
export function decodeBindingCookie(
  value: string | undefined,
): { readonly binding: string; readonly next: string } | null {
  if (value === undefined) return null;
  const dot = value.indexOf(".");
  if (dot <= 0) return null;
  const binding = value.slice(0, dot);
  if (!BINDING_RE.test(binding)) return null;
  const encoded = value.slice(dot + 1);
  if (!/^[A-Za-z0-9_-]*$/.test(encoded)) return null;
  return { binding, next: safeNextPath(Buffer.from(encoded, "base64url").toString("utf8")) };
}

/**
 * Whether a URL the API answered may be handed to the browser to navigate to. The API is trusted,
 * and this is the belt behind it: only an absolute `https:` URL, or `http:` to a loopback host, is a
 * place an identity provider lives, and a `javascript:` URL is never one.
 */
export function isNavigableAuthorizationUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/**
 * The page the callback answers with on success: a same-origin navigation to `next`.
 *
 * **Not a redirect**, and that is load-bearing. The callback is reached by a cross-site navigation
 * from the identity provider, and a `302` from it continues that navigation — so the session cookie,
 * which is `SameSite=Strict`, would not be sent on the redirected request and the middleware would
 * bounce the browser straight back to the login form. A navigation this page starts is same-site,
 * so the cookie set by this response travels with it.
 */
export function continuePage(next: string): string {
  const target = safeNextPath(next).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c] ?? c);
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<meta http-equiv="refresh" content="0;url=${target}">` +
    `<title>Signing in…</title></head><body><p>Signing in… <a href="${target}">Continue</a></p></body></html>`
  );
}
