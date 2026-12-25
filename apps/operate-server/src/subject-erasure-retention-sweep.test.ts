import {
  TenantNotWritable,
  type SystemEntityAccess,
  type SystemWriteResult,
  type TenantEntityAccess,
} from "@crossengin/operate-runtime";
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
    attempts: 0,
    lastError: null,
    completedAt: null,
  };
}

function store(rows: SubjectErasureRetention[]) {
  const marks: string[] = [];
  const s: SubjectErasureRetentionSweepStore = {
    due: async () => ({ records: rows, unreadable: [] }),
    markDeleted: async (_t, id) => (marks.push(`deleted:${id}`), true),
    markGone: async (_t, id) => (marks.push(`gone:${id}`), true),
    markFailed: async (_t, id, e) => (marks.push(`failed:${id}:${e}`), true),
    noteAttempt: async (_t, id, e) => void marks.push(`retry:${id}:${e}`),
  };
  return { s, marks };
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
    expect(marks).toEqual(["retry:a:tenant_not_writable: suspended"]);
  });

  it("deletes nothing for a tenant whose gateway cannot be built, and says so", async () => {
    const { s, marks } = store([row("a")]);
    const report = await sweepSubjectErasureRetentions({
      ...deps(s, access(async () => refused(500, "x")).a),
      accessFor: async () => ({ kind: "unavailable", reason: "refused", retryable: true }),
    });
    expect(report.unavailable).toEqual([{ tenantId: T, reason: "refused" }]);
    expect(marks).toEqual([]);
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
