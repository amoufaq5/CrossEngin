import type { PgConnection } from "@crossengin/kernel-pg";

/**
 * The role per-tenant schemas (ADR-0314, `t_<hex>`) are created as and owned by (ADR-0491).
 *
 * Measured on PG 16 as the shipped confined app role: it holds no `CREATE` on the database, so
 * `--store pg-columns --per-tenant-manifests` could create no tenant schema at all and every activated
 * manifest was refused (ADR-0440's open item, `42501 permission denied for database`) — as a 503, not
 * the JSONB fallback this comment used to say: the `42501` throws out of the gateway build, which
 * ADR-0561 names `tenant_schema_privilege_refused`. Granting the app `CREATE` by hand made the app own each schema it created, and then the
 * Article 17 deletion role could `DROP SCHEMA` one only as a member of the app role — inheriting
 * `UPDATE` on every `meta` table beside `BYPASSRLS` (ADR-0477's open question). A NOLOGIN role owning
 * the per-tenant schemas and nothing else is what both can be granted without being granted more:
 * the app may `SET ROLE` to it for the one transaction applying a tenant's DDL, and the deletion role
 * inherits from it without being able to become it. `deploy/postgres/roles/app-role.sql` provisions it.
 *
 * Read from the environment and never argv, beside `DELETION_PGUSER`, because the compose roles steps
 * read the same variable and one name must mean one thing to all three.
 */
export const TENANT_SCHEMA_OWNER_VAR = "TENANT_SCHEMA_OWNER";

/** The name `deploy/` ships for it, commented in `.env.example`. */
export const SHIPPED_TENANT_SCHEMA_OWNER = "crossengin_tenant_schemas";

/**
 * The comment the app-role step writes on the role it provisions, and reads back before adopting an
 * existing one (`deploy/postgres/roles/app-role.sql`'s `tenant_marker`). One spelling here so the
 * adoption below asks Postgres for exactly what that step wrote.
 */
export const TENANT_SCHEMA_OWNER_MARKER = "crossengin:tenant-schema-owner";

const ROLE_RE = /^[a-z_][a-z0-9_]{0,62}$/;

/** Unset, or a role name the role scripts would also accept. A malformed name refuses the boot. */
export function resolveTenantSchemaOwner(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[TENANT_SCHEMA_OWNER_VAR] ?? "";
  if (raw.length === 0) return null;
  if (!ROLE_RE.test(raw)) {
    throw new Error(
      `${TENANT_SCHEMA_OWNER_VAR} must be a lowercase role name (${SHIPPED_TENANT_SCHEMA_OWNER} is the shipped one)`,
    );
  }
  return raw;
}

/**
 * Where the owner this process uses came from (ADR-0547): `declared` by `TENANT_SCHEMA_OWNER`, or
 * `provisioned` — the variable is unset, the store is `pg-columns`, and the app-role step made the
 * shipped role, which it does by default on that store.
 */
export type TenantSchemaOwnerSource = "declared" | "provisioned";

const PROVISIONED_OWNER_QUESTION = `SELECT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = $1 AND coalesce(shobj_description(r.oid, 'pg_authid'), '') = $2
  ) AS provisioned`;

/**
 * The shipped owner when the app-role step provisioned it, or `null` (ADR-0547).
 *
 * The compose's role steps default `TENANT_SCHEMA_OWNER` to the shipped name on `--store pg-columns`,
 * because the confined serving role holds no CREATE on the database and so cannot create a company's
 * schema at all — measured: assigning an industry pack answered an unclassified 500, `permission
 * denied for database`. The API does not default the name blindly: a deployment connecting as the
 * owner (or outside the compose) has no such role, and setting a role that does not exist would turn
 * a schema it can create today into a refused `SET ROLE`. So it is asked of Postgres — the role
 * exists **and** carries the marker only that step writes — and the answer is used only when the
 * variable is unset. A failed read answers `null`, the behaviour before this existed.
 */
export async function adoptProvisionedTenantSchemaOwner(
  conn: PgConnection,
): Promise<string | null> {
  try {
    const result = await conn.query<Record<string, unknown>>(PROVISIONED_OWNER_QUESTION, [
      SHIPPED_TENANT_SCHEMA_OWNER,
      TENANT_SCHEMA_OWNER_MARKER,
    ]);
    return yes(result.rows[0]?.["provisioned"]) ? SHIPPED_TENANT_SCHEMA_OWNER : null;
  } catch {
    return null;
  }
}

/**
 * Whether the serving session may create a schema itself — the one way a per-tenant schema is made
 * with no owner role. `null` when the question could not be asked.
 */
export async function servingRoleCreatesSchemas(conn: PgConnection): Promise<boolean | null> {
  try {
    const result = await conn.query<Record<string, unknown>>(
      "SELECT has_database_privilege(current_user, current_database(), 'CREATE') AS creates",
    );
    return yes(result.rows[0]?.["creates"]);
  } catch {
    return null;
  }
}

/**
 * Whether the serving connection can create a tenant schema as the declared owner: the role exists,
 * the session may `SET ROLE` to it, and the role holds `CREATE` on the database. Asked of Postgres
 * rather than inferred from the variable, because each half is set by a different step and a missing
 * half is otherwise met as a `42501` on a tenant's first activation, reported as a refused application.
 *
 * `pg_has_role(..., 'SET')` exists from PG 16; before it every membership carries SET, so `MEMBER` is
 * the same question there.
 */
const OWNER_STANDING_QUESTION = `SELECT
    EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) AS present,
    CASE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) THEN false
         WHEN current_setting('server_version_num')::int >= 160000 THEN pg_has_role(current_user, $1, 'SET')
         ELSE pg_has_role(current_user, $1, 'MEMBER') END AS settable,
    CASE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) THEN false
         ELSE has_database_privilege($1, current_database(), 'CREATE') END AS creates,
    CASE WHEN NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) THEN false
         ELSE pg_has_role(current_user, $1, 'USAGE') END AS inherits`;

export type TenantSchemaOwnerStanding =
  | { readonly kind: "ready"; readonly role: string }
  | {
      readonly kind: "unready";
      readonly role: string;
      readonly absent: boolean;
      readonly settable: boolean;
      readonly creates: boolean;
    }
  /** The serving role inherits the owner, so it would bypass the policies on the tenant's tables. */
  | { readonly kind: "inherited"; readonly role: string }
  | { readonly kind: "unreachable"; readonly role: string; readonly detail: string };

function yes(value: unknown): boolean {
  return value === true || value === "t" || value === "true";
}

export async function probeTenantSchemaOwner(
  conn: PgConnection,
  role: string,
): Promise<TenantSchemaOwnerStanding> {
  try {
    const result = await conn.query<Record<string, unknown>>(OWNER_STANDING_QUESTION, [role]);
    const row = result.rows[0] ?? {};
    const present = yes(row["present"]);
    const settable = yes(row["settable"]);
    const creates = yes(row["creates"]);
    if (present && settable && creates) {
      return yes(row["inherits"]) ? { kind: "inherited", role } : { kind: "ready", role };
    }
    return { kind: "unready", role, absent: !present, settable, creates };
  } catch (err) {
    return { kind: "unreachable", role, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** The `[tenant-schema]` boot line, said either way. */
export function formatTenantSchemaOwner(
  owner: string | null,
  standing: TenantSchemaOwnerStanding | null,
  context: {
    readonly source?: TenantSchemaOwnerSource;
    /** Whether the serving session holds CREATE on the database, asked only when `owner` is null. */
    readonly servingCreates?: boolean | null;
  } = {},
): { readonly level: "info" | "warn"; readonly line: string } {
  if ((owner === null || standing === null) && context.servingCreates === false) {
    // The configuration ADR-0547 measured: the confined serving role and no owner, so a company's
    // schema cannot be created by anyone. Said as a warning naming the variable, because the request
    // that meets it is refused `tenant_schema_owner_unset` and an operator should not first learn of
    // it from a refused pack assignment.
    return {
      level: "warn",
      line:
        `${TENANT_SCHEMA_OWNER_VAR} is unset, no ${SHIPPED_TENANT_SCHEMA_OWNER} role was provisioned, and this session ` +
        "holds no CREATE on the database, so no company's own schema can be created: assigning an industry pack " +
        "is refused tenant_schema_owner_unset and a tenant's activated design answers 503 " +
        "tenant_schema_privilege_refused — " +
        `set ${TENANT_SCHEMA_OWNER_VAR}=${SHIPPED_TENANT_SCHEMA_OWNER} (or OPERATE_STORE=pg-columns, which defaults it) ` +
        'and re-run docker compose up (deploy/README.md, "The database roles")',
    };
  }
  if ((owner === null || standing === null) && context.servingCreates === true) {
    // A session holding CREATE on the database — in practice one connected as the owner — creates
    // each tenant's schema itself and so owns the tables it serves. Said as what it is: this line
    // used to describe a *confined* role's refusal here, to the one session it could not apply to.
    return {
      level: "info",
      line:
        `per-tenant schemas are created and owned by the serving role (${TENANT_SCHEMA_OWNER_VAR} unset), which ` +
        "holds CREATE on the database; as their owner it is not confined by row-level security on a tenant's " +
        `own tables — set ${TENANT_SCHEMA_OWNER_VAR}=${SHIPPED_TENANT_SCHEMA_OWNER} for a narrow owner ` +
        '(deploy/README.md, "The database roles")',
    };
  }
  if (owner === null || standing === null) {
    // Neither an owner nor an answer: what happens depends on a privilege nobody could read. Both
    // outcomes are named, and neither is the JSONB fallback — measured (ADR-0561), a refused
    // `CREATE SCHEMA` throws out of the tenant's gateway build and answers a named 503, it is not one
    // of the registry's refused-application arms that degrade to the fallback.
    return {
      level: "warn",
      line:
        `per-tenant schemas would be created by the serving role (${TENANT_SCHEMA_OWNER_VAR} unset), and whether ` +
        "it holds CREATE on the database could not be checked at boot; if it does not, a tenant's activated " +
        "design answers 503 tenant_schema_privilege_refused and assigning an industry pack is refused " +
        `tenant_schema_owner_unset — set ${TENANT_SCHEMA_OWNER_VAR}=${SHIPPED_TENANT_SCHEMA_OWNER} ` +
        '(deploy/README.md, "The database roles")',
    };
  }
  switch (standing.kind) {
    case "ready":
      return {
        level: "info",
        line:
          `per-tenant schemas are created as and owned by ${owner}` +
          (context.source === "provisioned"
            ? ` (${TENANT_SCHEMA_OWNER_VAR} unset; adopted because the app-role step provisioned it for --store pg-columns)`
            : "") +
          ", which this session may SET ROLE to and " +
          "inherits nothing from, so row-level security confines its ordinary statements on every " +
          "tenant's tables (a statement issued after SET ROLE runs as their owner, which is the one " +
          "transaction that applies a tenant's DDL)",
      };
    case "inherited":
      return {
        level: "warn",
        line:
          `per-tenant schemas are owned by ${owner}, and this session inherits that role's privileges, so ` +
          "it bypasses every policy on the tenant tables it serves; the app-role step grants the " +
          "membership WITH INHERIT FALSE — re-run it, or REVOKE the membership and re-grant it that way",
      };
    case "unready": {
      const missing = standing.absent
        ? [`the role ${owner} does not exist`]
        : [
            ...(standing.settable ? [] : ["this session may not SET ROLE to it"]),
            ...(standing.creates ? [] : ["it holds no CREATE on the database"]),
          ];
      return {
        level: "warn",
        line:
          `${TENANT_SCHEMA_OWNER_VAR}=${owner}, but ${missing.join(" and ")}, so a tenant's own schema ` +
          "cannot be created: its activated design answers 503 tenant_schema_privilege_refused (measured, " +
          "not the JSONB fallback this line used to name) and assigning an industry pack is refused; the " +
          "app-role step provisions all of it — re-run docker compose up",
      };
    }
    case "unreachable":
      return {
        level: "warn",
        line: `${TENANT_SCHEMA_OWNER_VAR}=${owner}; whether this session can create tenant schemas as it could not be checked at boot (${standing.detail})`,
      };
  }
}
