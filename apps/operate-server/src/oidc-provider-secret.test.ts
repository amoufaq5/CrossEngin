import { describe, expect, it } from "vitest";

import { parseOidcSsoSecret } from "@crossengin/crypto";

import {
  OidcClientSecretUnopenable,
  openSealedClientSecret,
  sealClientSecret,
} from "./oidc-provider-secret.js";

const SECRET = parseOidcSsoSecret("oidc-sso-test-secret-0123456789abcdefXYZ");
const OTHER = parseOidcSsoSecret("another-oidc-sso-secret-0123456789abcdefQ");
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

describe("the sealed OIDC client secret (ADR-0490)", () => {
  it("round-trips, and never stores the value it seals", () => {
    const sealed = sealClientSecret(SECRET, A, "client-secret-value");
    expect(sealed).not.toContain("client-secret-value");
    expect(openSealedClientSecret(SECRET, A, sealed)).toBe("client-secret-value");
  });

  it("fits the column's CHECK at both ends of the accepted secret length", () => {
    // `char_length BETWEEN 40 AND 4096` and base64url — the shortest and longest secret the admin
    // route admits (8..1024 characters), so the route can never accept what the table refuses.
    for (const len of [8, 1024]) {
      const sealed = sealClientSecret(SECRET, A, "x".repeat(len));
      expect(sealed.length).toBeGreaterThanOrEqual(40);
      expect(sealed.length).toBeLessThanOrEqual(4096);
      expect(sealed).toMatch(/^[A-Za-z0-9_-]+$/);
    }
  });

  it("is bound to its tenant: a value copied to another tenant's row does not open", () => {
    const sealed = sealClientSecret(SECRET, A, "client-secret-value");
    expect(() => openSealedClientSecret(SECRET, B, sealed)).toThrow(OidcClientSecretUnopenable);
  });

  it("does not open under a changed deployment secret, and the error names the remedy and not the value", () => {
    const sealed = sealClientSecret(SECRET, A, "client-secret-value");
    let caught: unknown;
    try {
      openSealedClientSecret(OTHER, A, sealed);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OidcClientSecretUnopenable);
    const message = (caught as Error).message;
    expect(message).toContain("OIDC_SSO_SECRET");
    expect(message).toContain("PUT /v1/platform/tenants/{id}/oidc-provider");
    expect(message).not.toContain("client-secret-value");
  });

  it("seals freshly each time, so equal secrets are not equal at rest", () => {
    expect(sealClientSecret(SECRET, A, "same")).not.toBe(sealClientSecret(SECRET, A, "same"));
  });
});
