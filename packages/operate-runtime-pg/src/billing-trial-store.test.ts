import type { PgConnection } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import {
  PostgresActiveMembershipCounter,
  PostgresBillingTrialStore,
  trialStartFromRow,
} from "./billing-trial-store.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const USER = "00000000-0000-4000-8000-0000000000aa";

interface Call {
  readonly sql: string;
  readonly params: readonly unknown[];
}

function fake(rows: (sql: string) => { rows: unknown[]; rowCount: number }): {
  conn: PgConnection;
  calls: Call[];
} {
  const calls: Call[] = [];
  const conn: PgConnection = {
    query: (async (sql: string, params?: readonly unknown[]) => {
      calls.push({ sql, params: params ?? [] });
      return rows(sql);
    }) as PgConnection["query"],
    transaction: async <T>(fn: (tx: PgConnection) => Promise<T>) => fn(conn),
    withAdvisoryLock: async <T>(_k: bigint, fn: () => Promise<T>) => fn(),
    close: async () => undefined,
  };
  return { conn, calls };
}

const row = {
  erp_tenant_id: TENANT,
  contact_user_id: USER,
  status: "pending",
  stripe_customer_id: null,
  stripe_subscription_id: null,
  attempts: 2,
  last_error: "stripe unreachable",
  next_attempt_at: new Date("2026-12-16T10:00:00.000Z"),
};

describe("PostgresBillingTrialStore", () => {
  it("records a trial once, with no tenant context (the table is platform-wide)", async () => {
    const { conn, calls } = fake(() => ({ rows: [], rowCount: 1 }));
    expect(
      await new PostgresBillingTrialStore(conn).enqueue({
        erpTenantId: TENANT,
        contactUserId: USER,
      }),
    ).toBe(true);
    expect(calls[0]!.sql).toContain("ON CONFLICT (erp_tenant_id) DO NOTHING");
    expect(calls.some((c) => c.sql.includes("set_config"))).toBe(false);
  });

  it("answers false when the company already has a trial recorded", async () => {
    const { conn } = fake(() => ({ rows: [], rowCount: 0 }));
    expect(
      await new PostgresBillingTrialStore(conn).enqueue({
        erpTenantId: TENANT,
        contactUserId: USER,
      }),
    ).toBe(false);
  });

  it("refuses a tenant or contact that is not a uuid", async () => {
    const { conn } = fake(() => ({ rows: [], rowCount: 1 }));
    await expect(
      new PostgresBillingTrialStore(conn).enqueue({ erpTenantId: "x", contactUserId: USER }),
    ).rejects.toThrow(/uuids/);
  });

  it("reads the due steps through readRows, reporting one it cannot read", async () => {
    const bad = { ...row, erp_tenant_id: "00000000-0000-4000-8000-000000000002", status: "lost" };
    const { conn, calls } = fake(() => ({ rows: [row, bad], rowCount: 2 }));
    const unreadable: string[] = [];
    const due = await new PostgresBillingTrialStore(conn).due(
      new Date("2026-12-16T11:00:00Z"),
      10,
      (r) => unreadable.push(r.identity ?? "?"),
    );
    expect(due).toHaveLength(1);
    expect(due[0]).toMatchObject({
      erpTenantId: TENANT,
      attempts: 2,
      nextAttemptAt: "2026-12-16T10:00:00.000Z",
    });
    expect(unreadable).toEqual(["00000000-0000-4000-8000-000000000002"]);
    expect(calls[0]!.sql).toContain("status <> 'started' AND next_attempt_at <=");
  });

  it("bounds a recorded error to the column's 500 characters", async () => {
    const { conn, calls } = fake(() => ({ rows: [], rowCount: 1 }));
    await new PostgresBillingTrialStore(conn).markFailed(TENANT, "x".repeat(900), new Date());
    expect(String(calls[0]!.params[1]).length).toBe(500);
  });

  it("advances to customer_created only from pending", async () => {
    const { conn, calls } = fake(() => ({ rows: [], rowCount: 1 }));
    await new PostgresBillingTrialStore(conn).markCustomerCreated(TENANT, "cus_1");
    expect(calls[0]!.sql).toContain("status = 'pending'");
  });

  it("refuses a row whose status it does not know", () => {
    expect(() => trialStartFromRow({ ...row, status: "done" })).toThrow(/status/);
  });
});

describe("PostgresActiveMembershipCounter", () => {
  it("counts active memberships under the company's own context", async () => {
    let ctx: string | null = null;
    const { conn, calls } = fake((sql) => {
      if (sql.includes("set_config")) return { rows: [], rowCount: 0 };
      return { rows: [{ n: "11" }], rowCount: 1 };
    });
    const original = conn.query;
    conn.query = (async (sql: string, params?: readonly unknown[]) => {
      if (sql.includes("set_config")) ctx = String((params ?? [])[0]);
      return original(sql, params);
    }) as PgConnection["query"];
    expect(await new PostgresActiveMembershipCounter(conn).activeMemberships(TENANT)).toBe(11);
    expect(ctx).toBe(TENANT);
    expect(calls.find((c) => c.sql.includes("user_tenant_membership"))!.sql).toContain(
      "status = 'active'",
    );
  });
});
