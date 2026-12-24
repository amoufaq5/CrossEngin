import { createHash, randomBytes } from "node:crypto";

import { aeadOpen, aeadSeal, deriveOidcStateKey } from "@crossengin/crypto";

/**
 * The authorization state a browser carries to the identity provider and back (ADR-0490).
 *
 * **Sealed, not stored.** The flow needs three secrets between `start` and `callback` — the nonce
 * the ID token must echo, the PKCE verifier the token endpoint must be shown, and a commitment to
 * the browser that started the flow — and the alternative to carrying them is a server table every
 * unauthenticated `start` would write a row into. So they travel inside the `state` parameter,
 * sealed with AES-256-GCM under a key derived per tenant from `OIDC_SSO_SECRET`, with the tenant id
 * and a version tag as associated data. Nothing about them can be read or changed in transit.
 *
 * `st1.<tenantId>.<sealed>`: the tenant id is in the clear because it is what derives the key, and
 * GCM binds it — changing it opens nothing, and so does presenting one tenant's state at another's
 * callback.
 *
 * ## What the browser binding is for
 *
 * Without it, this is the classic login-CSRF hole: an attacker starts a sign-in, completes it at the
 * IdP **as themselves**, and sends the victim the callback link with their own code and state — the
 * victim's browser is then signed in to the attacker's account, and what the victim types lands
 * where the attacker can read it. The state alone cannot stop that, because it is valid. So `start`
 * takes the SHA-256 of a random value the web app also puts in a cookie on the browser that asked,
 * and `callback` requires the value whose digest the state carries. The victim's browser never held
 * the attacker's cookie. Only the digest is sealed in and only the digest crosses the API's query
 * string; the value itself travels in the cookie and the callback body.
 *
 * There is no replay table. A code is single-use at the IdP and the PKCE verifier binds it to this
 * state, so a replayed `(code, state)` is refused by the token endpoint rather than here; a state
 * replayed with a *different* code carries a nonce the new ID token does not echo.
 */

export const OIDC_STATE_PREFIX = "st1";
const STATE_VERSION_TAG = "crossengin.oidc-state.v1";

/** How long a sign-in may take between `start` and `callback`. */
export const OIDC_STATE_TTL_SECONDS = 600;

/** `sha256(binding)` as base64url, which is exactly 43 characters. */
export const BINDING_HASH_RE = /^[A-Za-z0-9_-]{43}$/;
/** A browser binding value: at least 128 bits of base64url. */
export const BINDING_RE = /^[A-Za-z0-9_-]{22,128}$/;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface OidcStatePayload {
  readonly tenantId: string;
  readonly nonce: string;
  readonly codeVerifier: string;
  readonly bindingHash: string;
  /**
   * A digest of the issuer and client the flow was started against. A provider reconfigured
   * between `start` and `callback` refuses the callback rather than completing a flow under a
   * different issuer than the one the browser was sent to.
   */
  readonly providerFingerprint: string;
  readonly expiresAt: number;
}

export function providerFingerprint(issuer: string, clientId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([issuer, clientId]))
    .digest()
    .subarray(0, 16)
    .toString("base64url");
}

export function bindingHashOf(binding: string): string {
  return createHash("sha256").update(binding, "utf8").digest("base64url");
}

/** RFC 7636 §4.2: `BASE64URL(SHA256(ASCII(code_verifier)))`. */
export function codeChallengeOf(codeVerifier: string): string {
  return createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
}

/** 32 random bytes as base64url — 43 characters, inside RFC 7636's 43..128. */
export function newCodeVerifier(): string {
  return randomBytes(32).toString("base64url");
}

export function newNonce(): string {
  return randomBytes(16).toString("base64url");
}

const aadFor = (tenantId: string): Uint8Array =>
  new TextEncoder().encode(JSON.stringify([STATE_VERSION_TAG, tenantId]));

export function sealOidcState(secret: Uint8Array, payload: OidcStatePayload): string {
  const body = JSON.stringify({
    n: payload.nonce,
    v: payload.codeVerifier,
    b: payload.bindingHash,
    p: payload.providerFingerprint,
    e: payload.expiresAt,
  });
  const sealed = aeadSeal(
    deriveOidcStateKey(secret, payload.tenantId),
    new TextEncoder().encode(body),
    aadFor(payload.tenantId),
  );
  return `${OIDC_STATE_PREFIX}.${payload.tenantId}.${Buffer.from(sealed).toString("base64url")}`;
}

export type OpenedOidcState =
  | { readonly ok: true; readonly payload: OidcStatePayload }
  | { readonly ok: false; readonly reason: "malformed" | "unopenable" | "expired" };

/**
 * Opens a state, or says why not. Never throws on input: the value is whatever a browser sent back.
 * Which of the three it was reaches the operator's log and never the caller.
 */
export function openOidcState(secret: Uint8Array, state: string, now: Date): OpenedOidcState {
  const parts = state.split(".");
  if (parts.length !== 3 || parts[0] !== OIDC_STATE_PREFIX)
    return { ok: false, reason: "malformed" };
  const tenantId = parts[1] as string;
  const sealedText = parts[2] as string;
  if (!UUID_RE.test(tenantId) || !/^[A-Za-z0-9_-]+$/.test(sealedText)) {
    return { ok: false, reason: "malformed" };
  }
  const opened = aeadOpen(
    deriveOidcStateKey(secret, tenantId),
    Buffer.from(sealedText, "base64url"),
    aadFor(tenantId),
  );
  if (opened === null) return { ok: false, reason: "unopenable" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(opened));
  } catch {
    return { ok: false, reason: "unopenable" };
  }
  const o = parsed as Record<string, unknown>;
  if (
    typeof o["n"] !== "string" ||
    typeof o["v"] !== "string" ||
    typeof o["b"] !== "string" ||
    typeof o["p"] !== "string" ||
    typeof o["e"] !== "number"
  ) {
    return { ok: false, reason: "unopenable" };
  }
  if (o["e"] * 1000 <= now.getTime()) return { ok: false, reason: "expired" };
  return {
    ok: true,
    payload: {
      tenantId,
      nonce: o["n"],
      codeVerifier: o["v"],
      bindingHash: o["b"],
      providerFingerprint: o["p"],
      expiresAt: o["e"],
    },
  };
}
