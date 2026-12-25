import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import {
  buildPaymentGatewayRoutes,
  PAYMENT_GATEWAY_OPERATIONS,
  type PaymentGatewayResyncEvent,
  type PaymentGatewayRoutesContext,
} from "./payment-gateway-routes.js";
import {
  PostgresPaymentGatewayStore,
  type PaymentGatewayConnection,
} from "./payment-gateway-store.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const ALICE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW = new Date("2026-12-20T12:00:00.000Z");

const person = (role: string): ResolvedPrincipal =>
  ({
    principalId: ALICE,
    principalKind: "user",
    tenantId: TENANT,
    grantedScopes: [role],
  }) as unknown as ResolvedPrincipal;
const service = {
  principalId: "00000000-0000-4000-8000-000000000000",
  principalKind: "service_account",
  tenantId: TENANT,
  grantedScopes: ["erp_admin"],
} as unknown as ResolvedPrincipal;

function connection(over: Partial<PaymentGatewayConnection> = {}): PaymentGatewayConnection {
  return {
    tenantId: TENANT,
    provider: "stripe",
    environment: "test",
    keySealed: "sealed",
    keyHint: "QRST",
    status: "active",
    syncedThrough: "2026-12-19T00:00:00.000Z",
    refundsSyncedThrough: "2026-12-19T00:00:00.000Z",
    settledBatchThrough: null,
    lastSyncedAt: "2026-12-19T00:15:00.000Z",
    lastSyncError: "1 charge write(s) refused",
    createdBy: "operator:cli",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-19T00:15:00.000Z",
    ...over,
  };
}

function harness(over: Partial<PaymentGatewayRoutesContext> = {}, rows = [connection()]) {
  const events: PaymentGatewayResyncEvent[] = [];
  const rewinds: unknown[] = [];
  const enqueued: string[] = [];
  const store: PaymentGatewayRoutesContext["store"] = {
    list: async () => rows,
    get: async (_t, provider) => rows.find((r) => r.provider === provider) ?? null,
    rewind: async (_t, provider, to) => {
      rewinds.push({ provider, to });
      const r = rows.find((x) => x.provider === provider);
      if (r === undefined) return null;
      return "since" in to
        ? { ...r, syncedThrough: to.since, refundsSyncedThrough: to.since, lastSyncError: null }
        : { ...r, settledBatchThrough: to.fromBatch - 1, lastSyncError: null };
    },
  };
  const ctx: PaymentGatewayRoutesContext = {
    store,
    adminRoles: new Set(["erp_admin"]),
    principalRoles: (p) => ({ primaryRole: (p?.grantedScopes[0] as string) ?? "anonymous" }),
    audit: async (e) => {
      events.push(e);
    },
    enqueueRun: async (_t, requestId) => {
      enqueued.push(requestId);
      return { kind: "enqueued", runId: "run-1" };
    },
    now: () => NOW,
    ...over,
  };
  const routes = buildPaymentGatewayRoutes(ctx);
  const call = async (
    op: string,
    p: ResolvedPrincipal | null,
    body: Record<string, unknown> | null = null,
    params: Record<string, string> = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> => {
    const r = routes.find((x) => x.route.operationId === op)!;
    const out = (await r.handler({
      principal: p,
      parsedBody: body,
      params,
      route: r.route,
    } as unknown as HandlerInput)) as Extract<HandlerOutput, { kind: "json" }>;
    return { status: out.status, body: out.body as Record<string, unknown> };
  };
  return { call, events, rewinds, enqueued };
}

const O = PAYMENT_GATEWAY_OPERATIONS;

describe("Settings → Payment gateway routes (ADR-0622)", () => {
  it("lists the connections without the sealed key, to an admin person only", async () => {
    const h = harness();
    const ok = await h.call(O.list, person("erp_admin"));
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.body)).not.toContain("sealed");
    expect(ok.body["connections"]).toEqual([
      expect.objectContaining({ provider: "stripe", keyHint: "QRST", status: "active" }),
    ]);
    expect((await h.call(O.list, person("erp_viewer"))).body["error"]).toBe("forbidden");
    expect((await h.call(O.list, service)).body["error"]).toBe("principal_names_no_person");
    expect((await h.call(O.list, null)).status).toBe(401);
  });

  it("re-syncs Stripe from an earlier instant: recorded first, then rewound, then a run enqueued", async () => {
    const h = harness();
    const out = await h.call(
      O.resync,
      person("erp_admin"),
      { since: "2026-12-10T00:00:00Z" },
      { provider: "stripe" },
    );
    expect(out.status).toBe(200);
    expect(out.body["run"]).toEqual({ kind: "enqueued", runId: "run-1" });
    expect(out.body["connection"]).toMatchObject({
      syncedThrough: "2026-12-10T00:00:00.000Z",
      lastSyncError: null,
    });
    expect(h.events).toHaveLength(1);
    expect(h.events[0]).toMatchObject({
      personId: ALICE,
      provider: "stripe",
      from: { syncedThrough: "2026-12-19T00:00:00.000Z" },
      to: { since: "2026-12-10T00:00:00.000Z" },
    });
    expect(h.enqueued).toEqual([h.events[0]!.requestId]);
  });

  it("refuses moving forward, reaching back past a year, and a body for the other provider", async () => {
    const h = harness();
    const resync = (body: Record<string, unknown>, provider = "stripe") =>
      h.call(O.resync, person("erp_admin"), body, { provider });
    expect((await resync({ since: "2026-12-19T06:00:00Z" })).body["error"]).toBe(
      "payment_gateway_resync_forward",
    );
    expect((await resync({ since: "2027-01-01T00:00:00Z" })).body["error"]).toBe(
      "payment_gateway_resync_forward",
    );
    expect((await resync({ since: "2025-01-01T00:00:00Z" })).body["error"]).toBe(
      "payment_gateway_resync_too_old",
    );
    expect((await resync({ fromBatch: 3 })).status).toBe(400);
    expect((await resync({ since: "yesterday" })).status).toBe(400);
    expect((await resync({ since: "2026-12-10T00:00:00Z" }, "adyen")).body["error"]).toBe(
      "payment_gateway_not_connected",
    );
    expect(h.rewinds).toHaveLength(0);
    expect(h.events).toHaveLength(0);
  });

  it("re-syncs Adyen from an earlier batch, and refuses one past where the sync stands", async () => {
    const h = harness({}, [connection({ provider: "adyen", settledBatchThrough: 40 })]);
    const resync = (fromBatch: number) =>
      h.call(O.resync, person("erp_admin"), { fromBatch }, { provider: "adyen" });
    expect((await resync(42)).body["error"]).toBe("payment_gateway_resync_forward");
    const ok = await resync(35);
    expect(ok.status).toBe(200);
    expect(ok.body["connection"]).toMatchObject({ settledBatchThrough: 34 });
  });

  it("refuses a disabled connection, and refuses the re-sync when it cannot be recorded", async () => {
    const disabled = harness({}, [connection({ status: "disabled" })]);
    expect(
      (
        await disabled.call(
          O.resync,
          person("erp_admin"),
          { since: "2026-12-10T00:00:00Z" },
          { provider: "stripe" },
        )
      ).body["error"],
    ).toBe("payment_gateway_disabled");
    const unrecorded = harness({
      audit: async () => {
        throw new Error("audit down");
      },
    });
    const out = await unrecorded.call(
      O.resync,
      person("erp_admin"),
      { since: "2026-12-10T00:00:00Z" },
      { provider: "stripe" },
    );
    expect(out).toMatchObject({ status: 503, body: { error: "audit_unavailable" } });
    expect(unrecorded.rewinds).toHaveLength(0);
  });

  it("says so when no run is enqueued, and still rewinds", async () => {
    const h = harness({ enqueueRun: null });
    const out = await h.call(
      O.resync,
      person("erp_admin"),
      { since: "2026-12-10T00:00:00Z" },
      { provider: "stripe" },
    );
    expect(out.status).toBe(200);
    expect(out.body["run"]).toMatchObject({ kind: "not_enqueued" });
    expect(h.rewinds).toHaveLength(1);
  });
});

describe("PostgresPaymentGatewayStore watermarks (ADR-0622)", () => {
  function conn(): PgConnection & { calls: { sql: string; params: readonly unknown[] }[] } {
    const calls: { sql: string; params: readonly unknown[] }[] = [];
    const c = {
      calls,
      async query<R>(sql: string, params: readonly unknown[] = []): Promise<PgQueryResult<R>> {
        calls.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
      async transaction<T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> {
        return fn(c as unknown as PgConnection);
      },
      async close(): Promise<void> {},
    };
    return c as unknown as PgConnection & { calls: typeof calls };
  }

  it("moves a watermark only if it still holds what the run read, and leaves the others", async () => {
    const c = conn();
    await new PostgresPaymentGatewayStore(c).recordSync({
      tenantId: TENANT,
      provider: "stripe",
      lastSyncError: null,
      syncedThrough: { to: "2026-12-20T00:00:00.000Z", readFrom: "2026-12-19T00:00:00.000Z" },
    });
    const update = c.calls.find((x) => /UPDATE meta\.tenant_payment_gateways/.test(x.sql))!;
    expect(update.sql).toMatch(/synced_through IS NOT DISTINCT FROM \$6::timestamptz/);
    expect(update.params).toEqual([
      TENANT,
      "stripe",
      null,
      true,
      "2026-12-20T00:00:00.000Z",
      "2026-12-19T00:00:00.000Z",
      false,
      null,
      null,
      false,
      null,
      null,
    ]);
  });

  it("rewinds Stripe's two watermarks to one instant, and Adyen's cursor to the batch before", async () => {
    const c = conn();
    const store = new PostgresPaymentGatewayStore(c);
    await store.rewind(TENANT, "stripe", { since: "2026-12-10T00:00:00.000Z" });
    await store.rewind(TENANT, "adyen", { fromBatch: 35 });
    const updates = c.calls.filter((x) => /UPDATE meta\.tenant_payment_gateways/.test(x.sql));
    expect(updates[0]!.sql).toMatch(/refunds_synced_through = \$4::timestamptz/);
    expect(updates[0]!.params).toEqual([
      TENANT,
      "stripe",
      "2026-12-10T00:00:00.000Z",
      "2026-12-10T00:00:00.000Z",
    ]);
    expect(updates[1]!.params).toEqual([TENANT, "adyen", 34]);
  });
});
