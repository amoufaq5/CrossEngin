import { isoInstant, type PgConnection } from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

/**
 * A tenant's OpenID Connect identity provider and the subject links its sign-ins have made
 * (ADR-0490), over `meta.tenant_oidc_providers` and `meta.tenant_oidc_subjects`.
 *
 * Every statement runs under the **row's own** tenant context (ADR-0389: the scope is a fact about
 * the row). Both tables carry only an `ALL`-scope isolation policy, so as the confined serving role
 * an unscoped read would match no row and say nothing — the silent zero this repository keeps
 * meeting — and an unscoped write would raise `42501`. The callers are the unauthenticated sign-in
 * routes, which learn the tenant from its slug or from the sealed state, and the platform route,
 * which names it in the path; each holds the tenant before it reaches here.
 *
 * The client secret is stored and returned **sealed**. This module neither seals nor opens it, so
 * nothing that reads a row through it can recover the secret without the deployment secret.
 */

export interface OidcProviderRecord {
  readonly tenantId: string;
  readonly issuer: string;
  readonly clientId: string;
  /** `null` is a public client: it authenticates to the token endpoint by PKCE alone. */
  readonly clientSecretSealed: string | null;
  readonly allowedEmailDomains: readonly string[];
  readonly scopes: readonly string[];
  readonly enabled: boolean;
  readonly updatedAt: string | null;
  readonly updatedBy: string | null;
}

export interface OidcProviderWrite {
  readonly tenantId: string;
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecretSealed: string | null;
  readonly allowedEmailDomains: readonly string[];
  readonly scopes: readonly string[];
  readonly enabled: boolean;
  readonly updatedBy: string;
}

interface OidcProviderRow {
  readonly tenant_id: unknown;
  readonly issuer: unknown;
  readonly client_id: unknown;
  readonly client_secret_sealed: unknown;
  readonly allowed_email_domains: unknown;
  readonly scopes: unknown;
  readonly enabled: unknown;
  readonly updated_at: unknown;
  readonly updated_by: unknown;
}

const PROVIDER_COLUMNS =
  "tenant_id, issuer, client_id, client_secret_sealed, allowed_email_domains, scopes, enabled, updated_at, updated_by";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

function textArray(value: unknown, column: string): readonly string[] {
  if (!Array.isArray(value) || !value.every((v): v is string => typeof v === "string")) {
    throw new Error(`meta.tenant_oidc_providers.${column} is not a text array`);
  }
  return value;
}

/**
 * Throws rather than coercing: a row this build cannot read is not a provider it may sign anybody in
 * through, and the caller turns the throw into an unavailable answer rather than a refusal that would
 * read as "this tenant has no single sign-on".
 */
function rowToProvider(row: OidcProviderRow): OidcProviderRecord {
  const sealed = row.client_secret_sealed;
  if (
    typeof row.tenant_id !== "string" ||
    typeof row.issuer !== "string" ||
    typeof row.client_id !== "string" ||
    typeof row.enabled !== "boolean" ||
    (sealed !== null && typeof sealed !== "string")
  ) {
    throw new Error("meta.tenant_oidc_providers row does not have the declared shape");
  }
  return {
    tenantId: row.tenant_id,
    issuer: row.issuer,
    clientId: row.client_id,
    clientSecretSealed: sealed,
    allowedEmailDomains: textArray(row.allowed_email_domains, "allowed_email_domains"),
    scopes: textArray(row.scopes, "scopes"),
    enabled: row.enabled,
    updatedAt: isoInstant(row.updated_at),
    updatedBy: typeof row.updated_by === "string" ? row.updated_by : null,
  };
}

export interface PostgresOidcProviderStoreOptions {
  readonly schema?: string;
}

export type SubjectLinkOutcome =
  | { readonly kind: "linked"; readonly userId: string }
  /** The user is already linked to another subject at this issuer — see `linkSubject`. */
  | { readonly kind: "user_linked_elsewhere" };

export class PostgresOidcProviderStore {
  private readonly providers: string;
  private readonly subjects: string;

  constructor(
    private readonly conn: PgConnection,
    options: PostgresOidcProviderStoreOptions = {},
  ) {
    // `PostgresCredentialStore`'s shape and for its reason: the workspace SQL rules resolve a table
    // name through `options.schema ?? "meta"`, and not through a parameter default.
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema)) throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.providers = `${schema}.tenant_oidc_providers`;
    this.subjects = `${schema}.tenant_oidc_subjects`;
  }

  async get(tenantId: string): Promise<OidcProviderRecord | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<OidcProviderRow>(
        `SELECT ${PROVIDER_COLUMNS} FROM ${this.providers} WHERE tenant_id = $1::uuid`,
        [tenantId],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToProvider(row);
    });
  }

  /** Creates or replaces the tenant's one provider. */
  async put(write: OidcProviderWrite): Promise<OidcProviderRecord> {
    return withTenantContext(this.conn, write.tenantId, async (tx) => {
      const result = await tx.query<OidcProviderRow>(
        `INSERT INTO ${this.providers}` +
          " (tenant_id, issuer, client_id, client_secret_sealed, allowed_email_domains, scopes, enabled, updated_by)" +
          " VALUES ($1::uuid, $2, $3, $4, $5::text[], $6::text[], $7, $8)" +
          " ON CONFLICT (tenant_id) DO UPDATE SET issuer = EXCLUDED.issuer," +
          " client_id = EXCLUDED.client_id, client_secret_sealed = EXCLUDED.client_secret_sealed," +
          " allowed_email_domains = EXCLUDED.allowed_email_domains, scopes = EXCLUDED.scopes," +
          " enabled = EXCLUDED.enabled, updated_by = EXCLUDED.updated_by, updated_at = now()" +
          ` RETURNING ${PROVIDER_COLUMNS}`,
        [
          write.tenantId,
          write.issuer,
          write.clientId,
          write.clientSecretSealed,
          write.allowedEmailDomains,
          write.scopes,
          write.enabled,
          write.updatedBy,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error("the provider write returned no row");
      return rowToProvider(row);
    });
  }

  /** Whether a provider row existed and was removed. */
  async remove(tenantId: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query(
        `DELETE FROM ${this.providers} WHERE tenant_id = $1::uuid`,
        [tenantId],
      );
      return (result.rowCount ?? 0) > 0;
    });
  }

  /** The user a subject is linked to at this issuer, or `null` for a subject never seen. */
  async linkedUser(tenantId: string, issuer: string, subject: string): Promise<string | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<{ readonly user_id: unknown }>(
        `SELECT user_id FROM ${this.subjects}` +
          " WHERE tenant_id = $1::uuid AND issuer = $2 AND subject = $3",
        [tenantId, issuer, subject],
      );
      const userId = result.rows[0]?.user_id;
      return typeof userId === "string" ? userId : null;
    });
  }

  /**
   * Enrols a subject against the user its verified address named, or reports that the user is
   * already enrolled under a different subject.
   *
   * The second answer is the account-takeover refusal and it is decided by the unique constraint on
   * `(tenant_id, issuer, user_id)` rather than by a read before the write: a read-then-insert lets
   * two concurrent first sign-ins by two subjects both see "not linked" and both succeed, while
   * `ON CONFLICT DO NOTHING` followed by a re-read cannot be raced into linking one user twice. A
   * conflict on the subject key is the same subject signing in concurrently with itself, and reads
   * back as linked to the user it raced to.
   */
  async linkSubject(
    tenantId: string,
    issuer: string,
    subject: string,
    userId: string,
  ): Promise<SubjectLinkOutcome> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO ${this.subjects} (tenant_id, issuer, subject, user_id)` +
          " VALUES ($1::uuid, $2, $3, $4::uuid) ON CONFLICT DO NOTHING",
        [tenantId, issuer, subject, userId],
      );
      const result = await tx.query<{ readonly user_id: unknown }>(
        `SELECT user_id FROM ${this.subjects}` +
          " WHERE tenant_id = $1::uuid AND issuer = $2 AND subject = $3",
        [tenantId, issuer, subject],
      );
      const linked = result.rows[0]?.user_id;
      return linked === userId ? { kind: "linked", userId } : { kind: "user_linked_elsewhere" };
    });
  }
}
