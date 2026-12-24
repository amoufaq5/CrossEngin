// The company's module subscription, as returned by GET /v1/meta/billing (ADR-0525). The route is
// registered only under --module-billing, so a deployment without it answers 404 and the page shows
// nothing of this; every sentence below is a pure function so it can be tested without a browser.

import { tr } from "@/lib/i18n";

export interface ModuleBillingLine {
  readonly module: string | null;
  readonly name: string;
  readonly band: string | null;
  readonly interval: "month" | "year" | null;
  readonly maxUsers: number | null;
  /** True for the modules whose users this ERP counts (ERP Core and the industry pack). */
  readonly countedHere: boolean;
  readonly users: number | null;
  readonly overBand: boolean;
  readonly currentPeriodEnd: string | null;
  /** The pack an industry-pack line sells (ADR-0527); null on other lines, absent from an older server. */
  readonly pack?: string | null;
}

/**
 * The sentence under an industry-pack line: which pack the line switches on, and that the pack's
 * users are the ERP's own, so it moves band with ERP Core. Null for every other line.
 */
export function industryPackLineSentence(line: ModuleBillingLine): string | null {
  if (line.module !== "erp_industry_pack") return null;
  const band = tr("moduleBilling.countedWithErpCore");
  if (line.pack === undefined) return band;
  if (line.pack === null) {
    return tr("moduleBilling.lineNamesNoPack", { band });
  }
  return tr("moduleBilling.switchesOnPack", { pack: line.pack, band });
}

export interface ModuleBillingSummary {
  readonly status: string | null;
  readonly access: "full" | "read_only" | "blocked";
  readonly lapsedAt: string | null;
  readonly graceEndsAt: string | null;
  readonly trialEnd: string | null;
  readonly currentPeriodEnd: string | null;
  readonly modulePriced: boolean;
  readonly modules: readonly ModuleBillingLine[];
  readonly activeUsers: number;
  readonly ai: {
    readonly byok: boolean;
    readonly allowanceUsd: number;
    readonly usedUsd: number;
    readonly overageBilledUsd: number;
    readonly ceilingUsd: number | null;
    readonly billsOverage: boolean;
    readonly markup: number;
  };
  readonly trialStart: {
    readonly status: string;
    readonly attempts: number;
    readonly lastError: string | null;
    readonly nextAttemptAt: string | null;
  } | null;
}

export function bandLabel(band: string | null, maxUsers: number | null): string {
  if (band === null) return tr("moduleBilling.noBand");
  if (band === "quoted") return tr("moduleBilling.quotedPlan");
  return maxUsers !== null ? tr("moduleBilling.upToUsers", { count: maxUsers }) : band;
}

export function intervalLabel(interval: "month" | "year" | null): string {
  if (interval === "year") return tr("moduleBilling.billedYearly");
  if (interval === "month") return tr("moduleBilling.billedMonthly");
  return "";
}

/** "11 of 10 users" for a counted line, or the sentence for a module this ERP does not count. */
export function userCountLabel(line: ModuleBillingLine): string {
  if (!line.countedHere || line.users === null) return tr("moduleBilling.usersCountedElsewhere");
  return line.maxUsers === null
    ? tr("moduleBilling.activeUsers", { count: line.users })
    : tr("moduleBilling.usersOfCap", { count: line.users, cap: line.maxUsers });
}

/** What the over-band state means, which differs on a trial (no card, so nothing moves). */
export function overBandSentence(line: ModuleBillingLine, status: string | null): string | null {
  if (!line.overBand) return null;
  if (status === "trialing") {
    return tr("moduleBilling.overTrialCap");
  }
  if (line.band === "u200" || line.band === "quoted") {
    return tr("moduleBilling.overLargestBand");
  }
  return tr("moduleBilling.overBand");
}

export function formatDate(iso: string | null): string {
  if (iso === null) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toISOString().slice(0, 10);
}

/** The access sentence for a lapsed company, or null when access is full. */
export function accessSentence(
  s: Pick<ModuleBillingSummary, "access" | "status" | "graceEndsAt">,
): string | null {
  if (s.access === "full") return null;
  if (s.access === "read_only") {
    return tr("moduleBilling.readOnlyUntil", {
      status: s.status ?? tr("moduleBilling.notActive"),
      until: formatDate(s.graceEndsAt),
    });
  }
  return tr("moduleBilling.readOnlyEnded", { status: s.status ?? tr("moduleBilling.notActive") });
}

export function usd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

/** The AI line: allowance used, what happens past it, or why there is none. */
export function aiSentence(ai: ModuleBillingSummary["ai"], status: string | null): string {
  if (ai.byok) return tr("moduleBilling.aiByok");
  const used = tr("moduleBilling.aiUsed", {
    used: usd(ai.usedUsd),
    allowance: usd(ai.allowanceUsd),
  });
  if (status === "trialing") return tr("moduleBilling.aiTrialStops", { used });
  if (!ai.billsOverage) return tr("moduleBilling.aiUsedSentence", { used });
  const pct = Math.round(ai.markup * 100);
  const ceiling =
    ai.ceilingUsd !== null ? tr("moduleBilling.aiCeiling", { ceiling: usd(ai.ceilingUsd) }) : "";
  const billed =
    ai.overageBilledUsd > 0
      ? tr("moduleBilling.aiBilledSoFar", { billed: usd(ai.overageBilledUsd) })
      : "";
  return tr("moduleBilling.aiOverage", { used, pct: pct.toString(), ceiling, billed });
}

/** The trial row's sentence when the trial has not started yet, or null. */
export function trialStartSentence(t: ModuleBillingSummary["trialStart"]): string | null {
  if (t === null || t.status === "started") return null;
  const when =
    t.nextAttemptAt !== null
      ? tr("moduleBilling.nextTry", { at: formatDate(t.nextAttemptAt) })
      : "";
  return tr("moduleBilling.trialNotStarted", { count: t.attempts, when });
}
