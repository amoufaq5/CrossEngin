import {
  TenantNotWritable,
  type SystemEntityAccess,
  type SystemWriteResult,
  type TenantEntityAccess,
} from "@crossengin/operate-runtime";
import type { PgConnection } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import type { SubjectErasureRetention } from "./subject-erasure-retention-store.js";
import {
  formatSubjectErasureRetentionItem,
  SubjectErasureRetentionScheduler,
  sweepSubjectErasureRetentions,
  type SubjectErasureRetentionSweepDeps,
  type SubjectErasureRetentionSweepStore,
} from "./subject-erasure-retention-sweep.js";

const T = "00000000-0000-4000-8000-000000000001";
const NOW = new Date("2037-03-03T00:00:00.000Z");

function row(id: string, entity = "Patient", recordId = `rec_${id}`): SubjectErasureRetention {
  return {
    id,
    tenantId: T,
    requestId: "sar_follow00001",
    entity,
    recordId,
    obligation: "medical_records_10y",
    retainUntil: "2037-03-02T10:00:00.000Z",
    depth: 0,
    status: "scheduled",
    action: "delete",
    attempts: 0,
    remindersSent: 0,
    lastError: null,
    completedAt: null,
    periodYears: 10,
    closedBy: null,
    closedAt: null,
    closeReason: null,
  };
}

const TX = {} as PgConnection;

/**
 * The store's claim semantics in memory: a claim skips rows another claimant holds, and a mark
 * succeeds only under the claim it was made under and clears it — what the SQL does with
 * `FOR UPDATE SKIP LOCKED` and `claimed_by = $3`.
 */
function store(rows: SubjectErasureRetention[]) {
  const marks: string[] = [];
  const holder = new Map<string, string>();
  const state = new Map<string, SubjectErasureRetention>(rows.map((r) => [r.id, r]));
  const finish = (id: string, claimant: string, mark: string): boolean => {
    if (holder.get(id) !== claimant) return false;
    holder.delete(id);
    marks.push(mark);
    return true;
  };
  const s: SubjectErasureRetentionSweepStore = {
    claimDue: async (_t, _now, limit, claimant) => {
      const free = [...state.values()]
        .filter((r) => r.status === "scheduled" && !holder.has(r.id))
        .slice(0, limit);
      for (const r of free) holder.set(r.id, claimant);
      return { records: free, unreadable: [] };
    },
    release: async (_t, ids, claimant) => {
      for (const id of ids) if (holder.get(id) === claimant) holder.delete(id);
      if (ids.length > 0) marks.push(`release:${ids.join(",")}`);
    },
    markDeleted: async (_t, id, c) => {
      const ok = finish(id, c, `deleted:${id}`);
      if (ok) state.set(id, { ...(state.get(id) as SubjectErasureRetention), status: "deleted" });
      return ok;
    },
    markGone: async (_t, id, c) => finish(id, c, `gone:${id}`),
    markFailed: async (_t, id, c, e) => finish(id, c, `failed:${id}:${e}`),
    noteAttempt: async (_t, id, c, e) => finish(id, c, `retry:${id}:${e}`),
    reviewWithin: async (_t, c, reviews, announce) => {
      await announce(TX);
      return reviews.filter((r) => finish(r.id, c, `review:${r.id}:${r.nextAt}`)).map((r) => r.id);
    },
  };
  return { s, marks, holder };
}

function access(answer: (entity: string, id: string) => Promise<SystemWriteResult>) {
  const seen: { roles: readonly string[]; origin: unknown; entity: string; id: string }[] = [];
  const a: SystemEntityAccess = {
    serves: () => true,
    forTenant: (_t, actor) =>
      ({
        delete: async (entity: string, id: string) => {
          seen.push({ roles: actor.roles, origin: actor.origin, entity, id });
          return answer(entity, id);
        },
      }) as unknown as TenantEntityAccess,
  };
  return { a, seen };
}

function deps(
  s: SubjectErasureRetentionSweepStore,
  a: SystemEntityAccess,
): SubjectErasureRetentionSweepDeps {
  return {
    store: s,
    tenantIds: async () => [T],
    accessFor: async () => ({ kind: "access", access: a }),
    actorRoles: ["erp_admin"],
    standing: async () => ({ kind: "writable" }),
    now: () => NOW,
    claimant: "replica-a:1",
    announceReviews: async () => async () => undefined,
    reviewIntervalsFor: null,
  };
}

const refused = (status: number, error: string): SystemWriteResult => ({
  kind: "refused",
  status,
  error,
  detail: null,
  operationId: "patient.delete",
});

describe("sweepSubjectErasureRetentions (ADR-0621)", () => {
  it("deletes each due record through the delete handler, as the job actor, under the retention origin", async () => {
    const { s, marks } = store([row("a")]);
    const { a, seen } = access(async () => ({ kind: "written", status: 204, record: null }));
    const report = await sweepSubjectErasureRetentions(deps(s, a));
    expect(report.items.map((i) => i.outcome)).toEqual(["deleted"]);
    expect(marks).toEqual(["deleted:a"]);
    expect(seen).toEqual([
      {
        roles: ["erp_admin"],
        origin: {
          kind: "retention",
          operation: "scheduled_deletion",
          requestId: "sar_follow00001",
          scheduleId: "a",
        },
        entity: "Patient",
        id: "rec_a",
      },
    ]);
  });

  it("records a record already gone, fails a refusal a person must see, and retries a fault", async () => {
    const { s, marks } = store([row("a"), row("b"), row("c"), row("d")]);
    const { a } = access(async (_e, id) => {
      if (id === "rec_a") return refused(404, "not_found");
      if (id === "rec_b") return refused(409, "document_locked");
      if (id === "rec_c") return refused(503, "audit_unavailable");
      throw new Error("connection reset");
    });
    const report = await sweepSubjectErasureRetentions(deps(s, a));
    expect(report.items.map((i) => `${i.scheduleId}:${i.outcome}`)).toEqual([
      "a:gone",
      "b:failed",
      "c:retried",
      "d:retried",
    ]);
    expect(marks).toEqual([
      "gone:a",
      "failed:b:document_locked",
      "retry:c:audit_unavailable",
      "retry:d:connection reset",
    ]);
  });

  it("stops at a tenant nothing may write now, leaving the rest scheduled", async () => {
    const { s, marks } = store([row("a"), row("b")]);
    const { a, seen } = access(async () => {
      throw new TenantNotWritable(T, "suspended");
    });
    const report = await sweepSubjectErasureRetentions(deps(s, a));
    expect(report.items).toHaveLength(1);
    expect(seen).toHaveLength(1);
    expect(marks).toEqual(["retry:a:tenant_not_writable: suspended", "release:b"]);
  });

  it("deletes nothing for a tenant whose gateway cannot be built, and says so", async () => {
    const { s, marks } = store([row("a")]);
    const report = await sweepSubjectErasureRetentions({
      ...deps(s, access(async () => refused(500, "x")).a),
      accessFor: async () => ({ kind: "unavailable", reason: "refused", retryable: true }),
    });
    expect(report.unavailable).toEqual([{ tenantId: T, reason: "refused" }]);
    // The claim is given back rather than held for the length of the lease.
    expect(marks).toEqual(["release:a"]);
  });

  it("deletes a due record once when two replicas sweep at the same time (ADR-0629)", async () => {
    const { s, marks } = store([row("a")]);
    let deletes = 0;
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    const { a } = access(async () => {
      deletes += 1;
      await gate;
      return { kind: "written", status: 204, record: null };
    });
    const one = sweepSubjectErasureRetentions({ ...deps(s, a), claimant: "replica-a:1" });
    const two = sweepSubjectErasureRetentions({ ...deps(s, a), claimant: "replica-b:2" });
    open();
    const [r1, r2] = await Promise.all([one, two]);
    expect(deletes).toBe(1);
    expect([...r1.items, ...r2.items].map((i) => i.outcome)).toEqual(["deleted"]);
    expect(marks).toEqual(["deleted:a"]);
  });

  it("reports a sweep whose claim was taken before it could mark the row, and keeps the other's record", async () => {
    const { s, marks, holder } = store([row("a")]);
    const { a } = access(async () => {
      // The lease lapsed during the delete and another replica took the row.
      holder.set("a", "replica-b:2");
      return { kind: "written", status: 204, record: null };
    });
    const report = await sweepSubjectErasureRetentions(deps(s, a));
    expect(report.items.map((i) => i.outcome)).toEqual(["lost_claim"]);
    expect(marks).toEqual([]);
  });

  it("puts a review row in front of a person instead of deleting it, moving its date a year on (ADR-0629)", async () => {
    const review: SubjectErasureRetention = {
      ...row("pv", "SafetyCase", "case_1"),
      obligation: "pharmacovigilance_records",
      action: "review",
      retainUntil: "2037-03-02T10:00:00.000Z",
    };
    const { s, marks } = store([review, row("a")]);
    const announced: unknown[] = [];
    const { a, seen } = access(async () => ({ kind: "written", status: 204, record: null }));
    const report = await sweepSubjectErasureRetentions({
      ...deps(s, a),
      announceReviews: async (tenantId, reviews) => async (tx) => {
        announced.push({ tx: tx === TX, tenantId, reviews });
      },
    });
    expect(seen.map((x) => x.id)).toEqual(["rec_a"]);
    expect(announced).toEqual([
      {
        tx: true,
        tenantId: T,
        reviews: [{ scheduleId: "pv", dueAt: "2037-03-02T10:00:00.000Z" }],
      },
    ]);
    expect(report.items.map((i) => `${i.scheduleId}:${i.outcome}:${i.detail ?? ""}`)).toEqual([
      "pv:reviewed:2038-03-02T10:00:00.000Z",
      "a:deleted:",
    ]);
    expect(marks).toContain("review:pv:2038-03-02T10:00:00.000Z");
  });

  it("schedules a long-overdue review a year from now, not a year from a date already past", async () => {
    const review: SubjectErasureRetention = {
      ...row("pv"),
      obligation: "pharmacovigilance_records",
      action: "review",
      retainUntil: "2030-01-01T00:00:00.000Z",
    };
    const { s, marks } = store([review]);
    await sweepSubjectErasureRetentions(deps(s, access(async () => refused(500, "x")).a));
    expect(marks).toEqual(["review:pv:2038-03-03T00:00:00.000Z"]);
  });

  it("leaves reviews due and unclaimed when there is no notification store", async () => {
    const review: SubjectErasureRetention = {
      ...row("pv"),
      obligation: "pharmacovigilance_records",
      action: "review",
    };
    const { s, marks } = store([review]);
    const report = await sweepSubjectErasureRetentions({
      ...deps(s, access(async () => refused(500, "x")).a),
      announceReviews: null,
    });
    expect(report.items.map((i) => i.outcome)).toEqual(["retried"]);
    expect(marks).toEqual(["release:pv"]);
  });

  it("fails a review row whose obligation has no review interval, for a person to look at", async () => {
    const review: SubjectErasureRetention = { ...row("pv"), action: "review" };
    const { s, marks } = store([review]);
    await sweepSubjectErasureRetentions(deps(s, access(async () => refused(500, "x")).a));
    expect(marks).toEqual(["failed:pv:review_interval_unknown: medical_records_10y"]);
  });

  it("names records by entity and id and carries no value", () => {
    const line = formatSubjectErasureRetentionItem({
      tenantId: T,
      scheduleId: "a",
      requestId: "sar_follow00001",
      entity: "Patient",
      recordId: "rec_a",
      outcome: "failed",
      detail: "document_locked",
    });
    expect(line).toContain("Patient rec_a");
    expect(line).toContain("document_locked");
  });

  it("runs one pass at a time", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const { s } = store([row("a")]);
    const { a } = access(async () => {
      await gate;
      return { kind: "written", status: 204, record: null };
    });
    const reports: unknown[] = [];
    const scheduler = new SubjectErasureRetentionScheduler({
      deps: deps(s, a),
      intervalMs: 60_000,
      onReport: (r) => void reports.push(r),
      onError: () => undefined,
    });
    const first = scheduler.runOnce();
    expect(await scheduler.runOnce()).toBeNull();
    release();
    await first;
    expect(reports).toHaveLength(1);
  });
});

describe("the company's review interval in the sweep (ADR-0638)", () => {
  const review = (): SubjectErasureRetention => ({
    ...row("pv"),
    obligation: "pharmacovigilance_records",
    action: "review",
    periodYears: null,
  });
  const ok = () => access(async () => ({ kind: "written", status: 204, record: null })).a;

  it("moves a review on by the company's own interval in months", async () => {
    const { s, marks } = store([review()]);
    const asked: string[] = [];
    await sweepSubjectErasureRetentions({
      ...deps(s, ok()),
      reviewIntervalsFor: async (tenantId) => {
        asked.push(tenantId);
        return new Map([["pharmacovigilance_records", 3]]);
      },
    });
    expect(asked).toEqual([T]);
    expect(marks).toEqual(["review:pv:2037-06-02T10:00:00.000Z"]);
  });

  it("uses the kernel's interval when the company set none for the obligation", async () => {
    const { s, marks } = store([review()]);
    await sweepSubjectErasureRetentions({
      ...deps(s, ok()),
      reviewIntervalsFor: async () => new Map([["tax_records_7y", 3]]),
    });
    expect(marks).toEqual(["review:pv:2038-03-02T10:00:00.000Z"]);
  });

  it("postpones the reviews rather than dating them with an interval the company did not choose", async () => {
    const { s, marks } = store([review()]);
    const report = await sweepSubjectErasureRetentions({
      ...deps(s, ok()),
      reviewIntervalsFor: async () => {
        throw new Error("down");
      },
    });
    expect(report.items.map((i) => i.outcome)).toEqual(["retried"]);
    expect(marks).toEqual(["retry:pv:review_interval_unreadable: down"]);
  });
});
