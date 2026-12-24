import type { Manifest } from "@crossengin/kernel/manifest";
import type { TenantColumnStoreRegistry, TenantServing } from "@crossengin/operate-runtime-pg";

import { INSUFFICIENT_PRIVILEGE, sqlstateOf } from "./industry-pack-storage.js";
import { SHIPPED_TENANT_SCHEMA_OWNER, TENANT_SCHEMA_OWNER_VAR } from "./tenant-schema-owner.js";

/**
 * Why the database refused to create or migrate a tenant's own schema (ADR-0561).
 *
 * - `tenant_schema_owner_unset`: no `TENANT_SCHEMA_OWNER`, and the serving role holds no `CREATE` on
 *   the database, so `CREATE SCHEMA` answered `42501`. The remedy is the variable (and a restart).
 * - `privilege_missing`: an owner is configured and Postgres refused a privilege the application
 *   needs — `SET ROLE` to it, or its `CREATE` on the database. The remedy is the app-role step.
 * - `owner_role_absent`: the configured owner role does not exist, so `SET LOCAL ROLE` answered
 *   `22023 role "…" does not exist`. Matched on that exact message for that exact role, because
 *   `22023` is Postgres's generic invalid-parameter code and nothing else here may claim it.
 */
export type TenantSchemaPrivilegeReason =
  | "tenant_schema_owner_unset"
  | "privilege_missing"
  | "owner_role_absent";

const INVALID_PARAMETER_VALUE = "22023";

/**
 * A tenant's own schema could not be created or migrated because the database refused a privilege,
 * so its gateway was not built and its requests answer `503 tenant_schema_privilege_refused`.
 *
 * Before ADR-0561 this was a bare `42501` thrown out of `ensureServing`, which the gateway cache
 * classified `unknown`: a 503 that named no cause, was re-run (one failing DDL transaction) on every
 * request because `unknown` is never memoised, and was logged as *"nothing about their manifest was
 * established"* although the manifest had parsed and validated. Meanwhile three boot sentences said
 * such a tenant was *"refused to the JSONB fallback"* — measured live on PG 16 as the confined app
 * role, no fallback was served in any of the three configurations those sentences described.
 *
 * The cause is a fact about the deployment, identified by SQLSTATE, so the cache memoises it for its
 * refusal window (permanent, ADR-0397's split): it clears only when an operator changes a grant or
 * the variable, and the window is what picks that up without a restart.
 */
export class TenantSchemaPrivilegeRefused extends Error {
  readonly tenantId: string;
  readonly reason: TenantSchemaPrivilegeReason;
  readonly ownerRole: string | null;

  constructor(
    tenantId: string,
    reason: TenantSchemaPrivilegeReason,
    ownerRole: string | null,
    cause: unknown,
  ) {
    const said = cause instanceof Error ? cause.message : String(cause);
    super(
      `tenant ${tenantId}'s own schema could not be created or migrated (${said}): ${remedyFor(reason, ownerRole)}`,
    );
    this.name = "TenantSchemaPrivilegeRefused";
    this.tenantId = tenantId;
    this.reason = reason;
    this.ownerRole = ownerRole;
  }
}

/** The sentence an operator acts on, per reason — a total map, so a fourth reason says its remedy. */
function remedyFor(reason: TenantSchemaPrivilegeReason, ownerRole: string | null): string {
  const remedies: Record<TenantSchemaPrivilegeReason, string> = {
    tenant_schema_owner_unset:
      `${TENANT_SCHEMA_OWNER_VAR} is unset and this session holds no CREATE on the database — set ` +
      `${TENANT_SCHEMA_OWNER_VAR}=${SHIPPED_TENANT_SCHEMA_OWNER} (or OPERATE_STORE=pg-columns, which defaults it) ` +
      'and re-run docker compose up (deploy/README.md, "The database roles")',
    privilege_missing:
      `${TENANT_SCHEMA_OWNER_VAR}=${ownerRole ?? "?"}, and this session may not SET ROLE to it or it holds no ` +
      "CREATE on the database — re-run docker compose up, whose app-role step grants both",
    owner_role_absent:
      `${TENANT_SCHEMA_OWNER_VAR}=${ownerRole ?? "?"} names a role that does not exist — re-run docker compose ` +
      "up, whose app-role step provisions it, or correct the variable",
  };
  return remedies[reason];
}

/**
 * The reason a caught application failure belongs to, or `null` when it is not a refused privilege
 * (left as it was, so the cache keeps classifying it — `unknown` for anything nobody identified).
 */
export function tenantSchemaPrivilegeReason(
  err: unknown,
  ownerRole: string | null,
): TenantSchemaPrivilegeReason | null {
  const state = sqlstateOf(err);
  if (state === INSUFFICIENT_PRIVILEGE)
    return ownerRole === null ? "tenant_schema_owner_unset" : "privilege_missing";
  if (
    state === INVALID_PARAMETER_VALUE &&
    ownerRole !== null &&
    err instanceof Error &&
    err.message === `role "${ownerRole}" does not exist`
  ) {
    return "owner_role_absent";
  }
  return null;
}

/**
 * `registry.ensureServing`, with a refused privilege named rather than thrown as a bare database
 * error. The registry answers a *blocking schema change* itself (`refused`, `retained`, `stranded`);
 * a privilege refusal is not one of those — no DDL ran and nothing about the tenant's schema was read
 * — so it is thrown, and thrown named, for the gateway cache to classify.
 */
export async function ensureTenantServing(
  registry: Pick<TenantColumnStoreRegistry, "ensureServing" | "schemaOwnerRole">,
  tenantId: string,
  manifest: Manifest,
): Promise<TenantServing> {
  try {
    return await registry.ensureServing(tenantId, manifest);
  } catch (err) {
    const reason = tenantSchemaPrivilegeReason(err, registry.schemaOwnerRole);
    if (reason === null) throw err;
    throw new TenantSchemaPrivilegeRefused(tenantId, reason, registry.schemaOwnerRole, err);
  }
}
