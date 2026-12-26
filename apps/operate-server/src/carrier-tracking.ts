/**
 * Asking a carrier where a parcel is (ADR-0604, ADR-0622), for `erp-core-shipment-tracking-sync`.
 *
 * One interface and three clients. FedEx's Track API and UPS's Tracking API (ADR-0622) were written
 * from each carrier's public developer documentation and, like DHL's, have been run only against a
 * local stand-in answering the documented shapes. The first, DHL: Shipment Tracking – Unified API
 * (`GET /track/shipments?trackingNumber=…` with a `DHL-API-Key` header), whose request and answer are
 * published on DHL's developer portal. The key is the **deployment's** (`DHL_API_KEY`): DHL issues a
 * tracking key to an application, not to each shipper, and tracking needs no account of the shipper's.
 * Nothing here has been run against DHL itself; it was verified against a local stand-in answering the
 * documented shape.
 */

export const CARRIER_NAMES = ["dhl", "fedex", "ups"] as const;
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
      /**
       * The carrier's own date and time of the status, as it gave them, with no zone
       * (`YYYY-MM-DDTHH:MM:SS`), when it gave no instant (ADR-0630: UPS without its GMT fields);
       * null when it gave neither, absent for a carrier that never reports one this way.
       */
      readonly statusLocalTime?: string | null;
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
  init: { method: string; headers: Record<string, string>; body?: string },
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

// ── OAuth client credentials, shared by FedEx and UPS (ADR-0622) ──────────────────────────────────

/** A token is reused until this long before it expires, so a request never carries one that lapses. */
const TOKEN_SKEW_MS = 60_000;

interface CachedToken {
  readonly token: string;
  readonly expiresAt: number;
}

type TokenAnswer = { readonly kind: "token"; readonly token: string } | Extract<TrackingAnswer, { kind: "unavailable" }>;

/**
 * Fetches and caches an OAuth access token. One in flight at a time, so concurrent shipments do not
 * each mint one; a refusal is not remembered, so the next ask tries again.
 */
function tokenCache(
  carrier: string,
  mint: () => Promise<Awaited<ReturnType<CarrierFetch>>>,
  now: () => number,
): { get(): Promise<TokenAnswer>; forget(): void } {
  let cached: CachedToken | null = null;
  let inflight: Promise<TokenAnswer> | null = null;
  const fetchOne = async (): Promise<TokenAnswer> => {
    let res: Awaited<ReturnType<CarrierFetch>>;
    try {
      res = await mint();
    } catch {
      return { kind: "unavailable", retryable: true, detail: `${carrier} could not be reached` };
    }
    if (res.status === 401 || res.status === 403 || res.status === 400) {
      return {
        kind: "unavailable",
        retryable: false,
        detail: `${carrier} refused the client credentials (${res.status.toString()})`,
      };
    }
    if (!res.ok)
      return {
        kind: "unavailable",
        retryable: res.status === 429 || res.status >= 500,
        detail: `${carrier}'s token endpoint answered ${res.status.toString()}`,
      };
    let body: { access_token?: unknown; expires_in?: unknown };
    try {
      body = JSON.parse(await res.text()) as typeof body;
    } catch {
      return { kind: "unavailable", retryable: true, detail: `${carrier}'s token answer was not JSON` };
    }
    const token = typeof body.access_token === "string" ? body.access_token : "";
    const expiresIn = Number(body.expires_in);
    if (token === "" || !Number.isFinite(expiresIn) || expiresIn <= 0)
      return { kind: "unavailable", retryable: false, detail: `${carrier}'s token answer was unreadable` };
    cached = { token, expiresAt: now() + expiresIn * 1000 };
    return { kind: "token", token };
  };
  return {
    async get() {
      if (cached !== null && cached.expiresAt - TOKEN_SKEW_MS > now())
        return { kind: "token", token: cached.token };
      inflight ??= fetchOne().finally(() => {
        inflight = null;
      });
      return inflight;
    },
    forget() {
      cached = null;
    },
  };
}

function classifyTrackStatus(
  carrier: string,
  status: number,
): Extract<TrackingAnswer, { kind: "unavailable" }> | null {
  if (status === 401 || status === 403)
    return { kind: "unavailable", retryable: false, detail: `${carrier} refused the access token (${status.toString()})` };
  if (status === 429 || status >= 500)
    return { kind: "unavailable", retryable: true, detail: `${carrier} answered ${status.toString()}` };
  return null;
}

function isoOrNull(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // An instant with no offset names no instant (ADR-0334), so it is not recorded.
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(raw)) return null;
  const t = Date.parse(raw);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

// ── FedEx (ADR-0622) ──────────────────────────────────────────────────────────────────────────────

export const FEDEX_CLIENT_ID_VAR = "FEDEX_CLIENT_ID";
export const FEDEX_CLIENT_SECRET_VAR = "FEDEX_CLIENT_SECRET";
export const FEDEX_API_BASE_URL_VAR = "FEDEX_API_BASE_URL";
const FEDEX_DEFAULT_BASE = "https://apis.fedex.com";

/**
 * FedEx's `latestStatusDetail.code`, onto the shipment's vocabulary. The codes are FedEx's documented
 * tracking status codes; anything not listed is `not_reported`.
 */
const FEDEX_STATUS: Readonly<Record<string, TrackingStatus>> = Object.freeze({
  OC: "awaiting_pickup", // shipment information sent to FedEx (label created)
  PU: "in_transit", // picked up
  IT: "in_transit",
  AR: "in_transit", // arrived at a FedEx location
  DP: "in_transit", // departed a FedEx location
  OD: "in_transit", // on FedEx vehicle for delivery
  DL: "delivered",
  DE: "exception", // delivery exception
  SE: "exception", // shipment exception
  CA: "exception", // shipment cancelled
  RS: "exception", // return to shipper
});

/**
 * FedEx Track API: an OAuth client-credentials token from `POST /oauth/token` (form-encoded
 * `grant_type=client_credentials&client_id=…&client_secret=…`), then
 * `POST /track/v1/trackingnumbers` with the tracking number in `trackingInfo`. The credentials are the
 * deployment's (`FEDEX_CLIENT_ID`, `FEDEX_CLIENT_SECRET`): FedEx issues a tracking project's keys to
 * an application, not to each shipper.
 */
export function buildFedexTrackingClient(opts: {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly fetch: CarrierFetch;
  readonly baseUrl?: string | null;
  readonly now?: () => number;
}): CarrierTrackingClient {
  const base = (opts.baseUrl ?? FEDEX_DEFAULT_BASE).replace(/\/+$/, "");
  const tokens = tokenCache(
    "FedEx",
    () =>
      opts.fetch(`${base}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: opts.clientId,
          client_secret: opts.clientSecret,
        }).toString(),
      }),
    opts.now ?? Date.now,
  );
  return {
    carrier: "fedex",
    matches: (text) => /\bfed\s?ex\b/i.test(text),
    async track(trackingNumber) {
      const t = await tokens.get();
      if (t.kind !== "token") return t;
      let res: Awaited<ReturnType<CarrierFetch>>;
      try {
        res = await opts.fetch(`${base}/track/v1/trackingnumbers`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${t.token}`,
            "content-type": "application/json",
            accept: "application/json",
            "x-locale": "en_US",
          },
          body: JSON.stringify({
            includeDetailedScans: false,
            trackingInfo: [{ trackingNumberInfo: { trackingNumber } }],
          }),
        });
      } catch {
        return { kind: "unavailable", retryable: true, detail: "FedEx could not be reached" };
      }
      if (res.status === 401) tokens.forget();
      const refused = classifyTrackStatus("FedEx", res.status);
      if (refused !== null) return refused;
      if (res.status === 404) return { kind: "not_found" };
      if (!res.ok)
        return { kind: "unavailable", retryable: false, detail: `FedEx answered ${res.status.toString()}` };
      let body: unknown;
      try {
        body = JSON.parse(await res.text());
      } catch {
        return { kind: "unavailable", retryable: true, detail: "FedEx's answer was not JSON" };
      }
      return fedexAnswer(body);
    },
  };
}

/** The first track result in FedEx's answer. Exported for the stand-in's tests. */
export function fedexAnswer(body: unknown): TrackingAnswer {
  const results = (
    body as { output?: { completeTrackResults?: unknown } } | null
  )?.output?.completeTrackResults;
  if (!Array.isArray(results))
    return { kind: "unavailable", retryable: false, detail: "FedEx's answer carried no track results" };
  const first = (results[0] as { trackResults?: unknown } | undefined)?.trackResults;
  const result = Array.isArray(first)
    ? (first[0] as
        | {
            error?: { code?: unknown };
            latestStatusDetail?: { code?: unknown };
            dateAndTimes?: unknown;
            scanEvents?: unknown;
          }
        | undefined)
    : undefined;
  if (result === undefined) return { kind: "not_found" };
  if (result.error !== undefined && result.error !== null) {
    const code = typeof result.error.code === "string" ? result.error.code : "";
    if (/NOTFOUND|NOT\.FOUND|NOT_FOUND/i.test(code)) return { kind: "not_found" };
    return { kind: "unavailable", retryable: false, detail: "FedEx answered an error for the tracking number" };
  }
  const code = typeof result.latestStatusDetail?.code === "string" ? result.latestStatusDetail.code : "";
  const status = FEDEX_STATUS[code] ?? "not_reported";
  let statusAt: string | null = null;
  if (Array.isArray(result.dateAndTimes)) {
    const want = status === "delivered" ? "ACTUAL_DELIVERY" : null;
    for (const d of result.dateAndTimes as { type?: unknown; dateTime?: unknown }[]) {
      if (want !== null && d.type === want) statusAt = isoOrNull(d.dateTime);
    }
  }
  if (statusAt === null && Array.isArray(result.scanEvents)) {
    const latest = (result.scanEvents as { date?: unknown }[])[0];
    statusAt = isoOrNull(latest?.date);
  }
  return { kind: "found", status, statusAt };
}

// ── UPS (ADR-0622) ────────────────────────────────────────────────────────────────────────────────

export const UPS_CLIENT_ID_VAR = "UPS_CLIENT_ID";
export const UPS_CLIENT_SECRET_VAR = "UPS_CLIENT_SECRET";
export const UPS_API_BASE_URL_VAR = "UPS_API_BASE_URL";
const UPS_DEFAULT_BASE = "https://onlinetools.ups.com";

/** UPS's `currentStatus` / activity `status.type`, onto the shipment's vocabulary. */
const UPS_STATUS: Readonly<Record<string, TrackingStatus>> = Object.freeze({
  M: "awaiting_pickup", // manifest: billing information received
  P: "in_transit", // pickup
  I: "in_transit",
  O: "in_transit", // out for delivery
  D: "delivered",
  X: "exception",
  RS: "exception", // returned to shipper
});

/**
 * UPS Tracking API: an OAuth client-credentials token from `POST /security/v1/oauth/token` (HTTP
 * Basic with the client id and secret, form `grant_type=client_credentials`), then
 * `GET /api/track/v1/details/{inquiryNumber}` with the `transId` and `transactionSrc` headers UPS
 * requires. UPS dates an activity with a local date and time and no zone, and (ADR-0630) also with
 * `gmtDate`, `gmtTime` and `gmtOffset`: the status instant is read from the GMT fields when they are
 * present and well formed, and otherwise the local date and time are recorded as they are, as local,
 * in `statusLocalTime` — never turned into an instant by guessing a zone (a delivered shipment's
 * `delivered_at` then falls back to the run's time).
 */
export function buildUpsTrackingClient(opts: {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly fetch: CarrierFetch;
  readonly baseUrl?: string | null;
  readonly now?: () => number;
  readonly transactionId?: () => string;
}): CarrierTrackingClient {
  const base = (opts.baseUrl ?? UPS_DEFAULT_BASE).replace(/\/+$/, "");
  const basic = Buffer.from(`${opts.clientId}:${opts.clientSecret}`).toString("base64");
  const tokens = tokenCache(
    "UPS",
    () =>
      opts.fetch(`${base}/security/v1/oauth/token`, {
        method: "POST",
        headers: {
          authorization: `Basic ${basic}`,
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: new URLSearchParams({ grant_type: "client_credentials" }).toString(),
      }),
    opts.now ?? Date.now,
  );
  let seq = 0;
  const transId =
    opts.transactionId ?? (() => `ce${Date.now().toString(36)}${(seq++).toString(36)}`.slice(0, 32));
  return {
    carrier: "ups",
    matches: (text) => /\bups\b/i.test(text),
    async track(trackingNumber) {
      const t = await tokens.get();
      if (t.kind !== "token") return t;
      let res: Awaited<ReturnType<CarrierFetch>>;
      try {
        res = await opts.fetch(
          `${base}/api/track/v1/details/${encodeURIComponent(trackingNumber)}?locale=en_US&returnSignature=false`,
          {
            method: "GET",
            headers: {
              authorization: `Bearer ${t.token}`,
              accept: "application/json",
              transId: transId(),
              transactionSrc: "crossengin",
            },
          },
        );
      } catch {
        return { kind: "unavailable", retryable: true, detail: "UPS could not be reached" };
      }
      if (res.status === 401) tokens.forget();
      const refused = classifyTrackStatus("UPS", res.status);
      if (refused !== null) return refused;
      if (res.status === 404) return { kind: "not_found" };
      if (!res.ok)
        return { kind: "unavailable", retryable: false, detail: `UPS answered ${res.status.toString()}` };
      let body: unknown;
      try {
        body = JSON.parse(await res.text());
      } catch {
        return { kind: "unavailable", retryable: true, detail: "UPS's answer was not JSON" };
      }
      return upsAnswer(body);
    },
  };
}

/** The first package's current status in UPS's answer. Exported for the stand-in's tests. */
export function upsAnswer(body: unknown): TrackingAnswer {
  const shipments = (body as { trackResponse?: { shipment?: unknown } } | null)?.trackResponse
    ?.shipment;
  if (!Array.isArray(shipments))
    return { kind: "unavailable", retryable: false, detail: "UPS's answer carried no shipments" };
  const shipment = shipments[0] as { package?: unknown; warnings?: unknown } | undefined;
  const pkg = Array.isArray(shipment?.package)
    ? (shipment.package[0] as
        | { currentStatus?: { type?: unknown; code?: unknown }; activity?: unknown }
        | undefined)
    : undefined;
  if (pkg === undefined) return { kind: "not_found" };
  const latest = Array.isArray(pkg.activity)
    ? (pkg.activity as UpsActivity[])[0]
    : undefined;
  let type = typeof pkg.currentStatus?.type === "string" ? pkg.currentStatus.type : "";
  if (type === "") type = typeof latest?.status?.type === "string" ? latest.status.type : "";
  const when = upsActivityTime(latest);
  return {
    kind: "found",
    status: UPS_STATUS[type] ?? "not_reported",
    statusAt: when.statusAt,
    statusLocalTime: when.statusLocalTime,
  };
}

interface UpsActivity {
  readonly status?: { readonly type?: unknown };
  readonly date?: unknown;
  readonly time?: unknown;
  readonly gmtDate?: unknown;
  readonly gmtTime?: unknown;
  readonly gmtOffset?: unknown;
}

/** A real calendar date and time from parts, or null (`2026-02-30` is not one). */
function calendar(
  y: string,
  mo: string,
  d: string,
  h: string,
  mi: string,
  sec: string,
): { readonly iso: string; readonly local: string } | null {
  const t = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(sec));
  if (!Number.isFinite(t)) return null;
  const iso = new Date(t).toISOString();
  const local = `${y}-${mo}-${d}T${h}:${mi}:${sec}`;
  return iso.slice(0, 19) === local ? { iso, local } : null;
}

/**
 * When a UPS activity happened (ADR-0630). `gmtDate` (`YYYYMMDD`) with `gmtTime` (`HH:MM:SS`) is the
 * instant in GMT, and is used when both are well formed and real; otherwise `date` (`YYYYMMDD`) with
 * `time` (`HHMMSS`) is the carrier's local time and is returned as local, with no zone, so nothing
 * downstream reads it as UTC.
 */
export function upsActivityTime(a: UpsActivity | undefined): {
  readonly statusAt: string | null;
  readonly statusLocalTime: string | null;
} {
  const s = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
  const gd = /^(\d{4})(\d{2})(\d{2})$/.exec(s(a?.gmtDate));
  const gt = /^(\d{2}):(\d{2}):(\d{2})$/.exec(s(a?.gmtTime));
  if (gd !== null && gt !== null) {
    const c = calendar(gd[1]!, gd[2]!, gd[3]!, gt[1]!, gt[2]!, gt[3]!);
    if (c !== null) return { statusAt: c.iso, statusLocalTime: null };
  }
  const ld = /^(\d{4})(\d{2})(\d{2})$/.exec(s(a?.date));
  const lt = /^(\d{2})(\d{2})(\d{2})$/.exec(s(a?.time));
  if (ld !== null && lt !== null) {
    const c = calendar(ld[1]!, ld[2]!, ld[3]!, lt[1]!, lt[2]!, lt[3]!);
    if (c !== null) return { statusAt: null, statusLocalTime: c.local };
  }
  return { statusAt: null, statusLocalTime: null };
}

// ── Wiring from the environment (ADR-0622) ────────────────────────────────────────────────────────

/** A carrier named by `--shipment-tracking` whose credentials are missing or malformed. Names no value. */
export class CarrierConfigRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CarrierConfigRefused";
  }
}

/**
 * Builds a client for each carrier `--shipment-tracking` names, from the environment only (ADR-0301):
 * a missing credential or a base URL that is neither https nor loopback http refuses, by the variable's
 * name. Returns the clients in the order named, and one boot line per carrier.
 */
export function buildCarrierClientsFromEnv(
  names: readonly CarrierName[],
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl: CarrierFetch,
): { readonly clients: readonly CarrierTrackingClient[]; readonly lines: readonly string[] } {
  const clients: CarrierTrackingClient[] = [];
  const lines: string[] = [];
  const need = (carrier: CarrierName, v: string): string => {
    const value = env[v] ?? "";
    if (value === "")
      throw new CarrierConfigRefused(
        `--shipment-tracking ${carrier} needs ${v} in the environment`,
      );
    return value;
  };
  const baseOf = (v: string): string | null => {
    const raw = env[v];
    if (raw === undefined || raw === "") return null;
    if (!isAcceptableCarrierBaseUrl(raw))
      throw new CarrierConfigRefused(`${v} must be https, or http on a loopback host`);
    return raw;
  };
  for (const name of names) {
    if (name === "dhl") {
      const baseUrl = baseOf(DHL_API_BASE_URL_VAR);
      clients.push(buildDhlTrackingClient({ apiKey: need(name, DHL_API_KEY_VAR), fetch: fetchImpl, baseUrl }));
      lines.push(`DHL, from ${baseUrl ?? DHL_DEFAULT_BASE}`);
    } else if (name === "fedex") {
      const baseUrl = baseOf(FEDEX_API_BASE_URL_VAR);
      clients.push(
        buildFedexTrackingClient({
          clientId: need(name, FEDEX_CLIENT_ID_VAR),
          clientSecret: need(name, FEDEX_CLIENT_SECRET_VAR),
          fetch: fetchImpl,
          baseUrl,
        }),
      );
      lines.push(`FedEx, from ${baseUrl ?? FEDEX_DEFAULT_BASE}`);
    } else {
      const baseUrl = baseOf(UPS_API_BASE_URL_VAR);
      clients.push(
        buildUpsTrackingClient({
          clientId: need(name, UPS_CLIENT_ID_VAR),
          clientSecret: need(name, UPS_CLIENT_SECRET_VAR),
          fetch: fetchImpl,
          baseUrl,
        }),
      );
      lines.push(`UPS, from ${baseUrl ?? UPS_DEFAULT_BASE}`);
    }
  }
  return { clients, lines };
}
