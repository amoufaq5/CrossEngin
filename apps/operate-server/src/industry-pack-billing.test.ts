import type { Entitlement, SubscriptionLine } from "@crossengin/operate-runtime";
import { describe, expect, it } from "vitest";

import {
  IndustryPackBilling,
  billedPackOf,
  formatPackBillingReport,
  formatPackBillingSurvey,
  planPackBillingAction,
  type PackBillingReport,
} from "./industry-pack-billing.js";
import type { IndustryPackActor, IndustryPackChangeResult } from "./industry-pack-service.js";
import type { IndustryPackAssignment } from "./industry-packs.js";

const TENANT = "33333333-3333-4333-8333-333333333333";
const NOW = new Date("2026-12-17T12:00:00.000Z");

function moduleLine(
  module: "erp_core" | "erp_industry_pack" | "crm_pharma",
  pack?: string | null,
): SubscriptionLine {
  return {
    itemId: `si_${module}`,
    priceId: `price_${module}`,
    lookupKey: `crossengin_${module}_u10_month`,
    kind: "module",
    module,
    band: "u10",
    interval: "month",
    quantity: 1,
    maxUsers: 10,
    currentPeriodEnd: null,
    ...(pack !== undefined ? { pack } : {}),
  };
}

function ent(lines: readonly SubscriptionLine[], over: Partial<Entitlement> = {}): Entitlement {
  return { status: "active", lines, ...over };
}

function assignment(over: Partial<IndustryPackAssignment> = {}): IndustryPackAssignment {
  return {
    tenantId: TENANT,
    pack: "erp-retail",
    status: "active",
    source: "billing",
    changedBy: null,
    reason: "x",
    assignedAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    revision: 1,
    ...over,
  };
}

describe("billedPackOf", () => {
  it("says nothing without a subscription or for one not priced by module", () => {
    expect(billedPackOf(null, NOW)).toEqual({ kind: "silent", reason: "no_subscription" });
    expect(billedPackOf({ status: "active" }, NOW)).toEqual({
      kind: "silent",
      reason: "not_module_priced",
    });
  });

  it("names the pack the line names, and none when there is no pack line", () => {
    expect(
      billedPackOf(
        ent([moduleLine("erp_core"), moduleLine("erp_industry_pack", "erp-retail")]),
        NOW,
      ),
    ).toEqual({
      kind: "names",
      pack: "erp-retail",
    });
    expect(billedPackOf(ent([moduleLine("erp_core")]), NOW)).toEqual({
      kind: "none",
      reason: "no_pack_line",
    });
  });

  it("is unclear for a line naming no pack (null or recorded before the field) and for lines that disagree", () => {
    expect(billedPackOf(ent([moduleLine("erp_industry_pack", null)]), NOW)).toMatchObject({
      reason: "pack_line_names_no_pack",
    });
    expect(billedPackOf(ent([moduleLine("erp_industry_pack")]), NOW)).toMatchObject({
      reason: "pack_line_names_no_pack",
    });
    expect(
      billedPackOf(
        ent([
          moduleLine("erp_industry_pack", "erp-retail"),
          { ...moduleLine("erp_industry_pack", "erp-grocery"), itemId: "si_2" },
        ]),
        NOW,
      ),
    ).toEqual({
      kind: "unclear",
      reason: "pack_lines_disagree",
      packs: ["erp-grocery", "erp-retail"],
    });
  });

  it("holds a canceled subscription's pack through its grace and lets it go after", () => {
    const lines = [moduleLine("erp_core"), moduleLine("erp_industry_pack", "erp-retail")];
    expect(
      billedPackOf(ent(lines, { status: "canceled", lapsedAt: "2026-12-10T00:00:00.000Z" }), NOW),
    ).toEqual({
      kind: "hold",
      reason: "canceled_within_grace",
    });
    expect(
      billedPackOf(ent(lines, { status: "canceled", lapsedAt: "2026-11-20T00:00:00.000Z" }), NOW),
    ).toEqual({
      kind: "none",
      reason: "canceled_past_grace",
    });
    // Written before the grace existed: the old rule blocked a cancellation at once.
    expect(billedPackOf(ent(lines, { status: "canceled" }), NOW)).toMatchObject({
      reason: "canceled_past_grace",
    });
  });

  it("keeps the pack of a past-due subscription: only a cancellation ends it", () => {
    const lines = [moduleLine("erp_core"), moduleLine("erp_industry_pack", "erp-retail")];
    expect(
      billedPackOf(ent(lines, { status: "past_due", lapsedAt: "2026-10-01T00:00:00.000Z" }), NOW),
    ).toEqual({
      kind: "names",
      pack: "erp-retail",
    });
  });
});

describe("planPackBillingAction", () => {
  const names = { kind: "names", pack: "erp-retail" } as const;
  const none = { kind: "none", reason: "no_pack_line" } as const;

  it("assigns a named pack to a company with none, or with one removed", () => {
    expect(planPackBillingAction(names, null)).toEqual({ kind: "assign", pack: "erp-retail" });
    expect(
      planPackBillingAction(names, assignment({ status: "removed", pack: "erp-education" })),
    ).toEqual({
      kind: "assign",
      pack: "erp-retail",
    });
  });

  it("does nothing for billing's own active pack, and reactivates or adopts otherwise", () => {
    expect(planPackBillingAction(names, assignment())).toEqual({
      kind: "none",
      reason: "already_assigned",
    });
    expect(planPackBillingAction(names, assignment({ status: "lapsed" }))).toEqual({
      kind: "assign",
      pack: "erp-retail",
    });
    expect(
      planPackBillingAction(names, assignment({ source: "operator", changedBy: "op" })),
    ).toEqual({
      kind: "assign",
      pack: "erp-retail",
    });
  });

  it("replaces a different pack billing assigned, and leaves one an operator assigned", () => {
    expect(planPackBillingAction(names, assignment({ pack: "erp-education" }))).toEqual({
      kind: "replace",
      from: "erp-education",
      to: "erp-retail",
    });
    expect(
      planPackBillingAction(
        names,
        assignment({ pack: "erp-education", source: "operator", changedBy: "op" }),
      ),
    ).toEqual({
      kind: "none",
      reason: "operator_assignment_differs",
    });
  });

  it("removes only what billing assigned when the line is gone", () => {
    expect(planPackBillingAction(none, assignment())).toEqual({
      kind: "remove",
      pack: "erp-retail",
    });
    expect(planPackBillingAction(none, assignment({ status: "lapsed" }))).toEqual({
      kind: "remove",
      pack: "erp-retail",
    });
    expect(
      planPackBillingAction(none, assignment({ source: "operator", changedBy: "op" })),
    ).toEqual({
      kind: "none",
      reason: "operator_assignment_kept",
    });
    expect(planPackBillingAction(none, null)).toEqual({ kind: "none", reason: "nothing_assigned" });
    expect(planPackBillingAction(none, assignment({ status: "removed" }))).toEqual({
      kind: "none",
      reason: "nothing_assigned",
    });
  });

  it("changes nothing while billing is silent, holding, or unclear", () => {
    for (const billed of [
      { kind: "silent", reason: "not_module_priced" } as const,
      { kind: "hold", reason: "canceled_within_grace" } as const,
      { kind: "unclear", reason: "pack_line_names_no_pack", packs: [] } as const,
    ]) {
      expect(planPackBillingAction(billed, assignment()).kind).toBe("none");
      expect(planPackBillingAction(billed, null).kind).toBe("none");
    }
  });
});

/** A fake service: the assignment row, and the calls made, in order. */
function fakeService(
  initial: IndustryPackAssignment | null,
  opts: { refuse?: boolean; retainOnRemove?: boolean; throws?: boolean } = {},
) {
  let current = initial;
  const calls: { op: "assign" | "remove"; pack?: string; actor: IndustryPackActor }[] = [];
  const changed = (
    outcome: "assigned" | "reactivated" | "adopted" | "detached" | "retained_read_only",
    a: IndustryPackAssignment,
  ): IndustryPackChangeResult => ({
    kind: "changed",
    outcome,
    assignment: a,
    relocated: null,
    held: outcome === "retained_read_only" ? { Product: 2 } : {},
  });
  return {
    calls,
    get current(): IndustryPackAssignment | null {
      return current;
    },
    service: {
      current: async (): Promise<IndustryPackAssignment | null> => {
        if (opts.throws === true) throw new Error("db down");
        return current;
      },
      assign: async (
        _t: string,
        pack: string,
        actor: IndustryPackActor,
      ): Promise<IndustryPackChangeResult> => {
        calls.push({ op: "assign", pack, actor });
        if (opts.refuse === true)
          return { kind: "refused", error: "industry_pack_not_assignable", detail: "phi" };
        const serving = current !== null && current.status !== "removed" ? current : null;
        if (
          serving !== null &&
          serving.pack === pack &&
          serving.status === "active" &&
          serving.source === "billing"
        ) {
          return { kind: "unchanged", outcome: "already_assigned", assignment: serving };
        }
        const outcome =
          serving === null ? "assigned" : serving.status === "lapsed" ? "reactivated" : "adopted";
        current = assignment({
          pack,
          status: "active",
          source: "billing",
          revision: (current?.revision ?? 0) + 1,
        });
        return changed(outcome, current);
      },
      remove: async (_t: string, actor: IndustryPackActor): Promise<IndustryPackChangeResult> => {
        calls.push({ op: "remove", actor });
        if (current === null || current.status === "removed")
          return { kind: "unchanged", outcome: "not_assigned", assignment: current };
        if (opts.retainOnRemove === true) {
          if (current.status === "lapsed")
            return { kind: "unchanged", outcome: "already_retained", assignment: current };
          current = { ...current, status: "lapsed", revision: current.revision + 1 };
          return changed("retained_read_only", current);
        }
        current = { ...current, status: "removed", revision: current.revision + 1 };
        return changed("detached", current);
      },
    },
  };
}

function billing(
  snapshot: Entitlement | null,
  svc: ReturnType<typeof fakeService>,
  reports: PackBillingReport[] = [],
) {
  let snap = snapshot;
  const b = new IndustryPackBilling({
    snapshots: { snapshot: async () => (snap === null ? null : { entitlement: snap }) },
    service: svc.service,
    onReport: (r) => reports.push(r),
    clock: () => NOW,
  });
  return { b, reports, set: (s: Entitlement | null) => (snap = s) };
}

const RETAIL = ent([moduleLine("erp_core"), moduleLine("erp_industry_pack", "erp-retail")]);

describe("IndustryPackBilling", () => {
  it("assigns the named pack as billing, naming no person, and a second reconcile changes nothing", async () => {
    const svc = fakeService(null);
    const { b } = billing(RETAIL, svc);
    const first = await b.reconcile(TENANT);
    expect(first).toMatchObject({
      kind: "reconciled",
      results: [{ kind: "changed", outcome: "assigned" }],
    });
    expect(svc.calls[0]?.actor).toMatchObject({ source: "billing", personId: null });
    const replay = await b.reconcile(TENANT);
    expect(replay).toMatchObject({
      kind: "reconciled",
      action: { kind: "none", reason: "already_assigned" },
      results: [],
    });
    expect(svc.calls).toHaveLength(1);
  });

  it("removes billing's pack when the line goes, and lapses it while the company holds its records", async () => {
    const svc = fakeService(assignment(), { retainOnRemove: true });
    const { b, set } = billing(ent([moduleLine("erp_core")]), svc);
    expect(await b.reconcile(TENANT)).toMatchObject({
      results: [{ outcome: "retained_read_only" }],
    });
    expect(svc.current?.status).toBe("lapsed");
    expect(await b.reconcile(TENANT)).toMatchObject({
      results: [{ kind: "unchanged", outcome: "already_retained" }],
    });
    // Bought again: the lapsed pack is reactivated.
    set(RETAIL);
    expect(await b.reconcile(TENANT)).toMatchObject({ results: [{ outcome: "reactivated" }] });
  });

  it("replaces a billed pack only once the old one detached", async () => {
    const detaches = fakeService(assignment({ pack: "erp-education" }));
    const one = await billing(RETAIL, detaches).b.reconcile(TENANT);
    expect(detaches.calls.map((c) => c.op)).toEqual(["remove", "assign"]);
    expect(one).toMatchObject({ results: [{ outcome: "detached" }, { outcome: "assigned" }] });

    const retains = fakeService(assignment({ pack: "erp-education" }), { retainOnRemove: true });
    const two = await billing(RETAIL, retains).b.reconcile(TENANT);
    expect(retains.calls.map((c) => c.op)).toEqual(["remove"]);
    expect(formatPackBillingReport(two)).toMatchObject({ level: "warn" });
    expect(formatPackBillingReport(two)?.line).toContain(
      "erp-retail not assigned while erp-education is retained",
    );
  });

  it("never touches an operator's pack when the line is gone, and says so", async () => {
    const svc = fakeService(assignment({ source: "operator", changedBy: "op-1" }));
    const report = await billing(ent([moduleLine("erp_core")]), svc).b.reconcile(TENANT);
    expect(svc.calls).toEqual([]);
    expect(formatPackBillingReport(report)).toMatchObject({ level: "warn" });
  });

  it("reports a refusal rather than throwing, and a failure to read as failed", async () => {
    const refusing = fakeService(null, { refuse: true });
    const refused = await billing(RETAIL, refusing).b.reconcile(TENANT);
    expect(refused).toMatchObject({
      results: [{ kind: "refused", error: "industry_pack_not_assignable" }],
    });
    expect(formatPackBillingReport(refused)?.line).toContain(
      "refused industry_pack_not_assignable",
    );

    const broken = fakeService(null, { throws: true });
    const failed = await billing(RETAIL, broken).b.reconcile(TENANT);
    expect(failed).toEqual({ kind: "failed", tenantId: TENANT, reason: "db down" });
  });

  it("coalesces requests for one company into one more pass that reads the newest row", async () => {
    const svc = fakeService(null);
    const reports: PackBillingReport[] = [];
    const { b, set } = billing(RETAIL, svc, reports);
    const first = b.reconcile(TENANT);
    // Arrives while the first pass runs: the line is gone by the time the extra pass reads.
    set(ent([moduleLine("erp_core")]));
    const second = b.reconcile(TENANT);
    expect(second).toBe(first);
    await first;
    expect(reports).toHaveLength(2);
    expect(svc.calls.map((c) => c.op)).toEqual(["assign", "remove"]);
    expect(svc.current?.status).toBe("removed");
  });

  it("says nothing for a company billing is silent about", async () => {
    const report = await billing({ status: "active" }, fakeService(null)).b.reconcile(TENANT);
    expect(formatPackBillingReport(report)).toBeNull();
  });
});

describe("formatPackBillingSurvey", () => {
  it("says which half of the seam is missing", () => {
    expect(formatPackBillingSurvey({ moduleBilling: true, industryPacks: true })).toContain(
      "crossengin_pack",
    );
    expect(formatPackBillingSurvey({ moduleBilling: true, industryPacks: false })).toContain(
      "no --industry-packs",
    );
    expect(formatPackBillingSurvey({ moduleBilling: false, industryPacks: true })).toContain(
      "without --module-billing",
    );
    expect(formatPackBillingSurvey({ moduleBilling: false, industryPacks: false })).toBeNull();
  });
});
