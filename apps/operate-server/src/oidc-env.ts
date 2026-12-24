import { ColumnSecretRefused, parseOidcSsoSecret } from "@crossengin/crypto";

import { isAcceptableOidcUrl } from "./oidc-client.js";

/**
 * Where single sign-on's deployment secret comes from, and whether `--oidc-login` can be served
 * (ADR-0490).
 *
 * `OIDC_SSO_SECRET` is read from the environment and has no flag, for ADR-0301's reason: argv is
 * readable by anyone who can run `ps`. It keys two derivations per tenant — the sealed client secret
 * at rest and the sealed authorization state in flight — so it is required whether or not any
 * tenant's client is confidential: a public client still needs its state sealed.
 *
 * A refusal, not a warning, when the flag is passed and the secret is absent or weak, which is the
 * password login's own rule (`resolveCredentialAuth`): an operator who asked for SSO and got none
 * would find out from a sign-in page that cannot start.
 */

export const OIDC_SSO_SECRET_VAR = "OIDC_SSO_SECRET";

export type OidcLoginResolution =
  | { readonly ok: true; readonly secret: Uint8Array; readonly redirectUri: string }
  | {
      readonly ok: false;
      readonly refusal: "secret_absent" | "secret_refused" | "redirect_uri_not_acceptable";
      readonly detail: string;
    };

export function resolveOidcLogin(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly redirectUri: string;
}): OidcLoginResolution {
  if (!isAcceptableOidcUrl(input.redirectUri)) {
    return {
      ok: false,
      refusal: "redirect_uri_not_acceptable",
      detail:
        "--oidc-redirect-uri must be an https URL (http only to a loopback host), with no fragment",
    };
  }
  const raw = input.env[OIDC_SSO_SECRET_VAR];
  if (raw === undefined || raw === "") {
    return {
      ok: false,
      refusal: "secret_absent",
      detail:
        `${OIDC_SSO_SECRET_VAR} is not set; generate one with ` +
        `node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64"))'`,
    };
  }
  try {
    return { ok: true, secret: parseOidcSsoSecret(raw), redirectUri: input.redirectUri };
  } catch (err) {
    if (err instanceof ColumnSecretRefused) {
      return { ok: false, refusal: "secret_refused", detail: err.message };
    }
    throw err;
  }
}

export function formatOidcLogin(
  resolution: OidcLoginResolution,
  adminRoles: readonly string[],
): string {
  if (!resolution.ok) return `oidc login: refused (${resolution.refusal}) — ${resolution.detail}`;
  return (
    `oidc login: serving GET /v1/auth/oidc/start and POST /v1/auth/oidc/callback, redirect URI` +
    ` ${resolution.redirectUri}; an identity provider's ID token is verified once at sign-in and` +
    " exchanged for this deployment's own session token, nobody is provisioned by a sign-in, and" +
    (adminRoles.length > 0
      ? ` providers are configured at /v1/platform/tenants/{id}/oidc-provider by roles: ${adminRoles.join(", ")}`
      : " no --oidc-admin-role is granted, so no tenant's provider can be configured over HTTP")
  );
}
