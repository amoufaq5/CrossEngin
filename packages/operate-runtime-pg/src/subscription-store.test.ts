import type { PgConnection } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import { PostgresSubscriptionStore } from "./subscription-store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const NO_LINES = { lines: null, lapsedAt: null, stripeEventAt: null, aiByok: false } as const;

interface Captured {
  sql: string;
  params: readonly unknown[];
}

function fakePg(): { conn: PgConnection; inserts: Captured[]; tenantCtx: () => string | null } {
  const inserts: Captured[] = [];
  let tenantCtx: string | null = null;
  const run = async (sql: string, params?: readonly unknown[]) => {
    const p = params ?? [];
    if (sql.includes("set_config")) {
      tenantCtx = String(p[0]);
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes("INSERT INTO meta.billing_subscriptions")) {
      inserts.push({ sql, params: p });
      expect(tenantCtx).toBe(String(p[0])); // insert runs under the tenant's RLS context
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`unexpected SQL: ${sql}`);
  };
  const conn: PgConnection = {
    query: ((sql: string, params?: readonly unknown[]) =>
      run(sql, params)) as PgConnection["query"],
    transaction: async <T>(fn: (tx: PgConnection) => Promise<T>) => fn(conn),
    withAdvisoryLock: async <T>(_k: bigint, fn: () => Promise<T>) => fn(),
    close: async () => undefined,
  };
  return { conn, inserts, tenantCtx: () => tenantCtx };
}

describe("PostgresSubscriptionStore", () => {
  it("inserts a snapshot binding tenant id + serializing features to JSON", async () => {
    const { conn, inserts } = fakePg();
    await new PostgresSubscriptionStore(conn).insert({
      tenantId: TENANT,
      planId: "price_pro",
      status: "active",
      currentPeriodEnd: "2027-01-01T00:00:00.000Z",
      trialEnd: null,
      maxRecordsPerEntity: 500,
      features: ["sso", "exports"],
      stripeSubscriptionId: "sub_123",
      stripeCustomerId: "cus_123",
      ...NO_LINES,
    });
    expect(inserts).toHaveLength(1);
    const { params } = inserts[0]!;
    expect(params[0]).toBe(TENANT);
    expect(params[1]).toBe("price_pro");
    expect(params[2]).toBe("active");
    expect(params[3]).toBe("2027-01-01T00:00:00.000Z");
    expect(params[5]).toBe(500);
    expect(params[6]).toBe(JSON.stringify(["sso", "exports"]));
    expect(params[7]).toBe("sub_123");
    expect(params[8]).toBe("cus_123");
    // The raw tenant id is bound, never interpolated into the SQL text.
    expect(inserts[0]!.sql).not.toContain(TENANT);
  });

  it("upserts on (tenant_id, stripe_subscription_id) so repeat events don't pile up", async () => {
    const { conn, inserts } = fakePg();
    await new PostgresSubscriptionStore(conn).insert({
      tenantId: TENANT,
      planId: "price_pro",
      status: "active",
      currentPeriodEnd: null,
      trialEnd: null,
      maxRecordsPerEntity: 500,
      features: null,
      stripeSubscriptionId: "sub_123",
      stripeCustomerId: "cus_123",
      ...NO_LINES,
    });
    const { sql } = inserts[0]!;
    expect(sql).toContain("ON CONFLICT (tenant_id, stripe_subscription_id) DO UPDATE");
    expect(sql).toContain("status = EXCLUDED.status");
    expect(sql).toContain("updated_at = now()");
  });

  it("passes null for absent optionals (license/manual rows append on NULL sub id)", async () => {
    const { conn, inserts } = fakePg();
    await new PostgresSubscriptionStore(conn).insert({
      tenantId: TENANT,
      planId: null,
      status: "canceled",
      currentPeriodEnd: null,
      trialEnd: null,
      maxRecordsPerEntity: null,
      features: null,
      stripeSubscriptionId: null,
      stripeCustomerId: null,
      ...NO_LINES,
    });
    const { params } = inserts[0]!;
    expect(params[6]).toBeNull();
    expect(params[5]).toBeNull();
    expect(params[7]).toBeNull();
  });

  it("writes lines, the lapse and the event time, and guards against a stale snapshot (ADR-0524)", async () => {
    const { conn, inserts } = fakePg();
    const written = await new PostgresSubscriptionStore(conn).insert({
      tenantId: TENANT,
      planId: "price_core",
      status: "past_due",
      currentPeriodEnd: null,
      trialEnd: null,
      maxRecordsPerEntity: null,
      features: null,
      stripeSubscriptionId: "sub_1",
      stripeCustomerId: "cus_1",
      lines: [],
      lapsedAt: "2026-11-01T00:00:00.000Z",
      stripeEventAt: "2026-11-01T00:00:00.000Z",
      aiByok: true,
    });
    expect(written).toBe(true);
    const { sql, params } = inserts[0]!;
    expect(params.slice(9)).toEqual([
      "[]",
      "2026-11-01T00:00:00.000Z",
      "2026-11-01T00:00:00.000Z",
      true,
    ]);
    expect(sql).toContain("LEAST(billing_subscriptions.lapsed_at, EXCLUDED.lapsed_at)");
    expect(sql).toContain("EXCLUDED.stripe_event_at >= billing_subscriptions.stripe_event_at");
  });

  it("answers false when the guard refused a stale snapshot", async () => {
    const conn: PgConnection = {
      query: (async (sql: string) =>
        sql.includes("set_config")
          ? { rows: [], rowCount: 0 }
          : { rows: [], rowCount: 0 }) as PgConnection["query"],
      transaction: async <T>(fn: (tx: PgConnection) => Promise<T>) => fn(conn),
      withAdvisoryLock: async <T>(_k: bigint, fn: () => Promise<T>) => fn(),
      close: async () => undefined,
    };
    const written = await new PostgresSubscriptionStore(conn).insert({
      tenantId: TENANT,
      planId: "p",
      status: "active",
      currentPeriodEnd: null,
      trialEnd: null,
      maxRecordsPerEntity: null,
      features: null,
      stripeSubscriptionId: "sub_1",
      stripeCustomerId: null,
      ...NO_LINES,
    });
    expect(written).toBe(false);
  });

  it("rejects an invalid schema identifier", () => {
    const { conn } = fakePg();
    expect(() => new PostgresSubscriptionStore(conn, { schema: "meta; DROP" })).toThrow(
      /invalid schema/,
    );
  });

  it("resolveCustomerId returns the latest non-null customer id under the tenant context", async () => {
    let tenantCtx: string | null = null;
    const conn: PgConnection = {
      query: (async (sql: string, params?: readonly unknown[]) => {
        const p = params ?? [];
        if (sql.includes("set_config")) {
          tenantCtx = String(p[0]);
          return { rows: [], rowCount: 0 };
        }
        if (sql.includes("SELECT stripe_customer_id")) {
          expect(sql).toContain("stripe_customer_id IS NOT NULL");
          expect(tenantCtx).toBe(TENANT);
          return { rows: [{ stripe_customer_id: "cus_live" }], rowCount: 1 };
        }
        throw new Error(`unexpected SQL: ${sql}`);
      }) as PgConnection["query"],
      transaction: async <T>(fn: (tx: PgConnection) => Promise<T>) => fn(conn),
      withAdvisoryLock: async <T>(_k: bigint, fn: () => Promise<T>) => fn(),
      close: async () => undefined,
    };
    expect(await new PostgresSubscriptionStore(conn).resolveCustomerId(TENANT)).toBe("cus_live");
  });

  it("resolveCustomerId returns null when the tenant has no Stripe customer", async () => {
    const conn: PgConnection = {
      query: (async (sql: string) => {
        if (sql.includes("set_config")) return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      }) as PgConnection["query"],
      transaction: async <T>(fn: (tx: PgConnection) => Promise<T>) => fn(conn),
      withAdvisoryLock: async <T>(_k: bigint, fn: () => Promise<T>) => fn(),
      close: async () => undefined,
    };
    expect(await new PostgresSubscriptionStore(conn).resolveCustomerId(TENANT)).toBeNull();
  });
});

describe("work in the write's own transaction (ADR-0574)", () => {
  const row = {
    tenantId: TENANT,
    planId: "p",
    status: "active",
    currentPeriodEnd: null,
    trialEnd: null,
    maxRecordsPerEntity: null,
    features: null,
    stripeSubscriptionId: "sub_1",
    stripeCustomerId: null,
    ...NO_LINES,
  } as const;
  function connAnswering(rowCount: number): PgConnection {
    const conn: PgConnection = {
      query: (async (sql: string) =>
        sql.includes("set_config")
          ? { rows: [], rowCount: 0 }
          : { rows: [], rowCount }) as PgConnection["query"],
      transaction: async <T>(fn: (tx: PgConnection) => Promise<T>) => fn(conn),
      withAdvisoryLock: async <T>(_k: bigint, fn: () => Promise<T>) => fn(),
      close: async () => undefined,
    };
    return conn;
  }
  it("runs `within` on the same connection, and only when the row was written", async () => {
    const seen: PgConnection[] = [];
    const conn = connAnswering(1);
    expect(
      await new PostgresSubscriptionStore(conn).insert(row, async (tx) => void seen.push(tx)),
    ).toBe(true);
    expect(seen).toEqual([conn]);
    expect(
      await new PostgresSubscriptionStore(connAnswering(0)).insert(
        row,
        async (tx) => void seen.push(tx),
      ),
    ).toBe(false);
    expect(seen).toHaveLength(1);
  });
  it("lets a throw from `within` fail the write", async () => {
    await expect(
      new PostgresSubscriptionStore(connAnswering(1)).insert(row, async () => {
        throw new Error("could not queue");
      }),
    ).rejects.toThrow("could not queue");
  });
});
