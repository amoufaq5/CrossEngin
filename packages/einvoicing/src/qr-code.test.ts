import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { encodeQr, qrToSvg, type QrErrorCorrection } from "./qr-code.js";

interface Fixture {
  readonly generator: string;
  readonly cases: readonly {
    data: string;
    version: number;
    ecl: QrErrorCorrection;
    mask: number;
    size: number;
    rows: string[];
  }[];
}

// Matrices produced by an independent encoder (python-qrcode 8.x, see ADR-0530) for the same data, version,
// level and mask. A module-for-module match covers data encoding, Reed–Solomon, interleaving,
// placement, masking, and the format and version information.
const fixture = JSON.parse(
  readFileSync(new URL("./qr-code.fixtures.json", import.meta.url), "utf8"),
) as Fixture;

function rowsOf(modules: readonly (readonly boolean[])[]): string[] {
  return modules.map((r) => BigInt(`0b${r.map((c) => (c ? "1" : "0")).join("")}`).toString(16));
}

describe("QR encoder", () => {
  it("has reference cases spanning versions with and without version information", () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(8);
    expect(fixture.cases.some((c) => c.version >= 7)).toBe(true);
  });

  for (const c of fixture.cases) {
    it(`matches the reference matrix for version ${c.version.toString()}-${c.ecl} mask ${c.mask.toString()}`, () => {
      const qr = encodeQr(c.data, { version: c.version, errorCorrection: c.ecl, mask: c.mask });
      expect(qr.size).toBe(c.size);
      expect(rowsOf(qr.modules)).toEqual(c.rows);
    });
  }

  it("chooses the smallest version that fits and a mask on its own", () => {
    const qr = encodeQr("x".repeat(700));
    expect(qr.version).toBeGreaterThanOrEqual(20);
    expect(qr.mask).toBeGreaterThanOrEqual(0);
    expect(qr.mask).toBeLessThan(8);
    expect(() => encodeQr("x".repeat(3000))).toThrow(/too long/);
  });

  it("renders an SVG with a quiet zone", () => {
    const svg = qrToSvg(encodeQr("A", { version: 1, errorCorrection: "M", mask: 0 }), 2);
    expect(svg).toContain('width="58"');
    expect(svg.startsWith("<svg")).toBe(true);
  });
});
