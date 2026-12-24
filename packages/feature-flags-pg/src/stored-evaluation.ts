import {
  evaluateFlag,
  type FlagDecision,
  type FlagDefinition,
  type FlagEvaluationContext,
  type FlagInputFault,
  type KillSwitch,
  type TargetingRule,
} from "@crossengin/feature-flags";

import { FlagRowUnreadableError, type PostgresFeatureFlagStore } from "./flag-store.js";
import type { PostgresKillSwitchStore } from "./kill-switch-store.js";
import {
  TargetingRuleSetTooLargeError,
  TargetingRulesUnresolvedError,
  type PostgresTargetingRuleStore,
} from "./targeting-rule-store.js";

/**
 * The three reads an evaluation makes, held together so a caller cannot hand it two of them.
 *
 * Narrowed to the one method each store contributes, so a route can hold the wider store and a test
 * can supply a model of exactly what an evaluation consults.
 */
export interface StoredFlagSource {
  readonly flags: Pick<PostgresFeatureFlagStore, "loadByKey">;
  readonly rules: Pick<PostgresTargetingRuleStore, "loadFor">;
  readonly killSwitches: Pick<PostgresKillSwitchStore, "listActiveForFlag">;
}

/**
 * The most active switches one evaluation reads for a flag. One is enough to kill it; the ceiling
 * only bounds the read, and a flag past it is still killed by whichever switch came back.
 */
export const KILL_SWITCHES_READ_PER_FLAG = 100;

/**
 * Evaluates one flag key from the database, in the caller's tenant scope (ADR-0489).
 *
 * Every read is the store's **inclusive** read — a tenant evaluates its own flags and the
 * platform's, with each switch and rule in that same scope — and `evaluateFlag` re-checks scope as
 * the second belt.
 *
 * Two kinds of failure, and they go opposite ways on purpose. A row the contract **refuses** is a
 * fact about one flag, so it becomes that flag's `error_returned_default` (an unreadable switch is
 * not read as *no switch*, which would serve a flag somebody killed). A failure to **reach** the
 * database at all is thrown, because nothing was established about any flag and the caller — a
 * route answering for many keys — has to say so for the whole request (ADR-0334's 503 against 403).
 */
export async function evaluateStoredFlag(
  source: StoredFlagSource,
  key: string,
  context: FlagEvaluationContext,
  now: Date,
): Promise<FlagDecision> {
  const tenantId = context.tenantId;
  let flag: FlagDefinition | null | FlagInputFault;
  try {
    flag = await source.flags.loadByKey(key, tenantId);
  } catch (err) {
    if (!(err instanceof FlagRowUnreadableError)) throw err;
    flag = {
      fault: "flag_unreadable",
      detail: "the stored flag row does not satisfy its contract",
    };
  }

  let killSwitches: readonly KillSwitch[] | FlagInputFault = [];
  let rules: readonly TargetingRule[] | FlagInputFault = [];
  if (flag !== null && !("fault" in flag)) {
    const read = await source.killSwitches.listActiveForFlag(
      flag.id,
      KILL_SWITCHES_READ_PER_FLAG,
      tenantId,
    );
    killSwitches =
      read.unreadable.length > 0
        ? {
            fault: "kill_switch_unreadable",
            detail: `${String(read.unreadable.length)} active kill switch row(s) for this flag do not satisfy the contract`,
          }
        : read.records;
    try {
      rules = (await source.rules.loadFor(flag, tenantId)).rules;
    } catch (err) {
      if (err instanceof TargetingRulesUnresolvedError) {
        rules = {
          fault: "targeting_unresolved",
          detail: `the flag's targeting does not resolve: ${err.findings
            .map((f) => f.defect)
            .join(", ")}`,
        };
      } else if (err instanceof TargetingRuleSetTooLargeError) {
        rules = {
          fault: "targeting_too_large",
          detail: "the flag holds more rules than one read takes",
        };
      } else {
        throw err;
      }
    }
  }
  return evaluateFlag({ key, flag }, context, { rules, killSwitches, now, segmentResolver: null });
}
