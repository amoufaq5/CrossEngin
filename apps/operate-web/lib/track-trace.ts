// The track-and-trace page's contract with `/v1/pharma/track-trace` (ADR-0543): which authorities
// this workspace reports to, what is waiting, what the authority said, and queueing a rejected or
// dead report again. The server decides every rule; this module holds the vocabulary and the
// sentences that say what each status means to the person reading it.

import { listAll, type BoundedList } from "@/lib/pharma";
import { ApiError } from "@/lib/request-failure";
import { handleUnauthorized } from "@/lib/unauthorized";
import { tr } from "@/lib/i18n";

export const TRACK_TRACE_AUTHORITIES = ["rsd", "tatmeen", "eda"] as const;
export type TrackTraceAuthority = (typeof TRACK_TRACE_AUTHORITIES)[number];

export const TRACK_TRACE_STATUSES = ["pending", "accepted", "rejected", "dead"] as const;
export type TrackTraceStatus = (typeof TRACK_TRACE_STATUSES)[number];

export interface TrackTraceMessage {
  readonly level: "error" | "warning" | "info";
  readonly code: string;
  readonly message: string;
}

export interface TrackTraceAuthoritySummary {
  readonly authority: TrackTraceAuthority;
  readonly specification: "published" | "unpublished";
  readonly connection: {
    readonly environment: string;
    readonly status: "active" | "disabled";
    readonly senderGln: string;
    readonly endpointHost: string;
    readonly updatedAt: string;
  } | null;
  readonly counts: Readonly<Record<TrackTraceStatus, number>>;
}

export interface TrackTraceEventView {
  readonly eventId: string;
  readonly authority: TrackTraceAuthority;
  readonly eventKind: string;
  readonly sourceEntity: string;
  readonly sourceId: string;
  readonly occurredAt: string;
  readonly packCount: number;
  readonly status: TrackTraceStatus;
  readonly attempts: number;
  readonly nextAttemptAt: string | null;
  readonly lastAttemptAt: string | null;
  readonly authorityReference: string | null;
  readonly messages: readonly TrackTraceMessage[];
  readonly requeueable: boolean;
  readonly createdAt: string;
}

/** The authority's name in the page's language. */
export function authorityLabel(a: TrackTraceAuthority): string {
  switch (a) {
    case "rsd":
      return tr("trackTrace.authority_rsd");
    case "tatmeen":
      return tr("trackTrace.authority_tatmeen");
    case "eda":
      return tr("trackTrace.authority_eda");
  }
}

export function statusLabel(s: TrackTraceStatus): string {
  return tr(`trackTrace.status_${s}`);
}

/** What happened to the packs, in the page's language; an unknown kind is shown as sent. */
export function eventKindLabel(kind: string): string {
  switch (kind) {
    case "receive":
      return tr("trackTrace.kind_receive");
    case "dispatch":
      return tr("trackTrace.kind_dispatch");
    case "return_receive":
      return tr("trackTrace.kind_return_receive");
    case "return_dispatch":
      return tr("trackTrace.kind_return_dispatch");
    case "decommission":
      return tr("trackTrace.kind_decommission");
    case "aggregate":
      return tr("trackTrace.kind_aggregate");
    case "disaggregate":
      return tr("trackTrace.kind_disaggregate");
    default:
      return kind;
  }
}

/** The one sentence that says what a status means for the person. */
export function statusSentence(e: Pick<TrackTraceEventView, "status" | "requeueable">): string {
  switch (e.status) {
    case "pending":
      return tr("trackTrace.pendingSentence");
    case "accepted":
      return tr("trackTrace.acceptedSentence");
    case "rejected":
      return e.requeueable
        ? tr("trackTrace.rejectedSentence")
        : tr("trackTrace.unencodableSentence");
    case "dead":
      return tr("trackTrace.deadSentence");
  }
}

/** The events that need a person: rejected or dead, newest first as the server answers them. */
export function needsAttention(
  events: readonly TrackTraceEventView[],
): readonly TrackTraceEventView[] {
  return events.filter((e) => e.status === "rejected" || e.status === "dead");
}

async function call<T>(method: "GET" | "POST", path: string): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: {
      accept: "application/json",
      ...(method === "POST" ? { "content-type": "application/json" } : {}),
    },
    ...(method === "POST" ? { body: "{}" } : {}),
  });
  if (!res.ok) {
    handleUnauthorized(res);
    throw new ApiError(res.status, await res.text().catch(() => ""));
  }
  return (await res.json()) as T;
}

export function trackTraceSummary(): Promise<{
  readonly authorities: readonly TrackTraceAuthoritySummary[];
}> {
  return call("GET", "/api/v1/pharma/track-trace");
}

export function trackTraceEvents(
  status: TrackTraceStatus | null,
): Promise<{ readonly data: readonly TrackTraceEventView[] }> {
  const q = status === null ? "?limit=100" : `?limit=100&status=${encodeURIComponent(status)}`;
  return call("GET", `/api/v1/pharma/track-trace/events${q}`);
}

export function requeueTrackTraceEvent(eventId: string): Promise<TrackTraceEventView> {
  return call("POST", `/api/v1/pharma/track-trace/events/${encodeURIComponent(eventId)}/requeue`);
}

// ── Cases and pallets (SSCC, ADR-0549) ──────────────────────────────────────────────────────────

/** The labelled cases and pallets: `pack-erp-pharma`'s `LogisticUnit`, read through its entity routes. */
export const LOGISTIC_UNIT_SLUG = "logistic-units";

/**
 * Where a unit stands: being filled (open), closed and ready to load (ADR-0555), loaded on a shipment
 * that has not left, or shipped (a record).
 */
export type LogisticUnitState = "open" | "closed" | "loaded" | "shipped";

export function logisticUnitState(u: Readonly<Record<string, unknown>>): LogisticUnitState {
  if (u["status"] === "shipped") return "shipped";
  if (typeof u["shipment_id"] === "string" && u["shipment_id"] !== "") return "loaded";
  return u["closed"] === true ? "closed" : "open";
}

export function logisticUnitStateLabel(s: LogisticUnitState): string {
  switch (s) {
    case "open":
      return tr("trackTrace.unitOpen");
    case "closed":
      return tr("trackTrace.unitClosed");
    case "loaded":
      return tr("trackTrace.unitLoaded");
    case "shipped":
      return tr("trackTrace.unitShipped");
  }
}

export function logisticUnitLevelLabel(level: unknown): string {
  return level === "pallet" ? tr("trackTrace.unitPallet") : tr("trackTrace.unitCase");
}

/** Where a unit came from (ADR-0555): received from a supplier on a goods receipt, or packed here. */
export function logisticUnitOriginLabel(origin: unknown): string {
  return origin === "received" ? tr("trackTrace.unitReceived") : tr("trackTrace.unitPackedHere");
}

/** Every unit not yet shipped, then the most recently shipped, up to the page's read ceiling. */
export function logisticUnits(): Promise<BoundedList> {
  return listAll(LOGISTIC_UNIT_SLUG, "");
}

/**
 * The units the page lists: those still open or loaded first (they need a person), then shipped ones,
 * each group by SSCC. A case sits under its pallet by `parentSscc`.
 */
export function orderLogisticUnits(records: ReadonlyArray<Record<string, unknown>>): ReadonlyArray<{
  readonly id: string;
  readonly sscc: string;
  readonly level: unknown;
  readonly state: LogisticUnitState;
  readonly origin: unknown;
  readonly parentSscc: string | null;
}> {
  const ssccOf = new Map(records.map((r) => [String(r["id"]), String(r["sscc"] ?? "")]));
  const rank: Record<LogisticUnitState, number> = { loaded: 0, open: 1, closed: 2, shipped: 3 };
  return records
    .map((r) => ({
      id: String(r["id"]),
      sscc: String(r["sscc"] ?? ""),
      level: r["level"],
      state: logisticUnitState(r),
      origin: r["origin"] ?? "packed_here",
      parentSscc:
        typeof r["parent_unit_id"] === "string" ? (ssccOf.get(r["parent_unit_id"]) ?? null) : null,
    }))
    .sort((a, b) => rank[a.state] - rank[b.state] || a.sscc.localeCompare(b.sscc));
}
