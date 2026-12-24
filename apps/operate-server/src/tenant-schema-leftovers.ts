import { quoteIdent } from "@crossengin/kernel/ddl";
import type { PgConnection } from "@crossengin/kernel-pg";
import { DEFAULT_TENANT_SCHEMA_PREFIX, withTenantContext } from "@crossengin/operate-runtime-pg";

/**
 * Leftover per-tenant schemas an upgraded deployment holds (ADR-0561, closing ADR-0557's first open
 * question).
 *
 * Before ADR-0557, a refused industry-pack assignment had already committed the company's `t_<hex>`
 * schema in a transaction of its own, so each refusal left a schema of empty tables behind. Nothing
 * removes one, and nothing said one was there: the README carried a query for an operator to run.
 * They are harmless to serving and not harmless to a later design, which reads as *stranded* when it
 * redefines an entity the leftover tables already carry.
 *
 * A schema is a **leftover** when all three hold, each asked rather than inferred:
 *
 * 1. its tenant has no **active or lapsed** industry-pack assignment — a `removed` one is detached,
 *    and detaching leaves the company's emptied schema in place by design, so it is a leftover in the
 *    same harmless sense and is named with the rest;
 * 2. its tenant has no **active** design;
 * 3. every table in it holds **no row of its tenant's**, read under that tenant's own context.
 *
 * Read-only throughout, and it never drops anything: the remedy is the owner's, named in the line.
 * The two catalog reads run under `app.platform_manifest_activation`, ADR-0409's read grant, which is
 * the one both tables already admit cross-tenant reads by — so a confined serving role reads them
 * whole rather than through a policy that would answer 0 rows with no error, which would make every
 * assigned company read as unassigned (ADR-0333's silent zero, in the one read this rests on).
 *
 * Condition 3 is read under the tenant's context rather than as an unscoped `count(*)` for the same
 * reason: a confined role with no tenant context sees no row anywhere, so every table would read
 * empty. Under the tenant's context it sees every row of that tenant's, which is every row a
 * tenant's own schema holds — the relocation that fills one moves only that tenant's rows, and no
 * writer in the workspace puts another tenant's row there. An owner or `BYPASSRLS` session reads the
 * same answer exactly.
 */

/** At most this many candidate schemas are read table by table; the rest are counted, not claimed. */
export const LEFTOVER_SURVEY_CEILING = 50;

export type LeftoverTenantSchemaSurvey =
  | {
      readonly kind: "surveyed";
      /** Every per-tenant schema the catalog lists, assigned or not. */
      readonly schemas: number;
      /** The leftovers, sorted. */
      readonly leftovers: readonly string[];
      /** Candidate schemas whose tables this session could not read; claimed as neither. */
      readonly unreadable: readonly string[];
      /** Candidates past {@link LEFTOVER_SURVEY_CEILING}, not examined. */
      readonly notExamined: number;
    }
  | { readonly kind: "unreadable"; readonly detail: string };

const SET_MANIFEST_ACTIVATION_SQL =
  "SELECT set_config('app.platform_manifest_activation', 'on', true)";

const SCHEMAS_SQL =
  "SELECT n.nspname AS schema_name FROM pg_catalog.pg_namespace n WHERE n.nspname ~ $1 ORDER BY 1";

const SERVED_TENANTS_SQL = `SELECT tenant_id::text AS tenant_id FROM meta.tenant_industry_packs WHERE status IN ('active', 'lapsed')
  UNION SELECT tenant_id::text FROM meta.operate_tenant_manifests WHERE status = 'active'`;

const TABLES_SQL = `SELECT c.relname AS table_name FROM pg_catalog.pg_class c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') ORDER BY 1`;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The tenant id a `<prefix><32 hex>` schema name was derived from, or `null`. */
export function tenantIdOfSchema(
  schema: string,
  prefix: string = DEFAULT_TENANT_SCHEMA_PREFIX,
): string | null {
  if (!schema.startsWith(prefix)) return null;
  const hex = schema.slice(prefix.length);
  if (!/^[0-9a-f]{32}$/.test(hex)) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * Surveys this database's per-tenant schemas. Never throws: a refused catalog read is the
 * `unreadable` answer, so it cannot fail the boot that asks it.
 */
export async function surveyLeftoverTenantSchemas(
  conn: PgConnection,
  opts: { readonly prefix?: string; readonly ceiling?: number } = {},
): Promise<LeftoverTenantSchemaSurvey> {
  const prefix = opts.prefix ?? DEFAULT_TENANT_SCHEMA_PREFIX;
  const ceiling = opts.ceiling ?? LEFTOVER_SURVEY_CEILING;
  let schemas: string[];
  let served: Set<string>;
  try {
    const listed = await conn.query<{ schema_name: unknown }>(SCHEMAS_SQL, [
      `^${escapeRegex(prefix)}[0-9a-f]{32}$`,
    ]);
    schemas = listed.rows.map((r) => String(r.schema_name));
    if (schemas.length === 0)
      return { kind: "surveyed", schemas: 0, leftovers: [], unreadable: [], notExamined: 0 };
    served = await conn.transaction(async (tx) => {
      await tx.query(SET_MANIFEST_ACTIVATION_SQL);
      const rows = await tx.query<{ tenant_id: unknown }>(SERVED_TENANTS_SQL);
      return new Set(rows.rows.map((r) => String(r.tenant_id).toLowerCase()));
    });
  } catch (err) {
    return { kind: "unreadable", detail: err instanceof Error ? err.message : String(err) };
  }
  const candidates = schemas.filter((schema) => {
    const tenantId = tenantIdOfSchema(schema, prefix);
    return tenantId !== null && !served.has(tenantId);
  });
  const examined = candidates.slice(0, ceiling);
  const leftovers: string[] = [];
  const unreadable: string[] = [];
  for (const schema of examined) {
    const tenantId = tenantIdOfSchema(schema, prefix)!;
    try {
      const empty = await withTenantContext(conn, tenantId, async (tx) => {
        const tables = await tx.query<{ table_name: unknown }>(TABLES_SQL, [schema]);
        for (const row of tables.rows) {
          const held = await tx.query<{ held: unknown }>(
            `SELECT EXISTS (SELECT 1 FROM ${quoteIdent(schema)}.${quoteIdent(String(row.table_name))}) AS held`,
          );
          const value = held.rows[0]?.held;
          if (value === true || value === "t") return false;
        }
        return true;
      });
      if (empty) leftovers.push(schema);
    } catch {
      // A table this session may not read (no USAGE on a schema created before the owner role took
      // it over, say): neither a leftover nor not one, and said as such.
      unreadable.push(schema);
    }
  }
  return {
    kind: "surveyed",
    schemas: schemas.length,
    leftovers,
    unreadable,
    notExamined: candidates.length - examined.length,
  };
}

function sample(names: readonly string[]): string {
  const more = names.length > 3 ? `, and ${(names.length - 3).toString()} more` : "";
  return `${names.slice(0, 3).join(", ")}${more}`;
}

/**
 * The `[tenant-schema]` leftover line, said either way: one line per boot, independent of the tenant
 * count, so a clean answer costs nothing to read and is the record that the question was asked.
 */
export function formatLeftoverTenantSchemas(survey: LeftoverTenantSchemaSurvey): {
  readonly level: "info" | "warn";
  readonly line: string;
} {
  if (survey.kind === "unreadable") {
    return {
      level: "warn",
      line: `leftover per-tenant schemas could not be surveyed (${survey.detail}); nothing was dropped or changed`,
    };
  }
  const tail: string[] = [];
  if (survey.unreadable.length > 0) {
    tail.push(
      `${survey.unreadable.length.toString()} could not be read by this session (${sample(survey.unreadable)})`,
    );
  }
  if (survey.notExamined > 0) {
    tail.push(`${survey.notExamined.toString()} more unassigned schema(s) were not examined`);
  }
  const extra = tail.length > 0 ? `; ${tail.join("; ")}` : "";
  if (survey.leftovers.length === 0) {
    return {
      level: tail.length > 0 ? "warn" : "info",
      line: `${survey.schemas.toString()} per-tenant schema(s), none a leftover${extra}`,
    };
  }
  return {
    level: "warn",
    line:
      `${survey.leftovers.length.toString()} of ${survey.schemas.toString()} per-tenant schema(s) are leftovers — ` +
      `no active or lapsed industry pack, no activated design, and no row in any table (${sample(survey.leftovers)})` +
      `${extra}. Harmless to serving, but a later design for that company reads as stranded if it redefines an ` +
      'entity a leftover table carries; nothing was dropped — as the database owner, DROP SCHEMA "t_<hex>" CASCADE ' +
      'after checking its tables are empty (deploy/README.md, "The database roles")',
  };
}
