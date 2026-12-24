import { graceEndsAt, type Entitlement } from "@crossengin/operate-runtime";

import type {
  IndustryPackActor,
  IndustryPackChangeResult,
  IndustryPackService,
} from "./industry-pack-service.js";
import { INDUSTRY_PACK_STATUS_SERVES_PACK, type IndustryPackAssignment } from "./industry-packs.js";

/*
 * The seam between module billing (ADR-0524) and the per-company industry pack (ADR-0523), ADR-0527.
 *
 * A company buys a pack as an `erp_industry_pack` line on its Stripe subscription, and the line names
 * the pack in its own item metadata (`crossengin_pack: erp-retail`). This module reads the company's
 * **stored** subscription snapshot — never the event that prompted it — and moves the company's pack
 * to match, through the industry-pack service, as `source: "billing"`.
 *
 * Reading the stored row is what makes it safe against Stripe's ordering. The store keeps the newest
 * snapshot (`stripe_event_at`), so a late, older event cannot change what this reads, and two events
 * reconciled in either order converge on the same answer. A replayed event reads the same row and
 * changes nothing. Every outcome is reported and none is thrown: the webhook has already recorded the
 * subscription, and a refused pack change must not undo that.
 *
 * Who owns an assignment is its `source`. Billing removes only what billing assigned; a pack an
 * operator assigned is left to an operator, unless the line names that same pack, in which case
 * billing adopts it so the paid line governs it from then on.
 */

export type BilledPack =
  /** Billing says nothing about a pack: no snapshot, or a subscription not priced by module. */
  | { readonly kind: "silent"; readonly reason: "no_subscription" | "not_module_priced" }
  /** A canceled subscription still inside its read-only grace: the pack is held where it is. */
  | { readonly kind: "hold"; readonly reason: "canceled_within_grace" }
  | { readonly kind: "names"; readonly pack: string }
  | { readonly kind: "none"; readonly reason: "no_pack_line" | "canceled_past_grace" }
  /** A pack line billing cannot act on: it names no pack, or two lines name different packs. */
  | {
      readonly kind: "unclear";
      readonly reason: "pack_line_names_no_pack" | "pack_lines_disagree";
      readonly packs: readonly string[];
    };

/** What the stored subscription says the company's pack is. Pure. */
export function billedPackOf(entitlement: Entitlement | null, now: Date): BilledPack {
  if (entitlement === null) return { kind: "silent", reason: "no_subscription" };
  const lines = entitlement.lines ?? [];
  if (!lines.some((l) => l.kind === "module"))
    return { kind: "silent", reason: "not_module_priced" };
  if (entitlement.status === "canceled") {
    // Removed at the end of the read-only grace (ADR-0524). A canceled row with no lapse instant was
    // written before the grace existed, and the old rule blocked it at once, so it is past grace.
    const end = graceEndsAt(entitlement);
    if (end !== null && now.getTime() < Date.parse(end))
      return { kind: "hold", reason: "canceled_within_grace" };
    return { kind: "none", reason: "canceled_past_grace" };
  }
  const packLines = lines.filter((l) => l.kind === "module" && l.module === "erp_industry_pack");
  if (packLines.length === 0) return { kind: "none", reason: "no_pack_line" };
  const named = [...new Set(packLines.map((l) => l.pack ?? null))];
  const packs = named.filter((p): p is string => p !== null).sort();
  if (named.includes(null)) return { kind: "unclear", reason: "pack_line_names_no_pack", packs };
  if (packs.length > 1) return { kind: "unclear", reason: "pack_lines_disagree", packs };
  return { kind: "names", pack: packs[0] as string };
}

export type PackBillingAction =
  | { readonly kind: "assign"; readonly pack: string }
  | { readonly kind: "remove"; readonly pack: string }
  /** Remove the pack billing assigned, then assign the one the line now names. */
  | { readonly kind: "replace"; readonly from: string; readonly to: string }
  | { readonly kind: "none"; readonly reason: PackBillingNoAction };

export type PackBillingNoAction =
  | "billing_silent"
  | "held_within_grace"
  | "already_assigned"
  | "nothing_assigned"
  | "unclear_line"
  /** Billing names no pack and an operator assigned one: an operator's assignment is an operator's to remove. */
  | "operator_assignment_kept"
  /** Billing names one pack and an operator assigned another: billing does not undo a person's choice. */
  | "operator_assignment_differs";

/** What to do about a company's pack, given what billing says and what it holds. Pure. */
export function planPackBillingAction(
  billed: BilledPack,
  current: IndustryPackAssignment | null,
): PackBillingAction {
  const serving =
    current !== null && INDUSTRY_PACK_STATUS_SERVES_PACK[current.status] ? current : null;
  const billingOwns = serving !== null && serving.source === "billing";
  switch (billed.kind) {
    case "silent":
      return { kind: "none", reason: "billing_silent" };
    case "hold":
      return { kind: "none", reason: "held_within_grace" };
    case "unclear":
      return { kind: "none", reason: "unclear_line" };
    case "names": {
      if (serving === null) return { kind: "assign", pack: billed.pack };
      if (serving.pack === billed.pack) {
        // Active and billing's already: nothing. Lapsed, or an operator's: assigning again
        // reactivates it or hands it to billing.
        return serving.status === "active" && billingOwns
          ? { kind: "none", reason: "already_assigned" }
          : { kind: "assign", pack: billed.pack };
      }
      return billingOwns
        ? { kind: "replace", from: serving.pack, to: billed.pack }
        : { kind: "none", reason: "operator_assignment_differs" };
    }
    case "none":
      if (serving === null) return { kind: "none", reason: "nothing_assigned" };
      // A lapsed billing pack is removed again each pass, so it detaches once its records are gone.
      return billingOwns
        ? { kind: "remove", pack: serving.pack }
        : { kind: "none", reason: "operator_assignment_kept" };
  }
}

export type PackBillingReport =
  | {
      readonly kind: "reconciled";
      readonly tenantId: string;
      readonly billed: BilledPack;
      readonly action: PackBillingAction;
      readonly current: IndustryPackAssignment | null;
      /** The service's answers, in the order the calls were made (two for a replacement). */
      readonly results: readonly IndustryPackChangeResult[];
    }
  | { readonly kind: "failed"; readonly tenantId: string; readonly reason: string };

/** Whether any call changed the company's pack. */
export function packBillingChanged(report: PackBillingReport): boolean {
  return report.kind === "reconciled" && report.results.some((r) => r.kind === "changed");
}

function describeResult(r: IndustryPackChangeResult): string {
  if (r.kind === "refused")
    return `refused ${r.error} (${r.detail})${r.cause !== undefined ? ` [cause: ${r.cause}]` : ""}`;
  if (r.kind === "unchanged") return r.outcome;
  const pack = r.assignment.pack;
  const held = Object.entries(r.held)
    .map(([k, v]) => `${k} ${v.toString()}`)
    .join(", ");
  return `${r.outcome} ${pack}${held === "" ? "" : ` (holds ${held})`}`;
}

const NO_ACTION_SENTENCE: Readonly<Record<PackBillingNoAction, string | null>> = {
  billing_silent: null,
  held_within_grace: null,
  already_assigned: null,
  nothing_assigned: null,
  unclear_line: null,
  operator_assignment_kept:
    "the subscription has no industry-pack line, and the pack was assigned by an operator, so it stays until an operator removes it",
  operator_assignment_differs:
    "the subscription's line names a different pack from the one an operator assigned, so nothing was changed; an operator must remove the assigned pack first",
};

/**
 * The `[billing]` line for one company's reconcile, or null when there is nothing to say. Warns on
 * every refusal, every unclear line and every operator conflict — the cases a person must act on.
 */
export function formatPackBillingReport(
  report: PackBillingReport,
): { readonly level: "info" | "warn"; readonly line: string } | null {
  const head = `[billing] industry pack for tenant ${report.tenantId}`;
  if (report.kind === "failed")
    return { level: "warn", line: `${head}: not reconciled (${report.reason}); retried next hour` };
  const { billed, action, results } = report;
  if (billed.kind === "unclear") {
    const what =
      billed.reason === "pack_line_names_no_pack"
        ? "an industry-pack line names no pack (set the line's metadata crossengin_pack to a pack alias)"
        : `industry-pack lines name different packs (${billed.packs.join(", ")}); a company holds one pack`;
    return { level: "warn", line: `${head}: ${what}; nothing changed` };
  }
  if (action.kind === "none") {
    const sentence = NO_ACTION_SENTENCE[action.reason];
    return sentence === null ? null : { level: "warn", line: `${head}: ${sentence}` };
  }
  const refused = results.some((r) => r.kind === "refused");
  const said = results.map(describeResult).join("; then ");
  const why =
    billed.kind === "names"
      ? `the line names ${billed.pack}`
      : billed.kind === "none"
        ? billed.reason.replace(/_/g, " ")
        : "";
  // A removal that lapses rather than detaches, and a replacement stopped by it, are said at warning:
  // the company is still served a pack it no longer pays for, read-only, until its records go.
  const retained =
    results.some((r) => r.kind === "changed" && r.outcome === "retained_read_only") ||
    results.some((r) => r.kind === "unchanged" && r.outcome === "already_retained");
  const stopped = action.kind === "replace" && results.length < 2;
  const line = `${head}: ${why} — ${said}${stopped ? `; ${action.to} not assigned while ${action.from} is retained` : ""}`;
  if (!refused && !retained && results.every((r) => r.kind === "unchanged")) return null;
  return { level: refused || retained ? "warn" : "info", line };
}

export interface IndustryPackBillingDeps {
  /** The stored subscription snapshot (the newest event's), or null when the company has none. */
  readonly snapshots: {
    snapshot(tenantId: string): Promise<{ readonly entitlement: Entitlement } | null>;
  };
  readonly service: Pick<IndustryPackService, "current" | "assign" | "remove">;
  readonly onReport: (report: PackBillingReport) => void;
  readonly clock?: () => Date;
}

/**
 * Reconciles one company's pack with its stored subscription. Runs for one company at a time: a
 * request arriving while a reconcile runs is coalesced into one more pass after it, so an event that
 * lands mid-pass is still read.
 */
export class IndustryPackBilling {
  private readonly inFlight = new Map<
    string,
    { again: boolean; done: Promise<PackBillingReport> }
  >();

  constructor(private readonly deps: IndustryPackBillingDeps) {}

  /** Starts a reconcile without waiting for it; the webhook's answer is about the subscription row. */
  trigger(tenantId: string): void {
    void this.reconcile(tenantId);
  }

  reconcile(tenantId: string): Promise<PackBillingReport> {
    const running = this.inFlight.get(tenantId);
    if (running !== undefined) {
      running.again = true;
      return running.done;
    }
    const entry = { again: false } as { again: boolean; done: Promise<PackBillingReport> };
    entry.done = (async (): Promise<PackBillingReport> => {
      try {
        let report = await this.pass(tenantId);
        while (entry.again) {
          entry.again = false;
          report = await this.pass(tenantId);
        }
        return report;
      } finally {
        this.inFlight.delete(tenantId);
      }
    })();
    this.inFlight.set(tenantId, entry);
    return entry.done;
  }

  private async pass(tenantId: string): Promise<PackBillingReport> {
    let report: PackBillingReport;
    try {
      report = await this.decideAndApply(tenantId);
    } catch (err) {
      report = {
        kind: "failed",
        tenantId,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
    this.deps.onReport(report);
    return report;
  }

  private async decideAndApply(tenantId: string): Promise<PackBillingReport> {
    const now = (this.deps.clock ?? ((): Date => new Date()))();
    const [snap, current] = await Promise.all([
      this.deps.snapshots.snapshot(tenantId),
      this.deps.service.current(tenantId),
    ]);
    const billed = billedPackOf(snap?.entitlement ?? null, now);
    const action = planPackBillingAction(billed, current);
    const results: IndustryPackChangeResult[] = [];
    const actor = (reason: string): IndustryPackActor => ({
      source: "billing",
      personId: null,
      reason,
    });
    switch (action.kind) {
      case "assign":
        results.push(
          await this.deps.service.assign(
            tenantId,
            action.pack,
            actor(`the subscription's industry-pack line names ${action.pack}`),
          ),
        );
        break;
      case "remove":
        results.push(
          await this.deps.service.remove(
            tenantId,
            actor(
              billed.kind === "none" && billed.reason === "canceled_past_grace"
                ? "the subscription was canceled and its read-only grace has ended"
                : "the subscription no longer has an industry-pack line",
            ),
          ),
        );
        break;
      case "replace": {
        const removed = await this.deps.service.remove(
          tenantId,
          actor(`the subscription's industry-pack line now names ${action.to}`),
        );
        results.push(removed);
        if (removed.kind === "changed" && removed.outcome === "detached") {
          results.push(
            await this.deps.service.assign(
              tenantId,
              action.to,
              actor(`the subscription's industry-pack line names ${action.to}`),
            ),
          );
        }
        break;
      }
      case "none":
        break;
    }
    return { kind: "reconciled", tenantId, billed, action, current, results };
  }
}

/**
 * Which deployments the seam serves, said at boot either way. Billing names a pack only under
 * `--module-billing` (a line is read as a module only there), and a pack is switched only where
 * packs are sold per company (`--industry-packs`).
 */
export function formatPackBillingSurvey(input: {
  readonly moduleBilling: boolean;
  readonly industryPacks: boolean;
}): string | null {
  if (input.moduleBilling && input.industryPacks) {
    return (
      "[billing] industry packs follow the subscription: an erp_industry_pack line whose item metadata " +
      "crossengin_pack names a pack switches that company's pack on; the line going, or a cancellation past " +
      "its 14-day grace, switches a pack billing assigned off (lapsing it read-only while the company holds " +
      "records in it); a pack an operator assigned is left to an operator"
    );
  }
  if (input.moduleBilling) {
    return "[billing] industry-pack lines are recorded with the pack they name, and switch nothing: this deployment does not sell packs per company (no --industry-packs)";
  }
  if (input.industryPacks) {
    return "[industry-packs] packs are assigned by an operator only: without --module-billing no subscription line is read as an industry-pack line";
  }
  return null;
}
