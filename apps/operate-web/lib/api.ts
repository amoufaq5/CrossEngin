// Client-side API helper. All requests go to this Next app's /api proxy,
// which forwards to operate-server with auth. Same-origin, so no CORS.

import type { AgingResponse } from "@/lib/aging";
import type { TenantEntitlement, TenantUsage } from "@/lib/entitlement";
import type { ModuleBillingSummary } from "@/lib/module-billing";
import { ApiError } from "@/lib/request-failure";
import { reportSubscriptionProblem } from "@/lib/subscription";
import { handleUnauthorized } from "@/lib/unauthorized";
import type { WhtReconciliation } from "@/lib/wht";

export interface ListResult {
  readonly data: ReadonlyArray<Record<string, unknown>>;
  readonly nextCursor: string | null;
}

function apiPath(slug: string, suffix = ""): string {
  return `/api/v1/${slug}${suffix}`;
}

// Detect the serving API's subscription-entitlement gate. A 402 carries a
// problem+json body { subscriptionStatus, reason, detail }; surface it via the
// pub/sub so the global banner can explain it. Clear the banner on any success.
//
// A 401 is handled first, and the order matters: the session is over, so there is nothing
// for a banner on this document to explain and no point reading a body for it.
async function checkResponse(res: Response): Promise<void> {
  if (res.ok) {
    reportSubscriptionProblem(null);
    return;
  }
  if (handleUnauthorized(res)) return;
  if (res.status === 402) {
    try {
      const body = (await res.clone().json()) as {
        subscriptionStatus?: string | null;
        reason?: string;
        detail?: string;
      };
      reportSubscriptionProblem({
        status: body.subscriptionStatus ?? null,
        reason: body.reason ?? "not_entitled",
        detail: body.detail,
      });
    } catch {
      reportSubscriptionProblem({ status: null, reason: "not_entitled" });
    }
  }
}

export async function listRecords(slug: string, query = ""): Promise<ListResult> {
  const res = await fetch(apiPath(slug, query), { headers: { accept: "application/json" } });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  const json = (await res.json()) as unknown;
  if (Array.isArray(json)) {
    return { data: json as Array<Record<string, unknown>>, nextCursor: null };
  }
  const obj = json as {
    data?: Array<Record<string, unknown>>;
    page?: { nextCursor?: string | null };
  };
  return { data: obj.data ?? [], nextCursor: obj.page?.nextCursor ?? null };
}

/**
 * Lists a page of the m2m-associated records of a record:
 * `GET /v1/<ownerSlug>/<id>/<relatedSlug>[?limit=N&cursor=C]`. The server caps
 * the fetch and returns an opaque `nextCursor` (null on the last page) for
 * "load more"; read the exact size via `countAssociation`.
 */
export async function listAssociations(
  ownerSlug: string,
  id: string,
  relatedSlug: string,
  opts: { limit?: number; cursor?: string } = {},
): Promise<{ data: ReadonlyArray<Record<string, unknown>>; nextCursor: string | null }> {
  const params = new URLSearchParams();
  if (opts.limit !== undefined) params.set("limit", opts.limit.toString());
  if (opts.cursor) params.set("cursor", opts.cursor);
  const qs = params.toString();
  const suffix = `/${encodeURIComponent(id)}/${relatedSlug}${qs ? `?${qs}` : ""}`;
  const res = await fetch(apiPath(ownerSlug, suffix), { headers: { accept: "application/json" } });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  const json = (await res.json()) as {
    data?: Array<Record<string, unknown>>;
    page?: { nextCursor?: string | null };
  };
  return { data: json.data ?? [], nextCursor: json.page?.nextCursor ?? null };
}

/** The exact number of m2m-linked records: `GET /v1/<ownerSlug>/<id>/<relatedSlug>/count`. */
export async function countAssociation(
  ownerSlug: string,
  id: string,
  relatedSlug: string,
): Promise<number> {
  const suffix = `/${encodeURIComponent(id)}/${relatedSlug}/count`;
  const res = await fetch(apiPath(ownerSlug, suffix), { headers: { accept: "application/json" } });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  const json = (await res.json()) as { count?: number };
  return json.count ?? 0;
}

/** Links a related record via a m2m relation: `PUT /v1/<ownerSlug>/<id>/<relatedSlug>/<relatedId>`. */
export async function linkAssociation(
  ownerSlug: string,
  id: string,
  relatedSlug: string,
  relatedId: string,
): Promise<void> {
  const suffix = `/${encodeURIComponent(id)}/${relatedSlug}/${encodeURIComponent(relatedId)}`;
  const res = await fetch(apiPath(ownerSlug, suffix), {
    method: "PUT",
    headers: { accept: "application/json" },
  });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
}

/** Unlinks a related record via a m2m relation: `DELETE /v1/<ownerSlug>/<id>/<relatedSlug>/<relatedId>`. */
export async function unlinkAssociation(
  ownerSlug: string,
  id: string,
  relatedSlug: string,
  relatedId: string,
): Promise<void> {
  const suffix = `/${encodeURIComponent(id)}/${relatedSlug}/${encodeURIComponent(relatedId)}`;
  const res = await fetch(apiPath(ownerSlug, suffix), {
    method: "DELETE",
    headers: { accept: "application/json" },
  });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
}

export async function createRecord(
  slug: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(apiPath(slug), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  return (await res.json()) as Record<string, unknown>;
}

export async function getRecord(slug: string, id: string): Promise<Record<string, unknown>> {
  const res = await fetch(apiPath(slug, `/${encodeURIComponent(id)}`), {
    headers: { accept: "application/json" },
  });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  return (await res.json()) as Record<string, unknown>;
}

export async function updateRecord(
  slug: string,
  id: string,
  patch: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await fetch(apiPath(slug, `/${encodeURIComponent(id)}`), {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  return (await res.json()) as Record<string, unknown>;
}

export async function deleteRecord(slug: string, id: string): Promise<void> {
  const res = await fetch(apiPath(slug, `/${encodeURIComponent(id)}`), { method: "DELETE" });
  await checkResponse(res);
  if (!res.ok && res.status !== 204) throw new ApiError(res.status, await safeText(res));
}

export async function runTransition(
  slug: string,
  id: string,
  transition: string,
): Promise<Record<string, unknown>> {
  const res = await fetch(
    apiPath(slug, `/${encodeURIComponent(id)}/${encodeURIComponent(transition)}`),
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    },
  );
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  return (await res.json()) as Record<string, unknown>;
}

/**
 * The tenant's settings document and the revision it was served at (its `ETag`, ADR-0546). A save
 * sends the revision back so it is refused — rather than erasing someone else's change — when the
 * document moved after this read. `null` when a server a build behind sends no tag.
 */
export interface LoadedSettings {
  readonly settings: Record<string, unknown>;
  readonly etag: string | null;
}

export async function getSettings(): Promise<LoadedSettings> {
  const res = await fetch("/api/v1/admin/settings", { headers: { accept: "application/json" } });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  return { settings: (await res.json()) as Record<string, unknown>, etag: res.headers.get("etag") };
}

/**
 * Replaces the settings document, conditionally on `etag`: a 412 `settings_changed` means the
 * document changed since and nothing was written. The server requires the condition (ADR-0553), so
 * a `null` tag — a load whose response carried none — is answered 428 `if_match_required` rather
 * than replacing blindly; the page always saves from a load, so it always has one to send.
 */
export async function putSettings(
  settings: Record<string, unknown>,
  etag: string | null,
): Promise<LoadedSettings> {
  const res = await fetch("/api/v1/admin/settings", {
    method: "PUT",
    headers: { "content-type": "application/json", ...(etag !== null ? { "if-match": etag } : {}) },
    body: JSON.stringify(settings),
  });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  return { settings: (await res.json()) as Record<string, unknown>, etag: res.headers.get("etag") };
}

export async function fetchAging(asOf?: string): Promise<AgingResponse> {
  const query = asOf ? `?asOf=${encodeURIComponent(asOf)}` : "";
  const res = await fetch(`/api/v1/meta/aging${query}`, {
    headers: { accept: "application/json" },
  });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  return (await res.json()) as AgingResponse;
}

export async function fetchEntitlement(): Promise<TenantEntitlement> {
  const res = await fetch("/api/v1/meta/entitlement", { headers: { accept: "application/json" } });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  return (await res.json()) as TenantEntitlement;
}

export async function fetchUsage(): Promise<TenantUsage> {
  const res = await fetch("/api/v1/meta/usage", { headers: { accept: "application/json" } });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  return (await res.json()) as TenantUsage;
}

/**
 * The company's module subscription (ADR-0525), or null when this deployment does not bill by module:
 * the route is registered only under --module-billing, so a 404 is that state and not an outage.
 */
export async function fetchModuleBilling(): Promise<ModuleBillingSummary | null> {
  const res = await fetch("/api/v1/meta/billing", { headers: { accept: "application/json" } });
  if (res.status === 404) return null;
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  return (await res.json()) as ModuleBillingSummary;
}

export async function createBillingPortalSession(): Promise<{ url: string }> {
  const res = await fetch("/api/v1/meta/billing-portal", {
    method: "POST",
    headers: { accept: "application/json" },
  });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  return (await res.json()) as { url: string };
}

export async function fetchWhtReconciliation(
  from?: string,
  to?: string,
): Promise<WhtReconciliation> {
  const params = new URLSearchParams();
  if (from) params.set("from", from);
  if (to) params.set("to", to);
  const query = params.toString();
  const res = await fetch(`/api/v1/meta/wht-reconciliation${query ? `?${query}` : ""}`, {
    headers: { accept: "application/json" },
  });
  await checkResponse(res);
  if (!res.ok) throw new ApiError(res.status, await safeText(res));
  return (await res.json()) as WhtReconciliation;
}

async function safeText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return res.statusText;
  }
}
