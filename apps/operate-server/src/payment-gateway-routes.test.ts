import type { ResolvedPrincipal } from "@crossengin/api-gateway";
import type { HandlerInput, HandlerOutput } from "@crossengin/api-gateway-runtime";
import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import {
  buildPaymentGatewayRoutes,
  PAYMENT_GATEWAY_OPERATIONS,
  decideResyncWorker,
  type PaymentGatewayResyncEvent,
  type PaymentGatewayRoutesContext,
} from "./payment-gateway-routes.js";
import {
  PostgresPaymentDisputeLedger,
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
    payoutsSyncedThrough: null,
    payoutItemsPending: [],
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
    enqueueRun: async (_t, requestId, claimant) => {
      enqueued.push(requestId);
      return { kind: "enqueued", runId: "run-1", claimant };
    },
    worker: async () => ({ kind: "here" }),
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
    expect(out.body["run"]).toEqual({ kind: "enqueued", runId: "run-1", claimant: "this_server" });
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

describe("re-sync and the job worker (ADR-0630)", () => {
  const resync = (h: ReturnType<typeof harness>) =>
    h.call(O.resync, person("erp_admin"), { since: "2026-12-10T00:00:00Z" }, { provider: "stripe" });

  it("refuses by name, before recording or rewinding anything, when no worker would claim the run", async () => {
    const h = harness({
      worker: async () => ({ kind: "none", reason: "no job worker runs here" }),
    });
    const out = await resync(h);
    expect(out).toMatchObject({
      status: 409,
      body: { error: "payment_gateway_sync_not_running", detail: "no job worker runs here" },
    });
    expect(h.events).toHaveLength(0);
    expect(h.rewinds).toHaveLength(0);
    expect(h.enqueued).toHaveLength(0);
  });

  it("names who is expected to claim the run: another worker seen claiming it, or nobody confirmed", async () => {
    const elsewhere = harness({
      worker: async () => ({
        kind: "elsewhere",
        workerId: "api-2:7",
        lastBeatAt: "2026-12-20T11:59:40.000Z",
      }),
    });
    expect((await resync(elsewhere)).body["run"]).toMatchObject({
      kind: "enqueued",
      claimant: "another_worker",
    });
    const unknown = harness({ worker: async () => ({ kind: "unknown" }) });
    expect((await resync(unknown)).body["run"]).toMatchObject({
      kind: "enqueued",
      claimant: "unconfirmed",
    });
  });

  it("decides the claimant from a live heartbeat, not from a past claim (ADR-0639)", async () => {
    const live = {
      workerId: "api-2:7",
      beatAt: "2026-12-20T11:59:40.000Z",
      ageMs: 20_000,
    };
    expect(
      await decideResyncWorker({
        workerHere: true,
        jobRunsHere: true,
        liveElsewhere: async () => {
          throw new Error("never asked");
        },
      }),
    ).toEqual({ kind: "here" });
    expect(
      await decideResyncWorker({ workerHere: false, jobRunsHere: true, liveElsewhere: async () => live }),
    ).toEqual({ kind: "elsewhere", workerId: "api-2:7", lastBeatAt: "2026-12-20T11:59:40.000Z" });
    // A worker that died recently has no live heartbeat, so nothing is expected to claim the run.
    expect(
      await decideResyncWorker({ workerHere: false, jobRunsHere: true, liveElsewhere: async () => null }),
    ).toMatchObject({ kind: "none", reason: expect.stringContaining("heartbeat") });
    // A company whose served manifest does not run the sync is refused whatever any worker does.
    expect(
      await decideResyncWorker({ workerHere: false, jobRunsHere: false, liveElsewhere: async () => live }),
    ).toMatchObject({ kind: "none", reason: expect.stringContaining("does not run for this company") });
    const errors: unknown[] = [];
    expect(
      await decideResyncWorker({
        workerHere: false,
        jobRunsHere: true,
        liveElsewhere: async () => {
          throw new Error("down");
        },
        onError: (e) => errors.push(e),
      }),
    ).toEqual({ kind: "unknown" });
    expect(errors).toHaveLength(1);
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
      // ADR-0649's payout watermark, left as it is.
      false,
      null,
      null,
      // ADR-0658's pending payout items, left as they are.
      false,
      "[]",
    ]);
  });

  it("moves the payout watermark on the same rule (ADR-0649)", async () => {
    const c = conn();
    await new PostgresPaymentGatewayStore(c).recordSync({
      tenantId: TENANT,
      provider: "stripe",
      lastSyncError: null,
      payoutsSyncedThrough: { to: "2026-12-21T00:00:00.000Z", readFrom: null },
    });
    const update = c.calls.find((x) => /UPDATE meta\.tenant_payment_gateways/.test(x.sql))!;
    expect(update.sql).toMatch(
      /payouts_synced_through = CASE WHEN \$13::boolean AND payouts_synced_through IS NOT DISTINCT FROM \$15::timestamptz/,
    );
    expect(update.params.slice(12)).toEqual([true, "2026-12-21T00:00:00.000Z", null, false, "[]"]);
  });

  it("stores the pending payout items whole when a run says what they are (ADR-0658)", async () => {
    const c = conn();
    const items = [
      {
        payout: "po_2",
        kind: "charge" as const,
        charge: "ch_late",
        ref: null,
        since: "2026-12-20T00:00:00.000Z",
      },
    ];
    await new PostgresPaymentGatewayStore(c).recordSync({
      tenantId: TENANT,
      provider: "stripe",
      lastSyncError: null,
      payoutItemsPending: items,
    });
    const update = c.calls.find((x) => /UPDATE meta\.tenant_payment_gateways/.test(x.sql))!;
    expect(update.sql).toMatch(
      /payout_items_pending = CASE WHEN \$16::boolean THEN \$17::jsonb ELSE payout_items_pending END/,
    );
    expect(update.params.slice(15)).toEqual([true, JSON.stringify(items)]);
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

describe("PostgresPaymentDisputeLedger (ADR-0630)", () => {
  function conn(rows: Record<string, unknown>[]) {
    const calls: { sql: string; params: readonly unknown[] }[] = [];
    const c = {
      calls,
      async query<R>(sql: string, params: readonly unknown[] = []): Promise<PgQueryResult<R>> {
        calls.push({ sql, params });
        if (/^\s*SELECT set_config/i.test(sql)) return { rows: [], rowCount: 1 };
        if (/RETURNING|^\s*SELECT/i.test(sql)) return { rows: rows as R[], rowCount: rows.length };
        return { rows: [], rowCount: 0 };
      },
      async transaction<T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> {
        return fn(c as unknown as PgConnection);
      },
      async close(): Promise<void> {},
    };
    return c as unknown as PgConnection & { calls: typeof calls };
  }
  const row = {
    tenant_id: TENANT,
    provider: "stripe",
    dispute_ref: "dp_1",
    payment_ref: "ch_1",
    status: "lost",
    fee_journal_entry_id: null,
    gateway_dispute_ref: null,
    reverses_ref: null,
    fee_payout_moves: [],
    created_at: "2026-03-01T00:00:00.000Z",
  };

  it("writes under the tenant's context and never reopens a closed dispute", async () => {
    const c = conn([row]);
    const got = await new PostgresPaymentDisputeLedger(c).upsert({
      tenantId: TENANT,
      provider: "stripe",
      disputeRef: "dp_1",
      paymentRef: "ch_1",
      status: "open",
    });
    expect(got.status).toBe("lost");
    expect(c.calls[0]!.sql).toMatch(/set_config\('app\.current_tenant_id'/);
    const insert = c.calls.find((x) => /INSERT INTO meta\.payment_gateway_disputes/.test(x.sql))!;
    expect(insert.sql).toMatch(/CASE WHEN d\.status = 'open' THEN EXCLUDED\.status/);
    // A late win is the one move out of a closed status (ADR-0639); nothing reopens.
    expect(insert.sql).toMatch(/WHEN d\.status = 'lost' AND EXCLUDED\.status = 'won' THEN 'won'/);
    expect(insert.sql).toMatch(/ELSE d\.status END/);
    expect(insert.params).toEqual([TENANT, "stripe", "dp_1", "ch_1", "open", null, null, null, null]);
    // ADR-0649: an Adyen chargeback's amount and currency are kept once known.
    expect(insert.sql).toMatch(/chargeback_amount = COALESCE\(d\.chargeback_amount, EXCLUDED\.chargeback_amount\)/);
  });

  it("keeps an Adyen dispute reference and the chargeback a reversal reverses once known", async () => {
    const c = conn([{ ...row, provider: "adyen", gateway_dispute_ref: "DR0001", reverses_ref: "PSP1~CB1" }]);
    const got = await new PostgresPaymentDisputeLedger(c).upsert({
      tenantId: TENANT,
      provider: "adyen",
      disputeRef: "PSP1~CR1",
      paymentRef: "PSP1",
      status: "won",
      gatewayDisputeRef: "DR0001",
      reversesRef: "PSP1~CB1",
    });
    expect(got).toMatchObject({ gatewayDisputeRef: "DR0001", reversesRef: "PSP1~CB1" });
    const insert = c.calls.find((x) => /INSERT INTO/.test(x.sql))!;
    expect(insert.sql).toMatch(/COALESCE\(d\.gateway_dispute_ref, EXCLUDED\.gateway_dispute_ref\)/);
    expect(insert.sql).toMatch(/COALESCE\(d\.reverses_ref, EXCLUDED\.reverses_ref\)/);
  });

  it("lists a payment's disputes under the tenant's context, oldest first", async () => {
    const c = conn([row]);
    const got = await new PostgresPaymentDisputeLedger(c).listForPayment(TENANT, "stripe", "ch_1");
    expect(got).toHaveLength(1);
    expect(c.calls[0]!.sql).toMatch(/set_config\('app\.current_tenant_id'/);
    const select = c.calls.find((x) => /FROM meta\.payment_gateway_disputes/.test(x.sql))!;
    expect(select.sql).toMatch(/ORDER BY created_at, dispute_ref/);
    expect(select.params).toEqual([TENANT, "stripe", "ch_1"]);
  });

  it("names a fee entry only where none is named, and answers the one named", async () => {
    const c = conn([{ ...row, fee_journal_entry_id: "je_first" }]);
    const got = await new PostgresPaymentDisputeLedger(c).setFeeEntry(TENANT, "stripe", "dp_1", "je_2");
    expect(got).toBe("je_first");
    const update = c.calls.find((x) => /^\s*UPDATE/.test(x.sql))!;
    expect(update.sql).toMatch(/fee_journal_entry_id IS NULL/);
  });

  it("names a fee's payout move once per payout and direction, and answers the entry named (ADR-0664)", async () => {
    const stored = [{ payout: "po_2", direction: "out", entry: "je_first" }];
    const c = conn([{ ...row, fee_payout_moves: stored }]);
    const got = await new PostgresPaymentDisputeLedger(c).addFeePayoutMove(
      TENANT,
      "stripe",
      "dp_1",
      {
        payout: "po_2",
        direction: "out",
        entry: "je_second",
      },
    );
    expect(got).toBe("je_first");
    expect(c.calls[0]!.sql).toMatch(/set_config\('app\.current_tenant_id'/);
    const update = c.calls.find((x) => /^\s*UPDATE/.test(x.sql))!;
    expect(update.sql).toMatch(/fee_payout_moves = fee_payout_moves \|\| \$4::jsonb/);
    expect(update.sql).toMatch(/NOT \(fee_payout_moves @> \$5::jsonb\)/);
    expect(update.sql).toMatch(/jsonb_array_length\(fee_payout_moves\) < 32/);
    expect(update.params).toEqual([
      TENANT,
      "stripe",
      "dp_1",
      JSON.stringify([{ payout: "po_2", direction: "out", entry: "je_second" }]),
      JSON.stringify([{ payout: "po_2", direction: "out" }]),
    ]);
  });

  it("refuses a stored payout move it cannot read rather than ignoring it (ADR-0664)", async () => {
    const c = conn([
      { ...row, fee_payout_moves: [{ payout: "po_2", direction: "sideways", entry: "je_1" }] },
    ]);
    await expect(
      new PostgresPaymentDisputeLedger(c).listForPayment(TENANT, "stripe", "ch_1"),
    ).rejects.toThrow(/fee_payout_moves/);
  });
});
