import type { PgConnection, PgQueryResult } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import {
  currentWorkflowTenant,
  readInWorkflowTenant,
  runInWorkflowTenant,
} from "./workflow-tenant-scope.js";

const TENANT = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";

function recording(log: string[]): PgConnection {
  const conn: PgConnection = {
    query: (async (sql: string, params?: readonly unknown[]): Promise<PgQueryResult> => {
      log.push(sql.includes("set_config") ? `ctx ${String(params?.[0])}` : sql);
      return { rows: [], rowCount: 0 };
    }) as PgConnection["query"],
    transaction: (async <T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> => {
      log.push("BEGIN");
      const out = await fn(conn);
      log.push("COMMIT");
      return out;
    }) as PgConnection["transaction"],
    withAdvisoryLock: (async () => undefined) as unknown as PgConnection["withAdvisoryLock"],
    close: (async () => undefined) as PgConnection["close"],
  };
  return conn;
}

describe("runInWorkflowTenant", () => {
  it("names the tenant for the duration of the work and nowhere else", async () => {
    expect(currentWorkflowTenant()).toBeNull();
    const seen = await runInWorkflowTenant(TENANT, async () => {
      await new Promise((r) => setTimeout(r, 0));
      return currentWorkflowTenant();
    });
    expect(seen).toBe(TENANT);
    expect(currentWorkflowTenant()).toBeNull();
  });

  it("keeps concurrent scopes apart", async () => {
    const [a, b] = await Promise.all([
      runInWorkflowTenant(TENANT, async () => {
        await new Promise((r) => setTimeout(r, 5));
        return currentWorkflowTenant();
      }),
      runInWorkflowTenant(OTHER, async () => currentWorkflowTenant()),
    ]);
    expect([a, b]).toEqual([TENANT, OTHER]);
  });

  it("refuses a malformed tenant id rather than scoping to it", () => {
    expect(() => runInWorkflowTenant("not a tenant!", async () => undefined)).toThrow(
      /invalid tenantId/,
    );
  });
});

describe("readInWorkflowTenant", () => {
  it("reads under the ambient tenant's context when one is set", async () => {
    const log: string[] = [];
    await runInWorkflowTenant(TENANT, () =>
      readInWorkflowTenant(recording(log), true, (db) => db.query("SELECT 1")),
    );
    expect(log).toEqual(["BEGIN", `ctx ${TENANT}`, "SELECT 1", "COMMIT"]);
  });

  it("reads as it always did when no scope is set", async () => {
    const log: string[] = [];
    await readInWorkflowTenant(recording(log), true, (db) => db.query("SELECT 1"));
    expect(log).toEqual(["SELECT 1"]);
  });

  it("does not open a transaction when told the caller already holds the scope", async () => {
    // Inside an append unit the connection is a transaction already, and a nested one would throw.
    const log: string[] = [];
    await runInWorkflowTenant(TENANT, () =>
      readInWorkflowTenant(recording(log), false, (db) => db.query("SELECT 1")),
    );
    expect(log).toEqual(["SELECT 1"]);
  });
});
