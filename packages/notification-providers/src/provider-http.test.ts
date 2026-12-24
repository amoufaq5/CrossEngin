import { describe, expect, it } from "vitest";

import {
  classifyProviderFailure,
  deliveryRetryAfterMs,
  E164_PATTERN,
  MAX_DELIVERY_RETRY_AFTER_MS,
  PLAIN_EMAIL_PATTERN,
  providerErrorCode,
  providerResult,
} from "./provider-http.js";
import { MAX_RETRY_AFTER_MS, parseRetryAfter } from "./retry-after.js";

const headers = (v: string | null): { headers: { get(n: string): string | null } } => ({
  headers: { get: (n) => (n === "retry-after" ? v : null) },
});

describe("classifyProviderFailure", () => {
  const sets = { permanentRecipient: ["Dead"], configuration: ["BadKey"], throttle: ["Slow"] };

  it("follows the shared rule in order", () => {
    expect(classifyProviderFailure("p", 429, null, sets)).toEqual({
      outcome: "rate_limited",
      errorCode: "p_throttled",
    });
    expect(classifyProviderFailure("p", 400, "Slow", sets).outcome).toBe("rate_limited");
    expect(classifyProviderFailure("p", 503, null, sets)).toEqual({
      outcome: "failed",
      errorCode: "p_server_error",
    });
    expect(classifyProviderFailure("p", 410, "Dead", sets)).toEqual({
      outcome: "bounced_hard",
      errorCode: "p_dead",
    });
    expect(classifyProviderFailure("p", 400, "BadKey", sets)).toEqual({
      outcome: "failed",
      errorCode: "p_bad_key",
    });
    expect(classifyProviderFailure("p", 401, null, sets)).toEqual({
      outcome: "failed",
      errorCode: "p_not_authorized",
    });
    expect(classifyProviderFailure("p", 400, null, sets)).toEqual({
      outcome: "dropped",
      errorCode: "p_rejected",
    });
  });

  it("a throttle code outranks a 5xx and a 5xx outranks a permanent code", () => {
    expect(classifyProviderFailure("p", 503, "Slow", sets).outcome).toBe("rate_limited");
    expect(classifyProviderFailure("p", 500, "Dead", sets).outcome).toBe("failed");
  });
});

describe("providerErrorCode", () => {
  it("snake-cases and bounds the code", () => {
    expect(providerErrorCode("apns", "DeviceTokenNotForTopic")).toBe(
      "apns_device_token_not_for_topic",
    );
    expect(providerErrorCode("x", "a b/c")).toBe("x_a_b_c");
    expect(providerErrorCode("x", "")).toBe("x_error");
    expect(providerErrorCode("x", "y".repeat(200)).length).toBe(60);
  });
});

describe("deliveryRetryAfterMs", () => {
  const now = new Date("2026-12-01T00:00:00Z");
  it("reads delta-seconds on a retryable outcome only", () => {
    expect(deliveryRetryAfterMs(headers("120"), "rate_limited", now)).toBe(120_000);
    expect(deliveryRetryAfterMs(headers("120"), "dropped", now)).toBeNull();
    expect(deliveryRetryAfterMs(headers(null), "failed", now)).toBeNull();
    expect(deliveryRetryAfterMs({}, "failed", now)).toBeNull();
  });
  it("clamps at the drain's hour, not the page ceiling", () => {
    expect(deliveryRetryAfterMs(headers("999999"), "failed", now)).toBe(
      MAX_DELIVERY_RETRY_AFTER_MS,
    );
    expect(parseRetryAfter("999999", now)).toBe(MAX_RETRY_AFTER_MS);
  });
});

describe("providerResult", () => {
  it("omits a null retryAfterMs and truncates the message", () => {
    const r = providerResult("sendgrid", {
      outcome: "failed",
      errorMessage: "x".repeat(900),
      retryAfterMs: null,
    });
    expect("retryAfterMs" in r).toBe(false);
    expect(r.errorMessage?.length).toBe(500);
    expect(providerResult("sendgrid", { outcome: "failed", retryAfterMs: 5 }).retryAfterMs).toBe(5);
  });
});

describe("recipient patterns", () => {
  it("E.164", () => {
    expect(E164_PATTERN.test("+971501234567")).toBe(true);
    expect(E164_PATTERN.test("971501234567")).toBe(false);
    expect(E164_PATTERN.test("+0123456789")).toBe(false);
  });
  it("plain email refuses anything that could add a recipient or end a header", () => {
    expect(PLAIN_EMAIL_PATTERN.test("ops@example.test")).toBe(true);
    for (const bad of [
      "a@b",
      "a b@c.d",
      "a@b.c,d@e.f",
      "a@b.c\r\nBcc: x@y.z",
      "<a@b.c>",
      "a@b.c;d@e.f",
      "user",
    ]) {
      expect(PLAIN_EMAIL_PATTERN.test(bad)).toBe(false);
    }
  });
});
