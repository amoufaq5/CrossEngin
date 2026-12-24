import type { SloConfig, SloRegistrationConfig } from "./slo-config.js";

export interface SloRollbackDeclaration {
  readonly signal: "availability" | "latency";
  readonly sloId: string;
  readonly flagId: string;
}

export interface SloRollbackSurvey {
  readonly declarations: readonly SloRollbackDeclaration[];
  /** Whether a breach stores its kill switch (`--store pg`) or only plans it. */
  readonly persisted: boolean;
  /**
   * Whether this deployment applies a recorded kill switch to the flag it names.
   *
   * Per deployment, which is the answer this field's old comment said would be needed "once
   * enforcement exists" (ADR-0415): `evaluateFlag` applies an active switch wherever flags are
   * evaluated, and in this binary that is `--flag-routes`, reading the very table a persisted breach
   * writes (ADR-0489). So it is true exactly when the switch is stored **and** the evaluation route is
   * mounted; a switch that is only planned in memory is applied by nothing either way.
   */
  readonly killSwitchApplied: boolean;
}

/**
 * Every registration that declares a flag rollback, across both signals, in config order.
 *
 * Takes the merged config rather than a file, because a rollback reaches the engines by two routes —
 * `--slo-config`, and `--slo-defaults` with `--slo-defaults-override`'s `extraAvailability` /
 * `extraLatency`, which are the same registration schema — and a survey of one route would tell the
 * other's operator nothing.
 */
export function surveySloRollbacks(
  config: SloConfig,
  persisted: boolean,
  flagEvaluationMounted: boolean,
): SloRollbackSurvey {
  const of = (
    signal: SloRollbackDeclaration["signal"],
    regs: readonly SloRegistrationConfig[] | undefined,
  ): SloRollbackDeclaration[] =>
    (regs ?? []).flatMap((reg) =>
      reg.rollback === undefined
        ? []
        : [{ signal, sloId: reg.slo.id, flagId: reg.rollback.flagId }],
    );
  return {
    declarations: [...of("availability", config.availability), ...of("latency", config.latency)],
    persisted,
    killSwitchApplied: persisted && flagEvaluationMounted,
  };
}

/**
 * One `[slo]` line for a deployment whose registrations declare a rollback, or null when none does.
 *
 * Says what a breach does with the block and whether this deployment applies it, because the block
 * reads as a rollback and whether anything withholds the flag depends on `--flag-routes`. Names no flag an operator passed: the block arrives by either of
 * two routes. Silent when nothing declares one — a line on every deployment about a block nobody
 * wrote would be noise.
 */
export function formatSloRollbackSurvey(survey: SloRollbackSurvey): string | null {
  const { declarations } = survey;
  if (declarations.length === 0) return null;
  const named = declarations.map((d) => `${d.signal} ${d.sloId} → ${d.flagId}`).join(", ");
  const kept = survey.persisted
    ? "records a kill switch for that flag in meta.feature_flag_kill_switches"
    : "plans a kill switch for that flag and stores it nowhere (no --store pg)";
  const applied = survey.killSwitchApplied
    ? "While it is active, POST /v1/meta/flags/evaluate answers that flag's killed value with " +
      "reason kill_switch_active, until the switch is released or expires."
    : survey.persisted
      ? "This deployment evaluates no flags (--flag-routes is not mounted), so the switch is " +
        "recorded and nothing here withholds traffic on it."
      : "Nothing reads a switch that was never stored, so no traffic is withheld.";
  return (
    `[slo] ${String(declarations.length)} SLO registration(s) declare a flag rollback (${named}): ` +
    `a breach on one ${kept}. ${applied} A kill switch that cannot be planned or stored is given ` +
    "up, and costs neither the incident nor its page."
  );
}
