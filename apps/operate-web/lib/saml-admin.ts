// Settings → SAML sign-in's contract with `/v1/admin/saml-provider` (ADR-0576). Every request goes
// through this app's /api proxy, and every refusal is the server's: certificates, metadata and the
// SSO URL are judged there. ADR-0581 adds the service provider's own keys (generated and sealed by
// the server; only their certificates come back), requiring encrypted assertions, and the identity
// provider's logout URL.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export interface SamlServiceProviderUrls {
  readonly entityId: string;
  readonly acsUrl: string;
  readonly metadataUrl: string;
  /** ADR-0581: the SingleLogoutService an identity provider sends logout messages to. */
  readonly sloUrl?: string;
}

export type SamlCertificateView =
  | {
      readonly der: string;
      readonly sha256Fingerprint: string;
      readonly subject: string;
      readonly notBefore: string;
      readonly notAfter: string;
    }
  | { readonly unusable: string };

export interface SamlProviderView {
  readonly tenantId: string;
  readonly idpEntityId: string;
  readonly ssoUrl: string;
  readonly certificates: readonly SamlCertificateView[];
  readonly allowedEmailDomains: readonly string[];
  readonly enabled: boolean;
  readonly updatedAt: string | null;
  readonly updatedBy: string | null;
  readonly requireEncryptedAssertions?: boolean;
  readonly sloUrl?: string | null;
  readonly spKeys?: SamlSpKeysView | null;
  readonly serviceProvider: SamlServiceProviderUrls;
}

/** The service provider's certificates (ADR-0581). Never a private key, sealed or not. */
export interface SamlSpKeysView {
  readonly signing: SamlCertificateView;
  readonly encryption: SamlCertificateView;
  readonly previousEncryption: SamlCertificateView | null;
  readonly generatedAt: string | null;
}

/** What a configuration write sets beyond the identity provider itself (ADR-0581). */
export interface SamlProviderOptions {
  readonly requireEncryptedAssertions: boolean;
  /** `undefined` keeps what is stored or what the metadata declares; `null` clears it. */
  readonly sloUrl?: string | null;
}

export type SamlProviderWrite = SamlProviderOptions &
  (
    | {
        readonly metadataXml: string;
        readonly allowedEmailDomains: readonly string[];
        readonly enabled: boolean;
      }
    | {
        readonly idpEntityId: string;
        readonly ssoUrl: string;
        readonly certificates: readonly string[];
        readonly allowedEmailDomains: readonly string[];
        readonly enabled: boolean;
      }
  );

const BASE = "/api/v1/admin/saml-provider";

async function call<T>(
  method: "GET" | "PUT" | "POST" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  const res = await fetch(path, {
    method,
    headers:
      body === undefined
        ? { accept: "application/json" }
        : { "content-type": "application/json", accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export function getSamlServiceProvider(): Promise<SamlServiceProviderUrls> {
  return call("GET", `${BASE}/service-provider`);
}

/**
 * The configured provider, or `null` when the workspace has none. Only the route's own
 * `provider_absent` means that: a 404 with no such code is the route not being mounted at all.
 */
export async function getSamlProvider(): Promise<SamlProviderView | null> {
  try {
    return await call<SamlProviderView>("GET", BASE);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404 && err.code === "provider_absent")
      return null;
    throw err;
  }
}

export function putSamlProvider(body: SamlProviderWrite): Promise<SamlProviderView> {
  return call("PUT", BASE, body);
}

export function deleteSamlProvider(): Promise<void> {
  return call("DELETE", BASE);
}

/** Generates (or rotates) the service provider's signing and encryption keys (ADR-0581). */
export function generateSamlSpKeys(): Promise<SamlProviderView> {
  return call("POST", `${BASE}/sp-keys`, {});
}

/** Retires the encryption key a rotation kept, once the identity provider uses the new one. */
export function retirePreviousSamlEncryptionKey(): Promise<SamlProviderView> {
  return call("DELETE", `${BASE}/sp-keys/previous`);
}

/** `example.com, Example.org` → `["example.com", "example.org"]`, blanks dropped. */
export function parseDomainList(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d !== "");
}
