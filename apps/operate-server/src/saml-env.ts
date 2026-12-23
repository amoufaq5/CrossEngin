import { createHash } from "node:crypto";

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
 */

export interface SamlServiceProvider {
  readonly baseUrl: string;
  entityIdFor(tenantId: string): string;
  acsUrlFor(tenantId: string): string;
}

export type SamlServiceProviderResolution =
  | { readonly ok: true; readonly sp: SamlServiceProvider }
  | { readonly ok: false; readonly detail: string };

export function resolveSamlServiceProvider(baseUrl: string): SamlServiceProviderResolution {
  if (!isAcceptableOidcUrl(baseUrl) || /[?#]/.test(baseUrl)) {
    return {
      ok: false,
      detail: "--saml-sp-base-url must be an https URL (http only to a loopback host) with no query or fragment",
    };
  }
  const base = baseUrl.replace(/\/+$/, "");
  return {
    ok: true,
    sp: {
      baseUrl: base,
      entityIdFor: (tenantId) => `${base}/api/auth/saml/metadata/${tenantId}`,
      acsUrlFor: (tenantId) => `${base}/api/auth/saml/acs/${tenantId}`,
    },
  };
}

/**
 * A digest of what the request was sent to — the identity provider's entity ID and SSO URL. A
 * provider reconfigured between the redirect and the response refuses the response rather than
 * accepting it under a different identity provider than the browser was sent to.
 */
export function samlProviderFingerprint(idpEntityId: string, ssoUrl: string): string {
  return createHash("sha256").update(JSON.stringify([idpEntityId, ssoUrl]), "utf8").digest("hex");
}

export function formatSamlLogin(sp: SamlServiceProvider, adminRoles: readonly string[]): string {
  return (
    `saml login: serving GET /v1/auth/saml/start, POST /v1/auth/saml/acs and GET /v1/auth/saml/metadata/{tenantId};` +
    ` each tenant's SP entity ID is ${sp.baseUrl}/api/auth/saml/metadata/<tenantId> and its ACS` +
    ` ${sp.baseUrl}/api/auth/saml/acs/<tenantId>; a signed assertion is verified once at sign-in and` +
    " exchanged for this deployment's own session token, nobody is provisioned by a sign-in, encrypted" +
    " assertions are refused, and" +
    (adminRoles.length > 0
      ? ` providers are configured at /v1/admin/saml-provider by roles: ${adminRoles.join(", ")}`
      : " no --saml-admin-role is granted, so no tenant's provider can be configured over HTTP")
  );
}
