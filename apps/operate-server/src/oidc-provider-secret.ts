import { aeadOpen, aeadSeal, deriveOidcClientSecretKey } from "@crossengin/crypto";

/**
 * A confidential OIDC client's secret, sealed at rest (ADR-0490).
 *
 * AES-256-GCM under a key derived per tenant from `OIDC_SSO_SECRET`, with the tenant id in the
 * associated data, so a sealed value copied to another tenant's row does not open there and a value
 * read out of the database is useless without the deployment secret. Stored as base64url, which is
 * the shape the column's CHECK admits.
 *
 * `meta.sso_providers` keeps `client_secret_sha256` instead, and that is the reason this table is
 * not that one: a digest is what you keep of a secret you only ever *compare*, and a client secret
 * is one this deployment must *present* to the token endpoint.
 */

const AAD_TAG = "crossengin.oidc-client-secret.v1";

const aadFor = (tenantId: string): Uint8Array =>
  new TextEncoder().encode(JSON.stringify([AAD_TAG, tenantId]));

export function sealClientSecret(
  secret: Uint8Array,
  tenantId: string,
  clientSecret: string,
): string {
  const sealed = aeadSeal(
    deriveOidcClientSecretKey(secret, tenantId),
    new TextEncoder().encode(clientSecret),
    aadFor(tenantId),
  );
  return Buffer.from(sealed).toString("base64url");
}

/**
 * A stored secret that does not open under the current `OIDC_SSO_SECRET`. Always a deployment fault —
 * the variable changed, or the row was edited — and never a statement about the person signing in, so
 * it surfaces as unavailable, and its message names the remedy and never the value.
 */
export class OidcClientSecretUnopenable extends Error {
  constructor(readonly tenantId: string) {
    super(
      `tenant ${tenantId}'s OIDC client secret does not open under the current OIDC_SSO_SECRET; ` +
        "if the variable was changed, re-enter the client secret with PUT /v1/platform/tenants/{id}/oidc-provider",
    );
    this.name = "OidcClientSecretUnopenable";
  }
}

export function openSealedClientSecret(
  secret: Uint8Array,
  tenantId: string,
  sealed: string,
): string {
  const opened = aeadOpen(
    deriveOidcClientSecretKey(secret, tenantId),
    Buffer.from(sealed, "base64url"),
    aadFor(tenantId),
  );
  if (opened === null) throw new OidcClientSecretUnopenable(tenantId);
  return new TextDecoder().decode(opened);
}
