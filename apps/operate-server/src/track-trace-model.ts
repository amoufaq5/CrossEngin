import {
  aeadOpen,
  aeadSeal,
  ColumnSecretRefused,
  deriveTrackTraceSealingKey,
  parseTrackTraceSecret,
} from "@crossengin/crypto";

/**
 * The vocabulary of drug track-and-trace reporting (ADR-0543), shared by the store, the transports,
 * the effect that queues events, the drain and the routes, and named by the catalog's CHECKs through
 * `pg-value-set-domains.ts`, so the tables and the code cannot come to admit different values.
 */

/** The three national systems a Gulf or Egyptian distributor reports to. */
export const TRACK_TRACE_AUTHORITIES = ["rsd", "tatmeen", "eda"] as const;
export type TrackTraceAuthority = (typeof TRACK_TRACE_AUTHORITIES)[number];

/**
 * Which authority a location's market reports to. A total map over the markets this repository
 * serves first; a market absent here reports nowhere, which is what a location outside the three
 * means. Saudi Arabia: SFDA's Drug Track and Trace System (RSD). UAE: Tatmeen. Egypt: the Egyptian
 * Drug Authority's track-and-trace platform.
 */
export const AUTHORITY_FOR_MARKET: Readonly<Record<string, TrackTraceAuthority>> = Object.freeze({
  SA: "rsd",
  AE: "tatmeen",
  EG: "eda",
});

export const TRACK_TRACE_ENVIRONMENTS = ["test", "production"] as const;
export type TrackTraceEnvironment = (typeof TRACK_TRACE_ENVIRONMENTS)[number];

export const TRACK_TRACE_CONNECTION_STATUSES = ["active", "disabled"] as const;
export type TrackTraceConnectionStatus = (typeof TRACK_TRACE_CONNECTION_STATUSES)[number];

/**
 * Where a queued event stands. `pending` is retried with backoff; `accepted` and `rejected` are the
 * authority's answers; `dead` is retries exhausted without an answer. A person queues a rejected or
 * dead event again.
 */
export const TRACK_TRACE_EVENT_STATUSES = ["pending", "accepted", "rejected", "dead"] as const;
export type TrackTraceEventStatus = (typeof TRACK_TRACE_EVENT_STATUSES)[number];

/**
 * The supply-chain events a distributor reports; the runtime's `SUPPLY_CHAIN_EVENT_KINDS`.
 * `aggregate` / `disaggregate` are a case or pallet closed and reopened (ADR-0555).
 */
export const TRACK_TRACE_EVENT_KINDS = [
  "receive",
  "dispatch",
  "return_receive",
  "return_dispatch",
  "decommission",
  "aggregate",
  "disaggregate",
] as const;
export type TrackTraceEventKind = (typeof TRACK_TRACE_EVENT_KINDS)[number];

/**
 * Which events each authority is told (ADR-0555): a total map, so a new event kind is a compile error
 * until each authority says whether it takes it. RSD's services (as read for ADR-0543: Accept, Dispatch,
 * Return, Deactivate, Import, Export) carry packs and no case or pallet, so packing and unpacking owe it
 * nothing; the EDA's and Tatmeen's EPCIS carry an `AggregationEvent`.
 */
/**
 * The order a drain submits one write's events in (ADR-0555), a total map: what came in first, then an
 * unpacking, then a packing, then what left, then what was taken out of circulation. Events of separate
 * writes go in the order they were queued; these ranks break the tie between events one write queued
 * at the same instant (a return decided is received, then returned to its supplier or destroyed).
 */
export const TRACK_TRACE_SUBMISSION_RANK: Readonly<Record<TrackTraceEventKind, number>> =
  Object.freeze({
    receive: 0,
    return_receive: 0,
    disaggregate: 1,
    aggregate: 2,
    dispatch: 3,
    return_dispatch: 3,
    decommission: 4,
  });

/** Claimed events in the order they are submitted: queued first goes first, then by kind, then by id. */
export function trackTraceSubmissionOrder(a: TrackTraceEvent, b: TrackTraceEvent): number {
  return (
    Date.parse(a.createdAt) - Date.parse(b.createdAt) ||
    TRACK_TRACE_SUBMISSION_RANK[a.eventKind] - TRACK_TRACE_SUBMISSION_RANK[b.eventKind] ||
    a.eventId.localeCompare(b.eventId)
  );
}

export const AUTHORITY_REPORTS_KIND: Readonly<
  Record<TrackTraceAuthority, Readonly<Record<TrackTraceEventKind, boolean>>>
> = Object.freeze({
  rsd: {
    receive: true,
    dispatch: true,
    return_receive: true,
    return_dispatch: true,
    decommission: true,
    aggregate: false,
    disaggregate: false,
  },
  tatmeen: {
    receive: true,
    dispatch: true,
    return_receive: true,
    return_dispatch: true,
    decommission: true,
    aggregate: true,
    disaggregate: true,
  },
  eda: {
    receive: true,
    dispatch: true,
    return_receive: true,
    return_dispatch: true,
    decommission: true,
    aggregate: true,
    disaggregate: true,
  },
});

export interface TrackTraceMessage {
  readonly level: "error" | "warning" | "info";
  readonly code: string;
  readonly message: string;
}

export interface TrackTraceConnection {
  readonly tenantId: string;
  readonly authority: TrackTraceAuthority;
  readonly environment: TrackTraceEnvironment;
  readonly endpoint: string;
  readonly senderGln: string;
  readonly credentialsSealed: string;
  readonly status: TrackTraceConnectionStatus;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TrackTraceEvent {
  readonly tenantId: string;
  readonly eventId: string;
  readonly authority: TrackTraceAuthority;
  readonly eventKind: TrackTraceEventKind;
  readonly dedupeKey: string;
  readonly sourceEntity: string;
  readonly sourceId: string;
  readonly occurredAt: string;
  readonly packCount: number;
  readonly payload: string;
  readonly contentType: string;
  readonly status: TrackTraceEventStatus;
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly lastAttemptAt: string | null;
  readonly authorityReference: string | null;
  readonly messages: readonly TrackTraceMessage[];
  readonly createdAt: string;
}

/** What an authority issues a distributor. Each transport reads the fields its scheme uses. */
export interface TrackTraceCredentials {
  readonly username?: string;
  readonly password?: string;
  readonly token?: string;
  readonly apiKey?: string;
}

// ── Retry policy ────────────────────────────────────────────────────────────────────────────────

/** How many submissions a pending event gets before it is `dead`. */
export const TRACK_TRACE_MAX_ATTEMPTS = 8;

/** The wait after the nth failed attempt: one minute, doubling, capped at six hours. */
export function trackTraceBackoffMs(attempts: number): number {
  const base = 60_000 * 2 ** Math.max(0, attempts - 1);
  return Math.min(base, 6 * 60 * 60_000);
}

// ── Sealing ─────────────────────────────────────────────────────────────────────────────────────

export const TRACK_TRACE_SECRET_VAR = "TRACK_TRACE_SECRET";

const AAD_TAG = "crossengin.track-trace-credentials.v1";

/** Binds the sealed credentials to their tenant and authority, so a copied row does not open. */
function aadFor(tenantId: string, authority: TrackTraceAuthority): Uint8Array {
  return new TextEncoder().encode(JSON.stringify([AAD_TAG, tenantId, authority, "credentials"]));
}

export function sealTrackTraceCredentials(
  secret: Uint8Array,
  tenantId: string,
  authority: TrackTraceAuthority,
  credentials: TrackTraceCredentials,
): string {
  const sealed = aeadSeal(
    deriveTrackTraceSealingKey(secret, tenantId),
    new TextEncoder().encode(JSON.stringify(credentials)),
    aadFor(tenantId, authority),
  );
  return Buffer.from(sealed).toString("base64url");
}

/** Stored credentials that do not open under the current `TRACK_TRACE_SECRET`. */
export class TrackTraceCredentialsUnopenable extends Error {
  constructor(
    readonly tenantId: string,
    readonly authority: TrackTraceAuthority,
  ) {
    super(
      `the ${authority} connection's credentials do not open under the current ${TRACK_TRACE_SECRET_VAR}; ` +
        "if the variable was changed, restore it, or connect the authority again",
    );
    this.name = "TrackTraceCredentialsUnopenable";
  }
}

export function openTrackTraceCredentials(
  secret: Uint8Array,
  tenantId: string,
  authority: TrackTraceAuthority,
  sealed: string,
): TrackTraceCredentials {
  const opened = aeadOpen(
    deriveTrackTraceSealingKey(secret, tenantId),
    Buffer.from(sealed, "base64url"),
    aadFor(tenantId, authority),
  );
  if (opened === null) throw new TrackTraceCredentialsUnopenable(tenantId, authority);
  const parsed: unknown = JSON.parse(new TextDecoder().decode(opened));
  const o = (parsed ?? {}) as Record<string, unknown>;
  const pick = (k: string): Record<string, string> =>
    typeof o[k] === "string" ? { [k]: o[k] as string } : {};
  return { ...pick("username"), ...pick("password"), ...pick("token"), ...pick("apiKey") };
}

export type TrackTraceSecretResolution =
  | { readonly ok: true; readonly secret: Uint8Array }
  | {
      readonly ok: false;
      readonly refusal: "secret_absent" | "secret_refused";
      readonly detail: string;
    };

/** `TRACK_TRACE_SECRET` from the environment only (ADR-0301), required by `--track-trace`. */
export function resolveTrackTraceSecret(
  env: Readonly<Record<string, string | undefined>>,
): TrackTraceSecretResolution {
  const raw = env[TRACK_TRACE_SECRET_VAR];
  if (raw === undefined || raw === "") {
    return {
      ok: false,
      refusal: "secret_absent",
      detail:
        `${TRACK_TRACE_SECRET_VAR} is not set; generate one with ` +
        `node -e 'console.log(require("node:crypto").randomBytes(32).toString("base64"))'`,
    };
  }
  try {
    return { ok: true, secret: parseTrackTraceSecret(raw) };
  } catch (err) {
    if (err instanceof ColumnSecretRefused)
      return { ok: false, refusal: "secret_refused", detail: err.message };
    throw err;
  }
}

/** An endpoint is https, or http to a loopback host (the local fakes). */
export function isAcceptableTrackTraceEndpoint(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === "https:") return true;
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  } catch {
    return false;
  }
}
