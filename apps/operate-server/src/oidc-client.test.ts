import { describe, expect, it } from "vitest";

import {
  OidcIssuerDirectory,
  OidcProviderUnavailable,
  OidcTokenRefused,
  isAcceptableOidcUrl,
  type FetchLike,
  type OidcDiscovery,
} from "./oidc-client.js";

const ISSUER = "https://idp.example.test";

const doc = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  issuer: ISSUER,
  authorization_endpoint: `${ISSUER}/authorize`,
  token_endpoint: `${ISSUER}/token`,
  jwks_uri: `${ISSUER}/jwks`,
  response_types_supported: ["code"],
  // A method outside OIDC Core's five: the repository's own discovery schema refuses the whole
  // document over it, which is the reason this client does not use that schema.
  token_endpoint_auth_methods_supported: ["client_secret_basic", "tls_client_auth"],
  ...extra,
});

interface Call {
  readonly url: string;
  readonly init: RequestInit;
}

function fakeFetch(routes: Record<string, (init: RequestInit) => Response>): {
  fetch: FetchLike;
  calls: Call[];
} {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      const handler = routes[url];
      if (handler === undefined) throw new TypeError("fetch failed");
      return handler(init);
    },
  };
}

const jsonRes = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("isAcceptableOidcUrl", () => {
  it("admits https anywhere and http only to loopback", () => {
    expect(isAcceptableOidcUrl("https://login.example.com/tenant")).toBe(true);
    expect(isAcceptableOidcUrl("http://127.0.0.1:9000")).toBe(true);
    expect(isAcceptableOidcUrl("http://localhost:9000/x")).toBe(true);
    expect(isAcceptableOidcUrl("http://idp.example.com")).toBe(false);
    expect(isAcceptableOidcUrl("https://user:pw@idp.example.com")).toBe(false);
    expect(isAcceptableOidcUrl("https://idp.example.com/#frag")).toBe(false);
    expect(isAcceptableOidcUrl("not a url")).toBe(false);
  });
});

describe("OidcIssuerDirectory.discover", () => {
  it("reads the endpoints, refuses redirects, and caches for the TTL", async () => {
    let now = 0;
    const { fetch, calls } = fakeFetch({
      [`${ISSUER}/.well-known/openid-configuration`]: () => jsonRes(200, doc()),
    });
    const dir = new OidcIssuerDirectory({ fetch, now: () => now, discoveryTtlMs: 1000 });
    const d = await dir.discover(ISSUER);
    expect(d).toEqual({
      issuer: ISSUER,
      authorizationEndpoint: `${ISSUER}/authorize`,
      tokenEndpoint: `${ISSUER}/token`,
      jwksUri: `${ISSUER}/jwks`,
      tokenEndpointAuthMethods: ["client_secret_basic", "tls_client_auth"],
    });
    expect(calls[0]?.init.redirect).toBe("error");
    await dir.discover(ISSUER);
    expect(calls).toHaveLength(1);
    now = 2000;
    await dir.discover(ISSUER);
    expect(calls).toHaveLength(2);
  });

  it.each([
    [doc({ issuer: `${ISSUER}/other` }), "discovery_issuer_mismatch"],
    [doc({ token_endpoint: "http://idp.example.test/token" }), "endpoint_not_https"],
    [doc({ jwks_uri: undefined }), "discovery_invalid"],
    [doc({ code_challenge_methods_supported: ["plain"] }), "pkce_s256_unsupported"],
  ])("refuses %j as %s", async (body, reason) => {
    const { fetch } = fakeFetch({
      [`${ISSUER}/.well-known/openid-configuration`]: () => jsonRes(200, body),
    });
    await expect(new OidcIssuerDirectory({ fetch }).discover(ISSUER)).rejects.toMatchObject({
      reason,
    });
  });

  it("answers unreachable for a network failure and does not cache it", async () => {
    let up = false;
    const fetch: FetchLike = async () => {
      if (!up) throw new TypeError("fetch failed");
      return jsonRes(200, doc());
    };
    const dir = new OidcIssuerDirectory({ fetch });
    await expect(dir.discover(ISSUER)).rejects.toBeInstanceOf(OidcProviderUnavailable);
    up = true;
    await expect(dir.discover(ISSUER)).resolves.toMatchObject({ issuer: ISSUER });
  });

  it("refuses a response over the byte ceiling", async () => {
    const { fetch } = fakeFetch({
      [`${ISSUER}/.well-known/openid-configuration`]: () =>
        new Response("x".repeat(2048), { status: 200 }),
    });
    await expect(
      new OidcIssuerDirectory({ fetch, maxResponseBytes: 1024 }).discover(ISSUER),
    ).rejects.toMatchObject({
      reason: "discovery_unreachable",
    });
  });
});

const DISCOVERY: OidcDiscovery = {
  issuer: ISSUER,
  authorizationEndpoint: `${ISSUER}/authorize`,
  tokenEndpoint: `${ISSUER}/token`,
  jwksUri: `${ISSUER}/jwks`,
  tokenEndpointAuthMethods: null,
};

describe("OidcIssuerDirectory.jwks", () => {
  it("refetches on request only once the floor has passed", async () => {
    let now = 0;
    const { fetch, calls } = fakeFetch({
      [`${ISSUER}/jwks`]: () => jsonRes(200, { keys: [{ kty: "RSA" }, 7] }),
    });
    const dir = new OidcIssuerDirectory({ fetch, now: () => now, jwksMinRefreshMs: 60_000 });
    expect((await dir.jwks(DISCOVERY, false)).keys).toEqual([{ kty: "RSA" }]);
    await dir.jwks(DISCOVERY, true);
    expect(calls).toHaveLength(1);
    now = 61_000;
    await dir.jwks(DISCOVERY, true);
    expect(calls).toHaveLength(2);
  });
});

describe("OidcIssuerDirectory.exchangeCode", () => {
  const input = {
    code: "the-code",
    redirectUri: "https://app.test/cb",
    codeVerifier: "v".repeat(43),
    clientId: "my client",
    clientSecret: "p@ss word" as string | null,
  };

  it("authenticates a confidential client with client_secret_basic by default, form-encoding each half", async () => {
    const { fetch, calls } = fakeFetch({
      [`${ISSUER}/token`]: () => jsonRes(200, { id_token: "a.b.c", access_token: "at" }),
    });
    const out = await new OidcIssuerDirectory({ fetch }).exchangeCode(DISCOVERY, input);
    expect(out).toEqual({ idToken: "a.b.c", accessToken: "at" });
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["authorization"]).toBe(
      `Basic ${Buffer.from("my+client:p%40ss+word").toString("base64")}`,
    );
    const form = new URLSearchParams(String(calls[0]?.init.body));
    expect(Object.fromEntries(form)).toEqual({
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: "https://app.test/cb",
      code_verifier: "v".repeat(43),
    });
  });

  it("uses client_secret_post when the provider lists it and not basic", async () => {
    const { fetch, calls } = fakeFetch({
      [`${ISSUER}/token`]: () => jsonRes(200, { id_token: "a.b.c" }),
    });
    await new OidcIssuerDirectory({ fetch }).exchangeCode(
      { ...DISCOVERY, tokenEndpointAuthMethods: ["client_secret_post"] },
      input,
    );
    const form = new URLSearchParams(String(calls[0]?.init.body));
    expect(form.get("client_secret")).toBe("p@ss word");
    expect((calls[0]?.init.headers as Record<string, string>)["authorization"]).toBeUndefined();
  });

  it("sends only client_id for a public client", async () => {
    const { fetch, calls } = fakeFetch({
      [`${ISSUER}/token`]: () => jsonRes(200, { id_token: "a.b.c" }),
    });
    await new OidcIssuerDirectory({ fetch }).exchangeCode(DISCOVERY, {
      ...input,
      clientSecret: null,
    });
    const form = new URLSearchParams(String(calls[0]?.init.body));
    expect(form.get("client_id")).toBe("my client");
    expect(form.get("client_secret")).toBeNull();
    expect((calls[0]?.init.headers as Record<string, string>)["authorization"]).toBeUndefined();
  });

  it("answers a 400 as a refusal carrying only a well-formed error code", async () => {
    const { fetch } = fakeFetch({
      [`${ISSUER}/token`]: () => jsonRes(400, { error: "invalid_grant" }),
    });
    await expect(new OidcIssuerDirectory({ fetch }).exchangeCode(DISCOVERY, input)).rejects.toEqual(
      new OidcTokenRefused("invalid_grant"),
    );
    const { fetch: f2 } = fakeFetch({
      [`${ISSUER}/token`]: () => jsonRes(401, { error: "<script>" }),
    });
    await expect(
      new OidcIssuerDirectory({ fetch: f2 }).exchangeCode(DISCOVERY, input),
    ).rejects.toMatchObject({
      errorCode: "unspecified",
    });
  });

  it("answers a 200 with no id_token, or a 5xx, as unavailable", async () => {
    for (const res of [jsonRes(200, { access_token: "x" }), jsonRes(502, {})]) {
      const { fetch } = fakeFetch({ [`${ISSUER}/token`]: () => res });
      await expect(
        new OidcIssuerDirectory({ fetch }).exchangeCode(DISCOVERY, input),
      ).rejects.toMatchObject({
        reason: "token_response_invalid",
      });
    }
  });
});
