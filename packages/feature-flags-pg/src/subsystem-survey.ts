/**
 * Whether a kill switch the SLO loop records changes what a deployment serves.
 *
 * Until ADR-0489 it did not: `observability-runtime`'s enforcement planner wrote a `KillSwitch` row
 * on a breach with a declared rollback, and nothing read it back to withhold a flag, because nothing
 * evaluated a flag at all. `evaluateFlag` (`@crossengin/feature-flags`) now answers an active switch
 * in scope with its overridden value and `kill_switch_active`, ahead of every other rule, and
 * `evaluateStoredFlag` reads the switches from the same table the SLO loop writes.
 *
 * `enforced` is a fact about the **workspace** — there is an evaluator — and not about a deployment:
 * a deployment applies a switch only where it serves evaluations, which in this binary is
 * `operate-server --flag-routes`. That per-deployment sentence is operate-server's `[slo]` rollback
 * line, which reads whether the routes are mounted rather than this constant.
 *
 * This file used to declare `PostgresFeatureFlagStore` and `PostgresTargetingRuleStore` callerless,
 * with a survey of the subsystem's three absences (`no_evaluator`, `no_flag_source`,
 * `kill_switch_unenforced`). All three stores are constructed now and all three absences are
 * retired, so the declarations and the survey were deleted rather than kept with nothing to say
 * (ADR-0375): a declaration list with no member is a fence over nothing.
 */
export const KILL_SWITCH_ENFORCEMENT_GAP = Object.freeze({
  recorded: true,
  enforced: true,
  recordedBy:
    "observability-runtime-pg: buildPersistentSloEnforcementEngine, buildPersistentLatencySloEngine",
  enforcedBy:
    "@crossengin/feature-flags evaluateFlag, served by operate-server --flag-routes " +
    "(POST /v1/meta/flags/evaluate) through evaluateStoredFlag",
  detail:
    "An SLO breach writes a KillSwitch naming a flagId, and an evaluation of that flag answers the " +
    "switch's overridden value with reason kill_switch_active until the switch is released or " +
    "expires — wherever flags are evaluated, which is only a deployment mounting --flag-routes.",
} as const);
