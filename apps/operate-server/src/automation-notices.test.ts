import { describe, expect, it } from "vitest";
import type {
  UnusualEntriesReport,
  UnusualEntriesScan,
  UnusualFinding,
} from "@crossengin/operate-runtime";
import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import {
  AUTOMATION_NOTICE_TEMPLATES,
  AutomationNoticeScheduler,
  automationNoticeContent,
  buildBillingBandDispatch,
  buildJobFailureDispatch,
  buildPayrollLinkStaleDispatch,
  payrollLinkStaleKeys,
  payrollLinkStaleReminderDue,
  PAYROLL_LINK_STALE_REMINDER_EVERY_MS,
  PAYROLL_LINK_REMINDER_DAYS,
  formatPayrollLinkReminderLine,
  payrollLinkReminderEveryMs,
  buildPvDeadlineDispatches,
  buildUnusualEntriesDispatch,
  displayableFailureCode,
  findingsFingerprint,
  isUnusualEntriesScanHoursInRange,
  JOB_FAILURE_REMEDIES,
  jobFailureIdempotencyKey,
  notifiedRolesWithoutInbox,
  PostgresFailedJobRunSource,
  type FailedJobRun,
  type FailedJobRunSource,
  type NoticeRecorder,
  type PayrollLinkScanPlan,
  payrollLinkStaleFingerprint,
  type UnusualEntriesScanPlan,
} from "./automation-notices.js";
import type { DispatchInput } from "./notification-store.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const RUN = "22222222-2222-4222-8222-222222222222";
const USER_A = "33333333-3333-4333-8333-333333333333";
const USER_B = "44444444-4444-4444-8444-444444444444";
const NOW = "2026-12-13T10:00:00.000Z";

const run = (over: Partial<FailedJobRun> = {}): FailedJobRun => ({
  runId: RUN,
  jobId: "erp-core-sales-order-to-invoice",
  status: "failed",
  code: "payment_terms_unconfigured",
  completedAt: NOW,
  ...over,
});

const finding = (detector: string, ids: readonly string[]): UnusualFinding =>
  ({
    detector,
    summary: "s",
    records: ids.map((id) => ({ entity: "Bill", id, number: id })),
    facts: {},
  }) as unknown as UnusualFinding;

const DISPATCH_ID = /^disp_[A-Za-z0-9_-]{8,40}$/;
const SEMVER = /^\d+\.\d+\.\d+$/;

describe("buildJobFailureDispatch", () => {
  it("builds a row the ledger's checks admit, addressed to the tenant's administrators", () => {
    const d = buildJobFailureDispatch(TENANT, run(), NOW);
    expect(d.id).toMatch(DISPATCH_ID);
    expect(d.templateVersion).toMatch(SEMVER);
    expect(d.channel).toBe("in_app");
    expect(d.category).toBe("system_notice");
    expect(d.priority).toBe("high");
    expect(d.requestedBy).toBeNull();
    expect(d.audienceJson).toEqual({ kind: "tenant_admins", tenantId: TENANT });
    expect(d.idempotencyKey).toBe(jobFailureIdempotencyKey(RUN));
    expect(d.correlationId).toBe(
      `erp-core-sales-order-to-invoice:payment_terms_unconfigured:${RUN}`,
    );
  });

  it("is deterministic per run, so a second sweep is a no-op on the ledger's unique key", () => {
    expect(buildJobFailureDispatch(TENANT, run(), NOW).id).toBe(
      buildJobFailureDispatch(TENANT, run(), "2027-01-01T00:00:00.000Z").id,
    );
    expect(buildJobFailureDispatch(TENANT, run({ runId: USER_A }), NOW).id).not.toBe(
      buildJobFailureDispatch(TENANT, run(), NOW).id,
    );
  });

  it("never repeats a code it cannot vouch for", () => {
    expect(displayableFailureCode(null)).toBe("unstated");
    expect(displayableFailureCode("Bad Code: <x>")).toBe("unstated");
    expect(buildJobFailureDispatch(TENANT, run({ code: "a:b" }), NOW).correlationId).toBe(
      `erp-core-sales-order-to-invoice:unstated:${RUN}`,
    );
  });
});

describe("findingsFingerprint", () => {
  it("ignores the order findings and their records were found in", () => {
    const a = findingsFingerprint([finding("dup", ["b1", "b2"]), finding("over", ["i1"])]);
    const b = findingsFingerprint([finding("over", ["i1"]), finding("dup", ["b2", "b1"])]);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it("changes when a finding is added or a record changes", () => {
    const base = findingsFingerprint([finding("dup", ["b1", "b2"])]);
    expect(findingsFingerprint([finding("dup", ["b1", "b3"])])).not.toBe(base);
    expect(findingsFingerprint([finding("dup", ["b1", "b2"]), finding("over", ["i1"])])).not.toBe(
      base,
    );
  });
});

describe("buildUnusualEntriesDispatch", () => {
  it("addresses one person and keys on the person and the set of findings", () => {
    const report = { findings: [finding("dup", ["b1", "b2"])] };
    const d = buildUnusualEntriesDispatch(TENANT, USER_A, report, NOW);
    expect(d.audienceJson).toEqual({ kind: "specific_user", userId: USER_A });
    expect(d.id).toMatch(DISPATCH_ID);
    expect(d.correlationId).toBe(`1:${findingsFingerprint(report.findings)}`);
    expect(buildUnusualEntriesDispatch(TENANT, USER_B, report, NOW).idempotencyKey).not.toBe(
      d.idempotencyKey,
    );
  });
});

describe("automationNoticeContent", () => {
  const names = (id: string): string | null =>
    id === "erp-core-sales-order-to-invoice" ? "Sales order to invoice" : null;

  it("reads its own job-failure correlation id back into a title, a remedy and a link", () => {
    const d = buildJobFailureDispatch(TENANT, run(), NOW);
    const c = automationNoticeContent(d.templateId, d.correlationId, names);
    expect(c?.title).toBe("Background job failed: Sales order to invoice");
    expect(c?.detail).toContain("payment terms");
    expect(c?.detail).toContain("will not be retried");
    expect(c?.href).toBe("/admin/settings");
  });

  it("falls back to the job id, and to a sentence naming the run for an unlisted code", () => {
    const c = automationNoticeContent(
      AUTOMATION_NOTICE_TEMPLATES.jobFailed,
      `erp-core-other:read_ceiling_exceeded:${RUN}`,
      names,
    );
    expect(c?.title).toBe("Background job failed: erp-core-other");
    expect(c?.detail).toContain(RUN);
    expect(c?.href).toBeNull();
  });

  it("reads a scan notice as a count and a link to the review page", () => {
    const d = buildUnusualEntriesDispatch(
      TENANT,
      USER_A,
      { findings: [finding("a", ["1"]), finding("b", ["2"])] },
      NOW,
    );
    const c = automationNoticeContent(d.templateId, d.correlationId, names);
    expect(c?.title).toBe("Unusual entries: 2 findings to review");
    expect(c?.href).toBe("/review");
    const one = buildUnusualEntriesDispatch(
      TENANT,
      USER_A,
      { findings: [finding("a", ["1"])] },
      NOW,
    );
    expect(automationNoticeContent(one.templateId, one.correlationId, names)?.title).toBe(
      "Unusual entries: 1 finding to review",
    );
  });

  it("answers null for anything it did not write, rather than guessing", () => {
    for (const [template, correlation] of [
      [AUTOMATION_NOTICE_TEMPLATES.jobFailed, null],
      [AUTOMATION_NOTICE_TEMPLATES.jobFailed, "only:two"],
      [AUTOMATION_NOTICE_TEMPLATES.jobFailed, `Job:code:${RUN}`],
      [AUTOMATION_NOTICE_TEMPLATES.jobFailed, "job:code:not-a-uuid"],
      [AUTOMATION_NOTICE_TEMPLATES.unusualEntries, "0:0123456789abcdef"],
      [AUTOMATION_NOTICE_TEMPLATES.unusualEntries, "3:xyz"],
      ["notification.digest", `job:code:${RUN}`],
    ] as const) {
      expect(automationNoticeContent(template, correlation, names)).toBeNull();
    }
  });

  it("states for every listed remedy whether the work is retried or done by hand", () => {
    for (const [code, remedy] of Object.entries(JOB_FAILURE_REMEDIES)) {
      expect(code).toMatch(/^[a-z][a-z0-9_]*$/);
      if (remedy.href !== null) expect(remedy.href).toMatch(/^\/[a-z/-]+$/);
      expect(remedy.detail.length).toBeGreaterThan(40);
    }
  });
});

describe("notifiedRolesWithoutInbox", () => {
  it("names each notified role the inbox does not grant, once", () => {
    expect(
      notifiedRolesWithoutInbox(
        ["erp_admin", "controller", "controller"],
        ["erp_admin", "platform_admin"],
      ),
    ).toEqual(["controller"]);
    expect(notifiedRolesWithoutInbox(["erp_admin"], ["erp_admin"])).toEqual([]);
    expect(notifiedRolesWithoutInbox(["x"], [])).toEqual(["x"]);
  });
});

describe("isUnusualEntriesScanHoursInRange", () => {
  it("admits 1..168 integers", () => {
    expect(isUnusualEntriesScanHoursInRange(1)).toBe(true);
    expect(isUnusualEntriesScanHoursInRange(168)).toBe(true);
    for (const n of [0, 169, 1.5, Number.NaN])
      expect(isUnusualEntriesScanHoursInRange(n)).toBe(false);
  });
});

describe("PostgresFailedJobRunSource", () => {
  function fakeConn(rows: readonly Record<string, unknown>[]): {
    conn: PgConnection;
    calls: { sql: string; params: readonly unknown[] }[];
  } {
    const calls: { sql: string; params: readonly unknown[] }[] = [];
    const conn: PgConnection = {
      query: async <T>(sql: string, params: readonly unknown[] = []): Promise<PgQueryResult<T>> => {
        calls.push({ sql, params });
        if (sql.includes("set_config")) return { rows: [] as T[], rowCount: 1 };
        return { rows: rows as T[], rowCount: rows.length };
      },
      transaction: async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> => fn(conn),
      close: async () => undefined,
    } as unknown as PgConnection;
    return { conn, calls };
  }

  it("reads under the tenant's own context and excludes runs already announced", async () => {
    const { conn, calls } = fakeConn([
      {
        run_id: RUN,
        job_id: "erp-core-x",
        status: "failed",
        code: "nothing_fulfilled",
        completed_at: new Date(NOW),
      },
    ]);
    const out = await new PostgresFailedJobRunSource(conn, () => undefined).unannounced(
      TENANT,
      NOW,
      100,
    );
    expect(out).toEqual([
      {
        runId: RUN,
        jobId: "erp-core-x",
        status: "failed",
        code: "nothing_fulfilled",
        completedAt: NOW,
      },
    ]);
    expect(calls[0]?.sql).toContain("set_config");
    const select = calls[1];
    expect(select?.sql).toContain("NOT EXISTS");
    expect(select?.sql).toContain("idempotency_key = $3 || r.run_id::text");
    expect(select?.params).toEqual([TENANT, NOW, `${AUTOMATION_NOTICE_TEMPLATES.jobFailed}:`, 100]);
  });

  it("reports a row it cannot read rather than announcing a malformed one, and keeps the rest", async () => {
    const { conn } = fakeConn([
      { run_id: RUN, job_id: "j", status: "running", code: null, completed_at: NOW },
      { run_id: USER_A, job_id: "j", status: "failed", code: null, completed_at: "not a date" },
      { run_id: USER_B, job_id: "j", status: "dead-lettered", code: null, completed_at: NOW },
    ]);
    const reported: (string | null)[] = [];
    const out = await new PostgresFailedJobRunSource(conn, (r) =>
      reported.push(r.identity),
    ).unannounced(TENANT, NOW, 10);
    expect(out.map((r) => r.runId)).toEqual([USER_B]);
    expect(reported).toEqual([RUN, USER_A]);
  });

  it("refuses an unsafe schema identifier", () => {
    expect(
      () => new PostgresFailedJobRunSource(fakeConn([]).conn, () => undefined, "meta; drop"),
    ).toThrow(/schema/);
  });
});

describe("AutomationNoticeScheduler", () => {
  class Ledger implements NoticeRecorder {
    readonly keys = new Set<string>();
    readonly rows: DispatchInput[] = [];
    async record(d: DispatchInput): Promise<boolean> {
      if (this.keys.has(d.idempotencyKey)) return false;
      this.keys.add(d.idempotencyKey);
      this.rows.push(d);
      return true;
    }
  }

  const report = (findings: readonly UnusualFinding[]): UnusualEntriesReport =>
    ({ findings, complete: true }) as unknown as UnusualEntriesReport;

  function plan(
    scan: UnusualEntriesScan,
    users: readonly string[],
    everyMs = 3_600_000,
  ): UnusualEntriesScanPlan {
    return {
      resolve: async () => scan,
      actorRoles: ["erp_admin"],
      reviewerRoles: ["erp_admin", "controller"],
      reviewers: { usersHolding: async () => users },
      everyMs,
    };
  }

  it("announces each failed run once, however many ticks see it", async () => {
    const ledger = new Ledger();
    const failures: FailedJobRunSource = {
      // The real source excludes announced runs; this fake does not, which is what proves the
      // ledger's key is the second guard.
      unannounced: async () => [run()],
    };
    const s = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [TENANT] },
      notices: ledger,
      failures,
      scan: null,
      now: () => new Date(NOW),
      onError: (err) => {
        throw err;
      },
    });
    await s.tick();
    await s.tick();
    expect(ledger.rows).toHaveLength(1);
    expect(ledger.rows[0]?.templateId).toBe(AUTOMATION_NOTICE_TEMPLATES.jobFailed);
  });

  it("scans when due, notifies each reviewer once per set of findings, and reads as the job role", async () => {
    const ledger = new Ledger();
    let clock = Date.parse(NOW);
    const seen: { roles: readonly string[]; tenantId: string }[] = [];
    let findings = [finding("dup", ["b1", "b2"])];
    const scan: UnusualEntriesScan = async (input) => {
      seen.push({ roles: input.roles, tenantId: input.tenantId });
      return report(findings);
    };
    const s = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [TENANT] },
      notices: ledger,
      failures: null,
      scan: plan(scan, [USER_A, USER_B]),
      now: () => new Date(clock),
      onError: (err) => {
        throw err;
      },
    });
    await s.tick();
    expect(ledger.rows.map((r) => r.audienceJson)).toEqual([
      { kind: "specific_user", userId: USER_A },
      { kind: "specific_user", userId: USER_B },
    ]);
    expect(seen).toEqual([{ roles: ["erp_admin"], tenantId: TENANT }]);

    // Not due yet: no scan.
    clock += 60_000;
    await s.tick();
    expect(seen).toHaveLength(1);

    // Due, same findings: scanned, nothing new.
    clock += 3_600_000;
    await s.tick();
    expect(seen).toHaveLength(2);
    expect(ledger.rows).toHaveLength(2);

    // A new finding is a new set.
    findings = [...findings, finding("over", ["i1"])];
    clock += 3_600_000;
    await s.tick();
    expect(ledger.rows).toHaveLength(4);
  });

  it("raises no notice for a clean scan", async () => {
    const ledger = new Ledger();
    const s = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [TENANT] },
      notices: ledger,
      failures: null,
      scan: plan(async () => report([]), [USER_A]),
      onError: (err) => {
        throw err;
      },
    });
    await s.tick();
    expect(ledger.rows).toEqual([]);
  });

  it("reports a failing pass and goes on to the next tenant", async () => {
    const ledger = new Ledger();
    const errors: { tenantId: string | null; pass: string }[] = [];
    const other = "55555555-5555-4555-8555-555555555555";
    const s = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [TENANT, other] },
      notices: ledger,
      failures: {
        unannounced: async (tenantId) => {
          if (tenantId === TENANT) throw new Error("boom");
          return [run()];
        },
      },
      scan: null,
      onError: (_err, where) => errors.push(where),
    });
    await s.tick();
    expect(errors).toEqual([{ tenantId: TENANT, pass: "job_failures" }]);
    expect(ledger.rows.map((r) => r.tenantId)).toEqual([other]);
  });

  it("ticks on start, on its interval, and not after stop", async () => {
    const handlers: Array<() => void> = [];
    const cleared: unknown[] = [];
    let ticks = 0;
    const s = new AutomationNoticeScheduler({
      tenants: {
        activeTenantIds: () => {
          ticks += 1;
          return [];
        },
      },
      notices: new Ledger(),
      failures: null,
      scan: null,
      intervalMs: 5,
      scheduler: {
        setInterval: (h) => {
          handlers.push(h);
          return "h1";
        },
        clearInterval: (h) => cleared.push(h),
      },
      onError: () => undefined,
    });
    s.start();
    s.start();
    await Promise.resolve();
    expect(handlers).toHaveLength(1);
    handlers[0]!();
    await Promise.resolve();
    expect(ticks).toBe(2);
    s.stop();
    s.stop();
    expect(cleared).toEqual(["h1"]);
  });

  it("does not stack a tick on one still running", async () => {
    let release: () => void = () => undefined;
    let calls = 0;
    const s = new AutomationNoticeScheduler({
      tenants: {
        activeTenantIds: async () => {
          calls += 1;
          await new Promise<void>((r) => (release = r));
          return [];
        },
      },
      notices: new Ledger(),
      failures: null,
      scan: null,
      onError: () => undefined,
    });
    const first = s.tick();
    await s.tick();
    release();
    await first;
    expect(calls).toBe(1);
  });
});

describe("the access-request deadline sweep on the scheduler (ADR-0595)", () => {
  it("sweeps its own tenants once per interval, and reports each sweep", async () => {
    const reports: string[] = [];
    let now = new Date("2026-03-15T00:00:00.000Z");
    const asked: string[] = [];
    const s = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [] },
      notices: { record: async () => false },
      failures: null,
      scan: null,
      now: () => now,
      subjectAccessDeadlines: {
        tenants: { activeTenantIds: () => [TENANT] },
        source: {
          unanswered: async (tenantId) => {
            asked.push(tenantId);
            return { records: [], unreadable: [] };
          },
          answeredLate: async () => ({ records: [], unreadable: [] }),
          markLateAnswersReported: () => Promise.resolve(0),
        },
        warningDays: 7,
        everyMs: 60 * 60 * 1000,
        notifyRoles: [],
        recipients: { usersHolding: async () => [] },
        onReport: (r) =>
          reports.push(`${r.tenantId}:${r.examined.toString()}:${String(r.complete)}`),
      },
      onError: () => undefined,
    });
    await s.tick();
    await s.tick();
    expect(asked).toEqual([TENANT]);
    now = new Date("2026-03-15T01:00:01.000Z");
    await s.tick();
    expect(asked).toEqual([TENANT, TENANT]);
    expect(reports).toEqual([`${TENANT}:0:true`, `${TENANT}:0:true`]);
  });

  it("reports a failing read rather than throwing out of the tick", async () => {
    const errors: string[] = [];
    const s = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [] },
      notices: { record: async () => false },
      failures: null,
      scan: null,
      subjectAccessDeadlines: {
        tenants: { activeTenantIds: () => [TENANT] },
        source: {
          unanswered: async () => {
            throw new Error("read refused");
          },
          answeredLate: async () => ({ records: [], unreadable: [] }),
          markLateAnswersReported: () => Promise.resolve(0),
        },
        warningDays: 7,
        everyMs: 1,
        notifyRoles: ["dpo"],
        recipients: { usersHolding: async () => [] },
        onReport: () => undefined,
      },
      onError: (_err, where) => errors.push(where.pass),
    });
    await s.tick();
    expect(errors).toEqual(["subject_access_deadlines"]);
  });

  it("tells each role holder once per standing, not once per sweep (ADR-0600)", async () => {
    const keys = new Set<string>();
    const rows: DispatchInput[] = [];
    const events: string[] = [];
    let now = new Date("2026-02-25T00:00:00.000Z");
    const request = (deadlineAt: string) =>
      ({
        id: "sar_test00000001",
        tenantId: TENANT,
        subjectId: null,
        subjectEntity: "Person",
        subjectField: "email",
        subjectIdentifierDigest: "a".repeat(64),
        digestKeyVersion: 1,
        legalBasis: "gdpr_article_15",
        status: "verified",
        submittedAt: "2026-01-31T10:00:00.000Z",
        submittedBy: "u1",
        submittedByContact: null,
        deadlineAt,
        deadlineTimeZone: "Asia/Dubai",
        extensionNoticeQueuedAt: null,
        deadlineExtendedAt: null,
        deadlineExtendedBy: null,
        deadlineExtensionReason: null,
        verifiedAt: "2026-02-01T00:00:00.000Z",
        verifiedBy: "u2",
        inProgressAt: null,
        completedAt: null,
        completedBy: null,
        rejectedAt: null,
        rejectedBy: null,
        rejectedReason: null,
        deferredUntil: null,
        deferralReason: null,
        requestedFormat: "json",
        includeDerivedData: false,
        nodeCount: 0,
        edgeCount: 0,
        bytesProduced: null,
        bundleSha256: null,
        bundleStorageUri: null,
        bundleEncryptionKeyFingerprint: null,
        deliveredAt: null,
      }) as never;
    const holders = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
    ];
    const asked: string[][] = [];
    const s = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [] },
      notices: {
        record: async (d) => {
          if (keys.has(d.idempotencyKey)) return false;
          keys.add(d.idempotencyKey);
          rows.push(d);
          return true;
        },
      },
      failures: null,
      scan: null,
      now: () => now,
      onNotice: (e) => events.push(`${e.kind}:${e.subject}:${e.recipients.toString()}`),
      subjectAccessDeadlines: {
        tenants: { activeTenantIds: () => [TENANT] },
        source: {
          unanswered: async () => ({
            records: [request("2026-02-28T19:59:59.999Z")],
            unreadable: [],
          }),
          answeredLate: async () => ({ records: [], unreadable: [] }),
          markLateAnswersReported: () => Promise.resolve(0),
        },
        warningDays: 7,
        everyMs: 1,
        notifyRoles: ["dpo"],
        recipients: {
          usersHolding: async (_t, roles) => {
            asked.push([...roles]);
            return holders;
          },
        },
        onReport: () => undefined,
      },
      onError: () => undefined,
    });
    await s.tick(); // approaching
    now = new Date("2026-02-26T00:00:00.000Z");
    await s.tick(); // still approaching: nothing new
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.templateId === "automation.subject_access_deadline")).toBe(true);
    expect(rows.map((r) => r.correlationId)).toEqual([
      "approaching:sar_test00000001:2026-02-28",
      "approaching:sar_test00000001:2026-02-28",
    ]);
    now = new Date("2026-03-01T00:00:00.000Z");
    await s.tick(); // breached
    expect(rows).toHaveLength(4);
    expect(rows.slice(2).map((r) => r.priority)).toEqual(["high", "high"]);
    expect(events).toEqual([
      "subject_access_deadline:sar_test00000001:2",
      "subject_access_deadline:sar_test00000001:2",
    ]);
    expect(asked[0]).toEqual(["dpo"]);
  });

  describe("a late answer is reported once and then marked (ADR-0659)", () => {
    const late = (id: string) =>
      ({
        id,
        tenantId: TENANT,
        subjectId: null,
        subjectEntity: "Person",
        subjectField: "email",
        subjectIdentifierDigest: "a".repeat(64),
        digestKeyVersion: 1,
        legalBasis: "gdpr_article_15",
        status: "complete",
        submittedAt: "2026-01-01T10:00:00.000Z",
        submittedBy: "u1",
        submittedByContact: null,
        deadlineAt: "2026-02-01T10:00:00.000Z",
        deadlineTimeZone: null,
        extensionNoticeQueuedAt: null,
        deadlineExtendedAt: null,
        deadlineExtendedBy: null,
        deadlineExtensionReason: null,
        verifiedAt: "2026-01-02T00:00:00.000Z",
        verifiedBy: "u2",
        inProgressAt: "2026-01-03T00:00:00.000Z",
        completedAt: "2026-02-10T00:00:00.000Z",
        completedBy: "u2",
        rejectedAt: null,
        rejectedBy: null,
        rejectedReason: null,
        deferredUntil: null,
        deferralReason: null,
        requestedFormat: "json",
        includeDerivedData: false,
        nodeCount: 0,
        edgeCount: 0,
        bytesProduced: 10,
        bundleSha256: "b".repeat(64),
        bundleStorageUri: null,
        bundleEncryptionKeyFingerprint: null,
        deliveredAt: null,
      }) as never;

    function scheduler(opts: {
      readonly lateIds: string[];
      readonly marked: { tenantId: string; ids: readonly string[] }[];
      readonly order: string[];
      readonly markFails?: boolean;
      readonly errors?: string[];
    }) {
      let clock = 0;
      return new AutomationNoticeScheduler({
        tenants: { activeTenantIds: () => [] },
        notices: { record: async () => false },
        failures: null,
        scan: null,
        // Each tick a minute on, so the one-millisecond interval lets every tick sweep.
        now: () => new Date(Date.parse("2026-03-15T00:00:00.000Z") + 60_000 * clock++),
        subjectAccessDeadlines: {
          tenants: { activeTenantIds: () => [TENANT] },
          source: {
            unanswered: async () => ({ records: [], unreadable: [] }),
            answeredLate: async () => ({
              records: opts.lateIds.map((id) => late(id)),
              unreadable: [],
            }),
            markLateAnswersReported: async (tenantId, ids) => {
              opts.order.push("mark");
              if (opts.markFails === true) throw new Error("write refused");
              opts.marked.push({ tenantId, ids });
              // The mark takes the rows out of the late read, as the store's predicate does.
              opts.lateIds.splice(0, opts.lateIds.length);
              return ids.length;
            },
          },
          warningDays: 7,
          everyMs: 1,
          notifyRoles: [],
          recipients: { usersHolding: async () => [] },
          onReport: (r) =>
            opts.order.push(`report:${r.findings.map((f) => f.standing).join(",") || "none"}`),
        },
        onError: (_e, where) => opts.errors?.push(where.pass),
      });
    }

    it("marks the reported late answers after the report, so the next sweep says nothing", async () => {
      const marked: { tenantId: string; ids: readonly string[] }[] = [];
      const order: string[] = [];
      const s = scheduler({ lateIds: ["sar_late00000001"], marked, order });
      await s.tick();
      expect(order).toEqual(["report:answered_late", "mark"]);
      expect(marked).toEqual([{ tenantId: TENANT, ids: ["sar_late00000001"] }]);
      await s.tick();
      // Nothing late is left to read, so nothing is reported and nothing is marked.
      expect(order).toEqual(["report:answered_late", "mark", "report:none"]);
    });

    it("a mark that fails is reported, and the late answer is said again next sweep", async () => {
      const order: string[] = [];
      const errors: string[] = [];
      const s = scheduler({
        lateIds: ["sar_late00000001"],
        marked: [],
        order,
        markFails: true,
        errors,
      });
      await s.tick();
      await s.tick();
      expect(errors).toEqual(["subject_access_late_answers", "subject_access_late_answers"]);
      expect(order).toEqual(["report:answered_late", "mark", "report:answered_late", "mark"]);
    });

    it("marks nothing when no answer was late", async () => {
      const order: string[] = [];
      const s = scheduler({ lateIds: [], marked: [], order });
      await s.tick();
      expect(order).toEqual(["report:none"]);
    });
  });
});

describe("the billing band notice (ADR-0525)", () => {
  const notice = {
    event: "moved_up" as const,
    module: "erp_core",
    itemId: "si_core",
    fromBand: "u10",
    toBand: "u25",
    users: 11,
  };

  it("goes to the company's administrators once per band reached", () => {
    const d = buildBillingBandDispatch(TENANT, notice, NOW);
    expect(d.audienceJson).toEqual({ kind: "tenant_admins", tenantId: TENANT });
    expect(d.idempotencyKey).toBe("automation.billing_band:si_core:moved_up:u25");
    expect(
      buildBillingBandDispatch(TENANT, notice, "2026-12-20T00:00:00.000Z").idempotencyKey,
    ).toBe(d.idempotencyKey);
  });

  it("reads each event back into a title, a sentence and the billing page", () => {
    const up = buildBillingBandDispatch(TENANT, notice, NOW);
    const c = automationNoticeContent(up.templateId, up.correlationId, () => null);
    expect(c?.title).toBe("ERP Core moved up to the 25-user band");
    expect(c?.detail).toContain("11 active users");
    expect(c?.href).toBe("/admin/billing");

    const quote = buildBillingBandDispatch(
      TENANT,
      { ...notice, event: "needs_quote", fromBand: "u200", toBand: "quoted", users: 240 },
      NOW,
    );
    expect(
      automationNoticeContent(quote.templateId, quote.correlationId, () => null)?.detail,
    ).toContain("Nobody was refused");

    const trial = buildBillingBandDispatch(TENANT, { ...notice, event: "over_trial_cap" }, NOW);
    expect(
      automationNoticeContent(trial.templateId, trial.correlationId, () => null)?.title,
    ).toContain("trial");
  });

  it("refuses a correlation id it did not write", () => {
    expect(
      automationNoticeContent("automation.billing_band", "moved_up:erp_core:u10:u25", () => null),
    ).toBeNull();
    expect(
      automationNoticeContent("automation.billing_band", "deleted:erp_core:u10:u25:11", () => null),
    ).toBeNull();
    expect(
      automationNoticeContent(
        "automation.billing_band",
        "moved_up:erp_core:u10:huge:11",
        () => null,
      ),
    ).toBeNull();
  });
});

// ── pharmacovigilance deadlines (ADR-0544) ──
describe("pharmacovigilance deadline notices", () => {
  const T = "11111111-1111-4111-8111-111111111111";
  it("tells the officers when a deadline is near, and the administrators too once it is missed", () => {
    const soon = buildPvDeadlineDispatches(
      T,
      {
        stage: "due_soon",
        subject: "submission",
        subjectId: "s1",
        caseId: "c1",
        dueOn: "2026-03-02",
      },
      NOW,
    );
    expect(soon.map((d) => (d.audienceJson as { kind: string }).kind)).toEqual(["role_in_tenant"]);
    expect(soon[0]?.audienceJson).toMatchObject({
      roleSlug: "pharmacovigilance_officer",
      tenantId: T,
    });
    const late = buildPvDeadlineDispatches(
      T,
      { stage: "overdue", subject: "case", subjectId: "c1", caseId: "c1", dueOn: "2026-02-25" },
      NOW,
    );
    expect(late.map((d) => (d.audienceJson as { kind: string }).kind)).toEqual([
      "role_in_tenant",
      "tenant_admins",
    ]);
    expect(new Set(late.map((d) => d.idempotencyKey)).size).toBe(2);
    // A recomputed deadline is a new notice, not a duplicate the ledger swallows.
    const moved = buildPvDeadlineDispatches(
      T,
      { stage: "overdue", subject: "case", subjectId: "c1", caseId: "c1", dueOn: "2026-02-26" },
      NOW,
    );
    expect(moved[0]?.idempotencyKey).not.toBe(late[0]?.idempotencyKey);
  });

  it("refuses an id or date the grammar cannot carry", () => {
    expect(() =>
      buildPvDeadlineDispatches(
        T,
        { stage: "overdue", subject: "case", subjectId: "c:1", caseId: "c1", dueOn: "2026-02-25" },
        NOW,
      ),
    ).toThrow();
    expect(() =>
      buildPvDeadlineDispatches(
        T,
        { stage: "overdue", subject: "case", subjectId: "c1", caseId: "c1", dueOn: "25/02/2026" },
        NOW,
      ),
    ).toThrow();
  });

  it("shows each stage and subject with a link to the case, and nothing it cannot parse", () => {
    const show = (c: string) =>
      automationNoticeContent(AUTOMATION_NOTICE_TEMPLATES.pvDeadline, c, () => null);
    expect(show("overdue:submission:s1:c1:2026-02-25")).toMatchObject({
      title: "Safety report submission is late",
      href: "/pharmacovigilance?case=c1",
    });
    expect(show("due_soon:submission:s1:c1:2026-03-02")?.title).toBe(
      "Safety report submission due soon",
    );
    expect(show("overdue:case:c1:c1:2026-02-25")?.detail).toContain(
      "late report is still accepted",
    );
    expect(show("due_soon:case:c1:c1:2026-03-02")?.title).toContain("no submission planned");
    for (const bad of [
      "late:case:c1:c1:2026-02-25",
      "overdue:case:c1:c1",
      "overdue:thing:c1:c1:2026-02-25",
      "overdue:case:c1:c1:tomorrow",
    ]) {
      expect(show(bad)).toBeNull();
    }
  });
});

describe("stale payroll sign-in link notices (ADR-0645, ADR-0654)", () => {
  const LINK = {
    profileId: "rec_prof1",
    userId: "22222222-2222-4222-8222-222222222222",
    standing: "email_mismatch" as const,
    profileUpdatedAt: "2026-12-01T00:00:00.000Z",
    employeeUpdatedAt: "2026-12-02T00:00:00.000Z",
  };
  const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const BOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const CAROL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const WEEK = PAYROLL_LINK_STALE_REMINDER_EVERY_MS;

  it("tells one person, naming no email, keyed on the person and the link", () => {
    const d = buildPayrollLinkStaleDispatch(TENANT, ALICE, LINK, NOW);
    expect(d.audienceJson).toEqual({ kind: "specific_user", userId: ALICE });
    expect(d.correlationId).toBe("rec_prof1:email_mismatch");
    expect(d.idempotencyKey).toBe(payrollLinkStaleKeys(LINK).first(ALICE));
    expect(buildPayrollLinkStaleDispatch(TENANT, BOB, LINK, NOW).idempotencyKey).not.toBe(
      d.idempotencyKey,
    );
    const shown = automationNoticeContent(d.templateId, d.correlationId, () => null);
    expect(shown?.href).toBe("/e/payroll-profiles/rec_prof1");
    expect(shown?.detail).toContain("no longer the employee's work or personal email");
    expect(JSON.stringify(d)).not.toContain("@");
    expect(() => buildPayrollLinkStaleDispatch(TENANT, "not-a-person", LINK, NOW)).toThrow();
  });

  it("is the same notice while neither record changes, and a new one after either does", () => {
    const fp = payrollLinkStaleFingerprint(LINK);
    // The standing is not in the fingerprint: a link that goes from one kind of stale to another
    // with nothing edited is still the one stale link.
    expect(payrollLinkStaleFingerprint({ ...LINK, standing: "sign_in_missing" })).toBe(fp);
    expect(
      payrollLinkStaleFingerprint({ ...LINK, profileUpdatedAt: "2026-12-03T00:00:00.000Z" }),
    ).not.toBe(fp);
    expect(payrollLinkStaleFingerprint({ ...LINK, employeeUpdatedAt: null })).not.toBe(fp);
  });

  it("refuses a correlation id it cannot read", () => {
    for (const bad of [
      "rec_prof1",
      "rec_prof1:retired",
      "nope:email_mismatch:x",
      "rec_prof1:email_mismatch:0",
      "rec_prof1:email_mismatch:07",
      "rec_prof1:email_mismatch:99999",
      "rec_prof1:email_mismatch:7:x",
    ]) {
      expect(
        automationNoticeContent(AUTOMATION_NOTICE_TEMPLATES.payrollLinkStale, bad, () => null),
      ).toBeNull();
    }
  });

  it("says a reminder as a reminder, with the days it has been stale", () => {
    const d = buildPayrollLinkStaleDispatch(TENANT, ALICE, LINK, NOW, { n: 2, days: 14 });
    expect(d.correlationId).toBe("rec_prof1:email_mismatch:14");
    expect(d.idempotencyKey).toBe(payrollLinkStaleKeys(LINK).reminder(ALICE, 2));
    const shown = automationNoticeContent(d.templateId, d.correlationId, () => null);
    expect(shown?.title).toContain("Reminder");
    expect(shown?.detail).toContain("at least 14 days");
    expect(() =>
      buildPayrollLinkStaleDispatch(TENANT, ALICE, LINK, NOW, { n: 0, days: 0 }),
    ).toThrow();
  });

  it("counts a reminder from the first notice in whole intervals, and one after a gap", () => {
    const told = "2026-12-01T00:00:00.000Z";
    const at = (ms: number) => new Date(Date.parse(told) + ms);
    expect(payrollLinkStaleReminderDue(told, at(WEEK - 1))).toBeNull();
    expect(payrollLinkStaleReminderDue(told, at(WEEK))).toEqual({ n: 1, days: 7 });
    expect(payrollLinkStaleReminderDue(told, at(2 * WEEK + 5_000))).toEqual({ n: 2, days: 14 });
    // Three weeks down: the next pass sends the third reminder, not the first, second and third.
    expect(payrollLinkStaleReminderDue(told, at(3 * WEEK + 60_000))).toEqual({ n: 3, days: 21 });
    expect(payrollLinkStaleReminderDue("garbage", at(WEEK))).toBeNull();
  });

  function ledgerOf(): {
    ledger: NoticeRecorder;
    rows: DispatchInput[];
    toldAt: PayrollLinkScanPlan["toldAt"];
  } {
    const at = new Map<string, string>();
    const rows: DispatchInput[] = [];
    return {
      rows,
      ledger: {
        record: async (d) => {
          if (at.has(d.idempotencyKey)) return false;
          at.set(d.idempotencyKey, d.queuedAt);
          rows.push(d);
          return true;
        },
      },
      toldAt: async (_tenant, keys) =>
        new Map(keys.filter((k) => at.has(k)).map((k) => [k, at.get(k)!] as const)),
    };
  }

  it("tells each person once though they hold both roles, and reminds each while it stays stale", async () => {
    const { ledger, rows, toldAt } = ledgerOf();
    let clock = Date.parse(NOW);
    let scans = 0;
    let stale: (typeof LINK | (typeof LINK & { profileUpdatedAt: string }))[] = [LINK];
    const plan: PayrollLinkScanPlan = {
      resolve: async () => async () => {
        scans += 1;
        return { checked: 2, stale };
      },
      everyMs: 3_600_000,
      // Alice holds payroll_officer and an administrator role: the producer gives her twice.
      recipients: async () => [ALICE, BOB, ALICE.toUpperCase()],
      toldAt,
      reminderEveryMs: WEEK,
      membershipChangedAt: async () => {
        throw new Error("asked only about a link told under the legacy keys");
      },
    };
    const notices: string[] = [];
    const s = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [TENANT] },
      notices: ledger,
      failures: null,
      scan: null,
      payrollLinks: plan,
      now: () => new Date(clock),
      onNotice: (e) => notices.push(`${e.kind}:${e.subject}:${e.recipients.toString()}`),
      onError: (err) => {
        throw err;
      },
    });
    await s.tick();
    await s.tick(); // within the hour: not checked again
    expect(scans).toBe(1);
    clock += 3_600_000;
    await s.tick(); // checked again, finds the same link, records nothing new
    expect(scans).toBe(2);
    expect(rows.map((r) => r.audienceJson["userId"])).toEqual([ALICE, BOB]);
    expect(notices).toEqual(["payroll_link_stale:rec_prof1:2"]);
    // A week after the first notice, each person is reminded once; a second replica's pass in the
    // same hour (a fresh scheduler, the same ledger) records nothing more.
    clock = Date.parse(NOW) + WEEK + 3_600_000;
    await s.tick();
    const replica = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [TENANT] },
      notices: ledger,
      failures: null,
      scan: null,
      payrollLinks: plan,
      now: () => new Date(clock),
      onError: (err) => {
        throw err;
      },
    });
    await replica.tick();
    expect(rows).toHaveLength(4);
    expect(rows.slice(2).map((r) => r.correlationId)).toEqual([
      "rec_prof1:email_mismatch:7",
      "rec_prof1:email_mismatch:7",
    ]);
    // Editing a record makes it a new link: a new first notice, not a reminder.
    clock += 3_600_000;
    stale = [{ ...LINK, profileUpdatedAt: "2026-12-20T00:00:00.000Z" }];
    await s.tick();
    expect(rows.slice(4).map((r) => r.correlationId)).toEqual([
      "rec_prof1:email_mismatch",
      "rec_prof1:email_mismatch",
    ]);
  });

  it("counts a link told under ADR-0645's per-audience keys as told, and reminds from then", async () => {
    const { ledger, rows, toldAt } = ledgerOf();
    const legacy = payrollLinkStaleKeys(LINK).legacy;
    await ledger.record({
      ...buildPayrollLinkStaleDispatch(TENANT, ALICE, LINK, NOW),
      idempotencyKey: legacy[1]!,
    });
    rows.length = 0;
    let clock = Date.parse(NOW) + 3_600_000;
    const s = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [TENANT] },
      notices: ledger,
      failures: null,
      scan: null,
      payrollLinks: {
        resolve: async () => async () => ({ checked: 1, stale: [LINK] }),
        everyMs: 3_600_000,
        recipients: async () => [ALICE, BOB],
        toldAt,
        reminderEveryMs: WEEK,
        // Both memberships last changed before the legacy notice: both read it.
        membershipChangedAt: async (_t, ids) =>
          new Map(ids.map((u) => [u, "2026-12-01T00:00:00.000Z"] as const)),
      },
      now: () => new Date(clock),
      onError: (err) => {
        throw err;
      },
    });
    await s.tick();
    expect(rows).toHaveLength(0);
    clock = Date.parse(NOW) + WEEK;
    await s.tick();
    expect(rows.map((r) => r.correlationId)).toEqual([
      "rec_prof1:email_mismatch:7",
      "rec_prof1:email_mismatch:7",
    ]);
  });

  it("ADR-0661: gives a first notice to someone who gained the role after a legacy notice, and to nobody else", async () => {
    const { ledger, rows, toldAt } = ledgerOf();
    const legacy = payrollLinkStaleKeys(LINK).legacy;
    await ledger.record({
      ...buildPayrollLinkStaleDispatch(TENANT, ALICE, LINK, NOW),
      idempotencyKey: legacy[0]!,
    });
    rows.length = 0;
    const asked: string[][] = [];
    let clock = Date.parse(NOW) + 3_600_000;
    const s = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [TENANT] },
      notices: ledger,
      failures: null,
      scan: null,
      payrollLinks: {
        resolve: async () => async () => ({ checked: 1, stale: [LINK] }),
        everyMs: 3_600_000,
        recipients: async () => [ALICE, BOB, CAROL],
        toldAt,
        reminderEveryMs: WEEK,
        // Alice's membership predates the notice; Bob was granted the role after it; Carol's
        // membership could not be read, so she is treated as changed.
        membershipChangedAt: async (_t, ids) => {
          asked.push([...ids]);
          return new Map([
            [ALICE, "2026-11-01T00:00:00.000Z"],
            [BOB, new Date(Date.parse(NOW) + 60_000).toISOString()],
          ]);
        },
      },
      now: () => new Date(clock),
      onError: (err) => {
        throw err;
      },
    });
    await s.tick();
    expect(asked).toEqual([[ALICE, BOB, CAROL]]);
    expect(rows.map((r) => [r.audienceJson["userId"], r.correlationId])).toEqual([
      [BOB, "rec_prof1:email_mismatch"],
      [CAROL, "rec_prof1:email_mismatch"],
    ]);
    // Next hour: Bob and Carol hold their own first notices now, so only Alice is asked about.
    clock += 3_600_000;
    await s.tick();
    expect(rows).toHaveLength(2);
    expect(asked[1]).toEqual([ALICE]);
    // A week on: Alice is reminded from the legacy notice, Bob and Carol from their own.
    clock = Date.parse(NOW) + WEEK + 3_600_000 * 3;
    await s.tick();
    expect(rows.slice(2).map((r) => r.audienceJson["userId"])).toEqual([ALICE, BOB, CAROL]);
  });

  it("ADR-0661: the reminder interval is a whole number of days from 1 to 365, said at boot", () => {
    expect(payrollLinkReminderEveryMs(PAYROLL_LINK_REMINDER_DAYS.default)).toBe(WEEK);
    expect(payrollLinkReminderEveryMs(1)).toBe(86_400_000);
    for (const bad of [0, 366, 1.5, Number.NaN]) {
      expect(() => payrollLinkReminderEveryMs(bad)).toThrow(RangeError);
    }
    expect(formatPayrollLinkReminderLine(14, true)).toContain("reminds them every 14 day(s)");
    expect(formatPayrollLinkReminderLine(14, true)).toContain("(--payroll-link-reminder-days)");
    expect(formatPayrollLinkReminderLine(7, false)).toContain("the default");
  });

  it("ADR-0661: counts the legacy notice as read when memberships cannot be read, and reports it", async () => {
    const { ledger, rows, toldAt } = ledgerOf();
    await ledger.record({
      ...buildPayrollLinkStaleDispatch(TENANT, ALICE, LINK, NOW),
      idempotencyKey: payrollLinkStaleKeys(LINK).legacy[1]!,
    });
    rows.length = 0;
    const errors: string[] = [];
    const s = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [TENANT] },
      notices: ledger,
      failures: null,
      scan: null,
      payrollLinks: {
        resolve: async () => async () => ({ checked: 1, stale: [LINK] }),
        everyMs: 3_600_000,
        recipients: async () => [ALICE, BOB],
        toldAt,
        reminderEveryMs: WEEK,
        membershipChangedAt: async () => {
          throw new Error("directory down");
        },
      },
      now: () => new Date(Date.parse(NOW) + 3_600_000),
      onError: (_err, where) => errors.push(where.pass),
    });
    await s.tick();
    expect(rows).toHaveLength(0);
    expect(errors).toEqual(["payroll_link_stale"]);
  });

  it("reports a failing check and goes on to the next tenant", async () => {
    const errors: string[] = [];
    const s = new AutomationNoticeScheduler({
      tenants: { activeTenantIds: () => [TENANT, "t2"] },
      notices: { record: async () => true },
      failures: null,
      scan: null,
      payrollLinks: {
        resolve: async (tenantId) =>
          tenantId === TENANT
            ? async () => {
                throw new Error("directory down");
              }
            : null,
        everyMs: 3_600_000,
        recipients: async () => [],
        toldAt: async () => new Map(),
        reminderEveryMs: PAYROLL_LINK_STALE_REMINDER_EVERY_MS,
        membershipChangedAt: async () => new Map(),
      },
      now: () => new Date(NOW),
      onError: (_err, where) => errors.push(`${where.pass}:${where.tenantId ?? ""}`),
    });
    await s.tick();
    expect(errors).toEqual([`payroll_link_stale:${TENANT}`]);
  });
});
