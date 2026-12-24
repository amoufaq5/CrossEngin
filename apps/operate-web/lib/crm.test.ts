import { describe, expect, it } from "vitest";

import {
  activityLinkFor,
  activityLinksFrom,
  decideMove,
  groupIntoColumns,
  localInputToIso,
  moveTargets,
} from "@/lib/crm";
import type { UiBoardSchema, UiEntitySchema, UiSchema } from "@/lib/schema";

const t = (name: string, from: string[], to: string, roles: string[]) => ({
  name,
  label: name,
  operationId: `opportunity.${name}`,
  stateField: "stage",
  from,
  to,
  roles,
});

const entity = {
  name: "Opportunity",
  slug: "opportunities",
  label: "Opportunities",
  singular: "Opportunity",
  module: "Sales & CRM",
  access: { list: [], read: [], create: [], update: [], delete: [] },
  fields: [],
  listColumns: [],
  sortableFields: [],
  filterableFields: [],
  searchableFields: [],
  stateField: "stage",
  transitions: [
    t("advance", ["prospecting"], "proposal", ["sales_rep"]),
    t("win", ["proposal"], "won", ["sales_manager"]),
    t("reopen", ["won"], "proposal", ["sales_rep"]),
  ],
  operationIds: { list: "", read: "", create: "", update: "", delete: "" },
} as unknown as UiEntitySchema;

const board: UiBoardSchema = {
  key: "opportunity.pipeline",
  label: "Pipeline",
  stateField: "stage",
  columns: [
    { state: "prospecting", label: "Prospecting" },
    { state: "proposal", label: "Proposal" },
    { state: "won", label: "Won" },
  ],
  cardFields: ["name"],
  transitions: ["advance", "win"],
};

describe("the pipeline board (ADR-0565)", () => {
  it("groups records by column and counts those in no column", () => {
    const g = groupIntoColumns(board, [
      { stage: "won" },
      { stage: "proposal" },
      { stage: "lost" },
      { stage: "won" },
    ]);
    expect(g.columns.get("won")?.length).toBe(2);
    expect(g.columns.get("prospecting")).toEqual([]);
    expect(g.outside).toBe(1);
  });

  it("finds the transition between two columns that the viewer may run", () => {
    expect(decideMove(entity, board, "prospecting", "proposal", ["sales_rep"])).toMatchObject({
      kind: "transition",
      transition: { name: "advance" },
    });
    expect(decideMove(entity, board, "proposal", "proposal", ["sales_rep"]).kind).toBe("same");
  });

  it("says when the viewer's roles may not make the move, and when nothing makes it", () => {
    expect(decideMove(entity, board, "proposal", "won", ["sales_rep"]).kind).toBe("not_permitted");
    expect(decideMove(entity, board, "prospecting", "won", ["sales_manager"]).kind).toBe("no_path");
  });

  it("does not offer a transition the board leaves out, though the lifecycle declares it", () => {
    expect(decideMove(entity, board, "won", "proposal", ["sales_rep"]).kind).toBe("no_path");
    expect(moveTargets(entity, board, "won", ["sales_rep"])).toEqual([]);
    expect(moveTargets(entity, board, "proposal", ["sales_manager"])).toEqual(["won"]);
  });
});

describe("activity links", () => {
  it("logs an activity on a quote against its account and opportunity too", () => {
    expect(activityLinksFrom("Quote", "q1", { account_id: "a1", opportunity_id: "o1" })).toEqual({
      quote_id: "q1",
      account_id: "a1",
      opportunity_id: "o1",
    });
    expect(activityLinksFrom("Lead", "l1", { account_id: "a1" })).toEqual({ lead_id: "l1" });
  });

  it("finds the link field only when the deployment serves Activity with it", () => {
    const activity = {
      ...entity,
      name: "Activity",
      fields: [{ name: "lead_id" }],
    } as unknown as UiEntitySchema;
    const schema = { entities: [activity] } as unknown as UiSchema;
    expect(activityLinkFor(schema, "Lead")?.field).toBe("lead_id");
    expect(activityLinkFor(schema, "Contact")).toBeNull();
    expect(activityLinkFor(schema, "Invoice")).toBeNull();
  });

  it("reads a datetime-local value as an instant, and nothing else", () => {
    expect(localInputToIso("2026-12-13T09:30")).toMatch(/^2026-12-1[34]T\d{2}:30:00\.000Z$/);
    expect(localInputToIso("")).toBeNull();
    expect(localInputToIso("tomorrow")).toBeNull();
  });
});
