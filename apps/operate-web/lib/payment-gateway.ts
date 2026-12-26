// Settings → Payment gateway's contract with `/v1/admin/payment-gateways` (ADR-0622). Every request goes
// through this app's /api proxy. The gateway's key is connected from the command line and never comes
// here: a connection carries only the key's last four characters.

import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";

export type PaymentGatewayProvider = "stripe" | "adyen";

export interface PaymentGatewayConnection {
  readonly provider: PaymentGatewayProvider;
  readonly environment: "live" | "test";
  readonly keyHint: string;
  readonly status: "active" | "disabled";
  readonly syncedThrough: string | null;
  readonly refundsSyncedThrough: string | null;
  readonly settledBatchThrough: number | null;
  readonly lastSyncedAt: string | null;
  readonly lastSyncError: string | null;
}

export interface PaymentGatewayList {
  readonly providers: readonly PaymentGatewayProvider[];
  readonly connections: readonly PaymentGatewayConnection[];
}

export type ResyncRun =
  | {
      readonly kind: "enqueued";
      readonly runId: string;
      /** Who is expected to claim it (ADR-0630); absent from a server that predates the field. */
      readonly claimant?: "this_server" | "another_worker" | "unconfirmed";
    }
  | { readonly kind: "not_enqueued"; readonly reason: string };

export interface ResyncAnswer {
  readonly connection: PaymentGatewayConnection;
  readonly run: ResyncRun;
}

const BASE = "/api/v1/admin/payment-gateways";

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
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

export function listPaymentGateways(): Promise<PaymentGatewayList> {
  return call("GET", BASE);
}

/** Stripe re-reads charges and refunds from `since` (an ISO instant); Adyen re-reads from a batch. */
export function resyncPaymentGateway(
  provider: PaymentGatewayProvider,
  from: { readonly since: string } | { readonly fromBatch: number },
): Promise<ResyncAnswer> {
  return call("POST", `${BASE}/${provider}/resync`, from);
}
