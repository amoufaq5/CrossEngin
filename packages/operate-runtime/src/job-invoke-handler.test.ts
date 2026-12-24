import {
  buildIncomingRequest,
  type HandlerInput,
  type HandlerOutput,
} from "@crossengin/api-gateway-runtime";
import type { Manifest } from "@crossengin/kernel/manifest";
import { describe, expect, it } from "vitest";

import { compileOperateServer } from "./compile.js";
import {
  buildJobInvokeHandler,
  JOB_INVOKE_OPERATION_ID,
  JOB_INVOKE_REFUSALS,
  JOB_QUEUE_RETRY_AFTER_SECONDS,
  type InvokedJobRun,
  type JobInvocationOutcome,
  type JobInvocationRequest,
  type JobInvoker,
} from "./job-invoke-handler.js";
import { OPENAPI_OPERATION_ID, routeRefusalComponent } from "./openapi.js";
import { InMemoryEntityStore } from "./store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";

function invokerOf(runs: readonly InvokedJobRun[], captured?: JobInvocationRequest[]): JobInvoker {
  return {
    invoke: async (req) => {
      captured?.push(req);
      return runs.length === 0
        ? { kind: "no_listener" }
        : { kind: "enqueued", runs, unservedJobIds: [] };
    },
  };
}

function input(overrides: Partial<HandlerInput>): HandlerInput {
  return {
    request: {} as HandlerInput["request"],
    route: {} as HandlerInput["route"],
    principal: { tenantId: TENANT } as HandlerInput["principal"],
    params: {},
    parsedBody: null,
    ...overrides,
  };
}

function body(output: HandlerOutput): unknown {
  return output.kind === "json" ? output.body : undefined;
}

describe("buildJobInvokeHandler", () => {
  it("202s with the enqueued runs for a matching action", async () => {
    const captured: JobInvocationRequest[] = [];
    const handler = buildJobInvokeHandler(
      invokerOf([{ jobId: "reindex", runId: "run-1", inserted: true }], captured),
    );
    const out = await handler(
      input({ parsedBody: { action: "reindex-catalog", data: { scope: "all" } } }),
    );
    expect(out.status).toBe(202);
    expect(body(out)).toEqual({
      action: "reindex-catalog",
      runs: [{ jobId: "reindex", runId: "run-1", inserted: true }],
    });
    expect(captured[0]).toEqual({
      tenantId: TENANT,
      action: "reindex-catalog",
      data: { scope: "all" },
      callerRoles: [],
      invokeRolesOverridden: false,
    });
  });

  it("passes an idempotencyKey through and defaults data to {}", async () => {
    const captured: JobInvocationRequest[] = [];
    const handler = buildJobInvokeHandler(
      invokerOf([{ jobId: "j", runId: "r", inserted: true }], captured),
    );
    await handler(input({ parsedBody: { action: "run", idempotencyKey: "k1" } }));
    expect(captured[0]).toEqual({
      tenantId: TENANT,
      action: "run",
      data: {},
      idempotencyKey: "k1",
      callerRoles: [],
      invokeRolesOverridden: false,
    });
  });

  it("404s when no job listens for the action", async () => {
    const handler = buildJobInvokeHandler(invokerOf([]));
    const out = await handler(input({ parsedBody: { action: "unknown-action" } }));
    expect(out.status).toBe(404);
    expect(body(out)).toMatchObject({ error: "no_job_for_action" });
  });

  it("400s on a missing/blank action", async () => {
    const handler = buildJobInvokeHandler(invokerOf([]));
    expect((await handler(input({ parsedBody: {} }))).status).toBe(400);
    expect((await handler(input({ parsedBody: { action: "   " } }))).status).toBe(400);
  });

  it("401s when the principal has no tenant (tenant is authoritative, never a body field)", async () => {
    const handler = buildJobInvokeHandler(invokerOf([{ jobId: "j", runId: "r", inserted: true }]));
    const out = await handler(
      input({ principal: null, parsedBody: { action: "run", tenantId: "spoofed" } }),
    );
    expect(out.status).toBe(401);
  });

  describe("role gating", () => {
    const runsInvoker = invokerOf([{ jobId: "j", runId: "r", inserted: true }]);
    const principalRoles = (p: { primaryRole?: string } | null) => ({
      primaryRole: (p?.primaryRole ?? "viewer") as string,
      secondaryRoles: [] as readonly string[],
    });

    function principalWithRole(role: string): HandlerInput["principal"] {
      return { tenantId: TENANT, primaryRole: role } as unknown as HandlerInput["principal"];
    }

    it("202s when the caller's role is in the allow-list", async () => {
      const handler = buildJobInvokeHandler(runsInvoker, {
        allowedRoles: new Set(["ops_admin"]),
        principalRoles: principalRoles as never,
      });
      const out = await handler(
        input({ principal: principalWithRole("ops_admin"), parsedBody: { action: "run" } }),
      );
      expect(out.status).toBe(202);
    });

    it("403s when the caller's role is not in the allow-list", async () => {
      const handler = buildJobInvokeHandler(runsInvoker, {
        allowedRoles: new Set(["ops_admin"]),
        principalRoles: principalRoles as never,
      });
      const out = await handler(
        input({ principal: principalWithRole("cashier"), parsedBody: { action: "run" } }),
      );
      expect(out.status).toBe(403);
      expect(body(out)).toMatchObject({ error: "forbidden" });
    });

    it("is fail-closed: an allow-list with no principalRoles bridge denies everyone", async () => {
      const handler = buildJobInvokeHandler(runsInvoker, { allowedRoles: new Set(["ops_admin"]) });
      const out = await handler(
        input({ principal: principalWithRole("ops_admin"), parsedBody: { action: "run" } }),
      );
      expect(out.status).toBe(403);
    });

    it("is open when no allow-list is set (any authenticated tenant principal)", async () => {
      const handler = buildJobInvokeHandler(runsInvoker, {
        principalRoles: principalRoles as never,
      });
      const out = await handler(
        input({ principal: principalWithRole("cashier"), parsedBody: { action: "run" } }),
      );
      expect(out.status).toBe(202);
    });

    it("a per-action rule overrides the default allow-list for that action", async () => {
      const handler = buildJobInvokeHandler(runsInvoker, {
        allowedRoles: new Set(["ops_admin"]),
        rolesByAction: new Map([["reindex-catalog", new Set(["catalog_admin"])]]),
        principalRoles: principalRoles as never,
      });
      // catalog_admin is allowed for reindex-catalog (per-action) but NOT the default ops_admin list
      expect(
        (
          await handler(
            input({
              principal: principalWithRole("catalog_admin"),
              parsedBody: { action: "reindex-catalog" },
            }),
          )
        ).status,
      ).toBe(202);
      // ops_admin (default) is NOT in the reindex-catalog override → 403
      expect(
        (
          await handler(
            input({
              principal: principalWithRole("ops_admin"),
              parsedBody: { action: "reindex-catalog" },
            }),
          )
        ).status,
      ).toBe(403);
      // an action with no per-action rule falls back to the default list → ops_admin allowed
      expect(
        (
          await handler(
            input({
              principal: principalWithRole("ops_admin"),
              parsedBody: { action: "other-action" },
            }),
          )
        ).status,
      ).toBe(202);
    });

    it("a per-action rule with no default gates only that action, leaving others open", async () => {
      const handler = buildJobInvokeHandler(runsInvoker, {
        rolesByAction: new Map([["reindex-catalog", new Set(["catalog_admin"])]]),
        principalRoles: principalRoles as never,
      });
      // gated action denies a non-matching role
      expect(
        (
          await handler(
            input({
              principal: principalWithRole("cashier"),
              parsedBody: { action: "reindex-catalog" },
            }),
          )
        ).status,
      ).toBe(403);
      // un-listed action is open
      expect(
        (
          await handler(
            input({
              principal: principalWithRole("cashier"),
              parsedBody: { action: "free-action" },
            }),
          )
        ).status,
      ).toBe(202);
    });
  });

  describe("an invocation that would be accepted for nothing, or not enqueued at all", () => {
    const outcomeOf = (outcome: JobInvocationOutcome | (() => never)): JobInvoker => ({
      invoke: async () => (typeof outcome === "function" ? outcome() : outcome),
    });

    it("409s job_not_served naming the action and the jobs, rather than a 202 for work nothing runs", async () => {
      const handler = buildJobInvokeHandler(outcomeOf({ kind: "not_served", jobIds: ["reindex"] }));
      const out = await handler(input({ parsedBody: { action: "reindex-catalog" } }));
      expect(out.status).toBe(409);
      expect(body(out)).toMatchObject({ error: "job_not_served", jobIds: ["reindex"] });
      expect(JSON.stringify(body(out))).toContain("reindex-catalog");
    });

    it("503s job_queue_unavailable with a retry-after when the enqueue failed", async () => {
      const handler = buildJobInvokeHandler(outcomeOf({ kind: "queue_unavailable" }));
      const out = await handler(input({ parsedBody: { action: "run" } }));
      expect(out.status).toBe(503);
      expect(out.headers).toEqual({ "retry-after": JOB_QUEUE_RETRY_AFTER_SECONDS.toString() });
      expect(body(out)).toMatchObject({ error: "job_queue_unavailable" });
    });

    it("lets an invoker that throws propagate, rather than dressing a defect as an unreported 503", async () => {
      // The queue's own failure is the invoker's `queue_unavailable` (reported through its onError);
      // a throw that reaches the handler is something else, and a silent retryable 503 would claim a
      // queue outage and leave no record of what actually broke.
      const handler = buildJobInvokeHandler(
        outcomeOf(() => {
          throw new Error("planner defect");
        }),
      );
      await expect(handler(input({ parsedBody: { action: "run" } }))).rejects.toThrow(
        "planner defect",
      );
    });

    it("202s the served runs and names the unserved ones it did not enqueue", async () => {
      const handler = buildJobInvokeHandler(
        outcomeOf({
          kind: "enqueued",
          runs: [{ jobId: "a", runId: "r", inserted: true }],
          unservedJobIds: ["b"],
        }),
      );
      const out = await handler(input({ parsedBody: { action: "run" } }));
      expect(out.status).toBe(202);
      expect(body(out)).toEqual({
        action: "run",
        runs: [{ jobId: "a", runId: "r", inserted: true }],
        unservedJobIds: ["b"],
      });
    });
  });
});

describe("buildJobInvokeHandler — a job's own invokeRoles (ADR-0554)", () => {
  const roles =
    (primaryRole: string, secondaryRoles: readonly string[] = []) =>
    () => ({ primaryRole, secondaryRoles });

  it("hands the invoker the caller's roles, primary first", async () => {
    const captured: JobInvocationRequest[] = [];
    const handler = buildJobInvokeHandler(
      invokerOf([{ jobId: "a", runId: "r", inserted: true }], captured),
      {
        principalRoles: roles("clerk", ["catalog_admin"]),
      },
    );
    await handler(input({ parsedBody: { action: "run" } }));
    expect(captured[0]?.callerRoles).toEqual(["clerk", "catalog_admin"]);
    expect(captured[0]?.invokeRolesOverridden).toBe(false);
  });

  it("tells the invoker when the operator overrode the action's roles", async () => {
    const captured: JobInvocationRequest[] = [];
    const handler = buildJobInvokeHandler(
      invokerOf([{ jobId: "a", runId: "r", inserted: true }], captured),
      {
        principalRoles: roles("ops"),
        rolesByAction: new Map([["run", new Set(["ops"])]]),
      },
    );
    await handler(input({ parsedBody: { action: "run" } }));
    expect(captured[0]?.invokeRolesOverridden).toBe(true);
  });

  it("answers the invoker's role refusal as a named 403 carrying the jobs and the roles", async () => {
    const refusing: JobInvoker = {
      invoke: async () => ({
        kind: "role_required",
        jobIds: ["reindex"],
        requiredRoles: ["catalog_admin"],
      }),
    };
    const out = await buildJobInvokeHandler(refusing, { principalRoles: roles("clerk") })(
      input({ parsedBody: { action: "run" } }),
    );
    expect(out.status).toBe(403);
    expect(body(out)).toMatchObject({
      error: "job_invoke_role_required",
      jobIds: ["reindex"],
      requiredRoles: ["catalog_admin"],
    });
  });
});

describe("the invoke route's refusals in the API description (ADR-0554)", () => {
  const MANIFEST: Manifest = {
    manifestVersion: "1.0",
    meta: { name: "Jobs", slug: "test/jobs", version: "1.0.0" },
    entities: [
      { name: "Thing", fields: [{ name: "label", type: { kind: "text", maxLength: 50 } }] },
    ],
  };
  const compile = (withInvoker: boolean) =>
    compileOperateServer(MANIFEST, {
      store: new InMemoryEntityStore(),
      principalRoles: () => ({ primaryRole: "admin" }),
      ...(withInvoker ? { jobInvoker: invokerOf([]) } : {}),
    });
  const documentOf = async (c: ReturnType<typeof compile>): Promise<string> => {
    const route = c.routes.list().find((r) => r.operationId === OPENAPI_OPERATION_ID)!;
    const out = await c.handlers.resolve(OPENAPI_OPERATION_ID)!({
      request: buildIncomingRequest({
        id: "req_jobinvoke00001",
        receivedAt: "2026-12-18T10:00:00.000Z",
        method: "GET",
        path: "/v1/meta/openapi",
        headers: {},
        host: "api.example.com",
        scheme: "https",
        bodyBytes: null,
        clientIp: "203.0.113.1",
        edgeTrust: "untrusted",
      }),
      route,
      principal: { tenantId: TENANT } as HandlerInput["principal"],
      params: {},
      parsedBody: null,
    });
    if (out.kind !== "json" || out.status !== 200) throw new Error(JSON.stringify(out));
    return JSON.stringify(out.body);
  };

  it("declares job_invoke_role_required on the invoke route exactly when it is mounted", async () => {
    expect(JOB_INVOKE_REFUSALS.map((r) => r.code)).toEqual([
      "invalid_request",
      "no_job_for_action",
      "job_not_served",
      "job_queue_unavailable",
      "job_invoke_role_required",
    ]);
    const mounted = compile(true);
    expect(mounted.routes.list().some((r) => r.operationId === JOB_INVOKE_OPERATION_ID)).toBe(true);
    expect(await documentOf(mounted)).toContain(routeRefusalComponent("job_invoke_role_required"));
    expect(await documentOf(compile(false))).not.toContain(
      routeRefusalComponent("job_invoke_role_required"),
    );
  });

  it("declares every code the handler answers, each at the status it answers it with (ADR-0559)", async () => {
    // Read off the handler itself rather than restated: drive each outcome and compare the status and
    // the code it answered with what the declaration says.
    const outcomes: readonly [JobInvocationOutcome | null, unknown][] = [
      [null, {}],
      [{ kind: "no_listener" }, { action: "a" }],
      [{ kind: "not_served", jobIds: ["j"] }, { action: "a" }],
      [{ kind: "queue_unavailable" }, { action: "a" }],
      [{ kind: "role_required", jobIds: ["j"], requiredRoles: ["r"] }, { action: "a" }],
    ];
    const declared = new Map(JOB_INVOKE_REFUSALS.map((r) => [r.code, r.status]));
    const bodyOf = body;
    for (const [outcome, requestBody] of outcomes) {
      const handler = buildJobInvokeHandler({
        invoke: () => Promise.resolve(outcome ?? { kind: "no_listener" }),
      });
      const out = await handler(input({ parsedBody: requestBody as HandlerInput["parsedBody"] }));
      const code = (bodyOf(out) as { error: string }).error;
      expect(declared.get(code), code).toBe(String(out.status));
    }
  });
});
