import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { OPERATE_SERVER_VERSION } from "./version.js";

const readVersion = (relative: string): string =>
  (JSON.parse(readFileSync(new URL(relative, import.meta.url), "utf8")) as { version: string })
    .version;

describe("OPERATE_SERVER_VERSION", () => {
  it("is the repository root's version, which is where a release states it (ADR-0601)", () => {
    expect(OPERATE_SERVER_VERSION).toBe(readVersion("../../../package.json"));
  });

  it("is this package's version too, so the two package files cannot name two releases", () => {
    expect(OPERATE_SERVER_VERSION).toBe(readVersion("../package.json"));
  });

  it("is a real release, not the 0.0.0 placeholder a marketplace range would be compared against", () => {
    expect(OPERATE_SERVER_VERSION).toMatch(/^\d+\.\d+\.\d+/);
    expect(OPERATE_SERVER_VERSION).not.toBe("0.0.0");
  });

  it("is what the build stamps: the generator's --check agrees with the committed file", () => {
    const script = fileURLToPath(new URL("../scripts/stamp-version.mjs", import.meta.url));
    expect(() =>
      execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" }),
    ).not.toThrow();
  });

  it("is stamped before tsc on every build", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts["build"]).toMatch(/^node scripts\/stamp-version\.mjs && tsc$/);
  });

  it("is the only version literal the CLI entry point carries", () => {
    const bin = readFileSync(new URL("../bin/operate-server.ts", import.meta.url), "utf8");
    expect(bin).toContain("OPERATE_SERVER_VERSION");
    expect(bin).not.toMatch(/CLI_VERSION\s*=\s*"/);
  });
});
