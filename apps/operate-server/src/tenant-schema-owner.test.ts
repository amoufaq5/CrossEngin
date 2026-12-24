import type { PgConnection } from "@crossengin/kernel-pg";
import { describe, expect, it } from "vitest";

import {
  adoptProvisionedTenantSchemaOwner,
  formatTenantSchemaOwner,
  servingRoleCreatesSchemas,
  TENANT_SCHEMA_OWNER_MARKER,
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
    expect(
      resolveTenantSchemaOwner({ [TENANT_SCHEMA_OWNER_VAR]: SHIPPED_TENANT_SCHEMA_OWNER }),
    ).toBe("crossengin_tenant_schemas");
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
    // Unset with nothing asked of the session: what happens turns on a privilege nobody read, so it
    // warns and names both outcomes (ADR-0561).
    const unset = formatTenantSchemaOwner(null, null);
    expect(unset.level).toBe("warn");
    expect(unset.line).toContain("could not be checked");
    expect(unset.line).toContain(`${TENANT_SCHEMA_OWNER_VAR}=${SHIPPED_TENANT_SCHEMA_OWNER}`);
  });
});

// ADR-0547: on `--store pg-columns` the role steps provision the shipped owner when the variable is
// unset, and the API adopts it only when that role carries the step's marker — so an owner-run
// deployment with no such role keeps creating schemas as itself.
describe("adoptProvisionedTenantSchemaOwner + the unset case on a confined role", () => {
  it("adopts the shipped owner only when the role exists with the app-role step's marker", async () => {
    const yes = conn({ provisioned: true });
    expect(await adoptProvisionedTenantSchemaOwner(yes.conn)).toBe(SHIPPED_TENANT_SCHEMA_OWNER);
    expect(yes.params).toEqual([[SHIPPED_TENANT_SCHEMA_OWNER, TENANT_SCHEMA_OWNER_MARKER]]);
    expect(await adoptProvisionedTenantSchemaOwner(conn({ provisioned: false }).conn)).toBeNull();
    // A failed read is the behaviour before this existed, never a guess in either direction.
    expect(await adoptProvisionedTenantSchemaOwner(conn(new Error("down")).conn)).toBeNull();
  });

  it("the marker is the one app-role.sql writes and reads", async () => {
    const { readFileSync } = await import("node:fs");
    const sql = readFileSync(
      new URL("../../../deploy/postgres/roles/app-role.sql", import.meta.url),
      "utf8",
    );
    expect(sql).toContain(`\\set tenant_marker '${TENANT_SCHEMA_OWNER_MARKER}'`);
  });

  it("asks whether the serving role may create a schema itself", async () => {
    expect(await servingRoleCreatesSchemas(conn({ creates: true }).conn)).toBe(true);
    expect(await servingRoleCreatesSchemas(conn({ creates: false }).conn)).toBe(false);
    expect(await servingRoleCreatesSchemas(conn(new Error("down")).conn)).toBeNull();
  });

  it("warns, naming the refusal and the variable, when nobody may create a company's schema", () => {
    const said = formatTenantSchemaOwner(null, null, { servingCreates: false });
    expect(said.level).toBe("warn");
    expect(said.line).toContain("tenant_schema_owner_unset");
    expect(said.line).toContain(`${TENANT_SCHEMA_OWNER_VAR}=${SHIPPED_TENANT_SCHEMA_OWNER}`);
    expect(said.line).toContain("503 tenant_schema_privilege_refused");
    // An owner-run session creates its own schemas: the unset case stays informational there, and
    // says what holding CREATE costs rather than describing a confined role's refusal.
    const owned = formatTenantSchemaOwner(null, null, { servingCreates: true });
    expect(owned.level).toBe("info");
    expect(owned.line).toContain("holds CREATE on the database");
    // An unanswered question is not a clean bill: it warns, naming what each answer would mean.
    expect(formatTenantSchemaOwner(null, null, { servingCreates: null }).level).toBe("warn");
  });

  // ADR-0561, measured live as the confined app role: in none of these configurations is a tenant's
  // activated design served from the JSONB fallback — the refused privilege throws out of the gateway
  // build and answers a named 503. Three lines said otherwise; none may again.
  it("names the 503 and never the JSONB fallback for a schema nobody may create", () => {
    const said = [
      formatTenantSchemaOwner(null, null),
      formatTenantSchemaOwner(null, null, { servingCreates: false }),
      formatTenantSchemaOwner(null, null, { servingCreates: null }),
      formatTenantSchemaOwner("o", {
        kind: "unready",
        role: "o",
        absent: true,
        settable: false,
        creates: false,
      }),
      formatTenantSchemaOwner("o", {
        kind: "unready",
        role: "o",
        absent: false,
        settable: true,
        creates: false,
      }),
    ];
    for (const s of said) {
      expect(s.line).not.toMatch(/served from the JSONB fallback|refused to the JSONB fallback/);
      expect(s.line).toContain("tenant_schema_privilege_refused");
    }
  });

  it("says when the owner was adopted rather than declared", () => {
    const ready = { kind: "ready", role: SHIPPED_TENANT_SCHEMA_OWNER } as const;
    expect(
      formatTenantSchemaOwner(SHIPPED_TENANT_SCHEMA_OWNER, ready, { source: "provisioned" }).line,
    ).toContain("adopted because the app-role step provisioned it");
    expect(
      formatTenantSchemaOwner(SHIPPED_TENANT_SCHEMA_OWNER, ready, { source: "declared" }).line,
    ).not.toContain("adopted");
  });
});
