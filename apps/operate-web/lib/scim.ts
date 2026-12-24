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

/* ---------------------------------------------------------------- group mappings (ADR-0580) */

export type ScimGroupMatch = "external_id" | "display_name";

export interface ScimGroupSummary {
  readonly id: string;
  readonly displayName: string;
  readonly externalId: string | null;
  readonly memberCount: number;
  /** The role a mapping names for this group, or null when none does. */
  readonly role: string | null;
  readonly mappedBy: ScimGroupMatch | null;
  /** Whether that role can still be granted; null when the group is not mapped. */
  readonly roleGrantable: boolean | null;
  /** The groups directly containing this one (ADR-0592); absent from a server that predates nesting. */
  readonly parentGroupIds?: readonly string[];
  /** The groups directly inside this one. */
  readonly childGroupIds?: readonly string[];
  /** The roles its people inherit from the groups it sits inside, at any depth. */
  readonly inheritedRoles?: readonly string[];
}

export interface ScimGroupMapping {
  readonly match: ScimGroupMatch;
  readonly value: string;
  readonly role: string;
  readonly grantable: boolean;
  readonly matchedGroups: number;
  /** True while a removal too wide for one change is being finished (ADR-0602). */
  readonly removing?: boolean;
  readonly updatedBy: string;
  readonly updatedAt: string;
}

export interface ScimGroupsView {
  readonly groups: readonly ScimGroupSummary[];
  readonly mappings: readonly ScimGroupMapping[];
  readonly assignableRoles: readonly string[] | null;
  readonly mappingLimit: number;
  /** Where the next page of groups starts (ADR-0602); null on the last page. */
  readonly nextCursor?: string | null;
  /** Present on a change's answer: how many people's roles it moved. */
  readonly rolesChanged?: number;
  /** Present when a removal was finished in more than one transaction. */
  readonly batches?: number;
}

export function readScimGroups(cursor?: string): Promise<ScimGroupsView> {
  return call(
    "GET",
    cursor === undefined ? `${BASE}/groups` : `${BASE}/groups?cursor=${encodeURIComponent(cursor)}`,
  );
}

export function mapScimGroup(
  match: ScimGroupMatch,
  value: string,
  role: string,
): Promise<ScimGroupsView> {
  return call("POST", `${BASE}/group-roles`, { match, value, role });
}

export function unmapScimGroup(match: ScimGroupMatch, value: string): Promise<ScimGroupsView> {
  return call("POST", `${BASE}/group-roles/remove`, { match, value });
}
