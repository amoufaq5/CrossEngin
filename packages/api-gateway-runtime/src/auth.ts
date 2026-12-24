import {
  API_KEY_HEADER,
  REQUEST_SIGNATURE_HEADER_LOWER,
  bareAuthScheme,
  isPrincipalRefused,
  type AuthOutcome,
  type AuthScheme,
  type IncomingRequest,
  type ParsedAuthCredential,
  type ResolvedPrincipal,
} from "@crossengin/api-gateway";
import { constantTimeEqualHex, sha256, verifyEd25519 } from "@crossengin/crypto";

import type { PrincipalResolver, VerifiedBearerToken } from "./stores.js";

export interface ParsedJwt {
  readonly headerB64: string;
  readonly payloadB64: string;
  readonly signatureB64: string;
  readonly header: { readonly alg: string; readonly kid?: string; readonly typ?: string };
  readonly payload: {
    readonly iss?: string;
    readonly aud?: string | readonly string[];
    readonly sub?: string;
    readonly exp?: number;
    readonly iat?: number;
    readonly nbf?: number;
    readonly scope?: string;
    readonly scp?: readonly string[];
    readonly tenant_id?: string;
    readonly [k: string]: unknown;
  };
}

function base64UrlDecode(value: string): Uint8Array {
  const padded = value
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(value.length + ((4 - (value.length % 4)) % 4), "=");
  return new Uint8Array(Buffer.from(padded, "base64"));
}

function safeJsonParse(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseJwt(token: string): ParsedJwt | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts as [string, string, string];
  const headerObj = safeJsonParse(base64UrlDecode(headerB64));
  if (headerObj === null) return null;
  if (typeof headerObj["alg"] !== "string") return null;
  const payloadObj = safeJsonParse(base64UrlDecode(payloadB64));
  if (payloadObj === null) return null;
  return {
    headerB64,
    payloadB64,
    signatureB64,
    header: {
      alg: headerObj["alg"],
      kid: typeof headerObj["kid"] === "string" ? headerObj["kid"] : undefined,
      typ: typeof headerObj["typ"] === "string" ? headerObj["typ"] : undefined,
    },
    payload: payloadObj as ParsedJwt["payload"],
  };
}

export interface JwksProvider {
  getPublicKeyForKid(kid: string): Promise<string | null>;
}

/**
 * How far either side of now a JWT's `exp` and `nbf` may be, in seconds, when a gateway is not told
 * otherwise.
 *
 * Exported so the one other verifier of the same token — the per-tenant router's pre-routing check
 * in `apps/operate-server` — reads this figure rather than restating it (ADR-0473). The two must
 * agree, and the direction a disagreement fails in is not safe: a router stricter than the gateway
 * refuses to route a token the deployment's gateway then accepts, so that request is served the
 * boot manifest rather than the tenant's own.
 */
export const DEFAULT_JWT_CLOCK_SKEW_SECONDS = 30;

const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The one spelling of a tenant id every reader keys on: a UUID-shaped id lowercased, anything else
 * unchanged.
 *
 * Postgres compares a `uuid` case-insensitively, and every string-keyed structure in this process —
 * the per-tenant gateway cache, the per-tenant store registry, the status and attribute directories
 * — does not. So two readers that each kept the spelling they were handed disagreed for an
 * uppercase id: the router lowercased the token's claim, while a resolver that passed the claim
 * through verbatim left the gateway's `ctx.tenantId` uppercase and the store lookup missed
 * (ADR-0434's open question, ADR-0473). One function, called by both, is what makes them agree.
 *
 * A non-UUID id is returned **unchanged** rather than refused or lowercased: nothing here can say
 * whether `ACME` and `acme` are one tenant, and the store that receives it is the place that refuses
 * a tenant id that is not one. Lowercasing it would invent an equivalence nobody declared.
 */
export function canonicalTenantId(tenantId: string): string;
export function canonicalTenantId(tenantId: string | null): string | null;
export function canonicalTenantId(tenantId: string | null): string | null {
  if (tenantId === null) return null;
  return CANONICAL_UUID_RE.test(tenantId) ? tenantId.toLowerCase() : tenantId;
}

/**
 * Thrown by a principal or attribute directory that **could not establish** an answer — a read that
 * failed with no cached value it may still serve.
 *
 * The gateway maps it to a **503 with `Retry-After`** (`principalDirectoryUnavailable`), where any
 * other stage throw is a 500. ADR-0334's split one directory over: a state that *forbids* the
 * request is a refusal, a state that could not be *established* is a 503, because a 401 would be a
 * claim about the credential and none is in hand — and a 500 says this request broke, which a
 * database that will be back in seconds did not.
 *
 * `cause` carries the underlying error for the operator's log; nothing of it reaches a response.
 */
export class PrincipalDirectoryUnavailable extends Error {
  constructor(
    readonly directory: string,
    cause: unknown,
  ) {
    super(
      `${directory} could not be read and no cached answer may be served: ` +
        (cause instanceof Error ? cause.message : String(cause)),
      { cause },
    );
    this.name = "PrincipalDirectoryUnavailable";
  }
}

/**
 * By `Error.name` as well as by `instanceof`, because the class crosses a package boundary through
 * `dist/` and two resolutions of one module defeat `instanceof` — `tenant-gateway-cache.ts`'
 * `refusalKindOf` reason. A missed match costs a 500 instead of a 503, which is the direction that
 * was the defect, not a new one.
 */
export function isPrincipalDirectoryUnavailable(
  err: unknown,
): err is PrincipalDirectoryUnavailable {
  return (
    err instanceof PrincipalDirectoryUnavailable ||
    (err instanceof Error && err.name === "PrincipalDirectoryUnavailable")
  );
}

export interface InMemoryJwksOptions {
  readonly keys: ReadonlyArray<{ readonly kid: string; readonly publicKeyBase64: string }>;
}

export class InMemoryJwksProvider implements JwksProvider {
  private readonly keys: Map<string, string>;
  constructor(opts: InMemoryJwksOptions) {
    this.keys = new Map();
    for (const k of opts.keys) {
      this.keys.set(k.kid, k.publicKeyBase64);
    }
  }
  async getPublicKeyForKid(kid: string): Promise<string | null> {
    return this.keys.get(kid) ?? null;
  }
}

/**
 * The JWT claims whose **absence** this gateway can be made to refuse, and what each absence costs.
 *
 * Not `nbf`: its absence means *valid from issuance*, which is coherent and is what most minters
 * emit, so there is nothing to refuse. The others are each a guarantee silently dropped, and the
 * costs differ enough that an operator relaxing one must not be taken to have relaxed the others —
 * which is why the relaxation is declared per claim rather than as a boolean.
 *
 * A map rather than a list because the reason is the deliverable: this exists to be rendered into a
 * boot line and a refusal, and a claim added here must say what its absence costs before it can be
 * required.
 */
export const REQUIRED_JWT_CLAIM_COSTS: Readonly<
  Record<"exp" | "iss" | "aud" | "sub" | "tenant_id", string>
> = Object.freeze({
  exp: "the token never expires, so --session-token-ttl and membership revocation bound nothing for it",
  iss: "nothing establishes which issuer minted it beyond the JWKS holding its key",
  aud: "nothing establishes which relying party it was minted for, so a token issued for another application sharing this key set is accepted here",
  // The principal id is derived from `sub`, so with none every such token resolves to the one id
  // derived from the empty string: distinct callers share an identity, an audit trail and any
  // per-person state keyed on it.
  sub: "every token without one resolves to one shared principal id, so distinct callers share an identity and an audit trail",
  // With no tenant claim the tenant is taken from the request's own `x-tenant-id` header, which the
  // caller chooses. A person's membership check bounds that for this deployment's sessions; nothing
  // bounds it for a foreign token whose subject holds no membership row.
  tenant_id:
    "the tenant is taken from the request's x-tenant-id header, so the caller chooses which tenant the token acts in",
});

export type RequiredJwtClaim = keyof typeof REQUIRED_JWT_CLAIM_COSTS;

export const REQUIRED_JWT_CLAIMS: readonly RequiredJwtClaim[] = Object.freeze(
  Object.keys(REQUIRED_JWT_CLAIM_COSTS) as RequiredJwtClaim[],
);

/** RFC 7519 §2's NumericDate as the two time guards below can compare it: a finite JSON number. */
function isNumericDate(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Whether a claim is present **in a form the guard that reads it can use** — which is what
 * "present" has to mean here, and `!== undefined` is not it.
 *
 * Each predicate is exactly the type test its own guard below performs, and that correspondence is
 * the whole point: `exp: "soon"` is not `undefined`, so a presence check would admit it, and then
 * `typeof exp === "number"` is false so the expiry comparison is skipped — a token with an
 * unenforceable expiry, verified as `authenticated`. The same holds for a numeric `iss` and for an
 * `aud` that is an object. So requiring a claim and requiring it to be *usable* cannot be two
 * checks, or the first would hand the second a value it silently ignores: the defect this increment
 * closes, one step further in.
 *
 * A map so a fourth required claim must state its own usable form rather than inherit
 * `!== undefined`, which is the permissive answer.
 */
const CLAIM_IS_USABLE: Readonly<Record<RequiredJwtClaim, (v: unknown) => boolean>> = Object.freeze({
  // Finite as well as a number (ADR-0473): `JSON.parse("1e400")` is `Infinity`, and
  // `Infinity + skew < now` is false for ever, so an `exp` of `1e400` was a usable expiry that never
  // arrives — the "never expires" cost this map exists to refuse, spelled as a number.
  exp: (v) => isNumericDate(v),
  iss: (v) => typeof v === "string",
  // Both RFC 7519 §4.1.3 forms, matching the `audOk` computation below.
  aud: (v) => typeof v === "string" || Array.isArray(v),
  // Non-empty, because `""` is exactly the shared identity the requirement exists to refuse.
  sub: (v) => typeof v === "string" && v.length > 0,
  tenant_id: (v) => typeof v === "string" && v.length > 0,
});

export interface JwtVerificationOptions {
  readonly expectedIssuer: string;
  readonly expectedAudience: string;
  readonly clockSkewSeconds: number;
  readonly nowSeconds: number;
  /**
   * Which claims must be **present**, beyond being correct when present.
   *
   * Required and not optional, so no call site can forget it: before this existed every guard was
   * `present && wrong`, so a token carrying none of the three verified as `authenticated` — and an
   * optional field defaulting to *require nothing* would be that defect restated as a default
   * (ADR-0364's rule, ADR-0341's `abacAttributes` shape). A caller that means *require nothing*
   * passes an empty set and has said so.
   */
  readonly requiredClaims: ReadonlySet<RequiredJwtClaim>;
}

export interface JwtVerificationResult {
  readonly outcome: AuthOutcome;
  readonly reason?: string;
  readonly jwt?: ParsedJwt;
}

export async function verifyBearerJwt(input: {
  readonly token: string;
  readonly jwks: JwksProvider;
  readonly opts: JwtVerificationOptions;
}): Promise<JwtVerificationResult> {
  const jwt = parseJwt(input.token);
  if (jwt === null) {
    return { outcome: "credential_malformed", reason: "jwt is not a 3-part dot-separated string" };
  }
  if (jwt.header.alg !== "EdDSA") {
    return {
      outcome: "credential_malformed",
      reason: `unsupported alg ${jwt.header.alg}; only EdDSA is accepted`,
    };
  }
  if (jwt.header.kid === undefined) {
    return { outcome: "credential_malformed", reason: "jwt header missing 'kid'" };
  }
  const publicKey = await input.jwks.getPublicKeyForKid(jwt.header.kid);
  if (publicKey === null) {
    return { outcome: "credential_not_found", reason: `no public key for kid ${jwt.header.kid}` };
  }
  const signedPayload = new TextEncoder().encode(`${jwt.headerB64}.${jwt.payloadB64}`);
  const signatureBase64 = Buffer.from(base64UrlDecode(jwt.signatureB64)).toString("base64");
  if (!verifyEd25519(publicKey, signatureBase64, signedPayload)) {
    return { outcome: "invalid_signature", reason: "ed25519 signature did not verify" };
  }
  // Absence is checked **before** the three present-and-wrong guards below, and the ordering is the
  // decision rather than a style: a token missing a required claim cannot be compared, so running
  // the comparison first would answer `authenticated` for it — which is precisely the defect. Each
  // guard below therefore means *present and wrong*, and this one means *not present at all*, and
  // the two are different facts with different remedies (ADR-0384).
  //
  // Checked after the signature, not before, because an unsigned token establishes nothing at all
  // and reporting a missing claim for it would describe the shape of a credential this gateway has
  // not yet decided to believe — `rbacCheck`'s reason for evaluating an obligation only after the
  // role check (ADR-0340).
  for (const claim of REQUIRED_JWT_CLAIMS) {
    if (CLAIM_IS_USABLE[claim](jwt.payload[claim])) continue;
    if (input.opts.requiredClaims.has(claim)) {
      // The claim's own value is deliberately not in the reason: it reaches a log line and a
      // `StageResult.reason`, and a claim from an unverified-by-policy token is caller-controlled
      // (ADR-0367's rule, ADR-0373's `unreadableDetail`). "absent or not usable" rather than
      // "absent", because one branch covers both and claiming the narrower fact would be wrong for
      // a token carrying `exp: "soon"`.
      return { outcome: "required_claim_absent", reason: `${claim} is absent or not usable` };
    }
    // A claim the deployment relaxed (`--jwt-optional-claim`) may be **absent**; it may not be
    // present and unusable (ADR-0473's review). The relaxation declares that a token omitting the
    // claim is acceptable, and says nothing about one carrying `exp: "soon"` — which every guard
    // below skips, so under `--jwt-optional-claim exp` such a token never expired, and under
    // `--jwt-optional-claim tenant_id` a `tenant_id: ""` set the request's tenant to the empty
    // string. The `nbf` hole below, on the four claims a relaxation reaches.
    if (claim in jwt.payload) {
      return { outcome: "credential_malformed", reason: `${claim} is present and not usable` };
    }
  }
  // `nbf` is never *required* — its absence means valid from issuance (see `REQUIRED_JWT_CLAIM_COSTS`)
  // — but a **present** `nbf` that is not a NumericDate is refused (ADR-0473). The guard below was
  // `typeof nbf === "number" && …`, so `nbf: "2099-01-01"` skipped the comparison and verified as
  // valid now: a token whose minter said *not before 2099* accepted today, which is ADR-0386's
  // present-and-unusable hole on the one time claim that ADR did not reach. `credential_malformed`
  // and not `not_yet_valid_token`, because nothing establishes a time to be before — the claim is
  // not a date — and not `required_claim_absent`, because nothing required it. `in` rather than
  // `!== undefined` so an explicit `nbf: null` counts as present, which it is on the wire.
  if ("nbf" in jwt.payload && !isNumericDate(jwt.payload.nbf)) {
    return { outcome: "credential_malformed", reason: "nbf is present and is not a NumericDate" };
  }
  if (
    isNumericDate(jwt.payload.exp) &&
    jwt.payload.exp + input.opts.clockSkewSeconds < input.opts.nowSeconds
  ) {
    return { outcome: "expired_token", reason: "exp is in the past" };
  }
  if (
    isNumericDate(jwt.payload.nbf) &&
    jwt.payload.nbf - input.opts.clockSkewSeconds > input.opts.nowSeconds
  ) {
    return { outcome: "not_yet_valid_token", reason: "nbf is in the future" };
  }
  if (typeof jwt.payload.iss === "string" && jwt.payload.iss !== input.opts.expectedIssuer) {
    return {
      outcome: "issuer_mismatch",
      reason: `iss ${jwt.payload.iss} does not match expected ${input.opts.expectedIssuer}`,
    };
  }
  const aud = jwt.payload.aud;
  const audOk =
    typeof aud === "string"
      ? aud === input.opts.expectedAudience
      : Array.isArray(aud) && aud.includes(input.opts.expectedAudience);
  if (aud !== undefined && !audOk) {
    return { outcome: "audience_mismatch", reason: "aud does not include expected audience" };
  }
  return { outcome: "authenticated", jwt };
}

/**
 * The query parameter `api_key_query` is recognised from.
 *
 * One spelling and not a set, and the asymmetry with the two `indistinguishable` schemes is
 * deliberate: reserving `?api_key=` commits only to never *accepting* it, which is already
 * `AUTH_SCHEME_SUPPORT`'s declared decision, so a client using some other spelling is no worse off
 * than before this existed. Reserving an `Authorization` auth-scheme token for HMAC would be the
 * opposite — a partial commitment whose unreserved half is served anonymously.
 */
export const API_KEY_QUERY_PARAM = "api_key";

/**
 * What `parseAuthHeader` found, as a discriminated union — so a reader cannot take the *scheme* and
 * leave the fact that a credential was presented.
 *
 * It was `{scheme: AuthScheme | null, token: string | null, raw: string | null}`, whose last two
 * arms differed only in `raw`: a presented-but-unrecognised header set it and an absent one did not.
 * `raw` had **zero readers** in this package (measured on the committed tree: no `.raw` outside the
 * tests, and `ctx.parsedAuth` was read at exactly one site), so both arms recorded
 * `parse_auth_credential` reason `no_credential` and `authenticate` outcome `pass` reason
 * `no_credential_skipped` — a request that presented an `Authorization` header was recorded as
 * having presented none, and an operator debugging it went to check a client that was working.
 *
 * `token` is non-nullable on the one arm that has it, which is the other half: the authenticate
 * stage used to test `parsed.token === null` alongside `parsed.scheme === null` and fold both into
 * the anonymous path.
 */
export type ParseAuthHeaderResult =
  | {
      /** A credential in a scheme this gateway can name — served or refused, which the support map decides. */
      readonly kind: "credential";
      readonly scheme: AuthScheme;
      readonly token: string;
    }
  | {
      /**
       * An `Authorization` header in no scheme this gateway serves. The **residual** verdict, and
       * the one that covers an attempt in either `indistinguishable` scheme: it is deliberately
       * wider than any per-scheme arm, because what makes it safe is that nothing credential-shaped
       * in this position falls through it.
       */
      readonly kind: "unrecognized";
      /**
       * The RFC 9110 `auth-scheme` token the caller used, or `null` when the header carried none.
       *
       * It replaces the `raw` header this arm used to carry, and the replacement is this
       * increment's own class caught on its own fix: `raw` was the field whose **zero readers**
       * made a presented credential read as absent, and an arm that carried it again and still
       * reported only `kind` would have reproduced that one field over. The scheme token is the
       * half an operator needs — *a client is sending `CE-HMAC-SHA256`* is the diagnosis that was
       * missing — and it is the half that is **not** the credential: everything after the first
       * `SP` is.
       *
       * `null` is therefore load-bearing rather than a convenience. A header with no space has no
       * auth-scheme, so its whole value may be the credential, and `authSchemeToken` refuses it
       * rather than reporting a prefix of a secret.
       */
      readonly schemeToken: string | null;
    }
  | { readonly kind: "absent" };

/** RFC 9110 `token = 1*tchar`, which is the whole grammar of an `auth-scheme`. */
const TCHAR_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Long enough for every registered scheme and every plausible vendor one (`Negotiate` is 9,
 * `CE-HMAC-SHA256` is 14); the grammar bounds a `token` nowhere and a log line is bounded
 * everywhere, so something has to.
 */
const MAX_AUTH_SCHEME_TOKEN = 40;

/**
 * The `auth-scheme` token of an `Authorization` header value, or `null` when there is none to read.
 *
 * Three refusals and each closes a way a credential could reach a log line. **No space** means no
 * auth-scheme (RFC 9110 §11.6.2: `credentials = auth-scheme [ 1*SP … ]`), so the value is
 * potentially a bare token and nothing is reported. A first word outside `tchar` is not a `token`
 * and so is not an auth-scheme, which keeps a crafted value from smuggling control bytes or
 * newlines into a log line. And an over-long first word is refused rather than **truncated**,
 * because a truncated prefix of a secret is still a prefix of a secret.
 */
export function authSchemeToken(headerValue: string): string | null {
  const space = headerValue.indexOf(" ");
  if (space <= 0) return null;
  const candidate = headerValue.slice(0, space);
  if (candidate.length > MAX_AUTH_SCHEME_TOKEN) return null;
  return TCHAR_TOKEN_RE.test(candidate) ? candidate : null;
}

/**
 * Whether a header **presented** anything -- `undefined`, absent and whitespace-only are one fact
 * (ADR-0398).
 *
 * This is ADR-0365's rule, which `parseAuthHeader` already states in its own words eight lines below
 * the `api_key_query` arm -- *"an empty value is nothing supplied rather than something
 * malformed"* -- and applied to two of its four message positions. `api_key_query` and
 * `hmac_signature` followed it; `authorization` and `x-api-key` tested `!== undefined`, so an empty
 * value was read as a credential that **was** presented. Measured through the built parser:
 *
 *   `Authorization: ""`  -> `{kind:"unrecognized", schemeToken:null}`  -- recorded
 *                           `credential_unrecognized`, a claim that a credential arrived in a scheme
 *                           this build does not know, for a header that carried nothing.
 *   `x-api-key: ""`      -> `{kind:"credential", scheme:"api_key_header", token:""}` -- worse, since
 *                           that is a **served** scheme, so the deployment's opaque-token matcher is
 *                           invoked with `sha256("")`: the single value ADR-0394 refuses by name one
 *                           scheme over, as the one well-formed fingerprint that can denote nothing.
 *
 * And both **masked a later position**: each returns before the `mtls` arm, so on a cert-forwarding
 * edge a client sending either empty header was refused instead of being authenticated by its
 * certificate -- measured with a valid `clientCertSha256` alongside, which changed neither answer.
 * That is the inverse of the ordering ADR-0384 established, where a verdict meaning *nothing
 * recognised this* must not outrank something that did: here something that recognised **nothing**
 * outranked something that did.
 *
 * A type predicate so the arms keep reading the **raw** value: ADR-0395's `trimStart` reasoning is
 * about a trailing space surviving into `authSchemeToken`, and trimming at the read point would
 * quietly make that fix redundant rather than leaving it to do its job.
 *
 * **Commas are stripped as well as whitespace, and that is a second hole rather than tidiness.** A
 * `.trim()`-only rule is defeated by sending the header **twice**: Node joins duplicate values with
 * `", "`, so two empty ones arrive as `", "` -- non-empty, hence "present", and the deployment's
 * opaque-token matcher is then invoked with `sha256(",")`, which is one character away from the
 * exact harm the paragraph above says this prevents. Measured over a raw socket against the live
 * server: a single empty `x-api-key` answered `tenant_required` (absent, correct) and two empty ones
 * answered `api key not recognized` (a credential). `authorization` escapes on the Node transport
 * only because `IncomingMessage` keeps the **first** value for that one name, and not on the
 * Fetch/Workers transport, where `Headers.get()` joins it too -- so there all three positions fell.
 * Found by an adversarial pass over ADR-0398; not a regression, since `!== undefined` admitted the
 * joined value too, but the first fix generalised an incomplete rule to two more positions instead
 * of closing the class.
 *
 * A **repeat carrying real values** still presents -- `"a, a"` keeps its letters -- and that is
 * deliberate: it names something, the lookup misses, and the refusal is honest. What this closes is
 * a value with no content at all, however many times it was sent.
 */
export function headerPresents(value: string | undefined): value is string {
  return value !== undefined && value.replaceAll(",", "").trim().length > 0;
}

export function parseAuthHeader(request: IncomingRequest): ParseAuthHeaderResult {
  const header = request.headers["authorization"];
  if (headerPresents(header)) {
    const trimmed = header.trim();
    const lower = trimmed.toLowerCase();
    if (lower.startsWith("bearer ")) {
      return { kind: "credential", scheme: "bearer_jwt", token: trimmed.slice(7).trim() };
    }
    if (lower.startsWith("basic ")) {
      return { kind: "credential", scheme: "basic", token: trimmed.slice(6).trim() };
    }
    // A **bare** auth-scheme token, with no credential after it, for a scheme this build refuses
    // (ADR-0398). `Authorization: Basic` reached the residual before this and recorded
    // `credential_in_unrecognized_scheme` with `schemeToken: null` -- *no scheme was named at all*
    // -- for a header that plainly names one, because `authSchemeToken` finds no `SP` and its rule
    // is that a value without one is potentially a bare credential. That rule is right for
    // `ce_live_abc` and wrong for `Basic`, and the two are separable only against the tokens this
    // build knows.
    //
    // This is the spelling ADR-0395's `trimStart` fix could **not** reach, and the reachable one:
    // `"Basic "` is stripped to `"Basic"` by Node's parser and by `Headers` (RFC 9110 §5.5), so
    // that fix was latent at a seam only an embedder reaches, while a bare `Basic` arrives verbatim
    // over both transports.
    //
    // **Two corrections to what that ADR and an earlier draft of this comment claimed about it.**
    // ADR-0395 row 7 graded the gap *Real* and spoke of "an alarm keyed on
    // `scheme_unsupported_basic`"; **there is no such alarm**. Nothing in the workspace keys on an
    // auth outcome or an authenticate-stage reason -- `GATEWAY_DRIFT_CODES`' twelve members concern
    // none of them, and the only non-test readers of either string are comments -- and the reason
    // is not even *persisted* on a shipped deployment, since a row needs
    // `--gateway-execution-capture`, which appears **0** times in all three compose files. So what
    // this closes is the **record**, which is worth closing on its own terms: a header that plainly
    // names a scheme is no longer recorded as naming none. Whether anything ever reads it is a
    // separate question whose answer today is *nothing*.
    //
    // And it closes **one of three** spellings rather than the class. Measured through the built
    // parser, `Basic\tx` and `Basic\u000bx` still reach the residual, because `authSchemeToken`
    // requires a literal U+0020 -- so a tab or a vertical tab after the scheme name is a
    // non-empty, scheme-naming value still recorded as naming no scheme. Narrower than a bare
    // `Basic` (a client has to go out of its way) and the same defect.
    //
    // The sharper argument for the arm is one neither the ADR nor that draft made, and it is a
    // **disclosure** rather than a usefulness point: the residual body enumerates this
    // deployment's served-scheme census ("it serves bearer_jwt, api_key_header" -- four schemes
    // with every gate on), while the `basic` arm is deployment-independent and names two remedies.
    // So recognising the scheme *reduces* what an anonymous caller learns about the deployment.
    //
    // Restricted to `refused` schemes, which is not a special case but the control flow one layer
    // up: `runtime.ts` answers `treatment !== "served"` before reading the token, so the empty
    // token below is provably never consumed. For a **served** scheme it would be -- so recognising
    // a bare `Bearer` would hand the JWT verifier `""` and record a claim about a credential nobody
    // sent, which is why the residual stays the answer there. That asymmetry is the reason
    // ADR-0395 declined to do this symmetrically, satisfied rather than overridden.
    const bare = bareAuthScheme(trimmed);
    if (bare !== null) {
      return { kind: "credential", scheme: bare, token: "" };
    }
  }
  const apiKeyHeader = request.headers[API_KEY_HEADER];
  if (headerPresents(apiKeyHeader)) {
    return { kind: "credential", scheme: "api_key_header", token: apiKeyHeader.trim() };
  }
  // An **empty** value stays `absent`, and that is not an oversight: ADR-0365 settled it for every
  // query parameter here, because a form serialises an unset field as `?k=`, so an empty value is
  // nothing supplied rather than something malformed. A review asked for presence-recognition
  // across all shapes; half of that is refused by this rule, and the two tests pinning it say so in
  // their own titles.
  //
  // A **repeated** parameter is the other half and the rule does not reach it: an array means the
  // caller did supply a credential, in a shape this gateway will not serve, and letting it fall
  // through to `absent` → anonymous 201 is the "partial wire commitment whose unreserved half is
  // silently anonymous again" that `auth-resolution.ts` refuses `hmac_signature` for — the same
  // rule, applied inconsistently one scheme over. So it is recognised, and the value is
  // deliberately **not** carried: nothing may use a refused scheme's credential, and a credential
  // in a URL is the exposure the refusal is about, so putting it on the parse result would hand it
  // to whatever records one.
  const apiKeyQuery = request.query[API_KEY_QUERY_PARAM];
  if (typeof apiKeyQuery === "string" && apiKeyQuery.length > 0) {
    return { kind: "credential", scheme: "api_key_query", token: apiKeyQuery };
  }
  if (Array.isArray(apiKeyQuery) && apiKeyQuery.some((v) => v.length > 0)) {
    return { kind: "credential", scheme: "api_key_query", token: "" };
  }
  // `hmac_signature` sits **last among the message positions** — after every existing recognition
  // and before the residual — and the placement is chosen so that **no request that resolves today
  // resolves differently**. Its header is new, so it has no behaviour to preserve of its own, while
  // every position above it does: putting it first would change which credential a request carrying
  // both an api key and a signature authenticates as, for the benefit of nobody who has written a
  // client yet. First match wins here, as it already did for `Authorization` + `x-api-key`.
  //
  // It therefore sits after `api_key_query`'s *refusal* too, which is right rather than incidental:
  // that refusal is about a credential having been copied into access logs and a Referer, and that
  // exposure happened regardless of what else the request presented — so a signed request that also
  // puts a key in the URL is still refused for the key in the URL.
  //
  // The **value is carried** where `api_key_query`'s is deliberately not, and the asymmetry is the
  // scheme's whole point: this is not a bearer secret but a MAC over this one request, so the stage
  // must re-read it to verify, and a log line holding it discloses no key. The parse is left to the
  // stage rather than done here, because the result type carries one opaque `token` and a signature
  // is three fields — splitting it here would mean either a second shape on this union or a parse
  // whose failure this function has no way to report.
  // Already followed the rule inline; reading it off the shared predicate instead so the four
  // positions cannot drift back apart (ADR-0398).
  const signature = request.headers[REQUEST_SIGNATURE_HEADER_LOWER];
  if (headerPresents(signature)) {
    return { kind: "credential", scheme: "hmac_signature", token: signature.trim() };
  }
  // The residual comes **before** `mtls`, and that ordering is the whole of what "the message named
  // nothing" means. `x-api-key` was already ahead of it before this change — a request with an
  // unrecognised `Authorization` *and* an `x-api-key` resolved the api key — and the generalisation
  // is that a verdict meaning "nothing recognised this" must not outrank something that did.
  //
  // But an unrecognised `Authorization` header *is* the message naming something, so it must
  // outrank a property of the connection. With `mtls` first, `Authorization: Negotiate x` on a
  // cert-forwarding edge answered `mtls`: the caller asked to authenticate one way and was
  // authenticated another, silently — which is the shape this whole increment exists to refuse, and
  // which the comment below used to claim could not happen while the code above it did it.
  if (headerPresents(header)) {
    // `trimStart` and **not** `trim`, because `authSchemeToken`'s own rule is *no space means no
    // auth-scheme, so the value is potentially a bare token and nothing is reported* — and trimming
    // the **end** destroys the very space that rule reads. `Authorization: Basic ` and
    // `Authorization: Bearer ` reported `schemeToken: null` under `trim`, i.e. the record claimed
    // **no scheme was named at all** for a value that plainly named one, while `Negotiate x` and
    // `Digest x` reported theirs correctly. So the arm already had the capability and a trailing
    // space was what hid it.
    //
    // **This is latent, and the first draft of this comment claimed it was live.** Measured at the
    // right layer afterwards: a trailing space in a header value **cannot arrive over either
    // transport**. Written to a raw socket, bypassing any client's normalisation, Node's HTTP parser
    // hands up `"Basic"` for `Authorization: Basic ` (RFC 9110 §5.5 — a field value excludes leading
    // and trailing whitespace, and llhttp implements it), and `new Headers({authorization: "Basic "})
    // .get("authorization")` is `"Basic"` on the Fetch path for the same reason. What *does* keep it
    // is a direct `buildIncomingRequest` caller, whose `headers` is a plain record — the same seam
    // ADR-0394 made `EdgeTrust` required at, and which has one non-test caller today. So this is a
    // fail-closed correctness fix at a seam no client reaches and an embedder does, not the alarm
    // gap the draft described. That gap **belongs to a different change and is not an alarm gap at
    // all**: a bare `Authorization: Basic` really does record
    // `credential_in_unrecognized_scheme` where a credentialed one records
    // `scheme_unsupported_basic`, and this change moves it in **neither** direction (that reason
    // comes from the `basic` recognition arm two screens up, `"Basic"` does not start with
    // `"basic "`, and the value reaches this arm identically before and after). But ADR-0398
    // measured the consumer side and **nothing keys on either string** — see the bare-token arm
    // below, which closes it as a *record* defect rather than as a missed alarm.
    //
    // `trimStart` is correct where both alternatives are not: `trim` loses `"Basic "` and
    // `"Bearer "`, and leaving the value untrimmed loses `"  Negotiate x"` and `"\tNegotiate YIIZ"`,
    // because a leading space puts the first space at index 0 and `authSchemeToken` refuses that.
    // The bare-token protection the rule exists for is untouched — `"ce_live_abc"` and
    // `" ce_live_abc"` report `null` under all three.
    //
    // The leading-space pair is deliberately **not** `"  Basic x"`, which an earlier draft of this
    // comment named: that shape answers `"Basic"` under the transform and **cannot reach this arm
    // at all**, because `trim()` on it starts with `"basic "` and the recognition above claims it
    // as a basic credential. So a shape table measured against `authSchemeToken` in isolation is
    // not a table about this call site, and the two differ exactly where a leading space meets a
    // scheme this gateway *does* recognise. The reachable table is in `auth.test.ts`.
    //
    // Deliberately **not** extended to recognising `Authorization: Basic ` as a *basic credential*
    // with an empty token, which would make the outcome `scheme_not_supported` and is arguably more
    // honest still: that changes the answer for the served `Bearer ` spelling in the same stroke,
    // and a served scheme's outcome is not this change's subject.
    return { kind: "unrecognized", schemeToken: authSchemeToken(header.trimStart()) };
  }
  // `mtls` is **last**, and the order is load-bearing rather than arbitrary: an edge performing
  // mutual TLS sets `clientCertSha256` on *every* request it forwards, so checking it first would
  // make such a deployment refuse every request as `mtls` — including ones carrying a perfectly
  // good JWT. It is the one recognising position that is a property of the connection rather than
  // of the message, so it answers only when the message named nothing at all: no `Authorization`
  // header, no `x-api-key`, no `?api_key=`. Unreachable today — `clientCertSha256` has no producer
  // and the shipped Caddyfile has no `tls` directive — so this is the specification being made
  // consistent rather than a live refusal changing.
  if (request.clientCertSha256 !== null) {
    return { kind: "credential", scheme: "mtls", token: request.clientCertSha256 };
  }
  return { kind: "absent" };
}

export interface ResolvePrincipalInput {
  readonly request: IncomingRequest;
  readonly scheme: AuthScheme;
  readonly principalRef: string;
  readonly scopes: readonly string[];
  readonly resolver: PrincipalResolver;
  readonly nowIso: string;
  /**
   * The tenant asserted by the *credential* (a JWT `tenant_id` claim or an
   * api-key binding). When present it is authoritative; the `x-tenant-id`
   * request header (`tenantHint`) is only a hint and must not contradict it.
   */
  readonly authenticatedTenantId?: string | null;
  /** The verified token, for a `bearer_jwt` credential; passed to the resolver unchanged. */
  readonly bearer?: VerifiedBearerToken;
}

export async function resolvePrincipalForCredential(
  input: ResolvePrincipalInput,
): Promise<{ readonly principal: ResolvedPrincipal | null; readonly outcome: AuthOutcome }> {
  // Both sides canonical before they are compared, or an uppercase claim beside the same id in
  // lowercase in `x-tenant-id` is refused `tenant_mismatch` — a 401 for one tenant named twice.
  const headerTenant = canonicalTenantId(input.request.tenantHint ?? null);
  const authTenant = canonicalTenantId(input.authenticatedTenantId ?? null);
  // A spoofable header must not claim a different tenant than the credential.
  if (authTenant !== null && headerTenant !== null && authTenant !== headerTenant) {
    return { principal: null, outcome: "tenant_mismatch" };
  }
  const resolved = await input.resolver.resolve({
    tenantId: authTenant ?? headerTenant,
    principalRef: input.principalRef,
    scopes: input.scopes,
    authScheme: input.scheme,
    ...(input.bearer !== undefined ? { bearer: input.bearer } : {}),
  });
  if (resolved === null) {
    return { principal: null, outcome: "principal_not_found" };
  }
  // The refusal names its own outcome, so this is a pass-through and not a translation: a mapping
  // here would be a second place to decide what a resolver meant, and the resolver is the only
  // thing that knows (ADR-0398). The type confines it to the two outcomes that are statements about
  // an existing principal, so no resolver can route itself to `authenticated` or to a claim about a
  // credential.
  if (isPrincipalRefused(resolved)) {
    return { principal: null, outcome: resolved.refusedAs };
  }
  return {
    principal: { ...resolved, authScheme: input.scheme, resolvedAt: input.nowIso },
    outcome: "authenticated",
  };
}

export function buildOpaqueCredentialMatcher(
  opaqueTokenSha256: string,
): (presented: string) => boolean {
  return (presented: string) => constantTimeEqualHex(sha256(presented), opaqueTokenSha256);
}

export type { ParsedAuthCredential };
