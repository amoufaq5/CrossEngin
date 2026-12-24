import { describe, expect, it } from "vitest";

import { OIDC_BINDING_COOKIE } from "./oidc";
import {
  SAML_BINDING_COOKIE,
  SAML_BINDING_COOKIE_OPTIONS,
  SAML_RELAY_STATE_RE,
  decodeBindingCookie,
  encodeBindingCookie,
  isTenantIdSegment,
  newBinding,
} from "./saml";

describe("the SAML browser binding (ADR-0576)", () => {
  it("is a SameSite=None, Secure, httpOnly cookie scoped to the SAML routes", () => {
    // The IdP returns the browser with a cross-site POST, which a Lax cookie would not accompany.
    expect(SAML_BINDING_COOKIE_OPTIONS).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: "none",
      path: "/api/auth/saml",
    });
  });

  it("is a different cookie from OIDC's, so two flows in one browser cannot share a binding", () => {
    expect(SAML_BINDING_COOKIE).not.toBe(OIDC_BINDING_COOKIE);
  });

  it("round-trips the binding and a same-origin destination", () => {
    const b = newBinding();
    expect(decodeBindingCookie(encodeBindingCookie(b, "/e/invoices"))).toEqual({
      binding: b,
      next: "/e/invoices",
    });
  });

  it("accepts only the request ids and tenant ids the API issues", () => {
    expect(SAML_RELAY_STATE_RE.test(`_${"a".repeat(40)}`)).toBe(true);
    expect(SAML_RELAY_STATE_RE.test(`_${"A".repeat(40)}`)).toBe(false);
    expect(SAML_RELAY_STATE_RE.test("https://evil.test/")).toBe(false);
    expect(isTenantIdSegment("0190f000-0000-7000-8000-000000000001")).toBe(true);
    expect(isTenantIdSegment("../x")).toBe(false);
  });
});
