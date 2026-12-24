import { createHash } from "node:crypto";

import { ColumnSecretRefused, parseSamlSsoSecret } from "@crossengin/crypto";

import { isAcceptableOidcUrl } from "./oidc-client.js";

/**
 * Where this deployment's SAML service provider lives, and the two URLs per tenant an identity
 * provider is configured with (ADR-0576).
 *
 * One flag, `--saml-sp-base-url`: the web app's origin (and path prefix, if it is served under one).
 * Every tenant's entity ID and assertion consumer service are derived from it and the tenant's id,
 * and never from a request — an ACS URL a caller could name would be an address for assertions to be
 * sent to and accepted at.
 *
 * - entity ID: `<base>/api/auth/saml/metadata/<tenantId>`, which is also where its metadata is served,
 *   so an identity provider can import the SP by URL;
 * - ACS: `<base>/api/auth/saml/acs/<tenantId>`. One per tenant rather than one per deployment, so a
 *   response's `Destination` and `Recipient` name the tenant it is for and a response for one tenant
 *   cannot be posted at another's.
 * - SingleLogoutService (ADR-0581): `<base>/api/auth/saml/slo/<tenantId>`, per tenant for the ACS's
 *   reason — a logout message's `Destination` names the tenant it is for.
 */

export interface SamlServiceProvider {
  readonly baseUrl: string;
  entityIdFor(tenantId: string): string;
  acsUrlFor(tenantId: string): string;
  sloUrlFor(tenantId: string): string;
}

export type SamlServiceProviderResolution =
  | { readonly ok: true; readonly sp: SamlServiceProvider }
  | { readonly ok: false; readonly detail: string };

export function resolveSamlServiceProvider(baseUrl: string): SamlServiceProviderResolution {
  if (!isAcceptableOidcUrl(baseUrl) || /[?#]/.test(baseUrl)) {
    return {
      ok: false,
      detail:
        "--saml-sp-base-url must be an https URL (http only to a loopback host) with no query or fragment",
    };
  }
  const base = baseUrl.replace(/\/+$/, "");
  return {
    ok: true,
    sp: {
      baseUrl: base,
      entityIdFor: (tenantId) => `${base}/api/auth/saml/metadata/${tenantId}`,
      acsUrlFor: (tenantId) => `${base}/api/auth/saml/acs/${tenantId}`,
      sloUrlFor: (tenantId) => `${base}/api/auth/saml/slo/${tenantId}`,
    },
  };
}

/**
 * A digest of what the request was sent to — the identity provider's entity ID and SSO URL. A
 * provider reconfigured between the redirect and the response refuses the response rather than
 * accepting it under a different identity provider than the browser was sent to.
 */
export function samlProviderFingerprint(idpEntityId: string, ssoUrl: string): string {
  return createHash("sha256")
    .update(JSON.stringify([idpEntityId, ssoUrl]), "utf8")
    .digest("hex");
}

/**
 * Where the SAML service provider's private keys are sealed from (ADR-0581): `SAML_SSO_SECRET`, from
 * the environment and never argv (ADR-0301).
 *
 * Optional, unlike `OIDC_SSO_SECRET`, and the difference is argued: ADR-0576's sign-in needs no secret
 * (it decrypts nothing and signs nothing), and a deployment that does not want encrypted assertions or
 * Single Logout must keep working exactly as before. So **absent** degrades — no tenant can generate
 * service-provider keys, an encrypted assertion is refused by name, and logout is local only — and
 * is said at boot; **present but weak** is a refusal, because an operator who set it meant to use it
 * and would otherwise find out from a refused sign-in.
 */
export const SAML_SSO_SECRET_VAR = "SAML_SSO_SECRET";

export type SamlKeySealingResolution =
  | { readonly kind: "present"; readonly secret: Uint8Array }
  | { readonly kind: "absent" }
  | { readonly kind: "refused"; readonly detail: string };

export function resolveSamlKeySealing(
  env: Readonly<Record<string, string | undefined>>,
): SamlKeySealingResolution {
  const raw = env[SAML_SSO_SECRET_VAR];
  if (raw === undefined || raw === "") return { kind: "absent" };
  try {
    return { kind: "present", secret: parseSamlSsoSecret(raw) };
  } catch (err) {
    if (err instanceof ColumnSecretRefused) return { kind: "refused", detail: err.message };
    throw err;
  }
}

export function formatSamlKeySealing(resolution: SamlKeySealingResolution): string {
  switch (resolution.kind) {
    case "present":
      return (
        "saml service-provider keys: sealed under SAML_SSO_SECRET; a tenant may generate signing and encryption" +
        " keys, receive encrypted assertions and use Single Logout"
      );
    case "absent":
      return (
        "saml service-provider keys: unavailable — SAML_SSO_SECRET is not set, so no tenant can generate keys," +
        " an encrypted assertion is refused and sign-out does not reach the identity provider"
      );
    case "refused":
      return `saml service-provider keys: refused — ${resolution.detail}`;
  }
}

export function formatSamlLogin(
  sp: SamlServiceProvider,
  adminRoles: readonly string[],
  sealing: SamlKeySealingResolution = { kind: "absent" },
): string {
  return (
    `saml login: serving GET /v1/auth/saml/start, POST /v1/auth/saml/acs, GET /v1/auth/saml/slo/{tenantId} and` +
    ` GET /v1/auth/saml/metadata/{tenantId};` +
    ` each tenant's SP entity ID is ${sp.baseUrl}/api/auth/saml/metadata/<tenantId> and its ACS` +
    ` ${sp.baseUrl}/api/auth/saml/acs/<tenantId>; a signed assertion is verified once at sign-in and` +
    " exchanged for this deployment's own session token, nobody is provisioned by a sign-in, encrypted" +
    (sealing.kind === "present"
      ? " assertions are decrypted for a tenant that generated keys, and"
      : " assertions are refused, and") +
    (adminRoles.length > 0
      ? ` providers are configured at /v1/admin/saml-provider by roles: ${adminRoles.join(", ")}`
      : " no --saml-admin-role is granted, so no tenant's provider can be configured over HTTP")
  );
}
