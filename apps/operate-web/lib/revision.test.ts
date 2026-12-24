import { describe, expect, it } from "vitest";

import { revisionStanding } from "./revision";

const base = { id: "b1", name: "Field Service", status: "active" };

describe("revisionStanding (ADR-0493)", () => {
  it("says the base is gone rather than that nothing was removed", () => {
    expect(revisionStanding({ revisesId: "b1", base: null, removed: null })).toEqual({
      kind: "base_gone",
    });
  });

  it("keeps 'could not compare' apart from 'removes nothing'", () => {
    expect(revisionStanding({ revisesId: "b1", base, removed: null }).kind).toBe("not_compared");
    expect(revisionStanding({ revisesId: "b1", base, removed: [] }).kind).toBe("removes_nothing");
  });

  it("lists each removal by kind and name", () => {
    expect(
      revisionStanding({
        revisesId: "b1",
        base,
        removed: [
          { kind: "entity", name: "Customer" },
          { kind: "field", name: "ServiceVisit.quoted_price" },
        ],
      }),
    ).toEqual({
      kind: "removes",
      baseName: "Field Service",
      lines: ["entity Customer", "field ServiceVisit.quoted_price"],
    });
  });
});
