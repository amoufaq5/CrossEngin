import { describe, expect, it } from "vitest";

import {
  OidcClientSecretUnopenable,
  openSealedClientSecret,
  sealClientSecret,
} from "./oidc-provider-secret.js";
import {
  OIDC_STATE_TTL_SECONDS,
  bindingHashOf,
  codeChallengeOf,
  newCodeVerifier,
  openOidcState,
  providerFingerprint,
  sealOidcState,
  type OidcStatePayload,
} from "./oidc-state.js";

const SECRET = new TextEncoder().encode("oidc-sso-secret-for-tests-0123456789abcdefXYZ");
const OTHER_SECRET = new TextEncoder().encode("another-oidc-sso-secret-0123456789abcdefXYZ!");
const T1 = "0190f000-0000-7000-8000-000000000001";
const T2 = "0190f000-0000-7000-8000-000000000002";
const NOW = new Date("2026-12-12T12:00:00Z");

const payload = (extra: Partial<OidcStatePayload> = {}): OidcStatePayload => ({
  tenantId: T1,
  nonce: "nonce-value-1234",
  codeVerifier: newCodeVerifier(),
  bindingHash: bindingHashOf("browser-binding-1234567890"),
  providerFingerprint: providerFingerprint("https://idp.test", "c"),
  expiresAt: Math.floor(NOW.getTime() / 1000) + OIDC_STATE_TTL_SECONDS,
  ...extra,
});

describe("sealOidcState / openOidcState", () => {
  it("round-trips every field and keeps the flow's secrets out of the clear", () => {
    const p = payload();
    const state = sealOidcState(SECRET, p);
    expect(state.startsWith(`st1.${T1}.`)).toBe(true);
    expect(state).not.toContain(p.codeVerifier);
    expect(state).not.toContain(p.nonce);
    expect(openOidcState(SECRET, state, NOW)).toEqual({ ok: true, payload: p });
  });

  it("does not open under another tenant, another secret, or after an edit", () => {
    const state = sealOidcState(SECRET, payload());
    expect(openOidcState(SECRET, state.replace(T1, T2), NOW)).toEqual({
      ok: false,
      reason: "unopenable",
    });
    expect(openOidcState(OTHER_SECRET, state, NOW)).toEqual({ ok: false, reason: "unopenable" });
    // A character in the middle of the ciphertext: the last base64url character can carry only
    // padding bits, so editing it can decode to the same bytes and would test nothing.
    const at = state.length - 20;
    const edited = `${state.slice(0, at)}${state[at] === "A" ? "B" : "A"}${state.slice(at + 1)}`;
    expect(openOidcState(SECRET, edited, NOW)).toEqual({ ok: false, reason: "unopenable" });
  });

  it("refuses an expired state and malformed input without throwing", () => {
    const state = sealOidcState(
      SECRET,
      payload({ expiresAt: Math.floor(NOW.getTime() / 1000) - 1 }),
    );
    expect(openOidcState(SECRET, state, NOW)).toEqual({ ok: false, reason: "expired" });
    for (const bad of [
      "",
      "st1",
      "st2.x.y",
      `st1.not-a-uuid.AAAA`,
      `st1.${T1}.!!!`,
      `st1.${T1}.AA`,
    ]) {
      expect(openOidcState(SECRET, bad, NOW).ok, bad).toBe(false);
    }
  });

  it("derives the PKCE challenge as RFC 7636's S256 of the verifier", () => {
    // RFC 7636 Appendix B's own example.
    expect(codeChallengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
    expect(newCodeVerifier()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe("sealClientSecret / openSealedClientSecret", () => {
  it("round-trips, differs per seal, and stores in the column's base64url shape", () => {
    const a = sealClientSecret(SECRET, T1, "client-secret-value");
    const b = sealClientSecret(SECRET, T1, "client-secret-value");
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{40,4096}$/);
    expect(a).not.toContain("client-secret-value");
    expect(openSealedClientSecret(SECRET, T1, a)).toBe("client-secret-value");
  });

  it("refuses to open under another tenant or a changed deployment secret, naming no value", () => {
    const sealed = sealClientSecret(SECRET, T1, "client-secret-value");
    expect(() => openSealedClientSecret(SECRET, T2, sealed)).toThrow(OidcClientSecretUnopenable);
    let message = "";
    try {
      openSealedClientSecret(OTHER_SECRET, T1, sealed);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("OIDC_SSO_SECRET");
    expect(message).not.toContain("client-secret-value");
  });
});
