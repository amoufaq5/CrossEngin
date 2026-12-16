import { describe, expect, it } from "vitest";

import { EVALUATION_REASONS, type EvaluationReason } from "./evaluations.js";
import {
  FLAG_EVALUATION_REASON_PRODUCERS,
  flagEvaluationIsImplemented,
  unproducibleEvaluationReasons,
  type FlagEvaluationProducer,
} from "./producers.js";

describe("FLAG_EVALUATION_REASON_PRODUCERS", () => {
  it("is total over EVALUATION_REASONS", () => {
    expect(Object.keys(FLAG_EVALUATION_REASON_PRODUCERS).sort()).toEqual(
      [...EVALUATION_REASONS].sort(),
    );
  });

  it("names no key EVALUATION_REASONS does not declare", () => {
    const declared = new Set<string>(EVALUATION_REASONS);
    for (const key of Object.keys(FLAG_EVALUATION_REASON_PRODUCERS)) {
      expect(declared.has(key)).toBe(true);
    }
  });

  it("holds only values the producer union permits", () => {
    const permitted: ReadonlySet<FlagEvaluationProducer> = new Set<FlagEvaluationProducer>([
      "none",
      "evaluate_flag",
    ]);
    for (const reason of EVALUATION_REASONS) {
      expect(permitted.has(FLAG_EVALUATION_REASON_PRODUCERS[reason])).toBe(true);
    }
  });

  it("is frozen, so a reader cannot be handed a mutated map", () => {
    expect(Object.isFrozen(FLAG_EVALUATION_REASON_PRODUCERS)).toBe(true);
  });

  // Which reasons are produced is tested against the evaluator itself in `evaluate.test.ts`; this
  // pins only that the two unproducible reasons are the two with no source in any deployment.
  it("reports exactly the segment and predicate reasons unproducible", () => {
    expect(unproducibleEvaluationReasons()).toEqual(["segment_match", "custom_predicate_match"]);
    expect(flagEvaluationIsImplemented()).toBe(true);
  });

  it("derives the unproducible list from the map rather than restating it", () => {
    const fromMap = EVALUATION_REASONS.filter(
      (r: EvaluationReason) => FLAG_EVALUATION_REASON_PRODUCERS[r] === "none",
    );
    expect(unproducibleEvaluationReasons()).toEqual(fromMap);
  });

  it("covers the nineteen reasons the catalog's CHECK constrains", () => {
    expect(EVALUATION_REASONS).toHaveLength(19);
    expect(Object.keys(FLAG_EVALUATION_REASON_PRODUCERS)).toHaveLength(19);
  });
});
