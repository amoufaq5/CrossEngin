// The company's module subscription, as returned by GET /v1/meta/billing (ADR-0525). The route is
// registered only under --module-billing, so a deployment without it answers 404 and the page shows
// nothing of this; every sentence below is a pure function so it can be tested without a browser.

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
  const band = "It is counted on the same users as ERP Core, so it moves band with ERP Core.";
  if (line.pack === undefined) return band;
  if (line.pack === null) {
    return `This line names no industry pack yet, so no pack is switched on; ask your provider to name one. ${band}`;
  }
  return `Switches on the ${line.pack} industry pack for this workspace. ${band}`;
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
  if (band === null) return "No band";
  if (band === "quoted") return "Quoted plan";
  return maxUsers !== null ? `Up to ${maxUsers.toLocaleString("en-US")} users` : band;
}

export function intervalLabel(interval: "month" | "year" | null): string {
  if (interval === "year") return "Billed yearly";
  if (interval === "month") return "Billed monthly";
  return "";
}

/** "11 of 10 users" for a counted line, or the sentence for a module this ERP does not count. */
export function userCountLabel(line: ModuleBillingLine): string {
  if (!line.countedHere || line.users === null) return "Users counted by that product";
  const n = line.users.toLocaleString("en-US");
  return line.maxUsers === null ? `${n} active users` : `${n} of ${line.maxUsers.toLocaleString("en-US")} users`;
}

/** What the over-band state means, which differs on a trial (no card, so nothing moves). */
export function overBandSentence(line: ModuleBillingLine, status: string | null): string | null {
  if (!line.overBand) return null;
  if (status === "trialing") {
    return "More users than the trial covers. Nobody is refused; the line moves to the right band when the trial converts.";
  }
  if (line.band === "u200" || line.band === "quoted") {
    return "More users than the largest listed band. Nobody is refused; ask for a quoted plan.";
  }
  return "More users than this band covers. The line moves up at once and the difference is invoiced; nobody is refused.";
}

export function formatDate(iso: string | null): string {
  if (iso === null) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toISOString().slice(0, 10);
}

/** The access sentence for a lapsed company, or null when access is full. */
export function accessSentence(s: Pick<ModuleBillingSummary, "access" | "status" | "graceEndsAt">): string | null {
  if (s.access === "full") return null;
  if (s.access === "read_only") {
    return `The subscription is ${s.status ?? "not active"}. The workspace is read-only until ${formatDate(s.graceEndsAt)}; after that it is closed until the subscription is restored.`;
  }
  return `The subscription is ${s.status ?? "not active"} and the read-only period has ended. Restore the subscription to open the workspace again.`;
}

export function usd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

/** The AI line: allowance used, what happens past it, or why there is none. */
export function aiSentence(ai: ModuleBillingSummary["ai"], status: string | null): string {
  if (ai.byok) return "This workspace uses its own AI provider key, so there is no allowance and no AI charge.";
  const used = `${usd(ai.usedUsd)} of the ${usd(ai.allowanceUsd)} monthly allowance used`;
  if (status === "trialing") return `${used}. During the trial AI stops at the allowance.`;
  if (!ai.billsOverage) return `${used}.`;
  const pct = Math.round(ai.markup * 100);
  const beyond = `Use past the allowance is billed at cost plus ${pct.toString()}%`;
  const ceiling = ai.ceilingUsd !== null ? `, up to ${usd(ai.ceilingUsd)} in total this month` : "";
  const billed = ai.overageBilledUsd > 0 ? ` ${usd(ai.overageBilledUsd)} has been billed so far.` : "";
  return `${used}. ${beyond}${ceiling}.${billed}`;
}

/** The trial row's sentence when the trial has not started yet, or null. */
export function trialStartSentence(t: ModuleBillingSummary["trialStart"]): string | null {
  if (t === null || t.status === "started") return null;
  const when = t.nextAttemptAt !== null ? ` Next try: ${formatDate(t.nextAttemptAt)}.` : "";
  return `The trial has not started yet; the billing provider could not be reached (${t.attempts.toString()} attempt(s)).${when}`;
}
