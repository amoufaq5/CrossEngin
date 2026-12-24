import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import { buildIncomingRequest, type HandlerOutput } from "@crossengin/api-gateway-runtime";
import {
  compileOperateServer,
  InMemoryEntityStore,
  RECORD_QUERY_REFUSALS,
} from "@crossengin/operate-runtime";
import { buildErpCorePack } from "@crossengin/pack-erp-core";
import { describe, expect, it } from "vitest";

import type { AiActionEvent, AiAssist, AiAssistRequest, AiAssistResult } from "./ai-assist.js";
import {
  RECORD_QUERY_OPERATION_ID,
  RECORD_QUERY_ROUTE_REFUSALS,
  buildRecordQueryHandler,
  buildRecordQueryRoutes,
  type RecordQueryRouteContext,
} from "./record-query-routes.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const PERSON = "00000000-0000-4000-8000-0000000000aa";

const compiled = compileOperateServer(buildErpCorePack(), {
  store: new InMemoryEntityStore(),
  principalRoles: (p) => ({ primaryRole: p?.grantedScopes[0] ?? "anonymous", secondaryRoles: [] }),
});

function principal(
  role: string,
  kind: ResolvedPrincipal["principalKind"] = "user",
  id = PERSON,
): ResolvedPrincipal {
  return {
    principalId: id,
    tenantId: TENANT,
    principalKind: kind,
    authScheme: "bearer_jwt",
    grantedScopes: [role],
    mfaProofAgeSeconds: null,
    resolvedAt: "2026-12-01T00:00:00.000Z",
  };
}

const CANONICAL = JSON.stringify({
  entity: "Invoice",
  params: {
    "state[in]": "sent,overdue",
    "due_date[lt]": "@today-90d",
    sort: "due_date",
    order: "desc",
  },
  unapplied: [
    {
      phrase: "from German customers",
      reason: "a customer's country is a field of Account, not Invoice",
    },
  ],
});

interface Harness {
  readonly ctx: RecordQueryRouteContext;
  readonly requests: AiAssistRequest[];
  readonly events: AiActionEvent[];
}

function harness(
  opts: {
    readonly answer?: AiAssistResult;
    readonly assist?: null;
    readonly recordThrows?: boolean;
    readonly timezone?: string | null | Error;
    readonly surface?: RecordQueryRouteContext["surfaceFor"];
  } = {},
): Harness {
  const requests: AiAssistRequest[] = [];
  const events: AiActionEvent[] = [];
  const assist: AiAssist = {
    providerLabel: "fake-local",
    model: "fake-model",
    endpoint: "self_hosted",
    mayReceiveClassifiedValues: true,
    ceilingFor: () => 0.05,
    complete: async (req) => {
      requests.push(req);
      return (
        opts.answer ?? {
          ok: true,
          text: CANONICAL,
          usage: { inputTokens: 900, outputTokens: 80, cost: 0 },
          providerLabel: "fake-local",
          model: "fake-model",
        }
      );
    },
  };
  return {
    requests,
    events,
    ctx: {
      assist: opts.assist === null ? null : assist,
      record: async (event) => {
        if (opts.recordThrows === true) throw new Error("audit down");
        events.push(event);
      },
      surfaceFor:
        opts.surface ?? (async () => ({ kind: "surface", surface: compiled.recordQuery })),
      timezoneSettingFor: async () => {
        const tz = opts.timezone === undefined ? null : opts.timezone;
        if (tz instanceof Error) throw tz;
        return tz;
      },
      now: () => new Date("2026-12-13T12:00:00.000Z"),
    },
  };
}

async function ask(
  h: Harness,
  who: ResolvedPrincipal | null,
  body: unknown = { question: "unpaid invoices over 90 days from German customers" },
): Promise<{ status: number; body: Record<string, unknown> }> {
  const out: HandlerOutput = await buildRecordQueryHandler(h.ctx)({
    request: buildIncomingRequest({
      id: "req_rq0000000001",
      receivedAt: "2026-12-13T12:00:00.000Z",
      method: "POST",
      path: "/v1/ai/record-query",
      headers: {},
      host: "localhost",
      scheme: "https",
      bodyBytes: null,
      clientIp: "127.0.0.1",
      edgeTrust: "untrusted",
    }),
    route: { operationId: RECORD_QUERY_OPERATION_ID } as never,
    principal: who,
    params: {},
    parsedBody: body as Record<string, unknown> | null,
  });
  if (out.kind !== "json") throw new Error(`unexpected ${out.kind}`);
  return { status: out.status, body: out.body as Record<string, unknown> };
}

describe("POST /v1/ai/record-query", () => {
  it("translates a question into the person's own list query and records the call", async () => {
    const h = harness();
    const res = await ask(h, principal("erp_admin"));
    expect(res.status).toBe(200);
    expect(res.body["href"]).toBe(
      "/v1/invoices?state%5Bin%5D=sent%2Coverdue&due_date%5Blt%5D=2026-09-14&sort=due_date&order=desc",
    );
    expect(res.body["reading"]).toContain("due date is before 2026-09-14");
    expect(res.body["unapplied"]).toEqual([
      {
        phrase: "from German customers",
        reason: "a customer's country is a field of Account, not Invoice",
      },
    ]);
    expect(res.body["asOf"]).toEqual({
      today: "2026-12-13",
      timezone: "UTC",
      timezoneSource: "unset",
    });
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]!.feature).toBe("record_query");
    expect(h.requests[0]!.jsonMode).toBe(true);
    expect(h.events).toEqual([
      {
        feature: "record_query",
        tenantId: TENANT,
        principalId: PERSON,
        outcome: "answered",
        providerLabel: "fake-local",
        model: "fake-model",
        usage: { inputTokens: 900, outputTokens: 80, cost: 0 },
      },
    ]);
  });

  it("resolves relative dates in the workspace's timezone", async () => {
    const h = harness({ timezone: "Pacific/Kiritimati" });
    const res = await ask(h, principal("erp_admin"));
    // 12:00Z is already 14 December at UTC+14.
    expect(res.body["asOf"]).toEqual({
      today: "2026-12-14",
      timezone: "Pacific/Kiritimati",
      timezoneSource: "setting",
    });
    expect(String(res.body["href"])).toContain("due_date%5Blt%5D=2026-09-15");
  });

  it("refuses a credential that names no person before anything is sent", async () => {
    const h = harness();
    const res = await ask(h, principal("erp_admin", "service_account"));
    expect(res).toMatchObject({ status: 403, body: { error: "principal_names_no_person" } });
    expect(h.requests).toEqual([]);
    expect(h.events).toEqual([]);
  });

  it("refuses a request with no tenant, and a body that is not one question", async () => {
    const h = harness();
    expect((await ask(h, null)).status).toBe(401);
    expect((await ask(h, principal("erp_admin"), {})).body["error"]).toBe("question_invalid");
    expect((await ask(h, principal("erp_admin"), { question: "x", limit: 5 })).body["error"]).toBe(
      "question_invalid",
    );
    expect(
      (await ask(h, principal("erp_admin"), { question: "x".repeat(501) })).body["error"],
    ).toBe("question_invalid");
    expect(h.requests).toEqual([]);
  });

  it("answers 503 by name when no provider is configured", async () => {
    const res = await ask(harness({ assist: null }), principal("erp_admin"));
    expect(res).toMatchObject({ status: 503, body: { error: "ai_unavailable" } });
  });

  it("offers the model only the entities the person may list", async () => {
    const h = harness();
    const res = await ask(h, principal("hr_manager"));
    // The fake still answers Invoice: what an hr_manager's model could say if it guessed. Refused.
    expect(res).toMatchObject({ status: 422, body: { error: "entity_not_offered" } });
    expect(h.requests[0]!.user).not.toContain("- Invoice:");
    expect(h.requests[0]!.user).toContain("- Employee:");
    // The call happened, so it is recorded, even though its answer was refused.
    expect(h.events.map((e) => e.outcome)).toEqual(["answered"]);
  });

  it("refuses a person who may list nothing without calling the model", async () => {
    const h = harness();
    const res = await ask(h, principal("nobody"));
    expect(res).toMatchObject({ status: 403, body: { error: "no_listable_entity" } });
    expect(h.requests).toEqual([]);
  });

  it("refuses a garbage answer by name", async () => {
    const res = await ask(
      harness({
        answer: {
          ok: true,
          text: "I think you want the invoices page!",
          usage: null,
          providerLabel: "fake-local",
          model: "fake-model",
        },
      }),
      principal("erp_admin"),
    );
    expect(res).toMatchObject({ status: 422, body: { error: "answer_malformed" } });
  });

  it("refuses a hostile answer carrying a parameter the list would read", async () => {
    const text = JSON.stringify({ entity: "Invoice", params: { state: "sent", limit: "500" } });
    const res = await ask(
      harness({
        answer: { ok: true, text, usage: null, providerLabel: "fake-local", model: "fake-model" },
      }),
      principal("erp_admin"),
    );
    expect(res).toMatchObject({ status: 422, body: { error: "param_not_allowed" } });
  });

  it("does not serve an answer whose call cannot be recorded", async () => {
    const res = await ask(harness({ recordThrows: true }), principal("erp_admin"));
    expect(res).toMatchObject({ status: 503, body: { error: "audit_unavailable" } });
  });

  it("records and maps a refused call", async () => {
    const h = harness({
      answer: {
        ok: false,
        refusal: "monthly_budget_exhausted",
        detail: "the monthly AI budget cannot absorb this request",
        usage: null,
      },
    });
    const res = await ask(h, principal("erp_admin"));
    expect(res).toMatchObject({ status: 402, body: { error: "monthly_budget_exhausted" } });
    expect(h.events.map((e) => e.outcome)).toEqual(["monthly_budget_exhausted"]);
  });

  it("answers 503 when the tenant's manifest or its timezone cannot be read, before any call", async () => {
    const unavailable = harness({
      surface: async () => ({ kind: "unavailable", detail: "refused" }),
    });
    expect((await ask(unavailable, principal("erp_admin"))).body["error"]).toBe(
      "tenant_manifest_unavailable",
    );
    const noSettings = harness({ timezone: new Error("db down") });
    expect((await ask(noSettings, principal("erp_admin"))).body["error"]).toBe(
      "settings_unavailable",
    );
    expect(unavailable.requests).toEqual([]);
    expect(noSettings.requests).toEqual([]);
  });

  it("declares its unpredictable refusals on the route", () => {
    const [route] = buildRecordQueryRoutes(harness().ctx);
    expect(route!.route.operationId).toBe(RECORD_QUERY_OPERATION_ID);
    expect(route!.refusals).toBe(RECORD_QUERY_ROUTE_REFUSALS);
    const byStatus = (status: string) =>
      RECORD_QUERY_ROUTE_REFUSALS.filter((r) => r.status === status)
        .map((r) => r.code)
        .sort();
    expect(byStatus("403")).toEqual(["no_listable_entity", "principal_names_no_person"]);
    expect(byStatus("503")).toEqual([
      "ai_unavailable",
      "audit_unavailable",
      "provider_unpriced",
      "settings_unavailable",
      "tenant_manifest_unavailable",
    ]);
    expect(byStatus("400")).toEqual(["question_invalid"]);
    // Every translation refusal, and the assist guard's ceiling, at the 422 the handler answers them with.
    expect(byStatus("422")).toEqual([...RECORD_QUERY_REFUSALS, "request_cost_ceiling"].sort());
  });
});
