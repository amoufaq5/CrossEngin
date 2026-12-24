import { describe, expect, it } from "vitest";

import { ManifestSchema, type Manifest } from "@crossengin/kernel/manifest";

import { DESIGN_EXAMPLE_MANIFEST } from "./ai-design.js";
import {
  REVISION_REMOVAL_KINDS,
  buildRevisionUserPrompt,
  formatRevisionRemoval,
  parseRevisionBase,
  removalCorrectiveMessage,
  revisionBaseLimitChars,
  revisionFragmentFor,
  revisionRemovals,
} from "./design-revision.js";

const base: Manifest = ManifestSchema.parse(DESIGN_EXAMPLE_MANIFEST);

function edit(
  mutate: (m: Record<string, unknown> & { entities: Record<string, unknown>[] }) => void,
): Manifest {
  const clone = JSON.parse(JSON.stringify(DESIGN_EXAMPLE_MANIFEST)) as Record<string, unknown> & {
    entities: Record<string, unknown>[];
  };
  mutate(clone);
  return ManifestSchema.parse(clone);
}

describe("revisionRemovals", () => {
  it("finds nothing between a manifest and itself", () => {
    expect(revisionRemovals(base, base)).toEqual([]);
  });

  it("reports a removed entity once, and not its fields", () => {
    const next = edit((m) => {
      m.entities = m.entities.filter((e) => e["name"] !== "Customer");
    });
    expect(revisionRemovals(base, next)).toEqual([{ kind: "entity", name: "Customer" }]);
  });

  it("reports a renamed field as the removal of its old name", () => {
    const next = edit((m) => {
      const visit = m.entities.find((e) => e["name"] === "ServiceVisit") as {
        fields: { name: string }[];
      };
      const title = visit.fields.find((f) => f.name === "title");
      if (title !== undefined) title.name = "headline";
    });
    expect(revisionRemovals(base, next)).toEqual([{ kind: "field", name: "ServiceVisit.title" }]);
  });

  it("does not throw on a retyped field, which the kernel's entity diff refuses", () => {
    const next = edit((m) => {
      const visit = m.entities.find((e) => e["name"] === "ServiceVisit") as {
        fields: { name: string; type: unknown }[];
      };
      const title = visit.fields.find((f) => f.name === "title");
      if (title !== undefined) title.type = { kind: "long_text" };
    });
    expect(revisionRemovals(base, next)).toEqual([]);
  });

  it("reads fields as the served table has them: a field dropping the trait that supplies it is removed", () => {
    const next = edit((m) => {
      const customer = m.entities.find((e) => e["name"] === "Customer");
      if (customer !== undefined) customer["traits"] = [];
    });
    const removed = revisionRemovals(base, next).map(formatRevisionRemoval);
    // `auditable` contributes the four stamps, so losing it loses four columns.
    expect(removed).toEqual(
      expect.arrayContaining(["field Customer.created_at", "field Customer.updated_at"]),
    );
  });

  it("covers roles, workflows and views by key", () => {
    const next = edit((m) => {
      delete (m["roles"] as Record<string, unknown>)["app_user"];
      delete (m["workflows"] as Record<string, unknown>)["service_visit_lifecycle"];
      delete (m["views"] as Record<string, unknown>)["customer.list"];
    });
    const kinds = new Set(revisionRemovals(base, next).map((r) => r.kind));
    expect(kinds).toEqual(new Set(["role", "workflow", "view"]));
  });

  it("names every kind it can report", () => {
    expect([...REVISION_REMOVAL_KINDS]).toEqual(["entity", "field", "role", "workflow", "view"]);
  });
});

describe("the revision prompt and its bounds", () => {
  it("parses a stored base, and answers null for one the kernel no longer reads", () => {
    expect(parseRevisionBase(DESIGN_EXAMPLE_MANIFEST)?.meta.name).toBe("Field Service");
    expect(parseRevisionBase({ manifestVersion: "2.0" })).toBeNull();
  });

  it("bounds the base by the output budget, and never above the response cap", () => {
    expect(revisionBaseLimitChars(8192, 262_144)).toBe(28_672);
    expect(revisionBaseLimitChars(1_000_000, 262_144)).toBe(262_144);
  });

  it("states the removal rule the person chose", () => {
    const strict = buildRevisionUserPrompt({
      instruction: "x",
      previousJson: "{}",
      allowRemovals: false,
    });
    const loose = buildRevisionUserPrompt({
      instruction: "x",
      previousJson: "{}",
      allowRemovals: true,
    });
    expect(strict).toContain("Do NOT remove or rename");
    expect(loose).not.toContain("Do NOT remove or rename");
    expect(loose).toContain("remove nothing else");
  });

  it("lists every removal in the corrective message", () => {
    const msg = removalCorrectiveMessage([
      { kind: "entity", name: "Customer" },
      { kind: "field", name: "ServiceVisit.title" },
    ]);
    expect(msg).toContain("- entity Customer");
    expect(msg).toContain("- field ServiceVisit.title");
  });
});

describe("revisionFragmentFor", () => {
  const id = "00000000-0000-4000-8000-0000000000b1";

  it("says the base is gone rather than guessing what was removed", () => {
    expect(revisionFragmentFor(id, null, DESIGN_EXAMPLE_MANIFEST)).toEqual({
      revisesId: id,
      base: null,
      removed: null,
    });
  });

  it("reports the removals between the base and the proposal", () => {
    const next = edit((m) => {
      m.entities = m.entities.filter((e) => e["name"] !== "Customer");
    }) as unknown as Record<string, unknown>;
    const fragment = revisionFragmentFor(
      id,
      { id, name: "Field Service", status: "active", manifest: DESIGN_EXAMPLE_MANIFEST },
      next,
    );
    expect(fragment.base).toEqual({ id, name: "Field Service", status: "active" });
    expect(fragment.removed).toEqual([{ kind: "entity", name: "Customer" }]);
  });

  it("answers removed: null when a side no longer parses", () => {
    const fragment = revisionFragmentFor(
      id,
      { id, name: "x", status: "draft", manifest: { manifestVersion: "2.0" } },
      DESIGN_EXAMPLE_MANIFEST,
    );
    expect(fragment.removed).toBeNull();
  });
});
