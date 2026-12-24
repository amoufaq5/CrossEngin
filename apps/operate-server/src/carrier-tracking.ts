/**
 * Asking a carrier where a parcel is (ADR-0604), for `erp-core-shipment-tracking-sync`.
 *
 * One interface and one reference client: DHL's Shipment Tracking – Unified API
 * (`GET /track/shipments?trackingNumber=…` with a `DHL-API-Key` header), whose request and answer are
 * published on DHL's developer portal. The key is the **deployment's** (`DHL_API_KEY`): DHL issues a
 * tracking key to an application, not to each shipper, and tracking needs no account of the shipper's.
 * Nothing here has been run against DHL itself; it was verified against a local stand-in answering the
 * documented shape.
 */

export const CARRIER_NAMES = ["dhl"] as const;
export type CarrierName = (typeof CARRIER_NAMES)[number];

export function isCarrierName(value: string): value is CarrierName {
  return (CARRIER_NAMES as readonly string[]).includes(value);
}

/** `Shipment.tracking_status`'s vocabulary, which a carrier's own status is mapped onto. */
export const TRACKING_STATUSES = [
  "awaiting_pickup",
  "in_transit",
  "delivered",
  "exception",
  "not_reported",
] as const;
export type TrackingStatus = (typeof TRACKING_STATUSES)[number];

export type TrackingAnswer =
  | {
      readonly kind: "found";
      readonly status: TrackingStatus;
      /** When the carrier says the status became true, ISO; null when it gave none. */
      readonly statusAt: string | null;
    }
  | { readonly kind: "not_found" }
  | { readonly kind: "unavailable"; readonly retryable: boolean; readonly detail: string };

export interface CarrierTrackingClient {
  readonly carrier: CarrierName;
  /** Whether a shipment's free-text `carrier` names this carrier. */
  matches(carrierText: string): boolean;
  track(trackingNumber: string): Promise<TrackingAnswer>;
}

export type CarrierFetch = (
  url: string,
  init: { method: string; headers: Record<string, string> },
) => Promise<{
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
}>;

export const DHL_API_KEY_VAR = "DHL_API_KEY";
export const DHL_API_BASE_URL_VAR = "DHL_API_BASE_URL";
const DHL_DEFAULT_BASE = "https://api-eu.dhl.com";

/** DHL's `status.statusCode`, onto the shipment's vocabulary. Anything else is `not_reported`. */
const DHL_STATUS: Readonly<Record<string, TrackingStatus>> = Object.freeze({
  "pre-transit": "awaiting_pickup",
  transit: "in_transit",
  delivered: "delivered",
  failure: "exception",
  unknown: "not_reported",
});

/** An https base, or http to a loopback host for a stand-in. */
export function isAcceptableCarrierBaseUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol === "https:") return true;
  return (
    u.protocol === "http:" &&
    (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]")
  );
}

export function buildDhlTrackingClient(opts: {
  readonly apiKey: string;
  readonly fetch: CarrierFetch;
  readonly baseUrl?: string | null;
}): CarrierTrackingClient {
  const base = (opts.baseUrl ?? DHL_DEFAULT_BASE).replace(/\/+$/, "");
  return {
    carrier: "dhl",
    matches: (text) => /\bdhl\b/i.test(text),
    async track(trackingNumber) {
      const url = `${base}/track/shipments?${new URLSearchParams({ trackingNumber }).toString()}`;
      let res: Awaited<ReturnType<CarrierFetch>>;
      try {
        res = await opts.fetch(url, {
          method: "GET",
          headers: { "DHL-API-Key": opts.apiKey, accept: "application/json" },
        });
      } catch {
        return { kind: "unavailable", retryable: true, detail: "DHL could not be reached" };
      }
      if (res.status === 404) return { kind: "not_found" };
      if (res.status === 401 || res.status === 403) {
        return {
          kind: "unavailable",
          retryable: false,
          detail: `DHL refused the API key (${res.status.toString()})`,
        };
      }
      if (res.status === 429 || res.status >= 500)
        return {
          kind: "unavailable",
          retryable: true,
          detail: `DHL answered ${res.status.toString()}`,
        };
      if (!res.ok)
        return {
          kind: "unavailable",
          retryable: false,
          detail: `DHL answered ${res.status.toString()}`,
        };
      let body: unknown;
      try {
        body = JSON.parse(await res.text());
      } catch {
        return { kind: "unavailable", retryable: true, detail: "DHL's answer was not JSON" };
      }
      return dhlAnswer(body);
    },
  };
}

/** The first shipment's status in DHL's answer. Exported for the stand-in's tests. */
export function dhlAnswer(body: unknown): TrackingAnswer {
  const shipments = (body as { shipments?: unknown } | null)?.shipments;
  if (!Array.isArray(shipments))
    return { kind: "unavailable", retryable: false, detail: "DHL's answer carried no shipments" };
  const first = shipments[0] as
    | { status?: { statusCode?: unknown; timestamp?: unknown } }
    | undefined;
  if (first === undefined) return { kind: "not_found" };
  const code = typeof first.status?.statusCode === "string" ? first.status.statusCode : "";
  const ts =
    typeof first.status?.timestamp === "string" ? Date.parse(first.status.timestamp) : Number.NaN;
  return {
    kind: "found",
    status: DHL_STATUS[code] ?? "not_reported",
    statusAt: Number.isFinite(ts) ? new Date(ts).toISOString() : null,
  };
}
