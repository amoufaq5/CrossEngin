import type { Manifest } from "@crossengin/kernel/manifest";
import { describe, expect, it } from "vitest";

import { manifestScopedEffect, resolveManifestScopedEffects } from "./manifest-scoped-effect.js";
import type { WriteEffect } from "./write-effects.js";

const m = (slug: string): Manifest => ({ meta: { slug } }) as unknown as Manifest;

describe("manifest-scoped write effects (ADR-0543)", () => {
  const plain: WriteEffect = async () => undefined;
  const wanted: WriteEffect = async () => undefined;
  const scoped = manifestScopedEffect((manifest) =>
    (manifest.meta as { slug: string }).slug === "pharma" ? wanted : null,
  );

  it("keeps plain effects and serves a scoped one only to the manifest that wants it", () => {
    expect(resolveManifestScopedEffects([plain, scoped], m("pharma"))).toEqual([plain, wanted]);
    expect(resolveManifestScopedEffects([plain, scoped], m("core"))).toEqual([plain]);
  });

  it("refuses to run unresolved", async () => {
    await expect(scoped({} as never)).rejects.toThrow(/without being resolved/);
  });
});
