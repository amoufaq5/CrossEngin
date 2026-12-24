import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  OIDC_BINDING_COOKIE_OPTIONS,
  bindingHash,
  continuePage,
  decodeBindingCookie,
  encodeBindingCookie,
  isNavigableAuthorizationUrl,
  newBinding,
  ssoNotice,
  ssoReturnPath,
} from "./oidc";

describe("the browser binding (ADR-0490)", () => {
  it("is 32 random bytes and the API is sent only its SHA-256", () => {
    const b = newBinding();
    expect(b).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newBinding()).not.toBe(b);
    expect(bindingHash(b)).toBe(createHash("sha256").update(b).digest("base64url"));
  });

  it("round-trips the binding and a same-origin destination through the cookie", () => {
    const b = newBinding();
    expect(decodeBindingCookie(encodeBindingCookie(b, "/e/invoices?status=open"))).toEqual({
      binding: b,
      next: "/e/invoices?status=open",
    });
  });

  it("re-judges the destination on the way out, since the cookie is the browser's to edit", () => {
    const b = newBinding();
    const forged = `${b}.${Buffer.from("//evil.test/x").toString("base64url")}`;
    expect(decodeBindingCookie(forged)?.next).toBe("/");
    expect(decodeBindingCookie(encodeBindingCookie(b, "https://evil.test"))?.next).toBe("/");
  });

  it("refuses a malformed cookie", () => {
    for (const bad of [undefined, "", "nodot", ".x", "short.x", `${"a".repeat(43)}.!!`]) {
      expect(decodeBindingCookie(bad), String(bad)).toBeNull();
    }
  });

  it("is lax and scoped to the callback path, unlike the strict session cookie", () => {
    expect(OIDC_BINDING_COOKIE_OPTIONS).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      path: "/api/auth/oidc",
    });
  });
});

describe("isNavigableAuthorizationUrl", () => {
  it("admits https and loopback http only", () => {
    expect(isNavigableAuthorizationUrl("https://idp.test/authorize?x=1")).toBe(true);
    expect(isNavigableAuthorizationUrl("http://127.0.0.1:9000/authorize")).toBe(true);
    expect(isNavigableAuthorizationUrl("http://idp.test/authorize")).toBe(false);
    expect(isNavigableAuthorizationUrl("javascript:alert(1)")).toBe(false);
    expect(isNavigableAuthorizationUrl("/relative")).toBe(false);
    expect(isNavigableAuthorizationUrl(42)).toBe(false);
  });
});

describe("continuePage", () => {
  it("navigates by meta refresh to a same-origin path, escaped", () => {
    const html = continuePage("/e/x?a=1&b=2");
    expect(html).toContain('content="0;url=/e/x?a=1&amp;b=2"');
    expect(continuePage("//evil.test")).toContain('content="0;url=/"');
    expect(continuePage('/x"><script>')).not.toContain("<script>");
  });
});

describe("ssoNotice / ssoReturnPath", () => {
  it("reports each outcome and ignores anything else", () => {
    for (const o of ["refused", "unavailable", "cancelled", "expired"] as const) {
      expect(ssoReturnPath(o)).toBe(`/login?sso=${o}`);
      expect(ssoNotice(`?sso=${o}`)).toMatch(/\S/);
    }
    expect(ssoNotice("?sso=pwned")).toBeNull();
    expect(ssoNotice("")).toBeNull();
  });
});
