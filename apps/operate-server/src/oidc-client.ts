import type { Jwk, Jwks } from "@crossengin/sso";

/**
 * The outbound half of OpenID Connect sign-in (ADR-0490): discovery, the issuer's JWKS, and the
 * authorization-code exchange. Everything here is I/O against an identity provider a platform
 * operator configured; nothing here decides whether a sign-in is admitted.
 *
 * ## Discovery rather than stored endpoints
 *
 * The authorization, token and JWKS endpoints are read from `<issuer>/.well-known/openid-configuration`
 * and cached, rather than typed into the tenant's configuration. An operator then enters one URL,
 * and a provider that moves an endpoint keeps working; the cost is a fetch per issuer per TTL. The
 * document's own `issuer` must equal the configured one exactly (OIDC Discovery §4.3) — otherwise a
 * mistyped or hostile issuer URL could serve a document naming somebody else's keys.
 *
 * The repository's own discovery contract (`OidcDiscoveryDocSchema`) is **not** used to parse it,
 * measured: it types `token_endpoint_auth_methods_supported` as the five methods OIDC Core names,
 * so a provider advertising an RFC 8705 method such as `tls_client_auth` fails the whole parse, and
 * it requires fields this flow never reads. A parser that refuses a real provider's metadata over a
 * field it does not use is a parser that refuses the provider.
 *
 * ## Transport rules
 *
 * Every endpoint must be `https`, except plain `http` to a loopback host — the one case where no
 * certificate can exist and nothing leaves the machine. Redirects are refused (`redirect: "error"`),
 * so a discovery document cannot be bounced to an address the operator never named. Each fetch has
 * a timeout and a byte ceiling, because these requests are made on behalf of an unauthenticated
 * caller and a slow or bottomless provider must not hold the process.
 */

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface OidcDiscovery {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  /** `null` when the document omits it; RFC 8414 then defaults to `client_secret_basic`. */
  readonly tokenEndpointAuthMethods: readonly string[] | null;
}

export const OIDC_UNAVAILABLE_REASONS = [
  "discovery_unreachable",
  "discovery_invalid",
  "discovery_issuer_mismatch",
  "pkce_s256_unsupported",
  "endpoint_not_https",
  "jwks_unreachable",
  "jwks_invalid",
  "token_endpoint_unreachable",
  "token_response_invalid",
] as const;
export type OidcUnavailableReason = (typeof OIDC_UNAVAILABLE_REASONS)[number];

/** The provider could not be used. Not a statement about the person signing in. */
export class OidcProviderUnavailable extends Error {
  constructor(
    readonly reason: OidcUnavailableReason,
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = "OidcProviderUnavailable";
  }
}

/**
 * The token endpoint refused the code — a replayed or expired code, a wrong PKCE verifier, a wrong
 * client secret. A statement about this exchange, so the caller answers it as a refusal.
 */
export class OidcTokenRefused extends Error {
  constructor(readonly errorCode: string) {
    super(`token endpoint refused the code: ${errorCode}`);
    this.name = "OidcTokenRefused";
  }
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Whether a URL may be used as an OIDC endpoint or issuer: `https`, or `http` to loopback. */
export function isAcceptableOidcUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") return false;
  if (url.protocol === "https:") return true;
  return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

export interface OidcIssuerDirectoryOptions {
  readonly fetch: FetchLike;
  readonly now?: () => number;
  readonly discoveryTtlMs?: number;
  readonly jwksTtlMs?: number;
  /**
   * How soon an unknown `kid` may refetch the JWKS. A rotation is the honest reason for one; a
   * stream of forged tokens naming random kids is the other, and without a floor each would cost
   * a fetch against the provider.
   */
  readonly jwksMinRefreshMs?: number;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export const DEFAULT_OIDC_DISCOVERY_TTL_MS = 3_600_000;
export const DEFAULT_OIDC_JWKS_TTL_MS = 3_600_000;
export const DEFAULT_OIDC_JWKS_MIN_REFRESH_MS = 60_000;
export const DEFAULT_OIDC_FETCH_TIMEOUT_MS = 5_000;
export const DEFAULT_OIDC_MAX_RESPONSE_BYTES = 256 * 1024;

const ERROR_CODE_RE = /^[A-Za-z0-9_.-]{1,64}$/;

async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  const reader = res.body?.getReader();
  if (reader === undefined) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    // Narrowed by a runtime test rather than an annotation: this lib has no DOM stream types, and a
    // chunk that is not bytes is a response this reader cannot measure, so it is refused.
    const chunk: { readonly done?: boolean; readonly value?: unknown } = (await reader.read()) as {
      readonly done?: boolean;
      readonly value?: unknown;
    };
    if (chunk.done === true) break;
    const value = chunk.value;
    if (!(value instanceof Uint8Array)) {
      await reader.cancel();
      return null;
    }
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function jsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return v !== null && typeof v === "object" && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const stringArray = (v: unknown): readonly string[] | null =>
  Array.isArray(v) && v.every((s): s is string => typeof s === "string") ? v : null;

export class OidcIssuerDirectory {
  private readonly discoveries = new Map<
    string,
    { readonly doc: OidcDiscovery; readonly at: number }
  >();
  private readonly keySets = new Map<string, { readonly jwks: Jwks; readonly at: number }>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private readonly now: () => number;

  constructor(private readonly options: OidcIssuerDirectoryOptions) {
    this.now = options.now ?? Date.now;
  }

  private async getJson(
    url: string,
    init: RequestInit,
    unreachable: OidcUnavailableReason,
  ): Promise<{ readonly status: number; readonly body: Record<string, unknown> | null }> {
    let res: Response;
    try {
      res = await this.options.fetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.timeout(this.options.timeoutMs ?? DEFAULT_OIDC_FETCH_TIMEOUT_MS),
      });
    } catch (err) {
      throw new OidcProviderUnavailable(
        unreachable,
        err instanceof Error ? err.name : "fetch failed",
      );
    }
    const bytes = await readCapped(
      res,
      this.options.maxResponseBytes ?? DEFAULT_OIDC_MAX_RESPONSE_BYTES,
    ).catch(() => null);
    if (bytes === null)
      throw new OidcProviderUnavailable(
        unreachable,
        "response unreadable or over the size ceiling",
      );
    return { status: res.status, body: jsonObject(bytes) };
  }

  private collapse<T>(key: string, load: () => Promise<T>): Promise<T> {
    const pending = this.inFlight.get(key);
    if (pending !== undefined) return pending as Promise<T>;
    const p = load().finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, p);
    return p;
  }

  /** The issuer's discovery document, cached for the TTL. Throws `OidcProviderUnavailable`. */
  async discover(issuer: string): Promise<OidcDiscovery> {
    const cached = this.discoveries.get(issuer);
    if (
      cached !== undefined &&
      this.now() - cached.at < (this.options.discoveryTtlMs ?? DEFAULT_OIDC_DISCOVERY_TTL_MS)
    ) {
      return cached.doc;
    }
    return this.collapse(`d:${issuer}`, async () => {
      if (!isAcceptableOidcUrl(issuer)) {
        throw new OidcProviderUnavailable(
          "endpoint_not_https",
          "the issuer is not https (or http to loopback)",
        );
      }
      const url = `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
      const { status, body } = await this.getJson(
        url,
        { method: "GET", headers: { accept: "application/json" } },
        "discovery_unreachable",
      );
      if (status !== 200 || body === null) {
        throw new OidcProviderUnavailable(
          "discovery_invalid",
          `discovery answered ${status.toString()}${body === null ? " with no JSON object" : ""}`,
        );
      }
      if (body["issuer"] !== issuer) {
        throw new OidcProviderUnavailable(
          "discovery_issuer_mismatch",
          "the document's issuer is not the configured issuer",
        );
      }
      const endpoints = ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const;
      for (const field of endpoints) {
        const v = body[field];
        if (typeof v !== "string")
          throw new OidcProviderUnavailable("discovery_invalid", `${field} is absent`);
        if (!isAcceptableOidcUrl(v))
          throw new OidcProviderUnavailable("endpoint_not_https", `${field} is not https`);
      }
      // PKCE with S256 is required of every client here, public or not, so a provider that says it
      // cannot do S256 is refused at discovery rather than at the first token exchange. A document
      // that is silent is not refused: RFC 8414 makes the field optional, and the major providers
      // support S256 without always advertising it.
      const methods = stringArray(body["code_challenge_methods_supported"]);
      if (methods !== null && !methods.includes("S256")) {
        throw new OidcProviderUnavailable(
          "pkce_s256_unsupported",
          "code_challenge_methods_supported does not list S256",
        );
      }
      const doc: OidcDiscovery = {
        issuer,
        authorizationEndpoint: body["authorization_endpoint"] as string,
        tokenEndpoint: body["token_endpoint"] as string,
        jwksUri: body["jwks_uri"] as string,
        tokenEndpointAuthMethods: stringArray(body["token_endpoint_auth_methods_supported"]),
      };
      this.discoveries.set(issuer, { doc, at: this.now() });
      return doc;
    });
  }

  /**
   * The issuer's JWKS. `refresh` asks for a refetch — after a `key_not_found` — which is honoured
   * only once the floor since the last fetch has passed.
   */
  async jwks(discovery: OidcDiscovery, refresh: boolean): Promise<Jwks> {
    const cached = this.keySets.get(discovery.jwksUri);
    const age = cached === undefined ? Infinity : this.now() - cached.at;
    const fresh = age < (this.options.jwksTtlMs ?? DEFAULT_OIDC_JWKS_TTL_MS);
    const mayRefresh = age >= (this.options.jwksMinRefreshMs ?? DEFAULT_OIDC_JWKS_MIN_REFRESH_MS);
    if (cached !== undefined && fresh && !(refresh && mayRefresh)) return cached.jwks;
    return this.collapse(`k:${discovery.jwksUri}`, async () => {
      const { status, body } = await this.getJson(
        discovery.jwksUri,
        { method: "GET", headers: { accept: "application/json" } },
        "jwks_unreachable",
      );
      const keys = body?.["keys"];
      if (status !== 200 || !Array.isArray(keys)) {
        throw new OidcProviderUnavailable(
          "jwks_invalid",
          `the JWKS answered ${status.toString()} without a keys array`,
        );
      }
      const jwks: Jwks = {
        keys: keys.filter(
          (k): k is Jwk => k !== null && typeof k === "object" && !Array.isArray(k),
        ),
      };
      this.keySets.set(discovery.jwksUri, { jwks, at: this.now() });
      return jwks;
    });
  }

  /**
   * Exchanges an authorization code (RFC 6749 §4.1.3) with the PKCE verifier (RFC 7636 §4.5).
   *
   * A confidential client authenticates with `client_secret_basic` — the default RFC 8414 assigns a
   * provider that does not say — unless the provider lists `client_secret_post` and not basic. A
   * public client sends only `client_id`, and PKCE is what binds the code to this flow.
   */
  async exchangeCode(
    discovery: OidcDiscovery,
    input: {
      readonly code: string;
      readonly redirectUri: string;
      readonly codeVerifier: string;
      readonly clientId: string;
      readonly clientSecret: string | null;
    },
  ): Promise<{ readonly idToken: string; readonly accessToken: string | null }> {
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
      code_verifier: input.codeVerifier,
    });
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    };
    if (input.clientSecret === null) {
      form.set("client_id", input.clientId);
    } else {
      const methods = discovery.tokenEndpointAuthMethods;
      const usePost =
        methods !== null &&
        !methods.includes("client_secret_basic") &&
        methods.includes("client_secret_post");
      if (usePost) {
        form.set("client_id", input.clientId);
        form.set("client_secret", input.clientSecret);
      } else {
        // RFC 6749 §2.3.1: each half is form-urlencoded before the pair is base64'd.
        const enc = (s: string): string => encodeURIComponent(s).replace(/%20/g, "+");
        headers["authorization"] =
          `Basic ${Buffer.from(`${enc(input.clientId)}:${enc(input.clientSecret)}`).toString("base64")}`;
      }
    }
    const { status, body } = await this.getJson(
      discovery.tokenEndpoint,
      { method: "POST", headers, body: form.toString() },
      "token_endpoint_unreachable",
    );
    if (status === 400 || status === 401) {
      const code = body?.["error"];
      throw new OidcTokenRefused(
        typeof code === "string" && ERROR_CODE_RE.test(code) ? code : "unspecified",
      );
    }
    const idToken = body?.["id_token"];
    if (status !== 200 || typeof idToken !== "string" || idToken.length === 0) {
      throw new OidcProviderUnavailable(
        "token_response_invalid",
        `the token endpoint answered ${status.toString()}${typeof idToken === "string" ? "" : " with no id_token"}`,
      );
    }
    const accessToken = body?.["access_token"];
    return {
      idToken,
      accessToken: typeof accessToken === "string" && accessToken !== "" ? accessToken : null,
    };
  }
}
