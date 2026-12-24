import { describe, expect, it } from "vitest";

import { JOB_QUEUE_VISIBILITY } from "./job-claim.js";
import { WORKFLOW_ENGINE_UNREACHABLE_REASONS, formatWorkflowEngineReach } from "./engine-reach.js";

describe("formatWorkflowEngineReach", () => {
  it("says what mounted the engine and that nothing creates an instance", () => {
    const lines = formatWorkflowEngineReach({
      cancellationRoute: true,
      workers: true,
      eventsVisibility: "visible",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe("info");
    expect(lines[0]!.line).toContain("the cancellation route and the worker fleet");
    expect(lines[0]!.line).toContain(
      "no route publishes a definition, starts an instance or submits a signal",
    );
  });

  it("does not warn about a confined connection, which reads as each instance's tenant (ADR-0611)", () => {
    const lines = formatWorkflowEngineReach({
      cancellationRoute: true,
      workers: false,
      eventsVisibility: "confined_by_rls",
    });
    expect(lines.map((l) => l.level)).toEqual(["info"]);
  });

  it("answers for every visibility, warning on a table with no row security or none at all", () => {
    for (const v of JOB_QUEUE_VISIBILITY) {
      const lines = formatWorkflowEngineReach({
        cancellationRoute: false,
        workers: true,
        eventsVisibility: v,
      });
      expect(lines.length).toBe(v === "visible" || v === "confined_by_rls" ? 1 : 2);
    }
  });

  it("asserts nothing about visibility it was not asked", () => {
    expect(
      formatWorkflowEngineReach({
        cancellationRoute: true,
        workers: false,
        eventsVisibility: null,
      }),
    ).toHaveLength(1);
  });

  it("states the one reason left, a fact about the binary rather than a missing feature flag", () => {
    expect(WORKFLOW_ENGINE_UNREACHABLE_REASONS).toEqual(["definitions_load_at_boot"]);
  });
});
