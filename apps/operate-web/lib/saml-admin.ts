// Settings → SAML sign-in's contract with `/v1/admin/saml-provider` (ADR-0576). Every request goes
// through this app's /api proxy, and every refusal is the server's: certificates, metadata and the
// SSO URL are judged there.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export interface SamlServiceProviderUrls {
  readonly entityId: string;
  readonly acsUrl: string;
  readonly metadataUrl: string;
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
  readonly serviceProvider: SamlServiceProviderUrls;
}

export type SamlProviderWrite =
  | { readonly metadataXml: string; readonly allowedEmailDomains: readonly string[]; readonly enabled: boolean }
  | {
      readonly idpEntityId: string;
      readonly ssoUrl: string;
      readonly certificates: readonly string[];
      readonly allowedEmailDomains: readonly string[];
      readonly enabled: boolean;
    };

const BASE = "/api/v1/admin/saml-provider";

async function call<T>(method: "GET" | "PUT" | "DELETE", path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? { accept: "application/json" } : { "content-type": "application/json", accept: "application/json" },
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
    if (err instanceof ApiError && err.status === 404 && err.code === "provider_absent") return null;
    throw err;
  }
}

export function putSamlProvider(body: SamlProviderWrite): Promise<SamlProviderView> {
  return call("PUT", BASE, body);
}

export function deleteSamlProvider(): Promise<void> {
  return call("DELETE", BASE);
}

/** `example.com, Example.org` → `["example.com", "example.org"]`, blanks dropped. */
export function parseDomainList(text: string): string[] {
  return text
    .split(/[\s,]+/)
    .map((d) => d.trim().toLowerCase())
    .filter((d) => d !== "");
}
