import { describe, expect, it } from "vitest";

import { formatOidcLogin, resolveOidcLogin } from "./oidc-env.js";

const GOOD = "oidc-sso-secret-for-tests-0123456789abcdefXYZ";
const URI = "https://app.example.test/api/auth/oidc/callback";

describe("resolveOidcLogin", () => {
  it("accepts a strong secret and an https redirect", () => {
    const r = resolveOidcLogin({ env: { OIDC_SSO_SECRET: GOOD }, redirectUri: URI });
    expect(r.ok).toBe(true);
    expect(formatOidcLogin(r, ["platform_admin"])).toContain("roles: platform_admin");
    expect(formatOidcLogin(r, [])).toContain("no --oidc-admin-role");
  });

  it.each([
    [{}, URI, "secret_absent"],
    [{ OIDC_SSO_SECRET: "" }, URI, "secret_absent"],
    [{ OIDC_SSO_SECRET: "short" }, URI, "secret_refused"],
    [{ OIDC_SSO_SECRET: "REPLACE_WITH_32_PLUS_RANDOM_CHARS_xxxxxxx" }, URI, "secret_refused"],
    [{ OIDC_SSO_SECRET: GOOD }, "http://app.example.test/cb", "redirect_uri_not_acceptable"],
    [{ OIDC_SSO_SECRET: GOOD }, "https://app.example.test/cb#x", "redirect_uri_not_acceptable"],
  ] as const)("refuses %j with %s as %s", (env, redirectUri, refusal) => {
    const r = resolveOidcLogin({ env, redirectUri });
    expect(r).toMatchObject({ ok: false, refusal });
    expect(formatOidcLogin(r, [])).toContain("refused");
  });

  it("never prints the secret in a refusal", () => {
    const r = resolveOidcLogin({
      env: { OIDC_SSO_SECRET: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      redirectUri: URI,
    });
    expect(JSON.stringify(r)).not.toContain("aaaaaaaaaaaaaaaa");
  });
});
