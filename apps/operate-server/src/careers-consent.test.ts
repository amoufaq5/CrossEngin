import { describe, expect, it } from "vitest";

import {
  careersWithdrawalLink,
  careersWithdrawalPath,
  signConsentWithdrawalToken,
  verifyConsentWithdrawalToken,
} from "./careers-consent.js";

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const OTHER = "00000000-0000-4000-8000-0000000000a2";
const RING = {
  version: 3,
  pepper: "current-pepper-for-withdrawal-tests-0123456789",
  retired: new Map([[2, "retired-pepper-for-withdrawal-tests-9876543210"]]),
};

describe("consent-withdrawal tokens (ADR-0570)", () => {
  it("name the pepper version and verify for exactly the tenant and candidate they were signed for", () => {
    const token = signConsentWithdrawalToken(RING, TENANT, "rec_1");
    expect(token).toMatch(/^3\.[A-Za-z0-9_-]{43}$/);
    expect(verifyConsentWithdrawalToken(RING, TENANT, "rec_1", token)).toBe(true);
    expect(verifyConsentWithdrawalToken(RING, OTHER, "rec_1", token)).toBe(false);
    expect(verifyConsentWithdrawalToken(RING, TENANT, "rec_2", token)).toBe(false);
  });

  it("verify under a retired version the ring keeps, and not under one it dropped", () => {
    const old = signConsentWithdrawalToken(
      { version: 2, pepper: RING.retired.get(2)!, retired: new Map() },
      TENANT,
      "rec_1",
    );
    expect(verifyConsentWithdrawalToken(RING, TENANT, "rec_1", old)).toBe(true);
    const dropped = { version: 3, pepper: RING.pepper, retired: new Map<number, string>() };
    expect(verifyConsentWithdrawalToken(dropped, TENANT, "rec_1", old)).toBe(false);
  });

  it("refuse a relabelled version: the version picks the pepper, so a changed one is a wrong MAC", () => {
    const token = signConsentWithdrawalToken(RING, TENANT, "rec_1");
    expect(verifyConsentWithdrawalToken(RING, TENANT, "rec_1", `2${token.slice(1)}`)).toBe(false);
  });

  it("answer false, never throw, for anything malformed", () => {
    for (const t of [
      "",
      "3",
      "3.",
      "x.abc",
      "0.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      `3.${"A".repeat(44)}`,
    ]) {
      expect(verifyConsentWithdrawalToken(RING, TENANT, "rec_1", t)).toBe(false);
    }
    const token = signConsentWithdrawalToken(RING, TENANT, "rec_1");
    expect(verifyConsentWithdrawalToken(RING, "", "rec_1", token)).toBe(false);
    expect(verifyConsentWithdrawalToken(RING, TENANT, "rec 1", token)).toBe(false);
  });

  it("build the console path and an absolute link", () => {
    const token = signConsentWithdrawalToken(RING, TENANT, "rec_1");
    expect(careersWithdrawalPath("acme", "rec_1", token)).toBe(
      `/careers/acme/withdraw#c=rec_1&t=${token}`,
    );
    expect(
      careersWithdrawalLink({
        origin: "https://app.example.com/",
        slug: "acme",
        tenantId: TENANT,
        candidateId: "rec_1",
        ring: RING,
      }),
    ).toBe(`https://app.example.com/careers/acme/withdraw#c=rec_1&t=${token}`);
    expect(() =>
      careersWithdrawalLink({
        origin: "app.example.com",
        slug: "acme",
        tenantId: TENANT,
        candidateId: "rec_1",
        ring: RING,
      }),
    ).toThrow();
    expect(() => careersWithdrawalPath("Not A Slug", "rec_1", token)).toThrow();
  });

  it("carry the candidate and the token in the fragment, which no server receives (ADR-0573)", () => {
    const token = signConsentWithdrawalToken(RING, TENANT, "rec_1");
    const link = new URL(
      careersWithdrawalLink({
        origin: "https://app.example.com",
        slug: "acme",
        tenantId: TENANT,
        candidateId: "rec_1",
        ring: RING,
      }),
    );
    // What a proxy logs is the path and the query: neither holds the token or the candidate.
    expect(link.search).toBe("");
    expect(`${link.pathname}${link.search}`).toBe("/careers/acme/withdraw");
    expect(new URLSearchParams(link.hash.slice(1)).get("t")).toBe(token);
    expect(new URLSearchParams(link.hash.slice(1)).get("c")).toBe("rec_1");
  });
});
