import { describe, expect, it } from "vitest";

import {
  assignmentConsequences,
  describeChange,
  describeStatus,
  REMOVAL_CONSEQUENCES,
  type AssignmentView,
} from "./industry-packs";

const retail = {
  pack: "erp-retail",
  slug: "operate-erp/retail",
  addedEntities: ["Product", "Store", "OrderLine"],
  overriddenEntities: ["SalesOrder"],
  addedRoles: ["retail_admin", "cashier"],
};

describe("assignmentConsequences", () => {
  it("names what the company gains and what the assignment is refused over", () => {
    const lines = assignmentConsequences(retail);
    expect(lines[0]).toContain("Product, Store, OrderLine");
    expect(lines.join(" ")).toContain("retail_admin, cashier");
    expect(lines.join(" ")).toMatch(/SalesOrder.*refused while the company holds records/);
    expect(lines.at(-1)).toContain("core entities are kept");
  });

  it("says nothing about a redefined entity when the pack redefines none", () => {
    const lines = assignmentConsequences({ ...retail, overriddenEntities: [] });
    expect(lines.join(" ")).not.toContain("refused");
  });
});

describe("describeStatus", () => {
  const served = (over: Partial<AssignmentView["served"]> = {}) => ({
    pack: "erp-retail",
    slug: "operate-erp/retail",
    readOnlyEntities: [],
    ...over,
  });

  it("reads a company with no row, and a removed one, as served ERP Core", () => {
    expect(describeStatus({ assignment: null, served: served({ pack: null }) })).toMatch(
      /ERP Core/,
    );
    expect(
      describeStatus({
        assignment: { pack: "erp-retail", status: "removed", source: "operator", updatedAt: "x" },
        served: served({ pack: null }),
      }),
    ).toMatch(/ERP Core/);
  });

  it("names the read-only entities of a lapsed pack", () => {
    const s = describeStatus({
      assignment: { pack: "erp-retail", status: "lapsed", source: "billing", updatedAt: "x" },
      served: served({ readOnlyEntities: ["OrderLine", "Product"] }),
    });
    expect(s).toContain("lapsed");
    expect(s).toContain("OrderLine, Product");
  });

  it("says who assigned an active pack", () => {
    const s = describeStatus({
      assignment: { pack: "erp-retail", status: "active", source: "billing", updatedAt: "x" },
      served: served(),
    });
    expect(s).toContain("assigned by billing");
  });
});

describe("describeChange", () => {
  it("names the held records when a removal lapsed rather than detached", () => {
    const s = describeChange({
      outcome: "retained_read_only",
      assignment: { pack: "erp-retail", status: "lapsed", source: "operator", updatedAt: "x" },
      served: { pack: "erp-retail", slug: "operate-erp/retail", readOnlyEntities: ["Product"] },
      held: { Product: 3 },
    });
    expect(s).toContain("Product (3)");
    expect(s).toContain("refused");
  });

  it("covers both removal outcomes in the confirmation before either happens", () => {
    expect(REMOVAL_CONSEQUENCES.join(" ")).toContain("served ERP Core");
    expect(REMOVAL_CONSEQUENCES.join(" ")).toContain("Nothing is deleted");
  });
});
