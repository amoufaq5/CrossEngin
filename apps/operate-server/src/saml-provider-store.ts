import { isoInstant, type PgConnection } from "@crossengin/kernel-pg";
import { withTenantContext } from "@crossengin/operate-runtime-pg";

/**
 * A tenant's SAML identity provider, the `NameID` links its sign-ins made, and the `AuthnRequest`s
 * this deployment issued (ADR-0576), over `meta.tenant_saml_providers`, `meta.tenant_saml_subjects`
 * and `meta.tenant_saml_requests`.
 *
 * Every statement runs under the row's own tenant context (ADR-0389): all three tables carry only an
 * `ALL`-scope isolation policy, so an unscoped read as the confined serving role would match no row
 * and an unscoped write would raise `42501`. The callers each hold the tenant before they reach here —
 * the sign-in routes from the slug or the ACS path, the admin routes from the caller's session.
 */

export interface SamlProviderRecord {
  readonly tenantId: string;
  readonly idpEntityId: string;
  readonly ssoUrl: string;
  /** Base64 DER, as SAML metadata carries a certificate. */
  readonly certificates: readonly string[];
  readonly allowedEmailDomains: readonly string[];
  readonly enabled: boolean;
  readonly updatedAt: string | null;
  readonly updatedBy: string | null;
}

export interface SamlProviderWrite {
  readonly tenantId: string;
  readonly idpEntityId: string;
  readonly ssoUrl: string;
  readonly certificates: readonly string[];
  readonly allowedEmailDomains: readonly string[];
  readonly enabled: boolean;
  readonly updatedBy: string;
}

interface SamlProviderRow {
  readonly tenant_id: unknown;
  readonly idp_entity_id: unknown;
  readonly sso_url: unknown;
  readonly certificates: unknown;
  readonly allowed_email_domains: unknown;
  readonly enabled: unknown;
  readonly updated_at: unknown;
  readonly updated_by: unknown;
}

interface SamlRequestRow {
  readonly binding_hash: unknown;
  readonly provider_fingerprint: unknown;
  readonly expires_at: unknown;
  readonly consumed_at: unknown;
}

const PROVIDER_COLUMNS =
  "tenant_id, idp_entity_id, sso_url, certificates, allowed_email_domains, enabled, updated_at, updated_by";

const SCHEMA_RE = /^[a-z_][a-z0-9_]*$/;

/** How long after expiry an issued request is kept, so an operator can still see a late answer's row. */
const REQUEST_SWEEP_GRACE = "1 day";

function textArray(value: unknown, column: string): readonly string[] {
  if (!Array.isArray(value) || !value.every((v): v is string => typeof v === "string")) {
    throw new Error(`meta.tenant_saml_providers.${column} is not a text array`);
  }
  return value;
}

/** Throws rather than coercing: a row this build cannot read is not a provider to sign anyone in through. */
function rowToProvider(row: SamlProviderRow): SamlProviderRecord {
  if (
    typeof row.tenant_id !== "string" ||
    typeof row.idp_entity_id !== "string" ||
    typeof row.sso_url !== "string" ||
    typeof row.enabled !== "boolean"
  ) {
    throw new Error("meta.tenant_saml_providers row does not have the declared shape");
  }
  return {
    tenantId: row.tenant_id,
    idpEntityId: row.idp_entity_id,
    ssoUrl: row.sso_url,
    certificates: textArray(row.certificates, "certificates"),
    allowedEmailDomains: textArray(row.allowed_email_domains, "allowed_email_domains"),
    enabled: row.enabled,
    updatedAt: isoInstant(row.updated_at),
    updatedBy: typeof row.updated_by === "string" ? row.updated_by : null,
  };
}

export interface PostgresSamlProviderStoreOptions {
  readonly schema?: string;
}

export type SamlSubjectLinkOutcome =
  | { readonly kind: "linked"; readonly userId: string }
  /** The user is already linked to another `NameID` at this identity provider. */
  | { readonly kind: "user_linked_elsewhere" };

export interface IssuedSamlRequest {
  readonly bindingHash: string;
  readonly providerFingerprint: string;
  readonly expiresAt: string;
  readonly consumedAt: string | null;
}

export class PostgresSamlProviderStore {
  private readonly providers: string;
  private readonly subjects: string;
  private readonly requests: string;

  constructor(
    private readonly conn: PgConnection,
    options: PostgresSamlProviderStoreOptions = {},
  ) {
    // Through `options.schema ?? "meta"` and not a parameter default, so the workspace SQL rules
    // resolve the table names (ADR-0358's note on `PostgresCredentialStore`).
    const schema = options.schema ?? "meta";
    if (!SCHEMA_RE.test(schema)) throw new Error(`invalid schema identifier: ${JSON.stringify(schema)}`);
    this.providers = `${schema}.tenant_saml_providers`;
    this.subjects = `${schema}.tenant_saml_subjects`;
    this.requests = `${schema}.tenant_saml_requests`;
  }

  async get(tenantId: string): Promise<SamlProviderRecord | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<SamlProviderRow>(
        `SELECT ${PROVIDER_COLUMNS} FROM ${this.providers} WHERE tenant_id = $1::uuid`,
        [tenantId],
      );
      const row = result.rows[0];
      return row === undefined ? null : rowToProvider(row);
    });
  }

  /** Creates or replaces the tenant's one provider. */
  async put(write: SamlProviderWrite): Promise<SamlProviderRecord> {
    return withTenantContext(this.conn, write.tenantId, async (tx) => {
      const result = await tx.query<SamlProviderRow>(
        `INSERT INTO ${this.providers}` +
          " (tenant_id, idp_entity_id, sso_url, certificates, allowed_email_domains, enabled, updated_by)" +
          " VALUES ($1::uuid, $2, $3, $4::text[], $5::text[], $6, $7)" +
          " ON CONFLICT (tenant_id) DO UPDATE SET idp_entity_id = EXCLUDED.idp_entity_id," +
          " sso_url = EXCLUDED.sso_url, certificates = EXCLUDED.certificates," +
          " allowed_email_domains = EXCLUDED.allowed_email_domains, enabled = EXCLUDED.enabled," +
          " updated_by = EXCLUDED.updated_by, updated_at = now()" +
          ` RETURNING ${PROVIDER_COLUMNS}`,
        [
          write.tenantId,
          write.idpEntityId,
          write.ssoUrl,
          write.certificates,
          write.allowedEmailDomains,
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
      const result = await tx.query(`DELETE FROM ${this.providers} WHERE tenant_id = $1::uuid`, [tenantId]);
      return (result.rowCount ?? 0) > 0;
    });
  }

  /** The user a `NameID` is linked to at this identity provider, or `null` for one never seen. */
  async linkedUser(tenantId: string, idpEntityId: string, nameId: string): Promise<string | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<{ readonly user_id: unknown }>(
        `SELECT user_id FROM ${this.subjects}` +
          " WHERE tenant_id = $1::uuid AND idp_entity_id = $2 AND name_id = $3",
        [tenantId, idpEntityId, nameId],
      );
      const userId = result.rows[0]?.user_id;
      return typeof userId === "string" ? userId : null;
    });
  }

  /**
   * Enrols a `NameID` against the user its address named, or reports that the user is already linked
   * to another `NameID` — decided by the unique constraint on `(tenant_id, idp_entity_id, user_id)`
   * rather than a read before the write, so two concurrent first sign-ins cannot both link one user
   * (`PostgresOidcProviderStore.linkSubject`'s reasoning).
   */
  async linkSubject(
    tenantId: string,
    idpEntityId: string,
    nameId: string,
    userId: string,
  ): Promise<SamlSubjectLinkOutcome> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      await tx.query(
        `INSERT INTO ${this.subjects} (tenant_id, idp_entity_id, name_id, user_id)` +
          " VALUES ($1::uuid, $2, $3, $4::uuid) ON CONFLICT DO NOTHING",
        [tenantId, idpEntityId, nameId, userId],
      );
      const result = await tx.query<{ readonly user_id: unknown }>(
        `SELECT user_id FROM ${this.subjects}` +
          " WHERE tenant_id = $1::uuid AND idp_entity_id = $2 AND name_id = $3",
        [tenantId, idpEntityId, nameId],
      );
      const linked = result.rows[0]?.user_id;
      return linked === userId ? { kind: "linked", userId } : { kind: "user_linked_elsewhere" };
    });
  }

  /**
   * Records an issued `AuthnRequest`, sweeping this tenant's requests that expired more than a day
   * ago in the same transaction — so the table is bounded by the sign-ins started in the last day,
   * with no scheduler.
   */
  async recordRequest(input: {
    readonly tenantId: string;
    readonly requestId: string;
    readonly bindingHash: string;
    readonly providerFingerprint: string;
    readonly expiresAt: Date;
  }): Promise<void> {
    await withTenantContext(this.conn, input.tenantId, async (tx) => {
      await tx.query(
        `DELETE FROM ${this.requests} WHERE tenant_id = $1::uuid AND expires_at < now() - interval '${REQUEST_SWEEP_GRACE}'`,
        [input.tenantId],
      );
      await tx.query(
        `INSERT INTO ${this.requests} (tenant_id, request_id, binding_hash, provider_fingerprint, expires_at)` +
          " VALUES ($1::uuid, $2, $3, $4, $5::timestamptz)",
        [input.tenantId, input.requestId, input.bindingHash, input.providerFingerprint, input.expiresAt.toISOString()],
      );
    });
  }

  /** The issued request this `requestId` names in this tenant, or `null` for one this deployment never issued. */
  async issuedRequest(tenantId: string, requestId: string): Promise<IssuedSamlRequest | null> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query<SamlRequestRow>(
        `SELECT binding_hash, provider_fingerprint, expires_at, consumed_at FROM ${this.requests}` +
          " WHERE tenant_id = $1::uuid AND request_id = $2",
        [tenantId, requestId],
      );
      const row = result.rows[0];
      if (row === undefined) return null;
      const expiresAt = isoInstant(row.expires_at);
      if (typeof row.binding_hash !== "string" || typeof row.provider_fingerprint !== "string" || expiresAt === null) {
        throw new Error("meta.tenant_saml_requests row does not have the declared shape");
      }
      return {
        bindingHash: row.binding_hash,
        providerFingerprint: row.provider_fingerprint,
        expiresAt,
        consumedAt: isoInstant(row.consumed_at),
      };
    });
  }

  /**
   * Marks a request answered, once. `true` only for the call that moved `consumed_at` from NULL: the
   * predicate is in the statement, so two posts of one response race to one winner, and a replay
   * after the first answers `false` whatever its signature says.
   */
  async consumeRequest(tenantId: string, requestId: string): Promise<boolean> {
    return withTenantContext(this.conn, tenantId, async (tx) => {
      const result = await tx.query(
        `UPDATE ${this.requests} SET consumed_at = now()` +
          " WHERE tenant_id = $1::uuid AND request_id = $2 AND consumed_at IS NULL AND expires_at > now()",
        [tenantId, requestId],
      );
      return (result.rowCount ?? 0) === 1;
    });
  }
}
