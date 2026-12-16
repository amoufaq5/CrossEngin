import { describe, expect, it } from "vitest";

import { FLAG_EVALUATION_REASON_PRODUCERS } from "@crossengin/feature-flags";

import { KILL_SWITCH_ENFORCEMENT_GAP } from "./subsystem-survey.js";

describe("KILL_SWITCH_ENFORCEMENT_GAP", () => {
  it("states the switch is recorded and applied, and names both halves", () => {
    expect(KILL_SWITCH_ENFORCEMENT_GAP.recorded).toBe(true);
    expect(KILL_SWITCH_ENFORCEMENT_GAP.enforced).toBe(true);
    expect(KILL_SWITCH_ENFORCEMENT_GAP.enforcedBy).toContain("evaluateFlag");
    expect(KILL_SWITCH_ENFORCEMENT_GAP.enforcedBy).toContain("--flag-routes");
  });

  // The constant and the producer census must agree: `enforced` is true exactly when something
  // produces `kill_switch_active`.
  it("agrees with the producer census for kill_switch_active", () => {
    expect(FLAG_EVALUATION_REASON_PRODUCERS.kill_switch_active !== "none").toBe(
      KILL_SWITCH_ENFORCEMENT_GAP.enforced,
    );
  });

  it("is frozen", () => {
    expect(Object.isFrozen(KILL_SWITCH_ENFORCEMENT_GAP)).toBe(true);
  });
});
