import { EVALUATION_REASONS, type EvaluationReason } from "./evaluations.js";

/**
 * What produces a `FlagDecision` carrying a given reason.
 *
 * Until ADR-0489 every entry was `"none"`: nothing in the workspace evaluated a feature flag, and the
 * map carried two reserved producers (`stored_flags`, `declared_flags`) naming the two shapes the
 * repo had already chosen between elsewhere. The decision was taken — `evaluateFlag` in this package
 * is the evaluator, served over stored flags by `operate-server`'s `--flag-routes` — so the two
 * reserved values are gone rather than kept beside an answer (a judgement with no case left is not a
 * judgement, ADR-0375), and the second complete flag subsystem in `packages/deploy` was deleted.
 *
 * A **total** map over `EVALUATION_REASONS` rather than a predicate, so a new reason is a compile
 * error here instead of a reason that silently reads as produced. And the census is **tested against
 * the evaluator**, not asserted: `evaluate.test.ts` drives `evaluateFlag` through a scenario for every
 * reason and requires that the set it produces — with no segment source, which is every deployment —
 * is exactly the set mapped to `evaluate_flag`. So a reason here cannot claim a producer that does not
 * produce it, and a reason the evaluator starts producing cannot stay `"none"`.
 */
export type FlagEvaluationProducer = "none" | "evaluate_flag";

export const FLAG_EVALUATION_REASON_PRODUCERS: Readonly<
  Record<EvaluationReason, FlagEvaluationProducer>
> = Object.freeze({
  default_returned: "evaluate_flag",
  /**
   * Produced, and this is the entry that changes what a deployment does: the SLO loop's recorded
   * kill switch (ADR-0415) now withholds its flag wherever flags are evaluated.
   */
  kill_switch_active: "evaluate_flag",
  flag_not_found: "evaluate_flag",
  flag_archived: "evaluate_flag",
  flag_paused: "evaluate_flag",
  flag_disabled_for_environment: "evaluate_flag",
  specific_principal_match: "evaluate_flag",
  specific_tenant_match: "evaluate_flag",
  tenant_attribute_match: "evaluate_flag",
  principal_attribute_match: "evaluate_flag",
  percentage_bucket_match: "evaluate_flag",
  /**
   * `evaluateFlag` would produce it given a segment resolver, and there is no segment source: no
   * catalogued table holds a `Segment` and nothing declares one, so every deployment passes `null` and
   * a segment rule is inert as an inclusion and a refusal as an exclusion.
   */
  segment_match: "none",
  /**
   * Nothing in the workspace evaluates a predicate string, so a `custom_predicate` rule never matches;
   * as an exclusion it is refused (`exclusion_unevaluable`) rather than read as not applying.
   */
  custom_predicate_match: "none",
  exclusion_rule_hit: "evaluate_flag",
  fallthrough_to_default: "evaluate_flag",
  error_returned_default: "evaluate_flag",
  expired_returned_default: "evaluate_flag",
  all_users_match: "evaluate_flag",
  rollout_bucket_match: "evaluate_flag",
});

/** The reasons nothing in this workspace can produce, in `EVALUATION_REASONS` order. */
export const unproducibleEvaluationReasons = (): readonly EvaluationReason[] =>
  EVALUATION_REASONS.filter((r) => FLAG_EVALUATION_REASON_PRODUCERS[r] === "none");

/** Whether any reason has a producer — i.e. whether a flag is evaluated anywhere at all. */
export const flagEvaluationIsImplemented = (): boolean =>
  unproducibleEvaluationReasons().length !== EVALUATION_REASONS.length;
