import { ERASURE_RETENTION_OBLIGATIONS } from "@crossengin/types/meta-schema";
import {
  erasureCascadeConflicts,
  subjectErasureEntities,
  validateErasureDeclarations,
} from "@crossengin/kernel/manifest";
import { RETENTION_OBLIGATIONS } from "@crossengin/tenant-lifecycle";
import { describe, expect, it } from "vitest";

import { BUILTIN_PACK_NAMES, loadBuiltinPack } from "./manifest-source.js";

// ADR-0615: every built-in pack, as this server serves it (resolved through its lineage), says what
// a per-person erasure does to each entity a person's records can live in. An entity the erasure
// reaches as the person's own and that declares nothing refuses every erasure that touches it, so a
// pack shipping one would ship an Article 17 right that cannot be answered.

describe("built-in packs declare what erasure does (ADR-0615)", () => {
  for (const name of BUILTIN_PACK_NAMES) {
    it(`${name}: every entity a person's records live in declares its erasure, coherently`, async () => {
      const manifest = await loadBuiltinPack(name);
      const reached = subjectErasureEntities(manifest);
      expect(reached.length).toBeGreaterThan(0);
      const byName = new Map((manifest.entities ?? []).map((e) => [e.name, e] as const));
      const undeclared = reached.filter((e) => byName.get(e)?.erasure === undefined);
      expect(undeclared).toEqual([]);
      for (const e of reached)
        expect(byName.get(e)?.erasure?.reason.length ?? 0).toBeGreaterThan(0);
      expect(erasureCascadeConflicts(manifest)).toEqual([]);
      expect(() => validateErasureDeclarations(manifest)).not.toThrow();
    });
  }

  it("names exactly the retention obligations the tombstone vocabulary names, less none", () => {
    // The manifest's list lives in `@crossengin/types`, below the tenant-lifecycle contract, so the two
    // are compared here rather than one importing the other.
    expect([...ERASURE_RETENTION_OBLIGATIONS].sort()).toEqual(
      RETENTION_OBLIGATIONS.filter((o) => o !== "none").sort(),
    );
  });
});
