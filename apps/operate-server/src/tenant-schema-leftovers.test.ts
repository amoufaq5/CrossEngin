import type { PgConnection } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import {
  formatLeftoverTenantSchemas,
  surveyLeftoverTenantSchemas,
  tenantIdOfSchema,
} from "./tenant-schema-leftovers.js";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const schemaOf = (tenant: string): string => `t_${tenant.replace(/-/g, "")}`;

interface World {
  /** schema → table → tenants holding rows in it. */
  readonly schemas: Record<string, Record<string, readonly string[]>>;
  /** Tenants with an active/lapsed pack or an active design — answered only under the grant. */
  readonly served: readonly string[];
  /** Schemas this session may not read. */
  readonly forbidden?: readonly string[];
  readonly catalogFails?: boolean;
}

/**
 * A fake that applies the two confinements the survey depends on, so a survey that skipped either
 * would read wrong here as it would live: the served-tenant read answers nothing without the
 * activation grant, and a table read answers only rows of the tenant whose context is set.
 */
function fake(world: World): { conn: PgConnection; statements: string[] } {
  const statements: string[] = [];
  const make = (ctx: { tenant: string | null; grant: boolean }): PgConnection => {
    const conn: PgConnection = {
      async query<R>(sql: string, params: readonly unknown[] = []) {
        statements.push(sql);
        const rows = (r: unknown[]): { rows: R[]; rowCount: number } => ({
          rows: r as R[],
          rowCount: r.length,
        });
        if (sql.includes("pg_namespace n WHERE n.nspname ~")) {
          if (world.catalogFails === true)
            throw new Error("permission denied for schema pg_catalog");
          const re = new RegExp(String(params[0]));
          return rows(
            Object.keys(world.schemas)
              .filter((s) => re.test(s))
              .sort()
              .map((schema_name) => ({ schema_name })),
          );
        }
        if (sql.includes("app.platform_manifest_activation")) {
          ctx.grant = true;
          return rows([]);
        }
        if (sql.includes("set_config('app.current_tenant_id'")) {
          ctx.tenant = String(params[0]);
          return rows([]);
        }
        if (sql.includes("FROM meta.tenant_industry_packs")) {
          return rows(ctx.grant ? world.served.map((tenant_id) => ({ tenant_id })) : []);
        }
        if (sql.includes("FROM pg_catalog.pg_class c")) {
          return rows(
            Object.keys(world.schemas[String(params[0])] ?? {}).map((table_name) => ({
              table_name,
            })),
          );
        }
        const m = /FROM "([^"]+)"\."([^"]+)"/.exec(sql);
        if (m !== null) {
          const [, schema, table] = m as unknown as [string, string, string];
          if ((world.forbidden ?? []).includes(schema)) {
            throw Object.assign(new Error(`permission denied for schema ${schema}`), {
              code: "42501",
            });
          }
          const holders = world.schemas[schema]?.[table] ?? [];
          return rows([{ held: ctx.tenant !== null && holders.includes(ctx.tenant) }]);
        }
        throw new Error(`unexpected statement: ${sql}`);
      },
      async transaction<T>(fn: (tx: PgConnection) => Promise<T>): Promise<T> {
        return fn(make({ tenant: null, grant: false }));
      },
      withAdvisoryLock<T>(_key: bigint, fn: () => Promise<T>): Promise<T> {
        return fn();
      },
      async close() {},
    } as PgConnection;
    return conn;
  };
  return { conn: make({ tenant: null, grant: false }), statements };
}

describe("tenantIdOfSchema", () => {
  it("reads the tenant id back out of a derived schema name, and nothing else", () => {
    expect(tenantIdOfSchema(schemaOf(A))).toBe(A);
    expect(tenantIdOfSchema("t_short")).toBeNull();
    expect(tenantIdOfSchema("public")).toBeNull();
    expect(tenantIdOfSchema(`x_${A.replace(/-/g, "")}`)).toBeNull();
  });
});

describe("surveyLeftoverTenantSchemas", () => {
  it("names an unassigned schema of empty tables, and not a served company's empty schema", async () => {
    const { conn } = fake({
      schemas: {
        [schemaOf(A)]: { gadget: [], widget: [] },
        // Served (a pack just assigned, no records yet): empty, and still not a leftover.
        [schemaOf(B)]: { gadget: [] },
      },
      served: [B],
    });
    const survey = await surveyLeftoverTenantSchemas(conn);
    expect(survey).toEqual({
      kind: "surveyed",
      schemas: 2,
      leftovers: [schemaOf(A)],
      unreadable: [],
      notExamined: 0,
    });
    const said = formatLeftoverTenantSchemas(survey);
    expect(said.level).toBe("warn");
    expect(said.line).toContain(`1 of 2 per-tenant schema(s) are leftovers`);
    expect(said.line).toContain(schemaOf(A));
    expect(said.line).not.toContain(schemaOf(B));
    expect(said.line).toContain("nothing was dropped");
  });

  it("does not call a schema holding its tenant's rows a leftover, reading them under that tenant", async () => {
    const { conn } = fake({ schemas: { [schemaOf(A)]: { gadget: [], widget: [A] } }, served: [] });
    expect(await surveyLeftoverTenantSchemas(conn)).toMatchObject({ leftovers: [] });
  });

  it("issues no write of any kind", async () => {
    const { conn, statements } = fake({ schemas: { [schemaOf(A)]: { gadget: [] } }, served: [] });
    await surveyLeftoverTenantSchemas(conn);
    for (const sql of statements)
      expect(sql).not.toMatch(/\b(DROP|DELETE|INSERT|UPDATE|ALTER|CREATE)\b/i);
  });

  it("reports a schema it cannot read as neither, and the survey as unreadable when the catalog refuses", async () => {
    const forbidden = fake({
      schemas: { [schemaOf(A)]: { gadget: [] } },
      served: [],
      forbidden: [schemaOf(A)],
    });
    const partial = await surveyLeftoverTenantSchemas(forbidden.conn);
    expect(partial).toMatchObject({ leftovers: [], unreadable: [schemaOf(A)] });
    expect(formatLeftoverTenantSchemas(partial)).toMatchObject({ level: "warn" });
    const down = await surveyLeftoverTenantSchemas(
      fake({ schemas: {}, served: [], catalogFails: true }).conn,
    );
    expect(down.kind).toBe("unreadable");
    expect(formatLeftoverTenantSchemas(down).line).toContain("could not be surveyed");
  });

  it("says it either way, and counts what the ceiling left unexamined rather than claiming it", async () => {
    const none = await surveyLeftoverTenantSchemas(fake({ schemas: {}, served: [] }).conn);
    expect(formatLeftoverTenantSchemas(none)).toEqual({
      level: "info",
      line: "0 per-tenant schema(s), none a leftover",
    });
    const many = fake({
      schemas: { [schemaOf(A)]: { g: [] }, [schemaOf(B)]: { g: [] }, [schemaOf(C)]: { g: [] } },
      served: [],
    });
    const capped = await surveyLeftoverTenantSchemas(many.conn, { ceiling: 2 });
    expect(capped).toMatchObject({ leftovers: [schemaOf(A), schemaOf(B)], notExamined: 1 });
    expect(formatLeftoverTenantSchemas(capped).line).toContain(
      "1 more unassigned schema(s) were not examined",
    );
  });
});
