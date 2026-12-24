// Settings → Integrations' contract with `/v1/admin/integrations` (ADR-0567). Every request goes
// through this app's /api proxy. The event list and every refusal come from the server; the one
// vocabulary held here is the three connection kinds, because the form has to offer them before
// anything is loaded.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export const INTEGRATION_KINDS = ["webhook", "slack", "teams"] as const;
export type IntegrationKind = (typeof INTEGRATION_KINDS)[number];

export interface IntegrationEndpoint {
  readonly endpointId: string;
  readonly kind: IntegrationKind;
  /** The full address for a webhook; only the scheme and host for Slack and Teams. */
  readonly url: string;
  readonly events: readonly string[];
  readonly description: string | null;
  readonly enabled: boolean;
  readonly disabledReason: string | null;
  readonly signingSecretFingerprint: string | null;
  readonly secretRotatedAt: string | null;
  readonly previousSecretValidUntil: string | null;
  readonly createdAt: string;
  readonly lastDeliveredAt: string | null;
  readonly lastFailureAt: string | null;
  readonly consecutiveFailures: number;
}

export interface IntegrationList {
  readonly data: readonly IntegrationEndpoint[];
  readonly events: { readonly platform: readonly string[]; readonly records: readonly string[] };
  readonly consoleLinks: boolean;
  readonly maxEndpoints: number;
}

export interface IntegrationDelivery {
  readonly deliveryId: string;
  readonly event: string;
  readonly status: "pending" | "delivering" | "delivered" | "retrying" | "failed" | "dropped";
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly responseStatus: number | null;
  readonly isTest: boolean;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  readonly failureReason: string | null;
  readonly nextRetryAt: string | null;
  readonly droppedReason: string | null;
  readonly requeueable: boolean;
}

const BASE = "/api/v1/admin/integrations";

async function call<T>(
  method: "GET" | "POST" | "PATCH" | "DELETE",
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

export function listIntegrations(): Promise<IntegrationList> {
  return call("GET", BASE);
}

/** For a webhook, the signing secret is in this response and nowhere else, ever. */
export function createIntegration(body: {
  readonly kind: IntegrationKind;
  readonly url: string;
  readonly events: readonly string[];
  readonly description: string | null;
}): Promise<IntegrationEndpoint & { readonly signingSecret?: string }> {
  return call("POST", BASE, body);
}

export function updateIntegration(
  id: string,
  body: {
    readonly events?: readonly string[];
    readonly enabled?: boolean;
    readonly description?: string | null;
  },
): Promise<IntegrationEndpoint> {
  return call("PATCH", `${BASE}/${encodeURIComponent(id)}`, body);
}

export function deleteIntegration(id: string): Promise<void> {
  return call("DELETE", `${BASE}/${encodeURIComponent(id)}`);
}

export function rotateIntegrationSecret(
  id: string,
): Promise<IntegrationEndpoint & { readonly signingSecret: string }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/rotate-secret`, {});
}

export function testIntegration(id: string): Promise<{ readonly deliveryId: string }> {
  return call("POST", `${BASE}/${encodeURIComponent(id)}/test`, {});
}

export async function listIntegrationDeliveries(
  id: string,
): Promise<readonly IntegrationDelivery[]> {
  return (
    await call<{ data: IntegrationDelivery[] }>(
      "GET",
      `${BASE}/${encodeURIComponent(id)}/deliveries`,
    )
  ).data;
}

export function requeueIntegrationDelivery(deliveryId: string): Promise<IntegrationDelivery> {
  return call("POST", `${BASE}/deliveries/${encodeURIComponent(deliveryId)}/requeue`, {});
}
