import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { OPERATE_SERVER_VERSION } from "./version.js";

describe("OPERATE_SERVER_VERSION", () => {
  it("is package.json's version, so --version and the metrics surface report the same thing", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version: string;
    };
    expect(OPERATE_SERVER_VERSION).toBe(pkg.version);
  });

  it("is the only version literal the CLI entry point carries", () => {
    const bin = readFileSync(new URL("../bin/operate-server.ts", import.meta.url), "utf8");
    expect(bin).toContain("OPERATE_SERVER_VERSION");
    expect(bin).not.toMatch(/CLI_VERSION\s*=\s*"/);
  });
});
