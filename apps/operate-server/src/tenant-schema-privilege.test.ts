import type { Manifest } from "@crossengin/kernel/manifest";
import type { TenantServing } from "@crossengin/operate-runtime-pg";
import { describe, expect, it } from "vitest";

import { TenantGatewayCache, GATEWAY_BUILD_REFUSALS } from "./tenant-gateway-cache.js";
import { buildTenantManifestLineage } from "./tenant-manifest-lineage.js";
import {
  TenantSchemaPrivilegeRefused,
  ensureTenantServing,
  tenantSchemaPrivilegeReason,
} from "./tenant-schema-privilege.js";
import { SHIPPED_TENANT_SCHEMA_OWNER, TENANT_SCHEMA_OWNER_VAR } from "./tenant-schema-owner.js";

const TENANT = "11111111-1111-4111-8111-111111111111";

/** A database error as node-postgres throws one: a message and a five-character SQLSTATE. */
function pgError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

const MANIFEST: Manifest = {
  manifestVersion: "1.0",
  meta: { name: "probe", slug: "probe", version: "1.0.0" },
  entities: [{ name: "Gadget", fields: [{ name: "name", type: { kind: "text" } }] }],
  roles: { operator: { name: "operator" } },
  permissions: {
    Gadget: {
      list: { roles: ["operator"] },
      read: { roles: ["operator"] },
      create: { roles: ["operator"] },
      update: { roles: ["operator"] },
      delete: { roles: ["operator"] },
    },
  },
};

function registry(outcome: Error | TenantServing, owner: string | null = null) {
  return {
    schemaOwnerRole: owner,
    ensureServing: (): Promise<TenantServing> =>
      outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome),
  };
}

describe("tenantSchemaPrivilegeReason", () => {
  it("reads a 42501 as the unset owner when none is configured, and a missing grant when one is", () => {
    const denied = pgError("42501", "permission denied for database crossengin");
    expect(tenantSchemaPrivilegeReason(denied, null)).toBe("tenant_schema_owner_unset");
    expect(tenantSchemaPrivilegeReason(denied, "owner_x")).toBe("privilege_missing");
    expect(
      tenantSchemaPrivilegeReason(
        pgError("42501", 'permission denied to set role "owner_x"'),
        "owner_x",
      ),
    ).toBe("privilege_missing");
  });

  it("claims a 22023 only for the configured owner's own role-does-not-exist message", () => {
    expect(
      tenantSchemaPrivilegeReason(pgError("22023", 'role "owner_x" does not exist'), "owner_x"),
    ).toBe("owner_role_absent");
    // 22023 is Postgres's generic invalid-parameter code: another role, another sentence or no owner
    // configured is not this refusal, and must stay unclassified.
    expect(
      tenantSchemaPrivilegeReason(pgError("22023", 'role "someone" does not exist'), "owner_x"),
    ).toBeNull();
    expect(
      tenantSchemaPrivilegeReason(pgError("22023", "invalid value for parameter"), "owner_x"),
    ).toBeNull();
    expect(
      tenantSchemaPrivilegeReason(pgError("22023", 'role "owner_x" does not exist'), null),
    ).toBeNull();
  });

  it("leaves every other failure unclassified", () => {
    expect(tenantSchemaPrivilegeReason(pgError("08006", "connection terminated"), null)).toBeNull();
    expect(tenantSchemaPrivilegeReason(new Error("no code"), null)).toBeNull();
    expect(tenantSchemaPrivilegeReason("a string", null)).toBeNull();
  });
});

describe("ensureTenantServing", () => {
  it("passes the registry's answer through untouched", async () => {
    const applied = { kind: "applied", manifest: MANIFEST } as unknown as TenantServing;
    expect(await ensureTenantServing(registry(applied), TENANT, MANIFEST)).toBe(applied);
  });

  it("throws a refused privilege named, carrying the reason and the remedy", async () => {
    const err = await ensureTenantServing(
      registry(pgError("42501", "permission denied for database crossengin")),
      TENANT,
      MANIFEST,
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TenantSchemaPrivilegeRefused);
    const refused = err as TenantSchemaPrivilegeRefused;
    expect(refused.name).toBe("TenantSchemaPrivilegeRefused");
    expect(refused.reason).toBe("tenant_schema_owner_unset");
    expect(refused.message).toContain("permission denied for database crossengin");
    expect(refused.message).toContain(`${TENANT_SCHEMA_OWNER_VAR}=${SHIPPED_TENANT_SCHEMA_OWNER}`);
  });

  it("names the configured owner in the remedy when the owner is the half that is missing", async () => {
    const err = (await ensureTenantServing(
      registry(pgError("22023", 'role "owner_x" does not exist'), "owner_x"),
      TENANT,
      MANIFEST,
    ).catch((e: unknown) => e)) as TenantSchemaPrivilegeRefused;
    expect(err.reason).toBe("owner_role_absent");
    expect(err.message).toContain(
      `${TENANT_SCHEMA_OWNER_VAR}=owner_x names a role that does not exist`,
    );
  });

  it("rethrows anything else exactly as it was", async () => {
    const other = pgError("08006", "connection terminated");
    await expect(ensureTenantServing(registry(other), TENANT, MANIFEST)).rejects.toBe(other);
  });
});

describe("the gateway cache's answer for it", () => {
  it("is a named, memoised 503 rather than an unremembered `unknown`", async () => {
    let builds = 0;
    const refused: string[] = [];
    const cache = new TenantGatewayCache({
      source: {
        activeManifestFor: () => Promise.resolve(MANIFEST as unknown as Record<string, unknown>),
      },
      lineage: buildTenantManifestLineage(null),
      build: async (manifest, tenantId) => {
        builds += 1;
        await ensureTenantServing(
          registry(pgError("42501", "permission denied for database crossengin")),
          tenantId,
          manifest,
        );
        throw new Error("unreachable");
      },
      onBuildRefused: (_tenant, kind) => refused.push(kind),
    });
    const first = await cache.serverFor(TENANT);
    const second = await cache.serverFor(TENANT);
    expect(first).toMatchObject({ kind: "refused", reason: "tenant_schema_privilege_refused" });
    expect(second).toEqual(first);
    // Memoised for the refusal window: the second request did not re-run the failing DDL.
    expect(builds).toBe(1);
    expect(refused).toEqual(["tenant_schema_privilege_refused"]);
    expect(GATEWAY_BUILD_REFUSALS.tenant_schema_privilege_refused.permanent).toBe(true);
  });
});
