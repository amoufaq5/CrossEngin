import type { PgConnection } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import {
  formatTenantSchemaOwner,
  probeTenantSchemaOwner,
  resolveTenantSchemaOwner,
  SHIPPED_TENANT_SCHEMA_OWNER,
  TENANT_SCHEMA_OWNER_VAR,
} from "./tenant-schema-owner.js";

function conn(row: Record<string, unknown> | Error): { conn: PgConnection; params: unknown[][] } {
  const params: unknown[][] = [];
  const c = {
    query: (async (_sql: string, p?: readonly unknown[]) => {
      params.push([...(p ?? [])]);
      if (row instanceof Error) throw row;
      return { rows: [row], rowCount: 1 };
    }) as PgConnection["query"],
  } as PgConnection;
  return { conn: c, params };
}

describe("resolveTenantSchemaOwner", () => {
  it("is null when unset or empty, and the name when it is a role name the role scripts accept", () => {
    expect(resolveTenantSchemaOwner({})).toBeNull();
    expect(resolveTenantSchemaOwner({ [TENANT_SCHEMA_OWNER_VAR]: "" })).toBeNull();
    expect(resolveTenantSchemaOwner({ [TENANT_SCHEMA_OWNER_VAR]: SHIPPED_TENANT_SCHEMA_OWNER })).toBe(
      "crossengin_tenant_schemas",
    );
  });

  it("refuses a name the app-role step would refuse, rather than booting with one nothing provisions", () => {
    for (const bad of ["Tenant", "1abc", "a-b", 'x"; DROP ROLE y', "a".repeat(64)]) {
      expect(() => resolveTenantSchemaOwner({ [TENANT_SCHEMA_OWNER_VAR]: bad }), bad).toThrow(
        /TENANT_SCHEMA_OWNER must be a lowercase role name/,
      );
    }
  });
});

describe("probeTenantSchemaOwner + formatTenantSchemaOwner", () => {
  it("is ready only when the role exists, may be SET to, holds CREATE, and is not inherited", async () => {
    const ready = conn({ present: true, settable: true, creates: true, inherits: false });
    const standing = await probeTenantSchemaOwner(ready.conn, "crossengin_tenant_schemas");
    expect(standing).toEqual({ kind: "ready", role: "crossengin_tenant_schemas" });
    expect(ready.params).toEqual([["crossengin_tenant_schemas"]]);
    const said = formatTenantSchemaOwner("crossengin_tenant_schemas", standing);
    expect(said.level).toBe("info");
    expect(said.line).toContain("inherits nothing from");
  });

  it("warns, naming each missing half, when the role step has not provisioned it", async () => {
    const absent = await probeTenantSchemaOwner(
      conn({ present: false, settable: false, creates: false, inherits: false }).conn,
      "crossengin_tenant_schemas",
    );
    expect(formatTenantSchemaOwner("crossengin_tenant_schemas", absent).line).toContain(
      "the role crossengin_tenant_schemas does not exist",
    );
    const half = await probeTenantSchemaOwner(
      conn({ present: true, settable: false, creates: true, inherits: false }).conn,
      "crossengin_tenant_schemas",
    );
    const said = formatTenantSchemaOwner("crossengin_tenant_schemas", half);
    expect(said.level).toBe("warn");
    expect(said.line).toContain("this session may not SET ROLE to it");
    expect(said.line).not.toContain("holds no CREATE");
  });

  it("warns that an inherited owner bypasses the tenant tables' policies", async () => {
    const inherited = await probeTenantSchemaOwner(
      conn({ present: true, settable: true, creates: true, inherits: true }).conn,
      "crossengin_tenant_schemas",
    );
    expect(inherited.kind).toBe("inherited");
    expect(formatTenantSchemaOwner("crossengin_tenant_schemas", inherited).line).toContain(
      "bypasses every policy",
    );
  });

  it("answers unreachable rather than throwing, and says the unset case either way", async () => {
    const down = await probeTenantSchemaOwner(conn(new Error("connect ECONNREFUSED")).conn, "o");
    expect(down).toMatchObject({ kind: "unreachable", detail: "connect ECONNREFUSED" });
    const unset = formatTenantSchemaOwner(null, null);
    expect(unset.level).toBe("info");
    expect(unset.line).toContain(`${TENANT_SCHEMA_OWNER_VAR}=${SHIPPED_TENANT_SCHEMA_OWNER}`);
  });
});
