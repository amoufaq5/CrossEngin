import { JobDeclarationSchema, type JobDeclaration } from "@crossengin/jobs";
import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { SET_TENANT_CONTEXT_SQL } from "@crossengin/workflow-runtime-pg";
import { describe, expect, it } from "vitest";

import {
  JOB_INVOKE_ENQUEUE_REMEDY,
  PostgresJobInvoker,
  buildActionRoleMap,
  type JobInvocationFailure,
} from "./job-invoke.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const NOW = () => new Date("2026-05-17T12:00:00.000Z");

interface Call {
  readonly sql: string;
  readonly params: readonly unknown[] | undefined;
}

/** The two statement kinds this producer emits, selected by predicate rather than by index. */
const inserts = (calls: readonly Call[]): readonly Call[] =>
  calls.filter((c) => c.sql.includes("INSERT INTO meta.job_runs"));
const contexts = (calls: readonly Call[]): readonly Call[] =>
  calls.filter((c) => c.sql.includes(SET_TENANT_CONTEXT_SQL));

/**
 * `transaction` must RUN its callback, handing it this same recording connection.
 * `enqueueUserInvokedJob` wraps its batch in `withTenantContext`, so a `transaction` that discarded
 * its callback recorded no statement *and* resolved `undefined` — which here surfaced as
 * `Cannot read properties of undefined (reading 'map')` from the producer's own return mapping, a
 * failure that names nothing about the fake (CLAUDE.md's `Tests` convention, seventh member).
 *
 * The `set_config` branch is first: its statement begins with `SELECT`, so any later branch keying
 * on that word would hand it another statement's rows (ADR-0363).
 */
function mockConn(calls: Call[]): PgConnection {
  const conn: PgConnection = {
    query: (async (sql: string, params?: readonly unknown[]): Promise<PgQueryResult> => {
      calls.push({ sql, params });
      if (sql.includes(SET_TENANT_CONTEXT_SQL)) return { rows: [], rowCount: 1 };
      return { rows: [{ run_id: params?.[3] }], rowCount: 1 };
    }) as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>) =>
      fn(conn)) as PgConnection["transaction"],
    withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return conn;
}

const reindexJob: JobDeclaration = JobDeclarationSchema.parse({
  id: "reindex-catalog",
  name: "reindex-catalog",
  trigger: { kind: "userInvoked", action: "reindex-catalog" },
  onFailure: { strategy: "dead-letter" },
});

const unexpectedError = (f: JobInvocationFailure): never => {
  throw new Error(`unexpected enqueue failure: ${String(f.error)}`);
};

describe("PostgresJobInvoker", () => {
  it("enqueues a userInvoked run for a matching action and maps the result", async () => {
    const calls: Call[] = [];
    const invoker = new PostgresJobInvoker(mockConn(calls), [reindexJob], {
      now: NOW,
      servedJobIds: () => ["reindex-catalog"],
      onError: unexpectedError,
    });
    const outcome = await invoker.invoke({
      callerRoles: [],
      invokeRolesOverridden: false,
      tenantId: TENANT,
      action: "reindex-catalog",
      data: { scope: "all" },
      idempotencyKey: "inv-1",
    });

    expect(outcome.kind).toBe("enqueued");
    const runs = outcome.kind === "enqueued" ? outcome.runs : [];
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ jobId: "reindex-catalog", inserted: true });
    const ins = inserts(calls);
    expect(ins).toHaveLength(1);
    expect(ins[0]!.params?.[0]).toBe(TENANT);
    expect(ins[0]!.params?.[2]).toBe("userInvoked");
    // Nothing but that insert and its tenant context is issued.
    expect(calls).toHaveLength(ins.length + contexts(calls).length);
  });

  it("returns an empty list when no userInvoked job matches the action", async () => {
    const calls: Call[] = [];
    const invoker = new PostgresJobInvoker(mockConn(calls), [reindexJob], {
      now: NOW,
      servedJobIds: () => ["reindex-catalog"],
      onError: unexpectedError,
    });
    const outcome = await invoker.invoke({
      callerRoles: [],
      invokeRolesOverridden: false,
      tenantId: TENANT,
      action: "unknown",
      data: {},
    });
    expect(outcome).toEqual({ kind: "no_listener" });
    // Not one statement, so no transaction is opened and no context is set when nothing is planned.
    expect(calls).toHaveLength(0);
  });

  it("establishes the tenant RLS context, with the tenant bound rather than interpolated", async () => {
    const calls: Call[] = [];
    const invoker = new PostgresJobInvoker(mockConn(calls), [reindexJob], {
      now: NOW,
      servedJobIds: () => ["reindex-catalog"],
      onError: unexpectedError,
    });
    await invoker.invoke({
      callerRoles: [],
      invokeRolesOverridden: false,
      tenantId: TENANT,
      action: "reindex-catalog",
      data: {},
      idempotencyKey: "inv-2",
    });

    // `meta.job_runs` carries exactly one ALL-scope isolation policy with a NULL WITH CHECK, so its
    // USING doubles as the write check: with no context the predicate is `tenant_id = NULL`, never
    // true, and the INSERT is refused 42501 as any role but the table's owner (ADR-0389).
    const ctx = contexts(calls);
    expect(ctx).toHaveLength(1);
    expect(ctx[0]!.sql).toBe(SET_TENANT_CONTEXT_SQL);
    // Bound as `$1`, never interpolated — a tenant id must not reach SQL text.
    expect(ctx[0]!.params).toEqual([TENANT]);
    expect(ctx[0]!.sql).not.toContain(TENANT);
    expect(ctx[0]!.sql).toContain("$1");
    // And it precedes the insert it exists to admit.
    expect(calls.indexOf(ctx[0]!)).toBeLessThan(calls.indexOf(inserts(calls)[0]!));
  });
});

describe("PostgresJobInvoker served gating and enqueue failures (ADR-0469)", () => {
  const otherJob: JobDeclaration = JobDeclarationSchema.parse({
    id: "reindex-search",
    name: "reindex-search",
    trigger: { kind: "userInvoked", action: "reindex-catalog" },
    onFailure: { strategy: "dead-letter" },
  });

  it("refuses not_served before issuing any statement when no matching job is served", async () => {
    const calls: Call[] = [];
    const invoker = new PostgresJobInvoker(mockConn(calls), [reindexJob], {
      now: NOW,
      servedJobIds: () => [],
      onError: unexpectedError,
    });
    const outcome = await invoker.invoke({
      callerRoles: [],
      invokeRolesOverridden: false,
      tenantId: TENANT,
      action: "reindex-catalog",
      data: {},
    });
    expect(outcome).toEqual({ kind: "not_served", jobIds: ["reindex-catalog"] });
    expect(calls).toHaveLength(0);
  });

  it("enqueues only the served jobs and names the unserved ones beside them", async () => {
    const calls: Call[] = [];
    const invoker = new PostgresJobInvoker(mockConn(calls), [reindexJob, otherJob], {
      now: NOW,
      servedJobIds: () => ["reindex-catalog"],
      onError: unexpectedError,
    });
    const outcome = await invoker.invoke({
      callerRoles: [],
      invokeRolesOverridden: false,
      tenantId: TENANT,
      action: "reindex-catalog",
      data: {},
    });
    expect(outcome.kind).toBe("enqueued");
    if (outcome.kind !== "enqueued") return;
    expect(outcome.runs.map((r) => r.jobId)).toEqual(["reindex-catalog"]);
    expect(outcome.unservedJobIds).toEqual(["reindex-search"]);
    expect(inserts(calls).map((c) => c.params?.[1])).toEqual(["reindex-catalog"]);
  });

  it("answers queue_unavailable and reports the run ids and the remedy when the enqueue throws", async () => {
    const failures: JobInvocationFailure[] = [];
    const conn: PgConnection = {
      ...mockConn([]),
      transaction: (async () => {
        throw new Error("permission denied for table job_runs");
      }) as PgConnection["transaction"],
    };
    const invoker = new PostgresJobInvoker(conn, [reindexJob], {
      now: NOW,
      servedJobIds: () => ["reindex-catalog"],
      onError: (f) => void failures.push(f),
    });
    const outcome = await invoker.invoke({
      callerRoles: [],
      invokeRolesOverridden: false,
      tenantId: TENANT,
      action: "reindex-catalog",
      data: {},
      idempotencyKey: "inv-3",
    });
    expect(outcome).toEqual({ kind: "queue_unavailable" });
    expect(failures).toHaveLength(1);
    expect(failures[0]!.action).toBe("reindex-catalog");
    expect(failures[0]!.tenantId).toBe(TENANT);
    expect(failures[0]!.remedy).toBe(JOB_INVOKE_ENQUEUE_REMEDY);
    // The id is the one the statement was writing: a successful run with the same key gets it too.
    const calls: Call[] = [];
    const ok = await new PostgresJobInvoker(mockConn(calls), [reindexJob], {
      now: NOW,
      servedJobIds: () => ["reindex-catalog"],
      onError: unexpectedError,
    }).invoke({
      callerRoles: [],
      invokeRolesOverridden: false,
      tenantId: TENANT,
      action: "reindex-catalog",
      data: {},
      idempotencyKey: "inv-3",
    });
    expect(ok.kind === "enqueued" ? ok.runs.map((r) => r.runId) : []).toEqual(failures[0]!.runIds);
  });
});

describe("PostgresJobInvoker per company (ADR-0541)", () => {
  it("matches the invoking tenant's own jobs and asks its served set by tenant", async () => {
    const calls: Call[] = [];
    const askedJobs: string[] = [];
    const askedServed: string[] = [];
    const invoker = new PostgresJobInvoker(
      mockConn(calls),
      async (tenantId) => {
        askedJobs.push(tenantId);
        return tenantId === TENANT ? [reindexJob] : [];
      },
      {
        now: NOW,
        servedJobIds: async (tenantId) => {
          askedServed.push(tenantId);
          return tenantId === TENANT ? ["reindex-catalog"] : [];
        },
        onError: unexpectedError,
      },
    );
    expect(
      (
        await invoker.invoke({
          callerRoles: [],
          invokeRolesOverridden: false,
          tenantId: TENANT,
          action: "reindex-catalog",
          data: {},
        })
      ).kind,
    ).toBe("enqueued");
    const other = "00000000-0000-4000-8000-000000000002";
    expect(
      await invoker.invoke({
        callerRoles: [],
        invokeRolesOverridden: false,
        tenantId: other,
        action: "reindex-catalog",
        data: {},
      }),
    ).toEqual({ kind: "no_listener" });
    expect(askedJobs).toEqual([TENANT, other]);
    expect(askedServed).toEqual([TENANT, other]);
    expect(inserts(calls).every((c) => c.params?.[0] === TENANT)).toBe(true);
  });
});

describe("buildActionRoleMap", () => {
  it("parses action:role specs, accumulating roles per action", () => {
    const map = buildActionRoleMap([
      "reindex-catalog:catalog_admin",
      "reindex-catalog:ops_admin",
      "export-report:analyst",
    ]);
    expect([...map.get("reindex-catalog")!].sort()).toEqual(["catalog_admin", "ops_admin"]);
    expect([...map.get("export-report")!]).toEqual(["analyst"]);
    expect(map.has("other")).toBe(false);
  });

  it("throws on a malformed spec (no colon / empty side)", () => {
    expect(() => buildActionRoleMap(["noColon"])).toThrow(/expected action:role/);
    expect(() => buildActionRoleMap([":role"])).toThrow(/expected action:role/);
    expect(() => buildActionRoleMap(["action:"])).toThrow(/expected action:role/);
  });
});

describe("PostgresJobInvoker — a job's own invokeRoles (ADR-0554)", () => {
  const restricted: JobDeclaration = JobDeclarationSchema.parse({
    id: "reindex-catalog",
    name: "reindex-catalog",
    trigger: { kind: "userInvoked", action: "reindex-catalog" },
    onFailure: { strategy: "dead-letter" },
    invokeRoles: ["catalog_admin"],
  });
  const make = (
    calls: Call[],
    jobs: readonly JobDeclaration[] | ((t: string) => Promise<readonly JobDeclaration[]>),
  ) =>
    new PostgresJobInvoker(mockConn(calls), jobs, {
      now: NOW,
      servedJobIds: () => ["reindex-catalog"],
      onError: unexpectedError,
    });

  it("refuses a caller holding none of the declared roles, enqueuing nothing", async () => {
    const calls: Call[] = [];
    const outcome = await make(calls, [restricted]).invoke({
      tenantId: TENANT,
      action: "reindex-catalog",
      data: {},
      callerRoles: ["erp_viewer"],
      invokeRolesOverridden: false,
    });
    expect(outcome).toEqual({
      kind: "role_required",
      jobIds: ["reindex-catalog"],
      requiredRoles: ["catalog_admin"],
    });
    expect(calls).toEqual([]);
  });

  it("admits a caller holding one of them", async () => {
    const calls: Call[] = [];
    const outcome = await make(calls, [restricted]).invoke({
      tenantId: TENANT,
      action: "reindex-catalog",
      data: {},
      callerRoles: ["erp_viewer", "catalog_admin"],
      invokeRolesOverridden: false,
    });
    expect(outcome.kind).toBe("enqueued");
    expect(inserts(calls)).toHaveLength(1);
  });

  it("refuses before the served check, so an unserved job is not disclosed to a caller who may not start it", async () => {
    const invoker = new PostgresJobInvoker(mockConn([]), [restricted], {
      now: NOW,
      servedJobIds: () => [],
      onError: unexpectedError,
    });
    const outcome = await invoker.invoke({
      tenantId: TENANT,
      action: "reindex-catalog",
      data: {},
      callerRoles: [],
      invokeRolesOverridden: false,
    });
    expect(outcome.kind).toBe("role_required");
  });

  it("leaves the declaration to the operator's override when the action has one", async () => {
    const calls: Call[] = [];
    const outcome = await make(calls, [restricted]).invoke({
      tenantId: TENANT,
      action: "reindex-catalog",
      data: {},
      callerRoles: ["ops_admin"],
      invokeRolesOverridden: true,
    });
    expect(outcome.kind).toBe("enqueued");
  });

  it("reads each company's own declaration: one narrows, the other does not", async () => {
    const OTHER = "00000000-0000-4000-8000-000000000002";
    const perCompany = async (t: string): Promise<readonly JobDeclaration[]> =>
      t === TENANT ? [restricted] : [reindexJob];
    const invoker = make([], perCompany);
    const ask = (tenantId: string) =>
      invoker.invoke({
        tenantId,
        action: "reindex-catalog",
        data: {},
        callerRoles: ["erp_viewer"],
        invokeRolesOverridden: false,
      });
    expect((await ask(TENANT)).kind).toBe("role_required");
    expect((await ask(OTHER)).kind).toBe("enqueued");
  });
});
