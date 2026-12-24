import type { PgConnection } from "@crossengin/kernel-pg";
import { assertBindArity } from "@crossengin/testing";
import { describe, expect, it } from "vitest";

import { IndustryPackRowUnreadable, PostgresIndustryPackStore } from "./industry-pack-store.js";

const TENANT = "33333333-3333-4333-8333-333333333333";
const ROW = {
  tenant_id: TENANT,
  pack: "erp-retail",
  status: "active",
  source: "operator",
  changed_by: "op-1",
  reason: "sold",
  assigned_at: new Date("2026-12-01T00:00:00Z"),
  updated_at: new Date("2026-12-02T00:00:00Z"),
  revision: 2,
};

function conn(rows: Record<string, unknown>[] = [ROW]): {
  conn: PgConnection;
  calls: { sql: string; params: readonly unknown[] }[];
} {
  const calls: { sql: string; params: readonly unknown[] }[] = [];
  const c: PgConnection = {
    async query(sql, params = []) {
      assertBindArity(sql, params);
      calls.push({ sql, params });
      if (sql.includes("set_config")) return { rows: [], rowCount: 1 } as never;
      return { rows, rowCount: rows.length } as never;
    },
    async transaction(fn) {
      return fn(c);
    },
    async withAdvisoryLock(_k, fn) {
      return fn();
    },
    async close() {},
  };
  return { conn: c, calls };
}

describe("PostgresIndustryPackStore", () => {
  it("reads a company's row under its own tenant context, parsing the timestamps", async () => {
    const { conn: c, calls } = conn();
    const got = await new PostgresIndustryPackStore(c).get(TENANT);
    expect(got).toEqual({
      tenantId: TENANT,
      pack: "erp-retail",
      status: "active",
      source: "operator",
      changedBy: "op-1",
      reason: "sold",
      assignedAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z",
      revision: 2,
    });
    expect(calls[0]?.sql).toContain("app.current_tenant_id");
    expect(calls[1]?.sql).toContain("FROM meta.tenant_industry_packs WHERE tenant_id = $1");
  });

  it("refuses a row whose status or source this binary does not name", async () => {
    const { conn: c } = conn([{ ...ROW, status: "paused" }]);
    await expect(new PostgresIndustryPackStore(c).get(TENANT)).rejects.toBeInstanceOf(
      IndustryPackRowUnreadable,
    );
  });

  it("inserts the first row only when none exists, and guards an update on the revision read", async () => {
    const { conn: c, calls } = conn();
    const store = new PostgresIndustryPackStore(c);
    const write = {
      tenantId: TENANT,
      pack: "erp-retail",
      status: "active" as const,
      source: "billing" as const,
      changedBy: null,
      reason: "si_1",
    };
    await store.writeWithin(c, write, null);
    expect(calls.find((x) => x.sql.startsWith("INSERT"))?.sql).toContain(
      "ON CONFLICT (tenant_id) DO NOTHING",
    );
    await store.writeWithin(c, write, 2);
    const update = calls.find((x) => x.sql.startsWith("UPDATE"));
    expect(update?.sql).toContain("WHERE tenant_id = $1 AND revision = $7");
    expect(update?.params.at(-1)).toBe(2);
  });

  it("answers null when the guarded write matched nothing — another writer got there first", async () => {
    const { conn: c } = conn([]);
    const store = new PostgresIndustryPackStore(c);
    expect(
      await store.writeWithin(
        c,
        {
          tenantId: TENANT,
          pack: "erp-retail",
          status: "lapsed",
          source: "billing",
          changedBy: null,
          reason: "x",
        },
        4,
      ),
    ).toBeNull();
  });

  it("reads every company's watermark under the activation poller's grant", async () => {
    const { conn: c, calls } = conn([
      { tenant_id: TENANT, pack: "erp-retail", status: "lapsed", revision: 3 },
    ]);
    const marks = await new PostgresIndustryPackStore(c).watermarks();
    expect(marks.get(TENANT)).toBe("erp-retail:lapsed:3");
    expect(calls[0]?.sql).toContain("app.platform_manifest_activation");
  });

  it("refuses a schema name that is not an identifier", () => {
    const { conn: c } = conn();
    expect(() => new PostgresIndustryPackStore(c, { schema: "meta; drop" })).toThrow();
  });
});
