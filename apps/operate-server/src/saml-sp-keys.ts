import { createPrivateKey, type KeyObject } from "node:crypto";

import { aeadOpen, aeadSeal, deriveSamlSpKeySealingKey } from "@crossengin/crypto";

/**
 * A tenant's SAML service-provider private keys, sealed at rest (ADR-0581) — `oidc-provider-secret.ts`'
 * construction for a different secret: AES-256-GCM under a key derived per tenant from
 * `SAML_SSO_SECRET`, base64url in the column.
 *
 * The associated data names the tenant **and the use**, so a sealed signing key copied into the
 * encryption column (or the reverse, or into another tenant's row) does not open there. The previous
 * encryption key keeps the `encryption` use when a rotation moves it aside, which is why a rotation
 * moves the sealed value between columns without re-sealing it.
 */

export type SamlSpKeyUse = "signing" | "encryption";

const AAD_TAG = "crossengin.saml-sp-key.v1";

const aadFor = (tenantId: string, use: SamlSpKeyUse): Uint8Array =>
  new TextEncoder().encode(JSON.stringify([AAD_TAG, tenantId, use]));

export function sealSpPrivateKey(
  secret: Uint8Array,
  tenantId: string,
  use: SamlSpKeyUse,
  privateKeyPem: string,
): string {
  const sealed = aeadSeal(
    deriveSamlSpKeySealingKey(secret, tenantId),
    new TextEncoder().encode(privateKeyPem),
    aadFor(tenantId, use),
  );
  return Buffer.from(sealed).toString("base64url");
}

/**
 * A stored key that does not open under the current `SAML_SSO_SECRET`. Always a deployment fault (the
 * variable changed, or the row was edited), never a statement about the person signing in; the
 * message names the remedy and never the value.
 */
export class SamlSpKeyUnopenable extends Error {
  constructor(
    readonly tenantId: string,
    readonly use: SamlSpKeyUse,
  ) {
    super(
      `tenant ${tenantId}'s SAML ${use} key does not open under the current SAML_SSO_SECRET; if the variable was` +
        " changed, generate new service-provider keys (POST /v1/admin/saml-provider/sp-keys) and give the identity" +
        " provider the new metadata",
    );
    this.name = "SamlSpKeyUnopenable";
  }
}

export function openSpPrivateKey(
  secret: Uint8Array,
  tenantId: string,
  use: SamlSpKeyUse,
  sealed: string,
): KeyObject {
  const opened = aeadOpen(
    deriveSamlSpKeySealingKey(secret, tenantId),
    Buffer.from(sealed, "base64url"),
    aadFor(tenantId, use),
  );
  if (opened === null) throw new SamlSpKeyUnopenable(tenantId, use);
  try {
    return createPrivateKey(new TextDecoder().decode(opened));
  } catch {
    throw new SamlSpKeyUnopenable(tenantId, use);
  }
}
