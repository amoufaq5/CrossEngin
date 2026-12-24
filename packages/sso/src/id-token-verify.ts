import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";

import type { IdTokenSignAlgorithm } from "./oidc.js";

/**
 * Verifies an OpenID Connect ID token against the issuer's published keys (ADR-0490).
 *
 * Pure: the keys, the expectations and the clock are arguments, so nothing here fetches, caches or
 * reads the environment. The caller owns discovery and the JWKS cache, and refetches when this
 * answers `key_not_found` — which is the one refusal a rotation at the issuer produces.
 *
 * **The token is never trusted on the request path.** It is verified once, at sign-in, and what
 * the deployment then issues is its *own* EdDSA session token; the gateway still accepts only
 * those (ADR-0417). So nothing here widens what the gateway verifies, and an issuer's key is read
 * for exactly one decision.
 *
 * ## Which algorithms, and why a total map
 *
 * `ID_TOKEN_SIGN_ALGORITHMS` is the contract's vocabulary of eight. Three are accepted: `RS256`,
 * which OIDC Core makes the default and every hosted IdP this was written for signs with; `ES256`;
 * and `EdDSA` (Ed25519). `HS256` is refused because it is keyed by the client secret — a symmetric
 * key the IdP and this deployment share, so a token "signed" under it proves only that somebody
 * holding the secret made it. The other four are refused not because they are weak but because
 * nothing here was verified against them, and an algorithm admitted without a test is a claim.
 * A map over the enum rather than a set, so a ninth member is a compile error that has to say which
 * it is. `none` and any string outside the enum are refused before the map is consulted.
 */
export const ID_TOKEN_ALGORITHM_ACCEPTED: Readonly<Record<IdTokenSignAlgorithm, boolean>> =
  Object.freeze({
    RS256: true,
    RS384: false,
    RS512: false,
    ES256: true,
    ES384: false,
    EdDSA: true,
    HS256: false,
    PS256: false,
  });

export type AcceptedIdTokenAlgorithm = "RS256" | "ES256" | "EdDSA";

const isAcceptedAlgorithm = (alg: unknown): alg is AcceptedIdTokenAlgorithm =>
  typeof alg === "string" &&
  Object.prototype.hasOwnProperty.call(ID_TOKEN_ALGORITHM_ACCEPTED, alg) &&
  ID_TOKEN_ALGORITHM_ACCEPTED[alg as IdTokenSignAlgorithm];

/** The JWK fields this module reads. Anything else on a key is ignored, never interpreted. */
export interface Jwk {
  readonly kty?: unknown;
  readonly kid?: unknown;
  readonly use?: unknown;
  readonly alg?: unknown;
  readonly crv?: unknown;
  readonly n?: unknown;
  readonly e?: unknown;
  readonly x?: unknown;
  readonly y?: unknown;
}

export interface Jwks {
  readonly keys: readonly Jwk[];
}

/** RSA keys below this are refused: 2048 is the floor RFC 7518 §3.3 sets for RS256. */
export const MIN_RSA_MODULUS_BITS = 2048;

/** How the key each accepted algorithm needs is spelled in a JWK. */
const KEY_SHAPE: Readonly<
  Record<AcceptedIdTokenAlgorithm, { readonly kty: string; readonly crv: string | null }>
> = Object.freeze({
  RS256: { kty: "RSA", crv: null },
  ES256: { kty: "EC", crv: "P-256" },
  EdDSA: { kty: "OKP", crv: "Ed25519" },
});

/**
 * The digest an `at_hash` is the left half of (OIDC Core §3.1.3.6): the hash of the signing
 * algorithm. For Ed25519 that is SHA-512, which is the one entry a "SHA-256 for everything" reading
 * gets wrong.
 */
const AT_HASH_DIGEST: Readonly<Record<AcceptedIdTokenAlgorithm, "sha256" | "sha512">> =
  Object.freeze({ RS256: "sha256", ES256: "sha256", EdDSA: "sha512" });

export const ID_TOKEN_REFUSALS = [
  "malformed",
  "algorithm_not_accepted",
  "critical_header",
  "key_not_found",
  "key_ambiguous",
  "key_unusable",
  "signature_invalid",
  "issuer_mismatch",
  "audience_mismatch",
  "azp_mismatch",
  "expired",
  "not_yet_valid",
  "issued_in_future",
  "issued_too_long_ago",
  "nonce_mismatch",
  "at_hash_mismatch",
  "subject_invalid",
] as const;
export type IdTokenRefusal = (typeof ID_TOKEN_REFUSALS)[number];

export interface IdTokenExpectations {
  /** Compared for exact equality, including any trailing slash (OIDC Core §3.1.3.7 step 2). */
  readonly issuer: string;
  /** The client this deployment registered; must be in `aud`, and `azp` when present. */
  readonly clientId: string;
  /** The value sealed into the authorization state. Required: a code-flow ID token carries it. */
  readonly nonce: string;
}

export interface VerifyIdTokenInput {
  readonly token: string;
  readonly jwks: Jwks;
  readonly expected: IdTokenExpectations;
  readonly now: Date;
  /** Tolerated clock difference in either direction. */
  readonly clockSkewSeconds: number;
  /**
   * How old `iat` may be. The token was just returned by the token endpoint, so an old one is a
   * replayed or cached token rather than a slow network, and OIDC Core §3.1.3.7 step 10 names this
   * check.
   */
  readonly maxIssuedAgeSeconds: number;
  /** The access token returned beside it, against which a present `at_hash` is checked. */
  readonly accessToken: string | null;
}

export type IdTokenVerification =
  | {
      readonly ok: true;
      readonly algorithm: AcceptedIdTokenAlgorithm;
      readonly claims: Readonly<Record<string, unknown>>;
      readonly subject: string;
    }
  | {
      readonly ok: false;
      readonly refusal: IdTokenRefusal;
      /** For the operator. Names claims and figures, never a token, a key or a claim's value. */
      readonly detail: string;
    };

const B64URL_RE = /^[A-Za-z0-9_-]*$/;

function decodeSegment(segment: string): Buffer | null {
  return B64URL_RE.test(segment) ? Buffer.from(segment, "base64url") : null;
}

function parseJsonObject(bytes: Buffer): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function refuse(refusal: IdTokenRefusal, detail: string): IdTokenVerification {
  return { ok: false, refusal, detail };
}

export type KeySelection =
  | { readonly ok: true; readonly key: Jwk }
  | { readonly ok: false; readonly refusal: "key_not_found" | "key_ambiguous" };

/**
 * The one key a token names, or why there is not exactly one.
 *
 * A key is a candidate only if its type fits the algorithm, its `use` (when present) is `sig` and its
 * `alg` (when present) is the token's. With a `kid` the candidate must also carry that `kid`; with
 * none, exactly one candidate must remain — two keys of the right type and no `kid` is ambiguous
 * rather than "try both", because trying both makes a key the issuer published for another purpose
 * verify this token.
 */
export function selectSigningKey(
  jwks: Jwks,
  algorithm: AcceptedIdTokenAlgorithm,
  kid: string | null,
): KeySelection {
  const shape = KEY_SHAPE[algorithm];
  const candidates = jwks.keys.filter(
    (k) =>
      k.kty === shape.kty &&
      (shape.crv === null || k.crv === shape.crv) &&
      (k.use === undefined || k.use === "sig") &&
      (k.alg === undefined || k.alg === algorithm) &&
      (kid === null || k.kid === kid),
  );
  if (candidates.length === 0) return { ok: false, refusal: "key_not_found" };
  if (candidates.length > 1) return { ok: false, refusal: "key_ambiguous" };
  return { ok: true, key: candidates[0] as Jwk };
}

function publicKeyOf(jwk: Jwk, algorithm: AcceptedIdTokenAlgorithm): KeyObject | null {
  const shape = KEY_SHAPE[algorithm];
  const material: Record<string, string> = { kty: shape.kty };
  const fields =
    algorithm === "RS256"
      ? (["n", "e"] as const)
      : algorithm === "ES256"
        ? (["x", "y"] as const)
        : (["x"] as const);
  for (const f of fields) {
    const v = jwk[f];
    if (typeof v !== "string" || v === "" || !B64URL_RE.test(v)) return null;
    material[f] = v;
  }
  if (shape.crv !== null) material["crv"] = shape.crv;
  let key: KeyObject;
  try {
    key = createPublicKey({ key: material, format: "jwk" });
  } catch {
    return null;
  }
  if (algorithm === "RS256") {
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    if (bits < MIN_RSA_MODULUS_BITS) return null;
  }
  return key;
}

function signatureVerifies(
  algorithm: AcceptedIdTokenAlgorithm,
  key: KeyObject,
  signingInput: Buffer,
  signature: Buffer,
): boolean {
  try {
    switch (algorithm) {
      case "RS256":
        return verify("sha256", signingInput, key, signature);
      case "ES256":
        // JWS carries an ECDSA signature as the raw 64-byte r||s (RFC 7518 §3.4), not DER; node
        // reads DER by default and would refuse every honest ES256 token without this.
        if (signature.length !== 64) return false;
        return verify("sha256", signingInput, { key, dsaEncoding: "ieee-p1363" }, signature);
      case "EdDSA":
        return verify(null, signingInput, key, signature);
    }
  } catch {
    return false;
  }
}

/** The left half of the access token's digest, base64url, as OIDC Core §3.1.3.6 defines `at_hash`. */
export function atHashOf(accessToken: string, algorithm: AcceptedIdTokenAlgorithm): string {
  const digest = createHash(AT_HASH_DIGEST[algorithm]).update(accessToken, "ascii").digest();
  return digest.subarray(0, digest.length / 2).toString("base64url");
}

const isNumericDate = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * The whole verification, in the order OIDC Core §3.1.3.7 lists it, signature first: nothing about a
 * claim is believed, or even reported, until the bytes are shown to be the issuer's.
 */
export function verifyIdToken(input: VerifyIdTokenInput): IdTokenVerification {
  const parts = input.token.split(".");
  if (parts.length !== 3) return refuse("malformed", "an ID token has three dot-separated parts");
  const [h, p, s] = parts as [string, string, string];
  const headerBytes = decodeSegment(h);
  const payloadBytes = decodeSegment(p);
  const signature = decodeSegment(s);
  if (
    headerBytes === null ||
    payloadBytes === null ||
    signature === null ||
    signature.length === 0
  ) {
    return refuse("malformed", "a segment is not base64url");
  }
  const header = parseJsonObject(headerBytes);
  const claims = parseJsonObject(payloadBytes);
  if (header === null || claims === null)
    return refuse("malformed", "the header or payload is not a JSON object");

  const alg = header["alg"];
  if (!isAcceptedAlgorithm(alg)) {
    return refuse(
      "algorithm_not_accepted",
      `alg ${JSON.stringify(typeof alg === "string" ? alg.slice(0, 16) : typeof alg)} is not one of RS256, ES256, EdDSA`,
    );
  }
  // An extension the token says must be understood, and this verifier understands none.
  if (header["crit"] !== undefined) return refuse("critical_header", "the header carries crit");
  const kidRaw = header["kid"];
  if (kidRaw !== undefined && typeof kidRaw !== "string")
    return refuse("malformed", "kid is not a string");
  const selection = selectSigningKey(input.jwks, alg, kidRaw ?? null);
  if (!selection.ok) {
    return refuse(
      selection.refusal,
      selection.refusal === "key_not_found"
        ? `no ${alg} signing key${kidRaw === undefined ? "" : " with that kid"} in the issuer's JWKS`
        : `more than one ${alg} signing key fits a token that names no kid`,
    );
  }
  const key = publicKeyOf(selection.key, alg);
  if (key === null) {
    return refuse(
      "key_unusable",
      alg === "RS256"
        ? `the issuer's key is malformed or shorter than ${MIN_RSA_MODULUS_BITS.toString()} bits`
        : "the issuer's key is malformed",
    );
  }
  if (!signatureVerifies(alg, key, Buffer.from(`${h}.${p}`, "ascii"), signature)) {
    return refuse(
      "signature_invalid",
      `the ${alg} signature does not verify under the issuer's key`,
    );
  }

  if (claims["iss"] !== input.expected.issuer)
    return refuse("issuer_mismatch", "iss is not the configured issuer");
  const aud = claims["aud"];
  const audiences = typeof aud === "string" ? [aud] : Array.isArray(aud) ? aud : [];
  if (!audiences.includes(input.expected.clientId)) {
    return refuse("audience_mismatch", "aud does not name this client");
  }
  // Step 4-5: a token for several audiences must say which party it was issued to, and that party
  // must be this client — otherwise a token minted for a co-audience could be replayed here.
  const azp = claims["azp"];
  if (
    (audiences.length > 1 && azp === undefined) ||
    (azp !== undefined && azp !== input.expected.clientId)
  ) {
    return refuse(
      "azp_mismatch",
      "azp is absent for a multi-audience token or names another client",
    );
  }

  const nowS = input.now.getTime() / 1000;
  const skew = input.clockSkewSeconds;
  const exp = claims["exp"];
  const iat = claims["iat"];
  if (!isNumericDate(exp) || !isNumericDate(iat))
    return refuse("malformed", "exp and iat must be NumericDates");
  if (exp + skew <= nowS) return refuse("expired", "exp has passed");
  if (iat - skew > nowS) return refuse("issued_in_future", "iat is in the future");
  if (nowS - iat > input.maxIssuedAgeSeconds + skew) {
    return refuse(
      "issued_too_long_ago",
      `iat is more than ${input.maxIssuedAgeSeconds.toString()}s old`,
    );
  }
  const nbf = claims["nbf"];
  if (nbf !== undefined && (!isNumericDate(nbf) || nbf - skew > nowS)) {
    return refuse("not_yet_valid", "nbf is in the future or not a NumericDate");
  }
  if (claims["nonce"] !== input.expected.nonce)
    return refuse("nonce_mismatch", "nonce is not the one this sign-in sent");

  const atHash = claims["at_hash"];
  if (atHash !== undefined && input.accessToken !== null) {
    if (typeof atHash !== "string" || atHash !== atHashOf(input.accessToken, alg)) {
      return refuse(
        "at_hash_mismatch",
        "at_hash does not match the access token returned beside it",
      );
    }
  }

  const sub = claims["sub"];
  // OIDC Core §2: at most 255 ASCII characters. The subject is the identity, so a malformed one is
  // refused rather than truncated into somebody else's.
  if (typeof sub !== "string" || sub.length === 0 || sub.length > 255) {
    return refuse("subject_invalid", "sub is absent, empty or longer than 255 characters");
  }
  return { ok: true, algorithm: alg, claims, subject: sub };
}

/**
 * The verified email address a token asserts, or `null`.
 *
 * `email_verified` must be the boolean `true`. A string `"true"` is refused: it is what an IdP that
 * stringifies every claim sends, and accepting it would make "this IdP checked the address" depend
 * on a serialisation convention nobody declared. An IdP that omits the claim is refused too, which
 * is the safe reading of a missing assertion and is the one most likely to bite (ADR-0490's open
 * questions).
 */
export function verifiedEmailOf(claims: Readonly<Record<string, unknown>>): string | null {
  const email = claims["email"];
  if (claims["email_verified"] !== true) return null;
  if (typeof email !== "string" || email.length < 3 || email.length > 320) return null;
  const at = email.lastIndexOf("@");
  if (at <= 0 || at === email.length - 1) return null;
  return email;
}

/** The domain an address belongs to, lower-cased, for comparison against a tenant's allow-list. */
export function emailDomainOf(email: string): string {
  return email.slice(email.lastIndexOf("@") + 1).toLowerCase();
}
