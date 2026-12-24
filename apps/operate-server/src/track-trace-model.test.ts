import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { SUPPLY_CHAIN_EVENT_KINDS } from "@crossengin/operate-runtime";

import {
  AUTHORITY_FOR_MARKET,
  AUTHORITY_REPORTS_KIND,
  isAcceptableTrackTraceEndpoint,
  openTrackTraceCredentials,
  resolveTrackTraceSecret,
  sealTrackTraceCredentials,
  TRACK_TRACE_AUTHORITIES,
  TRACK_TRACE_EVENT_KINDS,
  TRACK_TRACE_MAX_ATTEMPTS,
  trackTraceBackoffMs,
  TrackTraceCredentialsUnopenable,
} from "./track-trace-model.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

describe("authority by market", () => {
  it("maps Saudi Arabia, the UAE and Egypt to their systems and nothing else", () => {
    expect(AUTHORITY_FOR_MARKET).toEqual({ SA: "rsd", AE: "tatmeen", EG: "eda" });
    expect(new Set(Object.values(AUTHORITY_FOR_MARKET))).toEqual(new Set(TRACK_TRACE_AUTHORITIES));
  });
});

describe("event kinds", () => {
  it("are the runtime's, and every authority says of each whether it is told (ADR-0555)", () => {
    expect([...TRACK_TRACE_EVENT_KINDS].sort()).toEqual([...SUPPLY_CHAIN_EVENT_KINDS].sort());
    for (const authority of TRACK_TRACE_AUTHORITIES) {
      expect(Object.keys(AUTHORITY_REPORTS_KIND[authority]).sort()).toEqual(
        [...TRACK_TRACE_EVENT_KINDS].sort(),
      );
    }
    // Packing and unpacking go to the EPCIS authorities, not to RSD.
    expect([
      AUTHORITY_REPORTS_KIND.rsd.aggregate,
      AUTHORITY_REPORTS_KIND.eda.aggregate,
      AUTHORITY_REPORTS_KIND.tatmeen.disaggregate,
    ]).toEqual([false, true, true]);
  });
});

describe("retry policy", () => {
  it("waits a minute, doubles, and stops at six hours", () => {
    expect(trackTraceBackoffMs(1)).toBe(60_000);
    expect(trackTraceBackoffMs(2)).toBe(120_000);
    expect(trackTraceBackoffMs(20)).toBe(6 * 60 * 60_000);
    expect(TRACK_TRACE_MAX_ATTEMPTS).toBeGreaterThan(1);
  });
});

describe("sealed credentials", () => {
  const secret = randomBytes(32);

  it("opens what it sealed, for the same tenant and authority", () => {
    const sealed = sealTrackTraceCredentials(secret, TENANT, "rsd", {
      username: "distributor",
      password: "hunter2-hunter2",
    });
    expect(sealed).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(Buffer.from(sealed, "base64url").toString("latin1")).not.toContain("hunter2");
    expect(openTrackTraceCredentials(secret, TENANT, "rsd", sealed)).toEqual({
      username: "distributor",
      password: "hunter2-hunter2",
    });
  });

  it("does not open for another tenant, another authority, or another secret", () => {
    const sealed = sealTrackTraceCredentials(secret, TENANT, "eda", { token: "t" });
    expect(() => openTrackTraceCredentials(secret, OTHER, "eda", sealed)).toThrow(
      TrackTraceCredentialsUnopenable,
    );
    expect(() => openTrackTraceCredentials(secret, TENANT, "tatmeen", sealed)).toThrow(
      TrackTraceCredentialsUnopenable,
    );
    expect(() => openTrackTraceCredentials(randomBytes(32), TENANT, "eda", sealed)).toThrow(
      TrackTraceCredentialsUnopenable,
    );
  });
});

describe("TRACK_TRACE_SECRET", () => {
  it("is required and refused when weak", () => {
    expect(resolveTrackTraceSecret({})).toMatchObject({ ok: false, refusal: "secret_absent" });
    expect(resolveTrackTraceSecret({ TRACK_TRACE_SECRET: "short" })).toMatchObject({
      ok: false,
      refusal: "secret_refused",
    });
    const ok = resolveTrackTraceSecret({ TRACK_TRACE_SECRET: randomBytes(32).toString("base64") });
    expect(ok.ok).toBe(true);
  });
});

describe("endpoints", () => {
  it("accepts https and loopback http only", () => {
    expect(isAcceptableTrackTraceEndpoint("https://rsd.sfda.gov.sa/ws")).toBe(true);
    expect(isAcceptableTrackTraceEndpoint("http://127.0.0.1:9000/x")).toBe(true);
    expect(isAcceptableTrackTraceEndpoint("http://example.com/x")).toBe(false);
    expect(isAcceptableTrackTraceEndpoint("not a url")).toBe(false);
  });
});
