import { describe, expect, it } from "vitest";

import {
  credentialsFromEnv,
  parseTrackTraceArgs,
  trackTraceCommand,
  TrackTraceCommandUsage,
} from "./track-trace-command.js";

const T = "11111111-1111-4111-8111-111111111111";

describe("operate-server track-trace", () => {
  it("parses a connection and refuses what it cannot use", () => {
    const o = parseTrackTraceArgs([
      "connect",
      "--tenant",
      T,
      "--authority",
      "eda",
      "--environment",
      "test",
      "--endpoint",
      "https://eda.example/epcis",
      "--sender-gln",
      "6291100000098",
    ]);
    expect(o).toMatchObject({ action: "connect", authority: "eda", environment: "test" });
    expect(() => parseTrackTraceArgs(["connect", "--tenant", T, "--authority", "eda"])).toThrow(
      /connect needs/,
    );
    expect(() =>
      parseTrackTraceArgs([
        "connect",
        "--tenant",
        T,
        "--authority",
        "fda",
        "--environment",
        "test",
        "--endpoint",
        "https://x",
        "--sender-gln",
        "6291100000098",
      ]),
    ).toThrow(TrackTraceCommandUsage);
    expect(() =>
      parseTrackTraceArgs([
        "connect",
        "--tenant",
        T,
        "--authority",
        "eda",
        "--environment",
        "test",
        "--endpoint",
        "http://eda.example",
        "--sender-gln",
        "6291100000098",
      ]),
    ).toThrow(/https/);
    expect(() => parseTrackTraceArgs(["status", "--tenant", T, "--password", "x"])).toThrow(
      /unknown argument/,
    );
    expect(() => parseTrackTraceArgs(["disable", "--tenant", T])).toThrow(/--authority/);
  });

  it("takes each authority's credentials from the environment only, and names what is missing", () => {
    expect(
      credentialsFromEnv("rsd", { TRACK_TRACE_USERNAME: "u", TRACK_TRACE_PASSWORD: "p" }),
    ).toEqual({ ok: true, credentials: { username: "u", password: "p" } });
    expect(credentialsFromEnv("rsd", { TRACK_TRACE_USERNAME: "u" })).toEqual({
      ok: false,
      missing: ["TRACK_TRACE_PASSWORD"],
    });
    expect(credentialsFromEnv("eda", {})).toEqual({ ok: false, missing: ["TRACK_TRACE_TOKEN"] });
    expect(credentialsFromEnv("tatmeen", { TRACK_TRACE_API_KEY: "k" })).toEqual({
      ok: true,
      credentials: { apiKey: "k" },
    });
    expect(
      credentialsFromEnv("tatmeen", { TRACK_TRACE_API_KEY: "k", TRACK_TRACE_USERNAME: "u" }),
    ).toEqual({ ok: false, missing: ["TRACK_TRACE_PASSWORD"] });
  });

  it("exits 2 without a secret and never opens a connection", async () => {
    let connected = false;
    const err: string[] = [];
    const code = await trackTraceCommand(["status", "--tenant", T], {
      env: {},
      stdout: () => undefined,
      stderr: (t) => err.push(t),
      connect: () => {
        connected = true;
        throw new Error("unreachable");
      },
    });
    expect(code).toBe(2);
    expect(connected).toBe(false);
    expect(err.join("")).toContain("TRACK_TRACE_SECRET");
  });

  it("prints help naming every credential variable and saying the transports are unverified", async () => {
    let out = "";
    expect(
      await trackTraceCommand(["--help"], {
        env: {},
        stdout: (t) => (out += t),
        stderr: () => undefined,
      }),
    ).toBe(0);
    for (const v of [
      "TRACK_TRACE_USERNAME",
      "TRACK_TRACE_PASSWORD",
      "TRACK_TRACE_API_KEY",
      "TRACK_TRACE_TOKEN",
      "TRACK_TRACE_SECRET",
    ])
      expect(out).toContain(v);
    expect(out).toContain("None of the three reference transports has been verified");
  });
});
