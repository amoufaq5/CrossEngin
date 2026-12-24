import type { PgConnection } from "@crossengin/kernel-pg";
import type { Manifest } from "@crossengin/kernel/manifest";
import { assertBindArity } from "@crossengin/testing";
import type { Entity } from "@crossengin/types/meta-schema";
import { describe, expect, it } from "vitest";

import {
  RelocationIncomplete,
  RelocationRefused,
  countTenantColumnRecords,
  relocateTenantRecords,
  tenantHoldsColumnRecords,
} from "./tenant-record-relocation.js";

const TENANT = "88888888-8888-4888-8888-888888888888";

function manifestOf(entities: readonly Entity[], relations: readonly unknown[] = []): Manifest {
  return { entities, relations } as unknown as Manifest;
}

/**
 * The cycle every shipped pack carries: `Employee.department_id` is `set_null`, so the deletion
 * order gives it up and the move must insert it NULL and fill it afterwards.
 */
const CYCLIC = manifestOf(
  [
    {
      name: "Department",
      fields: [{ name: "manager_id", type: { kind: "reference", target: "Employee" } }],
    },
    {
      name: "Employee",
      fields: [{ name: "department_id", type: { kind: "reference", target: "Department" } }],
    },
  ],
  [
    {
      kind: "many_to_one",
      from: "Employee",
      field: "department_id",
      to: "Department",
      onDelete: "set_null",
    },
  ],
);

interface FakeShape {
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly { name: string; type: string; notNull: boolean }[];
}

const COLS = (extra: string) => [
  { name: "id", type: "text", notNull: true },
  { name: "tenant_id", type: "uuid", notNull: true },
  { name: extra, type: "text", notNull: false },
];

function fakeTx(
  shapes: readonly FakeShape[],
  held: Record<string, number>,
  opts: { short?: string } = {},
) {
  const statements: string[] = [];
  const remaining = { ...held };
  const tx: PgConnection = {
    async query(sql, params = []) {
      assertBindArity(sql, params);
      statements.push(sql);
      if (sql.includes("pg_catalog.pg_attribute")) {
        const rows = shapes.flatMap((s) =>
          s.columns.map((c) => ({
            schema: s.schema,
            table: s.table,
            column: c.name,
            type: c.type,
            not_null: c.notNull,
          })),
        );
        return { rows, rowCount: rows.length } as never;
      }
      const count = /SELECT count\(\*\) AS n FROM "([a-z_]+)"\."([a-z_]+)"/.exec(sql);
      if (count !== null)
        return {
          rows: [{ n: String(remaining[`${count[1]}.${count[2]}`] ?? 0) }],
          rowCount: 1,
        } as never;
      const insert = /SELECT .* FROM "([a-z_]+)"\."([a-z_]+)" WHERE tenant_id = \$1$/.exec(sql);
      if (sql.startsWith("INSERT") && insert !== null) {
        const n = remaining[`${insert[1]}.${insert[2]}`] ?? 0;
        return { rows: [], rowCount: opts.short === insert[2] ? n - 1 : n } as never;
      }
      const del = /^DELETE FROM "([a-z_]+)"\."([a-z_]+)"/.exec(sql);
      if (del !== null) {
        remaining[`${del[1]}.${del[2]}`] = 0;
        return { rows: [], rowCount: 0 } as never;
      }
      if (sql.includes("UNION ALL") || sql.startsWith("SELECT 1 AS held")) {
        const any = Object.entries(remaining).some(([k, v]) => k.startsWith("public.") && v > 0);
        return { rows: any ? [{ held: 1 }] : [], rowCount: any ? 1 : 0 } as never;
      }
      return { rows: [], rowCount: 0 } as never;
    },
    async transaction(fn) {
      return fn(tx);
    },
    async withAdvisoryLock(_k, fn) {
      return fn();
    },
    async close() {},
  };
  return { tx, statements, remaining };
}

const SHAPES: readonly FakeShape[] = [
  { schema: "public", table: "department", columns: COLS("manager_id") },
  { schema: "public", table: "employee", columns: COLS("department_id") },
  { schema: "t_x", table: "department", columns: COLS("manager_id") },
  { schema: "t_x", table: "employee", columns: COLS("department_id") },
];

describe("relocateTenantRecords", () => {
  it("copies in the target's create order with the given-up reference NULL, fills it, then deletes", async () => {
    const { tx, statements, remaining } = fakeTx(SHAPES, {
      "public.department": 2,
      "public.employee": 3,
    });
    const report = await relocateTenantRecords(tx, {
      tenantId: TENANT,
      from: { schema: "public", manifest: CYCLIC },
      to: { schema: "t_x", manifest: CYCLIC },
    });
    expect(report.movedRows).toBe(5);
    const inserts = statements.filter((s) => s.startsWith("INSERT"));
    expect(inserts).toHaveLength(2);
    const employeeInsert = inserts.find((s) => s.includes('"t_x"."employee"'));
    expect(employeeInsert).toContain('SELECT "id", "tenant_id", NULL FROM "public"."employee"');
    expect(
      statements.some((s) =>
        s.startsWith('UPDATE "t_x"."employee" AS d SET "department_id" = s."department_id"'),
      ),
    ).toBe(true);
    expect(statements.filter((s) => s.startsWith("DELETE"))).toHaveLength(2);
    expect(remaining["public.employee"]).toBe(0);
  });

  it("refuses before writing anything when a table of another shape holds the tenant's rows", async () => {
    const shapes = SHAPES.map((s) =>
      s.schema === "t_x" && s.table === "employee" ? { ...s, columns: COLS("status") } : s,
    );
    const { tx, statements } = fakeTx(shapes, { "public.employee": 1 });
    await expect(
      relocateTenantRecords(tx, {
        tenantId: TENANT,
        from: { schema: "public", manifest: CYCLIC },
        to: { schema: "t_x", manifest: CYCLIC },
      }),
    ).rejects.toBeInstanceOf(RelocationRefused);
    expect(statements.some((s) => s.startsWith("INSERT") || s.startsWith("DELETE"))).toBe(false);
  });

  it("ignores a table of another shape that holds nothing", async () => {
    const shapes = SHAPES.map((s) =>
      s.schema === "t_x" && s.table === "employee" ? { ...s, columns: COLS("status") } : s,
    );
    const { tx } = fakeTx(shapes, { "public.department": 1 });
    const report = await relocateTenantRecords(tx, {
      tenantId: TENANT,
      from: { schema: "public", manifest: CYCLIC },
      to: { schema: "t_x", manifest: CYCLIC },
    });
    expect(report.moved).toEqual([{ table: "department", rows: 1 }]);
  });

  it("throws, so the transaction rolls back, when fewer rows were copied than were held", async () => {
    const { tx } = fakeTx(SHAPES, { "public.department": 2 }, { short: "department" });
    await expect(
      relocateTenantRecords(tx, {
        tenantId: TENANT,
        from: { schema: "public", manifest: CYCLIC },
        to: { schema: "t_x", manifest: CYCLIC },
      }),
    ).rejects.toBeInstanceOf(RelocationIncomplete);
  });
});

describe("countTenantColumnRecords and tenantHoldsColumnRecords", () => {
  it("counts per entity where the table exists and answers 0 where it does not", async () => {
    const { tx } = fakeTx(SHAPES.slice(0, 1), { "public.department": 4 });
    const counts = await countTenantColumnRecords(
      tx,
      { schema: "public", manifest: CYCLIC },
      TENANT,
      ["Department", "Employee", "Ghost"],
    );
    expect(Object.fromEntries(counts)).toEqual({ Department: 4, Employee: 0, Ghost: 0 });
  });

  it("probes the shared tables in one statement", async () => {
    expect(
      await tenantHoldsColumnRecords(
        fakeTx(SHAPES, { "public.employee": 1 }).tx,
        { schema: "public", manifest: CYCLIC },
        TENANT,
      ),
    ).toBe(true);
    expect(
      await tenantHoldsColumnRecords(
        fakeTx(SHAPES, {}).tx,
        { schema: "public", manifest: CYCLIC },
        TENANT,
      ),
    ).toBe(false);
  });
});
