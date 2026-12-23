// Settings → SCIM's contract with `/v1/admin/scim` (ADR-0575). Every request goes through this app's
// /api proxy. Which roles may be chosen and every refusal come from the server; this file holds only
// the response shape.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export interface ScimSettings {
  readonly configured: boolean;
  readonly defaultRole: string | null;
  readonly tokenActive: boolean;
  readonly tokenIssuedAt: string | null;
  readonly tokenRevokedAt: string | null;
  readonly lastUsedAt: string | null;
  readonly linkedMembers: number;
  /** The path under the API's public address an identity provider is given, `/scim/v2`. */
  readonly endpointPath: string;
  readonly groupsSupported: boolean;
  /** Roles this person may choose; `null` when the server could not read the company's roles. */
  readonly assignableRoles: readonly string[] | null;
}

const BASE = "/api/v1/admin/scim";

async function call<T>(method: "GET" | "PUT" | "POST", path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? { accept: "application/json" } : { "content-type": "application/json", accept: "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  return (await res.json()) as T;
}

export function readScimSettings(): Promise<ScimSettings> {
  return call("GET", BASE);
}

export function saveScimRole(defaultRole: string): Promise<ScimSettings> {
  return call("PUT", BASE, { defaultRole });
}

/** The token is in this response and nowhere else, ever. */
export function issueScimToken(): Promise<ScimSettings & { readonly token: string }> {
  return call("POST", `${BASE}/token`, {});
}

export function revokeScimToken(): Promise<ScimSettings> {
  return call("POST", `${BASE}/token/revoke`, {});
}
