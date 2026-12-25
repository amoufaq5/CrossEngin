import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import {
  CLAIM_EXCLUDED_TENANT_STATUSES,
  claimAcrossTenants,
  listClaimTenants,
  type TenantClaimFailure,
} from "./per-tenant-claim.js";

const T = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/**
 * A connection that logs each transaction's boundaries and the tenant context set inside it, so the
 * one property this module exists for — one transaction per tenant, never one across tenants — is
 * observable. A raise inside a transaction is logged as its rollback and rethrown, as Postgres would.
 */
function txConnection(log: string[]): PgConnection {
  let depth = 0;
  const conn: PgConnection = {
    query: (async (sql: string, params?: readonly unknown[]): Promise<PgQueryResult> => {
      if (sql.includes("set_config('app.current_tenant_id'")) {
        if (depth !== 1) throw new Error("tenant context set outside a transaction");
        log.push(`ctx ${String(params?.[0])}`);
      }
      return { rows: [], rowCount: 0 };
    }) as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> => {
      if (depth !== 0) throw new Error("nested transactions are not supported");
      depth += 1;
      log.push("BEGIN");
      try {
        const out = await fn(conn);
        log.push("COMMIT");
        return out;
      } catch (err) {
        log.push("ROLLBACK");
        throw err;
      } finally {
        depth -= 1;
      }
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return conn;
}

const neverFails = (f: TenantClaimFailure): never => {
  throw new Error(`unexpected failure for ${f.tenantId}`);
};

describe("claimAcrossTenants", () => {
  it("opens one transaction per tenant, each under that tenant's own context", async () => {
    const log: string[] = [];
    const result = await claimAcrossTenants(txConnection(log), {
      tenantIds: [T(1), T(2), T(3)],
      limit: 30,
      claimFor: async (_tx, tenantId) => [tenantId],
      onTenantClaimFailed: neverFails,
    });
    expect(result.claimed).toEqual([T(1), T(2), T(3)]);
    expect(log).toEqual([
      "BEGIN",
      `ctx ${T(1)}`,
      "COMMIT",
      "BEGIN",
      `ctx ${T(2)}`,
      "COMMIT",
      "BEGIN",
      `ctx ${T(3)}`,
      "COMMIT",
    ]);
    expect(result.tenantsVisited).toBe(3);
  });

  it("never holds more than one tenant's transaction at once, whatever the tenant count", async () => {
    // The lock-memory property (ADR-0611): a transaction-scoped lock taken while claiming for one
    // company is released at that company's commit, before the next company is visited.
    let open = 0;
    let peak = 0;
    const log: string[] = [];
    const conn = txConnection(log);
    const tenants = Array.from({ length: 2_000 }, (_v, i) => T(i + 1));
    await claimAcrossTenants(conn, {
      tenantIds: tenants,
      limit: 2_000,
      claimFor: async () => {
        open += 1;
        peak = Math.max(peak, open);
        open -= 1;
        return [];
      },
      onTenantClaimFailed: neverFails,
    });
    expect(peak).toBe(1);
    expect(log.filter((l) => l === "BEGIN")).toHaveLength(2_000);
    expect(log.filter((l) => l === "COMMIT")).toHaveLength(2_000);
  });

  it("rolls back only the failing tenant and goes on, reporting it with whether it was a first visit", async () => {
    const log: string[] = [];
    const failures: TenantClaimFailure[] = [];
    const result = await claimAcrossTenants(txConnection(log), {
      tenantIds: [T(1), T(2), T(3)],
      limit: 30,
      claimFor: async (_tx, tenantId) => {
        if (tenantId === T(2)) throw new Error("boom");
        return [tenantId];
      },
      onTenantClaimFailed: (f) => failures.push(f),
    });
    expect(result.claimed).toEqual([T(1), T(3)]);
    expect(result.failedTenants).toEqual([T(2)]);
    expect(failures.map((f) => [f.tenantId, f.firstVisit])).toEqual([[T(2), true]]);
    expect(log).toEqual([
      "BEGIN",
      `ctx ${T(1)}`,
      "COMMIT",
      "BEGIN",
      `ctx ${T(2)}`,
      "ROLLBACK",
      "BEGIN",
      `ctx ${T(3)}`,
      "COMMIT",
    ]);
  });

  it("caps each tenant at its share, then lets a saturated tenant fill what is left", async () => {
    const asked: Array<[string, number, boolean]> = [];
    const backlog: Record<string, number> = { [T(1)]: 10, [T(2)]: 1 };
    const result = await claimAcrossTenants(txConnection([]), {
      tenantIds: [T(1), T(2)],
      limit: 6,
      claimFor: async (_tx, tenantId, cap, first) => {
        asked.push([tenantId, cap, first]);
        const n = Math.min(cap, backlog[tenantId] ?? 0);
        backlog[tenantId] = (backlog[tenantId] ?? 0) - n;
        return Array.from({ length: n }, () => tenantId);
      },
      onTenantClaimFailed: neverFails,
    });
    // Share is ceil(6 / 2) = 3: T1 fills its share, T2 has one, and T1 then takes the remaining two.
    expect(asked).toEqual([
      [T(1), 3, true],
      [T(2), 3, true],
      [T(1), 2, false],
    ]);
    expect(result.claimed).toHaveLength(6);
  });

  it("skips a tenant `admit` refuses without opening its transaction", async () => {
    const log: string[] = [];
    const result = await claimAcrossTenants(txConnection(log), {
      tenantIds: [T(1), T(2)],
      limit: 10,
      admit: (tenantId) => tenantId !== T(1),
      claimFor: async (_tx, tenantId) => [tenantId],
      onTenantClaimFailed: neverFails,
    });
    expect(result.claimed).toEqual([T(2)]);
    expect(result.failedTenants).toEqual([T(1)]);
    expect(log).toEqual(["BEGIN", `ctx ${T(2)}`, "COMMIT"]);
  });

  it("rotates the start so the head of the list is not always served first", async () => {
    const result = await claimAcrossTenants(txConnection([]), {
      tenantIds: [T(1), T(2), T(3)],
      limit: 1,
      startIndex: 1,
      claimFor: async (_tx, tenantId) => [tenantId],
      onTenantClaimFailed: neverFails,
    });
    expect(result.claimed).toEqual([T(2)]);
    expect(result.nextStartIndex).toBe(2);
  });

  it("answers nothing and opens nothing for an empty tenant list", async () => {
    const log: string[] = [];
    const result = await claimAcrossTenants(txConnection(log), {
      tenantIds: [],
      limit: 5,
      claimFor: async () => ["x"],
      onTenantClaimFailed: neverFails,
    });
    expect(result).toEqual({
      claimed: [],
      failedTenants: [],
      lastVisitedTenant: null,
      nextStartIndex: 0,
      tenantsVisited: 0,
    });
    expect(log).toEqual([]);
  });

  it("refuses a malformed tenant id and a non-positive limit before any transaction", async () => {
    const log: string[] = [];
    await expect(
      claimAcrossTenants(txConnection(log), {
        tenantIds: ["'; DROP TABLE x; --"],
        limit: 5,
        claimFor: async () => [],
        onTenantClaimFailed: neverFails,
      }),
    ).rejects.toThrow(/invalid tenantId/);
    await expect(
      claimAcrossTenants(txConnection(log), {
        tenantIds: [T(1)],
        limit: 0,
        claimFor: async () => [],
        onTenantClaimFailed: neverFails,
      }),
    ).rejects.toThrow(/invalid limit/);
    expect(log).toEqual([]);
  });
});

describe("listClaimTenants", () => {
  it("lists every tenant that is not deleted, in id order, binding the excluded statuses", async () => {
    const calls: Array<{ sql: string; params: readonly unknown[] | undefined }> = [];
    const conn = {
      query: (async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params });
        return { rows: [{ id: T(1) }, { id: T(2) }], rowCount: 2 };
      }) as PgConnection["query"],
    } as PgConnection;
    expect(await listClaimTenants(conn, { schema: "tenant_wf" })).toEqual([T(1), T(2)]);
    expect(calls[0]!.sql).toContain(
      "FROM tenant_wf.tenants WHERE status <> ALL($1::text[]) ORDER BY id",
    );
    expect(calls[0]!.params).toEqual([CLAIM_EXCLUDED_TENANT_STATUSES]);
    // A retired tenant's queued work is still claimed: only a deleted tenant is skipped.
    expect([...CLAIM_EXCLUDED_TENANT_STATUSES]).toEqual(["deleted"]);
  });

  it("refuses a schema that is not a plain identifier", async () => {
    const conn = {
      query: (async () => ({ rows: [], rowCount: 0 })) as PgConnection["query"],
    } as PgConnection;
    await expect(listClaimTenants(conn, { schema: "meta; DROP" })).rejects.toThrow(
      /invalid schema/,
    );
  });
});

describe("claimAcrossTenants — rotation by id (ADR-0623)", () => {
  it("starts after the last tenant visited, so a list that changes between polls still rotates", async () => {
    const log: string[] = [];
    const first = await claimAcrossTenants(txConnection(log), {
      tenantIds: [T(1), T(2), T(3), T(4)],
      limit: 2,
      claimFor: async (_tx, tenantId) => [tenantId],
      onTenantClaimFailed: neverFails,
    });
    expect(first.claimed).toEqual([T(1), T(2)]);
    expect(first.lastVisitedTenant).toBe(T(2));
    // The next poll's list lost T(1) and T(3) (no due work there now): it starts at the first id after
    // T(2), not at index 2 of the new list, which would skip T(4).
    const second = await claimAcrossTenants(txConnection(log), {
      tenantIds: [T(2), T(4), T(5)],
      limit: 1,
      startAfter: first.lastVisitedTenant,
      claimFor: async (_tx, tenantId) => [tenantId],
      onTenantClaimFailed: neverFails,
    });
    expect(second.claimed).toEqual([T(4)]);
  });

  it("wraps to the head when no tenant sorts after the cursor", async () => {
    const result = await claimAcrossTenants(txConnection([]), {
      tenantIds: [T(1), T(2)],
      limit: 1,
      startAfter: T(9),
      claimFor: async (_tx, tenantId) => [tenantId],
      onTenantClaimFailed: neverFails,
    });
    expect(result.claimed).toEqual([T(1)]);
  });

  it("takes startAfter over startIndex", async () => {
    const result = await claimAcrossTenants(txConnection([]), {
      tenantIds: [T(1), T(2), T(3)],
      limit: 1,
      startIndex: 0,
      startAfter: T(2),
      claimFor: async (_tx, tenantId) => [tenantId],
      onTenantClaimFailed: neverFails,
    });
    expect(result.claimed).toEqual([T(3)]);
  });
});
