import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import {
  sweepSubjectAccessDeadlines,
  formatSubjectAccessDeadlineFinding,
} from "./subject-access-deadline-sweep.js";
import { PostgresSubjectAccessRequestStore } from "./subject-access-request-store.js";

const TENANT = "01890a5d-ac96-774b-bcce-b302099a8057";
const ALICE = "01890a5d-ac96-774b-bcce-b302099a80aa";
const BOB = "01890a5d-ac96-774b-bcce-b302099a80bb";
const DIGEST = "a".repeat(64);

function row(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    request_id: "sar_test00000001",
    tenant_id: TENANT,
    subject_id: null,
    subject_entity: "Employee",
    subject_field: "work_email",
    subject_identifier_digest: DIGEST,
    digest_key_version: 1,
    legal_basis: "gdpr_article_15",
    status: "submitted",
    submitted_at: new Date("2026-01-31T10:00:00.000Z"),
    submitted_by: ALICE,
    submitted_by_contact: null,
    deadline_at: new Date("2026-02-28T23:59:59.999Z"),
    deadline_time_zone: null,
    extension_notice_queued_at: null,
    deadline_extended_at: null,
    deadline_extended_by: null,
    deadline_extension_reason: null,
    verified_at: null,
    verified_by: null,
    in_progress_at: null,
    completed_at: null,
    completed_by: null,
    rejected_at: null,
    rejected_by: null,
    rejected_reason: null,
    deferred_until: null,
    deferral_reason: null,
    requested_format: "json",
    include_derived_data: false,
    node_count: 0,
    edge_count: 0,
    bytes_produced: null,
    bundle_sha256: null,
    bundle_storage_uri: null,
    bundle_encryption_key_fingerprint: null,
    delivered_at: null,
    download_count: 0,
    max_downloads: 3,
    notes: null,
    ...over,
  };
}

interface Recorded {
  readonly sql: string;
  readonly params: readonly unknown[];
}

/** Runs the transaction callback, records every statement, and answers data statements from `rows`. */
function fakeConn(rows: () => readonly Record<string, unknown>[]): {
  conn: PgConnection;
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const query = async <R>(
    sql: string,
    params: readonly unknown[] = [],
  ): Promise<PgQueryResult<R>> => {
    assertBindArity(sql, params);
    calls.push({ sql, params });
    // The context statement first: it begins with SELECT and must not be handed a data row (ADR-0363).
    if (/set_config/.test(sql)) return { rows: [] as R[], rowCount: 1 } as PgQueryResult<R>;
    const out = rows() as R[];
    return { rows: out, rowCount: out.length } as PgQueryResult<R>;
  };
  const conn: PgConnection = {
    query,
    transaction: async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> => fn(conn),
    close: async () => {},
  } as unknown as PgConnection;
  return { conn, calls };
}

const data = (calls: Recorded[]): Recorded[] => calls.filter((c) => !/set_config/.test(c.sql));

describe("PostgresSubjectAccessRequestStore", () => {
  it("sets the tenant's context and names the tenant in every statement's predicate", async () => {
    const { conn, calls } = fakeConn(() => [row()]);
    const store = new PostgresSubjectAccessRequestStore(conn);
    await store.read(TENANT, "sar_test00000001");
    await store.list(TENANT, { statuses: null, limit: 10 });
    await store.unanswered(TENANT, ["submitted"], 10);
    await store.answeredLate(TENANT, 10);
    expect(calls.filter((c) => /set_config/.test(c.sql))).toHaveLength(4);
    for (const c of data(calls)) {
      expect(c.sql).toMatch(/tenant_id = \$1::uuid/);
      expect(c.params[0]).toBe(TENANT);
    }
  });

  it("inserts a submitted request with its digest and never an identifier value", async () => {
    const { conn, calls } = fakeConn(() => [row()]);
    const store = new PostgresSubjectAccessRequestStore(conn);
    const r = await store.submit({
      requestId: "sar_test00000001",
      tenantId: TENANT,
      legalBasis: "gdpr_article_15",
      subjectEntity: "Employee",
      subjectField: "work_email",
      subjectIdentifierDigest: DIGEST,
      digestKeyVersion: 1,
      submittedAt: "2026-01-31T10:00:00.000Z",
      submittedBy: ALICE,
      deadlineAt: "2026-02-28T23:59:59.999Z",
      deadlineTimeZone: "UTC",
    });
    expect(r.status).toBe("submitted");
    const insert = data(calls)[0]!;
    expect(insert.sql).toMatch(/INSERT INTO/);
    expect(insert.params).toContain(DIGEST);
  });

  it("re-asserts four-eyes and the source status in the verification's own predicate", async () => {
    const { conn, calls } = fakeConn(() => [
      row({ status: "verified", verified_at: new Date("2026-02-01T00:00:00Z"), verified_by: BOB }),
    ]);
    const store = new PostgresSubjectAccessRequestStore(conn);
    const r = await store.transition(TENANT, "sar_test00000001", ["submitted"], {
      to: "verified",
      verifiedAt: "2026-02-01T00:00:00.000Z",
      verifiedBy: BOB,
    });
    expect(r?.verifiedBy).toBe(BOB);
    const u = data(calls)[0]!;
    expect(u.sql).toMatch(/status = ANY\(\$3::text\[\]\)/);
    expect(u.sql).toMatch(/submitted_by IS DISTINCT FROM \$5/);
  });

  it("answers null when the precondition no longer holds", async () => {
    const { conn } = fakeConn(() => []);
    const store = new PostgresSubjectAccessRequestStore(conn);
    expect(
      await store.extend(TENANT, "sar_test00000001", {
        deadlineAt: "2026-04-30T23:59:59.999Z",
        deadlineExtendedAt: "2026-02-01T00:00:00.000Z",
        deadlineExtendedBy: BOB,
        deadlineExtensionReason: "complex",
        expectedDeadlineAt: "2026-02-28T23:59:59.999Z",
      }),
    ).toBeNull();
  });

  it("extends once, against the deadline the plan read", async () => {
    const { conn, calls } = fakeConn(() => [
      row({
        deadline_at: new Date("2026-04-30T23:59:59.999Z"),
        deadline_extended_at: new Date("2026-02-01T00:00:00Z"),
        deadline_extended_by: BOB,
        deadline_extension_reason: "complex",
      }),
    ]);
    const store = new PostgresSubjectAccessRequestStore(conn);
    await store.extend(TENANT, "sar_test00000001", {
      deadlineAt: "2026-04-30T23:59:59.999Z",
      deadlineExtendedAt: "2026-02-01T00:00:00.000Z",
      deadlineExtendedBy: BOB,
      deadlineExtensionReason: "complex",
      expectedDeadlineAt: "2026-02-28T23:59:59.999Z",
    });
    const u = data(calls)[0]!;
    expect(u.sql).toMatch(/deadline_extended_at IS NULL/);
    expect(u.sql).toMatch(/deadline_at = \$7::timestamptz/);
  });

  it("returns a row the contract refuses beside the readable ones, not instead of them", async () => {
    const { conn } = fakeConn(() => [
      row(),
      row({
        request_id: "sar_test00000002",
        submitted_by: ALICE,
        verified_by: ALICE,
        status: "verified",
        verified_at: new Date("2026-02-01T00:00:00Z"),
      }),
    ]);
    const store = new PostgresSubjectAccessRequestStore(conn);
    const page = await store.unanswered(TENANT, ["submitted", "verified"], 10);
    expect(page.records.map((r) => r.id)).toEqual(["sar_test00000001"]);
    expect(page.unreadable.map((u) => u.identity)).toEqual(["sar_test00000002"]);
  });
});

describe("the follow-ups of ADR-0600", () => {
  it("reads subject_id as the data subject's own ds_ id, translated in the tenant, so a row is always readable", async () => {
    const { conn, calls } = fakeConn(() => [row({ subject_id: "ds_ann000000001" })]);
    const store = new PostgresSubjectAccessRequestStore(conn);
    const r = await store.read(TENANT, "sar_test00000001");
    expect(r?.subjectId).toBe("ds_ann000000001");
    const select = data(calls)[0]!.sql;
    expect(select).toMatch(/SELECT ds\.subject_id FROM "meta"\."data_subjects" ds/);
    expect(select).toMatch(/ds\.tenant_id = subject_access_requests\.tenant_id/);
  });

  it("stores the zone the deadline was counted in and the contact address", async () => {
    const { conn, calls } = fakeConn(() => [
      row({
        deadline_at: new Date("2026-02-28T19:59:59.999Z"),
        deadline_time_zone: "Asia/Dubai",
        submitted_by_contact: "ann@example.test",
      }),
    ]);
    const store = new PostgresSubjectAccessRequestStore(conn);
    const r = await store.submit({
      requestId: "sar_test00000001",
      tenantId: TENANT,
      legalBasis: "gdpr_article_15",
      subjectEntity: "Employee",
      subjectField: "work_email",
      subjectIdentifierDigest: DIGEST,
      digestKeyVersion: 1,
      submittedAt: "2026-01-31T10:00:00.000Z",
      submittedBy: ALICE,
      deadlineAt: "2026-02-28T19:59:59.999Z",
      deadlineTimeZone: "Asia/Dubai",
      submittedByContact: "ann@example.test",
    });
    expect(r.deadlineTimeZone).toBe("Asia/Dubai");
    const insert = data(calls)[0]!;
    expect(insert.params).toContain("Asia/Dubai");
    expect(insert.params).toContain("ann@example.test");
  });

  const extended = row({
    submitted_by_contact: "ann@example.test",
    deadline_at: new Date("2026-04-30T23:59:59.999Z"),
    deadline_extended_at: new Date("2026-02-01T00:00:00Z"),
    deadline_extended_by: BOB,
    deadline_extension_reason: "complex",
    extension_notice_queued_at: new Date("2026-02-01T00:00:00Z"),
  });
  const EXTENSION = {
    deadlineAt: "2026-04-30T23:59:59.999Z",
    deadlineExtendedAt: "2026-02-01T00:00:00.000Z",
    deadlineExtendedBy: BOB,
    deadlineExtensionReason: "complex",
    expectedDeadlineAt: "2026-02-28T23:59:59.999Z",
  };

  it("records the subject's notice on the extension's own transaction, and stamps when", async () => {
    const { conn, calls } = fakeConn(() => [extended]);
    const told: { tenantId: string; requestId: string; queuedAt: string; sawTx: boolean }[] = [];
    const store = new PostgresSubjectAccessRequestStore(conn, {
      extensionNotice: async (tx, n) => {
        told.push({ ...n, sawTx: tx === conn });
        return true;
      },
    });
    const r = await store.extend(TENANT, "sar_test00000001", EXTENSION);
    expect(r?.extensionNoticeQueuedAt).toBe("2026-02-01T00:00:00.000Z");
    expect(told).toEqual([
      {
        tenantId: TENANT,
        requestId: "sar_test00000001",
        queuedAt: "2026-02-01T00:00:00.000Z",
        sawTx: true,
      },
    ]);
    const u = data(calls)[0]!;
    expect(u.sql).toMatch(
      /extension_notice_queued_at = CASE WHEN submitted_by_contact ~ \$10 THEN \$9::timestamptz ELSE NULL END/,
    );
    expect(u.params[8]).toBe("2026-02-01T00:00:00.000Z");
  });

  it("records no notice where none was stamped, and stamps none where nothing records them", async () => {
    const noContact = fakeConn(() => [
      { ...extended, submitted_by_contact: null, extension_notice_queued_at: null },
    ]);
    let calls = 0;
    await new PostgresSubjectAccessRequestStore(noContact.conn, {
      extensionNotice: async () => {
        calls += 1;
        return true;
      },
    }).extend(TENANT, "sar_test00000001", EXTENSION);
    expect(calls).toBe(0);
    const unwired = fakeConn(() => [{ ...extended, extension_notice_queued_at: null }]);
    const store = new PostgresSubjectAccessRequestStore(unwired.conn);
    expect(store.queuesExtensionNotices).toBe(false);
    await store.extend(TENANT, "sar_test00000001", EXTENSION);
    expect(data(unwired.calls)[0]!.params[8]).toBeNull();
  });

  it("rolls the extension back when its notice cannot be recorded", async () => {
    const { conn } = fakeConn(() => [extended]);
    const store = new PostgresSubjectAccessRequestStore(conn, {
      extensionNotice: async () => {
        throw new Error("ledger refused");
      },
    });
    await expect(store.extend(TENANT, "sar_test00000001", EXTENSION)).rejects.toThrow(
      "ledger refused",
    );
  });

  it("reads the contact and the notice's facts in the tenant, at send time", async () => {
    const { conn, calls } = fakeConn(() => [extended]);
    const store = new PostgresSubjectAccessRequestStore(conn);
    expect(await store.contactFor(TENANT, "sar_test00000001")).toBe("ann@example.test");
    expect(await store.extensionNoticeFacts(TENANT, "sar_test00000001")).toEqual({
      deadlineExtensionReason: "complex",
      deadlineAt: "2026-04-30T23:59:59.999Z",
      deadlineTimeZone: null,
      submittedAt: "2026-01-31T10:00:00.000Z",
    });
    expect(calls.filter((c) => /set_config/.test(c.sql))).toHaveLength(2);
    const empty = fakeConn(() => []);
    expect(
      await new PostgresSubjectAccessRequestStore(empty.conn).contactFor(
        TENANT,
        "sar_gone00000001",
      ),
    ).toBeUndefined();
  });
});

describe("sweepSubjectAccessDeadlines", () => {
  it("reports an approaching and a breached request and stays silent about one with time", async () => {
    const waiting = [
      row({ request_id: "sar_breached0001", deadline_at: new Date("2026-02-28T23:59:59.999Z") }),
      row({
        request_id: "sar_approach0001",
        submitted_at: new Date("2026-02-20T10:00:00Z"),
        deadline_at: new Date("2026-03-20T23:59:59.999Z"),
      }),
      row({
        request_id: "sar_plenty000001",
        submitted_at: new Date("2026-03-10T10:00:00Z"),
        deadline_at: new Date("2026-04-10T23:59:59.999Z"),
      }),
    ];
    const late = [
      row({
        request_id: "sar_latereject01",
        status: "rejected",
        rejected_at: new Date("2026-03-05T00:00:00Z"),
        rejected_by: BOB,
        rejected_reason: "unfounded",
      }),
    ];
    const pages = [waiting, late];
    const { conn: c2 } = fakeConn(() => pages.shift() ?? []);
    const report = await sweepSubjectAccessDeadlines(
      TENANT,
      new PostgresSubjectAccessRequestStore(c2),
      {
        now: new Date("2026-03-15T00:00:00Z"),
        warningDays: 7,
      },
    );
    const byId = Object.fromEntries(report.findings.map((f) => [f.requestId, f.standing]));
    expect(byId).toEqual({
      sar_breached0001: "breached",
      sar_approach0001: "approaching",
      sar_latereject01: "answered_late",
    });
    expect(report.examined).toBe(4);
    expect(report.complete).toBe(true);
    const line = formatSubjectAccessDeadlineFinding(
      TENANT,
      report.findings.find((f) => f.standing === "breached")!,
    );
    expect(line).toContain("sar_breached0001");
    expect(line).not.toContain(DIGEST);
  });

  it("counts a request answered between its two reads once", async () => {
    const pages = [
      [row()],
      [
        row({
          status: "rejected",
          rejected_at: new Date("2026-03-05T00:00:00Z"),
          rejected_by: BOB,
          rejected_reason: "x",
        }),
      ],
    ];
    const { conn } = fakeConn(() => pages.shift() ?? []);
    const report = await sweepSubjectAccessDeadlines(
      TENANT,
      new PostgresSubjectAccessRequestStore(conn),
      {
        now: new Date("2026-03-15T00:00:00Z"),
        warningDays: 7,
      },
    );
    expect(report.examined).toBe(1);
    expect(report.findings.map((f) => f.standing)).toEqual(["answered_late"]);
  });
});
